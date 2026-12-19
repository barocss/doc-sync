import test from "node:test";
import assert from "node:assert/strict";
import {Client} from "../src/client/index.ts";
import type {SqlExecutor} from "../src/server/index.ts";
import {
    PLAN_QUOTAS,
    PostgresApiKeyStore,
    PostgresAuditLogStore,
    PostgresThreadStore,
    PostgresWebhookOutbox,
    QuotaEnforcer,
    UsageMeter,
    buildPostgresCollabSchemaSql,
    buildPostgresControlPlaneSchemaSql,
    createAgentParticipant,
    signStripeWebhookPayload,
    verifyStripeWebhookSignature,
} from "../../doc-sync-cloud/src/index.ts";
import {WebSocketTransport} from "../src/sync/index.ts";
import {createCloudServer, DEFAULT_CLOUD_SCHEMA} from "../../../apps/cloud-server/src/server.ts";

async function waitFor(predicate: () => boolean, timeoutMs = 2500): Promise<void> {
    const start = Date.now();
    while (!predicate()) {
        if (Date.now() - start > timeoutMs) {
            throw new Error("Timed out waiting for condition");
        }
        await new Promise(resolve => setTimeout(resolve, 15));
    }
}

function readFirstText(client: Client): string {
    const run = client.model().children?.[0]?.runs?.[0];
    return run && "text" in run ? run.text : "";
}

test("QuotaEnforcer enforces connection and thread limits and surfaces quota status in /v1/desk/overview", async () => {
    const meter = new UsageMeter();
    const quota = new QuotaEnforcer({
        defaultPlan: "free",
        plans: {
            acme: {plan: "starter", maxConcurrentConnections: 1, maxThreadsPerRoom: 1, maxWebhooks: 1},
            enterpriseCo: "enterprise",
        },
        meter,
    });

    assert.equal(PLAN_QUOTAS.free.maxConcurrentConnections, 20);
    assert.equal(quota.getQuota("enterpriseCo").maxConcurrentConnections, Number.POSITIVE_INFINITY);
    assert.throws(() => quota.assertWebhookAllowed("acme", 1), /quota_webhooks_exceeded|webhook limit/i);

    const app = await createCloudServer({
        jwtSecret: "quota-test-jwt-secret",
        apiKeys: [{key: "sk_live_acme", tenantId: "acme", projectId: "docs"}],
        meter,
        quota,
    });
    const bound = await app.listen(0, "127.0.0.1");

    const mint = async (actor: string) => {
        const res = await fetch(`${bound.url}/v1/rooms/q-room/authorize`, {
            method: "POST",
            headers: {"content-type": "application/json", authorization: "Bearer sk_live_acme"},
            body: JSON.stringify({actor, roles: ["read", "write"]}),
        });
        return ((await res.json()) as {token: string}).token;
    };

    const aliceToken = await mint("alice");
    const bobToken = await mint("bob");

    const bobErrors: Array<{status: number; code: string}> = [];
    const alice = new Client({
        schema: DEFAULT_CLOUD_SCHEMA,
        actor: "alice",
        transport: new WebSocketTransport({
            url: bound.wsUrl,
            docId: "q-room",
            actor: "alice",
            token: aliceToken,
            reconnect: false,
        }),
    });
    const bob = new Client({
        schema: DEFAULT_CLOUD_SCHEMA,
        actor: "bob",
        transport: new WebSocketTransport({
            url: bound.wsUrl,
            docId: "q-room",
            actor: "bob",
            token: bobToken,
            reconnect: false,
            onError: err => bobErrors.push({status: err.status, code: err.code}),
        }),
    });

    try {
        alice.connect();
        await waitFor(() => meter.currentConnections("acme", "docs") === 1);

        // Second connection should be rejected with 429 quota_connections_exceeded.
        bob.connect();
        await waitFor(() => bobErrors.length >= 1);
        assert.equal(bobErrors[0].status, 429);
        assert.equal(bobErrors[0].code, "quota_connections_exceeded");

        // First thread succeeds; second thread hits 429 quota_threads_exceeded.
        const firstThread = await fetch(`${bound.url}/v1/rooms/q-room/threads`, {
            method: "POST",
            headers: {"content-type": "application/json", authorization: `Bearer ${aliceToken}`},
            body: JSON.stringify({body: "Thread 1"}),
        });
        assert.equal(firstThread.status, 201);

        const secondThread = await fetch(`${bound.url}/v1/rooms/q-room/threads`, {
            method: "POST",
            headers: {"content-type": "application/json", authorization: `Bearer ${aliceToken}`},
            body: JSON.stringify({body: "Thread 2"}),
        });
        assert.equal(secondThread.status, 429);
        const secondErr = (await secondThread.json()) as {error: string};
        assert.equal(secondErr.error, "quota_threads_exceeded");

        // /v1/desk/overview exposes remaining quota for the tenant.
        const deskRes = await fetch(`${bound.url}/v1/desk/overview`, {
            headers: {authorization: "Bearer sk_live_acme"},
        });
        assert.equal(deskRes.status, 200);
        const desk = (await deskRes.json()) as {
            quota: {plan: string; limits: {maxConcurrentConnections: number}; usage: {liveConnections: number}; remaining: {connections: number}};
        };
        assert.equal(desk.quota.plan, "starter");
        assert.equal(desk.quota.limits.maxConcurrentConnections, 1);
        assert.equal(desk.quota.usage.liveConnections, 1);
        assert.equal(desk.quota.remaining.connections, 0);
    } finally {
        alice.disconnect();
        bob.disconnect();
        await app.close();
    }
});

