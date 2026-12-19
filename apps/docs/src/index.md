---
title: Schema-defined collaborative documents
---

# doc-sync

<p class="lead">Define your document schema. Edit locally. Merge changes by stable token identity.</p>
<p class="package-name">@barocss/doc-sync · TypeScript · v0.3.0 · 12 public npm packages</p>

doc-sync is a zero-dependency document CRDT with a unified local/synchronized client, a transport-independent authoritative server (`DocHub` and `DurableHubStore`), ProseMirror, Tiptap, Slate, and Lexical bindings, framework Presence overlays, embeddable Web Components (`@barocss/doc-sync-widget`), and an optional multi-tenant SaaS control plane (`@barocss/doc-sync-cloud`). The application provides the schema; the core operates on document shapes rather than hardcoded paragraph or table names.

## Start with a small document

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

const client = new Client({schema, runCompression: true});
client.edit([{op: "insert", at: [0, 0], content: "Hello, shared document."}]);
console.log(client.model());
```

[Use the same Client with or without a transport →](./guide/client)

## What is new in v0.3.0

- **Run-Length Block-Splitting RGA (`runCompression: true`)**: Coalesces consecutive characters into contiguous run items with automatic split-on-demand, shrinking 100k-character JS heap usage by **5.5×** (`35,619 KB → 6,515 KB`) while preserving per-character Lamport ticket identities and anchor stability across paragraph splits (`222 B` wire split+merge vs `96,732 B` in `y-prosemirror`).
- **`O(1)` Multi-Paragraph Path Lookup (`LineLayoutCache`)**: Eliminates linear `O(B)` top-level block scans during local typing, accelerating 1,000 keystrokes inside a 5,000-paragraph document by **128×** (`607.05 ms → 4.74 ms`) and delivering **0.0025 ms** local typing median (`p50`) on 100k-character documents.
- **`DSB1` Binary Wire, Snapshot, and Postgres Storage Codec**: Negotiates `"binary-v1"` WebSocket frames (`WebSocketTransport({ wireFormat: "binary" })` + `WsRoomHandler`) alongside JSON peers, shrinks single-character wire ops from `100 B` JSON to **`15–16 B`** (`9 B` inside a session), compresses 50,000-character range deletes from `1.49 MB` JSON to **`12–31 B`** via `TicketSpan` RLE, and stores compact `BYTEA` checkpoints and WAL records in `PostgresStorageAdapter` with zero-downtime JSONB fallback.
- **Core vs Cloud SaaS Split & Multi-Pod Room Fencing**: Moves multi-tenant SaaS features (Room JWTs, metering, quotas, Stripe webhooks, review threads, webhook outbox, rich CRDT time-travel `VersionStore`, and AI agent governance) into `@barocss/doc-sync-cloud`, while Core `/server` provides `RoomOwnershipFence` (`MemoryRoomOwnershipFence`, `PostgresRoomOwnershipFence`) and lossless `restoreModel`.

[See empirical v0.3.0 and Yjs v13.6.33 benchmark evidence →](./performance)

## Choose an editor binding

- [ProseMirror](./guide/prosemirror): generated schema and `PmBinding`.
- [Tiptap](./guide/tiptap): `@barocss/doc-sync-tiptap` provides the `DocSync`
  extension and `createTiptapExtensions`, using Tiptap 3.32.2.
- [Slate](./guide/slate): native operation binding and schema codec.
- [Lexical](./guide/lexical): registered schema nodes and binding.

All twelve packages (`@barocss/doc-sync`, `@barocss/doc-sync-cloud`, the four editor bindings, five Presence UI packages, and `@barocss/doc-sync-widget`) publish compiled ESM JavaScript and TypeScript declarations at `v0.3.0`. Start with the Tiptap
[editor example](./guide/tiptap#create-an-editor) or
[two-editor demo](./guide/tiptap#run-the-two-editor-demo).

## Learn the contracts

- [Packages and engines](./guide/packages) maps all twelve packages, peer dependencies, and core subpaths.
- [Schema shapes](./guide/schema) define text, inline nodes, flows, groups, and grids.
- [Model operations](./guide/editing) connect an editor to stable CRDT operations, including block movement.
- [Editor integration paths](./guide/editors) include ProseMirror, Tiptap, Slate, Lexical, and the custom demo editor.
- [Synchronization](./guide/sync) covers HTTP/SSE, `WebSocketTransport` (`binary-v1`), `DurableHubStore`, `PostgresStorageAdapter` binary checkpoints, and `RoomOwnershipFence`.
- [Change an open editor's schema](./guide/schema-transition) explains selection restoration and pending changes.
- [AI and bots](./ai/) has a separate path for [document server connection](./ai/server), MCP editing, bot missions, and recovery.
- [Client demo](./guide/client#run-the-four-editor-demo) runs all four editors; the [Codex walkthrough](./guide/ai-walkthrough) covers headless collaboration.
- [Troubleshooting](./guide/troubleshooting) and [operations and performance](./guide/operations-performance) cover recovery and measurement limits.
- [Collaboration intent](./reference/collaboration-intent) defines deletion, formatting, insertion, and undo outcomes.
- [State and wire contract](./reference/spec) describes ordering, validation, reconnect, and garbage collection.

## Know the current limits

All twelve library packages are configured for public npm release (`v0.3.0`) and verified in isolated tarball consumers (`npm run check:packages`). The production client and server runtime is TypeScript (`typescriptClientEngineFactory`); the native Rust SDK and storage-only WASM crate remain experimental workspaces. Browser OS IME behavior across every platform, incompatible schema migration policies without application rules, and multi-region WAN tail-latency SLOs remain application-specific qualification steps. Convergence does not guarantee every user's semantic intent.

[Read status and limits →](./status)
