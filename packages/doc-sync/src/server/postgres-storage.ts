import type {BinaryDecodeOptions} from "../crdt/binary-codec.ts";
import {
    decodeBinaryDurableRecord,
    decodeBinaryHubCheckpoint,
    encodeBinaryDurableRecord,
    encodeBinaryHubCheckpoint,
    parsePostgresBytea,
} from "./binary-storage.ts";
import type {HubCheckpoint} from "./hub.ts";
import type {DurableHubRecord} from "./staged.ts";
import {RoomFencingError} from "./storage.ts";
import type {RoomOwnershipFence, RoomOwnershipLease, StorageAdapter, StoredDocumentState} from "./storage.ts";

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
    /**
     * Serialization format for checkpoints (default: `"json"`).
     * When `"binary"`, stores `"DSB1"` binary checkpoints in `payload_bin BYTEA` (cutting checkpoint size by 60–85%)
     * while transparently falling back to legacy JSONB `payload` rows during rolling upgrades.
     */
    checkpointEncoding?: "json" | "binary";
    /**
     * Serialization format for append-only WAL records (default: `"json"`).
     * When `"binary"`, stores `"DSB1"` binary records in `payload_bin BYTEA` (compressing 50k range deletes from 1.5 MB to < 64 B)
     * while transparently reading legacy JSONB `payload` rows during rolling upgrades.
     */
    walEncoding?: "json" | "binary";
    /** Optional safety bounds applied when decoding `"DSB1"` binary checkpoints or WAL records. */
    decodeOptions?: BinaryDecodeOptions;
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

/** Generate idempotent DDL statements adding `payload_bin BYTEA` columns for `"DSB1"` binary storage. */
export function buildPostgresBinaryStorageMigrationSql(tablePrefix = "doc_sync_"): string[] {
    assertValidPrefix(tablePrefix);
    const checkpoints = `${tablePrefix}checkpoints`;
    const records = `${tablePrefix}records`;
    return [
        `ALTER TABLE ${checkpoints} ADD COLUMN IF NOT EXISTS payload_bin BYTEA`,
        `ALTER TABLE ${records} ADD COLUMN IF NOT EXISTS payload_bin BYTEA`,
    ];
}

/** Default DDL statements using the `doc_sync_` table prefix. */
export const POSTGRES_STORAGE_SCHEMA_SQL: readonly string[] = Object.freeze(
    buildPostgresStorageSchemaSql("doc_sync_"),
);

/** Generate idempotent DDL statement for the monotonic multi-pod room ownership fence table. */
export function buildPostgresRoomFenceSchemaSql(tablePrefix = "doc_sync_"): string {
    assertValidPrefix(tablePrefix);
    const leases = `${tablePrefix}room_leases`;
    return `CREATE TABLE IF NOT EXISTS ${leases} (
        doc_id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        fencing_token BIGINT NOT NULL,
        acquired_at BIGINT NOT NULL,
        expires_at BIGINT NOT NULL
    )`;
}

export const POSTGRES_ROOM_FENCE_SCHEMA_SQL: string = buildPostgresRoomFenceSchemaSql("doc_sync_");

export interface PostgresRoomOwnershipFenceOptions {
    sql: SqlExecutor;
    tablePrefix?: string;
    now?: () => number;
}

interface RoomLeaseRow {
    doc_id: string;
    owner_id: string;
    fencing_token: number | string;
    acquired_at: number | string;
    expires_at: number | string;
}

/**
 * PostgreSQL-backed `RoomOwnershipFence` using atomic compare-and-set transactions
 * and monotonically increasing `fencing_token` values across horizontally scaled pods.
 */
export class PostgresRoomOwnershipFence implements RoomOwnershipFence {
    private readonly sql: SqlExecutor;
    private readonly table: string;
    private readonly now: () => number;

    constructor(options: PostgresRoomOwnershipFenceOptions) {
        const prefix = options.tablePrefix ?? "doc_sync_";
        assertValidPrefix(prefix);
        this.sql = options.sql;
        this.table = `${prefix}room_leases`;
        this.now = options.now ?? Date.now;
    }

    async ensureSchema(): Promise<void> {
        const prefix = this.table.slice(0, -"room_leases".length);
        await this.sql.query(buildPostgresRoomFenceSchemaSql(prefix));
    }

