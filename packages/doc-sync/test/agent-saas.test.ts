import test from "node:test";
import assert from "node:assert/strict";
import type {SqlExecutor} from "../src/server/index.ts";
import {
    LeaseConflictError,
    LeaseManager,
    MemoryAgentRunStore,
    MemoryAuditLogStore,
    MemoryProposalStore,
    MemoryThreadStore,
    PostgresProposalStore,
    PostgresRoomEventBridge,
    QuotaEnforcer,
    RoomEventBus,
    WebhookDispatcher,
    createAgentParticipant,
    createAnthropicProvider,
    createGeminiProvider,
    createJwtAuthenticator,
    createLlmProviderFromEnv,
    createOpenAiProvider,
    formatAuditLogsCsv,
    runAgentPipeline,
} from "../../doc-sync-cloud/src/index.ts";
import type {LlmProvider, PgNotifyClient} from "../../doc-sync-cloud/src/index.ts";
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

test("AgentParticipant SDK v2 tracks runs, reads structured context, proposes edits, and respects Kill-Switch mid-stream", async () => {
    const app = await createCloudServer({
        jwtSecret: "agent-sdk-v2-secret",
        apiKeys: [{key: "sk_live_acme", tenantId: "acme", projectId: "docs"}],
    });
    const bound = await app.listen(0, "127.0.0.1");

    const authRes = await fetch(`${bound.url}/v1/rooms/ai-room/authorize`, {
        method: "POST",
        headers: {"content-type": "application/json", authorization: "Bearer sk_live_acme"},
        body: JSON.stringify({actor: "agent-copilot", roles: ["read", "write"]}),
    });
    const {token} = (await authRes.json()) as {token: string};

    const agent = createAgentParticipant({
        serverUrl: bound.url,
        roomId: "ai-room",
        agentId: "agent-copilot",
        name: "DocSync Copilot",
        token,
    });

    try {
        agent.connect();
        await new Promise(resolve => setTimeout(resolve, 60));

        // 1. Start run, acquire lease, propose edit, read structured context, complete run
        const run1 = await agent.startRun({model: "gemini-2.5-pro", task: "Draft executive summary"});
        const lease = await agent.acquireLease("exec-summary", {intent: "drafting", ttlSec: 30});
        const proposal = await agent.proposeEdit({
            originalText: "",
            proposedText: "DocSync is an AI-native collaborative editing SaaS.",
            rationale: "Initial summary draft",
            model: "gemini-2.5-pro",
            runId: run1.id,
            confidence: 0.96,
        });
        const ctx = await agent.readStructuredContext();
        assert.equal(ctx.pendingProposals.length, 1);
        assert.equal(ctx.pendingProposals[0].id, proposal.id);
        assert.equal(ctx.activeLeases.length, 1);
        assert.equal(ctx.activeLeases[0].id, lease.id);

        const completed = await agent.updateRun(run1.id, {
            status: "completed",
            promptTokens: 820,
            completionTokens: 210,
            costUsd: 0.0042,
        });
        assert.equal(completed.status, "completed");
        assert.equal(completed.promptTokens, 820);

        // Desk overview aggregates AI telemetry
        const overviewRes = await fetch(`${bound.url}/v1/desk/overview`, {
            headers: {authorization: "Bearer sk_live_acme"},
        });
        const overview = (await overviewRes.json()) as {
            agentTelemetry: {
                totalRuns: number;
                promptTokens: number;
                completionTokens: number;
                totalCostUsd: number;
                pendingProposals: number;
                activeLeases: number;
            };
        };
        assert.equal(overview.agentTelemetry.totalRuns, 1);
        assert.equal(overview.agentTelemetry.promptTokens, 820);
        assert.equal(overview.agentTelemetry.completionTokens, 210);
        assert.equal(overview.agentTelemetry.totalCostUsd, 0.0042);
        assert.equal(overview.agentTelemetry.pendingProposals, 1);
        assert.equal(overview.agentTelemetry.activeLeases, 1);

        await agent.releaseLease(lease.id);

        // 2. Kill-Switch halts streamInsert mid-stream
        const run2 = await agent.startRun({model: "gemini-2.5-flash", task: "Long streaming draft"});
        const streamPromise = agent.streamInsert(
            ["Chunk1 ", "Chunk2 ", "Chunk3 ", "Chunk4 ", "Chunk5"],
            {delayMs: 30, runId: run2.id},
        );
        await new Promise(resolve => setTimeout(resolve, 40));
        const cancelRes = await fetch(`${bound.url}/v1/rooms/ai-room/agent-runs/${encodeURIComponent(run2.id)}/cancel`, {
            method: "POST",
            headers: {authorization: "Bearer sk_live_acme"},
        });
        assert.equal(cancelRes.status, 200);
        const inserted = await streamPromise;
        assert.equal(inserted.includes("Chunk5"), false);

        const cancelledRun = await agent.getRun(run2.id);
        assert.equal(cancelledRun?.status, "cancelled");
    } finally {
        agent.disconnect();
        await app.close();
    }
});

