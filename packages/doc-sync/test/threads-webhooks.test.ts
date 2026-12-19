import test from "node:test";
import assert from "node:assert/strict";
import {GuardError} from "@barocss/doc-sync/server";
import {
    MemoryThreadStore,
    WebhookDispatcher,
    extractMentions,
    signWebhookPayload,
    verifyWebhookSignature,
} from "../../doc-sync-cloud/src/index.ts";

test("MemoryThreadStore manages anchor-bound threads, mentions, reactions, author permissions, and status", async () => {
    let clock = 1_700_000_000_000;
    const store = new MemoryThreadStore({now: () => (clock += 1000)});

    assert.deepEqual(extractMentions("Hi @bob and @carol_1, cc @bob"), ["bob", "carol_1"]);

    const thread = await store.createThread({
        roomId: "acme:docs:room-1",
        actor: "alice",
        body: "Please check this sentence @bob",
        anchor: {anchor: "A@12", focus: "A@24"},
    });
    assert.equal(thread.status, "open");
    assert.deepEqual(thread.anchor, {anchor: "A@12", focus: "A@24"});
    assert.equal(thread.comments.length, 1);
    assert.deepEqual(thread.comments[0].mentions, ["bob"]);

    // Bob replies and reacts.
    const reply = await store.addComment({
        roomId: "acme:docs:room-1",
        threadId: thread.id,
        actor: "bob",
        body: "Looks good to me!",
    });
    const reacted = await store.toggleReaction("acme:docs:room-1", thread.id, reply.id, "alice", "👍");
    assert.deepEqual(reacted.reactions["👍"], ["alice"]);
    const unreacted = await store.toggleReaction("acme:docs:room-1", thread.id, reply.id, "alice", "👍");
    assert.equal(unreacted.reactions["👍"], undefined);

    // Non-author cannot edit or delete Bob's comment.
    await assert.rejects(
        () => store.editComment("acme:docs:room-1", thread.id, reply.id, "alice", "hacked"),
        (err: unknown) => err instanceof GuardError && err.status === 403,
    );
    await assert.rejects(
        () => store.deleteComment("acme:docs:room-1", thread.id, reply.id, "alice"),
        (err: unknown) => err instanceof GuardError && err.status === 403,
    );

    // Author can edit and soft-delete.
    const edited = await store.editComment("acme:docs:room-1", thread.id, reply.id, "bob", "Updated @alice");
    assert.deepEqual(edited.mentions, ["alice"]);
    assert.ok(edited.editedAt !== null);

    const deleted = await store.deleteComment("acme:docs:room-1", thread.id, reply.id, "bob");
    assert.equal(deleted.body, "");
    assert.ok(deleted.deletedAt !== null);

    // Resolve thread and filter listThreads by status.
    const resolved = await store.setThreadStatus("acme:docs:room-1", thread.id, "alice", "resolved");
    assert.equal(resolved.status, "resolved");
    assert.equal(resolved.resolvedBy, "alice");
    assert.equal((await store.listThreads("acme:docs:room-1", {status: "open"})).length, 0);
    assert.equal((await store.listThreads("acme:docs:room-1", {status: "resolved"})).length, 1);
    // Strict room isolation.
    assert.equal((await store.listThreads("globex:docs:room-1")).length, 0);
});

test("signWebhookPayload and verifyWebhookSignature enforce HMAC-SHA256 and replay tolerance", async () => {
    const secret = "whsec_test_signing_key";
    const body = JSON.stringify({event: "thread.created", threadId: "th_1"});
    const ts = 1_700_000_000;

    const {signature} = await signWebhookPayload(body, secret, ts);
    assert.equal(await verifyWebhookSignature(body, signature, secret, {nowSec: () => ts + 100}), true);
    // Tampered body fails.
    assert.equal(await verifyWebhookSignature(body + " ", signature, secret, {nowSec: () => ts + 100}), false);
    // Wrong secret fails.
    assert.equal(await verifyWebhookSignature(body, signature, "whsec_wrong", {nowSec: () => ts + 100}), false);
    // Expired timestamp beyond tolerance fails.
    assert.equal(await verifyWebhookSignature(body, signature, secret, {nowSec: () => ts + 400, toleranceSec: 300}), false);
});

test("WebhookDispatcher signs deliveries, retries with backoff, and isolates dead letters", async () => {
    let nowMs = 1_700_000_000_000;
    const receivedHeaders: Array<{url: string; headers: Record<string, string>; body: string}> = [];
    let acmeFailuresLeft = 1;

    const dispatcher = new WebhookDispatcher({
        now: () => nowMs,
        backoffMs: [10_000, 60_000],
        subscriptions: [
            {
                id: "sub-acme",
                tenantId: "acme",
                projectId: "docs",
                url: "https://acme.example/webhooks",
                secret: "whsec_acme",
                events: ["comment.created"],
            },
            {
                id: "sub-dead",
                tenantId: "acme",
                projectId: "docs",
                url: "https://dead.example/webhooks",
                secret: "whsec_dead",
                events: ["comment.created"],
            },
            {
                id: "sub-other-tenant",
                tenantId: "globex",
                url: "https://globex.example/webhooks",
                secret: "whsec_globex",
                events: ["comment.created"],
            },
        ],
        fetchImpl: async (url, init) => {
            receivedHeaders.push({url, headers: init.headers, body: init.body});
            if (url.includes("dead.example")) {
                return {ok: false, status: 503};
            }
            if (acmeFailuresLeft > 0) {
                acmeFailuresLeft -= 1;
                return {ok: false, status: 500};
            }
            return {ok: true, status: 200};
        },
    });

    const queued = dispatcher.enqueue({
        id: "evt_1",
        type: "comment.created",
        tenantId: "acme",
        projectId: "docs",
        roomId: "room-1",
        occurredAt: nowMs,
        data: {threadId: "th_1", actor: "alice", mentions: ["bob"]},
    });
    // Only acme's 2 subscriptions match; globex is isolated.
    assert.equal(queued.length, 2);

    // Attempt 1: both fail (500 and 503) -> scheduled for +10_000ms.
    const r1 = await dispatcher.deliverDue(nowMs);
    assert.equal(r1.every(d => d.status === "pending" && d.attempts === 1), true);

    // Verify recipient can validate HMAC signature on the delivered payload.
    const firstAcmeReq = receivedHeaders.find(r => r.url.includes("acme.example"))!;
    const sigOk = await verifyWebhookSignature(firstAcmeReq.body, firstAcmeReq.headers["x-doc-sync-signature"], "whsec_acme", {
        nowSec: () => Math.floor(nowMs / 1000),
    });
    assert.equal(sigOk, true);

    // Before backoff elapses, nothing is due.
    assert.equal((await dispatcher.deliverDue(nowMs + 5_000)).length, 0);

    // Attempt 2 (+10s): acme succeeds (200), dead.example fails again (scheduled +60s).
    nowMs += 10_000;
    const r2 = await dispatcher.deliverDue(nowMs);
    assert.equal(r2.find(d => d.subscriptionId === "sub-acme")?.status, "delivered");
    assert.equal(r2.find(d => d.subscriptionId === "sub-dead")?.status, "pending");

    // Attempt 3 (+60s): dead.example exhausts backoff schedule -> dead_letter.
    nowMs += 60_000;
    const r3 = await dispatcher.deliverDue(nowMs);
    assert.equal(r3.length, 1);
    assert.equal(r3[0].status, "dead_letter");
    assert.equal(dispatcher.listDeliveries({status: "dead_letter"}).length, 1);
});
