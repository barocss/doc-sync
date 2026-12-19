import type {WidgetAnchorRange, WidgetLease, WidgetProposal, WidgetVersion} from "./controller.ts";
import {isTokenExpiringSoon} from "./controller.ts";

export interface DocSyncAiRun {
    id: string;
    roomId: string;
    agentId: string;
    model: string;
    task: string;
    status: "queued" | "thinking" | "streaming" | "awaiting_review" | "completed" | "failed" | "cancelled";
    promptTokens: number;
    completionTokens: number;
    costUsd: number;
    startedAt: number;
    finishedAt: number | null;
}

export interface DocSyncAiClientOptions {
    serverUrl: string;
    roomId: string;
    actor?: string;
    /** Optional pre-issued Room JWT. */
    token?: string;
    /** Optional host backend URL returning `{ token }` for delegated Room JWT auth. */
    authEndpoint?: string;
    /** Optional custom fetch implementation (defaults to `globalThis.fetch`). */
    fetchImpl?: typeof fetch;
}

export interface DocSyncRoomEventPayload {
    id: string;
    type: string;
    roomId: string;
    occurredAt: number;
    data: Record<string, unknown>;
}

/**
 * Zero-dependency headless AI Collaboration SDK for teams embedding DocSync's
 * AI Proposals, Cooperative Leases, Ask AI, Time-Travel Versions, Agent Run Kill-Switch,
 * and Real-Time SSE Events into existing TipTap, ProseMirror, Slate, Lexical, React, or Vue editors.
 */
export class DocSyncAiClient {
    readonly serverUrl: string;
    readonly roomId: string;
    readonly actor: string;
    private readonly authEndpoint?: string;
    private readonly fetchImpl: typeof fetch;
    private activeToken?: string;

    constructor(options: DocSyncAiClientOptions) {
        if (!options.serverUrl?.trim()) throw new Error("DocSyncAiClient requires serverUrl");
        if (!options.roomId?.trim()) throw new Error("DocSyncAiClient requires roomId");
        this.serverUrl = options.serverUrl.replace(/\/+$/, "");
        this.roomId = options.roomId.trim();
        this.actor = options.actor?.trim() || "editor-user";
        this.authEndpoint = options.authEndpoint;
        this.activeToken = options.token;
        this.fetchImpl = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
    }

    async resolveToken(forceRefresh = false): Promise<string> {
        if (!forceRefresh && this.activeToken && (!this.authEndpoint || !isTokenExpiringSoon(this.activeToken))) {
            return this.activeToken;
        }
        if (this.authEndpoint) {
            const res = await this.fetchImpl(this.authEndpoint, {
                method: "POST",
                headers: {"content-type": "application/json"},
                body: JSON.stringify({roomId: this.roomId, actor: this.actor}),
            });
            if (!res.ok) throw new Error(`authEndpoint failed (${res.status})`);
            const data = (await res.json()) as {token?: string};
            if (!data.token) throw new Error("authEndpoint response missing token");
            this.activeToken = data.token;
            return data.token;
        }
        return this.activeToken ?? "";
    }

    async askAi(
        prompt: string,
        options: {
            originalText?: string;
            documentText?: string;
            anchor?: WidgetAnchorRange | null;
            range?: {from: number; to: number} | null;
            sectionId?: string;
            agentId?: string;
        } = {},
    ): Promise<{proposal: WidgetProposal; run: DocSyncAiRun; provider: string; model: string}> {
        return this.request(`/v1/rooms/${encodeURIComponent(this.roomId)}/ask-ai`, {
            method: "POST",
            body: {prompt, ...options},
        });
    }

