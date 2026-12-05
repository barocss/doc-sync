import test from "node:test";
import assert from "node:assert/strict";
import {Doc} from "../src/crdt/doc.ts";
import type {Schema} from "../src/crdt/schema.ts";
import {
    DurableHubStore,
    POSTGRES_STORAGE_SCHEMA_SQL,
    PostgresStorageAdapter,
    buildPostgresStorageSchemaSql,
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

class InMemoryPostgresMock implements SqlExecutor {
    readonly executedSql: string[] = [];
    private readonly checkpoints = new Map<string, {epoch: string; server_seq: number; payload: string}>();
    private readonly records = new Map<string, Array<{seq: number; payload: string}>>();
    private nextSeq = 1;
    txCount = 0;

    async query<Row = Record<string, unknown>>(sql: string, params: readonly unknown[] = []): Promise<SqlQueryResult<Row>> {
        const normalized = sql.replace(/\s+/g, " ").trim();
        this.executedSql.push(normalized);

        if (normalized.startsWith("CREATE TABLE")) {
            return {rows: []};
        }
        if (normalized.startsWith("SELECT payload FROM") && normalized.includes("checkpoints")) {
            const docId = String(params[0]);
            const row = this.checkpoints.get(docId);
            return {rows: (row ? [{payload: row.payload}] : []) as Row[]};
        }
        if (normalized.startsWith("SELECT payload FROM") && normalized.includes("records")) {
            const docId = String(params[0]);
            const rows = (this.records.get(docId) ?? []).map(item => ({payload: item.payload}));
            return {rows: rows as Row[]};
        }
        if (normalized.startsWith("INSERT INTO") && normalized.includes("records")) {
            const docId = String(params[0]);
            const payload = String(params[1]);
            const list = this.records.get(docId) ?? [];
            list.push({seq: this.nextSeq++, payload});
            this.records.set(docId, list);
            return {rows: []};
        }
        if (normalized.startsWith("INSERT INTO") && normalized.includes("checkpoints")) {
            const docId = String(params[0]);
            const epoch = String(params[1]);
            const serverSeq = Number(params[2]);
            const payload = String(params[3]);
            this.checkpoints.set(docId, {epoch, server_seq: serverSeq, payload});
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
