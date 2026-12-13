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
      return "前往任务处理 →";
    case "external":
      return "查看消息 →";
    case "chat":
      return "查看回复 →";
    case "test":
      return "打开任务 →";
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

export const DESKTOP_PET_MIN_SIZE = 64;
export const DESKTOP_PET_DEFAULT_SIZE = 92;
export const DESKTOP_PET_MAX_SIZE = 156;
export const DESKTOP_PET_SIZE_STEP = 4;

export const DESKTOP_PET_SIZE_PRESETS = [
  { id: "sm", label: "小", size: 72 },
  { id: "md", label: "中", size: 92 },
  { id: "lg", label: "大", size: 118 },
  { id: "xl", label: "超大", size: 144 },
] as const;

export function clampDesktopPetSize(size?: number | null): number {
  if (typeof size !== "number" || !Number.isFinite(size) || size <= 0) {
    return DESKTOP_PET_DEFAULT_SIZE;
  }
  return Math.round(Math.min(DESKTOP_PET_MAX_SIZE, Math.max(DESKTOP_PET_MIN_SIZE, size)));
}

export function resolveDesktopPetCompactSize(petSize?: number | null): {
  width: number;
  height: number;
  anchorWidth: number;
  petSize: number;
} {
  const clamped = clampDesktopPetSize(petSize);
  const anchorWidth = Math.max(100, clamped + 8);
  return {
    width: anchorWidth + 32,
    height: clamped + 50,
    anchorWidth,
    petSize: clamped,
  };
}

export function resolvePetExpandedWindowSize(petSize?: number | null): {
  width: number;
  height: number;
} {
  const compact = resolveDesktopPetCompactSize(petSize);
  const extraPetH = compact.height - 142;
  return {
    width: Math.max(396, compact.width + 16),
    height: Math.min(600, Math.max(420, 488 + extraPetH)),
  };
}

export function resolvePetBubbleWindowSize(params: {
  queueLength: number;
  hasInlineActions: boolean;
  fanned: boolean;
  petSize?: number | null;
}): { width: number; height: number } {
  const compact = resolveDesktopPetCompactSize(params.petSize);
  const extraPetH = compact.height - 142;
  const count = Math.max(0, params.queueLength);
  let baseWidth: number;
  let baseHeight: number;
  if (params.fanned && count > 1) {
    baseWidth = 356;
    baseHeight = count === 2 ? (params.hasInlineActions ? 436 : 404) : 488;
  } else if (count > 1) {
    const stackLift = count >= 3 ? 22 : 12;
    baseWidth = params.hasInlineActions ? 356 : 344;
    baseHeight = (params.hasInlineActions ? 312 : 274) + stackLift;
  } else {
    baseWidth = params.hasInlineActions ? 356 : 344;
    baseHeight = params.hasInlineActions ? 312 : 274;
  }
  return {
    width: Math.max(baseWidth, compact.width + 16),
    height: Math.min(600, Math.max(220, baseHeight + extraPetH)),
  };
}

export function resolveApprovalDisplayOptions(approval: ApprovalRequest): DecisionOption[] {
  // Blind secret input requires typing into Keyline's desktop password form;
  // never expose a 1-click approve button on the floating pet bubble.
  if (approval.actionKind === "secret_input") {
    return [];
  }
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
