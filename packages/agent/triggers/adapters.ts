import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, extname, isAbsolute, join, resolve } from "node:path";
import { stripAnsi } from "../async-command-manager.ts";
import { evaluateTwoStageGate } from "../automation-pipeline.ts";
import {
  boundText,
  errorMessage,
  type WakeupMatchMode,
  type WakeupWatchConfig,
  type WakeupWatchKind,
} from "../protocol.ts";
import { buildEnhancedShellEnv } from "../runtime-adapter.ts";
import { computeWebDiffSummary, extractWebWatcherContent } from "../web-watcher.ts";
import type {
  ConnectorEventObservation,
  FileBaselineSnapshot,
  NormalizedTriggerSpec,
  TriggerEvalDeps,
  TriggerEvalScope,
  TriggerProbeOutcome,
  TriggerProbeState,
  TriggerRole,
} from "./types.ts";

export const VALID_WAKEUP_TRIGGER_KINDS = new Set<WakeupWatchKind>([
  "command_poll",
  "http_poll",
  "tool_poll",
  "connector_event",
  "file_event",
  "webhook_signal",
  "timer",
  "matter_event",
]);

export const VALID_TRIGGER_ROLES = new Set<TriggerRole>([
  "primary",
  "fallback",
  "progress",
  "prerequisite",
]);

export const DEFAULT_POLL_INTERVAL_SEC = 60;
export const MIN_POLL_INTERVAL_SEC = 15;
export const MAX_POLL_INTERVAL_SEC = 86_400;
export const DEFAULT_FILE_FALLBACK_INTERVAL_SEC = 30;
export const DEFAULT_MAX_DURATION_SEC = 86_400;
export const MAX_DURATION_SEC = 30 * 86_400;
export const DEFAULT_PROBE_TIMEOUT_SEC = 30;
export const MAX_PROBE_TIMEOUT_SEC = 120;
export const MAX_PROBE_CAPTURE_BYTES = 64 * 1024;
export const MAX_TRIGGER_PREVIEW_CHARS = 3_600;

export function isWakeupTriggerKind(raw: unknown): raw is WakeupWatchKind {
  return typeof raw === "string" && VALID_WAKEUP_TRIGGER_KINDS.has(raw as WakeupWatchKind);
}

export function isTriggerRole(raw: unknown): raw is TriggerRole {
  return typeof raw === "string" && VALID_TRIGGER_ROLES.has(raw as TriggerRole);
}

export function formatTriggerKindLabel(kind: WakeupWatchKind): string {
  switch (kind) {
    case "command_poll": return "命令轮询";
    case "http_poll": return "接口轮询";
    case "tool_poll": return "小工具预筛";
    case "connector_event": return "外部消息订阅";
    case "file_event": return "文件监听";
    case "webhook_signal": return "回调信号";
    case "timer": return "定时复检";
    case "matter_event": return "前置任务依赖";
  }
}

export function formatTriggerRoleLabel(role: TriggerRole): string {
  switch (role) {
    case "primary": return "主触发";
    case "fallback": return "兜底触发";
    case "progress": return "进展通知";
    case "prerequisite": return "前置条件";
  }
}

export function formatDurationCompact(ms: number): string {
  const safe = Math.max(0, Math.round(ms));
  if (safe < 1_000) return "不足 1 秒";
  const totalSec = Math.floor(safe / 1_000);
  if (totalSec < 60) return `${totalSec} 秒`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins < 60) return secs > 0 ? `${mins} 分 ${secs} 秒` : `${mins} 分钟`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hours < 24) return remMins > 0 ? `${hours} 小时 ${remMins} 分` : `${hours} 小时`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0 ? `${days} 天 ${remHours} 小时` : `${days} 天`;
}

export function sha1Normalized(text: string): string {
  return createHash("sha1").update(text.replace(/\r\n/g, "\n").trim()).digest("hex");
}

