import {test} from "node:test";
import assert from "node:assert/strict";
import {Doc} from "../src/crdt/doc.ts";
import {History, inspectHistorySnapshot} from "../src/crdt/history.ts";
import type {Schema} from "../src/crdt/schema.ts";
import {validateCheckpointDocument} from "../src/engine/checkpoint-validation.ts";
import {DocHub} from "../src/server/hub.ts";

const SCHEMA: Schema = {
    root: "document",
    marks: ["bold"],
    nodes: {
        document: {shape: "flow", children: ["paragraph"], default: "paragraph"},
        paragraph: {shape: "text"},
    },
};

const RECORD = {caretBefore: "", caretAfter: ""};

function readText(doc: Doc): string {
    const run = doc.toJSON().children?.[0]?.runs?.[0];
    return run && "text" in run ? run.text : "";
}

test("History v2 preserves delete origin provenance across undo, checkpoint restore, and redo for foreign targets", () => {
    const docB = new Doc("B", SCHEMA);
    const insertOps = docB.edit([{op: "insert", at: [0, 0], content: "abc"}]).ops;

    const docA = new Doc("A", SCHEMA);
    for (const op of insertOps) docA.apply(op);

    const history = new History();
    const deleteOps = docA.edit([{op: "delete", at: [0, 0], count: 1}]).ops;
    history.record(deleteOps, docA, RECORD);

    const v2BeforeUndo = history.snapshot({version: 2});
    assert.equal(v2BeforeUndo.version, 2);
    const originalStep = (v2BeforeUndo.undo[0] as {steps: Array<{delAt: {actor: string; lamport: number}; origin: {kind: string; ticket: {actor: string; lamport: number}}}>}).steps[0];
    assert.equal(originalStep.origin.kind, "delete");
    assert.deepEqual(originalStep.origin.ticket, originalStep.delAt);
    assert.equal(originalStep.origin.ticket.actor, "A");

    // Undo deletion: delAt becomes null in redo stack, but v2 origin.ticket remains intact!
    history.undo(docA);
    assert.equal(readText(docA), "abc");

    const v2AfterUndo = history.snapshot({version: 2});
    const redoStep = (v2AfterUndo.redo[0] as {steps: Array<{delAt: null; ids: Array<{actor: string}>; origin: {kind: string; ticket: {actor: string; lamport: number}}}>}).steps[0];
    assert.equal(redoStep.delAt, null);
    assert.equal(redoStep.ids[0].actor, "B");
    assert.equal(redoStep.origin.kind, "delete");
    assert.deepEqual(redoStep.origin.ticket, originalStep.origin.ticket);

    // Strict inspector confirms zero legacy-unverified steps.
    const inspection = inspectHistorySnapshot(v2AfterUndo, {legacyPolicy: "strict"});
    assert.equal(inspection.version, 2);
    assert.equal(inspection.originExistenceSteps, 1);
    assert.equal(inspection.legacyExistenceSteps, 0);
    assert.equal(inspection.legacyActionsBlocked, false);

    // Validate against document & actor A succeeds even though ids[0] is owned by B.
    const docSnapshot = docA.snapshot();
    assert.doesNotThrow(() => {
        validateCheckpointDocument(docA, v2AfterUndo, docSnapshot, "A", msg => { throw new Error(msg); });
    });

    // Forged actor B attempting to claim A's v2 redo step must fail validation.
    assert.throws(() => {
        validateCheckpointDocument(docA, v2AfterUndo, docSnapshot, "B", msg => { throw new Error(msg); });
    }, /history belongs to another actor/);

    // Restore from v2 snapshot and execute redo -> undo cycle preserving original provenance.
    const restored = History.fromSnapshot(v2AfterUndo);
    restored.redo(docA);
    assert.equal(readText(docA), "bc");
    const v2AfterRedo = restored.snapshot({version: 2});
    const undoStepAfterRedo = (v2AfterRedo.undo[0] as {steps: Array<{delAt: {actor: string; lamport: number}; origin: {kind: string; ticket: {actor: string; lamport: number}}}>}).steps[0];
    assert.deepEqual(undoStepAfterRedo.origin.ticket, originalStep.origin.ticket);
    assert.equal(undoStepAfterRedo.delAt.lamport > originalStep.origin.ticket.lamport, true);

    restored.undo(docA);
    assert.equal(readText(docA), "abc");
});

test("History v2 rejects v1 snapshots naively relabeled as version 2 and stays compatible with DocHub.checkpoint", () => {
    const hub = new DocHub({schema: SCHEMA});
    const doc = new Doc("A", SCHEMA);
    const history = new History();

    const ops = doc.edit([{op: "insert", at: [0, 0], content: "hello"}]).ops;
    history.record(ops, doc, RECORD);
    hub.submit({actor: "A", seq: 1, ops});

    // Relabeling v1 snapshot to version 2 without origin must throw.
    const forgedV2 = {...history.snapshot({version: 1}), version: 2};
    assert.throws(() => History.fromSnapshot(forgedV2), /Invalid history snapshot/);

    // Server DocHub.checkpoint + fromCheckpoint stays format v1 and matches client v2 history.
    const hubCheckpoint = hub.checkpoint();
    assert.equal(hubCheckpoint.format, "doc-sync-hub-checkpoint-v1");
    const restoredHub = DocHub.fromCheckpoint(hubCheckpoint, {schema: SCHEMA});
    assert.equal(restoredHub.epoch, hub.epoch);
    assert.equal(restoredHub.serverSeq, 1);

    const clientV2 = history.snapshot({version: 2});
    const restoredHistory = History.fromSnapshot(clientV2);
    assert.equal(restoredHistory.snapshot({version: 2}).version, 2);
});
