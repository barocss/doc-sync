import {Client} from "@barocss/doc-sync/client";
import type {Schema} from "@barocss/doc-sync";
import {WebSocketTransport} from "@barocss/doc-sync/sync";
import type {Presence} from "@barocss/doc-sync/sync";

export type WidgetFeature = "presence" | "threads" | "offline-p2p";
export type WidgetTheme = "light" | "dark" | "auto";
export type WidgetStatus = "disconnected" | "connecting" | "synced" | "error";

export interface WidgetAnchorRange {
    anchor: string;
    focus: string;
}

export interface WidgetComment {
    id: string;
    threadId: string;
    actor: string;
    body: string;
    mentions: string[];
    reactions: Record<string, string[]>;
    createdAt: number;
    editedAt: number | null;
    deletedAt: number | null;
}

export interface WidgetThread {
    id: string;
    roomId: string;
    anchor: WidgetAnchorRange | null;
    status: "open" | "resolved";
    createdBy: string;
    createdAt: number;
    resolvedAt: number | null;
    resolvedBy: string | null;
    comments: WidgetComment[];
}

export interface WidgetPeer {
    actor: string;
    name: string;
    color: string;
}

export interface WidgetConfig {
    /** Base URL of the DocSync Cloud Server. */
    serverUrl: string;
    /** Logical room / document identifier. */
    roomId: string;
    /** Local actor identifier (auto-generated if omitted). */
    actor?: string;
    /** Optional display name shown in Presence pills. */
    actorName?: string;
    /** Optional display color shown in Presence pills. */
    actorColor?: string;
    /** Optional pre-issued Room JWT or static token. */
    token?: string;
    /** Optional host backend URL that returns `{ token, actor? }` for delegated Room JWT boot. */
    authEndpoint?: string;
    /** Optional theme mode (default: `"auto"`). */
    theme?: WidgetTheme;
    /** Enabled UI features (default: `["presence", "threads"]`). */
    features?: readonly WidgetFeature[];
    /** Custom schema (defaults to `DEFAULT_WIDGET_SCHEMA`). */
    schema?: Schema;
    /** Custom fetch implementation (defaults to `globalThis.fetch`). */
    fetchImpl?: typeof fetch;
}

export interface WidgetState {
    status: WidgetStatus;
    text: string;
    peers: WidgetPeer[];
    threads: WidgetThread[];
    error: string | null;
}

export const DEFAULT_WIDGET_SCHEMA: Schema = {
    root: "document",
    marks: ["bold", "italic"],
    nodes: {
        document: {shape: "flow", children: ["paragraph"], default: "paragraph"},
        paragraph: {shape: "text"},
    },
};

const PEER_PALETTE = ["#2563eb", "#059669", "#d97706", "#7c3aed", "#db2777", "#0891b2"];

function pickColor(actor: string): string {
    let hash = 0;
    for (let i = 0; i < actor.length; i += 1) {
        hash = (hash * 31 + actor.charCodeAt(i)) >>> 0;
    }
    return PEER_PALETTE[hash % PEER_PALETTE.length];
}

function toWebSocketUrl(serverUrl: string): string {
    const trimmed = serverUrl.replace(/\/+$/, "");
    if (trimmed.startsWith("https://")) return `wss://${trimmed.slice("https://".length)}/ws`;
    if (trimmed.startsWith("http://")) return `ws://${trimmed.slice("http://".length)}/ws`;
    if (trimmed.startsWith("ws://") || trimmed.startsWith("wss://")) return `${trimmed}/ws`;
    return `ws://${trimmed}/ws`;
}

function readClientText(client: Client): string {
    const run = client.model().children?.[0]?.runs?.[0];
    return run && "text" in run ? run.text : "";
}

/**
 * DOM-independent controller powering `<doc-sync-editor>`.
 * Manages delegated Room JWT boot, WebSocket CRDT sync, Presence, and anchor-bound threads.
 */
export class DocSyncWidgetController {
    readonly serverUrl: string;
    readonly roomId: string;
    readonly actor: string;
    readonly actorName: string;
    readonly actorColor: string;
    readonly features: ReadonlySet<WidgetFeature>;
    readonly theme: WidgetTheme;
    private readonly schema: Schema;
    private readonly staticToken?: string;
    private readonly authEndpoint?: string;
    private readonly fetchImpl: typeof fetch;

