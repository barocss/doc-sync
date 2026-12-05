import {parseSplitBoundary} from "./text-storage.ts";
import {compareTicket, keyOf} from "./ticket.ts";
import type {Ticket} from "./ticket.ts";
import type {Op, Doc} from "./doc.ts";

/**
 * 참여자별 되돌리기·다시하기.
 *
 * 되돌리기는 과거로 돌아가는 것이 아니라 "반대 연산을 새로 만들어 보내는 것"이다. 그래서 남의 편집과 섞여도
 * 일반 연산처럼 합쳐진다. 지키는 약속:
 * - 내 편집만 되돌린다. 남이 그 사이 친 글자는 그대로 남는다.
 * - 지운 것을 되돌리면 **내가 한 그 지우기만** 취소한다. 남이 동시에 같은 글자를 지웠으면 그 글자는 계속 죽어 있다.
 * - 서식·블록 종류·속성은 그 사이 남이 다시 바꾸지 않았을 때만 되돌린다. 남의 나중 변경을 덮어쓰지 않는다.
 * - 표·행·열을 넣거나 지운 것도 같은 "살리고 죽이기" 걸음이다. 지운 열을 되돌리면 그 열의 칸 글도 함께 돌아온다.
 * - 이어 친 글자는 한 번에 되돌린다. 되돌린 뒤 커서는 편집 직전 자리로 간다.
 *
 * GC 와의 약속: 되돌리기·다시하기가 취소할 수 있는 내 지우기는 "핀"으로 서버에 알린다. 서버는 핀 이후의 묘비를
 * 압축하지 않는다 — 되살릴 수 있는 묘비를 버리는 일이 없다.
 */

type Step = {
    undo(doc: Doc): Op[];
    redo(doc: Doc): Op[];
    /** 이 걸음이 취소할 수 있는 내 지우기 (없으면 null) */
    pinned(): Ticket | null;
};

/** Provenance record preserved across undo/redo transitions in History v2 snapshots. */
export type ExistenceOrigin =
    | {kind: "insert"; ticket: Ticket}
    | {kind: "delete"; ticket: Ticket}
    | {kind: "legacy-unverified"};

/** 토큰 묶음을 살리고 죽이는 걸음. 마지막으로 내가 한 지우기를 기억해 두었다가 그것만 취소한다 */
class ExistenceStep implements Step {
    private delAt: Ticket | null;
    private readonly ids: Ticket[];
    private readonly origin: ExistenceOrigin;

    constructor(ids: Ticket[], delAt: Ticket | null, origin: ExistenceOrigin = {kind: "legacy-unverified"}) {
        this.ids = ids;
        this.delAt = delAt;
        this.origin = origin;
    }

    /** 넣은 걸음이면 지우고, 지운 걸음이면 되살린다 (다시하기도 같은 뒤집기다) */
    undo(doc: Doc): Op[] {
        return this.delAt ? this.revive(doc) : this.kill(doc);
    }

    redo(doc: Doc): Op[] {
        return this.undo(doc);
    }

    pinned(): Ticket | null {
        return this.delAt;
    }

    private kill(doc: Doc): Op[] {
        const at = doc.clock.next();
        const op: Op = {t: "del", at, ids: this.ids};

        doc.apply(op);
        this.delAt = at;

        return [op];
    }

    private revive(doc: Doc): Op[] {
        const op: Op = {t: "undel", at: doc.clock.next(), cancels: [this.delAt!], ids: this.ids};

        doc.apply(op);
        this.delAt = null;

        return [op];
    }
}

