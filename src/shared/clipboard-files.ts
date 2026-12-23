export interface ClipboardFilePayload {
  contextId: string;
  id: string;
  name: string;
  mime: string;
  size: number;
  base64?: string;
  isImage: boolean;
  textExcerpt?: string;
  truncated?: boolean;
}

export type ClipboardFilesResult =
  | { status: "none" }
  | { status: "files"; files: ClipboardFilePayload[] }
  | { status: "error"; message: string };

export type ResolvedPasteAction =
  | { kind: "native_files"; files: ClipboardFilePayload[] }
  | { kind: "dom_files"; files: File[] }
  | { kind: "text"; text: string }
  | { kind: "error"; message: string }
  | { kind: "passthrough" }
  | { kind: "empty" };

export function getClipboardFiles(clipboardData: DataTransfer | null | undefined): File[] {
  if (!clipboardData) return [];
  const out: File[] = [];
  const seen = new Set<string>();
  const push = (file: File | null | undefined) => {
    if (!file) return;
    const key = `${file.name}\0${file.size}\0${file.type}\0${file.lastModified}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(file);
  };
  for (const file of Array.from(clipboardData.files ?? [])) {
    push(file);
  }
  for (const item of Array.from(clipboardData.items ?? [])) {
    if (item.kind !== "file") continue;
    push(item.getAsFile());
  }
  return out;
}

export async function resolvePastedContent(input: {
  isTauri: boolean;
  limit: number;
  domFiles: File[];
  plainText: string;
  readNativeClipboardFiles: (limit: number) => Promise<ClipboardFilesResult>;
}): Promise<ResolvedPasteAction> {
  if (!input.isTauri) {
    if (input.domFiles.length > 0) {
      return { kind: "dom_files", files: input.domFiles };
    }
    return { kind: "passthrough" };
  }

  let nativeResult: ClipboardFilesResult = { status: "none" };
  try {
    nativeResult = await input.readNativeClipboardFiles(Math.max(0, input.limit));
  } catch {
    nativeResult = { status: "none" };
  }

  if (nativeResult.status === "files" && nativeResult.files.length > 0) {
    return { kind: "native_files", files: nativeResult.files };
  }
  if (nativeResult.status === "error") {
    return { kind: "error", message: nativeResult.message };
  }
  if (input.domFiles.length > 0) {
    return { kind: "dom_files", files: input.domFiles };
  }
  if (input.plainText.length > 0) {
    return { kind: "text", text: input.plainText };
  }
  return { kind: "empty" };
}

export function insertPlainTextIntoEditable(
  el: HTMLTextAreaElement | HTMLInputElement | null,
  text: string,
  fallback: (nextText: string, nextCaret: number) => void,
): void {
  if (!text) return;
  if (!el || !el.isConnected || el.disabled || el.readOnly) {
    return;
  }
  const before = el.value;
  const start = el.selectionStart ?? before.length;
  const end = el.selectionEnd ?? start;
  const expectedText = `${before.slice(0, start)}${text}${before.slice(end)}`;
  const nextCaret = start + text.length;
  if (typeof document !== "undefined" && document.activeElement !== el) {
    el.focus({ preventScroll: true });
  }
  try {
    if (typeof document !== "undefined" && typeof document.execCommand === "function") {
      const ok = document.execCommand("insertText", false, text);
      if (ok && el.value === expectedText) {
        return;
      }
    }
  } catch {
    // Fall through to controlled update
  }
  fallback(expectedText, nextCaret);
}
