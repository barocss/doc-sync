import {GuardError} from "@barocss/doc-sync/server";
import type {UsageMeter} from "./metering.ts";

export type PlanTier = "free" | "starter" | "pro" | "enterprise";

export interface PlanQuota {
    plan: PlanTier;
    maxConcurrentConnections: number;
    maxMonthlyRooms: number;
    maxWebhooks: number;
    maxThreadsPerRoom: number;
    /** Monthly AI Agent LLM spend cap in USD (Infinity for enterprise). */
    maxMonthlyAiCostUsd: number;
}

export const PLAN_QUOTAS: Readonly<Record<PlanTier, Readonly<PlanQuota>>> = Object.freeze({
    free: Object.freeze({
        plan: "free",
        maxConcurrentConnections: 20,
        maxMonthlyRooms: 50,
        maxWebhooks: 1,
        maxThreadsPerRoom: 50,
        maxMonthlyAiCostUsd: 1,
    }),
    starter: Object.freeze({
        plan: "starter",
        maxConcurrentConnections: 100,
        maxMonthlyRooms: 500,
        maxWebhooks: 5,
        maxThreadsPerRoom: 500,
        maxMonthlyAiCostUsd: 25,
    }),
    pro: Object.freeze({
        plan: "pro",
        maxConcurrentConnections: 500,
        maxMonthlyRooms: 5_000,
        maxWebhooks: 25,
        maxThreadsPerRoom: 5_000,
        maxMonthlyAiCostUsd: 250,
    }),
    enterprise: Object.freeze({
        plan: "enterprise",
        maxConcurrentConnections: Number.POSITIVE_INFINITY,
        maxMonthlyRooms: Number.POSITIVE_INFINITY,
        maxWebhooks: Number.POSITIVE_INFINITY,
        maxThreadsPerRoom: Number.POSITIVE_INFINITY,
        maxMonthlyAiCostUsd: Number.POSITIVE_INFINITY,
    }),
});

export interface QuotaStatus {
    plan: PlanTier;
    limits: {
        maxConcurrentConnections: number | null;
        maxMonthlyRooms: number | null;
        maxWebhooks: number | null;
        maxThreadsPerRoom: number | null;
        maxMonthlyAiCostUsd: number | null;
    };
    usage: {
        liveConnections: number;
        activeRooms: number;
    };
    remaining: {
        connections: number | null;
        rooms: number | null;
    };
}

export interface QuotaEnforcerOptions {
    /** Default tier applied to tenants without an explicit override (default: `"free"`). */
    defaultPlan?: PlanTier;
    /** Per-tenant plan tier or custom quota overrides keyed by `tenantId`. */
    plans?: Record<string, PlanTier | Partial<PlanQuota>>;
    /** Optional UsageMeter used to read live connections and active room counts. */
    meter?: UsageMeter;
}

function normalizeLimit(value: number): number | null {
    return Number.isFinite(value) ? value : null;
}

function resolveQuota(entry: PlanTier | Partial<PlanQuota>, fallbackTier: PlanTier): PlanQuota {
    if (typeof entry === "string") {
        return {...PLAN_QUOTAS[entry]};
    }
    const base = PLAN_QUOTAS[entry.plan ?? fallbackTier];
    return {
        plan: entry.plan ?? base.plan,
        maxConcurrentConnections: entry.maxConcurrentConnections ?? base.maxConcurrentConnections,
        maxMonthlyRooms: entry.maxMonthlyRooms ?? base.maxMonthlyRooms,
        maxWebhooks: entry.maxWebhooks ?? base.maxWebhooks,
        maxThreadsPerRoom: entry.maxThreadsPerRoom ?? base.maxThreadsPerRoom,
        maxMonthlyAiCostUsd: entry.maxMonthlyAiCostUsd ?? base.maxMonthlyAiCostUsd,
    };
}

/**
 * Channel/tenant plan quota enforcer for WebSocket connections, rooms,
 * anchor-bound threads, and webhook subscriptions.
 */
export class QuotaEnforcer {
    private readonly defaultPlan: PlanTier;
    private readonly overrides = new Map<string, PlanQuota>();
    private readonly meter?: UsageMeter;

    constructor(options: QuotaEnforcerOptions = {}) {
        this.defaultPlan = options.defaultPlan ?? "free";
        this.meter = options.meter;
        if (options.plans) {
            for (const [tenantId, spec] of Object.entries(options.plans)) {
                this.setTenantPlan(tenantId, spec);
            }
        }
    }

