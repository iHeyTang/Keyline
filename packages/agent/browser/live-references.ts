import { randomUUID } from "node:crypto";
import type { BrowserActionContext } from "./browser-manager.ts";
import { type BrowserReference, MAX_BROWSER_SELECTION, parseBrowserReference, referenceLabel } from "./references.ts";
import { assertSafeHttpUrl, type BrowserPageSnapshot, type BrowserSnapshotOptions, type EmbeddedBrowserDriver } from "./types.ts";

type Tab = { tabId: string; url: string; title: string };
type Entry = {
  ref: BrowserReference;
  tab: Tab;
  scope: string;
  url: string;
  selector?: string;
  selection?: string;
};

function expired(): never {
  throw new Error("内置浏览器引用已失效或不属于本次对话，请用户重新引用。");
}

// A mention can read exactly one target. Never use one as a regular tab ID,
// grant control of a user tab, or change the agent's active tab.
export class LiveBrowserReferences {
  private entries = new Map<string, Entry>();

  create(tab: Tab | undefined, args: Record<string, unknown>): BrowserReference {
    const scope = String(args.scopeId ?? "");
    if (!tab || tab.url !== args.url || !/^(?:new|(?:task|channel):.{1,200})$/.test(scope)) expired();
    const host = new URL(assertSafeHttpUrl(tab.url)).host;
    const selection = typeof args.selection === "string" ? args.selection.trim().slice(0, MAX_BROWSER_SELECTION) : "";
    const selector = typeof args.selector === "string" ? args.selector : "";
    if (args.selector !== undefined && (!selector || selector.length > 2048)) expired();
    if (args.selection !== undefined && (!selection || selector)) expired();
    const source = selector ? "element" : selection ? "selection" : "page";
    const pageTitle = /^https?:\/\//i.test(tab.title.trim()) ? host : tab.title;
    const label = referenceLabel(selector ? String(args.elementLabel || "") : selection || pageTitle) || referenceLabel(host);
    for (const entry of this.entries.values()) {
      if (entry.tab === tab && entry.url === tab.url && entry.scope === scope
        && entry.selector === selector && entry.selection === selection && entry.ref.label === label) return entry.ref;
    }
    const ref: BrowserReference = { id: "bref_" + randomUUID(), kind: "browser", source, host, label };
    this.entries.set(ref.id, { ref, tab, scope, url: tab.url, selector, selection });
    if (this.entries.size > 256) this.entries.delete(this.entries.keys().next().value!);
    return ref;
  }

  bindNewTask(text: string, taskId: string) {
    if (!text.includes("bref_")) return;
    for (const line of text.split("\n")) {
      const ref = parseBrowserReference(line);
      const entry = ref && this.entries.get(ref.id);
      if (entry?.scope === "new") entry.scope = "task:" + taskId;
    }
  }

  forget(tabId: string) {
    for (const [id, entry] of this.entries) if (entry.tab.tabId === tabId) this.entries.delete(id);
  }

  private resolve(id: string, ctx?: BrowserActionContext) {
    const entry = this.entries.get(id);
    const taskId = ctx?.rootTaskId || ctx?.taskId;
    const scope = taskId ? "task:" + taskId : ctx?.channelId ? "channel:" + ctx.channelId : "";
    if (!entry || entry.scope !== scope || entry.url !== entry.tab.url) expired();
    return entry;
  }

  async snapshot(driver: EmbeddedBrowserDriver, id: string, ctx?: BrowserActionContext, opts: BrowserSnapshotOptions = {}) {
    const entry = this.resolve(id, ctx);
    const { tab, url, selection, selector } = entry;
    // A selection grants access to the quoted text, not the private page
    // title, document path or query parameters of the surrounding tab.
    if ((selection || selector) && opts.selector) throw new Error("不可更改已引用的选文或元素范围。");
    if (selection) {
      if (opts.mode && !["overview", "text"].includes(opts.mode)) throw new Error("选文引用仅支持读取选中文字。");
      const offset = opts.offset ?? 0;
      let end = offset + (opts.maxTextChars ?? MAX_BROWSER_SELECTION);
      if (end < selection.length && /[\uDC00-\uDFFF]/.test(selection[end])) end += end - offset > 1 ? -1 : 1;
      return {
        tabId: id, url: new URL(url).origin, title: entry.ref.host, textExcerpt: selection.slice(offset, end), elements: [],
        ...(end < selection.length ? { nextOffset: end } : {}),
      };
    }
    if (!driver.readReference) expired();
    const result: BrowserPageSnapshot = await driver.readReference(tab.tabId, selector, opts.maxElements, opts);
    if (this.resolve(id, ctx) !== entry || result.url !== url) expired();
    if (result.error) throw new Error(result.error);
    if (selector && !result.target) expired();
    return { ...result, tabId: id };
  }

  async screenshot(driver: EmbeddedBrowserDriver, id: string, ctx?: BrowserActionContext) {
    const entry = this.resolve(id, ctx);
    if (entry.ref.source !== "page") throw new Error("请使用 browser_snapshot 读取选文或元素引用。");
    const check = async () => {
      if ((await driver.readLocation?.(entry.tab.tabId))?.url !== entry.url || this.resolve(id, ctx) !== entry) expired();
    };
    await check();
    const shot = await driver.screenshot(entry.tab.tabId);
    await check();
    return { ...shot, tabId: id };
  }
}
