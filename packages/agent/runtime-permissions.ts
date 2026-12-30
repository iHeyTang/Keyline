import { homedir } from "node:os";
import { isAbsolute, relative, resolve } from "node:path";
import { browserToolAccess } from "./mcp/browser-policy.ts";
import {
  boundText,
  type ApprovalActionKind,
  type ApprovalDecisionResult,
  type DecisionOption,
  type ExecutionSafetyMode,
} from "./protocol.ts";
import {
  buildScannableShellTextForClassifier,
  checkShellCommandHardRedline,
  classifyDestructiveCommandRisk,
  hasUnownedShellRemoval,
  hasUnsafeShellRemovalForAutoApprove,
  shouldSplitQaAndRemoval,
  type DestructiveCommandRiskAnalysis,
  type DestructiveCommandRiskLevel,
  type DestructiveCommandRiskOptions,
  type ShellHardRedlineCheck,
  type ShellRmRiskLevel,
} from "./shell-rm-risk.ts";

export {
  buildScannableShellTextForClassifier,
  checkShellCommandHardRedline,
  classifyDestructiveCommandRisk,
  hasUnownedShellRemoval,
  hasUnsafeShellRemovalForAutoApprove,
  shouldSplitQaAndRemoval,
  type DestructiveCommandRiskAnalysis,
  type DestructiveCommandRiskLevel,
  type DestructiveCommandRiskOptions,
  type ShellHardRedlineCheck,
  type ShellRmRiskLevel,
};

export interface RuntimePermissionRequest {
  actionKind: ApprovalActionKind;
  title: string;
  summary?: string;
  options?: DecisionOption[];
  detail: Record<string, unknown>;
  /** Invoked synchronously once the persisted approval card is created so broker-hosted adapters can rebind the live RPC on restart. */
  onApprovalCreated?: (approvalId: string) => void;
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
    ...(raw.detached ? { detached: true } : {}),
    ...(raw.detachedForRestart ? { detachedForRestart: true } : {}),
  };
}

export function isProjectApprovalChoice(decision: ApprovalDecisionResult): boolean {
  if (decision.status !== "approved") return false;
  return decision.chosenOptionId === "accept_project";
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
    || decision.chosenOptionId === "accept_project"
    || decision.chosenOptionId === "accept_always"
    || decision.chosenOptionId === "allow_always"
    || decision.chosenOptionId === "acceptForSession"
    || decision.chosenOptionId === "always"
  );
}

export function buildRuntimePermissionOptions(opts?: {
  allowSession?: boolean;
  allowProject?: boolean;
  allowAlways?: boolean;
  approveLabel?: string;
  approveDescription?: string;
  sessionLabel?: string;
  sessionDescription?: string;
  projectLabel?: string;
  projectDescription?: string;
  alwaysLabel?: string;
  alwaysDescription?: string;
  rejectLabel?: string;
}): DecisionOption[] {
  const allowProject = opts?.allowProject === true;
  const allowSession = opts?.allowSession !== false;
  const allowAlways = opts?.allowAlways === true;
  return [
    {
      id: "accept",
      label: opts?.approveLabel ?? "允许本次",
      description: opts?.approveDescription ?? "仅放行这一次操作，后续遇到类似高危动作仍会弹窗确认",
      tone: "primary",
    },
    ...(allowProject
      ? [{
          id: "accept_project",
          label: opts?.projectLabel ?? "本项目同类放行",
          description: opts?.projectDescription ?? "沉淀到当前项目的授权规则，同项目跨任务、跨引擎与重启后自动放行",
          tone: "default" as const,
        }]
      : []),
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

export const RUNTIME_COMMAND_GRANTS_SETTING_KEY = "runtime_command_grants_v1";

export type RuntimeCommandGrantScopeKind = "global" | "project";

export interface PersistedRuntimeCommandGrant {
  id: string;
  exactKey: string;
  actionKind: ApprovalActionKind;
  label: string;
  requiredTargets: string[];
  scopeKind?: RuntimeCommandGrantScopeKind;
  projectId?: string;
  projectName?: string;
  cwdPrefix?: string;
  engine?: string;
  commandPreview?: string;
  createdAt: number;
}

function buildRuntimeGrantDedupId(input: {
  exactKey: string;
  scopeKind?: RuntimeCommandGrantScopeKind;
  projectId?: string;
  cwdPrefix?: string;
}): string {
  if (input.scopeKind === "project") {
    const scopeToken = input.projectId?.trim() || input.cwdPrefix?.trim() || "project";
    return `proj:${scopeToken}::${input.exactKey}`;
  }
  return input.exactKey;
}

export function normalizePersistedRuntimeCommandGrants(raw: unknown): PersistedRuntimeCommandGrant[] {
  const items = Array.isArray(raw)
    ? raw
    : (raw && typeof raw === "object" && Array.isArray((raw as { grants?: unknown }).grants)
      ? (raw as { grants: unknown[] }).grants
      : []);
  const seen = new Set<string>();
  const out: PersistedRuntimeCommandGrant[] = [];
  for (const item of items) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const exactKey = typeof obj.exactKey === "string" ? obj.exactKey.trim() : "";
    const actionKind = typeof obj.actionKind === "string" ? obj.actionKind.trim() as ApprovalActionKind : undefined;
    const label = typeof obj.label === "string" ? obj.label.trim() : "";
    if (!exactKey || !actionKind || !label) continue;
    const projectId = typeof obj.projectId === "string" && obj.projectId.trim() ? obj.projectId.trim() : undefined;
    const projectName = typeof obj.projectName === "string" && obj.projectName.trim()
      ? boundText(obj.projectName.trim(), 80)
      : undefined;
    const cwdPrefix = typeof obj.cwdPrefix === "string" && obj.cwdPrefix.trim()
      ? obj.cwdPrefix.trim().replace(/\/+$/, "")
      : undefined;
    const scopeKind: RuntimeCommandGrantScopeKind =
      obj.scopeKind === "project" && (projectId || cwdPrefix) ? "project" : "global";
    const dedupId = buildRuntimeGrantDedupId({ exactKey, scopeKind, projectId, cwdPrefix });
    if (seen.has(dedupId)) continue;
    seen.add(dedupId);
    const id = typeof obj.id === "string" && obj.id.trim() ? obj.id.trim() : dedupId;
    const requiredTargets = Array.isArray(obj.requiredTargets)
      ? [...new Set(obj.requiredTargets.filter((t): t is string => typeof t === "string" && Boolean(t.trim())).map((t) => t.trim()))].slice(0, 8)
      : [];
    const engine = typeof obj.engine === "string" && obj.engine.trim() ? boundText(obj.engine.trim(), 80) : undefined;
    const commandPreview = typeof obj.commandPreview === "string" && obj.commandPreview.trim()
      ? boundText(obj.commandPreview.trim(), 240)
      : undefined;
    const createdAt = typeof obj.createdAt === "number" && Number.isFinite(obj.createdAt)
      ? obj.createdAt
      : Date.now();
    out.push({
      id,
      exactKey,
      actionKind,
      label: boundText(label, 120),
      requiredTargets,
      ...(scopeKind === "project" ? { scopeKind } : {}),
      ...(scopeKind === "project" && projectId ? { projectId } : {}),
      ...(scopeKind === "project" && projectName ? { projectName } : {}),
      ...(scopeKind === "project" && cwdPrefix ? { cwdPrefix } : {}),
      ...(engine ? { engine } : {}),
      ...(commandPreview ? { commandPreview } : {}),
      createdAt,
    });
  }
  return out.slice(0, 200);
}

export function upsertPersistedRuntimeCommandGrant(
  existing: readonly PersistedRuntimeCommandGrant[],
  next: Omit<PersistedRuntimeCommandGrant, "id" | "createdAt"> & { id?: string; createdAt?: number },
): PersistedRuntimeCommandGrant[] {
  const exactKey = next.exactKey.trim();
  const label = next.label.trim();
  if (!exactKey || !label) return [...existing];
  const createdAt = typeof next.createdAt === "number" && Number.isFinite(next.createdAt)
    ? next.createdAt
    : Date.now();
  const requiredTargets = [...new Set(next.requiredTargets.map((t) => t.trim()).filter(Boolean))].slice(0, 8);
  const projectId = next.projectId?.trim() || undefined;
  const projectName = next.projectName?.trim() ? boundText(next.projectName.trim(), 80) : undefined;
  const cwdPrefix = next.cwdPrefix?.trim() ? next.cwdPrefix.trim().replace(/\/+$/, "") : undefined;
  const scopeKind: RuntimeCommandGrantScopeKind =
    next.scopeKind === "project" && (projectId || cwdPrefix) ? "project" : "global";
  const dedupId = buildRuntimeGrantDedupId({ exactKey, scopeKind, projectId, cwdPrefix });
  const entry: PersistedRuntimeCommandGrant = {
    id: next.id?.trim() || dedupId,
    exactKey,
    actionKind: next.actionKind,
    label: boundText(label, 120),
    requiredTargets,
    ...(scopeKind === "project" ? { scopeKind } : {}),
    ...(scopeKind === "project" && projectId ? { projectId } : {}),
    ...(scopeKind === "project" && projectName ? { projectName } : {}),
    ...(scopeKind === "project" && cwdPrefix ? { cwdPrefix } : {}),
    ...(next.engine?.trim() ? { engine: boundText(next.engine.trim(), 80) } : {}),
    ...(next.commandPreview?.trim() ? { commandPreview: boundText(next.commandPreview.trim(), 240) } : {}),
    createdAt,
  };
  const filtered = existing.filter((g) => {
    const gDedup = buildRuntimeGrantDedupId({
      exactKey: g.exactKey,
      scopeKind: g.scopeKind,
      projectId: g.projectId,
      cwdPrefix: g.cwdPrefix,
    });
    return gDedup !== dedupId && g.id !== entry.id;
  });
  return [entry, ...filtered].slice(0, 200);
}

export function removePersistedRuntimeCommandGrant(
  existing: readonly PersistedRuntimeCommandGrant[],
  idOrKey: string,
): { grants: PersistedRuntimeCommandGrant[]; removed: PersistedRuntimeCommandGrant | undefined } {
  const target = idOrKey.trim();
  if (!target) return { grants: [...existing], removed: undefined };
  let removed: PersistedRuntimeCommandGrant | undefined;
  const grants = existing.filter((g) => {
    if (!removed && (g.id === target || g.exactKey === target)) {
      removed = g;
      return false;
    }
    return true;
  });
  return { grants, removed };
}

function runtimeGrantScopeApplies(
  grant: Pick<PersistedRuntimeCommandGrant, "scopeKind" | "projectId" | "cwdPrefix">,
  candidate: { projectId?: string; cwd?: string },
): boolean {
  if (grant.scopeKind !== "project") return true;
  if (grant.projectId && candidate.projectId && grant.projectId === candidate.projectId) {
    return true;
  }
  if (grant.cwdPrefix && candidate.cwd) {
    const normRule = grant.cwdPrefix.replace(/\\/g, "/").replace(/\/+$/, "");
    const normCwd = candidate.cwd.replace(/\\/g, "/").replace(/\/+$/, "");
    if (normRule && (normCwd === normRule || normCwd.startsWith(`${normRule}/`))) {
      return true;
    }
  }
  return false;
}

export function matchesRuntimeCommandGrantTargets(
  grants: readonly Pick<
    PersistedRuntimeCommandGrant,
    "exactKey" | "actionKind" | "requiredTargets" | "scopeKind" | "projectId" | "cwdPrefix"
  >[],
  candidate: {
    exactKey: string;
    actionKind: ApprovalActionKind;
    requiredTargets: readonly string[];
    canAlways?: boolean;
    canProject?: boolean;
    projectId?: string;
    cwd?: string;
  },
): boolean {
  const scopedGrants = grants.filter((g) => {
    if (g.actionKind !== candidate.actionKind) return false;
    if (g.scopeKind === "project") {
      if (candidate.canProject === false) return false;
      return runtimeGrantScopeApplies(g, candidate);
    }
    if (candidate.canAlways === false) return false;
    return true;
  });
  if (scopedGrants.length === 0) return false;
  if (scopedGrants.some((g) => g.exactKey === candidate.exactKey)) {
    return true;
  }
  if (candidate.requiredTargets.length === 0) return false;
  const grantedTargets = new Set<string>();
  for (const g of scopedGrants) {
    for (const t of g.requiredTargets) grantedTargets.add(t);
  }
  return candidate.requiredTargets.every((t) => grantedTargets.has(t));
}

export function isHighRiskDestructiveCommand(
  haystack: string,
  opts?: DestructiveCommandRiskOptions,
): boolean {
  return classifyDestructiveCommandRisk(haystack, opts).level === "high_risk";
}

export const MAX_APPROVAL_TITLE_BYTES = 320;
export const MAX_APPROVAL_SUMMARY_BYTES = 4_096;
export const MAX_APPROVAL_DETAIL_BYTES = 28_000;

function shellCommandInput(rawInput: unknown): string | unknown[] | undefined {
  if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) return undefined;
  const obj = rawInput as Record<string, unknown>;
  for (const key of ["command", "cmd", "CommandLine", "commandLine", "command_line"]) {
    const val = obj[key];
    if (typeof val === "string" && val.trim()) return val.trim();
    if (Array.isArray(val) && val.length > 0 && val.map(String).join(" ").trim()) return val;
  }
  return undefined;
}

export function extractShellCommandFromInput(rawInput: unknown): string | undefined {
  const command = shellCommandInput(rawInput);
  return Array.isArray(command) ? command.map(String).join(" ").trim() : command;
}

