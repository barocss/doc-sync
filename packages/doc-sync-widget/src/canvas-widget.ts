import {
    BUILTIN_GRAPHIC_SCHEMA,
    Client,
    createGraphicNode,
} from "@barocss/doc-sync";
import type {NodeJSON} from "@barocss/doc-sync";
import {WebSocketTransport} from "@barocss/doc-sync/sync";
import {isTokenExpiringSoon} from "./controller.ts";
import type {WidgetPeer, WidgetStatus, WidgetTheme} from "./controller.ts";

export interface CanvasShapeItem {
    index: number;
    kind: "rectangle" | "ellipse" | "label";
    name: string;
    x: number;
    y: number;
    width: number;
    height: number;
    color: string;
    cornerRadius: number;
}

export interface CanvasCursorPeer extends WidgetPeer {
    x?: number;
    y?: number;
}

export interface CanvasWidgetConfig {
    serverUrl: string;
    roomId: string;
    actor?: string;
    token?: string;
    authEndpoint?: string;
    theme?: WidgetTheme;
    fetchImpl?: typeof fetch;
}

export interface CanvasWidgetState {
    status: WidgetStatus;
    shapes: CanvasShapeItem[];
    selectedIndex: number | null;
    peers: CanvasCursorPeer[];
    error: string | null;
    aiBusy: boolean;
}

function toWsUrl(serverUrl: string): string {
    const trimmed = serverUrl.replace(/\/+$/, "");
    if (trimmed.startsWith("https://")) return `wss://${trimmed.slice("https://".length)}/ws`;
    if (trimmed.startsWith("http://")) return `ws://${trimmed.slice("http://".length)}/ws`;
    return `${trimmed}/ws`;
}

function wrapCanvasLabel(text: string, maxChars = 22): [string, string] {
    if (text.length <= maxChars) return [text, ""];
    const cut = text.lastIndexOf(" ", maxChars);
    const idx = cut > 8 ? cut : maxChars;
    return [text.slice(0, idx).trim(), text.slice(idx).trim().slice(0, maxChars + 4)];
}

