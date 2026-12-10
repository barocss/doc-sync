import {test} from "node:test";
import assert from "node:assert/strict";
import {join} from "node:path";
import {chmod, mkdir, readFile, writeFile} from "node:fs/promises";
import {randomUUID} from "node:crypto";
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {fileURLToPath} from "node:url";
import {fixture, until} from "../../mcp/test/hosted-fixtures.ts";
import {DocumentSession} from "../../mcp/src/session.ts";
import {NodeHttpTransport} from "@barocss/doc-sync/node";
import {creatorClient} from "../src/proposal-client.ts";
import {inspectProposalMission} from "../src/proposal-planner.ts";
import {runProposalBoundMission, type Plan} from "../src/runner.ts";

const execFileAsync = promisify(execFile);
const mainPath = fileURLToPath(new URL("../src/main.ts", import.meta.url));

async function setup(initialText = "") {
    const f = await fixture();
    f.service.config.proposals.enabled = true;
    f.service.config.proposals.acceptanceEnabled = true;
    f.service.config.grants[0]!.permissions.push("proposal_read", "proposal_decide", "proposal_accept");
    f.service.config.grants[1]!.permissions.push("proposal_create");
    if (initialText) {
        const route = f.service.config.routes[0]!;
        const transport = new NodeHttpTransport("doc", "seed", route.upstream);
        const schema = await transport.getSchema();
        const peer = new DocumentSession("seed", transport, schema.schema!);
        try {
            await peer.start();
            await until(() => peer.client.synchronized);
            await peer.edit((await peer.read()).revision!, [{op: "insert", at: [0, 0], content: initialText}]);
        } finally {
            await peer.close();
        }
        f.requests.length = 0;
    }
    const dir = join(f.dir, "missions");
    await mkdir(dir, {mode: 0o700});
    const request = (suffix: string, input?: unknown, token = f.token) =>
        fetch(`${f.endpoint}/proposals${suffix}`, {
            method: input ? "POST" : "GET",
            headers: {authorization: `Bearer ${token}`, "content-type": "application/json"},
            ...(input ? {body: JSON.stringify(input)} : {}),
        });
    const readText = async () => {
        const response = await fetch(`${f.upstream.url}/api/docs/doc/state`);
        assert.equal(response.status, 200);
        const state = await response.json() as {model: {children: Array<{runs?: Array<{text?: string}>}>}};
        return state.model.children[0]?.runs?.map(r => r.text ?? "").join("") ?? "";
    };
    return {...f, dir, request, readText, creator: creatorClient(f.endpoint.href, f.readToken)};
}

test("runner planner creates bounded insert proposal via creator-only client; retry reuses requestId; explicit owner applies once", async () => {
    const f = await setup("Hello ");
    try {
        const options = {
            missionPath: join(f.dir, "insert.json"),
            mission: "Append world to the first paragraph.",
            path: [0] as [number],
            brief: {
                version: 1 as const,
                objective: "Append world",
                requirements: [{id: "r1", kind: "exact_text" as const, path: [0], text: "Hello world"}],
            },
        };
        let calls = 0;
        const result = await runProposalBoundMission(options, async input => {
            calls++;
            const serialized = JSON.stringify(input);
            assert.equal(serialized.includes(f.token), false, "owner credential must never reach planner");
            assert.equal(serialized.includes(f.readToken), false, "creator credential must never reach planner");
            assert.equal(input.mission, options.mission);
            assert.equal(input.role, "writer");
            assert.equal((input.document as {view: string}).view, "bounded_subtree");
            assert.deepEqual((input.document as {path: number[]}).path, [0]);
            return {
                action: "insert",
                at: [0, 6],
                text: "world",
                count: 0,
                message: "Append world at end of paragraph 0",
            };
        }, f.creator);

        assert.equal(calls, 1);
        assert.equal(result.status, "created");
        if (result.status !== "created") throw new Error("Expected created proposal");
        assert.equal(f.requests.filter(r => r.url.includes("/conditional")).length, 0, "creator planning must never write directly");
        assert.equal(await f.readText(), "Hello ", "document must remain unchanged before owner approval");

        // Retry with same mission file reuses exact requestId without replanning.
        const retried = await runProposalBoundMission(options, async () => {
            throw new Error("Retry must never replan");
        }, f.creator);
        assert.deepEqual(retried, result);

        const saved = await readFile(options.missionPath, "utf8");
        assert.equal(saved.includes(f.token), false);
        assert.equal(saved.includes(f.readToken), false);
        assert.deepEqual(await inspectProposalMission(options.missionPath), {
            activity: "not_checked",
            liveStatus: "not_checked",
            status: "proposal_recorded",
            requestId: result.requestId,
            proposalId: result.id,
        });

        // Creator cannot approve; separate owner explicitly approves and applies once.
        const record = await (await f.request(`/${result.id}`)).json() as {status: string; proposalDigest: string};
        assert.equal(record.status, "pending");
        const decision = {requestId: randomUUID(), proposalDigest: record.proposalDigest};
        assert.equal((await f.request(`/${result.id}/accept`, decision, f.readToken)).status, 403);
        const applied = await (await f.request(`/${result.id}/accept`, decision)).json() as {status: string};
        assert.equal(applied.status, "applied");
        assert.equal(await f.readText(), "Hello world");
    } finally {
        await f.cleanup();
    }
});

