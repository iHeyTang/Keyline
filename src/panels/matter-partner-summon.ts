import {
  extractMentionTokens,
  resolveMentionToken,
  type MentionableAgent,
} from "../../packages/agent/agent-mention.ts";

export interface PartnerLinkMarkdownAnchor {
  href: string;
  startOffset?: number;
  endOffset?: number;
  labelText?: string;
}

const PARTNER_SENTINEL = "\uE000KEYLINE_PARTNER\uE001";
const MAX_INFERRED_PREFILL_CHARS = 240;

export function buildCanonicalPartnerHref(
  agentId: string,
  view: "chat" | "config",
  prefill?: string,
): string {
  const base = `keyline://agent/${encodeURIComponent(agentId)}${view === "config" ? "/config" : ""}`;
  if (view === "chat" && prefill) {
    return `${base}?prefill=${encodeURIComponent(prefill)}`;
  }
  return base;
}

export function buildMatterPartnerSummonDraft(
  currentText: string,
  partner: MentionableAgent,
  agents: readonly MentionableAgent[],
  prefill?: string,
  options?: {
    inferred?: boolean;
    lastAutoText?: string;
  },
): string {
  const mention = `@${partner.name.trim()}`;
  const pool = agents.some((a) => a.id === partner.id) ? agents : [...agents, partner];

  const mentionsPartner = (text: string): boolean => {
    const tokens = extractMentionTokens(text, pool);
    return tokens.some((token) => resolveMentionToken(pool, token)?.id === partner.id);
  };

  const trimmed = currentText.trim();
  const isBareMentionOnly = (() => {
    if (!trimmed) return false;
    const existingTokens = extractMentionTokens(trimmed, pool);
    return (
      existingTokens.length === 1
      && trimmed.toLowerCase() === `@${existingTokens[0]!.toLowerCase()}`
      && Boolean(resolveMentionToken(pool, existingTokens[0]!))
    );
  })();
  const isUntouchedAutoDraft = Boolean(
    options?.lastAutoText && trimmed && trimmed === options.lastAutoText.trim(),
  );

  const cleanPrefill = prefill?.trim();
  if (cleanPrefill) {
    // When task content is inferred from surrounding prose, never overwrite custom text the user already typed.
    if (options?.inferred && trimmed && !isBareMentionOnly && !isUntouchedAutoDraft) {
      if (mentionsPartner(currentText)) {
        return currentText;
      }
      return `${mention} ${currentText.trimStart()}`;
    }
    return mentionsPartner(cleanPrefill) ? cleanPrefill : `${mention} ${cleanPrefill}`;
  }

  if (!trimmed) {
    return `${mention} `;
  }

  if (mentionsPartner(currentText)) {
    return trimmed.toLowerCase() === mention.toLowerCase() ? `${mention} ` : currentText;
  }

  // If the draft only contains a single leading @OtherPartner or an untouched auto-filled summon, replace cleanly.
  if (isBareMentionOnly || isUntouchedAutoDraft) {
    return `${mention} `;
  }

  return `${mention} ${currentText.trimStart()}`;
}

interface MarkdownLineInfo {
  text: string;
  start: number;
  end: number;
  indent: number;
}

