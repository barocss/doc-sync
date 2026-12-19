import assert from "node:assert/strict";
import {test} from "node:test";
import {Client} from "../src/index.ts";
import {
    DurableHubStore,
    MemoryRoomOwnershipFence,
    MemoryStorageAdapter,
    PostgresRoomOwnershipFence,
    PostgresStorageAdapter,
    RoomFencingError,
    WsRoomHandler,
    buildPostgresRoomFenceSchemaSql,
} from "../src/server/index.ts";
import type {SqlExecutor} from "../src/server/index.ts";
import {
    MemoryVersionStore,
    PostgresVersionStore,
    extractPlainTextFromModel,
} from "../../doc-sync-cloud/src/index.ts";
import {SOCKET_READY_STATE, WebSocketTransport} from "../src/sync/index.ts";
import type {MessageSocket} from "../src/sync/index.ts";
import {DEMO_SCHEMA} from "../../../fixtures/demo-schema.ts";

function createSocketPair(): {client: MessageSocket; server: MessageSocket; serverSent: string[]} {
    let state: number = SOCKET_READY_STATE.OPEN;
    const serverSent: string[] = [];
    const client: MessageSocket = {
        get readyState() { return state; },
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
        send(data: string) {
            if (state !== SOCKET_READY_STATE.OPEN) throw new Error("closed");
            queueMicrotask(() => { if (state === SOCKET_READY_STATE.OPEN) server.onmessage?.({data}); });
        },
        close(code = 1000, reason = "") {
            if (state === SOCKET_READY_STATE.CLOSED) return;
            state = SOCKET_READY_STATE.CLOSED;
            queueMicrotask(() => { client.onclose?.({code, reason}); server.onclose?.({code, reason}); });
        },
    };
    const server: MessageSocket = {
        get readyState() { return state; },
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
        send(data: string) {
            if (state !== SOCKET_READY_STATE.OPEN) throw new Error("closed");
            serverSent.push(data);
            queueMicrotask(() => { if (state === SOCKET_READY_STATE.OPEN) client.onmessage?.({data}); });
        },
        close(code = 1000, reason = "") {
            if (state === SOCKET_READY_STATE.CLOSED) return;
            state = SOCKET_READY_STATE.CLOSED;
            queueMicrotask(() => { server.onclose?.({code, reason}); client.onclose?.({code, reason}); });
        },
    };
    return {client, server, serverSent};
}

