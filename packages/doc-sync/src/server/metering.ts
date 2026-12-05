/** Aggregated per-minute usage bucket for one tenant project. */
export interface UsageRollupBucket {
    tenantId: string;
    projectId: string;
    /** Bucket start timestamp in Unix milliseconds, aligned to 60_000ms. */
    bucketMinute: number;
    /** Peak concurrent WebSocket/room connections observed during this minute. */
    peakConnections: number;
    /** Total CRDT operations committed during this minute. */
    opsSubmitted: number;
    /** Total Change envelopes committed during this minute. */
    changesSubmitted: number;
    /** Latest or cumulative persisted payload bytes recorded during this minute. */
    storageBytes: number;
    /** Distinct room IDs active during this minute. */
    activeRooms: number;
}

/** Destination sink receiving flushed minute buckets (e.g. Postgres batch UPSERT). */
export interface UsageSink {
    flush(buckets: readonly UsageRollupBucket[]): Promise<void> | void;
}

export interface UsageMeterOptions {
    /** Optional sink invoked on `flush()`. */
    sink?: UsageSink;
    /** Optional deterministic clock returning Unix milliseconds (defaults to `Date.now`). */
    now?: () => number;
    /** Maximum pending buckets retained in memory if sink flushes fail (default: 10_000). */
    maxBuckets?: number;
}

type MutableBucket = {
    tenantId: string;
    projectId: string;
    bucketMinute: number;
    peakConnections: number;
    opsSubmitted: number;
    changesSubmitted: number;
    storageBytes: number;
    rooms: Set<string>;
};

const MINUTE_MS = 60_000;

/**
 * Low-overhead in-memory usage meter that aggregates per-tenant metrics into
 * minute-aligned buckets and flushes them in batches to a `UsageSink`.
 */
export class UsageMeter {
    private readonly sink?: UsageSink;
    private readonly now: () => number;
    private readonly maxBuckets: number;
    private readonly buckets = new Map<string, MutableBucket>();
    private readonly liveConnections = new Map<string, number>();
    private autoFlushTimer: ReturnType<typeof setInterval> | null = null;

    constructor(options: UsageMeterOptions = {}) {
        this.sink = options.sink;
        this.now = options.now ?? Date.now;
        this.maxBuckets = options.maxBuckets ?? 10_000;
    }

    /** Record a newly authenticated room connection. */
    recordConnectionOpen(tenantId: string, projectId: string, roomId: string): void {
        const tenantKey = `${tenantId}:${projectId}`;
        const nextCount = (this.liveConnections.get(tenantKey) ?? 0) + 1;
        this.liveConnections.set(tenantKey, nextCount);

        const bucket = this.getOrCreateBucket(tenantId, projectId);
        if (nextCount > bucket.peakConnections) {
            bucket.peakConnections = nextCount;
        }
        bucket.rooms.add(roomId);
    }

    /** Record a closed room connection. */
    recordConnectionClose(tenantId: string, projectId: string): void {
        const tenantKey = `${tenantId}:${projectId}`;
        const prev = this.liveConnections.get(tenantKey) ?? 0;
        if (prev <= 1) {
            this.liveConnections.delete(tenantKey);
        } else {
            this.liveConnections.set(tenantKey, prev - 1);
        }
    }

    /** Current live connection count for a tenant project. */
    currentConnections(tenantId: string, projectId: string): number {
        return this.liveConnections.get(`${tenantId}:${projectId}`) ?? 0;
    }

    /** Record a committed CRDT change and its operation count. */
    recordOps(tenantId: string, projectId: string, roomId: string, opCount: number): void {
        const bucket = this.getOrCreateBucket(tenantId, projectId);
        bucket.changesSubmitted += 1;
        bucket.opsSubmitted += Math.max(0, opCount);
        bucket.rooms.add(roomId);
    }

    /** Record persisted storage bytes written for a tenant project. */
    recordStorageBytes(tenantId: string, projectId: string, bytes: number): void {
        if (bytes <= 0) return;
        const bucket = this.getOrCreateBucket(tenantId, projectId);
        bucket.storageBytes += bytes;
    }

