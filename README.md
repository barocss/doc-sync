# DocSync

Schema-driven collaborative documents, local editing, and editor bindings in TypeScript.

DocSync represents documents as CRDT token sequences. Applications supply node,
attribute, mark, and child rules; the engine provides editing, identity-preserving
operations, per-actor History, synchronization, and recovery primitives. The core
has **no external runtime dependencies**. Editor bindings and Presence views are
separate, optional packages.

All twelve library packages are public on npm. Use Node.js **22.18 or newer**:

```sh
npm install @barocss/doc-sync
```

Install an editor binding or Presence wrapper only when your application needs it.
Each package README lists its peers and lifecycle requirements.

[Documentation](https://doc-sync.barocss.com/) ·
[Getting started](apps/docs/src/guide/getting-started.md) ·
[Benchmarks](docs/benchmarks.md) ·
[Rust SDK guide](docs/rust-sdk-guide.md) ·
[v0.3.0 milestone](docs/v0.3.0-milestone.md) ·
[v0.2.0 milestone](docs/v0.2.0-milestone.md) ·
[Roadmap and verification](docs/roadmap-status.md) ·
[Maintainer handoff](HANDOFF.md)

## Start locally

Use **Node.js 22.18 or later** and npm. A modern browser is needed for the demos.

```sh
git clone https://github.com/barocss/doc-sync.git
cd doc-sync
npm ci
npm run build
npm run dev:client
```

Follow the URL printed by the demo. `dev:client` demonstrates ProseMirror, Tiptap,
Slate and Lexical in local/synchronized modes. `npm run dev` starts the original
HTTP/SSE demo at `http://localhost:5410`; `npm run dev:local` needs no document
server. Demos are development examples, not public deployment templates.

### A local document in one file

Save this as `example.ts` in the repository root after building, then run
`node example.ts`. The same API works in a browser bundle.

<!-- readme-example:local -->
```ts
import assert from 'node:assert/strict';
import {Client} from '@barocss/doc-sync/client';
import type {Schema} from '@barocss/doc-sync';

const schema: Schema = {
    root: 'document',
    marks: ['bold'],
    nodes: {
        document: {shape: 'flow', children: ['paragraph'], default: 'paragraph'},
        paragraph: {shape: 'text'},
    },
};
const client = new Client({schema, actor: 'local-example'});
client.edit([{op: 'insert', at: [0, 0], content: 'Hello'}]);
const first = client.model().children?.[0]?.runs?.[0];
assert(first && 'text' in first);
assert.equal(first.text, 'Hello');
client.undo();
client.redo();
const saved = JSON.parse(JSON.stringify(client.captureState()));
const reopened = Client.fromState(saved, {schema});
assert.deepEqual(reopened.model(), client.model());
reopened.dispose();
client.dispose();
```

`edit()` already applies and records the action; do not apply its returned
operations again. `captureState()` is an explicit local snapshot, not automatic
persistence. The application must save it successfully and manage its lifetime.

## Choose your packages

Every package README has setup, API usage, lifecycle, and support boundaries.

| Package | Use it for |
| --- | --- |
| [`@barocss/doc-sync`](packages/doc-sync/README.md) | CRDT, Client, local/sync backends, core server (`DocHub`, `DurableHubStore`, fencing), schema, data, Presence |
| [`@barocss/doc-sync-cloud`](packages/doc-sync-cloud/README.md) | Multi-tenant SaaS control plane, Room JWT auth, metering, quotas, billing, threads, webhooks, rich versions, AI governance |
| [`@barocss/doc-sync-prosemirror`](packages/doc-sync-prosemirror/README.md) | ProseMirror schema conversion and binding |
| [`@barocss/doc-sync-tiptap`](packages/doc-sync-tiptap/README.md) | Tiptap extension using the ProseMirror binding |
| [`@barocss/doc-sync-slate`](packages/doc-sync-slate/README.md) | Slate binding and codec |
| [`@barocss/doc-sync-lexical`](packages/doc-sync-lexical/README.md) | Lexical nodes, schema conversion and binding |
| [`@barocss/doc-sync-presence-ui`](packages/doc-sync-presence-ui/README.md) | Framework-free cursor, selection, draft and avatar views |
| [`@barocss/doc-sync-presence-react`](packages/doc-sync-presence-react/README.md) | React Presence components and hooks |
| [`@barocss/doc-sync-presence-vue`](packages/doc-sync-presence-vue/README.md) | Vue Presence components and composables |
| [`@barocss/doc-sync-presence-svelte`](packages/doc-sync-presence-svelte/README.md) | Svelte Presence component and store |
| [`@barocss/doc-sync-presence-solid`](packages/doc-sync-presence-solid/README.md) | SolidJS Presence components and accessors |
| [`@barocss/doc-sync-widget`](packages/doc-sync-widget/README.md) | Zero-dependency Web Components (`<doc-sync-editor>`, `<doc-sync-canvas>`, `<doc-sync-sheet>`) and `DocSyncAiClient` |

There is no `doc-sync-core` package or core `/prosemirror` export. Import each
binding by its package name. Use the npm installation instructions in each
package README for another project.
`npm run check:packages` builds, packs and installs all twelve packages in isolated
local consumers; it does not publish them.

### Using Tiptap

The Tiptap binding is implemented as `@barocss/doc-sync-tiptap`, with `DocSync`
and `createTiptapExtensions`. Start with the [Tiptap guide](https://doc-sync.barocss.com/guide/tiptap.html)
or its [package README](packages/doc-sync-tiptap/README.md). Run
`node apps/demo/tiptap/start.mjs` after the workspace build for its two-editor demo.
It uses Tiptap 3.32.2 and the separate ProseMirror binding; its generated schema
must not be mixed with StarterKit schema/history extensions.

## Build an editor

1. Define the [schema](apps/docs/src/guide/schema.md) and use
   [schema diagnostics/preflight](apps/docs/src/guide/schema-transition.md) before
   changing it. Identity and compatibility are protocol contracts, not merely UI
   validation.
2. Create a [Client](apps/docs/src/guide/client.md). Without transport it is local;
   adding `actor` and `transport` at construction selects synchronization. Mode
   cannot be switched later. Active replicas must have distinct actor IDs.
3. Mount an [editor binding](apps/docs/src/guide/editors.md). Bindings create a
   host per view. Multiple views of one client share an actor and History; they
   are not independent collaborators.
4. Implement [server routing, authentication and recovery](apps/docs/src/guide/sync.md)
   for your application. A profile, actor name or Presence message is not permission.
5. Dispose bindings/subscriptions when views unmount, and dispose the client when
   its owner closes the document. Handle pending changes and recovery before
   discarding synchronized state.

### Additional domains

- [Shared maps and lists](apps/docs/src/guide/shared-data.md): `Client.data` with
  `createDataSchema()` and server `createDataHub` (opt-in tombstone GC compaction via `enableGc: true`).
- [Graphic schemas](apps/docs/src/guide/graphic-schema.md): empty/stored containers
  use the TypeScript engine; text bindings do not provide canvas rendering (`<doc-sync-canvas>` provides an embeddable SVG whiteboard).
- [Spreadsheets](apps/docs/src/schemas/spreadsheets.md): `StructuralSheetSyncClient` integrates
  `StructuralSheet` (S3) with `Client`/`DocHub` synchronization alongside `SparseSheet`.
- [Presence](apps/docs/src/guide/presence-components.md): ephemeral state and optional
  UI, separate from persistent document History. The host maps document positions
  to screen coordinates.
- [AI and bots](apps/docs/src/ai/index.md): Track-Changes proposals, cooperative section
  leases, Hosted MCP (`/v1/mcp`), and private bot workspaces. Real-model quality and
  automatic authority are not implied. See [bot roadmap](docs/bot-roadmap.md).
- [Rust SDK](docs/rust-sdk-guide.md): experimental native APIs with a bounded
  support matrix. Rust/WASM is not a selectable production Client backend.

## Benchmarks and performance summary

Recorded benchmarks live in [`benchmarks/results`](benchmarks/results) and are
summarized in [docs/benchmarks.md](docs/benchmarks.md),
[docs/v0.3.0-milestone.md](docs/v0.3.0-milestone.md), and
[apps/docs/src/performance.md](apps/docs/src/performance.md).

| Area | Workload & environment | Recorded result |
| --- | --- | --- |
| v0.3.0 100k CRDT vs `yjs` `v13.6.33` | 100,031 chars · 625 paragraphs · 41,549 edits (Node `v22.23.5`, `seed=1`) | `ours-run-bin`: local `p50 0.0025 ms` (vs Yjs `0.0035 ms`), remote `52 ms` (vs Yjs `179 ms`, **3.4× faster**), `toJSON()` `0.390 ms` (vs Yjs `0.930 ms`), wire `20 B/op` (`16 B` 1-char; `9 B` WS vs Yjs `23 B/op`), save `309 KB` (vs Yjs `283 KB`), heap `6,577 KB` (vs `v0.1` `35,619 KB`, Yjs `3,419 KB`) |
| Structural split/merge & 5,000-paragraph scaling | 50k paragraph mid-point `Enter`+`Backspace`; 5,000 paragraphs typing | Split+merge `0.020 ms` / **`222 B`** (vs `y-prosemirror` `0.215 ms` / `96,732 B`, **436× smaller**); 50k range delete **`12–31 B`** (`TicketSpan` RLE vs `1.49 MB` JSON); 5,000-paragraph 1,000 keystrokes **`4.74 ms`** (`O(1)` `LineLayoutCache`, **128× faster**) |
| Core receive (`Doc.apply + toJSON`) | 100k / 1M UTF-16 units (Node 22.19.0, p95 median) | `82.955 -> 25.697 ms` (-69.0%); `1,049.757 -> 352.018 ms` (-66.5%) |
| Scoped text receive | 100k-char remote insert (Node 22.19.0, p95) | Plain `0.999 ms`; prior move `95.088 -> 14.220 ms`; required-child `35.144 -> 2.061 ms` (full-model reads `2 -> 0`) |
| Editor single-char insert | 100k chars, median (Node / Chrome 4-editor) | Slate `19.170 -> 5.985 ms`; Lexical `31.259 -> 18.450 ms`; 59/64 paired Chrome cells pass (5 local 10k p95 cells `INVESTIGATE`) |
| Sparse spreadsheet sync | 10,000 populated cells (Chrome 156 / Apple M3 Max) | 10k peer convergence p95 `287.0 -> 33.8 ms` (-88.2%); render CPU p95 `5.4 ms` |

Reproduce the multi-paragraph CRDT and Yjs comparison locally:

```sh
node benchmarks/run.ts --chars 10000,100000 --targets ours,ours-run,ours-run-bin,yjs
```

See [docs/benchmarks.md](docs/benchmarks.md) and [docs/v0.3.0-milestone.md](docs/v0.3.0-milestone.md) for the complete breakdown, memory figures, and measurement caveats.

## Experimental native Rust SDK

The private [Rust SDK](experiments/rust-sdk/README.md) provides native document,
operation, History, selection and checkpoint APIs over the experimental core.
Production server (`DocHub`), browser `Client`, all four editor bindings, and MCP
run on TypeScript (`typescriptClientEngineFactory`); Rust is experimental and
does not ship a selectable production Rust/WASM `ClientEngineFactory`.

| Directory | Role |
| --- | --- |
| `experiments/rust-sdk` | Private Cargo crate `doc-sync-native-sdk` (6 fixed presets, `GraphicDocument`, `SparseSheet`, bounded `RuntimeDocument`/`RuntimeSheet`) |
| `experiments/rust-shadow` | Native semantic CRDT core (`general`, `nested`, `movement`, `shapes`, `fields`, `required`, `history`, `selection`) |
| `experiments/rust-core` & `experiments/rust-bridge` | Isolated UTF-16 Vec/Gap storage and storage-only `wasm32-unknown-unknown` target (no `wasm-bindgen`, 1,048,576 UTF-16 limit) |
| `experiments/rust-*-harness` & `experiments/runtime-schema-native` | Differential comparison harnesses against the TypeScript core |

Run native tests, examples, and differential checks locally:

```sh
cargo test --offline --manifest-path experiments/rust-shadow/Cargo.toml
cargo run --offline --locked --manifest-path experiments/rust-sdk/Cargo.toml --example runtime_quickstart
cargo run --offline --locked --manifest-path experiments/rust-sdk/Cargo.toml --example two_actors
node experiments/runtime-schema-native/compare.mjs
```

See [docs/rust-sdk-guide.md](docs/rust-sdk-guide.md) for the full crate map, WASM
build steps, and TypeScript core integration boundaries, or start with the
[Cargo path-dependency quickstart](apps/docs/src/guide/rust.md#use-the-native-rust-sdk)
and [selection, checkpoint, retry and History recipe](apps/docs/src/guide/rust.md#checkpoint-retry-selection-and-history-recipe).
The [Rust delivery roadmap](docs/rust-roadmap.md) and
[schema editing queue](docs/schema-editing-roadmap.md) track remaining native
compilation, sessions/recovery/GC, WASM and editor gates.

## v0.3.0 milestone and roadmap

The `v0.3.0` release tracks are recorded in
[docs/v0.3.0-milestone.md](docs/v0.3.0-milestone.md) (building on [docs/v0.2.0-milestone.md](docs/v0.2.0-milestone.md)):

- **Run-Length Block-Splitting RGA & `O(1)` `LineLayoutCache` (Delivered)**: `runCompression: true` cuts 100k-character JS heap by **5.5×** (`35.6 MB -> 6.5 MB`), preserves tail anchors on paragraph splits (`222 B` vs `96.7 KB` in `y-prosemirror`), and eliminates `O(B)` top-level block scans (**128× faster** at 5,000 paragraphs).
- **`"DSB1"` Binary Wire, Snapshot, and Postgres Storage Codec (Delivered)**: `"binary-v1"` WebSocket auto-negotiation (`WebSocketTransport` + `WsRoomHandler`), `TicketSpan` RLE compressing 50k range deletes to `12–31 B`, and `PostgresStorageAdapter` `BYTEA` checkpoints/WAL with actor interning, 32-byte raw SHA-256 receipts, and zero-downtime JSONB fallback.
- **Core vs `@barocss/doc-sync-cloud` Split, Multi-Pod Fencing, and Lossless Time-Travel (Delivered)**: Twelve public npm packages, `RoomOwnershipFence` (`MemoryRoomOwnershipFence`, `PostgresRoomOwnershipFence`) enforcing monotonic `fencing_token` single-owner semantics across pods, and rich `VersionStore` + `DurableHubStore.restoreModel`.

See [docs/v0.3.0-milestone.md](docs/v0.3.0-milestone.md) for architectural details and release exit criteria.

## Development and documentation

Run from the repository root after `npm ci`:

| Command | What it checks or starts |
| --- | --- |
| `npm run build` | Compiled ESM and declaration outputs in dependency order |
| `npm run typecheck` | Workspace TypeScript (builds packages first) |
| `npm test` | Workspace tests, including bounded randomized scenarios |
| `npm run check:readmes` | Package coverage, local README links and executable root/core snippets |
| `npm run check:packages` | Tarballs, exports, peer dependencies and isolated consumers |
| `npm run docs:build` | VitePress site and generated content |
| `npm run docs:check` | Built documentation pages, links and English prose |
| `npm run docs:dev` | Local documentation development server |

See [documentation maintenance](apps/docs/src/guide/documentation.md) for sources,
example verification and package README conventions. Generated `dist` files are
not source edits. Run browser checks separately when changing user interactions;
unit tests do not prove IME, accessibility or real-browser behavior.

Performance reports and past validation remain in [`benchmarks/results`](benchmarks/results),
[`HANDOFF.md`](HANDOFF.md), and the [roadmap status](docs/roadmap-status.md).
Their dates, commits and scopes matter: historical results are not new measurements.
Long-duration load testing and registry publication are separate release activities.
