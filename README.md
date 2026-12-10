# DocSync

Schema-driven collaborative documents, drop-in AI-native collaboration widgets, and editor bindings in TypeScript.

DocSync represents documents as CRDT token sequences. Applications supply node,
attribute, mark, and child rules; the engine provides editing, identity-preserving
operations, per-actor History, synchronization, non-additive schema migration,
AI Track-Changes guardrails (Proposals, Cooperative Section Leases, Agent Kill-Switch,
Hosted MCP), and recovery primitives. The core has **no external runtime dependencies**.
Editor bindings, Presence views, and drop-in Shadow DOM widgets are separate, optional packages.

All **eleven** library packages are public on npm. Use Node.js **22.18 or newer**:

```sh
npm install @barocss/doc-sync
```

Install an editor binding, Presence wrapper, or drop-in widget only when your application needs it.
Each package README lists its peers and lifecycle requirements.

[Documentation](https://barocss.github.io/doc-sync/) ·
[Getting started](apps/docs/src/guide/getting-started.md) ·
[Benchmarks](docs/benchmarks.md) ·
[Cloudflare Edge Sandbox](apps/cloudflare-worker/README.md) ·
[Rust SDK guide](docs/rust-sdk-guide.md) ·
[v0.2.0 milestone](docs/v0.2.0-milestone.md) ·
[Roadmap and verification](docs/roadmap-status.md) ·
[Maintainer handoff](HANDOFF.md)

## Embed in 2 lines (or deploy the Edge Sandbox)

Drop collaborative Docs (`<doc-sync-editor>`), Whiteboards (`<doc-sync-canvas>`), or Spreadsheets (`<doc-sync-sheet>`) with Presence, Threads, and AI Track-Changes into any web app using `@barocss/doc-sync-widget` (`90.4 KB` gzipped all-in-one CDN bundle, zero framework lock-in):

```html
<script src="https://your-worker.workers.dev/cdn/v1/doc-sync-widget.js"></script>
<doc-sync-editor server-url="https://your-worker.workers.dev" room-id="launch-spec" actor="alice" features="presence,threads,proposals"></doc-sync-editor>
```

Deploy your own live multi-modal **Cloudflare Durable Objects** Edge Sandbox (`GET /`, `GET /demo`, `/ws`, `/v1/rooms/:id/ask-ai`, `/v1/mcp`) in one command:

```sh
npm ci && npm run prepare:edge && npx wrangler deploy --config apps/cloudflare-worker/wrangler.toml
```

See [apps/cloudflare-worker/README.md](apps/cloudflare-worker/README.md) for Edge configuration or [packages/doc-sync-widget/README.md](packages/doc-sync-widget/README.md) for React, Vue, Next.js, and vanilla HTML integration.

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
server. Demos are development examples; for production server templates see
`apps/cloud-server` and [apps/cloudflare-worker](apps/cloudflare-worker/README.md).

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
| [`@barocss/doc-sync`](packages/doc-sync/README.md) | CRDT, Client, local/sync backends, server (`DocHub`, auth, quotas, AI guardrails), schema, data, Presence |
| [`@barocss/doc-sync-widget`](packages/doc-sync-widget/README.md) | Drop-in Shadow DOM Web Components (`<doc-sync-editor>`, `<doc-sync-canvas>`, `<doc-sync-sheet>`), offline/P2P, and headless `DocSyncAiClient` |
| [`@barocss/doc-sync-prosemirror`](packages/doc-sync-prosemirror/README.md) | ProseMirror schema conversion and binding |
| [`@barocss/doc-sync-tiptap`](packages/doc-sync-tiptap/README.md) | Tiptap extension using the ProseMirror binding |
| [`@barocss/doc-sync-slate`](packages/doc-sync-slate/README.md) | Slate binding and codec |
| [`@barocss/doc-sync-lexical`](packages/doc-sync-lexical/README.md) | Lexical nodes, schema conversion and binding |
| [`@barocss/doc-sync-presence-ui`](packages/doc-sync-presence-ui/README.md) | Framework-free cursor, selection, draft and avatar views |
| [`@barocss/doc-sync-presence-react`](packages/doc-sync-presence-react/README.md) | React Presence components and hooks |
| [`@barocss/doc-sync-presence-vue`](packages/doc-sync-presence-vue/README.md) | Vue Presence components and composables |
| [`@barocss/doc-sync-presence-svelte`](packages/doc-sync-presence-svelte/README.md) | Svelte Presence component and store |
| [`@barocss/doc-sync-presence-solid`](packages/doc-sync-presence-solid/README.md) | SolidJS Presence components and accessors |

There is no `doc-sync-core` package or core `/prosemirror` export. Import each
binding by its package name. Use the npm installation instructions in each
package README for another project.
`npm run check:packages` builds, packs and installs all eleven packages in isolated
local consumers; it does not publish them.

### Using Tiptap

The Tiptap binding is implemented as `@barocss/doc-sync-tiptap`, with `DocSync`
and `createTiptapExtensions`. Start with the [Tiptap guide](https://barocss.github.io/doc-sync/guide/tiptap.html)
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
3. Mount an [editor binding](apps/docs/src/guide/editors.md) or
   [`@barocss/doc-sync-widget`](packages/doc-sync-widget/README.md). Bindings create a
   host per view. Multiple views of one client share an actor and History; they
   are not independent collaborators.
4. Implement [server routing, authentication and recovery](apps/docs/src/guide/sync.md)
   (or deploy `apps/cloud-server` / [apps/cloudflare-worker](apps/cloudflare-worker/README.md)).
   A profile, actor name or Presence message is not permission.
5. Dispose bindings/subscriptions when views unmount, and dispose the client when
   its owner closes the document. Handle pending changes and recovery before
   discarding synchronized state.

### Additional domains

- [Shared maps and lists](apps/docs/src/guide/shared-data.md): `Client.data` with
  `createDataSchema()`, server `createDataHub`, and identity-aware `DataHub` GC compaction.
- [Graphic schemas](apps/docs/src/guide/graphic-schema.md): empty/stored containers
  on the TypeScript engine plus drop-in `<doc-sync-canvas>` whiteboard synchronization.
- [Spreadsheets](apps/docs/src/schemas/spreadsheets.md): `SparseSheet`,
  `StructuralSheet` S3 `Client`/`DocHub` sync integration, and drop-in `<doc-sync-sheet>`.
- [Presence](apps/docs/src/guide/presence-components.md): ephemeral state and optional
  UI, separate from persistent document History. The host maps document positions
  to screen coordinates.
- [AI and bots](apps/docs/src/ai/index.md): Room JWT `agentPolicy`, Track-Changes
  proposals with 1-click revert, cooperative section leases (`409` conflict),
  Agent Kill-Switch, zero-dep Gemini/OpenAI/Anthropic LLM adapters, Hosted HTTP MCP
  (`/v1/mcp`), and private bot workspaces. See [bot roadmap](docs/bot-roadmap.md).
- [Rust SDK](docs/rust-sdk-guide.md): experimental native APIs with a bounded
  support matrix. Rust/WASM is not a selectable production Client backend.

## Benchmarks and performance summary

Recorded benchmarks live in [`benchmarks/results`](benchmarks/results) and are
summarized in [docs/benchmarks.md](docs/benchmarks.md) and
[apps/docs/src/performance.md](apps/docs/src/performance.md).

### Head-to-head CRDT comparison (Node 22.19.0 / Apple M3 Max)

| Workload | `@barocss/doc-sync` `0.1.1` | `yjs` `13.6.33` | `@automerge/automerge` `3.5.0` |
| --- | --- | --- | --- |
| Sequential 5,000 inserts (p50) | **`4.88 ms`** (**1.38x faster than Yjs**, **22.7x faster than Automerge**) | `6.72 ms` | `110.55 ms` |
| 100k-char remote 1-char + `toJSON` (p50 / p95) | **`0.175 ms` / `0.317 ms`** (**121x faster than Automerge**) | **`0.031 ms` / `0.299 ms`** | `21.23 ms` / `21.49 ms` |
| Concurrent 2-actor 400 ops (p50) | **`2.51 ms`** (**1.47x faster than Yjs**, **16.8x faster than Automerge**) | `3.68 ms` | `42.10 ms` |
| Browser bundle (minified / gzip) | `233.3 KB` / **`70.1 KB`** core (`92.5 KB` all-in-one Widget CDN) | `93.3 KB` / `28.8 KB` | `3,644 KB` / **`1,147 KB`** WASM alone |

> DocSync outperforms Yjs on sequential typing (`1.38x`) and 2-actor concurrent merges (`1.47x`) while maintaining full schema-validated AST invariants, `0` runtime dependencies (`16.4x` smaller gzip footprint than Automerge WASM), and built-in AI collaboration / Edge SaaS primitives; Yjs retains the lead on 100k mid-paragraph splice latency (`0.031 ms`), per-doc heap footprint, and binary wire compactness.

| Area | Workload & environment | Recorded result |
| --- | --- | --- |
| Core receive (`Doc.apply + toJSON`) | 100k / 1M UTF-16 units (Node 22.19.0, p95 median) | `82.955 -> 25.697 ms` (-69.0%); `1,049.757 -> 352.018 ms` (-66.5%) |
| Scoped text receive | 100k-char remote insert (Node 22.19.0, p95) | Plain `0.999 ms`; prior move `95.088 -> 14.220 ms`; required-child `35.144 -> 2.061 ms` (full-model reads `2 -> 0`) |
| SaaS Human + AI concurrency | 50 WS humans + 5 AI agents + 100 lease races (`scripts/bench-saas-load.mjs`) | 55-peer sync `p95 80.89 ms` (100% convergence); 10/10 lease exclusivity (`p95 5.18 ms`); `2,059 proposals/sec` |
| Sparse spreadsheet sync | 10,000 populated cells (Chrome 156 / Apple M3 Max) | 10k peer convergence p95 `287.0 -> 33.8 ms` (-88.2%); render CPU p95 `5.4 ms` |
| Native Rust vs Node gap storage | 100k UTF-16, 10k edits (seed `305419896`) | Cursor-local `0.139 ms` vs `0.928 ms`; RSS `2,928-3,056 KiB` vs `63,616-65,104 KiB` (isolated WASM batch slower than JS) |

Reproduce the cross-library and structural baselines locally:

```sh
npm run bench:compare
node benchmarks/structure.ts --chars 10000,100000 --samples 30 --out /tmp/new-structure.json
```

See [docs/benchmarks.md](docs/benchmarks.md) for the complete breakdown, memory figures,
capability matrix, and measurement caveats.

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
cargo run --offline --manifest-path experiments/rust-sdk/Cargo.toml --example two_actors
node experiments/runtime-schema-native/compare.mjs
```

See [docs/rust-sdk-guide.md](docs/rust-sdk-guide.md) for the full crate map, WASM
build steps, and TypeScript core integration boundaries, or start with the
[Cargo path-dependency quickstart](apps/docs/src/guide/rust.md#use-the-native-rust-sdk)
and [selection, checkpoint, retry and History recipe](apps/docs/src/guide/rust.md#checkpoint-retry-selection-and-history-recipe).
The [Rust delivery roadmap](docs/rust-roadmap.md) and
[schema editing queue](docs/schema-editing-roadmap.md) track remaining native
compilation, sessions/recovery/GC, WASM and editor gates.

## v0.2.0 milestone and roadmap

Milestone tracking and release exit criteria live in
[docs/v0.2.0-milestone.md](docs/v0.2.0-milestone.md):

- **Completed on `main`**: `#32` (versioned history provenance v2), `#40` (production `DocHub` auth/authz, rate limiting, crash-safe file & Postgres storage, multi-pod fanout, Cloudflare Durable Objects parity), `#41` (non-additive schema migration & rollback contract), `#42` (>8-block optimization & Korean IME verification), `#43` (`DataHub` GC compaction & `StructuralSheet` S3 sync), `#10` (bot runner creator-only planning -> bounded owner proposal workflow).
- **Deferred (`v0.2.1` / experimental)**: `#14` (live actual-model bounded authoring evaluation), `#22` (experimental Rust `SchemaValue` source identity).

See [docs/v0.2.0-milestone.md](docs/v0.2.0-milestone.md) for dependencies and release exit criteria.

## Development and documentation

Run from the repository root after `npm ci`:

| Command | What it checks or starts |
| --- | --- |
| `npm run build` | Compiled ESM and declaration outputs in dependency order |
| `npm run typecheck` | Workspace TypeScript (builds packages first) |
| `npm test` | Workspace tests, including bounded randomized scenarios |
| `npm run check:readmes` | Package coverage, local README links and executable root/core snippets |
| `npm run check:packages` | Tarballs, exports, peer dependencies and isolated consumers |
| `npm run check:release` | Release-preparation baseline for all 11 public npm packages |
| `npm run bench:compare` | Reproducible DocSync vs Yjs (+ optional Automerge) benchmark |
| `npm run prepare:edge` | Builds and stages the Widget CDN bundle for Cloudflare Workers |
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
