import { invoke, isTauri } from "@tauri-apps/api/core";
import { tr } from "./i18n.ts";

export async function copyTextToClipboard(text: string): Promise<void> {
  if (isTauri()) {
    try {
      await invoke("copy_text", { text });
      return;
    } catch {
      // Fall back to Web Clipboard API below
    }
  }
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }
  throw new Error(tr("当前环境无法写入剪贴板。", "Clipboard write is not available in this environment."));
}