function createSharedPostgresState() {
    const leases = new Map<string, {doc_id: string; owner_id: string; fencing_token: number; acquired_at: number; expires_at: number}>();
    const checkpoints = new Map<string, {epoch: string; server_seq: number; payload: string}>();
    const records = new Map<string, Array<{record_seq: number; payload: string}>>();
    const versions = new Map<string, Record<string, unknown>>();
    const ddlCalls: string[] = [];

    const sql: SqlExecutor & {ddlCalls: string[]} = {
        ddlCalls,
        async query<Row = Record<string, unknown>>(text: string, params: readonly unknown[] = []) {
            const norm = text.replace(/\s+/g, " ").trim();
            if (norm.startsWith("CREATE TABLE") || norm.startsWith("CREATE INDEX") || norm.startsWith("ALTER TABLE")) {
                ddlCalls.push(norm);
                return {rows: []};
            }

            // PostgresRoomOwnershipFence SQL
            if (norm.startsWith("SELECT doc_id, owner_id, fencing_token, acquired_at, expires_at FROM doc_sync_room_leases WHERE doc_id = $1")) {
                const row = leases.get(String(params[0]));
                return {rows: row ? [{...row} as Row] : []};
            }
            if (norm.startsWith("INSERT INTO doc_sync_room_leases")) {
                const [docId, ownerId, token, acquiredAt, expiresAt] = params;
                leases.set(String(docId), {
                    doc_id: String(docId),
                    owner_id: String(ownerId),
                    fencing_token: Number(token),
                    acquired_at: Number(acquiredAt),
                    expires_at: Number(expiresAt),
                });
                return {rows: []};
            }
            if (norm.startsWith("UPDATE doc_sync_room_leases SET expires_at = $1 WHERE doc_id = $2 AND fencing_token = $3")) {
                const [expiresAt, docId, token] = params;
                const cur = leases.get(String(docId));
                if (cur && cur.fencing_token === Number(token)) {
                    cur.expires_at = Number(expiresAt);
                }
                return {rows: []};
            }
            if (norm.startsWith("UPDATE doc_sync_room_leases SET owner_id = $1, fencing_token = $2, acquired_at = $3, expires_at = $4 WHERE doc_id = $5")) {
                const [ownerId, token, acquiredAt, expiresAt, docId] = params;
                leases.set(String(docId), {
                    doc_id: String(docId),
                    owner_id: String(ownerId),
                    fencing_token: Number(token),
                    acquired_at: Number(acquiredAt),
                    expires_at: Number(expiresAt),
                });
                return {rows: []};
            }
            if (norm.startsWith("UPDATE doc_sync_room_leases SET expires_at = 0 WHERE doc_id = $1 AND owner_id = $2 AND fencing_token = $3")) {
                const [docId, ownerId, token] = params;
                const cur = leases.get(String(docId));
                if (cur && cur.owner_id === String(ownerId) && cur.fencing_token === Number(token)) {
                    cur.expires_at = 0;
                }
                return {rows: []};
            }

            // PostgresStorageAdapter SQL
            if (norm.startsWith("SELECT payload FROM doc_sync_checkpoints WHERE doc_id = $1")) {
                const cp = checkpoints.get(String(params[0]));
                return {rows: cp ? [{payload: cp.payload} as Row] : []};
            }
            if (norm.startsWith("SELECT payload FROM doc_sync_records WHERE doc_id = $1")) {
                const list = records.get(String(params[0])) ?? [];
                return {rows: list.map(r => ({payload: r.payload}) as Row)};
            }
            if (norm.startsWith("INSERT INTO doc_sync_records")) {
                const [docId, payload] = params;
                const list = records.get(String(docId)) ?? [];
                list.push({record_seq: list.length + 1, payload: String(payload)});
                records.set(String(docId), list);
                return {rows: []};
            }
            if (norm.startsWith("INSERT INTO doc_sync_checkpoints")) {
                const [docId, epoch, serverSeq, payload] = params;
                checkpoints.set(String(docId), {
                    epoch: String(epoch),
                    server_seq: Number(serverSeq),
                    payload: String(payload),
                });
                return {rows: []};
            }
            if (norm.startsWith("DELETE FROM doc_sync_records WHERE doc_id = $1")) {
                records.delete(String(params[0]));
                return {rows: []};
            }
            if (norm.startsWith("DELETE FROM doc_sync_checkpoints WHERE doc_id = $1")) {
                checkpoints.delete(String(params[0]));
                return {rows: []};
            }

            // PostgresVersionStore SQL
            if (norm.startsWith("INSERT INTO doc_sync_versions")) {
                const [id, room_id, tenant_id, project_id, label, textVal, model_json, checkpoint_json, schema_version, author, is_agent, proposal_id, created_at] = params;
                versions.set(`${room_id}::${id}`, {
                    id,
                    room_id,
                    tenant_id,
                    project_id,
                    label,
                    text: textVal,
                    model_json,
                    checkpoint_json,
                    schema_version,
                    author,
                    is_agent,
                    proposal_id,
                    created_at,
                });
                return {rows: []};
            }
            if (norm.startsWith("SELECT * FROM doc_sync_versions WHERE room_id = $1 AND id = $2")) {
                const row = versions.get(`${params[0]}::${params[1]}`);
                return {rows: row ? [row as Row] : []};
            }
            if (norm.startsWith("SELECT * FROM doc_sync_versions WHERE room_id = $1 ORDER BY")) {
                const [room_id] = params;
                const limitMatch = /LIMIT (\d+)$/.exec(norm);
                const limit = limitMatch ? Number(limitMatch[1]) : Infinity;
                const rows = [...versions.values()]
                    .filter(r => r.room_id === room_id)
                    .sort((a, b) => Number(b.created_at) - Number(a.created_at))
                    .slice(0, limit);
                return {rows: rows as Row[]};
            }

            throw new Error(`Unhandled SQL in test: ${norm}`);
        },
        async transaction<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
            return fn(sql);
        },
    };

    return {sql, leases, records, ddlCalls};
}

