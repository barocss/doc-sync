import {
    BinaryCodecError,
    decodeBinaryOps,
    decodeBinarySnapshot,
    encodeBinaryOps,
    encodeBinarySnapshot,
} from "../crdt/binary-codec.ts";
import type {BinaryDecodeOptions} from "../crdt/binary-codec.ts";
import type {Schema} from "../crdt/schema.ts";
import type {Change} from "../sync/protocol.ts";
import type {ConditionalSeal, HubCheckpoint} from "./hub.ts";
import type {DurableHubRecord} from "./staged.ts";

const MAGIC_0 = 0x44; // 'D'
const MAGIC_1 = 0x53; // 'S'
const MAGIC_2 = 0x42; // 'B'
const MAGIC_3 = 0x31; // '1'
const KIND_HUB_CHECKPOINT = 0x05;
const KIND_HUB_RECORD = 0x06;

const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder("utf-8", {fatal: true});
const HEX_64_RE = /^[0-9a-f]{64}$/;

function hexToBytes32(hex: string): Uint8Array {
    const out = new Uint8Array(32);
    for (let i = 0; i < 32; i += 1) {
        out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    }
    return out;
}

function bytes32ToHex(bytes: Uint8Array): string {
    let hex = "";
    for (let i = 0; i < 32; i += 1) {
        hex += bytes[i].toString(16).padStart(2, "0");
    }
    return hex;
}

function parseDelKey(key: string): {lamport: number; actor: string} | null {
    const at = key.indexOf("@");
    if (at <= 0) return null;
    const lamportStr = key.slice(0, at);
    if (!/^(0|[1-9][0-9]*)$/.test(lamportStr)) return null;
    const lamport = Number(lamportStr);
    if (!Number.isSafeInteger(lamport) || lamport < 0) return null;
    const actor = key.slice(at + 1);
    if (`${lamport}@${actor}` !== key) return null;
    return {lamport, actor};
}

function parseAcceptedKey(key: string): {actor: string; seq: number} | null {
    if (!key.startsWith("[")) return null;
    try {
        const parsed = JSON.parse(key) as unknown;
        if (
            Array.isArray(parsed) &&
            parsed.length === 2 &&
            typeof parsed[0] === "string" &&
            typeof parsed[1] === "number" &&
            Number.isSafeInteger(parsed[1]) &&
            parsed[1] >= 0 &&
            JSON.stringify([parsed[0], parsed[1]]) === key
        ) {
            return {actor: parsed[0], seq: parsed[1]};
        }
    } catch {
        // Fallback to raw string key
    }
    return null;
}

function parsePinKey(key: string): {actor: string; reservationId: string} | null {
    if (!key.startsWith("[")) return null;
    try {
        const parsed = JSON.parse(key) as unknown;
        if (
            Array.isArray(parsed) &&
            parsed.length === 2 &&
            typeof parsed[0] === "string" &&
            typeof parsed[1] === "string" &&
            JSON.stringify([parsed[0], parsed[1]]) === key
        ) {
            return {actor: parsed[0], reservationId: parsed[1]};
        }
    } catch {
        // Fallback to raw string key
    }
    return null;
}

class StorageWriter {
    buf: Uint8Array;
    pos = 0;

