import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parseShellStatements } from "./approval-command-inspector.ts";
import {
  boundText,
  type ActiveSpacePeerCall,
  type ApprovalDecisionResult,
  type SpacePeerAuditVerdict,
  type SpacePeerCaptureResult,
  type SpacePeerExecResult,
  type SpacePeerReadResult,
} from "./protocol.ts";
import {
  isExternalSendShellCommand,
  isPublicPublishOrBroadcastShellCommand,
} from "./runtime-permissions.ts";
import { checkShellCommandHardRedline, classifyDestructiveCommandRisk } from "./shell-rm-risk.ts";
import {
  resolveAndPinPeerPublicKey,
  SpacePeerNonceCache,
  verifySpacePeerRequest,
  type TrustedPeerKeyMap,
} from "./space-peer-crypto.ts";
import { sanitizeTextForShare, type SanitizationFinding } from "./template-pack.ts";
import type { AgentStore } from "./store.ts";

const MAX_EXEC_OUTPUT_BYTES = 32 * 1024;
const MAX_READ_BYTES = 64 * 1024;
const MAX_READ_LINES = 400;
const MAX_CAPTURE_FILE_BYTES = 8 * 1024 * 1024;
const DEFAULT_EXEC_TIMEOUT_SEC = 60;
const MAX_EXEC_TIMEOUT_SEC = 600;
const ASYNC_JOB_RETENTION_MS = 30 * 60_000;

const ALLOWED_CAPTURE_EXTS = new Map<string, string>([
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".webp", "image/webp"],
  [".gif", "image/gif"],
  [".log", "text/plain; charset=utf-8"],
  [".txt", "text/plain; charset=utf-8"],
  [".md", "text/markdown; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".csv", "text/csv; charset=utf-8"],
  [".html", "text/html; charset=utf-8"],
  [".pdf", "application/pdf"],
  [".zip", "application/zip"],
]);

const SENSITIVE_DIR_SEGMENTS = new Set([".ssh", ".aws", ".gnupg", ".kube", "keychains"]);
const SENSITIVE_FILE_EXACT = new Set([
  ".env",
  ".npmrc",
  ".pypirc",
  ".netrc",
  ".dockerconfigjson",
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
  "id_dsa",
  "credentials",
  "credentials.json",
  "service-account.json",
]);
const SENSITIVE_FILE_EXTS = new Set([".pem", ".p12", ".pfx", ".key", ".jks", ".keystore", ".kdbx"]);
const SAFE_ENV_TEMPLATE_RE = /^\.env\.(?:example|sample|template|dist|schema)$/i;

const PEER_EXTRA_HARD_REDLINE_RE =
  /(?:\b(?:sudo|su|doas|shutdown|reboot|halt|poweroff|mkfs|fdisk|diskutil\s+erase|launchctl\s+(?:unload|remove|bootout))\b|\bsecurity\s+(?:find-(?:generic|internet)-password|dump-keychain|export|delete-keychain|unlock-keychain)\b|(?:~\/|\/Users\/[^/\s]+\/|C:\\Users\\[^\\\s]+\\)(?:\.ssh|\.aws|\.gnupg|Library\/Keychains)\b|\bcurl\b[^\n|]*\|\s*(?:ba|z)?sh\b|\bwget\b[^\n|]*\|\s*(?:ba|z)?sh\b)/i;

const PEER_APPROVAL_REQUIRED_RE =
  /(?:\bgit\s+(?:push|reset\s+--hard|clean\s+-[a-z]*f|branch\s+-D|tag\s+-d)\b|\bnpm\s+publish\b|\bcargo\s+publish\b|\bdocker\s+push\b|\bgh\s+(?:release|pr\s+(?:create|merge|close)|issue\s+create)\b|\bglab\s+mr\s+(?:create|merge)\b|\b(?:rm|rmdir|del|erase|Remove-Item)\b|\b(?:ssh|scp|rsync|sftp)\b|\b(?:chmod|chown|icacls|reg\s+(?:add|delete)|sc\s+(?:create|delete|stop))\b)/i;

export class SpacePeerExecError extends Error {
  readonly code: string;
  readonly verdict: SpacePeerAuditVerdict;

  constructor(
    code: string,
    message: string,
    verdict: SpacePeerAuditVerdict = "error",
  ) {
    super(message);
    this.name = "SpacePeerExecError";
    this.code = code;
    this.verdict = verdict;
  }
}

export function isSensitiveSpaceRelPath(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
  const segments = normalized.split("/").filter(Boolean);
  for (const seg of segments) {
    const lower = seg.toLowerCase();
    if (SENSITIVE_DIR_SEGMENTS.has(lower)) return true;
  }
  const base = (segments[segments.length - 1] ?? "").toLowerCase();
  if (!base) return false;
  if (SAFE_ENV_TEMPLATE_RE.test(base)) return false;
  if (SENSITIVE_FILE_EXACT.has(base)) return true;
  if (base.startsWith(".env.")) return true;
  if (base.startsWith("id_rsa.") || base.startsWith("id_ed25519.")) return true;
  if (/(?:^|[._-])(?:secret|credential|private[_-]?key)(?:[._-]|$)/i.test(base) && /\.(?:json|ya?ml|toml|ini|conf|txt)$/i.test(base)) {
    return true;
  }
  const ext = extname(base);
  if (ext && SENSITIVE_FILE_EXTS.has(ext)) return true;
  return false;
}

