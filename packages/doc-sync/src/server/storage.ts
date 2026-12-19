import {Doc} from "../crdt/doc.ts";
import {diffModels} from "../crdt/model.ts";
import type {NodeJSON} from "../crdt/model.ts";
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

/** Monotonic single-owner room lease record preventing multi-pod split-brain writes. */
export interface RoomOwnershipLease {
    docId: string;
    ownerId: string;
    fencingToken: number;
    acquiredAt: number;
    expiresAt: number;
}

/**
 * Error thrown when another server pod holds an active lease or has superseded
 * this pod's `fencingToken` for a given `docId`.
 */
export class RoomFencingError extends Error {
    readonly status = 409 as const;
    readonly code = "room_fenced" as const;
    readonly docId: string;
    readonly ownerId: string;
    readonly currentOwnerId: string | null;
    readonly fencingToken: number;

    constructor(
        docId: string,
        ownerId: string,
        currentOwnerId: string | null,
        fencingToken: number,
        message?: string,
    ) {
        super(
            message ??
                `Room "${docId}" ownership fenced off for pod "${ownerId}" (active owner: "${currentOwnerId ?? "none"}", token: ${fencingToken})`,
        );
        this.name = "RoomFencingError";
        this.docId = docId;
        this.ownerId = ownerId;
        this.currentOwnerId = currentOwnerId;
        this.fencingToken = fencingToken;
    }
}

/**
 * Distributed room ownership fence issuing strictly monotonic `fencingToken` values
 * so stale or paused pods cannot append divergent WAL records after lease failover.
 */
export interface RoomOwnershipFence {
    /** Acquire or renew exclusive ownership of `docId` for `ownerId`. */
    acquire(docId: string, ownerId: string, ttlMs: number): Promise<RoomOwnershipLease>;
    /** Validate that `ownerId` still holds `fencingToken` (and extend lease TTL when `ttlMs` is provided). */
    validate(docId: string, ownerId: string, fencingToken: number, ttlMs?: number): Promise<RoomOwnershipLease>;
    /** Release ownership if and only if `ownerId` still holds `fencingToken`. */
    release(docId: string, ownerId: string, fencingToken: number): Promise<void>;
}

/** In-memory `RoomOwnershipFence` reference implementation for tests and multi-store simulations. */
export class MemoryRoomOwnershipFence implements RoomOwnershipFence {
    private readonly now: () => number;
    private readonly leases = new Map<string, RoomOwnershipLease>();
    private readonly maxTokens = new Map<string, number>();

    constructor(options: {now?: () => number} = {}) {
        this.now = options.now ?? Date.now;
    }

    async acquire(docId: string, ownerId: string, ttlMs: number): Promise<RoomOwnershipLease> {
        const now = this.now();
        const safeTtl = Math.max(1, Math.floor(ttlMs));
        const current = this.leases.get(docId);
        if (current && current.ownerId !== ownerId && current.expiresAt > now) {
            throw new RoomFencingError(docId, ownerId, current.ownerId, current.fencingToken);
        }
        if (current && current.ownerId === ownerId && current.expiresAt > now) {
            const renewed: RoomOwnershipLease = {...current, expiresAt: now + safeTtl};
            this.leases.set(docId, renewed);
            return {...renewed};
        }
        const nextToken = (this.maxTokens.get(docId) ?? 0) + 1;
        this.maxTokens.set(docId, nextToken);
        const lease: RoomOwnershipLease = {
            docId,
            ownerId,
            fencingToken: nextToken,
            acquiredAt: now,
            expiresAt: now + safeTtl,
        };
        this.leases.set(docId, lease);
        return {...lease};
    }

