import type {QuotaStatus, UsageRollupBucket, WebhookDeliveryRecord} from "../../../packages/doc-sync/src/server/index.ts";

export interface DeskOverviewTenant {
    tenantId: string;
    projectId: string;
    admin: boolean;
}

export interface DeskOverview {
    status: "ok";
    storage: string;
    authMode: "jwt" | "static" | "custom" | "open";
    uptimeSec: number;
    liveConnections: number;
    tenant: DeskOverviewTenant | null;
    quota: QuotaStatus | null;
    usage: {
        buckets: UsageRollupBucket[];
        totals: {
            activeRooms: number;
            peakConnections: number;
            changesSubmitted: number;
            opsSubmitted: number;
        };
    };
    webhooks: {
        delivered: number;
        pending: number;
        deadLetters: number;
        recent: Array<{
            id: string;
            eventType: string;
            roomId: string;
            status: string;
            attempts: number;
            lastStatusCode: number | null;
            lastError: string | null;
        }>;
    };
}

export function buildDeskOverview(params: {
    storage: string;
    authMode: "jwt" | "static" | "custom" | "open";
    uptimeSec: number;
    liveConnections: number;
    tenant: DeskOverviewTenant | null;
    quota?: QuotaStatus | null;
    buckets: UsageRollupBucket[];
    deliveries: WebhookDeliveryRecord[];
}): DeskOverview {
    let activeRooms = 0;
    let peakConnections = 0;
    let changesSubmitted = 0;
    let opsSubmitted = 0;
    for (const b of params.buckets) {
        activeRooms += b.activeRooms;
        if (b.peakConnections > peakConnections) peakConnections = b.peakConnections;
        changesSubmitted += b.changesSubmitted;
        opsSubmitted += b.opsSubmitted;
    }

    let delivered = 0;
    let pending = 0;
    let deadLetters = 0;
    for (const d of params.deliveries) {
        if (d.status === "delivered") delivered += 1;
        else if (d.status === "pending") pending += 1;
        else if (d.status === "dead_letter") deadLetters += 1;
    }

    const recent = params.deliveries.slice(-20).reverse().map(d => ({
        id: d.id,
        eventType: d.event.type,
        roomId: d.event.roomId,
        status: d.status,
        attempts: d.attempts,
        lastStatusCode: d.lastStatusCode,
        lastError: d.lastError,
    }));

    return {
        status: "ok",
        storage: params.storage,
        authMode: params.authMode,
        uptimeSec: params.uptimeSec,
        liveConnections: params.liveConnections,
        tenant: params.tenant,
        quota: params.quota ?? null,
        usage: {
            buckets: params.buckets,
            totals: {activeRooms, peakConnections, changesSubmitted, opsSubmitted},
        },
        webhooks: {
            delivered,
            pending,
            deadLetters,
            recent,
        },
    };
}