test("cloud server exposes Hosted HTTP MCP JSON-RPC gateway at POST /v1/mcp and AI Operations panel in /desk", async () => {
    const app = await createCloudServer({
        jwtSecret: "mcp-gateway-secret",
        apiKeys: [{key: "sk_live_acme", tenantId: "acme", projectId: "docs"}],
    });
    const bound = await app.listen(0, "127.0.0.1");

    const callMcp = async (method: string, params?: Record<string, unknown>, key = "sk_live_acme") => {
        const res = await fetch(`${bound.url}/v1/mcp`, {
            method: "POST",
            headers: {"content-type": "application/json", authorization: `Bearer ${key}`},
            body: JSON.stringify({jsonrpc: "2.0", id: 1, method, params}),
        });
        assert.equal(res.status, 200);
        return (await res.json()) as {result?: Record<string, unknown>; error?: {code: number; message: string}};
    };

    try {
        // Desk HTML renders AI Agent Operations & Kill-Switch panel
        const deskHtml = await (await fetch(`${bound.url}/desk`)).text();
        assert.equal(deskHtml.includes("AI Agent Operations, Proposals &amp; Kill-Switch"), true);
        assert.equal(deskHtml.includes("MCP: POST /v1/mcp"), true);

        // Unauthenticated MCP call is rejected
        const unauth = await fetch(`${bound.url}/v1/mcp`, {
            method: "POST",
            headers: {"content-type": "application/json"},
            body: JSON.stringify({jsonrpc: "2.0", id: 1, method: "initialize"}),
        });
        assert.equal(unauth.status, 401);

        // initialize & tools/list
        const init = await callMcp("initialize");
        assert.equal((init.result?.serverInfo as {name: string}).name, "doc-sync-cloud-mcp");

        const list = await callMcp("tools/list");
        const tools = list.result?.tools as Array<{name: string}>;
        assert.equal(tools.length, 6);
        assert.equal(tools.some(t => t.name === "docsync_propose_edit"), true);
        assert.equal(tools.some(t => t.name === "docsync_acquire_lease"), true);

        // Acquire lease, submit proposal, read context, release lease via MCP tools/call
        const leaseCall = await callMcp("tools/call", {
            name: "docsync_acquire_lease",
            arguments: {roomId: "mcp-doc", sectionId: "intro", holder: "claude-mcp", intent: "drafting"},
        });
        const leasePayload = JSON.parse((leaseCall.result?.content as Array<{text: string}>)[0].text) as {lease: {id: string}};
        assert.ok(leasePayload.lease.id);

        const propCall = await callMcp("tools/call", {
            name: "docsync_propose_edit",
            arguments: {
                roomId: "mcp-doc",
                agentId: "claude-mcp",
                proposedText: "Added via Hosted MCP Gateway",
                rationale: "External agent contribution",
            },
        });
        const propPayload = JSON.parse((propCall.result?.content as Array<{text: string}>)[0].text) as {proposal: {id: string}};
        assert.ok(propPayload.proposal.id);

        const ctxCall = await callMcp("tools/call", {
            name: "docsync_read_context",
            arguments: {roomId: "mcp-doc"},
        });
        const ctxPayload = JSON.parse((ctxCall.result?.content as Array<{text: string}>)[0].text) as {
            pendingProposals: Array<{id: string}>;
            activeLeases: Array<{id: string}>;
        };
        assert.equal(ctxPayload.pendingProposals.length, 1);
        assert.equal(ctxPayload.activeLeases.length, 1);

        const relCall = await callMcp("tools/call", {
            name: "docsync_release_lease",
            arguments: {roomId: "mcp-doc", leaseId: leasePayload.lease.id, holder: "claude-mcp"},
        });
        const relPayload = JSON.parse((relCall.result?.content as Array<{text: string}>)[0].text) as {released: boolean};
        assert.equal(relPayload.released, true);
    } finally {
        await app.close();
    }
});

