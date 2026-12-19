import type {AuditLogStore} from "./control-plane.ts";
import {constantTimeEqual} from "./control-plane.ts";
import {GuardError} from "@barocss/doc-sync/server";
import type {PlanTier, QuotaEnforcer} from "./quota.ts";

const UTF8_ENCODER = new TextEncoder();
const VALID_PLANS = new Set<PlanTier>(["free", "starter", "pro", "enterprise"]);

function bytesToHex(bytes: Uint8Array): string {
    let hex = "";
    for (let i = 0; i < bytes.length; i += 1) {
        hex += bytes[i].toString(16).padStart(2, "0");
    }
    return hex;
}

async function hmacSha256Hex(secret: string, message: string): Promise<string> {
    const key = await crypto.subtle.importKey(
        "raw",
        UTF8_ENCODER.encode(secret),
        {name: "HMAC", hash: "SHA-256"},
        false,
        ["sign"],
    );
    const sig = await crypto.subtle.sign("HMAC", key, UTF8_ENCODER.encode(message));
    return bytesToHex(new Uint8Array(sig));
}

/**
 * Sign a raw webhook payload in Stripe's `Stripe-Signature` header format (`t=<sec>,v1=<hex>`).
 */
export async function signStripeWebhookPayload(
    payload: string,
    secret: string,
    timestampSec = Math.floor(Date.now() / 1000),
): Promise<string> {
    const sig = await hmacSha256Hex(secret, `${timestampSec}.${payload}`);
    return `t=${timestampSec},v1=${sig}`;
}

/**
 * Verify a Stripe `Stripe-Signature` header using constant-time HMAC-SHA256
 * comparison and replay-attack timestamp tolerance (default: 300 seconds).
 */
export async function verifyStripeWebhookSignature(
    payload: string,
    signatureHeader: string | string[] | undefined,
    secret: string,
    options: {toleranceSec?: number; nowSec?: number} = {},
): Promise<boolean> {
    const rawHeader = Array.isArray(signatureHeader) ? signatureHeader[0] : signatureHeader;
    if (!rawHeader || !secret) return false;

    let timestamp: number | null = null;
    const v1Signatures: string[] = [];
    for (const part of rawHeader.split(",")) {
        const eq = part.indexOf("=");
        if (eq <= 0) continue;
        const k = part.slice(0, eq).trim();
        const v = part.slice(eq + 1).trim();
        if (k === "t") {
            const parsed = Number(v);
            if (Number.isSafeInteger(parsed) && parsed > 0) timestamp = parsed;
        } else if (k === "v1" && v) {
            v1Signatures.push(v);
        }
    }

    if (timestamp === null || v1Signatures.length === 0) return false;

    const toleranceSec = options.toleranceSec ?? 300;
    const nowSec = options.nowSec ?? Math.floor(Date.now() / 1000);
    if (Math.abs(nowSec - timestamp) > toleranceSec) return false;

    const expected = await hmacSha256Hex(secret, `${timestamp}.${payload}`);
    let matched = false;
    for (const candidate of v1Signatures) {
        if (constantTimeEqual(expected, candidate)) {
            matched = true;
        }
    }
    return matched;
}

export interface StripeEventPayload {
    id: string;
    type: string;
    data?: {
        object?: Record<string, unknown>;
    };
}

export interface StripeBillingHandlerOptions {
    webhookSecret: string;
    quota: QuotaEnforcer;
    /** Map Stripe Price IDs (e.g. `price_pro_monthly`) to DocSync `PlanTier` values. */
    priceToPlan?: Readonly<Record<string, PlanTier>>;
    /** Optional AuditLogStore recording billing plan changes and payment failures. */
    auditLog?: AuditLogStore;
    /** Signature replay tolerance in seconds (default: 300). */
    toleranceSec?: number;
    /** Clock override in epoch seconds for deterministic testing. */
    nowSec?: () => number;
    /** Maximum number of processed event IDs remembered for idempotency (default: 2000). */
    maxProcessedEvents?: number;
}

export interface StripeBillingWebhookResult {
    handled: boolean;
    duplicate: boolean;
    eventId: string;
    eventType: string;
    tenantId: string | null;
    previousPlan: PlanTier | null;
    newPlan: PlanTier | null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
    return value && typeof value === "object" && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : null;
}