test("MemoryRoomOwnershipFence and WsRoomHandler prevent multi-pod Split-Brain with monotonic fencing tokens", async () => {
    let now = 1_700_000_000_000;
    const sharedStorage = new MemoryStorageAdapter();
    const sharedFence = new MemoryRoomOwnershipFence({now: () => now});

    const podA = new DurableHubStore(sharedStorage, {
        fence: sharedFence,
        ownerId: "pod-a",
        leaseTtlMs: 10_000,
    });
    const podB = new DurableHubStore(sharedStorage, {
        fence: sharedFence,
        ownerId: "pod-b",
        leaseTtlMs: 10_000,
    });

    // 1. Pod A opens room-1 -> acquires fencingToken = 1 and writes change seq 1
    const hubA1 = await podA.open("room-1", {schema: DEMO_SCHEMA});
    assert.equal(podA.fencingToken("room-1"), 1);

    const peerDoc = new Client({schema: DEMO_SCHEMA, actor: "alice"});
    const ops1 = peerDoc.edit([{op: "insert", at: [0, 0], content: "Pod A initial write"}]);
    await podA.mutate("room-1", hub => hub.submit({actor: "alice", seq: 1, ops: ops1}));
    assert.equal(hubA1.serverSeq, 1);

    // 2. While Pod A's lease is active, Pod B is blocked with 409 RoomFencingError
    await assert.rejects(
        () => podB.open("room-1", {schema: DEMO_SCHEMA}),
        (err: unknown) => err instanceof RoomFencingError && err.status === 409 && err.code === "room_fenced",
    );

    // 3. Lease expires (network partition / GC pause on Pod A) -> Pod B acquires fencingToken = 2
    now += 15_000;
    const hubB = await podB.open("room-1", {schema: DEMO_SCHEMA});
    assert.equal(podB.fencingToken("room-1"), 2);
    assert.equal(hubB.serverSeq, 1, "Pod B replays durable WAL written by Pod A");

    const ops2 = peerDoc.edit([{op: "insert", at: [0, 19], content: " + Pod B takeover"}]);
    await podB.mutate("room-1", hub => hub.submit({actor: "alice", seq: 2, ops: ops2}));
    assert.equal(hubB.serverSeq, 2);

    // 4. Stale Pod A wakes up and tries to write -> fenced BEFORE WAL append & stale hub evicted!
    const opsStale = peerDoc.edit([{op: "insert", at: [0, 0], content: "SPLIT_BRAIN "}]);
    await assert.rejects(
        () => podA.mutate("room-1", hub => hub.submit({actor: "alice", seq: 3, ops: opsStale})),
        (err: unknown) => err instanceof RoomFencingError && err.status === 409 && err.code === "room_fenced",
    );
    assert.equal(podA.peek("room-1"), undefined, "Stale in-memory hub must be evicted immediately on fence violation");
    assert.equal(podA.fencingToken("room-1"), null);

    // Verify durable storage never received Pod A's stale write
    const freshCheck = new DurableHubStore(sharedStorage);
    const reloaded = await freshCheck.open("room-1", {schema: DEMO_SCHEMA});
    assert.equal(reloaded.serverSeq, 2);
    assert.deepEqual(reloaded.doc.toJSON(), hubB.doc.toJSON());

    // 5. WsRoomHandler surfaces 409 room_fenced over WebSocket when a connected stale pod is fenced
    now += 15_000;
    const handlerA = new WsRoomHandler({store: podA, hubOptions: () => ({schema: DEMO_SCHEMA})});
    const pair = createSocketPair();
    handlerA.attach(pair.server);
    pair.client.send(JSON.stringify({type: "auth", protocol: 3, docId: "room-ws", actor: "bob", since: 0}));
    await new Promise(r => setTimeout(r, 25));
    assert.equal(podA.fencingToken("room-ws"), 1);

    // Lease expires and Pod B takes over room-ws with token 2
    now += 15_000;
    await podB.open("room-ws", {schema: DEMO_SCHEMA});
    assert.equal(podB.fencingToken("room-ws"), 2);

    // Client attached to stale Pod A sends a change -> Pod A returns 409 room_fenced, evicts stale hub, and closes socket
    const bobLocal = new Client({schema: DEMO_SCHEMA, actor: "bob"});
    const bobOps = bobLocal.edit([{op: "insert", at: [0, 0], content: "stale-ws"}]);
    pair.client.send(JSON.stringify({
        type: "change",
        requestId: "req-1",
        change: {actor: "bob", seq: 1, ops: bobOps},
    }));
    await new Promise(r => setTimeout(r, 30));

    const errorFrames = pair.serverSent
        .map(raw => JSON.parse(raw) as {type: string; requestId?: string; code?: string; status?: number})
        .filter(frame => frame.type === "error");
    assert.ok(errorFrames.some(f => f.requestId === "req-1" && f.code === "room_fenced" && f.status === 409));
    assert.equal(podA.peek("room-ws"), undefined);
    assert.equal(pair.client.readyState, SOCKET_READY_STATE.CLOSED);

    peerDoc.dispose();
    bobLocal.dispose();
});

