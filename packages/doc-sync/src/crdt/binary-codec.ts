import type {Op, Snapshot} from "./doc.ts";
import type {MoveOp} from "./placement.ts";
import type {Ticket} from "./ticket.ts";
import type {Ack, Change, Envelope, Presence, ServerEvent} from "../sync/protocol.ts";
import type {WsClientFrame, WsServerFrame} from "../sync/ws-protocol.ts";

/** 4-byte ASCII magic header `"DSB1"` identifying all Doc-Sync Binary v1 frames. */
export const BINARY_CODEC_MAGIC = "DSB1" as const;

/** Capability token advertised during WebSocket `auth` / `hello` negotiation. */
export const BINARY_WIRE_CAPABILITY = "binary-v1" as const;

const MAGIC_0 = 0x44; // 'D'
const MAGIC_1 = 0x53; // 'S'
const MAGIC_2 = 0x42; // 'B'
const MAGIC_3 = 0x31; // '1'

const KIND_OPS = 0x01;
const KIND_SNAPSHOT = 0x02;
const KIND_WS_CLIENT = 0x03;
const KIND_WS_SERVER = 0x04;

const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder("utf-8", {fatal: true});

export interface BinaryEncodeOpsOptions {
    /** Default actor assumed as actor index 0 (e.g. `change.actor`), saving actor bytes on matching tickets. */
    defaultActor?: string;
}

export interface BinaryDecodeOptions {
    /** Default actor assumed as actor index 0 when decoding standalone `Op[]` frames. */
    defaultActor?: string;
    /** Upper bound on input buffer byte length (default: 64 MiB). */
    maxByteLength?: number;
    /** Upper bound on expanded tickets across `TicketSpan` RLE ranges in a single decode (default: 2,000,000). */
    maxExpandedTickets?: number;
    /** Upper bound on total snapshot items across all lines (default: 5,000,000). */
    maxSnapshotItems?: number;
    /** Upper bound on interned string table entries (default: 500,000). */
    maxStringTableEntries?: number;
}

/** Error raised when a binary payload is truncated, corrupted, or exceeds safety bounds. */
export class BinaryCodecError extends Error {
    readonly code = "invalid_binary_frame" as const;

    constructor(message: string) {
        super(message);
        this.name = "BinaryCodecError";
    }
}

function toUint8Array(input: Uint8Array | ArrayBuffer | ArrayBufferView): Uint8Array {
    if (input instanceof Uint8Array) return input;
    if (input instanceof ArrayBuffer) return new Uint8Array(input);
    if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    throw new BinaryCodecError("Expected Uint8Array or ArrayBuffer");
}

/** Check whether an arbitrary message payload is a binary buffer starting with the `"DSB1"` magic header. */
export function isBinaryFrame(raw: unknown): raw is Uint8Array | ArrayBuffer | ArrayBufferView {
    if (raw instanceof Uint8Array) {
        return raw.byteLength >= 5 && raw[0] === MAGIC_0 && raw[1] === MAGIC_1 && raw[2] === MAGIC_2 && raw[3] === MAGIC_3;
    }
    if (raw instanceof ArrayBuffer) {
        if (raw.byteLength < 5) return false;
        const v = new Uint8Array(raw, 0, 5);
        return v[0] === MAGIC_0 && v[1] === MAGIC_1 && v[2] === MAGIC_2 && v[3] === MAGIC_3;
    }
    if (ArrayBuffer.isView(raw)) {
        if (raw.byteLength < 5) return false;
        const v = new Uint8Array(raw.buffer, raw.byteOffset, 5);
        return v[0] === MAGIC_0 && v[1] === MAGIC_1 && v[2] === MAGIC_2 && v[3] === MAGIC_3;
    }
    return false;
}

/** Check whether `raw` is any binary buffer (`Uint8Array`, `ArrayBuffer`, or `ArrayBufferView`), regardless of magic bytes. */
export function isBinaryBuffer(raw: unknown): raw is Uint8Array | ArrayBuffer | ArrayBufferView {
    return raw instanceof Uint8Array || raw instanceof ArrayBuffer || ArrayBuffer.isView(raw);
}

/** Return the byte length of a string or binary WebSocket payload. */
export function payloadByteLength(raw: unknown): number {
    if (typeof raw === "string") return UTF8_ENCODER.encode(raw).byteLength;
    if (raw instanceof Uint8Array || raw instanceof ArrayBuffer || ArrayBuffer.isView(raw)) return raw.byteLength;
    return 0;
}

function zigzagEncode(delta: number): number {
    return delta >= 0 ? delta * 2 : (-delta) * 2 - 1;
}

function zigzagDecode(n: number): number {
    return (n % 2 === 0) ? n / 2 : -((n + 1) / 2);
}

class ByteWriter {
    buf: Uint8Array;
    pos = 0;

    constructor(initial = 128) {
        this.buf = new Uint8Array(initial);
    }

    ensure(need: number): void {
        if (this.pos + need <= this.buf.length) return;
        let cap = this.buf.length * 2;
        while (cap < this.pos + need) cap *= 2;
        const next = new Uint8Array(cap);
        next.set(this.buf.subarray(0, this.pos));
        this.buf = next;
    }

    writeHeader(kind: number): void {
        this.ensure(5);
        this.buf[this.pos++] = MAGIC_0;
        this.buf[this.pos++] = MAGIC_1;
        this.buf[this.pos++] = MAGIC_2;
        this.buf[this.pos++] = MAGIC_3;
        this.buf[this.pos++] = kind & 0xff;
    }

    u8(v: number): void {
        this.ensure(1);
        this.buf[this.pos++] = v & 0xff;
    }

    varint(value: number): void {
        if (!Number.isSafeInteger(value) || value < 0) {
            throw new BinaryCodecError(`Invalid non-negative varint: ${value}`);
        }
        this.ensure(10);
        let n = value;
        while (n >= 0x80) {
            this.buf[this.pos++] = (n & 0x7f) | 0x80;
            n = Math.floor(n / 128);
        }
        this.buf[this.pos++] = n & 0x7f;
    }

    f64(value: number): void {
        this.ensure(8);
        const view = new DataView(this.buf.buffer, this.buf.byteOffset + this.pos, 8);
        view.setFloat64(0, value, true);
        this.pos += 8;
    }

    rawBytes(bytes: Uint8Array): void {
        this.ensure(bytes.byteLength);
        this.buf.set(bytes, this.pos);
        this.pos += bytes.byteLength;
    }

    bytes(bytes: Uint8Array): void {
        this.varint(bytes.byteLength);
        this.rawBytes(bytes);
    }

    str(value: string): void {
        this.bytes(UTF8_ENCODER.encode(value));
    }

    value(val: unknown): void {
        if (val === null || val === undefined) {
            this.u8(0);
            return;
        }
        if (val === true) {
            this.u8(1);
            return;
        }
        if (val === false) {
            this.u8(2);
            return;
        }
        if (typeof val === "number") {
            if (!Object.is(val, -0) && Number.isSafeInteger(val) && val >= 0) {
                this.u8(3);
                this.varint(val);
            } else {
                this.u8(4);
                this.f64(val);
            }
            return;
        }
        if (typeof val === "string") {
            this.u8(5);
            this.str(val);
            return;
        }
        this.u8(6);
        this.str(JSON.stringify(val));
    }

    finish(): Uint8Array {
        return this.buf.slice(0, this.pos);
    }

    view(): Uint8Array {
        return this.buf.subarray(0, this.pos);
    }
}