export function resolveSafeSpacePath(
  localCwd: string,
  rawRelPath?: string,
  opts?: { mustExist?: boolean; rejectSensitive?: boolean },
): { realRoot: string; resolvedPath: string; relPath: string } {
  const cleanRoot = localCwd.trim();
  if (!cleanRoot || !existsSync(cleanRoot)) {
    throw new SpacePeerExecError("SPACE_CWD_MISSING", "本机尚未绑定有效的空间目录。", "denied_path");
  }
  const realRoot = realpathSync(cleanRoot);
  const rawRel = (rawRelPath ?? "").trim();
  if (!rawRel || rawRel === ".") {
    return { realRoot, resolvedPath: realRoot, relPath: "." };
  }
  if (rawRel.includes("\0") || isAbsolute(rawRel) || /^[A-Za-z]:/.test(rawRel) || rawRel.startsWith("\\\\")) {
    throw new SpacePeerExecError("PATH_OUTSIDE_SPACE", "仅允许访问当前空间目录内的相对路径，已拦截绝对路径。", "denied_path");
  }
  const normalizedParts = rawRel.replace(/\\/g, "/").split("/");
  if (normalizedParts.some((seg) => seg === "..")) {
    throw new SpacePeerExecError("PATH_TRAVERSAL_BLOCKED", "检测到路径穿越（..），已拦截访问。", "denied_path");
  }

  const candidate = resolve(realRoot, rawRel);
  if (candidate !== realRoot && !candidate.startsWith(realRoot + sep)) {
    throw new SpacePeerExecError("PATH_OUTSIDE_SPACE", "目标路径超出空间目录边界，已拦截。", "denied_path");
  }
  if (opts?.mustExist !== false && !existsSync(candidate)) {
    throw new SpacePeerExecError("PATH_NOT_FOUND", `空间目录内不存在路径：${rawRel}`, "denied_path");
  }

  // Symlink escape defense: verify realpath stays inside realRoot
  let realTarget = candidate;
  if (existsSync(candidate)) {
    realTarget = realpathSync(candidate);
    if (realTarget !== realRoot && !realTarget.startsWith(realRoot + sep)) {
      throw new SpacePeerExecError("SYMLINK_ESCAPE_BLOCKED", "检测到软链接指向空间目录之外，已拦截访问。", "denied_path");
    }
  } else {
    // Even if target doesn't exist yet, verify existing parent doesn't escape via symlink
    const parent = resolve(candidate, "..");
    if (existsSync(parent)) {
      const realParent = realpathSync(parent);
      if (realParent !== realRoot && !realParent.startsWith(realRoot + sep)) {
        throw new SpacePeerExecError("SYMLINK_ESCAPE_BLOCKED", "父目录软链接逃逸出空间根目录，已拦截。", "denied_path");
      }
    }
  }

  const relNormalized = relative(realRoot, realTarget).replace(/\\/g, "/") || ".";
  if (opts?.rejectSensitive && (isSensitiveSpaceRelPath(rawRel) || isSensitiveSpaceRelPath(relNormalized))) {
    throw new SpacePeerExecError(
      "SENSITIVE_FILE_BLOCKED",
      `拒绝跨设备读取敏感凭据或密钥文件：${relNormalized}`,
      "denied_path",
    );
  }
  return { realRoot, resolvedPath: realTarget, relPath: relNormalized };
}

export type SpacePeerCommandPolicyVerdict =
  | { action: "allow" }
  | { action: "require_approval"; reason: string }
  | { action: "hard_deny"; reason: string };

