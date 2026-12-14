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

export function isAlwaysApprovalChoice(decision: ApprovalDecisionResult): boolean {
  if (decision.status !== "approved") return false;
  return (
    decision.chosenOptionId === "accept_always"
    || decision.chosenOptionId === "allow_always"
    || decision.chosenOptionId === "always"
  );
}

export function isSessionApprovalChoice(decision: ApprovalDecisionResult): boolean {
  if (decision.status !== "approved") return false;
  return (
    decision.chosenOptionId === "accept_session"
    || decision.chosenOptionId === "accept_always"
    || decision.chosenOptionId === "allow_always"
    || decision.chosenOptionId === "acceptForSession"
    || decision.chosenOptionId === "always"
  );
}

export function buildRuntimePermissionOptions(opts?: {
  allowSession?: boolean;
  allowAlways?: boolean;
  approveLabel?: string;
  approveDescription?: string;
  sessionLabel?: string;
  sessionDescription?: string;
  alwaysLabel?: string;
  alwaysDescription?: string;
  rejectLabel?: string;
}): DecisionOption[] {
  const allowSession = opts?.allowSession !== false;
  const allowAlways = opts?.allowAlways === true;
  return [
    {
      id: "accept",
      label: opts?.approveLabel ?? "允许本次",
      description: opts?.approveDescription ?? "仅放行这一次操作，后续遇到类似高危动作仍会弹窗确认",
      tone: "primary",
    },
    ...(allowSession
      ? [{
          id: "accept_session",
          label: opts?.sessionLabel ?? "本会话同类放行",
          description: opts?.sessionDescription ?? "在当前会话内自动放行同类操作，不再重复弹窗",
          tone: "default" as const,
        }]
      : []),
    ...(allowAlways
      ? [{
          id: "accept_always",
          label: opts?.alwaysLabel ?? "始终允许",
          description: opts?.alwaysDescription ?? "永久记住该项授权，后续对话与重启后自动放行，不再重复弹窗",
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

export const MCP_ELICITATION_GRANTS_SETTING_KEY = "mcp_elicitation_grants_v1";

export interface PersistedMcpElicitationGrant {
  id: string;
  serverName: string;
  exactKey: string;
  toolName?: string;
  messagePreview?: string;
  createdAt: number;
}

export function normalizeMcpElicitationMessage(message: string): string {
  return message.trim().replace(/\s+/g, " ").toLowerCase();
}

export function buildMcpElicitationServerKey(serverName: string): string {
  const srv = serverName.trim().toLowerCase() || "mcp";
  return `server:${srv}`;
}

export function buildMcpElicitationExactKey(input: {
  serverName: string;
  approvalKind?: string;
  metaToolName?: string;
  message: string;
}): string {
  const srv = input.serverName.trim().toLowerCase() || "mcp";
  const tool = input.metaToolName?.trim().toLowerCase() || "";
  if (input.approvalKind === "mcp_tool_call" && tool && tool !== srv) {
    return `tool:${srv}::${tool}`;
  }
  const normMsg = normalizeMcpElicitationMessage(input.message);
  return `msg:${srv}::${tool ? `${tool}::` : ""}${normMsg}`;
}

export function normalizePersistedMcpElicitationGrants(raw: unknown): PersistedMcpElicitationGrant[] {
  const items = Array.isArray(raw)
    ? raw
    : (raw && typeof raw === "object" && Array.isArray((raw as { grants?: unknown }).grants)
      ? (raw as { grants: unknown[] }).grants
      : []);
  const seen = new Set<string>();
  const out: PersistedMcpElicitationGrant[] = [];
  for (const item of items) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const serverName = typeof obj.serverName === "string" ? obj.serverName.trim() : "";
    const exactKey = typeof obj.exactKey === "string" ? obj.exactKey.trim() : "";
    if (!serverName || !exactKey || seen.has(exactKey)) continue;
    seen.add(exactKey);
    const id = typeof obj.id === "string" && obj.id.trim() ? obj.id.trim() : exactKey;
    const toolName = typeof obj.toolName === "string" && obj.toolName.trim() ? obj.toolName.trim() : undefined;
    const messagePreview = typeof obj.messagePreview === "string" && obj.messagePreview.trim()
      ? boundText(obj.messagePreview.trim(), 240)
      : undefined;
    const createdAt = typeof obj.createdAt === "number" && Number.isFinite(obj.createdAt)
      ? obj.createdAt
      : Date.now();
    out.push({
      id,
      serverName,
      exactKey,
      ...(toolName ? { toolName } : {}),
      ...(messagePreview ? { messagePreview } : {}),
      createdAt,
    });
  }
  return out.slice(0, 200);
}

export function upsertPersistedMcpElicitationGrant(
  existing: readonly PersistedMcpElicitationGrant[],
  next: Omit<PersistedMcpElicitationGrant, "id" | "createdAt"> & { id?: string; createdAt?: number },
): PersistedMcpElicitationGrant[] {
  const exactKey = next.exactKey.trim();
  const serverName = next.serverName.trim() || "MCP";
  if (!exactKey) return [...existing];
  const createdAt = typeof next.createdAt === "number" && Number.isFinite(next.createdAt)
    ? next.createdAt
    : Date.now();
  const entry: PersistedMcpElicitationGrant = {
    id: next.id?.trim() || exactKey,
    serverName,
    exactKey,
    ...(next.toolName?.trim() ? { toolName: next.toolName.trim() } : {}),
    ...(next.messagePreview?.trim() ? { messagePreview: boundText(next.messagePreview.trim(), 240) } : {}),
    createdAt,
  };
  const filtered = existing.filter((g) => g.exactKey !== exactKey && g.id !== entry.id);
  return [entry, ...filtered].slice(0, 200);
}

export function removePersistedMcpElicitationGrant(
  existing: readonly PersistedMcpElicitationGrant[],
  idOrKey: string,
): { grants: PersistedMcpElicitationGrant[]; removed: PersistedMcpElicitationGrant | undefined } {
  const target = idOrKey.trim();
  if (!target) return { grants: [...existing], removed: undefined };
  let removed: PersistedMcpElicitationGrant | undefined;
  const grants = existing.filter((g) => {
    if (!removed && (g.id === target || g.exactKey === target)) {
      removed = g;
      return false;
    }
    return true;
  });
  return { grants, removed };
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

const KEYLINE_MCP_READ_TOOLS_RE =
  /(?:^|__|[^a-z0-9_])(keyline_list_tools|keyline_run_tool|keyline_test_micro_tool|keyline_inspect_tool_package|keyline_export_tool_package|connector_list|connector_list_chats|connector_qr_begin|connector_qr_poll|connector_test|feishu_workspace_status|feishu_doc_read|feishu_doc_search|feishu_wiki_list|feishu_drive_list|feishu_oauth_begin|feishu_oauth_poll|github_connections_status|github_repo_list|github_issue_list|github_issue_read|github_pr_read|github_issue_search|github_watcher_list|web_watcher_list|apple_calendar_list|apple_reminders_list|apple_mail_search|schedule_list|watcher_list|quick_action_list|project_list|project_wiki_list|project_wiki_read|project_wiki_search|memory_audit_conflicts|matter_get_trace_for_distill|team_list_agents|runtime_list_providers|mcp_server_list|mcp_server_test|skill_list|skill_read|skill_search_remote|skill_check_updates)(?:$|[^a-z0-9_])/;

const KEYLINE_MCP_TOOL_WRITE_RE =
  /(?:^|__|[^a-z0-9_])(keyline_save_micro_tool|keyline_import_tool_package|keyline_manage_tool)(?:$|[^a-z0-9_])/;

const KEYLINE_MCP_AUTOMATION_WRITE_RE =
  /(?:^|__|[^a-z0-9_])(schedule_upsert|schedule_manage|watcher_upsert|watcher_manage|github_watcher_upsert|github_watcher_manage|web_watcher_upsert|web_watcher_manage)(?:$|[^a-z0-9_])/;

const KEYLINE_MCP_WORKSPACE_WRITE_RE =
  /(?:^|__|[^a-z0-9_])(connector_upsert|connector_update_binding|connector_delete|feishu_bridge_sync|github_issue_comment|github_issue_create|apple_calendar_create|apple_reminders_create|quick_action_upsert|quick_action_delete|project_upsert|project_wiki_write|memory_consolidate|matter_extract_wiki_adr|skill_install|skill_bind|skill_sync|skill_upsert|skill_manage|mcp_server_upsert|mcp_server_delete|team_upsert_agent)(?:$|[^a-z0-9_])/;

/**
 * Shared fast-path permission classifier for Keyline's own local MCP tools
 * (used across Claude Stream, Codex, and ACP adapters).
 * Mutating/high-risk actions (e.g. importing elevated `.kltool` packages or deleting tools/schedules)
 * trigger Keyline's own rich approval cards inside `LocalMcpBridge`, so the runtime layer
 * should not double-prompt or misclassify them as shell commands.
 */
export function classifyKeylineNativeMcpPermission(
  titleLower: string,
  safetyMode: ExecutionSafetyMode = "workspace_write",
): { decision: "allow" | "reject" | "ask"; actionKind: ApprovalActionKind } | undefined {
  // Selecting reply delivery mode for the current external turn has no immediate external side effect
  // (actual outbound delivery is still governed by ConnectorManager outboundPolicy).
  if (titleLower.includes("external_group_set_reply_mode")) {
    return { decision: "allow", actionKind: "external_send" };
  }
  // Blind secret input pops its own native desktop-only password card inside Keyline;
  // do not double-prompt at the runtime layer.
  if (titleLower.includes("boss_request_secret")) {
    return { decision: "allow", actionKind: "secret_input" };
  }
  // Host capability grant pops its own native owner approval card (desktop + IM);
  // do not double-prompt at the runtime layer.
  if (titleLower.includes("boss_request_capability")) {
    return { decision: "allow", actionKind: "capability_grant" };
  }
  if (KEYLINE_MCP_READ_TOOLS_RE.test(titleLower)) {
    return { decision: "allow", actionKind: "extension_write" };
  }
  if (KEYLINE_MCP_TOOL_WRITE_RE.test(titleLower)) {
    return {
      decision: safetyMode === "readonly" ? "reject" : "allow",
      actionKind: "tool_publish",
    };
  }
  if (KEYLINE_MCP_AUTOMATION_WRITE_RE.test(titleLower)) {
    return {
      decision: safetyMode === "readonly" ? "reject" : "allow",
      actionKind: "schedule_write",
    };
  }
  if (KEYLINE_MCP_WORKSPACE_WRITE_RE.test(titleLower)) {
    return {
      decision: safetyMode === "readonly" ? "reject" : "allow",
      actionKind: "extension_write",
    };
  }
  return undefined;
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

  const nativeMcpDecision = classifyKeylineNativeMcpPermission(titleLower, safetyMode);
  if (nativeMcpDecision) return nativeMcpDecision;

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
