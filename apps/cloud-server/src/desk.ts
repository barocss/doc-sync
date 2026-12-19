import type {ActiveRoomSummary} from "../../../packages/doc-sync/src/server/index.ts";
import type {
    AgentRunRecord,
    AgentRunSummary,
    QuotaStatus,
    UsageRollupBucket,
    WebhookDeliveryRecord,
} from "../../../packages/doc-sync-cloud/src/index.ts";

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
    billing: {
        portalConfigured: boolean;
        portalUrl: string | null;
    };
    agentTelemetry: AgentRunSummary & {
        pendingProposals: number;
        activeLeases: number;
        recentRuns: AgentRunRecord[];
    };
    activeRooms: ActiveRoomSummary[];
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
            subscriptionId: string;
            url: string;
            eventType: string;
            roomId: string;
            status: string;
            attempts: number;
            lastStatusCode: number | null;
            lastError: string | null;
            occurredAt: number;
            deliveredAt: number | null;
            payload: WebhookDeliveryRecord["event"];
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
    billingPortalUrl?: string | null;
    agentSummary?: AgentRunSummary;
    recentRuns?: AgentRunRecord[];
    pendingProposals?: number;
    activeLeases?: number;
    activeRooms?: ActiveRoomSummary[];
    buckets: UsageRollupBucket[];
    deliveries: WebhookDeliveryRecord[];
}): DeskOverview {
    let activeRoomsCount = 0;
    let peakConnections = 0;
    let changesSubmitted = 0;
    let opsSubmitted = 0;
    for (const b of params.buckets) {
        activeRoomsCount += b.activeRooms;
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
        subscriptionId: d.subscriptionId,
        url: d.url,
        eventType: d.event.type,
        roomId: d.event.roomId,
        status: d.status,
        attempts: d.attempts,
        lastStatusCode: d.lastStatusCode,
        lastError: d.lastError,
        occurredAt: d.event.occurredAt,
        deliveredAt: d.deliveredAt,
        payload: d.event,
    }));

    return {
        status: "ok",
        storage: params.storage,
        authMode: params.authMode,
        uptimeSec: params.uptimeSec,
        liveConnections: params.liveConnections,
        tenant: params.tenant,
        quota: params.quota ?? null,
        billing: {
            portalConfigured: Boolean(params.billingPortalUrl),
            portalUrl: params.billingPortalUrl ?? null,
        },
        agentTelemetry: {
            ...(params.agentSummary ?? {totalRuns: 0, activeRuns: 0, promptTokens: 0, completionTokens: 0, totalCostUsd: 0}),
            pendingProposals: params.pendingProposals ?? 0,
            activeLeases: params.activeLeases ?? 0,
            recentRuns: (params.recentRuns ?? []).slice(0, 15),
        },
        activeRooms: params.activeRooms ?? [],
        usage: {
            buckets: params.buckets,
            totals: {activeRooms: activeRoomsCount, peakConnections, changesSubmitted, opsSubmitted},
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

/** Render the interactive DocSync Channel Desk admin console HTML page. */
export function renderDeskHtml(params: {storageKind: string; authMode: string}): string {
    return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>DocSync Channel Desk</title>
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
    .wrap { max-width: 1180px; margin: 0 auto; padding: 24px 20px 56px; }
    header { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 12px; margin-bottom: 18px; }
    h1 { margin: 0; font-size: 22px; }
    h2 { margin: 0 0 12px; font-size: 15px; }
    .badges { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
    .pill { font-size: 12px; padding: 3px 10px; border-radius: 999px; border: 1px solid var(--border); background: var(--card); color: var(--muted); }
    .bar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-bottom: 18px; background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 12px; }
    input, select { padding: 8px 10px; border: 1px solid var(--border); border-radius: 8px; background: var(--bg); color: var(--text); font-size: 13px; }
    button { padding: 7px 13px; border: none; border-radius: 8px; background: var(--accent); color: #fff; font-weight: 600; font-size: 13px; cursor: pointer; }
    button.ghost { background: transparent; color: var(--text); border: 1px solid var(--border); }
    button.sm { padding: 4px 9px; font-size: 12px; }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(190px, 1fr)); gap: 12px; margin-bottom: 18px; }
    .kpi { background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 14px 16px; }
    .kpi-label { font-size: 12px; color: var(--muted); }
    .kpi-value { font-size: 24px; font-weight: 700; margin-top: 4px; }
    .cols { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; margin-bottom: 16px; }
    @media (max-width: 880px) { .cols { grid-template-columns: 1fr; } }
    .card { background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 16px; margin-bottom: 16px; min-width: 0; }
    pre { margin: 10px 0 0; padding: 12px; border-radius: 8px; background: var(--bg); border: 1px solid var(--border); overflow-x: auto; font: 12px/1.5 ui-monospace, SFMono-Regular, monospace; }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--border); vertical-align: top; }
    th { color: var(--muted); font-weight: 600; font-size: 12px; }
    .row { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 10px; align-items: center; }
    .muted { font-size: 12px; color: var(--muted); }
    .error { color: #ef4444; font-size: 12px; margin-bottom: 10px; }
    .inbox { display: flex; flex-direction: column; gap: 10px; max-height: 360px; overflow-y: auto; margin-top: 10px; }
    .thread-card { border: 1px solid var(--border); border-radius: 10px; padding: 10px 12px; background: var(--bg); font-size: 12px; }
    .thread-top { display: flex; justify-content: space-between; align-items: center; gap: 8px; margin-bottom: 6px; }
    .comment { padding: 4px 0; border-top: 1px dashed var(--border); }
    .comment:first-of-type { border-top: none; }
    .preview-box { margin-top: 12px; }
    a.nav-link { font-size: 13px; color: var(--accent); text-decoration: none; }
    .plan-badge { display: inline-flex; align-items: center; padding: 3px 10px; border-radius: 999px; font-size: 12px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.04em; background: rgba(37,99,235,0.14); color: var(--accent); border: 1px solid rgba(37,99,235,0.35); }
    .quota-row { margin-bottom: 10px; }
    .quota-head { display: flex; justify-content: space-between; font-size: 12px; margin-bottom: 4px; }
    .quota-bar { height: 7px; border-radius: 999px; background: var(--bg); border: 1px solid var(--border); overflow: hidden; }
    .quota-fill { height: 100%; background: var(--accent); border-radius: 999px; transition: width 0.25s ease; }
    .chart-wrap { width: 100%; background: var(--bg); border: 1px solid var(--border); border-radius: 10px; padding: 10px; }
    .chart-legend { display: flex; gap: 14px; align-items: center; font-size: 12px; color: var(--muted); margin-bottom: 6px; }
    .legend-dot { display: inline-block; width: 9px; height: 9px; border-radius: 2px; margin-right: 5px; vertical-align: middle; }
    .payload-panel { margin-top: 12px; border: 1px solid var(--border); border-radius: 10px; background: var(--bg); padding: 12px; }
    .payload-meta { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-bottom: 8px; font-size: 12px; }
    .status-ok { color: #22c55e; font-weight: 600; }
    .status-dlq { color: #ef4444; font-weight: 600; }
    .status-pending { color: #f59e0b; font-weight: 600; }
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <div>
        <h1>DocSync Channel Desk</h1>
        <div class="muted">Live rooms, interactive thread inbox, widget preview, quota metering &amp; webhook DLQ retry</div>
      </div>
      <div class="badges">
        <span class="pill">storage: ${escapeHtml(params.storageKind)}</span>
        <span class="pill">auth: ${escapeHtml(params.authMode)}</span>
        <span id="tenantBadge" class="pill">scope: open</span>
        <span id="updatedAt" class="pill">updated: -</span>
      </div>
    </header>

    <div class="bar">
      <input id="apiKey" type="password" placeholder="Sign in with Tenant API Key (sk_live_...)" style="flex:1;min-width:220px;" />
      <button id="signInBtn" type="button">Sign In</button>
      <span id="sessionInfo" class="pill" hidden></span>
      <button id="signOutBtn" class="ghost" type="button" hidden>Sign Out</button>
      <button id="refreshBtn" class="ghost" type="button">Refresh Desk</button>
      <label class="muted"><input id="autoRefresh" type="checkbox" checked /> Auto-refresh (3s)</label>
      <div style="margin-left:auto;display:flex;gap:12px;">
        <a class="nav-link" href="/demo">Live Demo &rarr;</a>
        <a class="nav-link" href="/">Playground &rarr;</a>
      </div>
    </div>
    <div id="deskError" class="error" hidden></div>

    <div class="grid">
      <div class="kpi"><div class="kpi-label">Live Connections</div><div id="kpiLive" class="kpi-value">0</div></div>
      <div class="kpi"><div class="kpi-label">Active Rooms</div><div id="kpiRooms" class="kpi-value">0</div></div>
      <div class="kpi"><div class="kpi-label">Synced Operations</div><div id="kpiOps" class="kpi-value">0</div></div>
      <div class="kpi"><div class="kpi-label">Webhooks (OK / Pending / DLQ)</div><div id="kpiWebhooks" class="kpi-value">0 / 0 / 0</div></div>
      <div class="kpi"><div class="kpi-label">Plan &amp; Quota Remaining</div><div id="kpiQuota" class="kpi-value">-</div></div>
    </div>

    <section class="card">
      <h2>Active Rooms</h2>
      <table>
        <thead>
          <tr><th>Room ID</th><th>Tenant / Project</th><th>Connections</th><th>Connected Actors</th><th>Action</th></tr>
        </thead>
        <tbody id="activeRoomsBody"><tr><td colspan="5" class="muted">No active rooms connected right now.</td></tr></tbody>
      </table>
    </section>

    <div class="cols">
      <section class="card">
        <h2>1-Line Widget Embed Generator &amp; Live Preview</h2>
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
          <label class="muted"><input id="featProposals" type="checkbox" checked /> proposals</label>
          <label class="muted"><input id="featP2p" type="checkbox" /> offline-p2p</label>
          <button id="copySnippetBtn" class="ghost sm" type="button" style="margin-left:auto;">Copy</button>
          <button id="togglePreviewBtn" class="ghost sm" type="button">Live Preview</button>
        </div>
        <pre id="snippetOut"></pre>
        <div id="livePreviewMount" class="preview-box" hidden></div>
      </section>

      <section class="card">
        <h2>Interactive Thread Inbox</h2>
        <div class="row">
          <input id="insRoom" value="demo-room" placeholder="room id" />
          <input id="insActor" value="desk-admin" placeholder="actor" style="width:120px;" />
          <select id="insStatusFilter">
            <option value="">All</option>
            <option value="open">Open</option>
            <option value="resolved">Resolved</option>
          </select>
          <button id="mintBtn" type="button">Load Inbox</button>
        </div>
        <div id="insStatus" class="muted">Select a room (or click Inspect in Active Rooms) to reply and resolve threads.</div>
        <div id="inboxList" class="inbox"></div>
      </section>
    </div>

    <div class="cols">
      <section class="card">
        <div class="row" style="justify-content:space-between;margin-bottom:10px;">
          <h2 style="margin:0;">Tenant Plan &amp; Billing</h2>
          <span id="planBadge" class="plan-badge">unlimited</span>
        </div>
        <div id="quotaBars" class="muted" style="margin-bottom:12px;">No quota limits enforced on this instance.</div>
        <div class="row" style="margin-bottom:0;">
          <button id="stripePortalBtn" type="button">Manage Billing (Stripe Portal) &nearr;</button>
          <span id="portalMsg" class="muted"></span>
        </div>
      </section>

      <section class="card">
        <div class="row" style="justify-content:space-between;margin-bottom:8px;">
          <h2 style="margin:0;">Usage Time-Series</h2>
          <select id="chartMetric" style="padding:4px 8px;font-size:12px;">
            <option value="ops">Ops &amp; Peak Connections</option>
            <option value="changes">Changes &amp; Active Rooms</option>
          </select>
        </div>
        <div class="chart-legend" id="chartLegend">
          <span><span class="legend-dot" style="background:#3b82f6;"></span>Ops Submitted</span>
          <span><span class="legend-dot" style="background:#10b981;border-radius:999px;"></span>Peak Connections</span>
        </div>
        <div class="chart-wrap">
          <svg id="usageChartSvg" viewBox="0 0 520 150" style="width:100%;height:150px;display:block;"></svg>
        </div>
      </section>
    </div>

    <section class="card">
      <div class="row" style="justify-content:space-between;margin-bottom:10px;">
        <h2 style="margin:0;">AI Agent Operations, Proposals &amp; Kill-Switch</h2>
        <div class="badges" id="agentStatsBadges">
          <span class="pill">runs: 0</span>
          <span class="pill">proposals: 0</span>
          <span class="pill">leases: 0</span>
          <span class="pill">tokens: 0</span>
          <span class="pill">cost: $0.0000</span>
          <span class="pill">MCP: POST /v1/mcp</span>
        </div>
      </div>
      <div class="row" style="margin-bottom:10px;padding:10px;border:1px solid #e2e8f0;border-radius:8px;background:#f8fafc;">
        <input id="pipeRoom" value="desk-demo" placeholder="Room ID" style="width:140px;" />
        <input id="pipePrompt" value="Summarize Q4 security readiness and highlight SLA commitments" placeholder="Writer -> Reviewer pipeline goal" style="flex:1;min-width:220px;" />
        <button id="runPipelineBtn" type="button">Run Writer &rarr; Reviewer Pipeline</button>
        <span id="pipeStatus" class="muted" style="font-size:12px;">Chains writer proposal + reviewer thread + audit log</span>
      </div>
      <table>
        <thead>
          <tr><th>Run ID</th><th>Agent / Model</th><th>Room</th><th>Task</th><th>Status</th><th>Tokens</th><th>Cost</th><th>Kill-Switch</th></tr>
        </thead>
        <tbody id="agentRunsBody"><tr><td colspan="8" class="muted">No AI agent runs recorded yet.</td></tr></tbody>
      </table>
    </section>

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
      <div class="row muted">
        <span>Events:</span>
        <label><input type="checkbox" class="wh-ev" value="room.created" /> room.created</label>
        <label><input type="checkbox" class="wh-ev" value="room.checkpointed" /> room.checkpointed</label>
        <label><input type="checkbox" class="wh-ev" value="thread.created" checked /> thread.created</label>
        <label><input type="checkbox" class="wh-ev" value="comment.created" checked /> comment.created</label>
        <label><input type="checkbox" class="wh-ev" value="thread.resolved" checked /> thread.resolved</label>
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
          <tr><th>ID</th><th>Event</th><th>Room</th><th>Status</th><th>Attempts</th><th>HTTP / Error</th><th>Action</th></tr>
        </thead>
        <tbody id="webhookBody"><tr><td colspan="7" class="muted">No webhook deliveries recorded yet.</td></tr></tbody>
      </table>
      <div id="deliveryInspector" class="payload-panel" hidden>
        <div class="payload-meta">
          <strong id="insDeliveryTitle">Delivery Payload</strong>
          <span id="insDeliveryMeta" class="muted"></span>
          <div style="margin-left:auto;display:flex;gap:6px;">
            <button id="copyDeliveryBtn" class="ghost sm" type="button">Copy JSON</button>
            <button id="closeDeliveryBtn" class="ghost sm" type="button">Close</button>
          </div>
        </div>
        <pre id="insDeliveryJson" style="margin-top:0;max-height:240px;overflow:auto;"></pre>
      </div>
    </section>

    <div class="cols">
      <section class="card">
        <h2>API Keys (Create / Rotate / Revoke)</h2>
        <div class="row">
          <input id="newKeyName" placeholder="Key label (e.g. prod-backend)" style="flex:1;" />
          <button id="createKeyBtn" type="button">Create Key</button>
        </div>
        <div id="issuedKeyBanner" class="muted" style="margin-bottom:8px;">Raw secret keys are revealed once upon creation or rotation.</div>
        <table>
          <thead>
            <tr><th>Name</th><th>Prefix</th><th>Status</th><th>Actions</th></tr>
          </thead>
          <tbody id="keysBody"><tr><td colspan="4" class="muted">No API keys configured.</td></tr></tbody>
        </table>
      </section>

      <section class="card">
        <div class="row" style="justify-content:space-between;margin-bottom:8px;">
          <h2 style="margin:0;">Enterprise Audit Log</h2>
          <div class="row" style="margin:0;gap:6px;">
            <input id="auditActionFilter" placeholder="Filter action (e.g. agent.pipeline.completed)" style="width:210px;" />
            <button id="auditFilterBtn" class="secondary" type="button">Filter</button>
            <button id="exportAuditCsvBtn" type="button">Export CSV</button>
            <button id="exportAuditJsonBtn" class="secondary" type="button">JSON</button>
          </div>
        </div>
        <div class="muted" style="margin-bottom:8px;">Tamper-evident record of AI pipelines, proposals, leases, API keys, webhooks, and room authorizations.</div>
        <table>
          <thead>
            <tr><th>Time</th><th>Action</th><th>Actor</th><th>Target</th></tr>
          </thead>
          <tbody id="auditBody"><tr><td colspan="4" class="muted">No audit events recorded yet.</td></tr></tbody>
        </table>
      </section>
    </div>
  </div>

  <script type="module">
    const apiKeyEl = document.getElementById("apiKey");
    const deskErrorEl = document.getElementById("deskError");
    const tenantBadgeEl = document.getElementById("tenantBadge");
    let widgetRegistered = false;
    let previewVisible = false;
    let activeInboxToken = "";
    let lastBuckets = [];
    let lastDeliveries = [];

    function renderUsageChart(buckets) {
      const svg = document.getElementById("usageChartSvg");
      const mode = document.getElementById("chartMetric").value;
      const legend = document.getElementById("chartLegend");
      if (mode === "ops") {
        legend.innerHTML = '<span><span class="legend-dot" style="background:#3b82f6;"></span>Ops Submitted</span><span><span class="legend-dot" style="background:#10b981;border-radius:999px;"></span>Peak Connections</span>';
      } else {
        legend.innerHTML = '<span><span class="legend-dot" style="background:#8b5cf6;"></span>Changes Submitted</span><span><span class="legend-dot" style="background:#f59e0b;border-radius:999px;"></span>Active Rooms</span>';
      }
      if (!buckets || !buckets.length) {
        svg.innerHTML = '<text x="260" y="78" text-anchor="middle" fill="#64748b" font-size="12">No usage buckets recorded yet — connect a client or edit a room to populate telemetry.</text>';
        return;
      }
      const series = buckets.slice(-16);
      const barVals = series.map(b => mode === "ops" ? b.opsSubmitted : b.changesSubmitted);
      const lineVals = series.map(b => mode === "ops" ? b.peakConnections : b.activeRooms);
      const maxBar = Math.max(1, ...barVals);
      const maxLine = Math.max(1, ...lineVals);
      const padL = 32, padR = 20, padT = 14, padB = 24;
      const w = 520 - padL - padR;
      const h = 150 - padT - padB;
      const step = w / Math.max(1, series.length);
      const barW = Math.min(24, Math.max(8, step * 0.52));
      const barColor = mode === "ops" ? "#3b82f6" : "#8b5cf6";
      const lineColor = mode === "ops" ? "#10b981" : "#f59e0b";

      let out = "";
      for (let g = 0; g <= 2; g++) {
        const y = padT + (h * g) / 2;
        const val = Math.round(maxBar * (1 - g / 2));
        out += '<line x1="' + padL + '" y1="' + y + '" x2="' + (padL + w) + '" y2="' + y + '" stroke="rgba(148,163,184,0.22)" stroke-dasharray="3 3" />';
        out += '<text x="' + (padL - 5) + '" y="' + (y + 3) + '" text-anchor="end" fill="#94a3b8" font-size="10">' + val + '</text>';
      }

      const pts = [];
      for (let i = 0; i < series.length; i++) {
        const cx = padL + step * i + step / 2;
        const bh = (barVals[i] / maxBar) * h;
        const by = padT + h - bh;
        out += '<rect x="' + (cx - barW / 2).toFixed(1) + '" y="' + by.toFixed(1) + '" width="' + barW.toFixed(1) + '" height="' + Math.max(2, bh).toFixed(1) + '" rx="3" fill="' + barColor + '" opacity="0.82"><title>' + barVals[i] + '</title></rect>';
        const ly = padT + h - (lineVals[i] / maxLine) * h;
        pts.push(cx.toFixed(1) + "," + ly.toFixed(1));
        if (i === 0 || i === series.length - 1 || series.length <= 6 || i % Math.ceil(series.length / 4) === 0) {
          const t = new Date(series[i].bucketMinute);
          const lbl = String(t.getHours()).padStart(2, "0") + ":" + String(t.getMinutes()).padStart(2, "0");
          out += '<text x="' + cx.toFixed(1) + '" y="' + (padT + h + 16) + '" text-anchor="middle" fill="#94a3b8" font-size="10">' + lbl + '</text>';
        }
      }
      if (pts.length > 1) {
        out += '<polyline fill="none" stroke="' + lineColor + '" stroke-width="2" points="' + pts.join(" ") + '" />';
      }
      for (let i = 0; i < pts.length; i++) {
        const [px, py] = pts[i].split(",");
        out += '<circle cx="' + px + '" cy="' + py + '" r="3.5" fill="' + lineColor + '" stroke="#0f172a" stroke-width="1"><title>' + lineVals[i] + '</title></circle>';
      }
      svg.innerHTML = out;
    }

    function renderQuotaCard(quota, billing) {
      const badge = document.getElementById("planBadge");
      const bars = document.getElementById("quotaBars");
      const portalBtn = document.getElementById("stripePortalBtn");
      const portalMsg = document.getElementById("portalMsg");
      if (!quota) {
        badge.textContent = "unlimited";
        bars.innerHTML = '<div class="muted">No quota limits enforced on this instance.</div>';
      } else {
        badge.textContent = quota.plan + " plan";
        const rows = [
          {label: "Live Connections", used: quota.usage.liveConnections ?? 0, max: quota.limits.maxConcurrentConnections},
          {label: "Active Rooms (Monthly)", used: quota.usage.activeRooms ?? 0, max: quota.limits.maxMonthlyRooms},
          {label: "Webhook Limit", used: 0, max: quota.limits.maxWebhooks, limitOnly: true},
        ];
        bars.innerHTML = rows.map(r => {
          const cap = r.max == null ? "∞" : String(r.max);
          const pct = r.max && r.max > 0 ? Math.min(100, Math.max(4, Math.round((r.used / r.max) * 100))) : 8;
          const right = r.limitOnly ? ("up to " + cap) : (r.used + " / " + cap);
          return '<div class="quota-row">' +
            '<div class="quota-head"><span>' + esc(r.label) + '</span><span>' + right + '</span></div>' +
            '<div class="quota-bar"><div class="quota-fill" style="width:' + pct + '%;"></div></div>' +
          '</div>';
        }).join("");
      }
      if (billing && billing.portalConfigured) {
        portalBtn.disabled = false;
        portalMsg.textContent = "Stripe Customer Portal connected";
      } else {
        portalBtn.disabled = false;
        portalMsg.textContent = "Set STRIPE_PORTAL_URL to enable self-serve billing";
      }
    }

    async function openStripePortal() {
      const portalMsg = document.getElementById("portalMsg");
      const res = await fetch("/v1/billing/portal-session", {
        method: "POST",
        headers: authHeaders(true),
        body: JSON.stringify({}),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        portalMsg.textContent = data.message || ("HTTP " + res.status);
        return;
      }
      portalMsg.innerHTML = 'Portal ready: <a class="nav-link" href="' + esc(data.url) + '" target="_blank" rel="noreferrer">' + esc(data.url) + '</a>';
      window.open(data.url, "_blank", "noopener,noreferrer");
    }

    function showDeliveryInspector(delivery) {
      const panel = document.getElementById("deliveryInspector");
      panel.hidden = false;
      document.getElementById("insDeliveryTitle").textContent = "Delivery " + delivery.id + " (" + (delivery.eventType || delivery.event?.type || "event") + ")";
      document.getElementById("insDeliveryMeta").textContent =
        "POST " + (delivery.url || "-") + " · status: " + delivery.status + " · attempts: " + delivery.attempts +
        (delivery.lastStatusCode ? (" · HTTP " + delivery.lastStatusCode) : "") +
        (delivery.lastError ? (" · error: " + delivery.lastError) : "");
      const payload = delivery.payload || delivery.event || delivery;
      document.getElementById("insDeliveryJson").textContent = JSON.stringify(payload, null, 2);
    }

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

    function selectedFeatures() {
      const feats = [];
      if (document.getElementById("featPresence").checked) feats.push("presence");
      if (document.getElementById("featThreads").checked) feats.push("threads");
      if (document.getElementById("featProposals").checked) feats.push("proposals");
      if (document.getElementById("featP2p").checked) feats.push("offline-p2p");
      return feats;
    }

    function updateSnippet() {
      const room = document.getElementById("snRoom").value.trim() || "demo-room";
      const auth = document.getElementById("snAuth").value.trim();
      const theme = document.getElementById("snTheme").value;
      const feats = selectedFeatures();
      const origin = location.origin;
      const attrs = ['server-url="' + origin + '"', 'room-id="' + room + '"'];
      if (auth) attrs.push('auth-endpoint="' + auth + '"');
      attrs.push('theme="' + theme + '"');
      if (feats.length) attrs.push('features="' + feats.join(",") + '"');
      const code = '<script type="module" src="' + origin + '/widget/index.js"><\\/script>\\n<doc-sync-editor ' + attrs.join(" ") + '></doc-sync-editor>';
      document.getElementById("snippetOut").textContent = code;
      if (previewVisible) renderLivePreview();
    }

    async function renderLivePreview() {
      const mount = document.getElementById("livePreviewMount");
      mount.hidden = !previewVisible;
      if (!previewVisible) {
        mount.innerHTML = "";
        return;
      }
      if (!widgetRegistered) {
        const mod = await import("/widget/index.js");
        mod.registerDocSyncWidget();
        widgetRegistered = true;
      }
      const room = document.getElementById("snRoom").value.trim() || "demo-room";
      const theme = document.getElementById("snTheme").value;
      const feats = selectedFeatures().join(",");
      mount.innerHTML = '<doc-sync-editor server-url="' + esc(location.origin) + '" room-id="' + esc(room) + '" actor="desk-preview" theme="' + esc(theme) + '" features="' + esc(feats) + '"></doc-sync-editor>';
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
        document.getElementById("kpiRooms").textContent = String(data.activeRooms.length || data.usage.totals.activeRooms);
        document.getElementById("kpiOps").textContent = String(data.usage.totals.opsSubmitted);
        document.getElementById("kpiWebhooks").textContent =
          data.webhooks.delivered + " / " + data.webhooks.pending + " / " + data.webhooks.deadLetters;
        document.getElementById("kpiQuota").textContent = data.quota
          ? (data.quota.plan + " (" + (data.quota.remaining.connections ?? "∞") + " left)")
          : "unlimited";
        tenantBadgeEl.textContent = data.tenant
          ? ("scope: " + data.tenant.tenantId + "/" + data.tenant.projectId + (data.tenant.admin ? " (admin)" : ""))
          : "scope: open";
        document.getElementById("updatedAt").textContent = "updated: " + new Date().toLocaleTimeString();

        const roomsBody = document.getElementById("activeRoomsBody");
        if (!data.activeRooms.length) {
          roomsBody.innerHTML = '<tr><td colspan="5" class="muted">No active rooms connected right now.</td></tr>';
        } else {
          roomsBody.innerHTML = data.activeRooms.map(r =>
            "<tr><td><strong>" + esc(r.roomId) + "</strong></td><td>" + esc(r.tenantId + "/" + r.projectId) +
            "</td><td>" + r.connections + "</td><td>" +
            r.actors.map(a => '<span class="pill" style="margin-right:4px;">' + esc(a) + "</span>").join("") +
            '</td><td><button class="ghost sm" data-inspect-room="' + esc(r.roomId) + '" type="button">Inspect Threads</button></td></tr>'
          ).join("");
          for (const btn of roomsBody.querySelectorAll("button[data-inspect-room]")) {
            btn.addEventListener("click", () => {
              document.getElementById("insRoom").value = btn.dataset.inspectRoom;
              void loadInbox();
            });
          }
        }

        lastBuckets = data.usage.buckets || [];
        lastDeliveries = data.webhooks.recent || [];
        renderQuotaCard(data.quota, data.billing);
        renderUsageChart(lastBuckets);

        const ai = data.agentTelemetry || {totalRuns: 0, activeRuns: 0, promptTokens: 0, completionTokens: 0, totalCostUsd: 0, pendingProposals: 0, activeLeases: 0, recentRuns: []};
        document.getElementById("agentStatsBadges").innerHTML =
          '<span class="pill">runs: ' + ai.totalRuns + ' (' + ai.activeRuns + ' active)</span>' +
          '<span class="pill">pending proposals: ' + ai.pendingProposals + '</span>' +
          '<span class="pill">leases: ' + ai.activeLeases + '</span>' +
          '<span class="pill">tokens: ' + (ai.promptTokens + ai.completionTokens).toLocaleString() + '</span>' +
          '<span class="pill">cost: $' + Number(ai.totalCostUsd || 0).toFixed(4) + '</span>' +
          '<span class="pill">MCP: POST /v1/mcp</span>';

        const runsBody = document.getElementById("agentRunsBody");
        if (!ai.recentRuns || !ai.recentRuns.length) {
          runsBody.innerHTML = '<tr><td colspan="8" class="muted">No AI agent runs recorded yet.</td></tr>';
        } else {
          const activeSet = new Set(["queued", "thinking", "streaming", "awaiting_review"]);
          runsBody.innerHTML = ai.recentRuns.map(r => {
            const cls = r.status === "completed" ? "status-ok" : (r.status === "cancelled" || r.status === "failed" ? "status-dlq" : "status-pending");
            const logicalRoom = r.roomId.includes(":") ? r.roomId.split(":").slice(2).join(":") : r.roomId;
            return "<tr><td><code>" + esc(r.id) + "</code></td><td><strong>" + esc(r.agentId) + '</strong><div class="muted">' + esc(r.model) + "</div></td>" +
              "<td>" + esc(logicalRoom) + "</td><td>" + esc(r.task || "-") + '</td><td><span class="' + cls + '">' + esc(r.status) + "</span></td>" +
              "<td>" + (r.promptTokens + r.completionTokens).toLocaleString() + "</td><td>$" + Number(r.costUsd || 0).toFixed(4) + "</td><td>" +
              (activeSet.has(r.status)
                ? '<button class="ghost sm" style="color:#ef4444;border-color:rgba(239,68,68,0.4);" data-cancel-run="' + esc(r.id) + '" data-cancel-room="' + esc(logicalRoom) + '" type="button">Cancel Run</button>'
                : "-") +
              "</td></tr>";
          }).join("");
          for (const btn of runsBody.querySelectorAll("button[data-cancel-run]")) {
            btn.addEventListener("click", async () => {
              const runId = btn.dataset.cancelRun;
              const room = btn.dataset.cancelRoom;
              await fetch("/v1/rooms/" + encodeURIComponent(room) + "/agent-runs/" + encodeURIComponent(runId) + "/cancel", {
                method: "POST",
                headers: authHeaders(),
              });
              void refreshDesk();
            });
          }
        }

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
          webhookBody.innerHTML = '<tr><td colspan="7" class="muted">No webhook deliveries recorded yet.</td></tr>';
        } else {
          webhookBody.innerHTML = data.webhooks.recent.map(w => {
            const cls = w.status === "delivered" ? "status-ok" : (w.status === "dead_letter" ? "status-dlq" : "status-pending");
            return "<tr><td><code>" + esc(w.id) + "</code></td><td>" + esc(w.eventType) + "</td><td>" + esc(w.roomId) +
              '</td><td><span class="' + cls + '">' + esc(w.status) + "</span></td><td>" + w.attempts + "</td><td>" +
              esc(w.lastStatusCode ?? w.lastError ?? "-") + "</td><td>" +
              '<button class="ghost sm" data-inspect-delivery="' + esc(w.id) + '" type="button">Inspect</button> ' +
              (w.status !== "delivered" ? '<button class="ghost sm" data-retry="' + esc(w.id) + '" type="button">Retry</button>' : "") +
              "</td></tr>";
          }).join("");
          for (const btn of webhookBody.querySelectorAll("button[data-inspect-delivery]")) {
            btn.addEventListener("click", async () => {
              const id = btn.dataset.inspectDelivery;
              const local = lastDeliveries.find(d => d.id === id);
              if (local) showDeliveryInspector(local);
              const r = await fetch("/v1/webhooks/deliveries/" + encodeURIComponent(id), {headers: authHeaders()});
              if (r.ok) {
                const detail = await r.json();
                if (detail.delivery) showDeliveryInspector(detail.delivery);
              }
            });
          }
          for (const btn of webhookBody.querySelectorAll("button[data-retry]")) {
            btn.addEventListener("click", async () => {
              const id = btn.dataset.retry;
              await fetch("/v1/webhooks/deliveries/" + encodeURIComponent(id) + "/retry", {method: "POST", headers: authHeaders()});
              void refreshDesk();
            });
          }
        }
        void loadWebhooks();
        void loadKeys();
        void loadAuditLogs();
      } catch (err) {
        deskErrorEl.hidden = false;
        deskErrorEl.textContent = "Failed to load desk overview: " + (err instanceof Error ? err.message : String(err));
      }
    }

    async function loadInbox() {
      const room = document.getElementById("insRoom").value.trim() || "demo-room";
      const actor = document.getElementById("insActor").value.trim() || "desk-admin";
      const filterStatus = document.getElementById("insStatusFilter").value;
      const statusEl = document.getElementById("insStatus");
      const listEl = document.getElementById("inboxList");
      try {
        activeInboxToken = "";
        const authRes = await fetch("/v1/rooms/" + encodeURIComponent(room) + "/authorize", {
          method: "POST",
          headers: authHeaders(true),
          body: JSON.stringify({actor, roles: ["read", "write"], ttlSec: 300}),
        });
        if (authRes.ok) {
          const authData = await authRes.json();
          activeInboxToken = authData.token;
          statusEl.textContent = "Viewing " + authData.scopedRoomId;
        } else if (authRes.status === 503) {
          statusEl.textContent = "Viewing room " + room + " (open mode)";
        } else {
          const err = await authRes.json().catch(() => ({}));
          throw new Error(err.message || ("authorize HTTP " + authRes.status));
        }

        const headers = activeInboxToken ? {authorization: "Bearer " + activeInboxToken} : {};
        const query = filterStatus ? ("?status=" + encodeURIComponent(filterStatus)) : "";
        const tRes = await fetch("/v1/rooms/" + encodeURIComponent(room) + "/threads" + query, {headers});
        if (!tRes.ok) throw new Error("threads HTTP " + tRes.status);
        const {threads} = await tRes.json();

        if (!threads.length) {
          listEl.innerHTML = '<div class="muted">No threads found for this filter.</div>';
          return;
        }
        listEl.innerHTML = threads.map(t =>
          '<div class="thread-card">' +
            '<div class="thread-top">' +
              '<span><strong>' + esc(t.status.toUpperCase()) + '</strong> ' + (t.anchor ? '<span class="pill">anchored</span>' : '') + '</span>' +
              '<button class="ghost sm" data-toggle-thread="' + esc(t.id) + '" data-next="' + (t.status === "open" ? "resolved" : "open") + '" type="button">' +
                (t.status === "open" ? "Resolve" : "Reopen") +
              '</button>' +
            '</div>' +
            t.comments.map(c => '<div class="comment"><strong>' + esc(c.actor) + '</strong>: ' + esc(c.body) + '</div>').join("") +
            '<form class="row" style="margin:8px 0 0;" data-reply-form="' + esc(t.id) + '">' +
              '<input class="reply-input" placeholder="Reply as ' + esc(actor) + '..." style="flex:1;" />' +
              '<button class="sm" type="submit">Reply</button>' +
            '</form>' +
          '</div>'
        ).join("");

        for (const btn of listEl.querySelectorAll("button[data-toggle-thread]")) {
          btn.addEventListener("click", async () => {
            const id = btn.dataset.toggleThread;
            const next = btn.dataset.next;
            const h = {"content-type": "application/json", ...(activeInboxToken ? {authorization: "Bearer " + activeInboxToken} : {})};
            await fetch("/v1/rooms/" + encodeURIComponent(room) + "/threads/" + encodeURIComponent(id), {
              method: "PATCH",
              headers: h,
              body: JSON.stringify({actor, status: next}),
            });
            void loadInbox();
          });
        }
        for (const form of listEl.querySelectorAll("form[data-reply-form]")) {
          form.addEventListener("submit", async e => {
            e.preventDefault();
            const id = form.dataset.replyForm;
            const input = form.querySelector(".reply-input");
            const body = input.value.trim();
            if (!body) return;
            const h = {"content-type": "application/json", ...(activeInboxToken ? {authorization: "Bearer " + activeInboxToken} : {})};
            await fetch("/v1/rooms/" + encodeURIComponent(room) + "/threads/" + encodeURIComponent(id) + "/comments", {
              method: "POST",
              headers: h,
              body: JSON.stringify({actor, body}),
            });
            void loadInbox();
          });
        }
      } catch (err) {
        statusEl.textContent = "Error: " + (err instanceof Error ? err.message : String(err));
      }
    }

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
          '</td><td><button class="ghost sm" data-test="' + esc(s.id) + '" type="button">Test</button> ' +
          '<button class="ghost sm" data-del="' + esc(s.id) + '" type="button">Delete</button></td></tr>'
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
      const events = [...document.querySelectorAll(".wh-ev:checked")].map(el => el.value);
      if (!url || !secret) {
        msgEl.textContent = "Enter both webhook URL and signing secret.";
        return;
      }
      if (!events.length) {
        msgEl.textContent = "Select at least one webhook event.";
        return;
      }
      const res = await fetch("/v1/webhooks", {
        method: "POST",
        headers: authHeaders(true),
        body: JSON.stringify({url, secret, events}),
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

    for (const id of ["snRoom", "snAuth", "snTheme", "featPresence", "featThreads", "featProposals", "featP2p"]) {
      document.getElementById(id).addEventListener("input", updateSnippet);
      document.getElementById(id).addEventListener("change", updateSnippet);
    }
    document.getElementById("copySnippetBtn").addEventListener("click", () => {
      void navigator.clipboard?.writeText(document.getElementById("snippetOut").textContent || "");
    });
    document.getElementById("togglePreviewBtn").addEventListener("click", () => {
      previewVisible = !previewVisible;
      void renderLivePreview();
    });
    async function loadKeys() {
      const body = document.getElementById("keysBody");
      try {
        const res = await fetch("/v1/keys", {headers: authHeaders()});
        if (!res.ok) return;
        const data = await res.json();
        if (!data.keys.length) {
          body.innerHTML = '<tr><td colspan="4" class="muted">No API keys configured.</td></tr>';
          return;
        }
        body.innerHTML = data.keys.map(k =>
          "<tr><td>" + esc(k.name) + "</td><td><code>" + esc(k.prefix) + "</code></td><td>" +
          (k.revokedAt ? "revoked" : "active") + "</td><td>" +
          (!k.revokedAt
            ? '<button class="ghost sm" data-rotate-key="' + esc(k.id) + '" type="button">Rotate</button> <button class="ghost sm" data-revoke-key="' + esc(k.id) + '" type="button">Revoke</button>'
            : "-") +
          "</td></tr>"
        ).join("");
        for (const btn of body.querySelectorAll("button[data-rotate-key]")) {
          btn.addEventListener("click", async () => {
            const r = await fetch("/v1/keys/" + encodeURIComponent(btn.dataset.rotateKey) + "/rotate", {method: "POST", headers: authHeaders()});
            const d = await r.json().catch(() => ({}));
            if (r.ok && d.rawKey) {
              document.getElementById("issuedKeyBanner").innerHTML = "Rotated key (copy once): <code>" + esc(d.rawKey) + "</code>";
            }
            void refreshDesk();
          });
        }
        for (const btn of body.querySelectorAll("button[data-revoke-key]")) {
          btn.addEventListener("click", async () => {
            await fetch("/v1/keys/" + encodeURIComponent(btn.dataset.revokeKey), {method: "DELETE", headers: authHeaders()});
            void refreshDesk();
          });
        }
      } catch { /* ignore */ }
    }

    async function createKey() {
      const nameEl = document.getElementById("newKeyName");
      const name = nameEl.value.trim() || "api-key";
      const res = await fetch("/v1/keys", {
        method: "POST",
        headers: authHeaders(true),
        body: JSON.stringify({name}),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.rawKey) {
        nameEl.value = "";
        document.getElementById("issuedKeyBanner").innerHTML = "New key (copy once): <code>" + esc(data.rawKey) + "</code>";
        void refreshDesk();
      }
    }

    async function runMultiAgentPipeline() {
      const roomId = (document.getElementById("pipeRoom").value || "desk-demo").trim();
      const prompt = (document.getElementById("pipePrompt").value || "").trim();
      const statusEl = document.getElementById("pipeStatus");
      if (!prompt) return;
      statusEl.textContent = "Running Writer -> Reviewer pipeline...";
      try {
        const authRes = await fetch("/v1/rooms/" + encodeURIComponent(roomId) + "/authorize", {
          method: "POST",
          credentials: "same-origin",
          headers: {"content-type": "application/json", ...authHeaders()},
          body: JSON.stringify({actor: "desk-operator", roles: ["read", "write"]}),
        });
        const authData = await authRes.json().catch(() => ({}));
        const roomHeaders = {"content-type": "application/json"};
        if (authData.token) roomHeaders.authorization = "Bearer " + authData.token;
        const pipeRes = await fetch("/v1/rooms/" + encodeURIComponent(roomId) + "/agent-pipeline", {
          method: "POST",
          headers: roomHeaders,
          body: JSON.stringify({prompt, refineOnCritique: true}),
        });
        const pipeData = await pipeRes.json().catch(() => ({}));
        if (!pipeRes.ok) {
          statusEl.textContent = "Pipeline error: " + (pipeData.message || ("HTTP " + pipeRes.status));
          return;
        }
        statusEl.textContent = "Done (" + pipeData.pipelineId + ") · verdict=" + pipeData.verdict + " · " + (pipeData.stages?.length || 0) + " stages · $" + Number(pipeData.totalCostUsd || 0).toFixed(5);
        void refreshDesk();
      } catch (err) {
        statusEl.textContent = "Pipeline failed: " + String(err);
      }
    }

    function buildAuditQuery(format) {
      const action = (document.getElementById("auditActionFilter")?.value || "").trim();
      const qs = new URLSearchParams();
      qs.set("limit", format === "csv" ? "500" : "25");
      if (action) qs.set("action", action);
      if (format) qs.set("format", format);
      return "/v1/audit-logs?" + qs.toString();
    }

    async function exportAudit(format) {
      try {
        const res = await fetch(buildAuditQuery(format), {credentials: "same-origin", headers: authHeaders()});
        if (!res.ok) return;
        const text = await res.text();
        const blob = new Blob([text], {type: format === "csv" ? "text/csv;charset=utf-8" : "application/json;charset=utf-8"});
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = format === "csv" ? "docsync-audit-logs.csv" : "docsync-audit-logs.json";
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      } catch { /* ignore */ }
    }

    async function loadAuditLogs() {
      const body = document.getElementById("auditBody");
      try {
        const res = await fetch(buildAuditQuery("json"), {credentials: "same-origin", headers: authHeaders()});
        if (!res.ok) return;
        const data = await res.json();
        if (!data.entries.length) {
          body.innerHTML = '<tr><td colspan="4" class="muted">No audit events recorded yet.</td></tr>';
          return;
        }
        body.innerHTML = data.entries.map(e =>
          "<tr><td>" + esc(new Date(e.occurredAt).toLocaleTimeString()) + "</td><td><code>" + esc(e.action) +
          "</code></td><td>" + esc(e.actor) + "</td><td>" + esc(e.targetId ?? "-") + "</td></tr>"
        ).join("");
      } catch { /* ignore */ }
    }

    async function syncSession() {
      try {
        const res = await fetch("/v1/desk/session", {credentials: "same-origin"});
        if (!res.ok) return false;
        const data = await res.json();
        const signInBtn = document.getElementById("signInBtn");
        const signOutBtn = document.getElementById("signOutBtn");
        const sessionInfo = document.getElementById("sessionInfo");
        if (data.authenticated && data.mode === "session" && data.session) {
          apiKeyEl.hidden = true;
          signInBtn.hidden = true;
          sessionInfo.hidden = false;
          sessionInfo.textContent = "session: " + data.session.tenantId + "/" + data.session.projectId + " (" + data.session.name + ")";
          signOutBtn.hidden = false;
          return true;
        }
        if (data.authenticated && data.mode === "open") {
          apiKeyEl.hidden = true;
          signInBtn.hidden = true;
          sessionInfo.hidden = false;
          sessionInfo.textContent = "session: open mode";
          signOutBtn.hidden = true;
          return true;
        }
        apiKeyEl.hidden = false;
        signInBtn.hidden = false;
        sessionInfo.hidden = true;
        signOutBtn.hidden = true;
        return false;
      } catch {
        return false;
      }
    }

    async function signIn() {
      const apiKey = apiKeyEl.value.trim();
      if (!apiKey) {
        deskErrorEl.hidden = false;
        deskErrorEl.textContent = "Enter a valid Tenant API Key to sign in.";
        return;
      }
      deskErrorEl.hidden = true;
      const res = await fetch("/v1/desk/login", {
        method: "POST",
        credentials: "same-origin",
        headers: {"content-type": "application/json"},
        body: JSON.stringify({apiKey}),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        deskErrorEl.hidden = false;
        deskErrorEl.textContent = "Sign in failed: " + (data.message || ("HTTP " + res.status));
        return;
      }
      apiKeyEl.value = "";
      await syncSession();
      void refreshDesk();
    }

    async function signOut() {
      await fetch("/v1/desk/logout", {method: "POST", credentials: "same-origin"});
      await syncSession();
      deskErrorEl.hidden = false;
      deskErrorEl.textContent = "Signed out. Enter an API key to sign in again.";
    }

    document.getElementById("signInBtn").addEventListener("click", () => { void signIn(); });
    document.getElementById("signOutBtn").addEventListener("click", () => { void signOut(); });
    document.getElementById("createKeyBtn").addEventListener("click", () => { void createKey(); });
    document.getElementById("addWebhookBtn").addEventListener("click", () => { void addWebhook(); });
    document.getElementById("stripePortalBtn").addEventListener("click", () => { void openStripePortal(); });
    document.getElementById("chartMetric").addEventListener("change", () => { renderUsageChart(lastBuckets); });
    document.getElementById("copyDeliveryBtn").addEventListener("click", () => {
      void navigator.clipboard?.writeText(document.getElementById("insDeliveryJson").textContent || "");
    });
    document.getElementById("closeDeliveryBtn").addEventListener("click", () => {
      document.getElementById("deliveryInspector").hidden = true;
    });
    document.getElementById("refreshBtn").addEventListener("click", refreshDesk);
    document.getElementById("runPipelineBtn").addEventListener("click", () => { void runMultiAgentPipeline(); });
    document.getElementById("auditFilterBtn").addEventListener("click", () => { void loadAuditLogs(); });
    document.getElementById("exportAuditCsvBtn").addEventListener("click", () => { void exportAudit("csv"); });
    document.getElementById("exportAuditJsonBtn").addEventListener("click", () => { void exportAudit("json"); });
    document.getElementById("mintBtn").addEventListener("click", loadInbox);
    document.getElementById("insStatusFilter").addEventListener("change", loadInbox);

    setInterval(() => {
      if (document.getElementById("autoRefresh").checked) {
        void refreshDesk();
      }
    }, 3000);

    updateSnippet();
    void syncSession().then(() => refreshDesk());
  </script>
</body>
</html>`;
}
