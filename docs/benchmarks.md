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
  convergence, `Client.data` collection caches, and isolated Native Rust / WASM
  vs Node.js gap-buffer storage.
- **Third-party CRDT comparisons**: No head-to-head benchmark against external
  CRDT libraries (such as Yjs or Automerge) is currently recorded in
  `benchmarks/results`. Any future cross-library comparison should be added as a
  reproducible script with matched schema and editing semantics.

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
