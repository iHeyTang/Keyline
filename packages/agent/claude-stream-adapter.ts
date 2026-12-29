import { spawnRuntime } from "./runtime-command.ts";
import { type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import {
  boundText,
  errorMessage,
  type BrokerAdapterAttachState,
  type BrokerPendingPermissionBinding,
  type ExecutionSafetyMode,
} from "./protocol.ts";
import type { BrokerProcessHandle } from "./runtime-broker-client.ts";
import { isNoiseLogLine, isTransientRetryMessage, parseStructuredCliLine } from "./execution-trace.ts";
import { boundMediaAwareToolPayload } from "./media-provenance.ts";
import {
  classifyDestructiveCommandRisk,
  classifyKeylineNativeMcpPermission,
  classifyRuntimePermissionAction,
  classifyPluginTool,
  expandAuthorizedDirsForWorktrees,
  extractKeylineMcpToolNameFromInput,
  extractShellCommandFromInput,
  formatRuntimePermissionTitle,
  formatRuntimeTimeoutError,
  hasConflictingMcpToolAlias,
  hasForeignMcpServerAlias,
  hasUnsafeShellRemovalForAutoApprove,
  isFileEditWithinAuthorizedWorkspace,
  isSensitiveMetadataHost,
  isKeylineOwnedTempTool,
  isSessionApprovalChoice,
  macOsHeadlessChromiumKeychainGuardNote,
  MAX_APPROVAL_SUMMARY_BYTES,
  normalizePermissionDecision,
  PauseableTimeout,
  sanitizeRuntimePermissionDetail,
  shouldDeferAutoApproveToAiReviewer,
  splitNativeQaRemovalRetryNote,
  summarizeToolInputPreview,
  type RuntimeTimeoutReason,
} from "./runtime-permissions.ts";
import {
  buildInspectedPermissionOptions,
  buildInspectionDetailFields,
  inspectRuntimePermissionRequest,
} from "./approval-command-inspector.ts";
import type {
  CliProcessConfig,
  RuntimeContextUsage,
  RuntimeEvent,
  RuntimeLaunchRequest,
} from "./runtime-adapter.ts";

const MAX_LOG_LINE_BYTES = 4_096;
const MAX_OUTPUT_BYTES = 128 * 1024;

export interface ClaudeStreamControlOptions {
  executable: string;
  baseArgs: string[];
  cfg: CliProcessConfig;
  request: RuntimeLaunchRequest;
  fullPrompt: string;
  env: NodeJS.ProcessEnv;
  safetyMode: ExecutionSafetyMode;
  extraWritableDirs?: readonly string[];
  upstreamAutoReviewed?: boolean;
  engineLabel: string;
  killGracefully: (child: ChildProcessWithoutNullStreams) => void;
  formatCliFailureMessage: (raw: unknown, exitCode?: number | null) => string;
  /** When set, reattaches to an already-running broker-hosted Claude stream process after a planned restart. */
  reattachState?: BrokerAdapterAttachState;
}

export function buildClaudeControlArgs(baseArgs: readonly string[]): string[] {
  const args = [...baseArgs];
  if (!args.includes("--input-format")) {
    args.push("--input-format", "stream-json");
  }
  if (!args.includes("--output-format")) {
    args.push("--output-format", "stream-json");
  }
  if (!args.includes("--verbose")) {
    args.push("--verbose");
  }
  if (!args.includes("--permission-prompt-tool")) {
    args.push("--permission-prompt-tool", "stdio");
  }
  return args;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

/** Shared by bidirectional Claude control and one-shot stream-json launches. */
export function trackClaudeContextUsage(report: RuntimeLaunchRequest["onContextUsage"]) {
  if (!report) return;
  let last: { inputTokens: number; model?: string } | undefined;
  let completed: RuntimeContextUsage | undefined;
  return {
    observe(raw: string | Record<string, unknown> | undefined, sessionId?: string) {
      if (!sessionId || !raw || completed) return;
      let frame: Record<string, unknown> | undefined;
      if (typeof raw === "string") {
        try { frame = asRecord(JSON.parse(raw)); } catch { return; }
      } else {
        frame = raw;
      }
      if (frame?.session_id !== sessionId || frame.parent_tool_use_id != null || frame.agent_id
        || frame.isReplay || frame.isSynthetic || frame.error || frame.aborted) return;
      if (frame.type === "assistant") {
        const message = asRecord(frame.message);
        const usage = asRecord(message?.usage);
        if (!usage || message?.model === "<synthetic>") return;
        // Anthropic's three input buckets are disjoint on each assistant message.
        const input = usage.input_tokens;
        const read = usage.cache_read_input_tokens ?? 0;
        const write = usage.cache_creation_input_tokens ?? 0;
        if (typeof input !== "number" || typeof read !== "number" || typeof write !== "number"
          || ![input, read, write].every(n => Number.isSafeInteger(n) && n >= 0)) return;
        const inputTokens = input + read + write;
        if (Number.isSafeInteger(inputTokens) && inputTokens > 0) {
          last = { inputTokens, ...(typeof message?.model === "string" ? { model: message.model } : {}) };
        }
      } else if (frame.type === "result" && last && frame.subtype === "success" && !frame.is_error
        && frame.stop_reason !== "cancelled" && frame.stop_reason !== "canceled") {
        // result.usage and modelUsage contain aggregates. Only read the exact model's capacity.
        const windowTokens = last.model ? asRecord(asRecord(frame.modelUsage)?.[last.model])?.contextWindow : undefined;
        completed = {
          inputTokens: last.inputTokens,
          ...(typeof windowTokens === "number" && Number.isSafeInteger(windowTokens) && windowTokens > 0
            ? { windowTokens } : {}),
        };
      }
    },
    complete() {
      if (completed) {
        try { report(completed); } catch { /* Optional telemetry. */ }
      }
    },
  };
}

function describeClaudeToolRequest(
  engineLabel: string,
  toolName: string,
  toolInput: Record<string, unknown>,
): {
  title: string;
  summary: string;
  kindHint: string;
  detail: Record<string, unknown>;
} {
  const lower = toolName.toLowerCase();
  const command = typeof toolInput.command === "string" ? toolInput.command.trim() : undefined;
  const description = typeof toolInput.description === "string" ? toolInput.description.trim() : undefined;
  const filePath = typeof toolInput.file_path === "string"
    ? toolInput.file_path.trim()
    : (typeof toolInput.path === "string" ? toolInput.path.trim() : undefined);
  const url = typeof toolInput.url === "string" ? toolInput.url.trim() : undefined;

  if (lower === "bash" || lower === "shell" || lower === "terminal") {
    return {
      title: command
        ? `允许 ${engineLabel} 执行命令：${boundText(command.replace(/\s+/g, " "), 76)}`
        : `允许 ${engineLabel} 执行终端命令`,
      summary: description || `${engineLabel} 请求执行终端命令。`,
      kindHint: "execute",
      detail: {
        requestType: "command_execution",
        toolName,
        ...(command ? { command } : {}),
        ...(description ? { reason: description } : {}),
      },
    };
  }

  if (lower === "edit" || lower === "write" || lower === "multiedit" || lower === "notebookedit") {
    return {
      title: filePath
        ? `允许 ${engineLabel} 修改文件 ${boundText(filePath, 72)}`
        : `允许 ${engineLabel} 写入文件`,
      summary: description || `${engineLabel} 请求通过 ${toolName} 修改文件内容。`,
      kindHint: "edit",
      detail: {
        requestType: "file_change",
        toolName,
        ...(filePath ? { paths: [filePath] } : {}),
        ...(description ? { reason: description } : {}),
        toolInput: summarizeToolInputPreview(toolInput, 600),
      },
    };
  }

  if (lower === "webfetch" || lower === "websearch") {
    let networkHost = url;
    if (url) {
      try {
        networkHost = new URL(url).hostname || url;
      } catch {
        networkHost = url;
      }
    }
    return {
      title: url
        ? `允许 ${engineLabel} 访问 ${boundText(url, 72)}`
        : `允许 ${engineLabel} 执行联网查询`,
      summary: description || `${engineLabel} 请求通过 ${toolName} 联网获取信息。`,
      kindHint: lower === "websearch" ? "websearch" : "fetch",
      detail: {
        requestType: "network",
        toolName,
        ...(networkHost ? { networkHost } : {}),
        toolInput: summarizeToolInputPreview(toolInput, 600),
      },
    };
  }

  return {
    title: `允许 ${engineLabel} 调用工具 ${toolName}`,
    summary: description || `${engineLabel} 请求调用工具 ${toolName}。`,
    kindHint: lower,
    detail: {
      requestType: "tool_call",
      toolName,
      ...(filePath ? { paths: [filePath] } : {}),
      ...(command ? { command } : {}),
      ...(description ? { reason: description } : {}),
      toolInput: summarizeToolInputPreview(toolInput, 600),
    },
  };
}

export async function runClaudeStreamControl(
  options: ClaudeStreamControlOptions,
  emit: (event: RuntimeEvent) => void,
): Promise<void> {
  const {
    executable,
    baseArgs,
    cfg,
    request,
    fullPrompt,
    env,
    safetyMode,
    engineLabel,
    killGracefully,
    formatCliFailureMessage,
    reattachState,
  } = options;

  if (request.signal.aborted) {
    emit({ type: "failed", error: "运行已停止。" });
    return;
  }

  let child: ChildProcessWithoutNullStreams | undefined;
  let brokerHandle: BrokerProcessHandle | undefined;
  let replayedEvents: import("./runtime-broker-server.ts").RuntimeBrokerEvent[] = [];

  if (reattachState) {
    if (!request.brokerClient?.isConnected()) {
      emit({ type: "failed", error: "Runtime Broker 未连接，无法重新接管 Claude 进程。", recoverable: true });
      return;
    }
    const attached = await request.brokerClient.attachProcess(
      reattachState.brokerProcId,
      reattachState.lastSeq,
      {},
    );
    brokerHandle = attached.handle;
    replayedEvents = attached.replayedEvents;
  } else if (request.brokerClient?.isConnected() && !request.quickMode) {
    const args = buildClaudeControlArgs(baseArgs);
    try {
      brokerHandle = await request.brokerClient.spawnProcess({
        executable,
        args,
        cwd: request.cwd,
        env,
        runId: request.runId,
      });
    } catch {
      brokerHandle = undefined;
    }
  }

  if (!brokerHandle) {
    const args = buildClaudeControlArgs(baseArgs);
    child = spawnRuntime(executable, args, {
      cwd: request.cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
  }

  const sessionRegex = cfg.sessionIdPattern ? new RegExp(cfg.sessionIdPattern) : undefined;
  let sessionBound = Boolean(reattachState?.externalSessionId);
  let boundSessionId = reattachState?.externalSessionId;
  const context = trackClaudeContextUsage(request.onContextUsage);
  let collectedText = reattachState?.collectedText ?? "";
  let fallbackLastText = reattachState?.fallbackLastText ?? "";
  let finalJsonResult = reattachState?.finalJsonResult ?? "";
  let lastJsonError = "";
  let hadFatalResultError = false;
  let stderrTail = reattachState?.stderrTail ?? "";
  let timedOut = false;
  let detachedForRestart = false;
  let bufferedThought = reattachState?.thoughtBuffer ?? "";
  const seenToolCallIds = new Set<string>(reattachState?.seenToolCallIds ?? []);
  const toolNamesById = new Map<string, string>(Object.entries(reattachState?.toolNamesById ?? {}));
  let stdinClosed = false;
  let triggerForceSettle = () => {};
  let resolveDetached: (() => void) | undefined;
  const sessionAllowedTools = new Set<string>(reattachState?.sessionAllowedTools ?? []);
  const pendingPermissions = new Map<string, BrokerPendingPermissionBinding>();

  const sendFrame = (payload: Record<string, unknown>) => {
    if (stdinClosed || detachedForRestart) return;
    if (brokerHandle) {
      if (brokerHandle.isAlive()) brokerHandle.writeLine(JSON.stringify(payload));
      return;
    }
    if (child && !child.killed && child.stdin.writable) {
      child.stdin.write(`${JSON.stringify(payload)}\n`);
    }
  };

  const closeStdinOnce = () => {
    if (stdinClosed || detachedForRestart) return;
    stdinClosed = true;
    if (brokerHandle) {
      brokerHandle.endStdin();
      return;
    }
    try { child?.stdin.end(); } catch { /* ignore */ }
  };

  const killTransport = () => {
    if (detachedForRestart) return;
    if (brokerHandle) {
      brokerHandle.kill();
      return;
    }
    if (child) killGracefully(child);
  };

  let timeoutReason: RuntimeTimeoutReason | null = null;
  const pauseableTimeout = new PauseableTimeout(
    request.timeoutMs,
    (reason) => {
      timedOut = true;
      timeoutReason = reason;
      closeStdinOnce();
      killTransport();
      triggerForceSettle();
    },
    {
      ...(request.idleTimeoutMs ? { idleTimeoutMs: request.idleTimeoutMs } : {}),
      ...(request.timeoutMinFloorMs ? { minTimeoutMs: request.timeoutMinFloorMs } : {}),
    },
  );
  request.onTimeoutControlReady?.({
    pause: () => pauseableTimeout.pause(),
    resume: () => pauseableTimeout.resume(),
    touch: () => pauseableTimeout.touch(),
  });

  const onAbort = () => {
    if (detachedForRestart) return;
    closeStdinOnce();
    killTransport();
    triggerForceSettle();
  };
  if (request.signal.aborted) {
    onAbort();
  } else {
    request.signal.addEventListener("abort", onAbort, { once: true });
  }

  const bindSession = (id: unknown, model?: string) => {
    if (!sessionBound && typeof id === "string" && id.trim()) {
      sessionBound = true;
      boundSessionId = id.trim();
      emit({ type: "session_bound", externalSessionId: boundSessionId, ...(model ? { model } : {}) });
    }
  };

  const effectiveUpstreamAutoReviewed = options.upstreamAutoReviewed === true || reattachState?.upstreamAutoReviewed === true;

  const detachForBrokerRestart = (): BrokerAdapterAttachState | null => {
    if (!brokerHandle || !brokerHandle.isAlive()) return null;
    detachedForRestart = true;
    const lastSeq = brokerHandle.detachForRestart();
    resolveDetached?.();
    return {
      protocol: "claude_stream",
      brokerProcId: brokerHandle.procId,
      lastSeq,
      ...(boundSessionId ? { externalSessionId: boundSessionId } : {}),
      ...(effectiveUpstreamAutoReviewed ? { upstreamAutoReviewed: true } : {}),
      collectedText,
      fallbackLastText,
      ...(finalJsonResult ? { finalJsonResult } : {}),
      thoughtBuffer: bufferedThought,
      ...(stderrTail ? { stderrTail } : {}),
      ...(cfg.sessionIdPattern ? { sessionIdPattern: cfg.sessionIdPattern } : {}),
      seenToolCallIds: [...seenToolCallIds].slice(-256),
      ...(toolNamesById.size > 0 ? { toolNamesById: Object.fromEntries([...toolNamesById.entries()].slice(-256)) } : {}),
      sessionAllowedTools: [...sessionAllowedTools],
      ...(pendingPermissions.size > 0 ? { pendingPermissions: [...pendingPermissions.values()] } : {}),
    };
  };
  if (brokerHandle) {
    request.onBrokerDetachReady?.(detachForBrokerRestart);
  }

  const flushThought = () => {
    const clean = bufferedThought.trim();
    bufferedThought = "";
    if (clean) emit({ type: "thinking", detail: boundText(clean, 1_600) });
  };

  const promotePreToolNarration = () => {
    const preText = collectedText.trim();
    if (!preText) return;
    fallbackLastText = preText;
    collectedText = "";
    emit({ type: "thinking", detail: boundText(preText, 1_600) });
  };

  const handleControlRequest = async (frame: Record<string, unknown>) => {
    const requestId = typeof frame.request_id === "string" ? frame.request_id : "";
    const reqObj = asRecord(frame.request) ?? {};
    const subtype = String(reqObj.subtype ?? "");
    if (!requestId) return;

    if (subtype !== "can_use_tool") {
      sendFrame({
        type: "control_response",
        response: {
          subtype: "success",
          request_id: requestId,
          response: {},
        },
      });
      return;
    }

    const toolName = typeof reqObj.tool_name === "string" ? reqObj.tool_name : "Tool";
    const toolInput = asRecord(reqObj.input) ?? {};
    const described = describeClaudeToolRequest(engineLabel, toolName, toolInput);
    const pluginName = /^mcp__keyline__([a-zA-Z0-9_]+)$/.exec(toolName)?.[1];
    const isForeignMcp = toolName.startsWith("mcp__") && !pluginName;
    const permissionKind = pluginName === "workspace_read_command" || isKeylineOwnedTempTool(pluginName) ? "mcp" : described.kindHint;
    const extraWritableDirs = options.extraWritableDirs ?? [];
    const command = typeof described.detail.command === "string" ? described.detail.command : undefined;
    const paths = Array.isArray(described.detail.paths)
      ? described.detail.paths.filter((p): p is string => typeof p === "string")
      : undefined;
    const networkHost = typeof described.detail.networkHost === "string" ? described.detail.networkHost : undefined;
    const pluginDecision = classifyPluginTool(pluginName, safetyMode, request.resolvePluginToolRisk);
    const nativeMcpDecision = pluginName
      ? classifyKeylineNativeMcpPermission(`mcp__keyline__${pluginName}`, safetyMode, toolInput, permissionKind === "mcp")
      : undefined;
    const hasForeignEnvelopeServer = hasForeignMcpServerAlias(toolInput);
    const hasConflictingEnvelopeTool = hasConflictingMcpToolAlias(toolInput);
    const envelopeToolName = extractKeylineMcpToolNameFromInput(toolInput);
    const hasMismatchedTool = Boolean(pluginName && envelopeToolName && pluginName.toLowerCase() !== envelopeToolName);
    const hasEnvelopeSpoofing = hasForeignEnvelopeServer || hasConflictingEnvelopeTool || hasMismatchedTool;
    const isKeylineNativeOrPlugin = Boolean(pluginName && !hasEnvelopeSpoofing && (pluginDecision || nativeMcpDecision));
    const isKeylineMcpBridgeTarget = Boolean(
      request.mcpEndpoint
      && isKeylineNativeOrPlugin
      && !isForeignMcp
      && !hasEnvelopeSpoofing
      && !extractShellCommandFromInput(toolInput),
    );
    const classified = pluginDecision
      ?? nativeMcpDecision
      ?? classifyRuntimePermissionAction(
      `${toolName} ${described.title}`,
      permissionKind,
      toolInput,
      safetyMode,
      {
        cwd: request.cwd,
        extraWritableDirs,
        ...(paths ? { paths } : {}),
        ...(isForeignMcp ? { foreignMcp: true } : {}),
      },
    );

    const inspection = inspectRuntimePermissionRequest({
      actionKind: classified.actionKind,
      engineLabel,
      rawTitle: described.title,
      command,
      toolName,
      rawInput: toolInput,
      cwd: request.cwd,
      paths,
      networkHost,
    });

    const expandedWritableDirs = expandAuthorizedDirsForWorktrees(request.cwd, extraWritableDirs);
    const commandRisk = command ? classifyDestructiveCommandRisk(command, { cwd: request.cwd, authorizedDirs: expandedWritableDirs }) : undefined;
    const isHighRiskCmd = commandRisk?.level === "high_risk";
    const manualRemoval = safetyMode === "auto_approve" && Boolean(command && hasUnsafeShellRemovalForAutoApprove(command, { cwd: request.cwd, authorizedDirs: expandedWritableDirs }));
    const hasRmCommand = manualRemoval || (commandRisk !== undefined && commandRisk.level !== "none");
    const isShellTool = /^(?:bash|shell|terminal)$/i.test(toolName);
    const isFileEditTool = /^(?:edit|write|multiedit|notebookedit)$/i.test(toolName);
    const isWebFetchTool = /^webfetch$/i.test(toolName);
    // Never fall back to blanket `"bash"` session allow — require a concrete scoped grantRuleKey
    // for shell tools so Keyline's host policy & project grants stay authoritative.
    const toolKey = isShellTool || isForeignMcp || classified.actionKind === "external_send"
      ? (inspection.grantRule ? `${classified.actionKind}:${inspection.grantRule.exactKey}` : "")
      : toolName.toLowerCase();
    let allow = false;
    let denyMessage = "用户在 Keyline 审批弹窗中拒绝了该操作。";

    const deferToAiReviewer = safetyMode === "auto_approve"
      && !effectiveUpstreamAutoReviewed
      && request.aiAutoReviewEnabled === true
      && Boolean(request.onPermissionRequest)
      && shouldDeferAutoApproveToAiReviewer(`${toolName} ${described.title}`, permissionKind, toolInput, {
        cwd: request.cwd,
        extraWritableDirs: expandedWritableDirs,
        ...(paths ? { paths } : {}),
        foreignMcp: isForeignMcp,
      });

    const inWorkspaceEdit = isFileEditTool
      && !effectiveUpstreamAutoReviewed
      && !isForeignMcp
      && (safetyMode === "auto_approve" || safetyMode === "workspace_write")
      && classified.decision !== "reject"
      && isFileEditWithinAuthorizedWorkspace(paths ?? [], undefined, request.cwd, expandedWritableDirs);

    const readOnlyFastAllow = !isKeylineNativeOrPlugin
      && !effectiveUpstreamAutoReviewed
      && !isFileEditTool
      && !isShellTool
      && !isForeignMcp
      && !isWebFetchTool
      && !networkHost
      && classified.decision === "allow"
      && !deferToAiReviewer
      && !manualRemoval;

    const staticAllowable = safetyMode === "auto_approve"
      && !effectiveUpstreamAutoReviewed
      && !isForeignMcp
      && !manualRemoval
      && !isHighRiskCmd
      && !isSensitiveMetadataHost(networkHost)
      && classified.decision === "allow"
      && (inWorkspaceEdit || readOnlyFastAllow || isShellTool || isWebFetchTool);

    const splitNote = isShellTool
      ? splitNativeQaRemovalRetryNote(command, safetyMode, { cwd: request.cwd, authorizedDirs: expandedWritableDirs })
      : undefined;
    const headlessChromiumGuardNote = isShellTool
      ? macOsHeadlessChromiumKeychainGuardNote(command)
      : undefined;
    if (splitNote) {
      denyMessage = splitNote;
      emit({ type: "cli_log", stream: "stderr", line: `[claude-permission] ${splitNote}` });
    } else if (headlessChromiumGuardNote) {
      denyMessage = headlessChromiumGuardNote;
      emit({ type: "cli_log", stream: "stderr", line: `[claude-permission] ${headlessChromiumGuardNote}` });
    } else if (hasEnvelopeSpoofing && Boolean(pluginName)) {
      allow = false;
      denyMessage = "MCP 工具来源校验未通过（服务名或工具名存在冲突），已拒绝执行。";
    } else if (isKeylineMcpBridgeTarget) {
      // Authentic Keyline native/plugin MCP calls are enforced solely inside LocalMcpBridge,
      // which returns readonly, gateway, capability, and approval denials as normal tool responses.
      allow = true;
    } else if (classified.decision === "reject") {
      allow = false;
      denyMessage = safetyMode === "readonly"
        ? "当前安全策略已拒绝该操作：当前伙伴或任务处于只读安全模式（readonly），禁止执行写操作或外部命令。请勿重复该调用，可改用只读方式继续或向用户说明限制。"
        : "当前安全策略已拒绝该操作，未执行。请勿原样重复该调用，改用允许的方式继续或向用户说明限制。";
    } else if (isKeylineNativeOrPlugin && classified.decision === "allow") {
      // Keyline's own LocalMcpBridge enforces host-side permissions & approval cards directly.
      allow = true;
    } else if (safetyMode === "full_auto" && !manualRemoval) {
      allow = true;
    } else if (request.onPermissionRequest) {
      // Always route non-Keyline-native actions through Keyline's unified permission gate so
      // cross-engine `require_ask` tightening rules, workspace bounds, and project grants stay authoritative.
      pauseableTimeout.pause();
      let detachedDecision = false;
      const approvalTitle = inspection.suggestedTitle
        ?? formatRuntimePermissionTitle(described.title, {
          engineLabel,
          command,
          fallback: `允许 ${engineLabel} 调用工具 ${toolName}`,
        });
      try {
        const decision = normalizePermissionDecision(
          await request.onPermissionRequest({
            actionKind: classified.actionKind,
            title: approvalTitle,
            summary: boundText(inspection.instantSummary || described.summary, MAX_APPROVAL_SUMMARY_BYTES),
            options: buildInspectedPermissionOptions(inspection, classified.actionKind)
              .filter(option => !manualRemoval || option.id === "accept" || option.id === "decline"),
            detail: sanitizeRuntimePermissionDetail({
              engine: engineLabel,
              cwd: request.cwd,
              ...described.detail,
              ...(effectiveUpstreamAutoReviewed ? { upstreamAutoReviewed: true } : {}),
              ...(inWorkspaceEdit ? { inWorkspaceEdit: true } : {}),
              ...(readOnlyFastAllow ? { readOnlyFastAllow: true } : {}),
              ...(staticAllowable ? { staticAutoApproveDecision: "allow" } : {}),
              ...buildInspectionDetailFields(inspection),
            }),
            onApprovalCreated: (approvalId) => {
              pendingPermissions.set(requestId, {
                rpcId: requestId,
                approvalId,
                approvalTitle,
                actionKind: classified.actionKind,
                permGroupKey: toolKey,
                hasRmCommand,
                canSession: !manualRemoval && Boolean(toolKey) && inspection.grantRule?.canSession !== false,
                toolName,
                toolInput,
              });
            },
          }),
        );
        if (decision.detachedForRestart || detachedForRestart) {
          detachedDecision = true;
          return;
        }
        pendingPermissions.delete(requestId);
        allow = decision.status === "approved";
        if (!allow && decision.note?.trim()) {
          denyMessage = decision.note.trim();
        }
      } catch (err) {
        pendingPermissions.delete(requestId);
        if (detachedForRestart) return;
        allow = false;
        denyMessage = `Keyline 审批弹窗创建失败，已自动拒绝：${errorMessage(err)}`;
        emit({
          type: "cli_log",
          stream: "stderr",
          line: boundText(`[claude-permission] ${denyMessage}`, MAX_LOG_LINE_BYTES),
        });
      } finally {
        if (!detachedDecision && !detachedForRestart) {
          pauseableTimeout.resume();
        }
      }
    } else {
      allow = classified.decision === "allow" && !deferToAiReviewer && !manualRemoval && !effectiveUpstreamAutoReviewed;
      if (!allow) {
        denyMessage = manualRemoval
          ? "当前非交互安全策略已拒绝该删除操作（缺少本轮独占临时文件凭据）。请改用其他方式或向用户说明。"
          : "当前非交互安全策略已拒绝该受限操作（运行环境不支持弹窗审批）。请改用只读或免审批方式继续，或向用户说明限制。";
      }
    }
    if (detachedForRestart) return;

    if (allow) {
      // Never forward child-CLI `updatedPermissions` so Keyline's unified gate stays authoritative
      // across every subsequent tool call (including newly learned `require_ask` tightening rules).
      const responsePayload: Record<string, unknown> = {
        behavior: "allow",
        updatedInput: toolInput,
      };
      sendFrame({
        type: "control_response",
        response: {
          subtype: "success",
          request_id: requestId,
          response: responsePayload,
        },
      });
    } else {
      sendFrame({
        type: "control_response",
        response: {
          subtype: "success",
          request_id: requestId,
          response: {
            behavior: "deny",
            message: denyMessage,
          },
        },
      });
    }
  };

  const parseJsonLine = (line: string): boolean => {
    let parsedFrame: Record<string, unknown> | undefined;
    if (line.trim().startsWith("{")) {
      try {
        const obj = JSON.parse(line) as unknown;
        if (obj && typeof obj === "object" && !Array.isArray(obj)) {
          parsedFrame = obj as Record<string, unknown>;
        }
      } catch {
        // Fall through to structured line parser
      }
    }
    if (parsedFrame?.type === "control_request") {
      void handleControlRequest(parsedFrame).catch((err) => {
        emit({
          type: "cli_log",
          stream: "stderr",
          line: boundText(`[claude-permission] 控制请求处理失败：${errorMessage(err)}`, MAX_LOG_LINE_BYTES),
        });
      });
      return true;
    }
    if (parsedFrame?.type === "control_response" || parsedFrame?.type === "keep_alive") {
      return true;
    }

    context?.observe(parsedFrame, boundSessionId);
    const actions = parseStructuredCliLine(line, {
      resolveToolName: (id) => toolNamesById.get(id),
    });
    if (actions === null) return false;
    for (const action of actions) {
      switch (action.type) {
        case "session":
          if (action.sessionId) bindSession(action.sessionId, action.model);
          if (action.model) emit({ type: "usage", usage: { model: action.model } });
          break;
        case "thinking":
          if (action.final) {
            bufferedThought = "";
            if (action.text.trim()) emit({ type: "thinking", detail: boundText(action.text.trim(), 1_600) });
          } else {
            bufferedThought = boundText(bufferedThought + action.text, 2_400);
          }
          break;
        case "tool_start": {
          const isUpdate = Boolean(action.isUpdate || (action.id && seenToolCallIds.has(action.id)));
          if (!isUpdate) {
            flushThought();
            promotePreToolNarration();
          }
          if (action.id) {
            seenToolCallIds.add(action.id);
            if (action.name) toolNamesById.set(action.id, action.name);
          }
          emit({
            type: "tool_start",
            id: action.id,
            name: action.name,
            ...(action.label ? { label: action.label } : {}),
            ...(action.input ? { input: boundMediaAwareToolPayload(action.name, action.input, 1_600) } : {}),
            ...(isUpdate ? { isUpdate: true } : {}),
          });
          break;
        }
        case "tool_end": {
          flushThought();
          // Late completions of already-started background tools or pure tool_result updates
          // must never demote already-streamed answer text into thinking.
          const isOneShotToolEnd = Boolean(
            action.id
            && action.name
            && !seenToolCallIds.has(action.id)
            && action.name !== "plan"
            && action.name !== "todo_list",
          );
          if (isOneShotToolEnd) {
            promotePreToolNarration();
          }
          const resolvedToolName = action.name || (action.id ? toolNamesById.get(action.id) : undefined) || "";
          if (action.id) {
            seenToolCallIds.add(action.id);
            toolNamesById.delete(action.id);
          }
          emit({
            type: "tool_end",
            id: action.id,
            ...(action.name || resolvedToolName ? { name: action.name || resolvedToolName } : {}),
            ...(action.label ? { label: action.label } : {}),
            ...(action.input ? { input: boundMediaAwareToolPayload(resolvedToolName, action.input, 1_600) } : {}),
            status: action.status,
            ...(action.output ? { output: boundMediaAwareToolPayload(resolvedToolName, action.output, 2_400) } : {}),
            ...(action.error ? { error: boundText(action.error, 800) } : {}),
          });
          break;
        }
        case "text_delta":
          flushThought();
          collectedText = boundText(
            collectedText + (collectedText && action.isAgentMessage && !collectedText.endsWith("\n") && !action.text.startsWith("\n") ? "\n" : "") + action.text,
            MAX_OUTPUT_BYTES,
          );
          emit({ type: "text_delta", text: action.text });
          break;
        case "final_result":
          flushThought();
          finalJsonResult = action.text;
          break;
        case "usage":
          emit({ type: "usage", usage: action.usage });
          break;
        case "rate_limit":
          emit({
            type: "rate_limit",
            windows: action.windows,
            ...(action.limitReached ? { limitReached: true } : {}),
            ...(action.resetsAt ? { resetsAt: action.resetsAt } : {}),
            ...(action.message ? { message: action.message } : {}),
          });
          break;
        case "error":
          flushThought();
          if (!isTransientRetryMessage(action.message)) {
            if (action.raw || action.message) lastJsonError = action.raw || action.message;
            if (
              (action.raw?.includes('"type":"result"') && action.raw.includes('"is_error":true'))
              || (action.raw?.includes('"type":"final"') && action.raw.includes('"kind":"error"'))
            ) {
              hadFatalResultError = true;
            }
          }
          break;
        case "turn_start":
          break;
      }
    }
    if (parsedFrame?.type === "result") {
      // Turn has finished; close stdin so the bidirectional stream-json process exits cleanly.
      closeStdinOnce();
    }
    return true;
  };

  const handleStdoutLine = (rawLine: string) => {
    if (detachedForRestart) return;
    if (rawLine.trim()) pauseableTimeout.touch();
    const line = boundText(rawLine, MAX_LOG_LINE_BYTES);
    emit({ type: "cli_log", stream: "stdout", line });
    if (sessionRegex) {
      const m = sessionRegex.exec(rawLine);
      if (m?.[1]) bindSession(m[1]);
    }
    if (!parseJsonLine(rawLine) && rawLine.trim() && !isNoiseLogLine(rawLine)) {
      collectedText = boundText(collectedText + (collectedText ? "\n" : "") + rawLine, MAX_OUTPUT_BYTES);
      emit({ type: "text_delta", text: rawLine + "\n" });
    }
  };

  const handleStderrLine = (rawLine: string) => {
    if (detachedForRestart) return;
    if (rawLine.trim()) pauseableTimeout.touch();
    const line = boundText(rawLine, MAX_LOG_LINE_BYTES);
    emit({ type: "cli_log", stream: "stderr", line });
    stderrTail = boundText(stderrTail + (stderrTail ? "\n" : "") + line, 2_048);
    if (sessionRegex) {
      const m = sessionRegex.exec(rawLine);
      if (m?.[1]) bindSession(m[1]);
    }
  };

  let stdoutLines: ReturnType<typeof createInterface> | undefined;
  let stderrLines: ReturnType<typeof createInterface> | undefined;
  if (child) {
    stdoutLines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    stderrLines = createInterface({ input: child.stderr, crlfDelay: Infinity });
    stdoutLines.on("line", handleStdoutLine);
    stderrLines.on("line", handleStderrLine);
  }

  // Re-attach pending permission approval waiters from before the restart.
  if (reattachState?.pendingPermissions?.length && request.onReattachApprovalWaiter) {
    for (const binding of reattachState.pendingPermissions) {
      const reqId = String(binding.rpcId);
      pendingPermissions.set(reqId, binding);
      pauseableTimeout.pause();
      void (async () => {
        try {
          const decision = normalizePermissionDecision(
            await request.onReattachApprovalWaiter!(binding.approvalId),
          );
          if (decision.detachedForRestart || detachedForRestart) return;
          pendingPermissions.delete(reqId);
          const allow = decision.status === "approved";
          const sessionAllow = isSessionApprovalChoice(decision);
          if (allow && sessionAllow && binding.permGroupKey && binding.canSession !== false) {
            sessionAllowedTools.add(binding.permGroupKey);
          }
          if (allow) {
            sendFrame({
              type: "control_response",
              response: {
                subtype: "success",
                request_id: reqId,
                response: {
                  behavior: "allow",
                  updatedInput: binding.toolInput ?? {},
                },
              },
            });
          } else {
            sendFrame({
              type: "control_response",
              response: {
                subtype: "success",
                request_id: reqId,
                response: {
                  behavior: "deny",
                  message: decision.note?.trim() || "用户在 Keyline 审批弹窗中拒绝了该操作。",
                },
              },
            });
          }
        } catch {
          pendingPermissions.delete(reqId);
        } finally {
          if (!detachedForRestart) pauseableTimeout.resume();
        }
      })();
    }
  }

  if (!reattachState) {
    // Send user prompt over NDJSON stdin, keeping stdin open for bidirectional control_response replies.
    sendFrame({
      type: "user",
      message: {
        role: "user",
        content: fullPrompt,
      },
    });
  }

  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      let settled = false;
      let forceTimer: NodeJS.Timeout | undefined;
      let exitGraceTimer: NodeJS.Timeout | undefined;
      const cleanupListeners = () => {
        if (forceTimer) clearTimeout(forceTimer);
        if (exitGraceTimer) clearTimeout(exitGraceTimer);
        child?.off("error", onError);
        child?.off("close", onClose);
        child?.off("exit", onExit);
      };
      const finish = (exitCode: number | null) => {
        if (settled) return;
        settled = true;
        cleanupListeners();
        resolve(exitCode);
      };
      resolveDetached = () => finish(0);
      const onError = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanupListeners();
        reject(err);
      };
      const onClose = (exitCode: number | null) => finish(exitCode);
      const onExit = (exitCode: number | null) => {
        if (!request.signal.aborted && !timedOut) return;
        if (exitGraceTimer) return;
        exitGraceTimer = setTimeout(() => {
          try { child?.stdout.destroy(); } catch { /* ignore */ }
          try { child?.stderr.destroy(); } catch { /* ignore */ }
          finish(exitCode);
        }, 150);
        exitGraceTimer.unref();
      };
      triggerForceSettle = () => {
        if (settled || forceTimer) return;
        forceTimer = setTimeout(() => {
          killTransport();
          try { child?.stdout.destroy(); } catch { /* ignore */ }
          try { child?.stderr.destroy(); } catch { /* ignore */ }
          finish(child?.exitCode ?? null);
        }, 1_600);
        forceTimer.unref();
      };

      if (brokerHandle) {
        brokerHandle.setListeners({
          onStdoutLine: handleStdoutLine,
          onStderrLine: handleStderrLine,
          onError: (msg) => onError(new Error(msg)),
          onExit: (exitCode) => finish(exitCode),
        });
        for (const ev of replayedEvents) {
          brokerHandle.dispatchEvent(ev);
        }
        if (detachedForRestart) {
          finish(0);
          return;
        }
      } else if (child) {
        child.once("error", onError);
        child.once("close", onClose);
        child.once("exit", onExit);
      }

      if (request.signal.aborted || timedOut) {
        triggerForceSettle();
      }
    });
    if (detachedForRestart) return;
    flushThought();
    if (request.signal.aborted) {
      emit({ type: "failed", error: "运行已停止。" });
      return;
    }
    if (timedOut) {
      emit({
        type: "failed",
        error: formatRuntimeTimeoutError("本地 CLI", timeoutReason, {
          timeoutMs: request.timeoutMs,
          idleTimeoutMs: request.idleTimeoutMs,
        }),
        recoverable: true,
      });
      return;
    }
    if (code !== 0 || (hadFatalResultError && !finalJsonResult)) {
      emit({
        type: "failed",
        error: formatCliFailureMessage(lastJsonError || stderrTail.trim(), code),
        recoverable: true,
      });
      return;
    }
    const finalText = finalJsonResult || collectedText.trim() || fallbackLastText.trim();
    context?.complete();
    emit({ type: "completed", finalText: finalText || `${engineLabel} 已完成执行。` });
  } catch (error) {
    if (detachedForRestart) return;
    emit({ type: "failed", error: errorMessage(error), recoverable: true });
  } finally {
    request.onBrokerDetachReady?.(null);
    request.onTimeoutControlReady?.(null);
    pauseableTimeout.dispose();
    if (!detachedForRestart) {
      closeStdinOnce();
      brokerHandle?.release();
    }
    request.signal.removeEventListener("abort", onAbort);
    stdoutLines?.close();
    stderrLines?.close();
  }
}
