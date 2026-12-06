import {DocSyncWidgetController} from "./controller.ts";
import type {WidgetFeature, WidgetState, WidgetTextRun, WidgetTheme} from "./controller.ts";

export interface EmbedSnippetOptions {
    scriptUrl: string;
    serverUrl?: string;
    roomId: string;
    authEndpoint?: string;
    theme?: WidgetTheme;
    features?: readonly WidgetFeature[];
}

function escapeAttr(value: string): string {
    return value
        .replace(/&/g, "&amp;")
        .replace(/"/g, "&quot;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;");
}

/** Generate a copy-pasteable one-line HTML embed snippet for `<doc-sync-editor>`. */
export function renderEmbedSnippet(options: EmbedSnippetOptions): string {
    const attrs: string[] = [];
    if (options.serverUrl) attrs.push(`server-url="${escapeAttr(options.serverUrl)}"`);
    attrs.push(`room-id="${escapeAttr(options.roomId)}"`);
    if (options.authEndpoint) attrs.push(`auth-endpoint="${escapeAttr(options.authEndpoint)}"`);
    if (options.theme) attrs.push(`theme="${escapeAttr(options.theme)}"`);
    if (options.features && options.features.length > 0) {
        attrs.push(`features="${escapeAttr(options.features.join(","))}"`);
    }
    return `<script type="module" src="${escapeAttr(options.scriptUrl)}"></script>\n<doc-sync-editor ${attrs.join(" ")}></doc-sync-editor>`;
}

function renderFormattedPreview(runs: readonly WidgetTextRun[]): string {
    if (runs.length === 0) return '<span class="muted">Formatted preview appears here...</span>';
    return runs
        .map(run => {
            let html = escapeAttr(run.text);
            if (run.marks.includes("italic")) html = `<em>${html}</em>`;
            if (run.marks.includes("bold")) html = `<strong>${html}</strong>`;
            return html;
        })
        .join("");
}

const WIDGET_STYLES = `
:host {
  display: block;
  font-family: var(--ds-font, system-ui, -apple-system, sans-serif);
  color: var(--ds-text, #111827);
  --ds-accent: #2563eb;
  --ds-bg: #ffffff;
  --ds-surface: #f9fafb;
  --ds-border: #e5e7eb;
  --ds-muted: #6b7280;
  --ds-radius: 12px;
}
:host([theme="dark"]) {
  color: var(--ds-text, #f3f4f6);
  --ds-bg: #111827;
  --ds-surface: #1f2937;
  --ds-border: #374151;
  --ds-muted: #9ca3af;
}
.shell {
  border: 1px solid var(--ds-border);
  border-radius: var(--ds-radius);
  background: var(--ds-bg);
  overflow: hidden;
}
.bar, .toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 14px;
  background: var(--ds-surface);
  border-bottom: 1px solid var(--ds-border);
  font-size: 13px;
}
.toolbar { justify-content: flex-start; gap: 6px; padding: 6px 14px; }
.bar-group { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 9px;
  border-radius: 999px;
  border: 1px solid var(--ds-border);
  font-size: 12px;
}
.dot { width: 8px; height: 8px; border-radius: 50%; display: inline-block; }
.body { display: grid; grid-template-columns: 1fr 280px; min-height: 280px; }
.body.no-threads { grid-template-columns: 1fr; }
.editor-pane { display: flex; flex-direction: column; }
.editor {
  width: 100%;
  flex: 1;
  min-height: 210px;
  padding: 14px;
  border: none;
  outline: none;
  resize: vertical;
  background: transparent;
  color: inherit;
  font: 14px/1.6 ui-monospace, SFMono-Regular, monospace;
  box-sizing: border-box;
}
.preview {
  padding: 10px 14px;
  border-top: 1px dashed var(--ds-border);
  background: var(--ds-surface);
  font-size: 13px;
  line-height: 1.5;
  white-space: pre-wrap;
}
.muted { color: var(--ds-muted); }
.sidebar {
  border-left: 1px solid var(--ds-border);
  background: var(--ds-surface);
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.thread-card {
  border: 1px solid var(--ds-border);
  border-radius: 8px;
  background: var(--ds-bg);
  padding: 8px 10px;
  font-size: 12px;
}
.thread-head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 4px; color: var(--ds-muted); }
.anchor-quote { font-size: 11px; color: var(--ds-accent); margin-bottom: 4px; padding-left: 6px; border-left: 2px solid var(--ds-accent); }
.comment-item { margin: 4px 0; }
.form { display: flex; gap: 6px; margin-top: auto; }
.input {
  flex: 1;
  padding: 6px 8px;
  border: 1px solid var(--ds-border);
  border-radius: 6px;
  background: var(--ds-bg);
  color: inherit;
  font-size: 12px;
}
.btn {
  padding: 5px 10px;
  border: none;
  border-radius: 6px;
  background: var(--ds-accent);
  color: #fff;
  font-size: 12px;
  cursor: pointer;
}
.btn:disabled { opacity: 0.45; cursor: not-allowed; }
.btn-ghost {
  background: transparent;
  color: var(--ds-muted);
  border: 1px solid var(--ds-border);
}
.btn-accept { background: #16a34a; color: #fff; }
.btn-reject { background: transparent; color: #ef4444; border: 1px solid rgba(239,68,68,0.4); }
.ai-pill { border-color: rgba(124,58,237,0.45); background: rgba(124,58,237,0.12); color: #7c3aed; font-weight: 600; }
:host([theme="dark"]) .ai-pill { color: #c4b5fd; }
.lease-banner { padding: 6px 14px; font-size: 11.5px; background: rgba(124,58,237,0.09); border-bottom: 1px solid var(--ds-border); color: var(--ds-muted); display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
.proposal-card { border: 1px solid rgba(124,58,237,0.35); border-radius: 8px; background: var(--ds-bg); padding: 8px 10px; font-size: 12px; margin-bottom: 8px; }
.diff-del { display: block; color: #b91c1c; background: rgba(239,68,68,0.1); padding: 2px 5px; border-radius: 4px; font-family: ui-monospace, SFMono-Regular, monospace; font-size: 11px; margin-top: 4px; }
.diff-add { display: block; color: #15803d; background: rgba(34,197,94,0.12); padding: 2px 5px; border-radius: 4px; font-family: ui-monospace, SFMono-Regular, monospace; font-size: 11px; margin-top: 3px; }
:host([theme="dark"]) .diff-del { color: #fca5a5; }
:host([theme="dark"]) .diff-add { color: #86efac; }
.section-title { font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.05em; color: var(--ds-muted); display: flex; justify-content: space-between; align-items: center; }
.error { padding: 8px 14px; font-size: 12px; color: #b91c1c; background: #fef2f2; border-bottom: 1px solid #fecaca; }
`;

function parseFeatures(raw: string | null): WidgetFeature[] {
    if (!raw) return ["presence", "threads"];
    return raw
        .split(",")
        .map(s => s.trim())
        .filter((s): s is WidgetFeature => s === "presence" || s === "threads" || s === "proposals" || s === "offline-p2p");
}

/**
 * Create the `<doc-sync-editor>` Shadow DOM Web Component class on demand
 * so importing this package in Node.js / SSR environments never throws.
 */
export function createDocSyncEditorClass(): typeof HTMLElement {
    const Base = typeof HTMLElement !== "undefined" ? HTMLElement : (class {} as unknown as typeof HTMLElement);

    return class DocSyncEditorElement extends Base {
        static get observedAttributes(): string[] {
            return ["server-url", "room-id", "actor", "token", "auth-endpoint", "theme", "features"];
        }

        private controller: DocSyncWidgetController | null = null;
        private unsubscribe: (() => void) | null = null;
        private sidebarOpen = true;
        private applyingRemote = false;

        connectedCallback(): void {
            if (!this.shadowRoot) {
                this.attachShadow({mode: "open"});
            }
            this.mountController();
        }

        disconnectedCallback(): void {
            this.teardownController();
        }

        attributeChangedCallback(): void {
            if (this.isConnected) {
                this.mountController();
            }
        }

        private teardownController(): void {
            this.unsubscribe?.();
            this.unsubscribe = null;
            this.controller?.disconnect();
            this.controller = null;
        }

        private mountController(): void {
            this.teardownController();
            const serverUrl = this.getAttribute("server-url") ?? "";
            const roomId = this.getAttribute("room-id") ?? "";
            const features = parseFeatures(this.getAttribute("features"));
            const allowOffline = features.includes("offline-p2p");
            if (!roomId || (!serverUrl && !allowOffline)) return;

            const themeAttr = this.getAttribute("theme");
            const theme: WidgetTheme = themeAttr === "light" || themeAttr === "dark" ? themeAttr : "auto";
            this.sidebarOpen = Boolean(serverUrl) && (features.includes("threads") || features.includes("proposals"));

            this.controller = new DocSyncWidgetController({
                serverUrl: serverUrl || undefined,
                roomId,
                actor: this.getAttribute("actor") ?? undefined,
                token: this.getAttribute("token") ?? undefined,
                authEndpoint: this.getAttribute("auth-endpoint") ?? undefined,
                theme,
                features,
            });
            this.renderShell();
            this.unsubscribe = this.controller.subscribe(state => this.renderState(state));
            this.controller.connect();
        }

        private renderShell(): void {
            const root = this.shadowRoot;
            if (!root) return;
            const showThreads = Boolean(this.controller?.serverUrl) && (this.controller?.features.has("threads") ?? false);
            const showProposals = Boolean(this.controller?.serverUrl) && (this.controller?.features.has("proposals") ?? false);
            const showSidebar = showThreads || showProposals;
            root.innerHTML = `
                <style>${WIDGET_STYLES}</style>
                <div class="shell">
                    <div class="bar">
                        <div class="bar-group">
                            <strong>${escapeAttr(this.controller?.roomId ?? "")}</strong>
                            <span id="mode" class="pill">${escapeAttr(this.controller?.mode ?? "cloud")}</span>
                            <span id="status" class="pill">connecting</span>
                        </div>
                        <div class="bar-group">
                            <div id="peers" class="bar-group"></div>
                            ${showSidebar ? `<button id="toggleThreads" class="btn btn-ghost" type="button">${showProposals ? "AI &amp; Threads" : "Threads"}</button>` : ""}
                        </div>
                    </div>
                    <div class="toolbar">
                        <button id="boldBtn" class="btn btn-ghost" type="button" title="Toggle Bold"><strong>B</strong></button>
                        <button id="italicBtn" class="btn btn-ghost" type="button" title="Toggle Italic"><em>I</em></button>
                        <button id="undoBtn" class="btn btn-ghost" type="button" title="Undo">Undo</button>
                        <button id="redoBtn" class="btn btn-ghost" type="button" title="Redo">Redo</button>
                        ${showProposals ? `
                            <form id="askAiForm" class="bar-group" style="flex:1;min-width:180px;margin-left:6px;">
                                <input id="askAiInput" class="input" placeholder="Ask AI to edit or draft..." style="min-width:120px;" />
                                <button id="askAiBtn" class="btn" type="submit" style="background:#7c3aed;">Ask AI</button>
                            </form>
                            <button id="saveVersionBtn" class="btn btn-ghost" type="button" title="Save Snapshot">Snapshot</button>
                            <button id="refreshProposalsBtn" class="btn btn-ghost" type="button">Sync</button>
                        ` : ""}
                    </div>
                    <div id="leaseBanner" class="lease-banner" hidden></div>
                    <div id="error" class="error" hidden></div>
                    <div id="body" class="body ${showSidebar && this.sidebarOpen ? "" : "no-threads"}">
                        <div class="editor-pane">
                            <textarea id="editor" class="editor" placeholder="Start typing collaboratively..."></textarea>
                            <div id="preview" class="preview"></div>
                        </div>
                        ${showSidebar ? `
                            <aside id="sidebar" class="sidebar" ${this.sidebarOpen ? "" : "hidden"}>
                                ${showProposals ? '<div class="section-title"><span>AI Proposals</span><span id="proposalCount">0</span></div><div id="proposalList"></div><div class="section-title"><span>Versions</span><span id="versionCount">0</span></div><div id="versionList"></div>' : ""}
                                ${showThreads ? `
                                    <div class="section-title"><span>Threads</span></div>
                                    <div id="threadList"></div>
                                    <form id="newThreadForm" class="form">
                                        <input id="newThreadInput" class="input" placeholder="Add comment..." />
                                        <button class="btn" type="submit">Post</button>
                                    </form>
                                ` : ""}
                            </aside>
                        ` : ""}
                    </div>
                </div>
            `;

            const editor = root.getElementById("editor") as HTMLTextAreaElement | null;
            editor?.addEventListener("input", () => {
                if (!this.applyingRemote) {
                    this.controller?.applyTextDiff(editor.value);
                }
            });

            root.getElementById("boldBtn")?.addEventListener("click", () => {
                if (!editor || !this.controller) return;
                this.controller.toggleMark("bold", editor.selectionStart, editor.selectionEnd);
            });
            root.getElementById("italicBtn")?.addEventListener("click", () => {
                if (!editor || !this.controller) return;
                this.controller.toggleMark("italic", editor.selectionStart, editor.selectionEnd);
            });
            root.getElementById("undoBtn")?.addEventListener("click", () => {
                this.controller?.undo();
            });
            root.getElementById("redoBtn")?.addEventListener("click", () => {
                this.controller?.redo();
            });
            root.getElementById("refreshProposalsBtn")?.addEventListener("click", () => {
                void this.controller?.refreshProposals();
                void this.controller?.refreshLeases();
                void this.controller?.refreshVersions();
            });
            root.getElementById("saveVersionBtn")?.addEventListener("click", () => {
                void this.controller?.createVersion(`Snapshot ${new Date().toLocaleTimeString()}`);
            });

            const askAiForm = root.getElementById("askAiForm") as HTMLFormElement | null;
            const askAiInput = root.getElementById("askAiInput") as HTMLInputElement | null;
            const askAiBtn = root.getElementById("askAiBtn") as HTMLButtonElement | null;
            askAiForm?.addEventListener("submit", event => {
                event.preventDefault();
                const prompt = askAiInput?.value.trim();
                if (!prompt || !this.controller) return;
                const start = editor?.selectionStart ?? 0;
                const end = editor?.selectionEnd ?? start;
                const originalText = editor && end > start ? editor.value.slice(start, end) : "";
                const anchor = end > start ? this.controller.captureAnchorRange(start, end) : null;
                if (askAiBtn) askAiBtn.disabled = true;
                void this.controller
                    .askAi(prompt, {originalText, anchor, range: end > start ? {from: start, to: end} : null})
                    .then(() => {
                        if (askAiInput) askAiInput.value = "";
                    })
                    .finally(() => {
                        if (askAiBtn) askAiBtn.disabled = false;
                    });
            });

            const toggleBtn = root.getElementById("toggleThreads");
            toggleBtn?.addEventListener("click", () => {
                this.sidebarOpen = !this.sidebarOpen;
                const sidebar = root.getElementById("sidebar");
                const body = root.getElementById("body");
                if (sidebar) sidebar.hidden = !this.sidebarOpen;
                body?.classList.toggle("no-threads", !this.sidebarOpen);
            });

            const form = root.getElementById("newThreadForm") as HTMLFormElement | null;
            const input = root.getElementById("newThreadInput") as HTMLInputElement | null;
            form?.addEventListener("submit", event => {
                event.preventDefault();
                const text = input?.value.trim();
                if (!text || !this.controller) return;
                const start = editor?.selectionStart ?? 0;
                const end = editor?.selectionEnd ?? start;
                const anchor = end > start ? this.controller.captureAnchorRange(start, end) : null;
                void this.controller.createThread(text, anchor).then(() => {
                    if (input) input.value = "";
                });
            });
        }

        private renderState(state: WidgetState): void {
            const root = this.shadowRoot;
            if (!root) return;

            const statusEl = root.getElementById("status");
            if (statusEl) statusEl.textContent = state.status;

            const errorEl = root.getElementById("error");
            if (errorEl) {
                errorEl.hidden = !state.error;
                errorEl.textContent = state.error ?? "";
            }

            const undoBtn = root.getElementById("undoBtn") as HTMLButtonElement | null;
            if (undoBtn) undoBtn.disabled = !state.canUndo;
            const redoBtn = root.getElementById("redoBtn") as HTMLButtonElement | null;
            if (redoBtn) redoBtn.disabled = !state.canRedo;

            const editor = root.getElementById("editor") as HTMLTextAreaElement | null;
            if (editor && editor.value !== state.text) {
                this.applyingRemote = true;
                const pos = editor.selectionStart;
                editor.value = state.text;
                editor.setSelectionRange(pos, pos);
                this.applyingRemote = false;
            }

            const previewEl = root.getElementById("preview");
            if (previewEl) {
                previewEl.innerHTML = renderFormattedPreview(state.runs);
            }

            const peersEl = root.getElementById("peers");
            if (peersEl) {
                peersEl.innerHTML = state.peers
                    .map(p => `<span class="pill${p.isAgent ? " ai-pill" : ""}"><span class="dot" style="background:${escapeAttr(p.color)}"></span>${escapeAttr(p.name)}</span>`)
                    .join("");
            }

            const leaseBanner = root.getElementById("leaseBanner");
            if (leaseBanner) {
                leaseBanner.hidden = state.leases.length === 0;
                leaseBanner.innerHTML = state.leases
                    .map(l => `<span class="pill ai-pill">Lease: ${escapeAttr(l.sectionId)} (${escapeAttr(l.holder)} · ${escapeAttr(l.intent)})</span>`)
                    .join("");
            }

            const proposalList = root.getElementById("proposalList");
            if (proposalList) {
                const pending = state.proposals.filter(p => p.status === "pending");
                const countEl = root.getElementById("proposalCount");
                if (countEl) countEl.textContent = String(pending.length);
                if (pending.length === 0) {
                    proposalList.innerHTML = '<div class="muted" style="font-size:11.5px;">No pending AI proposals.</div>';
                } else {
                    proposalList.innerHTML = pending.map(p => `
                        <div class="proposal-card">
                            <div class="thread-head">
                                <strong>${escapeAttr(p.agentId)}</strong>
                                <span>${escapeAttr(p.model ?? "ai")}${p.confidence != null ? ` · ${Math.round(p.confidence * 100)}%` : ""}</span>
                            </div>
                            ${p.originalText ? `<span class="diff-del">- ${escapeAttr(p.originalText)}</span>` : ""}
                            <span class="diff-add">+ ${escapeAttr(p.proposedText)}</span>
                            ${p.rationale ? `<div class="muted" style="font-size:11px;margin:5px 0;">${escapeAttr(p.rationale)}</div>` : ""}
                            <div class="bar-group" style="margin-top:6px;">
                                <button class="btn btn-accept" data-accept-proposal="${escapeAttr(p.id)}" type="button">Accept</button>
                                <button class="btn btn-reject" data-reject-proposal="${escapeAttr(p.id)}" type="button">Reject</button>
                            </div>
                        </div>
                    `).join("");
                    for (const btn of proposalList.querySelectorAll<HTMLButtonElement>("button[data-accept-proposal]")) {
                        btn.addEventListener("click", () => {
                            const id = btn.dataset.acceptProposal;
                            if (id) void this.controller?.acceptProposal(id);
                        });
                    }
                    for (const btn of proposalList.querySelectorAll<HTMLButtonElement>("button[data-reject-proposal]")) {
                        btn.addEventListener("click", () => {
                            const id = btn.dataset.rejectProposal;
                            if (id) void this.controller?.rejectProposal(id);
                        });
                    }
                }
            }

            const versionList = root.getElementById("versionList");
            if (versionList) {
                const vCount = root.getElementById("versionCount");
                if (vCount) vCount.textContent = String(state.versions.length);
                if (state.versions.length === 0) {
                    versionList.innerHTML = '<div class="muted" style="font-size:11.5px;">No snapshots yet.</div>';
                } else {
                    versionList.innerHTML = state.versions.slice(0, 5).map(v => `
                        <div class="thread-card" style="margin-bottom:6px;">
                            <div class="thread-head" style="margin-bottom:2px;">
                                <strong>${escapeAttr(v.label)}</strong>
                                <button class="btn btn-ghost" data-restore-version="${escapeAttr(v.id)}" type="button">Restore</button>
                            </div>
                            <div class="muted" style="font-size:11px;">${escapeAttr(v.author)}${v.isAgent ? " (AI)" : ""} · ${v.text.length} chars</div>
                        </div>
                    `).join("");
                    for (const btn of versionList.querySelectorAll<HTMLButtonElement>("button[data-restore-version]")) {
                        btn.addEventListener("click", () => {
                            const id = btn.dataset.restoreVersion;
                            if (id) void this.controller?.restoreVersion(id);
                        });
                    }
                }
            }

            const threadList = root.getElementById("threadList");
            if (threadList) {
                threadList.innerHTML = state.threads
                    .map(t => {
                        const resolved = this.controller?.resolveAnchorRange(t.anchor);
                        const excerpt = resolved && resolved.end > resolved.start
                            ? state.text.slice(resolved.start, resolved.end)
                            : "";
                        return `
                            <div class="thread-card">
                                <div class="thread-head">
                                    <span>${escapeAttr(t.status)}</span>
                                    <button class="btn btn-ghost" data-resolve="${escapeAttr(t.id)}" data-next="${t.status === "open" ? "resolved" : "open"}" type="button">
                                        ${t.status === "open" ? "Resolve" : "Reopen"}
                                    </button>
                                </div>
                                ${excerpt ? `<div class="anchor-quote">${escapeAttr(excerpt)}</div>` : ""}
                                ${t.comments.map(c => `<div class="comment-item"><strong>${escapeAttr(c.actor)}</strong>: ${escapeAttr(c.body)}</div>`).join("")}
                            </div>
                        `;
                    })
                    .join("");
                for (const btn of threadList.querySelectorAll<HTMLButtonElement>("button[data-resolve]")) {
                    btn.addEventListener("click", () => {
                        const threadId = btn.dataset.resolve;
                        const next = btn.dataset.next as "open" | "resolved" | undefined;
                        if (threadId && next) {
                            void this.controller?.setThreadStatus(threadId, next);
                        }
                    });
                }
            }
        }
    };
}

/** Register `<doc-sync-editor>` in the browser CustomElementRegistry (idempotent). */
export function registerDocSyncWidget(tagName = "doc-sync-editor"): void {
    if (typeof customElements === "undefined") return;
    if (!customElements.get(tagName)) {
        customElements.define(tagName, createDocSyncEditorClass());
    }
}