/** A split owns a logical break, while the original tail tokens remain stored. */
class SplitStep implements Step {
    private readonly before: SetState;
    private readonly after: SetState;
    private undone = false;
    private readonly id: Ticket;
    private readonly states: SetStates;
    private readonly slot: string;
    private readonly placement: MoveState;
    constructor(id: Ticket, into: string, after: string, states: SetStates, placement: MoveState) {
        this.placement = placement;
        this.id = id; this.states = states; this.slot = JSON.stringify([keyOf(id), "$join"]);
        this.after = states.initial(this.slot, null);
        this.before = {value: {into, after}, users: 1};
    }
    pinned(): Ticket | null { return null; }
    undo(doc: Doc): Op[] { return this.write(doc, true); }
    redo(doc: Doc): Op[] { return this.write(doc, false); }
    private write(doc: Doc, undo: boolean): Op[] {
        if (this.undone === undo) return [];
        const currentPlacement = doc.placementOf(this.id);
        if (!currentPlacement || compareTicket(currentPlacement.at, this.placement.at) !== 0) return [];
        const current = doc.setTicket(this.id, "$join"), source = undo ? this.after : this.before;
        if (current ? !source.at || compareTicket(current, source.at) !== 0 : !!source.at) return [];
        const target = undo ? this.before : this.after;
        const op: Op = {t: "set", at: doc.clock.next(), ids: [this.id], key: "$join", value: target.value};
        doc.apply(op); this.states.restore(this.slot, target, op.at); this.undone = undo; return [op];
    }
}

type MoveState = {parent: Ticket; after: Ticket | null; at: Ticket};
class MoveStep implements Step {
    private readonly before: MoveState;
    private readonly after: MoveState;
    private undone = false;
    private readonly target: Ticket;
    constructor(target: Ticket, op: Extract<Op, {t: "move"}>, before: MoveState, states: Map<string, MoveState>) {
        this.target = target;
        const cached = states.get(keyOf(target));
        this.before = cached && compareTicket(cached.at, before.at) === 0 ? cached : {...before};
        this.after = {parent: op.parent, after: op.after, at: op.at}; states.set(keyOf(target), this.after);
    }
    pinned(): Ticket | null { return null; }
    undo(doc: Doc): Op[] { return this.write(doc, true); }
    redo(doc: Doc): Op[] { return this.write(doc, false); }
    private write(doc: Doc, undo: boolean): Op[] {
        if (this.undone === undo) return [];
        const current = doc.placementOf(this.target), source = undo ? this.after : this.before;
        if (!current || compareTicket(current.at, source.at) !== 0) return [];
        const location = undo ? this.before : this.after;
        const op: Op = {t: "move", at: doc.clock.next(), target: this.target, parent: location.parent, after: location.after};
        doc.apply(op);
        // Suppressed movement records must still be replicated. Only a winning
        // inverse acquires ownership of the restored state.
        if (compareTicket(doc.placementOf(this.target)!.at, op.at) === 0) { location.at = op.at; this.undone = undo; }
        return [op];
    }
}

type SetState = {readonly value: unknown; at?: Ticket; users: number};

/** 같은 History 안에서 실제로 이어진 속성 상태만 공유한다. 값이나 actor의 일치로 연결하지 않는다. */
class SetStates {
    private readonly current = new Map<string, SetState>();

    initial(slot: string, value: unknown): SetState {
        const state = {value, users: 1}; this.current.set(slot, state); return state;
    }

    capture(slot: string, prior: {value: unknown; at?: Ticket}, op: Extract<Op, {t: "set"}>): {before: SetState; after: SetState} {
        const cached = this.current.get(slot);
        const same = cached && (cached.at ? !!prior.at && compareTicket(cached.at, prior.at) === 0 : !prior.at);
        const before = same ? cached : {value: prior.value ?? null, at: prior.at, users: 0};
        const after = {value: op.value, at: op.at, users: 1};

        before.users += 1;
        this.current.set(slot, after);

        return {before, after};
    }

    restore(slot: string, state: SetState, at: Ticket): void {
        state.at = at;
        this.current.set(slot, state);
    }

    release(slot: string, state: SetState): void {
        state.users -= 1;
        if (state.users === 0 && this.current.get(slot) === state) {
            this.current.delete(slot);
        }
    }

    clear(): void {
        this.current.clear();
    }
}