function escapeHtml(s: string): string {
    return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function readPaintColor(node: NodeJSON, fallback: string): string {
    for (const child of node.children ?? []) {
        if (child.type === "paint" && typeof child.attrs?.color === "string") {
            return child.attrs.color;
        }
    }
    return fallback;
}

function parseXyAnchor(anchor: string | null | undefined): {x?: number; y?: number} {
    if (!anchor || !anchor.startsWith("xy:")) return {};
    const [xs, ys] = anchor.slice(3).split(",");
    const x = Number(xs);
    const y = Number(ys);
    return Number.isFinite(x) && Number.isFinite(y) ? {x, y} : {};
}

/**
 * Headless controller for collaborative vector whiteboards backed by DocSync's `BUILTIN_GRAPHIC_SCHEMA` CRDT.
 */
export class DocSyncCanvasController {
    readonly config: CanvasWidgetConfig;
    readonly actor: string;
    private readonly fetchImpl: typeof fetch;
    private client: Client | null = null;
    private unsubClient: (() => void) | null = null;
    private connectSeq = 0;
    private token: string | undefined;
    private state: CanvasWidgetState = {
        status: "disconnected",
        shapes: [],
        selectedIndex: null,
        peers: [],
        error: null,
        aiBusy: false,
    };
    private readonly listeners = new Set<(state: CanvasWidgetState) => void>();

    constructor(config: CanvasWidgetConfig) {
        this.config = config;
        this.actor = config.actor?.trim() || `user-${Math.random().toString(36).slice(2, 6)}`;
        this.token = config.token?.trim() || undefined;
        this.fetchImpl = config.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
    }

    getState(): CanvasWidgetState {
        return {
            ...this.state,
            shapes: this.state.shapes.map(s => ({...s})),
            peers: this.state.peers.map(p => ({...p})),
        };
    }

    subscribe(listener: (state: CanvasWidgetState) => void): () => void {
        this.listeners.add(listener);
        listener(this.getState());
        return () => this.listeners.delete(listener);
    }

    private emit(): void {
        const snap = this.getState();
        for (const fn of this.listeners) fn(snap);
    }

    private setState(patch: Partial<CanvasWidgetState>): void {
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

    private readShapes(): CanvasShapeItem[] {
        if (!this.client) return [];
        const root = this.client.model();
        const children = root.children ?? [];
        const out: CanvasShapeItem[] = [];
        for (let i = 0; i < children.length; i += 1) {
            const node = children[i];
            if (node.type !== "rectangle" && node.type !== "ellipse" && node.type !== "label") continue;
            const attrs = (node.attrs ?? {}) as Record<string, unknown>;
            const transform = (attrs.transform ?? {}) as Record<string, unknown>;
            const size = (attrs.size ?? {}) as Record<string, unknown>;
            const labelText = node.type === "label"
                ? (node.runs ?? []).map(r => ("text" in r ? r.text : "")).join("")
                : "";
            out.push({
                index: i,
                kind: node.type,
                name: labelText || (typeof attrs.name === "string" && attrs.name ? attrs.name : "Note"),
                x: Number(transform.e ?? 40),
                y: Number(transform.f ?? 40),
                width: Number(size.width ?? 170),
                height: Number(size.height ?? 96),
                color: readPaintColor(node, node.type === "ellipse" ? "#bfdbfe" : "#fef08a"),
                cornerRadius: Number(attrs.cornerRadius ?? (node.type === "rectangle" ? 12 : 0)),
            });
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
                schema: BUILTIN_GRAPHIC_SCHEMA,
                actor: this.actor,
                transport,
            });
            this.client = client;

            const syncFromClient = () => {
                const shapes = this.readShapes();
                const selectedIndex = this.state.selectedIndex !== null && shapes.some(s => s.index === this.state.selectedIndex)
                    ? this.state.selectedIndex
                    : null;
                const peers: CanvasCursorPeer[] = [];
                for (const p of client.presence()) {
                    const xy = parseXyAnchor(p.anchor);
                    peers.push({
                        actor: p.actor,
                        name: p.name || p.actor,
                        color: p.color || "#2563eb",
                        isAgent: p.actor.startsWith("agent-"),
                        x: xy.x,
                        y: xy.y,
                    });
                }
                this.setState({
                    status: client.online ? "synced" : this.state.status,
                    shapes,
                    selectedIndex,
                    peers,
                });
            };

            this.unsubClient = client.subscribe({update: syncFromClient});
            client.connect();
            queueMicrotask(() => {
                if (this.client === client) {
                    try {
                        client.setPresence({name: this.actor, color: "#2563eb", anchor: "xy:80,80", focus: null});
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

    selectShape(index: number | null): void {
        this.setState({selectedIndex: index});
    }

    updateCursor(x: number, y: number): void {
        if (!this.client) return;
        try {
            this.client.setPresence({
                name: this.actor,
                color: "#2563eb",
                anchor: `xy:${Math.round(x)},${Math.round(y)}`,
                focus: null,
            });
        } catch {
            // Ignore offline cursor updates
        }
    }

    addShape(
        kind: "rectangle" | "ellipse",
        label: string,
        options: {x?: number; y?: number; width?: number; height?: number; color?: string; cornerRadius?: number} = {},
    ): number | null {
        if (!this.client) return null;
        const count = (this.client.model().children ?? []).length;
        const x = Math.round(options.x ?? (36 + (count % 3) * 195));
        const y = Math.round(options.y ?? (36 + Math.floor(count / 3) * 124));
        const width = Math.round(options.width ?? (kind === "ellipse" ? 156 : 172));
        const height = Math.round(options.height ?? (kind === "ellipse" ? 88 : 96));
        const color = options.color ?? (kind === "ellipse" ? "#bfdbfe" : "#fef08a");
        const cleanLabel = label.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 200) || "Note";

        const paint = createGraphicNode("paint", {color});
        const node = kind === "rectangle"
            ? createGraphicNode("rectangle", {
                name: cleanLabel,
                transform: {e: x, f: y},
                size: {width, height},
                cornerRadius: options.cornerRadius ?? 12,
            }, {children: [paint]})
            : createGraphicNode("ellipse", {
                name: cleanLabel,
                transform: {e: x, f: y},
                size: {width, height},
            }, {children: [paint]});

        this.client.edit([{op: "insert", at: [count], content: [node]}]);
        const shapes = this.readShapes();
        const inserted = shapes.at(-1)?.index ?? null;
        this.setState({shapes, selectedIndex: inserted});
        return inserted;
    }

    moveShape(index: number, x: number, y: number): void {
        if (!this.client) return;
        const shape = this.state.shapes.find(s => s.index === index);
        if (!shape) return;
        const clampedX = Math.max(8, Math.min(820, Math.round(x)));
        const clampedY = Math.max(8, Math.min(420, Math.round(y)));
        this.client.edit([{
            op: "update",
            at: [index],
            attrs: {transform: {a: 1, b: 0, c: 0, d: 1, e: clampedX, f: clampedY}},
        }]);
        this.setState({shapes: this.readShapes()});
    }

    renameShape(index: number, label: string): void {
        if (!this.client) return;
        const clean = label.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 200);
        if (!clean) return;
        this.client.edit([{op: "update", at: [index], attrs: {name: clean}}]);
        this.setState({shapes: this.readShapes()});
    }

    deleteShape(index: number): void {
        if (!this.client) return;
        this.client.edit([{op: "delete", at: [index], count: 1}]);
        this.setState({shapes: this.readShapes(), selectedIndex: null});
    }

    /** Ask AI to brainstorm sticky notes onto the shared graphic CRDT board. */
    async askAi(prompt: string): Promise<number[]> {
        const trimmed = prompt.trim();
        if (!trimmed || !this.client) return [];
        this.setState({aiBusy: true, error: null});
        try {
            const boardContext = this.state.shapes.map(s => `- ${s.kind}: ${s.name}`).join("\n");
            const headers: Record<string, string> = {"content-type": "application/json"};
            const token = await this.fetchToken().catch(() => "");
            if (token) headers.authorization = `Bearer ${token}`;
            const res = await this.fetchImpl(
                `${this.config.serverUrl.replace(/\/+$/, "")}/v1/rooms/${encodeURIComponent(this.config.roomId)}/ask-ai`,
                {
                    method: "POST",
                    headers,
                    body: JSON.stringify({
                        prompt: `Generate 2-3 concise whiteboard sticky note ideas for: ${trimmed}`,
                        documentText: boardContext,
                        sectionId: "canvas-brainstorm",
                        agentId: "agent-whiteboard",
                    }),
                },
            );
            let ideas: string[] = [];
            if (res.ok) {
                const data = (await res.json()) as {proposal?: {proposedText?: string}};
                const raw = data.proposal?.proposedText ?? "";
                ideas = raw
                    .split(/[\n•;]+/)
                    .map(s => s.replace(/^[-*\d.)\s]+/, "").trim())
                    .filter(s => s.length >= 3)
                    .slice(0, 3);
            }
            if (ideas.length === 0) {
                ideas = [`AI Idea: ${trimmed.slice(0, 48)}`, "Next Action: Validate with team"];
            }
            const added: number[] = [];
            for (const idea of ideas) {
                const idx = this.addShape("rectangle", `AI: ${idea.slice(0, 72)}`, {color: "#ede9fe"});
                if (idx !== null) added.push(idx);
            }
            return added;
        } catch (err) {
            this.setState({error: err instanceof Error ? err.message : String(err)});
            return [];
        } finally {
            this.setState({aiBusy: false});
        }
    }
}

const CANVAS_STYLES = `
:host { display: block; font-family: system-ui, -apple-system, sans-serif; }
.shell { border: 1px solid var(--ds-border, #e2e8f0); border-radius: 12px; overflow: hidden; background: var(--ds-bg, #ffffff); color: var(--ds-text, #0f172a); }
.shell.dark { --ds-bg: #0f172a; --ds-surface: #1e293b; --ds-border: #334155; --ds-text: #f1f5f9; --ds-muted: #94a3b8; }
.bar { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; padding: 10px 12px; border-bottom: 1px solid var(--ds-border, #e2e8f0); background: var(--ds-surface, #f8fafc); }
.title { font-weight: 700; font-size: 13px; margin-right: 6px; }
.pill { font-size: 11px; padding: 2px 8px; border-radius: 999px; border: 1px solid var(--ds-border, #cbd5e1); background: var(--ds-bg, #fff); color: var(--ds-muted, #475569); }
button { font-size: 12px; font-weight: 600; padding: 5px 10px; border-radius: 7px; border: 1px solid var(--ds-border, #cbd5e1); background: var(--ds-bg, #fff); color: var(--ds-text, #0f172a); cursor: pointer; }
button.ai { background: #7c3aed; border-color: #7c3aed; color: #fff; }
input { font-size: 12px; padding: 5px 8px; border-radius: 7px; border: 1px solid var(--ds-border, #cbd5e1); background: var(--ds-bg, #fff); color: var(--ds-text, #0f172a); min-width: 140px; flex: 1; }
.stage { position: relative; width: 100%; height: 340px; background-image: radial-gradient(rgba(148,163,184,0.35) 1px, transparent 1px); background-size: 20px 20px; }
svg { width: 100%; height: 100%; display: block; user-select: none; }
.shape { cursor: grab; }
.shape:active { cursor: grabbing; }
.footer { display: flex; justify-content: space-between; font-size: 11px; padding: 6px 12px; border-top: 1px solid var(--ds-border, #e2e8f0); color: var(--ds-muted, #64748b); }
`;

export function createDocSyncCanvasClass(): CustomElementConstructor {
    return class DocSyncCanvasElement extends HTMLElement {
        static observedAttributes = ["server-url", "room-id", "actor", "token", "auth-endpoint", "theme"];
        private readonly root: ShadowRoot;
        private controller: DocSyncCanvasController | null = null;
        private unsub: (() => void) | null = null;
        private mountScheduled = false;
        private dragging: {index: number; offsetX: number; offsetY: number} | null = null;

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
            const roomId = this.getAttribute("room-id") ?? "canvas-demo";
            const actor = this.getAttribute("actor") ?? undefined;
            const token = this.getAttribute("token") ?? undefined;
            const authEndpoint = this.getAttribute("auth-endpoint") ?? undefined;
            const theme = (this.getAttribute("theme") as WidgetTheme) ?? "light";

            this.root.innerHTML = `<style>${CANVAS_STYLES}</style>
              <div class="shell ${theme === "dark" ? "dark" : ""}">
                <div class="bar">
                  <span class="title">Canvas</span>
                  <span class="pill" id="statusPill">connecting</span>
                  <button type="button" id="addStickyBtn">+ Sticky</button>
                  <button type="button" id="addBoxBtn">+ Box</button>
                  <button type="button" id="addOvalBtn">+ Node</button>
                  <button type="button" id="delBtn">Delete</button>
                  <input id="aiInput" placeholder="Ask AI to add sticky notes..." />
                  <button type="button" class="ai" id="aiBtn">Ask AI</button>
                </div>
                <div class="stage">
                  <svg id="svg" viewBox="0 0 640 340"></svg>
                </div>
                <div class="footer">
                  <span id="peersLine">Peers: -</span>
                  <span id="countLine">0 objects · graphic CRDT</span>
                </div>
              </div>`;

            const ctrl = new DocSyncCanvasController({serverUrl, roomId, actor, token, authEndpoint, theme});
            this.controller = ctrl;

            this.root.getElementById("addStickyBtn")?.addEventListener("click", () => {
                ctrl.addShape("rectangle", `Sticky ${ctrl.getState().shapes.length + 1}`, {color: "#fef08a"});
            });
            this.root.getElementById("addBoxBtn")?.addEventListener("click", () => {
                ctrl.addShape("rectangle", `Service ${ctrl.getState().shapes.length + 1}`, {color: "#dcfce7"});
            });
            this.root.getElementById("addOvalBtn")?.addEventListener("click", () => {
                ctrl.addShape("ellipse", `Agent ${ctrl.getState().shapes.length + 1}`, {color: "#bfdbfe"});
            });
            this.root.getElementById("delBtn")?.addEventListener("click", () => {
                const sel = ctrl.getState().selectedIndex;
                if (sel !== null) ctrl.deleteShape(sel);
            });
            this.root.getElementById("aiBtn")?.addEventListener("click", () => {
                const inp = this.root.getElementById("aiInput") as HTMLInputElement | null;
                const val = inp?.value.trim() || "Real-time AI collaboration architecture";
                void ctrl.askAi(val).then(() => { if (inp) inp.value = ""; });
            });

            const svg = this.root.getElementById("svg") as unknown as SVGSVGElement;
            const svgPoint = (ev: PointerEvent) => {
                const rect = svg.getBoundingClientRect();
                return {
                    x: ((ev.clientX - rect.left) / Math.max(1, rect.width)) * 640,
                    y: ((ev.clientY - rect.top) / Math.max(1, rect.height)) * 340,
                };
            };

            svg.addEventListener("pointermove", ev => {
                const pt = svgPoint(ev);
                if (this.dragging) {
                    ctrl.moveShape(this.dragging.index, pt.x - this.dragging.offsetX, pt.y - this.dragging.offsetY);
                } else {
                    ctrl.updateCursor(pt.x, pt.y);
                }
            });
            svg.addEventListener("pointerup", () => { this.dragging = null; });
            svg.addEventListener("pointerleave", () => { this.dragging = null; });

            this.unsub = ctrl.subscribe(state => this.render(state, svg, ctrl, svgPoint));
            void ctrl.connect();
        }

        private render(
            state: CanvasWidgetState,
            svg: SVGSVGElement,
            ctrl: DocSyncCanvasController,
            svgPoint: (ev: PointerEvent) => {x: number; y: number},
        ): void {
            const statusPill = this.root.getElementById("statusPill");
            if (statusPill) statusPill.textContent = state.aiBusy ? "AI thinking..." : state.status;
            const peersLine = this.root.getElementById("peersLine");
            if (peersLine) {
                peersLine.textContent = state.peers.length
                    ? `Peers: ${state.peers.map(p => (p.isAgent ? `[AI] ${p.actor}` : p.actor)).join(", ")}`
                    : `Actor: ${ctrl.actor}`;
            }
            const countLine = this.root.getElementById("countLine");
            if (countLine) countLine.textContent = `${state.shapes.length} objects · BUILTIN_GRAPHIC_SCHEMA`;

            const shapesMarkup = state.shapes.map(s => {
                const stroke = s.index === state.selectedIndex ? "#2563eb" : "#64748b";
                const strokeW = s.index === state.selectedIndex ? 2.5 : 1;
                if (s.kind === "ellipse") {
                    const cx = s.x + s.width / 2;
                    const cy = s.y + s.height / 2;
                    return `<g class="shape" data-idx="${s.index}">
                      <ellipse cx="${cx}" cy="${cy}" rx="${s.width / 2}" ry="${s.height / 2}" fill="${escapeHtml(s.color)}" stroke="${stroke}" stroke-width="${strokeW}" />
                      <text x="${cx}" y="${cy + 4}" text-anchor="middle" font-size="12" font-weight="600" fill="#0f172a">${escapeHtml(s.name.slice(0, 24))}</text>
                    </g>`;
                }
                const [line1, line2] = wrapCanvasLabel(s.name, 22);
                return `<g class="shape" data-idx="${s.index}">
                  <rect x="${s.x}" y="${s.y}" width="${s.width}" height="${s.height}" rx="${s.cornerRadius}" fill="${escapeHtml(s.color)}" stroke="${stroke}" stroke-width="${strokeW}" />
                  <text x="${s.x + 12}" y="${s.y + 30}" font-size="12" font-weight="600" fill="#0f172a">${escapeHtml(line1)}</text>
                  ${line2 ? `<text x="${s.x + 12}" y="${s.y + 48}" font-size="11" fill="#334155">${escapeHtml(line2)}</text>` : ""}
                </g>`;
            }).join("");

            const cursorsMarkup = state.peers
                .filter(p => p.actor !== ctrl.actor && typeof p.x === "number" && typeof p.y === "number")
                .map(p => {
                    const color = p.isAgent ? "#7c3aed" : "#2563eb";
                    return `<g pointer-events="none">
                      <circle cx="${p.x}" cy="${p.y}" r="4.5" fill="${color}" />
                      <rect x="${(p.x ?? 0) + 6}" y="${(p.y ?? 0) - 10}" width="${Math.max(44, p.actor.length * 7 + 12)}" height="18" rx="4" fill="${color}" />
                      <text x="${(p.x ?? 0) + 12}" y="${(p.y ?? 0) + 3}" font-size="10" font-weight="600" fill="#fff">${escapeHtml(p.actor)}</text>
                    </g>`;
                }).join("");

            svg.innerHTML = shapesMarkup + cursorsMarkup;
            svg.querySelectorAll<SVGGElement>(".shape").forEach(el => {
                el.addEventListener("pointerdown", ev => {
                    const index = Number(el.dataset.idx);
                    const item = state.shapes.find(s => s.index === index);
                    if (!item) return;
                    ctrl.selectShape(index);
                    const pt = svgPoint(ev);
                    this.dragging = {index, offsetX: pt.x - item.x, offsetY: pt.y - item.y};
                });
            });
        }
    };
}

export function registerDocSyncCanvas(tagName = "doc-sync-canvas"): void {
    if (typeof customElements === "undefined") return;
    if (!customElements.get(tagName)) {
        customElements.define(tagName, createDocSyncCanvasClass());
    }
}
