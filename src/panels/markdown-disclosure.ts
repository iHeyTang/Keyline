import { tr } from "../shared/i18n.ts";

export type MarkdownDisclosureSegment =
  | {
      kind: "markdown";
      text: string;
    }
  | {
      kind: "disclosure";
      summary: string;
      body: string;
      defaultOpen: boolean;
      unclosed: boolean;
    };

const DETAILS_OPEN_LINE_RE = /^\s*<details(\s+[^>]*)?>/i;
const DETAILS_CLOSE_RE = /<\/details\s*>/i;
const SUMMARY_TAG_RE = /<summary\b[^>]*>([\s\S]*?)<\/summary\s*>/i;
const FENCE_OPEN_RE = /^\s{0,3}(`{3,}|~{3,})/;

function cleanSummaryText(raw: string): string {
  const plain = raw
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, "\"")
    .replace(/\s+/g, " ")
    .trim();
  return plain || tr("查看详情", "View details");
}

function parseDetailsAttributes(attrText: string | undefined): { defaultOpen: boolean } {
  if (!attrText) return { defaultOpen: false };
  return { defaultOpen: /\bopen\b/i.test(attrText) };
}

function extractDisclosureContent(rawInner: string): { summary: string; body: string } {
  const summaryMatch = rawInner.match(SUMMARY_TAG_RE);
  if (!summaryMatch) {
    return {
      summary: tr("查看详情", "View details"),
      body: rawInner.trim(),
    };
  }
  const summary = cleanSummaryText(summaryMatch[1] ?? "");
  const before = rawInner.slice(0, summaryMatch.index ?? 0);
  const after = rawInner.slice((summaryMatch.index ?? 0) + summaryMatch[0].length);
  const body = `${before}\n${after}`.trim();
  return { summary, body };
}

/**
 * Safely splits top-level `<details><summary>...</summary>...</details>` blocks out of
 * Markdown outside fenced code blocks so `AgentMarkdown` can render native interactive
 * disclosure panels without enabling arbitrary raw HTML (`rehype-raw`).
 *
 * Returns `null` when no top-level `<details>` blocks exist so callers keep the fast path.
 */
export function splitMarkdownDisclosures(text: string): MarkdownDisclosureSegment[] | null {
  if (!text || !/<details\b/i.test(text)) return null;

  const lines = text.split("\n");
  const segments: MarkdownDisclosureSegment[] = [];
  let mdBuffer: string[] = [];

  let activeFence: { ch: string; len: number } | null = null;
  let inDetails = false;
  let detailsDepth = 0;
  let detailsDefaultOpen = false;
  let detailsLines: string[] = [];
  let foundAnyDisclosure = false;

  const flushMarkdown = () => {
    const joined = mdBuffer.join("\n").trim();
    mdBuffer = [];
    if (joined) {
      segments.push({ kind: "markdown", text: joined });
    }
  };

  const updateFence = (line: string): boolean => {
    if (activeFence) {
      const closeMatch = line.match(/^\s{0,3}(`{3,}|~{3,})\s*$/);
      if (closeMatch && closeMatch[1]![0] === activeFence.ch && closeMatch[1]!.length >= activeFence.len) {
        activeFence = null;
      }
      return true;
    }
    const openMatch = line.match(FENCE_OPEN_RE);
    if (openMatch) {
      const marker = openMatch[1]!;
      const rest = line.slice(openMatch[0].length);
      if (marker[0] === "~" || !rest.includes("`")) {
        activeFence = { ch: marker[0]!, len: marker.length };
        return true;
      }
    }
    return false;
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;

    if (!inDetails) {
      if (updateFence(line)) {
        mdBuffer.push(line);
        continue;
      }
      const openMatch = line.match(DETAILS_OPEN_LINE_RE);
      if (!openMatch) {
        mdBuffer.push(line);
        continue;
      }

      flushMarkdown();
      foundAnyDisclosure = true;
      detailsDefaultOpen = parseDetailsAttributes(openMatch[1]).defaultOpen;
      const afterOpen = line.slice(openMatch[0].length);

      // Single-line `<details><summary>...</summary>...</details>`
      const closeMatch = afterOpen.match(DETAILS_CLOSE_RE);
      if (closeMatch && closeMatch.index !== undefined) {
        const inner = afterOpen.slice(0, closeMatch.index);
        const trailing = afterOpen.slice(closeMatch.index + closeMatch[0].length).trim();
        const { summary, body } = extractDisclosureContent(inner);
        segments.push({
          kind: "disclosure",
          summary,
          body,
          defaultOpen: detailsDefaultOpen,
          unclosed: false,
        });
        if (trailing) mdBuffer.push(trailing);
        continue;
      }

      inDetails = true;
      detailsDepth = 1;
      detailsLines = afterOpen.trim() ? [afterOpen] : [];
      continue;
    }

    // Inside `<details>` block
    if (updateFence(line)) {
      detailsLines.push(line);
      continue;
    }

    // Track nested `<details>` tags on non-fence lines
    const openCount = (line.match(/<details\b[^>]*>/gi) ?? []).length;
    const closeMatches = [...line.matchAll(/<\/details\s*>/gi)];

    if (openCount === 0 && closeMatches.length > 0) {
      let remaining = line;
      let closedOuter = false;
      for (const m of closeMatches) {
        detailsDepth -= 1;
        if (detailsDepth <= 0) {
          const idx = m.index ?? 0;
          const beforeClose = line.slice(0, idx);
          if (beforeClose.trim()) detailsLines.push(beforeClose);
          const trailing = line.slice(idx + m[0].length).trim();
          const { summary, body } = extractDisclosureContent(detailsLines.join("\n"));
          segments.push({
            kind: "disclosure",
            summary,
            body,
            defaultOpen: detailsDefaultOpen,
            unclosed: false,
          });
          inDetails = false;
          detailsDepth = 0;
          detailsLines = [];
          if (trailing) mdBuffer.push(trailing);
          closedOuter = true;
          break;
        }
      }
      if (!closedOuter) {
        detailsLines.push(remaining);
      }
      continue;
    }

    detailsDepth += openCount - closeMatches.length;
    if (detailsDepth <= 0) {
      const lastClose = closeMatches[closeMatches.length - 1];
      const beforeClose = lastClose?.index !== undefined ? line.slice(0, lastClose.index) : line;
      if (beforeClose.trim()) detailsLines.push(beforeClose);
      const trailing = lastClose?.index !== undefined ? line.slice(lastClose.index + lastClose[0].length).trim() : "";
      const { summary, body } = extractDisclosureContent(detailsLines.join("\n"));
      segments.push({
        kind: "disclosure",
        summary,
        body,
        defaultOpen: detailsDefaultOpen,
        unclosed: false,
      });
      inDetails = false;
      detailsDepth = 0;
      detailsLines = [];
      if (trailing) mdBuffer.push(trailing);
    } else {
      detailsLines.push(line);
    }
  }

  if (inDetails) {
    const { summary, body } = extractDisclosureContent(detailsLines.join("\n"));
    segments.push({
      kind: "disclosure",
      summary,
      body,
      defaultOpen: detailsDefaultOpen,
      unclosed: true,
    });
  }

  flushMarkdown();
  return foundAnyDisclosure && segments.length > 0 ? segments : null;
}
