import {isSupportedWsProtocol, parseWsClientFrame, SOCKET_READY_STATE} from "../sync/ws-protocol.ts";
import type {MessageSocket, WsClientFrame, WsServerFrame} from "../sync/ws-protocol.ts";
import type {ServerEvent} from "../sync/protocol.ts";
import {
    assertRole,
    GuardError,
    validateGuardedAck,
    validateGuardedChange,
    validateGuardedPresence,
} from "./guard.ts";
import type {
    AuthContext,
    Authenticator,
    DocumentRole,
    PayloadLimits,
    TokenBucketRateLimiter,
} from "./guard.ts";
import type {HubOptions} from "./hub.ts";
import type {UsageMeter} from "./metering.ts";
import type {QuotaEnforcer} from "./quota.ts";
import type {DurableHubStore} from "./storage.ts";

const UTF8_ENCODER = new TextEncoder();
const DEFAULT_OPEN_ROLES: ReadonlySet<DocumentRole> = new Set<DocumentRole>(["read", "write"]);

class WsRoomError extends Error {
    readonly status: number;
    readonly code: string;

    constructor(status: number, code: string, message: string) {
        super(message);
        this.name = "WsRoomError";
        this.status = status;
        this.code = code;
    }
}

export interface WsRoomHandlerOptions {
    /** Durable store managing active DocHub instances and checkpoint compaction. */
    store: DurableHubStore;
    /** Optional factory returning HubOptions (such as schema) when opening a room on first connect. */
    hubOptions?: (docId: string) => HubOptions;
    /** Optional authenticator. When omitted, sessions are admitted with `read` and `write` roles for the requested actor. */
    authenticator?: Authenticator;
    /** Optional rate limiter for change/ack requests. */
    changeLimiter?: TokenBucketRateLimiter;
    /** Optional rate limiter for presence updates. */
    presenceLimiter?: TokenBucketRateLimiter;
    /** Optional payload bounds enforced on every inbound change. */
    payloadLimits?: Partial<PayloadLimits>;
    /** Maximum serialized frame size in bytes (default: 512 KiB). */
    maxFrameBytes?: number;
    /** Optional in-memory batch usage meter for multi-tenant connection and op tracking. */
    meter?: UsageMeter;
    /** Optional plan quota enforcer for concurrent connections. */
    quota?: QuotaEnforcer;
}

export interface ActiveRoomSummary {
    roomId: string;
    scopedRoomId: string;
    tenantId: string;
    projectId: string;
    connections: number;
    actors: string[];
}

type SessionState = {
    docId: string;
    logicalRoomId: string;
    actor: string;
    auth: AuthContext;
    unsubscribe: () => void;
    left: boolean;
};

/**
 * Runtime-agnostic room session handler over any `MessageSocket`.
 * Works identically for cloud WebSocket servers (Node `ws`, Cloudflare Durable Objects)
 * and browser-to-browser offline P2P hosts (WebRTC `RTCDataChannel` / `BroadcastChannel`).
 */
export class WsRoomHandler {
    private readonly store: DurableHubStore;
    private readonly hubOptions?: (docId: string) => HubOptions;
    private readonly authenticator?: Authenticator;
    private readonly changeLimiter?: TokenBucketRateLimiter;
    private readonly presenceLimiter?: TokenBucketRateLimiter;
    private readonly payloadLimits?: Partial<PayloadLimits>;
    private readonly maxFrameBytes: number;
    private readonly meter?: UsageMeter;
    private readonly quota?: QuotaEnforcer;
    private readonly activeSessions = new Map<MessageSocket, SessionState | null>();

    constructor(options: WsRoomHandlerOptions) {
        this.store = options.store;
        this.hubOptions = options.hubOptions;
        this.authenticator = options.authenticator;
        this.changeLimiter = options.changeLimiter;
        this.presenceLimiter = options.presenceLimiter;
        this.payloadLimits = options.payloadLimits;
        this.maxFrameBytes = options.maxFrameBytes ?? 512 * 1024;
        this.meter = options.meter;
        this.quota = options.quota;
    }

    /** Number of currently connected sockets. */
    get connectionCount(): number {
        return this.activeSessions.size;
    }