/** 속성 undo/redo는 현재 쓰기 ID를 검사한다. 자기 History가 복원한 상태의 새 ID는 연결된 이전/다음 걸음도 사용한다. */
class SetStep implements Step {
    private readonly key: string;
    private readonly states: SetStates;
    private readonly targets: Array<{id: Ticket; slot: string; before: SetState; after: SetState; undone: boolean}>;

    constructor(op: Extract<Op, {t: "set"}>, before: Array<{id: Ticket; value: unknown; at?: Ticket}>, states: SetStates) {
        this.key = op.key;
        this.states = states;
        this.targets = before.map(prior => {
            const slot = JSON.stringify([keyOf(prior.id), op.key]);

            return {id: prior.id, slot, ...states.capture(slot, prior, op), undone: false};
        });
    }

    undo(doc: Doc): Op[] {
        return this.set(doc, true);
    }

    redo(doc: Doc): Op[] {
        return this.set(doc, false);
    }

    pinned(): Ticket | null {
        return null;
    }

    release(): void {
        for (const target of this.targets) {
            this.states.release(target.slot, target.before);
            this.states.release(target.slot, target.after);
        }
    }

    private set(doc: Doc, undo: boolean): Op[] {
        const mine = this.targets.filter(t => {
            if (undo ? t.undone : !t.undone) {
                return false;
            }
            const current = doc.setTicket(t.id, this.key);
            const source = undo ? t.after : t.before;

            return !!current && !!source.at && compareTicket(current, source.at) === 0;
        });
        // 같은 값으로 돌아갈 토큰끼리 연산 하나로
        const groups = new Map<string, typeof mine>();

        mine.forEach(t => {
            const k = JSON.stringify((undo ? t.before : t.after).value);

            const group = groups.get(k);

            if (group) {
                group.push(t);
            } else {
                groups.set(k, [t]);
            }
        });

        return [...groups].map(([value, targets]) => {
            const op: Op = {t: "set", at: doc.clock.next(), ids: targets.map(t => t.id), key: this.key, value: JSON.parse(value)};

            doc.apply(op);
            targets.forEach(t => {
                this.states.restore(t.slot, undo ? t.before : t.after, op.at);
                t.undone = undo;
            });

            return op;
        });
    }
}

const idsOf = (op: Op): Ticket[] => {
    if (op.t === "text") {
        // Doc.apply creates one token per UTF-16 code unit, including both halves of a surrogate pair.
        return Array.from({length: op.text.length}, (_, i) => ({lamport: op.id.lamport + i, actor: op.id.actor}));
    }

    return op.t === "node" ? [op.id] : [];
};

type Group = {steps: Step[]; caretBefore: string; caretAfter: string; typing: boolean; at: number};

/** 되돌리기 칸 수. 오래된 칸은 버린다 — 핀이 영원히 GC 를 막지 않도록 */
const DEPTH = 100;

/** 이어 치기로 묶는 시간 */
const TYPING_WINDOW = 1500;

export type RecordOptions = {
    /** 편집 직전·직후 커서 (토큰 키) */
    caretBefore: string;
    caretAfter: string;
    /** 글자 입력이면 true — 바로 앞 입력에 이어 붙일 수 있다 */
    typing?: boolean;
};

export type HistorySnapshotOptions = {
    /** Snapshot format version (default: 1 for legacy compatibility; 2 includes verified ExistenceOrigin provenance). */
    version?: 1 | 2;
};

/** A JSON checkpoint. Restore it only with the matching document and GC protection. */
export type HistorySnapshot = {
    version: 1 | 2;
    undo: unknown[];
    redo: unknown[];
    sets: unknown[];
    moves: unknown[];
    currentSets: unknown[];
    currentMoves: unknown[];
};

type HistoryInternals = {
    undoStack: Group[]; redoStack: Group[]; setStates: SetStates; moveStates: Map<string, MoveState>;
};
const fields = <T>(value: unknown): T => value as T;