test("GET /v1/rooms/:id/events streams real-time SSE proposal, lease, and thread events with Room JWT auth", async () => {
    const app = await createCloudServer({
        jwtSecret: "sse-room-events-secret",
        apiKeys: [{key: "sk_live_acme", tenantId: "acme", projectId: "docs"}],
    });
    const bound = await app.listen(0, "127.0.0.1");

    const authRes = await fetch(`${bound.url}/v1/rooms/sse-room/authorize`, {
        method: "POST",
        headers: {"content-type": "application/json", authorization: "Bearer sk_live_acme"},
        body: JSON.stringify({actor: "alice", roles: ["read", "write"]}),
    });
    const {token} = (await authRes.json()) as {token: string};

    const ac = new AbortController();
    try {
        // Missing token is rejected
        const unauth = await fetch(`${bound.url}/v1/rooms/sse-room/events`);
        assert.equal(unauth.status, 401);

        // Open SSE stream via ?token=... (native browser EventSource path)
        const sseRes = await fetch(`${bound.url}/v1/rooms/sse-room/events?token=${encodeURIComponent(token)}`, {
            signal: ac.signal,
        });
        assert.equal(sseRes.status, 200);
        assert.equal(sseRes.headers.get("content-type")?.includes("text/event-stream"), true);

        const reader = sseRes.body!.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        const readUntil = async (needle: string): Promise<void> => {
            const deadline = Date.now() + 2500;
            while (!buffer.includes(needle)) {
                if (Date.now() > deadline) throw new Error(`Timed out waiting for SSE "${needle}". Got:\n${buffer}`);
                const {value, done} = await reader.read();
                if (done) break;
                buffer += decoder.decode(value, {stream: true});
            }
        };

        await readUntil("event: connected");

        // Trigger lease + proposal mutations via HTTP and verify instant SSE push
        const leaseRes = await fetch(`${bound.url}/v1/rooms/sse-room/leases`, {
            method: "POST",
            headers: {"content-type": "application/json", authorization: `Bearer ${token}`},
            body: JSON.stringify({sectionId: "hero", intent: "refining copy"}),
        });
        assert.equal(leaseRes.status, 201);
        await readUntil("event: lease.acquired");

        const propRes = await fetch(`${bound.url}/v1/rooms/sse-room/proposals`, {
            method: "POST",
            headers: {"content-type": "application/json", authorization: `Bearer ${token}`},
            body: JSON.stringify({proposedText: "Instant SSE proposal!", rationale: "Live push test"}),
        });
        assert.equal(propRes.status, 201);
        await readUntil("event: proposal.created");
        assert.equal(buffer.includes("Instant SSE proposal!"), true);
    } finally {
        ac.abort();
        await app.close();
    }
});

