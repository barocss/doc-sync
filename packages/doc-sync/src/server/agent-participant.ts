import {Client} from "../client/index.ts";
import type {Schema} from "../crdt/schema.ts";
import {WebSocketTransport} from "../sync/ws-transport.ts";
import type {AnchorRange, CommentRecord, ThreadRecord} from "./threads.ts";

export const DEFAULT_AGENT_SCHEMA: Schema = {
    root: "document",
    marks: ["bold", "italic"],
    nodes: {
        document: {shape: "flow", children: ["paragraph"], default: "paragraph"},
        paragraph: {shape: "text"},
    },
};

export interface AgentParticipantOptions {
    /** Base HTTP/HTTPS URL of the DocSync Cloud Server. */
    serverUrl: string;
    /** Logical room identifier. */
    roomId: string;
    /** Actor identifier for the AI agent (must match `/^[\\w~-]+$/`). */
    agentId: string;
    /** Display name shown in Presence UI (defaults to `agentId`). */
    name?: string;
    /** Accent color shown in Presence UI (default: `"#7c3aed"`). */
    color?: string;
    /** Static Room JWT or async token provider. */
    token?: string | (() => string | Promise<string>);
    /** Document schema (defaults to `DEFAULT_AGENT_SCHEMA`). */
    schema?: Schema;
    /** Custom fetch implementation (defaults to `globalThis.fetch`). */
    fetchImpl?: typeof fetch;
    /** Enable automatic WebSocket reconnection (default: `false` for deterministic workers). */
    reconnect?: boolean;
}

export interface StreamInsertOptions {
    /** Character offset in the first text block (defaults to appending at the end). */
    at?: number;
    /** Optional delay between streamed chunks in milliseconds (default: `0`). */
    delayMs?: number;
}

function toWsUrl(serverUrl: string): string {
    const trimmed = serverUrl.replace(/\/+$/, "");
    if (trimmed.startsWith("https://")) return `wss://${trimmed.slice("https://".length)}/ws`;
    if (trimmed.startsWith("http://")) return `ws://${trimmed.slice("http://".length)}/ws`;
    if (trimmed.startsWith("ws://") || trimmed.startsWith("wss://")) return `${trimmed}/ws`;
    return `ws://${trimmed}/ws`;
}

function readFirstParagraphText(client: Client): string {
    const run = client.model().children?.[0]?.runs?.[0];
    return run && "text" in run ? run.text : "";
}

/**
 * First-class AI Agent collaborative participant that joins a live DocSync room
 * with its own actor identity, Presence cursor, streaming CRDT edits, and
 * anchor-bound thread/mention automation.
 */
export class AgentParticipant {
    readonly serverUrl: string;
    readonly roomId: string;
    readonly agentId: string;
    readonly name: string;
    readonly color: string;
    private readonly tokenProvider?: string | (() => string | Promise<string>);
    private readonly schema: Schema;
    private readonly fetchImpl: typeof fetch;
    private readonly reconnect: boolean;

    private client: Client | null = null;
    private unsubscribeClient: (() => void) | null = null;
    private lastText = "";
    private readonly textListeners = new Set<(text: string) => void>();
    private readonly repliedCommentIds = new Set<string>();

    constructor(options: AgentParticipantOptions) {
        if (!options.serverUrl) throw new Error("AgentParticipant requires serverUrl");
        if (!options.roomId) throw new Error("AgentParticipant requires roomId");
        if (!options.agentId) throw new Error("AgentParticipant requires agentId");
        this.serverUrl = options.serverUrl.replace(/\/+$/, "");
        this.roomId = options.roomId;
        this.agentId = options.agentId;
        this.name = options.name ?? options.agentId;
        this.color = options.color ?? "#7c3aed";
        this.tokenProvider = options.token;
        this.schema = options.schema ?? DEFAULT_AGENT_SCHEMA;
        this.fetchImpl = options.fetchImpl ?? fetch;
        this.reconnect = options.reconnect ?? false;
    }

    get connected(): boolean {
        return Boolean(this.client?.online);
    }

    connect(): void {
        this.disconnect();
        const transport = new WebSocketTransport({
            url: toWsUrl(this.serverUrl),
            docId: this.roomId,
            actor: this.agentId,
            token: this.tokenProvider,
            reconnect: this.reconnect,
        });
        const client = new Client({
            schema: this.schema,
            actor: this.agentId,
            transport,
        });
        this.client = client;
        this.unsubscribeClient = client.subscribe({
            update: () => {
                const next = readFirstParagraphText(client);
                if (next !== this.lastText) {
                    this.lastText = next;
                    for (const listener of this.textListeners) {
                        listener(next);
                    }
                }
            },
        });
        client.connect();
        queueMicrotask(() => {
            if (this.client === client) {
                try {
                    client.setPresence({
                        name: this.name,
                        color: this.color,
                        anchor: null,
                        focus: null,
                    });
                } catch {
                    // Presence will publish once connected.
                }
            }
        });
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
    }

