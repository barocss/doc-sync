import type {SqlExecutor} from "@barocss/doc-sync/server";

export type AgentRunStatus =
    | "queued"
    | "thinking"
    | "streaming"
    | "awaiting_review"
    | "completed"
    | "failed"
    | "cancelled";

export interface AgentRunRecord {
    id: string;
    roomId: string;
    tenantId: string;
    projectId: string;
    agentId: string;
    model: string;
    task: string;
    status: AgentRunStatus;
    promptTokens: number;
    completionTokens: number;
    costUsd: number;
    error: string | null;
    startedAt: number;
    updatedAt: number;
    finishedAt: number | null;
    cancelledBy: string | null;
}

export interface StartAgentRunInput {
    id?: string;
    roomId: string;
    tenantId?: string;
    projectId?: string;
    agentId: string;
    model?: string;
    task?: string;
    status?: AgentRunStatus;
}

export interface UpdateAgentRunInput {
    status?: AgentRunStatus;
    promptTokens?: number;
    completionTokens?: number;
    costUsd?: number;
    error?: string | null;
}

export interface ListAgentRunsOptions {
    roomId?: string;
    tenantId?: string;
    agentId?: string;
    status?: AgentRunStatus;
    limit?: number;
}

export interface AgentRunSummary {
    totalRuns: number;
    activeRuns: number;
    promptTokens: number;
    completionTokens: number;
    totalCostUsd: number;
}

export interface AgentRunStore {
    startRun(input: StartAgentRunInput): Promise<AgentRunRecord>;
    getRun(roomId: string, runId: string): Promise<AgentRunRecord | null>;
    updateRun(roomId: string, runId: string, patch: UpdateAgentRunInput): Promise<AgentRunRecord>;
    cancelRun(roomId: string, runId: string, cancelledBy: string): Promise<AgentRunRecord>;
    listRuns(options?: ListAgentRunsOptions): Promise<AgentRunRecord[]>;
}

const TERMINAL_STATUSES = new Set<AgentRunStatus>(["completed", "failed", "cancelled"]);
const ACTIVE_STATUSES = new Set<AgentRunStatus>(["queued", "thinking", "streaming", "awaiting_review"]);

export function summarizeAgentRuns(runs: readonly AgentRunRecord[]): AgentRunSummary {
    let activeRuns = 0;
    let promptTokens = 0;
    let completionTokens = 0;
    let totalCostUsd = 0;
    for (const r of runs) {
        if (ACTIVE_STATUSES.has(r.status)) activeRuns += 1;
        promptTokens += r.promptTokens;
        completionTokens += r.completionTokens;
        totalCostUsd += r.costUsd;
    }
    return {
        totalRuns: runs.length,
        activeRuns,
        promptTokens,
        completionTokens,
        totalCostUsd: Math.round(totalCostUsd * 1_000_000) / 1_000_000,
    };
}

