# @barocss/doc-sync-presence-solid

## 0.3.0

### Minor Changes

- Release v0.3.0: Run-length block-splitting RGA (`runCompression`), `O(1)` `LineLayoutCache` multi-paragraph path resolution, `"DSB1"` binary wire/snapshot/PostgreSQL checkpoint & WAL codecs (`binary-v1` WebSocket auto-negotiation and `TicketSpan` RLE), multi-pod `RoomOwnershipFence`, lossless rich CRDT time-travel (`VersionStore` + `DurableHubStore.restoreModel`), and `@barocss/doc-sync-cloud` SaaS control-plane separation.

### Patch Changes

- Updated dependencies
  - @barocss/doc-sync@0.3.0
  - @barocss/doc-sync-presence-ui@0.3.0

## 0.2.0

### Minor Changes

- Release v0.2.0 milestone across core CRDT, editor bindings, presence packages, and collaborative Web Components:
  
  - **Core CRDT, History & Schema Evolution**: Versioned v2 `ExistenceOrigin` history provenance for safe checkpoint recovery (`#32`), deterministic incompatible schema migration & reversible rollback envelopes (`#41`), multi-block scoped text model diffing up to 16 blocks with Korean Hangul IME convergence (`#42`), opt-in `DataHub` tombstone GC compaction, and `StructuralSheetSyncClient` (S3) synchronization (`#43`).
  - **Durable Server & AI-Native Collaboration**: `DurableHubStore` persist-before-commit staging, `FileStorageAdapter`, `PostgresStorageAdapter`, Cloudflare `DurableObjectStorageAdapter`, `PostgresRoomEventBridge` (`LISTEN/NOTIFY` SSE fan-out), `ProposalStore` (`accept`/`reject`/`revert` with `?status=reverted` filtering), `LeaseManager`, `AgentRunStore` Kill-Switch, Hosted MCP (`/v1/mcp`), and complete `PostgresWebhookOutbox` subscription deletion & delivery state persistence (`#40`).
  - **Widgets & Headless AI SDK**: `<doc-sync-editor>`, `<doc-sync-canvas>`, `<doc-sync-sheet>`, and `DocSyncAiClient` with automatic Room JWT `exp` expiry detection (`isTokenExpiringSoon`) and seamless `authEndpoint` token refresh.

### Patch Changes

- Updated dependencies
  - @barocss/doc-sync@0.2.0
  - @barocss/doc-sync-presence-ui@0.2.0

## 0.1.1

### Patch Changes

- Document public npm installation and prepare verified package artifacts for CI Trusted Publishing.
- Updated dependencies
  - @barocss/doc-sync@0.1.1
  - @barocss/doc-sync-presence-ui@0.1.1

## 0.1.0

### Minor Changes

- 0de9f0f: Add shared Map/List APIs on the existing client engine with separate optional
  application validation. Add SolidJS Presence bindings using the shared DOM
  renderer. Preserve existing Schema and actor-owned collaboration/History rules.

### Patch Changes

- Updated dependencies [9334e59]
- Updated dependencies [0de9f0f]
- Updated dependencies [0de9f0f]
- Updated dependencies [0de9f0f]
- Updated dependencies [9334e59]
- Updated dependencies [9334e59]
- Updated dependencies [0de9f0f]
- Updated dependencies [0de9f0f]
  - @barocss/doc-sync@0.1.0
  - @barocss/doc-sync-presence-ui@0.1.0
