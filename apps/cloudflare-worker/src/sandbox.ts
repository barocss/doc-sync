/**
 * Renders the zero-install interactive Cloudflare Edge Sandbox served at `GET /` and `GET /demo`.
 * Loads the single-file IIFE widget bundle from `/cdn/v1/doc-sync-widget.js` and connects
 * side-by-side Alice (Light) and Bob (Dark) widgets directly to Cloudflare Durable Objects.
 */
export function renderEdgeSandboxHtml(params: {
    authMode: "open-sandbox" | "jwt" | "static-tokens";
    llmProvider: string;
    assetsBound: boolean;
}): string {
    const modeBadge = params.authMode === "open-sandbox" ? "Public Edge Sandbox" : `Auth: ${params.authMode}`;
    return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>DocSync Edge Sandbox — Live Multi-Modal CRDT + AI Track-Changes on Cloudflare</title>
  <script defer src="/cdn/v1/doc-sync-widget.js"></script>
  <style>
    :root {
      color-scheme: light dark;
      font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      --bg: #f8fafc;
      --card: #ffffff;
      --border: #e2e8f0;
      --text: #0f172a;
      --muted: #64748b;
      --accent: #2563eb;
      --ai: #7c3aed;
      --ok: #059669;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #0b1120;
        --card: #111827;
        --border: #1f2937;
        --text: #f8fafc;
        --muted: #94a3b8;
        --accent: #3b82f6;
        --ai: #8b5cf6;
        --ok: #10b981;
      }
    }
    * { box-sizing: border-box; }
    body { margin: 0; background: var(--bg); color: var(--text); line-height: 1.5; }
    .wrap { max-width: 1340px; margin: 0 auto; padding: 24px 20px 56px; }
    header { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: flex-start; gap: 12px; margin-bottom: 16px; }
    h1 { margin: 0 0 4px; font-size: 24px; letter-spacing: -0.02em; }
    .sub { font-size: 13px; color: var(--muted); max-width: 720px; }
    .pills { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
    .pill { font-size: 12px; font-weight: 600; padding: 4px 10px; border-radius: 999px; border: 1px solid var(--border); background: var(--card); color: var(--muted); }
    .pill.ok { color: var(--ok); border-color: color-mix(in srgb, var(--ok) 35%, var(--border)); }
    .tabs { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 12px; }
    .tab { padding: 8px 14px; border-radius: 9px; border: 1px solid var(--border); background: var(--card); color: var(--text); font-weight: 600; font-size: 13px; cursor: pointer; }
    .tab.active { background: var(--accent); border-color: var(--accent); color: #fff; }
    .bar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 12px; margin-bottom: 16px; }
    input { padding: 8px 10px; border: 1px solid var(--border); border-radius: 8px; background: var(--bg); color: var(--text); font-size: 13px; min-width: 180px; }
    button { padding: 8px 14px; border: none; border-radius: 8px; background: var(--accent); color: #fff; font-weight: 600; font-size: 13px; cursor: pointer; }
    button.ai { background: var(--ai); }
    button.ghost { background: transparent; color: var(--text); border: 1px solid var(--border); }
    .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; }
    @media (max-width: 960px) { .grid { grid-template-columns: 1fr; } }
    .pane-label { font-size: 12px; color: var(--muted); margin-bottom: 6px; font-weight: 600; }
    #statusLog { font-size: 12px; color: var(--muted); margin-left: auto; }
    .snippet-card { margin-top: 22px; background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 14px 16px; }
    .snippet-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; margin-bottom: 8px; font-size: 13px; font-weight: 600; }
    pre { margin: 0; padding: 12px; border-radius: 8px; background: var(--bg); border: 1px solid var(--border); overflow-x: auto; font-size: 12px; }
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <div>
        <h1>DocSync Edge Sandbox</h1>
        <div class="sub">Zero-dependency CRDT engine running on Cloudflare Durable Objects. Edit in Alice or Bob to see live WebSocket convergence, AI Track-Changes proposals, and Section Lease exclusivity across Docs, Whiteboards, and Sheets.</div>
      </div>
      <div class="pills">
        <span class="pill ok">Cloudflare Durable Objects</span>
        <span class="pill">${modeBadge}</span>
        <span class="pill">LLM: ${params.llmProvider}</span>
        <a class="pill" href="/healthz" style="text-decoration:none;">/healthz</a>
      </div>
    </header>

    <div class="tabs">
      <button type="button" class="tab active" data-mode="doc">Document (&lt;doc-sync-editor&gt;)</button>
      <button type="button" class="tab" data-mode="canvas">Whiteboard (&lt;doc-sync-canvas&gt;)</button>
      <button type="button" class="tab" data-mode="sheet">Spreadsheet (&lt;doc-sync-sheet&gt;)</button>
    </div>

    <div class="bar">
      <input id="roomInput" value="edge-sandbox-doc" placeholder="room id" aria-label="Room ID" />
      <button id="switchBtn" class="ghost" type="button">Switch Room</button>
      <button id="askAiBtn" class="ai" type="button">Ask AI (Track-Changes)</button>
      <button id="leaseBtn" class="ghost" type="button">Test 409 Lease Conflict</button>
      <span id="statusLog">${params.assetsBound ? "Loading /cdn/v1/doc-sync-widget.js..." : "Note: ASSETS binding not configured — run prepare-edge-sandbox.mjs before deploy."}</span>
    </div>

    <div class="grid">
      <div>
        <div class="pane-label">Peer A — Alice (Light Theme)</div>
        <div id="mountA"></div>
      </div>
      <div>
        <div class="pane-label">Peer B — Bob (Dark Theme)</div>
        <div id="mountB"></div>
      </div>
    </div>

    <section class="snippet-card">
      <div class="snippet-head">
        <span>Embed this live collaborative editor in 2 lines of HTML</span>
        <button id="copySnippetBtn" class="ghost" type="button">Copy Snippet</button>
      </div>
      <pre><code id="embedSnippet"></code></pre>
    </section>
  </div>

  <script>
    window.addEventListener("DOMContentLoaded", () => {
      const qs = new URLSearchParams(location.search);
      const roomInput = document.getElementById("roomInput");
      const statusLog = document.getElementById("statusLog");
      const embedSnippet = document.getElementById("embedSnippet");
      const tabs = Array.from(document.querySelectorAll(".tab"));
      let mode = ["doc", "canvas", "sheet"].includes(qs.get("mode")) ? qs.get("mode") : "doc";

      function defaultRoom(m) {
        if (m === "canvas") return "canvas-edge-sandbox";
        if (m === "sheet") return "sheet-edge-sandbox";
        return "edge-sandbox-doc";
      }

      function normalizeRoom(raw, m) {
        const clean = (raw || "").trim() || defaultRoom(m);
        if (m === "canvas" && !clean.startsWith("canvas-") && !clean.startsWith("board-")) return "canvas-" + clean;
        if (m === "sheet" && !clean.startsWith("sheet-") && !clean.startsWith("grid-")) return "sheet-" + clean;
        return clean;
      }

      function updateSnippet(room, m) {
        const tag = m === "canvas" ? "doc-sync-canvas" : m === "sheet" ? "doc-sync-sheet" : "doc-sync-editor";
        const extra = m === "doc" ? ' features="presence,threads,proposals"' : m === "sheet" ? ' rows="7" cols="4"' : "";
        embedSnippet.textContent =
          '<script src="' + location.origin + '/cdn/v1/doc-sync-widget.js"></' + 'script>\\n' +
          '<' + tag + ' server-url="' + location.origin + '" room-id="' + room + '" actor="guest"' + extra + '></' + tag + '>';
      }

      function mount() {
        const room = normalizeRoom(roomInput.value, mode);
        roomInput.value = room;
        const origin = location.origin;
        const tag = mode === "canvas" ? "doc-sync-canvas" : mode === "sheet" ? "doc-sync-sheet" : "doc-sync-editor";
        const extra = mode === "doc" ? ' features="presence,threads,proposals"' : mode === "sheet" ? ' rows="7" cols="4"' : "";
        document.getElementById("mountA").innerHTML =
          '<' + tag + ' server-url="' + origin + '" room-id="' + room + '" actor="alice" theme="light"' + extra + '></' + tag + '>';
        document.getElementById("mountB").innerHTML =
          '<' + tag + ' server-url="' + origin + '" room-id="' + room + '" actor="bob" theme="dark"' + extra + '></' + tag + '>';
        updateSnippet(room, mode);
        statusLog.textContent = "Connected Alice & Bob to Durable Object room '" + room + "' (" + mode + ").";
      }

      tabs.forEach(tab => {
        tab.classList.toggle("active", tab.dataset.mode === mode);
        tab.addEventListener("click", () => {
          mode = tab.dataset.mode;
          tabs.forEach(t => t.classList.toggle("active", t.dataset.mode === mode));
          roomInput.value = defaultRoom(mode);
          mount();
        });
      });

      document.getElementById("switchBtn").addEventListener("click", mount);

      document.getElementById("askAiBtn").addEventListener("click", async () => {
        const room = normalizeRoom(roomInput.value, mode);
        statusLog.textContent = "Calling POST /v1/rooms/" + room + "/ask-ai...";
        try {
          const res = await fetch("/v1/rooms/" + encodeURIComponent(room) + "/ask-ai", {
            method: "POST",
            headers: {"content-type": "application/json"},
            body: JSON.stringify({
              prompt: "Draft a crisp release summary bullet for our collaborative product spec.",
              originalText: "",
              sectionId: "intro",
            }),
          });
          const data = await res.json();
          if (!res.ok) {
            statusLog.textContent = "Ask AI returned " + res.status + ": " + (data.message || data.error);
            return;
          }
          statusLog.textContent = "AI Proposal #" + data.proposal.id.slice(0, 8) + " created (" + data.proposal.model + ") — review in Proposals drawer!";
        } catch (err) {
          statusLog.textContent = "Ask AI failed: " + String(err);
        }
      });

      document.getElementById("leaseBtn").addEventListener("click", async () => {
        const room = normalizeRoom(roomInput.value, mode);
        const sectionId = "sec-" + Math.random().toString(36).slice(2, 6);
        const first = await fetch("/v1/rooms/" + encodeURIComponent(room) + "/leases", {
          method: "POST",
          headers: {"content-type": "application/json"},
          body: JSON.stringify({sectionId, holder: "agent-alpha", intent: "polishing intro", ttlSec: 15}),
        });
        const second = await fetch("/v1/rooms/" + encodeURIComponent(room) + "/leases", {
          method: "POST",
          headers: {"content-type": "application/json"},
          body: JSON.stringify({sectionId, holder: "agent-beta", intent: "competing edit", ttlSec: 15}),
        });
        statusLog.textContent = "Lease race on '" + sectionId + "': agent-alpha -> " + first.status + ", agent-beta -> " + second.status + " (conflict blocked).";
      });

      document.getElementById("copySnippetBtn").addEventListener("click", async () => {
        try {
          await navigator.clipboard.writeText(embedSnippet.textContent || "");
          statusLog.textContent = "Copied 2-line embed snippet to clipboard.";
        } catch {
          statusLog.textContent = "Copy manually from the snippet box above.";
        }
      });

      if (qs.get("room")) roomInput.value = qs.get("room");
      mount();
    });
  </script>
</body>
</html>`;
}
