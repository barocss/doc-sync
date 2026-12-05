import {schemaVersion} from "../crdt/schema-version.ts";
import {DocHub} from "./hub.ts";
import {prepareDurableMutation} from "./staged.ts";
import type {HubCheckpoint, HubOptions} from "./hub.ts";
import type {DurableHubRecord} from "./staged.ts";

/** Persisted representation of a single document: optional checkpoint + trailing mutation log. */
export type StoredDocumentState = {
    checkpoint: HubCheckpoint | null;
    records: DurableHubRecord[];
};

/**
 * Runtime-agnostic storage contract for durable DocHub persistence.
 * Implementations can target SQLite, Postgres, Cloudflare Durable Object storage,
 * or atomic local files without coupling DocHub to any specific I/O runtime.
 */
export interface StorageAdapter {
    /** Load the latest checkpoint and any trailing records appended after it. */
    load(docId: string): Promise<StoredDocumentState | null>;
    /** Durably append one mutation record to the document tail log. */
    append(docId: string, record: DurableHubRecord): Promise<void>;
    /**
     * Atomically install a new checkpoint and replace the tail log with `retainedRecords`
     * (usually empty when the checkpoint captures the latest serverSeq).
     */
    saveCheckpoint(docId: string, checkpoint: HubCheckpoint, retainedRecords?: DurableHubRecord[]): Promise<void>;
    /** Optional cleanup for deleted documents. */
    delete?(docId: string): Promise<void>;
}

/** In-memory StorageAdapter reference implementation for tests and single-process apps. */
export class MemoryStorageAdapter implements StorageAdapter {
    private readonly docs = new Map<string, StoredDocumentState>();

    async load(docId: string): Promise<StoredDocumentState | null> {
        const state = this.docs.get(docId);
        return state ? structuredClone(state) : null;
    }

    async append(docId: string, record: DurableHubRecord): Promise<void> {
        const state = this.docs.get(docId) ?? {checkpoint: null, records: []};
        state.records.push(structuredClone(record));
        this.docs.set(docId, state);
    }

    async saveCheckpoint(docId: string, checkpoint: HubCheckpoint, retainedRecords: DurableHubRecord[] = []): Promise<void> {
        this.docs.set(docId, {
            checkpoint: structuredClone(checkpoint),
            records: structuredClone(retainedRecords),
        });
    }

    async delete(docId: string): Promise<void> {
        this.docs.delete(docId);
    }

    /** Inspect current tail length (useful for diagnostics and tests). */
    tailLength(docId: string): number {
        return this.docs.get(docId)?.records.length ?? 0;
    }
}

/** Replay one persisted DurableHubRecord onto an open DocHub during recovery. */
export function replayDurableRecord(hub: DocHub, record: DurableHubRecord): void {
    if ("conditionalSeal" in record) {
        hub.replayConditionalSeal(record.conditionalSeal);
        return;
    }
    if ("recoveryPin" in record) {
        hub.replayRecoveryPin(record.recoveryPin);
        return;
    }
    if ("schema" in record) {
        if (hub.schemaVersion !== record.schema.from || schemaVersion(record.schema.schema) !== record.schema.to) {
            throw new Error("Stored schema transition does not match the active hub schema");
        }
        hub.transitionSchema(record.schema.schema, {
            epoch: hub.epoch,
            serverSeq: hub.serverSeq,
            schemaVersion: record.schema.from,
        });
        return;
    }
    if ("gc" in record) {
        if (!Number.isSafeInteger(record.gc) || record.gc < 0 || record.gc > hub.serverSeq) {
            throw new Error("Invalid stored GC frontier");
        }
        hub.replayGc(record.gc);
        return;
    }
    const base = record.conditionalBase;
    if (base && (typeof base.epoch !== "string" || !base.epoch || !Number.isSafeInteger(base.serverSeq) ||
        base.serverSeq !== hub.serverSeq || base.schemaVersion !== hub.schemaVersion)) {
        throw new Error("Invalid stored conditional base");
    }
    if (!hub.submit(record.change, base)) {
        throw new Error("Duplicate stored change during replay");
    }
}

export type DurableHubStoreOptions = {
    /**
     * Automatically save a checkpoint and truncate the log prefix after this many
     * tail records have been appended since the last checkpoint. Set to 0 or Infinity
     * to disable automatic compaction.
     */
    compactEvery?: number;
};

/**
 * Coordinates serialized durable writes, automatic checkpointing, log prefix truncation,
 * and epoch-preserving restarts over any StorageAdapter.
 */
export class DurableHubStore {
    private readonly adapter: StorageAdapter;
    private readonly compactEvery: number;
    private readonly hubs = new Map<string, DocHub>();
    private readonly tailCounts = new Map<string, number>();
    private readonly queues = new Map<string, Promise<void>>();