class ByteReader {
    readonly buf: Uint8Array;
    pos = 0;

    constructor(input: Uint8Array | ArrayBuffer | ArrayBufferView, maxByteLength = 64 * 1024 * 1024) {
        this.buf = toUint8Array(input);
        if (this.buf.byteLength > maxByteLength) {
            throw new BinaryCodecError(`Binary frame (${this.buf.byteLength} B) exceeds maxByteLength (${maxByteLength} B)`);
        }
    }

    get remaining(): number {
        return this.buf.byteLength - this.pos;
    }

    expectHeader(expectedKind: number): void {
        if (this.remaining < 5) throw new BinaryCodecError("Truncated DSB1 header");
        if (
            this.buf[this.pos] !== MAGIC_0 ||
            this.buf[this.pos + 1] !== MAGIC_1 ||
            this.buf[this.pos + 2] !== MAGIC_2 ||
            this.buf[this.pos + 3] !== MAGIC_3
        ) {
            throw new BinaryCodecError("Invalid DSB1 magic header");
        }
        const kind = this.buf[this.pos + 4];
        this.pos += 5;
        if (kind !== expectedKind) {
            throw new BinaryCodecError(`Unexpected DSB1 frame kind 0x${kind.toString(16)} (expected 0x${expectedKind.toString(16)})`);
        }
    }

    peekKind(): number {
        if (this.buf.byteLength < 5) throw new BinaryCodecError("Truncated DSB1 header");
        if (
            this.buf[0] !== MAGIC_0 ||
            this.buf[1] !== MAGIC_1 ||
            this.buf[2] !== MAGIC_2 ||
            this.buf[3] !== MAGIC_3
        ) {
            throw new BinaryCodecError("Invalid DSB1 magic header");
        }
        return this.buf[4];
    }

    u8(): number {
        if (this.pos >= this.buf.byteLength) throw new BinaryCodecError("Unexpected EOF reading u8");
        return this.buf[this.pos++];
    }

    varint(): number {
        let result = 0;
        let mult = 1;
        let bytesRead = 0;
        while (true) {
            if (this.pos >= this.buf.byteLength) throw new BinaryCodecError("Unexpected EOF reading varint");
            if (++bytesRead > 10) throw new BinaryCodecError("Varint exceeds safe integer width");
            const b = this.buf[this.pos++];
            const next = result + (b & 0x7f) * mult;
            if (!Number.isSafeInteger(next)) throw new BinaryCodecError("Varint overflowed safe integer range");
            result = next;
            if ((b & 0x80) === 0) return result;
            mult *= 128;
        }
    }

    f64(): number {
        if (this.remaining < 8) throw new BinaryCodecError("Unexpected EOF reading f64");
        const view = new DataView(this.buf.buffer, this.buf.byteOffset + this.pos, 8);
        const v = view.getFloat64(0, true);
        this.pos += 8;
        return v;
    }

    bytes(): Uint8Array {
        const len = this.varint();
        if (len > this.remaining) {
            throw new BinaryCodecError(`Length-prefixed bytes (${len}) exceed remaining buffer (${this.remaining})`);
        }
        const sub = this.buf.subarray(this.pos, this.pos + len);
        this.pos += len;
        return sub;
    }

    str(): string {
        try {
            return UTF8_DECODER.decode(this.bytes());
        } catch (err) {
            if (err instanceof BinaryCodecError) throw err;
            throw new BinaryCodecError("Invalid UTF-8 string in binary frame");
        }
    }

    value(): unknown {
        const tag = this.u8();
        switch (tag) {
            case 0: return null;
            case 1: return true;
            case 2: return false;
            case 3: return this.varint();
            case 4: return this.f64();
            case 5: return this.str();
            case 6: {
                const raw = this.str();
                try {
                    return JSON.parse(raw);
                } catch {
                    throw new BinaryCodecError("Malformed embedded JSON value in binary frame");
                }
            }
            default:
                throw new BinaryCodecError(`Unknown binary value tag: ${tag}`);
        }
    }
}

class StringInterner {
    readonly list: string[] = [];
    private readonly map = new Map<string, number>();

    constructor(seed?: string) {
        if (seed !== undefined) this.intern(seed);
    }

    intern(s: string): number {
        let idx = this.map.get(s);
        if (idx === undefined) {
            idx = this.list.length;
            this.list.push(s);
            this.map.set(s, idx);
        }
        return idx;
    }
}

function readActorAt(actors: readonly string[], idx: number): string {
    if (idx < 0 || idx >= actors.length) {
        throw new BinaryCodecError(`String table index ${idx} out of bounds (${actors.length})`);
    }
    return actors[idx];
}

// ── TicketSpan RLE Helpers ───────────────────────────────────────────────────

type TicketSpan = {actorIdx: number; start: number; len: number};

function compressTicketSpans(ids: readonly Ticket[], interner: StringInterner): TicketSpan[] {
    const spans: TicketSpan[] = [];
    for (const id of ids) {
        const actorIdx = interner.intern(id.actor);
        const last = spans.at(-1);
        if (last && last.actorIdx === actorIdx && last.start + last.len === id.lamport) {
            last.len += 1;
        } else {
            spans.push({actorIdx, start: id.lamport, len: 1});
        }
    }
    return spans;
}

function writeTicketSpans(w: ByteWriter, spans: readonly TicketSpan[]): void {
    w.varint(spans.length);
    for (const sp of spans) {
        w.varint(sp.actorIdx);
        w.varint(sp.start);
        w.varint(sp.len);
    }
}

function readTicketSpans(
    r: ByteReader,
    strings: readonly string[],
    budget: {used: number; max: number},
): Ticket[] {
    const spanCount = r.varint();
    if (spanCount > r.remaining) {
        throw new BinaryCodecError(`Ticket span count (${spanCount}) exceeds remaining bytes (${r.remaining})`);
    }
    const out: Ticket[] = [];
    for (let i = 0; i < spanCount; i += 1) {
        const actor = readActorAt(strings, r.varint());
        const start = r.varint();
        const len = r.varint();
        if (len === 0 || !Number.isSafeInteger(start + len - 1)) {
            throw new BinaryCodecError("Invalid TicketSpan range");
        }
        budget.used += len;
        if (budget.used > budget.max) {
            throw new BinaryCodecError(`Expanded ticket count (${budget.used}) exceeds maxExpandedTickets (${budget.max})`);
        }
        for (let k = 0; k < len; k += 1) {
            out.push({lamport: start + k, actor});
        }
    }
    return out;
}

function parseKeyParts(key: string): {lamport: number; actor: string} | null {
    const at = key.indexOf("@");
    if (at <= 0 || at === key.length - 1) return null;
    const lamport = Number(key.slice(0, at));
    if (!Number.isSafeInteger(lamport) || lamport < 0 || String(lamport) !== key.slice(0, at)) return null;
    return {lamport, actor: key.slice(at + 1)};
}

function writeBoundary(w: ByteWriter, boundary: string, interner: StringInterner): void {
    if (boundary === "root") {
        w.u8(3);
        return;
    }
    const pipe = boundary.indexOf("|");
    if (pipe > 0 && !boundary.startsWith("split:") && !boundary.startsWith("virtual:") && boundary.indexOf("|", pipe + 1) < 0) {
        const left = parseKeyParts(boundary.slice(0, pipe));
        const rightRaw = boundary.slice(pipe + 1);
        if (left) {
            if (rightRaw === "end") {
                w.u8(1);
                w.varint(interner.intern(left.actor));
                w.varint(left.lamport);
                return;
            }
            const right = parseKeyParts(rightRaw);
            if (right) {
                w.u8(2);
                w.varint(interner.intern(left.actor));
                w.varint(left.lamport);
                w.varint(interner.intern(right.actor));
                w.varint(right.lamport);
                return;
            }
        }
    }
    w.u8(0);
    w.varint(interner.intern(boundary));
}

