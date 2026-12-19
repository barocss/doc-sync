import type {NodeJSON} from "@barocss/doc-sync";
import type {HubCheckpoint, SqlExecutor} from "@barocss/doc-sync/server";

export interface VersionRecord {
    id: string;
    roomId: string;
    tenantId: string;
    projectId: string;
    label: string;
    text: string;
    /** Full rich CRDT document/canvas/sheet model (`NodeJSON`) enabling lossless formatting, table, canvas, and sheet rollback. */
    model: NodeJSON | null;
    /** Optional authoritative CRDT hub checkpoint at snapshot time. */
    checkpoint: HubCheckpoint | null;
    /** Canonical schema version hash associated with `model` / `checkpoint`. */
    schemaVersion: string | null;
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
    text?: string;
    model?: NodeJSON | null;
    checkpoint?: HubCheckpoint | null;
    schemaVersion?: string | null;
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

/** Extract readable plain-text summary from any rich `NodeJSON` tree (paragraphs, tables, canvas nodes, or sheet cells). */
export function extractPlainTextFromModel(model: NodeJSON | null | undefined): string {
    if (!model || typeof model !== "object") return "";
    const blocks: string[] = [];

    const collectInline = (node: NodeJSON): string => {
        let out = "";
        if (Array.isArray(node.runs)) {
            for (const run of node.runs) {
                if ("text" in run && typeof run.text === "string") {
                    out += run.text;
                } else if ("type" in run) {
                    out += collectInline(run);
                }
            }
        }
        if (Array.isArray(node.children)) {
            out += node.children.map(collectInline).filter(Boolean).join(" ");
        }
        if (!out && node.attrs && typeof node.attrs.value === "string" && node.attrs.value) {
            out = node.attrs.value;
        }
        return out;
    };

    const visit = (node: NodeJSON): void => {
        if (Array.isArray(node.runs)) {
            blocks.push(collectInline(node));
            return;
        }
        if (node.type === "table-row" && Array.isArray(node.children)) {
            const cellTexts = node.children.map(cell => collectInline(cell));
            blocks.push(cellTexts.join("\t"));
            return;
        }
        if (Array.isArray(node.children) && node.children.length > 0) {
            for (const child of node.children) {
                visit(child);
            }
            return;
        }
        if (node.attrs && typeof node.attrs.value === "string" && node.attrs.value) {
            blocks.push(node.attrs.value);
        }
    };

    visit(model);
    return blocks.join("\n");
}

function normalizeVersionRecord(input: CreateVersionInput, now: number): VersionRecord {
    if (!input.roomId?.trim()) throw new Error("Version requires a non-empty roomId");
    const author = input.author?.trim() || "anonymous";
    const model = input.model ? structuredClone(input.model) : null;
    const checkpoint = input.checkpoint ? structuredClone(input.checkpoint) : null;
    const resolvedSchemaVersion = input.schemaVersion ?? checkpoint?.schemaVersion ?? null;
    const text = input.text !== undefined ? input.text : (model ? extractPlainTextFromModel(model) : "");
    return {
        id: input.id?.trim() || generateVersionId(now),
        roomId: input.roomId.trim(),
        tenantId: input.tenantId?.trim() || "default",
        projectId: input.projectId?.trim() || "default",
        label: input.label?.trim() || `Snapshot ${new Date(now).toISOString()}`,
        text,
        model,
        checkpoint,
        schemaVersion: resolvedSchemaVersion,
        author,
        isAgent: Boolean(input.isAgent ?? author.startsWith("agent-")),
        proposalId: input.proposalId?.trim() || null,
        createdAt: now,
    };
}

/**
 * In-memory named document version snapshot store supporting rich CRDT models and checkpoints.
 */
export class MemoryVersionStore implements VersionStore {
    private readonly now: () => number;
    private readonly versions = new Map<string, VersionRecord>();

    constructor(options: {now?: () => number} = {}) {
        this.now = options.now ?? Date.now;
    }

    async createVersion(input: CreateVersionInput): Promise<VersionRecord> {
        const record = normalizeVersionRecord(input, this.now());
        this.versions.set(`${record.roomId}::${record.id}`, record);
        return structuredClone(record);
    }

    async getVersion(roomId: string, versionId: string): Promise<VersionRecord | null> {
        const found = this.versions.get(`${roomId}::${versionId}`);
        return found ? structuredClone(found) : null;
    }

    async listVersions(roomId: string, options: ListVersionsOptions = {}): Promise<VersionRecord[]> {
        const out: VersionRecord[] = [];
        for (const v of this.versions.values()) {
            if (v.roomId !== roomId) continue;
            out.push(structuredClone(v));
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
 * PostgreSQL-backed durable document version snapshot store persisting plain text,
 * rich `NodeJSON` models, `HubCheckpoint` snapshots, and `schemaVersion`.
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
                model_json JSONB,
                checkpoint_json JSONB,
                schema_version TEXT,
                author TEXT NOT NULL,
                is_agent BOOLEAN NOT NULL DEFAULT FALSE,
                proposal_id TEXT,
                created_at BIGINT NOT NULL,
                PRIMARY KEY (room_id, id)
            );
            ALTER TABLE ${this.table} ADD COLUMN IF NOT EXISTS model_json JSONB;
            ALTER TABLE ${this.table} ADD COLUMN IF NOT EXISTS checkpoint_json JSONB;
            ALTER TABLE ${this.table} ADD COLUMN IF NOT EXISTS schema_version TEXT;
            CREATE INDEX IF NOT EXISTS idx_${this.table}_room_created
                ON ${this.table} (room_id, created_at DESC);
        `);
    }

    async createVersion(input: CreateVersionInput): Promise<VersionRecord> {
        const record = normalizeVersionRecord(input, this.now());
        await this.sql.query(
            `INSERT INTO ${this.table} (
                id, room_id, tenant_id, project_id, label, text, model_json, checkpoint_json, schema_version, author, is_agent, proposal_id, created_at
            ) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9,$10,$11,$12,$13)`,
            [
                record.id,
                record.roomId,
                record.tenantId,
                record.projectId,
                record.label,
                record.text,
                record.model ? JSON.stringify(record.model) : null,
                record.checkpoint ? JSON.stringify(record.checkpoint) : null,
                record.schemaVersion,
                record.author,
                record.isAgent,
                record.proposalId,
                record.createdAt,
            ],
        );
        return structuredClone(record);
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
    model_json?: NodeJSON | string | null;
    checkpoint_json?: HubCheckpoint | string | null;
    schema_version?: string | null;
    author: string;
    is_agent: boolean;
    proposal_id: string | null;
    created_at: number | string;
}

function parseJsonColumn<T>(raw: T | string | null | undefined): T | null {
    if (raw === null || raw === undefined) return null;
    if (typeof raw === "string") return JSON.parse(raw) as T;
    return structuredClone(raw);
}

function rowToVersion(row: VersionRow): VersionRecord {
    return {
        id: row.id,
        roomId: row.room_id,
        tenantId: row.tenant_id,
        projectId: row.project_id,
        label: row.label,
        text: row.text,
        model: parseJsonColumn<NodeJSON>(row.model_json),
        checkpoint: parseJsonColumn<HubCheckpoint>(row.checkpoint_json),
        schemaVersion: row.schema_version ?? null,
        author: row.author,
        isAgent: Boolean(row.is_agent),
        proposalId: row.proposal_id,
        createdAt: Number(row.created_at),
    };
}
