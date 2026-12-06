import test from "node:test";
import assert from "node:assert/strict";
import {
    LeaseConflictError,
    LeaseManager,
    MemoryProposalStore,
    PostgresProposalStore,
    WebhookDispatcher,
} from "../src/server/index.ts";
import type {SqlExecutor} from "../src/server/index.ts";
import {createCloudServer} from "../../../apps/cloud-server/src/server.ts";

test("MemoryProposalStore manages AI track-changes proposals and prevents double-review", async () => {
    const store = new MemoryProposalStore();
    const p1 = await store.createProposal({
        roomId: "acme:docs:spec-1",
        tenantId: "acme",
        projectId: "docs",
        agentId: "agent-writer",
        model: "gemini-2.5-pro",
        operation: "replace",
        anchor: {anchor: "sel:10", focus: "sel:25"},
        range: {from: 10, to: 25},
        originalText: "legacy sync loop",
        proposedText: "zero-dependency CRDT sync engine",
        rationale: "Clarify architecture and remove outdated terminology",
        confidence: 0.94,
    });
    assert.equal(p1.status, "pending");
    assert.equal(p1.confidence, 0.94);

    const listed = await store.listProposals("acme:docs:spec-1", {status: "pending"});
    assert.equal(listed.length, 1);
    assert.equal(listed[0].id, p1.id);

    const accepted = await store.reviewProposal("acme:docs:spec-1", p1.id, "accepted", {
        reviewer: "alice",
        note: "Looks crisp!",
    });
    assert.equal(accepted.status, "accepted");
    assert.equal(accepted.reviewedBy, "alice");
    assert.equal(accepted.reviewNote, "Looks crisp!");

    await assert.rejects(
        () => store.reviewProposal("acme:docs:spec-1", p1.id, "rejected", {reviewer: "bob"}),
        /already accepted/,
    );
});

test("PostgresProposalStore executes parameterized SQL for create, list, and review", async () => {
    const rows = new Map<string, Record<string, unknown>>();
    const sql: SqlExecutor = {
        async query<Row = Record<string, unknown>>(text: string, params: readonly unknown[] = []) {
            if (text.includes("CREATE TABLE")) return {rows: []};
            if (text.startsWith("INSERT INTO")) {
                const row = {
                    id: params[0],
                    room_id: params[1],
                    tenant_id: params[2],
                    project_id: params[3],
                    agent_id: params[4],
                    model: params[5],
                    run_id: params[6],
                    operation: params[7],
                    anchor_json: params[8],
                    range_json: params[9],
                    original_text: params[10],
                    proposed_text: params[11],
                    rationale: params[12],
                    confidence: params[13],
                    status: params[14],
                    created_at: params[15],
                    updated_at: params[16],
                    reviewed_by: null,
                    reviewed_at: null,
                    review_note: null,
                };
                rows.set(`${params[1]}::${params[0]}`, row);
                return {rows: []};
            }
            if (text.startsWith("SELECT * FROM") && text.includes("AND id = $2")) {
                const found = rows.get(`${params[0]}::${params[1]}`);
                return {rows: (found ? [found] : []) as Row[]};
            }
            if (text.startsWith("SELECT * FROM")) {
                return {rows: [...rows.values()] as Row[]};
            }
            if (text.startsWith("UPDATE")) {
                const existing = rows.get(`${params[0]}::${params[1]}`);
                if (!existing || existing.status !== "pending") return {rows: []};
                existing.status = params[2];
                existing.updated_at = params[3];
                existing.reviewed_by = params[4];
                existing.reviewed_at = params[3];
                existing.review_note = params[5];
                return {rows: [existing] as Row[]};
            }
            return {rows: []};
        },
    };

    const pgStore = new PostgresProposalStore({sql});
    await pgStore.ensureSchema();
    const created = await pgStore.createProposal({
        roomId: "room-pg",
        agentId: "agent-sql",
        proposedText: "PostgreSQL durable proposal",
        rationale: "Durability check",
    });
    const fetched = await pgStore.getProposal("room-pg", created.id);
    assert.equal(fetched?.proposedText, "PostgreSQL durable proposal");

    const rejected = await pgStore.reviewProposal("room-pg", created.id, "rejected", {
        reviewer: "reviewer-1",
        note: "Needs more context",
    });
    assert.equal(rejected.status, "rejected");
    assert.equal(rejected.reviewNote, "Needs more context");
});

test("LeaseManager enforces cooperative section soft-locks with renewal, 409 conflicts, and TTL expiry", () => {
    let fakeNow = 1_000_000;
    const leases = new LeaseManager({now: () => fakeNow});

    const lease1 = leases.acquire({
        roomId: "room-1",
        sectionId: "intro-paragraph",
        holder: "agent-writer",
        intent: "drafting introduction",
        ttlSec: 15,
    });
    assert.equal(lease1.holder, "agent-writer");
    assert.equal(lease1.expiresAt, fakeNow + 15_000);

    // Same holder can renew cleanly
    fakeNow += 5_000;
    const renewed = leases.acquire({
        roomId: "room-1",
        sectionId: "intro-paragraph",
        holder: "agent-writer",
        intent: "polishing introduction",
        ttlSec: 20,
    });
    assert.equal(renewed.id, lease1.id);
    assert.equal(renewed.expiresAt, fakeNow + 20_000);

    // Another agent gets LeaseConflictError (409)
    assert.throws(
        () => leases.acquire({roomId: "room-1", sectionId: "intro-paragraph", holder: "agent-reviewer"}),
        err => err instanceof LeaseConflictError && err.status === 409 && err.existingLease.holder === "agent-writer",
    );

    // After TTL elapses, second agent can acquire the section
    fakeNow += 25_000;
    const lease2 = leases.acquire({roomId: "room-1", sectionId: "intro-paragraph", holder: "agent-reviewer"});
    assert.equal(lease2.holder, "agent-reviewer");
    assert.equal(leases.release("room-1", lease2.id, "wrong-holder"), false);
    assert.equal(leases.release("room-1", lease2.id, "agent-reviewer"), true);
    assert.equal(leases.list({roomId: "room-1"}).length, 0);
});

