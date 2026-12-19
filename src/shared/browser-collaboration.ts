import type { BrowserReference } from "../../packages/agent/browser/references.ts";
import type { BrowserTabSnapshot } from "../../packages/agent/protocol.ts";
import type { BrowserTabRevealPayload } from "../../packages/agent/browser/types.ts";
import { browserTabMatchesScope, type BrowserConversationScope } from "./browser-library.ts";

export function browserScopeId(scope: BrowserConversationScope): string {
  return scope.kind === "matter" ? "task:" + scope.taskId : "channel:" + scope.channelId;
}

export function isConversationTab(tab: Pick<BrowserTabSnapshot, "owner">, scope: BrowserConversationScope) {
  return browserTabMatchesScope(tab, scope) && (scope.kind === "matter"
    || !scope.agentId || !tab.owner.agentId || tab.owner.agentId === scope.agentId);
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
