/** Runtime ID metadata. Logical IDs and Item identities remain unchanged. */
const LIMIT = 256;
type Actor<T> = {ranges: Range<T>[]; sparse: Map<number, T> | null; size: number};
type Range<T> = {start: number; count: number; value: T; values: T[] | null};

export class KeyIndex<T extends object> {
    private readonly actors = new Map<string, Actor<T>>();
    private readonly other = new Map<string, T>();
    size = 0;

    get rangeCount(): number {
        let count = 0;
        for (const actor of this.actors.values()) count += actor.ranges.length;
        return count;
    }

    get sparseCount(): number {
        let count = 0;
        for (const actor of this.actors.values()) count += actor.sparse?.size ?? 0;
        return count;
    }

    get denseCount(): number {
        let count = 0;
        for (const actor of this.actors.values()) for (const range of actor.ranges) if (range.values) count += 1;
        return count;
    }

    get(key: string): T | undefined {
        const split = key.indexOf("@");
        const id = Number(key.slice(0, split));
        if (split < 1 || !Number.isSafeInteger(id) || id < 0 || String(id) !== key.slice(0, split)) return this.other.get(key);
        const actor = this.actors.get(key.slice(split + 1));
        if (!actor) return undefined;
        if (actor.sparse) return actor.sparse.get(id);
        const ranges = actor.ranges;
        const range = ranges[this.find(ranges, id)];
        if (!range || id - range.start >= range.count) return undefined;
        return range.values ? range.values[id - range.start] : range.value;
    }

    has(key: string): boolean { return this.get(key) !== undefined; }

    /** O(1) tail / O(log R) general membership check over `[start, start + count)` for `actorName`. */
    hasAnyInSpan(actorName: string, start: number, count: number): boolean {
        if (count <= 0) return false;
        const actor = this.actors.get(actorName);
        if (!actor) return false;
        const end = start + count;
        if (actor.sparse) {
            if (count <= actor.sparse.size) {
                for (let i = 0; i < count; i += 1) {
                    if (actor.sparse.has(start + i)) return true;
                }
            } else {
                for (const id of actor.sparse.keys()) {
                    if (id >= start && id < end) return true;
                }
            }
            return false;
        }
        const ranges = actor.ranges;
        if (!ranges.length) return false;
        const last = ranges[ranges.length - 1];
        if (last.start + last.count <= start) return false;
        const at = this.find(ranges, start);
        if (at >= 0 && ranges[at].start + ranges[at].count > start) return true;
        if (at + 1 < ranges.length && ranges[at + 1].start < end) return true;
        return false;
    }

    /**
     * Map all logical Lamport IDs in `[start, start + count)` for `actorName` to a single `value`
     * in O(1) append / O(log R) split without materializing per-character arrays.
     */
    setSpan(actorName: string, start: number, count: number, value: T): this {
        if (count <= 0) return this;
        let actor = this.actors.get(actorName);
        if (!actor) {
            actor = {ranges: [], sparse: null, size: 0};
            this.actors.set(actorName, actor);
        }
        if (actor.sparse) {
            // If a large contiguous span arrives, convert back from sparse to compact ranges if beneficial,
            // or update sparse when small.
            if (count <= LIMIT) {
                for (let i = 0; i < count; i += 1) {
                    const id = start + i;
                    if (!actor.sparse.has(id)) {
                        this.size += 1;
                        actor.size += 1;
                    }
                    actor.sparse.set(id, value);
                }
                return this;
            }
            const entries = [...actor.sparse.entries()].sort((a, b) => a[0] - b[0]);
            actor.sparse = null;
            actor.ranges = [];
            for (const [id, v] of entries) {
                const last = actor.ranges[actor.ranges.length - 1];
                if (last && last.start + last.count === id && !last.values && last.value === v) {
                    last.count += 1;
                } else {
                    actor.ranges.push({start: id, count: 1, value: v, values: null});
                }
            }
        }

        const ranges = actor.ranges;
        const end = start + count;
        if (!ranges.length) {
            ranges.push({start, count, value, values: null});
            this.size += count;
            actor.size += count;
            return this;
        }
        const tail = ranges[ranges.length - 1];
        const tailEnd = tail.start + tail.count;
        if (tailEnd < start) {
            ranges.push({start, count, value, values: null});
            this.size += count;
            actor.size += count;
            return this;
        }
        if (tailEnd === start) {
            this.size += count;
            actor.size += count;
            if (!tail.values && tail.value === value) {
                tail.count += count;
            } else {
                ranges.push({start, count, value, values: null});
                this.join(ranges, ranges.length - 2);
            }
            return this;
        }

        // General overlap/insert into sorted disjoint `ranges`.
        let firstIdx = this.find(ranges, start);
        if (firstIdx < 0 || ranges[firstIdx].start + ranges[firstIdx].count <= start) {
            firstIdx += 1;
        }
        let lastIdx = this.find(ranges, end - 1);

        let covered = 0;
        for (let i = firstIdx; i <= lastIdx; i += 1) {
            const r = ranges[i];
            const lo = Math.max(start, r.start);
            const hi = Math.min(end, r.start + r.count);
            if (hi > lo) covered += hi - lo;
        }
        const added = count - covered;
        this.size += added;
        actor.size += added;

        const replacement: Range<T>[] = [];
        if (firstIdx <= lastIdx && ranges[firstIdx].start < start) {
            const r = ranges[firstIdx];
            const keep = start - r.start;
            if (r.values) {
                const slice = r.values.slice(0, keep);
                const uniform = slice.every(v => v === slice[0]);
                replacement.push({start: r.start, count: keep, value: slice[0], values: uniform ? null : slice});
            } else {
                replacement.push({start: r.start, count: keep, value: r.value, values: null});
            }
        }
        replacement.push({start, count, value, values: null});
        if (firstIdx <= lastIdx) {
            const r = ranges[lastIdx];
            const rEnd = r.start + r.count;
            if (rEnd > end) {
                const off = end - r.start;
                const rem = rEnd - end;
                if (r.values) {
                    const slice = r.values.slice(off);
                    const uniform = slice.every(v => v === slice[0]);
                    replacement.push({start: end, count: rem, value: slice[0], values: uniform ? null : slice});
                } else {
                    replacement.push({start: end, count: rem, value: r.value, values: null});
                }
            }
        }

        const removeCount = firstIdx <= lastIdx ? lastIdx - firstIdx + 1 : 0;
        ranges.splice(firstIdx, removeCount, ...replacement);

        for (let idx = Math.min(ranges.length - 2, firstIdx + replacement.length - 1); idx >= Math.max(0, firstIdx - 1); idx -= 1) {
            this.join(ranges, idx);
        }
        return this;
    }

