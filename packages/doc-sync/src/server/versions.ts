import type {SqlExecutor} from "./postgres-storage.ts";

export interface VersionRecord {
    id: string;
    roomId: string;
    tenantId: string;
    projectId: string;
    label: string;
    text: string;
    author: string;
    isAgent: boolean;
    proposalId: string | null;
    createdAt: number;
}

export interface CreateVersionInput {
    id?: string;
    roomId: string;
    tenantId?: string;
    projectId?: string;
    label?: string;
    text: string;
    author: string;
    isAgent?: boolean;
    proposalId?: string | null;
}

export interface ListVersionsOptions {
    limit?: number;
}

export interface VersionStore {
    createVersion(input: CreateVersionInput): Promise<VersionRecord>;
    getVersion(roomId: string, versionId: string): Promise<VersionRecord | null>;
    listVersions(roomId: string, options?: ListVersionsOptions): Promise<VersionRecord[]>;
}

function generateVersionId(now: number): string {
    return `ver_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * In-memory named document version snapshot store for time-travel & AI rollback.
 */
export class MemoryVersionStore implements VersionStore {
    private readonly now: () => number;
    private readonly versions = new Map<string, VersionRecord>();

    constructor(options: {now?: () => number} = {}) {
        this.now = options.now ?? Date.now;
    }

    async createVersion(input: CreateVersionInput): Promise<VersionRecord> {
        if (!input.roomId?.trim()) throw new Error("Version requires a non-empty roomId");
        const now = this.now();
        const author = input.author?.trim() || "anonymous";
        const record: VersionRecord = {
            id: input.id?.trim() || generateVersionId(now),
            roomId: input.roomId.trim(),
            tenantId: input.tenantId?.trim() || "default",
            projectId: input.projectId?.trim() || "default",
            label: input.label?.trim() || `Snapshot ${new Date(now).toISOString()}`,
            text: input.text ?? "",
            author,
            isAgent: Boolean(input.isAgent ?? author.startsWith("agent-")),
            proposalId: input.proposalId?.trim() || null,
            createdAt: now,
        };
        this.versions.set(`${record.roomId}::${record.id}`, record);
        return {...record};
    }

    async getVersion(roomId: string, versionId: string): Promise<VersionRecord | null> {
        const found = this.versions.get(`${roomId}::${versionId}`);
        return found ? {...found} : null;
    }

    async listVersions(roomId: string, options: ListVersionsOptions = {}): Promise<VersionRecord[]> {
        const out: VersionRecord[] = [];
        for (const v of this.versions.values()) {
            if (v.roomId !== roomId) continue;
            out.push({...v});
        }
        out.sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));
        return options.limit ? out.slice(0, Math.max(1, options.limit)) : out;
    }
}

const VALID_IDENT = /^[a-z_][a-z0-9_]*$/i;

function assertIdent(name: string): string {
    if (!VALID_IDENT.test(name)) throw new Error(`Invalid SQL identifier: "${name}"`);
    return name;
}

export interface PostgresVersionStoreOptions {
    sql: SqlExecutor;
    tableName?: string;
    now?: () => number;
}

/**
 * PostgreSQL-backed durable document version snapshot store.
 */
export class PostgresVersionStore implements VersionStore {
    private readonly sql: SqlExecutor;
    private readonly table: string;
    private readonly now: () => number;

    constructor(options: PostgresVersionStoreOptions) {
        this.sql = options.sql;
        this.table = assertIdent(options.tableName ?? "doc_sync_versions");
        this.now = options.now ?? Date.now;
    }

    async ensureSchema(): Promise<void> {
        await this.sql.query(`
            CREATE TABLE IF NOT EXISTS ${this.table} (
                id TEXT NOT NULL,
                room_id TEXT NOT NULL,
                tenant_id TEXT NOT NULL DEFAULT 'default',
                project_id TEXT NOT NULL DEFAULT 'default',
                label TEXT NOT NULL,
                text TEXT NOT NULL DEFAULT '',
                author TEXT NOT NULL,
                is_agent BOOLEAN NOT NULL DEFAULT FALSE,
                proposal_id TEXT,
                created_at BIGINT NOT NULL,
                PRIMARY KEY (room_id, id)
            );
            CREATE INDEX IF NOT EXISTS idx_${this.table}_room_created
                ON ${this.table} (room_id, created_at DESC);
        `);
    }

    async createVersion(input: CreateVersionInput): Promise<VersionRecord> {
        if (!input.roomId?.trim()) throw new Error("Version requires a non-empty roomId");
        const now = this.now();
        const author = input.author?.trim() || "anonymous";
        const record: VersionRecord = {
            id: input.id?.trim() || generateVersionId(now),
            roomId: input.roomId.trim(),
            tenantId: input.tenantId?.trim() || "default",
            projectId: input.projectId?.trim() || "default",
            label: input.label?.trim() || `Snapshot ${new Date(now).toISOString()}`,
            text: input.text ?? "",
            author,
            isAgent: Boolean(input.isAgent ?? author.startsWith("agent-")),
            proposalId: input.proposalId?.trim() || null,
            createdAt: now,
        };
        await this.sql.query(
            `INSERT INTO ${this.table} (
                id, room_id, tenant_id, project_id, label, text, author, is_agent, proposal_id, created_at
            ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
            [
                record.id,
                record.roomId,
                record.tenantId,
                record.projectId,
                record.label,
                record.text,
                record.author,
                record.isAgent,
                record.proposalId,
                record.createdAt,
            ],
        );
        return {...record};
    }

    async getVersion(roomId: string, versionId: string): Promise<VersionRecord | null> {
        const res = await this.sql.query<VersionRow>(
            `SELECT * FROM ${this.table} WHERE room_id = $1 AND id = $2`,
            [roomId, versionId],
        );
        return res.rows[0] ? rowToVersion(res.rows[0]) : null;
    }

    async listVersions(roomId: string, options: ListVersionsOptions = {}): Promise<VersionRecord[]> {
        const limitSql = options.limit ? `LIMIT ${Math.max(1, Math.floor(options.limit))}` : "";
        const res = await this.sql.query<VersionRow>(
            `SELECT * FROM ${this.table} WHERE room_id = $1 ORDER BY created_at DESC, id ASC ${limitSql}`,
            [roomId],
        );
        return res.rows.map(rowToVersion);
    }
}

interface VersionRow {
    id: string;
    room_id: string;
    tenant_id: string;
    project_id: string;
    label: string;
    text: string;
    author: string;
    is_agent: boolean;
    proposal_id: string | null;
    created_at: number | string;
}

function rowToVersion(row: VersionRow): VersionRecord {
    return {
        id: row.id,
        roomId: row.room_id,
        tenantId: row.tenant_id,
        projectId: row.project_id,
        label: row.label,
        text: row.text,
        author: row.author,
        isAgent: Boolean(row.is_agent),
        proposalId: row.proposal_id,
        createdAt: Number(row.created_at),
    };
}
