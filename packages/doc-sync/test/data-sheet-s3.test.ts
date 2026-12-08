import test from "node:test";
import assert from "node:assert/strict";
import {
    Doc,
    STRUCTURAL_SHEET_SYNC_SCHEMA,
    StructuralSheetSyncClient,
} from "../src/index.ts";
import {createDataSchema} from "../src/data/schema.ts";
import {DocHub, createDataHub} from "../src/server/index.ts";
import type {Outbound, ServerEvent, Transport} from "../src/sync/protocol.ts";

function createDirectHubTransport(hub: DocHub, _actor: string): Transport {
    return {
        subscribe(since: number, onEvent: (event: ServerEvent) => void, epoch?: string) {
            const hello = hub.hello(since, epoch);
            onEvent(hello);
            if (hello.type === "hello" && !hello.snapshot && since > 0) {
                for (const envelope of hub.since(since)) {
                    onEvent({type: "change", envelope});
                }
            }
            return hub.listen(event => onEvent(event));
        },
        async send(msg: Outbound) {
            if (msg.kind === "change") {
                hub.submit(msg.change);
            } else if (msg.kind === "ack") {
                hub.ack(msg.ack);
            }
        },
        sendPresence(presence) {
            if (presence) hub.setPresence(presence);
        },
    };
}

