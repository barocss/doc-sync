import assert from "node:assert/strict";
import {performance} from "node:perf_hooks";
import {Client} from "../packages/doc-sync/src/client/index.ts";
import {WebSocketTransport} from "../packages/doc-sync/src/sync/index.ts";
import {createAgentParticipant} from "../packages/doc-sync/src/server/index.ts";
import {createCloudServer, DEFAULT_CLOUD_SCHEMA} from "../apps/cloud-server/src/server.ts";

function percentile(values, p) {
    if (values.length === 0) return 0;
    const sorted = [...values].sort((a, b) => a - b);
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
    return Number(sorted[idx].toFixed(2));
}

async function waitFor(predicate, timeoutMs = 10_000) {
    const start = performance.now();
    while (!predicate()) {
        if (performance.now() - start > timeoutMs) throw new Error("Timed out waiting for convergence");
        await new Promise(resolve => setTimeout(resolve, 10));
    }
}

function readText(client) {
    const run = client.model().children?.[0]?.runs?.[0];
    return run && "text" in run ? run.text : "";
}

export async function runSaasLoadBenchmark(options = {}) {
    const humanCount = options.humanCount ?? 50;
    const agentCount = options.agentCount ?? 5;
    const leaseRounds = options.leaseRounds ?? 10;
    const leaseRacers = options.leaseRacers ?? 10;
    const proposalBurst = options.proposalBurst ?? 100;

    const rssStartMb = process.memoryUsage().rss / (1024 * 1024);
    const app = await createCloudServer({
        jwtSecret: "bench-load-secret",
        apiKeys: [{key: "sk_bench_acme", tenantId: "acme", projectId: "bench"}],
        compactEvery: 64,
    });
    const bound = await app.listen(0, "127.0.0.1");

    const mint = async (roomId, actor) => {
        const res = await fetch(`${bound.url}/v1/rooms/${encodeURIComponent(roomId)}/authorize`, {
            method: "POST",
            headers: {"content-type": "application/json", authorization: "Bearer sk_bench_acme"},
            body: JSON.stringify({actor, roles: ["read", "write"]}),
        });
        assert.equal(res.status, 200);
        return (await res.json()).token;
    };

    const humans = [];
    const agents = [];
    try {
        // ---- Scenario 1: 50 Human WS Editors + 5 Streaming AI Agents ----
        const rampStart = performance.now();
        const humanTokens = await Promise.all(
            Array.from({length: humanCount}, (_, i) => mint("load-room", `human-${i}`)),
        );
        for (let i = 0; i < humanCount; i++) {
            const c = new Client({
                schema: DEFAULT_CLOUD_SCHEMA,
                actor: `human-${i}`,
                transport: new WebSocketTransport({
                    url: bound.wsUrl,
                    docId: "load-room",
                    actor: `human-${i}`,
                    token: humanTokens[i],
                    reconnect: false,
                }),
            });
            c.connect();
            humans.push(c);
        }
        const agentTokens = await Promise.all(
            Array.from({length: agentCount}, (_, i) => mint("load-room", `agent-${i}`)),
        );
        for (let i = 0; i < agentCount; i++) {
            const a = createAgentParticipant({
                serverUrl: bound.url,
                roomId: "load-room",
                agentId: `agent-${i}`,
                name: `Agent ${i}`,
                token: agentTokens[i],
            });
            a.connect();
            agents.push(a);
        }

        await waitFor(() => app.handler.connectionCount === humanCount + agentCount);
        const rampMs = Number((performance.now() - rampStart).toFixed(2));
        await new Promise(resolve => setTimeout(resolve, 60));

        // Concurrent edits from 20 humans + 5 streaming AI agents
        const syncStart = performance.now();
        const convergenceLatencies = [];
        const editPromises = [];
        for (let i = 0; i < Math.min(20, humanCount); i++) {
            const marker = `[H${i}]`;
            const t0 = performance.now();
            humans[i].edit([{op: "insert", at: [0, 0], content: marker}]);
            editPromises.push(
                waitFor(() => readText(humans[humanCount - 1]).includes(marker)).then(() => {
                    convergenceLatencies.push(performance.now() - t0);
                }),
            );
        }
        for (let i = 0; i < agentCount; i++) {
            const marker = `[A${i}:done]`;
            const t0 = performance.now();
            editPromises.push(
                agents[i].streamInsert([`[A${i}:`, "done]"], {at: 0, delayMs: 2}).then(() =>
                    waitFor(() => readText(humans[0]).includes(marker)).then(() => {
                        convergenceLatencies.push(performance.now() - t0);
                    }),
                ),
            );
        }
        await Promise.all(editPromises);

        // Verify 100% CRDT convergence across all 50 humans & 5 agents
        const expectedLen = readText(humans[0]).length;
        await waitFor(() => humans.every(c => readText(c).length === expectedLen) && agents.every(a => a.getText().length === expectedLen));
        const canonical = readText(humans[0]);
        for (const c of humans) assert.equal(readText(c), canonical);
        for (const a of agents) assert.equal(a.getText(), canonical);
        const crdtTotalMs = Number((performance.now() - syncStart).toFixed(2));

        // ---- Scenario 2: 10 Concurrent AI Agents Racing for Section Leases ----
        const racerTokens = await Promise.all(
            Array.from({length: leaseRacers}, (_, i) => mint("lease-room", `racer-${i}`)),
        );
        let totalWinners = 0;
        let totalConflicts = 0;
        const leaseLatencies = [];
        for (let r = 0; r < leaseRounds; r++) {
            const sectionId = `sec-race-${r}`;
            const t0 = performance.now();
            const results = await Promise.all(
                racerTokens.map(tok =>
                    fetch(`${bound.url}/v1/rooms/lease-room/leases`, {
                        method: "POST",
                        headers: {"content-type": "application/json", authorization: `Bearer ${tok}`},
                        body: JSON.stringify({sectionId, intent: "benchmark", ttlSec: 30}),
                    }),
                ),
            );
            leaseLatencies.push(performance.now() - t0);
            const winners = results.filter(res => res.status === 201);
            const conflicts = results.filter(res => res.status === 409);
            assert.equal(winners.length, 1, `Expected strictly 1 lease winner in round ${r}`);
            assert.equal(conflicts.length, leaseRacers - 1);
            totalWinners += winners.length;
            totalConflicts += conflicts.length;
        }

        // ---- Scenario 3: Proposal Throughput + Live SSE Fan-Out Latency ----
        const sseToken = await mint("prop-bench-room", "observer");
        const ac = new AbortController();
        const sseRes = await fetch(`${bound.url}/v1/rooms/prop-bench-room/events?token=${encodeURIComponent(sseToken)}`, {
            signal: ac.signal,
        });
        assert.equal(sseRes.status, 200);
        const reader = sseRes.body.getReader();
        const decoder = new TextDecoder();
        let sseBuf = "";
        let receivedEvents = 0;
        const sseLatencies = [];
        const sentTimestamps = new Map();

        const pumpSse = (async () => {
            try {
                while (true) {
                    const {value, done} = await reader.read();
                    if (done) break;
                    sseBuf += decoder.decode(value, {stream: true});
                    const frames = sseBuf.split("\n\n");
                    sseBuf = frames.pop() ?? "";
                    for (const frame of frames) {
                        if (!frame.includes("event: proposal.created")) continue;
                        const dataLine = frame.split("\n").find(l => l.startsWith("data: "));
                        if (!dataLine) continue;
                        const parsed = JSON.parse(dataLine.slice(6));
                        const text = parsed.data?.proposal?.proposedText;
                        if (text && sentTimestamps.has(text)) {
                            sseLatencies.push(performance.now() - sentTimestamps.get(text));
                            receivedEvents += 1;
                        }
                    }
                }
            } catch {
                // Aborted cleanly on shutdown
            }
        })();

        await new Promise(resolve => setTimeout(resolve, 25));
        const propStart = performance.now();
        for (let i = 0; i < proposalBurst; i++) {
            const label = `bench-prop-${i}`;
            sentTimestamps.set(label, performance.now());
            const res = await fetch(`${bound.url}/v1/rooms/prop-bench-room/proposals`, {
                method: "POST",
                headers: {"content-type": "application/json", authorization: `Bearer ${sseToken}`},
                body: JSON.stringify({proposedText: label, rationale: "throughput bench"}),
            });
            assert.equal(res.status, 201);
        }
        await waitFor(() => receivedEvents === proposalBurst);
        const propTotalMs = Number((performance.now() - propStart).toFixed(2));
        ac.abort();
        await pumpSse;

        const rssDeltaMb = Number((process.memoryUsage().rss / (1024 * 1024) - rssStartMb).toFixed(2));
        return {
            participants: {humans: humanCount, agents: agentCount, total: humanCount + agentCount},
            crdt: {
                rampMs,
                totalSyncMs: crdtTotalMs,
                convergedBytes: canonical.length,
                convergence100Pct: true,
                p50Ms: percentile(convergenceLatencies, 50),
                p95Ms: percentile(convergenceLatencies, 95),
                p99Ms: percentile(convergenceLatencies, 99),
            },
            leases: {
                rounds: leaseRounds,
                racersPerRound: leaseRacers,
                totalWinners,
                totalConflicts,
                strictExclusivity: true,
                p95RoundMs: percentile(leaseLatencies, 95),
            },
            proposalsAndSse: {
                count: proposalBurst,
                totalMs: propTotalMs,
                proposalsPerSec: Math.round((proposalBurst / Math.max(1, propTotalMs)) * 1000),
                sseP50Ms: percentile(sseLatencies, 50),
                sseP95Ms: percentile(sseLatencies, 95),
                sseP99Ms: percentile(sseLatencies, 99),
            },
            memoryRssDeltaMb: rssDeltaMb,
        };
    } finally {
        for (const c of humans) c.disconnect();
        for (const a of agents) a.disconnect();
        await app.close();
    }
}

if (import.meta.url === `file://${process.argv[1]}`) {
    const report = await runSaasLoadBenchmark();
    console.log(JSON.stringify(report, null, 2));
}