function createMockCollabSql(): SqlExecutor & {ddlCalls: string[]} {
    const threads = new Map<string, Record<string, unknown>>();
    const comments = new Map<string, Record<string, unknown>>();
    const subs = new Map<string, Record<string, unknown>>();
    const deliveries = new Map<string, Record<string, unknown>>();
    const ddlCalls: string[] = [];

    const sql: SqlExecutor & {ddlCalls: string[]} = {
        ddlCalls,
        async query<Row = Record<string, unknown>>(text: string, params: readonly unknown[] = []) {
            const normalized = text.replace(/\s+/g, " ").trim();
            if (normalized.startsWith("CREATE TABLE")) {
                ddlCalls.push(normalized);
                return {rows: []};
            }
            if (normalized.startsWith("INSERT INTO doc_sync_threads")) {
                const [id, room_id, anchor_json, created_by, created_at] = params;
                threads.set(String(id), {
                    id,
                    room_id,
                    anchor_json,
                    status: "open",
                    created_by,
                    created_at,
                    resolved_at: null,
                    resolved_by: null,
                });
                return {rows: []};
            }
            if (normalized.startsWith("INSERT INTO doc_sync_thread_comments")) {
                const [id, thread_id, room_id, actor, body, mentions_json, created_at] = params;
                comments.set(String(id), {
                    id,
                    thread_id,
                    room_id,
                    actor,
                    body,
                    mentions_json,
                    reactions_json: "{}",
                    created_at,
                    edited_at: null,
                    deleted_at: null,
                });
                return {rows: []};
            }
            if (normalized.startsWith("SELECT * FROM doc_sync_threads WHERE room_id = $1 AND id = $2")) {
                const [room_id, id] = params;
                const row = threads.get(String(id));
                return {rows: row && row.room_id === room_id ? [row as Row] : []};
            }
            if (normalized.startsWith("SELECT * FROM doc_sync_threads WHERE room_id = $1 AND status = $2")) {
                const [room_id, status] = params;
                return {
                    rows: [...threads.values()]
                        .filter(r => r.room_id === room_id && r.status === status)
                        .sort((a, b) => Number(a.created_at) - Number(b.created_at)) as Row[],
                };
            }
            if (normalized.startsWith("SELECT * FROM doc_sync_threads WHERE room_id = $1")) {
                const [room_id] = params;
                return {
                    rows: [...threads.values()]
                        .filter(r => r.room_id === room_id)
                        .sort((a, b) => Number(a.created_at) - Number(b.created_at)) as Row[],
                };
            }
            if (normalized.startsWith("SELECT * FROM doc_sync_thread_comments WHERE room_id = $1 AND thread_id = $2 AND id = $3")) {
                const [room_id, thread_id, id] = params;
                const row = comments.get(String(id));
                return {rows: row && row.room_id === room_id && row.thread_id === thread_id ? [row as Row] : []};
            }
            if (normalized.startsWith("SELECT * FROM doc_sync_thread_comments WHERE room_id = $1 AND thread_id = $2")) {
                const [room_id, thread_id] = params;
                return {
                    rows: [...comments.values()]
                        .filter(r => r.room_id === room_id && r.thread_id === thread_id)
                        .sort((a, b) => Number(a.created_at) - Number(b.created_at)) as Row[],
                };
            }
            if (normalized.startsWith("SELECT * FROM doc_sync_thread_comments WHERE room_id = $1")) {
                const [room_id] = params;
                return {
                    rows: [...comments.values()]
                        .filter(r => r.room_id === room_id)
                        .sort((a, b) => Number(a.created_at) - Number(b.created_at)) as Row[],
                };
            }
            if (normalized.startsWith("UPDATE doc_sync_thread_comments SET body = $1, mentions_json = $2, edited_at = $3")) {
                const [body, mentions_json, edited_at, , , id] = params;
                const row = comments.get(String(id))!;
                row.body = body;
                row.mentions_json = mentions_json;
                row.edited_at = edited_at;
                return {rows: []};
            }
            if (normalized.startsWith("UPDATE doc_sync_thread_comments SET body = '', mentions_json = '[]', deleted_at = $1")) {
                const [deleted_at, , , id] = params;
                const row = comments.get(String(id))!;
                row.body = "";
                row.mentions_json = "[]";
                row.deleted_at = deleted_at;
                return {rows: []};
            }
            if (normalized.startsWith("UPDATE doc_sync_thread_comments SET reactions_json = $1")) {
                const [reactions_json, , , id] = params;
                const row = comments.get(String(id))!;
                row.reactions_json = reactions_json;
                return {rows: []};
            }
            if (normalized.startsWith("UPDATE doc_sync_threads SET status = $1")) {
                const [status, resolved_at, resolved_by, , id] = params;
                const row = threads.get(String(id))!;
                row.status = status;
                row.resolved_at = resolved_at;
                row.resolved_by = resolved_by;
                return {rows: []};
            }
            if (normalized.startsWith("INSERT INTO doc_sync_webhook_subscriptions")) {
                const [id, tenant_id, project_id, url, secret, events_json, enabled] = params;
                subs.set(String(id), {id, tenant_id, project_id, url, secret, events_json, enabled});
                return {rows: []};
            }
            if (normalized.startsWith("SELECT id FROM doc_sync_webhook_subscriptions WHERE id = $1")) {
                const row = subs.get(String(params[0]));
                return {rows: row ? ([{id: row.id}] as Row[]) : []};
            }
            if (normalized.startsWith("DELETE FROM doc_sync_webhook_subscriptions WHERE id = $1")) {
                subs.delete(String(params[0]));
                return {rows: []};
            }
            if (normalized.startsWith("SELECT * FROM doc_sync_webhook_subscriptions")) {
                const tenantFilter = params[0];
                return {
                    rows: [...subs.values()].filter(r => !tenantFilter || r.tenant_id === tenantFilter) as Row[],
                };
            }
            if (normalized.startsWith("INSERT INTO doc_sync_webhook_deliveries")) {
                const [id, subscription_id, tenant_id, event_json, url, attempts, status, last_status_code, last_error, next_attempt_at, delivered_at] = params;
                deliveries.set(String(id), {
                    id,
                    subscription_id,
                    tenant_id,
                    event_json,
                    url,
                    attempts,
                    status,
                    last_status_code,
                    last_error,
                    next_attempt_at,
                    delivered_at,
                });
                return {rows: []};
            }
            if (normalized.startsWith("SELECT * FROM doc_sync_webhook_deliveries")) {
                let rows = [...deliveries.values()];
                if (normalized.includes("status = $1") && normalized.includes("tenant_id = $2")) {
                    rows = rows.filter(r => r.status === params[0] && r.tenant_id === params[1]);
                } else if (normalized.includes("status = $1")) {
                    rows = rows.filter(r => r.status === params[0]);
                } else if (normalized.includes("tenant_id = $1")) {
                    rows = rows.filter(r => r.tenant_id === params[0]);
                }
                return {rows: rows as Row[]};
            }
            throw new Error(`Unhandled mock SQL: ${normalized}`);
        },
        async transaction<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
            return fn(sql);
        },
    };
    return sql;
}

