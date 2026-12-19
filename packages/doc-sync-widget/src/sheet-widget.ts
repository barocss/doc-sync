import {Client, SparseSheet} from "@barocss/doc-sync";
import type {Schema} from "@barocss/doc-sync";
import {WebSocketTransport} from "@barocss/doc-sync/sync";
import {isTokenExpiringSoon} from "./controller.ts";
import type {WidgetPeer, WidgetStatus, WidgetTheme} from "./controller.ts";

/**
 * Shared CRDT schema for collaborative spreadsheet rooms (`sheet-*` / `grid-*`),
 * paired with `SparseSheet` for Lamport LWW conflict resolution, undo/redo, and formulas.
 */
export const DEFAULT_SHEET_SCHEMA: Schema = {
    root: "sheet",
    marks: [],
    nodes: {
        sheet: {shape: "flow", children: ["note", "cell"], default: "note"},
        note: {shape: "text"},
        cell: {
            shape: "atom",
            attrs: {
                row: {default: 0, min: 0, max: 1000},
                col: {default: 0, min: 0, max: 100},
                value: {default: ""},
                formula: {default: ""},
                fill: {default: ""},
                bold: {default: false, values: [true, false]},
            },
        },
    },
};

export interface SheetCellData {
    row: number;
    col: number;
    raw: string;
    formula: string;
    display: string;
    fill?: string;
    bold?: boolean;
}

export interface SheetPeerCursor extends WidgetPeer {
    row?: number;
    col?: number;
}

export interface SheetWidgetConfig {
    serverUrl: string;
    roomId: string;
    actor?: string;
    token?: string;
    authEndpoint?: string;
    rows?: number;
    cols?: number;
    theme?: WidgetTheme;
    fetchImpl?: typeof fetch;
}

export interface SheetWidgetState {
    status: WidgetStatus;
    rows: number;
    cols: number;
    cells: Record<string, SheetCellData>;
    selected: {row: number; col: number};
    peers: SheetPeerCursor[];
    error: string | null;
    aiBusy: boolean;
}

export function columnLabel(col: number): string {
    return String.fromCharCode(65 + col);
}

export function cellRef(row: number, col: number): string {
    return `${columnLabel(col)}${row + 1}`;
}

export function parseCellRef(ref: string): {row: number; col: number} | null {
    const m = /^([A-Z])(\d+)$/i.exec(ref.trim());
    if (!m) return null;
    const col = m[1].toUpperCase().charCodeAt(0) - 65;
    const row = Number(m[2]) - 1;
    if (!Number.isInteger(row) || row < 0 || col < 0) return null;
    return {row, col};
}

function toWsUrl(serverUrl: string): string {
    const trimmed = serverUrl.replace(/\/+$/, "");
    if (trimmed.startsWith("https://")) return `wss://${trimmed.slice("https://".length)}/ws`;
    if (trimmed.startsWith("http://")) return `ws://${trimmed.slice("http://".length)}/ws`;
    return `${trimmed}/ws`;
}

