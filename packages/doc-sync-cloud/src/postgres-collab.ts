import {GuardError} from "@barocss/doc-sync/server";
import type {SqlExecutor} from "@barocss/doc-sync/server";
import {extractMentions} from "./threads.ts";
import type {
    AddCommentInput,
    AnchorRange,
    CommentRecord,
    CreateThreadInput,
    ListThreadsOptions,
    ThreadRecord,
    ThreadStatus,
    ThreadStore,
} from "./threads.ts";
import type {
    WebhookDeliveryRecord,
    WebhookDeliveryStatus,
    WebhookEvent,
    WebhookEventType,
    WebhookSubscription,
} from "./webhooks.ts";

function sanitizeIdentifier(name: string, label: string): string {
    if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name)) {
        throw new Error(`Invalid SQL ${label}: "${name}"`);
    }
    return name;
}

export interface PostgresCollabSchemaOptions {
    threadsTable?: string;
    commentsTable?: string;
    webhookSubsTable?: string;
    webhookDeliveriesTable?: string;
}

export function buildPostgresCollabSchemaSql(options: PostgresCollabSchemaOptions = {}): string {
    const threads = sanitizeIdentifier(options.threadsTable ?? "doc_sync_threads", "threadsTable");
    const comments = sanitizeIdentifier(options.commentsTable ?? "doc_sync_thread_comments", "commentsTable");
    const subs = sanitizeIdentifier(options.webhookSubsTable ?? "doc_sync_webhook_subscriptions", "webhookSubsTable");
    const deliveries = sanitizeIdentifier(options.webhookDeliveriesTable ?? "doc_sync_webhook_deliveries", "webhookDeliveriesTable");

    return `
CREATE TABLE IF NOT EXISTS ${threads} (
    id TEXT PRIMARY KEY,
    room_id TEXT NOT NULL,
    anchor_json JSONB,
    status TEXT NOT NULL DEFAULT 'open',
    created_by TEXT NOT NULL,
    created_at BIGINT NOT NULL,
    resolved_at BIGINT,
    resolved_by TEXT
);
CREATE INDEX IF NOT EXISTS ${threads}_room_idx ON ${threads} (room_id, created_at);

CREATE TABLE IF NOT EXISTS ${comments} (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL REFERENCES ${threads}(id) ON DELETE CASCADE,
    room_id TEXT NOT NULL,
    actor TEXT NOT NULL,
    body TEXT NOT NULL,
    mentions_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    reactions_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at BIGINT NOT NULL,
    edited_at BIGINT,
    deleted_at BIGINT
);
CREATE INDEX IF NOT EXISTS ${comments}_thread_idx ON ${comments} (thread_id, created_at);

CREATE TABLE IF NOT EXISTS ${subs} (
    id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL,
    project_id TEXT,
    url TEXT NOT NULL,
    secret TEXT NOT NULL,
    events_json JSONB NOT NULL,
    enabled BOOLEAN NOT NULL DEFAULT TRUE
);
CREATE INDEX IF NOT EXISTS ${subs}_tenant_idx ON ${subs} (tenant_id);

CREATE TABLE IF NOT EXISTS ${deliveries} (
    id TEXT PRIMARY KEY,
    subscription_id TEXT NOT NULL,
    tenant_id TEXT NOT NULL,
    event_json JSONB NOT NULL,
    url TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'pending',
    last_status_code INTEGER,
    last_error TEXT,
    next_attempt_at BIGINT NOT NULL,
    delivered_at BIGINT
);
CREATE INDEX IF NOT EXISTS ${deliveries}_status_idx ON ${deliveries} (status, next_attempt_at);
`.trim();
}

export const POSTGRES_COLLAB_SCHEMA_SQL = buildPostgresCollabSchemaSql();

interface ThreadRow {
    id: string;
    room_id: string;
    anchor_json: AnchorRange | string | null;
    status: ThreadStatus;
    created_by: string;
    created_at: number | string;
    resolved_at: number | string | null;
    resolved_by: string | null;
}

interface CommentRow {
    id: string;
    thread_id: string;
    room_id: string;
    actor: string;
    body: string;
    mentions_json: string[] | string;
    reactions_json: Record<string, string[]> | string;
    created_at: number | string;
    edited_at: number | string | null;
    deleted_at: number | string | null;
}

function parseJsonColumn<T>(value: T | string): T {
    return typeof value === "string" ? (JSON.parse(value) as T) : value;
}