function readBoundary(r: ByteReader, strings: readonly string[]): string {
    const mode = r.u8();
    if (mode === 3) return "root";
    if (mode === 1) {
        const la = readActorAt(strings, r.varint());
        const ll = r.varint();
        return `${ll}@${la}|end`;
    }
    if (mode === 2) {
        const la = readActorAt(strings, r.varint());
        const ll = r.varint();
        const ra = readActorAt(strings, r.varint());
        const rl = r.varint();
        return `${ll}@${la}|${rl}@${ra}`;
    }
    if (mode === 0) {
        return readActorAt(strings, r.varint());
    }
    throw new BinaryCodecError(`Unknown boundary mode: ${mode}`);
}

function writeRecordMap(w: ByteWriter, obj: Record<string, unknown>, interner: StringInterner): void {
    const entries = Object.entries(obj);
    w.varint(entries.length);
    for (const [k, v] of entries) {
        w.varint(interner.intern(k));
        w.value(v);
    }
}

function readRecordMap(r: ByteReader, strings: readonly string[]): Record<string, unknown> {
    const count = r.varint();
    if (count > r.remaining) throw new BinaryCodecError("Record entry count exceeds remaining buffer");
    const out: Record<string, unknown> = {};
    for (let i = 0; i < count; i += 1) {
        const key = readActorAt(strings, r.varint());
        out[key] = r.value();
    }
    return out;
}

// ── Internal Op[] Body Writer / Reader (shared by standalone Ops & WS frames) ─

function writeOpsBody(body: ByteWriter, ops: readonly Op[], interner: StringInterner): void {
    body.varint(ops.length);
    for (const op of ops) {
        switch (op.t) {
            case "text": {
                const idAct = interner.intern(op.id.actor);
                const prevSelf = op.origin.actor === op.id.actor && op.origin.lamport === op.id.lamport - 1;
                const sameOriginAct = op.origin.actor === op.id.actor;
                const hasMarks = op.marks !== undefined;
                const flags = 1 | (idAct === 0 ? 8 : 0) | (prevSelf ? 16 : 0) | (sameOriginAct ? 32 : 0) | (hasMarks ? 64 : 0);
                body.u8(flags);
                if (idAct !== 0) body.varint(idAct);
                body.varint(op.id.lamport);
                if (!prevSelf) {
                    if (!sameOriginAct) body.varint(interner.intern(op.origin.actor));
                    body.varint(op.origin.lamport);
                }
                body.str(op.text);
                if (op.marks !== undefined) writeRecordMap(body, op.marks, interner);
                break;
            }
            case "node": {
                const idAct = interner.intern(op.id.actor);
                const hasBoundary = op.boundary !== undefined;
                const hasAttrs = op.attrs !== undefined;
                const flags = 2 | (idAct === 0 ? 8 : 0) | (hasBoundary ? 16 : 0) | (hasAttrs ? 32 : 0);
                body.u8(flags);
                if (idAct !== 0) body.varint(idAct);
                body.varint(op.id.lamport);
                body.varint(interner.intern(op.origin.actor));
                body.varint(op.origin.lamport);
                body.varint(interner.intern(op.type));
                if (op.boundary !== undefined) writeBoundary(body, op.boundary, interner);
                if (op.attrs !== undefined) writeRecordMap(body, op.attrs, interner);
                break;
            }
            case "del": {
                const atAct = interner.intern(op.at.actor);
                const spans = compressTicketSpans(op.ids, interner);
                const single = spans.length === 1 && spans[0].len === 1;
                const flags = 3 | (atAct === 0 ? 8 : 0) | (single ? 16 : 0);
                body.u8(flags);
                if (atAct !== 0) body.varint(atAct);
                body.varint(op.at.lamport);
                if (single) {
                    body.varint(spans[0].actorIdx);
                    body.varint(spans[0].start);
                } else {
                    writeTicketSpans(body, spans);
                }
                break;
            }
            case "set": {
                const atAct = interner.intern(op.at.actor);
                const spans = compressTicketSpans(op.ids, interner);
                const single = spans.length === 1 && spans[0].len === 1;
                const flags = 4 | (atAct === 0 ? 8 : 0) | (single ? 16 : 0);
                body.u8(flags);
                if (atAct !== 0) body.varint(atAct);
                body.varint(op.at.lamport);
                if (single) {
                    body.varint(spans[0].actorIdx);
                    body.varint(spans[0].start);
                } else {
                    writeTicketSpans(body, spans);
                }
                body.varint(interner.intern(op.key));
                body.value(op.value);
                break;
            }
            case "undel": {
                const atAct = interner.intern(op.at.actor);
                const cancelSpans = compressTicketSpans(op.cancels, interner);
                const idSpans = compressTicketSpans(op.ids, interner);
                const flags = 5 | (atAct === 0 ? 8 : 0);
                body.u8(flags);
                if (atAct !== 0) body.varint(atAct);
                body.varint(op.at.lamport);
                writeTicketSpans(body, cancelSpans);
                writeTicketSpans(body, idSpans);
                break;
            }
            case "move": {
                const atAct = interner.intern(op.at.actor);
                const hasAfter = op.after !== null;
                const flags = 6 | (atAct === 0 ? 8 : 0) | (hasAfter ? 16 : 0);
                body.u8(flags);
                if (atAct !== 0) body.varint(atAct);
                body.varint(op.at.lamport);
                body.varint(interner.intern(op.target.actor));
                body.varint(op.target.lamport);
                body.varint(interner.intern(op.parent.actor));
                body.varint(op.parent.lamport);
                if (op.after !== null) {
                    body.varint(interner.intern(op.after.actor));
                    body.varint(op.after.lamport);
                }
                break;
            }
        }
    }
}