    getText(): string {
        return this.client ? readFirstParagraphText(this.client) : "";
    }

    onTextChange(listener: (text: string) => void): () => void {
        this.textListeners.add(listener);
        return () => {
            this.textListeners.delete(listener);
        };
    }

    /**
     * Stream LLM token chunks into the collaborative CRDT document while updating
     * the agent's live Presence cursor.
     */
    async streamInsert(
        chunks: Iterable<string> | AsyncIterable<string>,
        options: StreamInsertOptions = {},
    ): Promise<string> {
        const client = this.client;
        if (!client) throw new Error("AgentParticipant must be connected before streaming edits");

        let offset = options.at ?? readFirstParagraphText(client).length;
        const delayMs = options.delayMs ?? 0;
        let inserted = "";

        for await (const chunk of chunks) {
            if (!chunk) continue;
            client.edit([{op: "insert", at: [0, offset], content: chunk}]);
            offset += chunk.length;
            inserted += chunk;
            try {
                const anchor = client.captureAnchor([0, offset]);
                client.setPresence({
                    name: this.name,
                    color: this.color,
                    anchor,
                    focus: anchor,
                });
            } catch {
                // Best-effort presence update during streaming.
            }
            if (delayMs > 0) {
                await new Promise(resolve => setTimeout(resolve, delayMs));
            }
        }
        return inserted;
    }

    async listThreads(status?: "open" | "resolved"): Promise<ThreadRecord[]> {
        const headers = await this.authHeaders();
        const query = status ? `?status=${encodeURIComponent(status)}` : "";
        const res = await this.fetchImpl(`${this.serverUrl}/v1/rooms/${encodeURIComponent(this.roomId)}/threads${query}`, {
            headers,
        });
        if (!res.ok) throw new Error(`Agent failed to list threads (${res.status})`);
        const data = (await res.json()) as {threads: ThreadRecord[]};
        return data.threads;
    }

    async createSuggestionThread(body: string, anchor: AnchorRange | null = null): Promise<ThreadRecord> {
        const headers = await this.authHeaders(true);
        const res = await this.fetchImpl(`${this.serverUrl}/v1/rooms/${encodeURIComponent(this.roomId)}/threads`, {
            method: "POST",
            headers,
            body: JSON.stringify({actor: this.agentId, body, anchor}),
        });
        if (!res.ok) throw new Error(`Agent failed to create thread (${res.status})`);
        const data = (await res.json()) as {thread: ThreadRecord};
        return data.thread;
    }

    async replyToThread(threadId: string, body: string): Promise<CommentRecord> {
        const headers = await this.authHeaders(true);
        const res = await this.fetchImpl(
            `${this.serverUrl}/v1/rooms/${encodeURIComponent(this.roomId)}/threads/${encodeURIComponent(threadId)}/comments`,
            {
                method: "POST",
                headers,
                body: JSON.stringify({actor: this.agentId, body}),
            },
        );
        if (!res.ok) throw new Error(`Agent failed to reply to thread (${res.status})`);
        const data = (await res.json()) as {comment: CommentRecord};
        return data.comment;
    }

    /**
     * Scan open threads for comments mentioning `@<agentId>` that have not yet been
     * answered by this agent, invoke `handler`, and post any non-empty reply.
     */
    async respondToMentions(
        handler: (ctx: {thread: ThreadRecord; comment: CommentRecord}) => string | null | Promise<string | null>,
    ): Promise<CommentRecord[]> {
        const openThreads = await this.listThreads("open");
        const posted: CommentRecord[] = [];
        for (const thread of openThreads) {
            for (const comment of thread.comments) {
                if (comment.actor === this.agentId) continue;
                if (this.repliedCommentIds.has(comment.id)) continue;
                if (!comment.mentions.includes(this.agentId)) continue;

                this.repliedCommentIds.add(comment.id);
                const replyBody = await handler({thread, comment});
                if (replyBody && replyBody.trim()) {
                    posted.push(await this.replyToThread(thread.id, replyBody.trim()));
                }
            }
        }
        return posted;
    }

    private async authHeaders(json = false): Promise<Record<string, string>> {
        const headers: Record<string, string> = {};
        if (json) headers["content-type"] = "application/json";
        if (this.tokenProvider) {
            const token = typeof this.tokenProvider === "function" ? await this.tokenProvider() : this.tokenProvider;
            if (token) headers.authorization = `Bearer ${token}`;
        }
        return headers;
    }
}

export function createAgentParticipant(options: AgentParticipantOptions): AgentParticipant {
    return new AgentParticipant(options);
}