// Values in document operations are JSON. Reject lossy conversions, cycles and
// exotic objects instead of silently changing an undo value in a checkpoint.
function jsonCopy(value: unknown): unknown {
    const ancestors = new Set<object>();
    let count = 0;
    const visit = (v: unknown, depth: number): void => {
        if (++count > 1000000 || depth > 100) throw new Error("Invalid history snapshot: JSON limit");
        if (v === null || typeof v === "string" || typeof v === "boolean") return;
        if (typeof v === "number" && Number.isFinite(v)) return;
        if (typeof v !== "object" || v === null || ancestors.has(v)) throw new Error("Invalid history snapshot: JSON value");
        const proto = Object.getPrototypeOf(v);
        if (Array.isArray(v) ? proto !== Array.prototype : proto !== Object.prototype && proto !== null) throw new Error("Invalid history snapshot: JSON object");
        ancestors.add(v);
        for (const key of Reflect.ownKeys(v)) {
            if (typeof key !== "string") throw new Error("Invalid history snapshot: JSON key");
            if (Array.isArray(v) && key === "length") continue;
            const descriptor = Object.getOwnPropertyDescriptor(v, key)!;
            if (!descriptor.enumerable || !("value" in descriptor)) throw new Error("Invalid history snapshot: JSON property");
            visit(descriptor.value, depth + 1);
        }
        if (Array.isArray(v) && (Object.keys(v).length !== v.length || Object.keys(v).some((key, i) => key !== String(i)))) throw new Error("Invalid history snapshot: JSON array");
        ancestors.delete(v);
    };
    visit(value, 0);
    return JSON.parse(JSON.stringify(value));
}

function historySnapshot(history: HistoryInternals, version: 1 | 2 = 1): HistorySnapshot {
    const sets: SetState[] = [], moves: MoveState[] = [];
    const setIds = new Map<SetState, number>(), moveIds = new Map<MoveState, number>();
    const setId = (state: SetState): number => {
        let id = setIds.get(state); if (id === undefined) { id = sets.length; sets.push(state); setIds.set(state, id); } return id;
    };
    const moveId = (state: MoveState): number => {
        let id = moveIds.get(state); if (id === undefined) { id = moves.length; moves.push(state); moveIds.set(state, id); } return id;
    };
    const step = (value: Step): unknown => {
        if (value instanceof ExistenceStep) {
            const x = fields<{ids: Ticket[]; delAt: Ticket | null; origin: ExistenceOrigin}>(value);
            return version === 2
                ? {type: "existence", ids: x.ids, delAt: x.delAt, origin: x.origin}
                : {type: "existence", ids: x.ids, delAt: x.delAt};
        }
        if (value instanceof SplitStep) {
            const x = fields<{id: Ticket; slot: string; before: SetState; after: SetState; placement: MoveState; undone: boolean}>(value);
            return {type: "split", id: x.id, slot: x.slot, before: setId(x.before), after: setId(x.after), placement: moveId(x.placement), undone: x.undone};
        }
        if (value instanceof MoveStep) {
            const x = fields<{target: Ticket; before: MoveState; after: MoveState; undone: boolean}>(value);
            return {type: "move", target: x.target, before: moveId(x.before), after: moveId(x.after), undone: x.undone};
        }
        if (value instanceof SetStep) {
            const x = fields<{key: string; targets: Array<{id: Ticket; slot: string; before: SetState; after: SetState; undone: boolean}>}>(value);
            return {type: "set", key: x.key, targets: x.targets.map(t => ({id: t.id, slot: t.slot, before: setId(t.before), after: setId(t.after), undone: t.undone}))};
        }
        throw new Error("Unknown history step");
    };
    const group = (g: Group): unknown => ({...g, steps: g.steps.map(step)});
    const undo = history.undoStack.map(group), redo = history.redoStack.map(group);
    const currentSets = [...fields<{current: Map<string, SetState>}>(history.setStates).current].map(([key, state]) => [key, setId(state)]);
    const currentMoves = [...history.moveStates].map(([key, state]) => [key, moveId(state)]);
    // Omit optional tickets instead of writing undefined, which JSON would drop.
    const snapshot = {version, undo, redo, sets: sets.map(s => s.at ? {value: s.value, at: s.at, users: s.users} : {value: s.value, users: s.users}), moves, currentSets, currentMoves};
    return jsonCopy(snapshot) as HistorySnapshot;
}