function readOpsBody(
    r: ByteReader,
    strings: readonly string[],
    budget: {used: number; max: number},
): Op[] {
    const count = r.varint();
    if (count > r.remaining) {
        throw new BinaryCodecError(`Operation count (${count}) exceeds remaining buffer (${r.remaining})`);
    }
    const ops: Op[] = new Array(count);
    for (let k = 0; k < count; k += 1) {
        const flags = r.u8();
        const tag = flags & 7;
        switch (tag) {
            case 1: {
                const idActor = (flags & 8) ? readActorAt(strings, 0) : readActorAt(strings, r.varint());
                const idLamport = r.varint();
                let origin: Ticket;
                if (flags & 16) {
                    if (idLamport < 1) throw new BinaryCodecError("Invalid prev-self origin at lamport 0");
                    origin = {lamport: idLamport - 1, actor: idActor};
                } else {
                    const origActor = (flags & 32) ? idActor : readActorAt(strings, r.varint());
                    origin = {lamport: r.varint(), actor: origActor};
                }
                const text = r.str();
                const op: Extract<Op, {t: "text"}> = {t: "text", id: {lamport: idLamport, actor: idActor}, origin, text};
                if (flags & 64) op.marks = readRecordMap(r, strings);
                ops[k] = op;
                break;
            }
            case 2: {
                const idActor = (flags & 8) ? readActorAt(strings, 0) : readActorAt(strings, r.varint());
                const idLamport = r.varint();
                const origActor = readActorAt(strings, r.varint());
                const origLamport = r.varint();
                const type = readActorAt(strings, r.varint());
                const op: Extract<Op, {t: "node"}> = {
                    t: "node",
                    id: {lamport: idLamport, actor: idActor},
                    origin: {lamport: origLamport, actor: origActor},
                    type,
                };
                if (flags & 16) op.boundary = readBoundary(r, strings);
                if (flags & 32) op.attrs = readRecordMap(r, strings);
                ops[k] = op;
                break;
            }
            case 3: {
                const atActor = (flags & 8) ? readActorAt(strings, 0) : readActorAt(strings, r.varint());
                const atLamport = r.varint();
                let ids: Ticket[];
                if (flags & 16) {
                    budget.used += 1;
                    if (budget.used > budget.max) throw new BinaryCodecError("Expanded ticket count exceeds maxExpandedTickets");
                    const a = readActorAt(strings, r.varint());
                    ids = [{lamport: r.varint(), actor: a}];
                } else {
                    ids = readTicketSpans(r, strings, budget);
                }
                ops[k] = {t: "del", at: {lamport: atLamport, actor: atActor}, ids};
                break;
            }
            case 4: {
                const atActor = (flags & 8) ? readActorAt(strings, 0) : readActorAt(strings, r.varint());
                const atLamport = r.varint();
                let ids: Ticket[];
                if (flags & 16) {
                    budget.used += 1;
                    if (budget.used > budget.max) throw new BinaryCodecError("Expanded ticket count exceeds maxExpandedTickets");
                    const a = readActorAt(strings, r.varint());
                    ids = [{lamport: r.varint(), actor: a}];
                } else {
                    ids = readTicketSpans(r, strings, budget);
                }
                const key = readActorAt(strings, r.varint());
                const value = r.value();
                ops[k] = {t: "set", at: {lamport: atLamport, actor: atActor}, ids, key, value};
                break;
            }
            case 5: {
                const atActor = (flags & 8) ? readActorAt(strings, 0) : readActorAt(strings, r.varint());
                const atLamport = r.varint();
                const cancels = readTicketSpans(r, strings, budget);
                const ids = readTicketSpans(r, strings, budget);
                ops[k] = {t: "undel", at: {lamport: atLamport, actor: atActor}, cancels, ids};
                break;
            }
            case 6: {
                const atActor = (flags & 8) ? readActorAt(strings, 0) : readActorAt(strings, r.varint());
                const atLamport = r.varint();
                const targetActor = readActorAt(strings, r.varint());
                const targetLamport = r.varint();
                const parentActor = readActorAt(strings, r.varint());
                const parentLamport = r.varint();
                const after: Ticket | null = (flags & 16)
                    ? {actor: readActorAt(strings, r.varint()), lamport: r.varint()}
                    : null;
                ops[k] = {
                    t: "move",
                    at: {lamport: atLamport, actor: atActor},
                    target: {lamport: targetLamport, actor: targetActor},
                    parent: {lamport: parentLamport, actor: parentActor},
                    after,
                };
                break;
            }
            default:
                throw new BinaryCodecError(`Unknown binary Op tag: ${tag}`);
        }
    }
    return ops;
}

// ── Public Wire Ops Codec ────────────────────────────────────────────────────

/**
 * Encode a CRDT `Op[]` batch into a compact `"DSB1"` binary buffer (`Uint8Array`).
 * When `defaultActor` is supplied (such as `change.actor`), matching ticket actors cost 0 bytes,
 * sequential keystrokes compress to ~9–13 bytes, and large range deletes/marks use `TicketSpan` RLE.
 */
export function encodeBinaryOps(ops: readonly Op[], options: BinaryEncodeOpsOptions = {}): Uint8Array {
    const hasOutOfBandDefault = options.defaultActor !== undefined;
    const seed = hasOutOfBandDefault
        ? options.defaultActor!
        : ops.length > 0
            ? ("id" in ops[0] ? ops[0].id.actor : ops[0].at.actor)
            : "";
    const interner = new StringInterner(seed);
    const body = new ByteWriter(Math.max(64, ops.length * 16));
    writeOpsBody(body, ops, interner);

    const out = new ByteWriter(body.pos + 32);
    out.writeHeader(KIND_OPS);
    const extraCount = interner.list.length - 1;
    out.varint((extraCount * 2) | (hasOutOfBandDefault ? 0 : 1));
    if (!hasOutOfBandDefault) {
        out.str(seed);
    }
    for (let i = 1; i < interner.list.length; i += 1) {
        out.str(interner.list[i]);
    }
    out.rawBytes(body.view());
    return out.finish();
}

/** Decode a `"DSB1"` binary `Op[]` batch back into detached CRDT `Op` objects. */
export function decodeBinaryOps(
    input: Uint8Array | ArrayBuffer | ArrayBufferView,
    options: BinaryDecodeOptions = {},
): Op[] {
    const r = new ByteReader(input, options.maxByteLength);
    r.expectHeader(KIND_OPS);
    const maxStrings = options.maxStringTableEntries ?? 500_000;
    const tableHeader = r.varint();
    const inlineSeed = (tableHeader & 1) === 1;
    const extraCount = Math.floor(tableHeader / 2);
    if (extraCount > maxStrings || extraCount > r.remaining) {
        throw new BinaryCodecError(`String table count (${extraCount}) exceeds safety bounds`);
    }
    const seed = inlineSeed ? r.str() : (options.defaultActor ?? "");
    const strings: string[] = [seed];
    for (let i = 0; i < extraCount; i += 1) strings.push(r.str());
    const budget = {used: 0, max: options.maxExpandedTickets ?? 2_000_000};
    return readOpsBody(r, strings, budget);
}

// ── Public Snapshot Codec ────────────────────────────────────────────────────

function compressKeySpans(keys: readonly string[], interner: StringInterner): TicketSpan[] | null {
    const tickets: Ticket[] = [];
    for (const k of keys) {
        const parsed = parseKeyParts(k);
        if (!parsed) return null;
        tickets.push(parsed);
    }
    return compressTicketSpans(tickets, interner);
}

