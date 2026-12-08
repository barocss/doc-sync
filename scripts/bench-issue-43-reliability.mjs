import {performance} from "node:perf_hooks";
import {
    Doc,
    STRUCTURAL_SHEET_SYNC_SCHEMA,
    StructuralSheetSyncClient,
} from "../packages/doc-sync/src/index.ts";
import {createDataSchema} from "../packages/doc-sync/src/data/schema.ts";
import {DocHub, createDataHub} from "../packages/doc-sync/src/server/index.ts";

function dataId(n) {
    return `data:00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
}

function createDirectHubTransport(hub, _actor) {
    return {
        subscribe(since, onEvent, epoch) {
            const hello = hub.hello(since, epoch);
            onEvent(hello);
            if (hello.type === "hello" && !hello.snapshot && since > 0) {
                for (const envelope of hub.since(since)) {
                    onEvent({type: "change", envelope});
                }
            }
            return hub.listen(event => onEvent(event));
        },
        async send(msg) {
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

/**
 * Long-lived 1,800-round (30 min @ 1 Hz simulated) multi-peer reliability harness
 * exercising BOTH:
 *   1. `Client.data` / `DataHub` identity-aware GC compaction + restart recovery
 *   2. `StructuralSheetSyncClient` (S3) multi-peer concurrent cell/axis edits + undo/redo + late join
 */
export async function runIssue43ReliabilityHarness(options = {}) {
    const rounds = options.rounds ?? 1800;
    const compactEvery = options.compactEvery ?? 300;
    const t0 = performance.now();

    // ---- Track A: DataHub Identity-Aware GC across 1,800 rounds ----
    let dataHub = createDataHub({
        compaction: {enabled: true, maxLiveNodes: 200, maxRetainedDeletedIds: 10_000},
    });
    let writerA = new Doc("peer-a", createDataSchema());
    let nextId = 1;
    let seqA = 0;
    let totalReclaimedItems = 0;
    let totalCompactions = 0;
    let deletedIdsVerifiedRejected = 0;

    for (let r = 1; r <= rounds; r += 1) {
        const id = dataId(nextId++);
        const insOps = writerA.edit([
            {op: "insert", at: [0], content: [{type: "entry", attrs: {id, key: `k${r}`, value: {scalar: r}}}]},
        ]).ops;
        dataHub.submit({actor: "peer-a", seq: ++seqA, ops: insOps});

        // Keep live working set bounded (~15 entries) by deleting older entries every round
        if ((writerA.toJSON().children?.length ?? 0) > 15) {
            const delOps = writerA.edit([{op: "delete", at: [15], count: 1}]).ops;
            dataHub.submit({actor: "peer-a", seq: ++seqA, ops: delOps});
        }

        if (r % compactEvery === 0) {
            const res = dataHub.compactData();
            totalCompactions += 1;
            totalReclaimedItems += res.reclaimedItems;

            // Simulate process cold restart preserving checkpoint + compaction identity state
            const cp = dataHub.checkpoint();
            const compState = dataHub.exportCompactionState();
            const reopened = createDataHub({
                compaction: {enabled: true, maxLiveNodes: 200, maxRetainedDeletedIds: 10_000},
                initialCompactionState: compState,
            });
            reopened.doc = Doc.fromSnapshot("~server", cp.snapshot, createDataSchema());
            dataHub = reopened;
            writerA = Doc.fromSnapshot("peer-a", cp.snapshot, createDataSchema());
            seqA = 0;
        }
    }

    // Verify a compacted deleted ID cannot be resurrected after restart
    const checkDoc = Doc.fromSnapshot("peer-check", dataHub.doc.snapshot(), createDataSchema());
    const compactedState = dataHub.exportCompactionState();
    if (compactedState.retainedDeletedIds.length > 0) {
        const victim = compactedState.retainedDeletedIds[0];
        const badOps = checkDoc.edit([
            {op: "insert", at: [0], content: [{type: "entry", attrs: {id: victim, key: "resurrect", value: {scalar: "bad"}}}]},
        ]).ops;
        try {
            dataHub.submit({actor: "peer-check", seq: 1, ops: badOps});
        } catch {
            deletedIdsVerifiedRejected += 1;
        }
    }
    const dataDurationMs = Number((performance.now() - t0).toFixed(2));

    // ---- Track B: StructuralSheet (S3) 3-Peer Sync across 1,800 rounds ----
    const tSheet = performance.now();
    const sheetHub = new DocHub({schema: STRUCTURAL_SHEET_SYNC_SCHEMA});
    const peerNames = ["alice", "bob", "charlie"];
    const peers = peerNames.map(actor => new StructuralSheetSyncClient({
        actor,
        sheetId: "s3-long-lived",
        rows: 12,
        columns: 6,
        transport: createDirectHubTransport(sheetHub, actor),
    }));
    for (const p of peers) p.connect();

    const flush = () => new Promise(r => setImmediate(r));
    let axisMutations = 0;
    let cellMutations = 0;
    let undoRedoOps = 0;
    for (let r = 0; r < rounds; r += 1) {
        const peer = peers[r % peers.length];
        if (r % 150 === 40 && peer.rows < 40) {
            peer.insertRows(1, 1);
            axisMutations += 1;
        } else if (r % 150 === 90 && peer.rows > 8) {
            peer.deleteRows(2, 1);
            axisMutations += 1;
        } else if (r % 150 === 120 && peer.rows >= 6) {
            peer.moveRows(1, 1, 4);
            axisMutations += 1;
        } else if (r % 90 === 45) {
            peer.undo();
            peer.redo();
            undoRedoOps += 2;
        } else {
            const row = r % Math.min(8, peer.rows);
            const col = r % Math.min(5, peer.columns);
            peer.setCell(row, col, {value: `r${r}:${peer.actor}`});
            cellMutations += 1;
        }
        if (r % 25 === 0) await flush();
    }
    // Wait until all in-flight SyncClient microtasks have drained through DocHub
    await new Promise(r => setTimeout(r, 80));

    // Late-joining 4th peer catches up from DocHub snapshot/history
    const lateJoiner = new StructuralSheetSyncClient({
        actor: "dave-late",
        sheetId: "s3-long-lived",
        rows: 12,
        columns: 6,
        transport: createDirectHubTransport(sheetHub, "dave-late"),
    });
    lateJoiner.connect();
    await new Promise(r => setTimeout(r, 40));

    const range = {row: 0, column: 0, rowCount: peers[0].rows, columnCount: peers[0].columns};
    const canonicalRef = JSON.stringify(peers[0].getRange(range));
    const allConverged = [...peers, lateJoiner].every(p =>
        p.rows === peers[0].rows &&
        p.columns === peers[0].columns &&
        JSON.stringify(p.getRange(range)) === canonicalRef,
    );

    const sheetDurationMs = Number((performance.now() - tSheet).toFixed(2));
    for (const p of [...peers, lateJoiner]) p.dispose();

    return {
        generatedAt: new Date().toISOString(),
        rounds,
        simulatedRealTimeMinutes: Number((rounds / 60).toFixed(1)),
        dataGcCompaction: {
            compactions: totalCompactions,
            totalReclaimedItems,
            retainedDeletedIds: compactedState.retainedDeletedIds.length,
            deletedIdResurrectionBlocked: deletedIdsVerifiedRejected === 1,
            finalSnapshotItems: dataHub.doc.snapshot().lines.reduce((acc, l) => acc + l.items.length, 0),
            durationMs: dataDurationMs,
        },
        structuralSheetS3: {
            peers: peers.length + 1,
            cellMutations,
            axisMutations,
            undoRedoOps,
            finalRows: peers[0].rows,
            finalColumns: peers[0].columns,
            allFourPeersConverged: allConverged,
            durationMs: sheetDurationMs,
        },
    };
}

if (import.meta.url === `file://${process.argv[1]}`) {
    const report = await runIssue43ReliabilityHarness();
    console.log(JSON.stringify(report, null, 2));
}