export function safeSignalTokenEqual(candidate: string, expected: string): boolean {
  const a = Buffer.from(candidate, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function expandHomePath(raw: string, baseCwd?: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return resolve(join(homedir(), trimmed.slice(2)));
  }
  if (isAbsolute(trimmed)) return resolve(trimmed);
  return baseCwd ? resolve(baseCwd, trimmed) : resolve(trimmed);
}

export function compileTriggerRegex(pattern: string, flags = "i"): RegExp {
  const cleanedFlags = flags.replace(/[^gimsu]/g, "") || "i";
  if (pattern.length > 500) {
    throw new Error("匹配正则表达式过长（上限 500 字符）。");
  }
  try {
    return new RegExp(pattern, cleanedFlags);
  } catch (err) {
    throw new Error(`匹配正则表达式无效：${errorMessage(err)}`);
  }
}

export function matchesPatternOrSubstring(target: string, pattern: string, flags = "i"): boolean {
  try {
    return new RegExp(pattern, flags.replace(/[^gimsu]/g, "") || "i").test(target);
  } catch {
    return target.toLowerCase().includes(pattern.toLowerCase());
  }
}

function globToRegExp(glob: string): RegExp {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`, "i");
}

function resolvePosixShell(): string {
  const preferred = process.env.SHELL?.trim();
  if (
    preferred
    && (preferred.endsWith("/zsh") || preferred.endsWith("/bash") || preferred.endsWith("/sh"))
    && existsSync(preferred)
  ) {
    return preferred;
  }
  for (const candidate of ["/bin/zsh", "/bin/bash", "/bin/sh"]) {
    if (existsSync(candidate)) return candidate;
  }
  return "/bin/sh";
}

function terminateProbeTree(pid: number | undefined, child: ReturnType<typeof spawn> | undefined): void {
  if (process.platform === "win32" && typeof pid === "number" && pid > 0) {
    try {
      execFile("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true }, () => {});
    } catch { /* ignore */ }
    return;
  }
  if (process.platform !== "win32" && typeof pid === "number" && pid > 0) {
    try {
      process.kill(-pid, "SIGTERM");
      const force = setTimeout(() => {
        try { process.kill(-pid, "SIGKILL"); } catch { /* ignore */ }
      }, 1_000);
      force.unref?.();
      return;
    } catch { /* fall back */ }
  }
  try { child?.kill("SIGTERM"); } catch { /* ignore */ }
}

export async function runShellProbe(params: {
  command: string;
  cwd: string;
  timeoutSec: number;
}): Promise<{ exitCode: number | null; signal: string | null; output: string; timedOut: boolean }> {
  const env = buildEnhancedShellEnv({ CI: process.env.CI ?? "1" });
  const isWin = process.platform === "win32";
  const child = isWin
    ? spawn(process.env.COMSPEC || "cmd.exe", ["/d", "/s", "/c", params.command], {
      cwd: params.cwd,
      env,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    })
    : spawn(resolvePosixShell(), ["-c", params.command], {
      cwd: params.cwd,
      env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

  return new Promise((resolvePromise, rejectPromise) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let timedOut = false;
    let settled = false;

    const onChunk = (chunk: Buffer) => {
      if (totalBytes >= MAX_PROBE_CAPTURE_BYTES) return;
      const take = chunk.subarray(0, Math.max(0, MAX_PROBE_CAPTURE_BYTES - totalBytes));
      if (take.byteLength > 0) {
        chunks.push(take);
        totalBytes += take.byteLength;
      }
    };

    child.stdout?.on("data", onChunk);
    child.stderr?.on("data", onChunk);

    const timer = setTimeout(() => {
      timedOut = true;
      terminateProbeTree(child.pid, child);
    }, Math.max(1_000, params.timeoutSec * 1_000));
    timer.unref?.();

    child.once("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectPromise(err);
    });

    child.once("close", (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const raw = Buffer.concat(chunks).toString("utf8");
      const output = stripAnsi(raw).trim();
      resolvePromise({
        exitCode: code,
        signal,
        output,
        timedOut,
      });
    });
  });
}

export function listMatchingDirFiles(dirPath: string, extensions?: string[], globPattern?: string): string[] {
  if (!existsSync(dirPath)) return [];
  const extSet = extensions && extensions.length > 0
    ? new Set(extensions.map((e) => (e.startsWith(".") ? e.toLowerCase() : `.${e.toLowerCase()}`)))
    : null;
  const globRe = globPattern?.trim() ? globToRegExp(globPattern.trim()) : null;
  try {
    return readdirSync(dirPath, { withFileTypes: true })
      .filter((entry) => entry.isFile() && !entry.name.startsWith("."))
      .map((entry) => entry.name)
      .filter((name) => {
        if (extSet && !extSet.has(extname(name).toLowerCase())) return false;
        if (globRe && !globRe.test(name)) return false;
        return true;
      })
      .sort();
  } catch {
    return [];
  }
}

export function captureFileBaseline(
  targetPath: string,
  mode: "exists" | "modified" | "new_file",
  extensions?: string[],
  globPattern?: string,
): FileBaselineSnapshot {
  if (mode === "new_file") {
    return {
      mode,
      files: listMatchingDirFiles(targetPath, extensions, globPattern).slice(0, 500),
    };
  }
  if (!existsSync(targetPath)) {
    return { mode, exists: false };
  }
  try {
    const st = statSync(targetPath);
    return { mode, exists: true, sig: `${Math.round(st.mtimeMs)}:${st.size}` };
  } catch {
    return { mode, exists: false };
  }
}

export function buildTriggerConfigSummary(
  kind: WakeupWatchKind,
  config: WakeupWatchConfig,
  intervalSec?: number,
): string {
  const everyText = intervalSec
    ? (intervalSec >= 60 ? `每 ${Math.round(intervalSec / 60)} 分钟` : `每 ${intervalSec} 秒`)
    : "";
  switch (kind) {
    case "command_poll": {
      const cmd = boundText((config.command ?? "").replace(/\s+/g, " ").trim(), 120);
      const mode = config.matchMode ?? "exit_zero";
      return `${everyText ? `${everyText} · ` : ""}${cmd}（条件：${mode}${config.matchPattern ? ` / ${boundText(config.matchPattern, 40)}` : ""}）`;
    }
    case "http_poll": {
      const url = boundText((config.url ?? "").trim(), 120);
      const mode = config.matchMode ?? "output_change";
      return `${everyText ? `${everyText} · ` : ""}${config.method ?? "GET"} ${url}（${mode}）`;
    }
    case "tool_poll": {
      const mode = config.matchMode ?? "on_non_empty";
      return `${everyText ? `${everyText} · ` : ""}小工具 ${config.toolId ?? ""}（${mode}）`;
    }
    case "connector_event": {
      const parts: string[] = [];
      if (config.platform) parts.push(config.platform);
      if (config.chatTitleContains) parts.push(`群/会话含「${config.chatTitleContains}」`);
      else if (config.externalChatId) parts.push(`chat:${boundText(config.externalChatId, 28)}`);
      if (config.senderMatch) parts.push(`发送人匹配「${boundText(config.senderMatch, 32)}」`);
      if (config.textPattern) parts.push(`内容匹配 /${boundText(config.textPattern, 40)}/`);
      return parts.join(" · ") || "监听已连接外部渠道的新消息";
    }
    case "file_event": {
      const modeLabel = config.fileEventMode === "exists"
        ? "等待文件出现"
        : config.fileEventMode === "modified"
          ? "监听文件变更"
          : "监听新文件";
      return `${modeLabel} · ${boundText(config.targetPath ?? "", 120)}`;
    }
    case "webhook_signal":
      return "等待本地 HTTP 回调或 CLI 信号触发";
    case "timer": {
      if (config.wakeAt) {
        const dt = new Date(config.wakeAt);
        const hh = String(dt.getHours()).padStart(2, "0");
        const mm = String(dt.getMinutes()).padStart(2, "0");
        return `定时唤醒 · ${dt.getMonth() + 1}/${dt.getDate()} ${hh}:${mm}${everyText ? `（间隔 ${everyText}）` : ""}`;
      }
      return everyText ? `定时复检 · ${everyText}` : "定时唤醒";
    }
    case "matter_event": {
      const count = config.waitForMatterIds?.length ?? 0;
      const mode = config.waitMode === "any" ? "任意一个" : "全部";
      return `等待 ${count} 个前置任务${mode}完成`;
    }
  }
}

export function normalizeAndValidateTriggerSpec(input: {
  kind: WakeupWatchKind;
  config: WakeupWatchConfig;
  intervalSec?: number;
  maxTriggers: number;
  baselineText?: string;
  defaultCwd?: string;
  now: number;
}): NormalizedTriggerSpec {
  const { kind, now, maxTriggers } = input;
  if (!isWakeupTriggerKind(kind)) {
    throw new Error(`不支持的异步唤醒方式：${String(kind)}`);
  }

  const rawConfig: WakeupWatchConfig = { ...input.config };
  let intervalSec: number | undefined;
  let nextCheckAt: number | undefined;
  let baselineHash: string | undefined;
  let signalToken: string | undefined;
  let initialSummary = `已启动${formatTriggerKindLabel(kind)}，等待条件触发`;

  const clampInterval = (raw: number | undefined, fallback: number): number => {
    const n = typeof raw === "number" && Number.isFinite(raw) ? Math.round(raw) : fallback;
    return Math.max(MIN_POLL_INTERVAL_SEC, Math.min(MAX_POLL_INTERVAL_SEC, n));
  };

  switch (kind) {
    case "command_poll": {
      const command = rawConfig.command?.trim() ?? "";
      if (!command) throw new Error("command_poll 必须提供要定时探测的命令（command）。");
      const cwd = expandHomePath(rawConfig.cwd?.trim() || input.defaultCwd || process.cwd(), input.defaultCwd);
      if (!existsSync(cwd) || !statSync(cwd).isDirectory()) {
        throw new Error(`探测命令的工作目录不存在或不是目录：${cwd}`);
      }
      const matchMode: WakeupMatchMode = rawConfig.matchMode ?? (rawConfig.matchPattern ? "regex_match" : "exit_zero");
      if ((matchMode === "regex_match" || matchMode === "regex_not_match") && !rawConfig.matchPattern?.trim()) {
        throw new Error(`matchMode="${matchMode}" 必须提供 matchPattern 正则表达式。`);
      }
      if (rawConfig.matchPattern?.trim()) {
        compileTriggerRegex(rawConfig.matchPattern.trim(), rawConfig.matchFlags ?? "i");
      }
      rawConfig.command = command;
      rawConfig.cwd = cwd;
      rawConfig.matchMode = matchMode;
      rawConfig.probeTimeoutSec = Math.max(
        3,
        Math.min(MAX_PROBE_TIMEOUT_SEC, Math.round(Number(rawConfig.probeTimeoutSec) || DEFAULT_PROBE_TIMEOUT_SEC)),
      );
      intervalSec = clampInterval(input.intervalSec, DEFAULT_POLL_INTERVAL_SEC);
      nextCheckAt = now + intervalSec * 1_000;
      if (input.baselineText !== undefined) {
        baselineHash = sha1Normalized(input.baselineText);
      }
      initialSummary = `每 ${intervalSec >= 60 ? `${Math.round(intervalSec / 60)} 分钟` : `${intervalSec} 秒`}执行探测命令`;
      break;
    }

    case "http_poll": {
      const url = rawConfig.url?.trim() ?? "";
      if (!/^https?:\/\/\S+$/i.test(url)) {
        throw new Error("http_poll 必须提供合法的 http:// 或 https:// URL。");
      }
      const matchMode: WakeupMatchMode = rawConfig.matchMode ?? (rawConfig.matchPattern ? "regex_match" : "output_change");
      if ((matchMode === "regex_match" || matchMode === "regex_not_match") && !rawConfig.matchPattern?.trim()) {
        throw new Error(`matchMode="${matchMode}" 必须提供 matchPattern 正则表达式。`);
      }
      if (matchMode === "json_equals" && rawConfig.matchPattern === undefined) {
        throw new Error('matchMode="json_equals" 必须提供期望值（matchPattern）。');
      }
      if ((matchMode === "regex_match" || matchMode === "regex_not_match") && rawConfig.matchPattern?.trim()) {
        compileTriggerRegex(rawConfig.matchPattern.trim(), rawConfig.matchFlags ?? "i");
      }
      rawConfig.url = url;
      rawConfig.method = rawConfig.method === "POST" || rawConfig.method === "HEAD" ? rawConfig.method : "GET";
      rawConfig.extractMode = rawConfig.extractMode === "html" || rawConfig.extractMode === "links" || rawConfig.extractMode === "json"
        ? rawConfig.extractMode
        : "text";
      rawConfig.matchMode = matchMode;
      intervalSec = clampInterval(input.intervalSec, DEFAULT_POLL_INTERVAL_SEC);
      nextCheckAt = now + intervalSec * 1_000;
      if (input.baselineText !== undefined) {
        baselineHash = sha1Normalized(input.baselineText);
      }
      initialSummary = `每 ${intervalSec >= 60 ? `${Math.round(intervalSec / 60)} 分钟` : `${intervalSec} 秒`}轮询接口状态`;
      break;
    }

    case "tool_poll": {
      const toolId = rawConfig.toolId?.trim() ?? "";
      if (!toolId) throw new Error("tool_poll 必须提供要调用的 Keyline 小工具标识（toolId）。");
      rawConfig.toolId = toolId;
      rawConfig.matchMode = rawConfig.matchMode === "on_change" ? "on_change" : "on_non_empty";
      intervalSec = clampInterval(input.intervalSec, DEFAULT_POLL_INTERVAL_SEC);
      nextCheckAt = now + intervalSec * 1_000;
      if (input.baselineText !== undefined) {
        baselineHash = sha1Normalized(input.baselineText);
      }
      initialSummary = `每 ${intervalSec >= 60 ? `${Math.round(intervalSec / 60)} 分钟` : `${intervalSec} 秒`}运行小工具 ${toolId} 预筛`;
      break;
    }

    case "connector_event": {
      const hasFilter = Boolean(
        rawConfig.platform?.trim()
        || rawConfig.endpointId?.trim()
        || rawConfig.externalChatId?.trim()
        || rawConfig.chatTitleContains?.trim()
        || rawConfig.senderMatch?.trim()
        || rawConfig.textPattern?.trim(),
      );
      if (!hasFilter) {
        throw new Error("connector_event 至少需指定一项过滤条件（platform / externalChatId / chatTitleContains / senderMatch / textPattern）。");
      }
      if (rawConfig.textPattern?.trim()) {
        compileTriggerRegex(rawConfig.textPattern.trim(), rawConfig.matchFlags ?? "i");
      }
      if (rawConfig.senderMatch?.trim()) {
        compileTriggerRegex(rawConfig.senderMatch.trim(), "i");
      }
      initialSummary = "正在实时订阅外部渠道消息，匹配后立即唤醒";
      break;
    }

    case "file_event": {
      const resolvedTarget = expandHomePath(rawConfig.targetPath ?? "", input.defaultCwd);
      if (!resolvedTarget) {
        throw new Error("file_event 必须提供本地文件或目录路径（targetPath）。");
      }
      let mode = rawConfig.fileEventMode;
      if (!mode) {
        if (existsSync(resolvedTarget) && statSync(resolvedTarget).isDirectory()) {
          mode = "new_file";
        } else if (existsSync(resolvedTarget)) {
          mode = "modified";
        } else {
          mode = "exists";
        }
      }
      rawConfig.targetPath = resolvedTarget;
      rawConfig.fileEventMode = mode;
      const snapshot = captureFileBaseline(resolvedTarget, mode, rawConfig.extensions, rawConfig.globPattern);
      baselineHash = JSON.stringify(snapshot);
      intervalSec = clampInterval(input.intervalSec, DEFAULT_FILE_FALLBACK_INTERVAL_SEC);
      nextCheckAt = now + intervalSec * 1_000;
      initialSummary = `正在监听本地路径：${basename(resolvedTarget) || resolvedTarget}`;
      break;
    }

    case "webhook_signal": {
      signalToken = rawConfig.signalToken?.trim() || randomBytes(24).toString("hex");
      rawConfig.signalToken = signalToken;
      initialSummary = "等待本地回调 URL 或 CLI 信号唤醒";
      break;
    }

    case "timer": {
      const explicitWakeAt = typeof rawConfig.wakeAt === "number" && Number.isFinite(rawConfig.wakeAt)
        ? Math.round(rawConfig.wakeAt)
        : undefined;
      const delaySec = typeof rawConfig.delaySec === "number" && Number.isFinite(rawConfig.delaySec)
        ? Math.max(5, Math.min(MAX_DURATION_SEC, Math.round(rawConfig.delaySec)))
        : undefined;
      const rawInterval = typeof input.intervalSec === "number" && Number.isFinite(input.intervalSec)
        ? Math.max(15, Math.min(MAX_DURATION_SEC, Math.round(input.intervalSec)))
        : undefined;

      const targetTime = explicitWakeAt ?? (delaySec !== undefined
        ? now + delaySec * 1_000
        : (rawInterval !== undefined ? now + rawInterval * 1_000 : undefined));
      if (!targetTime) {
        throw new Error("timer 必须提供 wakeAt（时间戳）、delaySec（延迟秒数）或 intervalSec。");
      }
      rawConfig.wakeAt = targetTime;
      if (delaySec !== undefined) rawConfig.delaySec = delaySec;
      if (maxTriggers > 1) {
        intervalSec = rawInterval ?? delaySec ?? DEFAULT_POLL_INTERVAL_SEC;
      }
      nextCheckAt = targetTime;
      initialSummary = `预计 ${formatDurationCompact(Math.max(0, targetTime - now))}后唤醒`;
      break;
    }

    case "matter_event": {
      const deps = Array.isArray(rawConfig.waitForMatterIds)
        ? [...new Set(rawConfig.waitForMatterIds.map((x) => String(x).trim()).filter(Boolean))]
        : [];
      if (deps.length === 0) {
        throw new Error("matter_event 必须提供至少一个前置任务 ID（waitForMatterIds）。");
      }
      rawConfig.waitForMatterIds = deps;
      rawConfig.waitMode = rawConfig.waitMode === "any" ? "any" : "all";
      intervalSec = 30;
      nextCheckAt = now + 5_000;
      initialSummary = `等待 ${deps.length} 个前置任务完成`;
      break;
    }
  }

  return {
    kind,
    config: rawConfig,
    ...(intervalSec !== undefined ? { intervalSec } : {}),
    ...(nextCheckAt !== undefined ? { nextCheckAt } : {}),
    ...(baselineHash !== undefined ? { baselineHash } : {}),
    ...(signalToken ? { signalToken } : {}),
    initialSummary,
  };
}

export async function probeCommandTrigger(
  config: WakeupWatchConfig,
  state: TriggerProbeState,
): Promise<TriggerProbeOutcome> {
  const command = config.command ?? "";
  const cwd = config.cwd || process.cwd();
  const timeoutSec = config.probeTimeoutSec ?? DEFAULT_PROBE_TIMEOUT_SEC;
  const matchMode = config.matchMode ?? "exit_zero";

  try {
    const res = await runShellProbe({ command, cwd, timeoutSec });
    if (res.timedOut) {
      return {
        outcome: "error",
        error: `探测命令超时（>${timeoutSec}s）`,
        outputPreview: boundText(res.output, MAX_TRIGGER_PREVIEW_CHARS),
      };
    }

    const preview = boundText(res.output, MAX_TRIGGER_PREVIEW_CHARS);

    if (matchMode === "exit_zero") {
      if (res.exitCode === 0) {
        return {
          outcome: "matched",
          summary: "探测命令返回退出码 0，条件已满足",
          evidence: preview || "(退出码 0，无标准输出)",
          payload: { exitCode: 0, output: preview },
          outputPreview: preview,
        };
      }
      return {
        outcome: "pending",
        summary: `未命中（退出码 ${res.exitCode ?? "null"}${preview ? `：${boundText(preview.split("\n")[0] ?? "", 90)}` : ""}）`,
        outputPreview: preview,
      };
    }

    if (matchMode === "exit_nonzero") {
      if (res.exitCode !== 0) {
        return {
          outcome: "matched",
          summary: `探测命令返回非零退出码（${res.exitCode ?? "null"}），条件已满足`,
          evidence: preview || `(退出码 ${res.exitCode ?? "null"})`,
          payload: { exitCode: res.exitCode, output: preview },
          outputPreview: preview,
        };
      }
      return {
        outcome: "pending",
        summary: "未命中（退出码 0，状态未变化）",
        outputPreview: preview,
      };
    }

    // For regex_match / regex_not_match / output_change, non-zero exit code indicates probe failure
    if (res.exitCode !== 0 && (matchMode !== "regex_match" || !res.output)) {
      return {
        outcome: "error",
        error: `探测命令执行失败（exitCode=${res.exitCode ?? "null"}）`,
        outputPreview: preview,
      };
    }

    if (matchMode === "regex_match") {
      const re = compileTriggerRegex(config.matchPattern ?? "", config.matchFlags ?? "i");
      if (re.test(res.output)) {
        return {
          outcome: "matched",
          summary: `探测输出命中规则 /${config.matchPattern}/`,
          evidence: preview,
          payload: { exitCode: res.exitCode, output: preview },
          outputPreview: preview,
        };
      }
      return {
        outcome: "pending",
        summary: `未命中正则（最新：${boundText(preview.replace(/\s+/g, " "), 80) || "无输出"}）`,
        outputPreview: preview,
      };
    }

    if (matchMode === "regex_not_match") {
      const re = compileTriggerRegex(config.matchPattern ?? "", config.matchFlags ?? "i");
      if (!re.test(res.output)) {
        return {
          outcome: "matched",
          summary: `探测输出已不再包含 /${config.matchPattern}/（状态已转变）`,
          evidence: preview || "(命令正常返回空输出)",
          payload: { exitCode: res.exitCode, output: preview },
          outputPreview: preview,
        };
      }
      return {
        outcome: "pending",
        summary: `仍处于等待态（匹配 /${boundText(config.matchPattern ?? "", 32)}/）`,
        outputPreview: preview,
      };
    }

    // output_change
    const hash = sha1Normalized(res.output);
    if (!state.baselineHash) {
      return {
        outcome: "pending",
        summary: "已采集首次探测基线，继续监测后续变化",
        baselineHash: hash,
        outputPreview: preview,
      };
    }
    if (state.baselineHash !== hash) {
      const diff = computeWebDiffSummary(state.lastOutputPreview, preview);
      return {
        outcome: "matched",
        summary: "探测命令输出发生变更",
        evidence: `${diff}\n\n最新输出：\n${preview}`,
        baselineHash: hash,
        fingerprint: hash,
        payload: { exitCode: res.exitCode, diff, output: preview },
        outputPreview: preview,
      };
    }

    return {
      outcome: "pending",
      summary: "探测输出与基线一致，继续等待",
      outputPreview: preview,
    };
  } catch (err) {
    return { outcome: "error", error: errorMessage(err) };
  }
}

export interface SharedWebFetchResult {
  ok: boolean;
  status: number;
  statusText?: string;
  rawText: string;
  extracted: string;
  hash: string;
}

/**
 * Shared Layer 1 web fetch & content extraction adapter used by both
 * AsyncWakeupManager (`http_poll`) and SignalFlowEngine (`web_url`).
 */
export async function fetchAndExtractWebContent(params: {
  url: string;
  method?: "GET" | "POST" | "HEAD";
  headers?: Record<string, string>;
  body?: string;
  selector?: string;
  extractMode?: "text" | "html" | "links" | "json";
  userAgent?: string;
  timeoutMs?: number;
  fetcher?: (
    url: string,
    init: RequestInit,
  ) => Promise<{ ok: boolean; status: number; statusText?: string; text: string }>;
}): Promise<SharedWebFetchResult> {
  const method = params.method ?? "GET";
  const timeoutMs = Math.max(1_000, params.timeoutMs ?? 15_000);
  const fetcher = params.fetcher ?? (async (targetUrl: string, init: RequestInit) => {
    const resp = await fetch(targetUrl, {
      ...init,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = method === "HEAD" ? "" : await resp.text();
    return { ok: resp.ok, status: resp.status, statusText: resp.statusText, text };
  });

  const headers: Record<string, string> = {
    "User-Agent": params.userAgent ?? "Keyline-TriggerRuntime/1.0",
    Accept: "application/json, text/html, text/plain, */*",
    ...(params.headers ?? {}),
  };
  const init: RequestInit = {
    method,
    headers,
    ...(method === "POST" && params.body !== undefined ? { body: params.body } : {}),
  };

  const resp = await fetcher(params.url, init);
  if (!resp.ok) {
    return {
      ok: false,
      status: resp.status,
      statusText: resp.statusText,
      rawText: resp.text,
      extracted: "",
      hash: "",
    };
  }

  const { extracted, hash } = extractWebWatcherContent(resp.text, {
    selector: params.selector,
    extractMode: params.extractMode ?? "text",
  });
  return {
    ok: true,
    status: resp.status,
    statusText: resp.statusText,
    rawText: resp.text,
    extracted,
    hash,
  };
}

/**
 * Shared Layer 1 normalization for 0-Token micro-tool polling outputs.
 */
export function normalizeMicroToolSignalBatch(out: unknown): {
  items: unknown[];
  nextCursor?: string;
  skipped: boolean;
} {
  if (out === null || out === undefined || out === false) {
    return { items: [], skipped: true };
  }
  if (Array.isArray(out)) {
    return { items: out, skipped: false };
  }
  if (typeof out === "object") {
    const rec = out as Record<string, unknown>;
    const nextCursor = typeof rec.cursor === "string" ? rec.cursor : undefined;
    if (rec.skip === true || rec.skipped === true || rec.changed === false) {
      return { items: [], ...(nextCursor !== undefined ? { nextCursor } : {}), skipped: true };
    }
    if (Array.isArray(rec.items)) {
      return { items: rec.items, ...(nextCursor !== undefined ? { nextCursor } : {}), skipped: false };
    }
    if (Array.isArray(rec.signals)) {
      return { items: rec.signals, ...(nextCursor !== undefined ? { nextCursor } : {}), skipped: false };
    }
    if (Array.isArray(rec.records)) {
      return { items: rec.records, ...(nextCursor !== undefined ? { nextCursor } : {}), skipped: false };
    }
    return { items: [rec], ...(nextCursor !== undefined ? { nextCursor } : {}), skipped: false };
  }
  if (typeof out === "string" && out.trim()) {
    return { items: [{ text: out.trim() }], skipped: false };
  }
  return { items: [], skipped: true };
}

export async function probeHttpTrigger(
  config: WakeupWatchConfig,
  state: TriggerProbeState,
  deps: Pick<TriggerEvalDeps, "fetcher">,
): Promise<TriggerProbeOutcome> {
  const url = config.url ?? "";
  const method = config.method ?? "GET";
  const matchMode = config.matchMode ?? "output_change";

  try {
    const resp = await fetchAndExtractWebContent({
      url,
      method,
      headers: config.headers,
      body: config.body,
      selector: config.selector,
      extractMode: config.extractMode ?? "text",
      userAgent: "Keyline-AsyncWakeup/1.0",
      fetcher: deps.fetcher,
    });
    if (matchMode === "status_ok") {
      const preview = boundText(resp.rawText.trim(), MAX_TRIGGER_PREVIEW_CHARS);
      if (resp.ok) {
        return {
          outcome: "matched",
          summary: `HTTP ${resp.status} 就绪，条件已满足`,
          evidence: preview || `HTTP ${resp.status}`,
          payload: { status: resp.status, url, body: preview },
          outputPreview: preview,
        };
      }
      return {
        outcome: "pending",
        summary: `接口尚未就绪（HTTP ${resp.status}）`,
        outputPreview: preview,
      };
    }

    if (!resp.ok) {
      return {
        outcome: "error",
        error: `HTTP ${resp.status}`,
        outputPreview: boundText(resp.rawText, 600),
      };
    }

    const { extracted, hash } = resp;
    const preview = boundText(extracted, MAX_TRIGGER_PREVIEW_CHARS);

    if (matchMode === "json_equals") {
      const expected = String(config.matchPattern ?? "").trim();
      let actual = extracted.trim();
      try {
        const parsed = JSON.parse(actual);
        actual = typeof parsed === "string" ? parsed : JSON.stringify(parsed);
      } catch { /* compare raw trimmed */ }
      if (actual === expected) {
        return {
          outcome: "matched",
          summary: `接口字段值已等于「${boundText(expected, 48)}」`,
          evidence: preview,
          payload: { status: resp.status, url, value: actual },
          outputPreview: preview,
        };
      }
      return {
        outcome: "pending",
        summary: `当前值「${boundText(actual, 48)}」≠ 目标「${boundText(expected, 48)}」`,
        outputPreview: preview,
      };
    }

    if (matchMode === "regex_match" || matchMode === "regex_not_match") {
      const re = compileTriggerRegex(config.matchPattern ?? "", config.matchFlags ?? "i");
      const matched = matchMode === "regex_match" ? re.test(extracted) : !re.test(extracted);
      if (matched) {
        return {
          outcome: "matched",
          summary: matchMode === "regex_match"
            ? `接口内容命中规则 /${config.matchPattern}/`
            : `接口内容已不再包含 /${config.matchPattern}/`,
          evidence: preview,
          payload: { status: resp.status, url, excerpt: preview },
          outputPreview: preview,
        };
      }
      return {
        outcome: "pending",
        summary: `接口内容未满足条件（HTTP ${resp.status}）`,
        outputPreview: preview,
      };
    }

    // output_change
    if (!state.baselineHash) {
      return {
        outcome: "pending",
        summary: "已采集接口初始基线，等待变更",
        baselineHash: hash,
        outputPreview: preview,
      };
    }
    if (state.baselineHash !== hash) {
      const diff = computeWebDiffSummary(state.lastOutputPreview, preview);
      return {
        outcome: "matched",
        summary: "接口/网页目标内容发生变更",
        evidence: `${diff}\n\n最新摘录：\n${preview}`,
        baselineHash: hash,
        fingerprint: hash,
        payload: { status: resp.status, url, diff, excerpt: preview },
        outputPreview: preview,
      };
    }

    return {
      outcome: "pending",
      summary: "接口内容无变化，继续等待",
      outputPreview: preview,
    };
  } catch (err) {
    return { outcome: "error", error: errorMessage(err) };
  }
}

export async function probeToolTrigger(
  config: WakeupWatchConfig,
  state: TriggerProbeState,
  scope: TriggerEvalScope,
  deps: Pick<TriggerEvalDeps, "runMicroTool">,
): Promise<TriggerProbeOutcome> {
  if (!deps.runMicroTool) {
    return { outcome: "error", error: "当前运行时未挂载小工具预筛执行器" };
  }
  const toolId = config.toolId ?? "";
  const gateMode = config.matchMode === "on_change" ? "on_change" : "on_non_empty";

  try {
    const res = await deps.runMicroTool(toolId, config.toolInput ?? {}, scope);
    const preview = boundText(res.outputText, MAX_TRIGGER_PREVIEW_CHARS);
    const gate = evaluateTwoStageGate({
      mode: gateMode,
      toolOutputText: res.outputText,
      rawOutput: res.rawOutput,
      previousHash: state.baselineHash,
    });

    if (gateMode === "on_change" && !state.baselineHash && gate.shouldWakeAgent) {
      return {
        outcome: "pending",
        summary: "已采集小工具初始基线，等待变更",
        baselineHash: gate.hash,
        outputPreview: preview,
      };
    }
    if (gate.shouldWakeAgent) {
      return {
        outcome: "matched",
        summary: `小工具 ${toolId} 预筛命中唤醒条件`,
        evidence: preview,
        baselineHash: gate.hash,
        fingerprint: gate.hash,
        payload: { toolId, output: res.rawOutput },
        outputPreview: preview,
      };
    }
    return {
      outcome: "pending",
      summary: gate.skipReason ?? "小工具预筛未命中条件，继续等待",
      baselineHash: gate.hash,
      outputPreview: preview,
    };
  } catch (err) {
    return { outcome: "error", error: errorMessage(err) };
  }
}

export function probeFileTrigger(
  config: WakeupWatchConfig,
  state: TriggerProbeState,
): TriggerProbeOutcome {
  const targetPath = config.targetPath ?? "";
  const mode = config.fileEventMode ?? "exists";

  let prev: FileBaselineSnapshot = { mode };
  if (state.baselineHash) {
    try {
      prev = JSON.parse(state.baselineHash) as FileBaselineSnapshot;
    } catch { /* ignore */ }
  }

  if (mode === "new_file") {
    const currentFiles = listMatchingDirFiles(targetPath, config.extensions, config.globPattern);
    const prevSet = new Set(prev.files ?? []);
    const added = currentFiles.filter((name) => !prevSet.has(name));
    if (added.length > 0) {
      const addedPaths = added.slice(0, 10).map((name) => join(targetPath, name));
      const nextSnapshot: FileBaselineSnapshot = { mode, files: currentFiles.slice(0, 500) };
      return {
        outcome: "matched",
        summary: `检测到 ${added.length} 个新文件：${added.slice(0, 3).join("、")}`,
        evidence: addedPaths.join("\n"),
        baselineHash: JSON.stringify(nextSnapshot),
        payload: { directory: targetPath, addedFiles: addedPaths },
        outputPreview: addedPaths.join("\n"),
      };
    }
    return {
      outcome: "pending",
      summary: `目录暂无新匹配文件（共 ${currentFiles.length} 个已有文件）`,
    };
  }

  const exists = existsSync(targetPath);
  if (mode === "exists") {
    if (exists) {
      const st = statSync(targetPath);
      return {
        outcome: "matched",
        summary: `目标文件已出现：${basename(targetPath)}（${st.size} 字节）`,
        evidence: `${targetPath}\nsize=${st.size}\nmtime=${new Date(st.mtimeMs).toISOString()}`,
        payload: { path: targetPath, size: st.size, mtimeMs: st.mtimeMs },
      };
    }
    return {
      outcome: "pending",
      summary: "目标路径尚未出现，继续等待",
    };
  }

  // mode === "modified"
  if (exists) {
    const st = statSync(targetPath);
    const nextSig = `${Math.round(st.mtimeMs)}:${st.size}`;
    if (prev.sig && prev.sig !== nextSig) {
      const nextSnapshot: FileBaselineSnapshot = { mode, exists: true, sig: nextSig };
      return {
        outcome: "matched",
        summary: `目标文件已更新：${basename(targetPath)}（${st.size} 字节）`,
        evidence: `${targetPath}\nsize=${st.size}\nmtime=${new Date(st.mtimeMs).toISOString()}`,
        baselineHash: JSON.stringify(nextSnapshot),
        payload: { path: targetPath, size: st.size, mtimeMs: st.mtimeMs },
      };
    }
    if (!prev.sig) {
      const nextSnapshot: FileBaselineSnapshot = { mode, exists: true, sig: nextSig };
      return {
        outcome: "pending",
        summary: "已记录文件基线，等待更新",
        baselineHash: JSON.stringify(nextSnapshot),
      };
    }
  }

  return {
    outcome: "pending",
    summary: "目标文件未变更，继续等待",
  };
}

export function probeMatterTrigger(
  config: WakeupWatchConfig,
  deps: Pick<TriggerEvalDeps, "isMatterReady">,
): TriggerProbeOutcome {
  const depIds = config.waitForMatterIds ?? [];
  if (depIds.length === 0 || !deps.isMatterReady) {
    return { outcome: "pending", summary: "前置任务仍在进行中" };
  }
  const statuses = depIds.map((id) => ({ id, ...deps.isMatterReady!(id) }));
  const satisfied = config.waitMode === "any"
    ? statuses.some((s) => s.ready)
    : statuses.every((s) => s.ready);

  if (!satisfied) {
    const done = statuses.filter((s) => s.ready).length;
    return {
      outcome: "pending",
      summary: `前置任务进度 ${done}/${statuses.length}`,
      nextIntervalSec: 30,
    };
  }

  const readyLines = statuses
    .filter((s) => s.ready)
    .map((s) => `- 「${s.title}」：${s.summary || "已完成"}`);
  const titles = statuses.filter((s) => s.ready).map((s) => `「${s.title}」`).join("、");
  return {
    outcome: "matched",
    summary: `前置任务${titles}已完成`,
    evidence: readyLines.join("\n"),
    payload: { dependencies: statuses },
  };
}

export function matchConnectorEventTrigger(
  config: WakeupWatchConfig,
  obs: ConnectorEventObservation,
): {
  matched: boolean;
  summary?: string;
  evidence?: string;
  payload?: Record<string, unknown>;
} {
  if (obs.isLocalManagedBot && !config.includeLocalBots) return { matched: false };
  if (config.platform && config.platform.trim().toLowerCase() !== obs.platform.toLowerCase()) {
    return { matched: false };
  }
  if (config.endpointId && config.endpointId.trim() !== obs.endpointId) {
    return { matched: false };
  }
  if (config.externalChatId && config.externalChatId.trim() !== obs.externalChatId) {
    return { matched: false };
  }
  if (config.chatTitleContains) {
    const hay = (obs.chatTitle ?? "").toLowerCase();
    if (!hay.includes(config.chatTitleContains.trim().toLowerCase())) {
      return { matched: false };
    }
  }
  if (config.senderMatch) {
    const senderHay = [obs.senderName ?? "", obs.senderOpenId ?? ""].join(" ").trim();
    if (!senderHay || !matchesPatternOrSubstring(senderHay, config.senderMatch.trim(), "i")) {
      return { matched: false };
    }
  }
  if (config.textPattern) {
    if (!matchesPatternOrSubstring(obs.text, config.textPattern.trim(), config.matchFlags ?? "i")) {
      return { matched: false };
    }
  }

  const chatLabel = obs.chatTitle?.trim() || obs.externalChatId;
  const senderLabel = obs.senderName?.trim() || obs.senderOpenId || "外部发送人";
  const summary = `收到 ${obs.platform}「${chatLabel}」来自 ${senderLabel} 的匹配消息`;
  const evidence = [
    `平台：${obs.platform}`,
    `会话：${chatLabel} (${obs.externalChatId})`,
    `发送人：${senderLabel}${obs.senderOpenId ? ` (${obs.senderOpenId})` : ""}`,
    ...(obs.sourceUrl ? [`链接：${obs.sourceUrl}`] : []),
    `内容：\n${boundText(obs.text, 2_800)}`,
  ].join("\n");

  return {
    matched: true,
    summary,
    evidence,
    payload: {
      platform: obs.platform,
      endpointId: obs.endpointId,
      externalChatId: obs.externalChatId,
      chatTitle: obs.chatTitle,
      senderName: obs.senderName,
      senderOpenId: obs.senderOpenId,
      text: obs.text,
      sourceUrl: obs.sourceUrl,
      timestamp: obs.timestamp,
    },
  };
}
