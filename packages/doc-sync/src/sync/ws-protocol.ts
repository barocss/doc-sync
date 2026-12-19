import {
    decodeBinaryWsClientFrame,
    decodeBinaryWsServerFrame,
    isBinaryBuffer,
} from "../crdt/binary-codec.ts";
import type {BinaryDecodeOptions} from "../crdt/binary-codec.ts";
import {PROTOCOL_VERSION} from "./protocol.ts";
import type {Ack, Change, Presence, ServerEvent} from "./protocol.ts";

/**
 * Transport-agnostic message socket abstraction.
 * Implemented natively by browser/Node WebSockets and trivially wrapped around
 * WebRTC RTCDataChannel, BroadcastChannel, or Cloudflare Durable Object sockets.
 */
export interface MessageSocket {
    readonly readyState: number;
    send(data: string): void;
    /** Optional dedicated binary sender for custom adapters; native WebSockets accept `Uint8Array` directly in `send`. */
    sendBinary?(data: Uint8Array): void;
    close(code?: number, reason?: string): void;
    onopen: (() => void) | null;
    onmessage: ((event: {data: unknown}) => void) | null;
    onclose: ((event: {code?: number; reason?: string}) => void) | null;
    onerror: ((event: unknown) => void) | null;
}

/** Socket interface explicitly accepting both UTF-8 text and binary `Uint8Array` payloads. */
export interface BinaryMessageSocket extends MessageSocket {
    send(data: string | Uint8Array): void;
}

/** Dispatch a string or binary frame over any `MessageSocket` (using `sendBinary` when provided). */
export function sendSocketPayload(socket: MessageSocket, payload: string | Uint8Array): void {
    if (typeof payload === "string") {
        socket.send(payload);
        return;
    }
    if (typeof socket.sendBinary === "function") {
        socket.sendBinary(payload);
        return;
    }
    (socket.send as (data: string | Uint8Array) => void)(payload);
}

export const SOCKET_READY_STATE = Object.freeze({
    CONNECTING: 0,
    OPEN: 1,
    CLOSING: 2,
    CLOSED: 3,
} as const);

/** Frames sent from a SyncClient transport to a room session handler. */
export type WsClientFrame =
    | {
        type: "auth";
        protocol: number;
        docId: string;
        actor: string;
        since: number;
        token?: string;
        epoch?: string;
        schemaVersion?: string;
        capabilities?: readonly string[];
    }
    | {
        type: "change";
        requestId: string;
        change: Change;
        epoch?: string;
        schemaVersion?: string;
    }
    | {
        type: "ack";
        requestId: string;
        ack: Ack;
        epoch?: string;
        schemaVersion?: string;
    }
    | {
        type: "presence";
        presence: Presence;
    }
    | {
        type: "leave";
        actor: string;
    }
    | {
        type: "ping";
        ts: number;
    };