function invalidHistorySnapshot(): never {
    throw new Error("Invalid history snapshot");
}

function restoreHistoryStep<T>(prototype: object, props: object): T {
    return Object.assign(Object.create(prototype), props) as T;
}

function historyObject(value: unknown): Record<string, unknown> {
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : invalidHistorySnapshot();
}
function historyArray(value: unknown): unknown[] {
    return Array.isArray(value) ? value : invalidHistorySnapshot();
}
function historyString(value: unknown): string {
    return typeof value === "string" ? value : invalidHistorySnapshot();
}
function historyBoolean(value: unknown): boolean {
    return typeof value === "boolean" ? value : invalidHistorySnapshot();
}
function historyTicket(value: unknown): Ticket {
    const ticket = historyObject(value);
    if (!Number.isSafeInteger(ticket.lamport) || (ticket.lamport as number) < 0 || typeof ticket.actor !== "string" || !ticket.actor) invalidHistorySnapshot();
    return {lamport: ticket.lamport as number, actor: ticket.actor as string};
}
function historyMaybeTicket(value: unknown): Ticket | null {
    return value === null ? null : historyTicket(value);
}
function historyReference<T>(table: T[], id: unknown): T {
    return Number.isSafeInteger(id) && (id as number) >= 0 && (id as number) < table.length ? table[id as number] : invalidHistorySnapshot();
}

function parseExistenceOrigin(rawOrigin: unknown, ids: Ticket[], delAt: Ticket | null, stack: "undo" | "redo"): ExistenceOrigin {
    const origin = historyObject(rawOrigin);
    if (origin.kind === "legacy-unverified") {
        if (Object.keys(origin).length !== 1) invalidHistorySnapshot();
        return {kind: "legacy-unverified"};
    }
    if ((origin.kind !== "insert" && origin.kind !== "delete") ||
        Object.keys(origin).some(key => key !== "kind" && key !== "ticket")) invalidHistorySnapshot();
    const at = historyTicket(origin.ticket);
    const deleted = origin.kind === "insert" ? stack === "redo" : stack === "undo";
    if ((delAt !== null) !== deleted || (delAt && delAt.actor !== at.actor)) invalidHistorySnapshot();
    if (origin.kind === "insert") {
        if (!ids.length || ids.some((id, i) => id.actor !== at.actor ||
            !Number.isSafeInteger(at.lamport + i) || id.lamport !== at.lamport + i)) invalidHistorySnapshot();
    }
    if (origin.kind === "delete" && ids.some(id => id.lamport >= at.lamport)) invalidHistorySnapshot();
    if (delAt && (delAt.lamport < at.lamport || ids.some(id => id.lamport >= delAt.lamport))) invalidHistorySnapshot();
    return origin.kind === "insert" ? {kind: "insert", ticket: at} : {kind: "delete", ticket: at};
}

