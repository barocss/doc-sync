import test from "node:test";
import assert from "node:assert/strict";
import {Client} from "../../../packages/doc-sync/src/client/index.ts";
import {WebSocketTransport} from "../../../packages/doc-sync/src/sync/index.ts";
import {createCloudServer, DEFAULT_CLOUD_SCHEMA} from "../src/server.ts";

const DATABASE_URL = process.env.DATABASE_URL?.trim();

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
    const start = Date.now();
    while (!predicate()) {
        if (Date.now() - start > timeoutMs) {
            throw new Error("Timed out waiting for condition");
        }
        await new Promise(resolve => setTimeout(resolve, 20));
    }
}

function readDocText(client: Client): string {
    const run = client.model().children?.[0]?.runs?.[0];
    return run && "text" in run ? run.text : "";
}

test(
    "PostgreSQL 16 E2E: persists CRDT rooms, threads, webhooks, API keys, audit logs, and Desk sessions across server restarts",
    {skip: !DATABASE_URL ? "DATABASE_URL is not set; skipping live PostgreSQL 16 E2E test" : false},
    async () => {
        const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
        const roomId = `pg-e2e-room-${suffix}`;
        const tenantId = `tenant_${suffix}`;
        const projectId = "e2e";
        const seedKey = `sk_live_pg_${suffix}`;
        const jwtSecret = `pg-e2e-jwt-secret-${suffix}`;
        const sessionSecret = `pg-e2e-session-secret-${suffix}`;

        let sessionCookie = "";
        let persistedKeyRaw = "";
        let revokedKeyRaw = "";
        let createdThreadId = "";
        let createdSubId = "";
        let createdProposalId = "";
        let createdRunId = "";

        // ---- Phase 1: Boot first cloud-server instance against real Postgres 16 ----
        const app1 = await createCloudServer({
            databaseUrl: DATABASE_URL,
            jwtSecret,
            sessionSecret,
            apiKeys: [{key: seedKey, tenantId, projectId}],
            compactEvery: 2,
        });
        assert.equal(app1.storageKind, "postgres");
        const bound1 = await app1.listen(0, "127.0.0.1");

        try {
            // 1. Health check confirms postgres storage
            const health = (await (await fetch(`${bound1.url}/healthz`)).json()) as {status: string; storage: string};
            assert.equal(health.status, "ok");
            assert.equal(health.storage, "postgres");

            // 2. Channel Desk HttpOnly session login
            const loginRes = await fetch(`${bound1.url}/v1/desk/login`, {
                method: "POST",
                headers: {"content-type": "application/json"},
                body: JSON.stringify({apiKey: seedKey}),
            });
            assert.equal(loginRes.status, 200);
            const setCookie = loginRes.headers.get("set-cookie") ?? "";
            assert.equal(setCookie.includes("HttpOnly"), true);
            sessionCookie = setCookie.split(";")[0];

            const overview1 = await fetch(`${bound1.url}/v1/desk/overview`, {headers: {cookie: sessionCookie}});
            assert.equal(overview1.status, 200);

            // 3. Mint Room JWT and persist CRDT edits over live WebSocket
            const authRes = await fetch(`${bound1.url}/v1/rooms/${encodeURIComponent(roomId)}/authorize`, {
                method: "POST",
                headers: {"content-type": "application/json", cookie: sessionCookie},
                body: JSON.stringify({actor: "alice", roles: ["read", "write"], ttlSec: 300}),
            });
            assert.equal(authRes.status, 200);
            const {token: roomJwt} = (await authRes.json()) as {token: string};

            const transport1 = new WebSocketTransport({url: bound1.wsUrl, docId: roomId, actor: "alice", token: roomJwt});
            const alice = new Client({
                schema: DEFAULT_CLOUD_SCHEMA,
                actor: "alice",
                transport: transport1,
            });
            alice.connect();
            try {
                await waitFor(() => app1.handler.connectionCount === 1);
                await new Promise(resolve => setTimeout(resolve, 40));
                alice.edit([{op: "insert", at: [0, 0], content: "Persisted in PostgreSQL 16!"}]);
                // Allow WAL/checkpoint flush to Postgres
                await new Promise(resolve => setTimeout(resolve, 120));
            } finally {
                alice.disconnect();
            }

            // 4. Create anchor-bound thread + comment
            const threadRes = await fetch(`${bound1.url}/v1/rooms/${encodeURIComponent(roomId)}/threads`, {
                method: "POST",
                headers: {"content-type": "application/json", authorization: `Bearer ${roomJwt}`},
                body: JSON.stringify({
                    body: "Review Postgres durability @bob",
                    anchor: {anchor: "sel:0", focus: "sel:9"},
                }),
            });
            assert.equal(threadRes.status, 201);
            const {thread} = (await threadRes.json()) as {thread: {id: string}};
            createdThreadId = thread.id;

            const commentRes = await fetch(
                `${bound1.url}/v1/rooms/${encodeURIComponent(roomId)}/threads/${encodeURIComponent(createdThreadId)}/comments`,
                {
                    method: "POST",
                    headers: {"content-type": "application/json", authorization: `Bearer ${roomJwt}`},
                    body: JSON.stringify({body: "Verified across restart!"}),
                },
            );
            assert.equal(commentRes.status, 201);

            // 5. Register webhook subscription persisted in PostgresWebhookOutbox
            const whRes = await fetch(`${bound1.url}/v1/webhooks`, {
                method: "POST",
                headers: {"content-type": "application/json", cookie: sessionCookie},
                body: JSON.stringify({
                    url: "https://pg-e2e.example/hooks/docsync",
                    secret: "whsec_pg_e2e_secret",
                    events: ["thread.created", "comment.created"],
                }),
            });
            assert.equal(whRes.status, 201);
            const {subscription} = (await whRes.json()) as {subscription: {id: string}};
            createdSubId = subscription.id;

            // 6. Create, rotate, and revoke API keys
            const key1Res = await fetch(`${bound1.url}/v1/keys`, {
                method: "POST",
                headers: {"content-type": "application/json", cookie: sessionCookie},
                body: JSON.stringify({name: "pg-durable-key"}),
            });
            assert.equal(key1Res.status, 201);
            const key1 = (await key1Res.json()) as {key: {id: string}; rawKey: string};
            persistedKeyRaw = key1.rawKey;

            const key2Res = await fetch(`${bound1.url}/v1/keys`, {
                method: "POST",
                headers: {"content-type": "application/json", cookie: sessionCookie},
                body: JSON.stringify({name: "pg-revoked-key"}),
            });
            assert.equal(key2Res.status, 201);
            const key2 = (await key2Res.json()) as {key: {id: string}; rawKey: string};
            revokedKeyRaw = key2.rawKey;

            const revokeRes = await fetch(`${bound1.url}/v1/keys/${encodeURIComponent(key2.key.id)}`, {
                method: "DELETE",
                headers: {cookie: sessionCookie},
            });
            assert.equal(revokeRes.status, 200);

            // 7. Create durable AI proposal and AI agent run in Postgres 16
            const propRes = await fetch(`${bound1.url}/v1/rooms/${encodeURIComponent(roomId)}/proposals`, {
                method: "POST",
                headers: {"content-type": "application/json", authorization: `Bearer ${roomJwt}`},
                body: JSON.stringify({
                    model: "gemini-2.5-pro",
                    originalText: "PostgreSQL 16!",
                    proposedText: "PostgreSQL 16 (Durable AI SaaS)!",
                    rationale: "Persist AI proposals across restart",
                    confidence: 0.95,
                }),
            });
            assert.equal(propRes.status, 201);
            createdProposalId = ((await propRes.json()) as {proposal: {id: string}}).proposal.id;

            const runRes = await fetch(`${bound1.url}/v1/rooms/${encodeURIComponent(roomId)}/agent-runs`, {
                method: "POST",
                headers: {"content-type": "application/json", authorization: `Bearer ${roomJwt}`},
                body: JSON.stringify({model: "gemini-2.5-pro", task: "PG16 durability check"}),
            });
            assert.equal(runRes.status, 201);
            createdRunId = ((await runRes.json()) as {run: {id: string}}).run.id;
            await fetch(`${bound1.url}/v1/rooms/${encodeURIComponent(roomId)}/agent-runs/${encodeURIComponent(createdRunId)}`, {
                method: "PATCH",
                headers: {"content-type": "application/json", authorization: `Bearer ${roomJwt}`},
                body: JSON.stringify({status: "completed", promptTokens: 512, completionTokens: 128, costUsd: 0.0025}),
            });
        } finally {
            await app1.close();
        }

        // ---- Phase 2: Boot brand-new cloud-server instance on the SAME Postgres 16 DB ----
        const app2 = await createCloudServer({
            databaseUrl: DATABASE_URL,
            jwtSecret,
            sessionSecret,
            // Intentionally do NOT pass apiKeys here — keys must load from Postgres!
        });
        assert.equal(app2.storageKind, "postgres");
        const bound2 = await app2.listen(0, "127.0.0.1");

        try {
            // 1. Pre-restart Desk HttpOnly session cookie still authenticates after reboot
            const overview2 = await fetch(`${bound2.url}/v1/desk/overview`, {headers: {cookie: sessionCookie}});
            assert.equal(overview2.status, 200);

            // 2. Persisted API key still works; revoked API key is still rejected
            const validKeyCheck = await fetch(`${bound2.url}/v1/keys`, {
                headers: {authorization: `Bearer ${persistedKeyRaw}`},
            });
            assert.equal(validKeyCheck.status, 200);

            const revokedKeyCheck = await fetch(`${bound2.url}/v1/keys`, {
                headers: {authorization: `Bearer ${revokedKeyRaw}`},
            });
            assert.equal(revokedKeyCheck.status, 401);

            // 3. Webhook subscription automatically reloaded from Postgres on startup
            const whListRes = await fetch(`${bound2.url}/v1/webhooks`, {headers: {cookie: sessionCookie}});
            assert.equal(whListRes.status, 200);
            const whList = (await whListRes.json()) as {subscriptions: Array<{id: string; url: string}>};
            assert.equal(whList.subscriptions.some(s => s.id === createdSubId && s.url === "https://pg-e2e.example/hooks/docsync"), true);

            // 4. CRDT room document recovers exact text from Postgres WAL/checkpoint
            const authRes2 = await fetch(`${bound2.url}/v1/rooms/${encodeURIComponent(roomId)}/authorize`, {
                method: "POST",
                headers: {"content-type": "application/json", cookie: sessionCookie},
                body: JSON.stringify({actor: "bob", roles: ["read", "write"], ttlSec: 300}),
            });
            assert.equal(authRes2.status, 200);
            const {token: roomJwt2} = (await authRes2.json()) as {token: string};

            const transport2 = new WebSocketTransport({url: bound2.wsUrl, docId: roomId, actor: "bob", token: roomJwt2});
            const bob = new Client({
                schema: DEFAULT_CLOUD_SCHEMA,
                actor: "bob",
                transport: transport2,
            });
            bob.connect();
            try {
                await waitFor(() => readDocText(bob) === "Persisted in PostgreSQL 16!");
                assert.equal(readDocText(bob), "Persisted in PostgreSQL 16!");
            } finally {
                bob.disconnect();
            }

            // 5. Anchor-bound threads and comments survived restart
            const threadsAfterRes = await fetch(`${bound2.url}/v1/rooms/${encodeURIComponent(roomId)}/threads`, {
                headers: {authorization: `Bearer ${roomJwt2}`},
            });
            assert.equal(threadsAfterRes.status, 200);
            const {threads} = (await threadsAfterRes.json()) as {
                threads: Array<{id: string; comments: Array<{body: string}>; anchor: {anchor: string; focus: string} | null}>;
            };
            const recoveredThread = threads.find(t => t.id === createdThreadId);
            assert.ok(recoveredThread, "Thread should survive server restart in Postgres");
            assert.equal(recoveredThread.comments.length, 2);
            assert.equal(recoveredThread.comments[1].body, "Verified across restart!");
            assert.deepEqual(recoveredThread.anchor, {anchor: "sel:0", focus: "sel:9"});

            // 6. AI proposals and AI agent runs survived cold server restart in Postgres 16
            const propsAfterRes = await fetch(`${bound2.url}/v1/rooms/${encodeURIComponent(roomId)}/proposals`, {
                headers: {authorization: `Bearer ${roomJwt2}`},
            });
            assert.equal(propsAfterRes.status, 200);
            const {proposals} = (await propsAfterRes.json()) as {proposals: Array<{id: string; proposedText: string; status: string}>};
            const recoveredProposal = proposals.find(p => p.id === createdProposalId);
            assert.ok(recoveredProposal, "AI proposal should survive restart in Postgres");
            assert.equal(recoveredProposal.proposedText, "PostgreSQL 16 (Durable AI SaaS)!");
            assert.equal(recoveredProposal.status, "pending");

            const runsAfterRes = await fetch(`${bound2.url}/v1/rooms/${encodeURIComponent(roomId)}/agent-runs`, {
                headers: {authorization: `Bearer ${roomJwt2}`},
            });
            assert.equal(runsAfterRes.status, 200);
            const {runs} = (await runsAfterRes.json()) as {runs: Array<{id: string; promptTokens: number; status: string}>};
            const recoveredRun = runs.find(r => r.id === createdRunId);
            assert.ok(recoveredRun, "AI agent run should survive restart in Postgres");
            assert.equal(recoveredRun.promptTokens, 512);
            assert.equal(recoveredRun.status, "completed");

            // 7. Audit logs survived restart
            const auditRes = await fetch(`${bound2.url}/v1/audit-logs?limit=50`, {headers: {cookie: sessionCookie}});
            assert.equal(auditRes.status, 200);
            const {entries} = (await auditRes.json()) as {entries: Array<{action: string}>};
            const actions = new Set(entries.map(e => e.action));
            assert.equal(actions.has("desk.login"), true);
            assert.equal(actions.has("webhook.created"), true);
            assert.equal(actions.has("api_key.created"), true);
            assert.equal(actions.has("api_key.revoked"), true);

            // 8. Logout clears cookie cleanly
            const logoutRes = await fetch(`${bound2.url}/v1/desk/logout`, {
                method: "POST",
                headers: {cookie: sessionCookie},
            });
            assert.equal(logoutRes.status, 200);
            assert.equal((logoutRes.headers.get("set-cookie") ?? "").includes("Max-Age=0"), true);
        } finally {
            await app2.close();
        }
    },
);