const LIST_ITEM_START_RE = /^(\s*)(?:[-*+]|\d+[.)])\s+/;
const TABLE_ROW_RE = /^\s*\|/;
const TABLE_SEP_RE = /^\s*\|?(?:\s*:?-{2,}:?\s*\|)+\s*$/;
const HEADING_RE = /^\s*#{1,6}\s+/;
const FENCE_RE = /^\s*(?:`{3,}|~{3,})/;

function splitMarkdownLines(markdown: string): MarkdownLineInfo[] {
  const out: MarkdownLineInfo[] = [];
  let offset = 0;
  const parts = markdown.split("\n");
  for (let i = 0; i < parts.length; i += 1) {
    const raw = parts[i]!;
    const text = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    const indent = text.match(/^\s*/)?.[0].length ?? 0;
    out.push({ text, start: offset, end: offset + raw.length, indent });
    offset += raw.length + 1;
  }
  return out;
}

function locateMarkdownLinkRange(
  markdown: string,
  anchor: PartnerLinkMarkdownAnchor,
): { start: number; end: number } | undefined {
  if (
    typeof anchor.startOffset === "number"
    && typeof anchor.endOffset === "number"
    && anchor.startOffset >= 0
    && anchor.endOffset > anchor.startOffset
    && anchor.endOffset <= markdown.length
  ) {
    const slice = markdown.slice(anchor.startOffset, anchor.endOffset);
    if (slice.includes("](") || slice.includes(anchor.href)) {
      return { start: anchor.startOffset, end: anchor.endOffset };
    }
  }

  const hrefCandidates = [anchor.href];
  try {
    const decoded = decodeURI(anchor.href);
    if (decoded !== anchor.href) hrefCandidates.push(decoded);
  } catch { /* ignore */ }

  const linkRe = /\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
  let match: RegExpExecArray | null;
  while ((match = linkRe.exec(markdown)) !== null) {
    const url = match[2]!;
    const label = match[1]!.trim();
    if (hrefCandidates.includes(url)) {
      if (!anchor.labelText || label === anchor.labelText.trim()) {
        return { start: match.index, end: match.index + match[0].length };
      }
    }
  }
  // Second pass without requiring label match in case markdown formatting wrapped the label
  linkRe.lastIndex = 0;
  while ((match = linkRe.exec(markdown)) !== null) {
    if (hrefCandidates.includes(match[2]!)) {
      return { start: match.index, end: match.index + match[0].length };
    }
  }
  return undefined;
}

function stripMarkdownInline(raw: string): string {
  return raw
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/~~([^~]+)~~/g, "$1")
    .replace(/(^|[\s(（[【])\*([^*\n]+)\*(?=$|[\s)）\]】.,，。;；:：!?！？])/g, "$1$2")
    .replace(/^\s*>\s*/g, "")
    .replace(HEADING_RE, "")
    .replace(LIST_ITEM_START_RE, "")
    .replace(/\s+/g, " ")
    .trim();
}

function splitTopLevelSentences(text: string): string[] {
  const sentences: string[] = [];
  let parenDepth = 0;
  let buf = "";
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (ch === "(" || ch === "（" || ch === "[" || ch === "【") {
      parenDepth += 1;
      buf += ch;
      continue;
    }
    if ((ch === ")" || ch === "）" || ch === "]" || ch === "】") && parenDepth > 0) {
      parenDepth -= 1;
      buf += ch;
      continue;
    }
    buf += ch;
    if (parenDepth === 0) {
      const isChineseEnd = ch === "。" || ch === "！" || ch === "？";
      const isAsciiEnd = (ch === "!" || ch === "?" || ch === ".") && (i === text.length - 1 || /\s/.test(text[i + 1]!));
      if (isChineseEnd || isAsciiEnd) {
        const cleaned = buf.trim();
        if (cleaned) sentences.push(cleaned);
        buf = "";
      }
    }
  }
  if (buf.trim()) sentences.push(buf.trim());
  return sentences;
}

function countSubstantiveChars(text: string): number {
  const stripped = text.replace(PARTNER_SENTINEL, "");
  const matches = stripped.match(/[\u4e00-\u9fffA-Za-z0-9]/g);
  return matches ? matches.length : 0;
}

const PAST_ATTRIBUTION_RE = new RegExp(
  `(?:(?:已|已经|此前|之前|刚刚|刚才|昨天|早前|此前已)\\s*(?:由|经|交给|交由)?\\s*${PARTNER_SENTINEL}|${PARTNER_SENTINEL}\\s*(?:已|已经)(?:完成|处理|发布|提交|修复|验收|上线|解决|核对|确认|输出)|(?:之前|此前|刚刚|刚才)?(?:由|经)\\s*${PARTNER_SENTINEL}\\s*(?:完成|处理完|处理完成|负责完成|修复完成|发布完成|验收完成|提交|产出)(?:[。!！]?$))`,
);

const ROSTER_INTRO_RE = new RegExp(
  `(?:已创建|新创建|创建了|新建了|配置了|新增了|已添加|推荐伙伴|团队成员|协作成员|可用伙伴|当前伙伴|当前协作伙伴|负责伙伴|默认负责人|当前负责人|负责人|联系人|对接人)(?:新伙伴|伙伴)?[^。！？!?,，;；]{0,48}${PARTNER_SENTINEL}`,
);

const GENERIC_REFERRAL_ONLY_RE = new RegExp(
  `^(?:(?:已完成|好了|另外|此外|后续)?[,，\\s]*)?(?:如需|如有需要|有需要|后续如有需要|之后如有需要|如果后续需要|需要时)?[^。！？!?]{0,14}(?:可以|可)?(?:随时)?(?:找|联系|问|咨询|叫|请)\\s*${PARTNER_SENTINEL}\\s*(?:协助|帮忙|支持|处理|跟进|看看|看一下)?[。!！?？\\s]*$`,
);

const DELEGATION_LEAD_IN_RE = /(?:[;；,，、]\s*)?(?:(?:(?:如果|若)?(?:需要的话|你需要|有需要的话|你确认授权|确认授权|你确认|确认后|授权后|同意后|方便的话))[,，;；\s]*)*(?:(?:接下来|后续|下一步|然后|此时|目前|现在|这部分|这一步|这块|该步骤|这项|此项|本步|这里|这个|它|具体|或者|也可以|也可)\s*)*(?:(?:可以|可|也可|也可以|建议|推荐|直接|先|再|顺便|不妨|随时|应该|需要|需|要|请直接|请先|适合)\s*)*(?:请|让|叫|唤起|邀请|安排|委派|分派|转交|移交|交给|交由|交与|交|由|找|联系|派给|指派给|you\s+can\s+ask|please\s+ask|ask|have|let|invite|hand(?:\s+off)?\s+to|delegate(?:\s+to)?|assign(?:\s+to)?|route(?:\s+to)?)\s*$/i;

const GENERIC_AFTER_ONLY_RE = /^(?:来|去|直接|帮忙|协助|负责|一起)?(?:处理|协助|帮忙|跟进|负责|完成|支持|配合|推进|执行|接手|接管|看一下|看看|查看|确认|操作|搞定|来办|来做|来处理|协助处理|帮忙处理|配合处理|来协助|来帮忙|处理一下|跟进一下|handle(?:\s+it|\s+this)?|take\s+over|help(?:\s+with\s+this)?|assist|follow\s+up)$/i;

const GENERIC_BEFORE_ONLY_RE = /^(?:已完成|好了|另外|此外|同时|接下来|下一步|后续|或者|也可以|也可|需要的话|如有需要|有需要|如果可以|可以的话|这部分|这一步|这块|这件事|该步骤|这里|目前|现在|建议|推荐|你确认授权|确认授权|确认后|授权后|默认|协作伙伴|伙伴|同事|成员|团队|and|or|also|then|next|otherwise|if\s+needed)$/i;

const NON_TASK_PREV_SENTENCE_RE = /^(?:好的|收到|明白|已完成|已处理|已搞定|搞定了|完成了|没问题|谢谢|太好了|OK|Done)/i;

function trimDelegationLeadIn(rawBefore: string): string {
  let text = rawBefore.trim();
  for (let i = 0; i < 4; i += 1) {
    const next = text
      .replace(DELEGATION_LEAD_IN_RE, "")
      .replace(/[,，;；、\s]+$/, "")
      .trim();
    if (next === text) break;
    text = next;
  }
  // Remove leftover generic filler clause after the last punctuation if non-substantive
  const trailingFillerRe = /[,，;；]\s*(?:需要的话|你确认授权|确认授权|如有需要|有需要的话|这部分|这一步|这块|接下来|下一步|后续|如果方便)\s*$/;
  for (let i = 0; i < 3; i += 1) {
    const next = text.replace(trailingFillerRe, "").trim();
    if (next === text) break;
    text = next;
  }
  if (GENERIC_BEFORE_ONLY_RE.test(text.replace(/[:：]+$/, "").trim())) {
    return "";
  }
  return text;
}

function cleanAfterClause(rawAfter: string): string {
  let text = rawAfter
    .trim()
    .replace(/^[，,、;；\s]+/, "")
    .replace(/[。\.!！?？;；,，\s]+$/, "")
    .trim();
  text = text.replace(/^to\s+/i, "").trim();
  if (/^来(?=(?:做|处理|发|推|部署|验收|检查|核对|排查|修复|执行|负责|协助|帮忙|完成|运行|打包|提交|测试|回归|审校|review|deploy|check|fix|run|verify))/.test(text)) {
    text = text.slice(1).trim();
  }
  if (GENERIC_AFTER_ONLY_RE.test(text)) {
    return "";
  }
  return text;
}

function balanceSplitParentheses(before: string, after: string): { before: string; after: string } {
  let b = before;
  let a = after;
  const pairs: ReadonlyArray<[string, string]> = [["（", "）"], ["(", ")"]];
  for (const [open, close] of pairs) {
    const openCount = (b.split(open).length - 1) - (b.split(close).length - 1);
    const extraCloseInAfter = (a.split(close).length - 1) - (a.split(open).length - 1);
    if (openCount > 0 && extraCloseInAfter > 0) {
      const toClose = Math.min(openCount, extraCloseInAfter);
      for (let i = 0; i < toClose; i += 1) {
        if (a.endsWith(close)) {
          a = a.slice(0, -1).trim();
        }
        b = `${b}${close}`;
      }
    } else if (openCount > 0 && !a) {
      b = `${b}${close.repeat(openCount)}`;
    } else if (extraCloseInAfter > 0 && !b) {
      for (let i = 0; i < extraCloseInAfter; i += 1) {
        if (a.endsWith(close)) a = a.slice(0, -1).trim();
      }
    }
  }
  return { before: b.trim(), after: a.trim() };
}

function finalizeTaskText(raw: string): string | undefined {
  let text = raw
    .replace(/\s+/g, " ")
    .replace(/^[，,。;；、:：\s]+/, "")
    .replace(/[。;；，,\s]+$/, "")
    .trim();
  if (countSubstantiveChars(text) < 4) return undefined;
  if (text.length > MAX_INFERRED_PREFILL_CHARS) {
    const slice = text.slice(0, MAX_INFERRED_PREFILL_CHARS);
    const cut = Math.max(slice.lastIndexOf("，"), slice.lastIndexOf("；"), slice.lastIndexOf(" "));
    text = `${(cut > MAX_INFERRED_PREFILL_CHARS * 0.6 ? slice.slice(0, cut) : slice).trim()}…`;
  }
  return text;
}

function extractFromSentence(sentence: string, childItems: readonly string[]): string | undefined {
  if (
    PAST_ATTRIBUTION_RE.test(sentence)
    || ROSTER_INTRO_RE.test(sentence)
    || GENERIC_REFERRAL_ONLY_RE.test(sentence)
  ) {
    return undefined;
  }

  const sentinelIdx = sentence.indexOf(PARTNER_SENTINEL);
  if (sentinelIdx < 0) return undefined;

  const rawBefore = sentence.slice(0, sentinelIdx);
  const rawAfter = sentence.slice(sentinelIdx + PARTNER_SENTINEL.length);

  let before = trimDelegationLeadIn(rawBefore);
  let after = cleanAfterClause(rawAfter);
  ({ before, after } = balanceSplitParentheses(before, after));

  if (childItems.length > 0) {
    const isCjkChildren = /[\u4e00-\u9fff]/.test(before)
      || /[\u4e00-\u9fff]/.test(after)
      || childItems.some((item) => /[\u4e00-\u9fff]/.test(item));
    const joinedChildren = childItems.join(isCjkChildren ? "；" : "; ");
    if (after) {
      const cleanAfter = after.replace(/[:：]+$/, "").trim();
      after = cleanAfter ? `${cleanAfter}${isCjkChildren ? "：" : ": "}${joinedChildren}` : joinedChildren;
    } else {
      after = joinedChildren;
    }
  }

  // Re-check after balancing in case stripping parens left only generic words
  if (before && GENERIC_BEFORE_ONLY_RE.test(before.replace(/[:：]+$/, "").trim())) {
    before = "";
  }
  if (after && GENERIC_AFTER_ONLY_RE.test(after)) {
    after = "";
  }

  if (before && after) {
    if (/[:：]$/.test(before)) {
      return finalizeTaskText(`${before}${after}`);
    }
    const isCjkAfter = /[\u4e00-\u9fff]/.test(after);
    if (isCjkAfter) {
      const normalizedAfter = after.replace(/^(?:请|帮我|帮忙)/, "");
      return finalizeTaskText(`${before}，请${normalizedAfter}`);
    }
    return finalizeTaskText(`${before} — ${after}`);
  }

  if (after) {
    const isCjkAfter = /[\u4e00-\u9fff]/.test(after);
    if (isCjkAfter && !/^(?:请|帮我|帮忙)/.test(after)) {
      return finalizeTaskText(`请${after}`);
    }
    return finalizeTaskText(after);
  }

  if (before) {
    const cleanBefore = before.replace(/[:：]+$/, "").trim();
    if (countSubstantiveChars(cleanBefore) >= 4) {
      return finalizeTaskText(cleanBefore);
    }
  }

  return undefined;
}

/**
 * Infers the concrete action/task intended for a partner from the surrounding Markdown block
 * when the link itself did not specify an explicit `?prefill=` parameter.
 * Returns `undefined` if the surrounding text does not describe an actionable task.
 */
export function extractPartnerTaskFromMarkdownContext(
  markdown: string | undefined,
  anchor: PartnerLinkMarkdownAnchor,
): string | undefined {
  if (!markdown || !markdown.trim()) return undefined;
  const range = locateMarkdownLinkRange(markdown, anchor);
  if (!range) return undefined;

  const marked = `${markdown.slice(0, range.start)}${PARTNER_SENTINEL}${markdown.slice(range.end)}`;
  const lines = splitMarkdownLines(marked);
  const targetLineIdx = lines.findIndex((line) => line.text.includes(PARTNER_SENTINEL));
  if (targetLineIdx < 0) return undefined;
  const targetLine = lines[targetLineIdx]!;

  // 1. Markdown GFM Table row
  if (TABLE_ROW_RE.test(targetLine.text) && !TABLE_SEP_RE.test(targetLine.text)) {
    const rawCells = targetLine.text
      .trim()
      .replace(/^\|/, "")
      .replace(/\|$/, "")
      .split("|")
      .map((cell) => stripMarkdownInline(cell));
    const meaningful: string[] = [];
    for (const cell of rawCells) {
      if (!cell) continue;
      if (cell.includes(PARTNER_SENTINEL)) {
        const extracted = extractFromSentence(cell, []);
        if (extracted) meaningful.push(extracted);
        continue;
      }
      if (/^(?:\d{1,3}|P\d|待处理|待办|进行中|已完成|伙伴|负责人|执行人|状态|优先级)$/i.test(cell)) {
        continue;
      }
      if (countSubstantiveChars(cell) >= 2) {
        meaningful.push(cell);
      }
    }
    if (meaningful.length === 0) return undefined;
    const hasCjkTable = meaningful.some((cell) => /[\u4e00-\u9fff]/.test(cell));
    return finalizeTaskText(meaningful.join(hasCjkTable ? "：" : ": "));
  }

  // 2. Determine block range (list item vs paragraph)
  let blockStart = targetLineIdx;
  let blockEnd = targetLineIdx;
  let isListItem = LIST_ITEM_START_RE.test(targetLine.text);
  let itemIndent = targetLine.indent;

  if (!isListItem) {
    // Walk up to see if we're inside a wrapped list item or paragraph
    for (let i = targetLineIdx - 1; i >= 0; i -= 1) {
      const line = lines[i]!;
      if (!line.text.trim() || HEADING_RE.test(line.text) || FENCE_RE.test(line.text) || TABLE_ROW_RE.test(line.text)) {
        break;
      }
      if (LIST_ITEM_START_RE.test(line.text)) {
        isListItem = true;
        itemIndent = line.indent;
        blockStart = i;
        break;
      }
      blockStart = i;
    }
  }

  for (let i = targetLineIdx + 1; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (!line.text.trim() || HEADING_RE.test(line.text) || FENCE_RE.test(line.text) || TABLE_ROW_RE.test(line.text)) {
      break;
    }
    if (LIST_ITEM_START_RE.test(line.text)) {
      break;
    }
    blockEnd = i;
  }

  // Collect immediate indented child list items if the block ends with a colon (e.g. "交由 [测试专家] 验证：\n  - ...")
  const childItems: string[] = [];
  const lastBlockLineText = lines[blockEnd]!.text.trimEnd();
  if (/[:：]\s*$/.test(lastBlockLineText)) {
    let scan = blockEnd + 1;
    if (scan < lines.length && !lines[scan]!.text.trim()) scan += 1;
    const minChildIndent = isListItem ? itemIndent + 1 : 0;
    while (scan < lines.length && childItems.length < 4) {
      const line = lines[scan]!;
      if (!line.text.trim()) break;
      if (!LIST_ITEM_START_RE.test(line.text) || line.indent < minChildIndent) break;
      const cleaned = stripMarkdownInline(line.text);
      if (cleaned) childItems.push(cleaned);
      scan += 1;
    }
  }

  const blockText = lines
    .slice(blockStart, blockEnd + 1)
    .map((line, idx) => {
      const cleaned = idx === 0
        ? stripMarkdownInline(line.text)
        : stripMarkdownInline(line.text.replace(/^\s+/, ""));
      return cleaned;
    })
    .filter(Boolean)
    .join(" ");

  if (!blockText.includes(PARTNER_SENTINEL)) return undefined;

  const sentences = splitTopLevelSentences(blockText);
  const targetSentIdx = sentences.findIndex((s) => s.includes(PARTNER_SENTINEL));
  if (targetSentIdx < 0) return undefined;

  const targetSentence = sentences[targetSentIdx]!;
  if (
    PAST_ATTRIBUTION_RE.test(targetSentence)
    || ROSTER_INTRO_RE.test(targetSentence)
    || GENERIC_REFERRAL_ONLY_RE.test(targetSentence)
  ) {
    return undefined;
  }

  const direct = extractFromSentence(targetSentence, childItems);
  if (direct) return direct;

  // Fallback: if the partner sentence itself was a short referral ("这一步建议交给 [伙伴] 处理。"),
  // check the immediately preceding sentence in the same short paragraph/item.
  if (targetSentIdx > 0) {
    const prevSentence = sentences[targetSentIdx - 1]!.trim();
    if (
      prevSentence
      && !prevSentence.includes(PARTNER_SENTINEL)
      && !NON_TASK_PREV_SENTENCE_RE.test(prevSentence)
      && countSubstantiveChars(prevSentence) >= 6
    ) {
      return finalizeTaskText(prevSentence);
    }
  }

  return undefined;
}
