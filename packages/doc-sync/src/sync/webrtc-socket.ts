import {SOCKET_READY_STATE} from "./ws-protocol.ts";
import type {MessageSocket} from "./ws-protocol.ts";
import {WebSocketTransport} from "./ws-transport.ts";
import type {WebSocketTransportOptions} from "./ws-transport.ts";

/**
 * Minimal structural interface matching the standard browser `RTCDataChannel`
 * (and Node WebRTC libraries such as `node-datachannel` / `werift`) without
 * requiring DOM lib types at compile time.
 */
export interface RtcDataChannelLike {
    readonly readyState: "connecting" | "open" | "closing" | "closed";
    send(data: string): void;
    close(): void;
    onopen: ((event?: unknown) => void) | null;
    onmessage: ((event: {data: unknown}) => void) | null;
    onclose: ((event?: unknown) => void) | null;
    onerror: ((event?: unknown) => void) | null;
}

export interface RtcDataChannelSocketOptions {
    /**
     * Maximum UTF-16 character length per SCTP data channel message before automatic
     * chunking kicks in (default: 16_000 for cross-browser WebRTC compatibility).
     * Set to `Infinity` to disable chunking.
     */
    maxChunkChars?: number;
    /** Maximum number of concurrently buffered incomplete inbound chunked messages (default: 32). */
    maxPendingAssemblies?: number;
}

type ChunkEnvelope = {
    __ds_chunk: 1;
    id: string;
    idx: number;
    total: number;
    data: string;
};

type AssemblyBuffer = {
    total: number;
    received: number;
    parts: Array<string | undefined>;
};

const CHUNK_PREFIX = '{"__ds_chunk":1,';

function mapReadyState(state: RtcDataChannelLike["readyState"]): number {
    switch (state) {
        case "connecting": return SOCKET_READY_STATE.CONNECTING;
        case "open": return SOCKET_READY_STATE.OPEN;
        case "closing": return SOCKET_READY_STATE.CLOSING;
        case "closed": return SOCKET_READY_STATE.CLOSED;
    }
}

/**
 * Adapts a WebRTC `RTCDataChannel` to `MessageSocket` with transparent chunking
 * and reassembly for large CRDT snapshots and operations.
 */
export class RtcDataChannelSocket implements MessageSocket {
    private readonly channel: RtcDataChannelLike;
    private readonly maxChunkChars: number;
    private readonly maxPendingAssemblies: number;
    private readonly assemblies = new Map<string, AssemblyBuffer>();
    private chunkCounter = 0;

    onopen: (() => void) | null = null;
    onmessage: ((event: {data: unknown}) => void) | null = null;
    onclose: ((event: {code?: number; reason?: string}) => void) | null = null;
    onerror: ((event: unknown) => void) | null = null;

    constructor(channel: RtcDataChannelLike, options: RtcDataChannelSocketOptions = {}) {
        const maxChunkChars = options.maxChunkChars ?? 16_000;
        if (maxChunkChars !== Infinity && (!Number.isSafeInteger(maxChunkChars) || maxChunkChars < 64)) {
            throw new Error("maxChunkChars must be Infinity or an integer >= 64");
        }
        this.channel = channel;
        this.maxChunkChars = maxChunkChars;
        this.maxPendingAssemblies = options.maxPendingAssemblies ?? 32;

        this.channel.onopen = () => {
            this.onopen?.();
        };
        this.channel.onmessage = event => {
            this.handleInbound(event.data);
        };
        this.channel.onclose = () => {
            this.assemblies.clear();
            this.onclose?.({code: 1000, reason: "datachannel_closed"});
        };
        this.channel.onerror = event => {
            this.onerror?.(event);
        };
    }

    get readyState(): number {
        return mapReadyState(this.channel.readyState);
    }

