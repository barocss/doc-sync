const UTF8_ENCODER = new TextEncoder();

export interface ApiKeyRecord {
    id: string;
    name: string;
    prefix: string;
    tenantId: string;
    projectId: string;
    admin: boolean;
    createdAt: number;
    revokedAt: number | null;
    lastUsedAt: number | null;
}

export interface IssuedApiKey {
    record: ApiKeyRecord;
    /** Raw secret key — returned once on creation or rotation and never stored in plain text. */
    rawKey: string;
}

export interface SeedApiKeyInput {
    id?: string;
    name?: string;
    key: string;
    tenantId: string;
    projectId: string;
    admin?: boolean;
}

export interface CreateApiKeyInput {
    name: string;
    tenantId: string;
    projectId: string;
    admin?: boolean;
}

export interface AuditLogEntry {
    id: string;
    tenantId: string;
    projectId: string;
    actor: string;
    action: string;
    targetId: string | null;
    metadata: Record<string, unknown>;
    occurredAt: number;
}

export interface RecordAuditInput {
    tenantId: string;
    projectId: string;
    actor: string;
    action: string;
    targetId?: string | null;
    metadata?: Record<string, unknown>;
}

export interface AuditLogFilter {
    tenantId?: string;
    action?: string;
    limit?: number;
}

export interface ApiKeyStore {
    hasKeys(): Promise<boolean> | boolean;
    seedKey(input: SeedApiKeyInput): Promise<ApiKeyRecord>;
    createKey(input: CreateApiKeyInput): Promise<IssuedApiKey>;
    authenticate(rawKey: string | null | undefined): Promise<ApiKeyRecord | null>;
    listKeys(tenantId?: string): Promise<ApiKeyRecord[]> | ApiKeyRecord[];
    revokeKey(id: string, tenantId?: string): Promise<ApiKeyRecord | null> | ApiKeyRecord | null;
    rotateKey(id: string, tenantId?: string): Promise<IssuedApiKey | null>;
}

export interface AuditLogStore {
    record(input: RecordAuditInput): Promise<AuditLogEntry> | AuditLogEntry;
    list(filter?: AuditLogFilter): Promise<AuditLogEntry[]> | AuditLogEntry[];
}

function bytesToHex(bytes: Uint8Array): string {
    let hex = "";
    for (let i = 0; i < bytes.length; i += 1) {
        hex += bytes[i].toString(16).padStart(2, "0");
    }
    return hex;
}

export async function sha256Hex(input: string): Promise<string> {
    const digest = await crypto.subtle.digest("SHA-256", UTF8_ENCODER.encode(input));
    return bytesToHex(new Uint8Array(digest));
}

export function constantTimeEqual(a: string, b: string): boolean {
    const maxLen = Math.max(a.length, b.length);
    let diff = a.length ^ b.length;
    for (let i = 0; i < maxLen; i += 1) {
        diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
    }
    return diff === 0;
}

export function generateRawApiKey(admin: boolean): string {
    const bytes = new Uint8Array(24);
    crypto.getRandomValues(bytes);
    return `${admin ? "sk_admin_" : "sk_live_"}${bytesToHex(bytes)}`;
}

export function keyPrefix(rawKey: string): string {
    return rawKey.length <= 14 ? `${rawKey.slice(0, 6)}...` : `${rawKey.slice(0, 12)}...`;
}

/**
 * In-memory tenant API key store with SHA-256 hashed verification,
 * constant-time comparison, one-time key reveal, rotation, and revocation.
 */
export class MemoryApiKeyStore implements ApiKeyStore {
    private readonly entries = new Map<string, {record: ApiKeyRecord; hash: string}>();
    private readonly now: () => number;
    private seq = 0;

    constructor(options: {now?: () => number} = {}) {
        this.now = options.now ?? Date.now;
    }

    get size(): number {
        return this.entries.size;
    }

    hasKeys(): boolean {
        return this.entries.size > 0;
    }

    /** Seed a pre-existing static API key (e.g. from environment config). */
    async seedKey(input: SeedApiKeyInput): Promise<ApiKeyRecord> {
        const id = input.id ?? `key_${++this.seq}`;
        const hash = await sha256Hex(input.key);
        const record: ApiKeyRecord = {
            id,
            name: input.name ?? `${input.tenantId}-${input.projectId}`,
            prefix: keyPrefix(input.key),
            tenantId: input.tenantId,
            projectId: input.projectId,
            admin: Boolean(input.admin),
            createdAt: this.now(),
            revokedAt: null,
            lastUsedAt: null,
        };
        this.entries.set(id, {record, hash});
        return structuredClone(record);
    }

