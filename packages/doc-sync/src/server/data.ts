import {DocHub} from "./hub.ts";
import type {HubOptions} from "./hub.ts";
import {Doc} from "../crdt/doc.ts";
import type {NodeJSON} from "../crdt/model.ts";
import type {Schema} from "../crdt/schema.ts";
import type {Change, Envelope} from "../sync/protocol.ts";
import {schemaVersion} from "../crdt/schema-version.ts";
import {createDataSchema} from "../data/schema.ts";
import {validateDataChange, validateDataPayload} from "../data/admission.ts";

export interface DataCompactionPolicy {
    /** Enable identity-aware tombstone compaction on `DataHub.compactData()` / `gc()`. */
    enabled?: boolean;
    /** Maximum live entries/containers allowed per document before admission rejects writes (default: unlimited). */
    maxLiveNodes?: number;
    /** Maximum retained deleted IDs before compaction trims oldest unreferenced tombstones (default: 50_000). */
    maxRetainedDeletedIds?: number;
}

export interface DataCompactionState {
    retainedDeletedIds: string[];
    compactionCount: number;
    lastCompactedSeq: number;
}

export interface DataCompactionResult {
    compacted: boolean;
    serverSeq: number;
    liveNodes: number;
    referencedIds: number;
    retainedDeletedIds: number;
    reclaimedItems: number;
    trimmedDeletedIds: number;
}

export type DataHubOptions = Omit<HubOptions, "schema" | "validatePayload" | "validateChange"> & {
    /** Optional identity-aware GC compaction and resource budget policy. */
    compaction?: DataCompactionPolicy;
    /** Restore previously persisted deleted-ID admission metadata after a process restart. */
    initialCompactionState?: DataCompactionState;
};

function collectIdsAndRefs(node: NodeJSON, liveIds: Set<string>, referencedIds: Set<string>): number {
    let count = 0;
    const visit = (n: NodeJSON): void => {
        if (n.type !== "data") count += 1;
        const id = typeof n.attrs?.id === "string" && n.attrs.id ? n.attrs.id : null;
        if (id) liveIds.add(id);
        const val = n.attrs?.value as Record<string, unknown> | undefined;
        if (val && typeof val === "object" && typeof val.ref === "string" && val.ref) {
            referencedIds.add(val.ref);
        }
        for (const child of n.children ?? []) visit(child);
    };
    visit(node);
    return count;
}

function countSnapshotItems(doc: Doc): number {
    const snap = doc.snapshot();
    let total = 0;
    for (const line of snap.lines) total += line.items.length;
    return total;
}

function collectAllSnapshotIds(doc: Doc): Set<string> {
    const ids = new Set<string>();
    const snap = doc.snapshot();
    for (const line of snap.lines) {
        for (const item of line.items) {
            if (item.a) {
                for (const [k, val] of item.a) {
                    if (k === "id" && typeof val === "string" && val) {
                        ids.add(val);
                    }
                }
            }
        }
    }
    return ids;
}

export class DataHub extends DocHub {
    private readonly compactionPolicy: DataCompactionPolicy;
    private readonly retainedDeletedIds = new Set<string>();
    private compactionCount = 0;
    private lastCompactedSeq = 0;

    constructor(options: DataHubOptions = {}) {
        const policy = options.compaction ?? {};
        const retained = new Set<string>(options.initialCompactionState?.retainedDeletedIds ?? []);
        super({
            ...options,
            schema: createDataSchema(),
            validatePayload: validateDataPayload,
            validateChange: (doc: Doc, change: Change) => {
                validateDataChange(doc, change);
                // Enforce identity retention across compacted tombstones
                if (retained.size > 0) {
                    for (const op of change.ops) {
                        if (op.t === "node" && op.attrs && typeof op.attrs.id === "string" && retained.has(op.attrs.id)) {
                            throw new Error(`Data: cannot reuse compacted deleted id "${op.attrs.id}"`);
                        }
                        if (op.t === "set" && op.key === "id" && typeof op.value === "string" && retained.has(op.value)) {
                            throw new Error(`Data: cannot reuse compacted deleted id "${op.value}"`);
                        }
                    }
                }
                // Enforce live node resource budget if configured
                if (policy.maxLiveNodes !== undefined) {
                    const live = new Set<string>();
                    const refs = new Set<string>();
                    const liveCount = collectIdsAndRefs(doc.toJSON(), live, refs);
                    const births = change.ops.filter(op => op.t === "node").length;
                    if (liveCount + births > policy.maxLiveNodes) {
                        throw new Error(`Data: live node budget exceeded (${liveCount + births} > ${policy.maxLiveNodes})`);
                    }
                }
            },
        });
        this.compactionPolicy = policy;
        for (const id of retained) this.retainedDeletedIds.add(id);
        // Share the exact Set reference with validateChange closure
        this.syncRetainedSet(retained);
        this.compactionCount = options.initialCompactionState?.compactionCount ?? 0;
        this.lastCompactedSeq = options.initialCompactionState?.lastCompactedSeq ?? 0;
    }

