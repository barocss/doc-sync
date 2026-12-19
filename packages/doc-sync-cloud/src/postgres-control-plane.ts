import type {
    ApiKeyRecord,
    ApiKeyStore,
    AuditLogEntry,
    AuditLogFilter,
    AuditLogStore,
    CreateApiKeyInput,
    IssuedApiKey,
    RecordAuditInput,
    SeedApiKeyInput,
} from "./control-plane.ts";
import {
    constantTimeEqual,
    generateRawApiKey,
    keyPrefix,
    sha256Hex,
} from "./control-plane.ts";
import type {SqlExecutor} from "@barocss/doc-sync/server";

function sanitizeIdentifier(name: string, label: string): string {
    if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name)) {
        throw new Error(`Invalid SQL ${label}: "${name}"`);
    }
    return name;
}

export interface PostgresControlPlaneSchemaOptions {
    apiKeysTable?: string;
    auditLogsTable?: string;
}

export function buildPostgresControlPlaneSchemaSql(options: PostgresControlPlaneSchemaOptions = {}): string {
    const apiKeys = sanitizeIdentifier(options.apiKeysTable ?? "doc_sync_api_keys", "apiKeysTable");
    const auditLogs = sanitizeIdentifier(options.auditLogsTable ?? "doc_sync_audit_logs", "auditLogsTable");

    return `
CREATE TABLE IF NOT EXISTS ${apiKeys} (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    prefix TEXT NOT NULL,
    key_hash TEXT NOT NULL UNIQUE,
    tenant_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    admin BOOLEAN NOT NULL DEFAULT FALSE,
    created_at BIGINT NOT NULL,
    revoked_at BIGINT,
    last_used_at BIGINT
);
CREATE INDEX IF NOT EXISTS ${apiKeys}_tenant_idx ON ${apiKeys} (tenant_id, created_at DESC);

CREATE TABLE IF NOT EXISTS ${auditLogs} (
    id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    actor TEXT NOT NULL,
    action TEXT NOT NULL,
    target_id TEXT,
    metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    occurred_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS ${auditLogs}_tenant_idx ON ${auditLogs} (tenant_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS ${auditLogs}_action_idx ON ${auditLogs} (action, occurred_at DESC);
`.trim();
}

export const POSTGRES_CONTROL_PLANE_SCHEMA_SQL = buildPostgresControlPlaneSchemaSql();

interface ApiKeyRow {
    id: string;
    name: string;
    prefix: string;
    key_hash: string;
    tenant_id: string;
    project_id: string;
    admin: boolean;
    created_at: number | string;
    revoked_at: number | string | null;
    last_used_at: number | string | null;
}

interface AuditLogRow {
    id: string;
    tenant_id: string;
    project_id: string;
    actor: string;
    action: string;
    target_id: string | null;
    metadata_json: Record<string, unknown> | string;
    occurred_at: number | string;
}

function toApiKeyRecord(row: ApiKeyRow): ApiKeyRecord {
    return {
        id: row.id,
        name: row.name,
        prefix: row.prefix,
        tenantId: row.tenant_id,
        projectId: row.project_id,
        admin: Boolean(row.admin),
        createdAt: Number(row.created_at),
        revokedAt: row.revoked_at === null ? null : Number(row.revoked_at),
        lastUsedAt: row.last_used_at === null ? null : Number(row.last_used_at),
    };
}

function toAuditLogEntry(row: AuditLogRow): AuditLogEntry {
    const metadata = typeof row.metadata_json === "string"
        ? (JSON.parse(row.metadata_json) as Record<string, unknown>)
        : row.metadata_json;
    return {
        id: row.id,
        tenantId: row.tenant_id,
        projectId: row.project_id,
        actor: row.actor,
        action: row.action,
        targetId: row.target_id,
        metadata: structuredClone(metadata ?? {}),
        occurredAt: Number(row.occurred_at),
    };
}

export interface PostgresApiKeyStoreOptions {
    sql: SqlExecutor;
    apiKeysTable?: string;
    now?: () => number;
    generateId?: () => string;
}

/**
 * Zero-dependency PostgreSQL implementation of `ApiKeyStore` backed by any `SqlExecutor`.
 * Stores only SHA-256 key hashes — raw secrets are never persisted.
 */
export class PostgresApiKeyStore implements ApiKeyStore {
    private readonly sql: SqlExecutor;
    private readonly table: string;
    private readonly now: () => number;
    private readonly generateId: () => string;
    private seq = 0;

    constructor(options: PostgresApiKeyStoreOptions) {
        this.sql = options.sql;
        this.table = sanitizeIdentifier(options.apiKeysTable ?? "doc_sync_api_keys", "apiKeysTable");
        this.now = options.now ?? Date.now;
        this.generateId = options.generateId ?? (() => `pgkey_${++this.seq}_${Math.random().toString(36).slice(2, 8)}`);
    }