test(
    "PostgreSQL 16 Multi-Pod E2E: LISTEN/NOTIFY fans out live SSE room events from Pod A to Pod B",
    {skip: !DATABASE_URL ? "DATABASE_URL is not set; skipping live PostgreSQL 16 Multi-Pod E2E test" : false},
    async () => {
        const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
        const roomId = `pg-multipod-${suffix}`;
        const seedKey = `sk_live_mp_${suffix}`;
        const jwtSecret = `pg-mp-secret-${suffix}`;

        const podA = await createCloudServer({
            databaseUrl: DATABASE_URL,
            jwtSecret,
            apiKeys: [{key: seedKey, tenantId: `mp_${suffix}`, projectId: "prod"}],
        });
        const podB = await createCloudServer({
            databaseUrl: DATABASE_URL,
            jwtSecret,
        });
        const boundA = await podA.listen(0, "127.0.0.1");
        const boundB = await podB.listen(0, "127.0.0.1");
        const ac = new AbortController();

        try {
            const authRes = await fetch(`${boundA.url}/v1/rooms/${encodeURIComponent(roomId)}/authorize`, {
                method: "POST",
                headers: {"content-type": "application/json", authorization: `Bearer ${seedKey}`},
                body: JSON.stringify({actor: "alice", roles: ["read", "write"]}),
            });
            assert.equal(authRes.status, 200);
            const {token} = (await authRes.json()) as {token: string};

            // Client connects SSE stream to Pod B
            const sseRes = await fetch(`${boundB.url}/v1/rooms/${encodeURIComponent(roomId)}/events?token=${encodeURIComponent(token)}`, {
                signal: ac.signal,
            });
            assert.equal(sseRes.status, 200);
            const reader = sseRes.body!.getReader();
            const decoder = new TextDecoder();
            let buf = "";
            const readUntil = async (needle: string): Promise<void> => {
                const deadline = Date.now() + 3000;
                while (!buf.includes(needle)) {
                    if (Date.now() > deadline) throw new Error(`Timed out waiting for cross-pod SSE "${needle}". Got:\n${buf}`);
                    const {value, done} = await reader.read();
                    if (done) break;
                    buf += decoder.decode(value, {stream: true});
                }
            };
            await readUntil("event: connected");

            // AI agent creates a proposal on Pod A -> Pod B's SSE subscriber receives it via PostgreSQL LISTEN/NOTIFY!
            const propRes = await fetch(`${boundA.url}/v1/rooms/${encodeURIComponent(roomId)}/proposals`, {
                method: "POST",
                headers: {"content-type": "application/json", authorization: `Bearer ${token}`},
                body: JSON.stringify({proposedText: "Multi-pod Postgres LISTEN/NOTIFY works!", rationale: "Cross-pod fanout"}),
            });
            assert.equal(propRes.status, 201);

            await readUntil("event: proposal.created");
            assert.equal(buf.includes("Multi-pod Postgres LISTEN/NOTIFY works!"), true);
        } finally {
            ac.abort();
            await podA.close();
            await podB.close();
        }
    },
);

