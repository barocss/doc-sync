import {NextResponse} from "next/server";

interface TokenRequestBody {
    roomId?: string;
    actor?: string;
}

/**
 * Delegated Room JWT endpoint for `<doc-sync-editor auth-endpoint="/api/docsync-token">`.
 * Keeps `DOC_SYNC_API_KEY` strictly on the server while minting short-lived, room-scoped JWTs.
 */
export async function POST(request: Request): Promise<Response> {
    const serverUrl = (process.env.DOC_SYNC_SERVER_URL ?? "http://localhost:8080").replace(/\/+$/, "");
    const apiKey = process.env.DOC_SYNC_API_KEY;
    if (!apiKey) {
        return NextResponse.json(
            {error: "DOC_SYNC_API_KEY is not configured on the host server"},
            {status: 500},
        );
    }

    let body: TokenRequestBody;
    try {
        body = (await request.json()) as TokenRequestBody;
    } catch {
        return NextResponse.json({error: "Invalid JSON payload"}, {status: 400});
    }

    const roomId = typeof body.roomId === "string" ? body.roomId.trim() : "";
    if (!roomId) {
        return NextResponse.json({error: "roomId is required"}, {status: 400});
    }

    // In production, replace with your authenticated session user (e.g. NextAuth / Clerk / Lucia).
    const actor = typeof body.actor === "string" && body.actor.trim() ? body.actor.trim() : "nextjs-user";

    const upstream = await fetch(`${serverUrl}/v1/rooms/${encodeURIComponent(roomId)}/authorize`, {
        method: "POST",
        headers: {
            "content-type": "application/json",
            authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
            actor,
            roles: ["read", "write"],
            ttlSeconds: 3600,
        }),
        cache: "no-store",
    });

    const data = (await upstream.json().catch(() => ({}))) as Record<string, unknown>;
    if (!upstream.ok) {
        return NextResponse.json(
            {error: data.error ?? "authorize_failed", message: data.message ?? "Could not mint room JWT"},
            {status: upstream.status},
        );
    }

    return NextResponse.json({
        token: data.token,
        expiresAt: data.expiresAt,
        roomId,
        actor,
    });
}