function toCommentRecord(row: CommentRow): CommentRecord {
    return {
        id: row.id,
        threadId: row.thread_id,
        actor: row.actor,
        body: row.body,
        mentions: parseJsonColumn<string[]>(row.mentions_json),
        reactions: parseJsonColumn<Record<string, string[]>>(row.reactions_json),
        createdAt: Number(row.created_at),
        editedAt: row.edited_at === null ? null : Number(row.edited_at),
        deletedAt: row.deleted_at === null ? null : Number(row.deleted_at),
    };
}

function toThreadRecord(row: ThreadRow, comments: CommentRecord[]): ThreadRecord {
    return {
        id: row.id,
        roomId: row.room_id,
        anchor: row.anchor_json === null ? null : parseJsonColumn<AnchorRange>(row.anchor_json),
        status: row.status,
        createdBy: row.created_by,
        createdAt: Number(row.created_at),
        resolvedAt: row.resolved_at === null ? null : Number(row.resolved_at),
        resolvedBy: row.resolved_by,
        comments,
    };
}

export interface PostgresThreadStoreOptions {
    sql: SqlExecutor;
    threadsTable?: string;
    commentsTable?: string;
    now?: () => number;
    generateId?: () => string;
}

/**
 * Zero-dependency PostgreSQL implementation of `ThreadStore` backed by any `SqlExecutor`.
 */
export class PostgresThreadStore implements ThreadStore {
    private readonly sql: SqlExecutor;
    private readonly threadsTable: string;
    private readonly commentsTable: string;
    private readonly now: () => number;
    private readonly generateId: () => string;
    private seq = 0;

    constructor(options: PostgresThreadStoreOptions) {
        this.sql = options.sql;
        this.threadsTable = sanitizeIdentifier(options.threadsTable ?? "doc_sync_threads", "threadsTable");
        this.commentsTable = sanitizeIdentifier(options.commentsTable ?? "doc_sync_thread_comments", "commentsTable");
        this.now = options.now ?? Date.now;
        this.generateId = options.generateId ?? (() => `pgth_${++this.seq}_${Math.random().toString(36).slice(2, 8)}`);
    }

    async ensureSchema(): Promise<void> {
        const ddl = buildPostgresCollabSchemaSql({
            threadsTable: this.threadsTable,
            commentsTable: this.commentsTable,
        });
        await this.sql.query(ddl);
    }

    async createThread(input: CreateThreadInput): Promise<ThreadRecord> {
        if (!input.roomId) throw new GuardError(400, "invalid_room", "roomId must be non-empty");
        if (!input.actor) throw new GuardError(400, "invalid_actor", "actor must be non-empty");
        if (typeof input.body !== "string" || !input.body.trim()) {
            throw new GuardError(400, "invalid_body", "Comment body must be non-empty");
        }
        const anchor = input.anchor ? {anchor: input.anchor.anchor, focus: input.anchor.focus} : null;
        if (anchor && (!anchor.anchor || !anchor.focus)) {
            throw new GuardError(400, "invalid_anchor", "AnchorRange requires non-empty anchor and focus");
        }

        const ts = this.now();
        const threadId = this.generateId();
        const commentId = this.generateId();
        const mentions = input.mentions ? [...new Set(input.mentions)] : extractMentions(input.body);

        const run = async (exec: SqlExecutor) => {
            await exec.query(
                `INSERT INTO ${this.threadsTable} (id, room_id, anchor_json, status, created_by, created_at, resolved_at, resolved_by)
                 VALUES ($1, $2, $3, 'open', $4, $5, NULL, NULL)`,
                [threadId, input.roomId, anchor ? JSON.stringify(anchor) : null, input.actor, ts],
            );
            await exec.query(
                `INSERT INTO ${this.commentsTable} (id, thread_id, room_id, actor, body, mentions_json, reactions_json, created_at, edited_at, deleted_at)
                 VALUES ($1, $2, $3, $4, $5, $6, '{}', $7, NULL, NULL)`,
                [commentId, threadId, input.roomId, input.actor, input.body, JSON.stringify(mentions), ts],
            );
        };

        if (this.sql.transaction) {
            await this.sql.transaction(run);
        } else {
            await run(this.sql);
        }

        return {
            id: threadId,
            roomId: input.roomId,
            anchor,
            status: "open",
            createdBy: input.actor,
            createdAt: ts,
            resolvedAt: null,
            resolvedBy: null,
            comments: [
                {
                    id: commentId,
                    threadId,
                    actor: input.actor,
                    body: input.body,
                    mentions,
                    reactions: {},
                    createdAt: ts,
                    editedAt: null,
                    deletedAt: null,
                },
            ],
        };
    }

