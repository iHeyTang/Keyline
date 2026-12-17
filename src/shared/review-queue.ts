import { tr } from "./i18n.ts";

export type ReviewAnnotationKind = "code_diff" | "document" | "wiki" | "web_element";

export type ReviewAnnotationLocator =
  | {
      kind: "code_diff";
      filePath: string;
      startLine?: number;
      endLine?: number;
      side?: "old" | "new" | "context";
      codeSnippet: string;
    }
  | {
      kind: "document";
      docId?: string;
      docTitle: string;
      revision?: number;
      selectedText: string;
      sectionHint?: string;
    }
  | {
      kind: "wiki";
      wikiPath: string;
      wikiTitle: string;
      selectedText: string;
    }
  | {
      kind: "web_element";
      url: string;
      pageTitle?: string;
      cssSelector: string;
      tagName: string;
      textPreview?: string;
      outerHtmlSnippet?: string;
      computedStyles?: Record<string, string>;
      rect?: { x: number; y: number; width: number; height: number };
    };

export interface ReviewAnnotationItem {
  id: string;
  targetKind: ReviewAnnotationKind;
  title: string;
  subtitle?: string;
  excerpt: string;
  locator: ReviewAnnotationLocator;
  comment: string;
  createdAt: number;
}

export interface AddReviewAnnotationInput {
  locator: ReviewAnnotationLocator;
  comment: string;
  title?: string;
  subtitle?: string;
  excerpt?: string;
}

export interface ParsedDiffDisplayLine {
  index: number;
  kind: "add" | "del" | "hunk" | "meta" | "ctx";
  raw: string;
  text: string;
  oldLine?: number;
  newLine?: number;
  annotatable: boolean;
}

export const REVIEW_KIND_LABELS: Record<ReviewAnnotationKind, string> = {
  get code_diff() { return tr("改动", "Diff"); },
  get document() { return tr("文档", "Document"); },
  get wiki() { return tr("项目 Wiki", "Project Wiki"); },
  get web_element() { return tr("网页元素", "Web Element"); },
};

function clampText(text: string, maxLen: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(1, maxLen - 1))}…`;
}

function makeId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `rev-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

/**
 * Parse a unified diff string into display rows with real old/new line numbers
 * so users can click any changed/context line to attach a precise review comment.
 */
export function parseUnifiedDiffWithLines(diff: string): ParsedDiffDisplayLine[] {
  const rawLines = diff.split("\n");
  const out: ParsedDiffDisplayLine[] = [];
  let oldNum: number | undefined;
  let newNum: number | undefined;

  for (let i = 0; i < rawLines.length; i += 1) {
    const raw = rawLines[i] ?? "";
    if (
      raw.startsWith("+++")
      || raw.startsWith("---")
      || raw.startsWith("diff --git")
      || raw.startsWith("index ")
      || raw.startsWith("new file mode")
      || raw.startsWith("deleted file mode")
      || raw.startsWith("similarity index")
      || raw.startsWith("rename from")
      || raw.startsWith("rename to")
      || raw.startsWith("Binary files ")
      || raw.startsWith("\\ No newline")
    ) {
      out.push({
        index: i,
        kind: "meta",
        raw,
        text: raw,
        annotatable: false,
      });
      continue;
    }

    const hunkMatch = raw.match(/^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/);
    if (hunkMatch) {
      oldNum = Number(hunkMatch[1]);
      newNum = Number(hunkMatch[2]);
      out.push({
        index: i,
        kind: "hunk",
        raw,
        text: raw,
        annotatable: false,
      });
      continue;
    }

    if (raw.startsWith("+")) {
      const lineNo = newNum;
      if (newNum !== undefined) newNum += 1;
      out.push({
        index: i,
        kind: "add",
        raw,
        text: raw.slice(1),
        newLine: lineNo,
        annotatable: true,
      });
      continue;
    }

    if (raw.startsWith("-")) {
      const lineNo = oldNum;
      if (oldNum !== undefined) oldNum += 1;
      out.push({
        index: i,
        kind: "del",
        raw,
        text: raw.slice(1),
        oldLine: lineNo,
        annotatable: true,
      });
      continue;
    }

    const curOld = oldNum;
    const curNew = newNum;
    if (oldNum !== undefined) oldNum += 1;
    if (newNum !== undefined) newNum += 1;
    out.push({
      index: i,
      kind: "ctx",
      raw,
      text: raw.startsWith(" ") ? raw.slice(1) : raw,
      oldLine: curOld,
      newLine: curNew,
      annotatable: Boolean(raw.trim().length > 0 || curNew !== undefined || curOld !== undefined),
    });
  }

  return out;
}

