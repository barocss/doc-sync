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
    | "agent.run.cancelled";

export interface RoomEvent<T = Record<string, unknown>> {
    id: string;
    type: RoomEventType;
    roomId: string;
    occurredAt: number;
    data: T;
}

export type RoomEventListener = (event: RoomEvent) => void;

/**
 * Lightweight zero-dependency in-process pub/sub bus broadcasting room-scoped
 * collaboration events (AI proposals, section leases, threads, agent runs)
 * to live SSE (`GET /v1/rooms/:id/events`) subscribers.
 */
export class RoomEventBus {
    private readonly listeners = new Map<string, Set<RoomEventListener>>();
    private seq = 0;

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
        };
        const set = this.listeners.get(roomId);
        if (set) {
            for (const listener of [...set]) {
                try {
                    listener(event as RoomEvent);
                } catch {
                    // Isolate subscriber errors.
                }
            }
        }
        return event;
    }

    subscriberCount(roomId?: string): number {
        if (roomId) return this.listeners.get(roomId)?.size ?? 0;
        let total = 0;
        for (const set of this.listeners.values()) total += set.size;
        return total;
    }
}
