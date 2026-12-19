const UTF8_ENCODER = new TextEncoder();

export type WebhookEventType =
    | "room.created"
    | "room.checkpointed"
    | "thread.created"
    | "comment.created"
    | "thread.resolved"
    | "proposal.created"
    | "proposal.accepted"
    | "proposal.rejected"
    | "agent.run.completed";

export interface WebhookEvent {
    id: string;
    type: WebhookEventType;
    tenantId: string;
    projectId: string;
    roomId: string;
    occurredAt: number;
    data: Record<string, unknown>;
}

export interface WebhookSubscription {
    id: string;
    tenantId: string;
    /** Optional project filter; when omitted, matches all projects of the tenant. */
    projectId?: string;
    url: string;
    /** Signing secret used for HMAC-SHA256 (`X-DocSync-Signature`). */
    secret: string;
    events: readonly WebhookEventType[];
    enabled?: boolean;
}

export type WebhookDeliveryStatus = "pending" | "delivered" | "dead_letter";

export interface WebhookDeliveryRecord {
    id: string;
    subscriptionId: string;
    event: WebhookEvent;
    url: string;
    attempts: number;
    status: WebhookDeliveryStatus;
    lastStatusCode: number | null;
    lastError: string | null;
    nextAttemptAt: number;
    deliveredAt: number | null;
}

export type WebhookFetchLike = (
    url: string,
    init: {method: string; headers: Record<string, string>; body: string; signal?: AbortSignal},
) => Promise<{ok: boolean; status: number}>;

export interface WebhookDispatcherOptions {
    subscriptions?: readonly WebhookSubscription[];
    /** Custom fetch implementation (defaults to `globalThis.fetch`). */
    fetchImpl?: WebhookFetchLike;
    /** Per-attempt HTTP timeout in milliseconds (default: 5_000). */
    timeoutMs?: number;
    /** Exponential backoff delays between retries in ms (default: 10s, 1m, 5m, 30m, 2h). */
    backoffMs?: readonly number[];
    /** Optional deterministic clock returning Unix milliseconds. */
    now?: () => number;
    /** Optional persistence callback invoked whenever a delivery record is enqueued or updated. */
    onDeliveryUpdate?: (record: WebhookDeliveryRecord) => void | Promise<void>;
}

const DEFAULT_BACKOFF_MS: readonly number[] = Object.freeze([
    10_000,
    60_000,
    300_000,
    1_800_000,
    7_200_000,
]);

function bytesToHex(bytes: Uint8Array): string {
    let hex = "";
    for (let i = 0; i < bytes.length; i += 1) {
        hex += bytes[i].toString(16).padStart(2, "0");
    }
    return hex;
}

function constantTimeEqual(a: string, b: string): boolean {
    const maxLen = Math.max(a.length, b.length);
    let diff = a.length ^ b.length;
    for (let i = 0; i < maxLen; i += 1) {
        diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
    }
    return diff === 0;
}