    set(key: string, value: T): this {
        const split = key.indexOf("@");
        const id = Number(key.slice(0, split));
        if (split < 1 || !Number.isSafeInteger(id) || id < 0 || String(id) !== key.slice(0, split)) {
            if (!this.other.has(key)) this.size += 1;
            this.other.set(key, value);
            return this;
        }
        const name = key.slice(split + 1);
        let actor = this.actors.get(name);
        if (!actor) { actor = {ranges: [], sparse: null, size: 0}; this.actors.set(name, actor); }
        if (actor.sparse) {
            if (!actor.sparse.has(id)) { this.size += 1; actor.size += 1; }
            actor.sparse.set(id, value);
            return this;
        }
        const ranges = actor.ranges;
        const at = this.find(ranges, id);
        const left = ranges[at];
        const offset = left ? id - left.start : -1;
        if (left && offset < left.count) {
            if (left.values) left.values[offset] = value;
            else if (left.value !== value) {
                // Split large uniform ranges instead of materializing huge dense arrays.
                if (left.count > LIMIT) return this.setSpan(name, id, 1, value);
                left.values = Array<T>(left.count).fill(left.value);
                left.values[offset] = value;
            }
            return this;
        }
        this.size += 1;
        actor.size += 1;
        const right = ranges[at + 1];
        if (left && offset === left.count && ((!left.values && left.value === value) || left.count < LIMIT)) {
            if (left.values) left.values.push(value);
            else if (left.value !== value) { left.values = Array<T>(left.count).fill(left.value); left.values.push(value); }
            left.count += 1;
            this.join(ranges, at);
        } else if (right && id + 1 === right.start && ((!right.values && right.value === value) || right.count < LIMIT)) {
            if (right.values) right.values.unshift(value);
            else if (right.value !== value) { right.values = Array<T>(right.count).fill(right.value); right.values.unshift(value); }
            right.start = id;
            right.count += 1;
            if (at >= 0) this.join(ranges, at);
        } else {
            ranges.splice(at + 1, 0, {start: id, count: 1, value, values: null});
        }
        // A highly fragmented Lamport sequence must not allocate one range
        // object per ID. Numeric keys retain actor sharing without that overhead.
        if (ranges.length > 64 && actor.size < ranges.length * 4) {
            actor.sparse = new Map();
            for (const range of ranges) for (let i = 0; i < range.count; i++) actor.sparse.set(range.start + i, range.values ? range.values[i] : range.value);
            actor.ranges = [];
        }
        return this;
    }

    clear(): void { this.actors.clear(); this.other.clear(); this.size = 0; }

    /** Release dense references after stable tombstone aliases have merged. */
    compact(): void {
        for (const actor of this.actors.values()) {
            const ranges = actor.ranges;
            for (const range of ranges) {
                if (range.values && range.values.every(value => value === range.values![0])) {
                    range.value = range.values[0];
                    range.values = null;
                }
            }
            for (let i = ranges.length - 2; i >= 0; i -= 1) {
                this.join(ranges, i);
            }
        }
    }

    // Largest start <= id, or -1. The final-range check covers normal append input.
    private find(ranges: Range<T>[], id: number): number {
        if (ranges.length && ranges[ranges.length - 1].start <= id) return ranges.length - 1;
        let lo = 0, hi = ranges.length;
        while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            if (ranges[mid].start <= id) lo = mid + 1;
            else hi = mid;
        }
        return lo - 1;
    }

    private join(ranges: Range<T>[], at: number): void {
        const left = ranges[at], right = ranges[at + 1];
        if (!right || left.start + left.count !== right.start) return;
        // Uniform ranges (`values === null` with identical target `Item`) merge without size cap!
        if (!left.values && !right.values && left.value === right.value) {
            left.count += right.count;
            ranges.splice(at + 1, 1);
            return;
        }
        if (left.count + right.count > LIMIT) return;
        const values = left.values ?? Array<T>(left.count).fill(left.value);
        if (right.values) values.push(...right.values);
        else for (let i = 0; i < right.count; i++) values.push(right.value);
        left.values = values;
        left.count += right.count;
        ranges.splice(at + 1, 1);
    }
}
