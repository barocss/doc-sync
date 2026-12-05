import test from "node:test";
import assert from "node:assert/strict";
import {Client} from "../src/client/index.ts";
import type {Schema} from "../src/crdt/schema.ts";
import {LocalPeerHost} from "../src/server/index.ts";
import {RtcDataChannelSocket, createWebRtcTransport} from "../src/sync/index.ts";
import type {RtcDataChannelLike} from "../src/sync/index.ts";

const SCHEMA: Schema = {
    root: "document",
    marks: ["bold"],
    nodes: {
        document: {shape: "flow", children: ["paragraph"], default: "paragraph"},
        paragraph: {shape: "text"},
    },
};

function createMockRtcChannelPair(): {
    a: RtcDataChannelLike;
    b: RtcDataChannelLike;
    sentByA: string[];
    sentByB: string[];
} {
    let stateA: RtcDataChannelLike["readyState"] = "open";
    let stateB: RtcDataChannelLike["readyState"] = "open";
    const sentByA: string[] = [];
    const sentByB: string[] = [];

    const a: RtcDataChannelLike = {
        get readyState() { return stateA; },
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
        send(data: string) {
            if (stateA !== "open") throw new Error("Channel A closed");
            sentByA.push(data);
            queueMicrotask(() => {
                if (stateB === "open") b.onmessage?.({data});
            });
        },
        close() {
            if (stateA === "closed") return;
            stateA = "closed";
            stateB = "closed";
            queueMicrotask(() => {
                a.onclose?.();
                b.onclose?.();
            });
        },
    };

    const b: RtcDataChannelLike = {
        get readyState() { return stateB; },
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
        send(data: string) {
            if (stateB !== "open") throw new Error("Channel B closed");
            sentByB.push(data);
            queueMicrotask(() => {
                if (stateA === "open") a.onmessage?.({data});
            });
        },
        close() {
            if (stateB === "closed") return;
            stateB = "closed";
            stateA = "closed";
            queueMicrotask(() => {
                b.onclose?.();
                a.onclose?.();
            });
        },
    };

    return {a, b, sentByA, sentByB};
}

async function waitFor(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
    const start = Date.now();
    while (!predicate()) {
        if (Date.now() - start > timeoutMs) {
            throw new Error("Timed out waiting for condition");
        }
        await new Promise(resolve => setTimeout(resolve, 10));
    }
}

function readFirstText(client: Client): string {
    const run = client.model().children?.[0]?.runs?.[0];
    return run && "text" in run ? run.text : "";
}

test("RtcDataChannelSocket transparently chunks and reassembles large payloads", async () => {
    const pair = createMockRtcChannelPair();
    const sender = new RtcDataChannelSocket(pair.a, {maxChunkChars: 100});
    const receiver = new RtcDataChannelSocket(pair.b, {maxChunkChars: 100});

    const received: string[] = [];
    receiver.onmessage = event => {
        if (typeof event.data === "string") received.push(event.data);
    };

    const bigPayload = JSON.stringify({type: "test", body: "x".repeat(420)});
    sender.send(bigPayload);

    await waitFor(() => received.length === 1);
    assert.equal(received[0], bigPayload);
    // Verify it actually went across the wire in multiple SCTP-sized chunks.
    assert.equal(pair.sentByA.length >= 5, true);

    sender.close();
});

test("LocalPeerHost + WebRTC RTCDataChannel synchronizes host and remote peer offline and exports changes", async () => {
    const host = new LocalPeerHost({
        defaultDocId: "offline-doc-1",
        hubOptions: {schema: SCHEMA},
        rtcSocketOptions: {maxChunkChars: 160},
    });

    const rtcPair = createMockRtcChannelPair();
    host.attachPeer(rtcPair.b);

    const hostClient = new Client({
        schema: SCHEMA,
        actor: "host-tab",
        transport: host.createLocalTransport("host-tab"),
    });
    const remoteClient = new Client({
        schema: SCHEMA,
        actor: "peer-tab",
        transport: createWebRtcTransport(rtcPair.a, {
            docId: "offline-doc-1",
            actor: "peer-tab",
            socketOptions: {maxChunkChars: 160},
        }),
    });

    hostClient.connect();
    remoteClient.connect();

    try {
        await waitFor(() => host.peerCount === 2);
        await new Promise(resolve => setTimeout(resolve, 25));

        // Host writes a long string (forces chunked WebRTC delivery), remote peer appends concurrently.
        const prefix = "Offline P2P: " + "a".repeat(220);
        hostClient.edit([{op: "insert", at: [0, 0], content: prefix}]);
        await waitFor(() => readFirstText(remoteClient) === prefix);

        remoteClient.edit([{op: "insert", at: [0, prefix.length], content: " [synced]"}]);
        await waitFor(() => readFirstText(hostClient) === prefix + " [synced]");

        // Verify chunking occurred over the WebRTC channel.
        assert.equal(rtcPair.sentByB.some(msg => msg.startsWith('{"__ds_chunk":1,')), true);

        // Verify offline changes and checkpoint can be exported for cloud reconciliation.
        const pending = await host.listPendingChanges();
        assert.equal(pending.length >= 2, true);
        const checkpoint = await host.exportCheckpoint();
        assert.equal(checkpoint.serverSeq >= 2, true);

        // Closing remote channel decrements peerCount cleanly.
        rtcPair.a.close();
        await waitFor(() => host.peerCount === 1);
    } finally {
        hostClient.disconnect();
        remoteClient.disconnect();
        host.dispose();
    }
});
