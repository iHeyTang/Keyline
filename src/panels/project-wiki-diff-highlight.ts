import type { ProjectWikiDocument } from "../../packages/agent/protocol.ts";
import { buildDiffRevisionRanges } from "../shared/matter-thread-receipts.ts";
import type { WikiLinkHighlightDiff } from "./agent-links.ts";
import type { WikiDiffRpcResponse } from "./ProjectWikiHistoryDrawer";

export type WikiChangedLines = ReadonlyMap<number, "add" | "mod">;

export function splitWikiFrontmatter(raw: string): { body: string; lineOffset: number } {
  const frontmatter = raw.match(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/)?.[0] ?? "";
  return { body: raw.slice(frontmatter.length), lineOffset: frontmatter.split("\n").length - 1 };
}

type FetchWikiDiff = (fromRevision: number, toRevision: number) => Promise<WikiDiffRpcResponse>;

export interface WikiChangePreview {
  document: ProjectWikiDocument | null;
  diffs: WikiDiffRpcResponse[];
  changedLines: WikiChangedLines;
  unavailable: boolean;
}

export async function loadWikiChangePreview(
  selection: WikiLinkHighlightDiff,
  document: ProjectWikiDocument | null,
  fetchDiff: FetchWikiDiff,
): Promise<WikiChangePreview> {
  const ranges = selection.seqs?.length
    ? buildDiffRevisionRanges(selection.seqs)
    : selection.toRevision
      ? [{ fromRevision: selection.fromRevision ?? selection.toRevision - 1, toRevision: selection.toRevision }]
      : [];
  const results = await Promise.allSettled(
    ranges.map(({ fromRevision, toRevision }) => fetchDiff(fromRevision, toRevision)),
  );
  const diffs = results.flatMap((result) => result.status === "fulfilled" ? [result.value] : []);
  const changedLines = new Map<number, "add" | "mod">();
  if (document?.currentRevision) {
    const currentRevision = document.currentRevision;
    const { body, lineOffset } = splitWikiFrontmatter(document.content);
    const bodyLines = body.split(/\r\n?|\n/);

    const mapped = await Promise.all(diffs.map(async (diff) => {
      if (!diff.rows?.length || diff.toSeq > currentRevision) return [];
      if (diff.toSeq === currentRevision) return survivingChangedLines(diff, bodyLines, lineOffset);
      try {
        const intervening = await fetchDiff(diff.toSeq, currentRevision);
        // Only carry forward lines that still represent the selected revision.
        const unchanged = new Map<number, number>();
        for (const row of intervening.rows ?? []) {
          if (row.kind === "equal" && row.leftLine !== undefined && row.rightLine !== undefined) {
            unchanged.set(row.leftLine, row.rightLine);
          }
        }
        return survivingChangedLines(diff, bodyLines, lineOffset, unchanged);
      } catch {
        return [];
      }
    }));
    for (const lines of mapped) {
      for (const [line, kind] of lines) {
        if (kind === "mod" || !changedLines.has(line)) changedLines.set(line, kind);
      }
    }
  }
  return { document, diffs, changedLines, unavailable: diffs.length === 0 };
}

function survivingChangedLines(
  diff: WikiDiffRpcResponse,
  bodyLines: string[],
  lineOffset: number,
  remap?: ReadonlyMap<number, number>,
): Array<[number, "add" | "mod"]> {
  const lines: Array<[number, "add" | "mod"]> = [];
  for (const row of diff.rows ?? []) {
    if ((row.kind !== "add" && row.kind !== "mod") || row.rightLine === undefined) continue;
    const target = remap ? remap.get(row.rightLine) : row.rightLine;
    if (target === undefined || target <= lineOffset || !row.rightText?.trim()) continue;
    const bodyLine = target - lineOffset;
    if (bodyLines[bodyLine - 1] === row.rightText) lines.push([bodyLine, row.kind]);
  }
  return lines;
}