test("PostgresRoomOwnershipFence enforces monotonic fencing tokens and blocks stale pods before WAL write", async () => {
    assert.equal(buildPostgresRoomFenceSchemaSql().includes("fencing_token BIGINT NOT NULL"), true);

    let now = 1_700_000_000_000;
    const {sql, records} = createSharedPostgresState();

    const storageA = new PostgresStorageAdapter({sql});
    const storageB = new PostgresStorageAdapter({sql});
    const fence = new PostgresRoomOwnershipFence({sql, now: () => now});
    await storageA.ensureSchema();
    await fence.ensureSchema();

    const podA = new DurableHubStore(storageA, {
        fence,
        ownerId: "pg-pod-a",
        leaseTtlMs: 10_000,
    });
    const podB = new DurableHubStore(storageB, {
        fence,
        ownerId: "pg-pod-b",
        leaseTtlMs: 10_000,
    });

    await podA.open("pg-doc", {schema: DEMO_SCHEMA});
    assert.equal(podA.fencingToken("pg-doc"), 1);

    const writer = new Client({schema: DEMO_SCHEMA, actor: "writer"});
    const ops1 = writer.edit([{op: "insert", at: [0, 0], content: "Transactional write 1"}]);
    await podA.mutate("pg-doc", hub => hub.submit({actor: "writer", seq: 1, ops: ops1}));
    assert.equal(records.get("pg-doc")?.length, 1);

    // Lease expires -> Pod B takes token 2
    now += 12_000;
    await podB.open("pg-doc", {schema: DEMO_SCHEMA});
    assert.equal(podB.fencingToken("pg-doc"), 2);

    // Stale Pod A tries to write seq 2 -> rejected before INSERT INTO doc_sync_records!
    const ops2 = writer.edit([{op: "insert", at: [0, 21], content: " (stale)"}]);
    await assert.rejects(
        () => podA.mutate("pg-doc", hub => hub.submit({actor: "writer", seq: 2, ops: ops2})),
        (err: unknown) => err instanceof RoomFencingError && err.status === 409,
    );
    assert.equal(records.get("pg-doc")?.length, 1, "Zero WAL records appended by fenced pod");
    assert.equal(podA.peek("pg-doc"), undefined);
    writer.dispose();
});