test("Zero-dep LLM adapters (Gemini, OpenAI, Anthropic, env auto-select) and POST /v1/rooms/:id/ask-ai work end-to-end", async () => {
    const gemini = createGeminiProvider({
        apiKey: "gm-test",
        fetchImpl: async () =>
            new Response(
                JSON.stringify({
                    candidates: [{content: {parts: [{text: "Gemini refined copy"}]}}],
                    usageMetadata: {promptTokenCount: 120, candidatesTokenCount: 30},
                }),
                {status: 200},
            ),
    });
    const gRes = await gemini.generate({systemPrompt: "sys", userPrompt: "hello"});
    assert.equal(gRes.text, "Gemini refined copy");
    assert.equal(gRes.promptTokens, 120);

    const openai = createOpenAiProvider({
        apiKey: "oa-test",
        fetchImpl: async () =>
            new Response(
                JSON.stringify({
                    choices: [{message: {content: "OpenAI refined copy"}}],
                    usage: {prompt_tokens: 90, completion_tokens: 25},
                }),
                {status: 200},
            ),
    });
    const oRes = await openai.generate({systemPrompt: "sys", userPrompt: "hello"});
    assert.equal(oRes.text, "OpenAI refined copy");

    const anthropic = createAnthropicProvider({
        apiKey: "an-test",
        fetchImpl: async () =>
            new Response(
                JSON.stringify({
                    content: [{type: "text", text: "Claude refined copy"}],
                    usage: {input_tokens: 110, output_tokens: 28},
                }),
                {status: 200},
            ),
    });
    const aRes = await anthropic.generate({systemPrompt: "sys", userPrompt: "hello"});
    assert.equal(aRes.text, "Claude refined copy");

    const fallback = createLlmProviderFromEnv({});
    assert.equal(fallback.provider, "local");

    // End-to-end /v1/rooms/:id/ask-ai with custom Gemini provider
    const app = await createCloudServer({
        jwtSecret: "ask-ai-test-secret",
        apiKeys: [{key: "sk_live_acme", tenantId: "acme", projectId: "docs"}],
        llmProvider: gemini,
    });
    const bound = await app.listen(0, "127.0.0.1");

    try {
        const authRes = await fetch(`${bound.url}/v1/rooms/ask-room/authorize`, {
            method: "POST",
            headers: {"content-type": "application/json", authorization: "Bearer sk_live_acme"},
            body: JSON.stringify({actor: "alice", roles: ["read", "write"]}),
        });
        const {token} = (await authRes.json()) as {token: string};

        const askRes = await fetch(`${bound.url}/v1/rooms/ask-room/ask-ai`, {
            method: "POST",
            headers: {"content-type": "application/json", authorization: `Bearer ${token}`},
            body: JSON.stringify({
                prompt: "Make this headline punchier",
                originalText: "Old headline",
                documentText: "Old headline\nMore details.",
            }),
        });
        assert.equal(askRes.status, 201);
        const data = (await askRes.json()) as {
            proposal: {proposedText: string; originalText: string; status: string};
            run: {status: string; promptTokens: number; completionTokens: number};
            provider: string;
        };
        assert.equal(data.provider, "gemini");
        assert.equal(data.proposal.proposedText, "Gemini refined copy");
        assert.equal(data.proposal.originalText, "Old headline");
        assert.equal(data.proposal.status, "pending");
        assert.equal(data.run.status, "awaiting_review");
        assert.equal(data.run.promptTokens, 120);
        // Lease was automatically released after completion
        assert.equal(app.leases.list().length, 0);
    } finally {
        await app.close();
    }
});

