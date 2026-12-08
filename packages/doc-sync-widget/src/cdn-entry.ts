/**
 * Standalone browser CDN entry point (`GET /cdn/v1/doc-sync-widget.js`).
 * Auto-registers `<doc-sync-editor>`, `<doc-sync-canvas>`, and `<doc-sync-sheet>`
 * so any web page can embed multi-modal collaboration with a single `<script type="module">` tag.
 */
export * from "./index.ts";
import {registerDocSyncCanvas, registerDocSyncSheet, registerDocSyncWidget} from "./index.ts";

registerDocSyncWidget();
registerDocSyncCanvas();
registerDocSyncSheet();
