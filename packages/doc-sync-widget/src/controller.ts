import {Client} from "@barocss/doc-sync/client";
import type {Schema} from "@barocss/doc-sync";
import {WebSocketTransport} from "@barocss/doc-sync/sync";
import type {Presence, Transport} from "@barocss/doc-sync/sync";

export type WidgetFeature = "presence" | "threads" | "proposals" | "offline-p2p";
export type WidgetTheme = "light" | "dark" | "auto";
export type WidgetStatus = "disconnected" | "connecting" | "synced" | "error";
export type WidgetMode = "cloud" | "offline-p2p";

export interface WidgetAnchorRange {
    anchor: string;
    focus: string;
}

export interface WidgetTextRun {
    text: string;
    marks: string[];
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
    isAgent?: boolean;
}

export interface WidgetProposal {
    id: string;
    roomId: string;
    agentId: string;
    model: string | null;
    operation: "insert" | "replace" | "delete";
    anchor: WidgetAnchorRange | null;
    range: {from: number; to: number} | null;
    originalText: string;
    proposedText: string;
    rationale: string;
    confidence: number | null;
    status: "pending" | "accepted" | "rejected" | "superseded" | "reverted";
    createdAt: number;
    reviewedBy: string | null;
}

export interface WidgetLease {
    id: string;
    roomId: string;
    sectionId: string;
    holder: string;
    intent: string;
    expiresAt: number;
}

export interface WidgetVersion {
    id: string;
    roomId: string;
    label: string;
    text: string;
    model?: Record<string, unknown> | null;
    schemaVersion?: string | null;
    author: string;
    isAgent: boolean;
    proposalId: string | null;
    createdAt: number;
}

export interface WidgetConfig {
    /** Base URL of the DocSync Cloud Server (optional when `features` includes `"offline-p2p"` or `transport` is provided). */
    serverUrl?: string;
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
    /** Optional custom transport (e.g. WebRTC P2P transport over `RtcDataChannelSocket`). */
    transport?: Transport;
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
    mode: WidgetMode;
    status: WidgetStatus;
    text: string;
    runs: WidgetTextRun[];
    canUndo: boolean;
    canRedo: boolean;
    peers: WidgetPeer[];
    threads: WidgetThread[];
    proposals: WidgetProposal[];
    leases: WidgetLease[];
    versions: WidgetVersion[];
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

/**
 * Check whether a JWT token is missing, expired, or expiring within `skewSec` seconds.
 * Non-JWT static/opaque tokens without a 3-segment structure return `false`.
 */
export function isTokenExpiringSoon(token: string | undefined, skewSec = 30, nowMs = Date.now()): boolean {
    if (!token) return true;
    const parts = token.split(".");
    if (parts.length !== 3) return false;
    try {
        const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
        const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
        const json = JSON.parse(atob(padded)) as {exp?: unknown};
        if (typeof json.exp !== "number" || !Number.isFinite(json.exp)) return false;
        return nowMs / 1000 >= json.exp - skewSec;
    } catch {
        return false;
    }
}

function toWebSocketUrl(serverUrl: string): string {
    const trimmed = serverUrl.replace(/\/+$/, "");
    if (trimmed.startsWith("https://")) return `wss://${trimmed.slice("https://".length)}/ws`;
    if (trimmed.startsWith("http://")) return `ws://${trimmed.slice("http://".length)}/ws`;
    if (trimmed.startsWith("ws://") || trimmed.startsWith("wss://")) return `${trimmed}/ws`;
    return `ws://${trimmed}/ws`;
}

function readClientRuns(client: Client): WidgetTextRun[] {
    const rawRuns = client.model().children?.[0]?.runs ?? [];
    const out: WidgetTextRun[] = [];
    for (const run of rawRuns) {
        if ("text" in run && typeof run.text === "string") {
            const marks = Object.entries(run.marks ?? {})
                .filter(([, v]) => v === true)
                .map(([k]) => k);
            out.push({text: run.text, marks});
        }
    }
    return out;
}

function readClientText(client: Client): string {
    return readClientRuns(client).map(r => r.text).join("");
}

/**
 * DOM-independent controller powering `<doc-sync-editor>`.
 * Manages delegated Room JWT boot, WebSocket/P2P CRDT sync, Rich-Text marks,
 * Undo/Redo, CRDT selection anchors, Presence, and anchor-bound threads.
 */
export class DocSyncWidgetController {
    readonly serverUrl: string;
    readonly roomId: string;
    readonly actor: string;
    readonly actorName: string;
    readonly actorColor: string;
    readonly features: ReadonlySet<WidgetFeature>;
    readonly theme: WidgetTheme;
    readonly mode: WidgetMode;
    private readonly schema: Schema;
    private readonly staticToken?: string;
    private readonly authEndpoint?: string;
    private readonly customTransport?: Transport;
    private readonly fetchImpl: typeof fetch;