    async getThread(roomId: string, threadId: string): Promise<ThreadRecord | null> {
        const res = await this.sql.query<ThreadRow>(
            `SELECT * FROM ${this.threadsTable} WHERE room_id = $1 AND id = $2`,
            [roomId, threadId],
        );
        if (res.rows.length === 0) return null;
        const commentsRes = await this.sql.query<CommentRow>(
            `SELECT * FROM ${this.commentsTable} WHERE room_id = $1 AND thread_id = $2 ORDER BY created_at ASC`,
            [roomId, threadId],
        );
        return toThreadRecord(res.rows[0], commentsRes.rows.map(toCommentRecord));
    }

    async listThreads(roomId: string, options: ListThreadsOptions = {}): Promise<ThreadRecord[]> {
        const threadsRes = options.status
            ? await this.sql.query<ThreadRow>(
                `SELECT * FROM ${this.threadsTable} WHERE room_id = $1 AND status = $2 ORDER BY created_at ASC`,
                [roomId, options.status],
            )
            : await this.sql.query<ThreadRow>(
                `SELECT * FROM ${this.threadsTable} WHERE room_id = $1 ORDER BY created_at ASC`,
                [roomId],
            );
        if (threadsRes.rows.length === 0) return [];

        const commentsRes = await this.sql.query<CommentRow>(
            `SELECT * FROM ${this.commentsTable} WHERE room_id = $1 ORDER BY created_at ASC`,
            [roomId],
        );
        const byThread = new Map<string, CommentRecord[]>();
        for (const row of commentsRes.rows) {
            const list = byThread.get(row.thread_id) ?? [];
            list.push(toCommentRecord(row));
            byThread.set(row.thread_id, list);
        }
        return threadsRes.rows.map(row => toThreadRecord(row, byThread.get(row.id) ?? []));
    }

    async addComment(input: AddCommentInput): Promise<CommentRecord> {
        const existing = await this.getThread(input.roomId, input.threadId);
        if (!existing) {
            throw new GuardError(400, "thread_not_found", `Thread "${input.threadId}" not found in room "${input.roomId}"`);
        }
        if (!input.actor) throw new GuardError(400, "invalid_actor", "actor must be non-empty");
        if (typeof input.body !== "string" || !input.body.trim()) {
            throw new GuardError(400, "invalid_body", "Comment body must be non-empty");
        }
        const ts = this.now();
        const id = this.generateId();
        const mentions = input.mentions ? [...new Set(input.mentions)] : extractMentions(input.body);
        await this.sql.query(
            `INSERT INTO ${this.commentsTable} (id, thread_id, room_id, actor, body, mentions_json, reactions_json, created_at, edited_at, deleted_at)
             VALUES ($1, $2, $3, $4, $5, $6, '{}', $7, NULL, NULL)`,
            [id, input.threadId, input.roomId, input.actor, input.body, JSON.stringify(mentions), ts],
        );
        return {
            id,
            threadId: input.threadId,
            actor: input.actor,
            body: input.body,
            mentions,
            reactions: {},
            createdAt: ts,
            editedAt: null,
            deletedAt: null,
        };
    }

    async editComment(
        roomId: string,
        threadId: string,
        commentId: string,
        actor: string,
        body: string,
    ): Promise<CommentRecord> {
        const comment = await this.requireComment(roomId, threadId, commentId);
        if (comment.actor !== actor) {
            throw new GuardError(403, "forbidden", "Only the comment author can edit this comment");
        }
        if (comment.deletedAt !== null) {
            throw new GuardError(400, "comment_deleted", "Cannot edit a deleted comment");
        }
        if (typeof body !== "string" || !body.trim()) {
            throw new GuardError(400, "invalid_body", "Comment body must be non-empty");
        }
        const mentions = extractMentions(body);
        const editedAt = this.now();
        await this.sql.query(
            `UPDATE ${this.commentsTable} SET body = $1, mentions_json = $2, edited_at = $3
             WHERE room_id = $4 AND thread_id = $5 AND id = $6`,
            [body, JSON.stringify(mentions), editedAt, roomId, threadId, commentId],
        );
        return {...comment, body, mentions, editedAt};
    }

