import test from "node:test";
import assert from "node:assert/strict";
import {
    Client,
    Doc,
    SchemaMigrationError,
    applySchemaMigration,
    migrateHubSchema,
    migrateLocalClientState,
    planSchemaMigration,
    rollbackHubMigration,
} from "../src/index.ts";
import type {Schema} from "../src/index.ts";
import {DocHub} from "../src/server/index.ts";

const SCHEMA_V1: Schema = {
    root: "document",
    marks: ["bold", "italic", "deprecated_mark"],
    nodes: {
        document: {shape: "flow", children: ["paragraph", "heading", "callout"], default: "paragraph"},
        paragraph: {
            shape: "text",
            attrs: {
                align: {default: "left", values: ["left", "center", "right", "justify"]},
                legacyTag: {default: ""},
            },
        },
        heading: {
            shape: "text",
            attrs: {
                level: {default: 1, min: 1, max: 6},
            },
        },
        callout: {
            shape: "text",
            attrs: {
                tone: {default: "info", values: ["info", "warn", "danger"]},
            },
        },
    },
};

const SCHEMA_V2: Schema = {
    root: "document",
    marks: ["bold", "italic"],
    nodes: {
        document: {shape: "flow", children: ["paragraph", "heading"], default: "paragraph"},
        paragraph: {
            shape: "text",
            attrs: {
                align: {default: "left", values: ["left", "center", "right"]},
            },
        },
        heading: {
            shape: "text",
            attrs: {
                level: {default: 2, min: 1, max: 3},
            },
        },
    },
};

test("planSchemaMigration detects non-additive changes and blocks execution until policies resolve them", () => {
    const unresolvedPlan = planSchemaMigration(SCHEMA_V1, SCHEMA_V2);
    assert.equal(unresolvedPlan.compatible, false);
    assert.equal(unresolvedPlan.ready, false);
    const kinds = new Set(unresolvedPlan.breakingChanges.map(b => b.kind));
    assert.equal(kinds.has("mark_removed"), true);
    assert.equal(kinds.has("node_removed"), true);
    assert.equal(kinds.has("attr_removed"), true);
    assert.equal(kinds.has("attr_narrowed"), true);
    assert.equal(kinds.has("attr_default_changed"), true);

    const doc = new Doc("alice", SCHEMA_V1);
    assert.throws(
        () => applySchemaMigration(doc, unresolvedPlan),
        err => err instanceof SchemaMigrationError && err.code === "unresolved_breaking_changes",
    );
});

test("applySchemaMigration remaps removed nodes, coerces narrowed attrs, strips/preserves marks, and leaves source doc untouched", () => {
    const doc = new Doc("alice", SCHEMA_V1);
    doc.edit([
        {op: "insert", at: [0, 0], content: "Hello "},
        {op: "update", at: [0, 0], length: 6, attrs: {bold: true, deprecated_mark: true}},
        {op: "update", at: [0], attrs: {align: "justify", legacyTag: "audit-42"}},
        {op: "insert", at: [1], content: [{type: "heading", attrs: {level: 5}, runs: [{text: "Deep Heading", marks: {}}]}]},
        {op: "insert", at: [2], content: [{type: "callout", attrs: {tone: "warn"}, runs: [{text: "Important notice", marks: {}}]}]},
    ]);

    const plan = planSchemaMigration(SCHEMA_V1, SCHEMA_V2, {
        nodePolicies: {callout: {action: "remap", targetType: "paragraph"}},
        markPolicies: {deprecated_mark: "preserve-hidden"},
        attrPolicies: {
            "paragraph.align": {action: "coerce", fallback: "left"},
            "paragraph.legacyTag": {action: "preserve-hidden"},
            "heading.level": {action: "coerce"},
        },
    });
    assert.equal(plan.ready, true);

    const result = applySchemaMigration(doc, plan);
    assert.equal(result.stats.nodesRemapped, 1);
    assert.equal(result.stats.marksStripped, 1);
    assert.equal(result.stats.attrsDropped, 2); // paragraph.legacyTag + callout.tone on remap
    assert.ok(result.stats.attrsCoerced >= 2);
    assert.equal(result.preservationLog.some(p => p.kind === "mark" && p.key === "deprecated_mark"), true);
    assert.equal(result.preservationLog.some(p => p.kind === "attr" && p.key === "legacyTag" && p.value === "audit-42"), true);

    const migratedJson = result.doc.toJSON();
    assert.equal(migratedJson.children?.length, 3);
    assert.equal(migratedJson.children?.[0].attrs?.align, "left");
    assert.equal(migratedJson.children?.[1].attrs?.level, 3); // Clamped from 5 -> max 3
    assert.equal(migratedJson.children?.[2].type, "paragraph"); // Callout remapped to paragraph
    assert.equal((migratedJson.children?.[2].runs?.[0] as {text: string}).text, "Important notice");

    // Original doc remains 100% untouched for rollback safety
    assert.equal(doc.toJSON().children?.[2].type, "callout");
});