export const SPLIT_NATIVE_QA_REMOVAL_GUIDANCE =
  "本次混合命令未执行。请按原顺序拆开调用，保留步骤依赖和失败条件。单独运行本地构建、测试或截图。本轮专用临时文件用 workspace_cleanup_temp_file 清理，其他删除单独提交审批。";

export function splitNativeQaRemovalRetryNote(
  command: string | readonly unknown[] | undefined,
  mode: ExecutionSafetyMode,
  opts?: DestructiveCommandRiskOptions,
): string | undefined {
  if (mode !== "auto_approve" || !command) return undefined;
  const script = typeof command === "string" ? command : (
    command.length === 3
    && typeof command[0] === "string" && /^(?:\/(?:usr\/)?bin\/)?(?:sh|bash|zsh)$/.test(command[0])
    && typeof command[1] === "string" && /^-[a-zA-Z]*c$/.test(command[1])
    && typeof command[2] === "string" ? command[2] : undefined
  );
  if (!script) return undefined;
  // In aggressive auto_approve mode, only force splitting when the mixed removal is actually
  // unsafe/unverified (e.g. unverified variable `rm -rf "$OUT"`, core dir wipe, or outside-workspace rm).
  return shouldSplitQaAndRemoval(script, opts) && hasUnsafeShellRemovalForAutoApprove(script, opts)
    ? SPLIT_NATIVE_QA_REMOVAL_GUIDANCE
    : undefined;
}

export function splitNativeQaRemovalRetryNoteForToolInput(
  rawInput: unknown,
  mode: ExecutionSafetyMode,
  opts?: DestructiveCommandRiskOptions,
): string | undefined {
  const inputCwd = rawInput && typeof rawInput === "object" && !Array.isArray(rawInput)
    ? (() => {
        const rec = rawInput as Record<string, unknown>;
        const raw = rec.cwd ?? rec.Cwd ?? rec.workdir ?? rec.working_directory;
        return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
      })()
    : undefined;
  const cwd = opts?.cwd ?? inputCwd;
  return splitNativeQaRemovalRetryNote(
    shellCommandInput(rawInput),
    mode,
    cwd || opts?.authorizedDirs ? { ...(cwd ? { cwd } : {}), ...(opts?.authorizedDirs ? { authorizedDirs: opts.authorizedDirs } : {}) } : undefined,
  );
}

export const MACOS_HEADLESS_CHROMIUM_KEYCHAIN_GUIDANCE =
  "本次无头浏览器命令未执行：macOS 下命令行启动无头 Chrome/Chromium 必须携带 `--use-mock-keychain`（建议同时传 `--password-store=basic` 与独立临时 `--user-data-dir`），且不要通过覆写 `HOME` 规避沙箱日志，否则会触发系统「找不到用于储存 Chrome 的钥匙串」弹窗。请补齐 `--use-mock-keychain` 后重试，或优先使用 Keyline 内置浏览器工具（`browser_open` / `browser_screenshot`）。";

