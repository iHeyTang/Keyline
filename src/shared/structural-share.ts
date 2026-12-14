function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function extractItemKey(item: unknown): string | undefined {
  if (!isPlainObject(item)) return undefined;
  const id = item.id;
  if (typeof id === "string" && id.length > 0) return id;
  const runId = item.runId;
  if (typeof runId === "string" && runId.length > 0) return runId;
  const task = item.task;
  if (isPlainObject(task) && typeof task.id === "string" && task.id.length > 0) {
    return task.id;
  }
  return undefined;
}

/**
 * Recursively reconciles a freshly deserialized IPC/RPC payload against its previous
 * snapshot, returning the exact previous object/array reference whenever a subtree is
 * deeply equal. Preserves `===` identity across unchanged slices (agents, channels,
 * matters, projects, completed runs, messages) so React.memo and useMemo bail out.
 */
export function reconcileValue<T>(prev: T, next: T): T {
  if (Object.is(prev, next)) return prev;
  if (!prev || !next || typeof prev !== "object" || typeof next !== "object") {
    return next;
  }

  if (Array.isArray(prev) && Array.isArray(next)) {
    const prevLen = prev.length;
    const nextLen = next.length;
    if (prevLen === 0 && nextLen === 0) return prev;
    if (nextLen === 0) return next;

    // Fast path: index-by-index check if keyed maps aren't needed, OR keyed matching when
    // items shifted (e.g. new run/message/matter inserted at front or back).
    let prevByKey: Map<string, unknown> | undefined;
    if (prevLen > 0 && prevLen !== nextLen) {
      const sampleKey = extractItemKey(prev[0]);
      if (sampleKey !== undefined) {
        prevByKey = new Map();
        for (let i = 0; i < prevLen; i += 1) {
          const k = extractItemKey(prev[i]);
          if (k !== undefined && !prevByKey.has(k)) prevByKey.set(k, prev[i]);
        }
      }
    }

    let allSame = prevLen === nextLen;
    let out: unknown[] | undefined;

    for (let i = 0; i < nextLen; i += 1) {
      const nextItem = next[i];
      let prevItem = i < prevLen ? prev[i] : undefined;
      if (prevByKey) {
        const key = extractItemKey(nextItem);
        if (key !== undefined && prevByKey.has(key)) {
          prevItem = prevByKey.get(key);
        } else {
          prevItem = undefined;
        }
      } else if (i < prevLen) {
        // If lengths match but an item reordered at this index, avoid false mismatch if keys differ
        const prevKey = extractItemKey(prevItem);
        const nextKey = extractItemKey(nextItem);
        if (prevKey !== undefined && nextKey !== undefined && prevKey !== nextKey) {
          if (!prevByKey) {
            prevByKey = new Map();
            for (let j = 0; j < prevLen; j += 1) {
              const k = extractItemKey(prev[j]);
              if (k !== undefined && !prevByKey.has(k)) prevByKey.set(k, prev[j]);
            }
          }
          prevItem = prevByKey.get(nextKey);
        }
      }

      const reconciled = prevItem !== undefined ? reconcileValue(prevItem, nextItem) : nextItem;
      if (allSame && !Object.is(reconciled, prev[i])) {
        allSame = false;
        out = prev.slice(0, i);
      }
      if (!allSame) {
        if (!out) out = next.slice(0, i);
        out.push(reconciled);
      }
    }

    return (allSame ? prev : (out ?? next)) as T;
  }

  if (isPlainObject(prev) && isPlainObject(next)) {
    const prevKeys = Object.keys(prev);
    const nextKeys = Object.keys(next);
    let same = prevKeys.length === nextKeys.length;
    const result: Record<string, unknown> = {};

    for (let i = 0; i < nextKeys.length; i += 1) {
      const key = nextKeys[i]!;
      const hasPrev = Object.prototype.hasOwnProperty.call(prev, key);
      const prevVal = hasPrev ? prev[key] : undefined;
      const nextVal = next[key];
      const reconciled = hasPrev ? reconcileValue(prevVal, nextVal) : nextVal;
      result[key] = reconciled;
      if (same && (!hasPrev || !Object.is(prevVal, reconciled))) {
        same = false;
      }
    }

    return (same ? prev : result) as T;
  }

  return next;
}