test("migrateHubSchema enforces optimistic base, rolls back cleanly on commit failure, and restores losslessly via rollbackHubMigration", () => {
    const hub = new DocHub({schema: SCHEMA_V1});
    const doc = new Doc("alice", SCHEMA_V1);
    const ops = doc.edit([
        {op: "insert", at: [0, 0], content: "Live production doc"},
        {op: "insert", at: [1], content: [{type: "callout", attrs: {tone: "danger"}, runs: [{text: "Hidden warning", marks: {}}]}]},
    ]).ops;
    hub.submit({actor: "alice", seq: 1, ops});

    const policies = {
        nodePolicies: {callout: {action: "preserve-hidden" as const}},
        markPolicies: {deprecated_mark: "strip" as const},
        attrPolicies: {
            "paragraph.align": {action: "coerce" as const, fallback: "left"},
            "paragraph.legacyTag": {action: "drop" as const},
            "heading.level": {action: "coerce" as const},
        },
    };

    // 1. Stale base rejected (concurrent edit protection)
    assert.throws(
        () => migrateHubSchema(hub, SCHEMA_V2, {epoch: hub.epoch, serverSeq: 0, schemaVersion: hub.schemaVersion!}, {policies}),
        err => err instanceof SchemaMigrationError && err.code === "stale_base",
    );

    // 2. Failing onCommit hook rolls back without mutating hub
    assert.throws(
        () => migrateHubSchema(
            hub,
            SCHEMA_V2,
            {epoch: hub.epoch, serverSeq: hub.serverSeq, schemaVersion: hub.schemaVersion!},
            {
                policies,
                onCommit() { throw new Error("Simulated storage write failure"); },
            },
        ),
        /Simulated storage write failure/,
    );
    assert.equal(hub.doc.toJSON().children?.length, 2);
    assert.equal(hub.doc.toJSON().children?.[1].type, "callout");

    // 3. Successful migration advances epoch & preserves removed callout in preservationLog
    const migrated = migrateHubSchema(
        hub,
        SCHEMA_V2,
        {epoch: hub.epoch, serverSeq: hub.serverSeq, schemaVersion: hub.schemaVersion!},
        {policies},
    );
    assert.notEqual(migrated.afterEpoch, migrated.beforeEpoch);
    assert.equal(migrated.hub.doc.toJSON().children?.length, 1);
    assert.equal(migrated.preservationLog.some(p => p.kind === "node" && p.nodeType === "callout"), true);

    // 4. Explicit rollback restores exact pre-migration epoch, seq, and callout node
    const restored = rollbackHubMigration(migrated.rollbackCheckpoint, SCHEMA_V1);
    assert.equal(restored.epoch, hub.epoch);
    assert.equal(restored.serverSeq, hub.serverSeq);
    assert.equal(restored.doc.toJSON().children?.length, 2);
    assert.equal(restored.doc.toJSON().children?.[1].type, "callout");
});

test("migrateLocalClientState transitions Client(local) across non-additive schema for L4 sync handoff", () => {
    const local = new Client({schema: SCHEMA_V1, actor: "offline-alice"});
    local.edit([
        {op: "insert", at: [0, 0], content: "Offline draft"},
        {op: "insert", at: [1], content: [{type: "callout", attrs: {tone: "info"}, runs: [{text: "Convert me", marks: {}}]}]},
    ]);
    const captured = local.captureState();
    local.dispose();

    const migrated = migrateLocalClientState(captured, SCHEMA_V1, SCHEMA_V2, {
        nodePolicies: {callout: {action: "remap", targetType: "paragraph"}},
        markPolicies: {deprecated_mark: "strip"},
        attrPolicies: {
            "paragraph.align": {action: "coerce", fallback: "left"},
            "paragraph.legacyTag": {action: "drop"},
            "heading.level": {action: "coerce"},
        },
    });
    assert.equal(migrated.preservedHistory.canUndo, true);

    // Reopen migrated local state with Client(SCHEMA_V2) cleanly
    const reopened = Client.fromState(migrated.state, {schema: SCHEMA_V2});
    assert.equal(reopened.model().children?.length, 2);
    assert.equal(reopened.model().children?.[1].type, "paragraph");
    assert.equal((reopened.model().children?.[1].runs?.[0] as {text: string}).text, "Convert me");
    reopened.dispose();

    // And hand off cleanly into a synced DocHub(SCHEMA_V2)
    const hubBase = new DocHub({schema: SCHEMA_V2}).checkpoint();
    const hubV2 = DocHub.fromCheckpoint({...hubBase, snapshot: migrated.handoffSnapshot}, {schema: SCHEMA_V2});
    assert.equal(hubV2.doc.toJSON().children?.length, 2);
});
