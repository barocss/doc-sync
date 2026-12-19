import test from "node:test";
import assert from "node:assert/strict";
import {Doc} from "../src/crdt/doc.ts";
import type {Schema} from "../src/crdt/schema.ts";
import {
    DurableHubStore,
    POSTGRES_STORAGE_SCHEMA_SQL,
    PostgresStorageAdapter,
    buildPostgresBinaryStorageMigrationSql,
    buildPostgresStorageSchemaSql,
    decodeBinaryDurableRecord,
    decodeBinaryHubCheckpoint,
    encodeBinaryDurableRecord,
    encodeBinaryHubCheckpoint,
    parsePostgresBytea,
} from "../src/server/index.ts";
import type {SqlExecutor, SqlQueryResult} from "../src/server/index.ts";

const SCHEMA: Schema = {
    root: "document",
    marks: ["bold"],
    nodes: {
        document: {shape: "flow", children: ["paragraph"], default: "paragraph"},
        paragraph: {shape: "text"},
    },
};

function toPgHexBytea(bytes: Uint8Array): string {
    let hex = "\\x";
    for (let i = 0; i < bytes.byteLength; i += 1) {
        hex += bytes[i].toString(16).padStart(2, "0");
    }
    return hex;
}

class InMemoryPostgresMock implements SqlExecutor {
    readonly executedSql: string[] = [];
    readonly checkpoints = new Map<string, {epoch: string; server_seq: number; payload: string; payload_bin: unknown}>();
    readonly records = new Map<string, Array<{seq: number; payload: string; payload_bin: unknown}>>();
    private nextSeq = 1;
    txCount = 0;
    returnByteaAsPgHex = false;

    async query<Row = Record<string, unknown>>(sql: string, params: readonly unknown[] = []): Promise<SqlQueryResult<Row>> {
        const normalized = sql.replace(/\s+/g, " ").trim();
        this.executedSql.push(normalized);

        if (normalized.startsWith("CREATE TABLE") || normalized.startsWith("ALTER TABLE")) {
            return {rows: []};
        }
        if (normalized.startsWith("SELECT payload, payload_bin FROM") && normalized.includes("checkpoints")) {
            const docId = String(params[0]);
            const row = this.checkpoints.get(docId);
            if (!row) return {rows: []};
            const bin = this.returnByteaAsPgHex && row.payload_bin instanceof Uint8Array
                ? toPgHexBytea(row.payload_bin)
                : row.payload_bin;
            return {rows: [{payload: row.payload, payload_bin: bin}] as Row[]};
        }
        if (normalized.startsWith("SELECT payload FROM") && normalized.includes("checkpoints")) {
            const docId = String(params[0]);
            const row = this.checkpoints.get(docId);
            return {rows: (row ? [{payload: row.payload}] : []) as Row[]};
        }
        if (normalized.startsWith("SELECT payload, payload_bin FROM") && normalized.includes("records")) {
            const docId = String(params[0]);
            const rows = (this.records.get(docId) ?? []).map(item => ({
                payload: item.payload,
                payload_bin: this.returnByteaAsPgHex && item.payload_bin instanceof Uint8Array
                    ? toPgHexBytea(item.payload_bin)
                    : item.payload_bin,
            }));
            return {rows: rows as Row[]};
        }
        if (normalized.startsWith("SELECT payload FROM") && normalized.includes("records")) {
            const docId = String(params[0]);
            const rows = (this.records.get(docId) ?? []).map(item => ({payload: item.payload}));
            return {rows: rows as Row[]};
        }
        if (normalized.startsWith("INSERT INTO") && normalized.includes("records")) {
            const docId = String(params[0]);
            const payload = String(params[1]);
            const payloadBin = normalized.includes("payload_bin") ? params[2] ?? null : null;
            const list = this.records.get(docId) ?? [];
            list.push({seq: this.nextSeq++, payload, payload_bin: payloadBin});
            this.records.set(docId, list);
            return {rows: []};
        }
        if (normalized.startsWith("INSERT INTO") && normalized.includes("checkpoints")) {
            const docId = String(params[0]);
            const epoch = String(params[1]);
            const serverSeq = Number(params[2]);
            const payload = String(params[3]);
            const payloadBin = normalized.includes("payload_bin") ? params[4] ?? null : null;
            this.checkpoints.set(docId, {epoch, server_seq: serverSeq, payload, payload_bin: payloadBin});
            return {rows: []};
        }
        if (normalized.startsWith("DELETE FROM") && normalized.includes("records")) {
            const docId = String(params[0]);
            this.records.delete(docId);
            return {rows: []};
        }
        if (normalized.startsWith("DELETE FROM") && normalized.includes("checkpoints")) {
            const docId = String(params[0]);
            this.checkpoints.delete(docId);
            return {rows: []};
        }
        throw new Error(`Unexpected SQL in mock: ${normalized}`);
    }