function writeSnapshotBody(out: ByteWriter, snapshot: Snapshot): void {
    const interner = new StringInterner();
    const body = new ByteWriter(4096);
    const textChunks: string[] = [];

    const caps = snapshot.capabilities ?? [];
    const moves = snapshot.moves ?? [];
    const formatFlags =
        (snapshot.format === 2 ? 1 : 0) |
        (snapshot.capabilities !== undefined ? 2 : 0) |
        (snapshot.moves !== undefined ? 4 : 0);
    body.u8(formatFlags);

    if (snapshot.capabilities !== undefined) {
        body.varint(caps.length);
        for (const c of caps) body.varint(interner.intern(c));
    }
    if (snapshot.moves !== undefined) {
        writeOpsBody(body, moves as readonly Op[], interner);
    }
    body.varint(snapshot.lamport);
    body.varint(snapshot.lines.length);

    for (const line of snapshot.lines) {
        body.varint(interner.intern(line.key));
        if (line.owner === null) {
            body.u8(0);
        } else {
            body.u8(1);
            body.varint(interner.intern(line.owner));
        }
        body.varint(interner.intern(line.slot));
        body.varint(line.items.length);

        let prevLamport = 0;
        let prevActorIdx = 0;
        let prevSpan = 0;

        for (let idx = 0; idx < line.items.length; idx += 1) {
            const j = line.items[idx];
            const seqId = j.i === undefined;
            let idLamport: number;
            let idActorIdx: number;
            let rawIdFallback = false;

            if (seqId) {
                idLamport = prevLamport + prevSpan;
                idActorIdx = prevActorIdx;
            } else {
                const parsed = parseKeyParts(j.i!);
                if (parsed) {
                    idLamport = parsed.lamport;
                    idActorIdx = interner.intern(parsed.actor);
                } else {
                    rawIdFallback = true;
                    idLamport = 0;
                    idActorIdx = interner.intern(j.i!);
                }
            }

            const kindCode = j.k === "n" ? 1 : j.k === "h" ? 2 : 0;
            const seqOrigin = j.o === undefined;
            const isCompact = j.z === 1;
            const hasDels = !!(j.d && j.d.length);
            const hasCancels = !!(j.x && j.x.length);
            const spanVal = j.s ?? 1;

            const canonicalIdKey = rawIdFallback ? interner.list[idActorIdx] : `${idLamport}@${interner.list[idActorIdx]}`;
            const isDefaultNodeTypeAttr =
                kindCode === 1 &&
                j.a !== undefined &&
                j.a.length === 1 &&
                j.a[0][0] === "$type" &&
                j.a[0][1] === (j.b ?? "") &&
                j.a[0][2] === canonicalIdKey;
            const hasCustomAttrs = !!(j.a && j.a.length && !isDefaultNodeTypeAttr);
            const hasBoundary = j.y !== undefined;
            const hasExplicitNonCharSpan = kindCode !== 1 && (isCompact ? spanVal > 1 : (kindCode !== 0 && spanVal > 1));
            const bit4 = kindCode === 1 ? isDefaultNodeTypeAttr : hasExplicitNonCharSpan;

            const flags =
                kindCode |
                (seqId ? 4 : 0) |
                (seqOrigin ? 8 : 0) |
                (bit4 ? 16 : 0) |
                (hasCustomAttrs ? 32 : 0) |
                ((isCompact || hasDels || hasCancels) ? 64 : 0) |
                (hasBoundary ? 128 : 0);
            body.u8(flags);

            if (!seqId) {
                if (rawIdFallback) {
                    body.u8(1);
                    body.varint(idActorIdx);
                } else {
                    body.u8(0);
                    body.varint(idActorIdx);
                    body.varint(zigzagEncode(idLamport - prevLamport));
                }
            }
            if (!seqOrigin) {
                if (j.o === null) {
                    body.u8(0);
                } else {
                    const po = parseKeyParts(j.o!);
                    if (po) {
                        body.u8(1);
                        body.varint(interner.intern(po.actor));
                        body.varint(zigzagEncode(po.lamport - idLamport));
                    } else {
                        body.u8(2);
                        body.varint(interner.intern(j.o!));
                    }
                }
            }

            if (kindCode === 0 && !isCompact) {
                textChunks.push(j.c ?? "");
            } else if (kindCode === 1) {
                body.varint(interner.intern(j.b ?? ""));
            }
            if (kindCode !== 1 && bit4) {
                body.varint(spanVal);
            }
            if (hasBoundary) {
                writeBoundary(body, j.y!, interner);
            }
            if (hasCustomAttrs) {
                body.varint(j.a!.length);
                for (const [ak, av, aat] of j.a!) {
                    body.varint(interner.intern(ak));
                    body.value(av);
                    const pat = parseKeyParts(aat);
                    if (pat) {
                        body.u8(0);
                        body.varint(interner.intern(pat.actor));
                        body.varint(pat.lamport);
                    } else {
                        body.u8(1);
                        body.varint(interner.intern(aat));
                    }
                }
            }
            if (isCompact || hasDels || hasCancels) {
                const delSpans = hasDels ? compressKeySpans(j.d!, interner) : null;
                const cancelSpans = hasCancels ? compressKeySpans(j.x!, interner) : null;
                const sub =
                    (isCompact ? 1 : 0) |
                    (hasDels ? 2 : 0) |
                    (hasCancels ? 4 : 0) |
                    (delSpans ? 8 : 0) |
                    (cancelSpans ? 16 : 0) |
                    (kindCode === 1 && spanVal > 1 ? 32 : 0);
                body.u8(sub);
                if (sub & 32) body.varint(spanVal);
                if (hasDels) {
                    if (delSpans) writeTicketSpans(body, delSpans);
                    else {
                        body.varint(j.d!.length);
                        for (const dk of j.d!) body.varint(interner.intern(dk));
                    }
                }
                if (hasCancels) {
                    if (cancelSpans) writeTicketSpans(body, cancelSpans);
                    else {
                        body.varint(j.x!.length);
                        for (const xk of j.x!) body.varint(interner.intern(xk));
                    }
                }
            }

            const effectiveSpan = kindCode === 0 && !isCompact ? (j.c?.length ?? 1) : spanVal;
            if (!rawIdFallback) {
                prevLamport = idLamport;
                prevActorIdx = idActorIdx;
                prevSpan = effectiveSpan;
            }
        }
    }

    // String table + contiguous UTF-8 text arena + structural item stream
    out.varint(interner.list.length);
    for (const s of interner.list) out.str(s);
    out.varint(textChunks.length);
    for (const c of textChunks) out.varint(c.length);
    out.str(textChunks.join(""));
    out.rawBytes(body.view());
}

