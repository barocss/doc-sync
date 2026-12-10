#!/usr/bin/env node
/**
 * Reproducible head-to-head CRDT benchmark: @barocss/doc-sync vs Yjs (+ optional @automerge/automerge).
 *
 * Usage:
 *   node --expose-gc benchmarks/compare-crdt.mjs
 *   node --expose-gc benchmarks/compare-crdt.mjs --out benchmarks/results/crdt-comparison-2026-12-10.json
 *
 * Optional Automerge comparison (without bloating workspace lockfile):
 *   Install `@automerge/automerge` in a temporary directory and pass `AUTOMERGE_PATH=/path/to/node_modules/@automerge/automerge/dist/mjs/entrypoints/fullfat_node.js`
 *   or resolve via `NODE_PATH`.
 */
import assert from "node:assert/strict";
import {readFileSync, writeFileSync, mkdirSync, existsSync} from "node:fs";
import {dirname, resolve} from "node:path";
import {performance} from "node:perf_hooks";
import {fileURLToPath, pathToFileURL} from "node:url";
import {gzipSync} from "node:zlib";
import os from "node:os";
import * as esbuild from "esbuild";
import * as Y from "yjs";
import {Doc} from "../packages/doc-sync/dist/crdt/doc.js";
import * as cmd from "../packages/doc-sync/dist/crdt/commands.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, "..");

const args = process.argv.slice(2);
const outIdx = args.indexOf("--out");
const outPath = outIdx >= 0 ? resolve(process.cwd(), args[outIdx + 1]) : null;

const SCHEMA = {
    root: "document",
    marks: ["bold", "italic"],
    nodes: {
        document: {shape: "flow", children: ["paragraph"], default: "paragraph"},
        paragraph: {shape: "text"},
    },
};

function docText(doc) {
    const json = doc.toJSON();
    return (json.children ?? [])
        .map(block => (block.runs ?? []).map(r => ("text" in r ? r.text : "")).join(""))
        .join("\n");
}

function percentile(values, p) {
    const sorted = [...values].sort((a, b) => a - b);
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
    return Number(sorted[idx].toFixed(3));
}

function measure(fn, {warmup = 2, samples = 11} = {}) {
    for (let i = 0; i < warmup; i++) fn();
    const times = [];
    for (let i = 0; i < samples; i++) {
        const t0 = performance.now();
        fn();
        times.push(performance.now() - t0);
    }
    return {
        samples,
        p50_ms: percentile(times, 50),
        p95_ms: percentile(times, 95),
        min_ms: Number(Math.min(...times).toFixed(3)),
    };
}

function measureHeapBytesPerDoc(setup, count = 10) {
    if (typeof global.gc !== "function") return null;
    // Warm up allocator once.
    setup();
    global.gc();
    global.gc();
    const before = process.memoryUsage().heapUsed;
    const retained = [];
    for (let i = 0; i < count; i++) retained.push(setup());
    global.gc();
    global.gc();
    const after = process.memoryUsage().heapUsed;
    assert.equal(retained.length, count);
    return Math.round(Math.max(0, after - before) / count);
}

function findPackageDir(startPath) {
    let cur = dirname(resolve(startPath));
    for (let i = 0; i < 6; i++) {
        const candidate = resolve(cur, "package.json");
        if (existsSync(candidate)) return cur;
        const parent = dirname(cur);
        if (parent === cur) break;
        cur = parent;
    }
    return null;
}

async function loadOptionalAutomerge() {
    const envPath = process.env.AUTOMERGE_PATH;
    try {
        if (envPath && existsSync(envPath)) {
            const mod = await import(pathToFileURL(envPath).href);
            const pkgDir = findPackageDir(envPath);
            const version = pkgDir ? JSON.parse(readFileSync(resolve(pkgDir, "package.json"), "utf8")).version : "unknown";
            return {Automerge: mod, version, pkgDir};
        }
        const mod = await import("@automerge/automerge");
        return {Automerge: mod, version: "installed", pkgDir: null};
    } catch {
        return null;
    }
}

async function bundleSize(entryContents, resolveDir) {
    const result = await esbuild.build({
        stdin: {contents: entryContents, resolveDir, loader: "js"},
        bundle: true,
        minify: true,
        format: "esm",
        platform: "browser",
        write: false,
    });
    const code = result.outputFiles[0].contents;
    return {
        raw_bytes: code.byteLength,
        gzip_bytes: gzipSync(code).byteLength,
    };
}

