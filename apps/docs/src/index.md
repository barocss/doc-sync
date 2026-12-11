---
title: Schema-defined collaborative documents
---

# doc-sync

<p class="lead">Define your document schema. Edit locally. Merge changes by stable token identity.</p>
<p class="package-name">@barocss/doc-sync · v0.2.0 · TypeScript · 0 runtime dependencies · 11 public npm packages</p>

doc-sync is a schema-defined document CRDT with a synchronization client, transport-independent Node/Postgres and Cloudflare Durable Objects server adapters, AI Track-Changes guardrails, drop-in Shadow DOM widgets, and ProseMirror, Tiptap, Slate, and Lexical bindings. The application provides the schema; the core works with document shapes rather than built-in paragraph or table names.

## Install from npm

All **eleven** `@barocss/*` packages are published on npm at `0.2.0` (Node.js 22.18+):

```sh
npm install @barocss/doc-sync
```

```ts
import {Client, type Schema} from "@barocss/doc-sync";

const schema: Schema = {
    root: "content",
    marks: ["bold"],
    nodes: {
        content: {shape: "flow", children: ["paragraph"], default: "paragraph"},
        paragraph: {shape: "text"},
    },
};

const client = new Client({schema});
client.edit([{op: "insert", at: [0, 0], content: "Hello, shared document."}]);
console.log(client.model());
```

[Use the same Client with or without a transport →](./guide/client)

## Embed in 2 lines with Shadow DOM widgets

Use [`@barocss/doc-sync-widget`](./guide/widgets) to drop collaborative rich-text editors (`<doc-sync-editor>`), whiteboards (`<doc-sync-canvas>`), or spreadsheets (`<doc-sync-sheet>`) with Presence, Threads, AI Track-Changes proposals, and Version snapshots into any web app:

```html
<script src="https://your-server.example/cdn/v1/doc-sync-widget.js"></script>
<doc-sync-editor server-url="https://your-server.example" room-id="launch-spec" actor="alice" features="presence,threads,proposals"></doc-sync-editor>
```

## Choose an editor binding

- [ProseMirror](./guide/prosemirror): `@barocss/doc-sync-prosemirror` — generated schema and `PmBinding`.
- [Tiptap](./guide/tiptap): `@barocss/doc-sync-tiptap` — `DocSync` extension and `createTiptapExtensions` (Tiptap 3.32.2).
- [Slate](./guide/slate): `@barocss/doc-sync-slate` — native operation binding and schema codec.
- [Lexical](./guide/lexical): `@barocss/doc-sync-lexical` — registered schema nodes and binding.
- [Drop-in widgets](./guide/widgets): `@barocss/doc-sync-widget` — Shadow DOM Web Components and headless `DocSyncAiClient`.

All bindings and Presence UI adapters (`@barocss/doc-sync-presence-ui`, React, Vue, Svelte, Solid) are independently versioned public npm packages. Start with the [packages overview](./guide/packages), [Tiptap editor example](./guide/tiptap#create-an-editor), or [two-editor demo](./guide/tiptap#run-the-two-editor-demo).

## What is new in v0.2.0

- **CRDT & editor performance**: Optimized `Doc`/`Edit`/`KeyIndex` hot paths (1.38x faster than Yjs on sequential 5k inserts and 1.47x faster on 2-actor concurrent merges while preserving schema-validated AST invariants), plus faster `>8`-block remote diffing and verified Korean IME composition. See [Performance evidence](./performance).
- **History v2 provenance & crash-safe server storage**: Versioned History v2 origin provenance across durable checkpoints, crash-safe `FileStorageAdapter`, `PostgresStorageAdapter` with single-writer advisory locks, WebSocket/WebRTC adapters, and Cloudflare Durable Objects parity.
- **Non-additive schema migration & DataHub GC**: Explicit migration planner with rollback and local handoff, `DataHub` identity-aware GC compaction, and `StructuralSheet` S3 `Client`/`DocHub` synchronization.
- **AI-native collaboration**: Room JWT `agentPolicy`, anchor-bound AI Track-Changes proposals, cooperative section leases (`409` conflict), mid-stream Kill-Switch, Hosted HTTP MCP (`/v1/mcp`), and creator-only bot proposal runner.

## Learn the contracts

- [Schema shapes](./guide/schema) define text, inline nodes, flows, groups, and grids.
- [Model operations](./guide/editing) connect an editor to stable CRDT operations, including block movement.
- [Editor integration paths](./guide/editors) include ProseMirror, Tiptap, Slate, Lexical, drop-in widgets, and the custom demo editor.
- [Change an open editor's schema](./guide/schema-transition) explains selection restoration and pending changes.
- [AI and bots](./ai/) covers [document server connection](./ai/server), hosted MCP, bounded reads, proposals, and recovery.
- [Client demo](./guide/client#run-the-four-editor-demo) runs all four editors; the [Codex walkthrough](./guide/ai-walkthrough) covers headless collaboration.
- [Troubleshooting](./guide/troubleshooting) and [operations and performance](./guide/operations-performance) cover recovery and measurement limits.
- [Collaboration intent](./reference/collaboration-intent) defines deletion, formatting, insertion, and undo outcomes.
- [State and wire contract](./reference/spec) describes ordering, validation, reconnect, and garbage collection.

## Know the current boundaries

All eleven library packages are published on npm at `0.2.0` with compiled ESM JavaScript, TypeScript declarations, and OIDC provenance. The experimental native Rust SDK remains a private Cargo workspace (`experiments/rust-sdk`) and is not a browser `Client` backend. Live external-model bot evaluation (`#14`) and Rust `SchemaValue` source identity (`#22`) remain tracked as post-`v0.2.0` work. Convergence guarantees structural consistency, not every user's semantic intent.

[Read verification status and limits →](./status)
