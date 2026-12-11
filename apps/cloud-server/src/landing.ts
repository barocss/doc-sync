/** Render the self-serve SaaS landing & interactive multi-modal onboarding page at `/landing` (or `/` when `rootPage: "landing"`). */
export function renderLandingHtml(params: {authMode: string; storageKind: string; docsUrl?: string; publicUrl?: string}): string {
    const docsUrl = params.docsUrl || "https://doc-sync.barocss.com/";
    const publicUrlJson = JSON.stringify(params.publicUrl?.replace(/\/+$/, "") || "");
    return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>DocSync Cloud — AI-Agent-Native Collaborative Editing SaaS</title>
  <script type="module" src="/cdn/v1/doc-sync-widget.js"></script>
  <style>
    :root {
      color-scheme: light;
      font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      --bg: #0b1120;
      --surface: #111827;
      --card: #1e293b;
      --border: #334155;
      --text: #f8fafc;
      --muted: #94a3b8;
      --accent: #3b82f6;
      --ai: #a855f7;
      --ok: #22c55e;
    }
    * { box-sizing: border-box; }
    body { margin: 0; background: var(--bg); color: var(--text); line-height: 1.55; }
    a { color: #60a5fa; text-decoration: none; }
    .wrap { max-width: 1200px; margin: 0 auto; padding: 0 24px; }
    nav { display: flex; justify-content: space-between; align-items: center; padding: 18px 0; border-bottom: 1px solid rgba(148,163,184,0.16); }
    .brand { display: flex; align-items: center; gap: 10px; font-weight: 800; font-size: 18px; letter-spacing: -0.02em; }
    .logo-dot { width: 12px; height: 12px; border-radius: 4px; background: linear-gradient(135deg, var(--accent), var(--ai)); }
    .nav-links { display: flex; gap: 18px; align-items: center; font-size: 14px; }
    .btn { display: inline-flex; align-items: center; gap: 6px; padding: 9px 16px; border-radius: 9px; font-weight: 600; font-size: 13px; border: 1px solid transparent; cursor: pointer; }
    .btn-primary { background: linear-gradient(135deg, #2563eb, #7c3aed); color: #fff; }
    .btn-ghost { background: transparent; border-color: var(--border); color: var(--text); }
    .hero { padding: 42px 0 28px; display: grid; grid-template-columns: minmax(0, 0.95fr) minmax(0, 1.05fr); gap: 28px; align-items: start; }
    .hero > * { min-width: 0; }
    @media (max-width: 960px) { .hero { grid-template-columns: 1fr; } }
    .eyebrow { display: inline-flex; gap: 8px; align-items: center; font-size: 12px; font-weight: 700; color: #c084fc; background: rgba(168,85,247,0.14); border: 1px solid rgba(168,85,247,0.35); padding: 4px 12px; border-radius: 999px; margin-bottom: 14px; }
    h1 { margin: 0 0 14px; font-size: 38px; line-height: 1.12; letter-spacing: -0.03em; }
    .lead { color: var(--muted); font-size: 15.5px; margin: 0 0 22px; max-width: 540px; }
    .metrics { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; margin-top: 22px; }
    .metric { background: rgba(30,41,59,0.7); border: 1px solid var(--border); border-radius: 12px; padding: 12px; min-width: 0; }
    .metric .num { font-size: 19px; font-weight: 800; color: #38bdf8; }
    .metric .lbl { font-size: 11.5px; color: var(--muted); }
    .sandbox { background: var(--surface); border: 1px solid var(--border); border-radius: 16px; padding: 16px; box-shadow: 0 24px 60px rgba(0,0,0,0.45); min-width: 0; overflow: hidden; }
    .sandbox-top { display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: 12px; }
    .tabs { display: flex; gap: 6px; }
    .tab { padding: 6px 12px; border-radius: 8px; border: 1px solid var(--border); background: var(--card); color: var(--muted); font-size: 12px; font-weight: 600; cursor: pointer; }
    .tab.active { background: var(--accent); border-color: var(--accent); color: #fff; }
    .code-box { margin-top: 12px; background: #020617; border: 1px solid var(--border); border-radius: 10px; padding: 12px; font-family: ui-monospace, SFMono-Regular, monospace; font-size: 11.5px; color: #e2e8f0; overflow-x: auto; white-space: pre-wrap; word-break: break-all; }
    .section { padding: 28px 0; }
    .section h2 { font-size: 22px; margin: 0 0 6px; }
    .section .sub { color: var(--muted); font-size: 14px; margin-bottom: 18px; }
    .cards { display: grid; grid-template-columns: repeat(3, 1fr); gap: 16px; }
    @media (max-width: 900px) { .cards { grid-template-columns: 1fr; } }
    .card { background: var(--surface); border: 1px solid var(--border); border-radius: 14px; padding: 18px; }
    .card h3 { margin: 0 0 6px; font-size: 15px; }
    .card p { margin: 0; font-size: 13px; color: var(--muted); }
    .pricing { display: grid; grid-template-columns: repeat(4, 1fr); gap: 14px; }
    @media (max-width: 960px) { .pricing { grid-template-columns: repeat(2, 1fr); } }
    .tier { background: var(--surface); border: 1px solid var(--border); border-radius: 14px; padding: 18px; display: flex; flex-direction: column; gap: 8px; }
    .tier.featured { border-color: #7c3aed; box-shadow: 0 0 0 1px rgba(124,58,237,0.45); }
    .price { font-size: 26px; font-weight: 800; }
    .price span { font-size: 12px; font-weight: 500; color: var(--muted); }
    ul { margin: 4px 0 0; padding-left: 18px; font-size: 12.5px; color: #cbd5e1; }
    footer { padding: 28px 0 40px; border-top: 1px solid rgba(148,163,184,0.14); font-size: 12.5px; color: var(--muted); display: flex; justify-content: space-between; flex-wrap: wrap; gap: 10px; }
  </style>
</head>
<body>
  <div class="wrap">
    <nav>
      <div class="brand"><span class="logo-dot"></span> DocSync Cloud</div>
      <div class="nav-links">
        <a href="${docsUrl}" target="_blank" rel="noopener">Docs</a>
        <a href="/demo">Live Multi-Modal Demo</a>
        <a href="/desk">Channel Desk</a>
        <a href="/cdn/v1/doc-sync-widget.js">CDN Bundle</a>
        <a href="/desk" class="btn btn-primary">Open Channel Desk &rarr;</a>
      </div>
    </nav>

    <section class="hero">
      <div>
        <div class="eyebrow">ZERO RUNTIME DEPS &middot; SINGLE-FILE CDN &middot; AI-AGENT NATIVE</div>
        <h1>Liveblocks-class collaboration, built for Humans &amp; AI Agents.</h1>
        <p class="lead">Drop one Shadow DOM Web Component into any React, Vue, Next.js, or plain HTML app. Ship real-time CRDT documents, whiteboards, spreadsheets, AI Track-Changes proposals, cooperative section leases, and Hosted MCP in minutes.</p>
        <div style="display:flex;gap:10px;flex-wrap:wrap;">
          <a href="/demo" class="btn btn-primary">Launch Side-by-Side Demo</a>
          <a href="/desk" class="btn btn-ghost">Inspect Channel Desk</a>
          <button type="button" id="copySnippetBtn" class="btn btn-ghost">Copy 1-Line CDN Embed</button>
        </div>
        <div class="metrics">
          <div class="metric"><div class="num">2,059/s</div><div class="lbl">AI proposals + 0.73ms p95 SSE</div></div>
          <div class="metric"><div class="num">0 deps</div><div class="lbl">Pure ESM CRDT + Web Components</div></div>
          <div class="metric"><div class="num">PG16 + Edge</div><div class="lbl">Self-host VPC or Cloudflare DO</div></div>
        </div>
      </div>

      <div class="sandbox">
        <div class="sandbox-top">
          <div class="tabs">
            <button type="button" class="tab active" data-surface="doc">Document</button>
            <button type="button" class="tab" data-surface="canvas">Whiteboard</button>
            <button type="button" class="tab" data-surface="sheet">Spreadsheet</button>
          </div>
          <span style="font-size:11px;color:#4ade80;font-weight:700;">LIVE &middot; /cdn/v1/doc-sync-widget.js</span>
        </div>
        <div id="liveSurface"></div>
        <div class="code-box" id="snippetBox"></div>
      </div>
    </section>

    <section class="section">
      <h2>Built specifically for AI-Agent Co-Editing</h2>
      <div class="sub">Every primitive required to put autonomous LLMs safely inside live human documents.</div>
      <div class="cards">
        <div class="card">
          <h3>Anchor-Bound AI Proposals &amp; 1-Click Revert</h3>
          <p>Agents submit Track-Changes diffs anchored to CRDT ranges. Humans accept, reject, or 1-click revert live with zero polling via SSE.</p>
        </div>
        <div class="card">
          <h3>Cooperative Section Leases &amp; Guardrails</h3>
          <p>TTL soft-locks prevent multi-agent edit collisions (<code>409 lease_conflict</code>), while Room JWT <code>agentPolicy</code> enforces <code>propose_only</code> &amp; USD budget caps.</p>
        </div>
        <div class="card">
          <h3>Writer &rarr; Reviewer Pipelines &amp; Hosted MCP</h3>
          <p>Chain multi-agent drafting and review threads with mid-stream Kill-Switch, RFC 4180 CSV audit exports, and JSON-RPC 2.0 <code>POST /v1/mcp</code>.</p>
        </div>
      </div>
    </section>

    <section class="section">
      <h2>Channel-Based Pricing</h2>
      <div class="sub">Start free in 60 seconds or self-host the identical stack on your own PostgreSQL 16 VPC or Cloudflare Workers.</div>
      <div class="pricing">
        <div class="tier">
          <div style="font-weight:700;">Free</div>
          <div class="price">$0<span> / channel</span></div>
          <ul><li>10 concurrent connections</li><li>20 Monthly Active Rooms</li><li>Docs, Canvas &amp; Sheet widgets</li></ul>
        </div>
        <div class="tier featured">
          <div style="font-weight:700;color:#c084fc;">Growth</div>
          <div class="price">$49<span> / mo</span></div>
          <ul><li>100 concurrent connections</li><li>AI Track-Changes &amp; Ask AI</li><li>Anchored threads &amp; Webhooks</li></ul>
        </div>
        <div class="tier">
          <div style="font-weight:700;">Business</div>
          <div class="price">$199<span> / mo</span></div>
          <ul><li>500 concurrent connections</li><li>Multi-Agent Pipelines &amp; MCP</li><li>Enterprise CSV Audit Export</li></ul>
        </div>
        <div class="tier">
          <div style="font-weight:700;">Enterprise</div>
          <div class="price">Custom<span></span></div>
          <ul><li>Self-hosted VPC Docker + PG16</li><li>Dedicated Edge / Multi-Pod</li><li>Custom SLA &amp; AI USD caps</li></ul>
        </div>
      </div>
    </section>

    <footer>
      <span>DocSync Cloud &middot; storage: ${params.storageKind} &middot; auth: ${params.authMode}</span>
      <span><a href="${docsUrl}" target="_blank" rel="noopener">Docs</a> &middot; <a href="/healthz">/healthz</a> &middot; <a href="/demo">/demo</a> &middot; <a href="/desk">/desk</a></span>
    </footer>
  </div>

  <script type="module">
    const liveSurface = document.getElementById("liveSurface");
    const snippetBox = document.getElementById("snippetBox");
    const tabs = Array.from(document.querySelectorAll(".tab"));
    const origin = ${publicUrlJson} || location.origin;

    function selectSurface(surface) {
      tabs.forEach(t => t.classList.toggle("active", t.dataset.surface === surface));
      let tag = "";
      if (surface === "canvas") {
        tag = '<doc-sync-canvas server-url="' + origin + '" room-id="canvas-landing-live" actor="visitor" theme="dark"></doc-sync-canvas>';
      } else if (surface === "sheet") {
        tag = '<doc-sync-sheet server-url="' + origin + '" room-id="sheet-landing-live" actor="visitor" theme="dark" rows="5" cols="4"></doc-sync-sheet>';
      } else {
        tag = '<doc-sync-editor server-url="' + origin + '" room-id="landing-live-doc" actor="visitor" theme="dark" features="presence,threads,proposals"></doc-sync-editor>';
      }
      liveSurface.innerHTML = tag;
      snippetBox.textContent = '<script type="module" src="' + origin + '/cdn/v1/doc-sync-widget.js"></' + 'script>\\n' + tag;
    }

    tabs.forEach(t => t.addEventListener("click", () => selectSurface(t.dataset.surface)));
    document.getElementById("copySnippetBtn").addEventListener("click", () => {
      void navigator.clipboard?.writeText(snippetBox.textContent || "");
      document.getElementById("copySnippetBtn").textContent = "Copied Embed Snippet!";
      setTimeout(() => { document.getElementById("copySnippetBtn").textContent = "Copy 1-Line CDN Embed"; }, 1800);
    });

    selectSurface("doc");
  </script>
</body>
</html>`;
}
