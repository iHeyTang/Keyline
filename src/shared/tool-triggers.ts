import type { MicroToolTriggerIntent, ToolRegistryRecord } from "../../packages/agent/protocol.ts";
import { tr } from "./i18n.ts";

export interface BuiltinContextToolTrigger {
  id: string;
  toolId: string;
  label: string;
  title: string;
  kind: "json" | "qr_generate" | "qr_decode" | "diff";
  initialInput?: Record<string, unknown>;
}

const INTENT_FALLBACK_SLUGS: Record<MicroToolTriggerIntent, readonly string[]> = {
  json: ["keyline.json-viewer", "json-viewer", "json-tool"],
  url: ["keyline.qr-code", "qr-code", "qrcode"],
  qr_generate: ["keyline.qr-code", "qr-code", "qrcode"],
  qr_decode: ["keyline.qr-code", "qr-code", "qrcode"],
  diff: ["keyline.diff", "text-diff", "diff"],
  color: ["keyline.color-picker", "color-picker"],
  calc: ["keyline.calc-converter", "calc-converter", "calculator"],
  image: ["keyline.image-compressor", "image-compressor"],
  files: ["keyline.quick-files", "quick-files"],
  clipboard: [],
};

export function findToolForTrigger(
  tools: readonly Pick<ToolRegistryRecord, "id" | "slug" | "title" | "enabled" | "triggers">[] | undefined,
  intent: MicroToolTriggerIntent,
): Pick<ToolRegistryRecord, "id" | "slug" | "title" | "enabled" | "triggers"> | undefined {
  if (!tools || tools.length === 0) return undefined;
  const enabled = tools.filter((t) => t.enabled);
  const direct = enabled.find((t) => Array.isArray(t.triggers) && t.triggers.includes(intent));
  if (direct) return direct;
  const fallbackSlugs = INTENT_FALLBACK_SLUGS[intent] ?? [];
  return enabled.find((t) => {
    const id = t.id.toLowerCase();
    const slug = t.slug.toLowerCase();
    return fallbackSlugs.some((candidate) => id === candidate || slug === candidate || id === `tool:${candidate}` || id.endsWith(`:${candidate}`));
  });
}

