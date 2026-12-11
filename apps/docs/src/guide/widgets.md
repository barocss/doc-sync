# Drop-in widgets (`@barocss/doc-sync-widget`)

`@barocss/doc-sync-widget` provides Shadow DOM Web Components and a headless AI collaboration client on top of `@barocss/doc-sync`. Use it when you want collaborative docs, whiteboards, or spreadsheets in React, Vue, Next.js, or plain HTML without building a custom editor binding first.

## Install

```sh
npm install @barocss/doc-sync @barocss/doc-sync-widget
```

Required peer dependency: `@barocss/doc-sync` (`^0.2.0`).

## Embed in HTML

The package also builds a single-file CDN bundle (`dist/cdn.js`, ~91 KB gzipped, zero runtime framework dependencies) that registers `<doc-sync-editor>`, `<doc-sync-canvas>`, and `<doc-sync-sheet>`:

```html
<script src="https://docsync.cloud/cdn/v1/doc-sync-widget.js"></script>
<doc-sync-editor
  server-url="https://docsync.cloud"
  room-id="launch-spec"
  auth-endpoint="/api/docsync-token"
  theme="auto"
  features="presence,threads,proposals,versions"
></doc-sync-editor>
```

For self-hosted deployments, replace `https://docsync.cloud` with your own `apps/cloud-server` or `apps/cloudflare-worker` origin.

### Multi-modal components

| Custom element | Domain | Highlights |
| --- | --- | --- |
| `<doc-sync-editor>` | Collaborative rich text | Shadow DOM isolation, Presence avatars, Rich-Text marks, CRDT selection anchors, anchor-bound comment threads, AI Track-Changes proposals, inline Ask AI bar, and Version snapshots |
| `<doc-sync-canvas>` | Collaborative whiteboard | Synchronized multi-peer canvas objects and live Presence cursors |
| `<doc-sync-sheet>` | Collaborative spreadsheet | Multi-peer cell editing with structural row/column synchronization |

## Programmatic controller and offline-P2P mode

Use `DocSyncWidgetController` directly when driving a custom UI or running in `offline-p2p` mode without a central server:

```ts
import {
    DocSyncWidgetController,
    registerDocSyncWidget,
} from "@barocss/doc-sync-widget";

registerDocSyncWidget();

const controller = new DocSyncWidgetController({
    roomId: "offline-note",
    actor: "alice",
    features: ["offline-p2p"],
});
controller.connect();
controller.applyTextDiff("Hello DocSync");
controller.toggleMark("bold", 0, 5);
```

## Headless AI collaboration client

If you already mount ProseMirror, Tiptap, Slate, or Lexical, import `createDocSyncAiClient` (from `@barocss/doc-sync-widget` or `@barocss/doc-sync-widget/ai-client`) to connect your existing editor to room-scoped AI proposals, cooperative section leases, and version snapshots:

```ts
import {createDocSyncAiClient} from "@barocss/doc-sync-widget";

const ai = createDocSyncAiClient({
    serverUrl: "https://docsync.cloud",
    roomId: "contract-1",
    actor: "alice",
    authEndpoint: "/api/docsync-token",
});

const {proposal} = await ai.askAi("Tighten this intro paragraph", {
    originalText: "Old intro",
});
await ai.acceptProposal(proposal.id, "Approved");
await ai.createVersion("Updated intro text", "Post-AI snapshot");
```

## Server and edge templates

- **Managed cloud domain**: `https://docsync.cloud` (with optional `sync.docsync.cloud` and `cdn.docsync.cloud` custom routes).
- **Node.js + PostgreSQL**: `apps/cloud-server` provides Room JWT authorization (`/v1/rooms/:roomId/authorize`), WebSocket CRDT rooms, SSE room event streams, Hosted HTTP MCP (`/v1/mcp`), AI proposals/leases/Kill-Switch, Stripe billing webhooks, and the `/desk` admin console.
- **Cloudflare Workers + Durable Objects**: `apps/cloudflare-worker` deploys an edge sandbox with live `/demo`, `/ws`, `/cdn/v1/doc-sync-widget.js`, `/v1/rooms/:id/ask-ai`, and `/v1/mcp` parity.
- **Host framework starters**: See `examples/nextjs-host`, `examples/react-host`, and `examples/vue-host` in the repository for delegated Room JWT proxy integration.

See [Packages and engines](./packages) for the complete 11-package dependency graph and [Editor integrations](./editors) to compare native editor bindings against drop-in widgets.
