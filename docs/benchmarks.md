# CRDT Benchmarks & Performance Summary

This report consolidates the recorded performance measurements from
[`benchmarks/results`](../benchmarks/results) and
[apps/docs/src/performance.md](../apps/docs/src/performance.md). Every figure
below is tied to its recorded commit, hardware, and runtime environment—past
measurements are historical baselines, not guarantees on other workloads.

## Scope and comparison caveats

- **What is measured**: Internal TypeScript CRDT receive/materialization
  latency and heap usage, scoped text receive, structural event verification,
  four editor bindings (ProseMirror, Tiptap, Slate, Lexical), sparse spreadsheet
  convergence, `Client.data` collection caches, isolated Native Rust / WASM vs
  Node.js gap-buffer storage, and a reproducible head-to-head benchmark against
  **Yjs** and **Automerge**.
- **Cross-library comparison caveats**: DocSync enforces a schema-validated
  block/run document tree with JSON wire ops (`0` external runtime dependencies),
  whereas Yjs optimizes raw unstructured text runs with lib0 binary framing and
  Automerge compiles a Rust columnar CRDT to WASM. Numbers below measure matched
  single-paragraph plain-text editing workloads; see the capability matrix for
  architectural trade-offs.

## Head-to-head CRDT comparison (DocSync vs Yjs vs Automerge)

Recorded on **Node.js 22.19.0 / Apple M3 Max (darwin arm64)** using
[`benchmarks/compare-crdt.mjs`](../benchmarks/compare-crdt.mjs)
(receipt: [`benchmarks/results/crdt-comparison-2026-12-10.json`](../benchmarks/results/crdt-comparison-2026-12-10.json)):

- `@barocss/doc-sync` `0.1.1` (TypeScript, 0 runtime deps, JSON wire format)
- `yjs` `13.6.33` (JavaScript, `lib0` binary framing)
- `@automerge/automerge` `3.5.0` (Rust WASM binary, columnar wire format)

| Workload | `@barocss/doc-sync` `0.1.1` | `yjs` `13.6.33` | `@automerge/automerge` `3.5.0` |
| --- | --- | --- | --- |
| Sequential 5,000 single-char inserts (p50 / p95) | `43.72 ms` / `57.89 ms` (**2.8x faster than Automerge**) | `7.25 ms` / `12.08 ms` | `121.67 ms` / `124.75 ms` |
| 100k-char remote 1-char convergence, incremental apply (p50 / p95) | `0.95 ms` / `1.91 ms` (`Doc.apply` wire decode + merge) | `0.031 ms` / `0.51 ms` | `21.60 ms` / `22.25 ms` |
| 100k-char remote 1-char + full tree read (`toJSON`) (p50 / p95) | `25.12 ms` / `27.01 ms` (full schema AST rebuild) | `0.031 ms` / `0.51 ms` | `21.60 ms` / `22.25 ms` |
| Concurrent 2-actor interleaved edits (200 rounds / 400 ops, p50 / p95) | `17.73 ms` / `20.18 ms` (**2.5x faster than Automerge**) | `3.60 ms` / `5.29 ms` | `45.03 ms` / `45.55 ms` |
| 10k-char snapshot (raw / gzip) | `100.2 KB` / `663 B` (JSON) | `10.0 KB` / `142 B` (lib0 binary) | `319 B` / `310 B` (columnar RLE) |
| 1-char delta wire size | `106 B` (JSON) | `27 B` (lib0 binary) | `107 B` (binary change) |
| 50k-char steady-state JS heap (avg per doc) | `16.86 MB` (token-level tree) | `4.1 KB` (coalesced `Y.Text` run) | `101.4 KB` JS heap (+ WASM linear memory) |
| Browser bundle size (minified / gzip) | `226.7 KB` / **`68.1 KB`** core (`308.9 KB` / **`90.4 KB`** all-in-one Widget CDN) | `93.3 KB` / `28.8 KB` (CRDT primitive only) | `3,644 KB` / **`1,147 KB`** WASM binary alone |

### Architectural & capability comparison

| Capability | `@barocss/doc-sync` | `yjs` | `@automerge/automerge` |
| --- | --- | --- | --- |
| Raw unstructured text CRDT speed & wire compactness | Good (`0.95 ms` scoped 100k apply; JSON ops) | **Best** (coalesced runs, lib0 binary) | Columnar snapshots; higher per-change WASM overhead |
| Browser cold-load footprint | **Tiny** (`68 KB` gzip core, `90 KB` gzip full UI widget, 0 WASM) | **Smallest** (`29 KB` gzip core, bring your own server/UI) | Heavy (`1.15 MB` gzip WASM binary) |
| Schema-validated AST invariants & non-additive migration planner | **Built-in** | External / editor-side | External |
| Drop-in Shadow DOM widgets (`<doc-sync-editor\|canvas\|sheet>`) | **Built-in** (`@barocss/doc-sync-widget`) | Separate ecosystem | Separate ecosystem |
| AI-native collaboration (Track-Changes Proposals, 409 Section Leases, Kill-Switch, Hosted MCP) | **Built-in** (Node + Postgres + Cloudflare Durable Objects) | Not built-in | Not built-in |

Reproduce locally (runs DocSync vs Yjs out of the box; pass `AUTOMERGE_PATH` to include Automerge without adding its 47 MB package to the workspace lockfile):

```sh
npm run bench:compare
```

## Core receive materialization (`Doc.apply + Doc.toJSON`)

Measured on **Node.js 22.19.0** (medians of per-process p95s, plain 1-paragraph
documents):