    async transaction<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
        this.txCount++;
        return fn(this);
    }

    recordCount(docId: string): number {
        return this.records.get(docId)?.length ?? 0;
    }
}

test("PostgresStorageAdapter ensures schema, persists WAL, compacts checkpoints, and recovers across restarts", async () => {
    assert.equal(POSTGRES_STORAGE_SCHEMA_SQL.length, 2);
    assert.throws(() => buildPostgresStorageSchemaSql("bad-prefix!"), /Invalid Postgres tablePrefix/);
    assert.equal(buildPostgresBinaryStorageMigrationSql("cloud_").length, 2);

    const mockSql = new InMemoryPostgresMock();
    const adapter = new PostgresStorageAdapter({sql: mockSql, tablePrefix: "cloud_"});
    await adapter.ensureSchema();
    assert.equal(mockSql.executedSql.filter(s => s.startsWith("CREATE TABLE")).length, 2);

    const store1 = new DurableHubStore(adapter, {compactEvery: 2});
    await store1.open("doc-pg", {schema: SCHEMA});

    const doc = new Doc("alice", SCHEMA);
    const op1 = doc.edit([{op: "insert", at: [0, 0], content: "Hi"}]).ops;
    const op2 = doc.edit([{op: "insert", at: [0, 2], content: "!"}]).ops;
    const op3 = doc.edit([{op: "insert", at: [0, 3], content: "?"}]).ops;

    await store1.mutate("doc-pg", hub => {
        hub.submit({actor: "alice", seq: 1, ops: op1});
    });
    assert.equal(mockSql.recordCount("doc-pg"), 1);

    // 2nd mutation triggers automatic checkpoint compaction inside a transaction
    // (tx #1 = initial checkpoint on open, tx #2 = automatic compaction).
    await store1.mutate("doc-pg", hub => {
        hub.submit({actor: "alice", seq: 2, ops: op2});
    });
    assert.equal(mockSql.txCount, 2);
    assert.equal(mockSql.recordCount("doc-pg"), 0);

    // 3rd mutation appends to WAL after checkpoint.
    await store1.mutate("doc-pg", hub => {
        hub.submit({actor: "alice", seq: 3, ops: op3});
    });
    assert.equal(mockSql.recordCount("doc-pg"), 1);

    const originalEpoch = (await store1.open("doc-pg", {schema: SCHEMA})).epoch;

    // Simulate process restart with a fresh DurableHubStore backed by the same Postgres mock.
    const store2 = new DurableHubStore(adapter, {compactEvery: 2});
    const recovered = await store2.open("doc-pg", {schema: SCHEMA});
    assert.equal(recovered.epoch, originalEpoch);
    assert.equal(recovered.serverSeq, 3);
    const run = recovered.doc.toJSON().children?.[0]?.runs?.[0];
    assert.ok(run && "text" in run);
    assert.equal(run.text, "Hi!?");

    await adapter.delete("doc-pg");
    assert.equal(await adapter.load("doc-pg"), null);
});