test("cloud server exposes room-scoped AI proposals and cooperative section leases with webhooks and audit logs", async () => {
    const deliveredEvents: string[] = [];
    const webhooks = new WebhookDispatcher({
        fetchImpl: async (_url, init) => {
            const parsed = JSON.parse(init.body) as {type: string};
            deliveredEvents.push(parsed.type);
            return {ok: true, status: 200};
        },
    });
    webhooks.addSubscription({
        id: "whs_proposals",
        tenantId: "acme",
        projectId: "docs",
        url: "https://acme.example/hooks/proposals",
        secret: "whsec_proposals_test",
        events: ["proposal.created", "proposal.accepted", "proposal.rejected"],
    });

    const app = await createCloudServer({
        jwtSecret: "agent-saas-jwt-secret",
        apiKeys: [{key: "sk_live_acme", tenantId: "acme", projectId: "docs"}],
        webhooks,
    });
    const bound = await app.listen(0, "127.0.0.1");

    const mintToken = async (actor: string): Promise<string> => {
        const res = await fetch(`${bound.url}/v1/rooms/spec-doc/authorize`, {
            method: "POST",
            headers: {"content-type": "application/json", authorization: "Bearer sk_live_acme"},
            body: JSON.stringify({actor, roles: ["read", "write"]}),
        });
        assert.equal(res.status, 200);
        return ((await res.json()) as {token: string}).token;
    };

    try {
        const agent1Token = await mintToken("agent-writer");
        const agent2Token = await mintToken("agent-editor");
        const humanToken = await mintToken("alice");

        // 1. Agent 1 acquires a cooperative section lease; Agent 2 receives 409 conflict
        const leaseRes = await fetch(`${bound.url}/v1/rooms/spec-doc/leases`, {
            method: "POST",
            headers: {"content-type": "application/json", authorization: `Bearer ${agent1Token}`},
            body: JSON.stringify({sectionId: "sec-architecture", intent: "rewriting summary", ttlSec: 30}),
        });
        assert.equal(leaseRes.status, 201);
        const {lease} = (await leaseRes.json()) as {lease: {id: string; holder: string}};
        assert.equal(lease.holder, "agent-writer");

        const conflictRes = await fetch(`${bound.url}/v1/rooms/spec-doc/leases`, {
            method: "POST",
            headers: {"content-type": "application/json", authorization: `Bearer ${agent2Token}`},
            body: JSON.stringify({sectionId: "sec-architecture", intent: "competing edit"}),
        });
        assert.equal(conflictRes.status, 409);

        // 2. Agent 1 submits an anchor-bound Track-Changes proposal
        const createPropRes = await fetch(`${bound.url}/v1/rooms/spec-doc/proposals`, {
            method: "POST",
            headers: {"content-type": "application/json", authorization: `Bearer ${agent1Token}`},
            body: JSON.stringify({
                model: "gemini-2.5-pro",
                operation: "replace",
                originalText: "draft v1",
                proposedText: "production architecture v2",
                rationale: "Updated for multi-tenant SaaS launch",
                confidence: 0.91,
            }),
        });
        assert.equal(createPropRes.status, 201);
        const {proposal} = (await createPropRes.json()) as {proposal: {id: string; status: string; agentId: string}};
        assert.equal(proposal.status, "pending");
        assert.equal(proposal.agentId, "agent-writer");

        // 3. Human accepts the proposal
        const acceptRes = await fetch(`${bound.url}/v1/rooms/spec-doc/proposals/${encodeURIComponent(proposal.id)}/accept`, {
            method: "POST",
            headers: {"content-type": "application/json", authorization: `Bearer ${humanToken}`},
            body: JSON.stringify({note: "Approved for merge"}),
        });
        assert.equal(acceptRes.status, 200);
        const accepted = (await acceptRes.json()) as {proposal: {status: string; reviewedBy: string}};
        assert.equal(accepted.proposal.status, "accepted");
        assert.equal(accepted.proposal.reviewedBy, "alice");

        // 4. Agent 1 releases lease so Agent 2 can proceed
        const releaseRes = await fetch(`${bound.url}/v1/rooms/spec-doc/leases/${encodeURIComponent(lease.id)}`, {
            method: "DELETE",
            headers: {authorization: `Bearer ${agent1Token}`},
        });
        assert.equal(releaseRes.status, 200);

        // Wait briefly for async webhook dispatch
        await new Promise(resolve => setTimeout(resolve, 40));
        assert.equal(deliveredEvents.includes("proposal.created"), true);
        assert.equal(deliveredEvents.includes("proposal.accepted"), true);
    } finally {
        await app.close();
    }
});
