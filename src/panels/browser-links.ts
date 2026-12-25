import type { LinkBrowser } from "../shared/browser-link-preferences.ts";
import type { BrowserClosedTabSnapshot, BrowserTabSnapshot } from "../../packages/agent/protocol.ts";
import { isConversationTab } from "../shared/browser-collaboration.ts";
import type { BrowserConversationScope } from "../shared/browser-library.ts";
import { agentExternalUrl, agentInternalLink } from "./agent-links.ts";

export type LinkOpenAction = LinkBrowser | "new-tab";

export const BROWSER_LINK_HREF_ATTR = "data-browser-link-href";

export const BROWSER_LINK_SELECTOR = [
  "a.agent-markdown-link",
  "a.pp-user-md-link",
  "a[href^='keyline://browser/']",
  `[${BROWSER_LINK_HREF_ATTR}]`,
].join(", ");

interface BrowserLinkElementLike {
  closest?(selector: string): BrowserLinkElementLike | null;
  matches?(selector: string): boolean;
  getAttribute?(name: string): string | null;
  parentElement?: BrowserLinkElementLike | null;
}

export function browserLinkHref(href: string | null | undefined): string | undefined {
  if (typeof href !== "string" || /[\u0000-\u001f\u007f]/u.test(href)) return undefined;
  const trimmed = href.trim();
  if (!trimmed || trimmed.length > 8192) return undefined;
  const internal = agentInternalLink(trimmed);
  if (internal) return internal.kind === "browser" ? trimmed : undefined;
  return agentExternalUrl(trimmed) ? trimmed : undefined;
}

export function browserLinkDisplayUrl(
  href: string | null | undefined,
  resolvedUrl?: string | null,
): string | undefined {
  if (typeof resolvedUrl === "string" && !/[\u0000-\u001f\u007f]/u.test(resolvedUrl)) {
    const parsedResolved = agentExternalUrl(resolvedUrl.trim());
    if (parsedResolved && parsedResolved.href.length <= 8192) return parsedResolved.href;
  }
  if (typeof href !== "string" || /[\u0000-\u001f\u007f]/u.test(href)) return undefined;
  const trimmed = href.trim();
  if (!trimmed || trimmed.length > 8192) return undefined;
  const internal = agentInternalLink(trimmed);
  if (internal?.kind === "browser") {
    return internal.url;
  }
  return agentExternalUrl(trimmed)?.href;
}

export function isBrowserTabRefHref(href: string | null | undefined): boolean {
  if (typeof href !== "string") return false;
  const internal = agentInternalLink(href);
  return Boolean(internal?.kind === "browser" && internal.tabId);
}

export function browserLinkHrefFromTarget(target: unknown): string | undefined {
  if (!target || typeof target !== "object") return undefined;
  const candidate = target as BrowserLinkElementLike;
  const element = typeof candidate.closest === "function" ? candidate : candidate.parentElement ?? null;
  if (!element || typeof element.closest !== "function") return undefined;
  const link = element.closest(BROWSER_LINK_SELECTOR);
  if (!link || typeof link.getAttribute !== "function") return undefined;
  if (typeof link.matches === "function" && link.matches(":disabled, [aria-disabled='true']")) return undefined;
  const href = (link.getAttribute(BROWSER_LINK_HREF_ATTR) ?? link.getAttribute("href") ?? "").trim();
  return href || undefined;
}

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
  profileId?: string;
  reopenTabId?: string;
}

function isPrivateTabProfile(profileId?: string): boolean {
  const clean = profileId?.trim().toLowerCase();
  return clean === "incognito" || clean === "ephemeral";
}

// A tab reference must resolve inside this conversation. Closed non-private
// tabs from the same conversation can still resolve so clicking reopens them.
// For an ordinary URL, don't accidentally revive an incognito tab or another signed-in profile.
export function resolveConversationPage(
  href: string,
  scope: BrowserConversationScope,
  tabs: readonly BrowserTabSnapshot[],
  closedTabs?: readonly BrowserClosedTabSnapshot[],
): ConversationPage | undefined {
  const internal = agentInternalLink(href);
  if (internal && internal.kind !== "browser") return;
  const tabId = internal?.tabId;
  const referenced = tabId ? tabs.find((tab) => tab.tabId === tabId && isConversationTab(tab, scope)) : undefined;
  const closedReferenced = tabId && !referenced
    ? closedTabs?.find((tab) => tab.tabId === tabId && isConversationTab(tab, scope) && !isPrivateTabProfile(tab.profileId))
    : undefined;
  const raw = tabId ? (referenced?.url ?? closedReferenced?.url) : internal?.url ?? href;
  if (!raw || /[\u0000-\u001f\u007f]/u.test(raw)) return;
  const url = agentExternalUrl(raw);
  if (!url || url.href.length > 8192) return;
  const targetProfile = referenced?.profileId ?? closedReferenced?.profileId;
  const hasIsolatedProfile = Boolean(targetProfile && targetProfile !== "default");
  const existing = referenced ?? tabs.find((tab) => (
    hasIsolatedProfile
      ? tab.profileId === targetProfile
      : (!tab.profileId || tab.profileId === "default")
  ) && tab.url === url.href && isConversationTab(tab, scope));
  return {
    url,
    tabId: existing?.tabId,
    ...(hasIsolatedProfile ? { profileId: targetProfile } : {}),
    ...(closedReferenced && !existing ? { reopenTabId: closedReferenced.tabId } : {}),
  };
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
