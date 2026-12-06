# @barocss/doc-sync-widget

One-line Shadow DOM Web Component (`<doc-sync-editor>`) for live collaborative editing, Presence avatars, Rich-Text marks, CRDT selection anchors, anchor-bound comment threads, and `offline-p2p` mode.

## Installation

```bash
npm install @barocss/doc-sync @barocss/doc-sync-widget
```

Requires peer dependency `@barocss/doc-sync` (`^0.1.1`).

## Quick Start

```html
<script type="module" src="https://your-server.example/widget/index.js"></script>
<doc-sync-editor
  server-url="https://your-server.example"
  room-id="contract-1"
  auth-endpoint="/api/docsync-token"
  theme="auto"
  features="presence,threads,proposals"
></doc-sync-editor>
```

## Programmatic Usage

```ts
import {DocSyncWidgetController, registerDocSyncWidget, renderEmbedSnippet} from "@barocss/doc-sync-widget";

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

## Headless AI Collaboration SDK (TipTap / ProseMirror / Lexical / React / Vue)

```ts
import {createDocSyncAiClient} from "@barocss/doc-sync-widget";

const ai = createDocSyncAiClient({
  serverUrl: "https://your-server.example",
  roomId: "contract-1",
  actor: "alice",
  authEndpoint: "/api/docsync-token",
});

const {proposal} = await ai.askAi("Tighten this intro paragraph", {originalText: "Old intro"});
await ai.acceptProposal(proposal.id, "Approved");
await ai.createVersion("Updated intro text", "Post-AI snapshot");
```

See [SaaS Quickstart](../../docs/saas-quickstart.md), [Product Blueprint](../../docs/product-blueprint.md), and [Deployment Guide](../../docs/deploy.md).