    async deleteComment(roomId: string, threadId: string, commentId: string, actor: string): Promise<CommentRecord> {
        const comment = await this.requireComment(roomId, threadId, commentId);
        if (comment.actor !== actor) {
            throw new GuardError(403, "forbidden", "Only the comment author can delete this comment");
        }
        const deletedAt = comment.deletedAt ?? this.now();
        await this.sql.query(
            `UPDATE ${this.commentsTable} SET body = '', mentions_json = '[]', deleted_at = $1
             WHERE room_id = $2 AND thread_id = $3 AND id = $4`,
            [deletedAt, roomId, threadId, commentId],
        );
        return {...comment, body: "", mentions: [], deletedAt};
    }

    async toggleReaction(
        roomId: string,
        threadId: string,
        commentId: string,
        actor: string,
        emoji: string,
    ): Promise<CommentRecord> {
        const comment = await this.requireComment(roomId, threadId, commentId);
        if (!actor) throw new GuardError(400, "invalid_actor", "actor must be non-empty");
        if (!emoji || emoji.length > 32) throw new GuardError(400, "invalid_emoji", "emoji must be 1..32 chars");

        const reactions = structuredClone(comment.reactions);
        const list = reactions[emoji] ?? [];
        const idx = list.indexOf(actor);
        if (idx >= 0) {
            list.splice(idx, 1);
            if (list.length === 0) delete reactions[emoji];
            else reactions[emoji] = list;
        } else {
            reactions[emoji] = [...list, actor];
        }

        await this.sql.query(
            `UPDATE ${this.commentsTable} SET reactions_json = $1
             WHERE room_id = $2 AND thread_id = $3 AND id = $4`,
            [JSON.stringify(reactions), roomId, threadId, commentId],
        );
        return {...comment, reactions};
    }

    async setThreadStatus(roomId: string, threadId: string, actor: string, status: ThreadStatus): Promise<ThreadRecord> {
        const existing = await this.getThread(roomId, threadId);
        if (!existing) {
            throw new GuardError(400, "thread_not_found", `Thread "${threadId}" not found in room "${roomId}"`);
        }
        if (!actor) throw new GuardError(400, "invalid_actor", "actor must be non-empty");
        const resolvedAt = status === "resolved" ? this.now() : null;
        const resolvedBy = status === "resolved" ? actor : null;
        await this.sql.query(
            `UPDATE ${this.threadsTable} SET status = $1, resolved_at = $2, resolved_by = $3
             WHERE room_id = $4 AND id = $5`,
            [status, resolvedAt, resolvedBy, roomId, threadId],
        );
        return {...existing, status, resolvedAt, resolvedBy};
    }

    private async requireComment(roomId: string, threadId: string, commentId: string): Promise<CommentRecord> {
        const res = await this.sql.query<CommentRow>(
            `SELECT * FROM ${this.commentsTable} WHERE room_id = $1 AND thread_id = $2 AND id = $3`,
            [roomId, threadId, commentId],
        );
        if (res.rows.length === 0) {
            throw new GuardError(400, "comment_not_found", `Comment "${commentId}" not found in thread "${threadId}"`);
        }
        return toCommentRecord(res.rows[0]);
    }
}

interface SubRow {
    id: string;
    tenant_id: string;
    project_id: string | null;
    url: string;
    secret: string;
    events_json: WebhookEventType[] | string;
    enabled: boolean;
}

interface DeliveryRow {
    id: string;
    subscription_id: string;
    tenant_id: string;
    event_json: WebhookEvent | string;
    url: string;
    attempts: number;
    status: WebhookDeliveryStatus;
    last_status_code: number | null;
    last_error: string | null;
    next_attempt_at: number | string;
    delivered_at: number | string | null;
}

export interface PostgresWebhookOutboxOptions {
    sql: SqlExecutor;
    webhookSubsTable?: string;
    webhookDeliveriesTable?: string;
}

/**
 * Durable PostgreSQL persistence layer for webhook subscriptions and outbox deliveries.
 */
export class PostgresWebhookOutbox {
    private readonly sql: SqlExecutor;
    private readonly subsTable: string;
    private readonly deliveriesTable: string;