function escapeHtml(value: string): string {
    return value
        .replace(/&/g, "&amp;")
        .replace(/"/g, "&quot;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;");
}

/** Render the zero-dependency DocSync Channel Desk admin console HTML page. */
export function renderDeskHtml(params: {storageKind: string; authMode: string}): string {
    return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>DocSync Channel Desk</title>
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
    .wrap { max-width: 1120px; margin: 0 auto; padding: 24px 20px 48px; }
    header { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 12px; margin-bottom: 20px; }
    h1 { margin: 0; font-size: 22px; }
    h2 { margin: 0 0 12px; font-size: 15px; }
    .badges { display: flex; gap: 8px; flex-wrap: wrap; }
    .pill { font-size: 12px; padding: 3px 10px; border-radius: 999px; border: 1px solid var(--border); background: var(--card); color: var(--muted); }
    .bar { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 20px; background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 12px; }
    input, select { padding: 8px 10px; border: 1px solid var(--border); border-radius: 8px; background: var(--bg); color: var(--text); font-size: 13px; }
    button { padding: 8px 14px; border: none; border-radius: 8px; background: var(--accent); color: #fff; font-weight: 600; font-size: 13px; cursor: pointer; }
    button.ghost { background: transparent; color: var(--text); border: 1px solid var(--border); }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 12px; margin-bottom: 20px; }
    .kpi { background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 14px 16px; }
    .kpi-label { font-size: 12px; color: var(--muted); }
    .kpi-value { font-size: 26px; font-weight: 700; margin-top: 4px; }
    .cols { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; margin-bottom: 16px; }
    @media (max-width: 820px) { .cols { grid-template-columns: 1fr; } }
    .card { background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 16px; margin-bottom: 16px; }
    pre { margin: 10px 0 0; padding: 12px; border-radius: 8px; background: var(--bg); border: 1px solid var(--border); overflow-x: auto; font: 12px/1.5 ui-monospace, SFMono-Regular, monospace; }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--border); }
    th { color: var(--muted); font-weight: 600; font-size: 12px; }
    .row { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 10px; align-items: center; }
    .muted { font-size: 12px; color: var(--muted); }
    .error { color: #ef4444; font-size: 12px; margin-top: 6px; }
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <div>
        <h1>DocSync Channel Desk</h1>
        <div class="muted">Multi-tenant rooms, usage metering, widget embed generator &amp; webhook inspector</div>
      </div>
      <div class="badges">
        <span class="pill">storage: ${escapeHtml(params.storageKind)}</span>
        <span class="pill">auth: ${escapeHtml(params.authMode)}</span>
        <span id="tenantBadge" class="pill">scope: all</span>
      </div>
    </header>

    <div class="bar">
      <input id="apiKey" type="password" placeholder="Tenant API Key (sk_live_...)" style="flex:1;min-width:240px;" />
      <button id="refreshBtn" type="button">Refresh Desk</button>
      <a href="/" style="align-self:center;font-size:13px;color:var(--accent);text-decoration:none;margin-left:auto;">Open Playground &rarr;</a>
    </div>
    <div id="deskError" class="error" hidden></div>

    <div class="grid">
      <div class="kpi"><div class="kpi-label">Live Connections</div><div id="kpiLive" class="kpi-value">0</div></div>
      <div class="kpi"><div class="kpi-label">Active Rooms</div><div id="kpiRooms" class="kpi-value">0</div></div>
      <div class="kpi"><div class="kpi-label">Synced Operations</div><div id="kpiOps" class="kpi-value">0</div></div>
      <div class="kpi"><div class="kpi-label">Webhook Deliveries (OK / Pending / DLQ)</div><div id="kpiWebhooks" class="kpi-value">0 / 0 / 0</div></div>
      <div class="kpi"><div class="kpi-label">Plan &amp; Quota Remaining</div><div id="kpiQuota" class="kpi-value">-</div></div>
    </div>

    <div class="cols">
      <section class="card">
        <h2>1-Line Widget Embed Generator</h2>
        <div class="row">
          <input id="snRoom" value="demo-room" placeholder="room-id" />
          <input id="snAuth" value="/api/docsync-token" placeholder="auth-endpoint" style="flex:1;" />
        </div>
        <div class="row">
          <select id="snTheme">
            <option value="auto">theme: auto</option>
            <option value="light">theme: light</option>
            <option value="dark">theme: dark</option>
          </select>
          <label class="muted"><input id="featPresence" type="checkbox" checked /> presence</label>
          <label class="muted"><input id="featThreads" type="checkbox" checked /> threads</label>
          <label class="muted"><input id="featP2p" type="checkbox" /> offline-p2p</label>
          <button id="copySnippetBtn" class="ghost" type="button" style="margin-left:auto;">Copy</button>
        </div>
        <pre id="snippetOut"></pre>
      </section>

      <section class="card">
        <h2>Room JWT Mint &amp; Thread Inspector</h2>
        <div class="row">
          <input id="insRoom" value="demo-room" placeholder="room id" />
          <input id="insActor" value="desk-admin" placeholder="actor" />
          <button id="mintBtn" type="button">Mint &amp; Inspect</button>
        </div>
        <div id="insStatus" class="muted">Mint a short-lived Room JWT via POST /v1/rooms/:id/authorize to inspect threads.</div>
        <pre id="threadsOut">[]</pre>
      </section>
    </div>

    <section class="card">
      <h2>Tenant Usage Buckets</h2>
      <table>
        <thead>
          <tr><th>Tenant</th><th>Project</th><th>Active Rooms</th><th>Peak Conns</th><th>Changes</th><th>Ops</th></tr>
        </thead>
        <tbody id="usageBody"><tr><td colspan="6" class="muted">No usage buckets recorded yet.</td></tr></tbody>
      </table>
    </section>

    <section class="card">
      <h2>Webhook Subscriptions</h2>
      <div class="row">
        <input id="whUrl" placeholder="https://your-app.example/webhooks/docsync" style="flex:2;min-width:220px;" />
        <input id="whSecret" type="password" placeholder="Signing secret (whsec_...)" style="flex:1;min-width:160px;" />
        <button id="addWebhookBtn" type="button">Add Webhook</button>
      </div>
      <div id="whMsg" class="muted" style="margin-bottom:8px;">Register a webhook endpoint and click Test to verify HMAC-SHA256 delivery.</div>
      <table>
        <thead>
          <tr><th>ID</th><th>URL</th><th>Events</th><th>Actions</th></tr>
        </thead>
        <tbody id="subsBody"><tr><td colspan="4" class="muted">No webhook subscriptions configured.</td></tr></tbody>
      </table>
    </section>

    <section class="card">
      <h2>Recent Webhook Deliveries</h2>
      <table>
        <thead>
          <tr><th>ID</th><th>Event</th><th>Room</th><th>Status</th><th>Attempts</th><th>HTTP / Error</th></tr>
        </thead>
        <tbody id="webhookBody"><tr><td colspan="6" class="muted">No webhook deliveries recorded yet.</td></tr></tbody>
      </table>
    </section>
  </div>

  <script type="module">
    const apiKeyEl = document.getElementById("apiKey");
    const deskErrorEl = document.getElementById("deskError");
    const tenantBadgeEl = document.getElementById("tenantBadge");

    function authHeaders(json = false) {
      const h = {};
      if (json) h["content-type"] = "application/json";
      const key = apiKeyEl.value.trim();
      if (key) h["authorization"] = "Bearer " + key;
      return h;
    }

    function esc(s) {
      return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
    }

    function updateSnippet() {
      const room = document.getElementById("snRoom").value.trim() || "demo-room";
      const auth = document.getElementById("snAuth").value.trim();
      const theme = document.getElementById("snTheme").value;
      const feats = [];
      if (document.getElementById("featPresence").checked) feats.push("presence");
      if (document.getElementById("featThreads").checked) feats.push("threads");
      if (document.getElementById("featP2p").checked) feats.push("offline-p2p");
      const origin = location.origin;
      const attrs = ['server-url="' + origin + '"', 'room-id="' + room + '"'];
      if (auth) attrs.push('auth-endpoint="' + auth + '"');
      attrs.push('theme="' + theme + '"');
      if (feats.length) attrs.push('features="' + feats.join(",") + '"');
      const code = '<script type="module" src="' + origin + '/widget/index.js"><\\/script>\\n<doc-sync-editor ' + attrs.join(" ") + '></doc-sync-editor>';
      document.getElementById("snippetOut").textContent = code;
    }

    async function refreshDesk() {
      deskErrorEl.hidden = true;
      try {
        const res = await fetch("/v1/desk/overview", {headers: authHeaders()});
        if (!res.ok) {
          const err = await res.json().catch(() => ({}));
          throw new Error(err.message || ("HTTP " + res.status));
        }
        const data = await res.json();
        document.getElementById("kpiLive").textContent = String(data.liveConnections);
        document.getElementById("kpiRooms").textContent = String(data.usage.totals.activeRooms);
        document.getElementById("kpiOps").textContent = String(data.usage.totals.opsSubmitted);
        document.getElementById("kpiWebhooks").textContent =
          data.webhooks.delivered + " / " + data.webhooks.pending + " / " + data.webhooks.deadLetters;
        document.getElementById("kpiQuota").textContent = data.quota
          ? (data.quota.plan + " (" + (data.quota.remaining.connections ?? "∞") + " conns left)")
          : "unlimited";
        tenantBadgeEl.textContent = data.tenant
          ? ("scope: " + data.tenant.tenantId + "/" + data.tenant.projectId + (data.tenant.admin ? " (admin)" : ""))
          : "scope: open";
        void loadWebhooks();

        const usageBody = document.getElementById("usageBody");
        if (!data.usage.buckets.length) {
          usageBody.innerHTML = '<tr><td colspan="6" class="muted">No usage buckets recorded yet.</td></tr>';
        } else {
          usageBody.innerHTML = data.usage.buckets.map(b =>
            "<tr><td>" + esc(b.tenantId) + "</td><td>" + esc(b.projectId) + "</td><td>" + b.activeRooms +
            "</td><td>" + b.peakConnections + "</td><td>" + b.changesSubmitted + "</td><td>" + b.opsSubmitted + "</td></tr>"
          ).join("");
        }

        const webhookBody = document.getElementById("webhookBody");
        if (!data.webhooks.recent.length) {
          webhookBody.innerHTML = '<tr><td colspan="6" class="muted">No webhook deliveries recorded yet.</td></tr>';
        } else {
          webhookBody.innerHTML = data.webhooks.recent.map(w =>
            "<tr><td>" + esc(w.id) + "</td><td>" + esc(w.eventType) + "</td><td>" + esc(w.roomId) +
            "</td><td>" + esc(w.status) + "</td><td>" + w.attempts + "</td><td>" +
            esc(w.lastStatusCode ?? w.lastError ?? "-") + "</td></tr>"
          ).join("");
        }
      } catch (err) {
        deskErrorEl.hidden = false;
        deskErrorEl.textContent = "Failed to load desk overview: " + (err instanceof Error ? err.message : String(err));
      }
    }

    async function mintAndInspect() {
      const room = document.getElementById("insRoom").value.trim() || "demo-room";
      const actor = document.getElementById("insActor").value.trim() || "desk-admin";
      const statusEl = document.getElementById("insStatus");
      const outEl = document.getElementById("threadsOut");
      try {
        let token = "";
        const authRes = await fetch("/v1/rooms/" + encodeURIComponent(room) + "/authorize", {
          method: "POST",
          headers: authHeaders(true),
          body: JSON.stringify({actor, roles: ["read", "write"], ttlSec: 300}),
        });
        if (authRes.ok) {
          const authData = await authRes.json();
          token = authData.token;
          statusEl.textContent = "Minted JWT for " + authData.scopedRoomId + " (expires " + new Date(authData.expiresAt * 1000).toLocaleTimeString() + ")";
        } else if (authRes.status === 503) {
          statusEl.textContent = "Open mode (JWT disabled) — querying room threads directly.";
        } else {
          const err = await authRes.json().catch(() => ({}));
          throw new Error(err.message || ("authorize HTTP " + authRes.status));
        }

        const headers = token ? {authorization: "Bearer " + token} : {};
        const tRes = await fetch("/v1/rooms/" + encodeURIComponent(room) + "/threads", {headers});
        if (!tRes.ok) throw new Error("threads HTTP " + tRes.status);
        const tData = await tRes.json();
        outEl.textContent = JSON.stringify(tData.threads, null, 2);
      } catch (err) {
        statusEl.textContent = "Error: " + (err instanceof Error ? err.message : String(err));
      }
    }

    for (const id of ["snRoom", "snAuth", "snTheme", "featPresence", "featThreads", "featP2p"]) {
      document.getElementById(id).addEventListener("input", updateSnippet);
      document.getElementById(id).addEventListener("change", updateSnippet);
    }
    document.getElementById("copySnippetBtn").addEventListener("click", () => {
      void navigator.clipboard?.writeText(document.getElementById("snippetOut").textContent || "");
    });
    async function loadWebhooks() {
      const subsBody = document.getElementById("subsBody");
      try {
        const res = await fetch("/v1/webhooks", {headers: authHeaders()});
        if (!res.ok) return;
        const data = await res.json();
        if (!data.subscriptions.length) {
          subsBody.innerHTML = '<tr><td colspan="4" class="muted">No webhook subscriptions configured.</td></tr>';
          return;
        }
        subsBody.innerHTML = data.subscriptions.map(s =>
          "<tr><td>" + esc(s.id) + "</td><td>" + esc(s.url) + "</td><td>" + esc(s.events.join(", ")) +
          '</td><td><button class="ghost" data-test="' + esc(s.id) + '" type="button">Test</button> ' +
          '<button class="ghost" data-del="' + esc(s.id) + '" type="button">Delete</button></td></tr>'
        ).join("");
        for (const btn of subsBody.querySelectorAll("button[data-test]")) {
          btn.addEventListener("click", async () => {
            const id = btn.dataset.test;
            const r = await fetch("/v1/webhooks/" + encodeURIComponent(id) + "/test", {method: "POST", headers: authHeaders()});
            document.getElementById("whMsg").textContent = r.ok ? ("Dispatched test event for " + id) : ("Test failed (" + r.status + ")");
            void refreshDesk();
          });
        }
        for (const btn of subsBody.querySelectorAll("button[data-del]")) {
          btn.addEventListener("click", async () => {
            const id = btn.dataset.del;
            await fetch("/v1/webhooks/" + encodeURIComponent(id), {method: "DELETE", headers: authHeaders()});
            void loadWebhooks();
          });
        }
      } catch { /* ignore */ }
    }

    async function addWebhook() {
      const url = document.getElementById("whUrl").value.trim();
      const secret = document.getElementById("whSecret").value.trim();
      const msgEl = document.getElementById("whMsg");
      if (!url || !secret) {
        msgEl.textContent = "Enter both webhook URL and signing secret.";
        return;
      }
      const res = await fetch("/v1/webhooks", {
        method: "POST",
        headers: authHeaders(true),
        body: JSON.stringify({url, secret, events: ["thread.created", "comment.created", "thread.resolved"]}),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        msgEl.textContent = "Error: " + (data.message || ("HTTP " + res.status));
        return;
      }
      document.getElementById("whUrl").value = "";
      document.getElementById("whSecret").value = "";
      msgEl.textContent = "Registered webhook " + data.subscription.id;
      void loadWebhooks();
    }

    document.getElementById("addWebhookBtn").addEventListener("click", () => { void addWebhook(); });
    document.getElementById("refreshBtn").addEventListener("click", refreshDesk);
    document.getElementById("mintBtn").addEventListener("click", mintAndInspect);

    updateSnippet();
    refreshDesk();
  </script>
</body>
</html>`;
}