    async ensureSchema(): Promise<void> {
        await this.sql.query(buildPostgresControlPlaneSchemaSql({apiKeysTable: this.table}));
    }

    async hasKeys(): Promise<boolean> {
        const res = await this.sql.query<{exists_flag?: number}>(`SELECT 1 AS exists_flag FROM ${this.table} LIMIT 1`);
        return res.rows.length > 0;
    }

    async seedKey(input: SeedApiKeyInput): Promise<ApiKeyRecord> {
        const hash = await sha256Hex(input.key);
        const existing = await this.sql.query<ApiKeyRow>(
            `SELECT * FROM ${this.table} WHERE key_hash = $1`,
            [hash],
        );
        if (existing.rows.length > 0) {
            return toApiKeyRecord(existing.rows[0]);
        }

        const id = input.id ?? this.generateId();
        const name = input.name ?? `${input.tenantId}-${input.projectId}`;
        const prefix = keyPrefix(input.key);
        const admin = Boolean(input.admin);
        const createdAt = this.now();

        await this.sql.query(
            `INSERT INTO ${this.table} (id, name, prefix, key_hash, tenant_id, project_id, admin, created_at, revoked_at, last_used_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NULL, NULL)
             ON CONFLICT (key_hash) DO NOTHING`,
            [id, name, prefix, hash, input.tenantId, input.projectId, admin, createdAt],
        );

        const inserted = await this.sql.query<ApiKeyRow>(
            `SELECT * FROM ${this.table} WHERE key_hash = $1`,
            [hash],
        );
        if (inserted.rows.length > 0) {
            return toApiKeyRecord(inserted.rows[0]);
        }
        return {
            id,
            name,
            prefix,
            tenantId: input.tenantId,
            projectId: input.projectId,
            admin,
            createdAt,
            revokedAt: null,
            lastUsedAt: null,
        };
    }

    async createKey(input: CreateApiKeyInput): Promise<IssuedApiKey> {
        const name = input.name.trim() || "default-key";
        const admin = Boolean(input.admin);
        const rawKey = generateRawApiKey(admin);
        const hash = await sha256Hex(rawKey);
        const id = this.generateId();
        const prefix = keyPrefix(rawKey);
        const createdAt = this.now();

        await this.sql.query(
            `INSERT INTO ${this.table} (id, name, prefix, key_hash, tenant_id, project_id, admin, created_at, revoked_at, last_used_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NULL, NULL)`,
            [id, name, prefix, hash, input.tenantId, input.projectId, admin, createdAt],
        );

        return {
            record: {
                id,
                name,
                prefix,
                tenantId: input.tenantId,
                projectId: input.projectId,
                admin,
                createdAt,
                revokedAt: null,
                lastUsedAt: null,
            },
            rawKey,
        };
    }

    async authenticate(rawKey: string | null | undefined): Promise<ApiKeyRecord | null> {
        if (!rawKey) return null;
        const candidateHash = await sha256Hex(rawKey);
        const res = await this.sql.query<ApiKeyRow>(
            `SELECT * FROM ${this.table} WHERE key_hash = $1`,
            [candidateHash],
        );
        if (res.rows.length === 0) return null;
        const row = res.rows[0];
        if (!constantTimeEqual(candidateHash, row.key_hash) || row.revoked_at !== null) {
            return null;
        }
        const lastUsedAt = this.now();
        await this.sql.query(
            `UPDATE ${this.table} SET last_used_at = $1 WHERE id = $2`,
            [lastUsedAt, row.id],
        );
        return {
            ...toApiKeyRecord(row),
            lastUsedAt,
        };
    }

    async listKeys(tenantId?: string): Promise<ApiKeyRecord[]> {
        const res = tenantId
            ? await this.sql.query<ApiKeyRow>(
                `SELECT * FROM ${this.table} WHERE tenant_id = $1 ORDER BY created_at DESC`,
                [tenantId],
            )
            : await this.sql.query<ApiKeyRow>(
                `SELECT * FROM ${this.table} ORDER BY created_at DESC`,
            );
        return res.rows.map(toApiKeyRecord);
    }

    async revokeKey(id: string, tenantId?: string): Promise<ApiKeyRecord | null> {
        const existingRes = tenantId
            ? await this.sql.query<ApiKeyRow>(
                `SELECT * FROM ${this.table} WHERE id = $1 AND tenant_id = $2`,
                [id, tenantId],
            )
            : await this.sql.query<ApiKeyRow>(
                `SELECT * FROM ${this.table} WHERE id = $1`,
                [id],
            );
        if (existingRes.rows.length === 0) return null;
        const row = existingRes.rows[0];
        const revokedAt = row.revoked_at === null ? this.now() : Number(row.revoked_at);
        if (row.revoked_at === null) {
            await this.sql.query(
                `UPDATE ${this.table} SET revoked_at = $1 WHERE id = $2`,
                [revokedAt, row.id],
            );
        }
        return {
            ...toApiKeyRecord(row),
            revokedAt,
        };
    }

