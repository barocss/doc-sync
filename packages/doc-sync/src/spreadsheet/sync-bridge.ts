import {Client} from "../client/index.ts";
import type {Schema} from "../crdt/schema.ts";
import {keyOf} from "../crdt/ticket.ts";
import type {Transport} from "../sync/protocol.ts";
import type {SparseCell, SparseCellPatch, SparseRange, SparseRangeEntry} from "./sheet.ts";
import {StructuralSheet} from "./structural-sheet.ts";
import type {StructuralSheetOp, StructuralSheetOptions, StructuralSheetState} from "./structural-sheet.ts";

/**
 * Fixed DocSync CRDT schema used by `DocHub` / `Client` to replicate `StructuralSheet` (S3)
 * operations (stable row/column `AxisId` insertions, deletions, moves, cell updates, and undo/redo)
 * with durable checkpoint persistence and multi-peer convergence.
 */
export const STRUCTURAL_SHEET_SYNC_SCHEMA: Schema = {
    root: "sheet-sync",
    marks: [],
    nodes: {
        "sheet-sync": {shape: "flow", children: ["meta", "op-batch"], default: "meta"},
        meta: {shape: "text"},
        "op-batch": {
            shape: "atom",
            attrs: {
                batchId: {default: ""},
                actor: {default: ""},
                payload: {default: "[]"},
            },
        },
    },
};

export interface StructuralSheetSyncOptions extends StructuralSheetOptions {
    /** Optional sync transport connecting this `StructuralSheet` to a `DocHub`. */
    transport?: Transport;
}

/**
 * S3 Integration: bridges `StructuralSheet` (stable row/column AxisIds + actor-owned History)
 * with `@barocss/doc-sync`'s `Client` + `DocHub` synchronization protocol.
 *
 * Local cell and axis mutations emit `StructuralSheetOp[]` batches into the synced CRDT document;
 * remote batches from sibling peers are deduplicated by op ticket ID and applied via `sheet.receive()`.
 */
export class StructuralSheetSyncClient {
    readonly sheet: StructuralSheet;
    readonly client: Client;
    readonly actor: string;
    private readonly seenOpKeys = new Set<string>();
    private readonly unsubClient: () => void;
    private readonly listeners = new Set<() => void>();
    private batchSeq = 0;

    constructor(options: StructuralSheetSyncOptions) {
        const {transport, ...sheetOptions} = options;
        this.actor = sheetOptions.actor;
        this.sheet = new StructuralSheet(sheetOptions);
        this.client = new Client({
            schema: STRUCTURAL_SHEET_SYNC_SCHEMA,
            actor: this.actor,
            transport,
        });
        this.unsubClient = this.client.subscribe({
            update: () => this.ingestRemoteBatches(),
        });
    }

    connect(): void {
        this.client.connect();
    }

    disconnect(): void {
        this.client.disconnect();
    }

    dispose(): void {
        this.unsubClient();
        this.client.disconnect();
        this.client.clearHistory();
        try {
            this.client.dispose();
        } catch {
            // Transport may still hold unacked local state if disconnected early.
        }
        this.listeners.clear();
    }

    subscribe(listener: () => void): () => void {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }

    private emit(): void {
        for (const fn of this.listeners) fn();
    }

    get rows(): number { return this.sheet.rows; }
    get columns(): number { return this.sheet.columns; }

    private publishOps(ops: StructuralSheetOp[]): StructuralSheetOp[] {
        if (ops.length === 0) return ops;
        for (const op of ops) {
            this.seenOpKeys.add(keyOf(op.at));
        }
        const children = this.client.model().children ?? [];
        const batchId = `${this.actor}:${++this.batchSeq}`;
        this.client.edit([{
            op: "insert",
            at: [children.length],
            content: [{
                type: "op-batch",
                attrs: {
                    batchId,
                    actor: this.actor,
                    payload: JSON.stringify(ops),
                },
            }],
        }], null);
        this.sheet.acknowledge(ops);
        this.emit();
        return ops;
    }

    private ingestRemoteBatches(): void {
        const children = this.client.model().children ?? [];
        const freshOps: StructuralSheetOp[] = [];
        for (const child of children) {
            if (child.type !== "op-batch") continue;
            const rawPayload = child.attrs?.payload;
            if (typeof rawPayload !== "string" || !rawPayload) continue;
            let parsed: StructuralSheetOp[];
            try {
                parsed = JSON.parse(rawPayload) as StructuralSheetOp[];
            } catch {
                continue;
            }
            if (!Array.isArray(parsed)) continue;
            for (const op of parsed) {
                const opKey = keyOf(op.at);
                if (this.seenOpKeys.has(opKey)) continue;
                this.seenOpKeys.add(opKey);
                if (op.at.actor === this.actor) continue;
                freshOps.push(op);
            }
        }
        if (freshOps.length > 0) {
            this.sheet.receive(freshOps);
            this.emit();
        }
    }

    setCell(row: number, column: number, patch: SparseCellPatch): StructuralSheetOp[] {
        return this.publishOps(this.sheet.setCell(row, column, patch));
    }

    getCell(row: number, column: number): SparseCell {
        return this.sheet.getCell(row, column);
    }

    getRange(range: SparseRange): SparseRangeEntry[] {
        return this.sheet.getRange(range);
    }

    insertRows(index: number, count = 1): StructuralSheetOp[] {
        return this.publishOps(this.sheet.insertRows(index, count));
    }

    deleteRows(index: number, count = 1): StructuralSheetOp[] {
        return this.publishOps(this.sheet.deleteRows(index, count));
    }

    moveRows(from: number, count: number, to: number): StructuralSheetOp[] {
        return this.publishOps(this.sheet.moveRows(from, count, to));
    }

    insertColumns(index: number, count = 1): StructuralSheetOp[] {
        return this.publishOps(this.sheet.insertColumns(index, count));
    }

    deleteColumns(index: number, count = 1): StructuralSheetOp[] {
        return this.publishOps(this.sheet.deleteColumns(index, count));
    }

    moveColumns(from: number, count: number, to: number): StructuralSheetOp[] {
        return this.publishOps(this.sheet.moveColumns(from, count, to));
    }

    undo(): StructuralSheetOp[] {
        return this.publishOps(this.sheet.undo());
    }

    redo(): StructuralSheetOp[] {
        return this.publishOps(this.sheet.redo());
    }

    captureSheetState(): StructuralSheetState {
        return this.sheet.captureState();
    }
}
