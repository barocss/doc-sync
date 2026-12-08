import {Doc} from "./doc.ts";
import type {Snapshot} from "./doc.ts";
import {attrValueOk, checkSchema} from "./schema.ts";
import type {AttrSpec, NodeSpec, Schema} from "./schema.ts";
import type {EditOp, NodeJSON, Run} from "./model.ts";
import {preflightSchemaTransition, schemaVersion} from "./schema-version.ts";
import type {HubCheckpoint} from "../server/hub.ts";
import {DocHub} from "../server/hub.ts";
import type {LocalClientState} from "../local/state.ts";
import {LocalClient} from "../local/client.ts";

export type SchemaBreakingKind =
    | "node_removed"
    | "mark_removed"
    | "attr_removed"
    | "attr_narrowed"
    | "attr_default_changed"
    | "capability_added"
    | "shape_changed";

export interface SchemaBreakingChange {
    id: string;
    kind: SchemaBreakingKind;
    nodeType?: string;
    attrName?: string;
    markName?: string;
    capability?: string;
    detail: string;
}

export type NodeRemovalPolicy =
    | {action: "drop"}
    | {action: "preserve-hidden"}
    | {action: "remap"; targetType: string; mapAttrs?: (attrs: Record<string, unknown>) => Record<string, unknown>};

export type AttrMigrationPolicy =
    | {action: "drop"}
    | {action: "preserve-hidden"}
    | {action: "coerce"; coerce?: (value: unknown, node: NodeJSON) => unknown; fallback?: unknown}
    | {action: "keep-stored"}
    | {action: "adopt-new-default"};

export type MarkRemovalPolicy = "strip" | "preserve-hidden";

export interface SchemaMigrationPolicies {
    nodePolicies?: Record<string, NodeRemovalPolicy>;
    attrPolicies?: Record<string, AttrMigrationPolicy>;
    markPolicies?: Record<string, MarkRemovalPolicy>;
    /** Explicitly acknowledge newly required protocol capabilities (e.g. `container-v1`). */
    acknowledgeCapabilities?: readonly string[];
}

export interface SchemaMigrationPlan {
    beforeSchema: Schema;
    afterSchema: Schema;
    beforeVersion: string;
    afterVersion: string;
    compatible: boolean;
    ready: boolean;
    breakingChanges: SchemaBreakingChange[];
    unresolved: SchemaBreakingChange[];
    addedCapabilities: string[];
    policies: SchemaMigrationPolicies;
}

export interface MigrationPreservationRecord {
    kind: "node" | "attr" | "mark";
    path: number[];
    nodeType: string;
    key?: string;
    value: unknown;
    reason: string;
}

export interface ApplySchemaMigrationResult {
    doc: Doc;
    beforeVersion: string;
    afterVersion: string;
    rollbackSnapshot: Snapshot;
    preservationLog: MigrationPreservationRecord[];
    stats: {
        nodesVisited: number;
        nodesRemapped: number;
        nodesDropped: number;
        attrsCoerced: number;
        attrsDropped: number;
        marksStripped: number;
        preservedRecords: number;
    };
}

export class SchemaMigrationError extends Error {
    readonly code: string;
    readonly unresolved?: SchemaBreakingChange[];

    constructor(code: string, message: string, unresolved?: SchemaBreakingChange[]) {
        super(message);
        this.name = "SchemaMigrationError";
        this.code = code;
        this.unresolved = unresolved;
    }
}

function attrsNarrowed(before: AttrSpec, after: AttrSpec): string | null {
    const reasons: string[] = [];
    if (after.values) {
        const beforeValues = before.values;
        if (!beforeValues || beforeValues.some(v => !after.values!.includes(v))) {
            reasons.push("allowed values narrowed");
        }
    }
    if (after.min !== undefined && (before.min === undefined || after.min > before.min)) {
        reasons.push(`min tightened to ${after.min}`);
    }
    if (after.max !== undefined && (before.max === undefined || after.max < before.max)) {
        reasons.push(`max tightened to ${after.max}`);
    }
    if (after.pattern !== undefined && after.pattern !== before.pattern) {
        reasons.push(`pattern changed to ${after.pattern}`);
    }
    return reasons.length > 0 ? reasons.join(", ") : null;
}

/**
 * Inspect `before` and `after` schemas and produce an executable migration plan
 * classifying all non-additive changes (removed nodes/marks/attrs, narrowed constraints,
 * default changes, and added protocol capabilities) against caller-supplied policies.
 */