test("Rich VersionStore (Memory & Postgres) and DurableHubStore.restoreModel losslessly restore marks, headings, and tables across live clients", async () => {
    const {sql, ddlCalls} = createSharedPostgresState();
    const pgVersions = new PostgresVersionStore({sql});
    await pgVersions.ensureSchema();
    assert.ok(ddlCalls.some(ddl => ddl.includes("model_json JSONB") && ddl.includes("ALTER TABLE doc_sync_versions ADD COLUMN IF NOT EXISTS model_json JSONB")));

    const memVersions = new MemoryVersionStore();
    const storage = new MemoryStorageAdapter();
    const store = new DurableHubStore(storage);
    const handler = new WsRoomHandler({store, hubOptions: () => ({schema: DEMO_SCHEMA})});

    const connectLiveClient = (actor: string) =>
        new Client({
            schema: DEMO_SCHEMA,
            actor,
            transport: new WebSocketTransport({
                docId: "rich-room",
                actor,
                reconnect: false,
                createSocket: () => {
                    const pair = createSocketPair();
                    handler.attach(pair.server);
                    return pair.client;
                },
            }),
        });

    const alice = connectLiveClient("alice");
    const bob = connectLiveClient("bob");
    alice.connect();
    bob.connect();
    await new Promise(r => setTimeout(r, 30));

    const hub = await store.open("rich-room", {schema: DEMO_SCHEMA});

    // Apply rich edits through live client Alice: Heading + bold/italic paragraph + 2x2 table with cell backgroundColor
    alice.edit([
        {op: "update", at: [0], attrs: {type: "heading2"}},
        {op: "insert", at: [0, 0], content: [{text: "Architecture v1", marks: {bold: true}}]},
    ]);
    await new Promise(r => setTimeout(r, 20));

    const tableNode = {
        type: "table",
        children: [
            {
                type: "table-row",
                children: [
                    {
                        type: "table-cell",
                        attrs: {backgroundColor: "#eef6ff"},
                        children: [{type: "table-cell-body", children: [{type: "paragraph", runs: [{text: "Metric", marks: {bold: true}}]}]}],
                    },
                    {
                        type: "table-cell",
                        children: [{type: "table-cell-body", children: [{type: "paragraph", runs: [{text: "100k RGA", marks: {italic: true}}]}]}],
                    },
                ],
            },
            {
                type: "table-row",
                children: [
                    {
                        type: "table-cell",
                        children: [{type: "table-cell-body", children: [{type: "paragraph", runs: [{text: "Items", marks: {}}]}]}],
                    },
                    {
                        type: "table-cell",
                        children: [{type: "table-cell-body", children: [{type: "paragraph", runs: [{text: "2", marks: {bold: true}}]}]}],
                    },
                ],
            },
        ],
    };
    alice.edit([
        {
            op: "insert",
            at: [1],
            content: [
                {
                    type: "paragraph",
                    runs: [
                        {text: "Rich ", marks: {}},
                        {text: "formatted", marks: {bold: true, italic: true}},
                        {text: " body.", marks: {}},
                    ],
                },
                tableNode,
            ],
        },
    ]);
    await new Promise(r => setTimeout(r, 40));

    const v1Model = structuredClone(hub.doc.toJSON());
    const v1Checkpoint = hub.checkpoint();
    assert.deepEqual(bob.model(), v1Model);

    // Verify extractPlainTextFromModel includes heading, body, and table cells
    const summaryText = extractPlainTextFromModel(v1Model);
    assert.match(summaryText, /Architecture v1/);
    assert.match(summaryText, /Rich formatted body\./);
    assert.match(summaryText, /Metric\t100k RGA/);

    // Save rich version snapshot into BOTH MemoryVersionStore and PostgresVersionStore
    const savedMem = await memVersions.createVersion({
        roomId: "rich-room",
        label: "v1-release",
        author: "alice",
        model: v1Model,
        checkpoint: v1Checkpoint,
        schemaVersion: hub.schemaVersion,
    });
    const savedPg = await pgVersions.createVersion({
        roomId: "rich-room",
        label: "v1-release",
        author: "alice",
        model: v1Model,
        checkpoint: v1Checkpoint,
        schemaVersion: hub.schemaVersion,
    });

    const loadedPg = await pgVersions.getVersion("rich-room", savedPg.id);
    assert.ok(loadedPg);
    assert.deepEqual(loadedPg.model, v1Model);
    assert.equal(loadedPg.checkpoint?.serverSeq, v1Checkpoint.serverSeq);
    assert.equal(loadedPg.schemaVersion, hub.schemaVersion);
    assert.equal(loadedPg.text, summaryText);
    assert.deepEqual(savedMem.model, v1Model);

    // Bob performs destructive edits: deletes table & formatted paragraph and overwrites heading with plain text
    bob.edit([
        {op: "delete", at: [1], count: 2},
        {op: "update", at: [0], attrs: {type: "paragraph"}},
        {op: "delete", at: [0, 0], count: 15},
        {op: "insert", at: [0, 0], content: "corrupted plain text"},
    ]);
    await new Promise(r => setTimeout(r, 40));
    assert.notDeepEqual(alice.model(), v1Model);

    // Lossless CRDT restore via DurableHubStore.restoreModel using persisted rich NodeJSON!
    const restoredResult = await store.restoreModel("rich-room", loadedPg.model!, {
        actor: "~version-restore",
        hubOptions: {schema: DEMO_SCHEMA},
    });
    assert.equal(restoredResult.changed, true);
    assert.ok(restoredResult.opCount > 0);
    await new Promise(r => setTimeout(r, 40));

    // Heading level 2, bold/italic runs, and 2x2 table with cell backgroundColor are 100% restored on ALL live clients!
    assert.deepEqual(hub.doc.toJSON(), v1Model);
    assert.deepEqual(alice.model(), v1Model);
    assert.deepEqual(bob.model(), v1Model);

    // Idempotent second restore produces 0 ops
    const noopRestore = await store.restoreModel("rich-room", loadedPg.model!, {
        hubOptions: {schema: DEMO_SCHEMA},
    });
    assert.equal(noopRestore.changed, false);
    assert.equal(noopRestore.opCount, 0);

    alice.clearHistory();
    bob.clearHistory();
    alice.disconnect();
    bob.disconnect();
    alice.dispose();
    bob.dispose();
});

