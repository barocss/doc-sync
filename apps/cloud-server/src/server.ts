import {createServer} from "node:http";
import type {IncomingMessage, Server, ServerResponse} from "node:http";
import {readFile} from "node:fs/promises";
import {extname, normalize, resolve} from "node:path";
import {fileURLToPath} from "node:url";
import type {NodeJSON} from "../../../packages/doc-sync/src/crdt/model.ts";
import type {Schema} from "../../../packages/doc-sync/src/crdt/schema.ts";
import {BUILTIN_GRAPHIC_SCHEMA} from "../../../packages/doc-sync/src/graphic/schema.ts";
import {
    DurableHubStore,
    GuardError,
    MemoryStorageAdapter,
    PostgresRoomOwnershipFence,
    PostgresStorageAdapter,
    RoomFencingError,
    TokenBucketRateLimiter,
    WsRoomHandler,
    assertRole,
    createStaticTokenAuthenticator,
    extractBearerToken,
} from "../../../packages/doc-sync/src/server/index.ts";
import type {
    AgentPolicy,
    Authenticator,
    DocumentRole,
    HubCheckpoint,
    HubOptions,
    RoomOwnershipFence,
    SqlExecutor,
    StaticTokenGrant,
    StorageAdapter,
} from "../../../packages/doc-sync/src/server/index.ts";
import {
    DESK_SESSION_COOKIE,
    LeaseConflictError,
    LeaseManager,
    MemoryAgentRunStore,
    MemoryApiKeyStore,
    MemoryAuditLogStore,
    MemoryProposalStore,
    MemoryThreadStore,
    MemoryVersionStore,
    PostgresAgentRunStore,
    PostgresApiKeyStore,
    PostgresAuditLogStore,
    PostgresProposalStore,
    PostgresRoomEventBridge,
    PostgresThreadStore,
    PostgresVersionStore,
    PostgresWebhookOutbox,
    QuotaEnforcer,
    RoomEventBus,
    StripeBillingHandler,
    UsageMeter,
    WebhookDispatcher,
    createAgentParticipant,
    createJwtAuthenticator,
    createLocalFallbackProvider,
    formatAuditLogsCsv,
    parseCookieHeader,
    runAgentPipeline,
    signDeskSessionToken,
    signRoomJwt,
    summarizeAgentRuns,
    verifyDeskSessionToken,
} from "../../../packages/doc-sync-cloud/src/index.ts";
import type {
    AgentRunStatus,
    AgentRunStore,
    AnchorRange,
    ApiKeyRecord,
    ApiKeyStore,
    AuditLogStore,
    LlmProvider,
    PgNotifyClient,
    PlanTier,
    ProposalOperation,
    ProposalStatus,
    ProposalStore,
    ThreadStatus,
    ThreadStore,
    VersionStore,
    WebhookEventType,
    WebhookSubscription,
} from "../../../packages/doc-sync-cloud/src/index.ts";
import {renderDemoHtml} from "./demo.ts";
import {buildDeskOverview, renderDeskHtml} from "./desk.ts";
import {renderLandingHtml} from "./landing.ts";
import {upgradeToMessageSocket} from "./ws-upgrade.ts";

export const DEFAULT_CLOUD_SCHEMA: Schema = {
    root: "document",
    marks: ["bold", "italic"],
    nodes: {
        document: {shape: "flow", children: ["paragraph"], default: "paragraph"},
        paragraph: {shape: "text"},
    },
};

export const DEFAULT_SHEET_SCHEMA: Schema = {
    root: "sheet",
    marks: [],
    nodes: {
        sheet: {shape: "flow", children: ["note", "cell"], default: "note"},
        note: {shape: "text"},
        cell: {
            shape: "atom",
            attrs: {
                row: {default: 0, min: 0, max: 1000},
                col: {default: 0, min: 0, max: 100},
                value: {default: ""},
                formula: {default: ""},
                fill: {default: ""},
                bold: {default: false, values: [true, false]},
            },
        },
    },
};

/** Resolve multi-modal CRDT schema per room prefix (`canvas-*` / `board-*` -> Graphic, `sheet-*` / `grid-*` -> Sheet). */
export function resolveCloudRoomSchema(docId: string, fallback: Schema = DEFAULT_CLOUD_SCHEMA): Schema {
    const logical = docId.includes(":") ? docId.slice(docId.lastIndexOf(":") + 1) : docId;
    if (logical.startsWith("canvas-") || logical.startsWith("board-")) return BUILTIN_GRAPHIC_SCHEMA;
    if (logical.startsWith("sheet-") || logical.startsWith("grid-")) return DEFAULT_SHEET_SCHEMA;
    return fallback;
}

/** Server-side tenant API key authorized to mint short-lived Room JWTs and read project usage. */
export interface TenantApiKeyConfig {
    key: string;
    tenantId: string;
    projectId: string;
    /** Optional admin flag allowing `GET /v1/usage` to inspect all tenants. */
    admin?: boolean;
}

export interface CloudServerOptions {
    /** Optional Postgres connection URL. When omitted, falls back to MemoryStorageAdapter. */
    databaseUrl?: string;
    /** Optional custom StorageAdapter (overrides databaseUrl / MemoryStorageAdapter). */
    storage?: StorageAdapter;
    /** Optional HS256 JWT secret enabling multi-tenant Room JWT auth and `POST /v1/rooms/:roomId/authorize`. */
    jwtSecret?: string;
    /** Optional JWT issuer claim (default: `"doc-sync-cloud"`). */
    jwtIssuer?: string;
    /** Optional HMAC secret for signing Channel Desk HttpOnly session cookies (defaults to jwtSecret or random boot secret). */
    sessionSecret?: string;
    /** Optional tenant API keys for Control Plane endpoints (`/v1/rooms/:roomId/authorize`, `/v1/usage`). */
    apiKeys?: readonly TenantApiKeyConfig[];
    /** Optional static token grants for single-tenant auth (used when `jwtSecret` is unset). */
    tokens?: readonly StaticTokenGrant[];
    /** Optional custom Authenticator (overrides `jwtSecret` and `tokens`). */
    authenticator?: Authenticator;
    /** Optional UsageMeter instance (defaults to a fresh in-memory UsageMeter). */
    meter?: UsageMeter;
    /** Optional QuotaEnforcer for per-tenant plan limits (connections, rooms, threads, webhooks). */
    quota?: QuotaEnforcer;
    /** Optional ThreadStore for anchor-bound comment threads (defaults to MemoryThreadStore). */
    threads?: ThreadStore;
    /** Optional ProposalStore for AI Agent track-changes proposals (defaults to PostgresProposalStore when databaseUrl is set, else MemoryProposalStore). */
    proposals?: ProposalStore;
    /** Optional LeaseManager for cooperative AI section soft-locks. */
    leases?: LeaseManager;
    /** Optional AgentRunStore for AI run telemetry & Kill-Switch cancellation. */
    agentRuns?: AgentRunStore;
    /** Optional VersionStore for named time-travel snapshots (defaults to PostgresVersionStore when databaseUrl is set). */
    versions?: VersionStore;
    /** Optional RoomEventBus for live SSE room event streaming (`GET /v1/rooms/:id/events`). */
    roomEvents?: RoomEventBus;
    /** Optional LLM provider for autonomous `POST /v1/rooms/:id/ask-ai` (defaults to local fallback). */
    llmProvider?: LlmProvider;
    /** Optional WebhookDispatcher for room/thread events (defaults to an in-memory WebhookDispatcher). */
    webhooks?: WebhookDispatcher;
    /** Optional initial webhook subscriptions when `webhooks` is not provided. */
    webhookSubscriptions?: readonly WebhookSubscription[];
    /** Optional custom ApiKeyStore (defaults to PostgresApiKeyStore when databaseUrl is set, else MemoryApiKeyStore). */
    apiKeyStore?: ApiKeyStore;
    /** Optional custom AuditLogStore (defaults to PostgresAuditLogStore when databaseUrl is set, else MemoryAuditLogStore). */
    auditLog?: AuditLogStore;
    /** Optional Stripe webhook signing secret (`whsec_...`) enabling `POST /v1/billing/stripe/webhook`. */
    stripeWebhookSecret?: string;
    /** Optional mapping from Stripe Price IDs to DocSync `PlanTier` values for automatic plan upgrades. */
    stripePriceToPlan?: Readonly<Record<string, PlanTier>>;
    /** Optional Stripe Customer Portal URL exposed via Channel Desk and `POST /v1/billing/portal-session`. */
    stripePortalUrl?: string;
    /** Optional distributed room ownership fence for multi-pod single-writer enforcement. */
    fence?: RoomOwnershipFence;
    /** Optional unique server pod identifier used when acquiring room ownership leases. */
    ownerId?: string;
    /** Optional room ownership lease TTL in milliseconds (default: 30_000). */
    leaseTtlMs?: number;
    /** Automatic checkpoint compaction interval (default: 64). */
    compactEvery?: number;
    /** Store PostgreSQL checkpoints and WAL records in `"DSB1"` binary `BYTEA` format (default: `true`). */
    binaryStorage?: boolean;
    /** Enable run-length block-splitting RGA compression on opened room hubs (default: `true`). */
    runCompression?: boolean;
    /** Schema applied to rooms opened by this server. */
    schema?: Schema;
    /** Page served at `GET /` (`"playground"` default for local/test compatibility; `"landing"` for production `docsync.cloud`). */
    rootPage?: "playground" | "landing";
    /** Public canonical origin of the cloud deployment (e.g., `"https://docsync.cloud"`). */
    publicUrl?: string;
    /** Public documentation site URL linked from the landing page (default: `"https://doc-sync.barocss.com/"`). */
    docsUrl?: string;
}

export interface CloudServerHandle {
    readonly server: Server;
    readonly store: DurableHubStore;
    readonly handler: WsRoomHandler;
    readonly meter: UsageMeter;
    readonly quota?: QuotaEnforcer;
    readonly billing?: StripeBillingHandler;
    readonly threads: ThreadStore;
    readonly proposals: ProposalStore;
    readonly leases: LeaseManager;
    readonly agentRuns: AgentRunStore;
    readonly versions: VersionStore;
    readonly roomEvents: RoomEventBus;
    readonly webhooks: WebhookDispatcher;
    readonly apiKeyStore: ApiKeyStore;
    readonly auditLog: AuditLogStore;
    readonly storageKind: "postgres" | "memory" | "custom";
    readonly authMode: "jwt" | "static" | "custom" | "open";
    listen(port?: number, host?: string): Promise<{port: number; host: string; url: string; wsUrl: string}>;
    close(): Promise<void>;
}

const PKG_DIST_DIR = resolve(fileURLToPath(new URL("../../../packages/doc-sync/dist", import.meta.url)));
const WIDGET_DIST_DIR = resolve(fileURLToPath(new URL("../../../packages/doc-sync-widget/dist", import.meta.url)));
const VALID_ROLES = new Set<DocumentRole>(["read", "write", "admin"]);
const VALID_WEBHOOK_EVENTS = new Set<WebhookEventType>([
    "room.created",
    "room.checkpointed",
    "thread.created",
    "comment.created",
    "thread.resolved",
    "proposal.created",
    "proposal.accepted",
    "proposal.rejected",
    "agent.run.completed",
]);

const MIME_TYPES: Record<string, string> = {
    ".js": "application/javascript; charset=utf-8",
    ".mjs": "application/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".html": "text/html; charset=utf-8",
    ".map": "application/json; charset=utf-8",
};

function constantTimeEqual(a: string, b: string): boolean {
    const maxLen = Math.max(a.length, b.length);
    let diff = a.length ^ b.length;
    for (let i = 0; i < maxLen; i += 1) {
        diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
    }
    return diff === 0;
}

function matchApiKey(authorization: string | undefined, keys: readonly TenantApiKeyConfig[]): TenantApiKeyConfig | null {
    const candidate = extractBearerToken(authorization);
    if (!candidate) return null;
    let matched: TenantApiKeyConfig | null = null;
    for (const entry of keys) {
        if (constantTimeEqual(candidate, entry.key) && !matched) {
            matched = entry;
        }
    }
    return matched;
}

async function readRawBody(req: IncomingMessage, maxBytes = 64 * 1024): Promise<string> {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of req) {
        const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
        total += buf.length;
        if (total > maxBytes) {
            throw new HttpError(413, "payload_too_large", `Request body exceeds ${maxBytes} bytes`);
        }
        chunks.push(buf);
    }
    return total === 0 ? "" : Buffer.concat(chunks, total).toString("utf8");
}

async function readJsonBody(req: IncomingMessage, maxBytes = 16 * 1024): Promise<unknown> {
    const raw = await readRawBody(req, maxBytes);
    if (!raw) return {};
    try {
        return JSON.parse(raw);
    } catch {
        throw new HttpError(400, "invalid_json", "Request body must be valid JSON");
    }
}

class HttpError extends Error {
    readonly status: number;
    readonly code: string;
    constructor(status: number, code: string, message: string) {
        super(message);
        this.status = status;
        this.code = code;
    }
}

async function authenticateRoomHttp(
    req: IncomingMessage,
    roomId: string,
    authenticator: Authenticator | undefined,
): Promise<{actor: string | null; scopedRoomId: string; tenantId: string; projectId: string; agentPolicy?: AgentPolicy}> {
    if (!authenticator) {
        return {actor: null, scopedRoomId: roomId, tenantId: "default", projectId: "default"};
    }
    const auth = await authenticator.authenticate({
        authorization: req.headers.authorization,
        docId: roomId,
    });
    if (!auth) {
        throw new HttpError(401, "unauthorized", "Valid room token required");
    }
    assertRole(auth, "read");
    return {
        actor: auth.actor,
        scopedRoomId: auth.scopedDocId ?? roomId,
        tenantId: auth.tenantId ?? "default",
        projectId: auth.projectId ?? "default",
        agentPolicy: auth.agentPolicy,
    };
}

