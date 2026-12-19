import {extractBearerToken} from "@barocss/doc-sync/server";
import type {AgentPolicy, AuthContext, AuthRequest, Authenticator, DocumentRole} from "@barocss/doc-sync/server";

const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder();
const VALID_ROLES = new Set<DocumentRole>(["read", "write", "admin"]);

export interface RoomJwtHeader {
    alg: "HS256";
    typ: "JWT";
    kid?: string;
}

export interface RoomJwtClaims {
    iss?: string;
    /** Authenticated actor identifier. */
    sub: string;
    /** Tenant identifier. */
    tid: string;
    /** Project identifier within the tenant. */
    pid: string;
    /** Allowed room identifier, or `"*"` for any room within the project. */
    rid: string;
    /** Granted document roles (`read`, `write`, `admin`). */
    roles: DocumentRole[];
    /** Issued-at Unix timestamp in seconds. */
    iat: number;
    /** Expiration Unix timestamp in seconds. */
    exp: number;
    /** Optional unique token identifier. */
    jti?: string;
    /** Optional AI agent least-privilege guardrail policy. */
    agentPolicy?: AgentPolicy;
}

export interface SignRoomJwtOptions {
    /** HMAC-SHA256 signing secret. */
    secret: string;
    /** Optional key ID placed in the JWT header for zero-downtime key rotation. */
    kid?: string;
    /** Optional issuer (`iss`) claim. */
    issuer?: string;
    /** Actor identifier (`sub`). */
    actor: string;
    /** Tenant identifier (`tid`). */
    tenantId: string;
    /** Project identifier (`pid`). */
    projectId: string;
    /** Room identifier (`rid`), or `"*"` for wildcard access within the project. */
    roomId: string;
    /** Granted document roles. */
    roles: readonly DocumentRole[];
    /** Token lifetime in seconds (default: 900 = 15 minutes). */
    ttlSec?: number;
    /** Optional deterministic current Unix timestamp in seconds (defaults to `Math.floor(Date.now() / 1000)`). */
    nowSec?: number;
    /** Optional unique token identifier (`jti`). */
    jti?: string;
    /** Optional AI agent least-privilege guardrail policy embedded in the Room JWT. */
    agentPolicy?: AgentPolicy;
}

export interface VerifyRoomJwtOptions {
    /** Single HMAC-SHA256 secret (used when `secrets` is omitted). */
    secret?: string;
    /** Map of `kid -> secret` for zero-downtime key rotation. */
    secrets?: Readonly<Record<string, string>>;
    /** Expected issuer (`iss`) when issuer enforcement is desired. */
    issuer?: string;
    /** Allowed clock skew in seconds when checking `exp` / `iat` (default: 5). */
    clockSkewSec?: number;
    /** Optional deterministic clock callback returning Unix seconds. */
    nowSec?: () => number;
}

/** Format a tenant- and project-scoped document key that prevents cross-tenant collisions. */
export function formatScopedDocId(tenantId: string, projectId: string, roomId: string): string {
    if (!tenantId || tenantId.includes(":")) throw new Error("Invalid tenantId");
    if (!projectId || projectId.includes(":")) throw new Error("Invalid projectId");
    if (!roomId) throw new Error("Invalid roomId");
    return `${tenantId}:${projectId}:${roomId}`;
}

function bytesToBase64Url(bytes: Uint8Array): string {
    let binary = "";
    for (let i = 0; i < bytes.length; i += 1) {
        binary += String.fromCharCode(bytes[i]);
    }
    return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlToBytes(input: string): Uint8Array | null {
    if (!/^[A-Za-z0-9_-]+$/.test(input)) return null;
    const padded = input.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (input.length % 4)) % 4);
    try {
        const binary = atob(padded);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i += 1) {
            bytes[i] = binary.charCodeAt(i);
        }
        return bytes;
    } catch {
        return null;
    }
}

async function importHmacKey(secret: string, usages: ("sign" | "verify")[]): Promise<CryptoKey> {
    if (!secret) throw new Error("JWT secret must be a non-empty string");
    return crypto.subtle.importKey(
        "raw",
        UTF8_ENCODER.encode(secret),
        {name: "HMAC", hash: "SHA-256"},
        false,
        usages,
    );
}

/** Sign a short-lived HS256 Room JWT using standard Web Crypto (Node 22+ and Cloudflare Workers). */
export async function signRoomJwt(options: SignRoomJwtOptions): Promise<{
    token: string;
    claims: RoomJwtClaims;
    scopedDocId: string;
}> {
    if (!options.actor) throw new Error("actor must be non-empty");
    if (!options.tenantId || options.tenantId.includes(":")) throw new Error("tenantId must be non-empty and cannot contain ':'");
    if (!options.projectId || options.projectId.includes(":")) throw new Error("projectId must be non-empty and cannot contain ':'");
    if (!options.roomId) throw new Error("roomId must be non-empty");
    if (!Array.isArray(options.roles) || options.roles.length === 0 || options.roles.some(r => !VALID_ROLES.has(r))) {
        throw new Error("roles must contain at least one valid DocumentRole");
    }

    const ttlSec = options.ttlSec ?? 900;
    if (!Number.isSafeInteger(ttlSec) || ttlSec < 1) {
        throw new Error("ttlSec must be a positive safe integer");
    }
    const iat = options.nowSec ?? Math.floor(Date.now() / 1000);
    const exp = iat + ttlSec;

    const header: RoomJwtHeader = {
        alg: "HS256",
        typ: "JWT",
        ...(options.kid ? {kid: options.kid} : {}),
    };
    const claims: RoomJwtClaims = {
        ...(options.issuer ? {iss: options.issuer} : {}),
        sub: options.actor,
        tid: options.tenantId,
        pid: options.projectId,
        rid: options.roomId,
        roles: [...new Set(options.roles)],
        iat,
        exp,
        ...(options.jti ? {jti: options.jti} : {}),
        ...(options.agentPolicy ? {agentPolicy: options.agentPolicy} : {}),
    };

    const encodedHeader = bytesToBase64Url(UTF8_ENCODER.encode(JSON.stringify(header)));
    const encodedPayload = bytesToBase64Url(UTF8_ENCODER.encode(JSON.stringify(claims)));
    const signingInput = `${encodedHeader}.${encodedPayload}`;

    const key = await importHmacKey(options.secret, ["sign"]);
    const signatureBuffer = await crypto.subtle.sign("HMAC", key, UTF8_ENCODER.encode(signingInput));
    const encodedSig = bytesToBase64Url(new Uint8Array(signatureBuffer));

    return {
        token: `${signingInput}.${encodedSig}`,
        claims,
        scopedDocId: options.roomId === "*"
            ? `${options.tenantId}:${options.projectId}:*`
            : formatScopedDocId(options.tenantId, options.projectId, options.roomId),
    };
}

