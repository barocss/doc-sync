import {performance} from "node:perf_hooks";
import {Client, Doc, diffModels} from "../packages/doc-sync/src/index.ts";
import {modelEventWindow, textEventScopes} from "../packages/doc-sync/src/sync/model-events.ts";

const SCHEMA = {
    root: "document",
    marks: ["bold", "italic"],
    nodes: {
        document: {shape: "flow", children: ["paragraph"], default: "paragraph"},
        paragraph: {shape: "text"},
    },
};

function percentile(sorted, p) {
    if (!sorted.length) return 0;
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
    return Number(sorted[idx].toFixed(3));
}

function summarize(samples) {
    const sorted = [...samples].sort((a, b) => a - b);
    const avg = samples.reduce((a, b) => a + b, 0) / Math.max(1, samples.length);
    return {
        count: samples.length,
        avgMs: Number(avg.toFixed(3)),
        p50Ms: percentile(sorted, 50),
        p95Ms: percentile(sorted, 95),
        p99Ms: percentile(sorted, 99),
        maxMs: Number((sorted.at(-1) ?? 0).toFixed(3)),
    };
}

function seedMultiBlockDoc(actor, blockCount) {
    const doc = new Doc(actor, SCHEMA);
    const blocks = [];
    for (let i = 0; i < blockCount; i += 1) {
        blocks.push({type: "paragraph", runs: [{text: `Block ${i}: collaborative CRDT paragraph with sample text.`, marks: {}}]});
    }
    doc.edit([
        {op: "insert", at: [0], content: blocks},
        {op: "delete", at: [blockCount], count: 1},
    ]);
    return doc;
}