    /** Read-only snapshot of all currently buffered minute buckets. */
    snapshot(): UsageRollupBucket[] {
        const out: UsageRollupBucket[] = [];
        for (const bucket of this.buckets.values()) {
            out.push({
                tenantId: bucket.tenantId,
                projectId: bucket.projectId,
                bucketMinute: bucket.bucketMinute,
                peakConnections: bucket.peakConnections,
                opsSubmitted: bucket.opsSubmitted,
                changesSubmitted: bucket.changesSubmitted,
                storageBytes: bucket.storageBytes,
                activeRooms: bucket.rooms.size,
            });
        }
        return out.sort((a, b) => a.bucketMinute - b.bucketMinute || a.tenantId.localeCompare(b.tenantId));
    }

    /**
     * Drain all buffered buckets and deliver them to the configured `UsageSink`.
     * If `sink.flush()` throws, the drained buckets are merged back into memory so metrics are not lost.
     */
    async flush(): Promise<UsageRollupBucket[]> {
        if (this.buckets.size === 0) return [];
        const drained = new Map(this.buckets);
        this.buckets.clear();

        const rollups: UsageRollupBucket[] = [];
        for (const bucket of drained.values()) {
            rollups.push({
                tenantId: bucket.tenantId,
                projectId: bucket.projectId,
                bucketMinute: bucket.bucketMinute,
                peakConnections: bucket.peakConnections,
                opsSubmitted: bucket.opsSubmitted,
                changesSubmitted: bucket.changesSubmitted,
                storageBytes: bucket.storageBytes,
                activeRooms: bucket.rooms.size,
            });
        }

        if (this.sink) {
            try {
                await this.sink.flush(rollups);
            } catch (error) {
                // Re-merge drained buckets so transient sink failures do not drop metrics.
                for (const [key, prev] of drained) {
                    const current = this.buckets.get(key);
                    if (!current) {
                        this.buckets.set(key, prev);
                    } else {
                        current.peakConnections = Math.max(current.peakConnections, prev.peakConnections);
                        current.opsSubmitted += prev.opsSubmitted;
                        current.changesSubmitted += prev.changesSubmitted;
                        current.storageBytes += prev.storageBytes;
                        for (const room of prev.rooms) current.rooms.add(room);
                    }
                }
                throw error;
            }
        }
        return rollups;
    }

    /** Start periodic background flushing (default: every 15 seconds). */
    startAutoFlush(intervalMs = 15_000, onError?: (error: unknown) => void): void {
        this.stopAutoFlush();
        this.autoFlushTimer = setInterval(() => {
            void this.flush().catch(err => onError?.(err));
        }, Math.max(100, intervalMs));
        if (typeof this.autoFlushTimer === "object" && this.autoFlushTimer && "unref" in this.autoFlushTimer) {
            (this.autoFlushTimer as {unref?: () => void}).unref?.();
        }
    }

    /** Stop periodic background flushing. */
    stopAutoFlush(): void {
        if (this.autoFlushTimer) {
            clearInterval(this.autoFlushTimer);
            this.autoFlushTimer = null;
        }
    }

    private getOrCreateBucket(tenantId: string, projectId: string): MutableBucket {
        const bucketMinute = Math.floor(this.now() / MINUTE_MS) * MINUTE_MS;
        const key = `${tenantId}:${projectId}:${bucketMinute}`;
        let bucket = this.buckets.get(key);
        if (!bucket) {
            if (this.buckets.size >= this.maxBuckets) {
                const oldest = this.buckets.keys().next().value;
                if (oldest !== undefined) this.buckets.delete(oldest);
            }
            bucket = {
                tenantId,
                projectId,
                bucketMinute,
                peakConnections: this.currentConnections(tenantId, projectId),
                opsSubmitted: 0,
                changesSubmitted: 0,
                storageBytes: 0,
                rooms: new Set<string>(),
            };
            this.buckets.set(key, bucket);
        }
        return bucket;
    }
}