test("AI guardrails enforce propose_only JWT policy, allowedSections, per-tenant AI USD budget cap (402), and 1-click proposal revert", async () => {
    const quota = new QuotaEnforcer({
        defaultPlan: "free",
        plans: {acme: {plan: "free", maxMonthlyAiCostUsd: 0.005}},
    });
    const app = await createCloudServer({
        jwtSecret: "guardrail-jwt-secret",
        apiKeys: [{key: "sk_live_acme", tenantId: "acme", projectId: "docs"}],
        quota,
    });
    const bound = await app.listen(0, "127.0.0.1");

    try {
        // 1. Mint propose_only + allowedSections Room JWT for an AI agent
        const authRes = await fetch(`${bound.url}/v1/rooms/policy-doc/authorize`, {
            method: "POST",
            headers: {"content-type": "application/json", authorization: "Bearer sk_live_acme"},
            body: JSON.stringify({
                actor: "agent-sandboxed",
                roles: ["read", "write"],
                agentPolicy: {mode: "propose_only", allowedSections: ["summary"]},
            }),
        });
        assert.equal(authRes.status, 200);
        const {token: agentToken} = (await authRes.json()) as {token: string};

        // Authenticator strips direct write role when mode === "propose_only"
        const verifier = createJwtAuthenticator({secret: "guardrail-jwt-secret", issuer: "doc-sync-cloud"});
        const authCtx = await verifier.authenticate({authorization: `Bearer ${agentToken}`, docId: "policy-doc"});
        assert.equal(authCtx?.roles.has("write"), false);
        assert.equal(authCtx?.roles.has("read"), true);

        // Lease allowed on "summary", blocked (403) on "legal-terms"
        const okLease = await fetch(`${bound.url}/v1/rooms/policy-doc/leases`, {
            method: "POST",
            headers: {"content-type": "application/json", authorization: `Bearer ${agentToken}`},
            body: JSON.stringify({sectionId: "summary"}),
        });
        assert.equal(okLease.status, 201);

        const blockedLease = await fetch(`${bound.url}/v1/rooms/policy-doc/leases`, {
            method: "POST",
            headers: {"content-type": "application/json", authorization: `Bearer ${agentToken}`},
            body: JSON.stringify({sectionId: "legal-terms"}),
        });
        assert.equal(blockedLease.status, 403);

        // 2. Agent submits proposal -> human accepts -> human 1-click reverts
        const propRes = await fetch(`${bound.url}/v1/rooms/policy-doc/proposals`, {
            method: "POST",
            headers: {"content-type": "application/json", authorization: `Bearer ${agentToken}`},
            body: JSON.stringify({originalText: "v1 clause", proposedText: "v2 AI clause", rationale: "Tighten clause"}),
        });
        assert.equal(propRes.status, 201);
        const {proposal} = (await propRes.json()) as {proposal: {id: string}};

        const acceptRes = await fetch(`${bound.url}/v1/rooms/policy-doc/proposals/${encodeURIComponent(proposal.id)}/accept`, {
            method: "POST",
            headers: {"content-type": "application/json", authorization: `Bearer ${agentToken}`},
            body: JSON.stringify({reviewer: "alice"}),
        });
        assert.equal(acceptRes.status, 200);

        const revertRes = await fetch(`${bound.url}/v1/rooms/policy-doc/proposals/${encodeURIComponent(proposal.id)}/revert`, {
            method: "POST",
            headers: {"content-type": "application/json", authorization: `Bearer ${agentToken}`},
            body: JSON.stringify({reviewer: "alice", note: "Restore original wording"}),
        });
        assert.equal(revertRes.status, 200);
        const reverted = (await revertRes.json()) as {
            proposal: {status: string};
            revertPatch: {removeText: string; restoreText: string};
        };
        assert.equal(reverted.proposal.status, "reverted");
        assert.equal(reverted.revertPatch.removeText, "v2 AI clause");
        assert.equal(reverted.revertPatch.restoreText, "v1 clause");

        // 3. Per-tenant AI USD budget cap triggers 402 ai_budget_exceeded once spent >= $0.005
        const run1 = await app.agentRuns.startRun({roomId: "acme:docs:policy-doc", tenantId: "acme", projectId: "docs", agentId: "agent-sandboxed"});
        await app.agentRuns.updateRun("acme:docs:policy-doc", run1.id, {status: "completed", costUsd: 0.006});

        const overBudgetAsk = await fetch(`${bound.url}/v1/rooms/policy-doc/ask-ai`, {
            method: "POST",
            headers: {"content-type": "application/json", authorization: `Bearer ${agentToken}`},
            body: JSON.stringify({prompt: "Draft another section"}),
        });
        assert.equal(overBudgetAsk.status, 402);
        const overBody = (await overBudgetAsk.json()) as {error: string};
        assert.equal(overBody.error, "ai_budget_exceeded");
    } finally {
        await app.close();
    }
});