function extractShellPathCandidates(rawToken: string): string[] {
  const cleaned = rawToken.trim().replace(/^[<>&0-9]+/, "").replace(/^['"`]+|['"`]+$/g, "");
  if (!cleaned) return [];
  const results = [cleaned];
  const eqIdx = cleaned.indexOf("=");
  if (eqIdx > 0 && eqIdx < cleaned.length - 1) {
    const rhs = cleaned.slice(eqIdx + 1).replace(/^['"`]+|['"`]+$/g, "");
    if (rhs) results.push(rhs);
  }
  return results;
}

export function buildSafePeerChildEnv(spaceKey: string, extra?: Record<string, string>): Record<string, string> {
  const safeEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (/^(?:CI|KEYLINE_.*SECRET|KEYLINE_.*TOKEN|OPENAI_API_KEY|ANTHROPIC_API_KEY|GEMINI_API_KEY|GOOGLE_API_KEY|AWS_SECRET_ACCESS_KEY|AWS_SESSION_TOKEN|GITHUB_TOKEN|GITLAB_TOKEN|PRIVATE_TOKEN|NPM_TOKEN|DOCKER_PASSWORD)$/i.test(k)) {
      continue;
    }
    safeEnv[k] = v;
  }
  safeEnv.KEYLINE_SPACE_PEER_EXEC = "1";
  safeEnv.KEYLINE_SPACE_KEY = spaceKey;
  if (extra) {
    for (const [k, v] of Object.entries(extra)) safeEnv[k] = v;
  }
  return safeEnv;
}

export function killChildProcessTree(child: ChildProcess | undefined): void {
  if (!child) return;
  const pid = child.pid;
  if (process.platform === "win32" && typeof pid === "number" && pid > 0) {
    try {
      const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
      killer.unref();
    } catch { /* ignore */ }
    try { child.kill(); } catch { /* ignore */ }
    return;
  }
  if (typeof pid === "number" && pid > 0) {
    try {
      process.kill(-pid, "SIGTERM");
    } catch {
      try { child.kill("SIGTERM"); } catch { /* ignore */ }
    }
    const forceTimer = setTimeout(() => {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        try { child.kill("SIGKILL"); } catch { /* ignore */ }
      }
    }, 1_500);
    forceTimer.unref();
    return;
  }
  try { child.kill("SIGTERM"); } catch { /* ignore */ }
}

export function inspectSpacePeerCommand(
  command: string,
  realCwd: string,
  execPolicy?: Record<string, unknown>,
): SpacePeerCommandPolicyVerdict {
  const trimmed = command.trim();
  if (!trimmed) {
    return { action: "hard_deny", reason: "命令不能为空。" };
  }
  if (trimmed.length > 8_000) {
    return { action: "hard_deny", reason: "单条远程协同命令长度超过 8000 字符上限。" };
  }
  if (PEER_EXTRA_HARD_REDLINE_RE.test(trimmed)) {
    return { action: "hard_deny", reason: "命令命中跨设备协同硬安全红线（提权、钥匙串/私钥访问或管道执行远程脚本），已硬拦截。" };
  }
  const hard = checkShellCommandHardRedline(trimmed, { cwd: realCwd });
  if (hard.blocked) {
    return { action: "hard_deny", reason: hard.reason || "命令命中本机硬安全红线，禁止远程协同执行。" };
  }

  // Inspect tokens for sensitive credential/key files FIRST (hard deny consistent with read/capture)
  const parsed = parseShellStatements(trimmed);
  const rawTokens: string[] = [];
  for (const stmt of parsed.statements) {
    for (const tok of stmt.tokens) {
      if (tok.text.trim()) rawTokens.push(tok.text.trim());
    }
  }
  if (rawTokens.length === 0) {
    rawTokens.push(...trimmed.split(/\s+/).filter(Boolean));
  }
  for (const rawTok of rawTokens) {
    for (const candidate of extractShellPathCandidates(rawTok)) {
      const normalized = candidate.replace(/\\/g, "/").replace(/^\.\//, "");
      if (isSensitiveSpaceRelPath(normalized)) {
        return {
          action: "hard_deny",
          reason: `命令涉及敏感凭据或密钥文件（${boundText(candidate, 80)}），禁止协同访问。`,
        };
      }
    }
  }

  if (execPolicy?.requireApprovalAll === true) {
    return { action: "require_approval", reason: "本空间已配置所有远程协同命令均需人工审批。" };
  }
  const risk = classifyDestructiveCommandRisk(trimmed, { cwd: realCwd });
  if (risk.level === "high_risk") {
    return { action: "require_approval", reason: "检测到高危或破坏性命令，需在本机或已登录设备确认审批。" };
  }
  if (isExternalSendShellCommand(trimmed) || isPublicPublishOrBroadcastShellCommand(trimmed)) {
    return { action: "require_approval", reason: "检测到对外发送或公开发布命令，需明确审批后方可执行。" };
  }
  if (PEER_APPROVAL_REQUIRED_RE.test(trimmed)) {
    return { action: "require_approval", reason: "检测到变更远端仓库、删除文件或系统配置操作，需审批确认。" };
  }

  // Check for parent traversal or explicit paths outside realCwd (with strict '/' boundary)
  const rootPrefix = realCwd.replace(/\\/g, "/").replace(/\/+$/, "");
  for (const rawTok of rawTokens) {
    for (const candidate of extractShellPathCandidates(rawTok)) {
      if (candidate.includes("../") || candidate === ".." || candidate.includes("..\\")) {
        return { action: "require_approval", reason: `命令包含相对父目录引用（${boundText(candidate, 80)}），需审批确认。` };
      }
      if (
        candidate === "~"
        || candidate.startsWith("~/")
        || candidate.startsWith("~\\")
        || /(?:^|\/)(?:\$HOME|\$\{HOME\}|%USERPROFILE%)(?:$|\/|\\)/.test(candidate)
      ) {
        return { action: "require_approval", reason: `命令引用了用户主目录路径（${boundText(candidate, 80)}），需审批确认。` };
      }
      const norm = candidate.replace(/\\/g, "/");
      const isPosixAbs = norm.startsWith("/") && norm !== "/dev/null" && !/^\/[A-Za-z0-9_.-]+\/[gimsuy]*$/.test(norm);
      const isWinAbs = /^[A-Za-z]:\//.test(norm);
      if (isPosixAbs || isWinAbs) {
        const insideSpace = norm === rootPrefix || norm.startsWith(`${rootPrefix}/`);
        if (!insideSpace) {
          return { action: "require_approval", reason: `命令引用了空间目录外的绝对路径（${boundText(candidate, 80)}），需审批确认。` };
        }
      }
    }
  }
  return { action: "allow" };
}

function truncateTailUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const buf = Buffer.from(text, "utf8");
  if (buf.byteLength <= maxBytes) return { text, truncated: false };
  const tail = buf.subarray(buf.byteLength - maxBytes).toString("utf8");
  return { text: `...[truncated ${buf.byteLength - maxBytes} bytes]...\n${tail}`, truncated: true };
}

export function redactPeerText(text: string, label: string): { text: string; redactedCount: number } {
  if (!text) return { text: "", redactedCount: 0 };
  const findings: SanitizationFinding[] = [];
  const res = sanitizeTextForShare(text, label, findings);
  return { text: res.text, redactedCount: res.redactedCount };
}

interface RunningAsyncPeerJob {
  jobId: string;
  idempotencyKey?: string;
  spaceKey: string;
  callerDeviceId: string;
  callerDeviceName: string;
  command: string;
  relCwd: string;
  status: "running" | "completed" | "failed" | "timed_out" | "aborted";
  startedAt: number;
  finishedAt?: number;
  child?: ChildProcess;
  result?: SpacePeerExecResult;
}

export interface SpacePeerExecutorDeps {
  store: AgentStore;
  getLocalDeviceInfo: () => { deviceId: string; deviceName: string; os: string; arch: string };
  getLocalCapabilities: () => { engines: string[]; toolchains: string[] };
  getTrustedCloudDevice: (deviceId: string) => { deviceId: string; name: string; publicKey?: string; online: boolean; isWebClient?: boolean } | undefined;
  requestLocalApproval: (input: {
    spaceKey: string;
    spaceName: string;
    callerDeviceId: string;
    callerDeviceName: string;
    rootTaskId?: string;
    title: string;
    summary: string;
    detail: Record<string, unknown>;
  }) => Promise<ApprovalDecisionResult>;
  captureBrowserScreenshot?: (tabId?: string) => Promise<{ name: string; mimeType: string; data: Buffer }>;
  onActiveCallsChanged?: (calls: ActiveSpacePeerCall[]) => void;
  onRemoteExecToggled?: (spaceKey?: string) => void;
  verifySignatures?: boolean;
}

export class SpacePeerExecutor {
  private readonly deps: SpacePeerExecutorDeps;
  private readonly nonceCache = new SpacePeerNonceCache();
  private readonly activeCalls = new Map<string, { call: ActiveSpacePeerCall; abort: () => void }>();
  private readonly pendingApprovals = new Map<string, { spaceKey: string; abort: () => void }>();
  private readonly asyncJobs = new Map<string, RunningAsyncPeerJob>();
  private readonly idempotencyIndex = new Map<string, string>();
  private stopGeneration = 0;

  constructor(deps: SpacePeerExecutorDeps) {
    this.deps = deps;
  }

  listActiveCalls(): ActiveSpacePeerCall[] {
    return Array.from(this.activeCalls.values()).map((entry) => entry.call);
  }

  private emitActiveCalls(): void {
    this.deps.onActiveCallsChanged?.(this.listActiveCalls());
  }

  private readTrustedKeyMap(): TrustedPeerKeyMap {
    return this.deps.store.workspace.getWorkspaceSettingJson<TrustedPeerKeyMap>("space_peer_trusted_pubkeys_v1") ?? {};
  }

  private writeTrustedKeyMap(next: TrustedPeerKeyMap): void {
    this.deps.store.workspace.setWorkspaceSettingJson("space_peer_trusted_pubkeys_v1", next);
  }

  resetTrustedPeerPublicKey(deviceId: string): boolean {
    const clean = deviceId.trim();
    const map = { ...this.readTrustedKeyMap() };
    if (!map[clean]) return false;
    delete map[clean];
    this.writeTrustedKeyMap(map);
    return true;
  }

  private sweepOldAsyncJobs(now = Date.now()): void {
    for (const [id, job] of this.asyncJobs.entries()) {
      if (job.finishedAt && now - job.finishedAt > ASYNC_JOB_RETENTION_MS) {
        this.asyncJobs.delete(id);
        if (job.idempotencyKey) {
          this.idempotencyIndex.delete(`${job.spaceKey}:${job.idempotencyKey}`);
        }
      }
    }
  }

  emergencyStop(opts?: { spaceKey?: string; disableRemoteExec?: boolean }): {
    abortedCalls: number;
    abortedJobs: number;
    disabledBindings: number;
  } {
    const targetSpace = opts?.spaceKey?.trim().toLowerCase();
    this.stopGeneration += 1;
    // Disable allowRemoteExec FIRST so any concurrent post-approval recheck sees false immediately
    const disabledBindings = opts?.disableRemoteExec !== false
      ? this.deps.store.workspace.disableLocalSpaceRemoteExec(opts?.spaceKey)
      : 0;
    let abortedCalls = 0;
    for (const [approvalId, pending] of [...this.pendingApprovals.entries()]) {
      if (targetSpace && pending.spaceKey.toLowerCase() !== targetSpace) continue;
      abortedCalls += 1;
      try { pending.abort(); } catch { /* ignore */ }
      this.pendingApprovals.delete(approvalId);
    }
    for (const [callId, entry] of [...this.activeCalls.entries()]) {
      if (targetSpace && entry.call.spaceKey.toLowerCase() !== targetSpace) continue;
      abortedCalls += 1;
      try {
        entry.abort();
      } catch { /* ignore */ }
      this.activeCalls.delete(callId);
    }
    let abortedJobs = 0;
    for (const job of this.asyncJobs.values()) {
      if (job.status !== "running") continue;
      if (targetSpace && job.spaceKey.toLowerCase() !== targetSpace) continue;
      abortedJobs += 1;
      job.status = "aborted";
      job.finishedAt = Date.now();
      killChildProcessTree(job.child);
    }
    this.emitActiveCalls();
    if (disabledBindings > 0) {
      this.deps.onRemoteExecToggled?.(opts?.spaceKey);
    }
    return { abortedCalls, abortedJobs, disabledBindings };
  }

  async handleInboundPeerRpc(req: {
    reqId: string;
    sourceDeviceId: string;
    sourceDeviceName: string;
    method: string;
    args: Record<string, unknown>;
  }): Promise<unknown> {
    const startedAt = Date.now();
    this.sweepOldAsyncJobs(startedAt);
    const local = this.deps.getLocalDeviceInfo();
    const method = req.method.trim();
    const callerDeviceId = req.sourceDeviceId.trim();
    const callerDeviceName = req.sourceDeviceName.trim() || callerDeviceId;

    // Defense 1A: same-account trusted desktop device check
    if (!callerDeviceId || callerDeviceId === local.deviceId || callerDeviceId === "keyline-cloud") {
      throw new SpacePeerExecError("UNTRUSTED_CALLER", "拒绝未识别或非对等设备的协同调用。", "denied_auth");
    }
    const callerDevice = this.deps.getTrustedCloudDevice(callerDeviceId);
    if (!callerDevice || callerDevice.isWebClient) {
      this.deps.store.workspace.recordSpacePeerAuditLog({
        callerDeviceId,
        callerDeviceName,
        spaceKey: String((req.args?.payload as Record<string, unknown> | undefined)?.spaceKey ?? "unknown"),
        method,
        verdict: "denied_auth",
        errorMessage: "调用设备不在同账号可信桌面设备列表中",
      });
      throw new SpacePeerExecError("UNTRUSTED_CALLER", "调用设备不在同账号可信设备列表中，已拒绝。", "denied_auth");
    }

    // Defense 4: Ed25519 end-to-end signature verification + TOFU public key pinning + anti-replay
    let payload: Record<string, unknown>;
    let spaceKey: string;
    if (this.deps.verifySignatures !== false) {
      const pinned = resolveAndPinPeerPublicKey({
        deviceId: callerDeviceId,
        reportedPublicKey: callerDevice.publicKey,
        readMap: () => this.readTrustedKeyMap(),
        writeMap: (next) => this.writeTrustedKeyMap(next),
      });
      if (!pinned.ok) {
        this.deps.store.workspace.recordSpacePeerAuditLog({
          callerDeviceId,
          callerDeviceName,
          spaceKey: String((req.args?.payload as Record<string, unknown> | undefined)?.spaceKey ?? "unknown"),
          method,
          verdict: "denied_signature",
          errorMessage: pinned.reason,
        });
        throw new SpacePeerExecError(pinned.code, pinned.reason, "denied_signature");
      }
      const verified = verifySpacePeerRequest({
        rawArgs: req.args,
        expectedTargetDeviceId: local.deviceId,
        expectedCallerDeviceId: callerDeviceId,
        expectedMethod: method,
        trustedPublicKey: pinned.publicKey,
        replayCache: this.nonceCache,
      });
      if (!verified.ok) {
        this.deps.store.workspace.recordSpacePeerAuditLog({
          callerDeviceId,
          callerDeviceName,
          spaceKey: String((req.args?.payload as Record<string, unknown> | undefined)?.spaceKey ?? "unknown"),
          method,
          verdict: "denied_signature",
          errorMessage: verified.reason,
        });
        throw new SpacePeerExecError(verified.code, verified.reason, "denied_signature");
      }
      payload = verified.payload;
      spaceKey = verified.envelope.spaceKey;
    } else {
      payload = (req.args?.payload && typeof req.args.payload === "object" && !Array.isArray(req.args.payload))
        ? (req.args.payload as Record<string, unknown>)
        : req.args;
      spaceKey = typeof payload.spaceKey === "string" ? payload.spaceKey.trim() : "";
    }

    if (!spaceKey) {
      throw new SpacePeerExecError("SPACE_KEY_REQUIRED", "缺少目标空间标识 spaceKey。", "denied_auth");
    }
    const rootTaskId = typeof payload.rootTaskId === "string" ? payload.rootTaskId.trim() : undefined;

    // Defense 1B: bound space + explicit allowRemoteExec gate
    const binding = this.deps.store.workspace.getSpaceDeviceBinding(spaceKey, local.deviceId);
    const project = (binding?.projectId ? this.deps.store.workspace.findProject(binding.projectId) : undefined)
      ?? this.deps.store.workspace.findProjectBySpaceKey(spaceKey);
    const spaceName = project?.name || spaceKey;
    const localCwd = binding?.localCwd?.trim() || project?.defaultCwd?.trim() || "";

    if (method === "space_peer_list") {
      const caps = this.deps.getLocalCapabilities();
      return {
        ok: true,
        nodeId: local.deviceId,
        nodeName: local.deviceName,
        os: local.os,
        arch: local.arch,
        spaceKey,
        allowRemoteExec: Boolean(binding?.allowRemoteExec),
        hasLocalCwd: Boolean(localCwd && existsSync(localCwd)),
        engines: caps.engines,
        toolchains: caps.toolchains,
        activeCalls: this.listActiveCalls().filter((c) => c.spaceKey === spaceKey).length,
      };
    }

    if (!binding || !binding.allowRemoteExec) {
      this.deps.store.workspace.recordSpacePeerAuditLog({
        callerDeviceId,
        callerDeviceName,
        spaceKey,
        rootTaskId,
        method,
        summary: String(payload.command ?? payload.relPath ?? method),
        verdict: "denied_auth",
        errorMessage: "本机未开启该空间的 allowRemoteExec 授权",
      });
      throw new SpacePeerExecError(
        "REMOTE_EXEC_DISABLED",
        `目标设备「${local.deviceName}」未对空间「${spaceName}」开启远程协同执行（allowRemoteExec）。`,
        "denied_auth",
      );
    }

    if (!localCwd || !existsSync(localCwd)) {
      this.deps.store.workspace.recordSpacePeerAuditLog({
        callerDeviceId,
        callerDeviceName,
        spaceKey,
        rootTaskId,
        method,
        verdict: "denied_path",
        errorMessage: "本机尚未绑定有效的空间工作目录",
      });
      throw new SpacePeerExecError(
        "SPACE_NOT_BOUND",
        `目标设备「${local.deviceName}」尚未为空间「${spaceName}」绑定有效的本机工作目录。`,
        "denied_path",
      );
    }

    if (method === "space_peer_job_status") {
      const jobId = typeof payload.jobId === "string" ? payload.jobId.trim() : "";
      const job = this.asyncJobs.get(jobId);
      if (!job || job.spaceKey !== spaceKey) {
        throw new SpacePeerExecError("JOB_NOT_FOUND", `未找到协同异步作业：${jobId}`);
      }
      return {
        ok: job.status === "completed",
        jobId: job.jobId,
        status: job.status,
        startedAt: job.startedAt,
        ...(job.finishedAt ? { finishedAt: job.finishedAt } : {}),
        ...(job.result ? { result: job.result } : {}),
      };
    }

    if (method === "space_peer_job_cancel") {
      const jobId = typeof payload.jobId === "string" ? payload.jobId.trim() : "";
      const job = this.asyncJobs.get(jobId);
      if (!job || job.spaceKey !== spaceKey) {
        throw new SpacePeerExecError("JOB_NOT_FOUND", `未找到协同异步作业：${jobId}`);
      }
      if (job.status === "running") {
        job.status = "aborted";
        job.finishedAt = Date.now();
        killChildProcessTree(job.child);
      }
      return { ok: true, jobId: job.jobId, status: job.status };
    }

    if (method === "space_peer_read") {
      return this.handlePeerRead({
        local,
        callerDeviceId,
        callerDeviceName,
        spaceKey,
        rootTaskId,
        localCwd,
        payload,
        startedAt,
      });
    }

    if (method === "space_peer_capture") {
      return this.handlePeerCapture({
        local,
        callerDeviceId,
        callerDeviceName,
        spaceKey,
        rootTaskId,
        localCwd,
        payload,
        startedAt,
      });
    }

    if (method === "space_peer_exec") {
      return this.handlePeerExec({
        local,
        callerDeviceId,
        callerDeviceName,
        spaceKey,
        spaceName,
        rootTaskId,
        localCwd,
        execPolicy: binding.execPolicy,
        payload,
        startedAt,
      });
    }

    throw new SpacePeerExecError("UNSUPPORTED_METHOD", `不支持的空间协同方法：${method}`);
  }

  private handlePeerRead(ctx: {
    local: { deviceId: string; deviceName: string; os: string; arch: string };
    callerDeviceId: string;
    callerDeviceName: string;
    spaceKey: string;
    rootTaskId?: string;
    localCwd: string;
    payload: Record<string, unknown>;
    startedAt: number;
  }): SpacePeerReadResult {
    const rawRelPath = typeof ctx.payload.relPath === "string" ? ctx.payload.relPath.trim() : "";
    if (!rawRelPath) {
      throw new SpacePeerExecError("REL_PATH_REQUIRED", "请提供空间目录内的相对路径 relPath。", "denied_path");
    }
    try {
      const { resolvedPath, relPath } = resolveSafeSpacePath(ctx.localCwd, rawRelPath, {
        mustExist: true,
        rejectSensitive: true,
      });
      const st = statSync(resolvedPath);
      if (!st.isFile()) {
        throw new SpacePeerExecError("NOT_A_FILE", `目标路径不是文件：${relPath}`, "denied_path");
      }
      const rawBuf = readFileSync(resolvedPath);
      if (rawBuf.subarray(0, 8192).includes(0)) {
        throw new SpacePeerExecError("BINARY_FILE_BLOCKED", "目标文件为二进制文件，请改用 space_node_capture 获取。", "denied_path");
      }
      const allLines = rawBuf.toString("utf8").split(/\r?\n/);
      const totalLines = allLines.length;
      const startLine = Math.max(1, Math.min(totalLines, Math.floor(Number(ctx.payload.startLine) || 1)));
      const requestedEnd = Math.floor(Number(ctx.payload.endLine) || (startLine + 199));
      const endLine = Math.max(startLine, Math.min(totalLines, startLine + MAX_READ_LINES - 1, requestedEnd));
      const slice = allLines.slice(startLine - 1, endLine).join("\n");
      const bounded = truncateTailUtf8(slice, MAX_READ_BYTES);
      const redacted = redactPeerText(bounded.text, `space_peer_read:${relPath}`);

      this.deps.store.workspace.recordSpacePeerAuditLog({
        callerDeviceId: ctx.callerDeviceId,
        callerDeviceName: ctx.callerDeviceName,
        spaceKey: ctx.spaceKey,
        rootTaskId: ctx.rootTaskId,
        method: "space_peer_read",
        summary: `${relPath} (L${startLine}-L${endLine})`,
        verdict: "allowed",
        durationMs: Date.now() - ctx.startedAt,
      });

      return {
        ok: true,
        nodeId: ctx.local.deviceId,
        spaceKey: ctx.spaceKey,
        relPath,
        startLine,
        endLine,
        totalLines,
        content: redacted.text,
        ...(bounded.truncated ? { truncated: true } : {}),
        redactedCount: redacted.redactedCount,
      };
    } catch (err) {
      const verdict = err instanceof SpacePeerExecError ? err.verdict : "error";
      this.deps.store.workspace.recordSpacePeerAuditLog({
        callerDeviceId: ctx.callerDeviceId,
        callerDeviceName: ctx.callerDeviceName,
        spaceKey: ctx.spaceKey,
        rootTaskId: ctx.rootTaskId,
        method: "space_peer_read",
        summary: rawRelPath,
        verdict,
        durationMs: Date.now() - ctx.startedAt,
        errorMessage: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  }

  private async handlePeerCapture(ctx: {
    local: { deviceId: string; deviceName: string; os: string; arch: string };
    callerDeviceId: string;
    callerDeviceName: string;
    spaceKey: string;
    rootTaskId?: string;
    localCwd: string;
    payload: Record<string, unknown>;
    startedAt: number;
  }): Promise<SpacePeerCaptureResult> {
    const kind = ctx.payload.kind === "browser_screenshot" ? "browser_screenshot" : "file";
    try {
      if (kind === "browser_screenshot") {
        if (!this.deps.captureBrowserScreenshot) {
          throw new SpacePeerExecError("BROWSER_UNAVAILABLE", "目标设备当前不支持内置浏览器截图回传。");
        }
        const tabId = typeof ctx.payload.tabId === "string" ? ctx.payload.tabId.trim() || undefined : undefined;
        const shot = await this.deps.captureBrowserScreenshot(tabId);
        if (shot.data.byteLength > MAX_CAPTURE_FILE_BYTES) {
          throw new SpacePeerExecError("CAPTURE_TOO_LARGE", "浏览器截图超出 8 MiB 传输上限。");
        }
        const sha256 = createHash("sha256").update(shot.data).digest("hex");
        this.deps.store.workspace.recordSpacePeerAuditLog({
          callerDeviceId: ctx.callerDeviceId,
          callerDeviceName: ctx.callerDeviceName,
          spaceKey: ctx.spaceKey,
          rootTaskId: ctx.rootTaskId,
          method: "space_peer_capture",
          summary: `browser_screenshot:${shot.name}`,
          verdict: "allowed",
          durationMs: Date.now() - ctx.startedAt,
        });
        return {
          ok: true,
          nodeId: ctx.local.deviceId,
          spaceKey: ctx.spaceKey,
          kind: "browser_screenshot",
          name: shot.name,
          mimeType: shot.mimeType,
          sizeBytes: shot.data.byteLength,
          sha256,
          dataBase64: shot.data.toString("base64"),
        };
      }

      const rawRelPath = typeof ctx.payload.relPath === "string" ? ctx.payload.relPath.trim() : "";
      if (!rawRelPath) {
        throw new SpacePeerExecError("REL_PATH_REQUIRED", "kind='file' 时必须指定空间内相对路径 relPath。", "denied_path");
      }
      const { resolvedPath, relPath } = resolveSafeSpacePath(ctx.localCwd, rawRelPath, {
        mustExist: true,
        rejectSensitive: true,
      });
      const lst = lstatSync(resolvedPath);
      if (lst.isSymbolicLink()) {
        // Already checked realpath inside realRoot, double-verify target is regular file
      }
      const st = statSync(resolvedPath);
      if (!st.isFile()) {
        throw new SpacePeerExecError("NOT_A_FILE", `目标路径不是普通文件：${relPath}`, "denied_path");
      }
      const ext = extname(resolvedPath).toLowerCase();
      const mimeType = ALLOWED_CAPTURE_EXTS.get(ext);
      if (!mimeType) {
        throw new SpacePeerExecError(
          "EXT_NOT_ALLOWED",
          `不支持通过跨设备协同抓取的文件类型：${ext || "(无扩展名)"}（允许：图片、日志、文本、Markdown、JSON、CSV、HTML、PDF、ZIP）。`,
          "denied_policy",
        );
      }
      if (st.size > MAX_CAPTURE_FILE_BYTES) {
        throw new SpacePeerExecError("CAPTURE_TOO_LARGE", `目标文件大小超过 8 MiB 上限（${st.size} 字节）。`, "denied_policy");
      }

      let data = readFileSync(resolvedPath);
      let redactedCount = 0;
      if (mimeType.startsWith("text/") || mimeType.startsWith("application/json")) {
        const redacted = redactPeerText(data.toString("utf8"), `space_peer_capture:${relPath}`);
        data = Buffer.from(redacted.text, "utf8");
        redactedCount = redacted.redactedCount;
      }
      const sha256 = createHash("sha256").update(data).digest("hex");
      this.deps.store.workspace.recordSpacePeerAuditLog({
        callerDeviceId: ctx.callerDeviceId,
        callerDeviceName: ctx.callerDeviceName,
        spaceKey: ctx.spaceKey,
        rootTaskId: ctx.rootTaskId,
        method: "space_peer_capture",
        summary: `file:${relPath} (${data.byteLength}B)`,
        verdict: "allowed",
        durationMs: Date.now() - ctx.startedAt,
      });
      return {
        ok: true,
        nodeId: ctx.local.deviceId,
        spaceKey: ctx.spaceKey,
        kind: "file",
        name: basename(resolvedPath),
        mimeType,
        sizeBytes: data.byteLength,
        sha256,
        relPath,
        dataBase64: data.toString("base64"),
        redactedCount,
      };
    } catch (err) {
      const verdict = err instanceof SpacePeerExecError ? err.verdict : "error";
      this.deps.store.workspace.recordSpacePeerAuditLog({
        callerDeviceId: ctx.callerDeviceId,
        callerDeviceName: ctx.callerDeviceName,
        spaceKey: ctx.spaceKey,
        rootTaskId: ctx.rootTaskId,
        method: "space_peer_capture",
        summary: String(ctx.payload.relPath ?? kind),
        verdict,
        durationMs: Date.now() - ctx.startedAt,
        errorMessage: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  }

  private async handlePeerExec(ctx: {
    local: { deviceId: string; deviceName: string; os: string; arch: string };
    callerDeviceId: string;
    callerDeviceName: string;
    spaceKey: string;
    spaceName: string;
    rootTaskId?: string;
    localCwd: string;
    execPolicy?: Record<string, unknown>;
    payload: Record<string, unknown>;
    startedAt: number;
  }): Promise<SpacePeerExecResult> {
    const command = typeof ctx.payload.command === "string" ? ctx.payload.command.trim() : "";
    const rawRelCwd = typeof ctx.payload.relCwd === "string" ? ctx.payload.relCwd.trim() : "";
    const timeoutSec = Math.max(
      5,
      Math.min(MAX_EXEC_TIMEOUT_SEC, Math.floor(Number(ctx.payload.timeoutSec) || DEFAULT_EXEC_TIMEOUT_SEC)),
    );
    const asyncMode = ctx.payload.async === true;
    const idempotencyKey = typeof ctx.payload.idempotencyKey === "string" ? ctx.payload.idempotencyKey.trim().slice(0, 128) : "";

    if (idempotencyKey) {
      const existingJobId = this.idempotencyIndex.get(`${ctx.spaceKey}:${idempotencyKey}`);
      const existingJob = existingJobId ? this.asyncJobs.get(existingJobId) : undefined;
      if (existingJob) {
        if (existingJob.result) return existingJob.result;
        return {
          ok: true,
          nodeId: ctx.local.deviceId,
          nodeName: ctx.local.deviceName,
          os: ctx.local.os,
          spaceKey: ctx.spaceKey,
          relCwd: existingJob.relCwd,
          exitCode: null,
          stdout: "",
          stderr: "",
          durationMs: Date.now() - existingJob.startedAt,
          redactedCount: 0,
          status: existingJob.status,
          jobId: existingJob.jobId,
        };
      }
    }

    const { resolvedPath: execCwd, relPath: relCwd } = resolveSafeSpacePath(ctx.localCwd, rawRelCwd || ".", {
      mustExist: true,
      rejectSensitive: false,
    });
    if (!statSync(execCwd).isDirectory()) {
      throw new SpacePeerExecError("CWD_NOT_DIR", `指定工作目录不是文件夹：${relCwd}`, "denied_path");
    }

    // Defense 3: local command security inspection & cross-device approval gate
    const policyVerdict = inspectSpacePeerCommand(command, execCwd, ctx.execPolicy);
    let auditVerdict: SpacePeerAuditVerdict = "allowed";
    if (policyVerdict.action === "hard_deny") {
      this.deps.store.workspace.recordSpacePeerAuditLog({
        callerDeviceId: ctx.callerDeviceId,
        callerDeviceName: ctx.callerDeviceName,
        spaceKey: ctx.spaceKey,
        rootTaskId: ctx.rootTaskId,
        method: "space_peer_exec",
        summary: command,
        verdict: "denied_policy",
        durationMs: Date.now() - ctx.startedAt,
        errorMessage: policyVerdict.reason,
      });
      throw new SpacePeerExecError("COMMAND_HARD_DENIED", policyVerdict.reason, "denied_policy");
    }

    const stopGenAtStart = this.stopGeneration;
    if (policyVerdict.action === "require_approval") {
      const approvalToken = `spappr_${randomUUID().slice(0, 10)}`;
      let emergencyAborted = false;
      const approvalPromise = this.deps.requestLocalApproval({
        spaceKey: ctx.spaceKey,
        spaceName: ctx.spaceName,
        callerDeviceId: ctx.callerDeviceId,
        callerDeviceName: ctx.callerDeviceName,
        rootTaskId: ctx.rootTaskId,
        title: `跨设备协同审批 · ${ctx.local.deviceName}（${ctx.spaceName}）`,
        summary: `来自设备「${ctx.callerDeviceName}」请求在「${ctx.local.deviceName}」的空间「${ctx.spaceName}」（目录：${relCwd}）执行命令：${boundText(command, 200)}\n拦截原因：${policyVerdict.reason}`,
        detail: {
          source: "space_peer_exec",
          callerDeviceId: ctx.callerDeviceId,
          callerDeviceName: ctx.callerDeviceName,
          targetDeviceId: ctx.local.deviceId,
          targetDeviceName: ctx.local.deviceName,
          spaceKey: ctx.spaceKey,
          spaceName: ctx.spaceName,
          relCwd,
          command,
          reason: policyVerdict.reason,
        },
      });
      // Prevent unhandled rejection if emergencyStop wins the race before approval settles
      approvalPromise.catch(() => {});
      const abortRace = new Promise<ApprovalDecisionResult>((resolveAbort) => {
        this.pendingApprovals.set(approvalToken, {
          spaceKey: ctx.spaceKey,
          abort: () => {
            emergencyAborted = true;
            resolveAbort({ status: "rejected", note: "本机已触发一键熔断" });
          },
        });
      });
      let decision: ApprovalDecisionResult;
      try {
        decision = await Promise.race([approvalPromise, abortRace]);
      } finally {
        this.pendingApprovals.delete(approvalToken);
      }
      // Re-verify emergencyStop generation and latest allowRemoteExec right after approval wait
      const latestBinding = this.deps.store.workspace.getSpaceDeviceBinding(ctx.spaceKey, ctx.local.deviceId);
      if (emergencyAborted || this.stopGeneration !== stopGenAtStart || !latestBinding?.allowRemoteExec) {
        this.deps.store.workspace.recordSpacePeerAuditLog({
          callerDeviceId: ctx.callerDeviceId,
          callerDeviceName: ctx.callerDeviceName,
          spaceKey: ctx.spaceKey,
          rootTaskId: ctx.rootTaskId,
          method: "space_peer_exec",
          summary: command,
          verdict: "aborted",
          durationMs: Date.now() - ctx.startedAt,
          errorMessage: "等待审批期间本机触发一键熔断或关闭了协同授权",
        });
        throw new SpacePeerExecError(
          "REMOTE_EXEC_ABORTED",
          `目标设备「${ctx.local.deviceName}」已熔断或关闭该空间远程协同授权，命令已中止。`,
          "aborted",
        );
      }
      if (decision.status !== "approved") {
        this.deps.store.workspace.recordSpacePeerAuditLog({
          callerDeviceId: ctx.callerDeviceId,
          callerDeviceName: ctx.callerDeviceName,
          spaceKey: ctx.spaceKey,
          rootTaskId: ctx.rootTaskId,
          method: "space_peer_exec",
          summary: command,
          verdict: "denied_approval",
          durationMs: Date.now() - ctx.startedAt,
          errorMessage: decision.note || "用户拒绝或审批超时",
        });
        throw new SpacePeerExecError(
          "APPROVAL_REJECTED",
          `目标设备「${ctx.local.deviceName}」未批准该远程协同命令：${decision.note || "已拒绝或超时"}`,
          "denied_approval",
        );
      }
      auditVerdict = "approved";
    }

    const callId = `spcall_${randomUUID().slice(0, 10)}`;
    const jobId = `spjob_${randomUUID().slice(0, 10)}`;
    const activeCall: ActiveSpacePeerCall = {
      callId,
      callerDeviceId: ctx.callerDeviceId,
      callerDeviceName: ctx.callerDeviceName,
      spaceKey: ctx.spaceKey,
      spaceName: ctx.spaceName,
      method: "space_peer_exec",
      summary: boundText(command, 140),
      startedAt: Date.now(),
    };

    const runProcess = () => new Promise<SpacePeerExecResult>((resolveRun) => {
      const shellCmd = process.platform === "win32" ? (process.env.ComSpec || "cmd.exe") : (process.env.SHELL || "/bin/sh");
      const shellArgs = process.platform === "win32" ? ["/d", "/s", "/c", command] : ["-lc", command];
      const safeEnv = buildSafePeerChildEnv(ctx.spaceKey);

      const child = spawn(shellCmd, shellArgs, {
        cwd: execCwd,
        env: safeEnv,
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
      });

      const jobRecord: RunningAsyncPeerJob = {
        jobId,
        ...(idempotencyKey ? { idempotencyKey } : {}),
        spaceKey: ctx.spaceKey,
        callerDeviceId: ctx.callerDeviceId,
        callerDeviceName: ctx.callerDeviceName,
        command,
        relCwd,
        status: "running",
        startedAt: Date.now(),
        child,
      };
      this.asyncJobs.set(jobId, jobRecord);
      if (idempotencyKey) {
        this.idempotencyIndex.set(`${ctx.spaceKey}:${idempotencyKey}`, jobId);
      }

      let stdoutRaw = "";
      let stderrRaw = "";
      let timedOut = false;
      let aborted = false;

      const killChild = () => {
        aborted = true;
        killChildProcessTree(child);
      };

      this.activeCalls.set(callId, { call: activeCall, abort: killChild });
      this.emitActiveCalls();

      const timer = setTimeout(() => {
        timedOut = true;
        killChildProcessTree(child);
      }, timeoutSec * 1000);
      timer.unref();

      const MAX_BUFFER_ACCUM = MAX_EXEC_OUTPUT_BYTES * 4;
      child.stdout?.on("data", (chunk: Buffer) => {
        stdoutRaw += chunk.toString("utf8");
        if (stdoutRaw.length > MAX_BUFFER_ACCUM) {
          stdoutRaw = stdoutRaw.slice(-MAX_BUFFER_ACCUM);
        }
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        stderrRaw += chunk.toString("utf8");
        if (stderrRaw.length > MAX_BUFFER_ACCUM) {
          stderrRaw = stderrRaw.slice(-MAX_BUFFER_ACCUM);
        }
      });

      let settled = false;
      const finalize = (exitCode: number | null, errMsg?: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.activeCalls.delete(callId);
        this.emitActiveCalls();
        const durationMs = Date.now() - jobRecord.startedAt;
        const outBound = truncateTailUtf8(stdoutRaw, MAX_EXEC_OUTPUT_BYTES);
        const errBound = truncateTailUtf8(errMsg ? `${stderrRaw}\n${errMsg}`.trim() : stderrRaw, MAX_EXEC_OUTPUT_BYTES);
        const outRedacted = redactPeerText(outBound.text, "space_peer_exec:stdout");
        const errRedacted = redactPeerText(errBound.text, "space_peer_exec:stderr");
        const status: SpacePeerExecResult["status"] = aborted
          ? "aborted"
          : timedOut
            ? "timed_out"
            : exitCode === 0
              ? "completed"
              : "failed";
        const result: SpacePeerExecResult = {
          ok: status === "completed",
          nodeId: ctx.local.deviceId,
          nodeName: ctx.local.deviceName,
          os: ctx.local.os,
          spaceKey: ctx.spaceKey,
          relCwd,
          exitCode,
          stdout: outRedacted.text,
          stderr: errRedacted.text,
          durationMs,
          ...(outBound.truncated || errBound.truncated ? { truncated: true } : {}),
          redactedCount: outRedacted.redactedCount + errRedacted.redactedCount,
          status,
          jobId,
        };
        jobRecord.status = status;
        jobRecord.finishedAt = Date.now();
        jobRecord.child = undefined;
        jobRecord.result = result;
        try {
          this.deps.store.workspace.recordSpacePeerAuditLog({
            callerDeviceId: ctx.callerDeviceId,
            callerDeviceName: ctx.callerDeviceName,
            spaceKey: ctx.spaceKey,
            rootTaskId: ctx.rootTaskId,
            method: "space_peer_exec",
            summary: command,
            verdict: aborted ? "aborted" : auditVerdict,
            exitCode,
            durationMs,
            ...(status !== "completed" ? { errorMessage: errMsg || (timedOut ? "执行超时" : aborted ? "已一键熔断中止" : `退出码 ${exitCode}`) } : {}),
          });
        } catch {
          // Store may already be closed during engine teardown
        }
        resolveRun(result);
      };

      child.once("error", (err) => finalize(null, err.message));
      child.once("close", (code) => finalize(code));
    });

    if (asyncMode) {
      const promise = runProcess();
      void promise.catch(() => {});
      return {
        ok: true,
        nodeId: ctx.local.deviceId,
        nodeName: ctx.local.deviceName,
        os: ctx.local.os,
        spaceKey: ctx.spaceKey,
        relCwd,
        exitCode: null,
        stdout: "",
        stderr: "",
        durationMs: 0,
        redactedCount: 0,
        status: "running",
        jobId,
      };
    }

    return runProcess();
  }
}
