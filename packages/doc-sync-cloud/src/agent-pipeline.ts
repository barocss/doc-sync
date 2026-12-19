import type {LeaseManager} from "./agent-leases.ts";
import type {ProposalRecord, ProposalStore} from "./agent-proposals.ts";
import type {AgentRunRecord, AgentRunStore} from "./agent-runs.ts";
import type {AuditLogStore} from "./control-plane.ts";
import type {LlmProvider} from "./llm-provider.ts";
import type {RoomEventBus} from "./room-events.ts";
import type {AnchorRange, ThreadRecord, ThreadStore} from "./threads.ts";

export type AgentPipelineStageRole = "writer" | "reviewer" | "refiner";

export type AgentPipelineVerdict = "approved_for_human" | "needs_revision" | "halted";

export interface AgentPipelineStageResult {
    role: AgentPipelineStageRole;
    agentId: string;
    run: AgentRunRecord;
    provider: string;
    model: string;
    summary: string;
    proposalId?: string;
    threadId?: string;
}

export interface RunAgentPipelineInput {
    roomId: string;
    tenantId?: string;
    projectId?: string;
    prompt: string;
    originalText?: string;
    documentText?: string;
    sectionId?: string;
    anchor?: AnchorRange | null;
    range?: {from: number; to: number} | null;
    writerAgentId?: string;
    reviewerAgentId?: string;
    reviewCriteria?: string[];
    refineOnCritique?: boolean;
    requestedBy?: string;
    llmProvider: LlmProvider;
    reviewerProvider?: LlmProvider;
    proposals: ProposalStore;
    leases: LeaseManager;
    agentRuns: AgentRunStore;
    threads: ThreadStore;
    roomEvents?: RoomEventBus;
    auditLog?: AuditLogStore;
}

export interface AgentPipelineResult {
    pipelineId: string;
    roomId: string;
    verdict: AgentPipelineVerdict;
    haltedByKillSwitch: boolean;
    proposal: ProposalRecord;
    reviewThread: ThreadRecord | null;
    stages: AgentPipelineStageResult[];
    totalPromptTokens: number;
    totalCompletionTokens: number;
    totalCostUsd: number;
}

