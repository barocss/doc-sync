/**
 * 핵심 — 문서 CRDT. 의존성 없음.
 *
 *   Doc          토큰 줄 CRDT 문서 (연산 적용·검사·모델 계산·GC)
 *   edit(...)    모델 연산(insert·delete·update·split·merge) → CRDT 연산   (Doc.edit)
 *   commands     편집기 의도(글 넣기, Enter, Backspace, 표 행·열 …)를 모델 연산으로
 *   History      참여자별 되돌리기·다시하기
 *   Schema       바깥에서 주입하는 문서 모양
 */

export * as commands from "./crdt/commands.ts";
export {Doc, MAIN, cellAttrKey, cellSlot, comparePos, isAlive, samePos, slotKey, slotTicket, spanKey} from "./crdt/doc.ts";
export {anchorAt, blockPath, childCount, compileEdits, flowPath, gridPath, pathAt, pathOfPos, posOfPath, resolvePath, visibleBlocks} from "./crdt/edit.ts";
export {History, inspectHistorySnapshot} from "./crdt/history.ts";
export {applyEdit, applyEdits, canonMarks, canonical, diffModels, inheritedMarks, markOrder, runsToChunks, runsToUnits, unitsToRuns} from "./crdt/model.ts";
export {acceptsText, attrValueOk, checkSchema, diagnoseAtomicAttributePatterns, diagnoseAtomicAttributeBounds, diagnoseAtomicAttributeEnums, diagnoseMarkNameConflicts, gridParts, groupOf, inlineTypes, storedTypes} from "./crdt/schema.ts";
export {assertCompatibleSchema, preflightSchemaTransition, schemaVersion} from "./crdt/schema-version.ts";
export {Clock, ROOT, compareTicket, keyOf, shortOf, ticketOf} from "./crdt/ticket.ts";
export type {AtomBlock, Block, DocOptions, FlowBlock, GridBlock, Item, Line, LineLayout, LineLayoutEntry, Op, Pos, Snapshot, SpanValue, TextBlock} from "./crdt/doc.ts";
export {
    BINARY_CODEC_MAGIC,
    BINARY_WIRE_CAPABILITY,
    BinaryCodecError,
    decodeBinaryOps,
    decodeBinarySnapshot,
    decodeBinaryWsClientFrame,
    decodeBinaryWsServerFrame,
    encodeBinaryOps,
    encodeBinarySnapshot,
    encodeBinaryWsClientFrame,
    encodeBinaryWsServerFrame,
    inspectBinaryFrame,
    isBinaryBuffer,
    isBinaryFrame,
    payloadByteLength,
} from "./crdt/binary-codec.ts";
export type {BinaryDecodeOptions, BinaryEncodeOpsOptions} from "./crdt/binary-codec.ts";
export type {HistorySnapshot, HistorySnapshotInspection, RecordOptions} from "./crdt/history.ts";
export type {EditOp, Marks, ModelPath, NodeJSON, Run, Unit} from "./crdt/model.ts";
export type {AtomicAttributePatternDiagnostic, AtomicAttributeBoundsDiagnostic, AtomicAttributeEnumDiagnostic, MarkNameConflictDiagnostic, AtomSpec, AttrSpec, CellSpec, ContainerSpec, DocumentSchema, FlowSpec, GraphicSchema, GridSpec, GroupSpec, InlineSpec, NodeSpec, OrderedSpec, RowSpec, Schema, SchemaDomain, Shape, SpanSpec, TextSpec, UiSpec} from "./crdt/schema.ts";
export type {Ticket} from "./crdt/ticket.ts";

export type {MoveOp} from "./crdt/placement.ts";
export type {ChildRule} from "./crdt/cardinality.ts";

export {createAnnotation, updateAnnotation, deleteAnnotation, getAnnotations} from "./crdt/annotations.ts";
export type {AnnotationEndpoint, AnnotationRange, AnnotationExpansion, AnnotationOptions, AnnotationPatch, AnnotationStatus, AnnotationRecord, JSONValue} from "./crdt/annotations.ts";

export * from "./engine/index.ts";

export {readDocumentSlice, validateSliceQuery, SLICE_LIMITS} from "./crdt/read.ts";
export type {SliceQuery, DocumentSlice} from "./crdt/read.ts";

export {Client} from "./client/index.ts";
export type {ClientOptions, BindingClient, LocalClientState} from "./client/index.ts";

export type {ActorProfile, ResolvedActorProfile, ProfileJSON} from "./client/profile.ts";
export * from "./graphic/index.ts";
export * from "./spreadsheet/index.ts";

export type {SchemaDescriptorChange, SchemaProtocolRequirements, SchemaTransitionPreflight} from "./crdt/schema-version.ts";
export {
    SchemaMigrationError,
    applySchemaMigration,
    planSchemaMigration,
} from "./crdt/schema-migration.ts";
export {migrateLocalClientState} from "./local/schema-migration.ts";
export type {LocalClientMigrationResult} from "./local/schema-migration.ts";
export type {
    ApplySchemaMigrationResult,
    AttrMigrationPolicy,
    MarkRemovalPolicy,
    MigrationPreservationRecord,
    NodeRemovalPolicy,
    SchemaBreakingChange,
    SchemaBreakingKind,
    SchemaMigrationPlan,
    SchemaMigrationPolicies,
} from "./crdt/schema-migration.ts";
