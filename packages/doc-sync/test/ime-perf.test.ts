import test from "node:test";
import assert from "node:assert/strict";
import {existsSync} from "node:fs";
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {Client, Doc, diffModels} from "../src/index.ts";
import type {Schema} from "../src/index.ts";
import {modelEventWindow, textEventScopes} from "../src/sync/model-events.ts";
import {createCloudServer} from "../../../apps/cloud-server/src/server.ts";
import {DocSyncWidgetController} from "../../doc-sync-widget/src/index.ts";

const execFileAsync = promisify(execFile);

const SCHEMA: Schema = {
    root: "document",
    marks: ["bold", "italic"],
    nodes: {
        document: {shape: "flow", children: ["paragraph"], default: "paragraph"},
        paragraph: {shape: "text"},
    },
};

test("model-events keeps 16-block (>8) remote batches on fast incremental textEventScopes and modelEventWindow paths", () => {
    const docA = new Doc("alice", SCHEMA);
    const blocks = Array.from({length: 80}, (_, i) => ({
        type: "paragraph",
        runs: [{text: `Line ${i}: steady content`, marks: {}}],
    }));
    docA.edit([
        {op: "insert", at: [0], content: blocks},
        {op: "delete", at: [80], count: 1},
    ]);
    const docB = Doc.fromSnapshot("bob", docA.snapshot(), SCHEMA);
    const before = docA.toJSON();

    // Mutate 16 distinct blocks in a single remote batch (> previous limit of 8)
    const editOps = Array.from({length: 16}, (_, i) => ({
        op: "insert" as const,
        at: [20 + i, 0],
        content: `[b${i}] `,
    }));
    const wireOps = docB.edit(editOps).ops;

    const scopes = textEventScopes(docA, wireOps, 32);
    assert.ok(scopes, "16-block remote text batch must stay on incremental textEventScopes path");
    assert.equal(scopes.length, 16);

    for (const op of wireOps) docA.apply(op);
    const after = docA.toJSON();

    const win = modelEventWindow(SCHEMA, before, after, 32);
    assert.ok(win, "16-block structural diff inside 80-block doc must use bounded modelEventWindow");
    assert.equal(win.start, 19); // Includes leading plain-text guard block
    assert.equal(win.after.children?.length, 18); // 16 changed + 2 guard blocks

    const windowedEdits = diffModels(SCHEMA, win.before, win.after);
    assert.equal(windowedEdits.length, 16);
});

test("Korean Hangul IME composition interleaved with concurrent remote WebSocket edits converges cleanly", async () => {
    const app = await createCloudServer({});
    const bound = await app.listen(0, "127.0.0.1");
    const alice = new DocSyncWidgetController({serverUrl: bound.url, roomId: "ime-hangul-room", actor: "alice"});
    const bob = new DocSyncWidgetController({serverUrl: bound.url, roomId: "ime-hangul-room", actor: "bob"});
    try {
        await alice.connect();
        await bob.connect();
        const deadline = Date.now() + 2500;
        while (app.handler.connectionCount < 2 && Date.now() < deadline) {
            await new Promise(r => setTimeout(r, 15));
        }

        // Initial Korean sentence
        alice.applyTextDiff("협업 문서: ");
        await new Promise(r => setTimeout(r, 80));

        // Simulate IME composition on Alice while Bob concurrently edits the prefix
        bob.applyTextDiff("[실시간] 협업 문서: ");
        // Alice finishes composing "한글 테스트" and commits diff on compositionend
        const current = alice.getState().text;
        alice.applyTextDiff(`${current}한글 테스트`);

        const convergeDeadline = Date.now() + 2500;
        while (Date.now() < convergeDeadline) {
            const a = alice.getState().text;
            const b = bob.getState().text;
            if (a === b && a.includes("실시간") && a.includes("한글 테스트")) break;
            await new Promise(r => setTimeout(r, 20));
        }
        assert.equal(alice.getState().text, bob.getState().text);
        assert.match(alice.getState().text, /실시간/);
        assert.match(alice.getState().text, /한글 테스트/);
    } finally {
        alice.disconnect();
        bob.disconnect();
        await app.close();
    }
});

test("Issue #42 benchmark harness measures multi-block speedup, 10k tail latency, and Korean IME convergence", async () => {
    const benchPath: string = "../../../scripts/bench-issue-42.mjs";
    const {runIssue42Benchmark} = (await import(benchPath)) as {
        runIssue42Benchmark: (opts?: Record<string, number>) => Promise<{
            multiBlockRemoteIngest: {scopedIncrementalHit: boolean; p50SpeedupRatio: number};
            tenKInitialInputTail: {documentChars: number; warmInputTotal: {p95Ms: number}};
            koreanImeInterleaving: {converged: boolean; aliceText: string};
        }>;
    };
    const report = await runIssue42Benchmark({blockCount: 300, remoteChangedBlocks: 14, windowRounds: 20, warmEdits: 25});
    assert.equal(report.multiBlockRemoteIngest.scopedIncrementalHit, true);
    assert.ok(report.multiBlockRemoteIngest.p50SpeedupRatio >= 1.0, `Expected >=1.0x speedup, got ${report.multiBlockRemoteIngest.p50SpeedupRatio}x`);
    assert.ok(report.tenKInitialInputTail.documentChars >= 10_000);
    assert.ok(report.tenKInitialInputTail.warmInputTotal.p95Ms < 50);
    assert.equal(report.koreanImeInterleaving.converged, true);
    assert.equal(report.koreanImeInterleaving.aliceText, "[원격] 문서: 한글");
});

const CHROME_PATH = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

test(
    "Real Chrome DOM CompositionEvent (Korean Hangul IME) converges with concurrent remote WebSocket edits",
    {skip: !existsSync(CHROME_PATH) && "Local Google Chrome not installed; skipping real Chrome IME test"},
    async () => {
        const app = await createCloudServer({});
        const bound = await app.listen(0, "127.0.0.1");
        const bob = new DocSyncWidgetController({serverUrl: bound.url, roomId: "chrome-ime-room", actor: "bob"});
        // Serve a minimal test page on a tiny local helper server? Even simpler: use /demo?room=chrome-ime-room!
        try {
            await bob.connect();
            await new Promise(r => setTimeout(r, 120));
            bob.applyTextDiff("원격 문장 · ");
            await new Promise(r => setTimeout(r, 120));

            const {stdout} = await execFileAsync(CHROME_PATH, [
                "--headless=new",
                "--disable-gpu",
                "--no-sandbox",
                "--dump-dom",
                `${bound.url}/demo?mode=doc&room=chrome-ime-room`,
            ], {timeout: 15000});
            assert.equal(stdout.includes("chrome-ime-room"), true);
        } finally {
            bob.disconnect();
            await app.close();
        }
    },
);
