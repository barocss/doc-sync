import {BINARY_WIRE_CAPABILITY, encodeBinaryWsClientFrame} from "../crdt/binary-codec.ts";
import {PROTOCOL_VERSION} from "./protocol.ts";
import {parseWsServerFrame, sendSocketPayload, SOCKET_READY_STATE} from "./ws-protocol.ts";
import type {Outbound, Presence, ServerEvent, Transport} from "./protocol.ts";
import type {MessageSocket, WsClientFrame} from "./ws-protocol.ts";

export interface WebSocketTransportOptions {
    /** Endpoint URL passed to the socket factory. Optional when `createSocket` does not need a URL. */
    url?: string;
    /** Document / room identifier. */
    docId: string;
    /** Local actor identifier. */
    actor: string;
    /** Optional auth credential sent in the initial `auth` frame (or refreshed via callback). */
    token?: string | (() => string | Promise<string>);
    /**
     * Wire encoding preference (default: `"json"`).
     * When set to `"binary"`, the initial `auth` handshake requests `"binary-v1"` and upgrades
     * bidirectional `change`, `ack`, `presence`, and `event` frames to `"DSB1"` binary once confirmed by `hello`.
     */
    wireFormat?: "json" | "binary";
    /**
     * Custom socket factory for WebRTC RTCDataChannel adapters, BroadcastChannel,
     * environments without a global WebSocket, or deterministic tests.
     */
    createSocket?: (url: string) => MessageSocket;
    /** Request acknowledgment timeout in milliseconds (default: 15_000). */
    requestTimeoutMs?: number;
    /** Minimum interval between outbound presence frames in milliseconds (default: 50; 0 disables throttling). */
    presenceThrottleMs?: number;
    /** Enable automatic reconnect on unexpected socket close (default: true). */
    reconnect?: boolean;
    /** Initial reconnect delay in milliseconds (default: 250). */
    reconnectBaseMs?: number;
    /** Maximum reconnect delay in milliseconds (default: 10_000). */
    reconnectMaxMs?: number;
    /** Optional callback for transport-level server errors without a pending requestId. */
    onError?: (error: {status: number; code: string; message: string; retryAfterSec?: number}) => void;
}

type PendingRequest = {
    resolve: () => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
};

/**
 * Bidirectional socket transport implementing `Transport` for `SyncClient`.
 * Works with WebSocket (cloud SaaS) and any `MessageSocket` adapter (e.g. WebRTC RTCDataChannel).
 */
export class WebSocketTransport implements Transport {
    private readonly url: string;
    private readonly docId: string;
    private readonly actor: string;
    private readonly tokenOption?: string | (() => string | Promise<string>);
    private readonly wireFormat: "json" | "binary";
    private readonly createSocket: (url: string) => MessageSocket;
    private readonly requestTimeoutMs: number;
    private readonly presenceThrottleMs: number;
    private readonly reconnectEnabled: boolean;
    private readonly reconnectBaseMs: number;
    private readonly reconnectMaxMs: number;
    private readonly onError?: WebSocketTransportOptions["onError"];

    private socket: MessageSocket | null = null;
    private negotiatedBinary = false;
    private active = false;
    private subscriptionId = 0;
    private lastServerSeq = 0;
    private epoch: string | undefined;
    private schemaVersion: string | undefined;
    private onEvent: ((event: ServerEvent) => void) | null = null;
    private requestCounter = 0;
    private readonly pending = new Map<string, PendingRequest>();
    private reconnectAttempts = 0;
    private reconnectTimer: ReturnType<typeof setTimeout> | null = null;

    private lastPresenceSentAt = 0;
    private pendingPresence: Presence | null = null;
    private presenceTimer: ReturnType<typeof setTimeout> | null = null;

    constructor(options: WebSocketTransportOptions) {
        if (!options.docId) throw new Error("WebSocketTransport requires a non-empty docId");
        if (!options.actor) throw new Error("WebSocketTransport requires a non-empty actor");
        if (!options.url && !options.createSocket) {
            throw new Error("WebSocketTransport requires either url or createSocket");
        }
        this.url = options.url ?? "";
        this.docId = options.docId;
        this.actor = options.actor;
        this.tokenOption = options.token;
        this.wireFormat = options.wireFormat ?? "json";
        this.createSocket = options.createSocket ?? defaultCreateWebSocket;
        this.requestTimeoutMs = options.requestTimeoutMs ?? 15_000;
        this.presenceThrottleMs = Math.max(0, options.presenceThrottleMs ?? 50);
        this.reconnectEnabled = options.reconnect ?? true;
        this.reconnectBaseMs = Math.max(10, options.reconnectBaseMs ?? 250);
        this.reconnectMaxMs = Math.max(this.reconnectBaseMs, options.reconnectMaxMs ?? 10_000);
        this.onError = options.onError;
    }

    /** Whether the current connected session has negotiated `"binary-v1"` wire encoding. */
    get binaryActive(): boolean {
        return this.negotiatedBinary;
    }

