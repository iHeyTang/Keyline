export interface BuiltinContextToolTrigger {
  id: string;
  toolId: "keyline.json-viewer" | "keyline.qr-code" | "keyline.diff";
  label: string;
  title: string;
  kind: "json" | "qr_generate" | "qr_decode" | "diff";
  initialInput?: Record<string, unknown>;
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
 * Selects up to 2 high-signal 0-Token built-in micro-tool triggers for the
 * current ContextPanel selection/screenshot so useful tools appear right when
 * relevant without adding visual clutter.
 */
export function matchBuiltinContextToolTriggers(input: {
  selectedText?: string | null;
  hasImage?: boolean;
  enabledBuiltinIds: ReadonlySet<string>;
}): BuiltinContextToolTrigger[] {
  const { selectedText, hasImage = false, enabledBuiltinIds } = input;
  const rawText = selectedText ?? "";
  const out: BuiltinContextToolTrigger[] = [];

  if (hasImage && enabledBuiltinIds.has("keyline.qr-code")) {
    out.push({
      id: "builtin:qr-decode",
      toolId: "keyline.qr-code",
      label: "识别二维码",
      title: "使用本地二维码工具离线识别图片中的二维码（0 Token）",
      kind: "qr_decode",
    });
  }

  const trimmed = rawText.trim();
  if (!trimmed) return out.slice(0, 2);

  const isJson = looksLikeJsonText(trimmed);
  const isUrl = !isJson && looksLikeUrlText(trimmed);
  const isMultiline = trimmed.includes("\n");

  if (isJson && enabledBuiltinIds.has("keyline.json-viewer")) {
    out.push({
      id: "builtin:json-viewer",
      toolId: "keyline.json-viewer",
      label: "JSON 格式化",
      title: "在 JSON 工具中格式化、校验或树形查看（0 Token）",
      kind: "json",
      initialInput: { text: trimmed },
    });
  }

  if (isUrl && enabledBuiltinIds.has("keyline.qr-code")) {
    out.push({
      id: "builtin:qr-generate",
      toolId: "keyline.qr-code",
      label: "生成二维码",
      title: "把当前链接生成本地二维码供手机扫码（0 Token）",
      kind: "qr_generate",
      initialInput: { mode: "generate", text: trimmed },
    });
  } else if (!isJson && !isMultiline && trimmed.length >= 4 && trimmed.length <= 240 && enabledBuiltinIds.has("keyline.qr-code")) {
    out.push({
      id: "builtin:qr-generate",
      toolId: "keyline.qr-code",
      label: "生成二维码",
      title: "把当前文本生成本地二维码（0 Token）",
      kind: "qr_generate",
      initialInput: { mode: "generate", text: trimmed },
    });
  }

  if ((isMultiline || trimmed.length >= 60) && enabledBuiltinIds.has("keyline.diff")) {
    out.push({
      id: "builtin:diff",
      toolId: "keyline.diff",
      label: "送去对比",
      title: "将当前文本填入文本对比左侧作为基准（0 Token）",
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