function restoreHistory(input: unknown): History {
    const x = jsonCopy(input) as Record<string, unknown>;
    if (!x || (x.version !== 1 && x.version !== 2)) invalidHistorySnapshot();
    const version = x.version;
    const sets: SetState[] = historyArray(x.sets).map(v => { const s = historyObject(v); if (!("value" in s) || !Number.isSafeInteger(s.users) || (s.users as number) < 1) invalidHistorySnapshot(); return {value: s.value, users: s.users as number, ...(s.at === undefined ? {} : {at: historyTicket(s.at)})}; });
    const moves: MoveState[] = historyArray(x.moves).map(v => { const m = historyObject(v); return {parent: historyTicket(m.parent), after: historyMaybeTicket(m.after), at: historyTicket(m.at)}; });
    const result = new History(), h = fields<HistoryInternals>(result);
    const currentSets = fields<{current: Map<string, SetState>}>(h.setStates).current;
    for (const entry of historyArray(x.currentSets)) { const pair = historyArray(entry); if (pair.length !== 2 || currentSets.has(historyString(pair[0]))) invalidHistorySnapshot(); currentSets.set(historyString(pair[0]), historyReference(sets, pair[1])); }
    for (const entry of historyArray(x.currentMoves)) { const pair = historyArray(entry); if (pair.length !== 2 || h.moveStates.has(historyString(pair[0]))) invalidHistorySnapshot(); h.moveStates.set(historyString(pair[0]), historyReference(moves, pair[1])); }
    const step = (stack: "undo" | "redo") => (v: unknown): Step => {
        const s = historyObject(v);
        if (s.type === "existence") {
            const ids = historyArray(s.ids).map(historyTicket);
            const delAt = historyMaybeTicket(s.delAt);
            const origin: ExistenceOrigin = version === 2
                ? parseExistenceOrigin(s.origin, ids, delAt, stack)
                : {kind: "legacy-unverified"};
            return new ExistenceStep(ids, delAt, origin);
        }
        if (s.type === "split") { const id = historyTicket(s.id), slot = historyString(s.slot); if (slot !== JSON.stringify([keyOf(id), "$join"])) invalidHistorySnapshot(); return restoreHistoryStep<SplitStep>(SplitStep.prototype, {id, slot, before: historyReference(sets, s.before), after: historyReference(sets, s.after), placement: historyReference(moves, s.placement), undone: historyBoolean(s.undone), states: h.setStates}); }
        if (s.type === "move") return restoreHistoryStep<MoveStep>(MoveStep.prototype, {target: historyTicket(s.target), before: historyReference(moves, s.before), after: historyReference(moves, s.after), undone: historyBoolean(s.undone)});
        if (s.type === "set") {
            const key = historyString(s.key), targets = historyArray(s.targets).map(v => { const t = historyObject(v), id = historyTicket(t.id), slot = historyString(t.slot); if (slot !== JSON.stringify([keyOf(id), key])) invalidHistorySnapshot(); return {id, slot, before: historyReference(sets, t.before), after: historyReference(sets, t.after), undone: historyBoolean(t.undone)}; });
            return restoreHistoryStep<SetStep>(SetStep.prototype, {key, targets, states: h.setStates});
        }
        return invalidHistorySnapshot();
    };
    const group = (stack: "undo" | "redo") => (v: unknown): Group => { const g = historyObject(v); if (typeof g.at !== "number" || !Number.isFinite(g.at)) invalidHistorySnapshot(); const steps = historyArray(g.steps).map(step(stack)); if (!steps.length) invalidHistorySnapshot(); return {steps, caretBefore: historyString(g.caretBefore), caretAfter: historyString(g.caretAfter), typing: historyBoolean(g.typing), at: g.at as number}; };
    const undo = historyArray(x.undo), redo = historyArray(x.redo); if (undo.length + redo.length > DEPTH) invalidHistorySnapshot();
    h.undoStack.push(...undo.map(group("undo"))); h.redoStack.push(...redo.map(group("redo")));
    return result;
}

/** Read-only format inspection. This is not a checkpoint installation capability. */
export type HistorySnapshotInspection = {
    version: 1 | 2;
    scope: "format-only";
    legacyPolicy: "compatibility" | "strict";
    legacyExistenceSteps: number;
    originExistenceSteps: number;
    /** Policy recommendation only; this inspector does not enforce live actions. */
    legacyActionsBlocked: boolean;
};

/**
 * Inspect v1 or the proposed v2 origin format without installing or migrating it.
 * Actor/document/GC coupling and durable migration are deliberately not provided.
 * Existing History.fromSnapshot and writers remain v1-only.
 */