    async acquire(docId: string, ownerId: string, ttlMs: number): Promise<RoomOwnershipLease> {
        const now = this.now();
        const safeTtl = Math.max(1, Math.floor(ttlMs));
        const expiresAt = now + safeTtl;

        return runSqlTransaction(this.sql, async tx => {
            const existing = await tx.query<RoomLeaseRow>(
                `SELECT doc_id, owner_id, fencing_token, acquired_at, expires_at FROM ${this.table} WHERE doc_id = $1`,
                [docId],
            );
            const row = existing.rows[0];
            if (!row) {
                await tx.query(
                    `INSERT INTO ${this.table} (doc_id, owner_id, fencing_token, acquired_at, expires_at) VALUES ($1, $2, $3, $4, $5)`,
                    [docId, ownerId, 1, now, expiresAt],
                );
                return {docId, ownerId, fencingToken: 1, acquiredAt: now, expiresAt};
            }

            const currentOwner = row.owner_id;
            const currentToken = Number(row.fencing_token);
            const currentExpires = Number(row.expires_at);
            const currentAcquired = Number(row.acquired_at);

            if (currentOwner !== ownerId && currentExpires > now) {
                throw new RoomFencingError(docId, ownerId, currentOwner, currentToken);
            }

            if (currentOwner === ownerId && currentExpires > now) {
                await tx.query(
                    `UPDATE ${this.table} SET expires_at = $1 WHERE doc_id = $2 AND fencing_token = $3`,
                    [expiresAt, docId, currentToken],
                );
                return {
                    docId,
                    ownerId,
                    fencingToken: currentToken,
                    acquiredAt: currentAcquired,
                    expiresAt,
                };
            }

            const nextToken = currentToken + 1;
            await tx.query(
                `UPDATE ${this.table} SET owner_id = $1, fencing_token = $2, acquired_at = $3, expires_at = $4 WHERE doc_id = $5`,
                [ownerId, nextToken, now, expiresAt, docId],
            );
            return {
                docId,
                ownerId,
                fencingToken: nextToken,
                acquiredAt: now,
                expiresAt,
            };
        });
    }

    async validate(docId: string, ownerId: string, fencingToken: number, ttlMs = 30_000): Promise<RoomOwnershipLease> {
        const now = this.now();
        const nextExpires = now + Math.max(1, Math.floor(ttlMs));

        return runSqlTransaction(this.sql, async tx => {
            const existing = await tx.query<RoomLeaseRow>(
                `SELECT doc_id, owner_id, fencing_token, acquired_at, expires_at FROM ${this.table} WHERE doc_id = $1`,
                [docId],
            );
            const row = existing.rows[0];
            if (!row || row.owner_id !== ownerId || Number(row.fencing_token) !== fencingToken) {
                throw new RoomFencingError(
                    docId,
                    ownerId,
                    row?.owner_id ?? null,
                    row ? Number(row.fencing_token) : fencingToken,
                );
            }
            const expiresAt = Math.max(Number(row.expires_at), nextExpires);
            await tx.query(
                `UPDATE ${this.table} SET expires_at = $1 WHERE doc_id = $2 AND fencing_token = $3`,
                [expiresAt, docId, fencingToken],
            );
            return {
                docId,
                ownerId,
                fencingToken,
                acquiredAt: Number(row.acquired_at),
                expiresAt,
            };
        });
    }

    async release(docId: string, ownerId: string, fencingToken: number): Promise<void> {
        await this.sql.query(
            `UPDATE ${this.table} SET expires_at = 0 WHERE doc_id = $1 AND owner_id = $2 AND fencing_token = $3`,
            [docId, ownerId, fencingToken],
        );
    }
}

/**
 * Postgres-backed `StorageAdapter` storing the latest checkpoint in
 * `${prefix}checkpoints` and trailing mutation records in `${prefix}records`.
 * Supports both JSONB and `"DSB1"` binary (`BYTEA`) checkpoints/WAL with transparent rolling-upgrade fallback.
 */
export class PostgresStorageAdapter implements StorageAdapter {
    private readonly sql: SqlExecutor;
    private readonly checkpointsTable: string;
    private readonly recordsTable: string;
    private readonly prefix: string;
    private readonly advisoryLocks: boolean;
    private readonly checkpointEncoding: "json" | "binary";
    private readonly walEncoding: "json" | "binary";
    private readonly decodeOptions?: BinaryDecodeOptions;

    constructor(options: PostgresStorageAdapterOptions) {
        const prefix = options.tablePrefix ?? "doc_sync_";
        assertValidPrefix(prefix);
        this.sql = options.sql;
        this.prefix = prefix;
        this.checkpointsTable = `${prefix}checkpoints`;
        this.recordsTable = `${prefix}records`;
        this.advisoryLocks = Boolean(options.advisoryLocks);
        this.checkpointEncoding = options.checkpointEncoding ?? "json";
        this.walEncoding = options.walEncoding ?? "json";
        this.decodeOptions = options.decodeOptions;
    }

