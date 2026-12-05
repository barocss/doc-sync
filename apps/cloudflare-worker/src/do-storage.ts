import type {HubCheckpoint} from "../../../packages/doc-sync/src/server/index.ts";
import type {DurableHubRecord, StorageAdapter, StoredDocumentState} from "../../../packages/doc-sync/src/server/index.ts";
import type {CfDurableObjectStorage} from "./cf-types.ts";

const SEQ_PAD_WIDTH = 16;

function checkpointKey(docId: string): string {
    return `cp:${docId}`;
}

function seqKey(docId: string): string {
    return `seq:${docId}`;
}

function recordPrefix(docId: string): string {
    return `rec:${docId}:`;
}

function recordKey(docId: string, seq: number): string {
    return `${recordPrefix(docId)}${String(seq).padStart(SEQ_PAD_WIDTH, "0")}`;
}

/**
 * `StorageAdapter` backed by Cloudflare Durable Object transactional KV storage.
 * Co-locates checkpoints and append-only WAL records directly inside the room's Durable Object.
 */
export class DurableObjectStorageAdapter implements StorageAdapter {
    private readonly storage: CfDurableObjectStorage;

    constructor(storage: CfDurableObjectStorage) {
        this.storage = storage;
    }

    async load(docId: string): Promise<StoredDocumentState | null> {
        const checkpoint = (await this.storage.get<HubCheckpoint>(checkpointKey(docId))) ?? null;
        const listed = await this.storage.list<DurableHubRecord>({prefix: recordPrefix(docId)});
        const records: DurableHubRecord[] = [];
        for (const value of listed.values()) {
            records.push(structuredClone(value));
        }
        if (!checkpoint && records.length === 0) {
            return null;
        }
        return {
            checkpoint: checkpoint ? structuredClone(checkpoint) : null,
            records,
        };
    }

    async append(docId: string, record: DurableHubRecord): Promise<void> {
        await this.storage.transaction(async txn => {
            const currentSeq = (await txn.get<number>(seqKey(docId))) ?? 0;
            const nextSeq = currentSeq + 1;
            await txn.put(seqKey(docId), nextSeq);
            await txn.put(recordKey(docId, nextSeq), structuredClone(record));
        });
    }

    async saveCheckpoint(
        docId: string,
        checkpoint: HubCheckpoint,
        retainedRecords: DurableHubRecord[] = [],
    ): Promise<void> {
        await this.storage.transaction(async txn => {
            const existing = await txn.list({prefix: recordPrefix(docId)});
            const keysToDelete = [...existing.keys()];
            if (keysToDelete.length > 0) {
                await txn.delete(keysToDelete);
            }
            await txn.put(checkpointKey(docId), structuredClone(checkpoint));
            let seq = 0;
            for (const record of retainedRecords) {
                seq += 1;
                await txn.put(recordKey(docId, seq), structuredClone(record));
            }
            await txn.put(seqKey(docId), seq);
        });
    }

    async delete(docId: string): Promise<void> {
        await this.storage.transaction(async txn => {
            const existing = await txn.list({prefix: recordPrefix(docId)});
            const keys = [checkpointKey(docId), seqKey(docId), ...existing.keys()];
            await txn.delete(keys);
        });
    }
}