/** Dynamically connect to Postgres using `pg` only when `DATABASE_URL` is configured. */
async function createPostgresExecutor(databaseUrl: string): Promise<{
    sql: SqlExecutor;
    connectListener: () => Promise<PgNotifyClient>;
    notifyQuery: (text: string, params?: unknown[]) => Promise<unknown>;
    close: () => Promise<void>;
}> {
    let pgModule: unknown;
    try {
        const pkgName = "pg";
        pgModule = await import(pkgName);
    } catch (error) {
        throw new Error(
            `DATABASE_URL is set, but the "pg" package is not installed. Install it with "npm install pg". (${error instanceof Error ? error.message : String(error)})`,
        );
    }
    const PoolCtor = (pgModule as {Pool?: new (cfg: {connectionString: string}) => PgPoolLike; default?: {Pool?: new (cfg: {connectionString: string}) => PgPoolLike}}).Pool
        ?? (pgModule as {default?: {Pool?: new (cfg: {connectionString: string}) => PgPoolLike}}).default?.Pool;
    if (typeof PoolCtor !== "function") {
        throw new Error('Loaded "pg" module does not export Pool');
    }

    const pool = new PoolCtor({connectionString: databaseUrl});
    const sql: SqlExecutor = {
        async query<Row = Record<string, unknown>>(text: string, params?: readonly unknown[]) {
            const result = await pool.query(text, params ? [...params] : undefined);
            return {rows: result.rows as Row[]};
        },
        async transaction<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
            const client = await pool.connect();
            try {
                await client.query("BEGIN");
                const tx: SqlExecutor = {
                    async query<Row = Record<string, unknown>>(text: string, params?: readonly unknown[]) {
                        const res = await client.query(text, params ? [...params] : undefined);
                        return {rows: res.rows as Row[]};
                    },
                };
                const out = await fn(tx);
                await client.query("COMMIT");
                return out;
            } catch (err) {
                try { await client.query("ROLLBACK"); } catch { /* preserve original error */ }
                throw err;
            } finally {
                client.release();
            }
        },
    };

    return {
        sql,
        connectListener: async () => (await pool.connect()) as unknown as PgNotifyClient,
        notifyQuery: (text: string, params?: unknown[]) => pool.query(text, params),
        close: () => pool.end(),
    };
}

interface PgClientLike {
    query(text: string, params?: unknown[]): Promise<{rows: unknown[]}>;
    release(): void;
}

interface PgPoolLike {
    query(text: string, params?: unknown[]): Promise<{rows: unknown[]}>;
    connect(): Promise<PgClientLike>;
    end(): Promise<void>;
}

/** Create the deployable DocSync Cloud HTTP + WebSocket server. */
export async function createCloudServer(options: CloudServerOptions = {}): Promise<CloudServerHandle> {
    const startedAt = Date.now();
    const schema = options.schema ?? DEFAULT_CLOUD_SCHEMA;
    const jwtIssuer = options.jwtIssuer ?? "doc-sync-cloud";
    const sessionSecret = options.sessionSecret ?? options.jwtSecret ?? (() => {
        const b = new Uint8Array(32);
        crypto.getRandomValues(b);
        return [...b].map(x => x.toString(16).padStart(2, "0")).join("");
    })();
    let apiKeyStore: ApiKeyStore = options.apiKeyStore ?? new MemoryApiKeyStore();
    let auditLog: AuditLogStore = options.auditLog ?? new MemoryAuditLogStore();
    const meter = options.meter ?? new UsageMeter();
    let threads: ThreadStore = options.threads ?? new MemoryThreadStore();
    let proposals: ProposalStore = options.proposals ?? new MemoryProposalStore();
    const leases = options.leases ?? new LeaseManager();
    let agentRuns: AgentRunStore = options.agentRuns ?? new MemoryAgentRunStore();
    let versions: VersionStore = options.versions ?? new MemoryVersionStore();
    const roomEvents = options.roomEvents ?? new RoomEventBus();
    const llmProvider = options.llmProvider ?? createLocalFallbackProvider();
    const sseClients = new Set<ServerResponse>();
    const webhooks = options.webhooks ?? new WebhookDispatcher({subscriptions: options.webhookSubscriptions});
    let webhookOutbox: PostgresWebhookOutbox | undefined;
    let fence: RoomOwnershipFence | undefined = options.fence;
    let storage: StorageAdapter;
    let storageKind: "postgres" | "memory" | "custom";
    let closePool: (() => Promise<void>) | null = null;

    if (options.storage) {
        storage = options.storage;
        storageKind = "custom";
    } else if (options.databaseUrl) {
        const pg = await createPostgresExecutor(options.databaseUrl);
        closePool = pg.close;
        const pgEncoding = options.binaryStorage === false ? "json" : "binary";
        const pgAdapter = new PostgresStorageAdapter({
            sql: pg.sql,
            advisoryLocks: true,
            checkpointEncoding: pgEncoding,
            walEncoding: pgEncoding,
        });
        await pgAdapter.ensureSchema();
        storage = pgAdapter;
        storageKind = "postgres";
        if (!fence) {
            const pgFence = new PostgresRoomOwnershipFence({sql: pg.sql});
            await pgFence.ensureSchema();
            fence = pgFence;
        }
        if (!options.threads) {
            const pgThreads = new PostgresThreadStore({sql: pg.sql});
            await pgThreads.ensureSchema();
            threads = pgThreads;
        }
        if (!options.proposals) {
            const pgProposals = new PostgresProposalStore({sql: pg.sql});
            await pgProposals.ensureSchema();
            proposals = pgProposals;
        }
        if (!options.agentRuns) {
            const pgRuns = new PostgresAgentRunStore({sql: pg.sql});
            await pgRuns.ensureSchema();
            agentRuns = pgRuns;
        }
        if (!options.versions) {
            const pgVersions = new PostgresVersionStore({sql: pg.sql});
            await pgVersions.ensureSchema();
            versions = pgVersions;
        }
        if (!options.apiKeyStore) {
            const pgKeys = new PostgresApiKeyStore({sql: pg.sql});
            await pgKeys.ensureSchema();
            apiKeyStore = pgKeys;
        }
        if (!options.auditLog) {
            const pgAudit = new PostgresAuditLogStore({sql: pg.sql});
            await pgAudit.ensureSchema();
            auditLog = pgAudit;
        }
        webhookOutbox = new PostgresWebhookOutbox({sql: pg.sql});
        await webhookOutbox.ensureSchema();
        for (const persisted of await webhookOutbox.listSubscriptions()) {
            webhooks.addSubscription(persisted);
        }
        webhooks.restoreDeliveries(await webhookOutbox.listDeliveries());
        const outboxRef = webhookOutbox;
        webhooks.setDeliveryObserver(record => outboxRef.saveDelivery(record));
        if (!options.roomEvents) {
            const listenClient = await pg.connectListener();
            await roomEvents.attachBridge(new PostgresRoomEventBridge({
                listenClient,
                notifyQuery: pg.notifyQuery,
            }));
        }
    } else {
        storage = new MemoryStorageAdapter();
        storageKind = "memory";
    }

    for (const entry of options.apiKeys ?? []) {
        await apiKeyStore.seedKey(entry);
    }

    const store = new DurableHubStore(storage, {
        compactEvery: options.compactEvery ?? 64,
        fence,
        ownerId: options.ownerId,
        leaseTtlMs: options.leaseTtlMs,
    });
    const hubOptionsForDoc = (docId: string): HubOptions => ({
        schema: resolveCloudRoomSchema(docId, schema),
        runCompression: options.runCompression !== false,
    });

    let authenticator: Authenticator | undefined;
    let authMode: "jwt" | "static" | "custom" | "open";
    if (options.authenticator) {
        authenticator = options.authenticator;
        authMode = "custom";
    } else if (options.jwtSecret) {
        authenticator = createJwtAuthenticator({secret: options.jwtSecret, issuer: jwtIssuer});
        authMode = "jwt";
    } else if (options.tokens && options.tokens.length > 0) {
        authenticator = createStaticTokenAuthenticator(options.tokens);
        authMode = "static";
    } else {
        authMode = "open";
    }

    const quota = options.quota ?? (options.stripeWebhookSecret ? new QuotaEnforcer({meter}) : undefined);
    const billing = options.stripeWebhookSecret && quota
        ? new StripeBillingHandler({
            webhookSecret: options.stripeWebhookSecret,
            quota,
            priceToPlan: options.stripePriceToPlan,
            auditLog,
        })
        : undefined;

    const handler = new WsRoomHandler({
        store,
        authenticator,
        hubOptions: hubOptionsForDoc,
        changeLimiter: new TokenBucketRateLimiter({capacity: 120, refillPerSec: 40}),
        presenceLimiter: new TokenBucketRateLimiter({capacity: 60, refillPerSec: 30}),
        meter,
        quota,
    });

    const server = createServer((req, res) => {
        void handleHttp(req, res, {
            store,
            storage,
            hubOptions: hubOptionsForDoc,
            handler,
            meter,
            quota,
            billing,
            stripePortalUrl: options.stripePortalUrl,
            threads,
            proposals,
            leases,
            agentRuns,
            versions,
            roomEvents,
            llmProvider,
            sseClients,
            webhooks,
            webhookOutbox,
            authenticator,
            storageKind,
            startedAt,
            authMode,
            authEnabled: authMode !== "open",
            jwtSecret: options.jwtSecret,
            jwtIssuer,
            sessionSecret,
            apiKeyStore,
            auditLog,
            rootPage: options.rootPage ?? "playground",
            publicUrl: options.publicUrl,
            docsUrl: options.docsUrl,
        });
    });

    server.on("upgrade", (req, socket, head) => {
        const url = new URL(req.url ?? "/", "http://localhost");
        if (url.pathname !== "/ws") {
            socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
            socket.destroy();
            return;
        }
        const ws = upgradeToMessageSocket(req, socket, head);
        if (ws) {
            handler.attach(ws);
        }
    });

    return {
        server,
        store,
        handler,
        meter,
        quota,
        billing,
        threads,
        proposals,
        leases,
        agentRuns,
        versions,
        roomEvents,
        webhooks,
        apiKeyStore,
        auditLog,
        storageKind,
        authMode,
        async listen(port = 8080, host = "0.0.0.0") {
            await new Promise<void>((resolveListen, rejectListen) => {
                server.once("error", rejectListen);
                server.listen(port, host, () => {
                    server.off("error", rejectListen);
                    resolveListen();
                });
            });
            const address = server.address();
            const boundPort = typeof address === "object" && address ? address.port : port;
            const displayHost = host === "0.0.0.0" ? "127.0.0.1" : host;
            return {
                port: boundPort,
                host,
                url: `http://${displayHost}:${boundPort}`,
                wsUrl: `ws://${displayHost}:${boundPort}/ws`,
            };
        },
        async close() {
            meter.stopAutoFlush();
            for (const clientRes of sseClients) {
                try { clientRes.end(); } catch { /* ignore */ }
            }
            sseClients.clear();
            await roomEvents.close();
            await new Promise<void>(resolveClose => server.close(() => resolveClose()));
            await store.closeAll();
            if (closePool) await closePool();
        },
    };
}

interface HttpContext {
    store: DurableHubStore;
    storage: StorageAdapter;
    hubOptions: (docId: string) => HubOptions;
    handler: WsRoomHandler;
    meter: UsageMeter;
    quota?: QuotaEnforcer;
    billing?: StripeBillingHandler;
    stripePortalUrl?: string;
    threads: ThreadStore;
    proposals: ProposalStore;
    leases: LeaseManager;
    agentRuns: AgentRunStore;
    versions: VersionStore;
    roomEvents: RoomEventBus;
    llmProvider: LlmProvider;
    sseClients: Set<ServerResponse>;
    webhooks: WebhookDispatcher;
    webhookOutbox?: PostgresWebhookOutbox;
    authenticator?: Authenticator;
    storageKind: string;
    startedAt: number;
    authMode: "jwt" | "static" | "custom" | "open";
    authEnabled: boolean;
    jwtSecret?: string;
    jwtIssuer: string;
    sessionSecret: string;
    apiKeyStore: ApiKeyStore;
    auditLog: AuditLogStore;
    rootPage: "playground" | "landing";
    publicUrl?: string;
    docsUrl?: string;
}

