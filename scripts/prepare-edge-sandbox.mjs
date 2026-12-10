#!/usr/bin/env node
/**
 * Stages the single-file `@barocss/doc-sync-widget` CDN bundle into
 * `apps/cloudflare-worker/public/cdn/v1/doc-sync-widget.js` so `wrangler dev` / `wrangler deploy`
 * serves both the interactive Edge Sandbox (`GET /`, `GET /demo`) and the embeddable widget script.
 */
import {copyFileSync, existsSync, mkdirSync, readFileSync} from "node:fs";
import {dirname, resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {gzipSync} from "node:zlib";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, "..");

const source = resolve(root, "packages/doc-sync-widget/dist/cdn.js");
const target = resolve(root, "apps/cloudflare-worker/public/cdn/v1/doc-sync-widget.js");

if (!existsSync(source)) {
    console.error(`Missing built widget CDN bundle at ${source}. Run "npm run build" first.`);
    process.exit(1);
}

mkdirSync(dirname(target), {recursive: true});
copyFileSync(source, target);

const raw = readFileSync(target);
const gz = gzipSync(raw);
console.log(
    `Staged Edge Sandbox widget bundle -> apps/cloudflare-worker/public/cdn/v1/doc-sync-widget.js ` +
    `(${(raw.byteLength / 1024).toFixed(1)} KB raw, ${(gz.byteLength / 1024).toFixed(1)} KB gzip)`,
);