    constructor(initial = 512) {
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

    header(kind: number): void {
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

    rawBytes(bytes: Uint8Array): void {
        this.ensure(bytes.byteLength);
        this.buf.set(bytes, this.pos);
        this.pos += bytes.byteLength;
    }

    varint(value: number): void {
        if (!Number.isSafeInteger(value) || value < 0) {
            throw new BinaryCodecError(`Invalid non-negative varint in binary storage: ${value}`);
        }
        this.ensure(10);
        let n = value;
        while (n >= 0x80) {
            this.buf[this.pos++] = (n & 0x7f) | 0x80;
            n = Math.floor(n / 128);
        }
        this.buf[this.pos++] = n & 0x7f;
    }

    bytes(bytes: Uint8Array): void {
        this.varint(bytes.byteLength);
        this.rawBytes(bytes);
    }

    str(value: string): void {
        this.bytes(UTF8_ENCODER.encode(value));
    }

    nullableStr(value: string | null): void {
        if (value === null) {
            this.u8(0);
        } else {
            this.u8(1);
            this.str(value);
        }
    }

    digest(value: string): void {
        if (HEX_64_RE.test(value)) {
            this.u8(1);
            this.rawBytes(hexToBytes32(value));
        } else {
            this.u8(0);
            this.str(value);
        }
    }

    change(change: Change): void {
        this.str(change.actor);
        this.varint(change.seq);
        this.bytes(encodeBinaryOps(change.ops, {defaultActor: change.actor}));
    }

    finish(): Uint8Array {
        return this.buf.slice(0, this.pos);
    }
}

class StorageReader {
    readonly buf: Uint8Array;
    pos = 0;

    constructor(input: Uint8Array | ArrayBuffer | ArrayBufferView, maxByteLength = 64 * 1024 * 1024) {
        if (input instanceof Uint8Array) this.buf = input;
        else if (input instanceof ArrayBuffer) this.buf = new Uint8Array(input);
        else if (ArrayBuffer.isView(input)) this.buf = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
        else throw new BinaryCodecError("Expected binary buffer for storage decode");

        if (this.buf.byteLength > maxByteLength) {
            throw new BinaryCodecError(`Binary storage payload (${this.buf.byteLength} B) exceeds maxByteLength (${maxByteLength} B)`);
        }
    }

    get remaining(): number {
        return this.buf.byteLength - this.pos;
    }

    expectHeader(expectedKind: number): void {
        if (this.remaining < 5) throw new BinaryCodecError("Truncated DSB1 storage header");
        if (
            this.buf[this.pos] !== MAGIC_0 ||
            this.buf[this.pos + 1] !== MAGIC_1 ||
            this.buf[this.pos + 2] !== MAGIC_2 ||
            this.buf[this.pos + 3] !== MAGIC_3
        ) {
            throw new BinaryCodecError("Invalid DSB1 storage magic header");
        }
        const kind = this.buf[this.pos + 4];
        this.pos += 5;
        if (kind !== expectedKind) {
            throw new BinaryCodecError(`Unexpected DSB1 storage kind 0x${kind.toString(16)} (expected 0x${expectedKind.toString(16)})`);
        }
    }

    u8(): number {
        if (this.pos >= this.buf.byteLength) throw new BinaryCodecError("Unexpected EOF reading u8");
        return this.buf[this.pos++];
    }

    rawBytes(len: number): Uint8Array {
        if (len > this.remaining) {
            throw new BinaryCodecError(`Fixed storage bytes (${len}) exceed remaining buffer (${this.remaining})`);
        }
        const sub = this.buf.subarray(this.pos, this.pos + len);
        this.pos += len;
        return sub;
    }

    varint(): number {
        let result = 0;
        let mult = 1;
        let count = 0;
        while (true) {
            if (this.pos >= this.buf.byteLength) throw new BinaryCodecError("Unexpected EOF reading varint");
            if (++count > 10) throw new BinaryCodecError("Varint exceeds safe integer width");
            const b = this.buf[this.pos++];
            const next = result + (b & 0x7f) * mult;
            if (!Number.isSafeInteger(next)) throw new BinaryCodecError("Varint overflow");
            result = next;
            if ((b & 0x80) === 0) return result;
            mult *= 128;
        }
    }

    bytes(): Uint8Array {
        const len = this.varint();
        return this.rawBytes(len);
    }

    str(): string {
        try {
            return UTF8_DECODER.decode(this.bytes());
        } catch (err) {
            if (err instanceof BinaryCodecError) throw err;
            throw new BinaryCodecError("Invalid UTF-8 string in binary storage payload");
        }
    }

    nullableStr(): string | null {
        const flag = this.u8();
        if (flag === 0) return null;
        if (flag === 1) return this.str();
        throw new BinaryCodecError(`Invalid nullableStr tag: ${flag}`);
    }

    digest(): string {
        const tag = this.u8();
        if (tag === 1) return bytes32ToHex(this.rawBytes(32));
        if (tag === 0) return this.str();
        throw new BinaryCodecError(`Invalid binary digest tag: ${tag}`);
    }

    change(options?: BinaryDecodeOptions): Change {
        const actor = this.str();
        const seq = this.varint();
        const opsBytes = this.bytes();
        const ops = decodeBinaryOps(opsBytes, {...options, defaultActor: actor});
        return {actor, seq, ops};
    }
}

function writeConditionalBase(
    w: StorageWriter,
    base: {epoch: string; serverSeq: number; schemaVersion: string | null},
): void {
    w.str(base.epoch);
    w.varint(base.serverSeq);
    w.nullableStr(base.schemaVersion);
}

function readConditionalBase(r: StorageReader): {epoch: string; serverSeq: number; schemaVersion: string | null} {
    return {
        epoch: r.str(),
        serverSeq: r.varint(),
        schemaVersion: r.nullableStr(),
    };
}

function writeConditionalSeal(w: StorageWriter, seal: ConditionalSeal): void {
    w.str(seal.generation);
    writeConditionalBase(w, seal.base);
    w.change(seal.change);
    w.digest(seal.requestDigest);
    w.digest(seal.changeDigest);
    if (seal.sealId === seal.requestDigest) {
        w.u8(1);
    } else {
        w.u8(0);
        w.digest(seal.sealId);
    }
}

function readConditionalSeal(r: StorageReader, options?: BinaryDecodeOptions): ConditionalSeal {
    const generation = r.str();
    const base = readConditionalBase(r);
    const change = r.change(options);
    const requestDigest = r.digest();
    const changeDigest = r.digest();
    const sameSealId = r.u8();
    let sealId: string;
    if (sameSealId === 1) {
        sealId = requestDigest;
    } else if (sameSealId === 0) {
        sealId = r.digest();
    } else {
        throw new BinaryCodecError(`Invalid conditionalSeal sealId flag: ${sameSealId}`);
    }
    return {
        generation,
        base,
        change,
        requestDigest,
        changeDigest,
        sealId,
    };
}

/**
 * Normalize a PostgreSQL `BYTEA` column value (`Buffer`, `Uint8Array`, `ArrayBuffer`,
 * or PostgreSQL hex wire string `"\\x44534231..."`) into a `Uint8Array`, or `null` when absent.
 */
export function parsePostgresBytea(raw: unknown): Uint8Array | null {
    if (raw === null || raw === undefined) return null;
    if (raw instanceof Uint8Array) return raw;
    if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
    if (ArrayBuffer.isView(raw)) return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
    if (typeof raw === "string") {
        const hex = raw.startsWith("\\x") || raw.startsWith("0x") ? raw.slice(2) : raw;
        if (hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) {
            throw new BinaryCodecError("Invalid PostgreSQL BYTEA hex string");
        }
        const out = new Uint8Array(hex.length / 2);
        for (let i = 0; i < out.length; i += 1) {
            out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
        }
        return out;
    }
    throw new BinaryCodecError("Unsupported PostgreSQL BYTEA value type");
}

/**
 * Encode a complete `HubCheckpoint` into a compact `"DSB1"` binary buffer (`Uint8Array`, kind `0x05`).
 * Uses `encodeBinarySnapshot` for the CRDT document state, interns actor strings across hub maps,
 * packs `delSeq`/`acceptedChanges` keys as varints, and packs 64-char hex SHA-256 digests into 32 raw bytes.
 */
export function encodeBinaryHubCheckpoint(checkpoint: HubCheckpoint): Uint8Array {
    if (checkpoint.format !== "doc-sync-hub-checkpoint-v1") {
        throw new BinaryCodecError(`Unsupported HubCheckpoint format: ${String(checkpoint.format)}`);
    }
    const snapshotBytes = encodeBinarySnapshot(checkpoint.snapshot);

    // Intern actor names across lastSeq, delSeq, recoveryPins, releasedRecoveryPins, and acceptedChanges.
    const actorIndex = new Map<string, number>();
    const actors: string[] = [];
    const internActor = (actor: string): number => {
        let idx = actorIndex.get(actor);
        if (idx === undefined) {
            idx = actors.length;
            actors.push(actor);
            actorIndex.set(actor, idx);
        }
        return idx;
    };

    for (const [actor] of checkpoint.lastSeq) internActor(actor);
    const parsedDelSeq = checkpoint.delSeq.map(([key, seq]) => ({key, seq, parsed: parseDelKey(key)}));
    for (const item of parsedDelSeq) if (item.parsed) internActor(item.parsed.actor);
    const parsedPins = checkpoint.recoveryPins.map(([key, pin]) => ({key, pin, parsed: parsePinKey(key)}));
    for (const item of parsedPins) if (item.parsed) internActor(item.parsed.actor);
    const parsedReleased = checkpoint.releasedRecoveryPins.map(key => ({key, parsed: parsePinKey(key)}));
    for (const item of parsedReleased) if (item.parsed) internActor(item.parsed.actor);
    const parsedAccepted = checkpoint.acceptedChanges.map(([key, entry]) => ({
        key,
        entry,
        parsed: parseAcceptedKey(key),
    }));
    for (const item of parsedAccepted) if (item.parsed) internActor(item.parsed.actor);

    const w = new StorageWriter(snapshotBytes.byteLength + 512);
    w.header(KIND_HUB_CHECKPOINT);
    w.str(checkpoint.epoch);
    w.nullableStr(checkpoint.generation);
    w.varint(checkpoint.serverSeq);
    w.nullableStr(checkpoint.schemaVersion);
    if (checkpoint.schema === null) {
        w.u8(0);
    } else {
        w.u8(1);
        w.str(JSON.stringify(checkpoint.schema));
    }
    w.bytes(snapshotBytes);

    // Actor table
    w.varint(actors.length);
    for (const actor of actors) w.str(actor);

    w.varint(checkpoint.lastSeq.length);
    for (const [actor, seq] of checkpoint.lastSeq) {
        w.varint(internActor(actor));
        w.varint(seq);
    }

    w.varint(parsedDelSeq.length);
    for (const item of parsedDelSeq) {
        if (item.parsed) {
            w.u8(1);
            w.varint(internActor(item.parsed.actor));
            w.varint(item.parsed.lamport);
        } else {
            w.u8(0);
            w.str(item.key);
        }
        w.varint(item.seq);
    }

    w.varint(checkpoint.lastGc);
    w.varint(checkpoint.reservationEra);

    w.varint(parsedPins.length);
    for (const item of parsedPins) {
        if (item.parsed) {
            w.u8(1);
            w.varint(internActor(item.parsed.actor));
            w.str(item.parsed.reservationId);
        } else {
            w.u8(0);
            w.str(item.key);
        }
        w.varint(item.pin);
    }

    w.varint(parsedReleased.length);
    for (const item of parsedReleased) {
        if (item.parsed) {
            w.u8(1);
            w.varint(internActor(item.parsed.actor));
            w.str(item.parsed.reservationId);
        } else {
            w.u8(0);
            w.str(item.key);
        }
    }

    w.varint(parsedAccepted.length);
    for (const item of parsedAccepted) {
        if (item.parsed) {
            w.u8(1);
            w.varint(internActor(item.parsed.actor));
            w.varint(item.parsed.seq);
        } else {
            w.u8(0);
            w.str(item.key);
        }
        w.varint(item.entry.serverSeq);
        w.digest(item.entry.digest);
    }

    w.varint(checkpoint.conditionalReceipts.length);
    for (const receipt of checkpoint.conditionalReceipts) {
        writeConditionalBase(w, receipt.base);
        w.change(receipt.change);
        w.varint(receipt.serverSeq);
    }

    w.varint(checkpoint.conditionalSeals.length);
    for (const seal of checkpoint.conditionalSeals) {
        writeConditionalSeal(w, seal);
    }

    return w.finish();
}

/** Decode a `"DSB1"` binary `HubCheckpoint` (`kind = 0x05`) back into an authoritative `HubCheckpoint`. */
export function decodeBinaryHubCheckpoint(
    input: Uint8Array | ArrayBuffer | ArrayBufferView,
    options: BinaryDecodeOptions = {},
): HubCheckpoint {
    const r = new StorageReader(input, options.maxByteLength);
    r.expectHeader(KIND_HUB_CHECKPOINT);

    const epoch = r.str();
    const generation = r.nullableStr();
    const serverSeq = r.varint();
    const schemaVersion = r.nullableStr();
    const hasSchema = r.u8();
    let schema: Schema | null = null;
    if (hasSchema === 1) {
        schema = JSON.parse(r.str()) as Schema;
    } else if (hasSchema !== 0) {
        throw new BinaryCodecError(`Invalid checkpoint schema tag: ${hasSchema}`);
    }
    const snapshot = decodeBinarySnapshot(r.bytes(), options);

    const actorCount = r.varint();
    if (actorCount > r.remaining) throw new BinaryCodecError("Actor table count exceeds buffer");
    const actors: string[] = new Array(actorCount);
    for (let i = 0; i < actorCount; i += 1) actors[i] = r.str();
    const actorAt = (idx: number): string => {
        if (idx < 0 || idx >= actors.length) {
            throw new BinaryCodecError(`Actor table index ${idx} out of range (${actors.length})`);
        }
        return actors[idx];
    };

    const lastSeqCount = r.varint();
    if (lastSeqCount > r.remaining) throw new BinaryCodecError("lastSeq count exceeds buffer");
    const lastSeq: Array<[string, number]> = new Array(lastSeqCount);
    for (let i = 0; i < lastSeqCount; i += 1) {
        lastSeq[i] = [actorAt(r.varint()), r.varint()];
    }

    const delSeqCount = r.varint();
    if (delSeqCount > r.remaining) throw new BinaryCodecError("delSeq count exceeds buffer");
    const delSeq: Array<[string, number]> = new Array(delSeqCount);
    for (let i = 0; i < delSeqCount; i += 1) {
        const tag = r.u8();
        let key: string;
        if (tag === 1) {
            const actor = actorAt(r.varint());
            const lamport = r.varint();
            key = `${lamport}@${actor}`;
        } else if (tag === 0) {
            key = r.str();
        } else {
            throw new BinaryCodecError(`Invalid delSeq key tag: ${tag}`);
        }
        delSeq[i] = [key, r.varint()];
    }

    const lastGc = r.varint();
    const reservationEra = r.varint();

    const pinsCount = r.varint();
    if (pinsCount > r.remaining) throw new BinaryCodecError("recoveryPins count exceeds buffer");
    const recoveryPins: Array<[string, number]> = new Array(pinsCount);
    for (let i = 0; i < pinsCount; i += 1) {
        const tag = r.u8();
        let key: string;
        if (tag === 1) {
            key = JSON.stringify([actorAt(r.varint()), r.str()]);
        } else if (tag === 0) {
            key = r.str();
        } else {
            throw new BinaryCodecError(`Invalid recoveryPin key tag: ${tag}`);
        }
        recoveryPins[i] = [key, r.varint()];
    }

    const releasedCount = r.varint();
    if (releasedCount > r.remaining) throw new BinaryCodecError("releasedRecoveryPins count exceeds buffer");
    const releasedRecoveryPins: string[] = new Array(releasedCount);
    for (let i = 0; i < releasedCount; i += 1) {
        const tag = r.u8();
        if (tag === 1) {
            releasedRecoveryPins[i] = JSON.stringify([actorAt(r.varint()), r.str()]);
        } else if (tag === 0) {
            releasedRecoveryPins[i] = r.str();
        } else {
            throw new BinaryCodecError(`Invalid releasedRecoveryPin key tag: ${tag}`);
        }
    }

    const acceptedCount = r.varint();
    if (acceptedCount > r.remaining) throw new BinaryCodecError("acceptedChanges count exceeds buffer");
    const acceptedChanges: Array<[string, {serverSeq: number; digest: string}]> = new Array(acceptedCount);
    for (let i = 0; i < acceptedCount; i += 1) {
        const tag = r.u8();
        let key: string;
        if (tag === 1) {
            key = JSON.stringify([actorAt(r.varint()), r.varint()]);
        } else if (tag === 0) {
            key = r.str();
        } else {
            throw new BinaryCodecError(`Invalid acceptedChange key tag: ${tag}`);
        }
        acceptedChanges[i] = [key, {serverSeq: r.varint(), digest: r.digest()}];
    }

    const receiptsCount = r.varint();
    if (receiptsCount > r.remaining) throw new BinaryCodecError("conditionalReceipts count exceeds buffer");
    const conditionalReceipts: HubCheckpoint["conditionalReceipts"] = new Array(receiptsCount);
    for (let i = 0; i < receiptsCount; i += 1) {
        conditionalReceipts[i] = {
            base: readConditionalBase(r),
            change: r.change(options),
            serverSeq: r.varint(),
        };
    }

    const sealsCount = r.varint();
    if (sealsCount > r.remaining) throw new BinaryCodecError("conditionalSeals count exceeds buffer");
    const conditionalSeals: ConditionalSeal[] = new Array(sealsCount);
    for (let i = 0; i < sealsCount; i += 1) {
        conditionalSeals[i] = readConditionalSeal(r, options);
    }

    return {
        format: "doc-sync-hub-checkpoint-v1",
        epoch,
        generation,
        serverSeq,
        schemaVersion,
        schema,
        snapshot,
        lastSeq,
        delSeq,
        lastGc,
        reservationEra,
        recoveryPins,
        releasedRecoveryPins,
        acceptedChanges,
        conditionalReceipts,
        conditionalSeals,
    };
}

/**
 * Encode a `DurableHubRecord` WAL entry into a compact `"DSB1"` binary buffer (`Uint8Array`, kind `0x06`).
 * Shrinks single-character typing WAL records to ~24 B and 50k range-delete records from 1.5 MB to < 64 B.
 */
export function encodeBinaryDurableRecord(record: DurableHubRecord): Uint8Array {
    const w = new StorageWriter(128);
    w.header(KIND_HUB_RECORD);
    if ("change" in record) {
        w.u8(record.conditionalBase ? 2 : 1);
        w.change(record.change);
        if (record.conditionalBase) writeConditionalBase(w, record.conditionalBase);
    } else if ("gc" in record) {
        w.u8(3);
        w.varint(record.gc);
    } else if ("recoveryPin" in record) {
        w.u8(4);
        w.str(record.recoveryPin.actor);
        w.str(record.recoveryPin.reservationId);
        if (record.recoveryPin.pin === null) {
            w.u8(0);
        } else {
            w.u8(1);
            w.varint(record.recoveryPin.pin);
        }
    } else if ("schema" in record) {
        w.u8(5);
        w.str(record.schema.from);
        w.str(record.schema.to);
        w.str(JSON.stringify(record.schema.schema));
    } else if ("conditionalSeal" in record) {
        w.u8(6);
        writeConditionalSeal(w, record.conditionalSeal);
    } else {
        throw new BinaryCodecError("Unknown DurableHubRecord variant");
    }
    return w.finish();
}

/** Decode a `"DSB1"` binary `DurableHubRecord` (`kind = 0x06`) back into a validated WAL record. */
export function decodeBinaryDurableRecord(
    input: Uint8Array | ArrayBuffer | ArrayBufferView,
    options: BinaryDecodeOptions = {},
): DurableHubRecord {
    const r = new StorageReader(input, options.maxByteLength);
    r.expectHeader(KIND_HUB_RECORD);
    const tag = r.u8();
    switch (tag) {
        case 1:
            return {change: r.change(options)};
        case 2: {
            const change = r.change(options);
            const conditionalBase = readConditionalBase(r);
            return {change, conditionalBase};
        }
        case 3:
            return {gc: r.varint()};
        case 4: {
            const actor = r.str();
            const reservationId = r.str();
            const hasPin = r.u8();
            const pin = hasPin === 1 ? r.varint() : null;
            return {recoveryPin: {actor, reservationId, pin}};
        }
        case 5: {
            const from = r.str();
            const to = r.str();
            const schema = JSON.parse(r.str()) as Schema;
            return {schema: {from, to, schema}};
        }
        case 6:
            return {conditionalSeal: readConditionalSeal(r, options)};
        default:
            throw new BinaryCodecError(`Unknown binary DurableHubRecord tag: ${tag}`);
    }
}
