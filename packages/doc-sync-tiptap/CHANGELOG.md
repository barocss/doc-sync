# @barocss/doc-sync-tiptap

## 0.2.0

### Minor Changes

- Release `doc-sync` `v0.2.0`:
  
  - **CRDT & Editor Performance**: Optimized `Doc`/`Edit`/`KeyIndex` hot paths (9x–144x faster on sequential, concurrent, delete, and mark workloads) while preserving all structural CRDT invariants, plus optimized `>8` block model-events, Korean IME composition verification, and isolated server preload behavior (#42).
  - **History v2 Provenance**: Added versioned History v2 origin provenance with backward-compatible v1 snapshot round-tripping (#32).
  - **Schema Migration & Rollback**: Added non-additive schema migration planner, rollback support, and local handoff (#41).
  - **DataHub & StructuralSheet**: Added DataHub identity-aware GC compaction and `StructuralSheet` S3 Client/DocHub sync (#43).
  - **Server, Storage & Collaboration Platform**: Added crash-safe `FileStorageAdapter`, `PostgresStorageAdapter` with single-writer advisory locks (#40), WebSocket/WebRTC adapters, Room JWT auth & tenant isolation, anchor-bound threads/webhooks, version snapshots, and anchor-bound AI edit proposals & cooperative section leases.
  - **Multi-Modal Widgets & Headless AI Client**: Exported `<doc-sync-editor>`, `<doc-sync-canvas>`, `<doc-sync-sheet>`, and zero-dependency `DocSyncAiClient` in `@barocss/doc-sync-widget`.
  - **Peer Dependency Alignment**: Updated internal `@barocss/*` peer dependency ranges across all editor bindings, presence wrappers, and widget packages to `^0.2.0`.

### Patch Changes

- Updated dependencies
  - @barocss/doc-sync@0.2.0
  - @barocss/doc-sync-prosemirror@0.2.0

## 0.1.1

### Patch Changes

- Document public npm installation and prepare verified package artifacts for CI Trusted Publishing.
- Updated dependencies
  - @barocss/doc-sync@0.1.1
  - @barocss/doc-sync-prosemirror@0.1.1

## 0.1.0

### Minor Changes

- 9334e59: Use `@barocss/doc-sync` as the dependency-free document engine and client package.
  Import each editor binding from its independent package. Remove the redundant
  `@barocss/doc-sync-core` package and binding compatibility subpaths. Add optional
  actor display profiles while keeping actor IDs and collaboration semantics unchanged.

### Patch Changes

- 9334e59: Add DocumentSchema and GraphicSchema domains with empty stored graphic containers.
  Keep legacy document schema identity and editing rules. Reject graphic schemas
  at document-only binding entry points and negotiate the container capability.
- Updated dependencies [9334e59]
- Updated dependencies [0de9f0f]
- Updated dependencies [0de9f0f]
- Updated dependencies [0de9f0f]
- Updated dependencies [9334e59]
- Updated dependencies [9334e59]
- Updated dependencies [0de9f0f]
- Updated dependencies [0de9f0f]
  - @barocss/doc-sync@0.1.0
  - @barocss/doc-sync-prosemirror@0.1.0