    private client: Client | null = null;
    private unsubscribeClient: (() => void) | null = null;
    private activeToken: string | undefined;
    private state: WidgetState = {
        status: "disconnected",
        text: "",
        peers: [],
        threads: [],
        error: null,
    };
    private readonly listeners = new Set<(state: WidgetState) => void>();

    constructor(config: WidgetConfig) {
        if (!config.serverUrl) throw new Error("DocSyncWidgetController requires serverUrl");
        if (!config.roomId) throw new Error("DocSyncWidgetController requires roomId");
        this.serverUrl = config.serverUrl.replace(/\/+$/, "");
        this.roomId = config.roomId;
        this.actor = config.actor?.trim() || `user-${Math.random().toString(36).slice(2, 7)}`;
        this.actorName = config.actorName?.trim() || this.actor;
        this.actorColor = config.actorColor?.trim() || pickColor(this.actor);
        this.staticToken = config.token;
        this.authEndpoint = config.authEndpoint;
        this.theme = config.theme ?? "auto";
        this.features = new Set<WidgetFeature>(config.features ?? ["presence", "threads"]);
        this.schema = config.schema ?? DEFAULT_WIDGET_SCHEMA;
        this.fetchImpl = config.fetchImpl ?? fetch;
        this.activeToken = config.token;
    }

    getState(): WidgetState {
        return structuredClone(this.state);
    }

    subscribe(listener: (state: WidgetState) => void): () => void {
        this.listeners.add(listener);
        listener(this.getState());
        return () => {
            this.listeners.delete(listener);
        };
    }

    /** Resolve Room JWT from static config or customer `authEndpoint`. */
    async resolveToken(): Promise<string> {
        if (this.authEndpoint) {
            const response = await this.fetchImpl(this.authEndpoint, {
                method: "POST",
                headers: {"content-type": "application/json"},
                body: JSON.stringify({roomId: this.roomId, actor: this.actor}),
            });
            if (!response.ok) {
                throw new Error(`authEndpoint failed with status ${response.status}`);
            }
            const data = (await response.json()) as {token?: string};
            if (!data.token) {
                throw new Error("authEndpoint response did not contain a token");
            }
            this.activeToken = data.token;
            return data.token;
        }
        this.activeToken = this.staticToken;
        return this.staticToken ?? "";
    }

    /** Connect to the DocSync Cloud Server over WebSocket and load initial threads. */
    connect(): void {
        this.disconnect();
        this.patchState({status: "connecting", error: null});

        const transport = new WebSocketTransport({
            url: toWebSocketUrl(this.serverUrl),
            docId: this.roomId,
            actor: this.actor,
            token: this.authEndpoint || this.staticToken ? () => this.resolveToken() : undefined,
            onError: err => {
                this.patchState({
                    status: "error",
                    error: `${err.code} (${err.status}): ${err.message}`,
                });
            },
        });

        const client = new Client({
            schema: this.schema,
            actor: this.actor,
            transport,
        });
        this.client = client;

        this.unsubscribeClient = client.subscribe({
            update: () => {
                const peers: WidgetPeer[] = [];
                for (const p of client.presence() as Iterable<Presence>) {
                    peers.push({
                        actor: p.actor,
                        name: p.name || p.actor,
                        color: p.color || pickColor(p.actor),
                    });
                }
                this.patchState({
                    status: client.online ? "synced" : this.state.status,
                    text: readClientText(client),
                    peers,
                    error: client.online ? null : this.state.error,
                });
            },
        });

        client.connect();

        if (this.features.has("presence")) {
            queueMicrotask(() => {
                if (this.client === client) {
                    try {
                        client.setPresence({
                            name: this.actorName,
                            color: this.actorColor,
                            anchor: null,
                            focus: null,
                        });
                    } catch {
                        // Presence will publish once connected.
                    }
                }
            });
        }

        if (this.features.has("threads")) {
            void this.refreshThreads().catch(() => undefined);
        }
    }

    /** Apply a plain-text update using minimal prefix/suffix diffing onto the CRDT document. */
    applyTextDiff(nextText: string): void {
        const client = this.client;
        if (!client) return;
        const prev = readClientText(client);
        if (prev === nextText) return;

        let start = 0;
        while (start < prev.length && start < nextText.length && prev[start] === nextText[start]) {
            start += 1;
        }
        let endPrev = prev.length;
        let endNext = nextText.length;
        while (endPrev > start && endNext > start && prev[endPrev - 1] === nextText[endNext - 1]) {
            endPrev -= 1;
            endNext -= 1;
        }

        const ops: Array<{op: "delete"; at: [number, number]; count: number} | {op: "insert"; at: [number, number]; content: string}> = [];
        if (endPrev > start) {
            ops.push({op: "delete", at: [0, start], count: endPrev - start});
        }
        if (endNext > start) {
            ops.push({op: "insert", at: [0, start], content: nextText.slice(start, endNext)});
        }
        if (ops.length > 0) {
            client.edit(ops);
        }
    }