test("PostgresRoomEventBridge fans out events across sibling pods and deduplicates self-echoes", async () => {
    const listeners: Array<(msg: {channel: string; payload?: string}) => void> = [];
    const makeNotifyClient = (): PgNotifyClient => ({
        async query() { return {}; },
        on(_event, listener) { listeners.push(listener); },
    });
    const notifyQuery = async (_text: string, params?: unknown[]) => {
        const channel = String(params?.[0] ?? "");
        const payload = String(params?.[1] ?? "");
        for (const fn of listeners) fn({channel, payload});
    };

    const podA = new RoomEventBus({instanceId: "pod-a"});
    const podB = new RoomEventBus({instanceId: "pod-b"});
    await podA.attachBridge(new PostgresRoomEventBridge({listenClient: makeNotifyClient(), notifyQuery}));
    await podB.attachBridge(new PostgresRoomEventBridge({listenClient: makeNotifyClient(), notifyQuery}));

    const seenA: string[] = [];
    const seenB: string[] = [];
    podA.subscribe("room-scale", ev => seenA.push(ev.id));
    podB.subscribe("room-scale", ev => seenB.push(ev.id));

    const published = podA.publish("room-scale", "proposal.created", {proposedText: "Cross-pod sync!"});
    await new Promise(resolve => setTimeout(resolve, 15));

    // Pod A sees its own event exactly once (no self-echo); Pod B receives it via LISTEN/NOTIFY!
    assert.deepEqual(seenA, [published.id]);
    assert.deepEqual(seenB, [published.id]);

    await podA.close();
    await podB.close();
});

test("SaaS load benchmark harness verifies concurrent humans + streaming AI agents, lease exclusivity, and SSE throughput", async () => {
    const benchPath: string = "../../../scripts/bench-saas-load.mjs";
    const {runSaasLoadBenchmark} = (await import(benchPath)) as {
        runSaasLoadBenchmark: (opts: Record<string, number>) => Promise<{
            crdt: {convergence100Pct: boolean};
            leases: {strictExclusivity: boolean; totalWinners: number; totalConflicts: number};
            proposalsAndSse: {count: number};
        }>;
    };
    const report = await runSaasLoadBenchmark({
        humanCount: 12,
        agentCount: 3,
        leaseRounds: 5,
        leaseRacers: 5,
        proposalBurst: 25,
    });
    assert.equal(report.crdt.convergence100Pct, true);
    assert.equal(report.leases.strictExclusivity, true);
    assert.equal(report.leases.totalWinners, 5);
    assert.equal(report.leases.totalConflicts, 20);
    assert.equal(report.proposalsAndSse.count, 25);
});

test("runAgentPipeline chains Writer -> Reviewer -> Refiner stages and halts cleanly on Kill-Switch", async () => {
    const proposals = new MemoryProposalStore();
    const leases = new LeaseManager();
    const agentRuns = new MemoryAgentRunStore();
    const threads = new MemoryThreadStore();
    const auditLog = new MemoryAuditLogStore();
    const roomEvents = new RoomEventBus();
    const seenEvents: string[] = [];
    roomEvents.subscribe("acme:docs:pipe-1", ev => seenEvents.push(ev.type));

    let call = 0;
    const mockLlm: LlmProvider = {
        provider: "mock",
        model: "mock-v1",
        async generate() {
            call += 1;
            if (call === 1) {
                return {text: "Initial SLA draft with vague target.", provider: "mock", model: "mock-v1", promptTokens: 40, completionTokens: 20, costUsd: 0.001};
            }
            if (call === 2) {
                return {text: "NEEDS_REVISION: Specify exact 99.95% uptime SLA target.", provider: "mock", model: "mock-v1", promptTokens: 50, completionTokens: 18, costUsd: 0.001};
            }
            return {text: "Enterprise SLA guarantees 99.95% uptime with 24/7 incident response.", provider: "mock", model: "mock-v1", promptTokens: 60, completionTokens: 24, costUsd: 0.0012};
        },
    };

    const result = await runAgentPipeline({
        roomId: "acme:docs:pipe-1",
        tenantId: "acme",
        projectId: "docs",
        prompt: "Add enterprise SLA commitment",
        refineOnCritique: true,
        llmProvider: mockLlm,
        proposals,
        leases,
        agentRuns,
        threads,
        roomEvents,
        auditLog,
    });

    assert.equal(result.haltedByKillSwitch, false);
    assert.equal(result.verdict, "approved_for_human");
    assert.equal(result.stages.length, 3);
    assert.deepEqual(result.stages.map(s => s.role), ["writer", "reviewer", "refiner"]);
    assert.match(result.proposal.proposedText, /99\.95%/);
    assert.ok(result.reviewThread);
    assert.equal(leases.list({roomId: "acme:docs:pipe-1"}).length, 0);
    assert.ok(seenEvents.includes("proposal.created"));
    assert.ok(seenEvents.includes("thread.created"));
    assert.ok(seenEvents.includes("proposal.rejected"));
    assert.equal(auditLog.list({action: "agent.pipeline.completed"}).length, 1);

    // Kill-Switch halting between Writer and Reviewer
    const killLlm: LlmProvider = {
        provider: "mock",
        model: "mock-v1",
        async generate() {
            const runs = await agentRuns.listRuns({roomId: "acme:docs:pipe-kill"});
            for (const r of runs) {
                await agentRuns.cancelRun("acme:docs:pipe-kill", r.id, "operator-kill-switch");
            }
            return {text: "Draft cancelled mid-flight", provider: "mock", model: "mock-v1", promptTokens: 10, completionTokens: 10, costUsd: 0.0005};
        },
    };
    const halted = await runAgentPipeline({
        roomId: "acme:docs:pipe-kill",
        tenantId: "acme",
        projectId: "docs",
        prompt: "Draft section",
        llmProvider: killLlm,
        proposals,
        leases,
        agentRuns,
        threads,
        auditLog,
    });
    assert.equal(halted.haltedByKillSwitch, true);
    assert.equal(halted.verdict, "halted");
    assert.equal(halted.stages.length, 1);
    assert.equal(halted.reviewThread, null);
});

