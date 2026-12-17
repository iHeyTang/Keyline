import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import {
  boundText,
  errorMessage,
  type ExecutionSafetyMode,
} from "./protocol.ts";
import { isNoiseLogLine, isTransientRetryMessage, parseStructuredCliLine } from "./execution-trace.ts";
import {
  classifyDestructiveCommandRisk,
  classifyRuntimePermissionAction,
  formatRuntimePermissionTitle,
  formatRuntimeTimeoutError,
  isSessionApprovalChoice,
  MAX_APPROVAL_SUMMARY_BYTES,
  normalizePermissionDecision,
  PauseableTimeout,
  sanitizeRuntimePermissionDetail,
  shouldDeferAutoApproveToAiReviewer,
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
  upstreamAutoReviewed?: boolean;
  engineLabel: string;
  killGracefully: (child: ChildProcessWithoutNullStreams) => void;
  formatCliFailureMessage: (raw: unknown, exitCode?: number | null) => string;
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
    return {
      title: url
        ? `允许 ${engineLabel} 访问 ${boundText(url, 72)}`
        : `允许 ${engineLabel} 执行联网查询`,
      summary: description || `${engineLabel} 请求通过 ${toolName} 联网获取信息。`,
      kindHint: "fetch",
      detail: {
        requestType: "network",
        toolName,
        ...(url ? { networkHost: url } : {}),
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
  } = options;

  if (request.signal.aborted) {
    emit({ type: "failed", error: "运行已停止。" });
    return;
  }

  const args = buildClaudeControlArgs(baseArgs);
  const child = spawn(executable, args, {
    cwd: request.cwd,
    env,
    stdio: ["pipe", "pipe", "pipe"],
    detached: process.platform !== "win32",
  });

  const sessionRegex = cfg.sessionIdPattern ? new RegExp(cfg.sessionIdPattern) : undefined;
  let sessionBound = false;
  let collectedText = "";
  let fallbackLastText = "";
  let finalJsonResult = "";
  let lastJsonError = "";
  let hadFatalResultError = false;
  let stderrTail = "";
  let timedOut = false;
  let bufferedThought = "";
  const seenToolCallIds = new Set<string>();
  let stdinClosed = false;
  let triggerForceSettle = () => {};
  const sessionAllowedTools = new Set<string>();

  const sendFrame = (payload: Record<string, unknown>) => {
    if (!stdinClosed && !child.killed && child.stdin.writable) {
      child.stdin.write(`${JSON.stringify(payload)}\n`);
    }
  };

  const closeStdinOnce = () => {
    if (stdinClosed) return;
    stdinClosed = true;
    try { child.stdin.end(); } catch { /* ignore */ }
  };

  let timeoutReason: RuntimeTimeoutReason | null = null;
  const pauseableTimeout = new PauseableTimeout(
    request.timeoutMs,
    (reason) => {
      timedOut = true;
      timeoutReason = reason;
      closeStdinOnce();
      killGracefully(child);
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
    closeStdinOnce();
    killGracefully(child);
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
      emit({ type: "session_bound", externalSessionId: id.trim(), ...(model ? { model } : {}) });
    }
  };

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
    const permissionSuggestions = Array.isArray(reqObj.permission_suggestions)
      ? reqObj.permission_suggestions
      : undefined;
    const described = describeClaudeToolRequest(engineLabel, toolName, toolInput);
    const classified = classifyRuntimePermissionAction(
      `${toolName} ${described.title}`,
      described.kindHint,
      toolInput,
      safetyMode,
      { cwd: request.cwd },
    );

    const command = typeof described.detail.command === "string" ? described.detail.command : undefined;
    const paths = Array.isArray(described.detail.paths)
      ? described.detail.paths.filter((p): p is string => typeof p === "string")
      : undefined;
    const networkHost = typeof described.detail.networkHost === "string" ? described.detail.networkHost : undefined;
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

    const commandRisk = command ? classifyDestructiveCommandRisk(command, { cwd: request.cwd }) : undefined;
    const isHighRiskCmd = commandRisk?.level === "high_risk";
    const isWorkspaceCleanupCmd = commandRisk?.level === "workspace_cleanup";
    const hasRmCommand = commandRisk !== undefined && commandRisk.level !== "none";
    const toolKey = classified.actionKind === "external_send"
      ? (inspection.grantRule ? `external_send:${inspection.grantRule.exactKey}` : "")
      : (isWorkspaceCleanupCmd && inspection.grantRule?.canSession
        ? `${classified.actionKind}:${inspection.grantRule.exactKey}`
        : toolName.toLowerCase());
    let allow = false;
    let sessionAllow = false;
    let denyMessage = "用户在 Keyline 审批弹窗中拒绝了该操作。";

    const deferToAiReviewer = safetyMode === "auto_approve"
      && options.upstreamAutoReviewed !== true
      && request.aiAutoReviewEnabled === true
      && Boolean(request.onPermissionRequest)
      && shouldDeferAutoApproveToAiReviewer(`${toolName} ${described.title}`, described.kindHint, toolInput);

    if (
      (classified.decision === "allow" && !deferToAiReviewer)
      || (classified.decision === "ask" && !isHighRiskCmd && toolKey && sessionAllowedTools.has(toolKey))
    ) {
      allow = true;
    } else if (classified.decision === "reject") {
      allow = false;
      denyMessage = "当前伙伴处于只读安全模式，禁止执行写操作或外部命令。";
    } else if (request.onPermissionRequest) {
      pauseableTimeout.pause();
      try {
        const decision = normalizePermissionDecision(
          await request.onPermissionRequest({
            actionKind: classified.actionKind,
            title: inspection.suggestedTitle
              ?? formatRuntimePermissionTitle(described.title, {
                engineLabel,
                command,
                fallback: `允许 ${engineLabel} 调用工具 ${toolName}`,
              }),
            summary: boundText(inspection.instantSummary || described.summary, MAX_APPROVAL_SUMMARY_BYTES),
            options: buildInspectedPermissionOptions(inspection, classified.actionKind),
            detail: sanitizeRuntimePermissionDetail({
              engine: engineLabel,
              cwd: request.cwd,
              ...described.detail,
              ...(options.upstreamAutoReviewed ? { upstreamAutoReviewed: true } : {}),
              ...(deferToAiReviewer ? { staticAutoApproveDecision: classified.decision } : {}),
              ...buildInspectionDetailFields(inspection),
            }),
          }),
        );
        allow = decision.status === "approved";
        sessionAllow = isSessionApprovalChoice(decision);
        if (allow && sessionAllow && toolKey && inspection.grantRule?.canSession !== false) {
          sessionAllowedTools.add(toolKey);
        }
        if (!allow && decision.note?.trim()) {
          denyMessage = decision.note.trim();
        }
      } catch (err) {
        allow = false;
        denyMessage = `Keyline 审批弹窗创建失败，已自动拒绝：${errorMessage(err)}`;
        emit({
          type: "cli_log",
          stream: "stderr",
          line: boundText(`[claude-permission] ${denyMessage}`, MAX_LOG_LINE_BYTES),
        });
      } finally {
        pauseableTimeout.resume();
      }
    } else {
      allow = safetyMode === "full_auto";
    }

    if (allow) {
      const responsePayload: Record<string, unknown> = {
        behavior: "allow",
        updatedInput: toolInput,
      };
      // Never grant blanket child-CLI Bash permissions on external_send or rm-bearing commands;
      // Keyline enforces scoped grants and high-risk blocks authoritatively.
      if (sessionAllow && classified.actionKind !== "external_send" && !hasRmCommand && permissionSuggestions && permissionSuggestions.length > 0) {
        responsePayload.updatedPermissions = permissionSuggestions;
      }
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

    const actions = parseStructuredCliLine(line);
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
        case "tool_start":
          flushThought();
          promotePreToolNarration();
          if (action.id) seenToolCallIds.add(action.id);
          emit({
            type: "tool_start",
            id: action.id,
            name: action.name,
            ...(action.label ? { label: action.label } : {}),
            ...(action.input ? { input: boundText(action.input, 1_600) } : {}),
          });
          break;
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
          if (action.id) seenToolCallIds.add(action.id);
          emit({
            type: "tool_end",
            id: action.id,
            ...(action.name ? { name: action.name } : {}),
            ...(action.label ? { label: action.label } : {}),
            ...(action.input ? { input: boundText(action.input, 1_600) } : {}),
            status: action.status,
            ...(action.output ? { output: boundText(action.output, 2_400) } : {}),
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

  const stdoutLines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const stderrLines = createInterface({ input: child.stderr, crlfDelay: Infinity });

  stdoutLines.on("line", (rawLine) => {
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
  });

  stderrLines.on("line", (rawLine) => {
    if (rawLine.trim()) pauseableTimeout.touch();
    const line = boundText(rawLine, MAX_LOG_LINE_BYTES);
    emit({ type: "cli_log", stream: "stderr", line });
    stderrTail = boundText(stderrTail + (stderrTail ? "\n" : "") + line, 2_048);
    if (sessionRegex) {
      const m = sessionRegex.exec(rawLine);
      if (m?.[1]) bindSession(m[1]);
    }
  });

  // Send user prompt over NDJSON stdin, keeping stdin open for bidirectional control_response replies.
  sendFrame({
    type: "user",
    message: {
      role: "user",
      content: fullPrompt,
    },
  });

  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      let settled = false;
      let forceTimer: NodeJS.Timeout | undefined;
      let exitGraceTimer: NodeJS.Timeout | undefined;
      const cleanupListeners = () => {
        if (forceTimer) clearTimeout(forceTimer);
        if (exitGraceTimer) clearTimeout(exitGraceTimer);
        child.off("error", onError);
        child.off("close", onClose);
        child.off("exit", onExit);
      };
      const finish = (exitCode: number | null) => {
        if (settled) return;
        settled = true;
        cleanupListeners();
        resolve(exitCode);
      };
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
          try { child.stdout.destroy(); } catch { /* ignore */ }
          try { child.stderr.destroy(); } catch { /* ignore */ }
          finish(exitCode);
        }, 150);
        exitGraceTimer.unref();
      };
      triggerForceSettle = () => {
        if (settled || forceTimer) return;
        forceTimer = setTimeout(() => {
          killGracefully(child);
          try { child.stdout.destroy(); } catch { /* ignore */ }
          try { child.stderr.destroy(); } catch { /* ignore */ }
          finish(child.exitCode);
        }, 1_600);
        forceTimer.unref();
      };
      child.once("error", onError);
      child.once("close", onClose);
      child.once("exit", onExit);
      if (request.signal.aborted || timedOut) {
        triggerForceSettle();
      }
    });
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
    emit({ type: "completed", finalText: finalText || `${engineLabel} 已完成执行。` });
  } catch (error) {
    emit({ type: "failed", error: errorMessage(error), recoverable: true });
  } finally {
    request.onTimeoutControlReady?.(null);
    pauseableTimeout.dispose();
    closeStdinOnce();
    request.signal.removeEventListener("abort", onAbort);
    stdoutLines.close();
    stderrLines.close();
  }
}