    async validate(docId: string, ownerId: string, fencingToken: number, ttlMs = 30_000): Promise<RoomOwnershipLease> {
        const now = this.now();
        const current = this.leases.get(docId);
        if (!current || current.ownerId !== ownerId || current.fencingToken !== fencingToken) {
            throw new RoomFencingError(docId, ownerId, current?.ownerId ?? null, current?.fencingToken ?? fencingToken);
        }
        const renewed: RoomOwnershipLease = {
            ...current,
            expiresAt: Math.max(current.expiresAt, now + Math.max(1, Math.floor(ttlMs))),
        };
        this.leases.set(docId, renewed);
        return {...renewed};
    }

    async release(docId: string, ownerId: string, fencingToken: number): Promise<void> {
        const current = this.leases.get(docId);
        if (current && current.ownerId === ownerId && current.fencingToken === fencingToken) {
            this.leases.delete(docId);
        }
    }

    /** Inspect current lease for diagnostics and tests. */
    inspect(docId: string): RoomOwnershipLease | null {
        const current = this.leases.get(docId);
        return current ? {...current} : null;
    }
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
    /**
     * Optional distributed room ownership fence enforcing single-pod room ownership
     * with monotonic fencing tokens across horizontally scaled server pods.
     */
    fence?: RoomOwnershipFence;
    /** Unique identifier for this pod / store instance (defaults to a fresh UUID). */
    ownerId?: string;
    /** Lease TTL in milliseconds when `fence` is configured (default: `30_000`). */
    leaseTtlMs?: number;
};

/**
 * Coordinates serialized durable writes, automatic checkpointing, log prefix truncation,
 * monotonic room ownership fencing, and epoch-preserving restarts over any StorageAdapter.
 */
export class DurableHubStore {
    readonly ownerId: string;
    private readonly adapter: StorageAdapter;
    private readonly compactEvery: number;
    private readonly fence?: RoomOwnershipFence;
    private readonly leaseTtlMs: number;
    private readonly hubs = new Map<string, DocHub>();
    private readonly tailCounts = new Map<string, number>();
    private readonly fencingTokens = new Map<string, number>();
    private readonly queues = new Map<string, Promise<void>>();

    constructor(adapter: StorageAdapter, options: DurableHubStoreOptions = {}) {
        const compactEvery = options.compactEvery ?? 64;
        if (compactEvery !== Infinity && (!Number.isSafeInteger(compactEvery) || compactEvery < 0)) {
            throw new Error("compactEvery must be a non-negative safe integer or Infinity");
        }
        this.adapter = adapter;
        this.compactEvery = compactEvery;
        this.fence = options.fence;
        this.ownerId = options.ownerId?.trim() || `pod_${crypto.randomUUID()}`;
        this.leaseTtlMs = Math.max(100, Math.floor(options.leaseTtlMs ?? 30_000));
    }

    /** Inspect an already-open in-memory `DocHub` without opening from durable storage. */
    peek(docId: string): DocHub | undefined {
        return this.hubs.get(docId);
    }

    /** Return the active monotonic `fencingToken` held for `docId`, or `null` if unleased. */
    fencingToken(docId: string): number | null {
        return this.fencingTokens.get(docId) ?? null;
    }

    private evictUnlocked(docId: string): void {
        this.hubs.delete(docId);
        this.tailCounts.delete(docId);
        this.fencingTokens.delete(docId);
    }

