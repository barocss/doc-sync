import type {HubCheckpoint} from "./hub.ts";
import type {DurableHubRecord} from "./staged.ts";
import type {StorageAdapter, StoredDocumentState} from "./storage.ts";

/** Minimal query result shape compatible with `pg`, `@neondatabase/serverless`, and custom SQL wrappers. */
export interface SqlQueryResult<Row = Record<string, unknown>> {
    rows: Row[];
}

/**
 * Runtime-agnostic SQL executor interface so `@barocss/doc-sync` retains zero
 * external runtime dependencies while integrating cleanly with Postgres drivers.
 */
export interface SqlExecutor {
    query<Row = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<SqlQueryResult<Row>>;
    /** Optional native transaction helper (falls back to `BEGIN`/`COMMIT`/`ROLLBACK` when omitted). */
    transaction?<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T>;
}

export interface PostgresStorageAdapterOptions {
    /** SQL executor connected to Postgres (e.g. a `pg.Pool` or Neon client wrapper). */
    sql: SqlExecutor;
    /** Optional table name prefix (default: `"doc_sync_"`). Only `[a-z0-9_]` characters are allowed. */
    tablePrefix?: string;
    /**
     * Acquire a per-document PostgreSQL transaction advisory lock (`pg_advisory_xact_lock(hashtext($1))`)
     * on writes and checkpoints to enforce strict single-writer serialization across multiple server pods.
     * Defaults to `false` for compatibility with lightweight SQL mocks; enabled by default in `cloud-server`.
     */
    advisoryLocks?: boolean;
}

const VALID_PREFIX = /^[a-z0-9_]+$/;

/** Generate idempotent DDL statements for the checkpoint and append-only WAL tables. */
export function buildPostgresStorageSchemaSql(tablePrefix = "doc_sync_"): string[] {
    assertValidPrefix(tablePrefix);
    const checkpoints = `${tablePrefix}checkpoints`;
    const records = `${tablePrefix}records`;
    return [
        `CREATE TABLE IF NOT EXISTS ${checkpoints} (
            doc_id TEXT PRIMARY KEY,
            epoch TEXT NOT NULL,
            server_seq BIGINT NOT NULL,
            payload JSONB NOT NULL,
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )`,
        `CREATE TABLE IF NOT EXISTS ${records} (
            doc_id TEXT NOT NULL,
            record_seq BIGSERIAL NOT NULL,
            payload JSONB NOT NULL,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            PRIMARY KEY (doc_id, record_seq)
        )`,
    ];
}

/** Default DDL statements using the `doc_sync_` table prefix. */
export const POSTGRES_STORAGE_SCHEMA_SQL: readonly string[] = Object.freeze(
    buildPostgresStorageSchemaSql("doc_sync_"),
);

/**
 * Postgres-backed `StorageAdapter` storing the latest checkpoint in
 * `${prefix}checkpoints` and trailing mutation records in `${prefix}records`.
 */
export class PostgresStorageAdapter implements StorageAdapter {
    private readonly sql: SqlExecutor;
    private readonly checkpointsTable: string;
    private readonly recordsTable: string;
    private readonly prefix: string;
    private readonly advisoryLocks: boolean;

    constructor(options: PostgresStorageAdapterOptions) {
        const prefix = options.tablePrefix ?? "doc_sync_";
        assertValidPrefix(prefix);
        this.sql = options.sql;
        this.prefix = prefix;
        this.checkpointsTable = `${prefix}checkpoints`;
        this.recordsTable = `${prefix}records`;
        this.advisoryLocks = Boolean(options.advisoryLocks);
    }