test("PostgresStorageAdapter DSB1 binary checkpoints and WAL shrink BYTEA size and support pg hex wire format", async () => {
    const mockJsonSql = new InMemoryPostgresMock();
    const jsonAdapter = new PostgresStorageAdapter({
        sql: mockJsonSql,
        tablePrefix: "cloud_",
        checkpointEncoding: "json",
        walEncoding: "json",
    });
    await jsonAdapter.ensureSchema();

    const mockBinSql = new InMemoryPostgresMock();
    const binAdapter = new PostgresStorageAdapter({
        sql: mockBinSql,
        tablePrefix: "cloud_",
        checkpointEncoding: "binary",
        walEncoding: "binary",
    });
    await binAdapter.ensureSchema();
    assert.equal(mockBinSql.executedSql.filter(s => s.startsWith("ALTER TABLE")).length, 2);

    const jsonStore = new DurableHubStore(jsonAdapter, {compactEvery: 100});
    const binStore = new DurableHubStore(binAdapter, {compactEvery: 100});
    await jsonStore.open("doc-bin", {schema: SCHEMA, runCompression: true});
    await binStore.open("doc-bin", {schema: SCHEMA, runCompression: true});

    const clientDoc = new Doc("alice", SCHEMA, {runCompression: true});
    let seq = 0;
    for (let p = 0; p < 10; p += 1) {
        if (p > 0) {
            const splitOps = clientDoc.edit([{op: "split", at: [p - 1, clientDoc.toJSON().children?.[p - 1]?.runs?.[0] && "text" in clientDoc.toJSON().children![p - 1].runs![0] ? (clientDoc.toJSON().children![p - 1].runs![0] as {text: string}).text.length : 0]}]).ops;
            seq += 1;
            const s1 = seq;
            await jsonStore.mutate("doc-bin", hub => { hub.submit({actor: "alice", seq: s1, ops: splitOps}); });
            await binStore.mutate("doc-bin", hub => { hub.submit({actor: "alice", seq: s1, ops: splitOps}); });
        }
        for (let k = 0; k < 5; k += 1) {
            const chunk = `Word${k}_para${p} `;
            const curLen = p === 0 && k === 0 ? 0 : k * chunk.length;
            const insOps = clientDoc.edit([{op: "insert", at: [p, curLen], content: chunk}]).ops;
            seq += 1;
            const s2 = seq;
            await jsonStore.mutate("doc-bin", hub => { hub.submit({actor: "alice", seq: s2, ops: insOps}); });
            await binStore.mutate("doc-bin", hub => { hub.submit({actor: "alice", seq: s2, ops: insOps}); });
        }
        const boldOps = clientDoc.edit([{op: "update", at: [p, 0], length: 6, attrs: {bold: true}}]).ops;
        seq += 1;
        const s3 = seq;
        await jsonStore.mutate("doc-bin", hub => { hub.submit({actor: "alice", seq: s3, ops: boldOps}); });
        await binStore.mutate("doc-bin", hub => { hub.submit({actor: "alice", seq: s3, ops: boldOps}); });
    }

    await jsonStore.compact("doc-bin");
    await binStore.compact("doc-bin");

    const jsonCheckpointRow = mockJsonSql.checkpoints.get("doc-bin");
    const binCheckpointRow = mockBinSql.checkpoints.get("doc-bin");
    assert.ok(jsonCheckpointRow && binCheckpointRow);
    assert.ok(binCheckpointRow.payload_bin instanceof Uint8Array);

    const jsonBytes = Buffer.byteLength(jsonCheckpointRow.payload, "utf8");
    const dsb1Bytes = binCheckpointRow.payload_bin.byteLength;
    assert.ok(dsb1Bytes < jsonBytes * 0.55, `Expected DSB1 checkpoint (${dsb1Bytes} B) < 55% of JSON (${jsonBytes} B)`);

    // Verify large range delete WAL record uses TicketSpan RLE (< 100 B instead of > 100 KB JSON).
    const bulkOps = clientDoc.edit([{op: "insert", at: [0, 0], content: "x".repeat(5020)}]).ops;
    seq += 1;
    const sBulk = seq;
    await jsonStore.mutate("doc-bin", hub => { hub.submit({actor: "alice", seq: sBulk, ops: bulkOps}); });
    await binStore.mutate("doc-bin", hub => { hub.submit({actor: "alice", seq: sBulk, ops: bulkOps}); });
    await jsonStore.compact("doc-bin");
    await binStore.compact("doc-bin");

    const deleteOps = clientDoc.edit([{op: "delete", at: [0, 10], count: 5000}]).ops;
    seq += 1;
    const sDel = seq;
    await jsonStore.mutate("doc-bin", hub => {
        hub.submit({actor: "alice", seq: sDel, ops: deleteOps});
    });
    await binStore.mutate("doc-bin", hub => {
        hub.submit({actor: "alice", seq: sDel, ops: deleteOps});
    });

    const jsonWalRow = mockJsonSql.records.get("doc-bin")?.[0];
    const binWalRow = mockBinSql.records.get("doc-bin")?.[0];
    assert.ok(jsonWalRow && binWalRow);
    assert.ok(binWalRow.payload_bin instanceof Uint8Array);
    const jsonWalBytes = Buffer.byteLength(jsonWalRow.payload, "utf8");
    const binWalBytes = binWalRow.payload_bin.byteLength;
    assert.ok(binWalBytes < 100, `Expected 5k range-delete DSB1 WAL (${binWalBytes} B) < 100 B (JSON was ${jsonWalBytes} B)`);

    // Simulate PostgreSQL returning BYTEA columns as `\x...` hex wire strings across restart.
    mockBinSql.returnByteaAsPgHex = true;
    const recoveredStore = new DurableHubStore(binAdapter, {compactEvery: 100});
    const recoveredHub = await recoveredStore.open("doc-bin", {schema: SCHEMA, runCompression: true});
    assert.equal(recoveredHub.serverSeq, seq);
    assert.deepEqual(recoveredHub.doc.toJSON(), clientDoc.toJSON());

    // Direct codec roundtrip assertions
    const checkpointRoundtrip = decodeBinaryHubCheckpoint(encodeBinaryHubCheckpoint(recoveredHub.checkpoint()));
    assert.equal(checkpointRoundtrip.serverSeq, seq);
    const walRoundtrip = decodeBinaryDurableRecord(encodeBinaryDurableRecord({gc: 42}));
    assert.deepEqual(walRoundtrip, {gc: 42});
    assert.deepEqual(parsePostgresBytea("\\x44534231"), new Uint8Array([0x44, 0x53, 0x42, 0x31]));
});

