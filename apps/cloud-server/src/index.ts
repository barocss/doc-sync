import type {StaticTokenGrant} from "../../../packages/doc-sync/src/server/index.ts";
import {createCloudServer} from "./server.ts";
import type {TenantApiKeyConfig} from "./server.ts";

function parseJsonArray<T>(raw: string | undefined, envName: string): T[] | undefined {
    if (!raw || !raw.trim()) return undefined;
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) {
        throw new Error(`${envName} must be a JSON array`);
    }
    return parsed as T[];
}

const port = Number(process.env.PORT ?? "8080");
const host = process.env.HOST ?? "0.0.0.0";
const databaseUrl = process.env.DATABASE_URL?.trim() || undefined;
const jwtSecret = process.env.DOC_SYNC_JWT_SECRET?.trim() || undefined;
const jwtIssuer = process.env.DOC_SYNC_JWT_ISSUER?.trim() || undefined;
const apiKeys = parseJsonArray<TenantApiKeyConfig>(process.env.DOC_SYNC_API_KEYS, "DOC_SYNC_API_KEYS");
const tokens = parseJsonArray<StaticTokenGrant>(process.env.DOC_SYNC_TOKENS, "DOC_SYNC_TOKENS");
const compactEvery = process.env.COMPACT_EVERY ? Number(process.env.COMPACT_EVERY) : 64;

const app = await createCloudServer({
    databaseUrl,
    jwtSecret,
    jwtIssuer,
    apiKeys,
    tokens,
    compactEvery,
});

const bound = await app.listen(port, host);
console.log(
    `[doc-sync-cloud] listening on ${bound.url} (ws: ${bound.wsUrl}, storage: ${app.storageKind}, auth: ${app.authMode})`,
);

const shutdown = async (signal: string) => {
    console.log(`[doc-sync-cloud] received ${signal}, shutting down...`);
    await app.close();
    process.exit(0);
};

process.on("SIGTERM", () => { void shutdown("SIGTERM"); });
process.on("SIGINT", () => { void shutdown("SIGINT"); });