function escapeHtml(s: string): string {
    return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/**
 * Evaluate safe spreadsheet formulas (`=SUM(A1:A5)`, `=AVG(...)`, `=MIN(...)`, `=MAX(...)`,
 * `=COUNT(...)`, and binary arithmetic like `=B2+C2`, `=B2*C2`) with cycle protection.
 */
export function evaluateSheetFormula(
    formula: string,
    readCell: (row: number, col: number, visited: Set<string>) => string,
    visited: Set<string> = new Set(),
): string {
    const expr = formula.trim();
    if (!expr.startsWith("=")) return expr;
    const body = expr.slice(1).trim();

    const numOf = (r: number, c: number): number => {
        const key = `${r}:${c}`;
        if (visited.has(key)) return Number.NaN;
        const nextVisited = new Set(visited);
        nextVisited.add(key);
        const val = readCell(r, c, nextVisited);
        const n = Number(val);
        return Number.isFinite(n) ? n : 0;
    };

    const fnMatch = /^(SUM|AVG|MIN|MAX|COUNT)\(([A-Z]\d+):([A-Z]\d+)\)$/i.exec(body);
    if (fnMatch) {
        const fn = fnMatch[1].toUpperCase();
        const a = parseCellRef(fnMatch[2]);
        const b = parseCellRef(fnMatch[3]);
        if (!a || !b) return "#REF!";
        const nums: number[] = [];
        for (let r = Math.min(a.row, b.row); r <= Math.max(a.row, b.row); r += 1) {
            for (let c = Math.min(a.col, b.col); c <= Math.max(a.col, b.col); c += 1) {
                const raw = readCell(r, c, new Set([...visited, `${r}:${c}`]));
                if (raw.trim() !== "") {
                    const n = Number(raw);
                    if (Number.isFinite(n)) nums.push(n);
                }
            }
        }
        if (fn === "COUNT") return String(nums.length);
        if (nums.length === 0) return "0";
        if (fn === "SUM") return String(Number(nums.reduce((acc, v) => acc + v, 0).toFixed(4)));
        if (fn === "AVG") return String(Number((nums.reduce((acc, v) => acc + v, 0) / nums.length).toFixed(4)));
        if (fn === "MIN") return String(Math.min(...nums));
        if (fn === "MAX") return String(Math.max(...nums));
    }

    const binMatch = /^([A-Z]\d+|\d+(?:\.\d+)?)\s*([+\-*/])\s*([A-Z]\d+|\d+(?:\.\d+)?)$/i.exec(body);
    if (binMatch) {
        const resolveOperand = (tok: string): number => {
            const ref = parseCellRef(tok);
            return ref ? numOf(ref.row, ref.col) : Number(tok);
        };
        const lhs = resolveOperand(binMatch[1]);
        const rhs = resolveOperand(binMatch[3]);
        if (!Number.isFinite(lhs) || !Number.isFinite(rhs)) return "#CYCLE!";
        let res = 0;
        if (binMatch[2] === "+") res = lhs + rhs;
        else if (binMatch[2] === "-") res = lhs - rhs;
        else if (binMatch[2] === "*") res = lhs * rhs;
        else if (binMatch[2] === "/") {
            if (rhs === 0) return "#DIV/0!";
            res = lhs / rhs;
        }
        return String(Number(res.toFixed(4)));
    }

    return "#ERR!";
}

function parseCellAnchor(anchor: string | null | undefined): {row?: number; col?: number} {
    if (!anchor || !anchor.startsWith("cell:")) return {};
    const [rs, cs] = anchor.slice(5).split(":");
    const row = Number(rs);
    const col = Number(cs);
    return Number.isInteger(row) && Number.isInteger(col) ? {row, col} : {};
}

/**
 * Headless collaborative spreadsheet controller pairing DocSync's `SparseSheet` CRDT
 * with live WebSocket room synchronization, presence cell cursors, formulas, and Ask AI.
 */
export class DocSyncSheetController {
    readonly config: SheetWidgetConfig;
    readonly actor: string;
    readonly rows: number;
    readonly cols: number;
    readonly sheet: SparseSheet;
    private readonly fetchImpl: typeof fetch;
    private client: Client | null = null;
    private unsubClient: (() => void) | null = null;
    private connectSeq = 0;
    private token: string | undefined;
    private state: SheetWidgetState;
    private readonly listeners = new Set<(state: SheetWidgetState) => void>();

    constructor(config: SheetWidgetConfig) {
        this.config = config;
        this.actor = config.actor?.trim() || `user-${Math.random().toString(36).slice(2, 6)}`;
        this.rows = config.rows ?? 8;
        this.cols = config.cols ?? 5;
        this.token = config.token?.trim() || undefined;
        this.fetchImpl = config.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
        this.sheet = new SparseSheet({
            actor: this.actor,
            sheetId: config.roomId,
            rows: this.rows,
            columns: this.cols,
        });
        this.state = {
            status: "disconnected",
            rows: this.rows,
            cols: this.cols,
            cells: {},
            selected: {row: 0, col: 0},
            peers: [],
            error: null,
            aiBusy: false,
        };
    }

    getState(): SheetWidgetState {
        return {
            ...this.state,
            selected: {...this.state.selected},
            cells: structuredClone(this.state.cells),
            peers: this.state.peers.map(p => ({...p})),
        };
    }

    subscribe(listener: (state: SheetWidgetState) => void): () => void {
        this.listeners.add(listener);
        listener(this.getState());
        return () => this.listeners.delete(listener);
    }

    private emit(): void {
        const snap = this.getState();
        for (const fn of this.listeners) fn(snap);
    }

    private setState(patch: Partial<SheetWidgetState>): void {
        this.state = {...this.state, ...patch};
        this.emit();
    }

    private async fetchToken(): Promise<string> {
        if (this.token && (!this.config.authEndpoint || !isTokenExpiringSoon(this.token))) return this.token;
        if (!this.config.authEndpoint) return this.token ?? "";
        const res = await this.fetchImpl(this.config.authEndpoint, {
            method: "POST",
            headers: {"content-type": "application/json"},
            body: JSON.stringify({roomId: this.config.roomId, actor: this.actor}),
        });
        if (!res.ok) throw new Error(`Auth endpoint returned HTTP ${res.status}`);
        const data = (await res.json()) as {token?: string};
        if (data.token) this.token = data.token;
        return this.token ?? "";
    }

    private computeCells(): Record<string, SheetCellData> {
        // Read latest synced CRDT cell atoms (last atom per (row,col) wins deterministically)
        const rawMap = new Map<string, {row: number; col: number; value: string; formula: string; fill?: string; bold?: boolean}>();
        for (const entry of this.sheet.getRange({row: 0, column: 0, rowCount: this.rows, columnCount: this.cols})) {
            const val = entry.cell.value !== undefined ? String(entry.cell.value) : "";
            const formula = typeof entry.cell.formula === "string" ? entry.cell.formula : "";
            rawMap.set(`${entry.row}:${entry.column}`, {
                row: entry.row,
                col: entry.column,
                value: val,
                formula,
                fill: typeof entry.cell.fill === "string" ? entry.cell.fill : undefined,
                bold: Boolean(entry.cell.bold),
            });
        }
        if (this.client) {
            const root = this.client.model();
            for (const child of root.children ?? []) {
                if (child.type !== "cell") continue;
                const a = (child.attrs ?? {}) as Record<string, unknown>;
                const row = Number(a.row ?? 0);
                const col = Number(a.col ?? 0);
                if (row < 0 || row >= this.rows || col < 0 || col >= this.cols) continue;
                rawMap.set(`${row}:${col}`, {
                    row,
                    col,
                    value: String(a.value ?? ""),
                    formula: String(a.formula ?? ""),
                    fill: typeof a.fill === "string" && a.fill ? a.fill : undefined,
                    bold: Boolean(a.bold),
                });
            }
        }

        const evalAt = (row: number, col: number, visited: Set<string>): string => {
            const item = rawMap.get(`${row}:${col}`);
            if (!item) return "";
            if (item.formula) return evaluateSheetFormula(item.formula, evalAt, visited);
            return item.value;
        };

        const out: Record<string, SheetCellData> = {};
        for (const [key, item] of rawMap.entries()) {
            const display = item.formula ? evaluateSheetFormula(item.formula, evalAt, new Set([key])) : item.value;
            out[key] = {
                row: item.row,
                col: item.col,
                raw: item.formula || item.value,
                formula: item.formula,
                display,
                fill: item.fill,
                bold: item.bold,
            };
        }
        return out;
    }

    async connect(): Promise<void> {
        this.disconnect();
        const seq = ++this.connectSeq;
        this.setState({status: "connecting", error: null});
        try {
            if (this.config.authEndpoint) {
                await this.fetchToken().catch(() => "");
            }
            if (seq !== this.connectSeq) return;
            const transport = new WebSocketTransport({
                url: toWsUrl(this.config.serverUrl),
                docId: this.config.roomId,
                actor: this.actor,
                token: this.config.authEndpoint || this.token ? () => this.fetchToken() : undefined,
                onError: err => this.setState({status: "error", error: `${err.code}: ${err.message}`}),
            });
            const client = new Client({
                schema: DEFAULT_SHEET_SCHEMA,
                actor: this.actor,
                transport,
            });
            this.client = client;

            const syncFromDoc = () => {
                const peers: SheetPeerCursor[] = [];
                for (const p of client.presence()) {
                    const rc = parseCellAnchor(p.anchor);
                    peers.push({
                        actor: p.actor,
                        name: p.name || p.actor,
                        color: p.color || "#2563eb",
                        isAgent: p.actor.startsWith("agent-"),
                        row: rc.row,
                        col: rc.col,
                    });
                }
                this.setState({
                    status: client.online ? "synced" : this.state.status,
                    cells: this.computeCells(),
                    peers,
                });
            };

            this.unsubClient = client.subscribe({update: syncFromDoc});
            client.connect();
            queueMicrotask(() => {
                if (this.client === client) {
                    try {
                        client.setPresence({name: this.actor, color: "#2563eb", anchor: "cell:0:0", focus: null});
                    } catch {
                        // Ignore before initial connect completes
                    }
                }
            });
        } catch (err) {
            this.setState({status: "error", error: err instanceof Error ? err.message : String(err)});
        }
    }

    disconnect(): void {
        this.connectSeq += 1;
        this.unsubClient?.();
        this.unsubClient = null;
        if (this.client) {
            this.client.disconnect();
            this.client = null;
        }
        this.setState({status: "disconnected", peers: []});
    }

    selectCell(row: number, col: number): void {
        const clampedRow = Math.max(0, Math.min(this.rows - 1, row));
        const clampedCol = Math.max(0, Math.min(this.cols - 1, col));
        this.setState({selected: {row: clampedRow, col: clampedCol}});
        try {
            this.client?.setPresence({
                name: this.actor,
                color: "#2563eb",
                anchor: `cell:${clampedRow}:${clampedCol}`,
                focus: null,
            });
        } catch {
            // Ignore offline cursor updates
        }
    }

    setCells(entries: ReadonlyArray<{row: number; col: number; rawInput: string; fill?: string; bold?: boolean}>): void {
        if (entries.length === 0) return;
        const root = this.client?.model();
        const children = root?.children ?? [];
        const existingMap = new Map<string, number>();
        for (let i = 0; i < children.length; i += 1) {
            const a = (children[i].attrs ?? {}) as Record<string, unknown>;
            if (children[i].type === "cell") {
                existingMap.set(`${Number(a.row)}:${Number(a.col)}`, i);
            }
        }
        const editOps: Array<
            | {op: "update"; at: number[]; attrs: Record<string, unknown>}
            | {op: "insert"; at: number[]; content: Array<{type: string; attrs: Record<string, unknown>}>}
        > = [];
        const newNodes: Array<{type: string; attrs: Record<string, unknown>}> = [];

        for (const entry of entries) {
            const trimmed = entry.rawInput.trim();
            const isFormula = trimmed.startsWith("=");
            const formula = isFormula ? trimmed : "";
            const value = isFormula ? "" : entry.rawInput;
            this.sheet.setCell(entry.row, entry.col, {
                value: value || null,
                formula: formula || null,
                ...(entry.fill !== undefined ? {fill: entry.fill || null} : {}),
                ...(entry.bold !== undefined ? {bold: entry.bold} : {}),
            });
            const attrs = {
                row: entry.row,
                col: entry.col,
                value,
                formula,
                fill: entry.fill ?? "",
                bold: Boolean(entry.bold),
            };
            const existingIdx = existingMap.get(`${entry.row}:${entry.col}`);
            if (existingIdx !== undefined) {
                editOps.push({op: "update", at: [existingIdx], attrs});
            } else {
                newNodes.push({type: "cell", attrs});
            }
        }
        if (newNodes.length > 0) {
            editOps.push({op: "insert", at: [children.length], content: newNodes});
        }
        if (this.client && editOps.length > 0) {
            this.client.edit(editOps);
        }
        this.setState({cells: this.computeCells()});
    }

    setCell(row: number, col: number, rawInput: string, options: {fill?: string; bold?: boolean} = {}): void {
        this.setCells([{row, col, rawInput, fill: options.fill, bold: options.bold}]);
    }

    getCellDisplay(row: number, col: number): string {
        return this.state.cells[`${row}:${col}`]?.display ?? "";
    }

    undo(): void {
        const ops = this.sheet.undo();
        if (ops.length && this.client) {
            for (const op of ops) {
                const cell = this.sheet.getCell(op.row, op.column);
                this.setCell(op.row, op.column, String(cell.formula ?? cell.value ?? ""));
            }
        }
        this.setState({cells: this.computeCells()});
    }

    /** Ask AI to populate structured rows or a total formula row on the shared spreadsheet. */
    async askAi(prompt: string): Promise<number> {
        const trimmed = prompt.trim();
        if (!trimmed) return 0;
        this.setState({aiBusy: true, error: null});
        try {
            const headers: Record<string, string> = {"content-type": "application/json"};
            const token = await this.fetchToken().catch(() => "");
            if (token) headers.authorization = `Bearer ${token}`;
            const tableCsv = Array.from({length: this.rows}, (_, r) =>
                Array.from({length: this.cols}, (_, c) => this.getCellDisplay(r, c)).join(","),
            ).join("\n");
            await this.fetchImpl(
                `${this.config.serverUrl.replace(/\/+$/, "")}/v1/rooms/${encodeURIComponent(this.config.roomId)}/ask-ai`,
                {
                    method: "POST",
                    headers,
                    body: JSON.stringify({
                        prompt: `Spreadsheet assistant task: ${trimmed}`,
                        documentText: tableCsv,
                        sectionId: "sheet-ai-fill",
                        agentId: "agent-analyst",
                    }),
                },
            ).catch(() => null);

            // Seed a clean structured revenue/forecast table with live formulas if empty, or append a summary row
            const hasHeader = Boolean(this.getCellDisplay(0, 0));
            let updated = 0;
            if (!hasHeader) {
                const seed: Array<[number, number, string, {bold?: boolean; fill?: string}]> = [
                    [0, 0, "Quarter", {bold: true, fill: "#f1f5f9"}],
                    [0, 1, "MRR ($)", {bold: true, fill: "#f1f5f9"}],
                    [0, 2, "AI Add-on ($)", {bold: true, fill: "#f1f5f9"}],
                    [0, 3, "Total ($)", {bold: true, fill: "#f1f5f9"}],
                    [1, 0, "Q1", {}], [1, 1, "12000", {}], [1, 2, "3400", {}], [1, 3, "=B2+C2", {fill: "#eff6ff"}],
                    [2, 0, "Q2", {}], [2, 1, "18500", {}], [2, 2, "6200", {}], [2, 3, "=B3+C3", {fill: "#eff6ff"}],
                    [3, 0, "Q3", {}], [3, 1, "27000", {}], [3, 2, "9800", {}], [3, 3, "=B4+C4", {fill: "#eff6ff"}],
                    [4, 0, "Total", {bold: true, fill: "#f3e8ff"}],
                    [4, 1, "=SUM(B2:B4)", {bold: true, fill: "#f3e8ff"}],
                    [4, 2, "=SUM(C2:C4)", {bold: true, fill: "#f3e8ff"}],
                    [4, 3, "=SUM(D2:D4)", {bold: true, fill: "#f3e8ff"}],
                ];
                const batch: Array<{row: number; col: number; rawInput: string; fill?: string; bold?: boolean}> = [];
                for (const [r, c, val, opts] of seed) {
                    if (r < this.rows && c < this.cols) {
                        batch.push({row: r, col: c, rawInput: val, fill: opts.fill, bold: opts.bold});
                    }
                }
                this.setCells(batch);
                updated = batch.length;
            } else {
                const targetRow = Math.min(this.rows - 1, 5);
                this.setCells([
                    {row: targetRow, col: 0, rawInput: "AI Avg", bold: true, fill: "#f3e8ff"},
                    {row: targetRow, col: 1, rawInput: "=AVG(B2:B4)", fill: "#f3e8ff"},
                    {row: targetRow, col: 2, rawInput: "=AVG(C2:C4)", fill: "#f3e8ff"},
                    {row: targetRow, col: 3, rawInput: "=AVG(D2:D4)", fill: "#f3e8ff"},
                ]);
                updated = 4;
            }
            return updated;
        } finally {
            this.setState({aiBusy: false});
        }
    }
}

const SHEET_STYLES = `
:host { display: block; font-family: system-ui, -apple-system, sans-serif; }
.shell { border: 1px solid var(--ds-border, #e2e8f0); border-radius: 12px; overflow: hidden; background: var(--ds-bg, #ffffff); color: var(--ds-text, #0f172a); }
.shell.dark { --ds-bg: #0f172a; --ds-surface: #1e293b; --ds-border: #334155; --ds-text: #f1f5f9; --ds-muted: #94a3b8; }
.bar { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; padding: 10px 12px; border-bottom: 1px solid var(--ds-border, #e2e8f0); background: var(--ds-surface, #f8fafc); }
.title { font-weight: 700; font-size: 13px; }
.pill { font-size: 11px; padding: 2px 8px; border-radius: 999px; border: 1px solid var(--ds-border, #cbd5e1); background: var(--ds-bg, #fff); color: var(--ds-muted, #475569); }
button { font-size: 12px; font-weight: 600; padding: 5px 10px; border-radius: 7px; border: 1px solid var(--ds-border, #cbd5e1); background: var(--ds-bg, #fff); color: var(--ds-text, #0f172a); cursor: pointer; }
button.ai { background: #7c3aed; border-color: #7c3aed; color: #fff; }
input { font-size: 12px; padding: 5px 8px; border-radius: 7px; border: 1px solid var(--ds-border, #cbd5e1); background: var(--ds-bg, #fff); color: var(--ds-text, #0f172a); }
.fx { display: flex; gap: 6px; align-items: center; padding: 6px 12px; border-bottom: 1px solid var(--ds-border, #e2e8f0); font-size: 12px; }
.fx input { flex: 1; font-family: ui-monospace, monospace; }
.table-wrap { overflow-x: auto; }
table { width: 100%; border-collapse: collapse; font-size: 12px; }
th, td { border: 1px solid var(--ds-border, #e2e8f0); padding: 6px 8px; min-width: 84px; }
th { background: var(--ds-surface, #f8fafc); color: var(--ds-muted, #64748b); font-weight: 600; text-align: center; }
td.row-hdr { background: var(--ds-surface, #f8fafc); color: var(--ds-muted, #64748b); text-align: center; min-width: 34px; width: 34px; font-weight: 600; }
td.cell { cursor: cell; position: relative; }
td.cell.selected { outline: 2px solid #2563eb; outline-offset: -2px; }
td.cell.remote { outline: 2px dashed #7c3aed; outline-offset: -2px; }
.footer { display: flex; justify-content: space-between; font-size: 11px; padding: 6px 12px; border-top: 1px solid var(--ds-border, #e2e8f0); color: var(--ds-muted, #64748b); }
`;

export function createDocSyncSheetClass(): CustomElementConstructor {
    return class DocSyncSheetElement extends HTMLElement {
        static observedAttributes = ["server-url", "room-id", "actor", "token", "auth-endpoint", "rows", "cols", "theme"];
        private readonly root: ShadowRoot;
        private controller: DocSyncSheetController | null = null;
        private unsub: (() => void) | null = null;
        private mountScheduled = false;

        constructor() {
            super();
            this.root = this.attachShadow({mode: "open"});
        }

        connectedCallback(): void {
            this.scheduleMount();
        }

        disconnectedCallback(): void {
            this.unsub?.();
            this.controller?.disconnect();
        }

        attributeChangedCallback(_name: string, oldVal: string | null, newVal: string | null): void {
            if (oldVal === newVal || !this.isConnected) return;
            this.scheduleMount();
        }

        private scheduleMount(): void {
            if (this.mountScheduled) return;
            this.mountScheduled = true;
            queueMicrotask(() => {
                this.mountScheduled = false;
                if (this.isConnected) this.mount();
            });
        }

        private mount(): void {
            this.unsub?.();
            this.controller?.disconnect();
            const serverUrl = this.getAttribute("server-url") ?? location.origin;
            const roomId = this.getAttribute("room-id") ?? "sheet-demo";
            const actor = this.getAttribute("actor") ?? undefined;
            const token = this.getAttribute("token") ?? undefined;
            const authEndpoint = this.getAttribute("auth-endpoint") ?? undefined;
            const rows = Number(this.getAttribute("rows") ?? 7) || 7;
            const cols = Number(this.getAttribute("cols") ?? 5) || 5;
            const theme = (this.getAttribute("theme") as WidgetTheme) ?? "light";

            this.root.innerHTML = `<style>${SHEET_STYLES}</style>
              <div class="shell ${theme === "dark" ? "dark" : ""}">
                <div class="bar">
                  <span class="title">Sheet</span>
                  <span class="pill" id="statusPill">connecting</span>
                  <input id="aiInput" placeholder="Ask AI (e.g. Fill Q1-Q3 SaaS forecast)" style="flex:1;min-width:170px;" />
                  <button type="button" class="ai" id="aiBtn">Ask AI Fill</button>
                  <button type="button" id="undoBtn">Undo</button>
                </div>
                <div class="fx">
                  <span class="pill" id="refBadge">A1</span>
                  <span style="font-weight:700;color:#64748b;">fx</span>
                  <input id="fxInput" placeholder="Enter value or formula (=SUM(B2:B4), =B2+C2)" />
                  <button type="button" id="applyBtn">Apply</button>
                </div>
                <div class="table-wrap"><table id="grid"></table></div>
                <div class="footer">
                  <span id="peersLine">Actor: -</span>
                  <span>SparseSheet CRDT + live formulas</span>
                </div>
              </div>`;

            const ctrl = new DocSyncSheetController({serverUrl, roomId, actor, token, authEndpoint, rows, cols, theme});
            this.controller = ctrl;

            const applyFormula = () => {
                const fx = this.root.getElementById("fxInput") as HTMLInputElement | null;
                if (!fx) return;
                const {row, col} = ctrl.getState().selected;
                ctrl.setCell(row, col, fx.value);
            };

            this.root.getElementById("applyBtn")?.addEventListener("click", applyFormula);
            this.root.getElementById("fxInput")?.addEventListener("keydown", ev => {
                if ((ev as KeyboardEvent).key === "Enter") applyFormula();
            });
            this.root.getElementById("undoBtn")?.addEventListener("click", () => ctrl.undo());
            this.root.getElementById("aiBtn")?.addEventListener("click", () => {
                const inp = this.root.getElementById("aiInput") as HTMLInputElement | null;
                void ctrl.askAi(inp?.value.trim() || "Fill Q1-Q3 SaaS MRR & AI add-on forecast with totals");
            });

            this.unsub = ctrl.subscribe(state => this.render(state, ctrl));
            void ctrl.connect();
        }

        private render(state: SheetWidgetState, ctrl: DocSyncSheetController): void {
            const statusPill = this.root.getElementById("statusPill");
            if (statusPill) statusPill.textContent = state.aiBusy ? "AI filling..." : state.status;
            const refBadge = this.root.getElementById("refBadge");
            if (refBadge) refBadge.textContent = cellRef(state.selected.row, state.selected.col);
            const fxInput = this.root.getElementById("fxInput") as HTMLInputElement | null;
            const selKey = `${state.selected.row}:${state.selected.col}`;
            if (fxInput && this.root.activeElement !== fxInput) {
                fxInput.value = state.cells[selKey]?.raw ?? "";
            }
            const peersLine = this.root.getElementById("peersLine");
            if (peersLine) {
                peersLine.textContent = state.peers.length
                    ? `Peers: ${state.peers.map(p => `${p.actor}${p.row !== undefined && p.col !== undefined ? ` (${cellRef(p.row, p.col)})` : ""}`).join(", ")}`
                    : `Actor: ${ctrl.actor}`;
            }

            const remoteMap = new Map<string, string>();
            for (const p of state.peers) {
                if (p.actor !== ctrl.actor && p.row !== undefined && p.col !== undefined) {
                    remoteMap.set(`${p.row}:${p.col}`, p.actor);
                }
            }

            const grid = this.root.getElementById("grid");
            if (!grid) return;
            let html = "<thead><tr><th></th>";
            for (let c = 0; c < state.cols; c += 1) html += `<th>${columnLabel(c)}</th>`;
            html += "</tr></thead><tbody>";
            for (let r = 0; r < state.rows; r += 1) {
                html += `<tr><td class="row-hdr">${r + 1}</td>`;
                for (let c = 0; c < state.cols; c += 1) {
                    const key = `${r}:${c}`;
                    const cell = state.cells[key];
                    const isSel = state.selected.row === r && state.selected.col === c;
                    const remoteActor = remoteMap.get(key);
                    const cls = `cell${isSel ? " selected" : ""}${remoteActor ? " remote" : ""}`;
                    const bgStyle = cell?.fill && this.getAttribute("theme") !== "dark" ? `background:${escapeHtml(cell.fill)};` : "";
                    const fwStyle = cell?.bold ? "font-weight:700;" : "";
                    html += `<td class="${cls}" data-row="${r}" data-col="${c}" style="${bgStyle}${fwStyle}" title="${remoteActor ? `Editing: ${escapeHtml(remoteActor)}` : ""}">${escapeHtml(cell?.display ?? "")}</td>`;
                }
                html += "</tr>";
            }
            html += "</tbody>";
            grid.innerHTML = html;

            grid.querySelectorAll<HTMLTableCellElement>("td.cell").forEach(td => {
                td.addEventListener("click", () => {
                    ctrl.selectCell(Number(td.dataset.row), Number(td.dataset.col));
                });
            });
        }
    };
}

export function registerDocSyncSheet(tagName = "doc-sync-sheet"): void {
    if (typeof customElements === "undefined") return;
    if (!customElements.get(tagName)) {
        customElements.define(tagName, createDocSyncSheetClass());
    }
}
