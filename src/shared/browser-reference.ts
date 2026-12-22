import { invoke } from "@tauri-apps/api/core";
import type { BrowserTabSnapshot } from "../../packages/agent/protocol";
import { isBrowserReference } from "../../packages/agent/browser/references";
import type { BrowserDispatchEvent } from "./browser-dispatch";
import { tr } from "./i18n";

export async function createBrowserReference(
  tab: Pick<BrowserTabSnapshot, "tabId" | "url">,
  scopeId: string,
  target?: Pick<BrowserDispatchEvent, "element" | "selection"> & { preferSelection?: boolean; ambient?: boolean },
) {
  const element = target?.element;
  const selection = target?.selection;
  const ref = await invoke("agent_workspace_rpc", {
    method: "browser_reference_create",
    args: {
      scopeId, tabId: tab.tabId, url: tab.url,
      ...(target?.ambient ? { ambient: true } : {}),
      ...(target?.preferSelection ? { preferSelection: true } : {}),
      ...(selection ? { selection } : {}),
      ...(element ? {
        selector: element.cssSelector,
        elementLabel: element.textPreview || (element.tagName === "img" ? tr("图片", "Image")
          : element.tagName) + " · " + Math.round(element.rect.width) + "×" + Math.round(element.rect.height),
      } : {}),
    },
  });
  if (!isBrowserReference(ref)) throw new Error(tr("网页已变更，请重新引用。", "Page changed. Please reference it again."));
  return ref;
}