export function inspectHistorySnapshot(input: unknown, options: {legacyPolicy: "compatibility" | "strict"}): HistorySnapshotInspection {
    if (!options || (options.legacyPolicy !== "compatibility" && options.legacyPolicy !== "strict")) {
        throw new Error("Explicit history legacy policy required");
    }
    const x = historyObject(jsonCopy(input));
    if (x.version !== 1 && x.version !== 2) invalidHistorySnapshot();
    const version = x.version;
    // Reuse the established shared-table/group shape checks on a detached copy.
    // This temporary projection is never returned, installed or written to storage.
    restoreHistory({...x, version: 1});
    let legacyExistenceSteps = 0, originExistenceSteps = 0;
    for (const stack of ["undo", "redo"] as const) for (const value of historyArray(x[stack])) {
        for (const entry of historyArray(historyObject(value).steps)) {
            const step = historyObject(entry);
            if (step.type !== "existence") continue;
            // Extra v1 fields cannot establish provenance, even when they look like v2.
            if (version === 1) { legacyExistenceSteps++; continue; }
            const origin = historyObject(step.origin);
            if (origin.kind === "legacy-unverified") {
                if (Object.keys(origin).length !== 1) invalidHistorySnapshot();
                legacyExistenceSteps++; continue;
            }
            if ((origin.kind !== "insert" && origin.kind !== "delete") ||
                Object.keys(origin).some(key => key !== "kind" && key !== "ticket")) invalidHistorySnapshot();
            const at = historyTicket(origin.ticket), ids = historyArray(step.ids).map(historyTicket);
            const delAt = historyMaybeTicket(step.delAt);
            const deleted = origin.kind === "insert" ? stack === "redo" : stack === "undo";
            if ((delAt !== null) !== deleted || (delAt && delAt.actor !== at.actor)) invalidHistorySnapshot();
            if (origin.kind === "insert") {
                if (!ids.length || ids.some((id, i) => id.actor !== at.actor ||
                    !Number.isSafeInteger(at.lamport + i) || id.lamport !== at.lamport + i)) invalidHistorySnapshot();
            }
            if (origin.kind === "delete" && ids.some(id => id.lamport >= at.lamport)) invalidHistorySnapshot();
            if (delAt && (delAt.lamport < at.lamport || ids.some(id => id.lamport >= delAt.lamport))) invalidHistorySnapshot();
            originExistenceSteps++;
        }
    }
    return {version, scope: "format-only", legacyPolicy: options.legacyPolicy,
        legacyExistenceSteps, originExistenceSteps,
        legacyActionsBlocked: options.legacyPolicy === "strict" && legacyExistenceSteps > 0};
}

export class History {
    private readonly undoStack: Group[] = [];
    private readonly redoStack: Group[] = [];
    private readonly setStates = new SetStates();
    private readonly moveStates = new Map<string, MoveState>();

    /** Export this history with its shared ownership state (defaults to v1; pass `{version: 2}` for verified origin provenance). */
    snapshot(options?: HistorySnapshotOptions): HistorySnapshot { return historySnapshot(fields<HistoryInternals>(this), options?.version ?? 1); }

    /** Validate and restore a detached history. The caller must verify its checkpoint and GC pin. */
    static fromSnapshot(snapshot: unknown): History { return restoreHistory(snapshot); }

    private release(group: Group): void {
        group.steps.forEach(step => step instanceof SetStep && step.release());
    }

    /** 방금 한 내 편집을 쌓는다. 바로 앞 칸이 이어 치기였고 커서가 그 끝에 있으면 그 칸에 붙인다 */
    record(ops: Op[], doc: Doc, options: RecordOptions): void {
        const steps: Step[] = [];

