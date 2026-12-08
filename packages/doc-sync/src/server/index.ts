/** 서버 — 문서마다 DocHub 하나. 순서 매기기·검사·GC·핀. 전송(HTTP·WebSocket)은 쓰는 쪽이 붙인다 (demo/server.ts 참고) */

export {DocHub, PostPersistUncertainError, RecoveryCompactionDeferredError} from "./hub.ts";
export {prepareDurableMutation} from "./staged.ts";
export type {DurableHubRecord, PreparedHubMutation} from "./staged.ts";
export type {HubOptions, HubCheckpoint, ConditionalSeal, ConditionalSettlement} from "./hub.ts";
export {
    DurableHubStore,
    MemoryStorageAdapter,
    replayDurableRecord,
} from "./storage.ts";
export type {
    DurableHubStoreOptions,
    StorageAdapter,
    StoredDocumentState,
} from "./storage.ts";
export {DataHub, createDataHub} from "./data.ts";
export type {
    DataCompactionPolicy,
    DataCompactionResult,
    DataCompactionState,
    DataHubOptions,
} from "./data.ts";
export {
    DEFAULT_PAYLOAD_LIMITS,
    GuardError,
    TokenBucketRateLimiter,
    assertActorBinding,
    assertJsonDepth,
    assertRole,
    createStaticTokenAuthenticator,
    extractBearerToken,
    validateChangePayload,
    validateGuardedAck,
    validateGuardedChange,
    validateGuardedPresence,
} from "./guard.ts";
export type {
    AgentPolicy,
    AuthContext,
    AuthRequest,
    Authenticator,
    BucketConfig,
    DocumentRole,
    GuardStatus,
    PayloadLimits,
    StaticTokenGrant,
} from "./guard.ts";
export {WsRoomHandler} from "./ws-room.ts";
export type {ActiveRoomSummary, WsRoomHandlerOptions} from "./ws-room.ts";
export {
    POSTGRES_STORAGE_SCHEMA_SQL,
    PostgresStorageAdapter,
    buildPostgresStorageSchemaSql,
} from "./postgres-storage.ts";
export type {
    PostgresStorageAdapterOptions,
    SqlExecutor,
    SqlQueryResult,
} from "./postgres-storage.ts";
export {LocalPeerHost} from "./local-peer-host.ts";
export type {LocalPeerHostOptions} from "./local-peer-host.ts";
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
export type {AgentPresenceStatus, AgentStructuredContext} from "./agent-participant.ts";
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
export {MemoryVersionStore, PostgresVersionStore} from "./versions.ts";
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
export {migrateHubSchema, rollbackHubMigration} from "./schema-migration.ts";
export type {MigrateHubSchemaOptions, MigrateHubSchemaResult} from "./schema-migration.ts";