export async function runIssue42Benchmark(options = {}) {
    const blockCount = options.blockCount ?? 120;
    const remoteChangedBlocks = options.remoteChangedBlocks ?? 16;
    const windowRounds = options.windowRounds ?? 40;
    const warmEdits = options.warmEdits ?? 60;

    // 1. Multi-block (>8 blocks) remote structural diffing: optimized modelEventWindow vs full diffModels
    const docA = seedMultiBlockDoc("alice", blockCount);
    const docB = Doc.fromSnapshot("bob", docA.snapshot(), SCHEMA);
    const beforeModel = docA.toJSON();
    const editOps = [];
    const startBlock = Math.floor(blockCount / 3);
    for (let i = 0; i < remoteChangedBlocks; i += 1) {
        editOps.push({op: "insert", at: [startBlock + i, 0], content: `[sync-${i}] `});
    }
    const wireOps = docB.edit(editOps).ops;

    // Verify fast incremental textEventScopes handles >8 blocks (16 blocks!) with configurable window
    const scopes = textEventScopes(docA, wireOps, 32);
    for (const op of wireOps) docA.apply(op);
    const afterModel = docA.toJSON();

    for (let w = 0; w < 5; w += 1) {
        const win = modelEventWindow(SCHEMA, beforeModel, afterModel, 32);
        if (win) diffModels(SCHEMA, win.before, win.after);
        diffModels(SCHEMA, beforeModel, afterModel);
    }

    const windowedSamples = [];
    const fullDiffSamples = [];
    for (let r = 0; r < windowRounds; r += 1) {
        const t0 = performance.now();
        const win = modelEventWindow(SCHEMA, beforeModel, afterModel, 32);
        if (win) diffModels(SCHEMA, win.before, win.after);
        windowedSamples.push(performance.now() - t0);

        const t1 = performance.now();
        diffModels(SCHEMA, beforeModel, afterModel);
        fullDiffSamples.push(performance.now() - t1);
    }

    const windowedStats = summarize(windowedSamples);
    const fullStats = summarize(fullDiffSamples);
    const speedup = Number((fullStats.p50Ms / Math.max(0.001, windowedStats.p50Ms)).toFixed(2));

    // 2. 10k-character document cold vs warm initial-input tail latency decomposition
    const text10k = "DocSync real-time collaborative editing benchmark text. ".repeat(185); // ~10,360 chars
    const tInitStart = performance.now();
    const client10k = new Client({schema: SCHEMA, actor: "perf-10k"});
    let observerEvents = 0;
    let observerTimeMs = 0;
    const unsub = client10k.subscribe({
        update() {
            const o0 = performance.now();
            observerEvents += 1;
            client10k.model();
            observerTimeMs += performance.now() - o0;
        },
    });
    client10k.edit([{op: "insert", at: [0, 0], content: text10k}]);
    const coldSetupMs = Number((performance.now() - tInitStart).toFixed(3));

    const tColdEdit = performance.now();
    client10k.edit([{op: "insert", at: [0, 5000], content: "한"}]);
    const coldFirstInputMs = Number((performance.now() - tColdEdit).toFixed(3));

    const warmSamples = [];
    const compileSamples = [];
    const modelSamples = [];
    observerTimeMs = 0;
    observerEvents = 0;
    for (let i = 0; i < warmEdits; i += 1) {
        const t0 = performance.now();
        client10k.edit([{op: "insert", at: [0, 5001 + i], content: "a"}]);
        const t1 = performance.now();
        client10k.model();
        const t2 = performance.now();
        compileSamples.push(t1 - t0);
        modelSamples.push(t2 - t1);
        warmSamples.push(t2 - t0);
    }
    unsub();
    client10k.dispose();

    // 3. Korean Hangul IME composition sequence (ㅎ -> 하 -> 한 -> 한ㄱ -> 한그 -> 한글) with concurrent remote insert
    const imeDoc = new Doc("alice-ime", SCHEMA);
    const remoteDoc = new Doc("bob-remote", SCHEMA);
    const seedOps = imeDoc.edit([{op: "insert", at: [0, 0], content: "문서: "}]).ops;
    for (const op of seedOps) remoteDoc.apply(op);

    const compositionSteps = ["ㅎ", "하", "한", "한ㄱ", "한그", "한글"];
    let committed = "";
    const imeStart = performance.now();
    // Simulate remote edit arriving mid-IME composition (buffered until compositionend)
    const remoteOps = remoteDoc.edit([{op: "insert", at: [0, 0], content: "[원격] "}]).ops;
    const bufferedRemote = [remoteOps];
    // On compositionend, commit final Hangul text then flush buffered remote ops
    committed = compositionSteps.at(-1);
    const localOps = imeDoc.edit([{op: "insert", at: [0, 4], content: committed}]).ops;
    for (const batch of bufferedRemote) {
        for (const op of batch) imeDoc.apply(op);
    }
    for (const op of localOps) remoteDoc.apply(op);
    const imeTotalMs = Number((performance.now() - imeStart).toFixed(3));

    const aliceText = imeDoc.toJSON().children?.[0]?.runs?.map(r => ("text" in r ? r.text : "")).join("") ?? "";
    const bobText = remoteDoc.toJSON().children?.[0]?.runs?.map(r => ("text" in r ? r.text : "")).join("") ?? "";

    return {
        generatedAt: new Date().toISOString(),
        nodeVersion: process.version,
        multiBlockRemoteIngest: {
            totalBlocks: blockCount,
            changedBlocks: remoteChangedBlocks,
            scopedIncrementalHit: Boolean(scopes && scopes.length === remoteChangedBlocks),
            windowedIncremental: windowedStats,
            fullModelFallback: fullStats,
            p50SpeedupRatio: speedup,
        },
        tenKInitialInputTail: {
            documentChars: text10k.length,
            coldSetupMs,
            coldFirstInputMs,
            warmInputTotal: summarize(warmSamples),
            warmEditCompile: summarize(compileSamples),
            warmModelProjection: summarize(modelSamples),
            observerAvgMs: Number((observerTimeMs / Math.max(1, observerEvents)).toFixed(3)),
        },
        koreanImeInterleaving: {
            steps: compositionSteps,
            aliceText,
            bobText,
            converged: aliceText === bobText && aliceText === "[원격] 문서: 한글",
            durationMs: imeTotalMs,
        },
    };
}

if (import.meta.url === `file://${process.argv[1]}`) {
    const report = await runIssue42Benchmark();
    console.log(JSON.stringify(report, null, 2));
}