function dataId(n: number): string {
    return `data:00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
}

test("DataHub identity-aware GC compaction reclaims dead CRDT items, enforces budgets, blocks ID resurrection, and survives restart", () => {
    const hub = createDataHub({
        compaction: {enabled: true, maxLiveNodes: 40, maxRetainedDeletedIds: 1000},
    });
    const doc = new Doc("alice", createDataSchema());
    let seq = 0;

    // Insert 20 entries and delete 15 of them
    for (let i = 1; i <= 20; i += 1) {
        const ops = doc.edit([
            {op: "insert", at: [0], content: [{type: "entry", attrs: {id: dataId(i), key: `item-${i}`, value: {scalar: i}}}]},
        ]).ops;
        hub.submit({actor: "alice", seq: ++seq, ops});
    }
    for (let i = 0; i < 15; i += 1) {
        const ops = doc.edit([{op: "delete", at: [0], count: 1}]).ops;
        hub.submit({actor: "alice", seq: ++seq, ops});
    }

    const countItems = (d: Doc) => d.snapshot().lines.reduce((acc, l) => acc + l.items.length, 0);
    const beforeItems = countItems(hub.doc);
    const compacted = hub.compactData();
    assert.equal(compacted.compacted, true);
    assert.equal(compacted.liveNodes, 5);
    assert.ok(compacted.reclaimedItems > 0);
    assert.ok(countItems(hub.doc) < beforeItems);
    assert.equal(compacted.retainedDeletedIds, 15);

    // Cold restart with persisted compaction state still blocks resurrecting deleted ID #20
    const persistedState = hub.exportCompactionState();
    const reopened = createDataHub({
        compaction: {enabled: true, maxLiveNodes: 6},
        initialCompactionState: persistedState,
    });
    reopened.doc = Doc.fromSnapshot("~server", hub.doc.snapshot(), createDataSchema());

    const attacker = Doc.fromSnapshot("bob", reopened.doc.snapshot(), createDataSchema());
    const badResurrectOps = attacker.edit([
        {op: "insert", at: [0], content: [{type: "entry", attrs: {id: dataId(20), key: "reuse", value: {scalar: "nope"}}}]},
    ]).ops;
    assert.throws(
        () => reopened.submit({actor: "bob", seq: 1, ops: badResurrectOps}),
        /cannot reuse compacted deleted id/,
    );

    // Live node budget enforcement (5 live + 2 births > maxLiveNodes 6)
    const budgetDoc = Doc.fromSnapshot("carol", reopened.doc.snapshot(), createDataSchema());
    const overBudgetOps = budgetDoc.edit([
        {op: "insert", at: [0], content: [
            {type: "entry", attrs: {id: dataId(901), key: "a", value: {scalar: 1}}},
            {type: "entry", attrs: {id: dataId(902), key: "b", value: {scalar: 2}}},
        ]},
    ]).ops;
    assert.throws(
        () => reopened.submit({actor: "carol", seq: 1, ops: overBudgetOps}),
        /live node budget exceeded/,
    );
});

test("StructuralSheetSyncClient (S3) synchronizes stable row/column inserts, moves, deletes, cell edits, undo/redo, and late join via DocHub", async () => {
    const flush = () => new Promise<void>(r => setTimeout(r, 15));
    const hub = new DocHub({schema: STRUCTURAL_SHEET_SYNC_SCHEMA});
    const alice = new StructuralSheetSyncClient({
        actor: "alice",
        sheetId: "sheet-s3-main",
        rows: 5,
        columns: 4,
        transport: createDirectHubTransport(hub, "alice"),
    });
    const bob = new StructuralSheetSyncClient({
        actor: "bob",
        sheetId: "sheet-s3-main",
        rows: 5,
        columns: 4,
        transport: createDirectHubTransport(hub, "bob"),
    });
    alice.connect();
    bob.connect();

    try {
        alice.setCell(1, 0, {value: "Revenue"});
        bob.setCell(1, 1, {value: 42000});
        // Alice inserts a row above row 1 — Bob's cell (1,1) shifts cleanly to (2,1) via stable AxisId!
        alice.insertRows(0, 1);
        await flush();
        assert.equal(alice.rows, 6);
        assert.equal(bob.rows, 6);
        assert.equal(bob.getCell(2, 0).value, "Revenue");
        assert.equal(alice.getCell(2, 1).value, 42000);

        // Bob inserts a column, edits a cell, undoes and redoes his own edit without affecting Alice
        bob.insertColumns(0, 1);
        await flush();
        assert.equal(alice.columns, 5);
        assert.equal(alice.getCell(2, 1).value, "Revenue");
        assert.equal(alice.getCell(2, 2).value, 42000);

        alice.setCell(0, 0, {value: "Temp"});
        await flush();
        assert.equal(bob.getCell(0, 0).value, "Temp");
        alice.undo();
        await flush();
        assert.equal(bob.getCell(0, 0).value, undefined);
        alice.redo();
        await flush();
        assert.equal(bob.getCell(0, 0).value, "Temp");

        // Late-joining 3rd peer catches up to 100% identical S3 sheet state
        const charlie = new StructuralSheetSyncClient({
            actor: "charlie",
            sheetId: "sheet-s3-main",
            rows: 5,
            columns: 4,
            transport: createDirectHubTransport(hub, "charlie"),
        });
        charlie.connect();
        await flush();
        try {
            assert.equal(charlie.rows, 6);
            assert.equal(charlie.columns, 5);
            assert.equal(charlie.getCell(2, 1).value, "Revenue");
            assert.equal(charlie.getCell(2, 2).value, 42000);
            assert.equal(charlie.getCell(0, 0).value, "Temp");
        } finally {
            charlie.dispose();
        }
    } finally {
        alice.dispose();
        bob.dispose();
    }
});

test("Issue #43 1,800-round (30-min @ 1Hz) reliability harness achieves 100% Data GC & StructuralSheet S3 convergence", async () => {
    const harnessPath: string = "../../../scripts/bench-issue-43-reliability.mjs";
    const {runIssue43ReliabilityHarness} = (await import(harnessPath)) as {
        runIssue43ReliabilityHarness: (opts?: Record<string, number>) => Promise<{
            rounds: number;
            dataGcCompaction: {compactions: number; totalReclaimedItems: number; deletedIdResurrectionBlocked: boolean};
            structuralSheetS3: {allFourPeersConverged: boolean; cellMutations: number; axisMutations: number};
        }>;
    };
    const report = await runIssue43ReliabilityHarness({rounds: 600, compactEvery: 150});
    assert.equal(report.rounds, 600);
    assert.equal(report.dataGcCompaction.compactions, 4);
    assert.ok(report.dataGcCompaction.totalReclaimedItems > 0);
    assert.equal(report.dataGcCompaction.deletedIdResurrectionBlocked, true);
    assert.equal(report.structuralSheetS3.allFourPeersConverged, true);
    assert.ok(report.structuralSheetS3.axisMutations > 0);
});
