import {createHash} from "node:crypto";
import type {IncomingMessage} from "node:http";
import type {Duplex} from "node:stream";
import {SOCKET_READY_STATE} from "../../../packages/doc-sync/src/sync/index.ts";
import type {MessageSocket} from "../../../packages/doc-sync/src/sync/index.ts";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

/**
 * Minimal, zero-dependency RFC 6455 WebSocket server upgrade handler.
 * Wraps an upgraded Node.js TCP/TLS socket into a `MessageSocket` for `WsRoomHandler`.
 */
export function upgradeToMessageSocket(
    req: IncomingMessage,
    rawSocket: Duplex,
    head: Buffer,
    maxFrameBytes = 1024 * 1024,
): MessageSocket | null {
    const key = req.headers["sec-websocket-key"];
    const upgrade = req.headers.upgrade;
    if (typeof key !== "string" || !key || typeof upgrade !== "string" || upgrade.toLowerCase() !== "websocket") {
        rawSocket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
        rawSocket.destroy();
        return null;
    }

    const accept = createHash("sha1").update(key.trim() + WS_GUID).digest("base64");
    rawSocket.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );

    let readyState: number = SOCKET_READY_STATE.OPEN;
    let buffer: Buffer = head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);
    let fragmentedChunks: Buffer[] | null = null;
    let fragmentedBytes = 0;

    const ws: MessageSocket = {
        get readyState() { return readyState; },
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
        send(data: string) {
            if (readyState !== SOCKET_READY_STATE.OPEN) return;
            writeFrame(rawSocket, 0x1, Buffer.from(data, "utf8"));
        },
        close(code = 1000, reason = "") {
            if (readyState === SOCKET_READY_STATE.CLOSED || readyState === SOCKET_READY_STATE.CLOSING) return;
            readyState = SOCKET_READY_STATE.CLOSING;
            const reasonBuf = Buffer.from(reason, "utf8");
            const payload = Buffer.alloc(2 + reasonBuf.length);
            payload.writeUInt16BE(code, 0);
            reasonBuf.copy(payload, 2);
            try {
                writeFrame(rawSocket, 0x8, payload);
            } catch {
                // Socket may already be destroyed.
            }
            rawSocket.end();
        },
    };

    const emitClose = (code = 1000, reason = ""): void => {
        if (readyState === SOCKET_READY_STATE.CLOSED) return;
        readyState = SOCKET_READY_STATE.CLOSED;
        ws.onclose?.({code, reason});
    };

    const processBuffer = (): void => {
        while (buffer.length >= 2 && readyState === SOCKET_READY_STATE.OPEN) {
            const firstByte = buffer[0];
            const secondByte = buffer[1];
            const fin = (firstByte & 0x80) !== 0;
            const opcode = firstByte & 0x0f;
            const masked = (secondByte & 0x80) !== 0;
            let payloadLen = secondByte & 0x7f;
            let offset = 2;

            if (!masked) {
                ws.close(1002, "unmasked_client_frame");
                return;
            }
            if (payloadLen === 126) {
                if (buffer.length < offset + 2) return;
                payloadLen = buffer.readUInt16BE(offset);
                offset += 2;
            } else if (payloadLen === 127) {
                if (buffer.length < offset + 8) return;
                const hi = buffer.readUInt32BE(offset);
                const lo = buffer.readUInt32BE(offset + 4);
                payloadLen = hi * 0x1_0000_0000 + lo;
                offset += 8;
            }

            if (payloadLen > maxFrameBytes) {
                ws.close(1009, "message_too_big");
                return;
            }

            const totalFrameLen = offset + 4 + payloadLen;
            if (buffer.length < totalFrameLen) return;

            const mask = buffer.subarray(offset, offset + 4);
            offset += 4;
            const payload = Buffer.allocUnsafe(payloadLen);
            for (let i = 0; i < payloadLen; i += 1) {
                payload[i] = buffer[offset + i] ^ mask[i & 3];
            }
            buffer = buffer.subarray(totalFrameLen);

            if (opcode === 0x8) {
                const closeCode = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
                const closeReason = payload.length > 2 ? payload.subarray(2).toString("utf8") : "";
                ws.close(closeCode, closeReason);
                emitClose(closeCode, closeReason);
                return;
            }
            if (opcode === 0x9) {
                writeFrame(rawSocket, 0xA, payload);
                continue;
            }
            if (opcode === 0xA) {
                continue;
            }

            if (opcode === 0x1) {
                if (fin) {
                    ws.onmessage?.({data: payload.toString("utf8")});
                } else {
                    fragmentedChunks = [payload];
                    fragmentedBytes = payload.length;
                }
            } else if (opcode === 0x0 && fragmentedChunks) {
                fragmentedBytes += payload.length;
                if (fragmentedBytes > maxFrameBytes) {
                    ws.close(1009, "message_too_big");
                    return;
                }
                fragmentedChunks.push(payload);
                if (fin) {
                    const combined = Buffer.concat(fragmentedChunks, fragmentedBytes).toString("utf8");
                    fragmentedChunks = null;
                    fragmentedBytes = 0;
                    ws.onmessage?.({data: combined});
                }
            } else {
                ws.close(1003, "unsupported_opcode");
                return;
            }
        }
    };

    rawSocket.on("data", (chunk: Buffer) => {
        buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
        processBuffer();
    });

    rawSocket.on("close", () => {
        emitClose(1006, "socket_closed");
    });

    rawSocket.on("error", err => {
        ws.onerror?.(err);
        emitClose(1006, "socket_error");
    });

    if (buffer.length > 0) {
        queueMicrotask(processBuffer);
    }

    return ws;
}

function writeFrame(socket: Duplex, opcode: number, payload: Buffer): void {
    const len = payload.length;
    let header: Buffer;
    if (len < 126) {
        header = Buffer.allocUnsafe(2);
        header[0] = 0x80 | opcode;
        header[1] = len;
    } else if (len < 65536) {
        header = Buffer.allocUnsafe(4);
        header[0] = 0x80 | opcode;
        header[1] = 126;
        header.writeUInt16BE(len, 2);
    } else {
        header = Buffer.allocUnsafe(10);
        header[0] = 0x80 | opcode;
        header[1] = 127;
        header.writeUInt32BE(Math.floor(len / 0x1_0000_0000), 2);
        header.writeUInt32BE(len >>> 0, 6);
    }
    socket.write(Buffer.concat([header, payload]));
}
