import {GuardError} from "@barocss/doc-sync/server";

/** Immutable CRDT token anchor range captured via `engine.captureSelection()`. */
export interface AnchorRange {
    anchor: string;
    focus: string;
}

export type ThreadStatus = "open" | "resolved";

export interface CommentRecord {
    id: string;
    threadId: string;
    actor: string;
    body: string;
    mentions: string[];
    /** Map of emoji -> distinct actor IDs who reacted. */
    reactions: Record<string, string[]>;
    createdAt: number;
    editedAt: number | null;
    deletedAt: number | null;
}

export interface ThreadRecord {
    id: string;
    /** Scoped room identifier (e.g. `tenantId:projectId:roomId` or `roomId`). */
    roomId: string;
    /** Document anchor range, or `null` for room-level unanchored threads. */
    anchor: AnchorRange | null;
    status: ThreadStatus;
    createdBy: string;
    createdAt: number;
    resolvedAt: number | null;
    resolvedBy: string | null;
    comments: CommentRecord[];
}

export interface CreateThreadInput {
    roomId: string;
    actor: string;
    body: string;
    anchor?: AnchorRange | null;
    mentions?: readonly string[];
}

export interface AddCommentInput {
    roomId: string;
    threadId: string;
    actor: string;
    body: string;
    mentions?: readonly string[];
}

export interface ListThreadsOptions {
    status?: ThreadStatus;
}

/**
 * Runtime-agnostic storage contract for anchor-bound comment threads,
 * decoupled from the CRDT document log so comments never pollute undo/redo history.
 */
export interface ThreadStore {
    createThread(input: CreateThreadInput): Promise<ThreadRecord>;
    getThread(roomId: string, threadId: string): Promise<ThreadRecord | null>;
    listThreads(roomId: string, options?: ListThreadsOptions): Promise<ThreadRecord[]>;
    addComment(input: AddCommentInput): Promise<CommentRecord>;
    editComment(roomId: string, threadId: string, commentId: string, actor: string, body: string): Promise<CommentRecord>;
    deleteComment(roomId: string, threadId: string, commentId: string, actor: string): Promise<CommentRecord>;
    toggleReaction(roomId: string, threadId: string, commentId: string, actor: string, emoji: string): Promise<CommentRecord>;
    setThreadStatus(roomId: string, threadId: string, actor: string, status: ThreadStatus): Promise<ThreadRecord>;
}

/** Extract unique `@handle` mentions from plain comment text. */
export function extractMentions(body: string): string[] {
    const matches = new Set<string>();
    const regex = /(?:^|\s)@([A-Za-z0-9_.-]{1,64})/g;
    let m: RegExpExecArray | null;
    while ((m = regex.exec(body)) !== null) {
        matches.add(m[1]);
    }
    return [...matches];
}

export interface MemoryThreadStoreOptions {
    now?: () => number;
    generateId?: () => string;
}

/** In-memory `ThreadStore` reference implementation for tests and single-node servers. */
export class MemoryThreadStore implements ThreadStore {
    private readonly now: () => number;
    private readonly generateId: () => string;
    private readonly rooms = new Map<string, Map<string, ThreadRecord>>();
    private seq = 0;

    constructor(options: MemoryThreadStoreOptions = {}) {
        this.now = options.now ?? Date.now;
        this.generateId = options.generateId ?? (() => `th_${++this.seq}_${Math.random().toString(36).slice(2, 8)}`);
    }

    async createThread(input: CreateThreadInput): Promise<ThreadRecord> {
        if (!input.roomId) throw new GuardError(400, "invalid_room", "roomId must be non-empty");
        if (!input.actor) throw new GuardError(400, "invalid_actor", "actor must be non-empty");
        if (typeof input.body !== "string" || !input.body.trim()) {
            throw new GuardError(400, "invalid_body", "Comment body must be non-empty");
        }
        if (input.anchor !== undefined && input.anchor !== null) {
            if (!input.anchor.anchor || !input.anchor.focus) {
                throw new GuardError(400, "invalid_anchor", "AnchorRange requires non-empty anchor and focus token keys");
            }
        }

        const ts = this.now();
        const threadId = this.generateId();
        const commentId = this.generateId();
        const mentions = input.mentions ? [...new Set(input.mentions)] : extractMentions(input.body);

        const firstComment: CommentRecord = {
            id: commentId,
            threadId,
            actor: input.actor,
            body: input.body,
            mentions,
            reactions: {},
            createdAt: ts,
            editedAt: null,
            deletedAt: null,
        };
        const thread: ThreadRecord = {
            id: threadId,
            roomId: input.roomId,
            anchor: input.anchor ? {anchor: input.anchor.anchor, focus: input.anchor.focus} : null,
            status: "open",
            createdBy: input.actor,
            createdAt: ts,
            resolvedAt: null,
            resolvedBy: null,
            comments: [firstComment],
        };

        let roomMap = this.rooms.get(input.roomId);
        if (!roomMap) {
            roomMap = new Map<string, ThreadRecord>();
            this.rooms.set(input.roomId, roomMap);
        }
        roomMap.set(threadId, thread);
        return structuredClone(thread);
    }

