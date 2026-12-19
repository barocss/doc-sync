/**
 * @barocss/doc-sync-cloud — Multi-tenant SaaS Control Plane, Room JWT Auth, Metering,
 * Quotas, Stripe Billing, Anchor Threads, Webhooks, Rich CRDT Versions, and AI Agent Governance.
 */

export {
    createJwtAuthenticator,
    formatScopedDocId,
    signRoomJwt,
    verifyRoomJwt,
} from "./jwt-auth.ts";
export type {
    RoomJwtClaims,
    RoomJwtHeader,
    SignRoomJwtOptions,
    VerifyRoomJwtOptions,
} from "./jwt-auth.ts";

export {UsageMeter} from "./metering.ts";
export type {
    UsageMeterOptions,
    UsageRollupBucket,
    UsageSink,
} from "./metering.ts";

export {MemoryThreadStore, extractMentions} from "./threads.ts";
export type {
    AddCommentInput,
    AnchorRange,
    CommentRecord,
    CreateThreadInput,
    ListThreadsOptions,
    MemoryThreadStoreOptions,
    ThreadRecord,
    ThreadStatus,
    ThreadStore,
} from "./threads.ts";

export {
    WebhookDispatcher,
    signWebhookPayload,
    verifyWebhookSignature,
} from "./webhooks.ts";
export type {
    WebhookDeliveryRecord,
    WebhookDeliveryStatus,
    WebhookDispatcherOptions,
    WebhookEvent,
    WebhookEventType,
    WebhookFetchLike,
    WebhookSubscription,
} from "./webhooks.ts";

export {
    PLAN_QUOTAS,
    QuotaEnforcer,
} from "./quota.ts";
export type {
    PlanQuota,
    PlanTier,
    QuotaEnforcerOptions,
    QuotaStatus,
} from "./quota.ts";

export {
    POSTGRES_COLLAB_SCHEMA_SQL,
    PostgresThreadStore,
    PostgresWebhookOutbox,
    buildPostgresCollabSchemaSql,
} from "./postgres-collab.ts";
export type {
    PostgresCollabSchemaOptions,
    PostgresThreadStoreOptions,
    PostgresWebhookOutboxOptions,
} from "./postgres-collab.ts";

export {
    AgentParticipant,
    DEFAULT_AGENT_SCHEMA,
    createAgentParticipant,
} from "./agent-participant.ts";
export type {
    AgentParticipantOptions,
    AgentPresenceStatus,
    AgentStructuredContext,
    StreamInsertOptions,
} from "./agent-participant.ts";

export {
    DESK_SESSION_COOKIE,
    MemoryApiKeyStore,
    MemoryAuditLogStore,
    formatAuditLogsCsv,
    parseCookieHeader,
    signDeskSessionToken,
    verifyDeskSessionToken,
} from "./control-plane.ts";
export type {
    ApiKeyRecord,
    ApiKeyStore,
    AuditLogEntry,
    AuditLogFilter,
    AuditLogStore,
    CreateApiKeyInput,
    DeskSessionClaims,
    IssuedApiKey,
    RecordAuditInput,
    SeedApiKeyInput,
} from "./control-plane.ts";

export {
    POSTGRES_CONTROL_PLANE_SCHEMA_SQL,
    PostgresApiKeyStore,
    PostgresAuditLogStore,
    buildPostgresControlPlaneSchemaSql,
} from "./postgres-control-plane.ts";
export type {
    PostgresApiKeyStoreOptions,
    PostgresAuditLogStoreOptions,
    PostgresControlPlaneSchemaOptions,
} from "./postgres-control-plane.ts";

export {
    StripeBillingHandler,
    signStripeWebhookPayload,
    verifyStripeWebhookSignature,
} from "./billing.ts";
export type {
    StripeBillingHandlerOptions,
    StripeBillingWebhookResult,
    StripeEventPayload,
} from "./billing.ts";

export {
    MemoryProposalStore,
    PostgresProposalStore,
} from "./agent-proposals.ts";
export type {
    CreateProposalInput,
    ListProposalsOptions,
    PostgresProposalStoreOptions,
    ProposalOperation,
    ProposalRecord,
    ProposalStatus,
    ProposalStore,
    ReviewProposalInput,
} from "./agent-proposals.ts";

export {
    LeaseConflictError,
    LeaseManager,
} from "./agent-leases.ts";
export type {
    AcquireLeaseInput,
    SectionLease,
} from "./agent-leases.ts";

export {
    MemoryAgentRunStore,
    PostgresAgentRunStore,
    summarizeAgentRuns,
} from "./agent-runs.ts";
export type {
    AgentRunRecord,
    AgentRunStatus,
    AgentRunStore,
    AgentRunSummary,
    ListAgentRunsOptions,
    PostgresAgentRunStoreOptions,
    StartAgentRunInput,
    UpdateAgentRunInput,
} from "./agent-runs.ts";

export {PostgresRoomEventBridge, RoomEventBus} from "./room-events.ts";
export type {
    PgNotifyClient,
    RoomEvent,
    RoomEventBridge,
    RoomEventBusOptions,
    RoomEventListener,
    RoomEventType,
} from "./room-events.ts";

export {
    createAnthropicProvider,
    createGeminiProvider,
    createLlmProviderFromEnv,
    createLocalFallbackProvider,
    createOpenAiProvider,
} from "./llm-provider.ts";
export type {LlmGenerateInput, LlmGenerateResult, LlmProvider} from "./llm-provider.ts";

export {
    MemoryVersionStore,
    PostgresVersionStore,
    extractPlainTextFromModel,
} from "./versions.ts";
export type {
    CreateVersionInput,
    ListVersionsOptions,
    PostgresVersionStoreOptions,
    VersionRecord,
    VersionStore,
} from "./versions.ts";

export {runAgentPipeline} from "./agent-pipeline.ts";
export type {
    AgentPipelineResult,
    AgentPipelineStageResult,
    AgentPipelineStageRole,
    AgentPipelineVerdict,
    RunAgentPipelineInput,
} from "./agent-pipeline.ts";
