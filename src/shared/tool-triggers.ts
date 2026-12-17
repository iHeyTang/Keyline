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
  clipboard: ["keyline.clipboard-history", "clipboard-history"],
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
