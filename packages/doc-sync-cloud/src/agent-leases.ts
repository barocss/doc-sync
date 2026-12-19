import type {AnchorRange} from "./threads.ts";

export interface SectionLease {
    id: string;
    roomId: string;
    tenantId: string;
    projectId: string;
    sectionId: string;
    holder: string;
    intent: string;
    anchor: AnchorRange | null;
    acquiredAt: number;
    expiresAt: number;
}

export interface AcquireLeaseInput {
    roomId: string;
    tenantId?: string;
    projectId?: string;
    sectionId: string;
    holder: string;
    intent?: string;
    anchor?: AnchorRange | null;
    /** Lease time-to-live in seconds (default: 30, clamped to 5..300). */
    ttlSec?: number;
}

export class LeaseConflictError extends Error {
    readonly code = "lease_conflict";
    readonly status = 409;
    readonly existingLease: SectionLease;

    constructor(existingLease: SectionLease) {
        super(
            `Section "${existingLease.sectionId}" in room "${existingLease.roomId}" is currently leased by "${existingLease.holder}" until ${new Date(existingLease.expiresAt).toISOString()}`,
        );
        this.name = "LeaseConflictError";
        this.existingLease = {...existingLease};
    }
}

/**
 * Cooperative short-lived TTL soft-lock manager so multiple AI agents editing
 * the same live document do not clobber each other's sections while never
 * blocking human editors.
 */
export class LeaseManager {
    private readonly now: () => number;
    private readonly leases = new Map<string, SectionLease>();

    constructor(options: {now?: () => number} = {}) {
        this.now = options.now ?? Date.now;
    }

    /** Acquire or renew a section lease. Throws `LeaseConflictError` if held by another actor. */
    acquire(input: AcquireLeaseInput): SectionLease {
        const roomId = input.roomId.trim();
        const sectionId = input.sectionId.trim();
        const holder = input.holder.trim();
        if (!roomId) throw new Error("Lease requires a non-empty roomId");
        if (!sectionId) throw new Error("Lease requires a non-empty sectionId");
        if (!holder) throw new Error("Lease requires a non-empty holder");

        this.pruneExpired();
        const now = this.now();
        const ttlSec = Math.max(5, Math.min(300, Math.floor(input.ttlSec ?? 30)));
        const expiresAt = now + ttlSec * 1000;

        for (const existing of this.leases.values()) {
            if (existing.roomId !== roomId || existing.sectionId !== sectionId) continue;
            if (existing.holder === holder) {
                existing.expiresAt = expiresAt;
                if (input.intent !== undefined) existing.intent = input.intent.trim();
                if (input.anchor !== undefined) existing.anchor = input.anchor ? {...input.anchor} : null;
                return {...existing, anchor: existing.anchor ? {...existing.anchor} : null};
            }
            throw new LeaseConflictError(existing);
        }

        const lease: SectionLease = {
            id: `lse_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
            roomId,
            tenantId: input.tenantId?.trim() || "default",
            projectId: input.projectId?.trim() || "default",
            sectionId,
            holder,
            intent: (input.intent ?? "editing").trim(),
            anchor: input.anchor ? {...input.anchor} : null,
            acquiredAt: now,
            expiresAt,
        };
        this.leases.set(lease.id, lease);
        return {...lease, anchor: lease.anchor ? {...lease.anchor} : null};
    }

    /** Release a lease by ID (optionally verifying `holder`). Returns true if released. */
    release(roomId: string, leaseId: string, holder?: string): boolean {
        this.pruneExpired();
        const existing = this.leases.get(leaseId);
        if (!existing || existing.roomId !== roomId) return false;
        if (holder && existing.holder !== holder) return false;
        this.leases.delete(leaseId);
        return true;
    }

    /** List all active (non-expired) leases, optionally scoped by room or tenant. */
    list(filter?: {roomId?: string; tenantId?: string}): SectionLease[] {
        this.pruneExpired();
        const out: SectionLease[] = [];
        for (const lease of this.leases.values()) {
            if (filter?.roomId && lease.roomId !== filter.roomId) continue;
            if (filter?.tenantId && lease.tenantId !== filter.tenantId) continue;
            out.push({...lease, anchor: lease.anchor ? {...lease.anchor} : null});
        }
        return out.sort((a, b) => a.acquiredAt - b.acquiredAt);
    }

    /** Remove expired leases and return the number pruned. */
    pruneExpired(): number {
        const now = this.now();
        let removed = 0;
        for (const [id, lease] of this.leases) {
            if (lease.expiresAt <= now) {
                this.leases.delete(id);
                removed += 1;
            }
        }
        return removed;
    }
}
