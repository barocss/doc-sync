# @barocss/doc-sync

## 0.3.0

### Minor Changes

- Release v0.3.0: Run-length block-splitting RGA (`runCompression`), `O(1)` `LineLayoutCache` multi-paragraph path resolution, `"DSB1"` binary wire/snapshot/PostgreSQL checkpoint & WAL codecs (`binary-v1` WebSocket auto-negotiation and `TicketSpan` RLE), multi-pod `RoomOwnershipFence`, lossless rich CRDT time-travel (`VersionStore` + `DurableHubStore.restoreModel`), and `@barocss/doc-sync-cloud` SaaS control-plane separation.

## 0.2.0

### Minor Changes

- Release v0.2.0 milestone across core CRDT, editor bindings, presence packages, and collaborative Web Components:
  
  - **Core CRDT, History & Schema Evolution**: Versioned v2 `ExistenceOrigin` history provenance for safe checkpoint recovery (`#32`), deterministic incompatible schema migration & reversible rollback envelopes (`#41`), multi-block scoped text model diffing up to 16 blocks with Korean Hangul IME convergence (`#42`), opt-in `DataHub` tombstone GC compaction, and `StructuralSheetSyncClient` (S3) synchronization (`#43`).
  - **Durable Server & AI-Native Collaboration**: `DurableHubStore` persist-before-commit staging, `FileStorageAdapter`, `PostgresStorageAdapter`, Cloudflare `DurableObjectStorageAdapter`, `PostgresRoomEventBridge` (`LISTEN/NOTIFY` SSE fan-out), `ProposalStore` (`accept`/`reject`/`revert` with `?status=reverted` filtering), `LeaseManager`, `AgentRunStore` Kill-Switch, Hosted MCP (`/v1/mcp`), and complete `PostgresWebhookOutbox` subscription deletion & delivery state persistence (`#40`).
  - **Widgets & Headless AI SDK**: `<doc-sync-editor>`, `<doc-sync-canvas>`, `<doc-sync-sheet>`, and `DocSyncAiClient` with automatic Room JWT `exp` expiry detection (`isTokenExpiringSoon`) and seamless `authEndpoint` token refresh.

## 0.1.1

### Patch Changes

- Document public npm installation and prepare verified package artifacts for CI Trusted Publishing.

## 0.1.0

### Minor Changes

- 9334e59: Provide standard graphic data schemas, typed node constructors and stable-ID
  editing helpers for affine transforms, paths, paints, strokes and reference
  records. Store each override assignment as one atomic value to retain valid
  property/value pairs during concurrent editing. Rendering and geometry solvers
  remain application responsibilities.
- 0de9f0f: Expose shared Map/List access through the existing Client.data namespace and
  remove the separate unreleased DataClient facade. Keep Client-owned lifecycle,
  History and save/open behavior, fixed schema identity and server admission.
- 0de9f0f: Add shared Map/List APIs on the existing client engine with separate optional
  application validation. Add SolidJS Presence bindings using the shared DOM
  renderer. Preserve existing Schema and actor-owned collaboration/History rules.
- 0de9f0f: Add guarded Map/List server admission through createDataHub before persistence
  or application. Reject duplicate retained IDs, malformed atomic values and
  invalid references while preserving concurrent edits and History. Add detached
  Client snapshots for safe retained-reference reads. Guarded data GC is disabled
  until compaction can preserve identity metadata; generic DocHub is unchanged.
- 9334e59: Use `@barocss/doc-sync` as the dependency-free document engine and client package.
  Import each editor binding from its independent package. Remove the redundant
  `@barocss/doc-sync-core` package and binding compatibility subpaths. Add optional
  actor display profiles while keeping actor IDs and collaboration semantics unchanged.
- 9334e59: Add DocumentSchema and GraphicSchema domains with empty stored graphic containers.
  Keep legacy document schema identity and editing rules. Reject graphic schemas
  at document-only binding entry points and negotiate the container capability.
- 0de9f0f: Add ephemeral Presence state and client integration, shared DOM overlays and
  optional React, Vue and Svelte bindings. Keep document operations and actor-owned
  History separate from temporary interaction state.

### Patch Changes

- 0de9f0f: Refresh remote Presence receipt time for accepted newer sequences even when
  their state is unchanged. Restore locally expired entries without allowing
  replayed sequences to extend their lifetime.