function sendJson(res: ServerResponse, status: number, body: unknown, extraHeaders?: Record<string, string | string[]>): void {
    res.writeHead(status, {"content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...extraHeaders});
    res.end(JSON.stringify(body));
}

async function authenticateControlPlane(req: IncomingMessage, ctx: HttpContext): Promise<ApiKeyRecord | null> {
    const bearer = extractBearerToken(req.headers.authorization);
    if (bearer) {
        return ctx.apiKeyStore.authenticate(bearer);
    }
    const cookies = parseCookieHeader(req.headers.cookie);
    const sessionToken = cookies[DESK_SESSION_COOKIE];
    if (!sessionToken) return null;
    const claims = await verifyDeskSessionToken(ctx.sessionSecret, sessionToken);
    if (!claims) return null;
    const tenantKeys = await ctx.apiKeyStore.listKeys(claims.tenantId);
    const activeKey = tenantKeys.find(k => k.id === claims.keyId && k.revokedAt === null);
    if (!activeKey) return null;
    return activeKey;
}

async function handleHttp(req: IncomingMessage, res: ServerResponse, ctx: HttpContext): Promise<void> {
    const url = new URL(req.url ?? "/", "http://localhost");

    if (req.method === "GET" && url.pathname === "/healthz") {
        sendJson(res, 200, {
            status: "ok",
            storage: ctx.storageKind,
            authMode: ctx.authMode,
            authEnabled: ctx.authEnabled,
            connections: ctx.handler.connectionCount,
            uptimeSec: Math.floor((Date.now() - ctx.startedAt) / 1000),
        });
        return;
    }

    const authMatch = /^\/v1\/rooms\/([^/]+)\/authorize$/.exec(url.pathname);
    if (req.method === "POST" && authMatch) {
        try {
            if (!ctx.jwtSecret) {
                throw new HttpError(503, "jwt_not_configured", "Room JWT signing is not enabled on this server");
            }
            const apiKey = await authenticateControlPlane(req, ctx);
            if (!apiKey) {
                throw new HttpError(401, "unauthorized", "Valid tenant API key required");
            }
            const roomId = decodeURIComponent(authMatch[1]);
            const raw = await readJsonBody(req);
            if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
                throw new HttpError(400, "invalid_body", "Authorization payload must be a JSON object");
            }
            const body = raw as Record<string, unknown>;
            if (typeof body.actor !== "string" || !body.actor.trim()) {
                throw new HttpError(400, "invalid_actor", "actor must be a non-empty string");
            }
            const rawRoles = body.roles ?? ["read", "write"];
            if (!Array.isArray(rawRoles) || rawRoles.length === 0 || rawRoles.some(r => typeof r !== "string" || !VALID_ROLES.has(r as DocumentRole))) {
                throw new HttpError(400, "invalid_roles", "roles must be a non-empty array of read|write|admin");
            }
            const ttlSec = body.ttlSec === undefined ? 900 : Number(body.ttlSec);
            if (!Number.isSafeInteger(ttlSec) || ttlSec < 60 || ttlSec > 3600) {
                throw new HttpError(400, "invalid_ttl", "ttlSec must be an integer between 60 and 3600");
            }

            const agentPolicy = body.agentPolicy && typeof body.agentPolicy === "object" && !Array.isArray(body.agentPolicy)
                ? (body.agentPolicy as AgentPolicy)
                : undefined;
            const signed = await signRoomJwt({
                secret: ctx.jwtSecret,
                issuer: ctx.jwtIssuer,
                actor: body.actor.trim(),
                tenantId: apiKey.tenantId,
                projectId: apiKey.projectId,
                roomId,
                roles: rawRoles as DocumentRole[],
                ttlSec,
                agentPolicy,
            });

            await ctx.auditLog.record({
                tenantId: apiKey.tenantId,
                projectId: apiKey.projectId,
                actor: apiKey.id,
                action: "room.authorized",
                targetId: roomId,
                metadata: {subject: signed.claims.sub, roles: signed.claims.roles},
            });
            sendJson(res, 200, {
                token: signed.token,
                expiresAt: signed.claims.exp,
                scopedRoomId: signed.scopedDocId,
                tenantId: apiKey.tenantId,
                projectId: apiKey.projectId,
                roomId,
                actor: signed.claims.sub,
                roles: signed.claims.roles,
            });
        } catch (error) {
            if (error instanceof HttpError) {
                sendJson(res, error.status, {error: error.code, message: error.message});
            } else {
                sendJson(res, 400, {error: "bad_request", message: error instanceof Error ? error.message : String(error)});
            }
        }
        return;
    }

    if (req.method === "GET" && url.pathname === "/v1/usage") {
        let filterTenant: {tenantId: string; projectId: string} | null = null;
        if (await ctx.apiKeyStore.hasKeys()) {
            const apiKey = await authenticateControlPlane(req, ctx);
            if (!apiKey) {
                sendJson(res, 401, {error: "unauthorized", message: "Valid tenant API key required"});
                return;
            }
            if (!apiKey.admin) {
                filterTenant = {tenantId: apiKey.tenantId, projectId: apiKey.projectId};
            }
        }

        const allBuckets = ctx.meter.snapshot();
        const buckets = filterTenant
            ? allBuckets.filter(b => b.tenantId === filterTenant.tenantId && b.projectId === filterTenant.projectId)
            : allBuckets;
        const liveConnections = filterTenant
            ? ctx.meter.currentConnections(filterTenant.tenantId, filterTenant.projectId)
            : ctx.handler.connectionCount;

        sendJson(res, 200, {buckets, liveConnections});
        return;
    }

    const versionsListMatch = /^\/v1\/rooms\/([^/]+)\/versions$/.exec(url.pathname);
    const versionRestoreMatch = /^\/v1\/rooms\/([^/]+)\/versions\/([^/]+)\/restore$/.exec(url.pathname);
    if (versionsListMatch || versionRestoreMatch) {
        const roomId = decodeURIComponent((versionsListMatch ?? versionRestoreMatch)![1]);
        try {
            const resolved = await authenticateRoomHttp(req, roomId, ctx.authenticator);

            if (versionsListMatch && req.method === "GET") {
                const limitParam = url.searchParams.get("limit");
                const limit = limitParam ? Number(limitParam) : 30;
                const list = await ctx.versions.listVersions(resolved.scopedRoomId, {
                    limit: Number.isFinite(limit) ? limit : 30,
                });
                sendJson(res, 200, {versions: list});
                return;
            }

            if (versionsListMatch && req.method === "POST") {
                const raw = await readJsonBody(req, 512 * 1024);
                if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
                    throw new HttpError(400, "invalid_body", "Version snapshot payload must be a JSON object");
                }
                const body = raw as Record<string, unknown>;
                const author = resolved.actor ?? (typeof body.author === "string" && body.author.trim() ? body.author.trim() : "anonymous");

                let liveHub = ctx.store.peek(resolved.scopedRoomId);
                if (!liveHub && await ctx.storage.load(resolved.scopedRoomId)) {
                    liveHub = await ctx.store.open(resolved.scopedRoomId, ctx.hubOptions(resolved.scopedRoomId));
                }
                const providedModel = body.model && typeof body.model === "object" && !Array.isArray(body.model)
                    ? (body.model as NodeJSON)
                    : null;
                const providedCheckpoint = body.checkpoint && typeof body.checkpoint === "object" && !Array.isArray(body.checkpoint)
                    ? (body.checkpoint as HubCheckpoint)
                    : null;
                const capturedModel = providedModel ?? (liveHub && liveHub.getSchema() ? liveHub.doc.toJSON() : null);
                const capturedCheckpoint = providedCheckpoint ?? (liveHub ? liveHub.checkpoint() : null);
                const capturedSchemaVersion = typeof body.schemaVersion === "string"
                    ? body.schemaVersion
                    : (liveHub?.schemaVersion ?? null);

                const version = await ctx.versions.createVersion({
                    roomId: resolved.scopedRoomId,
                    tenantId: resolved.tenantId,
                    projectId: resolved.projectId,
                    label: typeof body.label === "string" ? body.label : undefined,
                    text: typeof body.text === "string" ? body.text : undefined,
                    model: capturedModel,
                    checkpoint: capturedCheckpoint,
                    schemaVersion: capturedSchemaVersion,
                    author,
                    isAgent: typeof body.isAgent === "boolean" ? body.isAgent : author.startsWith("agent-"),
                    proposalId: typeof body.proposalId === "string" ? body.proposalId : null,
                });
                await ctx.auditLog.record({
                    tenantId: resolved.tenantId,
                    projectId: resolved.projectId,
                    actor: author,
                    action: "version.created",
                    targetId: version.id,
                    metadata: {roomId, label: version.label, hasRichModel: Boolean(version.model)},
                });
                ctx.roomEvents.publish(resolved.scopedRoomId, "version.created", {version});
                sendJson(res, 201, {version});
                return;
            }

            if (versionRestoreMatch && req.method === "POST") {
                const versionId = decodeURIComponent(versionRestoreMatch[2]);
                const version = await ctx.versions.getVersion(resolved.scopedRoomId, versionId);
                if (!version) {
                    throw new HttpError(404, "version_not_found", `Version "${versionId}" not found in room "${roomId}"`);
                }
                const actor = resolved.actor ?? "reviewer";
                let appliedOnServer = false;
                let opCount = 0;
                if (version.model) {
                    const restored = await ctx.store.restoreModel(resolved.scopedRoomId, version.model, {
                        actor: "~version-restore",
                        hubOptions: ctx.hubOptions(resolved.scopedRoomId),
                    });
                    appliedOnServer = true;
                    opCount = restored.opCount;
                }
                await ctx.auditLog.record({
                    tenantId: resolved.tenantId,
                    projectId: resolved.projectId,
                    actor,
                    action: "version.restored",
                    targetId: version.id,
                    metadata: {roomId, label: version.label, appliedOnServer, opCount},
                });
                ctx.roomEvents.publish(resolved.scopedRoomId, "version.restored", {version, restoredBy: actor, appliedOnServer});
                sendJson(res, 200, {
                    version,
                    restoredText: version.text,
                    restoredModel: version.model,
                    appliedOnServer,
                    opCount,
                });
                return;
            }
        } catch (error) {
            if (error instanceof HttpError) {
                sendJson(res, error.status, {error: error.code, message: error.message});
            } else if (error instanceof RoomFencingError) {
                sendJson(res, error.status, {error: error.code, message: error.message});
            } else if (error instanceof GuardError) {
                sendJson(res, error.status, {error: error.code, message: error.message});
            } else {
                sendJson(res, 400, {error: "bad_request", message: error instanceof Error ? error.message : String(error)});
            }
            return;
        }
    }

    const askAiMatch = /^\/v1\/rooms\/([^/]+)\/ask-ai$/.exec(url.pathname);
    if (askAiMatch && req.method === "POST") {
        const roomId = decodeURIComponent(askAiMatch[1]);
        try {
            const resolved = await authenticateRoomHttp(req, roomId, ctx.authenticator);
            if (ctx.quota) {
                const priorRuns = await ctx.agentRuns.listRuns({tenantId: resolved.tenantId});
                ctx.quota.assertAiBudgetAllowed(resolved.tenantId, summarizeAgentRuns(priorRuns).totalCostUsd);
            }
            const raw = await readJsonBody(req, 64 * 1024);
            if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
                throw new HttpError(400, "invalid_body", "Ask AI payload must be a JSON object");
            }
            const body = raw as Record<string, unknown>;
            const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
            if (!prompt) {
                throw new HttpError(400, "invalid_prompt", "prompt must be a non-empty string");
            }
            const originalText = typeof body.originalText === "string" ? body.originalText : "";
            const docText = typeof body.documentText === "string" ? body.documentText : "";
            const agentId = typeof body.agentId === "string" && body.agentId.trim() ? body.agentId.trim() : "agent-copilot";
            const sectionId = typeof body.sectionId === "string" && body.sectionId.trim() ? body.sectionId.trim() : "ask-ai-selection";

            const run = await ctx.agentRuns.startRun({
                roomId: resolved.scopedRoomId,
                tenantId: resolved.tenantId,
                projectId: resolved.projectId,
                agentId,
                model: ctx.llmProvider.model,
                task: prompt.slice(0, 160),
                status: "thinking",
            });
            ctx.roomEvents.publish(resolved.scopedRoomId, "agent.run.started", {run});

            const lease = ctx.leases.acquire({
                roomId: resolved.scopedRoomId,
                tenantId: resolved.tenantId,
                projectId: resolved.projectId,
                sectionId,
                holder: agentId,
                intent: `ask-ai: ${prompt.slice(0, 60)}`,
                ttlSec: 30,
            });
            ctx.roomEvents.publish(resolved.scopedRoomId, "lease.acquired", {lease});

            try {
                const openThreads = await ctx.threads.listThreads(resolved.scopedRoomId, {status: "open"});
                const systemPrompt =
                    "You are DocSync AI Copilot embedded in a live collaborative CRDT document. " +
                    "Return ONLY the concise replacement or inserted text without markdown fences or preamble.";
                const userPrompt = [
                    `Instruction: ${prompt}`,
                    originalText ? `Selected text to replace:\n${originalText}` : "",
                    docText ? `Document context:\n${docText.slice(0, 2000)}` : "",
                    openThreads.length ? `Open review threads: ${openThreads.length}` : "",
                ].filter(Boolean).join("\n\n");

                const generated = await ctx.llmProvider.generate({systemPrompt, userPrompt});
                const proposal = await ctx.proposals.createProposal({
                    roomId: resolved.scopedRoomId,
                    tenantId: resolved.tenantId,
                    projectId: resolved.projectId,
                    agentId,
                    model: generated.model,
                    runId: run.id,
                    operation: originalText ? "replace" : "insert",
                    anchor: (body.anchor as AnchorRange | null | undefined) ?? null,
                    range: body.range && typeof body.range === "object" && !Array.isArray(body.range)
                        ? {
                            from: Number((body.range as Record<string, unknown>).from ?? 0),
                            to: Number((body.range as Record<string, unknown>).to ?? 0),
                        }
                        : null,
                    originalText,
                    proposedText: generated.text,
                    rationale: `Ask AI (${generated.provider}/${generated.model}): ${prompt.slice(0, 120)}`,
                    confidence: 0.92,
                });
                ctx.roomEvents.publish(resolved.scopedRoomId, "proposal.created", {proposal});

                const finishedRun = await ctx.agentRuns.updateRun(resolved.scopedRoomId, run.id, {
                    status: "awaiting_review",
                    promptTokens: generated.promptTokens,
                    completionTokens: generated.completionTokens,
                    costUsd: generated.costUsd,
                });
                ctx.roomEvents.publish(resolved.scopedRoomId, "agent.run.updated", {run: finishedRun});

                await ctx.auditLog.record({
                    tenantId: resolved.tenantId,
                    projectId: resolved.projectId,
                    actor: resolved.actor ?? agentId,
                    action: "agent.ask_ai",
                    targetId: proposal.id,
                    metadata: {roomId, provider: generated.provider, model: generated.model, costUsd: generated.costUsd},
                });
                sendJson(res, 201, {
                    proposal,
                    run: finishedRun,
                    provider: generated.provider,
                    model: generated.model,
                });
            } catch (err) {
                const failedRun = await ctx.agentRuns.updateRun(resolved.scopedRoomId, run.id, {
                    status: "failed",
                    error: err instanceof Error ? err.message : String(err),
                });
                ctx.roomEvents.publish(resolved.scopedRoomId, "agent.run.updated", {run: failedRun});
                throw err;
            } finally {
                if (ctx.leases.release(resolved.scopedRoomId, lease.id, agentId)) {
                    ctx.roomEvents.publish(resolved.scopedRoomId, "lease.released", {leaseId: lease.id});
                }
            }
        } catch (error) {
            if (error instanceof LeaseConflictError) {
                sendJson(res, 409, {error: error.code, message: error.message, existingLease: error.existingLease});
            } else if (error instanceof HttpError) {
                sendJson(res, error.status, {error: error.code, message: error.message});
            } else if (error instanceof GuardError) {
                sendJson(res, error.status, {error: error.code, message: error.message});
            } else {
                sendJson(res, 400, {error: "bad_request", message: error instanceof Error ? error.message : String(error)});
            }
        }
        return;
    }

    const agentPipelineMatch = /^\/v1\/rooms\/([^/]+)\/agent-pipeline$/.exec(url.pathname);
    if (agentPipelineMatch && req.method === "POST") {
        const roomId = decodeURIComponent(agentPipelineMatch[1]);
        try {
            const resolved = await authenticateRoomHttp(req, roomId, ctx.authenticator);
            if (ctx.quota) {
                const priorRuns = await ctx.agentRuns.listRuns({tenantId: resolved.tenantId});
                ctx.quota.assertAiBudgetAllowed(resolved.tenantId, summarizeAgentRuns(priorRuns).totalCostUsd);
            }
            const raw = await readJsonBody(req, 64 * 1024);
            if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
                throw new HttpError(400, "invalid_body", "Agent pipeline payload must be a JSON object");
            }
            const body = raw as Record<string, unknown>;
            const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
            if (!prompt) {
                throw new HttpError(400, "invalid_prompt", "prompt must be a non-empty string");
            }
            const reviewCriteria = Array.isArray(body.reviewCriteria)
                ? body.reviewCriteria.filter((c): c is string => typeof c === "string" && c.trim().length > 0)
                : undefined;
            const range = body.range && typeof body.range === "object" && !Array.isArray(body.range)
                ? {
                    from: Number((body.range as Record<string, unknown>).from ?? 0),
                    to: Number((body.range as Record<string, unknown>).to ?? 0),
                }
                : null;
            const result = await runAgentPipeline({
                roomId: resolved.scopedRoomId,
                tenantId: resolved.tenantId,
                projectId: resolved.projectId,
                prompt,
                originalText: typeof body.originalText === "string" ? body.originalText : "",
                documentText: typeof body.documentText === "string" ? body.documentText : "",
                sectionId: typeof body.sectionId === "string" ? body.sectionId : undefined,
                anchor: (body.anchor as AnchorRange | null | undefined) ?? null,
                range,
                writerAgentId: typeof body.writerAgentId === "string" ? body.writerAgentId : undefined,
                reviewerAgentId: typeof body.reviewerAgentId === "string" ? body.reviewerAgentId : undefined,
                reviewCriteria,
                refineOnCritique: Boolean(body.refineOnCritique),
                requestedBy: resolved.actor ?? "pipeline-caller",
                llmProvider: ctx.llmProvider,
                proposals: ctx.proposals,
                leases: ctx.leases,
                agentRuns: ctx.agentRuns,
                threads: ctx.threads,
                roomEvents: ctx.roomEvents,
                auditLog: ctx.auditLog,
            });
            sendJson(res, 201, result);
        } catch (error) {
            if (error instanceof LeaseConflictError) {
                sendJson(res, 409, {error: error.code, message: error.message, existingLease: error.existingLease});
            } else if (error instanceof HttpError) {
                sendJson(res, error.status, {error: error.code, message: error.message});
            } else if (error instanceof GuardError) {
                sendJson(res, error.status, {error: error.code, message: error.message});
            } else {
                sendJson(res, 400, {error: "bad_request", message: error instanceof Error ? error.message : String(error)});
            }
        }
        return;
    }

    const roomEventsMatch = /^\/v1\/rooms\/([^/]+)\/events$/.exec(url.pathname);
    if (roomEventsMatch && req.method === "GET") {
        const roomId = decodeURIComponent(roomEventsMatch[1]);
        try {
            // Support either Authorization: Bearer <jwt> OR ?token=<jwt> for native browser EventSource.
            const queryToken = url.searchParams.get("token")?.trim();
            const authReq = queryToken && !req.headers.authorization
                ? ({headers: {...req.headers, authorization: `Bearer ${queryToken}`}} as IncomingMessage)
                : req;
            const resolved = await authenticateRoomHttp(authReq, roomId, ctx.authenticator);

            res.writeHead(200, {
                "content-type": "text/event-stream; charset=utf-8",
                "cache-control": "no-cache, no-transform",
                connection: "keep-alive",
                "x-accel-buffering": "no",
            });
            res.write(`event: connected\ndata: ${JSON.stringify({roomId, scopedRoomId: resolved.scopedRoomId})}\n\n`);
            ctx.sseClients.add(res);

            const unsubscribe = ctx.roomEvents.subscribe(resolved.scopedRoomId, event => {
                if (res.writableEnded) return;
                res.write(`id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
            });
            const heartbeat = setInterval(() => {
                if (!res.writableEnded) res.write(`: ping\n\n`);
            }, 25_000);
            if (typeof heartbeat === "object" && "unref" in heartbeat) {
                (heartbeat as {unref?: () => void}).unref?.();
            }

            const cleanup = () => {
                clearInterval(heartbeat);
                unsubscribe();
                ctx.sseClients.delete(res);
            };
            req.on("close", cleanup);
            res.on("close", cleanup);
        } catch (error) {
            if (error instanceof HttpError) {
                sendJson(res, error.status, {error: error.code, message: error.message});
            } else if (error instanceof GuardError) {
                sendJson(res, error.status, {error: error.code, message: error.message});
            } else {
                sendJson(res, 401, {error: "unauthorized", message: error instanceof Error ? error.message : String(error)});
            }
        }
        return;
    }

    const threadsListMatch = /^\/v1\/rooms\/([^/]+)\/threads$/.exec(url.pathname);
    const threadCommentMatch = /^\/v1\/rooms\/([^/]+)\/threads\/([^/]+)\/comments$/.exec(url.pathname);
    const threadPatchMatch = /^\/v1\/rooms\/([^/]+)\/threads\/([^/]+)$/.exec(url.pathname);
    if (threadsListMatch || threadCommentMatch || threadPatchMatch) {
        try {
            const roomId = decodeURIComponent((threadsListMatch ?? threadCommentMatch ?? threadPatchMatch)![1]);
            const resolved = await authenticateRoomHttp(req, roomId, ctx.authenticator);
            const emitWebhook = (type: WebhookEventType, data: Record<string, unknown>) => {
                ctx.webhooks.enqueue({
                    id: `evt_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
                    type,
                    tenantId: resolved.tenantId,
                    projectId: resolved.projectId,
                    roomId,
                    occurredAt: Date.now(),
                    data,
                });
                void ctx.webhooks.deliverDue().catch(() => undefined);
            };

            if (threadsListMatch && req.method === "GET") {
                const statusParam = url.searchParams.get("status");
                const status = statusParam === "open" || statusParam === "resolved" ? statusParam : undefined;
                const list = await ctx.threads.listThreads(resolved.scopedRoomId, {status});
                sendJson(res, 200, {threads: list});
                return;
            }

            if (threadsListMatch && req.method === "POST") {
                const raw = await readJsonBody(req);
                if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
                    throw new HttpError(400, "invalid_body", "Thread payload must be a JSON object");
                }
                const body = raw as Record<string, unknown>;
                if (ctx.quota) {
                    const existingThreads = await ctx.threads.listThreads(resolved.scopedRoomId);
                    ctx.quota.assertThreadAllowed(resolved.tenantId, existingThreads.length);
                }
                const actor = resolved.actor ?? (typeof body.actor === "string" && body.actor.trim() ? body.actor.trim() : "anonymous");
                const thread = await ctx.threads.createThread({
                    roomId: resolved.scopedRoomId,
                    actor,
                    body: typeof body.body === "string" ? body.body : "",
                    anchor: (body.anchor as AnchorRange | null | undefined) ?? null,
                });
                emitWebhook("thread.created", {threadId: thread.id, actor, anchor: thread.anchor, body: thread.comments[0]?.body ?? ""});
                ctx.roomEvents.publish(resolved.scopedRoomId, "thread.created", {thread});
                sendJson(res, 201, {thread});
                return;
            }

            if (threadCommentMatch && req.method === "POST") {
                const threadId = decodeURIComponent(threadCommentMatch[2]);
                const raw = await readJsonBody(req);
                if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
                    throw new HttpError(400, "invalid_body", "Comment payload must be a JSON object");
                }
                const body = raw as Record<string, unknown>;
                const actor = resolved.actor ?? (typeof body.actor === "string" && body.actor.trim() ? body.actor.trim() : "anonymous");
                const comment = await ctx.threads.addComment({
                    roomId: resolved.scopedRoomId,
                    threadId,
                    actor,
                    body: typeof body.body === "string" ? body.body : "",
                });
                emitWebhook("comment.created", {threadId, commentId: comment.id, actor, mentions: comment.mentions});
                ctx.roomEvents.publish(resolved.scopedRoomId, "comment.created", {threadId, comment});
                sendJson(res, 201, {comment});
                return;
            }

            if (threadPatchMatch && req.method === "PATCH") {
                const threadId = decodeURIComponent(threadPatchMatch[2]);
                const raw = await readJsonBody(req);
                if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
                    throw new HttpError(400, "invalid_body", "Thread update payload must be a JSON object");
                }
                const body = raw as Record<string, unknown>;
                if (body.status !== "open" && body.status !== "resolved") {
                    throw new HttpError(400, "invalid_status", "status must be 'open' or 'resolved'");
                }
                const actor = resolved.actor ?? (typeof body.actor === "string" && body.actor.trim() ? body.actor.trim() : "anonymous");
                const thread = await ctx.threads.setThreadStatus(resolved.scopedRoomId, threadId, actor, body.status as ThreadStatus);
                if (thread.status === "resolved") {
                    emitWebhook("thread.resolved", {threadId: thread.id, actor, status: thread.status});
                }
                ctx.roomEvents.publish(resolved.scopedRoomId, "thread.updated", {thread});
                sendJson(res, 200, {thread});
                return;
            }
        } catch (error) {
            if (error instanceof HttpError) {
                sendJson(res, error.status, {error: error.code, message: error.message});
            } else if (error instanceof GuardError) {
                sendJson(res, error.status, {error: error.code, message: error.message});
            } else {
                sendJson(res, 400, {error: "bad_request", message: error instanceof Error ? error.message : String(error)});
            }
            return;
        }
    }

    const proposalsListMatch = /^\/v1\/rooms\/([^/]+)\/proposals$/.exec(url.pathname);
    const proposalDecisionMatch = /^\/v1\/rooms\/([^/]+)\/proposals\/([^/]+)\/(accept|reject|revert)$/.exec(url.pathname);
    if (proposalsListMatch || proposalDecisionMatch) {
        const roomId = decodeURIComponent((proposalsListMatch ?? proposalDecisionMatch)![1]);
        try {
            const resolved = await authenticateRoomHttp(req, roomId, ctx.authenticator);
            const emitProposalWebhook = (type: WebhookEventType, data: Record<string, unknown>) => {
                ctx.webhooks.enqueue({
                    id: `evt_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
                    type,
                    tenantId: resolved.tenantId,
                    projectId: resolved.projectId,
                    roomId,
                    occurredAt: Date.now(),
                    data,
                });
                void ctx.webhooks.deliverDue().catch(() => undefined);
            };

            if (proposalsListMatch && req.method === "GET") {
                const statusParam = url.searchParams.get("status");
                const status = statusParam === "pending" || statusParam === "accepted" || statusParam === "rejected" || statusParam === "superseded" || statusParam === "reverted"
                    ? (statusParam as ProposalStatus)
                    : undefined;
                const agentId = url.searchParams.get("agentId") ?? undefined;
                const list = await ctx.proposals.listProposals(resolved.scopedRoomId, {status, agentId});
                sendJson(res, 200, {proposals: list});
                return;
            }

            if (proposalsListMatch && req.method === "POST") {
                const raw = await readJsonBody(req, 64 * 1024);
                if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
                    throw new HttpError(400, "invalid_body", "Proposal payload must be a JSON object");
                }
                const body = raw as Record<string, unknown>;
                const agentId = resolved.actor ?? (typeof body.agentId === "string" && body.agentId.trim() ? body.agentId.trim() : "ai-agent");
                if (typeof body.proposedText !== "string") {
                    throw new HttpError(400, "invalid_proposed_text", "proposedText must be a string");
                }
                const op = body.operation === "insert" || body.operation === "replace" || body.operation === "delete"
                    ? (body.operation as ProposalOperation)
                    : undefined;
                const range = body.range && typeof body.range === "object" && !Array.isArray(body.range)
                    ? {
                        from: Number((body.range as Record<string, unknown>).from ?? 0),
                        to: Number((body.range as Record<string, unknown>).to ?? 0),
                    }
                    : null;
                const proposal = await ctx.proposals.createProposal({
                    roomId: resolved.scopedRoomId,
                    tenantId: resolved.tenantId,
                    projectId: resolved.projectId,
                    agentId,
                    model: typeof body.model === "string" ? body.model : null,
                    runId: typeof body.runId === "string" ? body.runId : null,
                    operation: op,
                    anchor: (body.anchor as AnchorRange | null | undefined) ?? null,
                    range,
                    originalText: typeof body.originalText === "string" ? body.originalText : "",
                    proposedText: body.proposedText,
                    rationale: typeof body.rationale === "string" ? body.rationale : "",
                    confidence: typeof body.confidence === "number" ? body.confidence : null,
                });
                emitProposalWebhook("proposal.created", {
                    proposalId: proposal.id,
                    agentId: proposal.agentId,
                    model: proposal.model,
                    operation: proposal.operation,
                    rationale: proposal.rationale,
                });
                await ctx.auditLog.record({
                    tenantId: resolved.tenantId,
                    projectId: resolved.projectId,
                    actor: agentId,
                    action: "proposal.created",
                    targetId: proposal.id,
                    metadata: {roomId, operation: proposal.operation, model: proposal.model},
                });
                ctx.roomEvents.publish(resolved.scopedRoomId, "proposal.created", {proposal});
                sendJson(res, 201, {proposal});
                return;
            }

            if (proposalDecisionMatch && req.method === "POST") {
                const proposalId = decodeURIComponent(proposalDecisionMatch[2]);
                const rawAction = proposalDecisionMatch[3];
                const raw = await readJsonBody(req);
                const body = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
                const reviewer = resolved.actor ?? (typeof body.reviewer === "string" && body.reviewer.trim() ? body.reviewer.trim() : "reviewer");
                const note = typeof body.note === "string" ? body.note : null;

                if (rawAction === "revert") {
                    const proposal = await ctx.proposals.revertProposal(resolved.scopedRoomId, proposalId, {reviewer, note});
                    await ctx.auditLog.record({
                        tenantId: resolved.tenantId,
                        projectId: resolved.projectId,
                        actor: reviewer,
                        action: "proposal.reverted",
                        targetId: proposal.id,
                        metadata: {roomId, agentId: proposal.agentId, note},
                    });
                    ctx.roomEvents.publish(resolved.scopedRoomId, "proposal.reverted", {proposal});
                    sendJson(res, 200, {
                        proposal,
                        revertPatch: {
                            removeText: proposal.proposedText,
                            restoreText: proposal.originalText,
                        },
                    });
                    return;
                }

                const action = rawAction === "accept" ? "accepted" : "rejected";
                const proposal = await ctx.proposals.reviewProposal(resolved.scopedRoomId, proposalId, action, {reviewer, note});
                emitProposalWebhook(action === "accepted" ? "proposal.accepted" : "proposal.rejected", {
                    proposalId: proposal.id,
                    agentId: proposal.agentId,
                    reviewer,
                    note,
                });
                await ctx.auditLog.record({
                    tenantId: resolved.tenantId,
                    projectId: resolved.projectId,
                    actor: reviewer,
                    action: action === "accepted" ? "proposal.accepted" : "proposal.rejected",
                    targetId: proposal.id,
                    metadata: {roomId, agentId: proposal.agentId, note},
                });
                ctx.roomEvents.publish(
                    resolved.scopedRoomId,
                    action === "accepted" ? "proposal.accepted" : "proposal.rejected",
                    {proposal},
                );
                sendJson(res, 200, {proposal});
                return;
            }
        } catch (error) {
            if (error instanceof HttpError) {
                sendJson(res, error.status, {error: error.code, message: error.message});
            } else if (error instanceof GuardError) {
                sendJson(res, error.status, {error: error.code, message: error.message});
            } else {
                const msg = error instanceof Error ? error.message : String(error);
                const status = msg.includes("not found") ? 404 : msg.includes("already ") ? 409 : 400;
                sendJson(res, status, {error: status === 404 ? "proposal_not_found" : status === 409 ? "proposal_conflict" : "bad_request", message: msg});
            }
            return;
        }
    }

    const leasesListMatch = /^\/v1\/rooms\/([^/]+)\/leases$/.exec(url.pathname);
    const leaseIdMatch = /^\/v1\/rooms\/([^/]+)\/leases\/([^/]+)$/.exec(url.pathname);
    if (leasesListMatch || leaseIdMatch) {
        const roomId = decodeURIComponent((leasesListMatch ?? leaseIdMatch)![1]);
        try {
            const resolved = await authenticateRoomHttp(req, roomId, ctx.authenticator);

            if (leasesListMatch && req.method === "GET") {
                const list = ctx.leases.list({roomId: resolved.scopedRoomId});
                sendJson(res, 200, {leases: list});
                return;
            }

            if (leasesListMatch && req.method === "POST") {
                const raw = await readJsonBody(req);
                if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
                    throw new HttpError(400, "invalid_body", "Lease payload must be a JSON object");
                }
                const body = raw as Record<string, unknown>;
                const sectionId = typeof body.sectionId === "string" ? body.sectionId.trim() : "";
                if (!sectionId) {
                    throw new HttpError(400, "invalid_section_id", "sectionId must be a non-empty string");
                }
                if (resolved.agentPolicy?.allowedSections && !resolved.agentPolicy.allowedSections.includes(sectionId)) {
                    throw new HttpError(
                        403,
                        "section_not_allowed",
                        `Agent policy restricts leases to sections: ${resolved.agentPolicy.allowedSections.join(", ")}`,
                    );
                }
                const holder = resolved.actor ?? (typeof body.holder === "string" && body.holder.trim() ? body.holder.trim() : "ai-agent");
                const lease = ctx.leases.acquire({
                    roomId: resolved.scopedRoomId,
                    tenantId: resolved.tenantId,
                    projectId: resolved.projectId,
                    sectionId,
                    holder,
                    intent: typeof body.intent === "string" ? body.intent : "editing",
                    anchor: (body.anchor as AnchorRange | null | undefined) ?? null,
                    ttlSec: body.ttlSec === undefined ? 30 : Number(body.ttlSec),
                });
                ctx.roomEvents.publish(resolved.scopedRoomId, "lease.acquired", {lease});
                sendJson(res, 201, {lease});
                return;
            }

            if (leaseIdMatch && req.method === "DELETE") {
                const leaseId = decodeURIComponent(leaseIdMatch[2]);
                const released = ctx.leases.release(resolved.scopedRoomId, leaseId, resolved.actor ?? undefined);
                if (!released) {
                    throw new HttpError(404, "lease_not_found", `Active lease "${leaseId}" not found or owned by another holder`);
                }
                ctx.roomEvents.publish(resolved.scopedRoomId, "lease.released", {leaseId});
                sendJson(res, 200, {released: true, leaseId});
                return;
            }
        } catch (error) {
            if (error instanceof LeaseConflictError) {
                sendJson(res, 409, {error: error.code, message: error.message, existingLease: error.existingLease});
            } else if (error instanceof HttpError) {
                sendJson(res, error.status, {error: error.code, message: error.message});
            } else if (error instanceof GuardError) {
                sendJson(res, error.status, {error: error.code, message: error.message});
            } else {
                sendJson(res, 400, {error: "bad_request", message: error instanceof Error ? error.message : String(error)});
            }
            return;
        }
    }

    const agentRunsListMatch = /^\/v1\/rooms\/([^/]+)\/agent-runs$/.exec(url.pathname);
    const agentRunIdMatch = /^\/v1\/rooms\/([^/]+)\/agent-runs\/([^/]+)$/.exec(url.pathname);
    const agentRunCancelMatch = /^\/v1\/rooms\/([^/]+)\/agent-runs\/([^/]+)\/cancel$/.exec(url.pathname);
    if (agentRunsListMatch || agentRunIdMatch || agentRunCancelMatch) {
        const roomId = decodeURIComponent((agentRunsListMatch ?? agentRunIdMatch ?? agentRunCancelMatch)![1]);
        try {
            let resolved: {actor: string | null; scopedRoomId: string; tenantId: string; projectId: string};
            if (agentRunCancelMatch && req.method === "POST") {
                // Kill-switch supports EITHER Room JWT OR Control Plane API key / Desk session cookie.
                const cpKey = await authenticateControlPlane(req, ctx);
                if (cpKey) {
                    const scopedRoomId = ctx.authMode === "jwt" ? `${cpKey.tenantId}:${cpKey.projectId}:${roomId}` : roomId;
                    resolved = {actor: cpKey.id, scopedRoomId, tenantId: cpKey.tenantId, projectId: cpKey.projectId};
                } else {
                    resolved = await authenticateRoomHttp(req, roomId, ctx.authenticator);
                }
            } else {
                resolved = await authenticateRoomHttp(req, roomId, ctx.authenticator);
            }

            if (agentRunsListMatch && req.method === "GET") {
                const statusParam = url.searchParams.get("status") as AgentRunStatus | null;
                const runs = await ctx.agentRuns.listRuns({
                    roomId: resolved.scopedRoomId,
                    status: statusParam ?? undefined,
                });
                sendJson(res, 200, {runs, summary: summarizeAgentRuns(runs)});
                return;
            }

            if (agentRunsListMatch && req.method === "POST") {
                if (ctx.quota) {
                    const priorRuns = await ctx.agentRuns.listRuns({tenantId: resolved.tenantId});
                    ctx.quota.assertAiBudgetAllowed(resolved.tenantId, summarizeAgentRuns(priorRuns).totalCostUsd);
                }
                const raw = await readJsonBody(req);
                const body = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
                const agentId = resolved.actor ?? (typeof body.agentId === "string" && body.agentId.trim() ? body.agentId.trim() : "ai-agent");
                const run = await ctx.agentRuns.startRun({
                    roomId: resolved.scopedRoomId,
                    tenantId: resolved.tenantId,
                    projectId: resolved.projectId,
                    agentId,
                    model: typeof body.model === "string" ? body.model : "default-llm",
                    task: typeof body.task === "string" ? body.task : "",
                    status: typeof body.status === "string" ? (body.status as AgentRunStatus) : "thinking",
                });
                ctx.roomEvents.publish(resolved.scopedRoomId, "agent.run.started", {run});
                sendJson(res, 201, {run});
                return;
            }

            if (agentRunIdMatch && req.method === "GET") {
                const runId = decodeURIComponent(agentRunIdMatch[2]);
                const run = await ctx.agentRuns.getRun(resolved.scopedRoomId, runId);
                if (!run) throw new HttpError(404, "run_not_found", `Agent run "${runId}" not found`);
                sendJson(res, 200, {run});
                return;
            }

            if (agentRunIdMatch && req.method === "PATCH") {
                const runId = decodeURIComponent(agentRunIdMatch[2]);
                const raw = await readJsonBody(req);
                const body = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
                const run = await ctx.agentRuns.updateRun(resolved.scopedRoomId, runId, {
                    status: typeof body.status === "string" ? (body.status as AgentRunStatus) : undefined,
                    promptTokens: typeof body.promptTokens === "number" ? body.promptTokens : undefined,
                    completionTokens: typeof body.completionTokens === "number" ? body.completionTokens : undefined,
                    costUsd: typeof body.costUsd === "number" ? body.costUsd : undefined,
                    error: body.error === null || typeof body.error === "string" ? body.error : undefined,
                });
                if (run.status === "completed") {
                    ctx.webhooks.enqueue({
                        id: `evt_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
                        type: "agent.run.completed",
                        tenantId: resolved.tenantId,
                        projectId: resolved.projectId,
                        roomId,
                        occurredAt: Date.now(),
                        data: {
                            runId: run.id,
                            agentId: run.agentId,
                            model: run.model,
                            promptTokens: run.promptTokens,
                            completionTokens: run.completionTokens,
                            costUsd: run.costUsd,
                        },
                    });
                    void ctx.webhooks.deliverDue().catch(() => undefined);
                }
                ctx.roomEvents.publish(resolved.scopedRoomId, "agent.run.updated", {run});
                sendJson(res, 200, {run});
                return;
            }

            if (agentRunCancelMatch && req.method === "POST") {
                const runId = decodeURIComponent(agentRunCancelMatch[2]);
                const cancelledBy = resolved.actor ?? "admin";
                const run = await ctx.agentRuns.cancelRun(resolved.scopedRoomId, runId, cancelledBy);
                await ctx.auditLog.record({
                    tenantId: resolved.tenantId,
                    projectId: resolved.projectId,
                    actor: cancelledBy,
                    action: "agent.run.cancelled",
                    targetId: run.id,
                    metadata: {roomId, agentId: run.agentId, model: run.model},
                });
                ctx.roomEvents.publish(resolved.scopedRoomId, "agent.run.cancelled", {run});
                sendJson(res, 200, {run});
                return;
            }
        } catch (error) {
            if (error instanceof HttpError) {
                sendJson(res, error.status, {error: error.code, message: error.message});
            } else if (error instanceof GuardError) {
                sendJson(res, error.status, {error: error.code, message: error.message});
            } else {
                const msg = error instanceof Error ? error.message : String(error);
                sendJson(res, msg.includes("not found") ? 404 : 400, {error: msg.includes("not found") ? "run_not_found" : "bad_request", message: msg});
            }
            return;
        }
    }

    const webhookIdMatch = /^\/v1\/webhooks\/([^/]+)$/.exec(url.pathname);
    const webhookTestMatch = /^\/v1\/webhooks\/([^/]+)\/test$/.exec(url.pathname);
    const webhookDeliveryMatch = /^\/v1\/webhooks\/deliveries\/([^/]+)$/.exec(url.pathname);
    const webhookRetryMatch = /^\/v1\/webhooks\/deliveries\/([^/]+)\/retry$/.exec(url.pathname);
    if (url.pathname === "/v1/webhooks" || webhookIdMatch || webhookTestMatch || webhookDeliveryMatch || webhookRetryMatch) {
        try {
            let matchedKey: ApiKeyRecord | null = null;
            if (await ctx.apiKeyStore.hasKeys()) {
                matchedKey = await authenticateControlPlane(req, ctx);
                if (!matchedKey) {
                    throw new HttpError(401, "unauthorized", "Valid tenant API key required");
                }
            }
            const tenantId = matchedKey ? matchedKey.tenantId : "default";
            const projectId = matchedKey ? matchedKey.projectId : "default";
            const isAdmin = Boolean(matchedKey?.admin);

            if (url.pathname === "/v1/webhooks" && req.method === "GET") {
                const list = ctx.webhooks.listSubscriptions(isAdmin ? undefined : tenantId).map(s => ({
                    id: s.id,
                    tenantId: s.tenantId,
                    projectId: s.projectId ?? null,
                    url: s.url,
                    events: s.events,
                    enabled: s.enabled !== false,
                    secretConfigured: Boolean(s.secret),
                }));
                sendJson(res, 200, {subscriptions: list});
                return;
            }

            if (url.pathname === "/v1/webhooks" && req.method === "POST") {
                const raw = await readJsonBody(req);
                if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
                    throw new HttpError(400, "invalid_body", "Webhook payload must be a JSON object");
                }
                const body = raw as Record<string, unknown>;
                if (typeof body.url !== "string" || !body.url.trim()) {
                    throw new HttpError(400, "invalid_url", "url must be a non-empty string");
                }
                if (typeof body.secret !== "string" || !body.secret.trim()) {
                    throw new HttpError(400, "invalid_secret", "secret must be a non-empty string");
                }
                const events = Array.isArray(body.events) && body.events.length > 0
                    ? body.events
                    : ["thread.created", "comment.created", "thread.resolved"];
                if (events.some(e => typeof e !== "string" || !VALID_WEBHOOK_EVENTS.has(e as WebhookEventType))) {
                    throw new HttpError(400, "invalid_events", "events contains an unsupported webhook event type");
                }
                const existing = ctx.webhooks.listSubscriptions(tenantId);
                if (ctx.quota) {
                    ctx.quota.assertWebhookAllowed(tenantId, existing.length);
                }
                const id = typeof body.id === "string" && body.id.trim()
                    ? body.id.trim()
                    : `whs_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
                const sub: WebhookSubscription = {
                    id,
                    tenantId,
                    projectId,
                    url: body.url.trim(),
                    secret: body.secret.trim(),
                    events: events as WebhookEventType[],
                    enabled: body.enabled !== false,
                };
                ctx.webhooks.addSubscription(sub);
                if (ctx.webhookOutbox) {
                    await ctx.webhookOutbox.saveSubscription(sub);
                }
                await ctx.auditLog.record({
                    tenantId,
                    projectId,
                    actor: matchedKey?.id ?? "open",
                    action: "webhook.created",
                    targetId: sub.id,
                    metadata: {url: sub.url, events: sub.events},
                });
                sendJson(res, 201, {
                    subscription: {
                        id: sub.id,
                        tenantId: sub.tenantId,
                        projectId: sub.projectId ?? null,
                        url: sub.url,
                        events: sub.events,
                        enabled: sub.enabled !== false,
                        secretConfigured: true,
                    },
                });
                return;
            }

            if (webhookIdMatch && req.method === "DELETE") {
                const id = decodeURIComponent(webhookIdMatch[1]);
                const existing = ctx.webhooks.listSubscriptions(isAdmin ? undefined : tenantId).find(s => s.id === id);
                if (!existing) {
                    throw new HttpError(404, "webhook_not_found", `Webhook "${id}" not found`);
                }
                ctx.webhooks.removeSubscription(id);
                if (ctx.webhookOutbox) {
                    await ctx.webhookOutbox.deleteSubscription(id);
                }
                await ctx.auditLog.record({
                    tenantId: existing.tenantId,
                    projectId: existing.projectId ?? projectId,
                    actor: matchedKey?.id ?? "open",
                    action: "webhook.deleted",
                    targetId: id,
                });
                sendJson(res, 200, {deleted: true, id});
                return;
            }

            if (webhookTestMatch && req.method === "POST") {
                const id = decodeURIComponent(webhookTestMatch[1]);
                const existing = ctx.webhooks.listSubscriptions(isAdmin ? undefined : tenantId).find(s => s.id === id);
                if (!existing) {
                    throw new HttpError(404, "webhook_not_found", `Webhook "${id}" not found`);
                }
                const eventType = existing.events[0] ?? "room.checkpointed";
                ctx.webhooks.enqueue({
                    id: `evt_test_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
                    type: eventType,
                    tenantId: existing.tenantId,
                    projectId: existing.projectId ?? projectId,
                    roomId: "webhook-test",
                    occurredAt: Date.now(),
                    data: {test: true, subscriptionId: existing.id},
                });
                const deliveries = await ctx.webhooks.deliverDue();
                const matched = deliveries.filter(d => d.subscriptionId === existing.id);
                await ctx.auditLog.record({
                    tenantId: existing.tenantId,
                    projectId: existing.projectId ?? projectId,
                    actor: matchedKey?.id ?? "open",
                    action: "webhook.tested",
                    targetId: id,
                });
                sendJson(res, 200, {deliveries: matched});
                return;
            }

            if (webhookDeliveryMatch && req.method === "GET") {
                const deliveryId = decodeURIComponent(webhookDeliveryMatch[1]);
                const existing = ctx.webhooks
                    .listDeliveries(isAdmin ? undefined : {tenantId})
                    .find(d => d.id === deliveryId);
                if (!existing) {
                    throw new HttpError(404, "delivery_not_found", `Webhook delivery "${deliveryId}" not found`);
                }
                sendJson(res, 200, {delivery: existing});
                return;
            }

            if (webhookRetryMatch && req.method === "POST") {
                const deliveryId = decodeURIComponent(webhookRetryMatch[1]);
                const existing = ctx.webhooks
                    .listDeliveries(isAdmin ? undefined : {tenantId})
                    .find(d => d.id === deliveryId);
                if (!existing) {
                    throw new HttpError(404, "delivery_not_found", `Webhook delivery "${deliveryId}" not found`);
                }
                const updated = await ctx.webhooks.retryDelivery(deliveryId);
                await ctx.auditLog.record({
                    tenantId: existing.event.tenantId,
                    projectId: existing.event.projectId,
                    actor: matchedKey?.id ?? "open",
                    action: "webhook.retried",
                    targetId: deliveryId,
                    metadata: {status: updated?.status ?? null},
                });
                sendJson(res, 200, {delivery: updated});
                return;
            }
        } catch (error) {
            if (error instanceof HttpError) {
                sendJson(res, error.status, {error: error.code, message: error.message});
            } else if (error instanceof GuardError) {
                sendJson(res, error.status, {error: error.code, message: error.message});
            } else {
                sendJson(res, 400, {error: "bad_request", message: error instanceof Error ? error.message : String(error)});
            }
            return;
        }
    }

    const keyIdMatch = /^\/v1\/keys\/([^/]+)$/.exec(url.pathname);
    const keyRotateMatch = /^\/v1\/keys\/([^/]+)\/rotate$/.exec(url.pathname);
    if (url.pathname === "/v1/keys" || keyIdMatch || keyRotateMatch) {
        try {
            let matchedKey: ApiKeyRecord | null = null;
            if (await ctx.apiKeyStore.hasKeys()) {
                matchedKey = await authenticateControlPlane(req, ctx);
                if (!matchedKey) {
                    throw new HttpError(401, "unauthorized", "Valid tenant API key required");
                }
            }
            const tenantId = matchedKey ? matchedKey.tenantId : "default";
            const projectId = matchedKey ? matchedKey.projectId : "default";
            const isAdmin = Boolean(matchedKey?.admin);

            if (url.pathname === "/v1/keys" && req.method === "GET") {
                sendJson(res, 200, {keys: await ctx.apiKeyStore.listKeys(isAdmin ? undefined : tenantId)});
                return;
            }

            if (url.pathname === "/v1/keys" && req.method === "POST") {
                const raw = await readJsonBody(req);
                const body = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
                const name = typeof body.name === "string" && body.name.trim() ? body.name.trim() : "api-key";
                const targetTenant = isAdmin && typeof body.tenantId === "string" && body.tenantId.trim() ? body.tenantId.trim() : tenantId;
                const targetProject = isAdmin && typeof body.projectId === "string" && body.projectId.trim() ? body.projectId.trim() : projectId;
                const targetAdmin = isAdmin && body.admin === true;
                const issued = await ctx.apiKeyStore.createKey({
                    name,
                    tenantId: targetTenant,
                    projectId: targetProject,
                    admin: targetAdmin,
                });
                await ctx.auditLog.record({
                    tenantId: targetTenant,
                    projectId: targetProject,
                    actor: matchedKey?.id ?? "open",
                    action: "api_key.created",
                    targetId: issued.record.id,
                    metadata: {name: issued.record.name, prefix: issued.record.prefix},
                });
                sendJson(res, 201, {key: issued.record, rawKey: issued.rawKey});
                return;
            }

            if (keyRotateMatch && req.method === "POST") {
                const id = decodeURIComponent(keyRotateMatch[1]);
                const rotated = await ctx.apiKeyStore.rotateKey(id, isAdmin ? undefined : tenantId);
                if (!rotated) {
                    throw new HttpError(404, "key_not_found", `API key "${id}" not found`);
                }
                await ctx.auditLog.record({
                    tenantId: rotated.record.tenantId,
                    projectId: rotated.record.projectId,
                    actor: matchedKey?.id ?? "open",
                    action: "api_key.rotated",
                    targetId: id,
                    metadata: {newKeyId: rotated.record.id, prefix: rotated.record.prefix},
                });
                sendJson(res, 200, {key: rotated.record, rawKey: rotated.rawKey});
                return;
            }

            if (keyIdMatch && req.method === "DELETE") {
                const id = decodeURIComponent(keyIdMatch[1]);
                const revoked = await ctx.apiKeyStore.revokeKey(id, isAdmin ? undefined : tenantId);
                if (!revoked) {
                    throw new HttpError(404, "key_not_found", `API key "${id}" not found`);
                }
                await ctx.auditLog.record({
                    tenantId: revoked.tenantId,
                    projectId: revoked.projectId,
                    actor: matchedKey?.id ?? "open",
                    action: "api_key.revoked",
                    targetId: id,
                });
                sendJson(res, 200, {key: revoked});
                return;
            }
        } catch (error) {
            if (error instanceof HttpError) {
                sendJson(res, error.status, {error: error.code, message: error.message});
            } else {
                sendJson(res, 400, {error: "bad_request", message: error instanceof Error ? error.message : String(error)});
            }
            return;
        }
    }

    if (req.method === "GET" && url.pathname === "/v1/audit-logs") {
        let matchedKey: ApiKeyRecord | null = null;
        if (await ctx.apiKeyStore.hasKeys()) {
            matchedKey = await authenticateControlPlane(req, ctx);
            if (!matchedKey) {
                sendJson(res, 401, {error: "unauthorized", message: "Valid tenant API key required"});
                return;
            }
        }
        const isAdmin = Boolean(matchedKey?.admin);
        const action = url.searchParams.get("action")?.trim() || undefined;
        const actor = url.searchParams.get("actor")?.trim() || undefined;
        const targetId = url.searchParams.get("targetId")?.trim() || undefined;
        const sinceParam = url.searchParams.get("since");
        const since = sinceParam && Number.isFinite(Number(sinceParam)) ? Number(sinceParam) : undefined;
        const format = (url.searchParams.get("format") ?? "json").toLowerCase();
        const limitParam = url.searchParams.get("limit");
        const limit = limitParam ? Number(limitParam) : (format === "csv" ? 500 : 50);
        const entries = await ctx.auditLog.list({
            tenantId: matchedKey && !isAdmin ? matchedKey.tenantId : undefined,
            action,
            actor,
            targetId,
            since,
            limit: Number.isFinite(limit) ? limit : 50,
        });
        if (format === "csv") {
            const csv = formatAuditLogsCsv(entries);
            res.writeHead(200, {
                "content-type": "text/csv; charset=utf-8",
                "content-disposition": 'attachment; filename="docsync-audit-logs.csv"',
                "cache-control": "no-store",
            });
            res.end(csv);
            return;
        }
        sendJson(res, 200, {entries});
        return;
    }

    if (req.method === "POST" && url.pathname === "/v1/billing/portal-session") {
        try {
            let matchedKey: ApiKeyRecord | null = null;
            if (await ctx.apiKeyStore.hasKeys()) {
                matchedKey = await authenticateControlPlane(req, ctx);
                if (!matchedKey) {
                    throw new HttpError(401, "unauthorized", "Valid tenant API key required");
                }
            }
            if (!ctx.stripePortalUrl) {
                throw new HttpError(503, "stripe_portal_not_configured", "STRIPE_PORTAL_URL is not configured on this server");
            }
            const tenantId = matchedKey ? matchedKey.tenantId : "default";
            const projectId = matchedKey ? matchedKey.projectId : "default";
            const raw = await readJsonBody(req);
            const body = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
            const portalUrl = new URL(ctx.stripePortalUrl);
            if (typeof body.prefilledEmail === "string" && body.prefilledEmail.trim()) {
                portalUrl.searchParams.set("prefilled_email", body.prefilledEmail.trim());
            }
            portalUrl.searchParams.set("client_reference_id", `${tenantId}:${projectId}`);
            const plan = ctx.quota ? ctx.quota.getQuota(tenantId).plan : "unlimited";
            await ctx.auditLog.record({
                tenantId,
                projectId,
                actor: matchedKey?.id ?? "open",
                action: "billing.portal_opened",
                targetId: tenantId,
                metadata: {plan},
            });
            sendJson(res, 200, {url: portalUrl.toString(), tenantId, projectId, plan});
        } catch (error) {
            if (error instanceof HttpError) {
                sendJson(res, error.status, {error: error.code, message: error.message});
            } else {
                sendJson(res, 400, {error: "bad_request", message: error instanceof Error ? error.message : String(error)});
            }
        }
        return;
    }

    if (req.method === "POST" && url.pathname === "/v1/billing/stripe/webhook") {
        try {
            if (!ctx.billing) {
                throw new HttpError(503, "stripe_not_configured", "Stripe billing webhook is not enabled on this server");
            }
            const rawBody = await readRawBody(req, 256 * 1024);
            const result = await ctx.billing.handleWebhook(rawBody, req.headers["stripe-signature"]);
            sendJson(res, 200, {received: true, ...result});
        } catch (error) {
            if (error instanceof HttpError) {
                sendJson(res, error.status, {error: error.code, message: error.message});
            } else if (error instanceof GuardError) {
                sendJson(res, error.status, {error: error.code, message: error.message});
            } else {
                sendJson(res, 400, {error: "bad_request", message: error instanceof Error ? error.message : String(error)});
            }
        }
        return;
    }

    if (req.method === "POST" && url.pathname === "/v1/desk/login") {
        try {
            const hasKeys = await ctx.apiKeyStore.hasKeys();
            if (!hasKeys) {
                sendJson(res, 200, {
                    authenticated: true,
                    mode: "open",
                    session: {keyId: "open", name: "open-mode", tenantId: "default", projectId: "default", admin: true, expiresAt: null},
                });
                return;
            }
            const raw = await readJsonBody(req);
            const body = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
            const rawKey = typeof body.apiKey === "string" && body.apiKey.trim()
                ? body.apiKey.trim()
                : extractBearerToken(req.headers.authorization);
            const apiKey = await ctx.apiKeyStore.authenticate(rawKey);
            if (!apiKey) {
                throw new HttpError(401, "unauthorized", "Invalid or revoked tenant API key");
            }
            const ttlSec = body.ttlSec === undefined ? 8 * 3600 : Number(body.ttlSec);
            if (!Number.isSafeInteger(ttlSec) || ttlSec < 60 || ttlSec > 7 * 86400) {
                throw new HttpError(400, "invalid_ttl", "ttlSec must be an integer between 60 and 604800");
            }
            const signed = await signDeskSessionToken(
                ctx.sessionSecret,
                {
                    keyId: apiKey.id,
                    name: apiKey.name,
                    tenantId: apiKey.tenantId,
                    projectId: apiKey.projectId,
                    admin: apiKey.admin,
                },
                ttlSec,
            );
            const isHttps = req.headers["x-forwarded-proto"] === "https";
            const cookie = `${DESK_SESSION_COOKIE}=${encodeURIComponent(signed.token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${ttlSec}${isHttps ? "; Secure" : ""}`;
            await ctx.auditLog.record({
                tenantId: apiKey.tenantId,
                projectId: apiKey.projectId,
                actor: apiKey.id,
                action: "desk.login",
                targetId: apiKey.id,
                metadata: {ttlSec},
            });
            sendJson(
                res,
                200,
                {
                    authenticated: true,
                    mode: "session",
                    session: {
                        keyId: apiKey.id,
                        name: apiKey.name,
                        tenantId: apiKey.tenantId,
                        projectId: apiKey.projectId,
                        admin: apiKey.admin,
                        expiresAt: signed.claims.exp,
                    },
                },
                {"set-cookie": cookie},
            );
        } catch (error) {
            if (error instanceof HttpError) {
                sendJson(res, error.status, {error: error.code, message: error.message});
            } else {
                sendJson(res, 400, {error: "bad_request", message: error instanceof Error ? error.message : String(error)});
            }
        }
        return;
    }

    if (req.method === "POST" && url.pathname === "/v1/desk/logout") {
        const current = await authenticateControlPlane(req, ctx);
        if (current) {
            await ctx.auditLog.record({
                tenantId: current.tenantId,
                projectId: current.projectId,
                actor: current.id,
                action: "desk.logout",
                targetId: current.id,
            });
        }
        const isHttps = req.headers["x-forwarded-proto"] === "https";
        const clearCookie = `${DESK_SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${isHttps ? "; Secure" : ""}`;
        sendJson(res, 200, {authenticated: false}, {"set-cookie": clearCookie});
        return;
    }

    if (req.method === "GET" && url.pathname === "/v1/desk/session") {
        const hasKeys = await ctx.apiKeyStore.hasKeys();
        if (!hasKeys) {
            sendJson(res, 200, {
                authenticated: true,
                mode: "open",
                session: {keyId: "open", name: "open-mode", tenantId: "default", projectId: "default", admin: true, expiresAt: null},
            });
            return;
        }
        const matched = await authenticateControlPlane(req, ctx);
        if (!matched) {
            sendJson(res, 200, {authenticated: false, mode: "session", session: null});
            return;
        }
        sendJson(res, 200, {
            authenticated: true,
            mode: "session",
            session: {
                keyId: matched.id,
                name: matched.name,
                tenantId: matched.tenantId,
                projectId: matched.projectId,
                admin: matched.admin,
            },
        });
        return;
    }

    if (req.method === "GET" && url.pathname === "/v1/desk/overview") {
        let matchedKey: ApiKeyRecord | null = null;
        if (await ctx.apiKeyStore.hasKeys()) {
            matchedKey = await authenticateControlPlane(req, ctx);
            if (!matchedKey) {
                sendJson(res, 401, {error: "unauthorized", message: "Valid tenant API key required"});
                return;
            }
        }
        const filterTenant = matchedKey && !matchedKey.admin
            ? {tenantId: matchedKey.tenantId, projectId: matchedKey.projectId}
            : null;
        const allBuckets = ctx.meter.snapshot();
        const buckets = filterTenant
            ? allBuckets.filter(b => b.tenantId === filterTenant.tenantId && b.projectId === filterTenant.projectId)
            : allBuckets;
        const liveConnections = filterTenant
            ? ctx.meter.currentConnections(filterTenant.tenantId, filterTenant.projectId)
            : ctx.handler.connectionCount;
        const deliveries = ctx.webhooks.listDeliveries(filterTenant ? {tenantId: filterTenant.tenantId} : undefined);
        const activeRooms = ctx.handler.listActiveRooms(filterTenant ?? undefined);
        const tenantRuns = await ctx.agentRuns.listRuns(filterTenant ? {tenantId: filterTenant.tenantId} : undefined);
        const pendingProposalsList = await ctx.proposals.listProposals(undefined, {
            tenantId: filterTenant?.tenantId,
            status: "pending",
        });
        const activeLeasesList = ctx.leases.list(filterTenant ? {tenantId: filterTenant.tenantId} : undefined);

        sendJson(res, 200, buildDeskOverview({
            storage: ctx.storageKind,
            authMode: ctx.authMode,
            uptimeSec: Math.floor((Date.now() - ctx.startedAt) / 1000),
            liveConnections,
            tenant: matchedKey ? {tenantId: matchedKey.tenantId, projectId: matchedKey.projectId, admin: Boolean(matchedKey.admin)} : null,
            quota: ctx.quota && matchedKey ? ctx.quota.status(matchedKey.tenantId, matchedKey.projectId) : (ctx.quota ? ctx.quota.status("default", "default") : null),
            billingPortalUrl: ctx.stripePortalUrl ?? null,
            agentSummary: summarizeAgentRuns(tenantRuns),
            recentRuns: tenantRuns.slice(0, 15),
            pendingProposals: pendingProposalsList.length,
            activeLeases: activeLeasesList.length,
            activeRooms,
            buckets,
            deliveries,
        }));
        return;
    }

    if (req.method === "POST" && url.pathname === "/v1/mcp") {
        try {
            let matchedKey: ApiKeyRecord | null = null;
            if (await ctx.apiKeyStore.hasKeys()) {
                matchedKey = await authenticateControlPlane(req, ctx);
                if (!matchedKey) {
                    throw new HttpError(401, "unauthorized", "Valid tenant API key or Desk session required for /v1/mcp");
                }
            }
            const tenantId = matchedKey ? matchedKey.tenantId : "default";
            const projectId = matchedKey ? matchedKey.projectId : "default";
            const scopeRoom = (roomId: string) => (ctx.authMode === "jwt" ? `${tenantId}:${projectId}:${roomId}` : roomId);

            const raw = await readJsonBody(req, 64 * 1024);
            if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
                throw new HttpError(400, "invalid_jsonrpc", "MCP request must be a JSON-RPC 2.0 object");
            }
            const rpc = raw as {jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown>};
            const id = rpc.id ?? null;

            const reply = (result: unknown) => sendJson(res, 200, {jsonrpc: "2.0", id, result});
            const replyErr = (code: number, message: string, data?: unknown) =>
                sendJson(res, 200, {jsonrpc: "2.0", id, error: {code, message, ...(data !== undefined ? {data} : {})}});

            if (rpc.method === "initialize") {
                reply({
                    protocolVersion: "2024-11-05",
                    serverInfo: {name: "doc-sync-cloud-mcp", version: "0.2.0"},
                    capabilities: {tools: {}},
                });
                return;
            }

            if (rpc.method === "tools/list") {
                reply({
                    tools: [
                        {
                            name: "docsync_read_context",
                            description: "Read collaborative room context: open threads, pending AI proposals, active leases, and recent agent runs.",
                            inputSchema: {type: "object", properties: {roomId: {type: "string"}}, required: ["roomId"]},
                        },
                        {
                            name: "docsync_propose_edit",
                            description: "Submit an anchor-bound AI Track-Changes proposal for human-in-the-loop review.",
                            inputSchema: {
                                type: "object",
                                properties: {
                                    roomId: {type: "string"},
                                    agentId: {type: "string"},
                                    model: {type: "string"},
                                    originalText: {type: "string"},
                                    proposedText: {type: "string"},
                                    rationale: {type: "string"},
                                    confidence: {type: "number"},
                                },
                                required: ["roomId", "proposedText"],
                            },
                        },
                        {
                            name: "docsync_acquire_lease",
                            description: "Acquire a cooperative TTL section soft-lock to avoid conflicting with concurrent AI agents.",
                            inputSchema: {
                                type: "object",
                                properties: {
                                    roomId: {type: "string"},
                                    sectionId: {type: "string"},
                                    holder: {type: "string"},
                                    intent: {type: "string"},
                                    ttlSec: {type: "number"},
                                },
                                required: ["roomId", "sectionId"],
                            },
                        },
                        {
                            name: "docsync_release_lease",
                            description: "Release a previously acquired cooperative section soft-lock.",
                            inputSchema: {
                                type: "object",
                                properties: {roomId: {type: "string"}, leaseId: {type: "string"}, holder: {type: "string"}},
                                required: ["roomId", "leaseId"],
                            },
                        },
                        {
                            name: "docsync_create_thread",
                            description: "Create an anchor-bound review comment thread in a collaborative room.",
                            inputSchema: {
                                type: "object",
                                properties: {roomId: {type: "string"}, actor: {type: "string"}, body: {type: "string"}},
                                required: ["roomId", "body"],
                            },
                        },
                        {
                            name: "docsync_list_runs",
                            description: "List AI agent runs and token/cost telemetry summary for a room.",
                            inputSchema: {type: "object", properties: {roomId: {type: "string"}}, required: ["roomId"]},
                        },
                    ],
                });
                return;
            }

            if (rpc.method === "tools/call") {
                const toolName = typeof rpc.params?.name === "string" ? rpc.params.name : "";
                const args = (rpc.params?.arguments && typeof rpc.params.arguments === "object" && !Array.isArray(rpc.params.arguments)
                    ? rpc.params.arguments
                    : {}) as Record<string, unknown>;
                const roomId = typeof args.roomId === "string" ? args.roomId.trim() : "";
                if (!roomId) {
                    replyErr(-32602, "roomId is required");
                    return;
                }
                const scopedRoomId = scopeRoom(roomId);

                const wrapResult = (payload: unknown, isError = false) =>
                    reply({
                        content: [{type: "text", text: JSON.stringify(payload)}],
                        ...(isError ? {isError: true} : {}),
                    });

                if (toolName === "docsync_read_context") {
                    const [openThreads, pendingProposals, runs] = await Promise.all([
                        ctx.threads.listThreads(scopedRoomId, {status: "open"}),
                        ctx.proposals.listProposals(scopedRoomId, {status: "pending"}),
                        ctx.agentRuns.listRuns({roomId: scopedRoomId, limit: 10}),
                    ]);
                    const activeLeases = ctx.leases.list({roomId: scopedRoomId});
                    wrapResult({roomId, openThreads, pendingProposals, activeLeases, recentRuns: runs});
                    return;
                }

                if (toolName === "docsync_propose_edit") {
                    if (typeof args.proposedText !== "string") {
                        replyErr(-32602, "proposedText must be a string");
                        return;
                    }
                    const proposal = await ctx.proposals.createProposal({
                        roomId: scopedRoomId,
                        tenantId,
                        projectId,
                        agentId: typeof args.agentId === "string" && args.agentId.trim() ? args.agentId.trim() : "mcp-agent",
                        model: typeof args.model === "string" ? args.model : "mcp-client",
                        originalText: typeof args.originalText === "string" ? args.originalText : "",
                        proposedText: args.proposedText,
                        rationale: typeof args.rationale === "string" ? args.rationale : "",
                        confidence: typeof args.confidence === "number" ? args.confidence : null,
                    });
                    ctx.roomEvents.publish(scopedRoomId, "proposal.created", {proposal});
                    wrapResult({proposal});
                    return;
                }

                if (toolName === "docsync_acquire_lease") {
                    const sectionId = typeof args.sectionId === "string" ? args.sectionId.trim() : "";
                    if (!sectionId) {
                        replyErr(-32602, "sectionId is required");
                        return;
                    }
                    try {
                        const lease = ctx.leases.acquire({
                            roomId: scopedRoomId,
                            tenantId,
                            projectId,
                            sectionId,
                            holder: typeof args.holder === "string" && args.holder.trim() ? args.holder.trim() : "mcp-agent",
                            intent: typeof args.intent === "string" ? args.intent : "mcp-editing",
                            ttlSec: args.ttlSec === undefined ? 30 : Number(args.ttlSec),
                        });
                        ctx.roomEvents.publish(scopedRoomId, "lease.acquired", {lease});
                        wrapResult({lease});
                    } catch (err) {
                        if (err instanceof LeaseConflictError) {
                            wrapResult({error: err.code, message: err.message, existingLease: err.existingLease}, true);
                        } else {
                            throw err;
                        }
                    }
                    return;
                }

                if (toolName === "docsync_release_lease") {
                    const leaseId = typeof args.leaseId === "string" ? args.leaseId.trim() : "";
                    const holder = typeof args.holder === "string" && args.holder.trim() ? args.holder.trim() : undefined;
                    const released = ctx.leases.release(scopedRoomId, leaseId, holder);
                    if (released) ctx.roomEvents.publish(scopedRoomId, "lease.released", {leaseId});
                    wrapResult({released, leaseId});
                    return;
                }

                if (toolName === "docsync_create_thread") {
                    const thread = await ctx.threads.createThread({
                        roomId: scopedRoomId,
                        actor: typeof args.actor === "string" && args.actor.trim() ? args.actor.trim() : "mcp-agent",
                        body: typeof args.body === "string" ? args.body : "",
                        anchor: null,
                    });
                    ctx.roomEvents.publish(scopedRoomId, "thread.created", {thread});
                    wrapResult({thread});
                    return;
                }

                if (toolName === "docsync_list_runs") {
                    const runs = await ctx.agentRuns.listRuns({roomId: scopedRoomId, limit: 20});
                    wrapResult({runs, summary: summarizeAgentRuns(runs)});
                    return;
                }

                replyErr(-32601, `Unknown MCP tool "${toolName}"`);
                return;
            }

            replyErr(-32601, `Unsupported MCP method "${String(rpc.method)}"`);
        } catch (error) {
            if (error instanceof HttpError) {
                sendJson(res, error.status, {error: error.code, message: error.message});
            } else {
                sendJson(res, 400, {error: "bad_request", message: error instanceof Error ? error.message : String(error)});
            }
        }
        return;
    }

    if (req.method === "GET" && (url.pathname === "/landing" || url.pathname === "/landing/")) {
        res.writeHead(200, {"content-type": "text/html; charset=utf-8", "cache-control": "no-store"});
        res.end(renderLandingHtml({storageKind: ctx.storageKind, authMode: ctx.authMode, publicUrl: ctx.publicUrl, docsUrl: ctx.docsUrl}));
        return;
    }

    if (req.method === "GET" && (url.pathname === "/cdn/v1/doc-sync-widget.js" || url.pathname === "/cdn/v1/widget.js")) {
        const target = resolve(WIDGET_DIST_DIR, "cdn.js");
        try {
            const content = await readFile(target);
            res.writeHead(200, {
                "content-type": "application/javascript; charset=utf-8",
                "access-control-allow-origin": "*",
                "cache-control": "public, max-age=3600",
                "content-length": String(content.byteLength),
            });
            res.end(content);
        } catch {
            res.writeHead(404, {"content-type": "application/json"});
            res.end(JSON.stringify({error: "cdn_bundle_not_built", message: "Run npm run build to generate dist/cdn.js"}));
        }
        return;
    }

    if (req.method === "GET" && (url.pathname === "/desk" || url.pathname === "/desk/")) {
        res.writeHead(200, {"content-type": "text/html; charset=utf-8", "cache-control": "no-store"});
        res.end(renderDeskHtml({storageKind: ctx.storageKind, authMode: ctx.authMode}));
        return;
    }

    if (req.method === "GET" && (url.pathname === "/demo" || url.pathname === "/demo/")) {
        res.writeHead(200, {"content-type": "text/html; charset=utf-8", "cache-control": "no-store"});
        res.end(renderDemoHtml({authMode: ctx.authMode}));
        return;
    }

    if (req.method === "POST" && (url.pathname === "/v1/demo/agent-stream" || url.pathname === "/v1/demo/agent-reply" || url.pathname === "/v1/demo/agent-propose")) {
        try {
            const token = extractBearerToken(req.headers.authorization);
            if (ctx.authEnabled && !token) {
                throw new HttpError(401, "unauthorized", "Bearer room token required when auth is enabled");
            }
            const raw = await readJsonBody(req);
            const body = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
            const roomId = typeof body.roomId === "string" && body.roomId.trim() ? body.roomId.trim() : "demo-collab-room";
            const baseUrl = `http://${req.headers.host ?? "127.0.0.1:8080"}`;
            const agent = createAgentParticipant({
                serverUrl: baseUrl,
                roomId,
                agentId: "agent-copilot",
                name: "DocSync AI",
                token: token ?? undefined,
            });

            if (url.pathname === "/v1/demo/agent-stream") {
                const chunks = Array.isArray(body.chunks) && body.chunks.every(c => typeof c === "string")
                    ? (body.chunks as string[])
                    : ["\n[AI Copilot] ", "Real-time CRDT ", "streaming draft ", "ready for review."];
                agent.connect();
                try {
                    const start = Date.now();
                    while (!agent.connected && Date.now() - start < 1500) {
                        await new Promise(resolve => setTimeout(resolve, 15));
                    }
                    const inserted = await agent.streamInsert(chunks, {delayMs: 10});
                    await new Promise(resolve => setTimeout(resolve, 40));
                    sendJson(res, 200, {roomId, inserted});
                } finally {
                    agent.disconnect();
                }
                return;
            }

            if (url.pathname === "/v1/demo/agent-propose") {
                const run = await agent.startRun({model: "gemini-2.5-pro", task: "Propose tracked clarity edit"});
                const lease = await agent.acquireLease("lead-paragraph", {intent: "proposing clarity edit", ttlSec: 30});
                try {
                    const proposal = await agent.proposeEdit({
                        originalText: typeof body.originalText === "string" ? body.originalText : "",
                        proposedText: typeof body.proposedText === "string" && body.proposedText.trim()
                            ? body.proposedText
                            : "AI-native real-time collaboration with human-in-the-loop proposals and section leases.",
                        rationale: typeof body.rationale === "string" && body.rationale.trim()
                            ? body.rationale
                            : "Tightens value proposition and highlights AI-native safety controls.",
                        model: "gemini-2.5-pro",
                        runId: run.id,
                        confidence: 0.94,
                    });
                    await agent.updateRun(run.id, {
                        status: "awaiting_review",
                        promptTokens: 480,
                        completionTokens: 145,
                        costUsd: 0.0021,
                    });
                    sendJson(res, 201, {roomId, run, lease, proposal});
                } finally {
                    await agent.releaseLease(lease.id);
                }
                return;
            }

            const replies = await agent.respondToMentions(({comment}) =>
                `[AI Copilot] Acknowledged your note: "${comment.body.slice(0, 80)}"`,
            );
            sendJson(res, 200, {roomId, replies});
        } catch (error) {
            if (error instanceof HttpError) {
                sendJson(res, error.status, {error: error.code, message: error.message});
            } else {
                sendJson(res, 400, {error: "bad_request", message: error instanceof Error ? error.message : String(error)});
            }
        }
        return;
    }

    if (req.method === "GET" && (url.pathname === "/playground" || url.pathname === "/playground/")) {
        res.writeHead(200, {"content-type": "text/html; charset=utf-8", "cache-control": "no-store"});
        res.end(renderPlaygroundHtml(ctx.storageKind, ctx.authEnabled));
        return;
    }

    if (req.method === "GET" && url.pathname === "/") {
        res.writeHead(200, {"content-type": "text/html; charset=utf-8", "cache-control": "no-store"});
        if (ctx.rootPage === "landing") {
            res.end(renderLandingHtml({storageKind: ctx.storageKind, authMode: ctx.authMode, publicUrl: ctx.publicUrl, docsUrl: ctx.docsUrl}));
        } else {
            res.end(renderPlaygroundHtml(ctx.storageKind, ctx.authEnabled));
        }
        return;
    }

    if (req.method === "GET" && (url.pathname.startsWith("/pkg/") || url.pathname.startsWith("/widget/"))) {
        const isWidget = url.pathname.startsWith("/widget/");
        const baseDir = isWidget ? WIDGET_DIST_DIR : PKG_DIST_DIR;
        const prefix = isWidget ? "/widget/" : "/pkg/";
        const relPath = normalize(url.pathname.slice(prefix.length)).replace(/^(\.\.(\/|\\|$))+/, "");
        const target = resolve(baseDir, relPath);
        if (!target.startsWith(baseDir)) {
            res.writeHead(403);
            res.end("Forbidden");
            return;
        }
        try {
            const content = await readFile(target);
            const mime = MIME_TYPES[extname(target)] ?? "application/octet-stream";
            res.writeHead(200, {"content-type": mime, "cache-control": "no-cache"});
            res.end(content);
        } catch {
            res.writeHead(404);
            res.end("Not found");
        }
        return;
    }

    sendJson(res, 404, {error: "not_found"});
}