    constructor(options: PostgresWebhookOutboxOptions) {
        this.sql = options.sql;
        this.subsTable = sanitizeIdentifier(options.webhookSubsTable ?? "doc_sync_webhook_subscriptions", "webhookSubsTable");
        this.deliveriesTable = sanitizeIdentifier(options.webhookDeliveriesTable ?? "doc_sync_webhook_deliveries", "webhookDeliveriesTable");
    }

    async ensureSchema(): Promise<void> {
        const ddl = buildPostgresCollabSchemaSql({
            webhookSubsTable: this.subsTable,
            webhookDeliveriesTable: this.deliveriesTable,
        });
        await this.sql.query(ddl);
    }

    async saveSubscription(sub: WebhookSubscription): Promise<void> {
        await this.sql.query(
            `INSERT INTO ${this.subsTable} (id, tenant_id, project_id, url, secret, events_json, enabled)
             VALUES ($1, $2, $3, $4, $5, $6, $7)
             ON CONFLICT (id) DO UPDATE SET
               url = EXCLUDED.url,
               secret = EXCLUDED.secret,
               events_json = EXCLUDED.events_json,
               enabled = EXCLUDED.enabled`,
            [sub.id, sub.tenantId, sub.projectId ?? null, sub.url, sub.secret, JSON.stringify(sub.events), sub.enabled ?? true],
        );
    }

    async deleteSubscription(id: string): Promise<boolean> {
        const existing = await this.sql.query<{id: string}>(
            `SELECT id FROM ${this.subsTable} WHERE id = $1`,
            [id],
        );
        if (existing.rows.length === 0) return false;
        await this.sql.query(`DELETE FROM ${this.subsTable} WHERE id = $1`, [id]);
        return true;
    }

    async listSubscriptions(tenantId?: string): Promise<WebhookSubscription[]> {
        const res = tenantId
            ? await this.sql.query<SubRow>(`SELECT * FROM ${this.subsTable} WHERE tenant_id = $1`, [tenantId])
            : await this.sql.query<SubRow>(`SELECT * FROM ${this.subsTable}`);
        return res.rows.map(r => ({
            id: r.id,
            tenantId: r.tenant_id,
            ...(r.project_id ? {projectId: r.project_id} : {}),
            url: r.url,
            secret: r.secret,
            events: parseJsonColumn<WebhookEventType[]>(r.events_json),
            enabled: Boolean(r.enabled),
        }));
    }

    async saveDelivery(record: WebhookDeliveryRecord): Promise<void> {
        await this.sql.query(
            `INSERT INTO ${this.deliveriesTable}
               (id, subscription_id, tenant_id, event_json, url, attempts, status, last_status_code, last_error, next_attempt_at, delivered_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
             ON CONFLICT (id) DO UPDATE SET
               attempts = EXCLUDED.attempts,
               status = EXCLUDED.status,
               last_status_code = EXCLUDED.last_status_code,
               last_error = EXCLUDED.last_error,
               next_attempt_at = EXCLUDED.next_attempt_at,
               delivered_at = EXCLUDED.delivered_at`,
            [
                record.id,
                record.subscriptionId,
                record.event.tenantId,
                JSON.stringify(record.event),
                record.url,
                record.attempts,
                record.status,
                record.lastStatusCode,
                record.lastError,
                record.nextAttemptAt,
                record.deliveredAt,
            ],
        );
    }

    async listDeliveries(filter?: {status?: WebhookDeliveryStatus; tenantId?: string}): Promise<WebhookDeliveryRecord[]> {
        const clauses: string[] = [];
        const params: unknown[] = [];
        if (filter?.status) {
            params.push(filter.status);
            clauses.push(`status = $${params.length}`);
        }
        if (filter?.tenantId) {
            params.push(filter.tenantId);
            clauses.push(`tenant_id = $${params.length}`);
        }
        const where = clauses.length ? ` WHERE ${clauses.join(" AND ")}` : "";
        const res = await this.sql.query<DeliveryRow>(`SELECT * FROM ${this.deliveriesTable}${where}`, params);
        return res.rows.map(r => ({
            id: r.id,
            subscriptionId: r.subscription_id,
            event: parseJsonColumn<WebhookEvent>(r.event_json),
            url: r.url,
            attempts: Number(r.attempts),
            status: r.status,
            lastStatusCode: r.last_status_code === null ? null : Number(r.last_status_code),
            lastError: r.last_error,
            nextAttemptAt: Number(r.next_attempt_at),
            deliveredAt: r.delivered_at === null ? null : Number(r.delivered_at),
        }));
    }
}