test("PostgresThreadStore and PostgresWebhookOutbox persist threads, comments, reactions, and webhook outbox records", async () => {
    const ddl = buildPostgresCollabSchemaSql();
    assert.equal(ddl.includes("CREATE TABLE IF NOT EXISTS doc_sync_threads"), true);
    assert.equal(ddl.includes("CREATE TABLE IF NOT EXISTS doc_sync_webhook_deliveries"), true);

    const sql = createMockCollabSql();
    const threads = new PostgresThreadStore({sql, now: () => 1_700_000_000_000});
    await threads.ensureSchema();

    const created = await threads.createThread({
        roomId: "acme:docs:spec-1",
        actor: "alice",
        body: "Check clause @bob",
        anchor: {anchor: "A@1", focus: "A@9"},
    });
    assert.equal(created.comments[0].mentions[0], "bob");

    const reply = await threads.addComment({
        roomId: "acme:docs:spec-1",
        threadId: created.id,
        actor: "bob",
        body: "Looks good!",
    });
    const edited = await threads.editComment("acme:docs:spec-1", created.id, reply.id, "bob", "Looks great @alice!");
    assert.equal(edited.mentions[0], "alice");

    const reacted = await threads.toggleReaction("acme:docs:spec-1", created.id, reply.id, "alice", "👍");
    assert.deepEqual(reacted.reactions["👍"], ["alice"]);

    await assert.rejects(
        () => threads.editComment("acme:docs:spec-1", created.id, reply.id, "alice", "hijack"),
        /Only the comment author/,
    );

    const resolved = await threads.setThreadStatus("acme:docs:spec-1", created.id, "bob", "resolved");
    assert.equal(resolved.status, "resolved");

    const listed = await threads.listThreads("acme:docs:spec-1", {status: "resolved"});
    assert.equal(listed.length, 1);
    assert.equal(listed[0].comments.length, 2);

    const deleted = await threads.deleteComment("acme:docs:spec-1", created.id, reply.id, "bob");
    assert.equal(deleted.body, "");
    assert.equal(deleted.deletedAt !== null, true);

    // Webhook outbox persistence
    const outbox = new PostgresWebhookOutbox({sql});
    await outbox.ensureSchema();
    await outbox.saveSubscription({
        id: "sub-1",
        tenantId: "acme",
        projectId: "docs",
        url: "https://acme.example/hook",
        secret: "whsec_1",
        events: ["thread.created"],
    });
    const subs = await outbox.listSubscriptions("acme");
    assert.equal(subs.length, 1);
    assert.equal(subs[0].url, "https://acme.example/hook");

    await outbox.saveDelivery({
        id: "whd_1",
        subscriptionId: "sub-1",
        event: {
            id: "evt_1",
            type: "thread.created",
            tenantId: "acme",
            projectId: "docs",
            roomId: "spec-1",
            occurredAt: 1_700_000_000_000,
            data: {threadId: created.id},
        },
        url: "https://acme.example/hook",
        attempts: 1,
        status: "delivered",
        lastStatusCode: 200,
        lastError: null,
        nextAttemptAt: 1_700_000_000_000,
        deliveredAt: 1_700_000_000_100,
    });
    const delivered = await outbox.listDeliveries({status: "delivered", tenantId: "acme"});
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0].lastStatusCode, 200);

    // Deleting subscription removes it durably from outbox
    assert.equal(await outbox.deleteSubscription("sub-1"), true);
    assert.equal(await outbox.deleteSubscription("sub-1"), false);
    assert.equal((await outbox.listSubscriptions("acme")).length, 0);
});

