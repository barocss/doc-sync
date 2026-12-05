# Rust SDK & TypeScript Core Integration Guide

This guide summarizes the experimental Rust crate layout under `experiments/`,
how the Rust work relates to the production TypeScript core, and how to build
and test the crates locally. For full API recipes and support boundaries, see
[apps/docs/src/guide/rust.md](../apps/docs/src/guide/rust.md) and
[experiments/rust-sdk/README.md](../experiments/rust-sdk/README.md).

## Crate structure

All Rust code currently lives in private experimental crates under `experiments/`
and is not published to crates.io.

| Path | Crate / artifact | Purpose |
| --- | --- | --- |
| `experiments/rust-sdk` | `doc-sync-native-sdk` | Native document, operation, History, selection, and checkpoint APIs. Includes 6 fixed presets (`Text`, `Paragraphs`, `Blocks`, `Nested`, `Shapes`, `Movement`), `GraphicDocument` (`Canvas` and 17-node `Builtins` presets), `SparseSheet` (S1), and bounded `RuntimeDocument` / `RuntimeSheet` descriptors. |
| `experiments/rust-shadow` | Native semantic CRDT core | Core CRDT state and semantics (`src/lib.rs`, `general.rs`, `nested.rs`, `movement.rs`, `shapes.rs`, `fields.rs`, `required.rs`, `history.rs`, `selection.rs`). |
| `experiments/rust-core` | Isolated UTF-16 storage & WASM lib | Isolated UTF-16 storage (`Vec` / `Gap`) and storage-only `wasm32-unknown-unknown` target (`doc_sync_rust_experiment.wasm`, no `wasm-bindgen`, 1,048,576 UTF-16 unit limit). |
| `experiments/rust-bridge` | Storage WASM bridge | Experimental host bridge for isolated storage benchmarks against Node.js and browser JS. |
| `experiments/rust-*-harness` & `experiments/runtime-schema-native` | Differential test harnesses | Cross-checks native Rust states, inverse operations, restores, and movement endpoints against the TypeScript engine. |

## Role split with the TypeScript core

DocSync keeps a strict separation between the production TypeScript stack and
experimental native Rust work:

- **Production stack (TypeScript)**: `DocHub` server, browser `Client`
  (`SyncClient` / `LocalClient`), all four editor bindings (ProseMirror, Tiptap,
  Slate, Lexical), Presence packages, and MCP run on TypeScript via
  `typescriptClientEngineFactory`.
- **Experimental stack (Rust)**:
  - **Completed**: D1 client-engine selection seam; D2 partial runtime-schema
    subset (recursive Document blocks/groups, inline nodes and value marks,
    explicit composite references, declared field-leaf sources, nested fields,
    required children, text-disabled blocks, dense grids, and bounded stored-ID
    targeting).
  - **Open (D3–D9)**: Full `EditOp` compiler, WASM CRDT client, browser editor
    bindings, native server/sessions/recovery/GC, and live schema transitions.
  - **No production Rust/WASM backend yet**: Selecting a Rust/WASM
    `ClientEngineFactory` in `Client` is not shipped, and the native SDK does
    not provide a Node adapter or replace server conditional acceptance and host
    permissions.

See [docs/rust-roadmap.md](rust-roadmap.md) and
[docs/schema-editing-roadmap.md](schema-editing-roadmap.md) for the detailed
gate tracking.

## Local build, test, and comparison commands

### Native SDK and shadow core

```sh
# Run shadow-core unit tests
cargo test --offline --manifest-path experiments/rust-shadow/Cargo.toml

# Run native SDK examples
cargo run --offline --locked --manifest-path experiments/rust-sdk/Cargo.toml --example runtime_quickstart
cargo run --offline --manifest-path experiments/rust-sdk/Cargo.toml --example two_actors

# Run differential comparison against TypeScript
node experiments/runtime-schema-native/compare.mjs
```

### Storage-only WASM build

```sh
rustup target add --toolchain stable wasm32-unknown-unknown
cargo build --offline --release --lib --target wasm32-unknown-unknown --manifest-path experiments/rust-core/Cargo.toml
```

This emits
`experiments/rust-core/target/wasm32-unknown-unknown/release/doc_sync_rust_experiment.wasm`
(storage-only experiment; not a full CRDT WASM client).

## Recorded verification scope

At the recorded nested-payload checkpoint (see
[apps/docs/src/guide/rust.md](../apps/docs/src/guide/rust.md)):

- **105** SDK tests and **166** shadow-core tests passing.
- Fixed-schema differential checks passing across **4,735** states, **707**
  independent inverse comparisons, **39** coupled restores, and **5,666**
  movement endpoints.
- Local catalog targeting prototype passes 5 focused and 30 inherited targeting
  tests, while broader fixtures, independent comparisons, complete consumers,
  and schema-value source identity (`#22`) remain open.
