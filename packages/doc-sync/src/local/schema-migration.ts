import {Doc} from "../crdt/doc.ts";
import type {Snapshot} from "../crdt/doc.ts";
import type {Schema} from "../crdt/schema.ts";
import type {EditOp} from "../crdt/model.ts";
import {
    applySchemaMigration,
    planSchemaMigration,
} from "../crdt/schema-migration.ts";
import type {
    MigrationPreservationRecord,
    SchemaMigrationPolicies,
} from "../crdt/schema-migration.ts";
import type {LocalClientState} from "./state.ts";
import {LocalClient} from "./client.ts";

export interface LocalClientMigrationResult {
    state: LocalClientState;
    rollbackState: LocalClientState;
    beforeVersion: string;
    afterVersion: string;
    preservationLog: MigrationPreservationRecord[];
    preservedHistory: {canUndo: boolean; canRedo: boolean};
    handoffSnapshot: Snapshot;
}

/**
 * Migrate a `Client(local)` / `LocalClient` persisted state across a non-additive schema change
 * for offline-to-sync (L4) handoff, returning a validated `LocalClientState`, a lossless
 * `rollbackState`, preserved hidden content, and a clean snapshot for server seeding.
 */
export function migrateLocalClientState(
    localState: LocalClientState,
    beforeSchema: Schema,
    afterSchema: Schema,
    policies: SchemaMigrationPolicies = {},
): LocalClientMigrationResult {
    const rollbackState = structuredClone(localState);
    const sourceClient = LocalClient.fromState(rollbackState, {schema: beforeSchema});
    try {
        const plan = planSchemaMigration(beforeSchema, afterSchema, policies);
        const hist = sourceClient.historyStatus();
        const sourceDoc = Doc.fromSnapshot(sourceClient.actor, sourceClient.snapshot(), beforeSchema);
        const applied = applySchemaMigration(sourceDoc, plan);

        const nextClient = new LocalClient({
            schema: plan.afterSchema,
            actor: sourceClient.actor,
        });
        try {
            const migratedTree = applied.doc.toJSON();
            const rootChildren = migratedTree.children ?? [];
            const rootSpec = plan.afterSchema.nodes[plan.afterSchema.root];
            if (rootSpec.shape === "flow" && rootChildren.length > 0) {
                const ops: EditOp[] = [];
                for (let i = 0; i < rootChildren.length; i += 1) {
                    ops.push({op: "insert", at: [i], content: [rootChildren[i]]});
                }
                ops.push({op: "delete", at: [rootChildren.length], count: 1});
                nextClient.edit(ops);
            } else if (rootSpec.shape === "container" && rootChildren.length > 0) {
                nextClient.edit([{op: "insert", at: [0], content: rootChildren}]);
            }
            const nextState = nextClient.captureState();
            // Round-trip validation guarantees the migrated state reopens cleanly.
            const verified = LocalClient.fromState(nextState, {schema: plan.afterSchema});
            const handoffSnapshot = verified.snapshot();
            verified.dispose();
            return {
                state: nextState,
                rollbackState,
                beforeVersion: applied.beforeVersion,
                afterVersion: applied.afterVersion,
                preservationLog: applied.preservationLog,
                preservedHistory: {canUndo: hist.canUndo, canRedo: hist.canRedo},
                handoffSnapshot,
            };
        } finally {
            nextClient.dispose();
        }
    } finally {
        sourceClient.dispose();
    }
}
