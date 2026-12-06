/** Render the interactive side-by-side `<doc-sync-editor>` + AI Agent Copilot demo page at `/demo`. */
export function renderDemoHtml(params: {authMode: string}): string {
    return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>DocSync Live SaaS Demo — Side-by-Side Widgets &amp; AI Copilot</title>
  <script type="importmap">
    {
      "imports": {
        "@barocss/doc-sync": "/pkg/index.js",
        "@barocss/doc-sync/client": "/pkg/client/index.js",
        "@barocss/doc-sync/sync": "/pkg/sync/index.js"
      }
    }
  </script>
  <style>
    :root {
      color-scheme: light dark;
      font-family: system-ui, -apple-system, sans-serif;
      --bg: #f8fafc;
      --card: #ffffff;
      --border: #e2e8f0;
      --text: #0f172a;
      --muted: #64748b;
      --accent: #2563eb;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #0f172a;
        --card: #1e293b;
        --border: #334155;
        --text: #f1f5f9;
        --muted: #94a3b8;
        --accent: #3b82f6;
      }
    }
    * { box-sizing: border-box; }
    body { margin: 0; background: var(--bg); color: var(--text); line-height: 1.5; }
    .wrap { max-width: 1240px; margin: 0 auto; padding: 24px 20px 48px; }
    header { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 12px; margin-bottom: 16px; }
    h1 { margin: 0; font-size: 22px; }
    .nav { display: flex; gap: 12px; align-items: center; font-size: 13px; }
    .nav a { color: var(--accent); text-decoration: none; }
    .pill { font-size: 12px; padding: 3px 10px; border-radius: 999px; border: 1px solid var(--border); background: var(--card); color: var(--muted); }
    .bar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 12px; margin-bottom: 16px; }
    input { padding: 8px 10px; border: 1px solid var(--border); border-radius: 8px; background: var(--bg); color: var(--text); font-size: 13px; }
    button { padding: 8px 14px; border: none; border-radius: 8px; background: var(--accent); color: #fff; font-weight: 600; font-size: 13px; cursor: pointer; }
    button.secondary { background: #7c3aed; }
    button.ghost { background: transparent; color: var(--text); border: 1px solid var(--border); }
    .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; }
    @media (max-width: 960px) { .grid { grid-template-columns: 1fr; } }
    .pane-label { font-size: 12px; color: var(--muted); margin-bottom: 6px; font-weight: 600; }
    #demoLog { font-size: 12px; color: var(--muted); margin-left: auto; }
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <div>
        <h1>DocSync Live SaaS Demo</h1>
        <div style="font-size:13px;color:var(--muted);">Two Shadow DOM <code>&lt;doc-sync-editor&gt;</code> widgets syncing live with Presence, Rich-Text marks, CRDT anchor threads, and an AI Agent Copilot.</div>
      </div>
      <div class="nav">
        <span class="pill">auth: ${params.authMode}</span>
        <a href="/desk">Channel Desk &rarr;</a>
        <a href="/">Minimal Playground &rarr;</a>
      </div>
    </header>

    <div class="bar">
      <input id="roomInput" value="demo-collab-room" placeholder="room id" />
      <button id="reloadBtn" class="ghost" type="button">Switch Room</button>
      <button id="aiStreamBtn" class="secondary" type="button">Stream AI Draft</button>
      <button id="aiProposeBtn" class="secondary" type="button">Propose AI Track-Changes</button>
      <button id="aiReplyBtn" class="secondary" type="button">Reply to @agent-copilot</button>
      <span id="demoLog">Ready. Try typing in either widget, proposing AI Track-Changes, or mentioning @agent-copilot.</span>
    </div>

    <div class="grid">
      <div>
        <div class="pane-label">Widget A — Alice (Light Theme)</div>
        <div id="mountA"></div>
      </div>
      <div>
        <div class="pane-label">Widget B — Bob (Dark Theme)</div>
        <div id="mountB"></div>
      </div>
    </div>
  </div>

  <script type="module">
    import {registerDocSyncWidget} from "/widget/index.js";
    registerDocSyncWidget();

    const roomInput = document.getElementById("roomInput");
    const logEl = document.getElementById("demoLog");

    function mountWidgets() {
      const room = roomInput.value.trim() || "demo-collab-room";
      const origin = location.origin;
      document.getElementById("mountA").innerHTML =
        '<doc-sync-editor server-url="' + origin + '" room-id="' + room + '" actor="alice" theme="light" features="presence,threads,proposals"></doc-sync-editor>';
      document.getElementById("mountB").innerHTML =
        '<doc-sync-editor server-url="' + origin + '" room-id="' + room + '" actor="bob" theme="dark" features="presence,threads,proposals"></doc-sync-editor>';
      logEl.textContent = "Mounted Alice & Bob widgets on room " + room;
    }

    document.getElementById("reloadBtn").addEventListener("click", mountWidgets);

    document.getElementById("aiStreamBtn").addEventListener("click", async () => {
      const room = roomInput.value.trim() || "demo-collab-room";
      logEl.textContent = "AI Copilot streaming into " + room + "...";
      const res = await fetch("/v1/demo/agent-stream", {
        method: "POST",
        headers: {"content-type": "application/json"},
        body: JSON.stringify({roomId: room}),
      });
      const data = await res.json().catch(() => ({}));
      logEl.textContent = res.ok
        ? ("AI Copilot streamed " + (data.inserted?.length ?? 0) + " chars into " + room)
        : ("AI stream failed: " + (data.message || res.status));
    });

    document.getElementById("aiProposeBtn").addEventListener("click", async () => {
      const room = roomInput.value.trim() || "demo-collab-room";
      logEl.textContent = "AI Copilot acquiring lease & creating Track-Changes proposal...";
      const res = await fetch("/v1/demo/agent-propose", {
        method: "POST",
        headers: {"content-type": "application/json"},
        body: JSON.stringify({roomId: room}),
      });
      const data = await res.json().catch(() => ({}));
      logEl.textContent = res.ok
        ? ("AI Copilot proposed " + data.proposal.id + " — click 'Sync AI Proposals' in either widget to Accept/Reject!")
        : ("AI proposal failed: " + (data.message || res.status));
    });

    document.getElementById("aiReplyBtn").addEventListener("click", async () => {
      const room = roomInput.value.trim() || "demo-collab-room";
      logEl.textContent = "AI Copilot scanning @agent-copilot mentions...";
      const res = await fetch("/v1/demo/agent-reply", {
        method: "POST",
        headers: {"content-type": "application/json"},
        body: JSON.stringify({roomId: room}),
      });
      const data = await res.json().catch(() => ({}));
      logEl.textContent = res.ok
        ? ("AI Copilot posted " + (data.replies?.length ?? 0) + " mention reply(s).")
        : ("AI reply failed: " + (data.message || res.status));
    });

    mountWidgets();
  </script>
</body>
</html>`;
}
