import test from "node:test";
import assert from "node:assert/strict";
import type {AddressInfo} from "node:net";
import {createCloudServer} from "../../apps/cloud-server/src/server.ts";
import {DocSyncWidgetController} from "../../packages/doc-sync-widget/src/index.ts";
import {createTokenProxyServer as createReactTokenProxy} from "../react-host/server/token-proxy.mjs";
import {createTokenProxyServer as createVueTokenProxy} from "../vue-host/server/token-proxy.mjs";

async function waitFor(predicate: () => boolean, timeoutMs = 2500): Promise<void> {
    const start = Date.now();
    while (!predicate()) {
        if (Date.now() - start > timeoutMs) throw new Error("Timed out waiting for condition");
        await new Promise(resolve => setTimeout(resolve, 15));
    }
}

async function listenProxy(server: ReturnType<typeof createReactTokenProxy>): Promise<{url: string; close: () => Promise<void>}> {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address() as AddressInfo;
    return {
        url: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise<void>((resolve, reject) => server.close(err => (err ? reject(err) : resolve()))),
    };
}

test("React & Vue host token proxies mint delegated Room JWTs and sync two DocSyncWidgetControllers", async () => {
    const cloud = await createCloudServer({
        jwtSecret: "host-starter-e2e-secret",
        apiKeys: [{key: "sk_live_starter", tenantId: "starter", projectId: "demo"}],
    });
    const bound = await cloud.listen(0, "127.0.0.1");

    const reactProxy = await listenProxy(createReactTokenProxy({serverUrl: bound.url, apiKey: "sk_live_starter"}));
    const vueProxy = await listenProxy(createVueTokenProxy({serverUrl: bound.url, apiKey: "sk_live_starter"}));

    const reactClient = new DocSyncWidgetController({
        serverUrl: bound.url,
        roomId: "starter-shared-doc",
        actor: "react-user",
        actorName: "React Host",
        authEndpoint: `${reactProxy.url}/api/docsync-token`,
    });
    const vueClient = new DocSyncWidgetController({
        serverUrl: bound.url,
        roomId: "starter-shared-doc",
        actor: "vue-user",
        actorName: "Vue Host",
        authEndpoint: `${vueProxy.url}/api/docsync-token`,
    });

    try {
        // Error handling checks
        const missingRoom = await fetch(`${reactProxy.url}/api/docsync-token`, {
            method: "POST",
            headers: {"content-type": "application/json"},
            body: JSON.stringify({actor: "alice"}),
        });
        assert.equal(missingRoom.status, 400);

        const notFound = await fetch(`${vueProxy.url}/unknown`, {method: "GET"});
        assert.equal(notFound.status, 404);

        // Live sync across React host proxy & Vue host proxy
        reactClient.connect();
        vueClient.connect();
        await waitFor(() => cloud.handler.connectionCount === 2);
        await new Promise(resolve => setTimeout(resolve, 40));

        reactClient.applyTextDiff("Synced from React host");
        await waitFor(() => vueClient.getState().text === "Synced from React host");

        vueClient.applyTextDiff("Synced from React host + Vue host!");
        await waitFor(() => reactClient.getState().text === "Synced from React host + Vue host!");
    } finally {
        reactClient.disconnect();
        vueClient.disconnect();
        await reactProxy.close();
        await vueProxy.close();
        await cloud.close();
    }
});