// ---------- 1. Sequential Typing (5,000 single-char inserts + text read) ----------
function benchSequential(Automerge) {
    const N = 5000;
    const out = {};

    out.docSync = measure(() => {
        const doc = new Doc("alice", SCHEMA);
        for (let i = 0; i < N; i++) {
            cmd.insertText(doc, {b: 0, o: i}, "a");
        }
        assert.equal(docText(doc).length, N);
    }, {warmup: 1, samples: 7});

    out.yjs = measure(() => {
        const ydoc = new Y.Doc();
        const ytext = ydoc.getText("content");
        for (let i = 0; i < N; i++) {
            ytext.insert(i, "a");
        }
        assert.equal(ytext.toString().length, N);
    }, {warmup: 1, samples: 7});

    if (Automerge) {
        out.automerge = measure(() => {
            let doc = Automerge.from({text: ""});
            for (let i = 0; i < N; i++) {
                doc = Automerge.change(doc, d => {
                    Automerge.splice(d, ["text"], i, 0, "a");
                });
            }
            assert.equal(doc.text.length, N);
        }, {warmup: 1, samples: 5});
    }
    return {chars: N, ...out};
}

// ---------- 2. 100k-char Doc: Remote Single-Char Insert + Wire Decode + Read ----------
function benchRemote100k(Automerge) {
    const BASE = "x".repeat(100_000);
    const out = {};

    // DocSync setup: incremental wire apply (used by scoped Client/editor updates) vs full tree materialization
    {
        const docA = new Doc("alice", SCHEMA);
        const seedOps = cmd.insertText(docA, {b: 0, o: 0}, BASE);
        const docB = new Doc("bob", SCHEMA);
        for (const op of seedOps) docB.apply(op);
        docText(docB);

        let offset = 50_000;
        out.docSync_apply_only = measure(() => {
            const ops = cmd.insertText(docA, {b: 0, o: offset}, "Z");
            const wire = JSON.stringify(ops);
            const decoded = JSON.parse(wire);
            for (const op of decoded) docB.apply(op);
            offset += 1;
        }, {warmup: 2, samples: 15});
        assert.equal(docText(docB).length, offset + 50_000);
    }

    {
        const docA = new Doc("alice", SCHEMA);
        const seedOps = cmd.insertText(docA, {b: 0, o: 0}, BASE);
        const docB = new Doc("bob", SCHEMA);
        for (const op of seedOps) docB.apply(op);
        docText(docB);

        let offset = 50_000;
        out.docSync_apply_and_toJSON = measure(() => {
            const ops = cmd.insertText(docA, {b: 0, o: offset}, "Z");
            const wire = JSON.stringify(ops);
            const decoded = JSON.parse(wire);
            for (const op of decoded) docB.apply(op);
            const text = docText(docB);
            offset += 1;
            assert.equal(text.length, offset + 50_000);
        }, {warmup: 2, samples: 15});
    }

    // Yjs setup
    {
        const yA = new Y.Doc();
        yA.getText("content").insert(0, BASE);
        const yB = new Y.Doc();
        Y.applyUpdate(yB, Y.encodeStateAsUpdate(yA));
        yB.getText("content").toString();

        let offset = 50_000;
        out.yjs = measure(() => {
            const sv = Y.encodeStateVector(yB);
            yA.getText("content").insert(offset, "Z");
            const delta = Y.encodeStateAsUpdate(yA, sv);
            Y.applyUpdate(yB, delta);
            const text = yB.getText("content").toString();
            offset += 1;
            assert.equal(text.length, offset + 50_000);
        }, {warmup: 2, samples: 15});
    }

    if (Automerge) {
        let aDoc = Automerge.from({text: BASE});
        let bDoc = Automerge.load(Automerge.save(aDoc));
        let offset = 50_000;
        out.automerge = measure(() => {
            aDoc = Automerge.change(aDoc, d => {
                Automerge.splice(d, ["text"], offset, 0, "Z");
            });
            const change = Automerge.getLastLocalChange(aDoc);
            [bDoc] = Automerge.applyChanges(bDoc, [change]);
            offset += 1;
            assert.equal(bDoc.text.length, offset + 50_000);
        }, {warmup: 2, samples: 15});
    }

    return {initial_chars: 100_000, ...out};
}

