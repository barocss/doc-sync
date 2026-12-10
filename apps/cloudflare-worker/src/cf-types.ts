/**
 * Minimal structural types for Cloudflare Workers & Durable Objects so this workspace
 * typechecks cleanly on Node.js without requiring `@cloudflare/workers-types`.
 */

export interface CfDurableObjectStorageListOptions {
    prefix?: string;
    start?: string;
    end?: string;
    limit?: number;
    reverse?: boolean;
}

export interface CfDurableObjectTransaction {
    get<T = unknown>(key: string): Promise<T | undefined>;
    put<T = unknown>(key: string, value: T): Promise<void>;
    delete(keys: string | string[]): Promise<boolean | number>;
    list<T = unknown>(options?: CfDurableObjectStorageListOptions): Promise<Map<string, T>>;
}

export interface CfDurableObjectStorage extends CfDurableObjectTransaction {
    transaction<T>(closure: (txn: CfDurableObjectTransaction) => Promise<T>): Promise<T>;
}

export interface CfDurableObjectId {
    toString(): string;
    name?: string;
}

export interface CfDurableObjectState {
    readonly id: CfDurableObjectId;
    readonly storage: CfDurableObjectStorage;
}

export interface CfDurableObjectStub {
    fetch(request: Request): Promise<Response>;
}

export interface CfDurableObjectNamespace {
    idFromName(name: string): CfDurableObjectId;
    get(id: CfDurableObjectId): CfDurableObjectStub;
}

export interface CfWebSocket {
    readonly readyState: number;
    accept(): void;
    send(message: string): void;
    close(code?: number, reason?: string): void;
    addEventListener(type: "message", listener: (event: {data: unknown}) => void): void;
    addEventListener(type: "close", listener: (event: {code?: number; reason?: string}) => void): void;
    addEventListener(type: "error", listener: (event: unknown) => void): void;
}

export interface CfAssetFetcher {
    fetch(request: Request): Promise<Response>;
}

export interface CfWorkerEnv {
    DOC_SYNC_ROOMS: CfDurableObjectNamespace;
    ASSETS?: CfAssetFetcher;
    DOC_SYNC_SANDBOX_MODE?: string;
    DOC_SYNC_TOKENS?: string;
    DOC_SYNC_JWT_SECRET?: string;
    DOC_SYNC_JWT_ISSUER?: string;
    DOC_SYNC_API_KEYS?: string;
    DOC_SYNC_PLANS?: string;
    COMPACT_EVERY?: string;
    DOC_SYNC_LLM_MODEL?: string;
    GEMINI_API_KEY?: string;
    OPENAI_API_KEY?: string;
    OPENAI_BASE_URL?: string;
    ANTHROPIC_API_KEY?: string;
}