    private client: Client | null = null;
    private unsubscribeClient: (() => void) | null = null;
    private eventSource: {close(): void} | null = null;
    private activeToken: string | undefined;
    private state: WidgetState;
    private readonly listeners = new Set<(state: WidgetState) => void>();

    constructor(config: WidgetConfig) {
        if (!config.roomId) throw new Error("DocSyncWidgetController requires roomId");
        const features = new Set<WidgetFeature>(config.features ?? ["presence", "threads"]);
        const isOffline = features.has("offline-p2p") && !config.serverUrl;
        if (!config.serverUrl && !config.transport && !isOffline) {
            throw new Error("DocSyncWidgetController requires serverUrl (or features: ['offline-p2p'] / custom transport)");
        }
        this.serverUrl = (config.serverUrl ?? "").replace(/\/+$/, "");
        this.roomId = config.roomId;
        this.actor = config.actor?.trim() || `user-${Math.random().toString(36).slice(2, 7)}`;
        this.actorName = config.actorName?.trim() || this.actor;
        this.actorColor = config.actorColor?.trim() || pickColor(this.actor);
        this.staticToken = config.token;
        this.authEndpoint = config.authEndpoint;
        this.customTransport = config.transport;
        this.theme = config.theme ?? "auto";
        this.features = features;
        this.mode = isOffline || Boolean(config.transport && features.has("offline-p2p")) ? "offline-p2p" : "cloud";
        this.schema = config.schema ?? DEFAULT_WIDGET_SCHEMA;
        this.fetchImpl = config.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
        this.activeToken = config.token;
        this.state = {
            mode: this.mode,
            status: "disconnected",
            text: "",
            runs: [],
            canUndo: false,
            canRedo: false,
            peers: [],
            threads: [],
            proposals: [],
            leases: [],
            versions: [],
            error: null,
        };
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

    /** Connect to the DocSync Cloud Server (or start offline-p2p/local session) and load threads. */
    connect(): void {
        this.disconnect();

        const useLocalOnly = this.mode === "offline-p2p" && !this.customTransport && !this.serverUrl;
        const transport: Transport | undefined = useLocalOnly
            ? undefined
            : (this.customTransport ?? new WebSocketTransport({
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
            }));

        this.patchState({status: useLocalOnly ? "synced" : "connecting", error: null});

        const client = new Client({
            schema: this.schema,
            actor: this.actor,
            ...(transport ? {transport} : {}),
        });
        this.client = client;

        const syncStateFromClient = () => {
            const peers: WidgetPeer[] = [];
            for (const p of client.presence() as Iterable<Presence>) {
                const displayName = p.name || p.actor;
                peers.push({
                    actor: p.actor,
                    name: displayName,
                    color: p.color || pickColor(p.actor),
                    isAgent: p.actor.startsWith("agent-") || displayName.startsWith("[AI]"),
                });
            }
            const runs = readClientRuns(client);
            const history = client.historyStatus();
            const isOnline = useLocalOnly || client.online;
            this.patchState({
                status: isOnline ? "synced" : this.state.status,
                text: runs.map(r => r.text).join(""),
                runs,
                canUndo: history.canUndo,
                canRedo: history.canRedo,
                peers,
                error: isOnline ? null : this.state.error,
            });
        };

        this.unsubscribeClient = client.subscribe({update: syncStateFromClient});
        client.connect();
        if (useLocalOnly) {
            syncStateFromClient();
        }

        if (!useLocalOnly && this.features.has("presence")) {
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

        if (this.serverUrl && this.features.has("threads")) {
            void this.refreshThreads().catch(() => undefined);
        }
        if (this.serverUrl && this.features.has("proposals")) {
            void this.refreshProposals().catch(() => undefined);
            void this.refreshLeases().catch(() => undefined);
            void this.refreshVersions().catch(() => undefined);
        }
        if (this.serverUrl && (this.features.has("threads") || this.features.has("proposals"))) {
            void this.startEventStream().catch(() => undefined);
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

    /** Toggle a Rich-Text mark (`bold` or `italic`) across `[start, end)` in the first text block. */
    toggleMark(mark: "bold" | "italic", start: number, end: number): boolean {
        const client = this.client;
        if (!client) return false;
        const from = Math.max(0, Math.min(start, end));
        const to = Math.max(from, Math.max(start, end));
        const length = to - from;
        if (length <= 0) return false;

        const hasMarkAcrossSelection = this.isMarkActive(mark, from, to);
        client.edit([{op: "update", at: [0, from], length, attrs: {[mark]: !hasMarkAcrossSelection}}]);
        return !hasMarkAcrossSelection;
    }

    /** Check whether every character in `[start, end)` currently has `mark`. */
    isMarkActive(mark: "bold" | "italic", start: number, end: number): boolean {
        if (!this.client || end <= start) return false;
        const runs = readClientRuns(this.client);
        let offset = 0;
        let covered = 0;
        for (const run of runs) {
            const runStart = offset;
            const runEnd = offset + run.text.length;
            offset = runEnd;
            const overlapStart = Math.max(start, runStart);
            const overlapEnd = Math.min(end, runEnd);
            if (overlapEnd > overlapStart) {
                if (!run.marks.includes(mark)) return false;
                covered += overlapEnd - overlapStart;
            }
        }
        return covered > 0;
    }

    /** Undo the last local edit in the CRDT history. */
    undo(): boolean {
        if (!this.client) return false;
        return Boolean(this.client.undo());
    }

    /** Redo the last undone local edit in the CRDT history. */
    redo(): boolean {
        if (!this.client) return false;
        return Boolean(this.client.redo());
    }

    /** Capture an immutable CRDT selection anchor range for `[start, end)`. */
    captureAnchorRange(start: number, end: number): WidgetAnchorRange | null {
        if (!this.client) return null;
        const from = Math.max(0, Math.min(start, end));
        const to = Math.max(from, Math.max(start, end));
        return this.client.captureSelection({anchor: [0, from], focus: [0, to]});
    }

    /** Resolve an immutable CRDT selection anchor back to current `[start, end)` character offsets. */
    resolveAnchorRange(range: WidgetAnchorRange | null): {start: number; end: number} | null {
        if (!this.client || !range) return null;
        const resolved = this.client.resolveSelection(range);
        if (!resolved) return null;
        const a = resolved.anchor.at(-1) ?? 0;
        const f = resolved.focus.at(-1) ?? a;
        return {start: Math.min(a, f), end: Math.max(a, f)};
    }

    /** Fetch room threads from `/v1/rooms/:roomId/threads`. */
    async refreshThreads(status?: "open" | "resolved"): Promise<WidgetThread[]> {
        if (!this.serverUrl) return this.state.threads;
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
        if (!this.serverUrl) {
            throw new Error("Threads API requires serverUrl");
        }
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
        if (!this.serverUrl) {
            throw new Error("Threads API requires serverUrl");
        }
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
        if (!this.serverUrl) {
            throw new Error("Threads API requires serverUrl");
        }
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

    /** Fetch AI edit proposals for this room. */
    async refreshProposals(status?: "pending" | "accepted" | "rejected" | "reverted"): Promise<WidgetProposal[]> {
        if (!this.serverUrl) return this.state.proposals;
        const headers = await this.buildAuthHeaders();
        const query = status ? `?status=${encodeURIComponent(status)}` : "";
        const res = await this.fetchImpl(`${this.serverUrl}/v1/rooms/${encodeURIComponent(this.roomId)}/proposals${query}`, {
            headers,
        });
        if (!res.ok) {
            throw new Error(`Failed to fetch proposals (${res.status})`);
        }
        const data = (await res.json()) as {proposals: WidgetProposal[]};
        this.patchState({proposals: data.proposals});
        return data.proposals;
    }

    /** Fetch active cooperative AI section leases for this room. */
    async refreshLeases(): Promise<WidgetLease[]> {
        if (!this.serverUrl) return this.state.leases;
        const headers = await this.buildAuthHeaders();
        const res = await this.fetchImpl(`${this.serverUrl}/v1/rooms/${encodeURIComponent(this.roomId)}/leases`, {
            headers,
        });
        if (!res.ok) {
            throw new Error(`Failed to fetch leases (${res.status})`);
        }
        const data = (await res.json()) as {leases: WidgetLease[]};
        this.patchState({leases: data.leases});
        return data.leases;
    }

    /**
     * Accept a pending AI proposal and atomically apply its diff to the live CRDT document.
     */
    async acceptProposal(proposalId: string, note?: string): Promise<WidgetProposal> {
        if (!this.serverUrl) throw new Error("Proposals API requires serverUrl");
        const headers = await this.buildAuthHeaders(true);
        const res = await this.fetchImpl(
            `${this.serverUrl}/v1/rooms/${encodeURIComponent(this.roomId)}/proposals/${encodeURIComponent(proposalId)}/accept`,
            {
                method: "POST",
                headers,
                body: JSON.stringify({reviewer: this.actor, note}),
            },
        );
        if (!res.ok) {
            throw new Error(`Failed to accept proposal (${res.status})`);
        }
        const data = (await res.json()) as {proposal: WidgetProposal};
        const p = data.proposal;

        const current = this.state.text;
        let nextText = current;
        const resolved = this.resolveAnchorRange(p.anchor);
        if (resolved && resolved.end >= resolved.start) {
            nextText = current.slice(0, resolved.start) + p.proposedText + current.slice(resolved.end);
        } else if (p.range && p.range.to >= p.range.from && p.range.from <= current.length) {
            nextText = current.slice(0, p.range.from) + p.proposedText + current.slice(p.range.to);
        } else if (p.originalText && current.includes(p.originalText)) {
            nextText = current.replace(p.originalText, p.proposedText);
        } else {
            nextText = current ? `${current}\n${p.proposedText}` : p.proposedText;
        }
        if (nextText !== current) {
            this.applyTextDiff(nextText);
        }

        const updated = this.state.proposals.map(item => (item.id === proposalId ? p : item));
        this.patchState({proposals: updated});
        return p;
    }

    /** Reject a pending AI proposal with an optional review note. */
    async rejectProposal(proposalId: string, note?: string): Promise<WidgetProposal> {
        if (!this.serverUrl) throw new Error("Proposals API requires serverUrl");
        const headers = await this.buildAuthHeaders(true);
        const res = await this.fetchImpl(
            `${this.serverUrl}/v1/rooms/${encodeURIComponent(this.roomId)}/proposals/${encodeURIComponent(proposalId)}/reject`,
            {
                method: "POST",
                headers,
                body: JSON.stringify({reviewer: this.actor, note}),
            },
        );
        if (!res.ok) {
            throw new Error(`Failed to reject proposal (${res.status})`);
        }
        const data = (await res.json()) as {proposal: WidgetProposal};
        const updated = this.state.proposals.map(item => (item.id === proposalId ? data.proposal : item));
        this.patchState({proposals: updated});
        return data.proposal;
    }

    /** Invoke server-side autonomous Ask AI (`POST /v1/rooms/:id/ask-ai`) to generate a Track-Changes proposal. */
    async askAi(
        prompt: string,
        options: {originalText?: string; anchor?: WidgetAnchorRange | null; range?: {from: number; to: number} | null} = {},
    ): Promise<WidgetProposal> {
        if (!this.serverUrl) throw new Error("Ask AI requires serverUrl");
        const headers = await this.buildAuthHeaders(true);
        const res = await this.fetchImpl(`${this.serverUrl}/v1/rooms/${encodeURIComponent(this.roomId)}/ask-ai`, {
            method: "POST",
            headers,
            body: JSON.stringify({
                prompt,
                originalText: options.originalText ?? "",
                documentText: this.state.text,
                anchor: options.anchor ?? null,
                range: options.range ?? null,
            }),
        });
        if (!res.ok) {
            const err = (await res.json().catch(() => ({}))) as {message?: string};
            throw new Error(err.message ?? `Ask AI failed (${res.status})`);
        }
        const data = (await res.json()) as {proposal: WidgetProposal};
        const exists = this.state.proposals.some(p => p.id === data.proposal.id);
        this.patchState({
            proposals: exists
                ? this.state.proposals.map(p => (p.id === data.proposal.id ? data.proposal : p))
                : [data.proposal, ...this.state.proposals],
        });
        return data.proposal;
    }

    /** Fetch named version snapshots for time-travel rollback. */
    async refreshVersions(limit = 20): Promise<WidgetVersion[]> {
        if (!this.serverUrl) return this.state.versions;
        const headers = await this.buildAuthHeaders();
        const res = await this.fetchImpl(
            `${this.serverUrl}/v1/rooms/${encodeURIComponent(this.roomId)}/versions?limit=${limit}`,
            {headers},
        );
        if (!res.ok) throw new Error(`Failed to fetch versions (${res.status})`);
        const data = (await res.json()) as {versions: WidgetVersion[]};
        this.patchState({versions: data.versions});
        return data.versions;
    }

    /** Save a named time-travel snapshot of the current CRDT document model and text. */
    async createVersion(label?: string): Promise<WidgetVersion> {
        if (!this.serverUrl) throw new Error("Versions API requires serverUrl");
        const headers = await this.buildAuthHeaders(true);
        const model = this.client ? this.client.model() : null;
        const res = await this.fetchImpl(`${this.serverUrl}/v1/rooms/${encodeURIComponent(this.roomId)}/versions`, {
            method: "POST",
            headers,
            body: JSON.stringify({label, text: this.state.text, model, author: this.actor}),
        });
        if (!res.ok) throw new Error(`Failed to save version snapshot (${res.status})`);
        const data = (await res.json()) as {version: WidgetVersion};
        const exists = this.state.versions.some(v => v.id === data.version.id);
        this.patchState({versions: exists ? this.state.versions : [data.version, ...this.state.versions]});
        return data.version;
    }

    /** Restore a saved version snapshot (rich CRDT model on server when available, else plain-text diff fallback). */
    async restoreVersion(versionId: string): Promise<WidgetVersion> {
        if (!this.serverUrl) throw new Error("Versions API requires serverUrl");
        const headers = await this.buildAuthHeaders(true);
        const res = await this.fetchImpl(
            `${this.serverUrl}/v1/rooms/${encodeURIComponent(this.roomId)}/versions/${encodeURIComponent(versionId)}/restore`,
            {method: "POST", headers, body: JSON.stringify({})},
        );
        if (!res.ok) throw new Error(`Failed to restore version (${res.status})`);
        const data = (await res.json()) as {version: WidgetVersion; restoredText: string; appliedOnServer?: boolean};
        if (!data.appliedOnServer && data.restoredText !== this.state.text) {
            this.applyTextDiff(data.restoredText);
        }
        return data.version;
    }

    disconnect(): void {
        this.stopEventStream();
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

    /** Apply a room-scoped SSE event (`proposal.*`, `lease.*`, `thread.*`) directly into widget state. */
    handleRoomEvent(type: string, data: Record<string, unknown>): void {
        if (type === "proposal.created" || type === "proposal.accepted" || type === "proposal.rejected" || type === "proposal.reverted") {
            const p = data.proposal as WidgetProposal | undefined;
            if (!p?.id) return;
            const exists = this.state.proposals.some(item => item.id === p.id);
            const next = exists
                ? this.state.proposals.map(item => (item.id === p.id ? p : item))
                : [p, ...this.state.proposals];
            this.patchState({proposals: next});
            return;
        }
        if (type === "lease.acquired") {
            const l = data.lease as WidgetLease | undefined;
            if (!l?.id) return;
            const exists = this.state.leases.some(item => item.id === l.id);
            const next = exists
                ? this.state.leases.map(item => (item.id === l.id ? l : item))
                : [...this.state.leases, l];
            this.patchState({leases: next});
            return;
        }
        if (type === "lease.released") {
            const leaseId = typeof data.leaseId === "string" ? data.leaseId : "";
            if (!leaseId) return;
            this.patchState({leases: this.state.leases.filter(item => item.id !== leaseId)});
            return;
        }
        if (type === "thread.created" || type === "thread.updated") {
            const t = data.thread as WidgetThread | undefined;
            if (!t?.id) return;
            const exists = this.state.threads.some(item => item.id === t.id);
            const next = exists
                ? this.state.threads.map(item => (item.id === t.id ? t : item))
                : [...this.state.threads, t];
            this.patchState({threads: next});
            return;
        }
        if (type === "comment.created") {
            const threadId = typeof data.threadId === "string" ? data.threadId : "";
            const comment = data.comment as WidgetComment | undefined;
            if (!threadId || !comment?.id) return;
            const next = this.state.threads.map(t => {
                if (t.id !== threadId) return t;
                if (t.comments.some(c => c.id === comment.id)) return t;
                return {...t, comments: [...t.comments, comment]};
            });
            this.patchState({threads: next});
            return;
        }
        if (type === "version.created") {
            const v = data.version as WidgetVersion | undefined;
            if (!v?.id) return;
            const exists = this.state.versions.some(item => item.id === v.id);
            if (!exists) this.patchState({versions: [v, ...this.state.versions]});
        }
    }

    private async startEventStream(): Promise<void> {
        if (typeof EventSource === "undefined" || !this.serverUrl) return;
        this.stopEventStream();
        const needsRefresh = Boolean(this.authEndpoint) && isTokenExpiringSoon(this.activeToken);
        const token = !needsRefresh && this.activeToken
            ? this.activeToken
            : (this.authEndpoint || this.staticToken ? await this.resolveToken().catch(() => "") : "");
        const qs = token ? `?token=${encodeURIComponent(token)}` : "";
        const es = new EventSource(`${this.serverUrl}/v1/rooms/${encodeURIComponent(this.roomId)}/events${qs}`);
        const eventTypes = [
            "proposal.created",
            "proposal.accepted",
            "proposal.rejected",
            "proposal.reverted",
            "lease.acquired",
            "lease.released",
            "thread.created",
            "comment.created",
            "thread.updated",
            "version.created",
        ];
        for (const evType of eventTypes) {
            es.addEventListener(evType, raw => {
                try {
                    const parsed = JSON.parse((raw as MessageEvent).data) as {data?: Record<string, unknown>};
                    if (parsed.data) this.handleRoomEvent(evType, parsed.data);
                } catch {
                    // Ignore malformed event payloads.
                }
            });
        }
        this.eventSource = es;
    }

    private stopEventStream(): void {
        if (this.eventSource) {
            this.eventSource.close();
            this.eventSource = null;
        }
    }

    private async buildAuthHeaders(json = false): Promise<Record<string, string>> {
        const headers: Record<string, string> = {};
        if (json) headers["content-type"] = "application/json";
        const needsRefresh = Boolean(this.authEndpoint) && isTokenExpiringSoon(this.activeToken);
        const token = !needsRefresh && this.activeToken
            ? this.activeToken
            : (this.authEndpoint || this.staticToken ? await this.resolveToken() : "");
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