function generatePipelineId(): string {
    return `pipe_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function detectNeedsRevision(reviewText: string): boolean {
    return /\b(needs_revision|revise|rejected|must fix|critical issue)\b/i.test(reviewText);
}

/**
 * Orchestrate a multi-agent Writer -> Reviewer (-> optional Refiner) collaboration pipeline
 * on a live DocSync room with cooperative section leases, metered runs, SSE broadcasts,
 * anchored review threads, Kill-Switch cancellation checks between stages, and audit logging.
 */
export async function runAgentPipeline(input: RunAgentPipelineInput): Promise<AgentPipelineResult> {
    const prompt = input.prompt?.trim();
    if (!prompt) {
        throw new Error("Agent pipeline requires a non-empty prompt");
    }

    const pipelineId = generatePipelineId();
    const tenantId = input.tenantId?.trim() || "default";
    const projectId = input.projectId?.trim() || "default";
    const sectionId = input.sectionId?.trim() || "pipeline-section";
    const writerAgentId = input.writerAgentId?.trim() || "agent-writer";
    const reviewerAgentId = input.reviewerAgentId?.trim() || "agent-reviewer";
    const originalText = input.originalText ?? "";
    const documentText = input.documentText ?? "";
    const criteria = (input.reviewCriteria ?? [
        "Preserve factual accuracy and document tone",
        "Keep edits concise and directly scoped to the user instruction",
        "Avoid placeholder text or unverified claims",
    ]).filter(Boolean);

    const stages: AgentPipelineStageResult[] = [];
    const openThreads = await input.threads.listThreads(input.roomId, {status: "open"});

    // ---- Stage 1: Writer drafts a track-changes proposal under a cooperative section lease ----
    const writerRun = await input.agentRuns.startRun({
        roomId: input.roomId,
        tenantId,
        projectId,
        agentId: writerAgentId,
        model: input.llmProvider.model,
        task: `[${pipelineId}:writer] ${prompt.slice(0, 120)}`,
        status: "thinking",
    });
    input.roomEvents?.publish(input.roomId, "agent.run.started", {run: writerRun});

    const lease = input.leases.acquire({
        roomId: input.roomId,
        tenantId,
        projectId,
        sectionId,
        holder: writerAgentId,
        intent: `pipeline(${pipelineId}): ${prompt.slice(0, 50)}`,
        ttlSec: 45,
    });
    input.roomEvents?.publish(input.roomId, "lease.acquired", {lease});

    let activeProposal: ProposalRecord;
    let writerCompleted: AgentRunRecord;
    try {
        const writerOutput = await input.llmProvider.generate({
            systemPrompt:
                "You are the Writer AI agent in a multi-agent collaborative document pipeline. " +
                "Return ONLY the clean proposed text edit without markdown fences.",
            userPrompt: [
                `Instruction: ${prompt}`,
                originalText ? `Selected text:\n${originalText}` : "",
                documentText ? `Document context:\n${documentText.slice(0, 2000)}` : "",
                openThreads.length ? `Open human review threads: ${openThreads.length}` : "",
            ].filter(Boolean).join("\n\n"),
        });

        activeProposal = await input.proposals.createProposal({
            roomId: input.roomId,
            tenantId,
            projectId,
            agentId: writerAgentId,
            model: writerOutput.model,
            runId: writerRun.id,
            operation: originalText ? "replace" : "insert",
            anchor: input.anchor ?? null,
            range: input.range ?? null,
            originalText,
            proposedText: writerOutput.text,
            rationale: `Pipeline ${pipelineId} (writer): ${prompt.slice(0, 120)}`,
            confidence: 0.88,
        });
        input.roomEvents?.publish(input.roomId, "proposal.created", {proposal: activeProposal});

        const latestWriter = await input.agentRuns.getRun(input.roomId, writerRun.id);
        const wasCancelled = latestWriter?.status === "cancelled";
        writerCompleted = await input.agentRuns.updateRun(input.roomId, writerRun.id, {
            status: wasCancelled ? "cancelled" : "awaiting_review",
            promptTokens: writerOutput.promptTokens,
            completionTokens: writerOutput.completionTokens,
            costUsd: writerOutput.costUsd,
        });
        input.roomEvents?.publish(input.roomId, "agent.run.updated", {run: writerCompleted});

        stages.push({
            role: "writer",
            agentId: writerAgentId,
            run: writerCompleted,
            provider: writerOutput.provider,
            model: writerOutput.model,
            summary: `Drafted proposal ${activeProposal.id} (${activeProposal.proposedText.length} chars)`,
            proposalId: activeProposal.id,
        });

        if (wasCancelled) {
            if (input.auditLog) {
                await input.auditLog.record({
                    tenantId,
                    projectId,
                    actor: input.requestedBy ?? writerAgentId,
                    action: "agent.pipeline.halted",
                    targetId: activeProposal.id,
                    metadata: {pipelineId, roomId: input.roomId, stage: "writer"},
                });
            }
            return finalizePipeline(pipelineId, input.roomId, "halted", true, activeProposal, null, stages);
        }
    } catch (err) {
        const failed = await input.agentRuns.updateRun(input.roomId, writerRun.id, {
            status: "failed",
            error: err instanceof Error ? err.message : String(err),
        });
        input.roomEvents?.publish(input.roomId, "agent.run.updated", {run: failed});
        throw err;
    } finally {
        if (input.leases.release(input.roomId, lease.id, writerAgentId)) {
            input.roomEvents?.publish(input.roomId, "lease.released", {leaseId: lease.id});
        }
    }

    // ---- Stage 2: Reviewer inspects the draft and attaches an anchored review thread ----
    const reviewerLlm = input.reviewerProvider ?? input.llmProvider;
    const reviewerRun = await input.agentRuns.startRun({
        roomId: input.roomId,
        tenantId,
        projectId,
        agentId: reviewerAgentId,
        model: reviewerLlm.model,
        task: `[${pipelineId}:reviewer] Review proposal ${activeProposal.id}`,
        status: "thinking",
    });
    input.roomEvents?.publish(input.roomId, "agent.run.started", {run: reviewerRun});

    let reviewThread: ThreadRecord | null = null;
    let verdict: AgentPipelineVerdict = "approved_for_human";

    try {
        const reviewOutput = await reviewerLlm.generate({
            systemPrompt:
                "You are the Reviewer AI agent in a collaborative editing pipeline. " +
                "Inspect the writer's proposal against the review criteria. Begin your concise review with " +
                "'APPROVED_FOR_HUMAN:' or 'NEEDS_REVISION:' followed by actionable notes.",
            userPrompt: [
                `User goal: ${prompt}`,
                `Review criteria:\n- ${criteria.join("\n- ")}`,
                originalText ? `Original text:\n${originalText}` : "",
                `Writer proposal (${activeProposal.id}):\n${activeProposal.proposedText}`,
            ].filter(Boolean).join("\n\n"),
        });

        verdict = detectNeedsRevision(reviewOutput.text) ? "needs_revision" : "approved_for_human";
        const reviewBody = `[AI Review · ${verdict}] Proposal ${activeProposal.id} by @${writerAgentId}: ${reviewOutput.text}`;
        reviewThread = await input.threads.createThread({
            roomId: input.roomId,
            actor: reviewerAgentId,
            body: reviewBody,
            anchor: input.anchor ?? {anchor: "0", focus: String(Math.max(1, originalText.length))},
        });
        input.roomEvents?.publish(input.roomId, "thread.created", {thread: reviewThread});

        const latestReviewer = await input.agentRuns.getRun(input.roomId, reviewerRun.id);
        const reviewerCancelled = latestReviewer?.status === "cancelled";
        const reviewerCompleted = await input.agentRuns.updateRun(input.roomId, reviewerRun.id, {
            status: reviewerCancelled ? "cancelled" : "completed",
            promptTokens: reviewOutput.promptTokens,
            completionTokens: reviewOutput.completionTokens,
            costUsd: reviewOutput.costUsd,
        });
        input.roomEvents?.publish(input.roomId, "agent.run.updated", {run: reviewerCompleted});

        stages.push({
            role: "reviewer",
            agentId: reviewerAgentId,
            run: reviewerCompleted,
            provider: reviewOutput.provider,
            model: reviewOutput.model,
            summary: `Verdict: ${verdict} (thread ${reviewThread.id})`,
            proposalId: activeProposal.id,
            threadId: reviewThread.id,
        });

        if (reviewerCancelled) {
            return finalizePipeline(pipelineId, input.roomId, "halted", true, activeProposal, reviewThread, stages);
        }

        // ---- Optional Stage 3: Refiner revises proposal if Reviewer requested revision ----
        if (input.refineOnCritique && verdict === "needs_revision") {
            const refinerRun = await input.agentRuns.startRun({
                roomId: input.roomId,
                tenantId,
                projectId,
                agentId: writerAgentId,
                model: input.llmProvider.model,
                task: `[${pipelineId}:refiner] Refine ${activeProposal.id} per review`,
                status: "thinking",
            });
            input.roomEvents?.publish(input.roomId, "agent.run.started", {run: refinerRun});

            const refinedOutput = await input.llmProvider.generate({
                systemPrompt:
                    "You are the Writer AI agent refining your previous draft based on Reviewer critique. " +
                    "Return ONLY the improved replacement text.",
                userPrompt: [
                    `Original instruction: ${prompt}`,
                    `Previous draft:\n${activeProposal.proposedText}`,
                    `Reviewer critique:\n${reviewOutput.text}`,
                ].join("\n\n"),
            });

            // Reject the initial draft and issue the refined proposal cleanly
            await input.proposals.reviewProposal(input.roomId, activeProposal.id, "rejected", {
                reviewer: reviewerAgentId,
                note: `Superseded by refined pipeline proposal (${pipelineId})`,
            });
            input.roomEvents?.publish(input.roomId, "proposal.rejected", {proposalId: activeProposal.id});

            activeProposal = await input.proposals.createProposal({
                roomId: input.roomId,
                tenantId,
                projectId,
                agentId: writerAgentId,
                model: refinedOutput.model,
                runId: refinerRun.id,
                operation: originalText ? "replace" : "insert",
                anchor: input.anchor ?? null,
                range: input.range ?? null,
                originalText,
                proposedText: refinedOutput.text,
                rationale: `Pipeline ${pipelineId} (refined after ${reviewerAgentId} review): ${prompt.slice(0, 100)}`,
                confidence: 0.94,
            });
            input.roomEvents?.publish(input.roomId, "proposal.created", {proposal: activeProposal});

            const refinerCompleted = await input.agentRuns.updateRun(input.roomId, refinerRun.id, {
                status: "awaiting_review",
                promptTokens: refinedOutput.promptTokens,
                completionTokens: refinedOutput.completionTokens,
                costUsd: refinedOutput.costUsd,
            });
            input.roomEvents?.publish(input.roomId, "agent.run.updated", {run: refinerCompleted});
            verdict = "approved_for_human";

            stages.push({
                role: "refiner",
                agentId: writerAgentId,
                run: refinerCompleted,
                provider: refinedOutput.provider,
                model: refinedOutput.model,
                summary: `Issued refined proposal ${activeProposal.id}`,
                proposalId: activeProposal.id,
                threadId: reviewThread.id,
            });
        }
    } catch (err) {
        const failed = await input.agentRuns.updateRun(input.roomId, reviewerRun.id, {
            status: "failed",
            error: err instanceof Error ? err.message : String(err),
        });
        input.roomEvents?.publish(input.roomId, "agent.run.updated", {run: failed});
        throw err;
    }

    const result = finalizePipeline(pipelineId, input.roomId, verdict, false, activeProposal, reviewThread, stages);
    if (input.auditLog) {
        await input.auditLog.record({
            tenantId,
            projectId,
            actor: input.requestedBy ?? writerAgentId,
            action: "agent.pipeline.completed",
            targetId: activeProposal.id,
            metadata: {
                pipelineId,
                roomId: input.roomId,
                verdict: result.verdict,
                stages: result.stages.map(s => ({role: s.role, agentId: s.agentId, runId: s.run.id})),
                reviewThreadId: reviewThread?.id ?? null,
                totalCostUsd: result.totalCostUsd,
            },
        });
    }
    return result;
}

function finalizePipeline(
    pipelineId: string,
    roomId: string,
    verdict: AgentPipelineVerdict,
    haltedByKillSwitch: boolean,
    proposal: ProposalRecord,
    reviewThread: ThreadRecord | null,
    stages: AgentPipelineStageResult[],
): AgentPipelineResult {
    let totalPromptTokens = 0;
    let totalCompletionTokens = 0;
    let totalCostUsd = 0;
    for (const s of stages) {
        totalPromptTokens += s.run.promptTokens;
        totalCompletionTokens += s.run.completionTokens;
        totalCostUsd += s.run.costUsd;
    }
    return {
        pipelineId,
        roomId,
        verdict,
        haltedByKillSwitch,
        proposal,
        reviewThread,
        stages,
        totalPromptTokens,
        totalCompletionTokens: totalCompletionTokens,
        totalCostUsd: Number(totalCostUsd.toFixed(6)),
    };
}
