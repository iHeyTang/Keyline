const STREAMING_SPLIT_MIN_CHARS = 480;
const REFERENCE_DEF_RE = /^\s{0,3}\[[^\]]+\]:\s/m;

/**
 * Splits long streaming Markdown into completed top-level blocks + active tail block so
 * completed paragraphs/fences/charts stay memoized instead of re-parsing O(N^2) per token.
 * Falls back to `null` (single-pass parse) whenever footnotes or reference-link definitions
 * are present so cross-block link/footnote resolution remains 100% faithful.
 */
export function splitStreamingMarkdownBlocks(text: string): string[] | null {
  if (text.length < STREAMING_SPLIT_MIN_CHARS) return null;
  if (text.includes("[^") || REFERENCE_DEF_RE.test(text)) return null;

  const lines = text.split("\n");
  const blocks: string[] = [];
  let start = 0;
  let fenceChar = "";
  let fenceLen = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (fenceChar) {
      const closeMatch = line.match(/^\s{0,3}(`{3,}|~{3,})\s*$/);
      if (closeMatch && closeMatch[1]![0] === fenceChar && closeMatch[1]!.length >= fenceLen) {
        fenceChar = "";
        fenceLen = 0;
      }
      continue;
    }

    const openMatch = line.match(/^\s{0,3}(`{3,}|~{3,})/);
    if (openMatch) {
      const marker = openMatch[1]!;
      const rest = line.slice(openMatch[0].length);
      if (marker[0] === "~" || !rest.includes("`")) {
        fenceChar = marker[0]!;
        fenceLen = marker.length;
      }
      continue;
    }

    if (line.trim() === "" && i > start) {
      // Peek at next non-empty line to avoid splitting loose ordered lists or indented continuations
      let nextIdx = i + 1;
      while (nextIdx < lines.length && lines[nextIdx]!.trim() === "") nextIdx += 1;
      if (nextIdx >= lines.length) continue;
      const nextLine = lines[nextIdx]!;
      if (/^(?: {2,}|\t)/.test(nextLine) || /^\s{0,3}(?:[2-9]|\d{2,})[.)]\s/.test(nextLine)) {
        continue;
      }
      const chunk = lines.slice(start, i).join("\n").trim();
      if (chunk) blocks.push(chunk);
      start = nextIdx;
      i = nextIdx - 1;
    }
  }

  const tail = lines.slice(start).join("\n").trim();
  if (tail) blocks.push(tail);
  return blocks.length > 1 ? blocks : null;
}