    async rotateKey(id: string, tenantId?: string): Promise<IssuedApiKey | null> {
        const run = async (exec: SqlExecutor): Promise<IssuedApiKey | null> => {
            const existingRes = tenantId
                ? await exec.query<ApiKeyRow>(
                    `SELECT * FROM ${this.table} WHERE id = $1 AND tenant_id = $2`,
                    [id, tenantId],
                )
                : await exec.query<ApiKeyRow>(
                    `SELECT * FROM ${this.table} WHERE id = $1`,
                    [id],
                );
            if (existingRes.rows.length === 0) return null;
            const row = existingRes.rows[0];
            if (row.revoked_at === null) {
                await exec.query(
                    `UPDATE ${this.table} SET revoked_at = $1 WHERE id = $2`,
                    [this.now(), row.id],
                );
            }
            const admin = Boolean(row.admin);
            const rawKey = generateRawApiKey(admin);
            const hash = await sha256Hex(rawKey);
            const newId = this.generateId();
            const prefix = keyPrefix(rawKey);
            const createdAt = this.now();
            await exec.query(
                `INSERT INTO ${this.table} (id, name, prefix, key_hash, tenant_id, project_id, admin, created_at, revoked_at, last_used_at)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NULL, NULL)`,
                [newId, row.name, prefix, hash, row.tenant_id, row.project_id, admin, createdAt],
            );
            return {
                record: {
                    id: newId,
                    name: row.name,
                    prefix,
                    tenantId: row.tenant_id,
                    projectId: row.project_id,
                    admin,
                    createdAt,
                    revokedAt: null,
                    lastUsedAt: null,
                },
                rawKey,
            };
        };

        return this.sql.transaction ? this.sql.transaction(run) : run(this.sql);
    }
}

export interface PostgresAuditLogStoreOptions {
    sql: SqlExecutor;
    auditLogsTable?: string;
    now?: () => number;
    generateId?: () => string;
}

/**
 * Zero-dependency PostgreSQL implementation of `AuditLogStore` backed by any `SqlExecutor`.
 */
export class PostgresAuditLogStore implements AuditLogStore {
    private readonly sql: SqlExecutor;
    private readonly table: string;
    private readonly now: () => number;
    private readonly generateId: () => string;
    private seq = 0;

    constructor(options: PostgresAuditLogStoreOptions) {
        this.sql = options.sql;
        this.table = sanitizeIdentifier(options.auditLogsTable ?? "doc_sync_audit_logs", "auditLogsTable");
        this.now = options.now ?? Date.now;
        this.generateId = options.generateId ?? (() => `pgaud_${++this.seq}_${Math.random().toString(36).slice(2, 8)}`);
    }

    async ensureSchema(): Promise<void> {
        await this.sql.query(buildPostgresControlPlaneSchemaSql({auditLogsTable: this.table}));
    }

    async record(input: RecordAuditInput): Promise<AuditLogEntry> {
        const id = this.generateId();
        const targetId = input.targetId ?? null;
        const metadata = structuredClone(input.metadata ?? {});
        const occurredAt = this.now();

        await this.sql.query(
            `INSERT INTO ${this.table} (id, tenant_id, project_id, actor, action, target_id, metadata_json, occurred_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
            [id, input.tenantId, input.projectId, input.actor, input.action, targetId, JSON.stringify(metadata), occurredAt],
        );

        return {
            id,
            tenantId: input.tenantId,
            projectId: input.projectId,
            actor: input.actor,
            action: input.action,
            targetId,
            metadata,
            occurredAt,
        };
    }

    async list(filter?: AuditLogFilter): Promise<AuditLogEntry[]> {
        const limit = Math.max(1, Math.min(filter?.limit ?? 50, 1000));
        const clauses: string[] = [];
        const params: unknown[] = [];
        if (filter?.tenantId) {
            params.push(filter.tenantId);
            clauses.push(`tenant_id = $${params.length}`);
        }
        if (filter?.action) {
            params.push(filter.action);
            clauses.push(`action = $${params.length}`);
        }
        if (filter?.actor) {
            params.push(filter.actor);
            clauses.push(`actor = $${params.length}`);
        }
        if (filter?.targetId) {
            params.push(filter.targetId);
            clauses.push(`target_id = $${params.length}`);
        }
        if (filter?.since !== undefined && Number.isFinite(filter.since)) {
            params.push(Math.floor(filter.since));
            clauses.push(`occurred_at >= $${params.length}`);
        }
        params.push(limit);
        const where = clauses.length ? ` WHERE ${clauses.join(" AND ")}` : "";
        const res = await this.sql.query<AuditLogRow>(
            `SELECT * FROM ${this.table}${where} ORDER BY occurred_at DESC LIMIT $${params.length}`,
            params,
        );
        return res.rows.map(toAuditLogEntry);
    }
}
