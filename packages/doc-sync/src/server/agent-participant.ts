import type {Client} from "../client/index.ts";
import type {Schema} from "../crdt/schema.ts";
import {WebSocketTransport} from "../sync/ws-transport.ts";
import type {SectionLease} from "./agent-leases.ts";
import type {ProposalOperation, ProposalRecord, ProposalStatus} from "./agent-proposals.ts";
import type {AgentRunRecord, AgentRunStatus, UpdateAgentRunInput} from "./agent-runs.ts";
import type {AnchorRange, CommentRecord, ThreadRecord} from "./threads.ts";

export type AgentPresenceStatus = "idle" | "thinking" | "streaming" | "proposing" | "error";

export interface AgentStructuredContext {
    roomId: string;
    text: string;
    openThreads: ThreadRecord[];
    pendingProposals: ProposalRecord[];
    activeLeases: SectionLease[];
}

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
    /** Optional active run ID; when set, streaming halts immediately if the run is cancelled via Kill-Switch. */
    runId?: string;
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
    private connectSeq = 0;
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
        this.fetchImpl = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
        this.reconnect = options.reconnect ?? false;
    }

    get connected(): boolean {
        return Boolean(this.client?.online);
    }

    connect(): void {
        this.disconnect();
        const seq = ++this.connectSeq;
        const transport = new WebSocketTransport({
            url: toWsUrl(this.serverUrl),
            docId: this.roomId,
            actor: this.agentId,
            token: this.tokenProvider,
            reconnect: this.reconnect,
        });
        void import("../client/index.ts").then(({Client}) => {
            if (seq !== this.connectSeq) return;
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
        });
    }

    disconnect(): void {
        this.connectSeq += 1;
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

    /** Publish rich AI presence status (e.g. `thinking`, `streaming`, `proposing`) to all live peers. */
    setAgentStatus(status: AgentPresenceStatus, taskLabel?: string): void {
        const client = this.client;
        if (!client) return;
        const suffix = status === "idle" ? "" : taskLabel ? ` · ${status}: ${taskLabel}` : ` · ${status}`;
        try {
            client.setPresence({
                name: `[AI] ${this.name}${suffix}`,
                color: this.color,
                anchor: null,
                focus: null,
            });
        } catch {
            // Presence will publish once connected.
        }
    }

    /**
     * Stream LLM token chunks into the collaborative CRDT document while updating
     * the agent's live Presence cursor. When `options.runId` is provided, checks
     * server-side Kill-Switch cancellation between chunks and stops immediately if cancelled.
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

        this.setAgentStatus("streaming");
        try {
            for await (const chunk of chunks) {
                if (!chunk) continue;
                if (options.runId) {
                    const run = await this.getRun(options.runId);
                    if (run?.status === "cancelled") {
                        break;
                    }
                }
                client.edit([{op: "insert", at: [0, offset], content: chunk}]);
                offset += chunk.length;
                inserted += chunk;
                try {
                    const anchor = client.captureAnchor([0, offset]);
                    client.setPresence({
                        name: `[AI] ${this.name} · streaming`,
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
        } finally {
            this.setAgentStatus("idle");
        }
        return inserted;
    }

    /** Acquire a cooperative TTL section soft-lock to avoid clobbering concurrent AI agents. */
    async acquireLease(
        sectionId: string,
        options: {intent?: string; anchor?: AnchorRange | null; ttlSec?: number} = {},
    ): Promise<SectionLease> {
        const headers = await this.authHeaders(true);
        const res = await this.fetchImpl(`${this.serverUrl}/v1/rooms/${encodeURIComponent(this.roomId)}/leases`, {
            method: "POST",
            headers,
            body: JSON.stringify({
                sectionId,
                holder: this.agentId,
                intent: options.intent ?? "editing",
                anchor: options.anchor ?? null,
                ttlSec: options.ttlSec ?? 30,
            }),
        });
        if (!res.ok) {
            const err = (await res.json().catch(() => ({}))) as {message?: string};
            throw new Error(err.message ?? `Agent failed to acquire lease (${res.status})`);
        }
        const data = (await res.json()) as {lease: SectionLease};
        return data.lease;
    }

    async releaseLease(leaseId: string): Promise<boolean> {
        const headers = await this.authHeaders();
        const res = await this.fetchImpl(
            `${this.serverUrl}/v1/rooms/${encodeURIComponent(this.roomId)}/leases/${encodeURIComponent(leaseId)}`,
            {method: "DELETE", headers},
        );
        return res.ok;
    }

    async listLeases(): Promise<SectionLease[]> {
        const headers = await this.authHeaders();
        const res = await this.fetchImpl(`${this.serverUrl}/v1/rooms/${encodeURIComponent(this.roomId)}/leases`, {headers});
        if (!res.ok) throw new Error(`Agent failed to list leases (${res.status})`);
        const data = (await res.json()) as {leases: SectionLease[]};
        return data.leases;
    }

    /** Submit an anchor-bound AI Track-Changes proposal for human-in-the-loop review. */
    async proposeEdit(input: {
        originalText?: string;
        proposedText: string;
        rationale?: string;
        operation?: ProposalOperation;
        anchor?: AnchorRange | null;
        range?: {from: number; to: number} | null;
        model?: string | null;
        runId?: string | null;
        confidence?: number | null;
    }): Promise<ProposalRecord> {
        this.setAgentStatus("proposing");
        try {
            const headers = await this.authHeaders(true);
            const res = await this.fetchImpl(`${this.serverUrl}/v1/rooms/${encodeURIComponent(this.roomId)}/proposals`, {
                method: "POST",
                headers,
                body: JSON.stringify({
                    agentId: this.agentId,
                    ...input,
                }),
            });
            if (!res.ok) throw new Error(`Agent failed to submit proposal (${res.status})`);
            const data = (await res.json()) as {proposal: ProposalRecord};
            return data.proposal;
        } finally {
            this.setAgentStatus("idle");
        }
    }

    async listProposals(status?: ProposalStatus): Promise<ProposalRecord[]> {
        const headers = await this.authHeaders();
        const query = status ? `?status=${encodeURIComponent(status)}` : "";
        const res = await this.fetchImpl(`${this.serverUrl}/v1/rooms/${encodeURIComponent(this.roomId)}/proposals${query}`, {
            headers,
        });
        if (!res.ok) throw new Error(`Agent failed to list proposals (${res.status})`);
        const data = (await res.json()) as {proposals: ProposalRecord[]};
        return data.proposals;
    }

    /** Register a tracked AI agent run for token/cost metering and Kill-Switch cancellation. */
    async startRun(input: {model?: string; task?: string; status?: AgentRunStatus} = {}): Promise<AgentRunRecord> {
        this.setAgentStatus("thinking", input.task);
        const headers = await this.authHeaders(true);
        const res = await this.fetchImpl(`${this.serverUrl}/v1/rooms/${encodeURIComponent(this.roomId)}/agent-runs`, {
            method: "POST",
            headers,
            body: JSON.stringify({
                agentId: this.agentId,
                model: input.model ?? "default-llm",
                task: input.task ?? "",
                status: input.status ?? "thinking",
            }),
        });
        if (!res.ok) throw new Error(`Agent failed to start run (${res.status})`);
        const data = (await res.json()) as {run: AgentRunRecord};
        return data.run;
    }

    async getRun(runId: string): Promise<AgentRunRecord | null> {
        const headers = await this.authHeaders();
        const res = await this.fetchImpl(
            `${this.serverUrl}/v1/rooms/${encodeURIComponent(this.roomId)}/agent-runs/${encodeURIComponent(runId)}`,
            {headers},
        );
        if (res.status === 404) return null;
        if (!res.ok) throw new Error(`Agent failed to fetch run (${res.status})`);
        const data = (await res.json()) as {run: AgentRunRecord};
        return data.run;
    }

    async updateRun(runId: string, patch: UpdateAgentRunInput): Promise<AgentRunRecord> {
        const headers = await this.authHeaders(true);
        const res = await this.fetchImpl(
            `${this.serverUrl}/v1/rooms/${encodeURIComponent(this.roomId)}/agent-runs/${encodeURIComponent(runId)}`,
            {
                method: "PATCH",
                headers,
                body: JSON.stringify(patch),
            },
        );
        if (!res.ok) throw new Error(`Agent failed to update run (${res.status})`);
        const data = (await res.json()) as {run: AgentRunRecord};
        return data.run;
    }

    /**
     * Collect full LLM-ready collaborative room context: current document text,
     * open anchor threads, pending AI proposals, and active section leases.
     */
    async readStructuredContext(): Promise<AgentStructuredContext> {
        const [openThreads, pendingProposals, activeLeases] = await Promise.all([
            this.listThreads("open"),
            this.listProposals("pending"),
            this.listLeases(),
        ]);
        return {
            roomId: this.roomId,
            text: this.getText(),
            openThreads,
            pendingProposals,
            activeLeases,
        };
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
