import type {SqlExecutor} from "@barocss/doc-sync/server";
import type {AnchorRange} from "./threads.ts";

export type ProposalStatus = "pending" | "accepted" | "rejected" | "superseded" | "reverted";
export type ProposalOperation = "insert" | "replace" | "delete";

export interface ProposalRecord {
    id: string;
    roomId: string;
    tenantId: string;
    projectId: string;
    agentId: string;
    model: string | null;
    runId: string | null;
    operation: ProposalOperation;
    /** Optional CRDT selection anchor identifying where the proposed edit applies. */
    anchor: AnchorRange | null;
    /** Optional fallback character range `[from, to]` in the first text block. */
    range: {from: number; to: number} | null;
    originalText: string;
    proposedText: string;
    rationale: string;
    confidence: number | null;
    status: ProposalStatus;
    createdAt: number;
    updatedAt: number;
    reviewedBy: string | null;
    reviewedAt: number | null;
    reviewNote: string | null;
}

export interface CreateProposalInput {
    id?: string;
    roomId: string;
    tenantId?: string;
    projectId?: string;
    agentId: string;
    model?: string | null;
    runId?: string | null;
    operation?: ProposalOperation;
    anchor?: AnchorRange | null;
    range?: {from: number; to: number} | null;
    originalText?: string;
    proposedText: string;
    rationale?: string;
    confidence?: number | null;
}

export interface ListProposalsOptions {
    status?: ProposalStatus;
    agentId?: string;
    tenantId?: string;
    limit?: number;
}

export interface ReviewProposalInput {
    reviewer: string;
    note?: string | null;
}

export interface ProposalStore {
    createProposal(input: CreateProposalInput): Promise<ProposalRecord>;
    getProposal(roomId: string, proposalId: string): Promise<ProposalRecord | null>;
    listProposals(roomId?: string, options?: ListProposalsOptions): Promise<ProposalRecord[]>;
    reviewProposal(
        roomId: string,
        proposalId: string,
        decision: "accepted" | "rejected",
        input: ReviewProposalInput,
    ): Promise<ProposalRecord>;
    revertProposal(
        roomId: string,
        proposalId: string,
        input: ReviewProposalInput,
    ): Promise<ProposalRecord>;
}

