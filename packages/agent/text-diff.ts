/**
 * Pure TypeScript, zero-dependency line-level LCS diff & unified patch generator.
 * Powers both the built-in 0-Token Diff A2UI tool and Agent MCP `keyline_run_tool`.
 */

export type DiffRowKind = "equal" | "add" | "del" | "mod";

export interface DiffSideRow {
  kind: DiffRowKind;
  leftLine?: number;
  leftText?: string;
  rightLine?: number;
  rightText?: string;
}

export interface DiffStats {
  added: number;
  removed: number;
  modified: number;
  unchanged: number;
  totalBeforeLines: number;
  totalAfterLines: number;
  identical: boolean;
}

export interface TextDiffResult {
  rows: DiffSideRow[];
  unified: string;
  stats: DiffStats;
}

export interface TextDiffOptions {
  ignoreWhitespace?: boolean;
  beforeLabel?: string;
  afterLabel?: string;
}

function splitLines(text: string): string[] {
  if (!text) return [];
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
}

function normalizeForCompare(line: string, ignoreWhitespace: boolean): string {
  return ignoreWhitespace ? line.trim().replace(/\s+/g, " ") : line;
}

type RawOp = { type: "equal" | "del" | "add"; beforeIdx?: number; afterIdx?: number };

function computeRawOps(a: string[], b: string[], ignoreWhitespace: boolean): RawOp[] {
  const n = a.length;
  const m = b.length;
  const aNorm = a.map((l) => normalizeForCompare(l, ignoreWhitespace));
  const bNorm = b.map((l) => normalizeForCompare(l, ignoreWhitespace));

  // Trim common prefix & suffix for fast path
  let prefix = 0;
  while (prefix < n && prefix < m && aNorm[prefix] === bNorm[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < n - prefix
    && suffix < m - prefix
    && aNorm[n - 1 - suffix] === bNorm[m - 1 - suffix]
  ) {
    suffix += 1;
  }

  const ops: RawOp[] = [];
  for (let i = 0; i < prefix; i += 1) {
    ops.push({ type: "equal", beforeIdx: i, afterIdx: i });
  }

  const midA = aNorm.slice(prefix, n - suffix);
  const midB = bNorm.slice(prefix, m - suffix);
  const la = midA.length;
  const lb = midB.length;

  if (la === 0 && lb === 0) {
    // identical middle
  } else if (la * lb <= 2_500_000) {
    // Standard LCS DP table
    const dp = new Int32Array((la + 1) * (lb + 1));
    const stride = lb + 1;
    for (let i = la - 1; i >= 0; i -= 1) {
      const rowOffset = i * stride;
      const nextRowOffset = (i + 1) * stride;
      for (let j = lb - 1; j >= 0; j -= 1) {
        if (midA[i] === midB[j]) {
          dp[rowOffset + j] = dp[nextRowOffset + j + 1]! + 1;
        } else {
          const down = dp[nextRowOffset + j]!;
          const right = dp[rowOffset + j + 1]!;
          dp[rowOffset + j] = down >= right ? down : right;
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < la && j < lb) {
      if (midA[i] === midB[j]) {
        ops.push({ type: "equal", beforeIdx: prefix + i, afterIdx: prefix + j });
        i += 1;
        j += 1;
      } else if (dp[(i + 1) * stride + j]! >= dp[i * stride + (j + 1)]!) {
        ops.push({ type: "del", beforeIdx: prefix + i });
        i += 1;
      } else {
        ops.push({ type: "add", afterIdx: prefix + j });
        j += 1;
      }
    }
    while (i < la) {
      ops.push({ type: "del", beforeIdx: prefix + i });
      i += 1;
    }
    while (j < lb) {
      ops.push({ type: "add", afterIdx: prefix + j });
      j += 1;
    }
  } else {
    // Greedy anchor fallback for huge inputs (> ~1500x1500 lines)
    const indexB = new Map<string, number[]>();
    for (let j = 0; j < lb; j += 1) {
      const key = midB[j]!;
      const bucket = indexB.get(key);
      if (bucket) bucket.push(j);
      else indexB.set(key, [j]);
    }
    let i = 0;
    let j = 0;
    while (i < la && j < lb) {
      if (midA[i] === midB[j]) {
        ops.push({ type: "equal", beforeIdx: prefix + i, afterIdx: prefix + j });
        i += 1;
        j += 1;
      } else {
        const nextMatch = indexB.get(midA[i]!)?.find((pos) => pos >= j && pos - j <= 40);
        if (nextMatch !== undefined) {
          while (j < nextMatch) {
            ops.push({ type: "add", afterIdx: prefix + j });
            j += 1;
          }
        } else {
          ops.push({ type: "del", beforeIdx: prefix + i });
          i += 1;
        }
      }
    }
    while (i < la) {
      ops.push({ type: "del", beforeIdx: prefix + i });
      i += 1;
    }
    while (j < lb) {
      ops.push({ type: "add", afterIdx: prefix + j });
      j += 1;
    }
  }

  for (let k = 0; k < suffix; k += 1) {
    ops.push({
      type: "equal",
      beforeIdx: n - suffix + k,
      afterIdx: m - suffix + k,
    });
  }

  return ops;
}

export function computeTextDiff(
  before: string,
  after: string,
  options: TextDiffOptions = {},
): TextDiffResult {
  const ignoreWhitespace = Boolean(options.ignoreWhitespace);
  const beforeLines = splitLines(before);
  const afterLines = splitLines(after);
  const ops = computeRawOps(beforeLines, afterLines, ignoreWhitespace);

  // Pair adjacent del + add blocks into side-by-side rows and count modified lines cleanly.
  const rows: DiffSideRow[] = [];
  let added = 0;
  let removed = 0;
  let modified = 0;
  let unchanged = 0;

  let idx = 0;
  while (idx < ops.length) {
    const op = ops[idx]!;
    if (op.type === "equal") {
      unchanged += 1;
      rows.push({
        kind: "equal",
        leftLine: (op.beforeIdx ?? 0) + 1,
        leftText: beforeLines[op.beforeIdx ?? 0] ?? "",
        rightLine: (op.afterIdx ?? 0) + 1,
        rightText: afterLines[op.afterIdx ?? 0] ?? "",
      });
      idx += 1;
      continue;
    }

    const dels: number[] = [];
    const adds: number[] = [];
    while (idx < ops.length && ops[idx]!.type !== "equal") {
      const cur = ops[idx]!;
      if (cur.type === "del" && cur.beforeIdx !== undefined) dels.push(cur.beforeIdx);
      if (cur.type === "add" && cur.afterIdx !== undefined) adds.push(cur.afterIdx);
      idx += 1;
    }

    const paired = Math.min(dels.length, adds.length);
    modified += paired;
    removed += dels.length - paired;
    added += adds.length - paired;

    for (let p = 0; p < paired; p += 1) {
      const li = dels[p]!;
      const ri = adds[p]!;
      rows.push({
        kind: "mod",
        leftLine: li + 1,
        leftText: beforeLines[li] ?? "",
        rightLine: ri + 1,
        rightText: afterLines[ri] ?? "",
      });
    }
    for (let d = paired; d < dels.length; d += 1) {
      const li = dels[d]!;
      rows.push({
        kind: "del",
        leftLine: li + 1,
        leftText: beforeLines[li] ?? "",
      });
    }
    for (let a = paired; a < adds.length; a += 1) {
      const ri = adds[a]!;
      rows.push({
        kind: "add",
        rightLine: ri + 1,
        rightText: afterLines[ri] ?? "",
      });
    }
  }

  // Build standard unified diff string (with 3 lines of context per hunk)
  const beforeLabel = options.beforeLabel ?? "原文本";
  const afterLabel = options.afterLabel ?? "新文本";
  const unifiedLines: string[] = [];
  const identical = added === 0 && removed === 0 && modified === 0;
  if (!identical) {
    unifiedLines.push(`--- ${beforeLabel}`, `+++ ${afterLabel}`);
    const CONTEXT = 3;
    const changeIndices: number[] = [];
    for (let i = 0; i < ops.length; i += 1) {
      if (ops[i]!.type !== "equal") changeIndices.push(i);
    }
    const ranges: [number, number][] = [];
    for (const ci of changeIndices) {
      const start = Math.max(0, ci - CONTEXT);
      const end = Math.min(ops.length - 1, ci + CONTEXT);
      const prev = ranges[ranges.length - 1];
      if (prev && start <= prev[1] + 1) {
        prev[1] = Math.max(prev[1], end);
      } else {
        ranges.push([start, end]);
      }
    }
    for (const [start, end] of ranges) {
      let oldStart = 0;
      let oldCount = 0;
      let newStart = 0;
      let newCount = 0;
      const body: string[] = [];
      for (let i = start; i <= end; i += 1) {
        const op = ops[i]!;
        if (op.type === "equal") {
          if (oldStart === 0) oldStart = (op.beforeIdx ?? 0) + 1;
          if (newStart === 0) newStart = (op.afterIdx ?? 0) + 1;
          oldCount += 1;
          newCount += 1;
          body.push(` ${beforeLines[op.beforeIdx ?? 0] ?? ""}`);
        } else if (op.type === "del") {
          if (oldStart === 0) oldStart = (op.beforeIdx ?? 0) + 1;
          oldCount += 1;
          body.push(`-${beforeLines[op.beforeIdx ?? 0] ?? ""}`);
        } else {
          if (newStart === 0) newStart = (op.afterIdx ?? 0) + 1;
          newCount += 1;
          body.push(`+${afterLines[op.afterIdx ?? 0] ?? ""}`);
        }
      }
      if (oldStart === 0) oldStart = 1;
      if (newStart === 0) newStart = 1;
      unifiedLines.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`, ...body);
    }
  }

  return {
    rows,
    unified: unifiedLines.join("\n"),
    stats: {
      added,
      removed,
      modified,
      unchanged,
      totalBeforeLines: beforeLines.length,
      totalAfterLines: afterLines.length,
      identical,
    },
  };
}
