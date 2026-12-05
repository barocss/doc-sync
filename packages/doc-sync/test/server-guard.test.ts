import assert from "node:assert/strict";
import {test} from "node:test";
import {
    GuardError,
    TokenBucketRateLimiter,
    assertActorBinding,
    assertJsonDepth,
    assertRole,
    createStaticTokenAuthenticator,
    extractBearerToken,
    validateChangePayload,
    validateGuardedAck,
    validateGuardedChange,
    validateGuardedPresence,
} from "../src/server/guard.ts";
import type {DocumentRole} from "../src/server/guard.ts";
import type {Change} from "../src/sync/protocol.ts";

const sampleChange = (overrides: Partial<Change> = {}): Change => ({
    actor: "alice",
    seq: 1,
    ops: [{t: "text", id: {lamport: 1, actor: "alice"}, origin: {lamport: 0, actor: "~root"}, text: "hi"}],
    ...overrides,
});

test("extractBearerToken parses Bearer header case-insensitively", () => {
    assert.equal(extractBearerToken("Bearer secret-123"), "secret-123");
    assert.equal(extractBearerToken("bearer   tok_abc "), "tok_abc");
    assert.equal(extractBearerToken("Basic abc"), null);
    assert.equal(extractBearerToken(undefined), null);
});

test("createStaticTokenAuthenticator matches docId, wildcard, and query token", async () => {
    const auth = createStaticTokenAuthenticator([
        {token: "tok-read", actor: "reader", docId: "doc-1", roles: ["read"]},
        {token: "tok-admin", actor: "admin", docId: "*", roles: ["admin"]},
    ]);

    const readCtx = await auth.authenticate({authorization: "Bearer tok-read", docId: "doc-1"});
    assert.ok(readCtx);
    assert.equal(readCtx.actor, "reader");
    assert.equal(readCtx.docId, "doc-1");
    assert.equal(readCtx.roles.has("read"), true);

    // Wrong document
    assert.equal(await auth.authenticate({authorization: "Bearer tok-read", docId: "doc-2"}), null);
    // Wrong token
    assert.equal(await auth.authenticate({authorization: "Bearer wrong", docId: "doc-1"}), null);
    // Query token fallback (for SSE) and wildcard docId
    const adminCtx = await auth.authenticate({token: "tok-admin", docId: "any-doc"});
    assert.ok(adminCtx);
    assert.equal(adminCtx.actor, "admin");
    assertRole(adminCtx, "read");
    assertRole(adminCtx, "write");
    assertRole(adminCtx, "admin");
});

test("assertRole and assertActorBinding enforce role and actor ownership", () => {
    const reader = {actor: "bob", docId: "d1", roles: new Set<DocumentRole>(["read"])};
    assertRole(reader, "read");
    assert.throws(() => assertRole(reader, "write"), (err: unknown) => err instanceof GuardError && err.status === 403 && err.code === "forbidden");

    assertActorBinding(reader, "bob");
    assert.throws(() => assertActorBinding(reader, "alice"), (err: unknown) => err instanceof GuardError && err.status === 403 && err.code === "actor_mismatch");
});

test("validateChangePayload and validateGuardedChange enforce bounds and actor binding", () => {
    const writer = {actor: "alice", docId: "d1", roles: new Set<DocumentRole>(["read", "write"])};

    validateGuardedChange(writer, sampleChange());

    // Spoofed actor
    assert.throws(
        () => validateGuardedChange(writer, sampleChange({actor: "eve"})),
        (err: unknown) => err instanceof GuardError && err.status === 403 && err.code === "actor_mismatch",
    );

    // Empty ops
    assert.throws(
        () => validateChangePayload(sampleChange({ops: []})),
        (err: unknown) => err instanceof GuardError && err.status === 400 && err.code === "invalid_ops_count",
    );

    // Exceeds maxOpsPerChange
    assert.throws(
        () => validateChangePayload(sampleChange({ops: [sampleChange().ops[0], sampleChange().ops[0]]}), {maxOpsPerChange: 1}),
        (err: unknown) => err instanceof GuardError && err.status === 400 && err.code === "invalid_ops_count",
    );

    // Exceeds maxTextOpLength
    assert.throws(
        () => validateChangePayload(sampleChange({ops: [{t: "text", id: {lamport: 1, actor: "alice"}, origin: {lamport: 0, actor: "~root"}, text: "abcdef"}]}), {maxTextOpLength: 5}),
        (err: unknown) => err instanceof GuardError && err.status === 413 && err.code === "text_op_too_large",
    );

    // Deeply nested JSON
    let deep: Record<string, unknown> = {};
    let cur = deep;
    for (let i = 0; i < 40; i += 1) {
        const next: Record<string, unknown> = {};
        cur.next = next;
        cur = next;
    }
    assert.throws(() => assertJsonDepth(deep, 16), (err: unknown) => err instanceof GuardError && err.status === 400 && err.code === "json_depth_exceeded");
});

test("validateGuardedAck and validateGuardedPresence reject spoofed actors or invalid fields", () => {
    const writer = {actor: "alice", docId: "d1", roles: new Set<DocumentRole>(["write"])};
    validateGuardedAck(writer, {actor: "alice", serverSeq: 3, pin: null});
    assert.throws(() => validateGuardedAck(writer, {actor: "bob", serverSeq: 3, pin: null}), (err: unknown) => err instanceof GuardError && err.status === 403);
    assert.throws(() => validateGuardedAck(writer, {actor: "alice", serverSeq: -1, pin: null}), (err: unknown) => err instanceof GuardError && err.status === 400);

    validateGuardedPresence(writer, {actor: "alice", name: "Alice", color: "#000", anchor: null, focus: null});
    assert.throws(() => validateGuardedPresence(writer, {actor: "bob", name: "Bob", color: "#000", anchor: null, focus: null}), (err: unknown) => err instanceof GuardError && err.status === 403);
});

test("TokenBucketRateLimiter enforces capacity, refill, retryAfterSec, and maxBuckets", () => {
    let now = 1_000;
    const limiter = new TokenBucketRateLimiter({capacity: 2, refillPerSec: 1, maxBuckets: 2}, () => now);

    limiter.consume("doc:a");
    limiter.consume("doc:a");
    assert.throws(
        () => limiter.consume("doc:a"),
        (err: unknown) => err instanceof GuardError && err.status === 429 && err.code === "rate_limited" && err.retryAfterSec === 1,
    );

    // Advance 1 second -> 1 token refilled
    now += 1_000;
    limiter.consume("doc:a");

    // LRU eviction respects maxBuckets
    limiter.consume("doc:b");
    limiter.consume("doc:c");
    assert.equal(limiter.size, 2);
});