test("AgentParticipant streams CRDT edits live and replies to @mentions in anchor threads", async () => {
    const app = await createCloudServer({
        jwtSecret: "agent-sdk-jwt-secret",
        apiKeys: [{key: "sk_live_acme", tenantId: "acme", projectId: "docs"}],
    });
    const bound = await app.listen(0, "127.0.0.1");

    const mint = async (actor: string) => {
        const res = await fetch(`${bound.url}/v1/rooms/ai-doc/authorize`, {
            method: "POST",
            headers: {"content-type": "application/json", authorization: "Bearer sk_live_acme"},
            body: JSON.stringify({actor, roles: ["read", "write"]}),
        });
        return ((await res.json()) as {token: string}).token;
    };

    const humanToken = await mint("alice");
    const agentToken = await mint("agent-copilot");

    const human = new Client({
        schema: DEFAULT_CLOUD_SCHEMA,
        actor: "alice",
        transport: new WebSocketTransport({
            url: bound.wsUrl,
            docId: "ai-doc",
            actor: "alice",
            token: humanToken,
            reconnect: false,
        }),
    });

    const agent = createAgentParticipant({
        serverUrl: bound.url,
        roomId: "ai-doc",
        agentId: "agent-copilot",
        name: "DocSync AI",
        token: agentToken,
    });

    try {
        human.connect();
        agent.connect();
        await waitFor(() => app.handler.connectionCount === 2);
        await new Promise(resolve => setTimeout(resolve, 40));

        human.edit([{op: "insert", at: [0, 0], content: "Draft: "}]);
        await waitFor(() => agent.getText() === "Draft: ");

        async function* fakeLlmStream(): AsyncGenerator<string> {
            yield "Hello ";
            yield "from ";
            yield "AI!";
        }
        const streamed = await agent.streamInsert(fakeLlmStream(), {delayMs: 5});
        assert.equal(streamed, "Hello from AI!");
        await waitFor(() => readFirstText(human) === "Draft: Hello from AI!");

        // Human creates a thread mentioning @agent-copilot.
        const threadRes = await fetch(`${bound.url}/v1/rooms/ai-doc/threads`, {
            method: "POST",
            headers: {"content-type": "application/json", authorization: `Bearer ${humanToken}`},
            body: JSON.stringify({
                body: "Hey @agent-copilot please summarize this",
                anchor: {anchor: "A@1", focus: "A@5"},
            }),
        });
        assert.equal(threadRes.status, 201);

        const replies = await agent.respondToMentions(({comment}) => `Summary for "${comment.body}"`);
        assert.equal(replies.length, 1);
        assert.equal(replies[0].actor, "agent-copilot");
        assert.equal(replies[0].body.includes("Summary for"), true);

        // Idempotent second scan produces no duplicate replies.
        const secondPass = await agent.respondToMentions(() => "Duplicate");
        assert.equal(secondPass.length, 0);
    } finally {
        human.disconnect();
        agent.disconnect();
        await app.close();
    }
});

