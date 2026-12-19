import type { LinkBrowser } from "../shared/browser-link-preferences.ts";
import type { BrowserTabSnapshot } from "../../packages/agent/protocol.ts";
import { isConversationTab } from "../shared/browser-collaboration.ts";
import type { BrowserConversationScope } from "../shared/browser-library.ts";
import { agentExternalUrl, agentInternalLink } from "./agent-links.ts";

export type LinkOpenAction = LinkBrowser | "new-tab";

export function opensSeparateTab(event: Pick<MouseEvent, "button" | "metaKey" | "ctrlKey">) {
  return event.button === 1 || (event.button === 0 && (event.metaKey || event.ctrlKey));
}

export function conversationLinkAction(page: ConversationPage, action: LinkOpenAction) {
  if (action === "system") return { kind: "system" as const };
  if (action !== "new-tab" && page.tabId) return { kind: "activate" as const, tabId: page.tabId };
  return { kind: "create" as const, preview: action !== "new-tab" };
}

export interface ConversationPage {
  url: URL;
  tabId?: string;
}

// A tab reference must resolve inside this conversation. For an ordinary URL,
// don't accidentally revive an incognito tab or another signed-in profile.
export function resolveConversationPage(
  href: string,
  scope: BrowserConversationScope,
  tabs: readonly BrowserTabSnapshot[],
): ConversationPage | undefined {
  const internal = agentInternalLink(href);
  if (internal && internal.kind !== "browser") return;
  const tabId = internal?.tabId;
  const referenced = tabId ? tabs.find((tab) => tab.tabId === tabId && isConversationTab(tab, scope)) : undefined;
  const raw = tabId ? referenced?.url : internal?.url ?? href;
  if (!raw || /[\u0000-\u001f\u007f]/u.test(raw)) return;
  const url = agentExternalUrl(raw);
  if (!url || url.href.length > 8192) return;
  const existing = referenced ?? tabs.find((tab) => (!tab.profileId || tab.profileId === "default")
    && tab.url === url.href && isConversationTab(tab, scope));
  return { url, tabId: existing?.tabId };
}

// WKWebView is a native sibling above the workspace. Keep the menu on the
// conversation side instead of detaching the page whenever a link is clicked.
export function linkMenuPosition(
  point: { x: number; y: number }, menu: { width: number; height: number },
  screen: { width: number; height: number },
  page?: Pick<DOMRect, "left" | "top" | "bottom">,
) {
  const gap = 6;
  const top = Math.max(gap, Math.min(point.y, screen.height - menu.height - gap));
  const right = page && top < page.bottom && top + menu.height > page.top && page.left > 0
    ? Math.min(screen.width, page.left) : screen.width;
  const left = point.x + menu.width + gap <= right ? point.x : point.x - menu.width;
  return { left: Math.max(gap, Math.min(left, right - menu.width - gap)), top };
}
