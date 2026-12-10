# @barocss/doc-sync-widget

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

## 0.1.1

### Patch Changes

- Promote `@barocss/doc-sync-widget` to public npm OIDC Trusted Publishing with verified tarball consumer checks.
- Export multi-modal Shadow DOM widgets (`<doc-sync-editor>`, `<doc-sync-canvas>`, `<doc-sync-sheet>`) and zero-dependency headless `DocSyncAiClient` (`@barocss/doc-sync-widget/ai-client`).
- Updated dependencies
  - @barocss/doc-sync@0.1.1
