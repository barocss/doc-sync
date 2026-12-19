# @barocss/doc-sync-cloud

Multi-tenant SaaS control plane, Room JWT authentication, usage metering, plan quotas, Stripe billing webhooks, anchor-bound review threads, HMAC webhook outbox, rich CRDT version snapshots, and AI agent governance for [`@barocss/doc-sync`](../doc-sync/README.md).

## Install

```bash
npm install @barocss/doc-sync @barocss/doc-sync-cloud
```

Peer requirement: `@barocss/doc-sync` (`^0.3.0`). Zero external runtime dependencies.

## Quick Start

```ts
import {DurableHubStore, MemoryStorageAdapter, WsRoomHandler} from "@barocss/doc-sync/server";
import {
    MemoryVersionStore,
    QuotaEnforcer,
    UsageMeter,
    createJwtAuthenticator,
    signRoomJwt,
} from "@barocss/doc-sync-cloud";

const meter = new UsageMeter();
const quota = new QuotaEnforcer({defaultPlan: "pro", meter});
const store = new DurableHubStore(new MemoryStorageAdapter());

const handler = new WsRoomHandler({
    store,
    authenticator: createJwtAuthenticator({secret: process.env.JWT_SECRET!, issuer: "doc-sync-cloud"}),
    meter,
    quota,
});

const versions = new MemoryVersionStore();
const {token} = await signRoomJwt({
    secret: process.env.JWT_SECRET!,
    issuer: "doc-sync-cloud",
    actor: "alice",
    tenantId: "acme",
    projectId: "docs",
    roomId: "q4-plan",
    roles: ["read", "write"],
});
void [handler, versions, token];
```

## Included Capabilities

- **Room JWT & Multi-Tenant Isolation**: `signRoomJwt`, `verifyRoomJwt`, `createJwtAuthenticator`, `formatScopedDocId`
- **Control Plane, Metering, Quotas & Billing**: `MemoryApiKeyStore`, `PostgresApiKeyStore`, `MemoryAuditLogStore`, `PostgresAuditLogStore`, `UsageMeter`, `QuotaEnforcer`, `StripeBillingHandler`
- **Rich CRDT Time-Travel Versions**: `MemoryVersionStore`, `PostgresVersionStore`, `extractPlainTextFromModel` (persists plain text, rich `NodeJSON` tree, `HubCheckpoint`, and `schemaVersion`)
- **Threads, Webhooks & Live Room Events**: `MemoryThreadStore`, `PostgresThreadStore`, `WebhookDispatcher`, `PostgresWebhookOutbox`, `RoomEventBus`, `PostgresRoomEventBridge`
- **AI Agent Governance & Pipelines**: `AgentParticipant`, `LeaseManager`, `MemoryProposalStore`, `PostgresProposalStore`, `MemoryAgentRunStore`, `PostgresAgentRunStore`, `runAgentPipeline`, `createGeminiProvider`, `createOpenAiProvider`, `createAnthropicProvider`