/** Frames sent from a room session handler back to a client transport. */
export type WsServerFrame =
    | {type: "event"; event: ServerEvent}
    | {type: "ok"; requestId: string}
    | {
        type: "error";
        requestId?: string;
        status: number;
        code: string;
        message: string;
        retryAfterSec?: number;
    }
    | {type: "pong"; ts: number};

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Parse and validate an inbound client frame from JSON text, plain object, or `"DSB1"` binary buffer. */
export function parseWsClientFrame(raw: unknown, decodeOptions?: BinaryDecodeOptions): WsClientFrame | null {
    if (isBinaryBuffer(raw)) {
        try {
            return decodeBinaryWsClientFrame(raw, decodeOptions);
        } catch {
            return null;
        }
    }
    let parsed: unknown;
    if (typeof raw === "string") {
        try {
            parsed = JSON.parse(raw);
        } catch {
            return null;
        }
    } else if (isRecord(raw)) {
        parsed = raw;
    } else {
        return null;
    }
    if (!isRecord(parsed) || typeof parsed.type !== "string") return null;

    switch (parsed.type) {
        case "auth": {
            if (
                typeof parsed.protocol !== "number" ||
                !Number.isSafeInteger(parsed.protocol) ||
                typeof parsed.docId !== "string" ||
                !parsed.docId ||
                typeof parsed.actor !== "string" ||
                !parsed.actor ||
                typeof parsed.since !== "number" ||
                !Number.isSafeInteger(parsed.since) ||
                parsed.since < 0
            ) {
                return null;
            }
            if (parsed.token !== undefined && typeof parsed.token !== "string") return null;
            if (parsed.epoch !== undefined && typeof parsed.epoch !== "string") return null;
            if (parsed.schemaVersion !== undefined && typeof parsed.schemaVersion !== "string") return null;
            if (
                parsed.capabilities !== undefined &&
                (!Array.isArray(parsed.capabilities) || parsed.capabilities.some(c => typeof c !== "string"))
            ) {
                return null;
            }
            return {
                type: "auth",
                protocol: parsed.protocol,
                docId: parsed.docId,
                actor: parsed.actor,
                since: parsed.since,
                ...(parsed.token !== undefined ? {token: parsed.token} : {}),
                ...(parsed.epoch !== undefined ? {epoch: parsed.epoch} : {}),
                ...(parsed.schemaVersion !== undefined ? {schemaVersion: parsed.schemaVersion} : {}),
                ...(parsed.capabilities !== undefined ? {capabilities: parsed.capabilities as string[]} : {}),
            };
        }
        case "change": {
            if (typeof parsed.requestId !== "string" || !parsed.requestId || !isRecord(parsed.change)) return null;
            if (parsed.epoch !== undefined && typeof parsed.epoch !== "string") return null;
            if (parsed.schemaVersion !== undefined && typeof parsed.schemaVersion !== "string") return null;
            return {
                type: "change",
                requestId: parsed.requestId,
                change: parsed.change as Change,
                ...(parsed.epoch !== undefined ? {epoch: parsed.epoch} : {}),
                ...(parsed.schemaVersion !== undefined ? {schemaVersion: parsed.schemaVersion} : {}),
            };
        }
        case "ack": {
            if (typeof parsed.requestId !== "string" || !parsed.requestId || !isRecord(parsed.ack)) return null;
            if (parsed.epoch !== undefined && typeof parsed.epoch !== "string") return null;
            if (parsed.schemaVersion !== undefined && typeof parsed.schemaVersion !== "string") return null;
            return {
                type: "ack",
                requestId: parsed.requestId,
                ack: parsed.ack as Ack,
                ...(parsed.epoch !== undefined ? {epoch: parsed.epoch} : {}),
                ...(parsed.schemaVersion !== undefined ? {schemaVersion: parsed.schemaVersion} : {}),
            };
        }
        case "presence": {
            if (!isRecord(parsed.presence)) return null;
            return {type: "presence", presence: parsed.presence as unknown as Presence};
        }
        case "leave": {
            if (typeof parsed.actor !== "string" || !parsed.actor) return null;
            return {type: "leave", actor: parsed.actor};
        }
        case "ping": {
            if (typeof parsed.ts !== "number" || !Number.isFinite(parsed.ts)) return null;
            return {type: "ping", ts: parsed.ts};
        }
        default:
            return null;
    }
}

/** Parse and validate an inbound server frame from JSON text, plain object, or `"DSB1"` binary buffer. */
export function parseWsServerFrame(raw: unknown, decodeOptions?: BinaryDecodeOptions): WsServerFrame | null {
    if (isBinaryBuffer(raw)) {
        try {
            return decodeBinaryWsServerFrame(raw, decodeOptions);
        } catch {
            return null;
        }
    }
    let parsed: unknown;
    if (typeof raw === "string") {
        try {
            parsed = JSON.parse(raw);
        } catch {
            return null;
        }
    } else if (isRecord(raw)) {
        parsed = raw;
    } else {
        return null;
    }
    if (!isRecord(parsed) || typeof parsed.type !== "string") return null;

    switch (parsed.type) {
        case "event": {
            if (!isRecord(parsed.event) || typeof parsed.event.type !== "string") return null;
            return {type: "event", event: parsed.event as ServerEvent};
        }
        case "ok": {
            if (typeof parsed.requestId !== "string" || !parsed.requestId) return null;
            return {type: "ok", requestId: parsed.requestId};
        }
        case "error": {
            if (
                typeof parsed.status !== "number" ||
                typeof parsed.code !== "string" ||
                typeof parsed.message !== "string"
            ) {
                return null;
            }
            if (parsed.requestId !== undefined && typeof parsed.requestId !== "string") return null;
            if (parsed.retryAfterSec !== undefined && typeof parsed.retryAfterSec !== "number") return null;
            return {
                type: "error",
                status: parsed.status,
                code: parsed.code,
                message: parsed.message,
                ...(parsed.requestId !== undefined ? {requestId: parsed.requestId} : {}),
                ...(parsed.retryAfterSec !== undefined ? {retryAfterSec: parsed.retryAfterSec} : {}),
            };
        }
        case "pong": {
            if (typeof parsed.ts !== "number" || !Number.isFinite(parsed.ts)) return null;
            return {type: "pong", ts: parsed.ts};
        }
        default:
            return null;
    }
}

/** Helper to check if a client auth frame uses the supported protocol version. */
export function isSupportedWsProtocol(protocol: number): boolean {
    return protocol === PROTOCOL_VERSION;
}