function createMockControlPlaneSql(): SqlExecutor {
    const keys = new Map<string, Record<string, unknown>>();
    const audits: Array<Record<string, unknown>> = [];

    const sql: SqlExecutor = {
        async query<Row = Record<string, unknown>>(text: string, params: readonly unknown[] = []) {
            const normalized = text.replace(/\s+/g, " ").trim();
            if (normalized.startsWith("CREATE TABLE")) {
                return {rows: []};
            }
            if (normalized.startsWith("SELECT 1 AS exists_flag FROM doc_sync_api_keys")) {
                return {rows: keys.size > 0 ? ([{exists_flag: 1}] as Row[]) : []};
            }
            if (normalized.startsWith("SELECT * FROM doc_sync_api_keys WHERE key_hash = $1")) {
                const hash = String(params[0]);
                const row = [...keys.values()].find(r => r.key_hash === hash);
                return {rows: row ? [row as Row] : []};
            }
            if (normalized.startsWith("SELECT * FROM doc_sync_api_keys WHERE id = $1 AND tenant_id = $2")) {
                const [id, tenant_id] = params;
                const row = keys.get(String(id));
                return {rows: row && row.tenant_id === tenant_id ? [row as Row] : []};
            }
            if (normalized.startsWith("SELECT * FROM doc_sync_api_keys WHERE id = $1")) {
                const row = keys.get(String(params[0]));
                return {rows: row ? [row as Row] : []};
            }
            if (normalized.startsWith("SELECT * FROM doc_sync_api_keys WHERE tenant_id = $1")) {
                const tenant_id = params[0];
                return {
                    rows: [...keys.values()]
                        .filter(r => r.tenant_id === tenant_id)
                        .sort((a, b) => Number(b.created_at) - Number(a.created_at)) as Row[],
                };
            }
            if (normalized.startsWith("SELECT * FROM doc_sync_api_keys ORDER BY")) {
                return {
                    rows: [...keys.values()].sort((a, b) => Number(b.created_at) - Number(a.created_at)) as Row[],
                };
            }
            if (normalized.startsWith("INSERT INTO doc_sync_api_keys")) {
                const [id, name, prefix, key_hash, tenant_id, project_id, admin, created_at] = params;
                const dup = [...keys.values()].some(r => r.key_hash === key_hash);
                if (!dup) {
                    keys.set(String(id), {
                        id,
                        name,
                        prefix,
                        key_hash,
                        tenant_id,
                        project_id,
                        admin,
                        created_at,
                        revoked_at: null,
                        last_used_at: null,
                    });
                }
                return {rows: []};
            }
            if (normalized.startsWith("UPDATE doc_sync_api_keys SET last_used_at = $1 WHERE id = $2")) {
                const [last_used_at, id] = params;
                const row = keys.get(String(id));
                if (row) row.last_used_at = last_used_at;
                return {rows: []};
            }
            if (normalized.startsWith("UPDATE doc_sync_api_keys SET revoked_at = $1 WHERE id = $2")) {
                const [revoked_at, id] = params;
                const row = keys.get(String(id));
                if (row) row.revoked_at = revoked_at;
                return {rows: []};
            }
            if (normalized.startsWith("INSERT INTO doc_sync_audit_logs")) {
                const [id, tenant_id, project_id, actor, action, target_id, metadata_json, occurred_at] = params;
                audits.push({id, tenant_id, project_id, actor, action, target_id, metadata_json, occurred_at});
                return {rows: []};
            }
            if (normalized.startsWith("SELECT * FROM doc_sync_audit_logs")) {
                let rows = [...audits];
                let idx = 0;
                if (normalized.includes("tenant_id = $")) {
                    const tenant = params[idx++];
                    rows = rows.filter(r => r.tenant_id === tenant);
                }
                if (normalized.includes("action = $")) {
                    const action = params[idx++];
                    rows = rows.filter(r => r.action === action);
                }
                const limit = Number(params[idx]);
                rows.sort((a, b) => Number(b.occurred_at) - Number(a.occurred_at));
                return {rows: rows.slice(0, limit) as Row[]};
            }
            throw new Error(`Unhandled control-plane mock SQL: ${normalized}`);
        },
        async transaction<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
            return fn(sql);
        },
    };
    return sql;
}

