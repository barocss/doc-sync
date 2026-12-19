import type {Ack, Change, Presence} from "../sync/protocol.ts";

/** Document-level authorization roles for server endpoints. */
export type DocumentRole = "read" | "write" | "admin";

export type AgentPolicy = {
    /** `"propose_only"` restricts direct CRDT edits and forces Track-Changes proposals. */
    mode?: "propose_only" | "direct_edit";
    /** Optional allowlist of section IDs this agent may acquire leases on. */
    allowedSections?: readonly string[];
};

export type AuthContext = {
    actor: string;
    docId: string;
    roles: ReadonlySet<DocumentRole>;
    /** Optional tenant identifier populated by multi-tenant authenticators (e.g. Room JWT). */
    tenantId?: string;
    /** Optional project identifier within a tenant. */
    projectId?: string;
    /** Optional tenant-scoped storage/hub key (`tenantId:projectId:docId`). */
    scopedDocId?: string;
    /** Optional AI agent least-privilege guardrail policy. */
    agentPolicy?: AgentPolicy;
};

export type AuthRequest = {
    authorization?: string;
    token?: string;
    docId: string;
};

export interface Authenticator {
    authenticate(req: AuthRequest): AuthContext | null | Promise<AuthContext | null>;
}

export type StaticTokenGrant = {
    token: string;
    actor: string;
    /** Exact document ID or "*" for any document. */
    docId: string;
    roles: readonly DocumentRole[];
};

export type GuardStatus = 400 | 401 | 402 | 403 | 413 | 429;

export class GuardError extends Error {
    readonly status: GuardStatus;
    readonly code: string;
    readonly retryAfterSec?: number;

    static [Symbol.hasInstance](instance: unknown): boolean {
        return (
            instance instanceof Error &&
            instance.name === "GuardError" &&
            typeof (instance as {status?: unknown}).status === "number" &&
            typeof (instance as {code?: unknown}).code === "string"
        );
    }

    constructor(status: GuardStatus, code: string, message: string, retryAfterSec?: number) {
        super(message);
        this.name = "GuardError";
        this.status = status;
        this.code = code;
        this.retryAfterSec = retryAfterSec;
    }
}

export type PayloadLimits = {
    maxBodyBytes: number;
    maxOpsPerChange: number;
    maxJsonDepth: number;
    maxTextOpLength: number;
};

export const DEFAULT_PAYLOAD_LIMITS: Readonly<PayloadLimits> = Object.freeze({
    maxBodyBytes: 256 * 1024,
    maxOpsPerChange: 1024,
    maxJsonDepth: 32,
    maxTextOpLength: 100_000,
});

/** Constant-time string equality check without Node-only dependencies. */
function constantTimeEqual(a: string, b: string): boolean {
    const maxLen = Math.max(a.length, b.length);
    let diff = a.length ^ b.length;
    for (let i = 0; i < maxLen; i += 1) {
        diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
    }
    return diff === 0;
}

/** Extract a Bearer token from an HTTP Authorization header. */
export function extractBearerToken(authorization?: string): string | null {
    if (typeof authorization !== "string") return null;
    const match = /^Bearer\s+(\S+)$/i.exec(authorization.trim());
    return match ? match[1] : null;
}

/**
 * In-memory static bearer-token authenticator for single-host deployments and tests.
 * Always scans all grants in constant time per token to avoid early-exit timing leaks.
 */
export function createStaticTokenAuthenticator(grants: readonly StaticTokenGrant[]): Authenticator {
    const normalized = grants.map(grant => {
        if (!grant.token || !grant.actor || !grant.docId || !Array.isArray(grant.roles)) {
            throw new Error("Invalid static token grant");
        }
        return {
            token: grant.token,
            actor: grant.actor,
            docId: grant.docId,
            roles: new Set<DocumentRole>(grant.roles),
        };
    });

    return {
        authenticate(req: AuthRequest): AuthContext | null {
            const candidate = extractBearerToken(req.authorization) ?? (typeof req.token === "string" && req.token ? req.token : null);
            if (!candidate) return null;

            let matched: (typeof normalized)[number] | null = null;
            for (const grant of normalized) {
                const tokenMatches = constantTimeEqual(candidate, grant.token);
                const docMatches = grant.docId === "*" || grant.docId === req.docId;
                if (tokenMatches && docMatches && !matched) {
                    matched = grant;
                }
            }
            if (!matched) return null;
            return {
                actor: matched.actor,
                docId: req.docId,
                roles: matched.roles,
            };
        },
    };
}

export function assertRole(auth: AuthContext, required: DocumentRole): void {
    if (!auth.roles.has(required) && !auth.roles.has("admin")) {
        throw new GuardError(403, "forbidden", `Missing required role: ${required}`);
    }
}

export function assertActorBinding(auth: AuthContext, payloadActor: unknown): void {
    if (typeof payloadActor !== "string" || !payloadActor || payloadActor !== auth.actor) {
        throw new GuardError(403, "actor_mismatch", "Payload actor does not match authenticated actor");
    }
}

export function assertJsonDepth(value: unknown, maxDepth: number, depth = 0): void {
    if (depth > maxDepth) {
        throw new GuardError(400, "json_depth_exceeded", `JSON nesting depth exceeds ${maxDepth}`);
    }
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i += 1) {
            assertJsonDepth(value[i], maxDepth, depth + 1);
        }
        return;
    }
    for (const child of Object.values(value)) {
        assertJsonDepth(child, maxDepth, depth + 1);
    }
}