test(
    "PostgreSQL 16 E2E: multi-pod concurrent single-writer advisory locks serialize writes and enforce monotonic checkpoints",
    {skip: !DATABASE_URL && "DATABASE_URL not set; skipping real PostgreSQL E2E test"},
    async () => {
        interface PgClientLike {
            query(sql: string, params?: unknown[]): Promise<{rows: unknown[]}>;
            release(): void;
        }
        interface PgPoolLike {
            query(sql: string, params?: unknown[]): Promise<{rows: unknown[]}>;
            connect(): Promise<PgClientLike>;
            end(): Promise<void>;
        }
        const pgModName: string = "pg";
        const {Pool} = (await import(pgModName)) as {Pool: new (cfg: {connectionString?: string; max?: number}) => PgPoolLike};
        const {PostgresStorageAdapter} = await import("../../../packages/doc-sync/src/server/index.ts");
        const poolA = new Pool({connectionString: DATABASE_URL, max: 6});
        const poolB = new Pool({connectionString: DATABASE_URL, max: 6});
        const makeExec = (pool: PgPoolLike) => ({
            async query<Row = Record<string, unknown>>(sql: string, params?: readonly unknown[]) {
                const res = await pool.query(sql, params ? [...params] : undefined);
                return {rows: res.rows as Row[]};
            },
            async transaction<T>(fn: (tx: {query<Row = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<{rows: Row[]}>}) => Promise<T>) {
                const client = await pool.connect();
                try {
                    await client.query("BEGIN");
                    const res = await fn({
                        async query<Row = Record<string, unknown>>(sql: string, params?: readonly unknown[]) {
                            const q = await client.query(sql, params ? [...params] : undefined);
                            return {rows: q.rows as Row[]};
                        },
                    });
                    await client.query("COMMIT");
                    return res;
                } catch (err) {
                    await client.query("ROLLBACK").catch(() => undefined);
                    throw err;
                } finally {
                    client.release();
                }
            },
        });

        const docId = `pg-lock-race-${Date.now()}`;
        const adapterA = new PostgresStorageAdapter({sql: makeExec(poolA), advisoryLocks: true});
        const adapterB = new PostgresStorageAdapter({sql: makeExec(poolB), advisoryLocks: true});
        await adapterA.ensureSchema();

        try {
            // Race 20 concurrent appends across 2 separate Postgres pools (simulating 2 pods)
            const writers = Array.from({length: 20}, (_, i) => {
                const adapter = i % 2 === 0 ? adapterA : adapterB;
                return adapter.append(docId, {
                    kind: "change",
                    envelope: {
                        seq: i + 1,
                        change: {actor: i % 2 === 0 ? "pod-a" : "pod-b", seq: i + 1, ops: []},
                    },
                } as never);
            });
            await Promise.all(writers);

            const loaded = await adapterA.load(docId);
            assert.ok(loaded);
            assert.equal(loaded.records.length, 20, "Every concurrent cross-pod write must survive under pg_advisory_xact_lock");

            // Monotonic server_seq guard prevents a stale lagging pod from regressing a newer checkpoint
            await adapterA.saveCheckpoint(docId, {epoch: "ep-1", serverSeq: 50} as never, []);
            await adapterB.saveCheckpoint(docId, {epoch: "ep-1", serverSeq: 12} as never, []);
            const after = await adapterA.load(docId);
            assert.equal(after?.checkpoint?.serverSeq, 50, "Lagging pod checkpoint (seq 12) must not overwrite newer checkpoint (seq 50)");
        } finally {
            await adapterA.delete(docId);
            await poolA.end();
            await poolB.end();
        }
    },
);