function extractTenantId(obj: Record<string, unknown>): string | null {
    const metadata = asRecord(obj.metadata);
    if (metadata && typeof metadata.tenantId === "string" && metadata.tenantId.trim()) {
        return metadata.tenantId.trim();
    }
    if (metadata && typeof metadata.tenant_id === "string" && metadata.tenant_id.trim()) {
        return metadata.tenant_id.trim();
    }
    if (typeof obj.client_reference_id === "string" && obj.client_reference_id.trim()) {
        return obj.client_reference_id.trim();
    }
    return null;
}

function extractProjectId(obj: Record<string, unknown>): string {
    const metadata = asRecord(obj.metadata);
    if (metadata && typeof metadata.projectId === "string" && metadata.projectId.trim()) {
        return metadata.projectId.trim();
    }
    return "billing";
}

function resolvePlanFromObject(
    obj: Record<string, unknown>,
    priceToPlan: Readonly<Record<string, PlanTier>>,
): PlanTier | null {
    const metadata = asRecord(obj.metadata);
    if (metadata && typeof metadata.plan === "string" && VALID_PLANS.has(metadata.plan as PlanTier)) {
        return metadata.plan as PlanTier;
    }

    const items = asRecord(obj.items);
    const data = Array.isArray(items?.data) ? items.data : [];
    for (const item of data) {
        const rec = asRecord(item);
        const price = asRecord(rec?.price);
        const priceId = typeof price?.id === "string" ? price.id : null;
        if (priceId && priceToPlan[priceId]) {
            return priceToPlan[priceId];
        }
        const lookupKey = typeof price?.lookup_key === "string" ? price.lookup_key : null;
        if (lookupKey && VALID_PLANS.has(lookupKey as PlanTier)) {
            return lookupKey as PlanTier;
        }
    }

    return null;
}

/**
 * Zero-dependency Stripe billing webhook processor that verifies `Stripe-Signature`
 * headers, deduplicates replayed events, and updates `QuotaEnforcer` plan tiers live.
 */
export class StripeBillingHandler {
    private readonly webhookSecret: string;
    private readonly quota: QuotaEnforcer;
    private readonly priceToPlan: Readonly<Record<string, PlanTier>>;
    private readonly auditLog?: AuditLogStore;
    private readonly toleranceSec: number;
    private readonly nowSec: () => number;
    private readonly maxProcessedEvents: number;
    private readonly processedEventIds = new Set<string>();

    constructor(options: StripeBillingHandlerOptions) {
        this.webhookSecret = options.webhookSecret;
        this.quota = options.quota;
        this.priceToPlan = options.priceToPlan ?? {};
        this.auditLog = options.auditLog;
        this.toleranceSec = options.toleranceSec ?? 300;
        this.nowSec = options.nowSec ?? (() => Math.floor(Date.now() / 1000));
        this.maxProcessedEvents = options.maxProcessedEvents ?? 2000;
    }