/**
 * Validate structural bounds of a Change payload before CRDT check or persistence.
 * Compatible with HubOptions.validatePayload.
 */
export function validateChangePayload(change: Change, limits: Partial<PayloadLimits> = {}): void {
    const resolved: PayloadLimits = {...DEFAULT_PAYLOAD_LIMITS, ...limits};
    if (!change || typeof change !== "object" || Array.isArray(change)) {
        throw new GuardError(400, "invalid_change", "Change payload must be an object");
    }
    if (typeof change.actor !== "string" || !change.actor) {
        throw new GuardError(400, "invalid_actor", "Change actor must be a non-empty string");
    }
    if (!Number.isSafeInteger(change.seq) || change.seq < 1) {
        throw new GuardError(400, "invalid_seq", "Change seq must be a positive safe integer");
    }
    if (!Array.isArray(change.ops) || change.ops.length === 0 || change.ops.length > resolved.maxOpsPerChange) {
        throw new GuardError(400, "invalid_ops_count", `Change ops count must be between 1 and ${resolved.maxOpsPerChange}`);
    }
    for (const op of change.ops) {
        if (!op || typeof op !== "object" || Array.isArray(op)) {
            throw new GuardError(400, "invalid_op", "Each operation must be an object");
        }
        if (op.t === "text" && (typeof op.text !== "string" || op.text.length > resolved.maxTextOpLength)) {
            throw new GuardError(413, "text_op_too_large", `Text operation exceeds ${resolved.maxTextOpLength} UTF-16 code units`);
        }
    }
    assertJsonDepth(change.ops, resolved.maxJsonDepth);
}

export function validateGuardedChange(auth: AuthContext, change: Change, limits?: Partial<PayloadLimits>): void {
    assertRole(auth, "write");
    validateChangePayload(change, limits);
    assertActorBinding(auth, change.actor);
}

export function validateGuardedAck(auth: AuthContext, ack: Ack): void {
    assertRole(auth, "write");
    if (!ack || typeof ack !== "object" || Array.isArray(ack)) {
        throw new GuardError(400, "invalid_ack", "Ack payload must be an object");
    }
    assertActorBinding(auth, ack.actor);
    if (!Number.isSafeInteger(ack.serverSeq) || ack.serverSeq < 0) {
        throw new GuardError(400, "invalid_ack", "Ack serverSeq must be a non-negative safe integer");
    }
    if (ack.pin !== null && (!Number.isSafeInteger(ack.pin) || ack.pin < 1)) {
        throw new GuardError(400, "invalid_ack", "Ack pin must be null or a positive safe integer");
    }
}

export function validateGuardedPresence(auth: AuthContext, presence: Presence, maxJsonDepth = DEFAULT_PAYLOAD_LIMITS.maxJsonDepth): void {
    assertRole(auth, "write");
    if (!presence || typeof presence !== "object" || Array.isArray(presence)) {
        throw new GuardError(400, "invalid_presence", "Presence payload must be an object");
    }
    assertActorBinding(auth, presence.actor);
    assertJsonDepth(presence, maxJsonDepth);
}

export type BucketConfig = {
    capacity: number;
    refillPerSec: number;
    /** Upper bound on tracked keys to prevent unbounded memory growth. */
    maxBuckets?: number;
};

type BucketState = {
    tokens: number;
    lastRefillMs: number;
};

export class TokenBucketRateLimiter {
    private readonly buckets = new Map<string, BucketState>();
    private readonly capacity: number;
    private readonly refillPerSec: number;
    private readonly maxBuckets: number;
    private readonly now: () => number;

    constructor(config: BucketConfig, now: () => number = Date.now) {
        if (!Number.isFinite(config.capacity) || config.capacity <= 0) {
            throw new Error("Rate limiter capacity must be a positive finite number");
        }
        if (!Number.isFinite(config.refillPerSec) || config.refillPerSec <= 0) {
            throw new Error("Rate limiter refillPerSec must be a positive finite number");
        }
        const maxBuckets = config.maxBuckets ?? 10_000;
        if (!Number.isSafeInteger(maxBuckets) || maxBuckets < 1) {
            throw new Error("Rate limiter maxBuckets must be a positive safe integer");
        }
        this.capacity = config.capacity;
        this.refillPerSec = config.refillPerSec;
        this.maxBuckets = maxBuckets;
        this.now = now;
    }

    consume(key: string, cost = 1): void {
        if (!Number.isFinite(cost) || cost <= 0) {
            throw new Error("Rate limiter cost must be a positive finite number");
        }
        const ts = this.now();
        const existing = this.buckets.get(key);
        if (existing) {
            // Refresh LRU order
            this.buckets.delete(key);
        } else if (this.buckets.size >= this.maxBuckets) {
            const oldest = this.buckets.keys().next().value;
            if (oldest !== undefined) this.buckets.delete(oldest);
        }

        const prev = existing ?? {tokens: this.capacity, lastRefillMs: ts};
        const elapsedSec = Math.max(0, (ts - prev.lastRefillMs) / 1000);
        const refilled = Math.min(this.capacity, prev.tokens + elapsedSec * this.refillPerSec);

        if (refilled < cost) {
            const retryAfterSec = Math.max(1, Math.ceil((cost - refilled) / this.refillPerSec));
            this.buckets.set(key, {tokens: refilled, lastRefillMs: ts});
            throw new GuardError(429, "rate_limited", "Too many requests", retryAfterSec);
        }

        this.buckets.set(key, {tokens: refilled - cost, lastRefillMs: ts});
    }

    get size(): number {
        return this.buckets.size;
    }
}