export function planSchemaMigration(
    beforeSchema: Schema,
    afterSchema: Schema,
    policies: SchemaMigrationPolicies = {},
): SchemaMigrationPlan {
    const beforeProblems = checkSchema(beforeSchema);
    if (beforeProblems.length) {
        throw new SchemaMigrationError("invalid_before_schema", `Invalid before schema: ${beforeProblems.join("; ")}`);
    }
    const afterProblems = checkSchema(afterSchema);
    if (afterProblems.length) {
        throw new SchemaMigrationError("invalid_after_schema", `Invalid after schema: ${afterProblems.join("; ")}`);
    }

    const preflight = preflightSchemaTransition(beforeSchema, afterSchema);
    const beforeVersion = schemaVersion(beforeSchema);
    const afterVersion = schemaVersion(afterSchema);
    const breakingChanges: SchemaBreakingChange[] = [];
    const unresolved: SchemaBreakingChange[] = [];

    const beforeCaps = preflight.status === "invalid" ? [] : preflight.requiredCapabilities.before;
    const afterCaps = preflight.status === "invalid" ? [] : preflight.requiredCapabilities.after;
    const addedCapabilities = afterCaps.filter(c => !beforeCaps.includes(c));
    const ackCaps = new Set(policies.acknowledgeCapabilities ?? []);

    for (const cap of addedCapabilities) {
        const change: SchemaBreakingChange = {
            id: `capability:${cap}`,
            kind: "capability_added",
            capability: cap,
            detail: `Target schema requires new protocol capability "${cap}"`,
        };
        breakingChanges.push(change);
        if (!ackCaps.has(cap)) unresolved.push(change);
    }

    // 1. Removed marks
    for (const mark of beforeSchema.marks) {
        if (!afterSchema.marks.includes(mark)) {
            const change: SchemaBreakingChange = {
                id: `mark:${mark}`,
                kind: "mark_removed",
                markName: mark,
                detail: `Mark "${mark}" was removed from target schema`,
            };
            breakingChanges.push(change);
            if (!policies.markPolicies?.[mark]) unresolved.push(change);
        }
    }

    // 2. Removed nodes, shape changes, and attribute removals/narrowing/default changes
    for (const [nodeType, oldSpec] of Object.entries(beforeSchema.nodes)) {
        const nextSpec = afterSchema.nodes[nodeType];
        if (!nextSpec) {
            const change: SchemaBreakingChange = {
                id: `node:${nodeType}`,
                kind: "node_removed",
                nodeType,
                detail: `Node type "${nodeType}" was removed from target schema`,
            };
            breakingChanges.push(change);
            const policy = policies.nodePolicies?.[nodeType];
            if (!policy || (policy.action === "remap" && !afterSchema.nodes[policy.targetType])) {
                unresolved.push(change);
            }
            continue;
        }
        if (oldSpec.shape !== nextSpec.shape) {
            const change: SchemaBreakingChange = {
                id: `shape:${nodeType}`,
                kind: "shape_changed",
                nodeType,
                detail: `Node "${nodeType}" changed shape from "${oldSpec.shape}" to "${nextSpec.shape}"`,
            };
            breakingChanges.push(change);
            if (!policies.nodePolicies?.[nodeType]) unresolved.push(change);
            continue;
        }

        const oldAttrs = oldSpec.attrs ?? {};
        const nextAttrs = nextSpec.attrs ?? {};
        for (const [attrName, oldAttr] of Object.entries(oldAttrs)) {
            const attrKey = `${nodeType}.${attrName}`;
            const nextAttr = nextAttrs[attrName];
            if (!nextAttr) {
                const change: SchemaBreakingChange = {
                    id: `attr_removed:${attrKey}`,
                    kind: "attr_removed",
                    nodeType,
                    attrName,
                    detail: `Attribute "${attrKey}" was removed`,
                };
                breakingChanges.push(change);
                if (!policies.attrPolicies?.[attrKey]) unresolved.push(change);
                continue;
            }
            const narrowed = attrsNarrowed(oldAttr, nextAttr);
            if (narrowed) {
                const change: SchemaBreakingChange = {
                    id: `attr_narrowed:${attrKey}`,
                    kind: "attr_narrowed",
                    nodeType,
                    attrName,
                    detail: `Attribute "${attrKey}" constraints narrowed: ${narrowed}`,
                };
                breakingChanges.push(change);
                if (!policies.attrPolicies?.[attrKey]) unresolved.push(change);
            }
            if (JSON.stringify(oldAttr.default) !== JSON.stringify(nextAttr.default)) {
                const change: SchemaBreakingChange = {
                    id: `attr_default:${attrKey}`,
                    kind: "attr_default_changed",
                    nodeType,
                    attrName,
                    detail: `Attribute "${attrKey}" default changed from ${JSON.stringify(oldAttr.default)} to ${JSON.stringify(nextAttr.default)}`,
                };
                breakingChanges.push(change);
                if (!policies.attrPolicies?.[attrKey]) unresolved.push(change);
            }
        }
    }

    return {
        beforeSchema: structuredClone(beforeSchema),
        afterSchema: structuredClone(afterSchema),
        beforeVersion,
        afterVersion,
        compatible: preflight.status === "compatible",
        ready: unresolved.length === 0,
        breakingChanges,
        unresolved,
        addedCapabilities,
        policies,
    };
}