    /** List currently active rooms and their connected actors, optionally scoped by tenant/project. */
    listActiveRooms(filter?: {tenantId?: string; projectId?: string}): ActiveRoomSummary[] {
        const grouped = new Map<string, {summary: ActiveRoomSummary; actors: Set<string>}>();
        for (const session of this.activeSessions.values()) {
            if (!session) continue;
            const tenantId = session.auth.tenantId ?? "default";
            const projectId = session.auth.projectId ?? "default";
            if (filter?.tenantId && tenantId !== filter.tenantId) continue;
            if (filter?.projectId && projectId !== filter.projectId) continue;
            let entry = grouped.get(session.docId);
            if (!entry) {
                entry = {
                    summary: {
                        roomId: session.logicalRoomId,
                        scopedRoomId: session.docId,
                        tenantId,
                        projectId,
                        connections: 0,
                        actors: [],
                    },
                    actors: new Set<string>(),
                };
                grouped.set(session.docId, entry);
            }
            entry.summary.connections += 1;
            entry.actors.add(session.actor);
        }
        return [...grouped.values()].map(({summary, actors}) => ({
            ...summary,
            actors: [...actors].sort(),
        }));
    }

    /** Attach a newly connected `MessageSocket` to the room handler. */
    attach(socket: MessageSocket): () => void {
        this.activeSessions.set(socket, null);
        let session: SessionState | null = null;
        let closed = false;
        let queue: Promise<void> = Promise.resolve();

        const sendFrame = (frame: WsServerFrame): void => {
            if (closed || socket.readyState !== SOCKET_READY_STATE.OPEN) return;
            try {
                socket.send(JSON.stringify(frame));
            } catch {
                // Socket write errors are handled by close cleanup.
            }
        };

        const cleanup = (): void => {
            if (closed) return;
            closed = true;
            this.activeSessions.delete(socket);
            if (session) {
                const current = session;
                session = null;
                current.unsubscribe();
                this.meter?.recordConnectionClose(current.auth.tenantId ?? "default", current.auth.projectId ?? "default");
                if (!current.left) {
                    current.left = true;
                    void this.store.open(current.docId).then(hub => {
                        hub.disconnect(current.actor);
                        hub.leave(current.actor);
                    }).catch(() => undefined);
                }
            }
        };

        const handleFrame = async (frame: WsClientFrame): Promise<void> => {
            if (closed) return;

            if (frame.type === "ping") {
                sendFrame({type: "pong", ts: frame.ts});
                return;
            }

            if (frame.type === "auth") {
                if (session) {
                    sendFrame({type: "error", status: 400, code: "already_authenticated", message: "Session is already authenticated"});
                    return;
                }
                if (!isSupportedWsProtocol(frame.protocol)) {
                    sendFrame({
                        type: "error",
                        status: 426,
                        code: "unsupported_protocol",
                        message: `Unsupported protocol version ${frame.protocol}`,
                    });
                    socket.close(4002, "unsupported_protocol");
                    return;
                }

                let auth: AuthContext;
                if (this.authenticator) {
                    const resolved = await this.authenticator.authenticate({
                        docId: frame.docId,
                        token: frame.token,
                    });
                    if (!resolved) {
                        sendFrame({type: "error", status: 401, code: "unauthorized", message: "Authentication required"});
                        socket.close(4001, "unauthorized");
                        return;
                    }
                    auth = resolved;
                } else {
                    auth = {
                        actor: frame.actor,
                        docId: frame.docId,
                        roles: DEFAULT_OPEN_ROLES,
                    };
                }

                if (auth.actor !== frame.actor) {
                    sendFrame({
                        type: "error",
                        status: 403,
                        code: "actor_mismatch",
                        message: `Authenticated actor "${auth.actor}" cannot connect as "${frame.actor}"`,
                    });
                    socket.close(4003, "actor_mismatch");
                    return;
                }

                try {
                    assertRole(auth, "read");
                    this.quota?.assertConnectionAllowed(auth.tenantId ?? "default", auth.projectId ?? "default");
                } catch (error) {
                    this.sendError(sendFrame, error);
                    const code = error instanceof GuardError && error.status === 429 ? 4029 : 4003;
                    socket.close(code, code === 4029 ? "quota_exceeded" : "forbidden");
                    return;
                }

                const effectiveDocId = auth.scopedDocId ?? frame.docId;
                const hub = await this.store.open(effectiveDocId, this.hubOptions?.(effectiveDocId));
                if (closed) return;

                if (frame.schemaVersion && hub.schemaVersion && frame.schemaVersion !== hub.schemaVersion) {
                    sendFrame({
                        type: "error",
                        status: 409,
                        code: "schema_mismatch",
                        message: `Client schemaVersion ${frame.schemaVersion} does not match hub ${hub.schemaVersion}`,
                    });
                    socket.close(4009, "schema_mismatch");
                    return;
                }

                hub.connect(frame.actor, frame.since);
                const hello = hub.hello(frame.since, frame.epoch);
                const backlog = hello.type === "hello" && hello.snapshot === null
                    ? hub.since(frame.since)
                    : [];

                const unsubscribe = hub.listen((event: ServerEvent) => {
                    sendFrame({type: "event", event});
                });

                session = {
                    docId: effectiveDocId,
                    logicalRoomId: frame.docId,
                    actor: frame.actor,
                    auth,
                    unsubscribe,
                    left: false,
                };
                this.activeSessions.set(socket, session);
                this.meter?.recordConnectionOpen(auth.tenantId ?? "default", auth.projectId ?? "default", effectiveDocId);

                sendFrame({type: "event", event: hello});
                for (const envelope of backlog) {
                    sendFrame({type: "event", event: {type: "change", envelope}});
                }
                return;
            }

            if (!session) {
                sendFrame({
                    type: "error",
                    ...(frame.type === "change" || frame.type === "ack" ? {requestId: frame.requestId} : {}),
                    status: 401,
                    code: "unauthenticated",
                    message: "Send an auth frame before submitting operations",
                });
                return;
            }

            if (frame.type === "change") {
                try {
                    this.changeLimiter?.consume(`${session.docId}:${session.auth.actor}`);
                    validateGuardedChange(session.auth, frame.change, this.payloadLimits);
                    await this.store.mutate(session.docId, hub => {
                        if (frame.epoch && frame.epoch !== hub.epoch) {
                            throw new WsRoomError(409, "epoch_mismatch", "Stale document epoch");
                        }
                        if (frame.schemaVersion && hub.schemaVersion && frame.schemaVersion !== hub.schemaVersion) {
                            throw new WsRoomError(409, "schema_mismatch", "Stale schema version");
                        }
                        hub.submit(frame.change);
                    });
                    this.meter?.recordOps(
                        session.auth.tenantId ?? "default",
                        session.auth.projectId ?? "default",
                        session.docId,
                        frame.change.ops.length,
                    );
                    sendFrame({type: "ok", requestId: frame.requestId});
                } catch (error) {
                    this.sendError(sendFrame, error, frame.requestId);
                }
                return;
            }

            if (frame.type === "ack") {
                try {
                    this.changeLimiter?.consume(`${session.docId}:${session.auth.actor}`);
                    validateGuardedAck(session.auth, frame.ack);
                    const hub = await this.store.open(session.docId);
                    hub.ack(frame.ack);
                    sendFrame({type: "ok", requestId: frame.requestId});
                } catch (error) {
                    this.sendError(sendFrame, error, frame.requestId);
                }
                return;
            }

            if (frame.type === "presence") {
                try {
                    this.presenceLimiter?.consume(`${session.docId}:${session.auth.actor}`);
                    validateGuardedPresence(session.auth, frame.presence);
                    const hub = await this.store.open(session.docId);
                    hub.setPresence(frame.presence);
                } catch (error) {
                    this.sendError(sendFrame, error);
                }
                return;
            }

            if (frame.type === "leave") {
                if (frame.actor !== session.actor) {
                    sendFrame({type: "error", status: 403, code: "actor_mismatch", message: "Cannot leave on behalf of another actor"});
                    return;
                }
                session.left = true;
                const hub = await this.store.open(session.docId);
                hub.disconnect(session.actor);
                hub.leave(session.actor);
            }
        };

        socket.onmessage = event => {
            if (typeof event.data === "string" && UTF8_ENCODER.encode(event.data).byteLength > this.maxFrameBytes) {
                sendFrame({
                    type: "error",
                    status: 413,
                    code: "payload_too_large",
                    message: `Frame exceeds maxFrameBytes (${this.maxFrameBytes})`,
                });
                return;
            }
            const frame = parseWsClientFrame(event.data);
            if (!frame) {
                sendFrame({type: "error", status: 400, code: "invalid_frame", message: "Malformed client frame"});
                return;
            }
            queue = queue.then(() => handleFrame(frame)).catch(error => {
                this.sendError(sendFrame, error);
            });
        };

        socket.onclose = () => {
            cleanup();
        };

        socket.onerror = () => {
            cleanup();
        };

        return cleanup;
    }

    private sendError(sendFrame: (frame: WsServerFrame) => void, error: unknown, requestId?: string): void {
        if (error instanceof GuardError) {
            sendFrame({
                type: "error",
                ...(requestId ? {requestId} : {}),
                status: error.status,
                code: error.code,
                message: error.message,
                ...(error.retryAfterSec !== undefined ? {retryAfterSec: error.retryAfterSec} : {}),
            });
            return;
        }
        if (error instanceof WsRoomError) {
            sendFrame({
                type: "error",
                ...(requestId ? {requestId} : {}),
                status: error.status,
                code: error.code,
                message: error.message,
            });
            return;
        }
        sendFrame({
            type: "error",
            ...(requestId ? {requestId} : {}),
            status: 400,
            code: "bad_request",
            message: error instanceof Error ? error.message : String(error),
        });
    }
}