test("PostgresApiKeyStore and PostgresAuditLogStore persist keys, rotations, revocations, and audit logs end-to-end", async () => {
    const ddl = buildPostgresControlPlaneSchemaSql();
    assert.equal(ddl.includes("CREATE TABLE IF NOT EXISTS doc_sync_api_keys"), true);
    assert.equal(ddl.includes("CREATE TABLE IF NOT EXISTS doc_sync_audit_logs"), true);

    let clock = 1_700_000_000_000;
    const sql = createMockControlPlaneSql();
    const apiKeyStore = new PostgresApiKeyStore({sql, now: () => (clock += 10)});
    const auditLog = new PostgresAuditLogStore({sql, now: () => (clock += 10)});
    await apiKeyStore.ensureSchema();
    await auditLog.ensureSchema();

    assert.equal(await apiKeyStore.hasKeys(), false);

    // Idempotent seed on restart
    const seeded1 = await apiKeyStore.seedKey({key: "sk_live_pg_acme", tenantId: "acme", projectId: "docs", name: "boot"});
    const seeded2 = await apiKeyStore.seedKey({key: "sk_live_pg_acme", tenantId: "acme", projectId: "docs", name: "boot"});
    assert.equal(seeded1.id, seeded2.id);
    assert.equal(await apiKeyStore.hasKeys(), true);

    // Wire Postgres-backed control plane stores directly into CloudServer
    const app = await createCloudServer({
        jwtSecret: "pg-cp-jwt-secret",
        apiKeyStore,
        auditLog,
    });
    const bound = await app.listen(0, "127.0.0.1");

    try {
        // Create a new key via HTTP
        const createRes = await fetch(`${bound.url}/v1/keys`, {
            method: "POST",
            headers: {"content-type": "application/json", authorization: "Bearer sk_live_pg_acme"},
            body: JSON.stringify({name: "ci-deploy"}),
        });
        assert.equal(createRes.status, 201);
        const created = (await createRes.json()) as {key: {id: string; name: string}; rawKey: string};
        assert.equal(created.key.name, "ci-deploy");
        assert.equal(created.rawKey.startsWith("sk_live_"), true);

        // Rotate the newly created key via HTTP
        const rotateRes = await fetch(`${bound.url}/v1/keys/${created.key.id}/rotate`, {
            method: "POST",
            headers: {authorization: `Bearer ${created.rawKey}`},
        });
        assert.equal(rotateRes.status, 200);
        const rotated = (await rotateRes.json()) as {key: {id: string}; rawKey: string};
        assert.notEqual(rotated.key.id, created.key.id);

        // Old rotated key is immediately rejected
        const oldCheck = await fetch(`${bound.url}/v1/keys`, {
            headers: {authorization: `Bearer ${created.rawKey}`},
        });
        assert.equal(oldCheck.status, 401);

        // Replacement key works and updates lastUsedAt
        const newCheck = await fetch(`${bound.url}/v1/keys`, {
            headers: {authorization: `Bearer ${rotated.rawKey}`},
        });
        assert.equal(newCheck.status, 200);
        const listed = (await newCheck.json()) as {keys: Array<{id: string; lastUsedAt: number | null}>};
        const activeEntry = listed.keys.find(k => k.id === rotated.key.id);
        assert.ok(activeEntry && activeEntry.lastUsedAt !== null);

        // Revoke replacement key
        const revokeRes = await fetch(`${bound.url}/v1/keys/${rotated.key.id}`, {
            method: "DELETE",
            headers: {authorization: "Bearer sk_live_pg_acme"},
        });
        assert.equal(revokeRes.status, 200);

        // Verify persisted audit logs with action filter
        const auditRes = await fetch(`${bound.url}/v1/audit-logs?action=api_key.rotated`, {
            headers: {authorization: "Bearer sk_live_pg_acme"},
        });
        assert.equal(auditRes.status, 200);
        const auditBody = (await auditRes.json()) as {entries: Array<{action: string; targetId: string}>};
        assert.equal(auditBody.entries.length, 1);
        assert.equal(auditBody.entries[0].action, "api_key.rotated");
        assert.equal(auditBody.entries[0].targetId, created.key.id);
    } finally {
        await app.close();
    }
});

