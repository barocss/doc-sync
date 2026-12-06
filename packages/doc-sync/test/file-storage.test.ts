import test from "node:test";
import assert from "node:assert/strict";
import {appendFile, mkdtemp, readdir, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {Doc} from "../src/crdt/doc.ts";
import type {Schema} from "../src/crdt/schema.ts";
import {FileStorageAdapter} from "../src/node.ts";
import {DurableHubStore, PostgresStorageAdapter} from "../src/server/index.ts";
import type {SqlExecutor, SqlQueryResult} from "../src/server/index.ts";

const SCHEMA: Schema = {
    root: "document",
    marks: ["bold"],
    nodes: {
        document: {shape: "flow", children: ["paragraph"], default: "paragraph"},
        paragraph: {shape: "text"},
    },
};

function readText(doc: Doc): string {
    const run = doc.toJSON().children?.[0]?.runs?.[0];
    return run && "text" in run ? run.text : "";
}

test("FileStorageAdapter persists atomic checkpoints + WAL across restarts and resists path traversal", async () => {
    const dir = await mkdtemp(join(tmpdir(), "docsync-file-storage-"));
    try {
        const adapter = new FileStorageAdapter({dir, syncOnWrite: true});
        const store1 = new DurableHubStore(adapter, {compactEvery: 2});
        const docId = "../escape/acme:prod:spec-40";
        const hub1 = await store1.open(docId, {schema: SCHEMA});
        const initialEpoch = hub1.epoch;

        const alice = new Doc("alice", SCHEMA);
        const op1 = alice.edit([{op: "insert", at: [0, 0], content: "Atomic "}]).ops;
        const op2 = alice.edit([{op: "insert", at: [0, 7], content: "File "}]).ops;
        const op3 = alice.edit([{op: "insert", at: [0, 12], content: "WAL!"}]).ops;

        await store1.mutate(docId, h => h.submit({actor: "alice", seq: 1, ops: op1}));
        await store1.mutate(docId, h => h.submit({actor: "alice", seq: 2, ops: op2}));
        await store1.mutate(docId, h => h.submit({actor: "alice", seq: 3, ops: op3}));

        // Files remain strictly inside `dir` (no path traversal)
        const files = await readdir(dir);
        assert.equal(files.some(f => f.endsWith(".checkpoint.json")), true);
        assert.equal(files.some(f => f.endsWith(".wal.jsonl")), true);

        // Cold restart from disk preserves epoch, serverSeq, and full CRDT text
        const store2 = new DurableHubStore(new FileStorageAdapter({dir}), {compactEvery: 2});
        const hub2 = await store2.open(docId, {schema: SCHEMA});
        assert.equal(hub2.epoch, initialEpoch);
        assert.equal(hub2.serverSeq, 3);
        assert.equal(readText(hub2.doc), "Atomic File WAL!");

        await adapter.delete(docId);
        assert.equal(await adapter.load(docId), null);
    } finally {
        await rm(dir, {recursive: true, force: true});
    }
});

test("FileStorageAdapter recovers cleanly from simulated mid-write crash (orphaned .tmp + torn trailing WAL line)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "docsync-crash-recovery-"));
    try {
        const adapter = new FileStorageAdapter({dir, syncOnWrite: true});
        const store1 = new DurableHubStore(adapter, {compactEvery: 10});
        const docId = "crash-doc-1";
        await store1.open(docId, {schema: SCHEMA});

        const alice = new Doc("alice", SCHEMA);
        const op1 = alice.edit([{op: "insert", at: [0, 0], content: "Committed before crash"}]).ops;
        await store1.mutate(docId, h => h.submit({actor: "alice", seq: 1, ops: op1}));

        // Simulate abrupt power-loss artifacts: an orphaned .tmp checkpoint + a torn trailing JSONL line
        const files = await readdir(dir);
        const walFile = files.find(f => f.endsWith(".wal.jsonl"));
        assert.ok(walFile);
        await writeFile(join(dir, `${walFile}.tmp.99999`), '{"corrupt_partial_checkpoint":', "utf8");
        await appendFile(join(dir, walFile), '{"kind":"change","envelope":{"seq":2,"truncated":tru', "utf8");

        // Fresh process opens the document and recovers every committed record cleanly
        const store2 = new DurableHubStore(new FileStorageAdapter({dir}), {compactEvery: 10});
        const hub2 = await store2.open(docId, {schema: SCHEMA});
        assert.equal(hub2.serverSeq, 1);
        assert.equal(readText(hub2.doc), "Committed before crash");
    } finally {
        await rm(dir, {recursive: true, force: true});
    }
});

test("PostgresStorageAdapter advisoryLocks mode enforces pg_advisory_xact_lock and monotonic server_seq guard", async () => {
    const statements: string[] = [];
    const mockSql: SqlExecutor = {
        async query<Row = Record<string, unknown>>(sql: string): Promise<SqlQueryResult<Row>> {
            statements.push(sql.replace(/\s+/g, " ").trim());
            return {rows: []};
        },
        async transaction<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
            return fn(this);
        },
    };

    const adapter = new PostgresStorageAdapter({sql: mockSql, tablePrefix: "prod_", advisoryLocks: true});
    const store = new DurableHubStore(adapter, {compactEvery: 2});
    await store.open("room-lock-1", {schema: SCHEMA});

    const alice = new Doc("alice", SCHEMA);
    const op1 = alice.edit([{op: "insert", at: [0, 0], content: "Locked write"}]).ops;
    await store.mutate("room-lock-1", h => h.submit({actor: "alice", seq: 1, ops: op1}));

    const lockCalls = statements.filter(s => s.includes("pg_advisory_xact_lock(hashtext($1))"));
    assert.ok(lockCalls.length >= 2, `Expected advisory lock on checkpoint + append, got ${lockCalls.length}`);
    assert.equal(
        statements.some(s => s.includes("WHERE EXCLUDED.server_seq >= prod_checkpoints.server_seq")),
        true,
    );

    const lockedResult = await adapter.withDocumentLock("room-lock-1", async () => "serialized-ok");
    assert.equal(lockedResult, "serialized-ok");
});