    setTenantPlan(tenantId: string, spec: PlanTier | Partial<PlanQuota>): void {
        this.overrides.set(tenantId, resolveQuota(spec, this.defaultPlan));
    }

    getQuota(tenantId: string): PlanQuota {
        const override = this.overrides.get(tenantId);
        return override ? {...override} : {...PLAN_QUOTAS[this.defaultPlan]};
    }

    /** Throw `GuardError(429)` if admitting another connection would exceed the tenant's plan. */
    assertConnectionAllowed(tenantId: string, projectId: string, currentConnections?: number): void {
        const quota = this.getQuota(tenantId);
        const live = currentConnections ?? this.meter?.currentConnections(tenantId, projectId) ?? 0;
        if (live >= quota.maxConcurrentConnections) {
            throw new GuardError(
                429,
                "quota_connections_exceeded",
                `Tenant "${tenantId}" (${quota.plan}) reached concurrent connection limit (${quota.maxConcurrentConnections})`,
            );
        }
    }

    /** Throw `GuardError(429)` if opening another room exceeds the tenant's monthly room limit. */
    assertRoomAllowed(tenantId: string, currentRooms: number): void {
        const quota = this.getQuota(tenantId);
        if (currentRooms >= quota.maxMonthlyRooms) {
            throw new GuardError(
                429,
                "quota_rooms_exceeded",
                `Tenant "${tenantId}" (${quota.plan}) reached monthly room limit (${quota.maxMonthlyRooms})`,
            );
        }
    }

    /** Throw `GuardError(429)` if creating another thread exceeds the room thread limit. */
    assertThreadAllowed(tenantId: string, currentThreads: number): void {
        const quota = this.getQuota(tenantId);
        if (currentThreads >= quota.maxThreadsPerRoom) {
            throw new GuardError(
                429,
                "quota_threads_exceeded",
                `Tenant "${tenantId}" (${quota.plan}) reached per-room thread limit (${quota.maxThreadsPerRoom})`,
            );
        }
    }

    /** Throw `GuardError(429)` if registering another webhook exceeds the plan limit. */
    assertWebhookAllowed(tenantId: string, currentWebhooks: number): void {
        const quota = this.getQuota(tenantId);
        if (currentWebhooks >= quota.maxWebhooks) {
            throw new GuardError(
                429,
                "quota_webhooks_exceeded",
                `Tenant "${tenantId}" (${quota.plan}) reached webhook limit (${quota.maxWebhooks})`,
            );
        }
    }

    /** Throw `GuardError(402, "ai_budget_exceeded")` when tenant monthly AI LLM spend reaches its plan cap. */
    assertAiBudgetAllowed(tenantId: string, currentSpentUsd: number): void {
        const quota = this.getQuota(tenantId);
        if (Number.isFinite(quota.maxMonthlyAiCostUsd) && currentSpentUsd >= quota.maxMonthlyAiCostUsd) {
            throw new GuardError(
                402,
                "ai_budget_exceeded",
                `Tenant "${tenantId}" (${quota.plan}) reached monthly AI budget cap ($${quota.maxMonthlyAiCostUsd.toFixed(2)})`,
            );
        }
    }

    /** Compute JSON-serializable quota usage and remaining capacity for Channel Desk. */
    status(tenantId: string, projectId: string): QuotaStatus {
        const quota = this.getQuota(tenantId);
        const liveConnections = this.meter?.currentConnections(tenantId, projectId) ?? 0;
        const buckets = this.meter?.snapshot().filter(b => b.tenantId === tenantId && b.projectId === projectId) ?? [];
        let activeRooms = 0;
        for (const b of buckets) activeRooms += b.activeRooms;

        const maxConns = normalizeLimit(quota.maxConcurrentConnections);
        const maxRooms = normalizeLimit(quota.maxMonthlyRooms);

        return {
            plan: quota.plan,
            limits: {
                maxConcurrentConnections: maxConns,
                maxMonthlyRooms: maxRooms,
                maxWebhooks: normalizeLimit(quota.maxWebhooks),
                maxThreadsPerRoom: normalizeLimit(quota.maxThreadsPerRoom),
                maxMonthlyAiCostUsd: normalizeLimit(quota.maxMonthlyAiCostUsd),
            },
            usage: {
                liveConnections,
                activeRooms,
            },
            remaining: {
                connections: maxConns === null ? null : Math.max(0, maxConns - liveConnections),
                rooms: maxRooms === null ? null : Math.max(0, maxRooms - activeRooms),
            },
        };
    }
}
