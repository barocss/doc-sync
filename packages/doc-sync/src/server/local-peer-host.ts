import {SOCKET_READY_STATE} from "../sync/ws-protocol.ts";
import type {MessageSocket} from "../sync/ws-protocol.ts";
import {WebSocketTransport} from "../sync/ws-transport.ts";
import type {WebSocketTransportOptions} from "../sync/ws-transport.ts";
import {isRtcDataChannelLike, RtcDataChannelSocket} from "../sync/webrtc-socket.ts";
import type {RtcDataChannelLike, RtcDataChannelSocketOptions} from "../sync/webrtc-socket.ts";
import type {Envelope} from "../sync/protocol.ts";
import type {HubCheckpoint, HubOptions} from "./hub.ts";
import {DurableHubStore, MemoryStorageAdapter} from "./storage.ts";
import type {StorageAdapter} from "./storage.ts";
import {WsRoomHandler} from "./ws-room.ts";
import type {WsRoomHandlerOptions} from "./ws-room.ts";

export interface LocalPeerHostOptions {
    /** Default document / room ID hosted by this local peer (default: `"local-room"`). */
    defaultDocId?: string;
    /** Hub options (such as `schema`) applied when opening a room. */
    hubOptions?: HubOptions | ((docId: string) => HubOptions);
    /** Optional persistent StorageAdapter (e.g. IndexedDB wrapper). Defaults to `MemoryStorageAdapter`. */
    storage?: StorageAdapter;
    /** Automatic checkpoint compaction interval in tail records (default: 64). */
    compactEvery?: number;
    /** Optional authenticator, rate limiters, or payload limits passed to `WsRoomHandler`. */
    roomOptions?: Omit<WsRoomHandlerOptions, "store" | "hubOptions">;
    /** Default chunking options applied when wrapping `RTCDataChannel` peers. */
    rtcSocketOptions?: RtcDataChannelSocketOptions;
}

/**
 * In-process offline P2P host that runs a local `DocHub` + `DurableHubStore` + `WsRoomHandler`
 * inside a browser tab or LAN device. Remote peers connect over WebRTC `RTCDataChannel`
 * (or any `MessageSocket`), while the host tab itself connects via `createLocalTransport()`.
 *
 * When internet connectivity returns, callers can export accumulated envelopes via
 * `listPendingChanges()` or a durable `HubCheckpoint` via `exportCheckpoint()` to reconcile
 * with a cloud `DocHub`.
 */
export class LocalPeerHost {
    readonly defaultDocId: string;
    readonly store: DurableHubStore;
    readonly handler: WsRoomHandler;
    private readonly resolveHubOptions: (docId: string) => HubOptions;
    private readonly rtcSocketOptions?: RtcDataChannelSocketOptions;
    private readonly attachedSockets = new Set<MessageSocket>();

    constructor(options: LocalPeerHostOptions = {}) {
        this.defaultDocId = options.defaultDocId ?? "local-room";
        const hubOptions = options.hubOptions;
        this.resolveHubOptions = typeof hubOptions === "function"
            ? hubOptions
            : () => hubOptions ?? {};
        this.rtcSocketOptions = options.rtcSocketOptions;

        const storage = options.storage ?? new MemoryStorageAdapter();
        this.store = new DurableHubStore(storage, {compactEvery: options.compactEvery ?? 64});
        this.handler = new WsRoomHandler({
            ...options.roomOptions,
            store: this.store,
            hubOptions: this.resolveHubOptions,
        });
    }

    /** Number of currently connected peer sockets (including local host clients). */
    get peerCount(): number {
        return this.handler.connectionCount;
    }

