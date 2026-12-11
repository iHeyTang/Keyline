import type { ApprovalRequest, DecisionOption } from "../../packages/agent/protocol.ts";

export type DesktopPetBubbleTone = "ready" | "warn" | "error" | "info";

export type DesktopPetBubbleKind =
  | "approval"
  | "decision"
  | "task_done"
  | "task_failed"
  | "external"
  | "chat"
  | "test"
  | "general";

export interface DesktopPetNotificationPayload {
  id: string;
  title: string;
  subtitle?: string | null;
  body: string;
  tone: DesktopPetBubbleTone;
  kind: DesktopPetBubbleKind;
  approvalId?: string | null;
  target?: Record<string, unknown> | null;
  createdAt: number;
}

const DEFAULT_MAX_QUEUE_SIZE = 5;

export function isStickyPetBubble(kind: DesktopPetBubbleKind): boolean {
  return kind === "approval" || kind === "decision";
}

export function resolvePetBubbleAutoDismissMs(
  bubble: Pick<DesktopPetNotificationPayload, "kind">,
): number | null {
  switch (bubble.kind) {
    case "approval":
    case "decision":
      return null;
    case "external":
      return 9000;
    case "task_failed":
      return 8500;
    case "task_done":
      return 6800;
    case "chat":
      return 6200;
    case "test":
      return 5800;
    default:
      return 6500;
  }
}

export function resolvePetBubbleActionHint(
  bubble: Pick<DesktopPetNotificationPayload, "kind">,
): string {
  switch (bubble.kind) {
    case "task_done":
      return "查看交付 →";
    case "task_failed":
      return "查看原因 →";
    case "decision":
    case "approval":
      return "前往收件箱 →";
    case "external":
      return "查看消息 →";
    case "chat":
      return "查看回复 →";
    case "test":
      return "打开收件箱 →";
    default:
      return "点击查看 →";
  }
}

export function enqueuePetBubble(
  queue: readonly DesktopPetNotificationPayload[],
  incoming: DesktopPetNotificationPayload,
  maxSize = DEFAULT_MAX_QUEUE_SIZE,
): DesktopPetNotificationPayload[] {
  const withoutDup = queue.filter((item) => item.id !== incoming.id);
  const incomingSticky = isStickyPetBubble(incoming.kind);

  let next: DesktopPetNotificationPayload[];
  if (incomingSticky) {
    // Urgent approvals / decisions always surface immediately ahead of routine notices.
    next = [incoming, ...withoutDup];
  } else {
    const firstNonStickyIndex = withoutDup.findIndex((item) => !isStickyPetBubble(item.kind));
    if (firstNonStickyIndex === -1) {
      next = [...withoutDup, incoming];
    } else {
      next = [
        ...withoutDup.slice(0, firstNonStickyIndex),
        incoming,
        ...withoutDup.slice(firstNonStickyIndex),
      ];
    }
  }

  return next.slice(0, Math.max(1, maxSize));
}

export function dismissPetBubble(
  queue: readonly DesktopPetNotificationPayload[],
  id: string,
): DesktopPetNotificationPayload[] {
  return queue.filter((item) => item.id !== id);
}

export function pruneResolvedApprovalBubbles(
  queue: readonly DesktopPetNotificationPayload[],
  liveApprovalIds: ReadonlySet<string>,
  seenLiveApprovalIds: ReadonlySet<string>,
): DesktopPetNotificationPayload[] {
  let changed = false;
  const next = queue.filter((item) => {
    if (item.kind !== "approval" || !item.approvalId) return true;
    const wasHydrated = seenLiveApprovalIds.has(item.approvalId);
    const stillPending = liveApprovalIds.has(item.approvalId);
    if (wasHydrated && !stillPending) {
      changed = true;
      return false;
    }
    return true;
  });
  return changed ? next : [...queue];
}

export function resolvePetBubbleWindowSize(params: {
  queueLength: number;
  hasInlineActions: boolean;
  fanned: boolean;
}): { width: number; height: number } {
  const count = Math.max(0, params.queueLength);
  if (params.fanned && count > 1) {
    if (count === 2) {
      return { width: 356, height: params.hasInlineActions ? 436 : 404 };
    }
    return { width: 356, height: 488 };
  }
  if (count > 1) {
    const stackLift = count >= 3 ? 22 : 12;
    return params.hasInlineActions
      ? { width: 356, height: 312 + stackLift }
      : { width: 344, height: 274 + stackLift };
  }
  return params.hasInlineActions
    ? { width: 356, height: 312 }
    : { width: 344, height: 274 };
}

export function resolveApprovalDisplayOptions(approval: ApprovalRequest): DecisionOption[] {
  const rawOpts: DecisionOption[] = Array.isArray(approval.options) && approval.options.length > 0
    ? approval.options
    : [];
  const isConnectorExternalSend = approval.actionKind === "external_send"
    && typeof approval.detail?.endpointId === "string"
    && Boolean(approval.detail.endpointId.trim())
    && typeof approval.detail?.externalChatId === "string"
    && Boolean(approval.detail.externalChatId.trim());
  const enrichedOpts: DecisionOption[] = isConnectorExternalSend
    && rawOpts.length > 0
    && !rawOpts.some((opt) => opt.id === "approve_and_auto_send")
    ? [
        ...rawOpts.filter((opt) => opt.tone !== "destructive" && opt.id !== "reject" && opt.id !== "decline"),
        { id: "approve_and_auto_send", label: "批准并以后自动发送", tone: "default" },
        ...rawOpts.filter((opt) => opt.tone === "destructive" || opt.id === "reject" || opt.id === "decline"),
      ]
    : rawOpts;
  return enrichedOpts.slice(0, 3);
}