function renderPlaygroundHtml(storageKind: string, authEnabled: boolean): string {
    return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>DocSync Cloud — Live WebSocket Test</title>
  <style>
    :root { color-scheme: light dark; font-family: system-ui, -apple-system, sans-serif; }
    body { max-width: 780px; margin: 32px auto; padding: 0 20px; line-height: 1.5; }
    header { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; justify-content: space-between; margin-bottom: 16px; }
    .pill { font-size: 12px; padding: 3px 10px; border-radius: 999px; background: #e8eefc; color: #1a47a8; }
    .row { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 12px; }
    input { padding: 8px 10px; border: 1px solid #999; border-radius: 8px; font-size: 14px; }
    button { padding: 8px 14px; border: none; border-radius: 8px; background: #2563eb; color: #fff; font-weight: 600; cursor: pointer; }
    textarea { width: 100%; min-height: 220px; padding: 14px; border-radius: 10px; border: 1px solid #999; font: 15px/1.6 ui-monospace, monospace; box-sizing: border-box; }
    #log { font-size: 12px; color: #666; margin-top: 10px; }
  </style>
</head>
<body>
  <header>
    <h1 style="margin:0;font-size:20px;">DocSync Cloud Test</h1>
    <div>
      <span class="pill">storage: ${storageKind}</span>
      <span class="pill">auth: ${authEnabled ? "required" : "open"}</span>
      <span id="status" class="pill">disconnected</span>
    </div>
  </header>

  <div class="row">
    <input id="room" placeholder="room id" />
    <input id="actor" placeholder="actor id" />
    <input id="token" placeholder="token (optional)" />
    <button id="connectBtn">Connect</button>
  </div>

  <textarea id="editor" placeholder="Connect and start typing across multiple tabs or devices..."></textarea>
  <div id="log">Open this same URL in another tab or device with the same room ID to test live CRDT sync.</div>

  <script type="module">
    import {Client} from "/pkg/client/index.js";
    import {WebSocketTransport} from "/pkg/sync/index.js";

    const schema = {
      root: "document",
      marks: ["bold", "italic"],
      nodes: {
        document: {shape: "flow", children: ["paragraph"], default: "paragraph"},
        paragraph: {shape: "text"},
      },
    };

    const params = new URLSearchParams(location.search);
    const roomEl = document.getElementById("room");
    const actorEl = document.getElementById("actor");
    const tokenEl = document.getElementById("token");
    const editorEl = document.getElementById("editor");
    const statusEl = document.getElementById("status");
    const logEl = document.getElementById("log");

    roomEl.value = params.get("room") || "demo-room";
    actorEl.value = params.get("actor") || ("user-" + Math.random().toString(36).slice(2, 6));
    tokenEl.value = params.get("token") || "";

    let client = null;
    let unsubscribe = null;
    let applyingRemote = false;

    function readText(c) {
      const run = c.model().children?.[0]?.runs?.[0];
      return run && "text" in run ? run.text : "";
    }

    function connect() {
      if (unsubscribe) { unsubscribe(); unsubscribe = null; }
      if (client) { client.disconnect(); client = null; }
      const docId = roomEl.value.trim() || "demo-room";
      const actor = actorEl.value.trim() || "anon";
      const token = tokenEl.value.trim() || undefined;
      const wsProto = location.protocol === "https:" ? "wss:" : "ws:";
      const transport = new WebSocketTransport({
        url: wsProto + "//" + location.host + "/ws",
        docId,
        actor,
        token,
        onError: err => { logEl.textContent = "Server error: " + err.code + " (" + err.status + ") " + err.message; },
      });

      client = new Client({schema, actor, transport});
      unsubscribe = client.subscribe({
        update: () => {
          const next = readText(client);
          if (editorEl.value !== next) {
            applyingRemote = true;
            const pos = editorEl.selectionStart;
            editorEl.value = next;
            editorEl.setSelectionRange(pos, pos);
            applyingRemote = false;
          }
          statusEl.textContent = "synced (" + next.length + " chars)";
        },
      });
      client.connect();
      statusEl.textContent = "connecting...";
      logEl.textContent = "Connected to room " + docId + " as " + actor;
    }

    editorEl.addEventListener("input", () => {
      if (!client || applyingRemote) return;
      const prev = readText(client);
      const next = editorEl.value;
      if (prev === next) return;
      let start = 0;
      while (start < prev.length && start < next.length && prev[start] === next[start]) start++;
      let endPrev = prev.length;
      let endNext = next.length;
      while (endPrev > start && endNext > start && prev[endPrev - 1] === next[endNext - 1]) {
        endPrev--;
        endNext--;
      }
      const ops = [];
      if (endPrev > start) ops.push({op: "delete", at: [0, start], count: endPrev - start});
      if (endNext > start) ops.push({op: "insert", at: [0, start], content: next.slice(start, endNext)});
      if (ops.length > 0) client.edit(ops);
    });

    document.getElementById("connectBtn").addEventListener("click", connect);
    connect();
  </script>
</body>
</html>`;
}