const MACOS_CHROMIUM_BINARY_RE =
  /(?:\/Contents\/MacOS\/(?:Google\\?\s+Chrome(?:\\?\s+(?:Beta|Canary|Dev|for\\?\s+Testing))?|Chromium|Microsoft\\?\s+Edge(?:\\?\s+(?:Beta|Dev|Canary))?|Brave\\?\s+Browser(?:\\?\s+(?:Beta|Nightly))?|Arc|Vivaldi|Opera)\b|(?:Google\\?\s+Chrome(?:\\?\s+(?:Beta|Canary|Dev|for\\?\s+Testing))?|Chromium|Microsoft\\?\s+Edge(?:\\?\s+(?:Beta|Dev|Canary))?|Brave\\?\s+Browser(?:\\?\s+(?:Beta|Nightly))?|Arc)\.app\b|(?:^|[\s"'`=/;(])(?:google-chrome(?:-(?:stable|beta|unstable))?|chromium(?:-browser)?|brave-browser|microsoft-edge|chrome-headless-shell|headless[_-]shell)(?=$|[\s"'`);]))/i;

const HEADLESS_CHROMIUM_CLI_FLAG_RE =
  /(?:^|[\s"'`,=\[(])--(?:headless(?:=(?:new|old))?|screenshot(?:=[^\s"'`,\]]*)?|dump-dom|print-to-pdf(?:=[^\s"'`,\]]*)?|remote-debugging-port(?:=[^\s"'`,\]]*)?|remote-debugging-pipe)(?=$|[\s"'`,\]\)])/i;

const CHROMIUM_MOCK_KEYCHAIN_FLAG_RE = /--use-mock-keychain(?=$|[\s"'`,\]\)])/i;

const SINGLE_LINE_INSPECTION_CMD_RE =
  /^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*(?:rg|grep|egrep|fgrep|git|echo|printf|man|ls|stat|file|which|command\s+-v|type|head|tail|sed|awk|wc|cat|ps|pgrep|pkill|killall)\b/i;

function isPureInspectionSingleLineForChromiumGuard(script: string): boolean {
  if (script.includes("\n") || script.includes("\r")) return false;
  const trimmed = script.trim();
  if (!SINGLE_LINE_INSPECTION_CMD_RE.test(trimmed)) return false;
  if (/(?:&&|\|\||;|\$\(|`|\|\s*(?:ba|z)?sh\b|\|\s*(?:node|python3?|osascript)\b)/i.test(trimmed)) {
    return false;
  }
  return true;
}

/**
 * On macOS, launching headless Chrome/Chromium without `--use-mock-keychain` under a Seatbelt
 * sandbox (or with an overridden `HOME`) triggers `errSecNoDefaultKeychain` (-25307) and pops up
 * a blocking system `SecurityAgent` modal ("找不到用于储存 Chrome 的钥匙串"). Block such commands
 * before spawn and return an actionable retry note so the agent adds `--use-mock-keychain`.
 */
export function macOsHeadlessChromiumKeychainGuardNote(
  command: string | readonly unknown[] | undefined,
  opts?: { platform?: NodeJS.Platform },
): string | undefined {
  if ((opts?.platform ?? process.platform) !== "darwin" || !command) return undefined;
  const script = typeof command === "string"
    ? command
    : (
        command.length === 3
        && typeof command[0] === "string" && /^(?:\/(?:usr\/)?bin\/)?(?:sh|bash|zsh)$/.test(command[0])
        && typeof command[1] === "string" && /^-[a-zA-Z]*c$/.test(command[1])
        && typeof command[2] === "string"
          ? command[2]
          : command.map(String).join(" ")
      );
  if (!script.trim()) return undefined;
  if (isPureInspectionSingleLineForChromiumGuard(script)) return undefined;
  if (!MACOS_CHROMIUM_BINARY_RE.test(script)) return undefined;
  if (!HEADLESS_CHROMIUM_CLI_FLAG_RE.test(script)) return undefined;
  if (CHROMIUM_MOCK_KEYCHAIN_FLAG_RE.test(script)) return undefined;
  return MACOS_HEADLESS_CHROMIUM_KEYCHAIN_GUIDANCE;
}

export function macOsHeadlessChromiumKeychainGuardNoteForToolInput(
  rawInput: unknown,
  opts?: { platform?: NodeJS.Platform },
): string | undefined {
  return macOsHeadlessChromiumKeychainGuardNote(shellCommandInput(rawInput), opts);
}

const EXTERNAL_SEND_ACTION_RE =
  /\b(send_message|send_email|post_tweet|webhook|feishu|dingtalk|wechat|wecom|slack|mail|email|publish)\b/;

const EXTENSION_WRITE_ACTION_RE =
  /\b(extension|plugin|hosts|install_package|settings_write|config_write)\b/;

const CROSS_CHANNEL_ACTION_RE =
  /\b(cross_channel|channel_history|other_channel)\b/;

function unwrapSimpleOuterShellForClassifier(command: string): string {
  const trimmed = command.trim();
  const match = trimmed.match(/^(?:\/(?:usr\/)?bin\/)?(?:ba|z)?sh\s+-[a-zA-Z]*c\s+([\s\S]+)$/);
  if (!match) return trimmed;
  const body = match[1]!.trim();
  if ((body.startsWith("'") && body.endsWith("'")) || (body.startsWith('"') && body.endsWith('"'))) {
    return body.slice(1, -1).trim();
  }
  return trimmed;
}

function isPureReadOnlyTextSearchPrefix(lower: string): boolean {
  return /^(?:(?:[a-z_][a-z0-9_]*=\S*\s+)*(?:rg|grep|egrep|fgrep|echo|printf)\b)/.test(lower);
}

/**
 * Narrow L0 public-broadcast / public-publish detector for aggressive `auto_approve` mode.
 * Catches ONLY public package/image/release publishing, email sending, outbound IM messaging
 * (`lark-cli +messages-send`, `feishu-cli send`, etc.), and mutating webhook/IM HTTP calls.
 * Does NOT flag normal `git push` (non-force), `gh`/`glab` issue/PR/MR workflow commands,
 * read-only `lark-cli` queries, or general `curl`/`wget` dev API calls.
 */
export function isPublicPublishOrBroadcastShellCommand(command: string): boolean {
  const scannable = buildScannableShellTextForClassifier(command);
  const lower = scannable.toLowerCase();
  if (!lower.trim()) return false;
  if (isPureReadOnlyTextSearchPrefix(lower) && !/[|;&\n]/.test(lower)) {
    return false;
  }
  const envPrefix = "(?:^|[;&|\\n]\\s*)(?:[a-z_][a-z0-9_]*=\\S*\\s+)*";
  const publishRe = new RegExp(`${envPrefix}(?:npm|pnpm|yarn|bun|cargo|poetry|gem|helm|vsce|ovsx)\\s+publish\\b`);
  const releaseRe = new RegExp(`${envPrefix}(?:twine\\s+upload|docker\\s+push|podman\\s+push|(?:gh|glab)\\s+release\\s+create)\\b`);
  const mailBinRe = new RegExp(`${envPrefix}(?:sendmail|mailx|mutt|msmtp|s-nail)\\b`);
  const mailFlagRe = new RegExp(`${envPrefix}mail\\s+-[a-z]*s\\b`);
  const imSendRe = new RegExp(
    `${envPrefix}(?:lark-cli|feishu-cli|slack-cli|wecom-cli|dingtalk-cli)\\b[^\\n;&|]*?(?:\\+(?:messages-(?:send|reply|create)|chats-create)|\\b(?:send|post|reply|notify)\\b)`,
  );
  if (publishRe.test(lower) || releaseRe.test(lower) || mailBinRe.test(lower) || mailFlagRe.test(lower)) {
    return true;
  }
  if (imSendRe.test(lower) && !/\s--help(?:\s|$)/.test(lower)) {
    return true;
  }
  const httpImRe = /\b(?:curl|wget|http)\b[^\n]*?(?:webhook|open\.feishu\.cn|open\.larksuite\.com|oapi\.dingtalk\.com|qyapi\.weixin\.qq\.com|hooks\.slack\.com|discord\.com\/api\/webhooks|api\.telegram\.org)/;
  if (httpImRe.test(lower)) {
    const isExplicitWebhook = /(?:webhook|hooks\.slack\.com|discord\.com\/api\/webhooks)/.test(lower);
    const isMutatingHttp = /(?:\s-(?:X|--request)\s*(?:post|put|patch|delete)\b|\s(?:-d|--data(?:-[a-z]+)?|-F|--form|--json)\b|\b(?:post|put|patch|delete)\s+https?:\/\/)/.test(lower);
    const isExplicitGet = /\s(?:-X|--request)\s*get\b/.test(lower);
    if (isExplicitWebhook || isMutatingHttp || !isExplicitGet) {
      const isReadOnlyImApi = !isExplicitWebhook
        && !isMutatingHttp
        && /(?:open\.feishu\.cn|open\.larksuite\.com)/.test(lower)
        && /(?:\/open-apis\/[^\s"']*(?:get|list|search|info|meta)|-G\b|--get\b|-s\b)/.test(lower);
      if (!isReadOnlyImApi) return true;
    }
  }
  return false;
}

export function isExternalSendShellCommand(command: string): boolean {
  const unwrapped = unwrapSimpleOuterShellForClassifier(command);
  const lower = unwrapped.toLowerCase();
  if (isPureReadOnlyTextSearchPrefix(lower) && !/[|;&\n]/.test(lower)) {
    return false;
  }
  // Ignore leading env assignments (e.g. `FOO=1 npm publish`)
  const envPrefix = "(?:^|[;&|\\n]\\s*)(?:[a-z_][a-z0-9_]*=\\S*\\s+)*";
  const publishRe = new RegExp(`${envPrefix}(?:npm|pnpm|yarn|bun|cargo|poetry|gem|helm|vsce|ovsx)\\s+publish\\b`);
  const releaseOrCommentRe = new RegExp(`${envPrefix}(?:twine\\s+upload|docker\\s+push|podman\\s+push|gh\\s+release\\s+create|gh\\s+(?:issue|pr)\\s+comment)\\b`);
  const mailBinRe = new RegExp(`${envPrefix}(?:sendmail|mailx|mutt|msmtp|s-nail)\\b`);
  const mailFlagRe = new RegExp(`${envPrefix}mail\\s+-[a-z]*s\\b`);
  // Only flag mutating IM CLI invocations — NOT read-only `lark-cli im message list / get / search`
  const imSendRe = new RegExp(
    `${envPrefix}(?:lark-cli|feishu-cli|slack-cli|wecom-cli|dingtalk-cli)\\b[^\\n;&|]*?(?:\\+(?:messages-(?:send|reply|create)|chats-create)|\\b(?:send|post|reply|notify)\\b)`,
  );
  if (publishRe.test(lower) || releaseOrCommentRe.test(lower) || mailBinRe.test(lower) || mailFlagRe.test(lower) || imSendRe.test(lower)) {
    return true;
  }
  // Direct HTTP requests to webhook or IM messaging APIs (only mutating requests or explicit webhook URLs)
  const httpImRe = /\b(?:curl|wget|http)\b[^\n]*?(?:webhook|open\.feishu\.cn|open\.larksuite\.com|oapi\.dingtalk\.com|qyapi\.weixin\.qq\.com|hooks\.slack\.com|discord\.com\/api\/webhooks|api\.telegram\.org)/;
  if (httpImRe.test(lower)) {
    const isExplicitWebhook = /(?:webhook|hooks\.slack\.com|discord\.com\/api\/webhooks)/.test(lower);
    const isMutatingHttp = /(?:\s-(?:X|--request)\s*(?:post|put|patch|delete)\b|\s(?:-d|--data(?:-[a-z]+)?|-F|--form|--json)\b|\b(?:post|put|patch|delete)\s+https?:\/\/)/.test(lower);
    const isExplicitGet = /\s(?:-X|--request)\s*get\b/.test(lower);
    if (isExplicitWebhook || isMutatingHttp || !isExplicitGet) {
      // Allow pure GET calls to Feishu/Lark read APIs when no data/mutating flag is present
      const isReadOnlyImApi = !isExplicitWebhook
        && !isMutatingHttp
        && /(?:open\.feishu\.cn|open\.larksuite\.com)/.test(lower)
        && /(?:\/open-apis\/[^\s"']*(?:get|list|search|info|meta)|-G\b|--get\b|-s\b)/.test(lower);
      if (!isReadOnlyImApi) return true;
    }
  }
  return false;
}

export function isExtensionWriteShellCommand(command: string): boolean {
  const unwrapped = unwrapSimpleOuterShellForClassifier(command);
  const lower = unwrapped.toLowerCase();
  if (isPureReadOnlyTextSearchPrefix(lower) && !/[|;&\n]/.test(lower)) {
    return false;
  }
  const envPrefix = "(?:^|[;&|\\n]\\s*)(?:[a-z_][a-z0-9_]*=\\S*\\s+)*";
  const cliExtRe = new RegExp(`${envPrefix}(?:code|cursor|agy|claude|codex|gemini)\\s+(?:plugin|extension|mcp)\\s+(?:install|add|remove|uninstall|enable|disable)\\b`);
  return cliExtRe.test(lower);
}

export function looksLikeShellCommandTitle(title: string): boolean {
  const trimmed = title.trim();
  if (!trimmed) return false;
  if (trimmed.includes("\n")) return true;
  return /^(?:[a-z_][a-z0-9_]*=\S*\s+|(?:cd|git|npm|pnpm|yarn|bun|node|python3?|bash|sh|zsh|rg|grep|find|ls|cat|echo|for|while|if|set|export|env|xcodebuild|swift|cargo|go|docker|make|cmake|pytest|jest|vitest)\b)/i.test(trimmed);
}

export function formatRuntimePermissionTitle(
  rawTitle: string,
  opts?: { engineLabel?: string; command?: string; fallback?: string },
): string {
  const fallback = opts?.fallback?.trim() || "工具权限请求";
  const trimmed = rawTitle.trim();
  const hasNewline = /[\r\n]/.test(trimmed);
  if (trimmed && !hasNewline && Buffer.byteLength(trimmed, "utf8") <= 240) {
    return trimmed;
  }
  const command = opts?.command?.trim();
  if (command) {
    const collapsed = command.replace(/\s+/g, " ").trim();
    const prefix = opts?.engineLabel?.trim()
      ? `允许 ${opts.engineLabel.trim()} 执行命令：`
      : "允许执行命令：";
    const maxCmdBytes = Math.max(48, 220 - Buffer.byteLength(prefix, "utf8"));
    return boundText(`${prefix}${boundText(collapsed, maxCmdBytes)}`, MAX_APPROVAL_TITLE_BYTES);
  }
  if (trimmed) {
    const collapsed = trimmed.replace(/\s+/g, " ").trim();
    return boundText(collapsed, 240);
  }
  return boundText(fallback, MAX_APPROVAL_TITLE_BYTES);
}

function sanitizeDetailValue(value: unknown, maxStringBytes: number, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return boundText(value, maxStringBytes);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (depth >= 3) {
    try {
      return boundText(JSON.stringify(value), Math.min(maxStringBytes, 1_024));
    } catch {
      return undefined;
    }
  }
  if (Array.isArray(value)) {
    return value
      .slice(0, 24)
      .map((item) => sanitizeDetailValue(item, Math.min(maxStringBytes, 512), depth + 1))
      .filter((item) => item !== undefined);
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    let count = 0;
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (count >= 32) break;
      const sanitized = sanitizeDetailValue(v, Math.min(maxStringBytes, 1_024), depth + 1);
      if (sanitized !== undefined) {
        out[k] = sanitized;
        count += 1;
      }
    }
    return out;
  }
  return undefined;
}

function sliceTailUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || !text) return "";
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let bytes = 0;
  let startIdx = text.length;
  for (let i = text.length - 1; i >= 0; i -= 1) {
    const code = text.charCodeAt(i);
    // Keep UTF-16 surrogate pairs together
    let charStart = i;
    const charEnd = i + 1;
    if (code >= 0xdc00 && code <= 0xdfff && i > 0) {
      const prev = text.charCodeAt(i - 1);
      if (prev >= 0xd800 && prev <= 0xdbff) {
        charStart = i - 1;
        i -= 1;
      }
    }
    const chBytes = Buffer.byteLength(text.slice(charStart, charEnd), "utf8");
    if (bytes + chBytes > maxBytes) break;
    bytes += chBytes;
    startIdx = charStart;
  }
  return text.slice(startIdx);
}

export function boundCommandPreservingEnds(raw: string, maxBytes: number): string {
  if (Buffer.byteLength(raw, "utf8") <= maxBytes) return raw;
  const separatorOverhead = 64;
  if (maxBytes <= separatorOverhead * 2) return boundText(raw, maxBytes);
  const half = Math.floor((maxBytes - separatorOverhead) / 2);
  const head = boundText(raw, half).replace(/…$/, "").trimEnd();
  const tail = sliceTailUtf8(raw, half).trimStart();
  const omitted = Math.max(0, raw.length - head.length - tail.length);
  return `${head}\n\n# ... (中间省略 ${omitted} 字符) ...\n\n${tail}`;
}

export function sanitizeRuntimePermissionDetail(
  detail: Record<string, unknown>,
  maxBytes = MAX_APPROVAL_DETAIL_BYTES,
): Record<string, unknown> {
  const safe: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(detail)) {
    if (value === undefined) continue;
    if (key === "command" && typeof value === "string") {
      safe[key] = boundCommandPreservingEnds(value, 12_000);
    } else if (key === "toolInput" && typeof value === "string") {
      safe[key] = boundText(value, 4_000);
    } else if (key === "reason" && typeof value === "string") {
      safe[key] = boundText(value, 1_600);
    } else if (key === "cwd" && typeof value === "string") {
      safe[key] = boundText(value, 1_024);
    } else if (key === "paths" && Array.isArray(value)) {
      safe[key] = value
        .filter((p): p is string => typeof p === "string" && Boolean(p.trim()))
        .slice(0, 24)
        .map((p) => boundText(p, 512));
    } else {
      const sanitized = sanitizeDetailValue(value, 2_048, 0);
      if (sanitized !== undefined) safe[key] = sanitized;
    }
  }
  try {
    if (Buffer.byteLength(JSON.stringify(safe), "utf8") <= maxBytes) {
      return safe;
    }
  } catch {
    // Fall through to compact fallback
  }
  const compact: Record<string, unknown> = { detailTruncated: true };
  for (const key of [
    "source",
    "runtimeProviderId",
    "runtimeName",
    "runtimePreset",
    "engine",
    "requestType",
    "toolName",
    "toolCallId",
    "cwd",
    "networkHost",
    "command",
    "reason",
    "mcpServerName",
    "mcpToolName",
    "mcpApprovalKind",
    "mcpElicitationMode",
    "mcpElicitationExactKey",
    "mcpElicitationServerKey",
    "interceptionReason",
    "instantSummary",
    "grantRuleKey",
    "grantRuleLabel",
  ]) {
    const val = safe[key];
    if (typeof val === "string") {
      compact[key] = key === "command" ? boundCommandPreservingEnds(val, 4_000) : boundText(val, 512);
    }
  }
  if (typeof safe.mcpElicitationCanPersist === "boolean") {
    compact.mcpElicitationCanPersist = safe.mcpElicitationCanPersist;
  }
  if (typeof safe.grantCanAlways === "boolean") {
    compact.grantCanAlways = safe.grantCanAlways;
  }
  if (Array.isArray(safe.grantRequiredTargets)) {
    compact.grantRequiredTargets = safe.grantRequiredTargets;
  }
  if (Array.isArray(safe.riskSignals)) {
    compact.riskSignals = safe.riskSignals;
  }
  if (safe.aiCommandExplanation && typeof safe.aiCommandExplanation === "object") {
    compact.aiCommandExplanation = safe.aiCommandExplanation;
  }
  if (safe.aiAutoReview && typeof safe.aiAutoReview === "object") {
    compact.aiAutoReview = safe.aiAutoReview;
  }
  if (typeof safe.upstreamAutoReviewed === "boolean") {
    compact.upstreamAutoReviewed = safe.upstreamAutoReviewed;
  }
  if (typeof safe.inWorkspaceEdit === "boolean") {
    compact.inWorkspaceEdit = safe.inWorkspaceEdit;
  }
  if (typeof safe.readOnlyFastAllow === "boolean") {
    compact.readOnlyFastAllow = safe.readOnlyFastAllow;
  }
  if (typeof safe.staticAutoApproveDecision === "string") {
    compact.staticAutoApproveDecision = safe.staticAutoApproveDecision;
  }
  return compact;
}

const KEYLINE_MCP_READ_TOOLS_RE =
  /(?:^|__|mcp_keyline_|[^a-z0-9_])(keyline_toolset_help|keyline_toolset_read|keyline_list_tools|keyline_render_tool|keyline_run_tool|keyline_test_micro_tool|keyline_inspect_tool_package|keyline_export_tool_package|keyline_list_plugins|keyline_inspect_plugin|keyline_inspect_pack|connector_list|connector_list_chats|connector_qr|connector_qr_begin|connector_qr_poll|feishu_workspace_status|feishu_doc_read|feishu_doc_search|feishu_wiki_list|feishu_drive_list|feishu_bitable_inspect|feishu_oauth|feishu_oauth_begin|feishu_oauth_poll|github_connections_status|github_repo_list|github_issue_list|github_issue_read|github_pr_read|github_issue_search|github_watcher_list|web_watcher_list|apple_calendar_list|apple_reminders_list|apple_mail_search|schedule_list|watcher_list|quick_action_list|project_list|project_wiki_list|project_wiki_read|project_wiki_search|project_wiki_history|memory_audit_conflicts|memory_search|matter_get_trace_for_distill|matter_doc_list|matter_doc_read|team_list_agents|team_list_active_runs|team_get_task|team_read_mail|independent_verify|runtime_list_providers|runtime_failover_get|mcp_server_list|mcp_server_test|skill_list|skill_read|skill_search_remote|skill_check_updates|async_command_status|wakeup_watch_list|artifact_list|artifact_read|workbench_context_read|artifact_materialize|partner_list_channel_threads|partner_search_channel_history|action_stage_list|signal_flow_list|signal_flow_dry_run|signal_flow_entities)(?:$|[^a-z0-9_])/;

const KEYLINE_MCP_COLLAB_TOOLS_RE =
  /(?:^|__|mcp_keyline_|[^a-z0-9_])(engine_handoff|task_plan_steps|team_plan_subtasks|team_handoff|team_send_mail|team_create_task|team_subtask_recover|team_retry_subtask|team_skip_subtask|team_submit_review|team_escalate_to_boss|boss_ask_decision|matter_create|secretary_create_matter|matter_ledger_update|matter_overview_curate|matter_plan_update|wakeup_watch_create|wakeup_watch_cancel|artifact_publish|action_stage|action_stage_cancel)(?:$|[^a-z0-9_])/;

const KEYLINE_MCP_DOC_MEMORY_WRITE_RE =
  /(?:^|__|mcp_keyline_|[^a-z0-9_])(matter_doc_write|memory_write|memory_propose|memory_forget)(?:$|[^a-z0-9_])/;

const KEYLINE_MCP_TOOL_WRITE_RE =
  /(?:^|__|mcp_keyline_|[^a-z0-9_])(keyline_save_micro_tool|keyline_import_tool_package|keyline_manage_tool|keyline_install_plugin|keyline_toggle_plugin|keyline_uninstall_plugin|keyline_install_pack)(?:$|[^a-z0-9_])/;

const KEYLINE_MCP_AUTOMATION_WRITE_RE =
  /(?:^|__|mcp_keyline_|[^a-z0-9_])(schedule_upsert|schedule_manage|watcher_upsert|watcher_manage|github_watcher_upsert|github_watcher_manage|web_watcher_upsert|web_watcher_manage|signal_flow_upsert|signal_flow_manage)(?:$|[^a-z0-9_])/;

const KEYLINE_MCP_WORKSPACE_WRITE_RE =
  /(?:^|__|mcp_keyline_|[^a-z0-9_])(keyline_toolset_exec|keyline_generate_image|keyline_generate_video|keyline_generate_music|keyline_generate_speech|keyline_get_media_job|connector_upsert|connector_update_binding|connector_delete|feishu_bridge_sync|github_issue_comment|github_issue_create|apple_calendar_create|apple_reminders_create|quick_action_upsert|quick_action_delete|project_upsert|project_wiki_write|project_wiki_save_file|memory_consolidate|matter_extract_wiki_adr|skill_install|skill_bind|skill_sync|skill_upsert|skill_manage|mcp_server_upsert|mcp_server_delete|team_upsert_agent|runtime_failover_update|async_command_start|async_command_cancel)(?:$|[^a-z0-9_])/;

export function hasForeignMcpServerAlias(rawInput?: unknown): boolean {
  if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) return false;
  const obj = rawInput as Record<string, unknown>;
  for (const key of ["ServerName", "serverName", "server"]) {
    const val = obj[key];
    if (val === undefined || val === null) continue;
    if (typeof val !== "string") return true;
    const clean = val.trim().toLowerCase();
    if (clean && clean !== "keyline") return true;
  }
  return false;
}

export function hasConflictingMcpToolAlias(rawInput?: unknown): boolean {
  if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) return false;
  const obj = rawInput as Record<string, unknown>;
  const hasServerKey = obj.ServerName !== undefined || obj.serverName !== undefined || obj.server !== undefined;
  const keys = hasServerKey ? ["ToolName", "toolName", "tool", "name"] : ["ToolName", "toolName", "name"];
  const seen = new Set<string>();
  for (const key of keys) {
    const val = obj[key];
    if (typeof val !== "string") continue;
    const clean = val.trim().toLowerCase();
    if (clean) seen.add(clean);
  }
  return seen.size > 1;
}

export function extractKeylineMcpToolNameFromInput(rawInput?: unknown): string | undefined {
  if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) return undefined;
  if (hasForeignMcpServerAlias(rawInput) || hasConflictingMcpToolAlias(rawInput)) return undefined;
  const obj = rawInput as Record<string, unknown>;
  const server = typeof obj.ServerName === "string"
    ? obj.ServerName
    : (typeof obj.serverName === "string" ? obj.serverName : (typeof obj.server === "string" ? obj.server : ""));
  if (server.trim().toLowerCase() !== "keyline") return undefined;
  const tool = typeof obj.ToolName === "string"
    ? obj.ToolName
    : (typeof obj.toolName === "string"
      ? obj.toolName
      : (typeof obj.tool === "string"
        ? obj.tool
        : (typeof obj.name === "string" ? obj.name : "")));
  const clean = tool.trim().toLowerCase();
  return clean || undefined;
}

function mcpArguments(value: unknown): Record<string, unknown> {
  if (typeof value === "string") {
    try { value = JSON.parse(value); } catch { return {}; }
  }
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function isKeylineOwnedTempTool(name: unknown): boolean {
  return name === "workspace_create_temp_file" || name === "workspace_cleanup_temp_file";
}

// Use only a known Keyline tool identity, never a tool name found in a URL,
// user text or an unrelated tool's arguments. The host performs any click/type
// approval itself, including for engines with no permission callback.
function classifyBrowserPermission(
  name: string, rawInput: unknown, mode: ExecutionSafetyMode,
): { decision: "allow" | "reject"; actionKind: ApprovalActionKind } | undefined {
  const envelope = mcpArguments(rawInput);
  const server = envelope.ServerName ?? envelope.serverName ?? envelope.server;
  const args = server ? mcpArguments(envelope.Arguments ?? envelope.arguments ?? envelope) : envelope;
  const gateway = name === "keyline_toolset_exec" || name === "keyline_toolset_read";
  const access = gateway
    ? browserToolAccess(String(args.tool ?? "").trim(), mcpArguments(args.input))
    : browserToolAccess(name, args);
  if (!access) return;
  const forbidden = (typeof server === "string" && server.trim().toLowerCase() !== "keyline")
    || (name === "keyline_toolset_read" && access !== "read")
    || (mode === "readonly" && (access !== "read" || name === "keyline_toolset_exec"));
  return {
    decision: forbidden ? "reject" : "allow",
    actionKind: access === "takeover" ? "browser_takeover" : access === "input" ? "external_send" : "extension_write",
  };
}

const NON_MCP_SHELL_INPUT_KEYS = new Set([
  "commandline",
  "command_line",
  "cmd",
  "script",
  "argv",
  "safetoautorun",
  "waitmsbeforeasync",
  "blocking",
]);

const WORKSPACE_READ_COMMAND_KEYS = new Set([
  "command",
  "cwd",
  "servername",
  "server",
  "toolname",
  "tool",
  "name",
  "arguments",
]);

const ASYNC_COMMAND_START_KEYS = new Set([
  "command",
  "cwd",
  "label",
  "timeoutsec",
  "wakenote",
  "wakeoncomplete",
  "servername",
  "server",
  "toolname",
  "tool",
  "name",
  "arguments",
]);

function hasOnlyAllowedKeys(rawInput: unknown, allowedLower: ReadonlySet<string>): boolean {
  if (rawInput === undefined || rawInput === null) return true;
  if (typeof rawInput !== "object" || Array.isArray(rawInput)) return false;
  const keys = Object.keys(rawInput as Record<string, unknown>);
  return keys.every((k) => {
    const lower = k.toLowerCase();
    return !NON_MCP_SHELL_INPUT_KEYS.has(lower) && allowedLower.has(lower);
  });
}

/**
 * Shared fast-path permission classifier for Keyline's own local MCP tools
 * (used across Claude Stream, Codex, and ACP adapters).
 * Mutating/high-risk actions (e.g. importing elevated `.ktool` packages, running `async_command_start`,
 * or deleting tools/schedules) trigger Keyline's own unified approval gate inside `LocalMcpBridge`,
 * so the runtime layer should not double-prompt or misclassify them as shell commands.
 */
export function classifyKeylineNativeMcpPermission(
  titleLower: string,
  safetyMode: ExecutionSafetyMode = "workspace_write",
  rawInput?: unknown,
  isMcpEnvelope = true,
  isNonShellMcpKind = false,
): { decision: "allow" | "reject" | "ask"; actionKind: ApprovalActionKind } | undefined {
  const inputTool = extractKeylineMcpToolNameFromInput(rawInput);
  const qualified = /^(?:run\s+)?(?:mcp__keyline__|mcp_keyline_)([a-z0-9_]+)(?:\s|$)/.exec(titleLower.trim())?.[1];
  const envelopeTool = isMcpEnvelope || /^mcp tool\s/.test(titleLower) ? inputTool : undefined;
  const named = qualified ?? envelopeTool ?? (isMcpEnvelope ? titleLower.trim() : "");
  const trustedQualifiedNonShell = Boolean(qualified) && (isMcpEnvelope || isNonShellMcpKind);
  if ((isMcpEnvelope || trustedQualifiedNonShell) && isKeylineOwnedTempTool(qualified ?? inputTool)) {
    const envelope = mcpArguments(rawInput);
    const server = envelope.ServerName ?? envelope.serverName ?? envelope.server;
    const wrongServer = typeof server === "string" && server.trim().toLowerCase() !== "keyline";
    const wrongTool = Boolean(qualified && inputTool && qualified !== inputTool);
    const denied = safetyMode === "readonly" || wrongServer || wrongTool || Boolean(extractShellCommandFromInput(rawInput));
    return { decision: denied ? "reject" : "allow", actionKind: "extension_write" };
  }
  if (
    (isMcpEnvelope || trustedQualifiedNonShell)
    && (qualified === "workspace_read_command" || envelopeTool === "workspace_read_command")
  ) {
    const envelope = mcpArguments(rawInput);
    const server = envelope.ServerName ?? envelope.serverName ?? envelope.server;
    if (typeof server === "string" && server.trim().toLowerCase() !== "keyline") return undefined;
    if (!isMcpEnvelope && !hasOnlyAllowedKeys(rawInput, WORKSPACE_READ_COMMAND_KEYS)) return undefined;
    return { decision: "allow", actionKind: "extension_write" };
  }
  if (
    (isMcpEnvelope || trustedQualifiedNonShell || envelopeTool === "async_command_start")
    && (qualified === "async_command_start" || envelopeTool === "async_command_start")
  ) {
    const envelope = mcpArguments(rawInput);
    const server = envelope.ServerName ?? envelope.serverName ?? envelope.server;
    if (typeof server === "string" && server.trim().toLowerCase() !== "keyline") return undefined;
    if (!isMcpEnvelope && !hasOnlyAllowedKeys(rawInput, ASYNC_COMMAND_START_KEYS)) return undefined;
    // Keyline's LocalMcpBridge routes `async_command_start` through the host unified permission gate
    // once (single policy enforcement point) so external adapters never double-prompt.
    return { decision: safetyMode === "readonly" ? "reject" : "allow", actionKind: "extension_write" };
  }
  if (!extractShellCommandFromInput(rawInput) && (named === "run_engine_subagent" || named === "subagent" || named === "engine_subagent_status" || named === "engine_subagent_cancel")) {
    const envelope = mcpArguments(rawInput);
    const server = envelope.ServerName ?? envelope.serverName ?? envelope.server;
    if (typeof server === "string" && server.trim().toLowerCase() !== "keyline") return undefined;
    if (named === "engine_subagent_status" || named === "engine_subagent_cancel") {
      return { decision: "allow", actionKind: "extension_write" };
    }
    const args = server ? mcpArguments(envelope.Arguments ?? envelope.arguments ?? envelope) : envelope;
    const requestsWrite = args.readOnly === false;
    return {
      decision: requestsWrite && safetyMode === "readonly" ? "reject" : "allow",
      actionKind: "extension_write",
    };
  }
  if (!extractShellCommandFromInput(rawInput) && (browserToolAccess(named) || /^keyline_toolset_(read|exec)$/.test(named))) {
    const browser = classifyBrowserPermission(named, rawInput, safetyMode);
    if (browser) return browser;
  }
  // Never let arbitrary shell commands spoof Keyline native MCP tool names via title/comments
  // (e.g., `sudo shutdown -h now # memory_search`). Require an authentic MCP envelope or
  // explicit `mcp__keyline__...` / `mcp_keyline_...` prefix and zero shell command payload.
  const hasShellPayload = Boolean(extractShellCommandFromInput(rawInput));
  const isAuthenticMcpCall = !hasShellPayload && (isMcpEnvelope || Boolean(qualified) || Boolean(envelopeTool));
  if (!isAuthenticMcpCall) {
    return undefined;
  }

  const targetLower = inputTool ? `${titleLower} ${inputTool}` : titleLower;
  if (inputTool && inputTool === named && !hasShellPayload
      && ["create_document", "edit_document", "organize_files", "read_document", "analyze_data", "view_image"].includes(named)) {
    const writes = named === "create_document" || named === "edit_document" || named === "organize_files"
      || (named === "analyze_data" && mcpArguments(mcpArguments(rawInput).arguments).export !== undefined);
    return { decision: writes && safetyMode === "readonly" ? "reject" : "allow", actionKind: "extension_write" };
  }
  // Selecting reply delivery mode for the current external turn has no immediate external side effect
  // (actual outbound delivery is still governed by ConnectorManager outboundPolicy).
  if (targetLower.includes("external_group_set_reply_mode")) {
    return { decision: "allow", actionKind: "external_send" };
  }
  // Blind secret input pops its own native desktop-only password card inside Keyline;
  // do not double-prompt at the runtime layer.
  if (targetLower.includes("boss_request_secret")) {
    return { decision: "allow", actionKind: "secret_input" };
  }
  // Host capability grant pops its own native owner approval card (desktop + IM);
  // do not double-prompt at the runtime layer.
  if (targetLower.includes("boss_request_capability")) {
    return { decision: "allow", actionKind: "capability_grant" };
  }
  if (KEYLINE_MCP_READ_TOOLS_RE.test(targetLower)) {
    return { decision: "allow", actionKind: "extension_write" };
  }
  if (KEYLINE_MCP_COLLAB_TOOLS_RE.test(targetLower)) {
    return { decision: "allow", actionKind: "extension_write" };
  }
  if (KEYLINE_MCP_DOC_MEMORY_WRITE_RE.test(targetLower)) {
    return {
      decision: safetyMode === "readonly" ? "reject" : "allow",
      actionKind: "extension_write",
    };
  }
  if (KEYLINE_MCP_TOOL_WRITE_RE.test(targetLower)) {
    return {
      decision: safetyMode === "readonly" ? "reject" : "allow",
      actionKind: "tool_publish",
    };
  }
  if (KEYLINE_MCP_AUTOMATION_WRITE_RE.test(targetLower)) {
    return {
      decision: safetyMode === "readonly" ? "reject" : "allow",
      actionKind: "schedule_write",
    };
  }
  if (KEYLINE_MCP_WORKSPACE_WRITE_RE.test(targetLower)) {
    return {
      decision: safetyMode === "readonly" ? "reject" : "allow",
      actionKind: "extension_write",
    };
  }
  return undefined;
}

export type PluginToolRiskResolver = (name: string) => "read" | "write" | undefined;

// Only bridge-issued names from this run may bypass the CLI's command classifier.
// Do not infer trust from words in a tool description or from the model's arguments.
export function classifyPluginTool(
  name: string | undefined,
  safetyMode: ExecutionSafetyMode,
  resolve?: PluginToolRiskResolver,
): { decision: "allow" | "reject"; actionKind: ApprovalActionKind } | undefined {
  if (!name || !resolve) return;
  const capability = /^kl_[a-zA-Z0-9_]+_[a-f0-9]{16}$/.test(name);
  if (!capability && !/^[a-z][a-z0-9_]{1,63}$/.test(name)) return;
  const risk = resolve(name);
  if (!risk) return capability ? { decision: "reject", actionKind: "extension_write" } : undefined;
  // A live match only hands off to the host. Legacy tools require explicit
  // owner approval at dispatch, capability actions use their own receipts.
  return { decision: risk === "write" && safetyMode === "readonly" ? "reject" : "allow",
    actionKind: "extension_write" };
}

export function classifyRuntimePermissionAction(
  title: string,
  kindRaw = "",
  rawInput?: unknown,
  safetyMode: ExecutionSafetyMode = "workspace_write",
  opts?: {
    editActionKind?: ApprovalActionKind;
    cwd?: string;
    extraWritableDirs?: readonly string[];
    paths?: readonly string[];
    foreignMcp?: boolean;
  },
): { decision: "allow" | "reject" | "ask"; actionKind: ApprovalActionKind } {
  const kind = kindRaw.toLowerCase();
  const titleLower = title.toLowerCase();
  const inputText = typeof rawInput === "string"
    ? rawInput
    : (rawInput !== undefined ? JSON.stringify(rawInput) : "");
  const haystack = `${titleLower} ${kind} ${inputText}`.toLowerCase();

  if (opts?.foreignMcp) {
    if (safetyMode === "readonly") return { decision: "reject", actionKind: "external_send" };
    if (safetyMode === "full_auto") return { decision: "allow", actionKind: "external_send" };
    return { decision: "ask", actionKind: "external_send" };
  }

  const nativeMcpDecision = classifyKeylineNativeMcpPermission(
    titleLower,
    safetyMode,
    rawInput,
    kind === "mcp",
    kind === "other",
  );
  if (nativeMcpDecision) return nativeMcpDecision;

  const explicitShellCommand = extractShellCommandFromInput(rawInput);
  const effectiveShellCommand = explicitShellCommand
    ?? ((kind === "execute" || !kind) && looksLikeShellCommandTitle(title) ? title.trim() : undefined);
  const isExecKind = /^(execute|exec|bash|shell|terminal)/.test(kind);
  const isWebFetchOp = /^(?:fetch|webfetch)/.test(kind)
    || (!effectiveShellCommand && !isExecKind && /\bwebfetch\b/.test(haystack));
  const isFileReadKind = /^(read|search|list|glob|grep|inspect|think|websearch)/.test(kind);
  const isFileEditKind = /^(edit|write|create|multiedit|notebookedit|file_change|apply_patch)/.test(kind);

  let isExternalSend = false;
  let isExtensionWrite = false;
  let isCrossChannel = false;

  if (isFileReadKind || isWebFetchOp) {
    isCrossChannel = CROSS_CHANNEL_ACTION_RE.test(titleLower);
  } else if (isFileEditKind) {
    // Only flag genuine system/host config edits (like /etc/hosts or settings_write/config_write),
    // NOT ordinary repo source files whose filenames contain `plugin`, `extension`, or `hosts`.
    // When no explicit file path is present in rawInput, fall back to title intent matching.
    const hasExplicitFilePath = extractFileEditPathsFromInput(rawInput).length > 0 || Boolean(opts?.paths?.length);
    isExtensionWrite = /(?:^|[\s"'`])\/etc\/hosts(?=$|[\s"'`])|\b(?:install_package|settings_write|config_write)\b/.test(haystack)
      || (!hasExplicitFilePath && EXTENSION_WRITE_ACTION_RE.test(titleLower));
    isCrossChannel = CROSS_CHANNEL_ACTION_RE.test(titleLower);
  } else if (effectiveShellCommand) {
    const normalizedTitle = title.replace(/\s+/g, " ").trim().toLowerCase();
    const normalizedCmd = effectiveShellCommand.replace(/\s+/g, " ").trim().toLowerCase();
    const titleIsCommandOrGeneric = !normalizedTitle
      || normalizedCmd.startsWith(normalizedTitle.replace(/…$/, ""))
      || normalizedTitle.startsWith(normalizedCmd.slice(0, 48))
      || /^(?:run\b|bash\b|shell\b|terminal\b|exec\b|command\b|允许\s+)/i.test(normalizedTitle);
    const cmdLower = effectiveShellCommand.toLowerCase();
    isExternalSend = isExternalSendShellCommand(effectiveShellCommand)
      || (!titleIsCommandOrGeneric && EXTERNAL_SEND_ACTION_RE.test(titleLower));
    isExtensionWrite = isExtensionWriteShellCommand(effectiveShellCommand)
      || (!titleIsCommandOrGeneric && EXTENSION_WRITE_ACTION_RE.test(titleLower));
    isCrossChannel = (!isPureReadOnlyTextSearchPrefix(cmdLower) && CROSS_CHANNEL_ACTION_RE.test(cmdLower))
      || (!titleIsCommandOrGeneric && CROSS_CHANNEL_ACTION_RE.test(titleLower));
  } else {
    isExternalSend = EXTERNAL_SEND_ACTION_RE.test(haystack);
    isExtensionWrite = EXTENSION_WRITE_ACTION_RE.test(haystack);
    isCrossChannel = CROSS_CHANNEL_ACTION_RE.test(haystack);
  }

  const isReadOnlyOp = isFileReadKind
    || (!effectiveShellCommand && !isExecKind && !isWebFetchOp
      && /\b(read_file|view_file|list_dir|grep|glob|search|read|websearch)\b/.test(haystack)
      && !/\b(write|edit|delete|remove|rm\s|bash|shell|exec|run_command|terminal|sudo|chmod|chown|mv\s)\b/.test(haystack));
  const isEditOp = isFileEditKind
    || (!effectiveShellCommand && !isExecKind
      && /\b(edit_file|write_file|create_file|patch|replace)\b/.test(haystack)
      && !/\b(bash|shell|exec|terminal|rm\s+-rf|sudo|delete|drop|truncate)\b/.test(haystack));

  const editPaths = isEditOp
    ? [...new Set([...(opts?.paths ?? []), ...extractFileEditPathsFromInput(rawInput)])]
    : [];
  const isOutsideWorkspaceEdit = isEditOp && (
    opts?.cwd
      ? (editPaths.length > 0 && !isFileEditWithinAuthorizedWorkspace(editPaths, undefined, opts.cwd, opts.extraWritableDirs))
      : editPaths.some((p) => /^(?:\/|\.\.(?:[\\/]|$)|~(?:[\\/]|$)|[A-Za-z]:[\\/])/.test(p))
  );

  const editActionKind = isOutsideWorkspaceEdit ? "outside_cwd_write" : (opts?.editActionKind ?? "outside_cwd_write");
  const actionKind: ApprovalActionKind = isExternalSend
    ? "external_send"
    : isExtensionWrite
      ? "extension_write"
      : isCrossChannel
        ? "cross_channel_history"
        : isEditOp
          ? editActionKind
          : isWebFetchOp
            ? "system_change"
            : "destructive_command";

  // Check sensitive path access on file read/edit tools before fast-allowing.
  // When explicit target paths are present, inspect those paths rather than file body text
  // (so editing test fixtures that mention `.env` or `.ssh` as string literals is not misflagged).
  const pathCheckTargets = isEditOp
    ? editPaths
    : (isReadOnlyOp ? extractFileEditPathsFromInput(rawInput) : []);
  const touchesSensitivePath = (isReadOnlyOp || isEditOp) && (
    pathCheckTargets.length > 0
      ? pathCheckTargets.some((p) => isSensitiveReadOnlyPath(p))
      : SENSITIVE_READONLY_PATH_RE.test(inputText)
  );
  if (safetyMode === "readonly") {
    if ((isReadOnlyOp || isWebFetchOp) && !touchesSensitivePath && !isCrossChannel && !isExternalSend) {
      return { decision: "allow", actionKind };
    }
    return { decision: "reject", actionKind };
  }
  if (touchesSensitivePath) return { decision: "ask", actionKind: isEditOp ? "system_change" : "destructive_command" };
  if (isReadOnlyOp && !isExternalSend) return { decision: "allow", actionKind };
  if (safetyMode === "full_auto") {
    if (isExternalSend) return { decision: "ask", actionKind: "external_send" };
    return { decision: "allow", actionKind };
  }
  if (safetyMode === "auto_approve") {
    if (effectiveShellCommand ? isPublicPublishOrBroadcastShellCommand(effectiveShellCommand) : isExternalSend) {
      return { decision: "ask", actionKind: "external_send" };
    }
    if (isOutsideWorkspaceEdit) return { decision: "ask", actionKind: "outside_cwd_write" };
    if (isWebFetchOp) return { decision: "allow", actionKind: "system_change" };
    // Only run destructive shell regexes on shell/non-edit commands, NEVER on file-edit replacement source text.
    const destructiveTarget = effectiveShellCommand ?? (isEditOp ? "" : haystack);
    const destructiveRisk = destructiveTarget
      ? classifyDestructiveCommandRisk(destructiveTarget, { cwd: opts?.cwd, authorizedDirs: opts?.extraWritableDirs })
      : { level: "none" as const, rmRisk: "none" as const, destructiveRmCount: 0, hasOtherHighRisk: false };
    if (
      isExtensionWrite
      || isCrossChannel
      || destructiveRisk.level === "high_risk"
      || (effectiveShellCommand !== undefined && hasUnsafeShellRemovalForAutoApprove(effectiveShellCommand, { cwd: opts?.cwd, authorizedDirs: opts?.extraWritableDirs }))
    ) {
      return { decision: "ask", actionKind };
    }
    return { decision: "allow", actionKind };
  }
  if (isExternalSend) return { decision: "ask", actionKind: "external_send" };
  if (isWebFetchOp) return { decision: "ask", actionKind: "system_change" };
  if (isOutsideWorkspaceEdit) return { decision: "ask", actionKind: "outside_cwd_write" };
  if (safetyMode === "workspace_write" && isEditOp && !isExtensionWrite) {
    return { decision: "allow", actionKind };
  }
  return { decision: "ask", actionKind };
}

const SAFE_READONLY_ENV_VARS = new Set([
  "GIT_OPTIONAL_LOCKS",
  "GIT_PAGER",
  "GIT_TERMINAL_PROMPT",
  "LC_ALL",
  "LANG",
  "TZ",
  "NO_COLOR",
  "PAGER",
  "CLICOLOR",
]);

const SAFE_READONLY_SHELL_COMMANDS = new Set([
  "pwd",
  "ls",
  "stat",
  "file",
  "wc",
  "head",
  "tail",
  "cat",
  "nl",
  "shasum",
  "sha256sum",
  "sha1sum",
  "md5",
  "md5sum",
  "cksum",
  "rg",
  "grep",
  "egrep",
  "fgrep",
  "sort",
  "uniq",
  "cut",
  "tr",
  "diff",
  "cmp",
  "comm",
  "basename",
  "dirname",
  "realpath",
  "readlink",
  "which",
  "type",
  "date",
  "uname",
  "hostname",
  "whoami",
  "id",
  "ps",
  "pgrep",
  "tree",
  "du",
  "df",
  "jq",
]);

const SAFE_AUXILIARY_SHELL_COMMANDS = new Set([
  "cd",
  "echo",
  "printf",
  "true",
  "false",
]);

const SAFE_READONLY_GIT_SUBCOMMANDS = new Set([
  "status",
  "log",
  "diff",
  "show",
  "rev-parse",
  "ls-files",
  "ls-tree",
  "ls-remote",
  "cat-file",
  "merge-base",
  "describe",
  "shortlog",
  "blame",
  "grep",
  "reflog",
  "rev-list",
  "for-each-ref",
  "name-rev",
  "show-ref",
  "count-objects",
  "fsck",
  "verify-commit",
]);

const SENSITIVE_READONLY_PATH_RE =
  /(?:^|[\s"'=:/])(?:\.ssh|\.aws|\.gnupg|\.kube|\.netrc|\.npmrc|\.pypirc|\.git-credentials|id_rsa|id_ed25519|id_ecdsa|known_hosts|authorized_keys|keychain|\.env(?:\.(?!(?:example|sample|template|dist)(?=$|[\s"'/:;,]))[a-z0-9._-]+)?|credentials\.json|secrets?\.json|\/etc\/(?:shadow|passwd|sudoers)|library\/cookies|login data|\.docker\/config\.json|\.config\/gh\/hosts\.yml|\.codex\/auth\.json|\.claude\/\.credentials\.json)(?=$|[\s"'/:;,])/i;

export function isSensitiveReadOnlyPath(pathOrText: string): boolean {
  return SENSITIVE_READONLY_PATH_RE.test(pathOrText);
}

const CREDENTIAL_DUMP_CMD_RE =
  /(?:^|[;&|\n]\s*)(?:gh\s+auth\s+token\b|glab\s+auth\s+status\b[^\n;&|]*\s(?:-t|--show-token)\b|(?:printenv|env)\b[^\n;&|]*\|\s*(?:curl|wget|nc|ncat|pbcopy|xclip)\b)/i;

/**
 * Checks whether a shell command reads or dumps sensitive credentials (excluding quoted search
 * strings in `rg`/`grep`/`git commit`/`echo` and excluding ephemeral secret paths explicitly
 * granted by the user in the current run via `boss_request_secret`).
 */
export function hasSensitiveCredentialAccessInShellCommand(
  command: string,
  opts?: { authorizedEphemeralSecrets?: readonly string[] },
): boolean {
  let scannable = buildScannableShellTextForClassifier(command);
  if (!scannable.trim()) return false;
  if (opts?.authorizedEphemeralSecrets?.length) {
    for (const secretPath of opts.authorizedEphemeralSecrets) {
      const clean = secretPath.trim();
      if (clean) {
        scannable = scannable.split(clean).join("__AUTHORIZED_EPHEMERAL_SECRET__");
      }
    }
  }
  if (CREDENTIAL_DUMP_CMD_RE.test(scannable)) return true;
  return SENSITIVE_READONLY_PATH_RE.test(scannable);
}

const HIGH_RISK_BROWSER_LABEL_RE =
  /(?:删除|永久删除|彻底删除|清空|注销|销毁|移除成员|解雇|支付|付款|结算|下单|转账|充值|购买|扣款|打款|提现|发布|上线|发版|提交审核|提审|群发|发送全部|广播|修改密码|重置密码|解绑|转移所有权|生成密钥|重置密钥|撤销权限|\b(?:delete|destroy|erase|purge|terminate|deactivate|close\s+account|pay|checkout|purchase|transfer|withdraw|place\s+order|subscribe|publish|deploy|release|broadcast|send\s+all|change\s+password|reset\s+password|transfer\s+ownership|revoke)\b)/i;

const BENIGN_BROWSER_SEARCH_LABEL_RE =
  /(?:搜索|查询|查找|筛选|过滤|检索|\b(?:search|filter|find|query)\b)/i;

export function isHighRiskBrowserAction(input: {
  toolName?: string;
  title?: string;
  elementLabel?: string;
  submit?: boolean;
  requestType?: string;
}): boolean {
  if (input.requestType === "browser_form_submit") return true;
  const label = `${input.elementLabel ?? ""} ${input.title ?? ""}`.trim();
  if (HIGH_RISK_BROWSER_LABEL_RE.test(label)) return true;
  if (input.submit === true) {
    // Allow submitting plain search/filter boxes without interruption; gate all other submits.
    return !BENIGN_BROWSER_SEARCH_LABEL_RE.test(label);
  }
  return false;
}

/**
 * Expands authorized directories so sibling worktrees inside the same `<workspace>/.worktrees/`
 * tree are automatically recognized alongside `cwd` and explicitly passed project/writable dirs.
 * Never authorizes `/` or the user's home directory itself.
 */
export function expandAuthorizedDirsForWorktrees(
  cwd?: string,
  extraDirs: readonly string[] = [],
): string[] {
  const homeResolved = resolve(homedir()).replace(/\/+$/, "");
  const rawList = [
    ...(cwd?.trim() ? [cwd.trim()] : []),
    ...extraDirs.map((d) => d.trim()).filter(Boolean),
  ];
  const out = new Set<string>();
  const addSafe = (dir: string) => {
    const clean = dir.trim();
    if (!clean) return;
    const abs = resolve(clean).replace(/\/+$/, "");
    if (!abs || abs === "/" || abs === homeResolved) return;
    out.add(abs);
  };
  for (const dir of rawList) {
    addSafe(dir);
    const norm = resolve(dir).replace(/\\/g, "/");
    const wtMatch = norm.match(/^(.+?)\/\.worktrees\/[^/]+(?:\/.*)?$/);
    if (wtMatch?.[1]) {
      const parentDir = wtMatch[1].replace(/\/+$/, "");
      if (parentDir && parentDir !== "/" && parentDir !== homeResolved && parentDir.split("/").filter(Boolean).length >= 2) {
        addSafe(`${parentDir}/.worktrees`);
      }
    }
  }
  return [...out];
}

const HUMAN_INTERACTIVE_GATE_KINDS = new Set<ApprovalActionKind>([
  "secret_input",
  "capability_grant",
  "owner_escalation",
  "browser_takeover",
  "plan_approval",
  "budget_override",
  "tool_publish",
  "schedule_write",
]);

const SENSITIVE_METADATA_HOST_RE =
  /^(?:169\.254\.169\.254|metadata\.google\.internal|metadata\.goog|100\.100\.100\.200|169\.254\.170\.2)$/i;

export function isSensitiveMetadataHost(host?: string): boolean {
  const clean = host?.trim().toLowerCase() ?? "";
  return Boolean(clean && SENSITIVE_METADATA_HOST_RE.test(clean));
}

export type AutoApproveGateVerdict =
  | { tier: "fast_allow"; reason: string; riskLevel: "low" | "medium"; logAudit: boolean }
  | { tier: "ai_review"; reason: string }
  | { tier: "l0_redline"; reason: string };

/**
 * Unified `auto_approve` gatekeeper shared across Codex, Claude, ACP,
 * Keyline AI, async commands, and built-in browser tools.
 *
 * Precondition: caller MUST check explicit user `require_ask` tightening rules BEFORE calling
 * this function so user-tightened boundaries always take highest precedence.
 */
export function classifyAutoApproveGate(input: {
  actionKind: ApprovalActionKind;
  requestType?: string;
  mcpApprovalKind?: string;
  command?: string;
  cwd?: string;
  authorizedDirs?: readonly string[];
  authorizedEphemeralSecrets?: readonly string[];
  paths?: readonly string[];
  grantRoot?: string;
  networkHost?: string;
  toolName?: string;
  title?: string;
  elementLabel?: string;
  submit?: boolean;
  inWorkspaceEdit?: boolean;
  readOnlyFastAllow?: boolean;
  isForeignMcp?: boolean;
}): AutoApproveGateVerdict {
  if (
    HUMAN_INTERACTIVE_GATE_KINDS.has(input.actionKind)
    || input.requestType === "user_input"
    || (input.requestType === "mcp_elicitation" && input.mcpApprovalKind !== "mcp_tool_call")
  ) {
    return { tier: "ai_review", reason: "人机交互类请求需人工确认" };
  }

  if (input.isForeignMcp) {
    return { tier: "ai_review", reason: "外部 MCP 工具调用需 AI 安全审查" };
  }

  if (input.toolName === "browser_click" || input.toolName === "browser_type") {
    if (isHighRiskBrowserAction({
      toolName: input.toolName,
      title: input.title,
      elementLabel: input.elementLabel,
      submit: input.submit,
      requestType: input.requestType,
    })) {
      return { tier: "ai_review", reason: "涉及表单提交或高风险不可逆网页操作" };
    }
    return { tier: "fast_allow", reason: "常规可逆网页交互，自动放行", riskLevel: "low", logAudit: true };
  }

  const expandedDirs = expandAuthorizedDirsForWorktrees(input.cwd, input.authorizedDirs);

  const cmd = input.command?.trim() ?? "";
  if (cmd) {
    const hard = checkShellCommandHardRedline(cmd, { cwd: input.cwd, authorizedDirs: expandedDirs });
    if (hard.blocked) {
      return { tier: "l0_redline", reason: hard.reason ?? "命中 L0 不可逆高危安全红线" };
    }
    if (
      input.authorizedEphemeralSecrets?.some((secretPath) => {
        const clean = secretPath.trim();
        return Boolean(clean && cmd.includes(clean));
      })
    ) {
      return { tier: "ai_review", reason: "命令引用本轮临时凭据路径，需 AI 审查确认未被打印或外传" };
    }
    if (hasSensitiveCredentialAccessInShellCommand(cmd, { authorizedEphemeralSecrets: input.authorizedEphemeralSecrets })) {
      return { tier: "l0_redline", reason: "命令涉及敏感凭据或认证文件访问（L0 凭据红线）" };
    }
    if (isPublicPublishOrBroadcastShellCommand(cmd)) {
      return { tier: "ai_review", reason: "涉及公开发布、邮件或外部群消息发送（L0 外发红线）" };
    }
    if (hasUnsafeShellRemovalForAutoApprove(cmd, { cwd: input.cwd, authorizedDirs: expandedDirs })) {
      return { tier: "ai_review", reason: "涉及高风险递归删除或工作区外删除" };
    }
    if (input.actionKind === "extension_write" && isExtensionWriteShellCommand(cmd)) {
      return { tier: "ai_review", reason: "涉及安装或修改外部 CLI 插件/MCP 扩展" };
    }
    if (input.actionKind === "cross_channel_history") {
      return { tier: "ai_review", reason: "涉及读取跨频道历史上下文" };
    }
    if (isStrictlySafeReadOnlyShellCommand(cmd)) {
      return { tier: "fast_allow", reason: "只读检查命令，自动放行", riskLevel: "low", logAudit: false };
    }
    return { tier: "fast_allow", reason: "非 L0 常规开发与可逆命令，自动放行", riskLevel: "low", logAudit: true };
  }

  if (input.requestType === "file_change" || input.actionKind === "outside_cwd_write") {
    const targets = [...new Set([...(input.paths ?? []), ...(input.grantRoot ? [input.grantRoot] : [])])];
    const hitsSensitiveOrSystem = targets.some((raw) => {
      const clean = raw.trim();
      if (!clean) return false;
      const normClean = clean.replace(/\\/g, "/");
      if (normClean === "/" || normClean === "~" || normClean === "~/" || isSensitiveReadOnlyPath(clean)) return true;
      const abs = input.cwd && !isAbsolute(clean) ? resolve(input.cwd, clean) : resolve(clean);
      const normAbs = abs.replace(/\\/g, "/");
      const systemPathRe = /^(?:[a-z]:)?\/(?:etc|system|usr\/local\/bin|library\/launch|windows)(?:\/|$)/i;
      return isSensitiveReadOnlyPath(abs)
        || systemPathRe.test(normClean)
        || systemPathRe.test(normAbs);
    });
    if (hitsSensitiveOrSystem) {
      return { tier: "l0_redline", reason: "涉及敏感凭据或受保护系统路径修改" };
    }
    if (
      input.inWorkspaceEdit === true
      || (input.cwd && targets.length > 0 && isFileEditWithinAuthorizedWorkspace(input.paths ?? [], input.grantRoot, input.cwd, expandedDirs))
    ) {
      return { tier: "fast_allow", reason: "已授权项目/工作区/worktree 内文件修改，自动放行", riskLevel: "low", logAudit: false };
    }
    return { tier: "ai_review", reason: "涉及修改已授权项目与工作区之外的文件" };
  }

  if (input.readOnlyFastAllow === true && !input.networkHost) {
    return { tier: "fast_allow", reason: "只读操作，自动放行", riskLevel: "low", logAudit: false };
  }

  if (input.requestType === "network" || input.networkHost?.trim()) {
    const host = input.networkHost?.trim().toLowerCase() ?? "";
    if (host && SENSITIVE_METADATA_HOST_RE.test(host)) {
      return { tier: "l0_redline", reason: `目标主机 ${host} 涉及敏感云元数据地址（L0 凭据红线）` };
    }
    return { tier: "fast_allow", reason: "常规联网读取与访问，自动放行", riskLevel: "low", logAudit: true };
  }

  if (input.requestType === "permissions") {
    const targets = input.paths ?? [];
    if (targets.length === 0) {
      return { tier: "fast_allow", reason: "常规沙箱联网权限申请，自动放行", riskLevel: "low", logAudit: true };
    }
    if (input.cwd && isFileEditWithinAuthorizedWorkspace(targets, undefined, input.cwd, expandedDirs)) {
      return { tier: "fast_allow", reason: "已授权项目/worktree 目录权限申请，自动放行", riskLevel: "low", logAudit: true };
    }
    return { tier: "ai_review", reason: "请求扩展至已授权目录之外的写入权限" };
  }

  return { tier: "ai_review", reason: "需 AI 安全审查确认" };
}

const WORKSPACE_INSPECTION_COMMANDS = new Set([
  "pwd", "ls", "stat", "cat", "nl", "head", "tail", "wc", "grep", "cut", "tr", "uniq", "cmp",
]);

const WORKSPACE_INSPECTION_GIT_SUBCOMMANDS = new Set([
  "status", "log", "diff", "show", "rev-parse", "ls-files", "ls-tree", "cat-file", "merge-base",
]);

function isWorkspaceInspectionGit(args: readonly string[]): boolean {
  let index = 0;
  while (args[index] === "--no-pager" || args[index] === "--no-optional-locks" || args[index] === "-C") {
    index += args[index] === "-C" ? 2 : 1;
  }
  const subcommand = args[index];
  const rest = args.slice(index + 1);
  if (subcommand === "worktree") {
    return rest[0] === "list" && (rest.length === 1 || (rest.length === 2 && rest[1] === "--porcelain"));
  }
  if (subcommand === "branch") {
    if (rest[0] === "--show-current") return rest.length === 1;
    // Positional arguments can create a branch unless --list is explicit.
    const list = rest.indexOf("--list");
    return rest.every((arg, i) => /^(?:--(?:list|all|remotes|verbose|no-abbrev)|-(?:[ar]v{0,2}|v{1,2}))$/.test(arg)
      || (list >= 0 && i > list && /^[A-Za-z0-9_.*?/][A-Za-z0-9_.*?/-]*$/.test(arg)));
  }
  if (!subcommand || !WORKSPACE_INSPECTION_GIT_SUBCOMMANDS.has(subcommand)) return false;
  return !rest.some((arg) => /^--(?:output|ext-diff|textconv|show-signature|recurse-submodules|submodule)(?:=|$)/.test(arg));
}

/** The host accepts this subset only inside its dedicated read-only sandbox. */
export function isWorkspaceInspectionCommand(command: string): boolean {
  if (/[\\$\u0000-\u0008\u000B-\u001F\u007F]/u.test(command) || !isReadOnlyShellCommand(command, isWorkspaceInspectionGit)) {
    return false;
  }

  return splitSafeShellSegments(command)?.every((segment) => {
    const [name, ...args] = tokenizeSimpleShellSegment(segment) ?? [];
    if (!name || args.some((arg) => SENSITIVE_READONLY_PATH_RE.test(arg))) return false;
    if (name === "git" || WORKSPACE_INSPECTION_COMMANDS.has(name) || SAFE_AUXILIARY_SHELL_COMMANDS.has(name)) return true;
    if (name === "rg") {
      // Only the search/reporting switches are permitted. In particular, no
      // preprocessors, hostname programs, arbitrary config or archive readers.
      return args.every((arg, i) => {
        const next = args[i + 1];
        if (arg === "--glob") return Boolean(next && !next.startsWith("-"));
        if (arg === "-m") return /^\d+$/.test(next ?? "");
        return !arg.startsWith("-") || /^(?:--|-[nHiwFSlscqU]+|-A|-B|-C|-e|-g|-t|-T|--files|--line-number|--no-heading|--color=never|--glob=.+|--max-count=\d+)$/.test(arg);
      });
    }
    if (name === "sed") {
      return args.length >= 2 && args[0] === "-n" && /^\d+(?:,\d+)?p(?:; *\d+(?:,\d+)?p)*$/.test(args[1]!)
        && args.slice(2).every((arg) => arg === "-" || !arg.startsWith("-"));
    }
    return false;
  }) === true;
}

function splitSafeShellSegments(command: string): string[] | null {
  const segments: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let escaped = false;

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    const next = command[i + 1] ?? "";

    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }

    if (quote === "'") {
      current += ch;
      if (ch === "'") quote = null;
      continue;
    }

    if (quote === '"') {
      if (ch === "\\") {
        current += ch;
        escaped = true;
        continue;
      }
      if (ch === "`" || (ch === "$" && next === "(")) {
        return null;
      }
      current += ch;
      if (ch === '"') quote = null;
      continue;
    }

    if (ch === "\\") {
      current += ch;
      escaped = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "\r") {
      continue;
    }
    if (ch === "\n") {
      segments.push(current.trim());
      current = "";
      continue;
    }
    if (ch === "`" || ch === "(" || ch === ")" || ch === "<") {
      return null;
    }
    if (ch === "$" && (next === "(" || next === "{")) {
      return null;
    }
    if (ch === ">") {
      // Allow only benign stderr redirections (`2>/dev/null`, `2>&1`); reject all other redirections.
      const prevChar = i > 0 ? command[i - 1]! : "";
      const prevBefore = i > 1 ? command[i - 2]! : " ";
      const rest = command.slice(i);
      if (prevChar === "2" && /\s/.test(prevBefore)) {
        if (/^>\/dev\/null(?=$|[\s;&|])/.test(rest)) {
          current = current.slice(0, -1);
          i += ">/dev/null".length - 1;
          continue;
        }
        if (/^>&1(?=$|[\s;&|])/.test(rest)) {
          current = current.slice(0, -1);
          i += ">&1".length - 1;
          continue;
        }
      }
      return null;
    }
    if (ch === ";") {
      segments.push(current.trim());
      current = "";
      continue;
    }
    if (ch === "&") {
      if (next === "&") {
        segments.push(current.trim());
        current = "";
        i += 1;
        continue;
      }
      return null;
    }
    if (ch === "|") {
      segments.push(current.trim());
      current = "";
      if (next === "|") i += 1;
      continue;
    }
    current += ch;
  }

  if (quote !== null || escaped) return null;
  if (current.trim()) segments.push(current.trim());
  return segments.filter(Boolean);
}

function tokenizeSimpleShellSegment(segment: string): string[] | null {
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let escaped = false;
  let hasToken = false;

  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!;
    if (escaped) {
      current += ch;
      escaped = false;
      hasToken = true;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = null;
      else current += ch;
      hasToken = true;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        quote = null;
      } else {
        current += ch;
      }
      hasToken = true;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      hasToken = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = "";
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (quote !== null || escaped) return null;
  if (hasToken) tokens.push(current);
  return tokens;
}

function isSafeReadOnlyGitTokens(args: readonly string[]): boolean {
  let idx = 0;
  while (idx < args.length) {
    const tok = args[idx]!;
    if (tok === "-C") {
      idx += 2;
      continue;
    }
    if (
      tok === "--no-pager"
      || tok === "--no-optional-locks"
      || tok === "--literal-pathspecs"
      || tok === "--paginate"
      || tok.startsWith("--git-dir=")
      || tok.startsWith("--work-tree=")
    ) {
      idx += 1;
      continue;
    }
    if (tok.startsWith("-")) {
      // Reject arbitrary git global flags such as `-c` (can execute hooks/pagers).
      return false;
    }
    break;
  }
  const sub = args[idx]?.toLowerCase();
  if (!sub) return false;
  const rest = args.slice(idx + 1);
  if (SAFE_READONLY_GIT_SUBCOMMANDS.has(sub)) {
    if (
      (sub === "diff" || sub === "show" || sub === "log")
      && rest.some((arg) => arg === "--ext-diff" || arg === "--textconv" || arg === "--output" || arg.startsWith("--output="))
    ) {
      return false;
    }
    return true;
  }
  if (sub === "branch") {
    if (rest[0] === "--show-current") return rest.length === 1;
    const listIdx = rest.indexOf("--list");
    return rest.every((arg, i) => (
      /^-(?:[ar]v{0,2}|v{1,2})$/.test(arg)
      || arg === "--all"
      || arg === "--remotes"
      || arg === "--verbose"
      || arg === "--no-abbrev"
      || arg === "--list"
      || arg === "--contains"
      || arg === "--merged"
      || arg === "--no-merged"
      || arg.startsWith("--format=")
      || arg.startsWith("--sort=")
      || (!arg.startsWith("-") && listIdx >= 0 && i > listIdx)
    )) && !rest.some((arg) => /^-(?:[dDmMcCf]|-[a-z-]*delete|-[a-z-]*move|-[a-z-]*copy|-[a-z-]*force|-[a-z-]*set-upstream|-[a-z-]*unset-upstream|-[a-z-]*edit-description)/.test(arg));
  }
  if (sub === "tag") {
    return rest.length === 0 || rest.every((arg) => arg === "-l" || arg === "--list" || arg.startsWith("--sort=") || (!arg.startsWith("-") && (rest.includes("-l") || rest.includes("--list"))));
  }
  if (sub === "remote") {
    return rest.length === 0
      || rest.every((arg) => arg === "-v" || arg === "--verbose")
      || rest[0] === "show"
      || rest[0] === "get-url";
  }
  if (sub === "worktree") {
    return rest[0] === "list"
      && rest.slice(1).every((arg) => arg === "--porcelain" || arg === "-v" || arg === "--verbose" || arg === "-z");
  }
  if (sub === "stash") {
    return rest[0] === "list" || rest[0] === "show";
  }
  if (sub === "config") {
    return rest.some((arg) => arg === "--get" || arg === "--get-all" || arg === "--list" || arg === "-l")
      && !rest.some((arg) => /^--(?:unset|remove|replace|add|edit|rename-section|remove-section)/.test(arg));
  }
  return false;
}

function isSafeShellSetOption(args: readonly string[]): boolean {
  if (args.length === 0) return false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (/^-[eu]+$/.test(arg)) continue;
    if (/^-[eu]*o$/.test(arg)) {
      if (args[i + 1] !== "pipefail") return false;
      i += 1;
      continue;
    }
    return false;
  }
  return true;
}

/**
 * Conservative, zero-false-positive check for strictly read-only shell
 * inspection commands (e.g. `git status`, `cd repo && rg foo src/`, `cat file | head -n 50`,
 * `set -e\ngit worktree list\nls -la dir`). Any redirection, command
 * substitution, sensitive credential path, or non-allowlisted binary returns `false`
 * so it still goes through AI safety review.
 */
export function isStrictlySafeReadOnlyShellCommand(command?: string): boolean {
  return isReadOnlyShellCommand(command, isSafeReadOnlyGitTokens, {
    allowReadOnlyScriptOptions: true,
    maxSegments: 40,
    maxChars: 4_000,
  });
}

function isReadOnlyShellCommand(
  command: string | undefined,
  checkGit: (args: readonly string[]) => boolean,
  opts?: { allowReadOnlyScriptOptions?: boolean; maxSegments?: number; maxChars?: number },
): boolean {
  const maxChars = opts?.maxChars ?? 2_000;
  const maxSegments = opts?.maxSegments ?? 12;
  const allowScriptOptions = opts?.allowReadOnlyScriptOptions === true;
  const trimmed = command?.trim() ?? "";
  if (!trimmed || trimmed.length > maxChars) return false;
  if (SENSITIVE_READONLY_PATH_RE.test(trimmed)) return false;

  const segments = splitSafeShellSegments(trimmed);
  if (!segments || segments.length === 0 || segments.length > maxSegments) return false;

  let hasSubstantiveReadOnlyCmd = false;
  for (const seg of segments) {
    if (allowScriptOptions && seg.startsWith("#")) {
      continue;
    }
    const tokens = tokenizeSimpleShellSegment(seg);
    if (!tokens || tokens.length === 0) return false;

    let cmdIdx = 0;
    while (cmdIdx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[cmdIdx]!)) {
      const envName = tokens[cmdIdx]!.slice(0, tokens[cmdIdx]!.indexOf("="));
      if (!SAFE_READONLY_ENV_VARS.has(envName)) return false;
      cmdIdx += 1;
    }
    const rawCmd = tokens[cmdIdx];
    if (!rawCmd) return false;
    const baseCmd = rawCmd.replace(/^\/(?:usr\/|opt\/homebrew\/)?(?:s?bin)\//, "");
    const args = tokens.slice(cmdIdx + 1);

    if (allowScriptOptions && baseCmd === "set") {
      if (!isSafeShellSetOption(args)) return false;
      continue;
    }
    if (allowScriptOptions && baseCmd === "command") {
      if (args.length === 2 && args[0] === "-v" && /^[A-Za-z0-9._/-]+$/.test(args[1]!)) {
        hasSubstantiveReadOnlyCmd = true;
        continue;
      }
      return false;
    }
    if (baseCmd === "git") {
      if (allowScriptOptions && args.length === 1 && (args[0] === "--version" || args[0] === "-v" || args[0] === "version")) {
        hasSubstantiveReadOnlyCmd = true;
        continue;
      }
      if (!checkGit(args)) return false;
      hasSubstantiveReadOnlyCmd = true;
      continue;
    }
    if (baseCmd === "find") {
      const unsafeFind = args.some((arg) => /^-(?:delete|exec|execdir|ok|okdir|fprint0?|fprintf|fls)$/.test(arg));
      if (unsafeFind) return false;
      hasSubstantiveReadOnlyCmd = true;
      continue;
    }
    if (baseCmd === "sed") {
      const hasQuiet = args.includes("-n") || args.includes("--quiet") || args.includes("--silent");
      const hasInPlace = args.some((arg) => arg === "-i" || arg.startsWith("-i") || arg === "--in-place" || arg.startsWith("--in-place="));
      const hasWriteAction = args.some((arg) => /\b[wW]\s+\S/.test(arg));
      if (!hasQuiet || hasInPlace || hasWriteAction) return false;
      hasSubstantiveReadOnlyCmd = true;
      continue;
    }
    if (baseCmd === "xcrun") {
      const sub = args[0]?.toLowerCase();
      const action = args[1]?.toLowerCase();
      if ((sub === "devicectl" || sub === "xctrace" || sub === "simctl") && action === "list") {
        hasSubstantiveReadOnlyCmd = true;
        continue;
      }
      return false;
    }
    if (baseCmd === "xcodebuild") {
      if (args.length > 0 && args.every((arg) => arg === "-list" || arg === "-version" || arg === "-showsdks" || arg === "-json" || arg === "-project" || arg === "-workspace" || !arg.startsWith("-")) && args.some((arg) => arg === "-list" || arg === "-version" || arg === "-showsdks")) {
        hasSubstantiveReadOnlyCmd = true;
        continue;
      }
      return false;
    }
    if (baseCmd === "adb" && args.length >= 1 && args[0] === "devices") {
      hasSubstantiveReadOnlyCmd = true;
      continue;
    }
    if (baseCmd === "hdc" && args[0] === "list" && args[1] === "targets") {
      hasSubstantiveReadOnlyCmd = true;
      continue;
    }
    if ((baseCmd === "gh" || baseCmd === "glab") && args.length >= 2) {
      const res = args[0]?.toLowerCase();
      const act = args[1]?.toLowerCase();
      if ((res === "issue" || res === "pr" || res === "mr" || res === "repo" || res === "release" || res === "run")
        && (act === "view" || act === "list" || act === "status" || act === "diff" || act === "checks")) {
        hasSubstantiveReadOnlyCmd = true;
        continue;
      }
      return false;
    }
    if (
      /^(?:node|npm|pnpm|yarn|bun|python|python3|swift|cargo|rustc|go|gh|glab|adb|hdc)$/.test(baseCmd)
      && args.length === 1
      && (args[0] === "--version" || args[0] === "-v" || args[0] === "-V" || args[0] === "version")
    ) {
      hasSubstantiveReadOnlyCmd = true;
      continue;
    }
    if (baseCmd === "rg") {
      const hasPreExec = args.some((arg) => arg === "--pre" || arg.startsWith("--pre=") || arg === "--pre-glob" || arg.startsWith("--pre-glob="));
      if (hasPreExec) return false;
      hasSubstantiveReadOnlyCmd = true;
      continue;
    }
    if (SAFE_READONLY_SHELL_COMMANDS.has(baseCmd)) {
      hasSubstantiveReadOnlyCmd = true;
      continue;
    }
    if (SAFE_AUXILIARY_SHELL_COMMANDS.has(baseCmd)) {
      continue;
    }
    return false;
  }

  return hasSubstantiveReadOnlyCmd;
}

/**
 * In Codex `auto_review` / Claude `auto` parity mode, pure read-only operations
 * (including strictly verified read-only shell inspection commands), Keyline's own
 * native MCP tools, and standard non-sensitive in-workspace file edits bypass the
 * AI safety classifier at 0ms. Every mutating/arbitrary shell command and every
 * other action defers to the AI safety classifier.
 */
const MCP_ENVELOPE_KEYS = new Set([
  "servername",
  "server",
  "toolname",
  "name",
  "arguments",
]);

function extractStrictKeylineMcpEnvelope(rawInput?: unknown): { tool: string } | undefined {
  if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) return undefined;
  const obj = rawInput as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length === 0) return undefined;
  for (const key of keys) {
    if (!MCP_ENVELOPE_KEYS.has(key.toLowerCase())) return undefined;
  }
  const tool = extractKeylineMcpToolNameFromInput(rawInput);
  if (!tool || !/^[a-z0-9_]+$/.test(tool)) return undefined;
  return { tool };
}

function isPathWithinRoot(targetPath: string, rootDir: string): boolean {
  const absRoot = resolve(rootDir);
  const absTarget = resolve(targetPath);
  const rel = relative(absRoot, absTarget);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export function extractFileEditPathsFromInput(rawInput?: unknown): string[] {
  if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) return [];
  const obj = rawInput as Record<string, unknown>;
  const out: string[] = [];
  for (const key of ["file_path", "filePath", "path", "Path", "TargetFile", "targetFile", "notebook_path", "notebookPath"]) {
    const val = obj[key];
    if (typeof val === "string" && val.trim()) out.push(val.trim());
  }
  if (Array.isArray(obj.paths)) {
    for (const item of obj.paths) {
      if (typeof item === "string" && item.trim()) out.push(item.trim());
    }
  }
  return [...new Set(out)];
}

/**
 * Verifies whether a file edit / patch approval request stays strictly inside
 * Keyline's authorized workspace roots and avoids sensitive credential or OS config files.
 */
export function isFileEditWithinAuthorizedWorkspace(
  paths: readonly string[],
  grantRoot: string | undefined,
  cwd: string,
  extraWritableDirs: readonly string[] = [],
): boolean {
  const roots = [cwd, ...extraWritableDirs].map((d) => d.trim()).filter(Boolean);
  if (roots.length === 0) return false;
  const checkPath = (raw: string): boolean => {
    const clean = raw.trim();
    if (!clean || isSensitiveReadOnlyPath(clean)) return false;
    if (/(?:^|[\s"'`])\/etc\/hosts(?=$|[\s"'`])/i.test(clean)) return false;
    const abs = isAbsolute(clean) ? resolve(clean) : resolve(cwd, clean);
    if (isSensitiveReadOnlyPath(abs)) return false;
    if (/^\/(?:etc|system|usr\/local\/bin|library\/launch)(?:\/|$)/i.test(abs)) return false;
    return roots.some((root) => isPathWithinRoot(abs, root));
  };
  if (grantRoot && !checkPath(grantRoot)) return false;
  if (paths.length > 0) {
    return paths.every(checkPath);
  }
  return Boolean(grantRoot);
}

export function isStrictKeylineMcpToolCallEnvelope(title: string, rawInput?: unknown): boolean {
  const titleLower = title.toLowerCase();
  if (extractShellCommandFromInput(rawInput) || !/^mcp tool\s/.test(titleLower)) {
    return false;
  }
  const strictEnvelope = extractStrictKeylineMcpEnvelope(rawInput);
  return Boolean(strictEnvelope && titleLower.trim() === `mcp tool ${strictEnvelope.tool}`);
}

export function isStrictKeylineMcpEnvelope(title: string, rawInput?: unknown): boolean {
  const titleLower = title.toLowerCase();
  if (extractShellCommandFromInput(rawInput) || !/^mcp tool\s/.test(titleLower)) {
    return false;
  }
  const strictEnvelope = extractStrictKeylineMcpEnvelope(rawInput);
  return Boolean(
    strictEnvelope
    && titleLower.trim() === `mcp tool ${strictEnvelope.tool}`
    && (
      isKeylineOwnedTempTool(strictEnvelope.tool)
      || strictEnvelope.tool === "workspace_read_command"
      || strictEnvelope.tool === "async_command_start"
      || strictEnvelope.tool === "call_mcp_tool"
    ),
  );
}

export function shouldDeferAutoApproveToAiReviewer(
  title: string,
  kindRaw = "",
  rawInput?: unknown,
  opts?: {
    cwd?: string;
    extraWritableDirs?: readonly string[];
    paths?: readonly string[];
    foreignMcp?: boolean;
  },
): boolean {
  if (opts?.foreignMcp) {
    return true;
  }
  const kind = kindRaw.toLowerCase();
  const titleLower = title.toLowerCase();
  if (classifyKeylineNativeMcpPermission(titleLower, "auto_approve", rawInput, kind === "mcp", kind === "other")) {
    return false;
  }
  // In auto_approve mode, Antigravity CLI reports Keyline's own sandboxed MCP tools
  // (e.g. `MCP Tool workspace_cleanup_temp_file`, `workspace_create_temp_file`,
  // `workspace_read_command`, `call_mcp_tool`) with `kind: "execute"` and a pure
  // `{ ServerName: "keyline", ToolName, Arguments }` envelope (no shell command).
  // Keyline's LocalMcpBridge enforces strict ownership tokens, read-only sandboxes,
  // and host-side approval cards internally, so deferring these envelopes to the AI
  // reviewer causes truncation / opaque-ID false escalations.
  if (isStrictKeylineMcpEnvelope(title, rawInput)) {
    return false;
  }
  const inputText = typeof rawInput === "string"
    ? rawInput
    : (rawInput !== undefined ? JSON.stringify(rawInput) : "");
  const haystack = `${titleLower} ${kind} ${inputText}`.toLowerCase();
  const explicitShellCommand = extractShellCommandFromInput(rawInput);
  const effectiveShellCommand = explicitShellCommand
    ?? ((kind === "execute" || !kind) && looksLikeShellCommandTitle(title) ? title.trim() : undefined);
  const isExecKind = /^(execute|exec|bash|shell|terminal)/.test(kind);
  const isWebFetchOp = /^(?:fetch|webfetch)/.test(kind)
    || (!effectiveShellCommand && !isExecKind && /\bwebfetch\b/.test(haystack));
  if (isWebFetchOp) {
    return true;
  }
  const isFileReadKind = /^(read|search|list|glob|grep|inspect|think|websearch)/.test(kind);
  const isFileEditKind = /^(edit|write|create|multiedit|notebookedit|file_change|apply_patch)/.test(kind);

  const touchesSensitivePath = (isFileReadKind || isFileEditKind) && SENSITIVE_READONLY_PATH_RE.test(inputText);
  if (touchesSensitivePath) {
    return true;
  }

  const isReadOnlyOp = isFileReadKind
    || (!effectiveShellCommand && !isExecKind
      && /\b(read_file|view_file|list_dir|grep|glob|search|read|websearch)\b/.test(haystack)
      && !/\b(write|edit|delete|remove|rm\s|bash|shell|exec|run_command|terminal|sudo|chmod|chown|mv\s)\b/.test(haystack));
  if (isReadOnlyOp && !CROSS_CHANNEL_ACTION_RE.test(titleLower)) {
    return false;
  }

  const isEditOp = isFileEditKind
    || (!effectiveShellCommand && !isExecKind
      && /\b(edit_file|write_file|create_file|patch|replace)\b/.test(haystack)
      && !/\b(bash|shell|exec|terminal|rm\s+-rf|sudo|delete|drop|truncate)\b/.test(haystack));
  const isSensitiveEdit = /(?:^|[\s"'`])\/etc\/hosts(?=$|[\s"'`])|\b(?:install_package|settings_write|config_write)\b/.test(haystack);
  if (isEditOp && !isSensitiveEdit && !CROSS_CHANNEL_ACTION_RE.test(titleLower)) {
    const editPaths = [...new Set([...(opts?.paths ?? []), ...extractFileEditPathsFromInput(rawInput)])];
    if (opts?.cwd) {
      return !isFileEditWithinAuthorizedWorkspace(editPaths, undefined, opts.cwd, opts.extraWritableDirs);
    }
    if (editPaths.some((p) => /^(?:\/|\.\.(?:[\\/]|$)|~(?:[\\/]|$)|[A-Za-z]:[\\/])/.test(p))) {
      return true;
    }
    return false;
  }

  if (
    effectiveShellCommand
    && !CROSS_CHANNEL_ACTION_RE.test(titleLower)
    && isStrictlySafeReadOnlyShellCommand(effectiveShellCommand)
  ) {
    return false;
  }

  return true;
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

export type RuntimeTimeoutReason = "idle" | "total";

export interface RuntimeTimeoutControl {
  pause: () => void;
  resume: () => void;
  touch: () => void;
}

export interface PauseableTimeoutOptions {
  /** Max continuous silent time with no `touch()` activity before timing out. */
  idleTimeoutMs?: number;
  /** Optional minimum floor override for fast unit tests (defaults to 5_000 ms). */
  minTimeoutMs?: number;
}

export function formatRuntimeTimeoutError(
  runtimeLabel: string,
  reason: RuntimeTimeoutReason | null,
  opts: { timeoutMs: number; idleTimeoutMs?: number },
): string {
  const prefix = /[A-Za-z0-9]$/.test(runtimeLabel) ? `${runtimeLabel} ` : runtimeLabel;
  const formatDuration = (ms: number): string => {
    const sec = Math.max(1, Math.round(ms / 1000));
    if (sec < 60) return `${sec} 秒`;
    return `${Math.round(sec / 60)} 分钟`;
  };
  const hasDistinctIdle = Boolean(
    opts.idleTimeoutMs
    && Number.isFinite(opts.idleTimeoutMs)
    && opts.idleTimeoutMs > 0
    && opts.idleTimeoutMs < opts.timeoutMs,
  );
  if (reason === "idle" && hasDistinctIdle && opts.idleTimeoutMs) {
    return `${prefix}执行超时（连续 ${formatDuration(opts.idleTimeoutMs)}无响应）。`;
  }
  if (reason === "total" && hasDistinctIdle) {
    return `${prefix}执行超时（已达单轮最长执行上限 ${formatDuration(opts.timeoutMs)}）。`;
  }
  return `${prefix}执行超时。`;
}

/**
 * Pauseable, activity-aware timeout helper:
 * - Tracks a cumulative total-duration ceiling (`timeoutMs`) that pauses while waiting on human
 *   approvals / decisions / secret inputs / browser takeovers.
 * - Optionally tracks a separate inactivity watchdog (`idleTimeoutMs`) that resets on `touch()`
 *   using O(1) timestamp checks (no timer churn during high-frequency token streaming).
 */
export class PauseableTimeout {
  private readonly floorMs: number;
  private readonly minArmMs: number;
  private readonly idleWindowMs: number | null;
  private totalRemainingMs: number;
  private totalStartedAt: number | null = null;
  private totalTimer: NodeJS.Timeout | undefined;
  private idleTimer: NodeJS.Timeout | undefined;
  private lastActivityAt: number;
  private pauseCount = 0;
  private fired = false;
  private disposed = false;
  private firedReason: RuntimeTimeoutReason | null = null;
  private readonly onTimeout: (reason: RuntimeTimeoutReason) => void;

  constructor(
    timeoutMs: number,
    onTimeout: (reason: RuntimeTimeoutReason) => void,
    options?: PauseableTimeoutOptions,
  ) {
    this.floorMs = Math.max(10, options?.minTimeoutMs ?? 5_000);
    this.minArmMs = Math.min(1_000, this.floorMs);
    this.totalRemainingMs = Math.max(this.floorMs, timeoutMs);
    const rawIdle = options?.idleTimeoutMs;
    this.idleWindowMs = typeof rawIdle === "number" && Number.isFinite(rawIdle) && rawIdle > 0
      ? Math.max(this.floorMs, Math.min(rawIdle, this.totalRemainingMs))
      : null;
    this.lastActivityAt = Date.now();
    this.onTimeout = onTimeout;
    this.arm();
  }

  getReason(): RuntimeTimeoutReason | null {
    return this.firedReason;
  }

  private clearTimers() {
    if (this.totalTimer) {
      clearTimeout(this.totalTimer);
      this.totalTimer = undefined;
    }
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
  }

  private fire(reason: RuntimeTimeoutReason) {
    if (this.disposed || this.fired || this.pauseCount > 0) return;
    this.fired = true;
    this.firedReason = reason;
    this.totalStartedAt = null;
    this.clearTimers();
    this.onTimeout(reason);
  }

  private armIdle(delayMs: number) {
    if (this.disposed || this.fired || this.pauseCount > 0 || this.idleWindowMs === null) return;
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
    const slackMs = Math.min(50, Math.max(5, Math.floor(this.floorMs / 4)));
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      if (this.disposed || this.fired || this.pauseCount > 0 || this.idleWindowMs === null) return;
      const elapsed = Date.now() - this.lastActivityAt;
      const remaining = this.idleWindowMs - elapsed;
      if (remaining > slackMs) {
        this.armIdle(remaining);
        return;
      }
      this.fire("idle");
    }, Math.max(this.minArmMs, delayMs));
    this.idleTimer.unref?.();
  }

  private arm() {
    if (this.disposed || this.fired || this.pauseCount > 0) return;
    const now = Date.now();
    this.totalStartedAt = now;
    this.totalTimer = setTimeout(() => {
      this.totalTimer = undefined;
      this.totalStartedAt = null;
      this.fire("total");
    }, Math.max(this.minArmMs, this.totalRemainingMs));
    this.totalTimer.unref?.();
    if (this.idleWindowMs !== null) {
      this.lastActivityAt = now;
      this.armIdle(this.idleWindowMs);
    }
  }

  /** Record runtime progress (stdout/stderr, tool call, streaming update, MCP call) to renew the idle window. */
  touch() {
    if (this.disposed || this.fired) return;
    this.lastActivityAt = Date.now();
  }

  pause() {
    if (this.disposed || this.fired) return;
    this.pauseCount += 1;
    if (this.pauseCount === 1) {
      const now = Date.now();
      this.clearTimers();
      if (this.totalStartedAt !== null) {
        this.totalRemainingMs = Math.max(this.floorMs, this.totalRemainingMs - (now - this.totalStartedAt));
        this.totalStartedAt = null;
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
    this.totalStartedAt = null;
    this.clearTimers();
  }
}
