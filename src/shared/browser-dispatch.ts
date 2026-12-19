import type { BrowserPickedElement } from "../../packages/agent/browser/types.ts";
import type { BrowserTabSnapshot } from "../../packages/agent/protocol.ts";
import { tr } from "./i18n.ts";

export type BrowserAction = "annotate" | "capture" | "quote" | "image" | "watch" | "bookmark" | "disable";
export interface BrowserDispatchTarget {
  kind: "page" | "image" | "canvas" | "surface";
  canAnnotate: boolean;
  bookmarked: boolean;
}
export interface BrowserDispatchEvent {
  tabId: string;
  url: string;
  action: BrowserAction;
  selection?: string;
  element?: Pick<BrowserPickedElement, "tagName" | "cssSelector" | "textPreview" | "rect">;
  image?: { left: number; top: number; right: number; bottom: number };
}

export function browserActions(target: BrowserDispatchTarget, selected: boolean, t: typeof tr = tr) {
  const rows: { action: BrowserAction; title: string; dividerBefore?: boolean }[] = [];
  const add = (action: BrowserAction, title: string, dividerBefore = false) => rows.push({ action, title, dividerBefore });
  if (selected) add("quote", t("引用选中文字", "Quote selected text"));
  if (target.kind === "image") add("image", t("引用这张图片", "Quote visible image"));
  if (target.canAnnotate) add("annotate", t("批注这个元素", "Annotate this element"));
  add("capture", t("框选截图", "Capture region"));
  if (!selected) add("quote", t("引用当前网页", "Quote this page"));
  add("watch", t("每日监控此页", "Monitor daily"), true);
  add("bookmark", target.bookmarked ? t("取消收藏此页", "Remove bookmark") : t("收藏此页", "Bookmark this page"));
  add("disable", t("此网站停用右键闪派", "Disable Quick Dispatch on this site"), true);
  return rows;
}

export function matchesDispatch(tab: Pick<BrowserTabSnapshot, "tabId" | "url"> | undefined, event: BrowserDispatchEvent) {
  if (!tab || tab.tabId !== event.tabId) return false;
  try {
    return new URL(tab.url).href === new URL(event.url).href;
  } catch { return false; }
}

export function dispatchImageArea(rect: BrowserDispatchEvent["image"]) {
  if (!rect) return;
  const { left, top, right, bottom } = rect;
  if (![left, top, right, bottom].every((v) => Number.isFinite(v) && v >= 0 && v <= 1)
      || right <= left || bottom <= top) return;
  return { start: { x: left, y: top }, end: { x: right, y: bottom } };
}