function generateProposalId(now: number): string {
    return `prp_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function cloneProposal(p: ProposalRecord): ProposalRecord {
    return {
        ...p,
        anchor: p.anchor ? {...p.anchor} : null,
        range: p.range ? {...p.range} : null,
    };
}

/**
 * In-memory AI Edit Proposal store supporting anchor-bound Track-Changes / Human-in-the-Loop review.
 */
export class MemoryProposalStore implements ProposalStore {
    private readonly now: () => number;
    private readonly proposals = new Map<string, ProposalRecord>();

    constructor(options: {now?: () => number} = {}) {
        this.now = options.now ?? Date.now;
    }

    async createProposal(input: CreateProposalInput): Promise<ProposalRecord> {
        if (!input.roomId?.trim()) throw new Error("Proposal requires a non-empty roomId");
        if (!input.agentId?.trim()) throw new Error("Proposal requires a non-empty agentId");
        const now = this.now();
        const op: ProposalOperation = input.operation ?? (input.originalText ? "replace" : "insert");
        const confidence = typeof input.confidence === "number" && Number.isFinite(input.confidence)
            ? Math.max(0, Math.min(1, input.confidence))
            : null;
        const record: ProposalRecord = {
            id: input.id?.trim() || generateProposalId(now),
            roomId: input.roomId.trim(),
            tenantId: input.tenantId?.trim() || "default",
            projectId: input.projectId?.trim() || "default",
            agentId: input.agentId.trim(),
            model: input.model?.trim() || null,
            runId: input.runId?.trim() || null,
            operation: op,
            anchor: input.anchor ? {...input.anchor} : null,
            range: input.range ? {from: Math.max(0, input.range.from), to: Math.max(0, input.range.to)} : null,
            originalText: input.originalText ?? "",
            proposedText: input.proposedText ?? "",
            rationale: (input.rationale ?? "").trim(),
            confidence,
            status: "pending",
            createdAt: now,
            updatedAt: now,
            reviewedBy: null,
            reviewedAt: null,
            reviewNote: null,
        };
        this.proposals.set(`${record.roomId}::${record.id}`, record);
        return cloneProposal(record);
    }

    async getProposal(roomId: string, proposalId: string): Promise<ProposalRecord | null> {
        const found = this.proposals.get(`${roomId}::${proposalId}`);
        return found ? cloneProposal(found) : null;
    }

    async listProposals(roomId?: string, options: ListProposalsOptions = {}): Promise<ProposalRecord[]> {
        const out: ProposalRecord[] = [];
        for (const p of this.proposals.values()) {
            if (roomId && p.roomId !== roomId) continue;
            if (options.tenantId && p.tenantId !== options.tenantId) continue;
            if (options.status && p.status !== options.status) continue;
            if (options.agentId && p.agentId !== options.agentId) continue;
            out.push(cloneProposal(p));
        }
        out.sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));
        return options.limit ? out.slice(0, Math.max(1, options.limit)) : out;
    }

    async reviewProposal(
        roomId: string,
        proposalId: string,
        decision: "accepted" | "rejected",
        input: ReviewProposalInput,
    ): Promise<ProposalRecord> {
        const key = `${roomId}::${proposalId}`;
        const existing = this.proposals.get(key);
        if (!existing) throw new Error(`Proposal "${proposalId}" not found in room "${roomId}"`);
        if (existing.status !== "pending") {
            throw new Error(`Proposal "${proposalId}" is already ${existing.status}`);
        }
        const now = this.now();
        existing.status = decision;
        existing.updatedAt = now;
        existing.reviewedBy = input.reviewer.trim() || "reviewer";
        existing.reviewedAt = now;
        existing.reviewNote = input.note?.trim() || null;
        return cloneProposal(existing);
    }

    async revertProposal(roomId: string, proposalId: string, input: ReviewProposalInput): Promise<ProposalRecord> {
        const key = `${roomId}::${proposalId}`;
        const existing = this.proposals.get(key);
        if (!existing) throw new Error(`Proposal "${proposalId}" not found in room "${roomId}"`);
        if (existing.status !== "accepted") {
            throw new Error(`Only accepted proposals can be reverted (current status: ${existing.status})`);
        }
        const now = this.now();
        existing.status = "reverted";
        existing.updatedAt = now;
        existing.reviewedBy = input.reviewer.trim() || "reviewer";
        existing.reviewedAt = now;
        existing.reviewNote = input.note?.trim() || "Reverted accepted AI edit";
        return cloneProposal(existing);
    }
}

export interface PostgresProposalStoreOptions {
    sql: SqlExecutor;
    tableName?: string;
    now?: () => number;
}

const VALID_IDENT = /^[a-z_][a-z0-9_]*$/i;

function assertIdent(name: string): string {
    if (!VALID_IDENT.test(name)) throw new Error(`Invalid SQL identifier: "${name}"`);
    return name;
}

/**
 * PostgreSQL-backed durable AI Edit Proposal store.
 */
export class PostgresProposalStore implements ProposalStore {
    private readonly sql: SqlExecutor;
    private readonly table: string;
    private readonly now: () => number;

    constructor(options: PostgresProposalStoreOptions) {
        this.sql = options.sql;
        this.table = assertIdent(options.tableName ?? "doc_sync_proposals");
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
                model TEXT,
                run_id TEXT,
                operation TEXT NOT NULL,
                anchor_json JSONB,
                range_json JSONB,
                original_text TEXT NOT NULL DEFAULT '',
                proposed_text TEXT NOT NULL DEFAULT '',
                rationale TEXT NOT NULL DEFAULT '',
                confidence DOUBLE PRECISION,
                status TEXT NOT NULL DEFAULT 'pending',
                created_at BIGINT NOT NULL,
                updated_at BIGINT NOT NULL,
                reviewed_by TEXT,
                reviewed_at BIGINT,
                review_note TEXT,
                PRIMARY KEY (room_id, id)
            );
            CREATE INDEX IF NOT EXISTS idx_${this.table}_tenant_status
                ON ${this.table} (tenant_id, status, created_at DESC);
        `);
    }

    async createProposal(input: CreateProposalInput): Promise<ProposalRecord> {
        if (!input.roomId?.trim()) throw new Error("Proposal requires a non-empty roomId");
        if (!input.agentId?.trim()) throw new Error("Proposal requires a non-empty agentId");
        const now = this.now();
        const op: ProposalOperation = input.operation ?? (input.originalText ? "replace" : "insert");
        const confidence = typeof input.confidence === "number" && Number.isFinite(input.confidence)
            ? Math.max(0, Math.min(1, input.confidence))
            : null;
        const record: ProposalRecord = {
            id: input.id?.trim() || generateProposalId(now),
            roomId: input.roomId.trim(),
            tenantId: input.tenantId?.trim() || "default",
            projectId: input.projectId?.trim() || "default",
            agentId: input.agentId.trim(),
            model: input.model?.trim() || null,
            runId: input.runId?.trim() || null,
            operation: op,
            anchor: input.anchor ? {...input.anchor} : null,
            range: input.range ? {from: Math.max(0, input.range.from), to: Math.max(0, input.range.to)} : null,
            originalText: input.originalText ?? "",
            proposedText: input.proposedText ?? "",
            rationale: (input.rationale ?? "").trim(),
            confidence,
            status: "pending",
            createdAt: now,
            updatedAt: now,
            reviewedBy: null,
            reviewedAt: null,
            reviewNote: null,
        };
        await this.sql.query(
            `INSERT INTO ${this.table} (
                id, room_id, tenant_id, project_id, agent_id, model, run_id,
                operation, anchor_json, range_json, original_text, proposed_text,
                rationale, confidence, status, created_at, updated_at
            ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10::jsonb,$11,$12,$13,$14,$15,$16,$17)`,
            [
                record.id,
                record.roomId,
                record.tenantId,
                record.projectId,
                record.agentId,
                record.model,
                record.runId,
                record.operation,
                record.anchor ? JSON.stringify(record.anchor) : null,
                record.range ? JSON.stringify(record.range) : null,
                record.originalText,
                record.proposedText,
                record.rationale,
                record.confidence,
                record.status,
                record.createdAt,
                record.updatedAt,
            ],
        );
        return cloneProposal(record);
    }

    async getProposal(roomId: string, proposalId: string): Promise<ProposalRecord | null> {
        const res = await this.sql.query<ProposalRow>(
            `SELECT * FROM ${this.table} WHERE room_id = $1 AND id = $2`,
            [roomId, proposalId],
        );
        return res.rows[0] ? rowToProposal(res.rows[0]) : null;
    }

    async listProposals(roomId?: string, options: ListProposalsOptions = {}): Promise<ProposalRecord[]> {
        const clauses: string[] = [];
        const params: unknown[] = [];
        if (roomId) {
            params.push(roomId);
            clauses.push(`room_id = $${params.length}`);
        }
        if (options.tenantId) {
            params.push(options.tenantId);
            clauses.push(`tenant_id = $${params.length}`);
        }
        if (options.status) {
            params.push(options.status);
            clauses.push(`status = $${params.length}`);
        }
        if (options.agentId) {
            params.push(options.agentId);
            clauses.push(`agent_id = $${params.length}`);
        }
        const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
        const limitSql = options.limit ? `LIMIT ${Math.max(1, Math.floor(options.limit))}` : "";
        const res = await this.sql.query<ProposalRow>(
            `SELECT * FROM ${this.table} ${where} ORDER BY created_at DESC, id ASC ${limitSql}`,
            params,
        );
        return res.rows.map(rowToProposal);
    }

    async reviewProposal(
        roomId: string,
        proposalId: string,
        decision: "accepted" | "rejected",
        input: ReviewProposalInput,
    ): Promise<ProposalRecord> {
        const existing = await this.getProposal(roomId, proposalId);
        if (!existing) throw new Error(`Proposal "${proposalId}" not found in room "${roomId}"`);
        if (existing.status !== "pending") {
            throw new Error(`Proposal "${proposalId}" is already ${existing.status}`);
        }
        const now = this.now();
        const reviewer = input.reviewer.trim() || "reviewer";
        const note = input.note?.trim() || null;
        const res = await this.sql.query<ProposalRow>(
            `UPDATE ${this.table}
             SET status = $3, updated_at = $4, reviewed_by = $5, reviewed_at = $4, review_note = $6
             WHERE room_id = $1 AND id = $2 AND status = 'pending'
             RETURNING *`,
            [roomId, proposalId, decision, now, reviewer, note],
        );
        if (!res.rows[0]) {
            throw new Error(`Proposal "${proposalId}" could not be transitioned from pending`);
        }
        return rowToProposal(res.rows[0]);
    }

    async revertProposal(roomId: string, proposalId: string, input: ReviewProposalInput): Promise<ProposalRecord> {
        const existing = await this.getProposal(roomId, proposalId);
        if (!existing) throw new Error(`Proposal "${proposalId}" not found in room "${roomId}"`);
        if (existing.status !== "accepted") {
            throw new Error(`Only accepted proposals can be reverted (current status: ${existing.status})`);
        }
        const now = this.now();
        const reviewer = input.reviewer.trim() || "reviewer";
        const note = input.note?.trim() || "Reverted accepted AI edit";
        const res = await this.sql.query<ProposalRow>(
            `UPDATE ${this.table}
             SET status = 'reverted', updated_at = $3, reviewed_by = $4, reviewed_at = $3, review_note = $5
             WHERE room_id = $1 AND id = $2 AND status = 'accepted'
             RETURNING *`,
            [roomId, proposalId, now, reviewer, note],
        );
        if (!res.rows[0]) {
            throw new Error(`Proposal "${proposalId}" could not be reverted`);
        }
        return rowToProposal(res.rows[0]);
    }
}