    async runAgentPipeline(
        prompt: string,
        options: {
            originalText?: string;
            documentText?: string;
            anchor?: WidgetAnchorRange | null;
            range?: {from: number; to: number} | null;
            sectionId?: string;
            writerAgentId?: string;
            reviewerAgentId?: string;
            reviewCriteria?: string[];
            refineOnCritique?: boolean;
        } = {},
    ): Promise<{
        pipelineId: string;
        verdict: "approved_for_human" | "needs_revision" | "halted";
        haltedByKillSwitch: boolean;
        proposal: WidgetProposal;
        reviewThread: {id: string; body: string} | null;
        stages: Array<{role: string; agentId: string; run: DocSyncAiRun; summary: string}>;
        totalCostUsd: number;
    }> {
        return this.request(`/v1/rooms/${encodeURIComponent(this.roomId)}/agent-pipeline`, {
            method: "POST",
            body: {prompt, ...options},
        });
    }

    async listProposals(status?: "pending" | "accepted" | "rejected" | "reverted"): Promise<WidgetProposal[]> {
        const qs = status ? `?status=${encodeURIComponent(status)}` : "";
        const data = await this.request<{proposals: WidgetProposal[]}>(
            `/v1/rooms/${encodeURIComponent(this.roomId)}/proposals${qs}`,
        );
        return data.proposals;
    }

    async acceptProposal(proposalId: string, note?: string): Promise<WidgetProposal> {
        const data = await this.request<{proposal: WidgetProposal}>(
            `/v1/rooms/${encodeURIComponent(this.roomId)}/proposals/${encodeURIComponent(proposalId)}/accept`,
            {method: "POST", body: {reviewer: this.actor, note}},
        );
        return data.proposal;
    }

    async rejectProposal(proposalId: string, note?: string): Promise<WidgetProposal> {
        const data = await this.request<{proposal: WidgetProposal}>(
            `/v1/rooms/${encodeURIComponent(this.roomId)}/proposals/${encodeURIComponent(proposalId)}/reject`,
            {method: "POST", body: {reviewer: this.actor, note}},
        );
        return data.proposal;
    }

    async revertProposal(
        proposalId: string,
        note?: string,
    ): Promise<{proposal: WidgetProposal; revertPatch: {removeText: string; restoreText: string}}> {
        return this.request(
            `/v1/rooms/${encodeURIComponent(this.roomId)}/proposals/${encodeURIComponent(proposalId)}/revert`,
            {method: "POST", body: {reviewer: this.actor, note}},
        );
    }

    async listLeases(): Promise<WidgetLease[]> {
        const data = await this.request<{leases: WidgetLease[]}>(`/v1/rooms/${encodeURIComponent(this.roomId)}/leases`);
        return data.leases;
    }

    async acquireLease(sectionId: string, options: {intent?: string; ttlSec?: number} = {}): Promise<WidgetLease> {
        const data = await this.request<{lease: WidgetLease}>(`/v1/rooms/${encodeURIComponent(this.roomId)}/leases`, {
            method: "POST",
            body: {sectionId, holder: this.actor, intent: options.intent ?? "editing", ttlSec: options.ttlSec ?? 30},
        });
        return data.lease;
    }

    async releaseLease(leaseId: string): Promise<boolean> {
        let headers = await this.headers();
        let res = await this.fetchImpl(
            `${this.serverUrl}/v1/rooms/${encodeURIComponent(this.roomId)}/leases/${encodeURIComponent(leaseId)}`,
            {method: "DELETE", headers},
        );
        if (res.status === 401 && this.authEndpoint) {
            headers = await this.headers(false, true);
            res = await this.fetchImpl(
                `${this.serverUrl}/v1/rooms/${encodeURIComponent(this.roomId)}/leases/${encodeURIComponent(leaseId)}`,
                {method: "DELETE", headers},
            );
        }
        return res.ok;
    }

    async listVersions(limit = 30): Promise<WidgetVersion[]> {
        const data = await this.request<{versions: WidgetVersion[]}>(
            `/v1/rooms/${encodeURIComponent(this.roomId)}/versions?limit=${limit}`,
        );
        return data.versions;
    }