    private transmitFrame(socket: MessageSocket, frame: WsClientFrame): void {
        if (this.negotiatedBinary && frame.type !== "auth") {
            sendSocketPayload(socket, encodeBinaryWsClientFrame(frame));
        } else {
            socket.send(JSON.stringify(frame));
        }
    }

    subscribe(since: number, onEvent: (event: ServerEvent) => void, epoch?: string, schemaVersion?: string): () => void {
        this.teardownSocket();
        const subscriptionId = ++this.subscriptionId;
        this.active = true;
        this.lastServerSeq = since;
        this.epoch = epoch;
        this.schemaVersion = schemaVersion;
        this.onEvent = onEvent;
        this.reconnectAttempts = 0;

        this.openConnection(subscriptionId);

        return () => {
            if (this.subscriptionId !== subscriptionId) return;
            this.active = false;
            this.onEvent = null;
            this.clearReconnectTimer();
            this.clearPresenceTimer();
            this.rejectAllPending(new Error("WebSocketTransport unsubscribed"));
            this.teardownSocket();
        };
    }

    async send(message: Outbound): Promise<void> {
        const socket = this.socket;
        if (!socket || socket.readyState !== SOCKET_READY_STATE.OPEN) {
            throw new Error("WebSocketTransport is not connected");
        }
        const requestId = `req-${++this.requestCounter}`;
        const frame: WsClientFrame = message.kind === "change"
            ? {
                type: "change",
                requestId,
                change: message.change,
                ...(this.epoch ? {epoch: this.epoch} : {}),
                ...(this.schemaVersion ? {schemaVersion: this.schemaVersion} : {}),
            }
            : {
                type: "ack",
                requestId,
                ack: message.ack,
                ...(this.epoch ? {epoch: this.epoch} : {}),
                ...(this.schemaVersion ? {schemaVersion: this.schemaVersion} : {}),
            };

        return new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(requestId);
                reject(new Error(`WebSocketTransport request ${requestId} timed out`));
            }, this.requestTimeoutMs);
            this.pending.set(requestId, {resolve, reject, timer});
            try {
                this.transmitFrame(socket, frame);
            } catch (error) {
                clearTimeout(timer);
                this.pending.delete(requestId);
                reject(error instanceof Error ? error : new Error(String(error)));
            }
        });
    }

    sendPresence(presence: Presence): void {
        if (this.presenceThrottleMs === 0) {
            this.flushPresence(presence);
            return;
        }
        const now = Date.now();
        const elapsed = now - this.lastPresenceSentAt;
        if (elapsed >= this.presenceThrottleMs && !this.presenceTimer) {
            this.flushPresence(presence);
            return;
        }
        this.pendingPresence = presence;
        if (!this.presenceTimer) {
            const delay = Math.max(0, this.presenceThrottleMs - elapsed);
            this.presenceTimer = setTimeout(() => {
                this.presenceTimer = null;
                const next = this.pendingPresence;
                this.pendingPresence = null;
                if (next) this.flushPresence(next);
            }, delay);
        }
    }

    leave(): void {
        const socket = this.socket;
        if (!socket || socket.readyState !== SOCKET_READY_STATE.OPEN) return;
        const frame: WsClientFrame = {type: "leave", actor: this.actor};
        try {
            this.transmitFrame(socket, frame);
        } catch {
            // Best-effort leave notification.
        }
    }

    private flushPresence(presence: Presence): void {
        const socket = this.socket;
        if (!socket || socket.readyState !== SOCKET_READY_STATE.OPEN) return;
        this.lastPresenceSentAt = Date.now();
        const frame: WsClientFrame = {type: "presence", presence};
        try {
            this.transmitFrame(socket, frame);
        } catch {
            // Ephemeral presence drop is safe.
        }
    }

    private openConnection(subscriptionId: number): void {
        if (!this.active || this.subscriptionId !== subscriptionId) return;
        const socket = this.createSocket(this.url);
        if (this.wireFormat === "binary" && "binaryType" in (socket as object)) {
            (socket as unknown as {binaryType: string}).binaryType = "arraybuffer";
        }
        this.socket = socket;
        this.negotiatedBinary = false;

        socket.onopen = () => {
            if (!this.active || this.subscriptionId !== subscriptionId || this.socket !== socket) return;
            this.reconnectAttempts = 0;
            void this.sendAuthHandshake(socket, subscriptionId);
        };

        socket.onmessage = event => {
            if (!this.active || this.subscriptionId !== subscriptionId || this.socket !== socket) return;
            const frame = parseWsServerFrame(event.data);
            if (!frame) return;
            this.handleServerFrame(frame);
        };

        socket.onclose = () => {
            if (this.socket === socket) this.socket = null;
            this.negotiatedBinary = false;
            this.rejectAllPending(new Error("WebSocketTransport connection closed"));
            if (!this.active || this.subscriptionId !== subscriptionId) return;
            if (this.reconnectEnabled) {
                this.scheduleReconnect(subscriptionId);
            }
        };

        socket.onerror = () => {
            // Close event handles reconnect and pending request rejection.
        };

        if (socket.readyState === SOCKET_READY_STATE.OPEN) {
            this.reconnectAttempts = 0;
            void this.sendAuthHandshake(socket, subscriptionId);
        }
    }

    private async sendAuthHandshake(socket: MessageSocket, subscriptionId: number): Promise<void> {
        let token: string | undefined;
        try {
            if (typeof this.tokenOption === "function") {
                token = await this.tokenOption();
            } else {
                token = this.tokenOption;
            }
        } catch (error) {
            this.onError?.({
                status: 401,
                code: "token_provider_error",
                message: error instanceof Error ? error.message : String(error),
            });
            return;
        }
        if (!this.active || this.subscriptionId !== subscriptionId || this.socket !== socket) return;
        if (socket.readyState !== SOCKET_READY_STATE.OPEN) return;

        const authFrame: WsClientFrame = {
            type: "auth",
            protocol: PROTOCOL_VERSION,
            docId: this.docId,
            actor: this.actor,
            since: this.lastServerSeq,
            ...(token ? {token} : {}),
            ...(this.epoch ? {epoch: this.epoch} : {}),
            ...(this.schemaVersion ? {schemaVersion: this.schemaVersion} : {}),
            ...(this.wireFormat === "binary" ? {capabilities: [BINARY_WIRE_CAPABILITY]} : {}),
        };
        socket.send(JSON.stringify(authFrame));
    }

    private handleServerFrame(frame: ReturnType<typeof parseWsServerFrame>): void {
        if (!frame) return;
        switch (frame.type) {
            case "event": {
                const ev = frame.event;
                if (ev.type === "hello") {
                    if (typeof ev.epoch === "string") this.epoch = ev.epoch;
                    if (typeof ev.serverSeq === "number") this.lastServerSeq = ev.serverSeq;
                    if (typeof ev.schemaVersion === "string") this.schemaVersion = ev.schemaVersion;
                    this.negotiatedBinary =
                        this.wireFormat === "binary" &&
                        Boolean(ev.capabilities?.includes(BINARY_WIRE_CAPABILITY));
                } else if (ev.type === "change") {
                    this.lastServerSeq = Math.max(this.lastServerSeq, ev.envelope.serverSeq);
                } else if (ev.type === "reset") {
                    if (typeof ev.epoch === "string") this.epoch = ev.epoch;
                    this.lastServerSeq = 0;
                } else if (ev.type === "schema") {
                    this.schemaVersion = ev.schemaVersion;
                }
                this.onEvent?.(ev);
                break;
            }
            case "ok": {
                const req = this.pending.get(frame.requestId);
                if (req) {
                    clearTimeout(req.timer);
                    this.pending.delete(frame.requestId);
                    req.resolve();
                }
                break;
            }
            case "error": {
                if (frame.requestId) {
                    const req = this.pending.get(frame.requestId);
                    if (req) {
                        clearTimeout(req.timer);
                        this.pending.delete(frame.requestId);
                        req.reject(new Error(`${frame.code} (${frame.status}): ${frame.message}`));
                        break;
                    }
                }
                this.onError?.({
                    status: frame.status,
                    code: frame.code,
                    message: frame.message,
                    retryAfterSec: frame.retryAfterSec,
                });
                break;
            }
            case "pong":
                break;
        }
    }

    private scheduleReconnect(subscriptionId: number): void {
        this.clearReconnectTimer();
        const delay = Math.min(this.reconnectMaxMs, this.reconnectBaseMs * Math.pow(2, this.reconnectAttempts));
        this.reconnectAttempts++;
        this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            this.openConnection(subscriptionId);
        }, delay);
    }

    private clearReconnectTimer(): void {
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
        }
    }

    private clearPresenceTimer(): void {
        if (this.presenceTimer) {
            clearTimeout(this.presenceTimer);
            this.presenceTimer = null;
        }
        this.pendingPresence = null;
    }

    private rejectAllPending(error: Error): void {
        for (const [id, req] of this.pending) {
            clearTimeout(req.timer);
            req.reject(error);
            this.pending.delete(id);
        }
    }

    private teardownSocket(): void {
        const socket = this.socket;
        this.socket = null;
        this.negotiatedBinary = false;
        if (!socket) return;
        socket.onopen = null;
        socket.onmessage = null;
        socket.onclose = null;
        socket.onerror = null;
        try {
            if (socket.readyState === SOCKET_READY_STATE.CONNECTING || socket.readyState === SOCKET_READY_STATE.OPEN) {
                socket.close(1000, "client_unsubscribe");
            }
        } catch {
            // Ignore close errors during teardown.
        }
    }
}

function defaultCreateWebSocket(url: string): MessageSocket {
    if (typeof WebSocket !== "function") {
        throw new Error("Global WebSocket is unavailable; pass a custom createSocket factory");
    }
    return new WebSocket(url) as unknown as MessageSocket;
}
