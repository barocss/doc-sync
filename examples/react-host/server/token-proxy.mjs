import http from "node:http";

/**
 * Minimal zero-dependency Node 22+ token proxy for React/Vue Vite host apps.
 * Exposes `POST /api/docsync-token` so `DOC_SYNC_API_KEY` stays strictly server-side.
 */
export function createTokenProxyServer(options = {}) {
    const serverUrl = (options.serverUrl ?? process.env.DOC_SYNC_SERVER_URL ?? "http://localhost:8080").replace(/\/+$/, "");
    const apiKey = options.apiKey ?? process.env.DOC_SYNC_API_KEY ?? "sk_admin_local_dev";
    const fetchImpl = options.fetchImpl ?? fetch;

    return http.createServer(async (req, res) => {
        if (req.method === "OPTIONS") {
            res.writeHead(204, {
                "access-control-allow-origin": "*",
                "access-control-allow-methods": "POST, OPTIONS",
                "access-control-allow-headers": "content-type",
            });
            res.end();
            return;
        }
        if (req.method !== "POST" || req.url !== "/api/docsync-token") {
            res.writeHead(404, {"content-type": "application/json"});
            res.end(JSON.stringify({error: "not_found"}));
            return;
        }

        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        let body;
        try {
            body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        } catch {
            res.writeHead(400, {"content-type": "application/json"});
            res.end(JSON.stringify({error: "invalid_json"}));
            return;
        }

        const roomId = typeof body.roomId === "string" ? body.roomId.trim() : "";
        if (!roomId) {
            res.writeHead(400, {"content-type": "application/json"});
            res.end(JSON.stringify({error: "roomId_required"}));
            return;
        }
        const actor = typeof body.actor === "string" && body.actor.trim() ? body.actor.trim() : "host-user";

        const upstream = await fetchImpl(`${serverUrl}/v1/rooms/${encodeURIComponent(roomId)}/authorize`, {
            method: "POST",
            headers: {
                "content-type": "application/json",
                authorization: `Bearer ${apiKey}`,
            },
            body: JSON.stringify({actor, roles: ["read", "write"], ttlSeconds: 3600}),
        });
        const payload = await upstream.json().catch(() => ({}));
        res.writeHead(upstream.status, {"content-type": "application/json", "cache-control": "no-store"});
        res.end(JSON.stringify(upstream.ok ? {token: payload.token, expiresAt: payload.expiresAt, roomId, actor} : payload));
    });
}

if (import.meta.url === `file://${process.argv[1]}`) {
    const port = Number(process.env.TOKEN_PROXY_PORT ?? "4010");
    const server = createTokenProxyServer();
    server.listen(port, "127.0.0.1", () => {
        console.log(`[react-host] token proxy listening on http://127.0.0.1:${port}/api/docsync-token`);
    });
}