test("Cloud server POST /v1/rooms/:id/agent-pipeline & GET /v1/audit-logs?format=csv export work end-to-end", async () => {
    const app = await createCloudServer({
        jwtSecret: "pipeline-jwt-secret",
        apiKeys: [{key: "sk_live_pipe_admin", tenantId: "acme", projectId: "docs", admin: true}],
    });
    const bound = await app.listen(0, "127.0.0.1");
    try {
        const authRes = await fetch(`${bound.url}/v1/rooms/spec-pipe/authorize`, {
            method: "POST",
            headers: {"content-type": "application/json", authorization: "Bearer sk_live_pipe_admin"},
            body: JSON.stringify({actor: "alice", role: "write"}),
        });
        assert.equal(authRes.status, 200);
        const {token} = (await authRes.json()) as {token: string};

        const {createDocSyncAiClient} = await import("../../doc-sync-widget/src/ai-client.ts");
        const ai = createDocSyncAiClient({serverUrl: bound.url, roomId: "spec-pipe", token, actor: "alice"});
        const pipe = await ai.runAgentPipeline("Draft Q4 compliance summary", {
            originalText: "Compliance section pending.",
            refineOnCritique: true,
        });
        assert.ok(pipe.pipelineId.startsWith("pipe_"));
        assert.equal(pipe.stages.length, 2);
        assert.ok(pipe.proposal.id);
        assert.ok(pipe.reviewThread?.id);

        const csvRes = await fetch(`${bound.url}/v1/audit-logs?format=csv&action=agent.pipeline.completed`, {
            headers: {authorization: "Bearer sk_live_pipe_admin"},
        });
        assert.equal(csvRes.status, 200);
        assert.match(csvRes.headers.get("content-type") ?? "", /text\/csv/);
        const csv = await csvRes.text();
        assert.match(csv, /^id,occurredAt,tenantId,projectId,actor,action,targetId,metadata\n/);
        assert.match(csv, /agent\.pipeline\.completed/);

        const escaped = formatAuditLogsCsv([{
            id: "aud_1",
            tenantId: "acme",
            projectId: "docs",
            actor: 'alice "admin", ops',
            action: "agent.pipeline.completed",
            targetId: "prop_1",
            metadata: {note: "hello, \"world\""},
            occurredAt: Date.UTC(2026, 0, 1),
        }]);
        assert.match(escaped, /"alice ""admin"", ops"/);
    } finally {
        await app.close();
    }
});
