/** 서버 코어 엔진 — 문서마다 DocHub 하나. 순서 매기기·검사·GC·핀·체크포인트·멀티 파드 펜싱. (SaaS 컨트롤 플레인은 @barocss/doc-sync-cloud 참고) */

export {DocHub, PostPersistUncertainError, RecoveryCompactionDeferredError} from "./hub.ts";
export {prepareDurableMutation} from "./staged.ts";
export type {DurableHubRecord, PreparedHubMutation} from "./staged.ts";
export type {HubOptions, HubCheckpoint, ConditionalSeal, ConditionalSettlement} from "./hub.ts";
export {
    DurableHubStore,
    MemoryRoomOwnershipFence,
    MemoryStorageAdapter,
    RoomFencingError,
    replayDurableRecord,
} from "./storage.ts";
export type {
    DurableHubStoreOptions,
    RoomOwnershipFence,
    RoomOwnershipLease,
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
export type {
    ActiveRoomSummary,
    RoomQuotaEnforcerLike,
    RoomUsageMeterLike,
    WsRoomHandlerOptions,
} from "./ws-room.ts";
export {
    POSTGRES_ROOM_FENCE_SCHEMA_SQL,
    POSTGRES_STORAGE_SCHEMA_SQL,
    PostgresRoomOwnershipFence,
    PostgresStorageAdapter,
    buildPostgresBinaryStorageMigrationSql,
    buildPostgresRoomFenceSchemaSql,
    buildPostgresStorageSchemaSql,
} from "./postgres-storage.ts";
export {
    decodeBinaryDurableRecord,
    decodeBinaryHubCheckpoint,
    encodeBinaryDurableRecord,
    encodeBinaryHubCheckpoint,
    parsePostgresBytea,
} from "./binary-storage.ts";
export type {
    PostgresRoomOwnershipFenceOptions,
    PostgresStorageAdapterOptions,
    SqlExecutor,
    SqlQueryResult,
} from "./postgres-storage.ts";
export {LocalPeerHost} from "./local-peer-host.ts";
export type {LocalPeerHostOptions} from "./local-peer-host.ts";
export {migrateHubSchema, rollbackHubMigration} from "./schema-migration.ts";
export type {MigrateHubSchemaOptions, MigrateHubSchemaResult} from "./schema-migration.ts";
