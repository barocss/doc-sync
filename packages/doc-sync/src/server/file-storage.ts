import {createHash} from "node:crypto";
import {mkdir, open, readFile, rename, rm} from "node:fs/promises";
import {join, resolve} from "node:path";
import type {HubCheckpoint} from "./hub.ts";
import type {DurableHubRecord} from "./staged.ts";
import type {StorageAdapter, StoredDocumentState} from "./storage.ts";

export interface FileStorageAdapterOptions {
    /** Directory where per-document checkpoint and WAL files are persisted. */
    dir: string;
    /** Call `fsync()` on every WAL append and atomic checkpoint write (default: `true`). */
    syncOnWrite?: boolean;
}

function docFileStem(docId: string): string {
    const safePrefix = docId.replace(/[^a-zA-Z0-9_-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 40) || "doc";
    const hash = createHash("sha256").update(docId).digest("hex").slice(0, 16);
    return `${safePrefix}_${hash}`;
}

async function atomicWriteFile(filePath: string, content: string, syncOnWrite: boolean): Promise<void> {
    const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now().toString(36)}.${Math.random().toString(36).slice(2, 8)}`;
    const handle = await open(tmpPath, "w", 0o600);
    try {
        await handle.writeFile(content, "utf8");
        if (syncOnWrite) {
            await handle.sync();
        }
    } finally {
        await handle.close();
    }
    await rename(tmpPath, filePath);
}

/**
 * Crash-safe Node.js filesystem `StorageAdapter`.
 *
 * Uses atomic write-temp -> fsync -> rename for checkpoints and WAL compaction,
 * fsynced append-only JSONL for trailing mutations, and recovers cleanly from
 * orphaned `.tmp` files or a torn trailing WAL line left by an abrupt process crash.
 */
export class FileStorageAdapter implements StorageAdapter {
    readonly dir: string;
    private readonly syncOnWrite: boolean;
    private readonly writeQueues = new Map<string, Promise<void>>();
    private dirEnsured = false;

    constructor(options: FileStorageAdapterOptions) {
        if (!options.dir?.trim()) {
            throw new Error("FileStorageAdapter requires a non-empty dir");
        }
        this.dir = resolve(options.dir);
        this.syncOnWrite = options.syncOnWrite ?? true;
    }

    private async ensureDir(): Promise<void> {
        if (this.dirEnsured) return;
        await mkdir(this.dir, {recursive: true});
        this.dirEnsured = true;
    }

    private paths(docId: string): {checkpointPath: string; walPath: string} {
        const stem = docFileStem(docId);
        return {
            checkpointPath: join(this.dir, `${stem}.checkpoint.json`),
            walPath: join(this.dir, `${stem}.wal.jsonl`),
        };
    }

    /** Serialize filesystem writes per document ID within this Node process. */
    private enqueue<T>(docId: string, fn: () => Promise<T>): Promise<T> {
        const prev = this.writeQueues.get(docId) ?? Promise.resolve();
        const next = prev.then(fn, fn);
        const tail = next.then(() => undefined, () => undefined);
        this.writeQueues.set(docId, tail);
        void tail.finally(() => {
            if (this.writeQueues.get(docId) === tail) {
                this.writeQueues.delete(docId);
            }
        });
        return next;
    }

    async load(docId: string): Promise<StoredDocumentState | null> {
        await this.ensureDir();
        const {checkpointPath, walPath} = this.paths(docId);

        let checkpoint: HubCheckpoint | null = null;
        try {
            const raw = await readFile(checkpointPath, "utf8");
            checkpoint = JSON.parse(raw) as HubCheckpoint;
        } catch (err) {
            if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
                throw err;
            }
        }

        const records: DurableHubRecord[] = [];
        try {
            const rawWal = await readFile(walPath, "utf8");
            const lines = rawWal.split("\n");
            for (let i = 0; i < lines.length; i += 1) {
                const line = lines[i].trim();
                if (!line) continue;
                try {
                    records.push(JSON.parse(line) as DurableHubRecord);
                } catch {
                    // Tolerate a torn/incomplete trailing WAL record left by a mid-write crash;
                    // corrupt interior records still fail fast.
                    const isTrailingLine = i === lines.length - 1 || (i === lines.length - 2 && lines[lines.length - 1] === "");
                    if (!isTrailingLine) {
                        throw new Error(`Corrupt interior WAL record at line ${i + 1} for doc "${docId}"`);
                    }
                }
            }
        } catch (err) {
            if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
                throw err;
            }
        }

        if (!checkpoint && records.length === 0) {
            return null;
        }
        return {checkpoint, records};
    }

    async append(docId: string, record: DurableHubRecord): Promise<void> {
        return this.enqueue(docId, async () => {
            await this.ensureDir();
            const {walPath} = this.paths(docId);
            const handle = await open(walPath, "a", 0o600);
            try {
                await handle.writeFile(`${JSON.stringify(record)}\n`, "utf8");
                if (this.syncOnWrite) {
                    await handle.sync();
                }
            } finally {
                await handle.close();
            }
        });
    }

    async saveCheckpoint(
        docId: string,
        checkpoint: HubCheckpoint,
        retainedRecords: DurableHubRecord[] = [],
    ): Promise<void> {
        return this.enqueue(docId, async () => {
            await this.ensureDir();
            const {checkpointPath, walPath} = this.paths(docId);
            await atomicWriteFile(checkpointPath, JSON.stringify(checkpoint), this.syncOnWrite);
            const walBody = retainedRecords.length > 0
                ? `${retainedRecords.map(r => JSON.stringify(r)).join("\n")}\n`
                : "";
            await atomicWriteFile(walPath, walBody, this.syncOnWrite);
        });
    }

    async delete(docId: string): Promise<void> {
        return this.enqueue(docId, async () => {
            const {checkpointPath, walPath} = this.paths(docId);
            await rm(checkpointPath, {force: true});
            await rm(walPath, {force: true});
        });
    }
}