    async handleWebhook(
        rawBody: string,
        signatureHeader: string | string[] | undefined,
    ): Promise<StripeBillingWebhookResult> {
        const valid = await verifyStripeWebhookSignature(rawBody, signatureHeader, this.webhookSecret, {
            toleranceSec: this.toleranceSec,
            nowSec: this.nowSec(),
        });
        if (!valid) {
            throw new GuardError(400, "invalid_stripe_signature", "Invalid or expired Stripe-Signature header");
        }

        let event: StripeEventPayload;
        try {
            event = JSON.parse(rawBody) as StripeEventPayload;
        } catch {
            throw new GuardError(400, "invalid_json", "Stripe webhook payload must be valid JSON");
        }
        if (!event || typeof event.id !== "string" || typeof event.type !== "string") {
            throw new GuardError(400, "invalid_event", "Stripe webhook payload requires string id and type");
        }

        if (this.processedEventIds.has(event.id)) {
            return {
                handled: true,
                duplicate: true,
                eventId: event.id,
                eventType: event.type,
                tenantId: null,
                previousPlan: null,
                newPlan: null,
            };
        }

        this.rememberEvent(event.id);

        const obj = asRecord(event.data?.object);
        if (!obj) {
            return {
                handled: false,
                duplicate: false,
                eventId: event.id,
                eventType: event.type,
                tenantId: null,
                previousPlan: null,
                newPlan: null,
            };
        }

        const tenantId = extractTenantId(obj);
        if (!tenantId) {
            return {
                handled: false,
                duplicate: false,
                eventId: event.id,
                eventType: event.type,
                tenantId: null,
                previousPlan: null,
                newPlan: null,
            };
        }

        const projectId = extractProjectId(obj);
        const previousPlan = this.quota.getQuota(tenantId).plan;

        if (event.type === "checkout.session.completed") {
            const targetPlan = resolvePlanFromObject(obj, this.priceToPlan);
            if (!targetPlan) {
                return {handled: false, duplicate: false, eventId: event.id, eventType: event.type, tenantId, previousPlan, newPlan: previousPlan};
            }
            this.quota.setTenantPlan(tenantId, targetPlan);
            await this.auditLog?.record({
                tenantId,
                projectId,
                actor: "stripe-webhook",
                action: "billing.plan_updated",
                targetId: tenantId,
                metadata: {stripeEventId: event.id, stripeEventType: event.type, previousPlan, newPlan: targetPlan},
            });
            return {handled: true, duplicate: false, eventId: event.id, eventType: event.type, tenantId, previousPlan, newPlan: targetPlan};
        }

        if (event.type === "customer.subscription.created" || event.type === "customer.subscription.updated") {
            const status = typeof obj.status === "string" ? obj.status : "active";
            let targetPlan: PlanTier | null = null;
            if (status === "canceled" || status === "unpaid" || status === "incomplete_expired") {
                targetPlan = "free";
            } else if (status === "active" || status === "trialing") {
                targetPlan = resolvePlanFromObject(obj, this.priceToPlan);
            }
            if (!targetPlan) {
                return {handled: false, duplicate: false, eventId: event.id, eventType: event.type, tenantId, previousPlan, newPlan: previousPlan};
            }
            this.quota.setTenantPlan(tenantId, targetPlan);
            await this.auditLog?.record({
                tenantId,
                projectId,
                actor: "stripe-webhook",
                action: "billing.plan_updated",
                targetId: tenantId,
                metadata: {stripeEventId: event.id, stripeEventType: event.type, status, previousPlan, newPlan: targetPlan},
            });
            return {handled: true, duplicate: false, eventId: event.id, eventType: event.type, tenantId, previousPlan, newPlan: targetPlan};
        }

        if (event.type === "customer.subscription.deleted") {
            const targetPlan: PlanTier = "free";
            this.quota.setTenantPlan(tenantId, targetPlan);
            await this.auditLog?.record({
                tenantId,
                projectId,
                actor: "stripe-webhook",
                action: "billing.plan_updated",
                targetId: tenantId,
                metadata: {stripeEventId: event.id, stripeEventType: event.type, previousPlan, newPlan: targetPlan},
            });
            return {handled: true, duplicate: false, eventId: event.id, eventType: event.type, tenantId, previousPlan, newPlan: targetPlan};
        }

        if (event.type === "invoice.payment_failed") {
            await this.auditLog?.record({
                tenantId,
                projectId,
                actor: "stripe-webhook",
                action: "billing.payment_failed",
                targetId: tenantId,
                metadata: {stripeEventId: event.id, invoiceId: typeof obj.id === "string" ? obj.id : null},
            });
            return {handled: true, duplicate: false, eventId: event.id, eventType: event.type, tenantId, previousPlan, newPlan: previousPlan};
        }

        return {
            handled: false,
            duplicate: false,
            eventId: event.id,
            eventType: event.type,
            tenantId,
            previousPlan,
            newPlan: previousPlan,
        };
    }

    private rememberEvent(eventId: string): void {
        this.processedEventIds.add(eventId);
        if (this.processedEventIds.size > this.maxProcessedEvents) {
            const oldest = this.processedEventIds.values().next().value;
            if (oldest !== undefined) {
                this.processedEventIds.delete(oldest);
            }
        }
    }
}