    /** Attach a remote peer's `RTCDataChannel` or `MessageSocket` to this offline host. */
    attachPeer(channel: RtcDataChannelLike | MessageSocket, socketOptions?: RtcDataChannelSocketOptions): () => void {
        const socket: MessageSocket = isRtcDataChannelLike(channel)
            ? new RtcDataChannelSocket(channel, socketOptions ?? this.rtcSocketOptions)
            : channel;

        this.attachedSockets.add(socket);
        const detach = this.handler.attach(socket);
        const prevOnClose = socket.onclose;
        socket.onclose = event => {
            this.attachedSockets.delete(socket);
            prevOnClose?.(event);
        };

        return () => {
            this.attachedSockets.delete(socket);
            detach();
            if (socket.readyState === SOCKET_READY_STATE.CONNECTING || socket.readyState === SOCKET_READY_STATE.OPEN) {
                socket.close(1000, "peer_detached");
            }
        };
    }

    /**
     * Create a zero-network in-memory `WebSocketTransport` connected directly to this host
     * so the host device's own `Client` uses the exact same protocol as remote WebRTC peers.
     */
    createLocalTransport(
        actor: string,
        docId: string = this.defaultDocId,
        options: Omit<WebSocketTransportOptions, "url" | "createSocket" | "docId" | "actor"> = {},
    ): WebSocketTransport {
        return new WebSocketTransport({
            ...options,
            docId,
            actor,
            reconnect: options.reconnect ?? false,
            createSocket: () => {
                const pair = createInMemorySocketPair();
                this.attachPeer(pair.server);
                return pair.client;
            },
        });
    }

    /** Export a durable checkpoint of the hosted document for offline persistence or cloud handoff. */
    async exportCheckpoint(docId: string = this.defaultDocId): Promise<HubCheckpoint> {
        const hub = await this.store.open(docId, this.resolveHubOptions(docId));
        return hub.checkpoint();
    }

    /**
     * List committed envelopes after `sinceServerSeq` (default: 0) so the host can flush
     * offline edits to a cloud `DocHub` once online connectivity returns.
     */
    async listPendingChanges(docId: string = this.defaultDocId, sinceServerSeq = 0): Promise<Envelope[]> {
        const hub = await this.store.open(docId, this.resolveHubOptions(docId));
        return hub.since(sinceServerSeq);
    }

    /** Close all connected peer sockets cleanly. */
    dispose(): void {
        for (const socket of [...this.attachedSockets]) {
            this.attachedSockets.delete(socket);
            try {
                if (socket.readyState === SOCKET_READY_STATE.CONNECTING || socket.readyState === SOCKET_READY_STATE.OPEN) {
                    socket.close(1000, "host_disposed");
                }
            } catch {
                // Ignore close errors during teardown.
            }
        }
    }
}

function createInMemorySocketPair(): {client: MessageSocket; server: MessageSocket} {
    let clientState: number = SOCKET_READY_STATE.OPEN;
    let serverState: number = SOCKET_READY_STATE.OPEN;

    const client: MessageSocket = {
        get readyState() { return clientState; },
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
        send(data: string) {
            if (clientState !== SOCKET_READY_STATE.OPEN) throw new Error("Local client socket closed");
            queueMicrotask(() => {
                if (serverState === SOCKET_READY_STATE.OPEN) {
                    server.onmessage?.({data});
                }
            });
        },
        close(code = 1000, reason = "") {
            if (clientState === SOCKET_READY_STATE.CLOSED) return;
            clientState = SOCKET_READY_STATE.CLOSED;
            serverState = SOCKET_READY_STATE.CLOSED;
            queueMicrotask(() => {
                client.onclose?.({code, reason});
                server.onclose?.({code, reason});
            });
        },
    };

    const server: MessageSocket = {
        get readyState() { return serverState; },
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
        send(data: string) {
            if (serverState !== SOCKET_READY_STATE.OPEN) throw new Error("Local server socket closed");
            queueMicrotask(() => {
                if (clientState === SOCKET_READY_STATE.OPEN) {
                    client.onmessage?.({data});
                }
            });
        },
        close(code = 1000, reason = "") {
            if (serverState === SOCKET_READY_STATE.CLOSED) return;
            serverState = SOCKET_READY_STATE.CLOSED;
            clientState = SOCKET_READY_STATE.CLOSED;
            queueMicrotask(() => {
                server.onclose?.({code, reason});
                client.onclose?.({code, reason});
            });
        },
    };

    return {client, server};
}