    /**
     * Execute a critical section serialized per `docId` across all server pods
     * via PostgreSQL's transaction-scoped advisory lock (`pg_advisory_xact_lock`).
     */
    async withDocumentLock<T>(docId: string, fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
        return this.runInTransaction(async tx => {
            await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`${this.prefix}:${docId}`]);
            return fn(tx);
        });
    }

    /** Create checkpoint and WAL tables if they do not already exist. */
    async ensureSchema(): Promise<void> {
        for (const statement of buildPostgresStorageSchemaSql(this.prefix)) {
            await this.sql.query(statement);
        }
    }

    async load(docId: string): Promise<StoredDocumentState | null> {
        const checkpointResult = await this.sql.query<{payload: HubCheckpoint | string}>(
            `SELECT payload FROM ${this.checkpointsTable} WHERE doc_id = $1`,
            [docId],
        );
        const recordsResult = await this.sql.query<{payload: DurableHubRecord | string}>(
            `SELECT payload FROM ${this.recordsTable} WHERE doc_id = $1 ORDER BY record_seq ASC`,
            [docId],
        );

        const checkpointRow = checkpointResult.rows[0];
        if (!checkpointRow && recordsResult.rows.length === 0) {
            return null;
        }

        const checkpoint = checkpointRow ? parseJsonPayload<HubCheckpoint>(checkpointRow.payload) : null;
        const records = recordsResult.rows.map(row => parseJsonPayload<DurableHubRecord>(row.payload));
        return {checkpoint, records};
    }

    async append(docId: string, record: DurableHubRecord): Promise<void> {
        if (this.advisoryLocks) {
            await this.withDocumentLock(docId, async tx => {
                await tx.query(
                    `INSERT INTO ${this.recordsTable} (doc_id, payload) VALUES ($1, $2::jsonb)`,
                    [docId, JSON.stringify(record)],
                );
            });
            return;
        }
        await this.sql.query(
            `INSERT INTO ${this.recordsTable} (doc_id, payload) VALUES ($1, $2::jsonb)`,
            [docId, JSON.stringify(record)],
        );
    }

    async saveCheckpoint(
        docId: string,
        checkpoint: HubCheckpoint,
        retainedRecords: DurableHubRecord[] = [],
    ): Promise<void> {
        const run = async (tx: SqlExecutor): Promise<void> => {
            if (this.advisoryLocks) {
                await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`${this.prefix}:${docId}`]);
            }
            const monotonicGuard = this.advisoryLocks
                ? ` WHERE EXCLUDED.server_seq >= ${this.checkpointsTable}.server_seq`
                : "";
            await tx.query(
                `INSERT INTO ${this.checkpointsTable} (doc_id, epoch, server_seq, payload, updated_at)
                 VALUES ($1, $2, $3, $4::jsonb, NOW())
                 ON CONFLICT (doc_id) DO UPDATE SET
                   epoch = EXCLUDED.epoch,
                   server_seq = EXCLUDED.server_seq,
                   payload = EXCLUDED.payload,
                   updated_at = NOW()${monotonicGuard}`,
                [docId, checkpoint.epoch, checkpoint.serverSeq, JSON.stringify(checkpoint)],
            );
            await tx.query(
                `DELETE FROM ${this.recordsTable} WHERE doc_id = $1`,
                [docId],
            );
            for (const record of retainedRecords) {
                await tx.query(
                    `INSERT INTO ${this.recordsTable} (doc_id, payload) VALUES ($1, $2::jsonb)`,
                    [docId, JSON.stringify(record)],
                );
            }
        };
        await this.runInTransaction(run);
    }

    async delete(docId: string): Promise<void> {
        await this.runInTransaction(async tx => {
            await tx.query(`DELETE FROM ${this.recordsTable} WHERE doc_id = $1`, [docId]);
            await tx.query(`DELETE FROM ${this.checkpointsTable} WHERE doc_id = $1`, [docId]);
        });
    }

    private async runInTransaction<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
        if (this.sql.transaction) {
            return this.sql.transaction(fn);
        }
        await this.sql.query("BEGIN");
        try {
            const result = await fn(this.sql);
            await this.sql.query("COMMIT");
            return result;
        } catch (error) {
            try {
                await this.sql.query("ROLLBACK");
            } catch {
                // Preserve original failure.
            }
            throw error;
        }
    }
}

function assertValidPrefix(prefix: string): void {
    if (!VALID_PREFIX.test(prefix)) {
        throw new Error(`Invalid Postgres tablePrefix "${prefix}": only [a-z0-9_] characters are allowed`);
    }
}

function parseJsonPayload<T>(payload: T | string): T {
    return typeof payload === "string" ? (JSON.parse(payload) as T) : structuredClone(payload);
}
