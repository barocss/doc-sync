import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {once} from "node:events";
import {mkdtemp, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {test} from "node:test";
import {fileURLToPath} from "node:url";
import {Doc} from "@barocss/doc-sync";
import {DEMO_SCHEMA} from "../../../fixtures/demo-schema.ts";

const serverFile = fileURLToPath(new URL("../server.ts", import.meta.url));

async function startGuarded(data: string, extraEnv: Record<string, string>) {
    const env: NodeJS.ProcessEnv = {...process.env, PORT: "0", DATA_DIR: data, ...extraEnv};
    delete env.NO_SCHEMA;
    const child = spawn(process.execPath, [serverFile], {cwd: tmpdir(), env, stdio: ["ignore", "pipe", "pipe"]});
    let output = "";
    let error = "";
    child.stderr.on("data", chunk => { error += String(chunk); });

    const base = await new Promise<string>((resolve, reject) => {
        const timeout = setTimeout(() => {
            child.kill();
            reject(new Error(`서버 시작 시간 초과: ${output}\n${error}`));
        }, 10_000);

        child.once("error", failure => { clearTimeout(timeout); reject(failure); });
        child.once("exit", code => { clearTimeout(timeout); reject(new Error(`서버 종료 ${code}: ${error}`)); });
        child.stdout.on("data", chunk => {
            output += String(chunk);
            const match = output.match(/http:\/\/localhost:(\d+)(?=\r?\n)/);
            if (match) {
                clearTimeout(timeout);
                resolve(match[0]);
            }
        });
    });

    return {
        base,
        async stop() {
            if (child.exitCode === null && child.signalCode === null) {
                const exited = once(child, "exit");
                child.kill();
                await exited;
            }
        },
    };
}

test("demo HTTP server enforces auth, role authorization, actor binding, payload size, and rate limit", async () => {
    const data = await mkdtemp(join(tmpdir(), "doc-sync-demo-guard-"));
    const grants = [
        {token: "tok-reader", actor: "reader", docId: "guarded", roles: ["read"]},
        {token: "tok-writer", actor: "writer", docId: "guarded", roles: ["read", "write"]},
        {token: "tok-admin", actor: "admin", docId: "*", roles: ["admin"]},
    ];
    const server = await startGuarded(data, {
        DOC_SYNC_AUTH_TOKENS: JSON.stringify(grants),
        DOC_SYNC_MAX_BODY_BYTES: "2048",
        DOC_SYNC_RATE_LIMIT_CAPACITY: "4",
        DOC_SYNC_RATE_LIMIT_REFILL: "0.1",
    });

    try {
        // 1. Missing or invalid credentials -> 401
        const unauth = await fetch(`${server.base}/api/docs/guarded/state`);
        assert.equal(unauth.status, 401);

        const wrongDoc = await fetch(`${server.base}/api/docs/other-doc/state`, {
            headers: {authorization: "Bearer tok-reader"},
        });
        assert.equal(wrongDoc.status, 401);

        // 2. Reader can read state, but cannot submit changes or reset -> 403
        const stateRes = await fetch(`${server.base}/api/docs/guarded/state`, {
            headers: {authorization: "Bearer tok-reader"},
        });
        assert.equal(stateRes.status, 200);
        const state = await stateRes.json() as {epoch: string; schemaVersion: string};

        const doc = new Doc("writer", DEMO_SCHEMA);
        const change = {actor: "writer", seq: 1, ops: doc.edit([{op: "insert", at: [0, 0], content: "hello"}]).ops};

        const readerWrite = await fetch(`${server.base}/api/docs/guarded/changes`, {
            method: "POST",
            headers: {
                authorization: "Bearer tok-reader",
                "content-type": "application/json",
                "x-doc-sync-protocol": "3",
                "x-doc-sync-epoch": state.epoch,
                "x-doc-sync-schema": state.schemaVersion,
            },
            body: JSON.stringify(change),
        });
        assert.equal(readerWrite.status, 403);

        // 3. Writer cannot spoof another actor -> 403
        const spoofed = await fetch(`${server.base}/api/docs/guarded/changes`, {
            method: "POST",
            headers: {
                authorization: "Bearer tok-writer",
                "content-type": "application/json",
                "x-doc-sync-protocol": "3",
                "x-doc-sync-epoch": state.epoch,
                "x-doc-sync-schema": state.schemaVersion,
            },
            body: JSON.stringify({...change, actor: "someone-else"}),
        });
        assert.equal(spoofed.status, 403);

        // 4. Writer can submit own change -> 200
        const accepted = await fetch(`${server.base}/api/docs/guarded/changes`, {
            method: "POST",
            headers: {
                authorization: "Bearer tok-writer",
                "content-type": "application/json",
                "x-doc-sync-protocol": "3",
                "x-doc-sync-epoch": state.epoch,
                "x-doc-sync-schema": state.schemaVersion,
            },
            body: JSON.stringify(change),
        });
        assert.equal(accepted.status, 200);
        assert.deepEqual(await accepted.json(), {serverSeq: 1});

        // 5. Malformed JSON -> 400
        const malformed = await fetch(`${server.base}/api/docs/guarded/changes`, {
            method: "POST",
            headers: {
                authorization: "Bearer tok-writer",
                "content-type": "application/json",
                "x-doc-sync-protocol": "3",
                "x-doc-sync-epoch": state.epoch,
                "x-doc-sync-schema": state.schemaVersion,
            },
            body: "{not-json",
        });
        assert.equal(malformed.status, 400);

        // 6. Oversized payload -> 413
        const oversized = await fetch(`${server.base}/api/docs/guarded/changes`, {
            method: "POST",
            headers: {
                authorization: "Bearer tok-writer",
                "content-type": "application/json",
                "x-doc-sync-protocol": "3",
                "x-doc-sync-epoch": state.epoch,
                "x-doc-sync-schema": state.schemaVersion,
            },
            body: JSON.stringify({pad: "x".repeat(3000)}),
        });
        assert.equal(oversized.status, 413);

        // 7. Writer cannot call admin reset -> 403
        const writerReset = await fetch(`${server.base}/api/docs/guarded/reset`, {
            method: "POST",
            headers: {authorization: "Bearer tok-writer"},
        });
        assert.equal(writerReset.status, 403);

        // 8. Rate limit exceeded for writer (capacity=5, already made 5 requests above) -> 429 + retry-after
        const limited = await fetch(`${server.base}/api/docs/guarded/state`, {
            headers: {authorization: "Bearer tok-writer"},
        });
        assert.equal(limited.status, 429);
        assert.ok(Number(limited.headers.get("retry-after")) >= 1);

        // 9. Admin has separate bucket and can reset -> 200
        const adminReset = await fetch(`${server.base}/api/docs/guarded/reset`, {
            method: "POST",
            headers: {authorization: "Bearer tok-admin"},
        });
        assert.equal(adminReset.status, 200);
    } finally {
        await server.stop();
        await rm(data, {recursive: true, force: true});
    }
});