    private async assertFenceUnlocked(docId: string): Promise<void> {
        if (!this.fence) return;
        const token = this.fencingTokens.get(docId);
        if (token === undefined) {
            this.evictUnlocked(docId);
            throw new RoomFencingError(docId, this.ownerId, null, 0);
        }
        try {
            await this.fence.validate(docId, this.ownerId, token, this.leaseTtlMs);
        } catch (error) {
            if (error instanceof RoomFencingError) {
                this.evictUnlocked(docId);
            }
            throw error;
        }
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
            if (existing) {
                await this.assertFenceUnlocked(docId);
                return existing;
            }

            let acquiredToken: number | null = null;
            if (this.fence) {
                const lease = await this.fence.acquire(docId, this.ownerId, this.leaseTtlMs);
                acquiredToken = lease.fencingToken;
            }

            try {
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
                if (acquiredToken !== null) {
                    this.fencingTokens.set(docId, acquiredToken);
                }
                return hub;
            } catch (error) {
                if (this.fence && acquiredToken !== null) {
                    await this.fence.release(docId, this.ownerId, acquiredToken).catch(() => undefined);
                }
                throw error;
            }
        });
    }

    /**
     * Execute one hub mutation durably: validate fence -> prepare -> persist record -> commit in memory.
     * If `compactEvery` is reached, atomically saves a new checkpoint and truncates the log.
     */
    async mutate<T>(docId: string, apply: (hub: DocHub) => T): Promise<T> {
        return this.serialize(docId, async () => {
            const hub = this.hubs.get(docId);
            if (!hub) throw new Error(`Document "${docId}" is not open`);
            await this.assertFenceUnlocked(docId);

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

    /**
     * Atomically diff and apply a rich CRDT `NodeJSON` model onto `docId`, preserving
     * connected peers' sequence counters and broadcasting the resulting CRDT ops live.
     */
    async restoreModel(
        docId: string,
        targetModel: NodeJSON,
        options: {actor?: string; hubOptions?: HubOptions} = {},
    ): Promise<{changed: boolean; opCount: number; serverSeq: number}> {
        await this.open(docId, options.hubOptions);
        const actor = options.actor?.trim() || "~version-restore";
        return this.mutate(docId, hub => {
            const schema = hub.getSchema();
            if (!schema) {
                throw new Error(`Cannot restore rich model on schema-free document "${docId}"`);
            }
            const currentModel = hub.doc.toJSON();
            const edits = diffModels(schema, currentModel, targetModel);
            if (edits.length === 0) {
                return {changed: false, opCount: 0, serverSeq: hub.serverSeq};
            }
            const staging = Doc.fromSnapshot(actor, hub.doc.snapshot(), schema);
            const {ops} = staging.edit(edits);
            if (ops.length === 0) {
                return {changed: false, opCount: 0, serverSeq: hub.serverSeq};
            }
            const envelope = hub.submit({actor, seq: hub.nextSeq(actor), ops});
            return {
                changed: Boolean(envelope),
                opCount: ops.length,
                serverSeq: envelope?.serverSeq ?? hub.serverSeq,
            };
        });
    }

    /** Persist a fresh checkpoint and truncate the in-memory and stored log prefix. */
    async compact(docId: string): Promise<{checkpoint: HubCheckpoint; truncated: number}> {
        return this.serialize(docId, async () => {
            const hub = this.hubs.get(docId);
            if (!hub) throw new Error(`Document "${docId}" is not open`);
            await this.assertFenceUnlocked(docId);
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
            await this.assertFenceUnlocked(docId);
            const next = new DocHub({schema: hub.getSchema(), generation});
            const checkpoint = next.checkpoint();
            await this.adapter.saveCheckpoint(docId, checkpoint, []);
            hub.reset(generation);
            hub.epoch = checkpoint.epoch;
            this.tailCounts.set(docId, 0);
            return checkpoint;
        });
    }

    /** Evict an open hub from memory and release any held ownership lease without deleting durable storage. */
    async close(docId: string): Promise<void> {
        await this.serialize(docId, async () => {
            const token = this.fencingTokens.get(docId);
            this.evictUnlocked(docId);
            if (this.fence && token !== undefined) {
                await this.fence.release(docId, this.ownerId, token);
            }
        });
    }

    /** Close all open hubs in this store and release all held ownership leases for graceful pod shutdown. */
    async closeAll(): Promise<void> {
        const docIds = new Set<string>([
            ...this.hubs.keys(),
            ...this.fencingTokens.keys(),
            ...this.queues.keys(),
        ]);
        await Promise.all([...docIds].map(docId => this.close(docId)));
    }
}