export function looksLikeJsonText(raw: string): boolean {
  const t = raw.trim();
  if (t.length < 2) return false;
  const startsObject = t.startsWith("{") && t.endsWith("}");
  const startsArray = t.startsWith("[") && t.endsWith("]");
  if (!startsObject && !startsArray) return false;
  try {
    JSON.parse(t);
    return true;
  } catch {
    // Allow slightly malformed JSON/JSONC (trailing commas, comments, single quotes)
    // so users can hand broken JSON straight into JSON 工具's one-click repair.
    return /[:",[\]{}]/.test(t.slice(1, -1)) && (t.includes(":") || startsArray);
  }
}

export function looksLikeUrlText(raw: string): boolean {
  const t = raw.trim();
  return /^https?:\/\/[^\s<>"{}|\\^`[\]]+$/i.test(t) && t.length <= 600;
}

/**
 * Selects up to 2 high-signal 0-Token micro-tool triggers for the
 * current ContextPanel selection/screenshot using installed tools' declarative
 * `triggers` (or well-known fallback slugs / legacy `enabledBuiltinIds`).
 */
export function matchBuiltinContextToolTriggers(input: {
  selectedText?: string | null;
  hasImage?: boolean;
  tools?: readonly Pick<ToolRegistryRecord, "id" | "slug" | "title" | "enabled" | "triggers">[];
  enabledBuiltinIds?: ReadonlySet<string>;
}): BuiltinContextToolTrigger[] {
  const { selectedText, hasImage = false, tools, enabledBuiltinIds } = input;
  const rawText = selectedText ?? "";
  const out: BuiltinContextToolTrigger[] = [];

  const resolveToolId = (intent: MicroToolTriggerIntent, legacyBuiltinId: string): string | null => {
    const matched = findToolForTrigger(tools, intent);
    if (matched) return matched.id;
    if (enabledBuiltinIds?.has(legacyBuiltinId)) return legacyBuiltinId;
    return null;
  };

  const qrDecodeId = resolveToolId("qr_decode", "keyline.qr-code");
  if (hasImage && qrDecodeId) {
    out.push({
      id: "trigger:qr-decode",
      toolId: qrDecodeId,
      label: tr("识别二维码", "Scan QR Code"),
      title: tr(
        "使用本地二维码工具离线识别图片中的二维码（0 Token）",
        "Decode QR codes in this image offline using the local QR tool (0 Token)",
      ),
      kind: "qr_decode",
    });
  }

  const trimmed = rawText.trim();
  if (!trimmed) return out.slice(0, 2);

  const isJson = looksLikeJsonText(trimmed);
  const isUrl = !isJson && looksLikeUrlText(trimmed);
  const isMultiline = trimmed.includes("\n");

  const jsonToolId = resolveToolId("json", "keyline.json-viewer");
  if (isJson && jsonToolId) {
    out.push({
      id: "trigger:json-viewer",
      toolId: jsonToolId,
      label: tr("JSON 格式化", "Format JSON"),
      title: tr(
        "在 JSON 工具中格式化、校验或树形查看（0 Token）",
        "Format, validate, or inspect in a tree view with the JSON tool (0 Token)",
      ),
      kind: "json",
      initialInput: { text: trimmed },
    });
  }

  const qrGenId = resolveToolId("qr_generate", "keyline.qr-code") ?? resolveToolId("url", "keyline.qr-code");
  if (isUrl && qrGenId) {
    out.push({
      id: "trigger:qr-generate",
      toolId: qrGenId,
      label: tr("生成二维码", "Generate QR Code"),
      title: tr(
        "把当前链接生成本地二维码供手机扫码（0 Token）",
        "Generate a local QR code from this link to scan on mobile (0 Token)",
      ),
      kind: "qr_generate",
      initialInput: { mode: "generate", text: trimmed },
    });
  } else if (!isJson && !isMultiline && trimmed.length >= 4 && trimmed.length <= 240 && qrGenId) {
    out.push({
      id: "trigger:qr-generate",
      toolId: qrGenId,
      label: tr("生成二维码", "Generate QR Code"),
      title: tr(
        "把当前文本生成本地二维码（0 Token）",
        "Generate a local QR code from this text (0 Token)",
      ),
      kind: "qr_generate",
      initialInput: { mode: "generate", text: trimmed },
    });
  }

  const diffToolId = resolveToolId("diff", "keyline.diff");
  if ((isMultiline || trimmed.length >= 60) && diffToolId) {
    out.push({
      id: "trigger:diff",
      toolId: diffToolId,
      label: tr("送去对比", "Send to Diff"),
      title: tr(
        "将当前文本填入文本对比左侧作为基准（0 Token）",
        "Load this text into the left side of Text Diff as the baseline (0 Token)",
      ),
      kind: "diff",
      initialInput: { before: rawText, after: "" },
    });
  }

  return out.slice(0, 2);
}

/**
 * Converts a unified diff code fence into `before` and `after` plain texts so
 * clicking "并排对比" on a ```diff block opens directly in Keyline's Diff tool.
 */
export function parseDiffFenceToSides(source: string): { before: string; after: string } {
  const lines = source.replace(/\r\n/g, "\n").split("\n");
  const before: string[] = [];
  const after: string[] = [];
  let sawDiffMarker = false;

  for (const line of lines) {
    if (
      line.startsWith("diff --git ")
      || line.startsWith("index ")
      || line.startsWith("--- ")
      || line.startsWith("+++ ")
      || line.startsWith("@@ ")
      || line.startsWith("\\ No newline")
    ) {
      sawDiffMarker = true;
      continue;
    }
    if (line.startsWith("-")) {
      sawDiffMarker = true;
      before.push(line.slice(1));
    } else if (line.startsWith("+")) {
      sawDiffMarker = true;
      after.push(line.slice(1));
    } else if (line.startsWith(" ")) {
      before.push(line.slice(1));
      after.push(line.slice(1));
    } else {
      before.push(line);
      after.push(line);
    }
  }

  if (!sawDiffMarker) {
    return { before: source, after: "" };
  }
  return { before: before.join("\n"), after: after.join("\n") };
}

export interface ParsedDiffPatchSection {
  before: string;
  after: string;
  beforeLabel?: string;
  afterLabel?: string;
  hunkHeader?: string;
}

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;

function cleanDiffHeaderPath(raw: string, stripPrefix: "a/" | "b/"): string | undefined {
  // Strip optional tab-separated timestamp (e.g. "--- a/foo.ts\t2026-01-01 ...")
  const trimmed = raw.split("\t")[0]?.trim() ?? "";
  if (!trimmed) return undefined;
  if (trimmed === "/dev/null") return "/dev/null";
  return trimmed.startsWith(stripPrefix) ? trimmed.slice(2) : trimmed;
}

function formatHunkLabel(baseLabel: string | undefined, hunkRange: string, multiHunk: boolean): string | undefined {
  if (!multiHunk) return baseLabel;
  return baseLabel ? `${baseLabel} · ${hunkRange}` : hunkRange;
}

/**
 * Parses a unified `.diff` / `.patch` file (single-file, Git multi-file, or
 * non-Git multi-file unified diff) using a hunk-aware state machine that
 * tracks `@@ -old,count +new,count @@` line budgets.
 *
 * - Lines inside a hunk (including removed `-- old` / added `++ new` lines)
 *   are never mistaken for file headers.
 * - Preserves hunk boundaries by emitting one section per hunk (preventing
 *   cross-hunk cancellation when the same line is deleted in one hunk and
 *   added in another).
 * - Returns `null` for plain text without valid unified diff hunks or for
 *   truncated/incomplete hunks so callers cleanly fall back to raw text.
 */
export function parseUnifiedDiffPatch(source: string): ParsedDiffPatchSection[] | null {
  const normalized = source.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = normalized.split("\n");
  // Drop a single trailing empty line caused by final newline at EOF.
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }

  interface RawFileEntry {
    beforeLabel?: string;
    afterLabel?: string;
    hunks: Array<{
      hunkRange: string;
      before: string[];
      after: string[];
    }>;
  }

  const files: RawFileEntry[] = [];
  let currentFile: RawFileEntry | null = null;
  let currentHunk: {
    hunkRange: string;
    remainingOld: number;
    remainingNew: number;
    before: string[];
    after: string[];
  } | null = null;

  const ensureFile = (): RawFileEntry => {
    if (!currentFile) {
      currentFile = { hunks: [] };
      files.push(currentFile);
    }
    return currentFile;
  };

  const finishHunk = (): boolean => {
    if (!currentHunk) return true;
    if (currentHunk.remainingOld !== 0 || currentHunk.remainingNew !== 0) {
      return false;
    }
    const target = ensureFile();
    target.hunks.push({
      hunkRange: currentHunk.hunkRange,
      before: currentHunk.before,
      after: currentHunk.after,
    });
    currentHunk = null;
    return true;
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;

    // Strictly inside an active hunk until both old and new line budgets reach 0.
    if (currentHunk) {
      if (line.startsWith("\\ No newline")) {
        continue;
      }
      if (line.startsWith("-") && currentHunk.remainingOld > 0) {
        currentHunk.before.push(line.slice(1));
        currentHunk.remainingOld -= 1;
      } else if (line.startsWith("+") && currentHunk.remainingNew > 0) {
        currentHunk.after.push(line.slice(1));
        currentHunk.remainingNew -= 1;
      } else if (line.startsWith(" ") && currentHunk.remainingOld > 0 && currentHunk.remainingNew > 0) {
        const ctx = line.slice(1);
        currentHunk.before.push(ctx);
        currentHunk.after.push(ctx);
        currentHunk.remainingOld -= 1;
        currentHunk.remainingNew -= 1;
      } else if (line === "" && currentHunk.remainingOld > 0 && currentHunk.remainingNew > 0) {
        // Some diff producers strip the leading space on blank context lines.
        currentHunk.before.push("");
        currentHunk.after.push("");
        currentHunk.remainingOld -= 1;
        currentHunk.remainingNew -= 1;
      } else {
        // Unexpected line before hunk budget completed -> malformed/truncated patch.
        return null;
      }

      if (currentHunk.remainingOld === 0 && currentHunk.remainingNew === 0) {
        if (!finishHunk()) return null;
      }
      continue;
    }

    // Outside a hunk: recognize file headers and hunk headers.
    if (line.startsWith("diff --git ")) {
      currentFile = { hunks: [] };
      const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
      if (match) {
        currentFile.beforeLabel = match[1];
        currentFile.afterLabel = match[2];
      }
      files.push(currentFile);
      continue;
    }

    if (line.startsWith("--- ")) {
      const nextLine = lines[i + 1];
      if (typeof nextLine === "string" && nextLine.startsWith("+++ ")) {
        // Start a new file entry for non-Git multi-file patches when the
        // current file already has parsed hunks.
        if (!currentFile || currentFile.hunks.length > 0) {
          currentFile = { hunks: [] };
          files.push(currentFile);
        }
        const beforePath = cleanDiffHeaderPath(line.slice(4), "a/");
        const afterPath = cleanDiffHeaderPath(nextLine.slice(4), "b/");
        if (beforePath) currentFile.beforeLabel = beforePath;
        if (afterPath) currentFile.afterLabel = afterPath;
        i += 1;
      }
      continue;
    }

    const hunkMatch = HUNK_HEADER_RE.exec(line);
    if (hunkMatch) {
      const oldStart = Number(hunkMatch[1]);
      const oldCount = hunkMatch[2] !== undefined ? Number(hunkMatch[2]) : 1;
      const newStart = Number(hunkMatch[3]);
      const newCount = hunkMatch[4] !== undefined ? Number(hunkMatch[4]) : 1;
      const hunkRange = `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`;
      currentHunk = {
        hunkRange,
        remainingOld: oldCount,
        remainingNew: newCount,
        before: [],
        after: [],
      };
      if (oldCount === 0 && newCount === 0) {
        if (!finishHunk()) return null;
      }
      continue;
    }
  }

  // Trailing incomplete/truncated hunk -> fall back to Raw.
  if (currentHunk && !finishHunk()) {
    return null;
  }

  const sections: ParsedDiffPatchSection[] = [];
  for (const file of files) {
    if (file.hunks.length === 0) continue;
    const multiHunk = file.hunks.length > 1;
    for (const hunk of file.hunks) {
      const beforeLabel = formatHunkLabel(file.beforeLabel, hunk.hunkRange, multiHunk);
      const afterLabel = formatHunkLabel(file.afterLabel, hunk.hunkRange, multiHunk);
      sections.push({
        before: hunk.before.join("\n"),
        after: hunk.after.join("\n"),
        ...(beforeLabel ? { beforeLabel } : {}),
        ...(afterLabel ? { afterLabel } : {}),
        hunkHeader: hunk.hunkRange,
      });
    }
  }

  return sections.length > 0 ? sections : null;
}