async function computeHmacHex(secret: string, message: string): Promise<string> {
    if (!secret) throw new Error("Webhook signing secret must be non-empty");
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
 * Sign a raw webhook JSON payload using Web Crypto HMAC-SHA256.
 * Returns the `X-DocSync-Signature` header value (`t=<unixSec>,v1=<hex>`).
 */
export async function signWebhookPayload(
    rawBody: string,
    secret: string,
    timestampSec: number = Math.floor(Date.now() / 1000),
): Promise<{timestampSec: number; signature: string}> {
    const mac = await computeHmacHex(secret, `${timestampSec}.${rawBody}`);
    return {
        timestampSec,
        signature: `t=${timestampSec},v1=${mac}`,
    };
}

/**
 * Verify an inbound `X-DocSync-Signature` header with constant-time comparison
 * and replay-window enforcement (default: ±300 seconds).
 */
export async function verifyWebhookSignature(
    rawBody: string,
    signatureHeader: string,
    secret: string,
    options: {toleranceSec?: number; nowSec?: () => number} = {},
): Promise<boolean> {
    if (typeof signatureHeader !== "string" || !signatureHeader) return false;
    let timestamp: number | null = null;
    let v1: string | null = null;
    for (const part of signatureHeader.split(",")) {
        const [k, v] = part.split("=", 2).map(s => s.trim());
        if (k === "t" && v) {
            const parsed = Number(v);
            if (Number.isSafeInteger(parsed) && parsed > 0) timestamp = parsed;
        } else if (k === "v1" && v) {
            v1 = v;
        }
    }
    if (timestamp === null || !v1) return false;

    const toleranceSec = options.toleranceSec ?? 300;
    const nowSec = options.nowSec ? options.nowSec() : Math.floor(Date.now() / 1000);
    if (Math.abs(nowSec - timestamp) > toleranceSec) return false;

    const expected = await computeHmacHex(secret, `${timestamp}.${rawBody}`);
    return constantTimeEqual(v1, expected);
}

/**
 * Outbox-style asynchronous Webhook dispatcher with HMAC-SHA256 signing,
 * exponential backoff retries, and dead-letter isolation.
 */
export class WebhookDispatcher {
    private readonly subscriptions = new Map<string, WebhookSubscription>();
    private readonly deliveries = new Map<string, {record: WebhookDeliveryRecord; secret: string}>();
    private readonly fetchImpl: WebhookFetchLike;
    private readonly timeoutMs: number;
    private readonly backoffMs: readonly number[];
    private readonly now: () => number;
    private onDeliveryUpdate?: (record: WebhookDeliveryRecord) => void | Promise<void>;
    private seq = 0;

    constructor(options: WebhookDispatcherOptions = {}) {
        this.fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init));
        this.timeoutMs = options.timeoutMs ?? 5_000;
        this.backoffMs = options.backoffMs ?? DEFAULT_BACKOFF_MS;
        this.now = options.now ?? Date.now;
        this.onDeliveryUpdate = options.onDeliveryUpdate;
        for (const sub of options.subscriptions ?? []) {
            this.addSubscription(sub);
        }
    }

    /** Attach or replace the durable outbox persistence observer for delivery updates. */
    setDeliveryObserver(observer: ((record: WebhookDeliveryRecord) => void | Promise<void>) | undefined): void {
        this.onDeliveryUpdate = observer;
    }

    /** Restore persisted delivery records from a durable outbox on server boot. */
    restoreDeliveries(records: readonly WebhookDeliveryRecord[]): void {
        for (const item of records) {
            const sub = this.subscriptions.get(item.subscriptionId);
            const secret = sub?.secret ?? "";
            this.deliveries.set(item.id, {record: structuredClone(item), secret});
            const match = /^whd_(\d+)$/.exec(item.id);
            if (match) {
                const parsed = Number(match[1]);
                if (Number.isSafeInteger(parsed) && parsed > this.seq) {
                    this.seq = parsed;
                }
            }
        }
    }

    addSubscription(sub: WebhookSubscription): void {
        if (!sub.id || !sub.tenantId || !sub.url || !sub.secret) {
            throw new Error("WebhookSubscription requires id, tenantId, url, and secret");
        }
        this.subscriptions.set(sub.id, {...sub, events: [...sub.events]});
    }

    removeSubscription(id: string): boolean {
        return this.subscriptions.delete(id);
    }

    /** List registered webhook subscriptions, optionally filtered by tenant. */
    listSubscriptions(tenantId?: string): WebhookSubscription[] {
        const out: WebhookSubscription[] = [];
        for (const sub of this.subscriptions.values()) {
            if (tenantId && sub.tenantId !== tenantId) continue;
            out.push({...sub, events: [...sub.events]});
        }
        return out;
    }

    /** Enqueue delivery records for all enabled subscriptions matching the event. */
    enqueue(event: WebhookEvent): WebhookDeliveryRecord[] {
        const queued: WebhookDeliveryRecord[] = [];
        const ts = this.now();
        for (const sub of this.subscriptions.values()) {
            if (sub.enabled === false) continue;
            if (sub.tenantId !== event.tenantId) continue;
            if (sub.projectId && sub.projectId !== event.projectId) continue;
            if (!sub.events.includes(event.type)) continue;

            const record: WebhookDeliveryRecord = {
                id: `whd_${++this.seq}`,
                subscriptionId: sub.id,
                event: structuredClone(event),
                url: sub.url,
                attempts: 0,
                status: "pending",
                lastStatusCode: null,
                lastError: null,
                nextAttemptAt: ts,
                deliveredAt: null,
            };
            this.deliveries.set(record.id, {record, secret: sub.secret});
            const snapshot = structuredClone(record);
            queued.push(snapshot);
            if (this.onDeliveryUpdate) {
                void Promise.resolve(this.onDeliveryUpdate(structuredClone(snapshot))).catch(() => undefined);
            }
        }
        return queued;
    }

    /** Attempt delivery for all pending records whose `nextAttemptAt <= nowMs`. */
    async deliverDue(nowMs: number = this.now()): Promise<WebhookDeliveryRecord[]> {
        const results: WebhookDeliveryRecord[] = [];
        for (const entry of this.deliveries.values()) {
            const {record} = entry;
            const secret = entry.secret || this.subscriptions.get(record.subscriptionId)?.secret || "";
            if (record.status !== "pending" || record.nextAttemptAt > nowMs) continue;

            record.attempts += 1;
            try {
                if (!secret) {
                    throw new Error("Webhook signing secret unavailable for subscription");
                }
                const rawBody = JSON.stringify(record.event);
                const timestampSec = Math.floor(nowMs / 1000);
                const {signature} = await signWebhookPayload(rawBody, secret, timestampSec);
                const signal = typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
                    ? AbortSignal.timeout(this.timeoutMs)
                    : undefined;
                const response = await this.fetchImpl(record.url, {
                    method: "POST",
                    headers: {
                        "content-type": "application/json; charset=utf-8",
                        "x-doc-sync-event": record.event.type,
                        "x-doc-sync-delivery": record.id,
                        "x-doc-sync-timestamp": String(timestampSec),
                        "x-doc-sync-signature": signature,
                    },
                    body: rawBody,
                    signal,
                });
                record.lastStatusCode = response.status;
                if (response.ok) {
                    record.status = "delivered";
                    record.lastError = null;
                    record.deliveredAt = nowMs;
                } else {
                    this.scheduleRetryOrDeadLetter(record, nowMs, `HTTP ${response.status}`);
                }
            } catch (error) {
                record.lastStatusCode = null;
                this.scheduleRetryOrDeadLetter(record, nowMs, error instanceof Error ? error.message : String(error));
            }
            const snapshot = structuredClone(record);
            if (this.onDeliveryUpdate) {
                await Promise.resolve(this.onDeliveryUpdate(structuredClone(snapshot))).catch(() => undefined);
            }
            results.push(snapshot);
        }
        return results;
    }

    /** Inspect queued, delivered, or dead-letter delivery records. */
    listDeliveries(filter?: {status?: WebhookDeliveryStatus; tenantId?: string}): WebhookDeliveryRecord[] {
        const out: WebhookDeliveryRecord[] = [];
        for (const {record} of this.deliveries.values()) {
            if (filter?.status && record.status !== filter.status) continue;
            if (filter?.tenantId && record.event.tenantId !== filter.tenantId) continue;
            out.push(structuredClone(record));
        }
        return out;
    }

    /** Manually retry a pending or dead-letter delivery immediately. */
    async retryDelivery(deliveryId: string, nowMs: number = this.now()): Promise<WebhookDeliveryRecord | null> {
        const entry = this.deliveries.get(deliveryId);
        if (!entry) return null;
        if (entry.record.status === "delivered") {
            return structuredClone(entry.record);
        }
        entry.record.status = "pending";
        entry.record.nextAttemptAt = nowMs;
        await this.deliverDue(nowMs);
        return structuredClone(entry.record);
    }

    private scheduleRetryOrDeadLetter(record: WebhookDeliveryRecord, nowMs: number, errorMessage: string): void {
        record.lastError = errorMessage;
        const retryIndex = record.attempts - 1;
        if (retryIndex >= this.backoffMs.length) {
            record.status = "dead_letter";
            return;
        }
        record.nextAttemptAt = nowMs + this.backoffMs[retryIndex];
    }
}
