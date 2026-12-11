import {
  boundText,
  type ApprovalActionKind,
  type ApprovalDecisionResult,
  type DecisionOption,
  type ExecutionSafetyMode,
} from "./protocol.ts";

export interface RuntimePermissionRequest {
  actionKind: ApprovalActionKind;
  title: string;
  summary?: string;
  options?: DecisionOption[];
  detail: Record<string, unknown>;
}

export type RuntimePermissionCallback = (
  request: RuntimePermissionRequest,
) => Promise<"approved" | "rejected" | ApprovalDecisionResult>;

export function normalizePermissionDecision(
  raw: "approved" | "rejected" | ApprovalDecisionResult | undefined,
): ApprovalDecisionResult {
  if (!raw) return { status: "approved", chosenOptionId: "accept" };
  if (typeof raw === "string") {
    return {
      status: raw,
      chosenOptionId: raw === "approved" ? "accept" : "decline",
    };
  }
  return {
    status: raw.status === "approved" ? "approved" : "rejected",
    ...(raw.chosenOptionId ? { chosenOptionId: raw.chosenOptionId } : {}),
    ...(raw.note ? { note: raw.note } : {}),
  };
}

export function isSessionApprovalChoice(decision: ApprovalDecisionResult): boolean {
  if (decision.status !== "approved") return false;
  return (
    decision.chosenOptionId === "accept_session"
    || decision.chosenOptionId === "allow_always"
    || decision.chosenOptionId === "acceptForSession"
  );
}

export function buildRuntimePermissionOptions(opts?: {
  allowSession?: boolean;
  approveLabel?: string;
  sessionLabel?: string;
  rejectLabel?: string;
}): DecisionOption[] {
  const allowSession = opts?.allowSession !== false;
  return [
    {
      id: "accept",
      label: opts?.approveLabel ?? "允许本次",
      description: "仅放行这一次操作，后续遇到类似高危动作仍会弹窗确认",
      tone: "primary",
    },
    ...(allowSession
      ? [{
          id: "accept_session",
          label: opts?.sessionLabel ?? "本会话同类放行",
          description: "在当前会话内自动放行同类操作，不再重复弹窗",
          tone: "default" as const,
        }]
      : []),
    {
      id: "decline",
      label: opts?.rejectLabel ?? "拒绝",
      description: "拒绝本次操作，伙伴会收到拒绝反馈并调整后续步骤",
      tone: "destructive",
    },
  ];
}

