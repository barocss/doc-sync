import type {Doc} from "../crdt/doc.ts";
import type {Schema} from "../crdt/schema.ts";
import {
    SchemaMigrationError,
    applySchemaMigration,
    planSchemaMigration,
} from "../crdt/schema-migration.ts";
import type {
    ApplySchemaMigrationResult,
    MigrationPreservationRecord,
    SchemaMigrationPolicies,
} from "../crdt/schema-migration.ts";
import {DocHub} from "./hub.ts";
import type {HubCheckpoint} from "./hub.ts";

export interface MigrateHubSchemaOptions {
    policies?: SchemaMigrationPolicies;
    /** Optional pre-commit persistence hook; throwing triggers an automatic clean rollback with zero mutation. */
    onCommit?: (payload: {
        beforeVersion: string;
        afterVersion: string;
        checkpoint: HubCheckpoint;
        preservationLog: MigrationPreservationRecord[];
    }) => void;
    validateMigrated?: (migrated: Doc, preservationLog: MigrationPreservationRecord[]) => void;
}

export interface MigrateHubSchemaResult {
    hub: DocHub;
    rollbackCheckpoint: HubCheckpoint;
    beforeEpoch: string;
    afterEpoch: string;
    beforeVersion: string;
    afterVersion: string;
    preservationLog: MigrationPreservationRecord[];
    stats: ApplySchemaMigrationResult["stats"];
}

/**
 * Transactionally migrate a live `DocHub` across an incompatible schema transition.
 * Produces a fresh epoch `DocHub` seeded with the migrated snapshot while returning an
 * exact `rollbackCheckpoint` so any failure or post-migration abort restores the prior
 * epoch and document state losslessly.
 */
export function migrateHubSchema(
    hub: DocHub,
    nextSchema: Schema,
    base: {epoch: string; serverSeq: number; schemaVersion: string},
    options: MigrateHubSchemaOptions = {},
): MigrateHubSchemaResult {
    const currentSchema = hub.getSchema();
    if (!currentSchema || !hub.schemaVersion) {
        throw new SchemaMigrationError("schema_free_hub", "Cannot migrate a schema-free DocHub");
    }
    if (base.epoch !== hub.epoch || base.serverSeq !== hub.serverSeq || base.schemaVersion !== hub.schemaVersion) {
        throw new SchemaMigrationError("stale_base", "Stale schema migration base");
    }

    const rollbackCheckpoint = hub.checkpoint();
    const plan = planSchemaMigration(currentSchema, nextSchema, options.policies);
    const applied = applySchemaMigration(hub.doc, plan, {validateMigrated: options.validateMigrated});

    const freshBase = new DocHub({schema: plan.afterSchema}).checkpoint();
    const nextHub = DocHub.fromCheckpoint(
        {...freshBase, snapshot: applied.doc.snapshot()},
        {schema: plan.afterSchema},
    );
    const nextCheckpoint = nextHub.checkpoint();

    // Execute persistence / validation hook before returning; any error leaves original `hub` 100% untouched.
    options.onCommit?.({
        beforeVersion: applied.beforeVersion,
        afterVersion: applied.afterVersion,
        checkpoint: nextCheckpoint,
        preservationLog: applied.preservationLog,
    });

    return {
        hub: nextHub,
        rollbackCheckpoint,
        beforeEpoch: hub.epoch,
        afterEpoch: nextHub.epoch,
        beforeVersion: applied.beforeVersion,
        afterVersion: applied.afterVersion,
        preservationLog: applied.preservationLog,
        stats: applied.stats,
    };
}

/** Losslessly restore a `DocHub` from its pre-migration rollback checkpoint. */
export function rollbackHubMigration(rollbackCheckpoint: HubCheckpoint, originalSchema: Schema): DocHub {
    return DocHub.fromCheckpoint(rollbackCheckpoint, {schema: originalSchema});
}
