import {SOCKET_READY_STATE} from "../../../packages/doc-sync/src/sync/index.ts";
import type {MessageSocket} from "../../../packages/doc-sync/src/sync/index.ts";
import type {CfWebSocket} from "./cf-types.ts";

/**
 * Adapts a Cloudflare Workers server-side `WebSocket` (from `WebSocketPair`)
 * to `MessageSocket` so `WsRoomHandler` runs natively inside Durable Objects.
 */
export class CfWebSocketAdapter implements MessageSocket {
    private readonly ws: CfWebSocket;
    private closed = false;

    onopen: (() => void) | null = null;
    onmessage: ((event: {data: unknown}) => void) | null = null;
    onclose: ((event: {code?: number; reason?: string}) => void) | null = null;
    onerror: ((event: unknown) => void) | null = null;

    constructor(ws: CfWebSocket) {
        this.ws = ws;
        this.ws.addEventListener("message", event => {
            if (!this.closed) {
                this.onmessage?.({data: event.data});
            }
        });
        this.ws.addEventListener("close", event => {
            if (this.closed) return;
            this.closed = true;
            this.onclose?.({code: event.code ?? 1000, reason: event.reason ?? ""});
        });
        this.ws.addEventListener("error", event => {
            this.onerror?.(event);
        });
    }

    get readyState(): number {
        if (this.closed) return SOCKET_READY_STATE.CLOSED;
        return this.ws.readyState;
    }

    send(data: string): void {
        if (this.closed || this.ws.readyState !== SOCKET_READY_STATE.OPEN) return;
        this.ws.send(data);
    }

    close(code = 1000, reason = ""): void {
        if (this.closed) return;
        this.closed = true;
        try {
            this.ws.close(code, reason);
        } catch {
            // Ignore close errors on already-closed sockets.
        }
    }
}