// ---------- 3. Concurrent 2-Actor Interleaved Edits (200 rounds x 2 peers) ----------
function benchConcurrent2Actors(Automerge) {
    const ROUNDS = 200;
    const out = {};

    out.docSync = measure(() => {
        const a = new Doc("alice", SCHEMA);
        const b = new Doc("bob", SCHEMA);
        for (let r = 0; r < ROUNDS; r++) {
            const lenA = docText(a).length;
            const lenB = docText(b).length;
            const opsA = cmd.insertText(a, {b: 0, o: (r * 7) % (lenA + 1)}, "A");
            const opsB = cmd.insertText(b, {b: 0, o: (r * 13) % (lenB + 1)}, "B");
            const wireA = JSON.parse(JSON.stringify(opsA));
            const wireB = JSON.parse(JSON.stringify(opsB));
            for (const op of wireB) a.apply(op);
            for (const op of wireA) b.apply(op);
        }
        const ta = docText(a);
        const tb = docText(b);
        assert.equal(ta, tb);
        assert.equal(ta.length, ROUNDS * 2);
    }, {warmup: 1, samples: 9});

    out.yjs = measure(() => {
        const yA = new Y.Doc();
        const yB = new Y.Doc();
        const tA = yA.getText("content");
        const tB = yB.getText("content");
        for (let r = 0; r < ROUNDS; r++) {
            const svA = Y.encodeStateVector(yA);
            const svB = Y.encodeStateVector(yB);
            tA.insert((r * 7) % (tA.length + 1), "A");
            tB.insert((r * 13) % (tB.length + 1), "B");
            const dA = Y.encodeStateAsUpdate(yA, svB);
            const dB = Y.encodeStateAsUpdate(yB, svA);
            Y.applyUpdate(yA, dB);
            Y.applyUpdate(yB, dA);
        }
        const ta = tA.toString();
        const tb = tB.toString();
        assert.equal(ta, tb);
        assert.equal(ta.length, ROUNDS * 2);
    }, {warmup: 1, samples: 9});

    if (Automerge) {
        out.automerge = measure(() => {
            let a = Automerge.from({text: ""});
            let b = Automerge.load(Automerge.save(a));
            for (let r = 0; r < ROUNDS; r++) {
                const posA = (r * 7) % (a.text.length + 1);
                const posB = (r * 13) % (b.text.length + 1);
                a = Automerge.change(a, d => { Automerge.splice(d, ["text"], posA, 0, "A"); });
                b = Automerge.change(b, d => { Automerge.splice(d, ["text"], posB, 0, "B"); });
                const cA = Automerge.getLastLocalChange(a);
                const cB = Automerge.getLastLocalChange(b);
                [a] = Automerge.applyChanges(a, [cB]);
                [b] = Automerge.applyChanges(b, [cA]);
            }
            assert.equal(a.text, b.text);
            assert.equal(a.text.length, ROUNDS * 2);
        }, {warmup: 1, samples: 5});
    }

    return {rounds: ROUNDS, total_ops: ROUNDS * 2, ...out};
}

// ---------- 4. Wire & Snapshot Size (10,000-char doc) ----------
function benchWireSize(Automerge) {
    const N = 10_000;
    const text = "Hello collaborative world! ".repeat(Math.ceil(N / 27)).slice(0, N);
    const out = {};

    {
        const doc = new Doc("alice", SCHEMA);
        cmd.insertText(doc, {b: 0, o: 0}, text);
        const deltaOps = cmd.insertText(doc, {b: 0, o: 5000}, "!");
        const snapBuf = Buffer.from(JSON.stringify(doc.snapshot()), "utf8");
        const deltaBuf = Buffer.from(JSON.stringify(deltaOps), "utf8");
        out.docSync = {
            snapshot_bytes: snapBuf.byteLength,
            snapshot_gzip_bytes: gzipSync(snapBuf).byteLength,
            single_char_delta_bytes: deltaBuf.byteLength,
            wire_format: "JSON",
        };
    }

    {
        const ydoc = new Y.Doc();
        ydoc.getText("content").insert(0, text);
        const sv = Y.encodeStateVector(ydoc);
        ydoc.getText("content").insert(5000, "!");
        const snapBuf = Buffer.from(Y.encodeStateAsUpdate(ydoc));
        const deltaBuf = Buffer.from(Y.encodeStateAsUpdate(ydoc, sv));
        out.yjs = {
            snapshot_bytes: snapBuf.byteLength,
            snapshot_gzip_bytes: gzipSync(snapBuf).byteLength,
            single_char_delta_bytes: deltaBuf.byteLength,
            wire_format: "Binary (lib0)",
        };
    }

    if (Automerge) {
        let doc = Automerge.from({text});
        doc = Automerge.change(doc, d => { Automerge.splice(d, ["text"], 5000, 0, "!"); });
        const snapBuf = Buffer.from(Automerge.save(doc));
        const deltaBuf = Buffer.from(Automerge.getLastLocalChange(doc));
        out.automerge = {
            snapshot_bytes: snapBuf.byteLength,
            snapshot_gzip_bytes: gzipSync(snapBuf).byteLength,
            single_char_delta_bytes: deltaBuf.byteLength,
            wire_format: "Binary (columnar)",
        };
    }

    return {chars: N, ...out};
}