    constructor(adapter: StorageAdapter, options: DurableHubStoreOptions = {}) {
        const compactEvery = options.compactEvery ?? 64;
        if (compactEvery !== Infinity && (!Number.isSafeInteger(compactEvery) || compactEvery < 0)) {
            throw new Error("compactEvery must be a non-negative safe integer or Infinity");
        }
        this.adapter = adapter;
        this.compactEvery = compactEvery;
    }

    private serialize<T>(docId: string, fn: () => T | Promise<T>): Promise<T> {
        const result = (this.queues.get(docId) ?? Promise.resolve()).then(fn);
        const done = result.then(() => undefined, () => undefined);
        this.queues.set(docId, done);
        void done.then(() => {
            if (this.queues.get(docId) === done) this.queues.delete(docId);
        });
        return result;
    }

    private attachDurableGuards(hub: DocHub): void {
        const directMutationError = () => {
            throw new Error("DurableHubStore manages persistence; run mutations through store.mutate()");
        };
        hub.onAppend = directMutationError;
        hub.onRecoveryPin = directMutationError;
        hub.onSchemaChange = directMutationError;
        hub.onConditionalSeal = directMutationError;
    }

    /**
     * Open a document from storage or initialize a new durable document.
     * Restores the persisted `epoch` when a checkpoint exists so disconnected peers
     * with pending edits can reconnect without an epoch reset.
     */
    async open(docId: string, options: HubOptions = {}): Promise<DocHub> {
        return this.serialize(docId, async () => {
            const existing = this.hubs.get(docId);
            if (existing) return existing;

            const stored = await this.adapter.load(docId);
            let hub: DocHub;
            let tailCount = 0;

            if (stored?.checkpoint) {
                hub = DocHub.fromCheckpoint(stored.checkpoint, options);
                for (const record of stored.records) {
                    replayDurableRecord(hub, record);
                }
                tailCount = stored.records.length;
            } else if (stored) {
                hub = new DocHub({...options, generation: options.generation ?? crypto.randomUUID()});
                for (const record of stored.records) {
                    replayDurableRecord(hub, record);
                }
                tailCount = stored.records.length;
            } else {
                hub = new DocHub({...options, generation: options.generation ?? crypto.randomUUID()});
                await this.adapter.saveCheckpoint(docId, hub.checkpoint(), []);
                tailCount = 0;
            }

            this.attachDurableGuards(hub);
            this.hubs.set(docId, hub);
            this.tailCounts.set(docId, tailCount);
            return hub;
        });
    }

    /**
     * Execute one hub mutation durably: prepare -> persist record -> commit in memory.
     * If `compactEvery` is reached, atomically saves a new checkpoint and truncates the log.
     */
    async mutate<T>(docId: string, apply: (hub: DocHub) => T): Promise<T> {
        return this.serialize(docId, async () => {
            const hub = this.hubs.get(docId);
            if (!hub) throw new Error(`Document "${docId}" is not open`);

            const prepared = prepareDurableMutation(hub, () => apply(hub));
            if (prepared.status === "done") return prepared.result;

            await this.adapter.append(docId, prepared.record);
            const result = prepared.commit();
            const nextTail = (this.tailCounts.get(docId) ?? 0) + 1;
            this.tailCounts.set(docId, nextTail);

            if (this.compactEvery > 0 && nextTail >= this.compactEvery) {
                await this.compactUnlocked(docId, hub);
            }
            return result;
        });
    }

    /** Persist a fresh checkpoint and truncate the in-memory and stored log prefix. */
    async compact(docId: string): Promise<{checkpoint: HubCheckpoint; truncated: number}> {
        return this.serialize(docId, async () => {
            const hub = this.hubs.get(docId);
            if (!hub) throw new Error(`Document "${docId}" is not open`);
            return this.compactUnlocked(docId, hub);
        });
    }

    private async compactUnlocked(docId: string, hub: DocHub): Promise<{checkpoint: HubCheckpoint; truncated: number}> {
        const checkpoint = hub.checkpoint();
        await this.adapter.saveCheckpoint(docId, checkpoint, []);
        const {truncated} = hub.truncateLog(checkpoint.serverSeq);
        this.tailCounts.set(docId, 0);
        return {checkpoint, truncated};
    }

    /** Reset a document durably with a new generation and epoch. */
    async reset(docId: string, generation: string = crypto.randomUUID()): Promise<HubCheckpoint> {
        return this.serialize(docId, async () => {
            const hub = this.hubs.get(docId);
            if (!hub) throw new Error(`Document "${docId}" is not open`);
            const next = new DocHub({schema: hub.getSchema(), generation});
            const checkpoint = next.checkpoint();
            await this.adapter.saveCheckpoint(docId, checkpoint, []);
            hub.reset(generation);
            hub.epoch = checkpoint.epoch;
            this.tailCounts.set(docId, 0);
            return checkpoint;
        });
    }

    /** Evict an open hub from memory without deleting durable storage. */
    async close(docId: string): Promise<void> {
        await this.serialize(docId, () => {
            this.hubs.delete(docId);
            this.tailCounts.delete(docId);
        });
    }
}