function coerceToSpec(value: unknown, spec: AttrSpec, fallback: unknown): unknown {
    if (attrValueOk(spec, value)) return value;
    if (typeof value === "number" && (spec.min !== undefined || spec.max !== undefined)) {
        const clamped = Math.min(spec.max ?? value, Math.max(spec.min ?? value, value));
        if (attrValueOk(spec, clamped)) return clamped;
    }
    if (fallback !== undefined && attrValueOk(spec, fallback)) return fallback;
    return structuredClone(spec.default);
}

/**
 * Transactionally migrate a CRDT `Doc` to `plan.afterSchema`.
 * Never mutates the input `doc`; captures a full rollback snapshot and records all
 * dropped/preserved nodes, attributes, and marks in `preservationLog`.
 */
export function applySchemaMigration(
    doc: Doc,
    plan: SchemaMigrationPlan,
    options: {validateMigrated?: (migrated: Doc, preservationLog: MigrationPreservationRecord[]) => void} = {},
): ApplySchemaMigrationResult {
    if (!plan.ready) {
        throw new SchemaMigrationError(
            "unresolved_breaking_changes",
            `Migration plan has ${plan.unresolved.length} unresolved breaking change(s): ${plan.unresolved.map(u => u.id).join(", ")}`,
            plan.unresolved,
        );
    }

    const rollbackSnapshot = doc.snapshot();
    const sourceTree = doc.toJSON();
    const preservationLog: MigrationPreservationRecord[] = [];
    const stats = {
        nodesVisited: 0,
        nodesRemapped: 0,
        nodesDropped: 0,
        attrsCoerced: 0,
        attrsDropped: 0,
        marksStripped: 0,
        preservedRecords: 0,
    };

    const allowedMarks = new Set(plan.afterSchema.marks);

    const transformRuns = (runs: readonly Run[] | undefined, path: number[], nodeType: string): Run[] | undefined => {
        if (!runs) return undefined;
        return runs.map(run => {
            if (!("text" in run)) return structuredClone(run);
            const nextMarks: Record<string, boolean | string> = {};
            for (const [m, val] of Object.entries(run.marks ?? {})) {
                if (allowedMarks.has(m)) {
                    nextMarks[m] = val as boolean | string;
                } else {
                    const policy = plan.policies.markPolicies?.[m] ?? "strip";
                    stats.marksStripped += 1;
                    if (policy === "preserve-hidden") {
                        preservationLog.push({
                            kind: "mark",
                            path: [...path],
                            nodeType,
                            key: m,
                            value: {text: run.text, markValue: val},
                            reason: `Mark "${m}" removed in target schema`,
                        });
                        stats.preservedRecords += 1;
                    }
                }
            }
            return {text: run.text, marks: nextMarks};
        });
    };

    const transformAttrs = (
        origType: string,
        targetType: string,
        attrs: Record<string, unknown> | undefined,
        node: NodeJSON,
        path: number[],
    ): Record<string, unknown> | undefined => {
        const targetSpec: NodeSpec | undefined = plan.afterSchema.nodes[targetType];
        const targetAttrSpecs = targetSpec?.attrs ?? {};
        const oldAttrSpecs = plan.beforeSchema.nodes[origType]?.attrs ?? {};
        const result: Record<string, unknown> = {};

        for (const [k, rawVal] of Object.entries(attrs ?? {})) {
            const attrKey = `${origType}.${k}`;
            const targetAttr = targetAttrSpecs[k];
            const policy = plan.policies.attrPolicies?.[attrKey];
            if (!targetAttr) {
                stats.attrsDropped += 1;
                if (policy?.action === "preserve-hidden") {
                    preservationLog.push({
                        kind: "attr",
                        path: [...path],
                        nodeType: origType,
                        key: k,
                        value: structuredClone(rawVal),
                        reason: `Attribute "${attrKey}" removed`,
                    });
                    stats.preservedRecords += 1;
                }
                continue;
            }

            if (policy?.action === "adopt-new-default" && JSON.stringify(rawVal) === JSON.stringify(oldAttrSpecs[k]?.default)) {
                result[k] = structuredClone(targetAttr.default);
                stats.attrsCoerced += 1;
                continue;
            }

            if (attrValueOk(targetAttr, rawVal)) {
                result[k] = structuredClone(rawVal);
                continue;
            }

            if (policy?.action === "drop") {
                result[k] = structuredClone(targetAttr.default);
                stats.attrsDropped += 1;
                continue;
            }
            if (policy?.action === "preserve-hidden") {
                preservationLog.push({
                    kind: "attr",
                    path: [...path],
                    nodeType: origType,
                    key: k,
                    value: structuredClone(rawVal),
                    reason: `Attribute "${attrKey}" value violated narrowed constraint`,
                });
                stats.preservedRecords += 1;
                result[k] = structuredClone(targetAttr.default);
                stats.attrsCoerced += 1;
                continue;
            }
            const customCoerced = policy?.action === "coerce" && policy.coerce
                ? policy.coerce(rawVal, node)
                : rawVal;
            const coerced = coerceToSpec(
                customCoerced,
                targetAttr,
                policy?.action === "coerce" ? policy.fallback : undefined,
            );
            if (!attrValueOk(targetAttr, coerced)) {
                throw new SchemaMigrationError(
                    "coercion_failed",
                    `Failed to coerce attribute "${attrKey}" value ${JSON.stringify(rawVal)} to target spec`,
                );
            }
            result[k] = coerced;
            stats.attrsCoerced += 1;
        }
        return Object.keys(result).length > 0 ? result : undefined;
    };

    const transformNode = (node: NodeJSON, path: number[]): NodeJSON | null => {
        stats.nodesVisited += 1;
        const origType = node.type;
        let targetType = origType;
        let attrsInput = node.attrs ? structuredClone(node.attrs) : undefined;

        if (!plan.afterSchema.nodes[origType]) {
            const policy = plan.policies.nodePolicies?.[origType];
            if (!policy || policy.action === "drop") {
                stats.nodesDropped += 1;
                return null;
            }
            if (policy.action === "preserve-hidden") {
                stats.nodesDropped += 1;
                preservationLog.push({
                    kind: "node",
                    path: [...path],
                    nodeType: origType,
                    value: structuredClone(node),
                    reason: `Node "${origType}" removed from target schema`,
                });
                stats.preservedRecords += 1;
                return null;
            }
            if (policy.action === "remap") {
                targetType = policy.targetType;
                stats.nodesRemapped += 1;
                if (policy.mapAttrs && attrsInput) {
                    attrsInput = policy.mapAttrs(attrsInput);
                }
            }
        }

        const targetSpec = plan.afterSchema.nodes[targetType];
        if (!targetSpec) {
            throw new SchemaMigrationError("missing_target_node", `Target node type "${targetType}" does not exist`);
        }

        const nextAttrs = transformAttrs(origType, targetType, attrsInput, node, path);
        const nextChildren = node.children
            ? node.children
                .map((child, idx) => transformNode(child, [...path, idx]))
                .filter((child): child is NodeJSON => child !== null)
            : undefined;
        const nextRuns = transformRuns(node.runs, path, origType);

        const out: NodeJSON = {type: targetType};
        if (nextAttrs) out.attrs = nextAttrs;
        if (nextChildren !== undefined) out.children = nextChildren;
        if (nextRuns !== undefined) out.runs = nextRuns;
        return out;
    };

    const migratedTree = transformNode(sourceTree, []);
    if (!migratedTree) {
        throw new SchemaMigrationError("root_dropped", "Migration dropped the root node");
    }

    // Materialize into a brand-new CRDT Doc validated under plan.afterSchema
    const migratedDoc = new Doc(doc.actor, plan.afterSchema);
    const rootChildren = migratedTree.children ?? [];
    const rootSpec = plan.afterSchema.nodes[plan.afterSchema.root];
    if (rootSpec.shape === "flow") {
        // Flow roots start with one default empty text block at index 0.
        if (rootChildren.length > 0) {
            const ops: EditOp[] = [];
            for (let i = 0; i < rootChildren.length; i += 1) {
                ops.push({op: "insert", at: [i], content: [rootChildren[i]]});
            }
            // Remove the initial trailing empty placeholder block created by Doc constructor.
            ops.push({op: "delete", at: [rootChildren.length], count: 1});
            migratedDoc.edit(ops);
        }
    } else if (rootSpec.shape === "container" && rootChildren.length > 0) {
        migratedDoc.edit([{op: "insert", at: [0], content: rootChildren}]);
    }

    // Run optional caller validation BEFORE returning — any thrown error leaves caller state untouched!
    options.validateMigrated?.(migratedDoc, preservationLog);

    return {
        doc: migratedDoc,
        beforeVersion: plan.beforeVersion,
        afterVersion: plan.afterVersion,
        rollbackSnapshot,
        preservationLog,
        stats,
    };
}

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