export function deriveAnnotationMetadata(locator: ReviewAnnotationLocator): {
  title: string;
  subtitle?: string;
  excerpt: string;
} {
  switch (locator.kind) {
    case "code_diff": {
      const lineTag = locator.startLine
        ? locator.endLine && locator.endLine !== locator.startLine
          ? `:${locator.startLine}-${locator.endLine}`
          : `:${locator.startLine}`
        : "";
      return {
        title: `${locator.filePath}${lineTag}`,
        subtitle: locator.side === "old"
          ? tr("删除前内容", "Before deletion")
          : locator.side === "new"
            ? tr("新增/修改行", "Added/modified line")
            : undefined,
        excerpt: clampText(locator.codeSnippet || locator.filePath, 120),
      };
    }
    case "document": {
      return {
        title: locator.docTitle || tr("计划与文档", "Plans & Docs"),
        subtitle: [
          locator.revision ? `v${locator.revision}` : "",
          locator.sectionHint ? locator.sectionHint : "",
        ].filter(Boolean).join(" · ") || undefined,
        excerpt: clampText(locator.selectedText, 120),
      };
    }
    case "wiki": {
      return {
        title: locator.wikiTitle || locator.wikiPath,
        subtitle: locator.wikiPath,
        excerpt: clampText(locator.selectedText, 120),
      };
    }
    case "web_element": {
      const dims = locator.rect && locator.rect.width > 0
        ? `${Math.round(locator.rect.width)}×${Math.round(locator.rect.height)}`
        : "";
      const selectorLabel = clampText(locator.cssSelector || `<${locator.tagName}>`, 64);
      return {
        title: selectorLabel,
        subtitle: [locator.pageTitle || locator.url, dims].filter(Boolean).join(" · ") || undefined,
        excerpt: clampText(locator.textPreview || locator.outerHtmlSnippet || `<${locator.tagName}>`, 120),
      };
    }
  }
}

/**
 * Compile one or more queued review annotations into a crisp, unambiguous
 * structured Markdown revision prompt that any agent runtime can execute directly.
 */