// ---------- 5. Heap Memory (50,000-char doc, averaged across 10 retained instances) ----------
function benchHeap50k(Automerge) {
    const text = "a".repeat(50_000);
    const out = {};

    out.docSync_bytes = measureHeapBytesPerDoc(() => {
        const doc = new Doc("alice", SCHEMA);
        cmd.insertText(doc, {b: 0, o: 0}, text);
        docText(doc);
        return doc;
    }, 5);

    out.yjs_bytes = measureHeapBytesPerDoc(() => {
        const ydoc = new Y.Doc();
        ydoc.getText("content").insert(0, text);
        ydoc.getText("content").toString();
        return ydoc;
    }, 10);

    if (Automerge) {
        out.automerge_js_heap_bytes = measureHeapBytesPerDoc(() => {
            const doc = Automerge.from({text});
            void doc.text.length;
            return doc;
        }, 10);
    }

    return {chars: 50_000, gc_exposed: typeof global.gc === "function", ...out};
}

// ---------- 6. Bundle Sizes ----------
async function benchBundles(automergeInfo) {
    const docSyncCore = await bundleSize(
        `export {Doc, commands, History} from "../packages/doc-sync/dist/index.js"; export {Client} from "../packages/doc-sync/dist/client/index.js";`,
        __dirname,
    );
    const docSyncWidgetCdnPath = resolve(root, "packages/doc-sync-widget/dist/cdn.js");
    const widgetRaw = existsSync(docSyncWidgetCdnPath) ? readFileSync(docSyncWidgetCdnPath) : null;
    const yjsBundle = await bundleSize(`export * from "yjs";`, __dirname);

    const out = {
        docSync_core_client: {...docSyncCore, runtime_deps: 0},
        docSync_widget_all_in_one_cdn: widgetRaw
            ? {raw_bytes: widgetRaw.byteLength, gzip_bytes: gzipSync(widgetRaw).byteLength, includes: "CRDT + WS/P2P + Editor/Canvas/Sheet Shadow DOM widgets + AI Client"}
            : null,
        yjs: {...yjsBundle, runtime_deps: 1},
    };

    if (automergeInfo?.pkgDir) {
        const wasmPath = resolve(automergeInfo.pkgDir, "dist/automerge.wasm");
        const altWasm = resolve(automergeInfo.pkgDir, "dist/mjs/automerge_wasm_bg.wasm");
        const actualWasm = existsSync(wasmPath) ? wasmPath : existsSync(altWasm) ? altWasm : null;
        if (actualWasm) {
            const buf = readFileSync(actualWasm);
            out.automerge_wasm_binary = {raw_bytes: buf.byteLength, gzip_bytes: gzipSync(buf).byteLength};
        }
    }
    return out;
}

async function main() {
    const automergeInfo = await loadOptionalAutomerge();
    const docSyncPkg = JSON.parse(readFileSync(resolve(root, "packages/doc-sync/package.json"), "utf8"));
    const yjsPkg = JSON.parse(readFileSync(resolve(root, "node_modules/yjs/package.json"), "utf8"));

    const report = {
        recorded_at: new Date().toISOString(),
        environment: {
            node: process.version,
            platform: `${os.platform()} ${os.arch()}`,
            cpu: os.cpus()[0]?.model ?? "unknown",
        },
        versions: {
            "@barocss/doc-sync": docSyncPkg.version,
            yjs: yjsPkg.version,
            "@automerge/automerge": automergeInfo ? automergeInfo.version : "not-installed",
        },
        workloads: {
            sequential_5k_inserts: benchSequential(automergeInfo?.Automerge),
            remote_100k_single_char_convergence: benchRemote100k(automergeInfo?.Automerge),
            concurrent_2actors_200_rounds: benchConcurrent2Actors(automergeInfo?.Automerge),
            wire_and_snapshot_10k: benchWireSize(automergeInfo?.Automerge),
            heap_50k_doc: benchHeap50k(automergeInfo?.Automerge),
            bundles: await benchBundles(automergeInfo),
        },
    };

    const formatted = JSON.stringify(report, null, 2);
    if (outPath) {
        mkdirSync(dirname(outPath), {recursive: true});
        writeFileSync(outPath, formatted + "\n", "utf8");
    }
    console.log(formatted);
}

main().catch(err => {
    console.error(err);
    process.exit(1);
});
