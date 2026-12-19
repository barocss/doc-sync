# Synchronization

[See the schema-driven engine in diagrams →](./engine-visual-guide)

`SyncClient` manages a local document, pending changes, acknowledgments, model events, history, and presence. `DocHub` validates and orders changes for one document. A `Transport` connects them.

For an editor that needs no server session, see the
[LocalClient and SyncClient comparison](./local-editing#localclient-and-syncclient).
It explains the shared editing model, offline behavior, bindings and storage limits.

## Preferred client API

For a new editor, use the [unified Client](./client). It accepts an optional
transport and creates hosts inside the bindings. A supplied transport selects
the existing SyncClient backend. The lower-level examples below retain direct
SyncClient access for transport, engine and recovery integration.

```ts
import {Client} from "@barocss/doc-sync/client";
import {HttpTransport} from "@barocss/doc-sync/sync";

const actor = "alice-session-1";
const client = new Client({schema, actor, transport: new HttpTransport("example", actor)});
client.connect();
client.edit([{op: "insert", at: [0, 0], content: "Hello"}]);
```

Without a transport, `new Client({schema})` creates a true memory-only backend.
Disconnecting a synchronized client does not change its mode. Check
`client.sync` before using sync-only checkpoint or schema-transition APIs.

## HTTP and SSE

```ts
import {SyncClient, HttpTransport} from "@barocss/doc-sync/sync";

const actor = "alice-session-1";
const client = new SyncClient(actor, new HttpTransport("example", actor), {schema});

client.onModelEvents = (events, info) => {
    // Apply remote, undo, redo, or snapshot changes to your editor.
    // Check info.cause and info.fallback when collecting diagnostics.
};
client.connect();

const result = client.doc.edit([{op: "insert", at: [0, 0], content: "Hello"}]);
client.commit(result.ops);
```

This transport expects the API served by the demo server. It does not add authentication, authorization, request limits, or production storage.

## Select the client engine

Pass `engineFactory: typescriptClientEngineFactory` in the constructor options
to select the production TypeScript engine explicitly. Both exports are
available from `@barocss/doc-sync/sync`. The default uses that same factory.
`client.engine` is the selected authoritative engine; common editor hosts and
input sessions use it without a Doc-based interface. Factory and capability
checks finish before connection. Only TypeScript ships; Rust/WASM selection and
live engine switching are not available.

For a portable edit, call
`client.commit(client.engine.apply([{op: "insert", at: [0, 0], content: "Hello"}]))`.
`apply` compiles and applies without History. `commit` records and queues once.
The `client.doc` example above uses the optional TypeScript compatibility
extension. The older immutable `typescriptEngine` factory cannot be used as a
production client factory. See [packages and engines](./packages#engine-selection-is-a-separate-milestone).

## Ordered changes

A change has an actor, an actor-local `seq`, and wire operations. The hub assigns a document-wide `serverSeq`. Dependencies must arrive before operations that reference them. `Doc.apply()` is not a buffer for arbitrary out-of-order dependencies.

Use distinct actor identities for independent replicas and sessions. Your application must define how a persisted session resumes its sequence; an actor display name alone is not a session identity.

`DocHub.submit()` checks an entire change before application. Invalid changes do not partially update the document. Repeated accepted sequences are recognized as duplicates.

## WebSocket and DSB1 binary wire negotiation

For low-latency bidirectional synchronization, combine `WebSocketTransport` on the client with `WsRoomHandler` on the server. When `wireFormat: "binary"` is configured, the client advertises the `"binary-v1"` capability during handshake and upgrades `hello` snapshots, `change` envelopes, and acknowledgments to `"DSB1"` binary frames while coexisting with JSON peers in the same room:

```ts
import {Client} from "@barocss/doc-sync/client";
import {WebSocketTransport} from "@barocss/doc-sync/sync";

const actor = crypto.randomUUID();
const transport = new WebSocketTransport({
    url: "/ws",
    docId: "team-roadmap",
    actor,
    wireFormat: "binary",
});

const client = new Client({
    schema,
    actor,
    runCompression: true,
    transport,
});
client.connect();
```

In `"binary-v1"` sessions, single-character edits transmit in **9–16 bytes** (compared to ~100 bytes in JSON), snapshots shrink by more than **2×**, and `TicketSpan` run-length encoding compresses 50,000-character range deletions from ~1.49 MB JSON (which exceeds a 512 KiB WebSocket frame guard) down to **12–31 bytes**. Bounded decoding limits (`maxByteLength`, `maxOps`, `maxExpandedTickets`) reject malformed or oversized frames before allocation.

## Server boundary

```ts
import {
    DurableHubStore,
    PostgresRoomOwnershipFence,
    PostgresStorageAdapter,
    WsRoomHandler,
} from "@barocss/doc-sync/server";

const storage = new PostgresStorageAdapter({
    sql,
    tablePrefix: "doc_sync_",
    advisoryLocks: true,
    checkpointEncoding: "binary",
    walEncoding: "binary",
});
await storage.ensureSchema();

const fence = new PostgresRoomOwnershipFence({sql, tablePrefix: "doc_sync_"});
await fence.ensureSchema();

const store = new DurableHubStore(storage, {
    compactEvery: 200,
    fence,
    ownerId: process.env.POD_ID ?? "pod-1",
    leaseTtlMs: 30_000,
});

const wsHandler = new WsRoomHandler({
    store,
    maxFrameBytes: 512 * 1024,
    hubOptions: () => ({schema, runCompression: true}),
});
void wsHandler;
```

`DocHub` remains transport-independent; `DurableHubStore` layers append-only write-ahead logging, automatic checkpoint compaction, single-writer PostgreSQL transaction advisory locks (`pg_advisory_xact_lock`), and monotonic multi-pod `RoomOwnershipFence` leases (`fencing_token` validation rejecting split-brain stale pods with `RoomFencingError`).

When `checkpointEncoding: "binary"` and `walEncoding: "binary"` are enabled on `PostgresStorageAdapter`:

- `ensureSchema()` idempotently adds `payload_bin BYTEA` columns via `buildPostgresBinaryStorageMigrationSql()` alongside the `payload JSONB` metadata descriptor.
- `encodeBinaryHubCheckpoint` (`"DSB1\x05"`) packs the CRDT snapshot with `encodeBinarySnapshot`, interns actor names across sequence/tombstone/pin maps, and stores 64-character hex SHA-256 digests as 32 raw bytes—cutting checkpoint storage by **55–80%**.
- `encodeBinaryDurableRecord` (`"DSB1\x06"`) packs append-only WAL mutations with `TicketSpan` RLE.
- Legacy rows where `payload_bin IS NULL` fall back transparently to `payload` JSONB during zero-downtime rolling upgrades and compact into `BYTEA` on the next checkpoint.

To restore a historical rich document model without discarding connected peers or actor sequences, call `store.restoreModel(docId, richModel)` (used by `@barocss/doc-sync-cloud` `VersionStore` for lossless CRDT time-travel across tables, marks, attributes, and nested blocks). Multi-tenant Room JWT authentication, usage metering, plan quotas, Stripe webhooks, review threads, HMAC webhook outboxes, and AI agent governance are provided in `@barocss/doc-sync-cloud`.

## Reconnect and history

Pending changes can be sent after a normal disconnect. Acknowledgments include history pins so GC does not discard data still needed for undo. An ordinary `SyncClient` keeps these changes and history in memory; it does not automatically persist a checkpoint or establish durable recovery protection.

The macOS MCP app and single-process demo server provide a bounded recovery path using a checkpoint, exact receipts and a recovery reservation. An ordinary pending change can be recognized or applied once after restart when the required protection is proven. An unresolved conditional outcome or unsafe recovery blocks further edits for inspection. See the [recovery plan](../reference/recovery-plan) for its conditions and remaining work. A server snapshot by itself does not restore a participant's undo history.

`disconnect()` retains pending changes and History. `dispose()` ends the client
and rejects protected local state, unresolved conditional work, or remaining
undo/redo History.

`checkpoint()` / `restoreCheckpoint()` keep the exact legacy format-1
TypeScript envelope. `captureState()` / `restoreState()` use format 2 with one
tagged, opaque engine payload and the client transport metadata. Restore checks
engine, contract version, actor, and schema identity; it does not convert state
between engines. It requires a disconnected, settled client and the same external
epoch/GC recovery proof. Capture alone does not establish durable protection.

`LiveRecovery` and the Node recovery journal still use the TypeScript-specific
format-1 path. Portable durable recovery integration is future D4 work. Selected-engine routing and regression checks pass. Repeated/pooled Node and controlled Chrome timing qualify the client migration.
Original separate-server and small-block guard crossings remain reported;
general end-to-end latency acceptance remains open. See [status and limits](../status).

After a compatible server schema transition, use [the open-editor transition procedure](./schema-transition) to rebuild a mounted editor without discarding its client or pending work.

[Read the state and reconnect contract →](../reference/spec)

## Rust experiment

Persist the checkpoint with its actor history and pending queue. Retry the saved `Change.ops` through `apply_remote`. Acknowledge only the exact sent prefix after the host transport confirms receipt. The SDK supplies no HTTP client or server.

Use the [native SDK crate setup](./rust#use-the-native-rust-sdk) to run this complete Rust program.

```rust
use doc_sync_native_sdk::{Attributes, Document, EditOptions, Key, Result, SchemaPreset};

fn main() -> Result<()> {
    let mut doc = Document::new("sync-author", SchemaPreset::Text)?;
    let mut peer = Document::new("sync-peer", SchemaPreset::Text)?;
    doc.insert_text(
        &Key::root(),
        "Hi",
        Attributes::new(),
        EditOptions::default(),
        0.0,
    )?;
    let json = doc.checkpoint()?.to_json()?;
    let saved = doc_sync_native_sdk::Checkpoint::from_json(&json)?;
    let mut restarted = Document::restore(&saved)?;
    let sent = restarted.pending_changes().to_vec();
    assert_eq!(sent.len(), 1);
    for _ in 0..2 {
        for change in &sent {
            peer.apply_remote(&change.ops)?;
        }
    }
    assert_eq!(restarted.model()?, peer.model()?);
    restarted.acknowledge(&sent)?;
    assert!(restarted.pending_changes().is_empty());
    assert!(peer.pending_changes().is_empty());
    Ok(())
}
```

This example uses one of six fixed `SchemaPreset` values. A separate [runtime schema API](./rust#runtime-custom-schemas) accepts limited Document/Graphic descriptors and custom sparse-sheet fields. Live schema changes, the full `doc.edit()` compiler, WASM, Node, HTTP, MCP and editor bindings are not included.

<details>
<summary>Raw protocol probe and reference checks</summary>

The native executable keeps named replicas in memory. Its `Server` is a JSONL experiment driver, not an HTTP synchronization server. The pending-replay harness provides a useful engine recovery check:

```sh
mkdir -p output/rust-sync-example
RUST_MOVE_RECEIPT=output/rust-sync-example/receipt.json RUST_MOVE_TRACE=output/rust-sync-example/trace.json.gz RUST_MOVE_SUMMARY=output/rust-sync-example/summary.txt node experiments/rust-move-harness/harness.ts
```

Build the executable first with [the private experiment commands](./rust#run-the-private-experiment). Use new output paths on each run to retain earlier evidence. Check `status: "PASS"`, `restarts: 5` and the five `recoveryCases`: move, split, join, undo and redo. Each case saves an actual TypeScript `SyncClient.pending` batch and matching native checkpoint, starts a fresh native process, receives a foreign edit, applies the saved batch twice through `apply`, then checks four more History actions.

This compares native state, foreign writers, History and duplicate replay with the TypeScript reference. It does not prove durable server recovery, receipt acknowledgment, recovery reservations, protected GC, HTTP/SSE transport or a production Rust server. No public native server or full WASM CRDT client exists. See [restart and pending replay](./rust#restart-and-pending-replay).

</details>