    /** Fetch room threads from `/v1/rooms/:roomId/threads`. */
    async refreshThreads(status?: "open" | "resolved"): Promise<WidgetThread[]> {
        const headers = await this.buildAuthHeaders();
        const query = status ? `?status=${encodeURIComponent(status)}` : "";
        const res = await this.fetchImpl(`${this.serverUrl}/v1/rooms/${encodeURIComponent(this.roomId)}/threads${query}`, {
            headers,
        });
        if (!res.ok) {
            throw new Error(`Failed to list threads (${res.status})`);
        }
        const data = (await res.json()) as {threads: WidgetThread[]};
        this.patchState({threads: data.threads});
        return data.threads;
    }

    /** Create a new anchor-bound comment thread. */
    async createThread(body: string, anchor: WidgetAnchorRange | null = null): Promise<WidgetThread> {
        const headers = await this.buildAuthHeaders(true);
        const res = await this.fetchImpl(`${this.serverUrl}/v1/rooms/${encodeURIComponent(this.roomId)}/threads`, {
            method: "POST",
            headers,
            body: JSON.stringify({actor: this.actor, body, anchor}),
        });
        if (!res.ok) {
            throw new Error(`Failed to create thread (${res.status})`);
        }
        const data = (await res.json()) as {thread: WidgetThread};
        this.patchState({threads: [...this.state.threads, data.thread]});
        return data.thread;
    }

    /** Reply to an existing thread. */
    async addComment(threadId: string, body: string): Promise<WidgetComment> {
        const headers = await this.buildAuthHeaders(true);
        const res = await this.fetchImpl(
            `${this.serverUrl}/v1/rooms/${encodeURIComponent(this.roomId)}/threads/${encodeURIComponent(threadId)}/comments`,
            {
                method: "POST",
                headers,
                body: JSON.stringify({actor: this.actor, body}),
            },
        );
        if (!res.ok) {
            throw new Error(`Failed to add comment (${res.status})`);
        }
        const data = (await res.json()) as {comment: WidgetComment};
        const updated = this.state.threads.map(t =>
            t.id === threadId ? {...t, comments: [...t.comments, data.comment]} : t,
        );
        this.patchState({threads: updated});
        return data.comment;
    }

    /** Resolve or reopen a thread. */
    async setThreadStatus(threadId: string, status: "open" | "resolved"): Promise<WidgetThread> {
        const headers = await this.buildAuthHeaders(true);
        const res = await this.fetchImpl(
            `${this.serverUrl}/v1/rooms/${encodeURIComponent(this.roomId)}/threads/${encodeURIComponent(threadId)}`,
            {
                method: "PATCH",
                headers,
                body: JSON.stringify({actor: this.actor, status}),
            },
        );
        if (!res.ok) {
            throw new Error(`Failed to update thread status (${res.status})`);
        }
        const data = (await res.json()) as {thread: WidgetThread};
        const updated = this.state.threads.map(t => (t.id === threadId ? data.thread : t));
        this.patchState({threads: updated});
        return data.thread;
    }

    disconnect(): void {
        if (this.unsubscribeClient) {
            this.unsubscribeClient();
            this.unsubscribeClient = null;
        }
        if (this.client) {
            this.client.disconnect();
            this.client = null;
        }
        this.patchState({status: "disconnected", peers: []});
    }

    private async buildAuthHeaders(json = false): Promise<Record<string, string>> {
        const headers: Record<string, string> = {};
        if (json) headers["content-type"] = "application/json";
        const token = this.activeToken || (this.authEndpoint || this.staticToken ? await this.resolveToken() : "");
        if (token) {
            headers.authorization = `Bearer ${token}`;
        }
        return headers;
    }

    private patchState(partial: Partial<WidgetState>): void {
        this.state = {...this.state, ...partial};
        const snapshot = this.getState();
        for (const listener of this.listeners) {
            listener(snapshot);
        }
    }
}