    async createVersion(text: string, label?: string, model?: Record<string, unknown> | null): Promise<WidgetVersion> {
        const data = await this.request<{version: WidgetVersion}>(`/v1/rooms/${encodeURIComponent(this.roomId)}/versions`, {
            method: "POST",
            body: {text, label, ...(model !== undefined ? {model} : {}), author: this.actor},
        });
        return data.version;
    }

    async restoreVersion(versionId: string): Promise<{
        version: WidgetVersion;
        restoredText: string;
        restoredModel?: Record<string, unknown> | null;
        appliedOnServer?: boolean;
        opCount?: number;
    }> {
        return this.request(
            `/v1/rooms/${encodeURIComponent(this.roomId)}/versions/${encodeURIComponent(versionId)}/restore`,
            {method: "POST", body: {}},
        );
    }

    async listRuns(): Promise<{runs: DocSyncAiRun[]; summary: {totalRuns: number; activeRuns: number; totalCostUsd: number}}> {
        return this.request(`/v1/rooms/${encodeURIComponent(this.roomId)}/agent-runs`);
    }

    async cancelRun(runId: string): Promise<DocSyncAiRun> {
        const data = await this.request<{run: DocSyncAiRun}>(
            `/v1/rooms/${encodeURIComponent(this.roomId)}/agent-runs/${encodeURIComponent(runId)}/cancel`,
            {method: "POST", body: {}},
        );
        return data.run;
    }

    /** Subscribe to real-time SSE room events (`proposal.*`, `lease.*`, `version.*`, `agent.run.*`) in browser environments. */
    async subscribeEvents(listener: (event: DocSyncRoomEventPayload) => void): Promise<() => void> {
        if (typeof EventSource === "undefined") {
            return () => undefined;
        }
        const token = await this.resolveToken().catch(() => "");
        const qs = token ? `?token=${encodeURIComponent(token)}` : "";
        const es = new EventSource(`${this.serverUrl}/v1/rooms/${encodeURIComponent(this.roomId)}/events${qs}`);
        const types = [
            "proposal.created",
            "proposal.accepted",
            "proposal.rejected",
            "proposal.reverted",
            "lease.acquired",
            "lease.released",
            "thread.created",
            "comment.created",
            "thread.updated",
            "agent.run.started",
            "agent.run.updated",
            "agent.run.cancelled",
            "version.created",
            "version.restored",
        ];
        for (const t of types) {
            es.addEventListener(t, raw => {
                try {
                    const parsed = JSON.parse((raw as MessageEvent).data) as DocSyncRoomEventPayload;
                    listener(parsed);
                } catch {
                    // Ignore malformed payloads.
                }
            });
        }
        return () => es.close();
    }

    private async headers(json = false, forceRefresh = false): Promise<Record<string, string>> {
        const h: Record<string, string> = {};
        if (json) h["content-type"] = "application/json";
        const token = await this.resolveToken(forceRefresh);
        if (token) h.authorization = `Bearer ${token}`;
        return h;
    }

    private async request<T>(path: string, init?: {method?: string; body?: unknown}): Promise<T> {
        const hasBody = init?.body !== undefined;
        let headers = await this.headers(hasBody);
        let res = await this.fetchImpl(`${this.serverUrl}${path}`, {
            method: init?.method ?? "GET",
            headers,
            ...(hasBody ? {body: JSON.stringify(init.body)} : {}),
        });
        if (res.status === 401 && this.authEndpoint) {
            headers = await this.headers(hasBody, true);
            res = await this.fetchImpl(`${this.serverUrl}${path}`, {
                method: init?.method ?? "GET",
                headers,
                ...(hasBody ? {body: JSON.stringify(init.body)} : {}),
            });
        }
        const data = (await res.json().catch(() => ({}))) as {message?: string} & T;
        if (!res.ok) {
            throw new Error(data.message ?? `DocSyncAiClient request failed (${res.status})`);
        }
        return data;
    }
}

export function createDocSyncAiClient(options: DocSyncAiClientOptions): DocSyncAiClient {
    return new DocSyncAiClient(options);
}
