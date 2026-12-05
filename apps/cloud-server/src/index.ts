import {parseCloudServerEnv} from "./env.ts";
import {createCloudServer} from "./server.ts";

const {port, host, options} = parseCloudServerEnv(process.env);
const app = await createCloudServer(options);

const bound = await app.listen(port, host);
console.log(
    `[doc-sync-cloud] listening on ${bound.url} (ws: ${bound.wsUrl}, storage: ${app.storageKind}, auth: ${app.authMode}, billing: ${app.billing ? "stripe" : "off"})`,
);

const shutdown = async (signal: string) => {
    console.log(`[doc-sync-cloud] received ${signal}, shutting down...`);
    await app.close();
    process.exit(0);
};

process.on("SIGTERM", () => { void shutdown("SIGTERM"); });
process.on("SIGINT", () => { void shutdown("SIGINT"); });