| Document size | Before (p95 ms) | After (p95 ms) | Reduction | Memory notes |
| --- | --- | --- | --- | --- |
| 100,000 UTF-16 units | `82.955 ms` | `25.697 ms` | **-69.0%** | — |
| 1,000,000 UTF-16 units | `1,049.757 ms` | `352.018 ms` | **-66.5%** | Cold heap `251.899 -> 251.915 MiB`; warm heap `292.820 -> 291.880 MiB` |

## Scoped text receive & structural event verification

Measured on **Node.js 22.19.0** with a `100,000`-character body (p95 ms):

| Scenario | Before (p95 ms) | After (p95 ms) | Repeat (p95 ms) | Notes |
| --- | --- | --- | --- | --- |
| Remote text insert (plain doc) | — | `0.999 ms` | — | Full-model reads dropped `2 -> 0` |
| Remote text insert (prior block move) | `95.088 ms` | `14.220 ms` | `81.507 -> 12.827 ms` | Full-model reads dropped `2 -> 0` |
| Remote text insert (required-child rule) | `35.144 ms` | `2.061 ms` | `26.413 -> 1.904 ms` | Full-model reads dropped `2 -> 0` |
| Structural verification: root split/join | `65.746 ms` | `21.147 ms` | `60.397 -> 13.172 ms` | 100k-char body + nested |
| Structural verification: nested split/join | `56.563 ms` | `5.453 ms` | `51.190 -> 3.617 ms` | 100k-char body + nested |
| Structural verification: cell merge/split | `68.858 ms` | `17.323 ms` | `62.262 -> 16.221 ms` | 100k-char body + nested |

## Editor bindings & unified client

- **Slate single-char insert (100k chars, median)**: `19.170 -> 5.985 ms`.
  Note: 10k p95 tail (`2.123 -> 4.481 ms`) remains under investigation (tracked in `#42`).
- **Lexical single-char insert (100k chars, median)**: `31.259 -> 18.450 ms`.
- **Chrome 4-editor trusted input**: **59 / 64** paired DOM cells meet guards
  (all 100k and sync cells pass; 5 local 10k p95 cells exceed guard and carry
  status `INVESTIGATE`, tracked in `#42`).

## Sparse spreadsheet & collection access

- **Sparse spreadsheet (10,000 populated cells, Chrome 156 / Apple M3 Max)**:
  - Server incremental batch preflight reduced 10k peer convergence p95 from
    `287.0 -> 33.8 ms` (**-88.2%**, ~8.5x faster).
  - Final view 10k convergence: `17.9 ms` (p50) / `26.8 ms` (p95); render CPU
    p95 `5.4 ms`.
- **Collection access (`Client.data`, 10k List + 10k Map, Node 24.22.1)**:
  - Cached last List entry: `0.206 -> 0.0013 ms`.
  - Cached Map size: `1.962 -> 0.0003 ms`.

## Native Rust vs Node.js & isolated WASM gap storage

Measured on **100,000 initial UTF-16 units** with **10,000 edits** (seed
`305419896`, pipeline median ms):

| Workload | Node.js | Native Rust |
| --- | --- | --- |
| Cursor-local edits | `0.928 ms` | `0.139 ms` |
| Far jump edits | `9.236 ms` | `8.216 ms` |
| Alternating ends | `30.002 ms` | `27.108 ms` |
| Sampled whole-process RSS | `63,616–65,104 KiB` | `2,928–3,056 KiB` |

**Isolated WASM storage caveat**: Batching isolated storage operations over
the WASM boundary was **slower** than pure JS in both Node 24 (`1.759 ms` JS vs
`8.050 ms` WASM) and Chrome (`1.700 ms` JS vs `7.300 ms` WASM). This is one of
the reasons Rust/WASM is not currently shipped as a browser `Client` backend.

## Reproducing benchmarks locally

Run from the repository root after `npm ci && npm run build`:

```sh
node benchmarks/structure.ts --chars 10000,100000 --samples 30 --out /tmp/new-structure.json
```

Additional benchmark harnesses live in `benchmarks/` (including
`core-performance.mjs`, `receive-model.mjs`, `spreadsheet-s2.mjs`,
`data-point-cache.mjs`, and `chrome-input-tail-diagnostic.mjs`). Full narrative
analysis and historical receipts remain in
[apps/docs/src/performance.md](../apps/docs/src/performance.md) and
[`benchmarks/results`](../benchmarks/results).

## SaaS Cloud & Multi-Agent Concurrency Load Benchmark

Run `node scripts/bench-saas-load.mjs` to exercise live multi-client WebSocket CRDT convergence, cooperative multi-agent lease contention, and AI proposal + SSE fan-out throughput against `apps/cloud-server`.

| Workload | Scale | Measured Result | Integrity Check |
| --- | --- | --- | --- |
| Human + AI Concurrent CRDT Sync | 50 WS humans + 5 streaming AI agents (55 peers) | Ramp `97.45ms` · Sync `88.6ms` · `p50 64.55ms` / `p95 80.89ms` / `p99 81.02ms` | 100% byte-for-byte convergence across all 55 peers |
| Multi-Agent Section Lease Contention | 10 rounds × 10 concurrent agents (100 races) | `p95 5.18ms/round` | 10/10 strict single-winner exclusivity, 90/90 `409 lease_conflict` |
| AI Proposals + Live SSE Fan-Out | 100 rapid proposals with live SSE subscriber | `2,059 proposals/sec` (`48.56ms`) · SSE `p50 0.40ms` / `p95 0.73ms` / `p99 1.56ms` | 100/100 SSE frames delivered in order |