    send(data: string): void {
        if (this.readyState !== SOCKET_READY_STATE.OPEN) {
            throw new Error("RtcDataChannelSocket is not open");
        }
        if (data.length <= this.maxChunkChars) {
            this.channel.send(data);
            return;
        }
        const id = `c${++this.chunkCounter}`;
        const total = Math.ceil(data.length / this.maxChunkChars);
        for (let idx = 0; idx < total; idx += 1) {
            const slice = data.slice(idx * this.maxChunkChars, (idx + 1) * this.maxChunkChars);
            const envelope: ChunkEnvelope = {
                __ds_chunk: 1,
                id,
                idx,
                total,
                data: slice,
            };
            this.channel.send(JSON.stringify(envelope));
        }
    }

    close(): void {
        this.assemblies.clear();
        if (this.channel.readyState !== "closed") {
            this.channel.close();
        }
    }

    private handleInbound(raw: unknown): void {
        if (typeof raw !== "string" || !raw.startsWith(CHUNK_PREFIX)) {
            this.onmessage?.({data: raw});
            return;
        }
        let parsed: unknown;
        try {
            parsed = JSON.parse(raw);
        } catch {
            this.onmessage?.({data: raw});
            return;
        }
        if (!isChunkEnvelope(parsed)) {
            this.onmessage?.({data: raw});
            return;
        }

        let assembly = this.assemblies.get(parsed.id);
        if (!assembly) {
            if (this.assemblies.size >= this.maxPendingAssemblies) {
                const oldestKey = this.assemblies.keys().next().value;
                if (oldestKey !== undefined) this.assemblies.delete(oldestKey);
            }
            assembly = {
                total: parsed.total,
                received: 0,
                parts: new Array<string | undefined>(parsed.total),
            };
            this.assemblies.set(parsed.id, assembly);
        }
        if (parsed.total !== assembly.total || parsed.idx >= assembly.total) {
            this.assemblies.delete(parsed.id);
            return;
        }
        if (assembly.parts[parsed.idx] === undefined) {
            assembly.parts[parsed.idx] = parsed.data;
            assembly.received += 1;
        }
        if (assembly.received === assembly.total) {
            this.assemblies.delete(parsed.id);
            this.onmessage?.({data: assembly.parts.join("")});
        }
    }
}

function isChunkEnvelope(value: unknown): value is ChunkEnvelope {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
    const obj = value as Record<string, unknown>;
    return (
        obj.__ds_chunk === 1 &&
        typeof obj.id === "string" &&
        obj.id.length > 0 &&
        typeof obj.idx === "number" &&
        Number.isSafeInteger(obj.idx) &&
        obj.idx >= 0 &&
        typeof obj.total === "number" &&
        Number.isSafeInteger(obj.total) &&
        obj.total >= 1 &&
        typeof obj.data === "string"
    );
}

/** Type guard distinguishing a WebRTC `RTCDataChannel` from a numeric-readyState `MessageSocket`. */
export function isRtcDataChannelLike(socket: RtcDataChannelLike | MessageSocket): socket is RtcDataChannelLike {
    return typeof socket.readyState === "string";
}

export type WebRtcTransportOptions = Omit<WebSocketTransportOptions, "url" | "createSocket"> & {
    /** Options forwarded to `RtcDataChannelSocket` (such as `maxChunkChars`). */
    socketOptions?: RtcDataChannelSocketOptions;
};

/**
 * Create a `SyncClient`-compatible `Transport` over an established or connecting WebRTC `RTCDataChannel`.
 * Automatic reconnect defaults to `false` because WebRTC peer re-establishment is driven by signaling.
 */
export function createWebRtcTransport(
    channel: RtcDataChannelLike,
    options: WebRtcTransportOptions,
): WebSocketTransport {
    const {socketOptions, reconnect = false, ...rest} = options;
    return new WebSocketTransport({
        ...rest,
        reconnect,
        createSocket: () => new RtcDataChannelSocket(channel, socketOptions),
    });
}