    /**
     * Execute a critical section serialized per `docId` across all server pods
     * via PostgreSQL's transaction-scoped advisory lock (`pg_advisory_xact_lock`).
     */
    async withDocumentLock<T>(docId: string, fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
        return runSqlTransaction(this.sql, async tx => {
            await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`${this.prefix}:${docId}`]);
            return fn(tx);
        });
    }

    /** Create checkpoint and WAL tables (plus `payload_bin BYTEA` columns when binary encoding is active). */
    async ensureSchema(): Promise<void> {
        for (const statement of buildPostgresStorageSchemaSql(this.prefix)) {
            await this.sql.query(statement);
        }
        if (this.checkpointEncoding === "binary" || this.walEncoding === "binary") {
            for (const migration of buildPostgresBinaryStorageMigrationSql(this.prefix)) {
                await this.sql.query(migration);
            }
        }
    }

    async load(docId: string): Promise<StoredDocumentState | null> {
        const checkpointResult = this.checkpointEncoding === "binary"
            ? await this.sql.query<{payload: HubCheckpoint | string; payload_bin?: unknown}>(
                `SELECT payload, payload_bin FROM ${this.checkpointsTable} WHERE doc_id = $1`,
                [docId],
            )
            : await this.sql.query<{payload: HubCheckpoint | string; payload_bin?: undefined}>(
                `SELECT payload FROM ${this.checkpointsTable} WHERE doc_id = $1`,
                [docId],
            );

        const recordsResult = this.walEncoding === "binary"
            ? await this.sql.query<{payload: DurableHubRecord | string; payload_bin?: unknown}>(
                `SELECT payload, payload_bin FROM ${this.recordsTable} WHERE doc_id = $1 ORDER BY record_seq ASC`,
                [docId],
            )
            : await this.sql.query<{payload: DurableHubRecord | string; payload_bin?: undefined}>(
                `SELECT payload FROM ${this.recordsTable} WHERE doc_id = $1 ORDER BY record_seq ASC`,
                [docId],
            );

        const checkpointRow = checkpointResult.rows[0];
        if (!checkpointRow && recordsResult.rows.length === 0) {
            return null;
        }

        let checkpoint: HubCheckpoint | null = null;
        if (checkpointRow) {
            const bin = parsePostgresBytea(checkpointRow.payload_bin);
            checkpoint = bin
                ? decodeBinaryHubCheckpoint(bin, this.decodeOptions)
                : parseJsonPayload<HubCheckpoint>(checkpointRow.payload);
        }

        const records = recordsResult.rows.map(row => {
            const bin = parsePostgresBytea(row.payload_bin);
            return bin
                ? decodeBinaryDurableRecord(bin, this.decodeOptions)
                : parseJsonPayload<DurableHubRecord>(row.payload);
        });

        return {checkpoint, records};
    }

    private async insertWalRecord(tx: SqlExecutor, docId: string, record: DurableHubRecord): Promise<void> {
        if (this.walEncoding === "binary") {
            const binaryRecord = encodeBinaryDurableRecord(record);
            const meta = JSON.stringify({
                format: "dsb1-hub-record-v1",
                byteLength: binaryRecord.byteLength,
            });
            await tx.query(
                `INSERT INTO ${this.recordsTable} (doc_id, payload, payload_bin) VALUES ($1, $2::jsonb, $3)`,
                [docId, meta, binaryRecord],
            );
            return;
        }
        await tx.query(
            `INSERT INTO ${this.recordsTable} (doc_id, payload) VALUES ($1, $2::jsonb)`,
            [docId, JSON.stringify(record)],
        );
    }

    async append(docId: string, record: DurableHubRecord): Promise<void> {
        if (this.advisoryLocks) {
            await this.withDocumentLock(docId, async tx => {
                await this.insertWalRecord(tx, docId, record);
            });
            return;
        }
        await this.insertWalRecord(this.sql, docId, record);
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

            if (this.checkpointEncoding === "binary") {
                const binaryCheckpoint = encodeBinaryHubCheckpoint(checkpoint);
                const descriptor = JSON.stringify({
                    format: "dsb1-hub-checkpoint-v1",
                    epoch: checkpoint.epoch,
                    serverSeq: checkpoint.serverSeq,
                    schemaVersion: checkpoint.schemaVersion,
                    byteLength: binaryCheckpoint.byteLength,
                });
                await tx.query(
                    `INSERT INTO ${this.checkpointsTable} (doc_id, epoch, server_seq, payload, payload_bin, updated_at)
                     VALUES ($1, $2, $3, $4::jsonb, $5, NOW())
                     ON CONFLICT (doc_id) DO UPDATE SET
                       epoch = EXCLUDED.epoch,
                       server_seq = EXCLUDED.server_seq,
                       payload = EXCLUDED.payload,
                       payload_bin = EXCLUDED.payload_bin,
                       updated_at = NOW()${monotonicGuard}`,
                    [docId, checkpoint.epoch, checkpoint.serverSeq, descriptor, binaryCheckpoint],
                );
            } else {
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
            }

            await tx.query(
                `DELETE FROM ${this.recordsTable} WHERE doc_id = $1`,
                [docId],
            );
            for (const record of retainedRecords) {
                await this.insertWalRecord(tx, docId, record);
            }
        };
        await runSqlTransaction(this.sql, run);
    }

    async delete(docId: string): Promise<void> {
        await runSqlTransaction(this.sql, async tx => {
            await tx.query(`DELETE FROM ${this.recordsTable} WHERE doc_id = $1`, [docId]);
            await tx.query(`DELETE FROM ${this.checkpointsTable} WHERE doc_id = $1`, [docId]);
        });
    }
}

async function runSqlTransaction<T>(sql: SqlExecutor, fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
    if (sql.transaction) {
        return sql.transaction(fn);
    }
    await sql.query("BEGIN");
    try {
        const result = await fn(sql);
        await sql.query("COMMIT");
        return result;
    } catch (error) {
        try {
            await sql.query("ROLLBACK");
        } catch {
            // Preserve original failure.
        }
        throw error;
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