test("runner planner supports delete and replace_text edit plans and explicit needs_attention abstention", async () => {
    const f = await setup("Draft beta text");
    try {
        // 1. Canonical delete + insert replace_text via action: "edit"
        const replaceOpts = {missionPath: join(f.dir, "replace.json"), mission: "Change beta to final", path: [0] as [number]};
        const replaced = await runProposalBoundMission(replaceOpts, async () => ({
            action: "edit",
            at: [],
            text: "",
            count: 0,
            editsJson: JSON.stringify([
                {op: "delete", at: [0, 6], count: 4},
                {op: "insert", at: [0, 6], content: "final"},
            ]),
            message: "Replace beta with final",
        }), f.creator);
        assert.equal(replaced.status, "created");
        if (replaced.status !== "created") throw new Error("Expected created");
        const replaceRecord = await (await f.request(`/${replaced.id}`)).json() as {proposalDigest: string; payload: {before: string; after: string; preview: {prefix: string; removed: string; suffix: string}}};
        assert.equal(replaceRecord.payload.before, "beta");
        assert.equal(replaceRecord.payload.after, "final");
        assert.equal(replaceRecord.payload.preview.prefix + replaceRecord.payload.after + replaceRecord.payload.preview.suffix, "Draft final text");

        // 2. Plain delete action
        const deleteOpts = {missionPath: join(f.dir, "delete.json"), mission: "Remove Draft prefix", path: [0] as [number]};
        const deleted = await runProposalBoundMission(deleteOpts, async () => ({
            action: "delete",
            at: [0, 0],
            text: "",
            count: 6,
            message: "Remove Draft prefix",
        }), f.creator);
        assert.equal(deleted.status, "created");
        if (deleted.status !== "created") throw new Error("Expected created");
        const deleteRecord = await (await f.request(`/${deleted.id}`)).json() as {payload: {before: string; after: string; preview: {prefix: string; suffix: string}}};
        assert.equal(deleteRecord.payload.before, "Draft ");
        assert.equal(deleteRecord.payload.after, "");
        assert.equal(deleteRecord.payload.preview.prefix + deleteRecord.payload.after + deleteRecord.payload.preview.suffix, "beta text");

        // 3. Explicit abstention via needs_attention leaves zero new proposals and persists abstained state
        const abstainOpts = {missionPath: join(f.dir, "abstain.json"), mission: "Clarify ambiguous owner requirement", path: [0] as [number]};
        const abstained = await runProposalBoundMission(abstainOpts, async () => ({
            action: "needs_attention",
            at: [],
            text: "",
            count: 0,
            message: "Missing owner confirmation for target wording.",
        }), f.creator);
        assert.deepEqual(abstained, {
            status: "abstained",
            reason: "uncertain",
            explanation: "Missing owner confirmation for target wording.",
            questions: [],
        });
        assert.deepEqual(await inspectProposalMission(abstainOpts.missionPath), {
            activity: "not_checked",
            liveStatus: "not_checked",
            status: "abstained",
            reason: "uncertain",
            questionCount: 0,
        });
        // Re-running after abstention never replans.
        assert.deepEqual(await runProposalBoundMission(abstainOpts, async () => {
            throw new Error("Abstained mission must not replan");
        }, f.creator), abstained);

        // Apply the first proposal explicitly as owner.
        const applied = await (await f.request(`/${replaced.id}/accept`, {
            requestId: randomUUID(),
            proposalDigest: replaceRecord.proposalDigest,
        })).json() as {status: string};
        assert.equal(applied.status, "applied");
        assert.equal(await f.readText(), "Draft final text");
    } finally {
        await f.cleanup();
    }
});