        for (const op of ops) {
            if (op.t === "text" || op.t === "node") {
                if (op.t === "node" && op.boundary?.startsWith("virtual:")) continue;
                const split = op.t === "node" && parseSplitBoundary(op.boundary ?? "");
                if (split) {
                    const movement = ops.find((candidate): candidate is Extract<Op, {t: "move"}> => candidate.t === "move" && keyOf(candidate.target) === keyOf(op.id));
                    const placement = movement ? {parent: movement.parent, after: movement.after, at: movement.at} : doc.placementOf(op.id)!;
                    this.moveStates.set(keyOf(op.id), placement);
                    steps.push(new SplitStep(op.id, split.into, split.after, this.setStates, placement)); continue;
                }
                const ids = idsOf(op);
                steps.push(new ExistenceStep(ids, null, ids.length > 0 ? {kind: "insert", ticket: ids[0]} : {kind: "legacy-unverified"}));
            } else if (op.t === "del") {
                steps.push(new ExistenceStep(op.ids, op.at, {kind: "delete", ticket: op.at}));
            } else if (op.t === "move") {
                const prior = doc.priorPlacementOf(op);
                const birth = ops.find((candidate): candidate is Extract<Op, {t: "node"}> => candidate.t === "node" && keyOf(candidate.id) === keyOf(op.target));
                const retainedBirth = birth && (doc.schema?.domain === "graphic" || parseSplitBoundary(birth.boundary ?? ""));
                // The first graphic placement is part of the object's birth.
                // Existence undo/redo retains its rank among concurrent siblings.
                const firstBirthMove = retainedBirth && ops.find(candidate => candidate.t === "move" && keyOf(candidate.target) === keyOf(op.target));
                if (prior && firstBirthMove !== op) steps.push(new MoveStep(op.target, op, prior, this.moveStates));
            } else if (op.t === "set") {
                steps.push(new SetStep(op, doc.priorOf(op), this.setStates));
            }
        }

        if (!steps.length) {
            return;
        }

        const now = Date.now();
        const last = this.undoStack.at(-1);

        if (
            options.typing &&
            last?.typing &&
            last.caretAfter === options.caretBefore &&
            now - last.at < TYPING_WINDOW
        ) {
            last.steps.push(...steps);
            last.caretAfter = options.caretAfter;
            last.at = now;
        } else {
            this.undoStack.push({
                steps,
                caretBefore: options.caretBefore,
                caretAfter: options.caretAfter,
                typing: !!options.typing,
                at: now,
            });
            this.undoStack.length > DEPTH && this.release(this.undoStack.shift()!);
        }

        this.redoStack.forEach(group => this.release(group));
        this.redoStack.length = 0;
    }

    /** 기록을 비운다 (예: 저장할 때). 핀이 풀려 GC 가 내 지난 지우기도 압축할 수 있게 된다 */
    clear(): void {
        this.undoStack.length = 0;
        this.redoStack.length = 0;
        this.setStates.clear();
        this.moveStates.clear();
    }

    get canUndo(): boolean {
        return this.undoStack.length > 0;
    }

    get canRedo(): boolean {
        return this.redoStack.length > 0;
    }

    /** @returns 보낼 연산과, 되돌린 뒤 커서를 둘 토큰 키 */
    undo(doc: Doc): {ops: Op[]; caret: string | null} {
        const group = this.undoStack.pop();

        if (!group) {
            return {ops: [], caret: null};
        }

        this.redoStack.push(group);

        return {ops: [...group.steps].reverse().flatMap(s => s.undo(doc)), caret: group.caretBefore};
    }

    redo(doc: Doc): {ops: Op[]; caret: string | null} {
        const group = this.redoStack.pop();

        if (!group) {
            return {ops: [], caret: null};
        }

        this.undoStack.push(group);

        return {ops: group.steps.flatMap(s => s.redo(doc)), caret: group.caretAfter};
    }

    /**
     * 되돌리기·다시하기가 취소할 수 있는 내 지우기 가운데 가장 이른 서버 번호. GC 는 이보다 앞에서만 한다.
     * 아직 서버에 안 들어간 지우기는 셀 필요가 없다 — 그 지우기는 어차피 GC 대상이 아니다.
     */
    pin(seqOf: (delKey: string) => number | undefined): number | null {
        let min: number | null = null;

        for (const group of [...this.undoStack, ...this.redoStack]) {
            for (const step of group.steps) {
                const at = step.pinned();
                const seq = at && seqOf(keyOf(at));

                if (seq !== undefined && seq !== null && (min === null || seq < min)) {
                    min = seq;
                }
            }
        }

        return min;
    }
}