    async getThread(roomId: string, threadId: string): Promise<ThreadRecord | null> {
        const thread = this.rooms.get(roomId)?.get(threadId);
        return thread ? structuredClone(thread) : null;
    }

    async listThreads(roomId: string, options: ListThreadsOptions = {}): Promise<ThreadRecord[]> {
        const roomMap = this.rooms.get(roomId);
        if (!roomMap) return [];
        const out: ThreadRecord[] = [];
        for (const thread of roomMap.values()) {
            if (options.status && thread.status !== options.status) continue;
            out.push(structuredClone(thread));
        }
        return out.sort((a, b) => a.createdAt - b.createdAt);
    }

    async addComment(input: AddCommentInput): Promise<CommentRecord> {
        const thread = this.requireThread(input.roomId, input.threadId);
        if (!input.actor) throw new GuardError(400, "invalid_actor", "actor must be non-empty");
        if (typeof input.body !== "string" || !input.body.trim()) {
            throw new GuardError(400, "invalid_body", "Comment body must be non-empty");
        }
        const mentions = input.mentions ? [...new Set(input.mentions)] : extractMentions(input.body);
        const comment: CommentRecord = {
            id: this.generateId(),
            threadId: thread.id,
            actor: input.actor,
            body: input.body,
            mentions,
            reactions: {},
            createdAt: this.now(),
            editedAt: null,
            deletedAt: null,
        };
        thread.comments.push(comment);
        return structuredClone(comment);
    }

    async editComment(
        roomId: string,
        threadId: string,
        commentId: string,
        actor: string,
        body: string,
    ): Promise<CommentRecord> {
        const comment = this.requireComment(roomId, threadId, commentId);
        if (comment.actor !== actor) {
            throw new GuardError(403, "forbidden", "Only the comment author can edit this comment");
        }
        if (comment.deletedAt !== null) {
            throw new GuardError(400, "comment_deleted", "Cannot edit a deleted comment");
        }
        if (typeof body !== "string" || !body.trim()) {
            throw new GuardError(400, "invalid_body", "Comment body must be non-empty");
        }
        comment.body = body;
        comment.mentions = extractMentions(body);
        comment.editedAt = this.now();
        return structuredClone(comment);
    }

    async deleteComment(roomId: string, threadId: string, commentId: string, actor: string): Promise<CommentRecord> {
        const comment = this.requireComment(roomId, threadId, commentId);
        if (comment.actor !== actor) {
            throw new GuardError(403, "forbidden", "Only the comment author can delete this comment");
        }
        if (comment.deletedAt === null) {
            comment.body = "";
            comment.mentions = [];
            comment.deletedAt = this.now();
        }
        return structuredClone(comment);
    }

    async toggleReaction(
        roomId: string,
        threadId: string,
        commentId: string,
        actor: string,
        emoji: string,
    ): Promise<CommentRecord> {
        const comment = this.requireComment(roomId, threadId, commentId);
        if (!actor) throw new GuardError(400, "invalid_actor", "actor must be non-empty");
        if (!emoji || emoji.length > 32) throw new GuardError(400, "invalid_emoji", "emoji must be 1..32 chars");

        const existing = comment.reactions[emoji] ?? [];
        const idx = existing.indexOf(actor);
        if (idx >= 0) {
            existing.splice(idx, 1);
            if (existing.length === 0) {
                delete comment.reactions[emoji];
            } else {
                comment.reactions[emoji] = existing;
            }
        } else {
            comment.reactions[emoji] = [...existing, actor];
        }
        return structuredClone(comment);
    }

    async setThreadStatus(roomId: string, threadId: string, actor: string, status: ThreadStatus): Promise<ThreadRecord> {
        const thread = this.requireThread(roomId, threadId);
        if (!actor) throw new GuardError(400, "invalid_actor", "actor must be non-empty");
        thread.status = status;
        if (status === "resolved") {
            thread.resolvedAt = this.now();
            thread.resolvedBy = actor;
        } else {
            thread.resolvedAt = null;
            thread.resolvedBy = null;
        }
        return structuredClone(thread);
    }

    private requireThread(roomId: string, threadId: string): ThreadRecord {
        const thread = this.rooms.get(roomId)?.get(threadId);
        if (!thread) {
            throw new GuardError(400, "thread_not_found", `Thread "${threadId}" not found in room "${roomId}"`);
        }
        return thread;
    }

    private requireComment(roomId: string, threadId: string, commentId: string): CommentRecord {
        const thread = this.requireThread(roomId, threadId);
        const comment = thread.comments.find(c => c.id === commentId);
        if (!comment) {
            throw new GuardError(400, "comment_not_found", `Comment "${commentId}" not found in thread "${threadId}"`);
        }
        return comment;
    }
}
