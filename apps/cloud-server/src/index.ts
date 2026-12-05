import type {StaticTokenGrant} from "../../../packages/doc-sync/src/server/index.ts";
import {createCloudServer} from "./server.ts";

function parseTokens(raw: string | undefined): StaticTokenGrant[] | undefined {
    if (!raw || !raw.trim()) return undefined;
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) {
        throw new Error("DOC_SYNC_TOKENS must be a JSON array of StaticTokenGrant objects");
    }
    return parsed as StaticTokenGrant[];
}

const port = Number(process.env.PORT ?? "8080");
const host = process.env.HOST ?? "0.0.0.0";
const databaseUrl = process.env.DATABASE_URL?.trim() || undefined;
const tokens = parseTokens(process.env.DOC_SYNC_TOKENS);
const compactEvery = process.env.COMPACT_EVERY ? Number(process.env.COMPACT_EVERY) : 64;

const app = await createCloudServer({
    databaseUrl,
    tokens,
    compactEvery,
});

const bound = await app.listen(port, host);
console.log(`[doc-sync-cloud] listening on ${bound.url} (ws: ${bound.wsUrl}, storage: ${app.storageKind})`);

const shutdown = async (signal: string) => {
    console.log(`[doc-sync-cloud] received ${signal}, shutting down...`);
    await app.close();
    process.exit(0);
};

process.on("SIGTERM", () => { void shutdown("SIGTERM"); });
process.on("SIGINT", () => { void shutdown("SIGINT"); });