test("Stripe billing webhook verifies Stripe-Signature, upgrades/downgrades tenant QuotaEnforcer plans, deduplicates replays, and logs audits", async () => {
    const secret = "whsec_stripe_test_signing_secret";
    const samplePayload = JSON.stringify({id: "evt_sig_1", type: "ping"});
    const nowSec = Math.floor(Date.now() / 1000);
    const validSig = await signStripeWebhookPayload(samplePayload, secret, nowSec);
    assert.equal(await verifyStripeWebhookSignature(samplePayload, validSig, secret, {nowSec}), true);
    assert.equal(await verifyStripeWebhookSignature(`${samplePayload} `, validSig, secret, {nowSec}), false);
    assert.equal(await verifyStripeWebhookSignature(samplePayload, validSig, secret, {nowSec: nowSec + 600, toleranceSec: 300}), false);

    const app = await createCloudServer({
        jwtSecret: "stripe-billing-jwt-secret",
        apiKeys: [{key: "sk_live_acme", tenantId: "acme", projectId: "docs"}],
        stripeWebhookSecret: secret,
        stripePriceToPlan: {
            price_starter_monthly: "starter",
            price_pro_monthly: "pro",
        },
    });
    const bound = await app.listen(0, "127.0.0.1");

    const sendStripeEvent = async (event: Record<string, unknown>, sigOverride?: string) => {
        const raw = JSON.stringify(event);
        const sig = sigOverride ?? (await signStripeWebhookPayload(raw, secret));
        return fetch(`${bound.url}/v1/billing/stripe/webhook`, {
            method: "POST",
            headers: {"content-type": "application/json", "stripe-signature": sig},
            body: raw,
        });
    };

    try {
        // Initial plan is free (maxWebhooks: 1).
        const initialDesk = (await (await fetch(`${bound.url}/v1/desk/overview`, {
            headers: {authorization: "Bearer sk_live_acme"},
        })).json()) as {quota: {plan: string; limits: {maxWebhooks: number}}};
        assert.equal(initialDesk.quota.plan, "free");
        assert.equal(initialDesk.quota.limits.maxWebhooks, 1);

        // Invalid signature is rejected with 400.
        const badRes = await sendStripeEvent({id: "evt_bad", type: "customer.subscription.created"}, "t=123,v1=deadbeef");
        assert.equal(badRes.status, 400);

        // Subscription created with price_pro_monthly upgrades acme -> pro immediately.
        const upgradeEvent = {
            id: "evt_sub_pro_1",
            type: "customer.subscription.created",
            data: {
                object: {
                    id: "sub_123",
                    status: "active",
                    metadata: {tenantId: "acme", projectId: "docs"},
                    items: {data: [{price: {id: "price_pro_monthly"}}]},
                },
            },
        };
        const upgradeRes = await sendStripeEvent(upgradeEvent);
        assert.equal(upgradeRes.status, 200);
        const upgradeBody = (await upgradeRes.json()) as {received: boolean; handled: boolean; duplicate: boolean; previousPlan: string; newPlan: string};
        assert.equal(upgradeBody.received, true);
        assert.equal(upgradeBody.handled, true);
        assert.equal(upgradeBody.duplicate, false);
        assert.equal(upgradeBody.previousPlan, "free");
        assert.equal(upgradeBody.newPlan, "pro");

        // Replaying the exact same event ID is deduplicated idempotently.
        const replayRes = await sendStripeEvent(upgradeEvent);
        assert.equal(replayRes.status, 200);
        const replayBody = (await replayRes.json()) as {duplicate: boolean};
        assert.equal(replayBody.duplicate, true);

        // Desk overview immediately reflects pro tier (maxWebhooks: 25) and allows registering 2 webhooks.
        const proDesk = (await (await fetch(`${bound.url}/v1/desk/overview`, {
            headers: {authorization: "Bearer sk_live_acme"},
        })).json()) as {quota: {plan: string; limits: {maxWebhooks: number}}};
        assert.equal(proDesk.quota.plan, "pro");
        assert.equal(proDesk.quota.limits.maxWebhooks, 25);

        for (const i of [1, 2]) {
            const whRes = await fetch(`${bound.url}/v1/webhooks`, {
                method: "POST",
                headers: {"content-type": "application/json", authorization: "Bearer sk_live_acme"},
                body: JSON.stringify({url: `https://acme.example/hook-${i}`, secret: `whsec_${i}`}),
            });
            assert.equal(whRes.status, 201);
        }

        // Subscription deleted downgrades acme back to free.
        const cancelRes = await sendStripeEvent({
            id: "evt_sub_del_1",
            type: "customer.subscription.deleted",
            data: {
                object: {
                    id: "sub_123",
                    status: "canceled",
                    metadata: {tenantId: "acme", projectId: "docs"},
                },
            },
        });
        assert.equal(cancelRes.status, 200);
        const cancelBody = (await cancelRes.json()) as {previousPlan: string; newPlan: string};
        assert.equal(cancelBody.previousPlan, "pro");
        assert.equal(cancelBody.newPlan, "free");

        // Audit log contains exactly 2 billing.plan_updated entries (replay was deduplicated).
        const auditRes = await fetch(`${bound.url}/v1/audit-logs?action=billing.plan_updated`, {
            headers: {authorization: "Bearer sk_live_acme"},
        });
        assert.equal(auditRes.status, 200);
        const auditBody = (await auditRes.json()) as {entries: Array<{action: string; metadata: {newPlan: string}}>};
        assert.equal(auditBody.entries.length, 2);
        assert.equal(auditBody.entries[0].metadata.newPlan, "free");
        assert.equal(auditBody.entries[1].metadata.newPlan, "pro");
    } finally {
        await app.close();
    }
});