function readSnapshotBody(r: ByteReader, options: BinaryDecodeOptions = {}): Snapshot {
    const maxStrings = options.maxStringTableEntries ?? 500_000;
    const maxItems = options.maxSnapshotItems ?? 5_000_000;
    const budget = {used: 0, max: options.maxExpandedTickets ?? 2_000_000};

    const strCount = r.varint();
    if (strCount > maxStrings || strCount > r.remaining) {
        throw new BinaryCodecError(`Snapshot string table (${strCount}) exceeds safety bounds`);
    }
    const strings: string[] = new Array(strCount);
    for (let i = 0; i < strCount; i += 1) strings[i] = r.str();

    const chunkCount = r.varint();
    if (chunkCount > maxItems || chunkCount > r.remaining) {
        throw new BinaryCodecError(`Snapshot text chunk count (${chunkCount}) exceeds safety bounds`);
    }
    const chunkLengths: number[] = new Array(chunkCount);
    let totalUtf16 = 0;
    for (let i = 0; i < chunkCount; i += 1) {
        const len = r.varint();
        chunkLengths[i] = len;
        totalUtf16 += len;
    }
    const fullText = r.str();
    if (fullText.length !== totalUtf16) {
        throw new BinaryCodecError(`Snapshot text arena length (${fullText.length}) does not match chunk sum (${totalUtf16})`);
    }
    const textChunks: string[] = new Array(chunkCount);
    let cursor = 0;
    for (let i = 0; i < chunkCount; i += 1) {
        const next = cursor + chunkLengths[i];
        textChunks[i] = fullText.slice(cursor, next);
        cursor = next;
    }

    const formatFlags = r.u8();
    let capabilities: string[] | undefined;
    if (formatFlags & 2) {
        const capCount = r.varint();
        if (capCount > r.remaining) throw new BinaryCodecError("Capabilities count exceeds remaining buffer");
        capabilities = new Array(capCount);
        for (let i = 0; i < capCount; i += 1) capabilities[i] = readActorAt(strings, r.varint());
    }
    let moves: MoveOp[] | undefined;
    if (formatFlags & 4) {
        moves = readOpsBody(r, strings, budget) as MoveOp[];
    }
    const lamport = r.varint();
    const lineCount = r.varint();
    if (lineCount > maxItems || lineCount > r.remaining) {
        throw new BinaryCodecError(`Snapshot line count (${lineCount}) exceeds safety bounds`);
    }

    const lines: Snapshot["lines"] = new Array(lineCount);
    let totalItemsSeen = 0;
    let chunkIdx = 0;

    for (let li = 0; li < lineCount; li += 1) {
        const key = readActorAt(strings, r.varint());
        const hasOwner = r.u8();
        const owner = hasOwner === 1 ? readActorAt(strings, r.varint()) : null;
        const slot = readActorAt(strings, r.varint());
        const itemCount = r.varint();
        totalItemsSeen += itemCount;
        if (totalItemsSeen > maxItems || itemCount > r.remaining) {
            throw new BinaryCodecError(`Snapshot item count (${totalItemsSeen}) exceeds safety bounds`);
        }
        const items: Snapshot["lines"][number]["items"] = new Array(itemCount);

        let prevLamport = 0;
        let prevActorIdx = 0;
        let prevSpan = 0;

        for (let idx = 0; idx < itemCount; idx += 1) {
            const flags = r.u8();
            const kindCode = flags & 3;
            const seqId = (flags & 4) !== 0;
            const seqOrigin = (flags & 8) !== 0;
            const bit4 = (flags & 16) !== 0;
            const hasCustomAttrs = (flags & 32) !== 0;
            const hasDelMeta = (flags & 64) !== 0;
            const hasBoundary = (flags & 128) !== 0;

            const j: Snapshot["lines"][number]["items"][number] = {};
            let idLamport = 0;
            let idActorIdx = 0;
            let rawIdFallback = false;
            let canonicalIdKey: string;

            if (seqId) {
                idLamport = prevLamport + prevSpan;
                idActorIdx = prevActorIdx;
                canonicalIdKey = `${idLamport}@${readActorAt(strings, idActorIdx)}`;
            } else {
                const idMode = r.u8();
                if (idMode === 1) {
                    rawIdFallback = true;
                    idActorIdx = r.varint();
                    canonicalIdKey = readActorAt(strings, idActorIdx);
                    j.i = canonicalIdKey;
                } else {
                    idActorIdx = r.varint();
                    idLamport = prevLamport + zigzagDecode(r.varint());
                    if (!Number.isSafeInteger(idLamport) || idLamport < 0) {
                        throw new BinaryCodecError("Decoded negative item Lamport timestamp");
                    }
                    canonicalIdKey = `${idLamport}@${readActorAt(strings, idActorIdx)}`;
                    j.i = canonicalIdKey;
                }
            }

            if (!seqOrigin) {
                const origMode = r.u8();
                if (origMode === 0) {
                    j.o = null;
                } else if (origMode === 1) {
                    const oa = readActorAt(strings, r.varint());
                    const ol = idLamport + zigzagDecode(r.varint());
                    if (!Number.isSafeInteger(ol) || ol < 0) throw new BinaryCodecError("Decoded negative origin Lamport");
                    j.o = `${ol}@${oa}`;
                } else if (origMode === 2) {
                    j.o = readActorAt(strings, r.varint());
                } else {
                    throw new BinaryCodecError(`Unknown snapshot origin mode: ${origMode}`);
                }
            }

            if (kindCode === 1) j.k = "n";
            else if (kindCode === 2) j.k = "h";

            let born = "";
            let customSpan = 1;
            if (kindCode === 1) {
                born = readActorAt(strings, r.varint());
                if (born) j.b = born;
            } else if (bit4) {
                customSpan = r.varint();
            }

            if (hasBoundary) {
                j.y = readBoundary(r, strings);
            }

            if (kindCode === 1 && bit4) {
                j.a = [["$type", born, canonicalIdKey]];
            } else if (hasCustomAttrs) {
                const ac = r.varint();
                if (ac > r.remaining) throw new BinaryCodecError("Snapshot attr count exceeds remaining buffer");
                const attrs: NonNullable<typeof j.a> = new Array(ac);
                for (let m = 0; m < ac; m += 1) {
                    const ak = readActorAt(strings, r.varint());
                    const av = r.value();
                    const atMode = r.u8();
                    let aat: string;
                    if (atMode === 0) {
                        const aa = readActorAt(strings, r.varint());
                        const al = r.varint();
                        aat = `${al}@${aa}`;
                    } else {
                        aat = readActorAt(strings, r.varint());
                    }
                    attrs[m] = [ak, av, aat];
                }
                j.a = attrs;
            }

            let isCompact = false;
            if (hasDelMeta) {
                const sub = r.u8();
                isCompact = (sub & 1) !== 0;
                if (sub & 32) customSpan = r.varint();
                if (sub & 2) {
                    if (sub & 8) {
                        j.d = readTicketSpans(r, strings, budget).map(t => `${t.lamport}@${t.actor}`);
                    } else {
                        const dc = r.varint();
                        if (dc > r.remaining) throw new BinaryCodecError("Snapshot dels count exceeds remaining buffer");
                        const d: string[] = new Array(dc);
                        for (let m = 0; m < dc; m += 1) d[m] = readActorAt(strings, r.varint());
                        j.d = d;
                    }
                }
                if (sub & 4) {
                    if (sub & 16) {
                        j.x = readTicketSpans(r, strings, budget).map(t => `${t.lamport}@${t.actor}`);
                    } else {
                        const xc = r.varint();
                        if (xc > r.remaining) throw new BinaryCodecError("Snapshot cancels count exceeds remaining buffer");
                        const x: string[] = new Array(xc);
                        for (let m = 0; m < xc; m += 1) x[m] = readActorAt(strings, r.varint());
                        j.x = x;
                    }
                }
            }

            let effectiveSpan = 1;
            if (kindCode === 0 && !isCompact) {
                if (chunkIdx >= textChunks.length) {
                    throw new BinaryCodecError("Snapshot text chunk index out of range");
                }
                const ch = textChunks[chunkIdx++];
                if (ch) j.c = ch;
                effectiveSpan = ch.length || 1;
                if (effectiveSpan !== 1) j.s = effectiveSpan;
            } else {
                if (customSpan !== 1) j.s = customSpan;
                effectiveSpan = customSpan;
            }
            if (isCompact) j.z = 1;

            items[idx] = j;
            if (!rawIdFallback) {
                prevLamport = idLamport;
                prevActorIdx = idActorIdx;
                prevSpan = effectiveSpan;
            }
        }

        lines[li] = {key, owner, slot, items};
    }

    const out: Snapshot = {
        ...((formatFlags & 1) ? {format: 2 as const} : {}),
        ...(capabilities !== undefined ? {capabilities} : {}),
        ...(moves !== undefined ? {moves} : {}),
        lamport,
        lines,
    };
    return out;
}

/** Encode a CRDT `Snapshot` into a compact `"DSB1"` binary buffer (`Uint8Array`). */
export function encodeBinarySnapshot(snapshot: Snapshot): Uint8Array {
    const out = new ByteWriter(8192);
    out.writeHeader(KIND_SNAPSHOT);
    writeSnapshotBody(out, snapshot);
    return out.finish();
}

/** Decode a `"DSB1"` binary snapshot buffer back into a validated `Snapshot` structure. */
export function decodeBinarySnapshot(
    input: Uint8Array | ArrayBuffer | ArrayBufferView,
    options: BinaryDecodeOptions = {},
): Snapshot {
    const r = new ByteReader(input, options.maxByteLength);
    r.expectHeader(KIND_SNAPSHOT);
    return readSnapshotBody(r, options);
}