export function isHighRiskDestructiveCommand(haystack: string): boolean {
  return (
    /\brm\s+-[a-z]*[rf][a-z]*\b/.test(haystack)
    || /\b(sudo|su\s+-|mkfs|fdisk|diskutil\s+erase|dd\s+if=|shutdown|reboot|halt|poweroff|killall|launchctl\s+(?:unload|remove|bootout))\b/.test(haystack)
    || /\b(chmod\s+-r|chown\s+-r)\b/.test(haystack)
    || /\bgit\s+(?:push\s+(?:--force|-f)|reset\s+--hard|clean\s+-[a-z]*f)\b/.test(haystack)
    || /\b(drop\s+(?:table|database)|truncate\s+table)\b/.test(haystack)
    || /\b(?:curl|wget)\b[^\n|]*\|\s*(?:ba|z)?sh\b/.test(haystack)
    || /(?:^|[\s"'=])(?:\/etc\/|\/system\/|\/library\/launch|\/usr\/local\/bin\/|~\/\.ssh\/)/.test(haystack)
  );
}

export function classifyRuntimePermissionAction(
  title: string,
  kindRaw = "",
  rawInput?: unknown,
  safetyMode: ExecutionSafetyMode = "workspace_write",
): { decision: "allow" | "reject" | "ask"; actionKind: ApprovalActionKind } {
  const kind = kindRaw.toLowerCase();
  const titleLower = title.toLowerCase();
  const inputText = typeof rawInput === "string"
    ? rawInput
    : (rawInput !== undefined ? JSON.stringify(rawInput) : "");
  const haystack = `${titleLower} ${kind} ${inputText}`.toLowerCase();

  // Selecting reply delivery mode for the current external turn has no immediate external side effect
  // (actual outbound delivery is still governed by ConnectorManager outboundPolicy).
  if (titleLower.includes("external_group_set_reply_mode")) {
    return { decision: "allow", actionKind: "external_send" };
  }

  const isExternalSend = /\b(send_message|send_email|post_tweet|webhook|feishu|dingtalk|slack|mail|email|publish)\b/.test(haystack);
  const isExtensionWrite = /\b(extension|plugin|hosts|install_package|settings_write|config_write)\b/.test(haystack);
  const isCrossChannel = /\b(cross_channel|channel_history|other_channel)\b/.test(haystack);
  const isReadOnlyOp = /^(read|search|list|fetch|glob|grep|inspect|think|websearch|webfetch)/.test(kind)
    || /\b(read_file|view_file|list_dir|grep|glob|search|read|webfetch|websearch)\b/.test(haystack)
      && !/\b(write|edit|delete|remove|rm\s|bash|shell|exec|run_command|terminal|sudo|chmod|chown|mv\s)\b/.test(haystack);
  const isEditOp = /^(edit|write|create|multiedit|notebookedit|file_change|apply_patch)/.test(kind)
    || /\b(edit_file|write_file|create_file|patch|replace)\b/.test(haystack)
      && !/\b(bash|shell|exec|terminal|rm\s+-rf|sudo|delete|drop|truncate)\b/.test(haystack);

  const actionKind: ApprovalActionKind = isExternalSend
    ? "external_send"
    : isExtensionWrite
      ? "extension_write"
      : isCrossChannel
        ? "cross_channel_history"
        : isEditOp
          ? "outside_cwd_write"
          : "destructive_command";

  if (isExternalSend) return { decision: "ask", actionKind: "external_send" };
  if (isReadOnlyOp) return { decision: "allow", actionKind };
  if (safetyMode === "readonly") return { decision: "reject", actionKind };
  if (safetyMode === "full_auto") return { decision: "allow", actionKind };
  if (safetyMode === "auto_approve") {
    if (isExtensionWrite || isCrossChannel || isHighRiskDestructiveCommand(haystack)) {
      return { decision: "ask", actionKind };
    }
    return { decision: "allow", actionKind };
  }
  if (safetyMode === "workspace_write" && isEditOp && !isExtensionWrite) {
    return { decision: "allow", actionKind };
  }
  return { decision: "ask", actionKind };
}

export function summarizeToolInputPreview(input: unknown, maxChars = 600): string | undefined {
  if (input == null) return undefined;
  if (typeof input === "string") {
    const trimmed = input.trim();
    return trimmed ? boundText(trimmed, maxChars) : undefined;
  }
  if (typeof input === "object") {
    try {
      const text = JSON.stringify(input, null, 2);
      return text && text !== "{}" ? boundText(text, maxChars) : undefined;
    } catch {
      return undefined;
    }
  }
  return boundText(String(input), maxChars);
}

/**
 * Pauseable timeout helper: pauses the countdown while waiting on human approval popups
 * so a turn never times out simply because the user took a moment to review an approval dialog.
 */
export class PauseableTimeout {
  private remainingMs: number;
  private startedAt: number | null = null;
  private timer: NodeJS.Timeout | undefined;
  private pauseCount = 0;
  private fired = false;
  private disposed = false;
  private readonly onTimeout: () => void;

  constructor(timeoutMs: number, onTimeout: () => void) {
    this.remainingMs = Math.max(5_000, timeoutMs);
    this.onTimeout = onTimeout;
    this.arm();
  }

  private arm() {
    if (this.disposed || this.fired || this.pauseCount > 0) return;
    this.startedAt = Date.now();
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.startedAt = null;
      if (this.disposed || this.pauseCount > 0) return;
      this.fired = true;
      this.onTimeout();
    }, Math.max(1_000, this.remainingMs));
    this.timer.unref?.();
  }

  pause() {
    if (this.disposed || this.fired) return;
    this.pauseCount += 1;
    if (this.pauseCount === 1 && this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
      if (this.startedAt !== null) {
        this.remainingMs = Math.max(5_000, this.remainingMs - (Date.now() - this.startedAt));
        this.startedAt = null;
      }
    }
  }

  resume() {
    if (this.disposed || this.fired || this.pauseCount <= 0) return;
    this.pauseCount -= 1;
    if (this.pauseCount === 0) {
      this.arm();
    }
  }

  dispose() {
    this.disposed = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }
}