test("DurableHubStore.closeAll releases all held room leases on graceful pod shutdown for immediate pod handoff", async () => {
    const now = 1_700_000_000_000;
    const {sql} = createSharedPostgresState();
    const storageA = new PostgresStorageAdapter({sql});
    const storageB = new PostgresStorageAdapter({sql});
    const fence = new PostgresRoomOwnershipFence({sql, now: () => now});
    await storageA.ensureSchema();
    await fence.ensureSchema();

    const podA = new DurableHubStore(storageA, {fence, ownerId: "pod-1", leaseTtlMs: 30_000});
    const podB = new DurableHubStore(storageB, {fence, ownerId: "pod-2", leaseTtlMs: 30_000});

    await podA.open("room-alpha", {schema: DEMO_SCHEMA});
    await podA.open("room-beta", {schema: DEMO_SCHEMA});
    assert.equal(podA.fencingToken("room-alpha"), 1);
    assert.equal(podA.fencingToken("room-beta"), 1);

    // Before closeAll(), podB cannot take over while 30s TTL has not elapsed
    await assert.rejects(() => podB.open("room-alpha", {schema: DEMO_SCHEMA}), RoomFencingError);

    // Graceful shutdown of podA releases all room leases immediately (0ms elapsed)
    await podA.closeAll();
    assert.equal(podA.fencingToken("room-alpha"), null);
    assert.equal(podA.fencingToken("room-beta"), null);

    // podB immediately acquires monotonically incremented fencingToken = 2 without waiting 30s
    await podB.open("room-alpha", {schema: DEMO_SCHEMA});
    await podB.open("room-beta", {schema: DEMO_SCHEMA});
    assert.equal(podB.fencingToken("room-alpha"), 2);
    assert.equal(podB.fencingToken("room-beta"), 2);
    await podB.closeAll();
});