test("PostgresStorageAdapter transparently upgrades legacy JSONB checkpoints and WAL rows to DSB1 binary", async () => {
    const mockSql = new InMemoryPostgresMock();
    const legacyAdapter = new PostgresStorageAdapter({
        sql: mockSql,
        tablePrefix: "upgrade_",
        checkpointEncoding: "json",
        walEncoding: "json",
    });
    await legacyAdapter.ensureSchema();

    const legacyStore = new DurableHubStore(legacyAdapter, {compactEvery: 10});
    await legacyStore.open("doc-rolling", {schema: SCHEMA});

    const doc = new Doc("bob", SCHEMA);
    const op1 = doc.edit([{op: "insert", at: [0, 0], content: "Legacy "}]).ops;
    const op2 = doc.edit([{op: "insert", at: [0, 7], content: "WAL"}]).ops;

    await legacyStore.mutate("doc-rolling", hub => {
        hub.submit({actor: "bob", seq: 1, ops: op1});
    });
    await legacyStore.compact("doc-rolling");
    await legacyStore.mutate("doc-rolling", hub => {
        hub.submit({actor: "bob", seq: 2, ops: op2});
    });

    // Legacy rows have payload_bin = null.
    assert.equal(mockSql.checkpoints.get("doc-rolling")?.payload_bin, null);
    assert.equal(mockSql.records.get("doc-rolling")?.[0]?.payload_bin, null);

    // Upgrade pod boots with checkpointEncoding: "binary" & walEncoding: "binary".
    const binaryAdapter = new PostgresStorageAdapter({
        sql: mockSql,
        tablePrefix: "upgrade_",
        checkpointEncoding: "binary",
        walEncoding: "binary",
    });
    await binaryAdapter.ensureSchema();

    const upgradedStore = new DurableHubStore(binaryAdapter, {compactEvery: 10});
    const upgradedHub = await upgradedStore.open("doc-rolling", {schema: SCHEMA});
    assert.equal(upgradedHub.serverSeq, 2);

    const op3 = doc.edit([{op: "insert", at: [0, 10], content: " -> Binary!"}]).ops;
    await upgradedStore.mutate("doc-rolling", hub => {
        hub.submit({actor: "bob", seq: 3, ops: op3});
    });
    await upgradedStore.compact("doc-rolling");

    const upgradedRow = mockSql.checkpoints.get("doc-rolling");
    assert.ok(upgradedRow?.payload_bin instanceof Uint8Array);
    const descriptor = JSON.parse(upgradedRow.payload) as {format: string; serverSeq: number};
    assert.equal(descriptor.format, "dsb1-hub-checkpoint-v1");
    assert.equal(descriptor.serverSeq, 3);

    const postUpgradeStore = new DurableHubStore(binaryAdapter, {compactEvery: 10});
    const finalHub = await postUpgradeStore.open("doc-rolling", {schema: SCHEMA});
    const run = finalHub.doc.toJSON().children?.[0]?.runs?.[0];
    assert.ok(run && "text" in run);
    assert.equal(run.text, "Legacy WAL -> Binary!");
});