function generateRunId(now: number): string {
    return `run_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * In-memory AI Agent Run & LLM Token/Cost Telemetry store with Kill-Switch cancellation.
 */
export class MemoryAgentRunStore implements AgentRunStore {
    private readonly now: () => number;
    private readonly runs = new Map<string, AgentRunRecord>();

    constructor(options: {now?: () => number} = {}) {
        this.now = options.now ?? Date.now;
    }

    async startRun(input: StartAgentRunInput): Promise<AgentRunRecord> {
        if (!input.roomId?.trim()) throw new Error("Agent run requires a non-empty roomId");
        if (!input.agentId?.trim()) throw new Error("Agent run requires a non-empty agentId");
        const now = this.now();
        const record: AgentRunRecord = {
            id: input.id?.trim() || generateRunId(now),
            roomId: input.roomId.trim(),
            tenantId: input.tenantId?.trim() || "default",
            projectId: input.projectId?.trim() || "default",
            agentId: input.agentId.trim(),
            model: input.model?.trim() || "default-llm",
            task: (input.task ?? "").trim(),
            status: input.status ?? "thinking",
            promptTokens: 0,
            completionTokens: 0,
            costUsd: 0,
            error: null,
            startedAt: now,
            updatedAt: now,
            finishedAt: null,
            cancelledBy: null,
        };
        this.runs.set(`${record.roomId}::${record.id}`, record);
        return {...record};
    }

    async getRun(roomId: string, runId: string): Promise<AgentRunRecord | null> {
        const found = this.runs.get(`${roomId}::${runId}`);
        return found ? {...found} : null;
    }

    async updateRun(roomId: string, runId: string, patch: UpdateAgentRunInput): Promise<AgentRunRecord> {
        const existing = this.runs.get(`${roomId}::${runId}`);
        if (!existing) throw new Error(`Agent run "${runId}" not found in room "${roomId}"`);
        if (existing.status === "cancelled" && patch.status && patch.status !== "cancelled") {
            return {...existing};
        }
        const now = this.now();
        if (patch.status) existing.status = patch.status;
        if (typeof patch.promptTokens === "number" && Number.isFinite(patch.promptTokens)) {
            existing.promptTokens = Math.max(0, Math.floor(patch.promptTokens));
        }
        if (typeof patch.completionTokens === "number" && Number.isFinite(patch.completionTokens)) {
            existing.completionTokens = Math.max(0, Math.floor(patch.completionTokens));
        }
        if (typeof patch.costUsd === "number" && Number.isFinite(patch.costUsd)) {
            existing.costUsd = Math.max(0, patch.costUsd);
        }
        if (patch.error !== undefined) existing.error = patch.error;
        existing.updatedAt = now;
        if (TERMINAL_STATUSES.has(existing.status) && existing.finishedAt === null) {
            existing.finishedAt = now;
        }
        return {...existing};
    }

    async cancelRun(roomId: string, runId: string, cancelledBy: string): Promise<AgentRunRecord> {
        const existing = this.runs.get(`${roomId}::${runId}`);
        if (!existing) throw new Error(`Agent run "${runId}" not found in room "${roomId}"`);
        if (TERMINAL_STATUSES.has(existing.status)) return {...existing};
        const now = this.now();
        existing.status = "cancelled";
        existing.cancelledBy = cancelledBy.trim() || "admin";
        existing.updatedAt = now;
        existing.finishedAt = now;
        return {...existing};
    }

    async listRuns(options: ListAgentRunsOptions = {}): Promise<AgentRunRecord[]> {
        const out: AgentRunRecord[] = [];
        for (const r of this.runs.values()) {
            if (options.roomId && r.roomId !== options.roomId) continue;
            if (options.tenantId && r.tenantId !== options.tenantId) continue;
            if (options.agentId && r.agentId !== options.agentId) continue;
            if (options.status && r.status !== options.status) continue;
            out.push({...r});
        }
        out.sort((a, b) => b.startedAt - a.startedAt || a.id.localeCompare(b.id));
        return options.limit ? out.slice(0, Math.max(1, options.limit)) : out;
    }
}

const VALID_IDENT = /^[a-z_][a-z0-9_]*$/i;

function assertIdent(name: string): string {
    if (!VALID_IDENT.test(name)) throw new Error(`Invalid SQL identifier: "${name}"`);
    return name;
}

export interface PostgresAgentRunStoreOptions {
    sql: SqlExecutor;
    tableName?: string;
    now?: () => number;
}

/**
 * PostgreSQL-backed durable AI Agent Run & Token/Cost Telemetry store.
 */
export class PostgresAgentRunStore implements AgentRunStore {
    private readonly sql: SqlExecutor;
    private readonly table: string;
    private readonly now: () => number;

    constructor(options: PostgresAgentRunStoreOptions) {
        this.sql = options.sql;
        this.table = assertIdent(options.tableName ?? "doc_sync_agent_runs");
        this.now = options.now ?? Date.now;
    }

    async ensureSchema(): Promise<void> {
        await this.sql.query(`
            CREATE TABLE IF NOT EXISTS ${this.table} (
                id TEXT NOT NULL,
                room_id TEXT NOT NULL,
                tenant_id TEXT NOT NULL DEFAULT 'default',
                project_id TEXT NOT NULL DEFAULT 'default',
                agent_id TEXT NOT NULL,
                model TEXT NOT NULL DEFAULT 'default-llm',
                task TEXT NOT NULL DEFAULT '',
                status TEXT NOT NULL DEFAULT 'thinking',
                prompt_tokens INTEGER NOT NULL DEFAULT 0,
                completion_tokens INTEGER NOT NULL DEFAULT 0,
                cost_usd DOUBLE PRECISION NOT NULL DEFAULT 0,
                error TEXT,
                started_at BIGINT NOT NULL,
                updated_at BIGINT NOT NULL,
                finished_at BIGINT,
                cancelled_by TEXT,
                PRIMARY KEY (room_id, id)
            );
            CREATE INDEX IF NOT EXISTS idx_${this.table}_tenant_started
                ON ${this.table} (tenant_id, started_at DESC);
        `);
    }

    async startRun(input: StartAgentRunInput): Promise<AgentRunRecord> {
        if (!input.roomId?.trim()) throw new Error("Agent run requires a non-empty roomId");
        if (!input.agentId?.trim()) throw new Error("Agent run requires a non-empty agentId");
        const now = this.now();
        const record: AgentRunRecord = {
            id: input.id?.trim() || generateRunId(now),
            roomId: input.roomId.trim(),
            tenantId: input.tenantId?.trim() || "default",
            projectId: input.projectId?.trim() || "default",
            agentId: input.agentId.trim(),
            model: input.model?.trim() || "default-llm",
            task: (input.task ?? "").trim(),
            status: input.status ?? "thinking",
            promptTokens: 0,
            completionTokens: 0,
            costUsd: 0,
            error: null,
            startedAt: now,
            updatedAt: now,
            finishedAt: null,
            cancelledBy: null,
        };
        await this.sql.query(
            `INSERT INTO ${this.table} (
                id, room_id, tenant_id, project_id, agent_id, model, task, status,
                prompt_tokens, completion_tokens, cost_usd, error, started_at, updated_at, finished_at, cancelled_by
            ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
            [
                record.id,
                record.roomId,
                record.tenantId,
                record.projectId,
                record.agentId,
                record.model,
                record.task,
                record.status,
                record.promptTokens,
                record.completionTokens,
                record.costUsd,
                record.error,
                record.startedAt,
                record.updatedAt,
                record.finishedAt,
                record.cancelledBy,
            ],
        );
        return {...record};
    }

    async getRun(roomId: string, runId: string): Promise<AgentRunRecord | null> {
        const res = await this.sql.query<AgentRunRow>(
            `SELECT * FROM ${this.table} WHERE room_id = $1 AND id = $2`,
            [roomId, runId],
        );
        return res.rows[0] ? rowToRun(res.rows[0]) : null;
    }

    async updateRun(roomId: string, runId: string, patch: UpdateAgentRunInput): Promise<AgentRunRecord> {
        const existing = await this.getRun(roomId, runId);
        if (!existing) throw new Error(`Agent run "${runId}" not found in room "${roomId}"`);
        if (existing.status === "cancelled" && patch.status && patch.status !== "cancelled") {
            return existing;
        }
        const now = this.now();
        const nextStatus = patch.status ?? existing.status;
        const promptTokens = typeof patch.promptTokens === "number" && Number.isFinite(patch.promptTokens)
            ? Math.max(0, Math.floor(patch.promptTokens))
            : existing.promptTokens;
        const completionTokens = typeof patch.completionTokens === "number" && Number.isFinite(patch.completionTokens)
            ? Math.max(0, Math.floor(patch.completionTokens))
            : existing.completionTokens;
        const costUsd = typeof patch.costUsd === "number" && Number.isFinite(patch.costUsd)
            ? Math.max(0, patch.costUsd)
            : existing.costUsd;
        const error = patch.error !== undefined ? patch.error : existing.error;
        const finishedAt = TERMINAL_STATUSES.has(nextStatus) && existing.finishedAt === null ? now : existing.finishedAt;

        const res = await this.sql.query<AgentRunRow>(
            `UPDATE ${this.table}
             SET status = $3, prompt_tokens = $4, completion_tokens = $5, cost_usd = $6,
                 error = $7, updated_at = $8, finished_at = $9
             WHERE room_id = $1 AND id = $2
             RETURNING *`,
            [roomId, runId, nextStatus, promptTokens, completionTokens, costUsd, error, now, finishedAt],
        );
        return res.rows[0] ? rowToRun(res.rows[0]) : existing;
    }

    async cancelRun(roomId: string, runId: string, cancelledBy: string): Promise<AgentRunRecord> {
        const existing = await this.getRun(roomId, runId);
        if (!existing) throw new Error(`Agent run "${runId}" not found in room "${roomId}"`);
        if (TERMINAL_STATUSES.has(existing.status)) return existing;
        const now = this.now();
        const res = await this.sql.query<AgentRunRow>(
            `UPDATE ${this.table}
             SET status = 'cancelled', cancelled_by = $3, updated_at = $4, finished_at = $4
             WHERE room_id = $1 AND id = $2
             RETURNING *`,
            [roomId, runId, cancelledBy.trim() || "admin", now],
        );
        return res.rows[0] ? rowToRun(res.rows[0]) : existing;
    }

    async listRuns(options: ListAgentRunsOptions = {}): Promise<AgentRunRecord[]> {
        const clauses: string[] = [];
        const params: unknown[] = [];
        if (options.roomId) {
            params.push(options.roomId);
            clauses.push(`room_id = $${params.length}`);
        }
        if (options.tenantId) {
            params.push(options.tenantId);
            clauses.push(`tenant_id = $${params.length}`);
        }
        if (options.agentId) {
            params.push(options.agentId);
            clauses.push(`agent_id = $${params.length}`);
        }
        if (options.status) {
            params.push(options.status);
            clauses.push(`status = $${params.length}`);
        }
        const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
        const limitSql = options.limit ? `LIMIT ${Math.max(1, Math.floor(options.limit))}` : "";
        const res = await this.sql.query<AgentRunRow>(
            `SELECT * FROM ${this.table} ${where} ORDER BY started_at DESC, id ASC ${limitSql}`,
            params,
        );
        return res.rows.map(rowToRun);
    }
}

interface AgentRunRow {
    id: string;
    room_id: string;
    tenant_id: string;
    project_id: string;
    agent_id: string;
    model: string;
    task: string;
    status: AgentRunStatus;
    prompt_tokens: number | string;
    completion_tokens: number | string;
    cost_usd: number | string;
    error: string | null;
    started_at: number | string;
    updated_at: number | string;
    finished_at: number | string | null;
    cancelled_by: string | null;
}

function rowToRun(row: AgentRunRow): AgentRunRecord {
    return {
        id: row.id,
        roomId: row.room_id,
        tenantId: row.tenant_id,
        projectId: row.project_id,
        agentId: row.agent_id,
        model: row.model,
        task: row.task,
        status: row.status,
        promptTokens: Number(row.prompt_tokens),
        completionTokens: Number(row.completion_tokens),
        costUsd: Number(row.cost_usd),
        error: row.error,
        startedAt: Number(row.started_at),
        updatedAt: Number(row.updated_at),
        finishedAt: row.finished_at == null ? null : Number(row.finished_at),
        cancelledBy: row.cancelled_by,
    };
}