test("runner proposal workflow rejects reviewer edits, out-of-scope/structural/mark plans, and guards planning attempts", async () => {
    const f = await setup("Base text");
    try {
        const cases: Array<{name: string; role?: "writer" | "reviewer"; plan: Plan}> = [
            {name: "reviewer-insert", role: "reviewer", plan: {action: "insert", at: [0, 0], text: "X", count: 0, message: "bad"}},
            {name: "out-of-scope-path", plan: {action: "insert", at: [1, 0], text: "X", count: 0, message: "bad"}},
            {name: "mark-update", plan: {action: "edit", at: [], text: "", count: 0, editsJson: JSON.stringify([{op: "update", at: [0, 0], length: 4, attrs: {bold: true}}]), message: "bad"}},
            {name: "structural-split", plan: {action: "edit", at: [], text: "", count: 0, editsJson: JSON.stringify([{op: "split", at: [0, 4]}]), message: "bad"}},
            {name: "finish-without-edit", plan: {action: "finish", at: [], text: "", count: 0, message: "done"}},
            {name: "inspect-only", plan: {action: "inspect", at: [0, 0], focus: [0, 4], text: "", count: 0, message: "look"}},
        ];
        for (const item of cases) {
            await assert.rejects(
                runProposalBoundMission(
                    {missionPath: join(f.dir, `${item.name}.json`), mission: "Test guard", path: [0], role: item.role},
                    async () => item.plan,
                    f.creator,
                ),
                /Authorized target read or planning failed|Planner output rejected/,
                `case ${item.name} must fail closed`,
            );
        }

        // With recordPlanningAttempt=true, a planner failure records planning_unresolved and blocks automatic retry.
        const guardedPath = join(f.dir, "guarded.json");
        let guardCalls = 0;
        const first = await runProposalBoundMission(
            {missionPath: guardedPath, mission: "Guarded attempt", path: [0], recordPlanningAttempt: true},
            async () => { guardCalls++; throw new Error("planner interrupted"); },
            f.creator,
        );
        assert.equal(first.status, "planning_unknown");
        assert.equal(guardCalls, 1);
        const second = await runProposalBoundMission(
            {missionPath: guardedPath, mission: "Guarded attempt", path: [0], recordPlanningAttempt: true},
            async () => { guardCalls++; throw new Error("must not rerun"); },
            f.creator,
        );
        assert.deepEqual(second, first);
        assert.equal(guardCalls, 1);

        assert.deepEqual(await (await f.request("")).json(), [], "no proposal may be stored for rejected/failed plans");
        assert.equal(f.requests.filter(r => r.url.includes("/conditional")).length, 0);
        assert.equal(await f.readText(), "Base text");
    } finally {
        await f.cleanup();
    }
});

test("proposal-run CLI scrubs creator and owner credentials from the spawned planner environment", async () => {
    const f = await setup("CLI ");
    try {
        const binDir = join(f.dir, "bin");
        await mkdir(binDir, {mode: 0o700});
        const envDump = join(f.dir, "planner-env.json");
        const fakeCodex = join(binDir, "codex");
        await writeFile(fakeCodex, `#!/usr/bin/env node
import {writeFileSync} from "node:fs";
const outIdx = process.argv.indexOf("--output-last-message");
const outFile = process.argv[outIdx + 1];
writeFileSync(${JSON.stringify(envDump)}, JSON.stringify(process.env));
writeFileSync(outFile, JSON.stringify({action: "insert", at: [0, 4], text: "proposal", count: 0, message: "Insert proposal from fake codex"}));
`, {mode: 0o700});
        await chmod(fakeCodex, 0o700);

        const missionFile = join(f.dir, "cli-mission.json");
        const {stdout} = await execFileAsync(process.execPath, [
            mainPath,
            "proposal-run",
            "--endpoint", f.endpoint.href,
            "--token-env", "SYNTHETIC_CREATOR_TOKEN",
            "--mission-file", missionFile,
            "--mission", "Append proposal",
            "--path", "[0]",
            "--record-planning-attempt", "true",
        ], {
            env: {
                PATH: `${binDir}:${process.env.PATH ?? ""}`,
                SYNTHETIC_CREATOR_TOKEN: f.readToken,
                DOC_SYNC_OWNER_PROPOSAL_TOKEN: f.token,
                DOC_SYNC_PROPOSAL_TOKEN: f.readToken,
            },
            timeout: 15000,
        });
        const created = JSON.parse(stdout) as {status: string; id: string; requestId: string};
        assert.equal(created.status, "created");

        const seenEnv = JSON.parse(await readFile(envDump, "utf8")) as Record<string, string>;
        assert.equal(seenEnv.SYNTHETIC_CREATOR_TOKEN, undefined, "creator token must be scrubbed from planner env");
        assert.equal(seenEnv.DOC_SYNC_OWNER_PROPOSAL_TOKEN, undefined, "owner token must be scrubbed from planner env");
        assert.equal(seenEnv.DOC_SYNC_PROPOSAL_TOKEN, undefined, "DOC_SYNC_* vars must be scrubbed from planner env");
        assert.equal(JSON.stringify(seenEnv).includes(f.token), false);
        assert.equal(JSON.stringify(seenEnv).includes(f.readToken), false);
        assert.equal(await f.readText(), "CLI ", "CLI proposal-run must never apply without explicit owner approval");
    } finally {
        await f.cleanup();
    }
});
