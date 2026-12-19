export type RoomEventType =
    | "proposal.created"
    | "proposal.accepted"
    | "proposal.rejected"
    | "proposal.reverted"
    | "lease.acquired"
    | "lease.released"
    | "thread.created"
    | "comment.created"
    | "thread.updated"
    | "agent.run.started"
    | "agent.run.updated"
    | "agent.run.cancelled"
    | "version.created"
    | "version.restored";

export interface RoomEvent<T = Record<string, unknown>> {
    id: string;
    type: RoomEventType;
    roomId: string;
    occurredAt: number;
    data: T;
    /** Originating server instance ID for cross-pod deduplication. */
    originInstanceId?: string;
}

export type RoomEventListener = (event: RoomEvent) => void;

/** Pluggable multi-pod pub/sub bridge (e.g. PostgreSQL LISTEN/NOTIFY or Redis Pub/Sub). */
export interface RoomEventBridge {
    start(onRemoteEvent: (event: RoomEvent) => void): Promise<void>;
    broadcast(event: RoomEvent): Promise<void> | void;
    close(): Promise<void>;
}

export interface RoomEventBusOptions {
    instanceId?: string;
    bridge?: RoomEventBridge;
}

/**
 * Lightweight zero-dependency pub/sub bus broadcasting room-scoped collaboration
 * events (AI proposals, section leases, threads, agent runs, versions) to live
 * SSE (`GET /v1/rooms/:id/events`) subscribers, with optional multi-pod fan-out
 * via `RoomEventBridge` (e.g. `PostgresRoomEventBridge`).
 */
export class RoomEventBus {
    readonly instanceId: string;
    private readonly listeners = new Map<string, Set<RoomEventListener>>();
    private bridge: RoomEventBridge | null = null;
    private seq = 0;

    constructor(options: RoomEventBusOptions = {}) {
        this.instanceId = options.instanceId?.trim() || `pod_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
        if (options.bridge) {
            this.bridge = options.bridge;
        }
    }

    /** Attach and start a cross-pod `RoomEventBridge` (e.g. PostgreSQL LISTEN/NOTIFY). */
    async attachBridge(bridge: RoomEventBridge): Promise<void> {
        this.bridge = bridge;
        await bridge.start(remoteEvent => {
            if (remoteEvent.originInstanceId === this.instanceId) return;
            this.deliverLocal(remoteEvent);
        });
    }

    subscribe(roomId: string, listener: RoomEventListener): () => void {
        let set = this.listeners.get(roomId);
        if (!set) {
            set = new Set();
            this.listeners.set(roomId, set);
        }
        set.add(listener);
        return () => {
            set?.delete(listener);
            if (set && set.size === 0) {
                this.listeners.delete(roomId);
            }
        };
    }

    publish<T = Record<string, unknown>>(roomId: string, type: RoomEventType, data: T): RoomEvent<T> {
        this.seq += 1;
        const event: RoomEvent<T> = {
            id: `rev_${Date.now().toString(36)}_${this.seq}`,
            type,
            roomId,
            occurredAt: Date.now(),
            data,
            originInstanceId: this.instanceId,
        };
        this.deliverLocal(event as RoomEvent);
        if (this.bridge) {
            void Promise.resolve(this.bridge.broadcast(event as RoomEvent)).catch(() => undefined);
        }
        return event;
    }

    subscriberCount(roomId?: string): number {
        if (roomId) return this.listeners.get(roomId)?.size ?? 0;
        let total = 0;
        for (const set of this.listeners.values()) total += set.size;
        return total;
    }

    async close(): Promise<void> {
        if (this.bridge) {
            const b = this.bridge;
            this.bridge = null;
            await b.close();
        }
        this.listeners.clear();
    }

    private deliverLocal(event: RoomEvent): void {
        const set = this.listeners.get(event.roomId);
        if (!set) return;
        for (const listener of [...set]) {
            try {
                listener(event);
            } catch {
                // Isolate subscriber errors.
            }
        }
    }
}

/** Minimal `pg` client interface required for `PostgresRoomEventBridge`. */
export interface PgNotifyClient {
    query(text: string, params?: unknown[]): Promise<unknown>;
    on(event: "notification", listener: (msg: {channel: string; payload?: string}) => void): void;
    end?(): Promise<void>;
    release?(): void;
}

const VALID_CHANNEL = /^[a-z_][a-z0-9_]*$/i;
const MAX_PG_NOTIFY_BYTES = 7200;

/**
 * Multi-pod horizontal scale-out bridge powered by PostgreSQL `LISTEN / NOTIFY`.
 * Enables multiple stateless DocSync Cloud pods sharing one PostgreSQL database
 * to fan out real-time SSE room events with zero external broker (no Redis required).
 */
export class PostgresRoomEventBridge implements RoomEventBridge {
    private readonly listenClient: PgNotifyClient;
    private readonly notifyQuery: (text: string, params?: unknown[]) => Promise<unknown>;
    private readonly channel: string;
    private closed = false;

    constructor(options: {
        listenClient: PgNotifyClient;
        notifyQuery: (text: string, params?: unknown[]) => Promise<unknown>;
        channel?: string;
    }) {
        const channel = options.channel ?? "doc_sync_room_events";
        if (!VALID_CHANNEL.test(channel)) {
            throw new Error(`Invalid PostgreSQL LISTEN channel name: "${channel}"`);
        }
        this.listenClient = options.listenClient;
        this.notifyQuery = options.notifyQuery;
        this.channel = channel;
    }

    async start(onRemoteEvent: (event: RoomEvent) => void): Promise<void> {
        this.listenClient.on("notification", msg => {
            if (this.closed || msg.channel !== this.channel || !msg.payload) return;
            try {
                const parsed = JSON.parse(msg.payload) as RoomEvent;
                if (parsed && typeof parsed.roomId === "string" && typeof parsed.type === "string") {
                    onRemoteEvent(parsed);
                }
            } catch {
                // Ignore malformed payloads.
            }
        });
        await this.listenClient.query(`LISTEN ${this.channel}`);
    }

    async broadcast(event: RoomEvent): Promise<void> {
        if (this.closed) return;
        let payload = JSON.stringify(event);
        if (Buffer.byteLength(payload, "utf8") > MAX_PG_NOTIFY_BYTES) {
            payload = JSON.stringify({
                id: event.id,
                type: event.type,
                roomId: event.roomId,
                occurredAt: event.occurredAt,
                originInstanceId: event.originInstanceId,
                data: {truncated: true},
            });
        }
        await this.notifyQuery("SELECT pg_notify($1, $2)", [this.channel, payload]);
    }

    async close(): Promise<void> {
        if (this.closed) return;
        this.closed = true;
        try {
            await this.listenClient.query(`UNLISTEN ${this.channel}`);
        } catch {
            // Best-effort unlisten during shutdown.
        }
        if (this.listenClient.release) {
            this.listenClient.release();
        } else if (this.listenClient.end) {
            await this.listenClient.end();
        }
    }
}