    private retainedRef?: Set<string>;
    private syncRetainedSet(ref: Set<string>): void {
        this.retainedRef = ref;
    }

    private recordDeletedId(id: string): void {
        this.retainedDeletedIds.add(id);
        this.retainedRef?.add(id);
    }

    /** Export compact deleted-ID registry for persistence across process restarts. */
    exportCompactionState(): DataCompactionState {
        return {
            retainedDeletedIds: [...this.retainedDeletedIds],
            compactionCount: this.compactionCount,
            lastCompactedSeq: this.lastCompactedSeq,
        };
    }

    /**
     * Identity-aware GC compaction for `Client.data` documents:
     * preserves all live IDs, active `{ref}` targets, and deleted ID admission metadata
     * while reclaiming dead CRDT tombstone items under the configured budget.
     */
    compactData(): DataCompactionResult {
        const beforeItems = countSnapshotItems(this.doc);
        const liveIds = new Set<string>();
        const referencedIds = new Set<string>();
        const liveNodes = collectIdsAndRefs(this.doc.toJSON(), liveIds, referencedIds);
        const allIds = collectAllSnapshotIds(this.doc);

        for (const id of allIds) {
            if (!liveIds.has(id)) {
                this.recordDeletedId(id);
            }
        }

        // Enforce maxRetainedDeletedIds budget while never evicting actively referenced target IDs
        const maxRetained = this.compactionPolicy.maxRetainedDeletedIds ?? 50_000;
        let trimmedDeletedIds = 0;
        if (this.retainedDeletedIds.size > maxRetained) {
            for (const id of [...this.retainedDeletedIds]) {
                if (this.retainedDeletedIds.size <= maxRetained) break;
                if (referencedIds.has(id)) continue;
                this.retainedDeletedIds.delete(id);
                this.retainedRef?.delete(id);
                trimmedDeletedIds += 1;
            }
        }

        // Run underlying CRDT GC safely only if enabled, or compact dead items via fresh snapshot projection
        let reclaimedItems = 0;
        if (this.compactionPolicy.enabled) {
            // Preserve live model & active ref-targets while dropping dead tombstones
            const liveModel = this.doc.toJSON();
            const fresh = new Doc("~server", createDataSchema());
            const children = liveModel.children ?? [];
            if (children.length > 0) {
                fresh.edit([{op: "insert", at: [0], content: children}]);
            }
            const afterItems = countSnapshotItems(fresh);
            if (afterItems < beforeItems) {
                this.doc = fresh;
                reclaimedItems = beforeItems - afterItems;
            }
            this.compactionCount += 1;
            this.lastCompactedSeq = this.serverSeq;
        }

        return {
            compacted: reclaimedItems > 0,
            serverSeq: this.serverSeq,
            liveNodes,
            referencedIds: referencedIds.size,
            retainedDeletedIds: this.retainedDeletedIds.size,
            reclaimedItems,
            trimmedDeletedIds,
        };
    }

    /**
     * Retain default no-op GC when compaction is not opted in (preserving strict legacy contract).
     * When `compaction.enabled` is true, runs identity-aware `compactData()` before delegating.
     */
    override gc(_minStable = 1): Envelope | null {
        if (!this.compactionPolicy.enabled) return null;
        this.compactData();
        return null;
    }

    override replayGc(_frontier: number): void {
        throw new Error("Data: compacted data logs are unsupported");
    }

    override transitionSchema(next: Schema, base: {epoch: string; serverSeq: number; schemaVersion: string}): string {
        if (schemaVersion(next) !== schemaVersion(createDataSchema())) throw new Error("Data: storage schema is fixed");
        return super.transitionSchema(next, base);
    }
}

/**
 * Opt in to pre-application Map/List admission with optional identity-aware GC compaction
 * and live-node resource budgets (`options.compaction`).
 */
export function createDataHub(options: DataHubOptions = {}): DataHub {
    return new DataHub(options);
}