/** Verify an HS256 Room JWT and return its validated claims, or `null` if invalid/expired. */
export async function verifyRoomJwt(token: string, options: VerifyRoomJwtOptions): Promise<RoomJwtClaims | null> {
    if (typeof token !== "string") return null;
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const [encodedHeader, encodedPayload, encodedSig] = parts;

    const headerBytes = base64UrlToBytes(encodedHeader);
    const payloadBytes = base64UrlToBytes(encodedPayload);
    const sigBytes = base64UrlToBytes(encodedSig);
    if (!headerBytes || !payloadBytes || !sigBytes) return null;

    let header: unknown;
    let payload: unknown;
    try {
        header = JSON.parse(UTF8_DECODER.decode(headerBytes));
        payload = JSON.parse(UTF8_DECODER.decode(payloadBytes));
    } catch {
        return null;
    }

    if (!header || typeof header !== "object" || Array.isArray(header)) return null;
    const h = header as Record<string, unknown>;
    if (h.alg !== "HS256" || (h.typ !== undefined && h.typ !== "JWT")) return null;

    const kid = typeof h.kid === "string" ? h.kid : undefined;
    const secret = kid && options.secrets ? options.secrets[kid] : options.secret;
    if (!secret) return null;

    const key = await importHmacKey(secret, ["verify"]);
    const signatureValid = await crypto.subtle.verify(
        "HMAC",
        key,
        sigBytes,
        UTF8_ENCODER.encode(`${encodedHeader}.${encodedPayload}`),
    );
    if (!signatureValid) return null;

    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
    const p = payload as Record<string, unknown>;
    if (
        typeof p.sub !== "string" || !p.sub ||
        typeof p.tid !== "string" || !p.tid || p.tid.includes(":") ||
        typeof p.pid !== "string" || !p.pid || p.pid.includes(":") ||
        typeof p.rid !== "string" || !p.rid ||
        typeof p.iat !== "number" || !Number.isFinite(p.iat) ||
        typeof p.exp !== "number" || !Number.isFinite(p.exp) ||
        !Array.isArray(p.roles) || p.roles.length === 0 ||
        p.roles.some(r => typeof r !== "string" || !VALID_ROLES.has(r as DocumentRole))
    ) {
        return null;
    }
    if (options.issuer !== undefined && p.iss !== options.issuer) return null;

    const now = options.nowSec ? options.nowSec() : Math.floor(Date.now() / 1000);
    const skew = options.clockSkewSec ?? 5;
    if (now - skew >= p.exp) return null;
    if (p.iat > now + skew) return null;

    return {
        ...(typeof p.iss === "string" ? {iss: p.iss} : {}),
        sub: p.sub,
        tid: p.tid,
        pid: p.pid,
        rid: p.rid,
        roles: p.roles as DocumentRole[],
        iat: p.iat,
        exp: p.exp,
        ...(typeof p.jti === "string" ? {jti: p.jti} : {}),
        ...(p.agentPolicy && typeof p.agentPolicy === "object" && !Array.isArray(p.agentPolicy)
            ? {agentPolicy: p.agentPolicy as AgentPolicy}
            : {}),
    };
}

/**
 * Create an `Authenticator` backed by HS256 Room JWTs that enforces room access
 * and populates `tenantId`, `projectId`, and `scopedDocId` on `AuthContext`.
 */
export function createJwtAuthenticator(options: VerifyRoomJwtOptions): Authenticator {
    if (!options.secret && (!options.secrets || Object.keys(options.secrets).length === 0)) {
        throw new Error("createJwtAuthenticator requires secret or secrets");
    }
    return {
        async authenticate(req: AuthRequest): Promise<AuthContext | null> {
            const candidate = extractBearerToken(req.authorization)
                ?? (typeof req.token === "string" && req.token ? req.token : null);
            if (!candidate) return null;

            const claims = await verifyRoomJwt(candidate, options);
            if (!claims) return null;

            if (claims.rid !== "*" && claims.rid !== req.docId) return null;

            const effectiveRoles = claims.agentPolicy?.mode === "propose_only"
                ? new Set<DocumentRole>(claims.roles.filter(r => r !== "write" && r !== "admin"))
                : new Set<DocumentRole>(claims.roles);
            if (effectiveRoles.size === 0) effectiveRoles.add("read");
            return {
                actor: claims.sub,
                docId: req.docId,
                roles: effectiveRoles,
                tenantId: claims.tid,
                projectId: claims.pid,
                scopedDocId: formatScopedDocId(claims.tid, claims.pid, req.docId),
                ...(claims.agentPolicy ? {agentPolicy: claims.agentPolicy} : {}),
            };
        },
    };
}