    /** Mint a new random tenant API key. */
    async createKey(input: CreateApiKeyInput): Promise<IssuedApiKey> {
        const name = input.name.trim() || "default-key";
        const admin = Boolean(input.admin);
        const rawKey = generateRawApiKey(admin);
        const hash = await sha256Hex(rawKey);
        const id = `key_${++this.seq}_${Math.random().toString(36).slice(2, 6)}`;
        const record: ApiKeyRecord = {
            id,
            name,
            prefix: keyPrefix(rawKey),
            tenantId: input.tenantId,
            projectId: input.projectId,
            admin,
            createdAt: this.now(),
            revokedAt: null,
            lastUsedAt: null,
        };
        this.entries.set(id, {record, hash});
        return {record: structuredClone(record), rawKey};
    }

    /** Authenticate a raw Bearer API key using constant-time SHA-256 hash matching. */
    async authenticate(rawKey: string | null | undefined): Promise<ApiKeyRecord | null> {
        if (!rawKey) return null;
        const candidateHash = await sha256Hex(rawKey);
        let matched: {record: ApiKeyRecord; hash: string} | null = null;
        for (const entry of this.entries.values()) {
            if (constantTimeEqual(candidateHash, entry.hash) && !matched) {
                matched = entry;
            }
        }
        if (!matched || matched.record.revokedAt !== null) return null;
        matched.record.lastUsedAt = this.now();
        return structuredClone(matched.record);
    }

    /** List API key metadata (never exposing raw secrets or hashes). */
    listKeys(tenantId?: string): ApiKeyRecord[] {
        const out: ApiKeyRecord[] = [];
        for (const {record} of this.entries.values()) {
            if (tenantId && record.tenantId !== tenantId) continue;
            out.push(structuredClone(record));
        }
        return out.sort((a, b) => b.createdAt - a.createdAt);
    }

    /** Revoke an existing key immediately. */
    revokeKey(id: string, tenantId?: string): ApiKeyRecord | null {
        const entry = this.entries.get(id);
        if (!entry) return null;
        if (tenantId && entry.record.tenantId !== tenantId) return null;
        if (entry.record.revokedAt === null) {
            entry.record.revokedAt = this.now();
        }
        return structuredClone(entry.record);
    }

    /** Revoke an existing key and mint a fresh replacement with identical scope. */
    async rotateKey(id: string, tenantId?: string): Promise<IssuedApiKey | null> {
        const entry = this.entries.get(id);
        if (!entry) return null;
        if (tenantId && entry.record.tenantId !== tenantId) return null;
        if (entry.record.revokedAt === null) {
            entry.record.revokedAt = this.now();
        }
        return this.createKey({
            name: entry.record.name,
            tenantId: entry.record.tenantId,
            projectId: entry.record.projectId,
            admin: entry.record.admin,
        });
    }
}

/**
 * Bounded in-memory audit log recording Control Plane security and configuration mutations.
 */
export class MemoryAuditLogStore implements AuditLogStore {
    private readonly entries: AuditLogEntry[] = [];
    private readonly maxEntries: number;
    private readonly now: () => number;
    private seq = 0;

    constructor(options: {maxEntries?: number; now?: () => number} = {}) {
        this.maxEntries = options.maxEntries ?? 1000;
        this.now = options.now ?? Date.now;
    }

    record(input: RecordAuditInput): AuditLogEntry {
        const entry: AuditLogEntry = {
            id: `aud_${++this.seq}_${Math.random().toString(36).slice(2, 6)}`,
            tenantId: input.tenantId,
            projectId: input.projectId,
            actor: input.actor,
            action: input.action,
            targetId: input.targetId ?? null,
            metadata: structuredClone(input.metadata ?? {}),
            occurredAt: this.now(),
        };
        this.entries.push(entry);
        if (this.entries.length > this.maxEntries) {
            this.entries.shift();
        }
        return structuredClone(entry);
    }

    list(filter?: {tenantId?: string; action?: string; limit?: number}): AuditLogEntry[] {
        const limit = Math.max(1, Math.min(filter?.limit ?? 50, 200));
        const out: AuditLogEntry[] = [];
        for (let i = this.entries.length - 1; i >= 0 && out.length < limit; i -= 1) {
            const entry = this.entries[i];
            if (filter?.tenantId && entry.tenantId !== filter.tenantId) continue;
            if (filter?.action && entry.action !== filter.action) continue;
            out.push(structuredClone(entry));
        }
        return out;
    }
}