// ── WebSocket Client & Server Binary Frame Codecs ────────────────────────────

function writeChange(w: ByteWriter, change: Change): void {
    w.str(change.actor);
    w.varint(change.seq);
    const opsBytes = encodeBinaryOps(change.ops, {defaultActor: change.actor});
    w.bytes(opsBytes);
}

function readChange(r: ByteReader, options: BinaryDecodeOptions): Change {
    const actor = r.str();
    const seq = r.varint();
    const opsBytes = r.bytes();
    const ops = decodeBinaryOps(opsBytes, {...options, defaultActor: actor});
    return {actor, seq, ops};
}

/** Encode a `WsClientFrame` into a `"DSB1"` binary WebSocket frame (`Uint8Array`). */
export function encodeBinaryWsClientFrame(frame: WsClientFrame): Uint8Array {
    const w = new ByteWriter(128);
    w.writeHeader(KIND_WS_CLIENT);
    switch (frame.type) {
        case "auth": {
            const flags =
                (frame.token !== undefined ? 1 : 0) |
                (frame.epoch !== undefined ? 2 : 0) |
                (frame.schemaVersion !== undefined ? 4 : 0) |
                (frame.capabilities !== undefined ? 8 : 0);
            w.u8(1);
            w.u8(flags);
            w.varint(frame.protocol);
            w.str(frame.docId);
            w.str(frame.actor);
            w.varint(frame.since);
            if (frame.token !== undefined) w.str(frame.token);
            if (frame.epoch !== undefined) w.str(frame.epoch);
            if (frame.schemaVersion !== undefined) w.str(frame.schemaVersion);
            if (frame.capabilities !== undefined) {
                w.varint(frame.capabilities.length);
                for (const c of frame.capabilities) w.str(c);
            }
            break;
        }
        case "change": {
            const flags = (frame.epoch !== undefined ? 1 : 0) | (frame.schemaVersion !== undefined ? 2 : 0);
            w.u8(2);
            w.u8(flags);
            w.str(frame.requestId);
            writeChange(w, frame.change);
            if (frame.epoch !== undefined) w.str(frame.epoch);
            if (frame.schemaVersion !== undefined) w.str(frame.schemaVersion);
            break;
        }
        case "ack": {
            const flags =
                (frame.ack.pin !== null ? 1 : 0) |
                (frame.epoch !== undefined ? 2 : 0) |
                (frame.schemaVersion !== undefined ? 4 : 0);
            w.u8(3);
            w.u8(flags);
            w.str(frame.requestId);
            w.str(frame.ack.actor);
            w.varint(frame.ack.serverSeq);
            if (frame.ack.pin !== null) w.varint(frame.ack.pin);
            if (frame.epoch !== undefined) w.str(frame.epoch);
            if (frame.schemaVersion !== undefined) w.str(frame.schemaVersion);
            break;
        }
        case "presence": {
            w.u8(4);
            w.str(JSON.stringify(frame.presence));
            break;
        }
        case "leave": {
            w.u8(5);
            w.str(frame.actor);
            break;
        }
        case "ping": {
            w.u8(6);
            w.f64(frame.ts);
            break;
        }
    }
    return w.finish();
}

/** Decode a `"DSB1"` binary `WsClientFrame`. */
export function decodeBinaryWsClientFrame(
    input: Uint8Array | ArrayBuffer | ArrayBufferView,
    options: BinaryDecodeOptions = {},
): WsClientFrame {
    const r = new ByteReader(input, options.maxByteLength);
    r.expectHeader(KIND_WS_CLIENT);
    const tag = r.u8();
    switch (tag) {
        case 1: {
            const flags = r.u8();
            const protocol = r.varint();
            const docId = r.str();
            const actor = r.str();
            const since = r.varint();
            if (!docId || !actor) throw new BinaryCodecError("Empty docId or actor in binary auth frame");
            const out: Extract<WsClientFrame, {type: "auth"}> = {type: "auth", protocol, docId, actor, since};
            if (flags & 1) out.token = r.str();
            if (flags & 2) out.epoch = r.str();
            if (flags & 4) out.schemaVersion = r.str();
            if (flags & 8) {
                const capCount = r.varint();
                if (capCount > r.remaining) throw new BinaryCodecError("Auth capabilities exceed buffer");
                const caps: string[] = new Array(capCount);
                for (let i = 0; i < capCount; i += 1) caps[i] = r.str();
                out.capabilities = caps;
            }
            return out;
        }
        case 2: {
            const flags = r.u8();
            const requestId = r.str();
            if (!requestId) throw new BinaryCodecError("Empty requestId in binary change frame");
            const change = readChange(r, options);
            const out: Extract<WsClientFrame, {type: "change"}> = {type: "change", requestId, change};
            if (flags & 1) out.epoch = r.str();
            if (flags & 2) out.schemaVersion = r.str();
            return out;
        }
        case 3: {
            const flags = r.u8();
            const requestId = r.str();
            if (!requestId) throw new BinaryCodecError("Empty requestId in binary ack frame");
            const actor = r.str();
            const serverSeq = r.varint();
            const pin = (flags & 1) ? r.varint() : null;
            const ack: Ack = {actor, serverSeq, pin};
            const out: Extract<WsClientFrame, {type: "ack"}> = {type: "ack", requestId, ack};
            if (flags & 2) out.epoch = r.str();
            if (flags & 4) out.schemaVersion = r.str();
            return out;
        }
        case 4: {
            const presence = JSON.parse(r.str()) as Presence;
            return {type: "presence", presence};
        }
        case 5: {
            const actor = r.str();
            if (!actor) throw new BinaryCodecError("Empty actor in binary leave frame");
            return {type: "leave", actor};
        }
        case 6: {
            const ts = r.f64();
            if (!Number.isFinite(ts)) throw new BinaryCodecError("Non-finite ping timestamp");
            return {type: "ping", ts};
        }
        default:
            throw new BinaryCodecError(`Unknown binary WsClientFrame tag: ${tag}`);
    }
}

