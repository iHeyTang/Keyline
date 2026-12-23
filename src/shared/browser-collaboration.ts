import type { BrowserReference } from "../../packages/agent/browser/references.ts";
import type { BrowserTabSnapshot } from "../../packages/agent/protocol.ts";
import type { BrowserTabRevealPayload } from "../../packages/agent/browser/types.ts";
import { browserTabMatchesScope, type BrowserConversationScope } from "./browser-library.ts";

export function browserScopeId(scope: BrowserConversationScope): string {
  return scope.kind === "matter" ? "task:" + scope.taskId : "channel:" + scope.channelId;
}

export function isScopedConversation(scope: BrowserConversationScope): boolean {
  return scope.kind === "matter"
    ? Boolean(scope.taskId && scope.taskId.trim())
    : Boolean(scope.channelId && scope.channelId.trim());
}

export function isConversationTab(tab: Pick<BrowserTabSnapshot, "owner">, scope: BrowserConversationScope) {
  return browserTabMatchesScope(tab, scope) && (scope.kind === "matter"
    || !scope.agentId || !tab.owner.agentId || tab.owner.agentId === scope.agentId);
}

export interface AutoOpenAgentTabOptions {
  dismissed: boolean;
  currentTab?: Pick<BrowserTabSnapshot, "tabId" | "controlState"> | null;
  sidebarShowingOtherPanel?: boolean;
  previousAgentTabUrls: ReadonlyMap<string, string> | null;
}

function agentTabPriority(tab: BrowserTabSnapshot): number {
  if (tab.controlState === "awaiting_human") return 3;
  if (tab.controlState === "agent") return 2;
  return 1;
}

function agentTabRecency(tab: BrowserTabSnapshot): number {
  return tab.lastAgentActivityAt ?? tab.updatedAt ?? tab.createdAt ?? 0;
}

function pickBestAgentTab(tabs: readonly BrowserTabSnapshot[]): BrowserTabSnapshot | null {
  let best: BrowserTabSnapshot | null = null;
  for (const tab of tabs) {
    if (!best) {
      best = tab;
      continue;
    }
    const prioDiff = agentTabPriority(tab) - agentTabPriority(best);
    if (prioDiff > 0 || (prioDiff === 0 && agentTabRecency(tab) > agentTabRecency(best))) {
      best = tab;
    }
  }
  return best;
}

export function collectScopedAgentTabUrls(
  scope: BrowserConversationScope,
  tabs: readonly BrowserTabSnapshot[],
): Map<string, string> {
  const result = new Map<string, string>();
  if (!isScopedConversation(scope)) return result;
  for (const tab of tabs) {
    if (tab.owner.kind === "agent" && isConversationTab(tab, scope) && /^https?:\/\//i.test(tab.url)) {
      result.set(tab.tabId, tab.url);
    }
  }
  return result;
}

/**
 * Selects an agent-visited webpage to open automatically in the conversation
 * sidebar:
 * - On initial entry into a conversation (`previousAgentTabUrls === null`),
 *   opens the latest agent-visited page unless the sidebar is already showing
 *   another intentional panel (such as a deep-linked document or wiki).
 * - On live updates, opens newly created or freshly navigated agent tabs.
 * - Never overrides a manual dismissal or active human takeover on another tab.
 */
export function selectAutoOpenAgentBrowserTab(
  scope: BrowserConversationScope,
  tabs: readonly BrowserTabSnapshot[],
  options: AutoOpenAgentTabOptions,
): BrowserTabSnapshot | null {
  if (!isScopedConversation(scope) || options.dismissed) return null;
  const agentTabs = tabs.filter(
    (tab) => tab.owner.kind === "agent" && isConversationTab(tab, scope) && /^https?:\/\//i.test(tab.url),
  );
  if (agentTabs.length === 0) return null;

  const current = options.currentTab ?? null;
  const humanBusyTabId = current && (current.controlState === "human" || current.controlState === "awaiting_human")
    ? current.tabId
    : null;

  if (options.previousAgentTabUrls === null) {
    if (options.sidebarShowingOtherPanel) return null;
    const best = pickBestAgentTab(agentTabs);
    if (!best) return null;
    if (humanBusyTabId && best.tabId !== humanBusyTabId) return null;
    if (current?.tabId === best.tabId) return null;
    return best;
  }

  const prev = options.previousAgentTabUrls;
  const fresh = agentTabs.filter((tab) => (
    !prev.has(tab.tabId)
    || ((tab.controlState === "agent" || tab.controlState === "awaiting_human") && prev.get(tab.tabId) !== tab.url)
  ));
  if (fresh.length === 0) return null;
  const best = pickBestAgentTab(fresh);
  if (!best) return null;
  if (humanBusyTabId && best.tabId !== humanBusyTabId) return null;
  if (current?.tabId === best.tabId) return null;
  return best;
}

export function canPresentBrowser(
  scope: BrowserConversationScope,
  request: BrowserTabRevealPayload,
  dismissed: boolean,
  current?: BrowserTabSnapshot,
) {
  if (!request.tabId || dismissed || (current && current.tabId !== request.tabId &&
    (current.controlState === "human" || current.controlState === "awaiting_human"))) return false;
  const task = request.rootTaskId || request.taskId;
  return scope.kind === "matter"
    ? Boolean(task && task === scope.taskId)
    : !task && Boolean(scope.channelId && scope.channelId === request.channelId
      && (!scope.agentId || request.agentId === scope.agentId));
}

export type BrowserQuote = { scopeId: string } & (
  | { reference: BrowserReference; snippet?: never; image?: never }
  | { snippet: string; image: File; reference?: never }
);

// Only the composer for this conversation may consume a quote. The native view can
// outlive its conversation while a capture is in flight.
export function quoteBrowserView(quote: BrowserQuote): boolean {
  return !window.dispatchEvent(new CustomEvent<BrowserQuote>("keyline:quote-browser-context", {
    cancelable: true, detail: quote,
  }));
}

export type CapturePoint = { x: number; y: number };

export function capturePoint(x: number, y: number, rect: Pick<DOMRect, "width" | "height" | "left" | "top">): CapturePoint {
  const clamp = (v: number) => Math.max(0, Math.min(v, 1));
  return { x: clamp((x - rect.left) / Math.max(rect.width, 1)), y: clamp((y - rect.top) / Math.max(rect.height, 1)) };
}

export function cropBounds(from: CapturePoint, to: CapturePoint, width: number, height: number) {
  const x = Math.floor(Math.min(from.x, to.x) * width);
  const y = Math.floor(Math.min(from.y, to.y) * height);
  return { x, y, width: Math.ceil(Math.max(from.x, to.x) * width) - x, height: Math.ceil(Math.max(from.y, to.y) * height) - y };
}
