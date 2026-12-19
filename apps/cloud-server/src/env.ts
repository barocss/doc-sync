import type {StaticTokenGrant} from "../../../packages/doc-sync/src/server/index.ts";
import {QuotaEnforcer, createLlmProviderFromEnv} from "../../../packages/doc-sync-cloud/src/index.ts";
import type {PlanTier} from "../../../packages/doc-sync-cloud/src/index.ts";
import type {CloudServerOptions, TenantApiKeyConfig} from "./server.ts";

const VALID_PLANS = new Set<PlanTier>(["free", "starter", "pro", "enterprise"]);

function parseJsonArray<T>(raw: string | undefined, envName: string): T[] | undefined {
    if (!raw || !raw.trim()) return undefined;
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) {
        throw new Error(`${envName} must be a JSON array`);
    }
    return parsed as T[];
}

function parsePriceMap(raw: string | undefined): Record<string, PlanTier> | undefined {
    if (!raw || !raw.trim()) return undefined;
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("STRIPE_PRICE_MAP must be a JSON object mapping Stripe Price IDs to PlanTier");
    }
    const out: Record<string, PlanTier> = {};
    for (const [priceId, tier] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof tier !== "string" || !VALID_PLANS.has(tier as PlanTier)) {
            throw new Error(`STRIPE_PRICE_MAP["${priceId}"] must be one of free|starter|pro|enterprise`);
        }
        out[priceId] = tier as PlanTier;
    }
    return out;
}

export interface ParsedCloudServerEnv {
    port: number;
    host: string;
    options: CloudServerOptions;
}

/**
 * Parse deployment environment variables into typed `CloudServerOptions`.
 */
export function parseCloudServerEnv(env: Readonly<Record<string, string | undefined>>): ParsedCloudServerEnv {
    const port = Number(env.PORT ?? "8080");
    const host = env.HOST ?? "0.0.0.0";
    const databaseUrl = env.DATABASE_URL?.trim() || undefined;
    const jwtSecret = env.DOC_SYNC_JWT_SECRET?.trim() || undefined;
    const jwtIssuer = env.DOC_SYNC_JWT_ISSUER?.trim() || undefined;
    const sessionSecret = env.DOC_SYNC_SESSION_SECRET?.trim() || env.SESSION_SECRET?.trim() || undefined;
    const apiKeys = parseJsonArray<TenantApiKeyConfig>(env.DOC_SYNC_API_KEYS, "DOC_SYNC_API_KEYS");
    const tokens = parseJsonArray<StaticTokenGrant>(env.DOC_SYNC_TOKENS, "DOC_SYNC_TOKENS");
    const stripeWebhookSecret = env.STRIPE_WEBHOOK_SECRET?.trim() || undefined;
    const stripePriceToPlan = parsePriceMap(env.STRIPE_PRICE_MAP);
    const stripePortalUrl = env.STRIPE_PORTAL_URL?.trim() || undefined;
    const llmProvider = createLlmProviderFromEnv(env);
    const defaultPlanRaw = env.DOC_SYNC_DEFAULT_PLAN?.trim();
    const compactEvery = env.COMPACT_EVERY ? Number(env.COMPACT_EVERY) : 64;
    const rootPageRaw = env.DOC_SYNC_ROOT_PAGE?.trim();
    let rootPage: "playground" | "landing" | undefined;
    if (rootPageRaw) {
        if (rootPageRaw !== "playground" && rootPageRaw !== "landing") {
            throw new Error("DOC_SYNC_ROOT_PAGE must be playground|landing");
        }
        rootPage = rootPageRaw;
    }
    const publicUrl = env.DOC_SYNC_PUBLIC_URL?.trim() || undefined;
    const docsUrl = env.DOC_SYNC_DOCS_URL?.trim() || undefined;
    const binaryStorage = env.DOC_SYNC_BINARY_STORAGE?.trim().toLowerCase() === "false" ? false : true;

    let quota: QuotaEnforcer | undefined;
    if (defaultPlanRaw) {
        if (!VALID_PLANS.has(defaultPlanRaw as PlanTier)) {
            throw new Error("DOC_SYNC_DEFAULT_PLAN must be one of free|starter|pro|enterprise");
        }
        quota = new QuotaEnforcer({defaultPlan: defaultPlanRaw as PlanTier});
    }

    return {
        port,
        host,
        options: {
            databaseUrl,
            jwtSecret,
            jwtIssuer,
            sessionSecret,
            apiKeys,
            tokens,
            quota,
            stripeWebhookSecret,
            stripePriceToPlan,
            stripePortalUrl,
            llmProvider,
            compactEvery,
            rootPage,
            publicUrl,
            docsUrl,
            binaryStorage,
        },
    };
}