/** Encode a `WsServerFrame` (including `hello` snapshots and `change` envelopes) into `"DSB1"` binary. */
export function encodeBinaryWsServerFrame(frame: WsServerFrame): Uint8Array {
    const w = new ByteWriter(128);
    w.writeHeader(KIND_WS_SERVER);
    switch (frame.type) {
        case "ok": {
            w.u8(1);
            w.str(frame.requestId);
            break;
        }
        case "error": {
            const flags = (frame.requestId !== undefined ? 1 : 0) | (frame.retryAfterSec !== undefined ? 2 : 0);
            w.u8(2);
            w.u8(flags);
            w.varint(frame.status);
            w.str(frame.code);
            w.str(frame.message);
            if (frame.requestId !== undefined) w.str(frame.requestId);
            if (frame.retryAfterSec !== undefined) w.f64(frame.retryAfterSec);
            break;
        }
        case "pong": {
            w.u8(3);
            w.f64(frame.ts);
            break;
        }
        case "event": {
            w.u8(4);
            const ev = frame.event;
            switch (ev.type) {
                case "hello": {
                    w.u8(1);
                    const flags =
                        (ev.protocol !== undefined ? 1 : 0) |
                        (ev.capabilities !== undefined ? 2 : 0) |
                        (ev.epoch !== undefined ? 4 : 0) |
                        (ev.schemaVersion !== undefined ? 8 : 0) |
                        (ev.schemaVersion === null ? 16 : 0) |
                        (ev.snapshot !== null ? 32 : 0) |
                        (ev.clientSeqs !== undefined ? 64 : 0);
                    w.u8(flags);
                    if (ev.protocol !== undefined) w.varint(ev.protocol);
                    if (ev.capabilities !== undefined) {
                        w.varint(ev.capabilities.length);
                        for (const c of ev.capabilities) w.str(c);
                    }
                    if (ev.epoch !== undefined) w.str(ev.epoch);
                    if (ev.schemaVersion !== undefined && ev.schemaVersion !== null) w.str(ev.schemaVersion);
                    w.varint(ev.serverSeq);
                    if (ev.snapshot !== null) {
                        w.bytes(encodeBinarySnapshot(ev.snapshot));
                    }
                    w.varint(ev.delSeqs.length);
                    for (const [dk, ds] of ev.delSeqs) {
                        w.str(dk);
                        w.varint(ds);
                    }
                    w.str(JSON.stringify(ev.presence));
                    if (ev.clientSeqs !== undefined) {
                        w.varint(ev.clientSeqs.length);
                        for (const [ca, cs] of ev.clientSeqs) {
                            w.str(ca);
                            w.varint(cs);
                        }
                    }
                    break;
                }
                case "change": {
                    w.u8(2);
                    const env = ev.envelope;
                    if (env.change !== undefined) {
                        w.u8(1);
                        w.varint(env.serverSeq);
                        writeChange(w, env.change);
                    } else {
                        w.u8(2);
                        w.varint(env.serverSeq);
                        w.varint(env.gc);
                    }
                    break;
                }
                case "presence": {
                    w.u8(3);
                    w.str(JSON.stringify(ev.presence));
                    break;
                }
                case "leave": {
                    w.u8(4);
                    w.str(ev.actor);
                    break;
                }
                case "schema": {
                    w.u8(5);
                    w.str(ev.schemaVersion);
                    break;
                }
                case "reset": {
                    w.u8(6);
                    w.u8(ev.epoch !== undefined ? 1 : 0);
                    if (ev.epoch !== undefined) w.str(ev.epoch);
                    break;
                }
            }
            break;
        }
    }
    return w.finish();
}

/** Decode a `"DSB1"` binary `WsServerFrame`. */
export function decodeBinaryWsServerFrame(
    input: Uint8Array | ArrayBuffer | ArrayBufferView,
    options: BinaryDecodeOptions = {},
): WsServerFrame {
    const r = new ByteReader(input, options.maxByteLength);
    r.expectHeader(KIND_WS_SERVER);
    const tag = r.u8();
    switch (tag) {
        case 1:
            return {type: "ok", requestId: r.str()};
        case 2: {
            const flags = r.u8();
            const status = r.varint();
            const code = r.str();
            const message = r.str();
            const out: Extract<WsServerFrame, {type: "error"}> = {type: "error", status, code, message};
            if (flags & 1) out.requestId = r.str();
            if (flags & 2) out.retryAfterSec = r.f64();
            return out;
        }
        case 3:
            return {type: "pong", ts: r.f64()};
        case 4: {
            const evTag = r.u8();
            switch (evTag) {
                case 1: {
                    const flags = r.u8();
                    const protocol = (flags & 1) ? r.varint() : undefined;
                    let capabilities: string[] | undefined;
                    if (flags & 2) {
                        const cc = r.varint();
                        if (cc > r.remaining) throw new BinaryCodecError("Hello capabilities exceed buffer");
                        capabilities = new Array(cc);
                        for (let i = 0; i < cc; i += 1) capabilities[i] = r.str();
                    }
                    const epoch = (flags & 4) ? r.str() : undefined;
                    const schemaVersion = (flags & 16) ? null : (flags & 8) ? r.str() : undefined;
                    const serverSeq = r.varint();
                    const snapshot = (flags & 32) ? decodeBinarySnapshot(r.bytes(), options) : null;
                    const delCount = r.varint();
                    if (delCount > r.remaining) throw new BinaryCodecError("Hello delSeqs exceed buffer");
                    const delSeqs: Array<[string, number]> = new Array(delCount);
                    for (let i = 0; i < delCount; i += 1) delSeqs[i] = [r.str(), r.varint()];
                    const presence = JSON.parse(r.str()) as Presence[];
                    let clientSeqs: Array<[string, number]> | undefined;
                    if (flags & 64) {
                        const csc = r.varint();
                        if (csc > r.remaining) throw new BinaryCodecError("Hello clientSeqs exceed buffer");
                        clientSeqs = new Array(csc);
                        for (let i = 0; i < csc; i += 1) clientSeqs[i] = [r.str(), r.varint()];
                    }
                    const event: ServerEvent = {
                        type: "hello",
                        ...(protocol !== undefined ? {protocol} : {}),
                        ...(capabilities !== undefined ? {capabilities} : {}),
                        ...(epoch !== undefined ? {epoch} : {}),
                        ...(schemaVersion !== undefined ? {schemaVersion} : {}),
                        serverSeq,
                        snapshot,
                        delSeqs,
                        presence,
                        ...(clientSeqs !== undefined ? {clientSeqs} : {}),
                    };
                    return {type: "event", event};
                }
                case 2: {
                    const envMode = r.u8();
                    const serverSeq = r.varint();
                    const envelope: Envelope = envMode === 1
                        ? {serverSeq, change: readChange(r, options)}
                        : {serverSeq, gc: r.varint()};
                    return {type: "event", event: {type: "change", envelope}};
                }
                case 3:
                    return {type: "event", event: {type: "presence", presence: JSON.parse(r.str()) as Presence}};
                case 4:
                    return {type: "event", event: {type: "leave", actor: r.str()}};
                case 5:
                    return {type: "event", event: {type: "schema", schemaVersion: r.str()}};
                case 6: {
                    const hasEpoch = r.u8() === 1;
                    return {type: "event", event: {type: "reset", ...(hasEpoch ? {epoch: r.str()} : {})}};
                }
                default:
                    throw new BinaryCodecError(`Unknown binary ServerEvent tag: ${evTag}`);
            }
        }
        default:
            throw new BinaryCodecError(`Unknown binary WsServerFrame tag: ${tag}`);
    }
}

/** DevTools / diagnostic inspector decoding any `"DSB1"` binary payload into a structured summary. */
export function inspectBinaryFrame(
    input: Uint8Array | ArrayBuffer | ArrayBufferView,
    options: BinaryDecodeOptions = {},
): {
    kind: "ops" | "snapshot" | "ws-client" | "ws-server";
    byteLength: number;
    decoded: Op[] | Snapshot | WsClientFrame | WsServerFrame;
} {
    const r = new ByteReader(input, options.maxByteLength);
    const kindByte = r.peekKind();
    switch (kindByte) {
        case KIND_OPS:
            return {kind: "ops", byteLength: r.buf.byteLength, decoded: decodeBinaryOps(r.buf, options)};
        case KIND_SNAPSHOT:
            return {kind: "snapshot", byteLength: r.buf.byteLength, decoded: decodeBinarySnapshot(r.buf, options)};
        case KIND_WS_CLIENT:
            return {kind: "ws-client", byteLength: r.buf.byteLength, decoded: decodeBinaryWsClientFrame(r.buf, options)};
        case KIND_WS_SERVER:
            return {kind: "ws-server", byteLength: r.buf.byteLength, decoded: decodeBinaryWsServerFrame(r.buf, options)};
        default:
            throw new BinaryCodecError(`Unknown DSB1 frame kind: 0x${kindByte.toString(16)}`);
    }
}
