# @barocss/doc-sync-cloud

## 0.3.0

### Minor Changes

- Release v0.3.0: Run-length block-splitting RGA (`runCompression`), `O(1)` `LineLayoutCache` multi-paragraph path resolution, `"DSB1"` binary wire/snapshot/PostgreSQL checkpoint & WAL codecs (`binary-v1` WebSocket auto-negotiation and `TicketSpan` RLE), multi-pod `RoomOwnershipFence`, lossless rich CRDT time-travel (`VersionStore` + `DurableHubStore.restoreModel`), and `@barocss/doc-sync-cloud` SaaS control-plane separation.

### Patch Changes

- Updated dependencies
  - @barocss/doc-sync@0.3.0

## 0.2.0

### Minor Changes

- Extract multi-tenant SaaS control plane, HS256 Room JWT authentication, usage metering, plan quotas, Stripe billing webhooks, anchor-bound threads, HMAC webhook outbox, SSE/Postgres room event bus, rich CRDT time-travel version snapshots (`NodeJSON` + `HubCheckpoint`), and AI agent governance (track-changes proposals, cooperative section leases, agent runs & kill-switch, multi-agent pipelines, and zero-dep LLM providers) into `@barocss/doc-sync-cloud` so `@barocss/doc-sync` remains a pure real-time CRDT synchronization engine.