interface ProposalRow {
    id: string;
    room_id: string;
    tenant_id: string;
    project_id: string;
    agent_id: string;
    model: string | null;
    run_id: string | null;
    operation: ProposalOperation;
    anchor_json: AnchorRange | string | null;
    range_json: {from: number; to: number} | string | null;
    original_text: string;
    proposed_text: string;
    rationale: string;
    confidence: number | null;
    status: ProposalStatus;
    created_at: string | number;
    updated_at: string | number;
    reviewed_by: string | null;
    reviewed_at: string | number | null;
    review_note: string | null;
}

function parseJsonField<T>(val: T | string | null): T | null {
    if (val == null) return null;
    if (typeof val === "string") return JSON.parse(val) as T;
    return val;
}

function rowToProposal(row: ProposalRow): ProposalRecord {
    return {
        id: row.id,
        roomId: row.room_id,
        tenantId: row.tenant_id,
        projectId: row.project_id,
        agentId: row.agent_id,
        model: row.model,
        runId: row.run_id,
        operation: row.operation,
        anchor: parseJsonField<AnchorRange>(row.anchor_json),
        range: parseJsonField<{from: number; to: number}>(row.range_json),
        originalText: row.original_text,
        proposedText: row.proposed_text,
        rationale: row.rationale,
        confidence: row.confidence == null ? null : Number(row.confidence),
        status: row.status,
        createdAt: Number(row.created_at),
        updatedAt: Number(row.updated_at),
        reviewedBy: row.reviewed_by,
        reviewedAt: row.reviewed_at == null ? null : Number(row.reviewed_at),
        reviewNote: row.review_note,
    };
}