export function formatReviewAnnotationsPrompt(
  items: readonly ReviewAnnotationItem[],
  extraLeadNote?: string,
): string {
  const cleanItems = items.filter((item) => item.comment.trim().length > 0);
  if (cleanItems.length === 0) return extraLeadNote?.trim() ?? "";

  const lines: string[] = [];
  if (extraLeadNote?.trim()) {
    lines.push(extraLeadNote.trim(), "");
  }
  lines.push(
    cleanItems.length === 1
      ? tr(
        "请按以下定点批注进行修改（保持其余未提及部分不变）：",
        "Please revise according to the following targeted annotation (leave all unmentioned parts unchanged):",
      )
      : tr(
        "请按以下 {count} 条定点批注逐项修改（保持其余未提及部分不变，完成后简要列出每条的处理结果）：",
        "Please revise item by item according to the following {count} targeted annotations (leave all unmentioned parts unchanged, and briefly summarize how each item was handled when done):",
        { count: cleanItems.length },
      ),
  );

  cleanItems.forEach((item, idx) => {
    const num = idx + 1;
    const loc = item.locator;
    lines.push("");
    if (loc.kind === "code_diff") {
      const linePart = loc.startLine
        ? loc.endLine && loc.endLine !== loc.startLine
          ? tr("第 {start}-{end} 行", "lines {start}-{end}", { start: loc.startLine, end: loc.endLine })
          : tr("第 {line} 行", "line {line}", { line: loc.startLine })
        : tr("相关位置", "relevant section");
      const sidePart = loc.side === "old" ? tr("（原内容）", " (original)") : "";
      lines.push(tr(
        "{num}. **[文件改动] `{filePath}` {linePart}{sidePart}**",
        "{num}. **[File Diff] `{filePath}` {linePart}{sidePart}**",
        { num, filePath: loc.filePath, linePart, sidePart },
      ));
      if (loc.codeSnippet.trim()) {
        lines.push(tr(
          "   - 目标片段：`{snippet}`",
          "   - Target snippet: `{snippet}`",
          { snippet: clampText(loc.codeSnippet, 180) },
        ));
      }
      lines.push(tr(
        "   - 修改要求：{comment}",
        "   - Requested change: {comment}",
        { comment: item.comment.trim() },
      ));
      return;
    }

    if (loc.kind === "document") {
      const revPart = loc.revision ? tr("（v{rev}）", " (v{rev})", { rev: loc.revision }) : "";
      lines.push(tr(
        "{num}. **[文档] 《{title}》{revPart}**",
        "{num}. **[Document] \"{title}\"{revPart}**",
        { num, title: loc.docTitle, revPart },
      ));
      if (loc.selectedText.trim()) {
        lines.push(tr(
          "   - 划选原文：「{text}」",
          "   - Selected text: \"{text}\"",
          { text: clampText(loc.selectedText, 240) },
        ));
      }
      lines.push(tr(
        "   - 修改要求：{comment}",
        "   - Requested change: {comment}",
        { comment: item.comment.trim() },
      ));
      return;
    }

    if (loc.kind === "wiki") {
      lines.push(tr(
        "{num}. **[项目 Wiki] {title}（`{path}`）**",
        "{num}. **[Project Wiki] {title} (`{path}`)**",
        { num, title: loc.wikiTitle, path: loc.wikiPath },
      ));
      if (loc.selectedText.trim()) {
        lines.push(tr(
          "   - 划选原文：「{text}」",
          "   - Selected text: \"{text}\"",
          { text: clampText(loc.selectedText, 240) },
        ));
      }
      lines.push(tr(
        "   - 修改要求：{comment}",
        "   - Requested change: {comment}",
        { comment: item.comment.trim() },
      ));
      return;
    }

    const rectText = loc.rect && loc.rect.width > 0
      ? tr("，尺寸 {w}×{h}px", ", size {w}×{h}px", {
        w: Math.round(loc.rect.width),
        h: Math.round(loc.rect.height),
      })
      : "";
    const pageInfo = `${loc.pageTitle ? `${loc.pageTitle} - ` : ""}${loc.url}`;
    lines.push(tr(
      "{num}. **[网页元素] `{selector}`**（页面：{pageInfo}{rectText}）",
      "{num}. **[Web Element] `{selector}`** (Page: {pageInfo}{rectText})",
      { num, selector: loc.cssSelector, pageInfo, rectText },
    ));
    if (loc.textPreview?.trim()) {
      lines.push(tr(
        "   - 元素文本：「{text}」",
        "   - Element text: \"{text}\"",
        { text: clampText(loc.textPreview, 160) },
      ));
    }
    if (loc.computedStyles && Object.keys(loc.computedStyles).length > 0) {
      const stylePairs = Object.entries(loc.computedStyles)
        .filter(([, v]) => Boolean(v && v.trim()))
        .slice(0, 8)
        .map(([k, v]) => `${k}: ${v}`)
        .join("; ");
      if (stylePairs) {
        lines.push(tr(
          "   - 当前样式：`{styles}`",
          "   - Current styles: `{styles}`",
          { styles: stylePairs },
        ));
      }
    }
    if (loc.outerHtmlSnippet?.trim()) {
      lines.push(tr(
        "   - HTML 片段：`{snippet}`",
        "   - HTML snippet: `{snippet}`",
        { snippet: clampText(loc.outerHtmlSnippet, 220) },
      ));
    }
    lines.push(tr(
      "   - 修改要求：{comment}",
      "   - Requested change: {comment}",
      { comment: item.comment.trim() },
    ));
  });

  return lines.join("\n");
}

type Listener = () => void;

export class ReviewQueueStore {
  private items: ReviewAnnotationItem[] = [];
  private listeners = new Set<Listener>();

  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): readonly ReviewAnnotationItem[] => this.items;

  private notify(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }

  add(input: AddReviewAnnotationInput): ReviewAnnotationItem {
    const comment = input.comment.trim();
    if (!comment) {
      throw new Error(tr("请填写修改意见。", "Please enter a review comment."));
    }
    const meta = deriveAnnotationMetadata(input.locator);
    const item: ReviewAnnotationItem = {
      id: makeId(),
      targetKind: input.locator.kind,
      title: input.title?.trim() || meta.title,
      subtitle: input.subtitle?.trim() || meta.subtitle,
      excerpt: input.excerpt?.trim() || meta.excerpt,
      locator: input.locator,
      comment,
      createdAt: Date.now(),
    };
    this.items = [...this.items, item];
    this.notify();
    return item;
  }

  updateComment(id: string, comment: string): void {
    const trimmed = comment.trim();
    if (!trimmed) return;
    let changed = false;
    const next = this.items.map((item) => {
      if (item.id !== id) return item;
      changed = true;
      return { ...item, comment: trimmed };
    });
    if (changed) {
      this.items = next;
      this.notify();
    }
  }

  remove(id: string): void {
    const next = this.items.filter((item) => item.id !== id);
    if (next.length !== this.items.length) {
      this.items = next;
      this.notify();
    }
  }

  clear(): void {
    if (this.items.length === 0) return;
    this.items = [];
    this.notify();
  }
}

export const reviewQueueStore = new ReviewQueueStore();

export function dispatchComposerTextInsert(snippet: string): void {
  if (typeof window === "undefined") return;
  const clean = snippet.trim();
  if (!clean) return;
  window.dispatchEvent(new CustomEvent("keyline:quote-browser-context", { detail: { snippet: clean } }));
}
