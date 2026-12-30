import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  accumulateUsage,
  boundMediaAwareToolPayload,
  buildRunExecutionTrace,
  classifyMediaStepOutcome,
  classifyToolExecution,
  extractCacheUsage,
  extractToolImages,
  filterThinkingForSegmentWindow,
  filterToolsForSegmentWindow,
  formatElapsedDuration,
  formatRunElapsedDuration,
  hasMeaningfulExecutionSteps,
  isPathWithinAuthorizedImageRoots,
  mergeUsage,
  parseCliLogsToTrace,
  parseMediaToolStep,
  parseStructuredCliLine,
  resolveUsageBreakdown,
  stripAnsi,
  summarizeExecutionTrace,
} from "./execution-trace.ts";
import { buildMatterThreadModel } from "../../src/shared/matter-thread-order.ts";
import { CliProcessAdapter } from "./runtime-adapter.ts";
import { AgentStore } from "./store.ts";

test("Codex CLI simple turn extracts session and token usage without duplicating final answer", () => {
  const logs = [
    { seq: 1, stream: "stdout", line: JSON.stringify({ type: "thread.started", thread_id: "01a253ac-7050-7492-b6c5-affb895e3b73" }) },
    { seq: 2, stream: "stdout", line: JSON.stringify({ type: "turn.started" }) },
    { seq: 3, stream: "stdout", line: JSON.stringify({ type: "item.completed", item: { id: "item_0", type: "agent_message", text: "你好，我在。今天想先聊聊什么，或推进哪件事？" } }) },
    { seq: 4, stream: "stdout", line: JSON.stringify({ type: "turn.completed", usage: { input_tokens: 31786, cached_input_tokens: 8576, cache_write_input_tokens: 0, output_tokens: 21, reasoning_output_tokens: 0 } }) },
  ];

  const trace = parseCliLogsToTrace(logs, "你好，我在。今天想先聊聊什么，或推进哪件事？");
  assert.equal(trace.structuredFromLogs, true);
  assert.equal(trace.sessionId, "01a253ac-7050-7492-b6c5-affb895e3b73");
  assert.equal(trace.steps.length, 0);
  assert.equal(hasMeaningfulExecutionSteps(trace, "completed"), false);
  assert.equal(trace.usage?.inputTokens, 31786);
  assert.equal(trace.usage?.cachedInputTokens, 8576);
  assert.equal(trace.usage?.outputTokens, 21);

  // Immediately failed run with only an error should not show redundant trace above AgentRunError
  const failedOnlyTrace = parseCliLogsToTrace([
    { seq: 1, stream: "stdout", line: JSON.stringify({ type: "turn.failed", error: { message: "model not found" } }) },
  ]);
  assert.equal(hasMeaningfulExecutionSteps(failedOnlyTrace, "failed"), false);

  // Real-world Codex simple turn with Rust tracing stderr, approval warning, and recovered Reconnecting... 2/5
  const realCodexNoisyLogs = [
    { seq: 1, stream: "stderr", line: "WARNING: This thread is configured to ask a human for approval. `codex exec` runs non-interactively and immediately rejects approval requests it receives." },
    { seq: 2, stream: "stderr", line: "- To review requests yourself, run this turn from the TUI." },
    { seq: 3, stream: "stderr", line: "2026-12-08T05:16:17.274916Z ERROR codex_api::endpoint::responses_websocket: failed to connect to Responses WebSocket stage=Unknown" },
    { seq: 4, stream: "stderr", line: "2026-12-08T05:16:18.492480Z ERROR codex_api::endpoint::responses_websocket: failed to connect to Responses WebSocket stage=Unknown" },
    { seq: 5, stream: "stdout", line: JSON.stringify({ type: "thread.started", thread_id: "01a25416-1c2b-74c0-9783-132c2d671606" }) },
    { seq: 6, stream: "stdout", line: JSON.stringify({ type: "turn.started" }) },
    { seq: 7, stream: "stdout", line: JSON.stringify({ type: "error", message: "Reconnecting... 2/5 (stream disconnected before completion: Connection reset by peer (os error 54))" }) },
    { seq: 8, stream: "stdout", line: JSON.stringify({ type: "item.completed", item: { id: "item_0", type: "agent_message", text: "你好，我在。有什么想聊的，或需要我帮你推进的？" } }) },
    { seq: 9, stream: "stdout", line: JSON.stringify({ type: "turn.completed", usage: { input_tokens: 27492, cached_input_tokens: 14976, output_tokens: 12 } }) },
  ];
  const noisyTrace = parseCliLogsToTrace(realCodexNoisyLogs, "你好，我在。有什么想聊的，或需要我帮你推进的？");
  assert.equal(noisyTrace.steps.length, 0);
  assert.equal(hasMeaningfulExecutionSteps(noisyTrace, "completed"), false);

  // Truncated >4KB Claude system/hook_response JSONL frame must never leak into plain-text terminal step
  const claudeTruncatedLogs = [
    { seq: 1, stream: "stdout", line: '{"type":"system","subtype":"hook_response","output":"very long truncated payload…' },
    { seq: 2, stream: "stdout", line: JSON.stringify({ type: "result", result: "Hi!", usage: { input_tokens: 100, output_tokens: 5 } }) },
  ];
  const claudeTruncTrace = parseCliLogsToTrace(claudeTruncatedLogs, "Hi!");
  assert.equal(claudeTruncTrace.steps.length, 0);
  assert.equal(hasMeaningfulExecutionSteps(claudeTruncTrace, "completed"), false);

  // Real Codex pre-tool narration + command_execution + final answer
  const codexNarrationLogs = [
    { seq: 1, stream: "stderr", line: "WARNING: This thread is configured to ask a human for approval." },
    { seq: 2, stream: "stdout", line: JSON.stringify({ type: "item.completed", item: { id: "item_0", type: "agent_message", text: "我用命令查看当前目录。" } }) },
    { seq: 3, stream: "stdout", line: JSON.stringify({ type: "item.started", item: { id: "item_1", type: "command_execution", command: "/bin/zsh -lc ls", status: "in_progress" } }) },
    { seq: 4, stream: "stdout", line: JSON.stringify({ type: "item.completed", item: { id: "item_1", type: "command_execution", command: "/bin/zsh -lc ls", aggregated_output: "README.md\npackage.json\n", exit_code: 0, status: "completed" } }) },
    { seq: 5, stream: "stdout", line: JSON.stringify({ type: "item.completed", item: { id: "item_2", type: "agent_message", text: "当前目录包含 README.md 和 package.json。" } }) },
  ];
  const narrationTrace = parseCliLogsToTrace(codexNarrationLogs, "当前目录包含 README.md 和 package.json。");
  assert.deepEqual(narrationTrace.steps.map((s) => s.kind), ["thinking", "command"]);
  assert.equal(narrationTrace.steps[0].detail, "我用命令查看当前目录。");
  assert.equal(narrationTrace.steps[1].title, "ls");
});

test("Codex CLI multi-step execution visualizes reasoning, commands, file changes, MCP, search, and todo list", () => {
  const logs = [
    { seq: 1, stream: "stderr", line: "Reading prompt from stdin..." },
    { seq: 2, stream: "stderr", line: "2026-12-08T03:22:19.712524Z ERROR codex_core::session::session: failed to load skill /tmp/a/SKILL.md: invalid YAML" },
    { seq: 3, stream: "stdout", line: JSON.stringify({ type: "thread.started", thread_id: "thr-12345678" }) },
    { seq: 4, stream: "stdout", line: JSON.stringify({ type: "item.completed", item: { id: "r1", type: "reasoning", text: "先检查 git 状态和目录结构。" } }) },
    { seq: 5, stream: "stdout", line: JSON.stringify({ type: "item.started", item: { id: "c1", type: "command_execution", command: "/bin/zsh -lc 'git status -sb'", status: "in_progress" } }) },
    { seq: 6, stream: "stdout", line: JSON.stringify({ type: "item.completed", item: { id: "c1", type: "command_execution", command: "/bin/zsh -lc 'git status -sb'", aggregated_output: "## dev\n M src/app.tsx", exit_code: 0, status: "completed" } }) },
    { seq: 7, stream: "stdout", line: JSON.stringify({ type: "item.completed", item: { id: "f1", type: "file_change", changes: [{ path: "src/app.tsx", kind: "update" }, { path: "src/new.ts", kind: "add" }], status: "completed" } }) },
    { seq: 8, stream: "stdout", line: JSON.stringify({ type: "item.completed", item: { id: "m1", type: "mcp_tool_call", server: "keyline", tool: "save_document", arguments: { title: "Plan" }, result: { ok: true }, status: "completed" } }) },
    { seq: 9, stream: "stdout", line: JSON.stringify({ type: "item.completed", item: { id: "w1", type: "web_search", query: "tauri v2 macos window", status: "completed" } }) },
    { seq: 10, stream: "stdout", line: JSON.stringify({ type: "item.completed", item: { id: "t1", type: "todo_list", items: [{ text: "检查状态", completed: true }, { text: "运行测试", completed: false }] } }) },
    { seq: 11, stream: "stdout", line: JSON.stringify({ type: "item.completed", item: { id: "c2", type: "command_execution", command: "npm test", aggregated_output: "FAIL 1 test", exit_code: 1, status: "failed" } }) },
  ];

  const trace = parseCliLogsToTrace(logs);
  assert.deepEqual(
    trace.steps.map((s) => s.kind),
    ["thinking", "command", "file_change", "mcp", "web_search", "plan", "command"],
  );
  assert.equal(trace.steps[0].detail, "先检查 git 状态和目录结构。");
  assert.equal(trace.steps[1].title, "git status -sb");
  assert.equal(trace.steps[1].status, "completed");
  assert.equal(trace.steps[2].files?.length, 2);
  assert.equal(trace.steps[2].files?.[1].kind, "add");
  assert.equal(trace.steps[3].title, "keyline · save_document");
  assert.ok(trace.steps[4].title.includes("tauri v2 macos window"));
  assert.equal(trace.steps[5].planItems?.length, 2);
  assert.equal(trace.steps[5].planItems?.[0].status, "completed");
  assert.equal(trace.steps[6].status, "failed");
  assert.equal(trace.steps[6].exitCode, 1);

  const summary = summarizeExecutionTrace(
    { status: "completed", createdAt: 1000, updatedAt: 7000 },
    trace,
  );
  assert.equal(hasMeaningfulExecutionSteps(trace, "completed"), true);
  assert.ok(summary.includes("运行 2 条命令"));
  assert.ok(summary.includes("修改 2 个文件"));
  assert.ok(summary.includes("6 秒"));
});

test("Claude Code stream-json parses init, thinking, Bash/Edit/Read tool_use + tool_result, and result usage", () => {
  const logs = [
    { seq: 1, stream: "stdout", line: JSON.stringify({ type: "system", subtype: "init", session_id: "claude-sess-99", model: "claude-sonnet-4-6" }) },
    {
      seq: 2,
      stream: "stdout",
      line: JSON.stringify({
        type: "assistant",
        message: {
          model: "claude-sonnet-4-6",
          content: [
            { type: "thinking", thinking: "Need to inspect package.json first." },
            { type: "tool_use", id: "toolu_1", name: "Read", input: { file_path: "/repo/package.json" } },
            { type: "tool_use", id: "toolu_2", name: "Bash", input: { command: "npm run test" } },
          ],
        },
      }),
    },
    {
      seq: 3,
      stream: "stdout",
      line: JSON.stringify({
        type: "user",
        message: {
          content: [
            { type: "tool_result", tool_use_id: "toolu_1", content: "{\"name\":\"keyline\"}" },
            { type: "tool_result", tool_use_id: "toolu_2", content: "All tests passed", is_error: false },
          ],
        },
      }),
    },
    {
      seq: 4,
      stream: "stdout",
      line: JSON.stringify({
        type: "result",
        result: "Done.",
        total_cost_usd: 0.0123,
        usage: { input_tokens: 4500, cache_read_input_tokens: 1200, output_tokens: 340 },
      }),
    },
  ];

  const trace = parseCliLogsToTrace(logs, "Done.");
  assert.equal(trace.sessionId, "claude-sess-99");
  assert.equal(trace.model, "claude-sonnet-4-6");
  assert.deepEqual(trace.steps.map((s) => s.kind), ["thinking", "file_read", "command"]);
  assert.equal(trace.steps[1].status, "completed");
  assert.equal(trace.steps[2].status, "completed");
  assert.equal(trace.steps[2].output, "All tests passed");
  assert.equal(trace.usage?.inputTokens, 4500);
  assert.equal(trace.usage?.cachedInputTokens, 1200);
  assert.equal(trace.usage?.outputTokens, 340);
  assert.equal(trace.usage?.costUsd, 0.0123);
});

test("Gemini CLI stream-json and plain-text ANSI CLIs normalize cleanly", () => {
  const geminiLogs = [
    { seq: 1, stream: "stdout", line: JSON.stringify({ type: "init", session_id: "gem-42", model: "gemini-2.5-pro" }) },
    { seq: 2, stream: "stdout", line: JSON.stringify({ type: "tool_use", tool_id: "g1", tool_name: "run_shell_command", parameters: { command: "ls -la" } }) },
    { seq: 3, stream: "stdout", line: JSON.stringify({ type: "tool_result", tool_id: "g1", status: "success", output: "README.md" }) },
    { seq: 4, stream: "stdout", line: JSON.stringify({ type: "tool_use", tool_id: "g2", tool_name: "write_file", parameters: { file_path: "notes.md", content: "hi" } }) },
    { seq: 5, stream: "stdout", line: JSON.stringify({ type: "tool_result", tool_id: "g2", status: "success", output: "ok" }) },
    { seq: 6, stream: "stdout", line: JSON.stringify({ type: "message", role: "assistant", content: "All set." }) },
    { seq: 7, stream: "stdout", line: JSON.stringify({ type: "result", status: "success", stats: { input_tokens: 1800, cached: 400, output_tokens: 90 } }) },
  ];

  const geminiTrace = parseCliLogsToTrace(geminiLogs, "All set.");
  assert.equal(geminiTrace.sessionId, "gem-42");
  assert.equal(geminiTrace.model, "gemini-2.5-pro");
  assert.deepEqual(geminiTrace.steps.map((s) => s.kind), ["command", "file_change"]);
  assert.equal(geminiTrace.usage?.inputTokens, 1800);
  assert.equal(geminiTrace.usage?.cachedInputTokens, 400);
  assert.equal(geminiTrace.usage?.outputTokens, 90);

  // Plain-text CLI with ANSI codes
  const ansiLogs = [
    { seq: 1, stream: "stdout", line: "\u001b[32m✓ Step 1:\u001b[0m compiled cleanly" },
    { seq: 2, stream: "stdout", line: "\u001b[36m→\u001b[0m wrote dist/app.js" },
  ];
  assert.equal(stripAnsi(ansiLogs[0].line), "✓ Step 1: compiled cleanly");
  const plainTrace = parseCliLogsToTrace(ansiLogs, "Compiled successfully.");
  assert.equal(plainTrace.structuredFromLogs, false);
  assert.equal(plainTrace.steps.length, 1);
  assert.equal(plainTrace.steps[0].kind, "terminal");
  assert.ok(plainTrace.steps[0].output?.includes("✓ Step 1: compiled cleanly"));
  assert.ok(!plainTrace.steps[0].output?.includes("\u001b["));
});

test("ACP session/update frames parse thought chunks, tool calls, and plans", () => {
  const thoughtActions = parseStructuredCliLine(JSON.stringify({
    jsonrpc: "2.0",
    method: "session/update",
    params: { update: { sessionUpdate: "agent_thought_chunk", content: { text: "Checking workspace..." } } },
  }));
  assert.equal(thoughtActions?.[0].type, "thinking");

  const toolStart = parseStructuredCliLine(JSON.stringify({
    jsonrpc: "2.0",
    method: "session/update",
    params: { update: { sessionUpdate: "tool_call", toolCallId: "tc-1", kind: "execute", title: "pytest -q", rawInput: { command: "pytest -q" } } },
  }));
  assert.equal(toolStart?.[0].type, "tool_start");
  assert.equal(toolStart?.[0].name, "command_execution");

  const planActions = parseStructuredCliLine(JSON.stringify({
    jsonrpc: "2.0",
    method: "session/update",
    params: { update: { sessionUpdate: "plan", entries: [{ content: "Inspect tests", status: "completed" }, { content: "Patch bug", status: "in_progress" }] } },
  }));
  assert.equal(planActions?.[0].type, "tool_end");
  assert.equal(planActions?.[0].name, "plan");
});

test("ACP tool_call can carry the only terminal status, including nested text and failures", () => {
  const frame = (update) => JSON.stringify({
    jsonrpc: "2.0", method: "session/update",
    params: { update: { sessionUpdate: "tool_call", toolCallId: "tc-1", kind: "read", ...update } },
  });
  const read = frame({
    title: "Read README.md", status: "completed", rawInput: { Path: "README.md" },
    content: [{ type: "content", content: { type: "text", text: "Welcome" } }],
  });
  const actions = parseStructuredCliLine(read);
  assert.deepEqual(actions.map((a) => [a.type, a.id, a.name]), [
    ["tool_start", "tc-1", "read_file"], ["tool_end", "tc-1", "read_file"],
  ]);
  assert.equal(actions[1].status, "completed");
  assert.equal(actions[1].output, "Welcome");
  const trace = parseCliLogsToTrace([
    { seq: 1, stream: "stdout", line: read, createdAt: 100 },
    { seq: 2, stream: "stdout", line: frame({ sessionUpdate: "tool_call_update", status: "completed" }) },
  ]);
  assert.equal(trace.steps.length, 1);
  assert.equal(trace.steps[0].status, "completed");
  assert.equal(trace.steps[0].tool.input, JSON.stringify({ Path: "README.md" }));
  assert.equal(trace.steps[0].output, "Welcome");

  const edit = parseStructuredCliLine(frame({ kind: "edit", status: "failed", rawOutput: "target not found" }));
  assert.equal(edit[1].status, "failed");
  assert.equal(edit[1].error, "target not found");
  const rawOutput = { exit_code: 2, output: "bad argument" };
  const command = parseStructuredCliLine(frame({
    kind: "execute", sessionUpdate: "tool_call_update", status: "failed", rawOutput,
    content: [{ type: "content", content: { type: "text", text: "preview" } }],
  }));
  assert.deepEqual(JSON.parse(command[0].output), rawOutput);
  const cancelled = parseStructuredCliLine(frame({ kind: "execute", status: "cancelled" }));
  assert.equal(cancelled[1].error, "操作已拒绝或取消");
  for (const status of [undefined, "pending", "in_progress"]) {
    assert.deepEqual(parseStructuredCliLine(frame({ status })).map((a) => a.type), ["tool_start"]);
    assert.deepEqual(parseStructuredCliLine(frame({ sessionUpdate: "tool_call_update", status })), []);
  }
});

test("AGY traces distinguish explicit MCP envelopes from shell commands", () => {
  const rawInput = { Arguments: { command: "git status" }, ServerName: "keyline", ToolName: "workspace_read_command" };
  const frame = (update = {}) => JSON.stringify({
    jsonrpc: "2.0", method: "session/update", params: { update: {
      sessionUpdate: "tool_call", toolCallId: "mcp-1", kind: "execute", name: "call_mcp_tool",
      title: "MCP Tool workspace_read_command", rawInput, ...update,
    } },
  });
  const trace = parseCliLogsToTrace([
    { seq: 1, stream: "stdout", line: frame() },
    { seq: 2, stream: "stdout", line: frame({ sessionUpdate: "tool_call_update", status: "completed" }) },
  ]);
  assert.equal(trace.steps[0].kind, "mcp");
  assert.equal(trace.steps[0].title, "MCP Tool workspace_read_command");
  assert.equal(trace.steps[0].tool.name, "mcp__keyline__workspace_read_command");
  assert.deepEqual(JSON.parse(trace.steps[0].tool.input), rawInput);
  for (const update of [
    { name: "run_command" }, { name: undefined }, { rawInput: undefined, args: rawInput },
    { rawInput: { ...rawInput, ServerName: "keyline__other" } },
    { rawInput: { ...rawInput, ToolName: "invalid name" } },
    { rawInput: { ...rawInput, ToolName: null } },
  ]) {
    assert.equal(parseStructuredCliLine(frame(update))[0].name, "command_execution");
  }
});

test("Built-in API run builds structured timeline and filters internal capability_overview", () => {
  const trace = buildRunExecutionTrace({
    id: "run-builtin-1",
    status: "completed",
    createdAt: 1000,
    updatedAt: 5000,
    runtimeKind: "builtin_api",
    runtimeProviderId: "builtin-api",
    runtimeModel: "gpt-5.4",
    usage: { inputTokens: 2100, outputTokens: 450, model: "gpt-5.4" },
    thinking: [
      { id: 1, startedAt: 1000, finishedAt: 1800, order: 1, detail: "准备调用「核对可用能力」。" },
      { id: 2, startedAt: 1900, finishedAt: 2600, order: 3, detail: "需要联网确认最新版本。" },
    ],
    tools: [
      { id: "ov-1", name: "capability_overview", label: "核对可用能力", status: "completed", order: 2 },
      { id: "ws-1", name: "web_search", status: "completed", input: JSON.stringify({ query: "Keyline release" }), output: JSON.stringify({ results: [] }), order: 4 },
    ],
    artifacts: [],
  });

  assert.deepEqual(trace.steps.map((s) => s.kind), ["thinking", "web_search"]);
  assert.equal(trace.steps[0].detail, "需要联网确认最新版本。");
  assert.ok(trace.steps[1].title.includes("Keyline release"));
  assert.equal(trace.model, "gpt-5.4");
  assert.equal(trace.usage?.inputTokens, 2100);
});

test("Running turns never fabricate placeholder thinking text and settle cleanly once answer phase begins", () => {
  // 1. Just started running: empty model_request thinking step with no detail yet -> zero expandable steps
  const waitingRun = {
    id: "run-live-wait",
    status: "running",
    phase: "thinking",
    createdAt: 1_000,
    updatedAt: 1_500,
    runtimeKind: "cli_process",
    thinking: [{ id: 1, startedAt: 1_000, order: 1 }],
    tools: [],
    artifacts: [],
  };
  const waitingTrace = buildRunExecutionTrace(waitingRun);
  assert.equal(waitingTrace.steps.length, 0);
  assert.equal(summarizeExecutionTrace(waitingRun, waitingTrace, 2_000), "思考中…");
  assert.equal(summarizeExecutionTrace(waitingRun, waitingTrace, 5_000), "思考中 · 4 秒");
  assert.equal(summarizeExecutionTrace(waitingRun, waitingTrace, 5_000, { includeDuration: false }), "思考中…");

  // 2. Real streaming thought arrives -> becomes an expandable thinking step
  const streamingRun = { ...waitingRun, draftText: "先检查配置文件结构。" };
  const streamingTrace = buildRunExecutionTrace(streamingRun);
  assert.equal(streamingTrace.steps.length, 1);
  assert.equal(streamingTrace.steps[0].detail, "先检查配置文件结构。");

  // 3. Answer phase after running a command -> summarizes completed step cleanly without saying 正在回复
  const answeringRun = {
    id: "run-live-answer",
    status: "running",
    phase: "answer",
    createdAt: 1_000,
    updatedAt: 5_000,
    runtimeKind: "cli_process",
    tools: [{ id: "c1", name: "command_execution", label: "ls", status: "completed", order: 2 }],
    artifacts: [],
  };
  const answeringTrace = buildRunExecutionTrace(answeringRun);
  assert.equal(answeringTrace.steps.length, 1);
  assert.equal(summarizeExecutionTrace(answeringRun, answeringTrace, 15_000), "运行 1 条命令 · 4 秒");
  assert.equal(summarizeExecutionTrace(answeringRun, answeringTrace, 15_000, { includeDuration: false }), "运行 1 条命令");

  // 4. Reply duration formatting covers sub-second, seconds, minutes, and hides running/interrupted
  assert.equal(formatRunElapsedDuration({ status: "completed", createdAt: 1_000, updatedAt: 1_420 }), "0.4 秒");
  assert.equal(formatRunElapsedDuration({ status: "completed", createdAt: 1_000, updatedAt: 5_200 }), "4 秒");
  assert.equal(formatRunElapsedDuration({ status: "completed", createdAt: 1_000, updatedAt: 76_000 }), "1 分 15 秒");
  assert.equal(formatRunElapsedDuration({ status: "running", createdAt: 1_000, updatedAt: 5_000 }), undefined);
  assert.equal(formatRunElapsedDuration({ status: "interrupted", createdAt: 1_000, updatedAt: 5_000 }), undefined);
});

test("execution durations use the supplied translator without changing Chinese defaults or run visibility", () => {
  const en = (_zh, english) => english;
  for (const [seconds, chinese, english] of [
    [0, "0 秒", "0s"],
    [3, "3 秒", "3s"],
    [420, "7 分钟", "7m"],
    [435, "7 分 15 秒", "7m 15s"],
  ]) {
    assert.equal(formatElapsedDuration(seconds), chinese);
    assert.equal(formatElapsedDuration(seconds, en), english);
  }
  for (const [durationMs, expected] of [[420, "0.4s"], [990, "1s"], [4_200, "4s"], [420_000, "7m"], [75_000, "1m 15s"]]) {
    assert.equal(formatRunElapsedDuration({ status: "completed", createdAt: 1_000, updatedAt: 1_000 + durationMs }, en), expected);
  }
  for (const status of ["running", "interrupted"]) {
    assert.equal(formatRunElapsedDuration({ status, createdAt: 1_000, updatedAt: 5_000 }, en), undefined);
  }
});

test("execution summaries translate thinking, tools, and elapsed time together", () => {
  const en = (_zh, english) => english;
  const run = { status: "running", phase: "thinking", createdAt: 1_000, updatedAt: 5_000 };
  const trace = { steps: [], hasRawLogs: false, rawLogCount: 0, structuredFromLogs: false };
  const options = { translate: en };
  assert.equal(summarizeExecutionTrace(run, trace, 2_000, options), "Thinking…");
  assert.equal(summarizeExecutionTrace(run, trace, 5_000, options), "Thinking · 4s");
  const thinking = { ...trace, steps: [{ kind: "thinking", status: "running" }] };
  assert.equal(summarizeExecutionTrace(run, thinking, 5_000, options), "Thinking · 4s");

  const completed = { ...run, status: "completed" };
  const tools = { ...trace, steps: [{ kind: "tool", status: "completed" }] };
  assert.equal(summarizeExecutionTrace(completed, tools, 5_000, options), "Used 1 tool · 4s");
  assert.equal(summarizeExecutionTrace(completed, tools, 5_000, { ...options, includeDuration: false }), "Used 1 tool");
  // The same trace can render in either locale without modifying persisted execution data.
  assert.equal(summarizeExecutionTrace(completed, tools, 5_000), "调用 1 个工具 · 4 秒");
  const multipleTools = { ...tools, steps: [...tools.steps, { kind: "mcp", status: "completed" }, { kind: "plan", status: "completed" }] };
  assert.equal(summarizeExecutionTrace(completed, multipleTools, 5_000, options), "Used 3 tools · 4s");

  assert.equal(summarizeExecutionTrace(completed, thinking, 5_000, options), "Thought for 4s");
  assert.equal(summarizeExecutionTrace(completed, thinking, 5_000, { ...options, includeDuration: false }), "Thought process");
  assert.equal(summarizeExecutionTrace(completed, trace, 5_000, options), "Execution · 4s");
});

test("English execution summaries keep command, file, search, and approval counts distinct", () => {
  const options = { translate: (_zh, english) => english, includeDuration: false };
  const run = { status: "completed" };
  const trace = { steps: [
    { kind: "command" },
    { kind: "file_change", files: [{ path: "a.ts" }, { path: "b.ts" }] },
    { kind: "file_read" },
    { kind: "image_view" },
    { kind: "web_search" },
    { kind: "approval", approvalStatus: "approved" },
    { kind: "approval", approvalStatus: "rejected" },
  ] };
  assert.equal(summarizeExecutionTrace(run, trace, undefined, options),
    "Ran 1 command · Changed 2 files · Read 1 file · Viewed 1 image · Searched the web 1 time · 1 approved, 1 rejected");
  for (const [approvalStatus, expected] of [["approved", "1 approved"], ["rejected", "1 rejected"], ["expired", "1 approval expired"]]) {
    assert.equal(summarizeExecutionTrace(run, { steps: [{ kind: "approval", approvalStatus }] }, undefined, options), expected);
  }
});

test("native trace titles translate generic tool activity and thinking without changing tool content", () => {
  const en = (_zh, english) => english;
  const tool = {
    id: "review-orders",
    name: "review_orders",
    label: "Reviewing customer orders",
    status: "running",
    input: "Customer orders for May",
    output: "Three orders need review",
    order: 2,
  };
  const run = {
    id: "run-review",
    status: "running",
    phase: "tool",
    createdAt: 1_000,
    updatedAt: 1_500,
    tools: [tool],
    thinking: [{ id: 1, detail: "Review the provided figures.", order: 1, startedAt: 1_000, finishedAt: 1_100 }],
    artifacts: [],
  };
  const trace = buildRunExecutionTrace(run, undefined, undefined, { translate: en });
  assert.equal(trace.steps[0].title, "Thought process");
  assert.equal(trace.steps[0].detail, "Review the provided figures.");
  assert.equal(trace.steps[1].title, "Calling Reviewing customer orders");
  assert.equal(trace.steps[1].input, tool.input);
  assert.equal(trace.steps[1].output, tool.output);
  assert.equal(summarizeExecutionTrace(run, trace, 2_000, { translate: en }), "Calling Reviewing customer orders…");
  assert.equal(buildRunExecutionTrace(run).steps[1].title, "正在调用 Reviewing customer orders");
  assert.equal(classifyToolExecution({ ...tool, status: "failed" }, 2, en).title, "Reviewing customer orders failed");

  const liveThought = buildRunExecutionTrace({ ...run, tools: [], phase: "thinking", thinking: [], draftText: "Checking the source." }, undefined, undefined, { translate: en });
  assert.equal(liveThought.steps[0].title, "Thinking");

  const logs = [{
    seq: 1,
    stream: "stdout",
    line: JSON.stringify({ type: "assistant", message: { content: [
      { type: "thinking", thinking: "Review the provided figures." },
      { type: "tool_use", id: "review-orders", name: "review_orders", input: { month: "May" } },
    ] } }),
  }];
  const fallback = buildRunExecutionTrace({ ...run, tools: [], thinking: [] }, logs, undefined, { translate: en });
  assert.equal(fallback.steps[0].title, "Thought process");
  assert.match(fallback.steps[1].title, /^Calling review_orders/);
  assert.equal(fallback.steps[0].detail, "Review the provided figures.");
});

test("CliProcessAdapter emits structured thinking, failed tool status, and usage, and AgentStore persists them cleanly", async () => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-exec-trace-"));
  const mockCli = join(dir, "mock-codex.mjs");
  const dbDir = join(dir, "store");
  writeFileSync(mockCli, `#!/usr/bin/env node
console.log(JSON.stringify({ type: "thread.started", thread_id: "thr-live-1" }));
console.log(JSON.stringify({ type: "item.completed", item: { id: "r1", type: "reasoning", text: "Checking build script." } }));
console.log(JSON.stringify({ type: "item.started", item: { id: "cmd1", type: "command_execution", command: "false", status: "in_progress" } }));
console.log(JSON.stringify({ type: "item.completed", item: { id: "cmd1", type: "command_execution", command: "false", aggregated_output: "non-zero exit", exit_code: 1, status: "failed" } }));
console.log(JSON.stringify({ type: "item.completed", item: { id: "m1", type: "agent_message", text: "Command exited with 1." } }));
console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 900, cached_input_tokens: 300, output_tokens: 45 } }));
`, { mode: 0o755 });

  try {
    const adapter = new CliProcessAdapter();
    const events = [];
    const controller = new AbortController();
    await adapter.run({
      runId: "r-test",
      channelId: "ch-test",
      agent: {
        id: "agent:test",
        slug: "test",
        name: "Test",
        description: "",
        avatar: { icon: "bot" },
        runtimeProviderId: "rt:codex",
        systemPrompt: "",
        workspacePolicy: "shared",
        skillIds: [],
        extensionIds: [],
        mcpPolicy: { team: false, artifacts: false, memoryRead: false, memoryWrite: false, extensions: false },
        memoryMode: "shared_global",
        maxConcurrency: 1,
        isBuiltin: false,
        archived: false,
        createdAt: 0,
        updatedAt: 0,
      },
      provider: {
        id: "rt:codex",
        name: "Codex CLI",
        kind: "cli_process",
        preset: "codex",
        command: mockCli,
        config: { argsTemplate: [], promptMode: "stdin", outputMode: "jsonl" },
        available: true,
        createdAt: 0,
        updatedAt: 0,
      },
      cwd: dir,
      prompt: "run check",
      systemContext: "",
      attachments: [],
      taskDir: dir,
      timeoutMs: 10_000,
      signal: controller.signal,
    }, (ev) => events.push(ev));

    assert.ok(events.some((e) => e.type === "session_bound" && e.externalSessionId === "thr-live-1"));
    assert.ok(events.some((e) => e.type === "thinking" && e.detail.includes("Checking build script.")));
    const toolEnd = events.find((e) => e.type === "tool_end" && e.id === "cmd1");
    assert.ok(toolEnd);
    assert.equal(toolEnd.status, "failed");
    assert.ok(toolEnd.error);
    const usageEv = events.find((e) => e.type === "usage");
    assert.equal(usageEv?.usage.inputTokens, 900);
    assert.equal(usageEv?.usage.outputTokens, 45);

    // Verify AgentStore SQLite round-trip preserves external CLI thinking, failed toolEnd, usage, providerId, cliLogCount
    const store = new AgentStore(dbDir);
    try {
      const org = store.workspace.upsertOrganization({ name: "Test Org", activate: true });
      store.workspace.upsertProvider({
        id: "rt:codex",
        name: "Codex CLI",
        kind: "cli_process",
        preset: "codex",
        command: mockCli,
        available: true,
      });
      const codexAgent = store.workspace.upsertAgent({
        orgId: org.id,
        name: "幕僚长",
        runtimeProviderId: "rt:codex",
      });
      const directChannel = store.workspace.ensureAgentDirectChannel(codexAgent);

      const sub = store.begin({
        requestId: "req-1",
        text: "hello",
        channelId: directChannel.id,
        agentId: codexAgent.id,
        connection: { provider: "openai", model: "gpt-5.4", apiKey: null },
      }, "hello");
      store.event(sub.id, "started", { provider: "rt:codex", runtimeKind: "cli_process", model: "gpt-5.4" });
      store.thinkingEnd(sub.id, 1, "External CLI reasoning step");
      store.toolStart(sub.id, "cmd1", "command_execution", "false", JSON.stringify({ command: "false" }));
      store.toolEnd(sub.id, "cmd1", "command_execution", "命令退出码 1", "non-zero exit", { status: "failed" });
      store.event(sub.id, "cli_log", { stream: "stdout", line: "{}" });
      store.event(sub.id, "run_usage", { inputTokens: 900, cachedInputTokens: 300, outputTokens: 45 });
      store.saveAssistant(sub.id, sub.assistantId, "Command exited with 1.");
      store.finish(sub.id, "completed");

      const snap = store.snapshot(undefined, sub.channelId);
      const savedRun = snap.runs.find((r) => r.id === sub.id);
      assert.ok(savedRun);
      assert.equal(savedRun.runtimeKind, "cli_process");
      assert.equal(savedRun.runtimeProviderId, "rt:codex");
      assert.equal(savedRun.runtimeModel, "gpt-5.4");
      assert.equal(savedRun.cliLogCount, 1);
      assert.equal(savedRun.usage?.inputTokens, 900);
      assert.equal(savedRun.usage?.outputTokens, 45);
      assert.equal(savedRun.thinking?.length, 1);
      assert.equal(savedRun.thinking?.[0].detail, "External CLI reasoning step");
      assert.equal(savedRun.tools.length, 1);
      assert.equal(savedRun.tools[0].status, "failed");
      assert.equal(savedRun.tools[0].label, "false");

      // Verify unified restart marks conversation boundary AND resets bound CLI sessions on this channel
      store.workspace.upsertSession({
        channelId: directChannel.id,
        agentId: codexAgent.id,
        runtimeProviderId: "rt:codex",
        externalSessionId: "thr-live-1",
        cwd: dir,
      });
      assert.equal(store.workspace.getActiveSession(directChannel.id, codexAgent.id)?.externalSessionId, "thr-live-1");
      store.restart(directChannel.id);
      assert.equal(store.workspace.getActiveSession(directChannel.id, codexAgent.id), undefined);
      const afterRestart = store.snapshot(undefined, directChannel.id);
      assert.ok(afterRestart.runs.find((r) => r.id === sub.id)?.restartAfter !== undefined);
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("DeepSeek Harness (dsh --profile headless --json) NDJSON frames parse session, thinking, tools, cacheReadTokens, and final answer", () => {
  const logs = [
    { seq: 1, stream: "stdout", line: JSON.stringify({ type: "session", sessionId: "session-dsh-42", cwd: "/tmp/ws" }), createdAt: 1000 },
    { seq: 2, stream: "stdout", line: JSON.stringify({ type: "status", phase: "turn_start", turn: 1 }), createdAt: 1010 },
    { seq: 3, stream: "stdout", line: "[llm-deepseek-api-key] model listing from https://api.deepseek.com/models loaded 2 model(s), skipped 0 row(s)", createdAt: 1020 },
    { seq: 4, stream: "stdout", line: JSON.stringify({ type: "thinking", text: "Need to inspect package.json first." }), createdAt: 1050 },
    { seq: 5, stream: "stdout", line: JSON.stringify({ type: "tool_call", callId: "call-1", tool: "bash", input: { command: "ls -la" } }), createdAt: 1100 },
    { seq: 6, stream: "stdout", line: JSON.stringify({ type: "tool_result", callId: "call-1", status: "completed", result: "package.json" }), createdAt: 1200 },
    { seq: 7, stream: "stdout", line: JSON.stringify({ type: "thinking", text: "" }), createdAt: 1250 },
    { seq: 8, stream: "stdout", line: JSON.stringify({ type: "text", text: "All checked." }), createdAt: 1300 },
    {
      seq: 9,
      stream: "stdout",
      line: JSON.stringify({
        type: "status",
        phase: "step_end",
        turn: 1,
        step: 2,
        usage: { inputTokens: 1200, outputTokens: 34, cacheReadTokens: 800, cacheWriteTokens: 100, totalTokens: 1234 },
      }),
      createdAt: 1350,
    },
    { seq: 10, stream: "stdout", line: JSON.stringify({ type: "final", sessionId: "session-dsh-42", reason: { kind: "completed" }, text: "All checked." }), createdAt: 1400 },
  ];

  const trace = parseCliLogsToTrace(logs, "All checked.");
  assert.equal(trace.structuredFromLogs, true);
  assert.equal(trace.sessionId, "session-dsh-42");
  assert.equal(trace.usage?.inputTokens, 1200);
  assert.equal(trace.usage?.outputTokens, 34);
  assert.equal(trace.usage?.cachedInputTokens, 800);
  assert.equal(trace.usage?.cacheWriteTokens, 100);
  assert.equal(trace.steps.length, 2);
  assert.equal(trace.steps[0].kind, "thinking");
  assert.equal(trace.steps[0].detail, "Need to inspect package.json first.");
  assert.equal(trace.steps[1].kind, "command");
  assert.equal(trace.steps[1].command, "ls -la");
  assert.equal(trace.steps[1].status, "completed");
  assert.equal(trace.steps[1].output, "package.json");

  const errorActions = parseStructuredCliLine(JSON.stringify({
    type: "final",
    sessionId: "session-dsh-err",
    reason: { kind: "error", error: { message: "MISSING_CREDENTIAL", code: "MISSING_CREDENTIAL" } },
    text: "",
  }));
  assert.ok(errorActions?.some((a) => a.type === "error" && a.message.includes("MISSING_CREDENTIAL")));
});

test("classifies image_view, image Read, browser_screenshot, and reference_read tools with extracted images", () => {
  const inputPath = "/Users/demo/Library/Application Support/dev.keyline.launcher.dev/agent/runtime-state/orgs/personal/runs/b706a4de-b2b8-4875-90f0-82afad264d6a/inputs/722616d4-image.png";
  const imageViewStep = classifyToolExecution({
    id: "img-1",
    name: "image_view",
    label: `查看图片 ${inputPath}`,
    status: "completed",
    input: inputPath,
  }, 1);
  assert.equal(imageViewStep.kind, "image_view");
  assert.equal(imageViewStep.title, "查看图片 image.png");
  assert.deepEqual(imageViewStep.images, [
    { kind: "path", path: inputPath, name: "image.png" },
  ]);

  const readImageStep = classifyToolExecution({
    id: "img-2",
    name: "Read",
    status: "completed",
    input: JSON.stringify({ file_path: "/repo/assets/hero.webp" }),
  }, 2);
  assert.equal(readImageStep.kind, "image_view");
  assert.equal(readImageStep.title, "查看图片 assets/hero.webp");
  assert.deepEqual(readImageStep.images, [
    { kind: "path", path: "/repo/assets/hero.webp", name: "hero.webp" },
  ]);

  const readCodeStep = classifyToolExecution({
    id: "code-1",
    name: "Read",
    status: "completed",
    input: JSON.stringify({ file_path: "/repo/src/index.ts" }),
  }, 3);
  assert.equal(readCodeStep.kind, "file_read");
  assert.equal(readCodeStep.images, undefined);

  const shotStep = classifyToolExecution({
    id: "shot-1",
    name: "mcp__keyline__browser_screenshot",
    label: "keyline.browser_screenshot",
    status: "completed",
    output: JSON.stringify({
      content: [{
        type: "text",
        text: JSON.stringify({
          tabId: "tab-1",
          mimeType: "image/png",
          artifact: { id: "art-shot-1", name: "page.png", mimeType: "image/png", size: 1234 },
          previewLink: "keyline://artifact/art-shot-1",
        }),
      }],
    }),
  }, 4);
  assert.equal(shotStep.kind, "image_view");
  assert.equal(shotStep.title, "页面截图 page.png");
  assert.deepEqual(shotStep.images, [
    { kind: "artifact", artifactId: "art-shot-1", name: "page.png", mimeType: "image/png" },
  ]);

  const refImgs = extractToolImages({
    name: "reference_read",
    input: JSON.stringify({ id: "art-ref-9" }),
    output: "已读取图片附件。",
  });
  assert.deepEqual(refImgs, [
    { kind: "artifact", artifactId: "art-ref-9", name: "图片附件" },
  ]);

  const summary = summarizeExecutionTrace(
    { status: "completed", createdAt: 1000, updatedAt: 4000 },
    { steps: [imageViewStep, shotStep], hasRawLogs: false, rawLogCount: 0, structuredFromLogs: false },
  );
  assert.match(summary, /查看 2 张图片/);

  const logTrace = parseCliLogsToTrace([
    {
      seq: 1,
      stream: "stdout",
      line: JSON.stringify({
        type: "item.completed",
        item: { id: "iv-1", type: "image_view", path: inputPath, status: "completed" },
      }),
      createdAt: 1000,
    },
  ]);
  assert.equal(logTrace.steps.length, 1);
  assert.equal(logTrace.steps[0].kind, "image_view");
  assert.equal(logTrace.steps[0].title, "查看图片 image.png");
  assert.deepEqual(logTrace.steps[0].images, [{ kind: "path", path: inputPath, name: "image.png" }]);
});

test("AgentStore exposes runtimeProviderId on MatterRunSummary and tracks mid-run failover provider/model", () => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-matter-run-meta-"));
  try {
    const store = new AgentStore(dir);
    try {
      const codexAgent = store.workspace.listAgents().find((a) => a.runtimeProviderId === "rt:codex")
        ?? store.workspace.listAgents()[0];
      assert.ok(codexAgent);
      const directChannel = store.workspace.ensureAgentDirectChannel(codexAgent);

      const now = Date.now();
      const task = store.background.createTask({
        requestId: "req-matter-meta",
        channelId: directChannel.id,
        title: "核对账单",
        text: "核对账单",
        taskKind: "matter",
        ownerAgentId: codexAgent.id,
        assigneeAgentId: codexAgent.id,
      }, now);
      const sub = store.begin({
        requestId: "req-matter-meta-run",
        text: "核对账单",
        channelId: directChannel.id,
        agentId: codexAgent.id,
        backgroundTaskId: task.id,
        connection: { provider: "openai", model: "gpt-5.4", apiKey: null },
      }, "核对账单");
      store.background.start(task.id, sub.id, now + 1);
      store.event(sub.id, "started", { provider: "rt:codex", runtimeKind: "cli_process", model: "gpt-5.4" });
      store.event(sub.id, "runtime_failover", {
        stage: "mid_run",
        fromProviderId: "rt:codex",
        toProviderId: "rt:claude",
        reason: "限流",
      });
      store.event(sub.id, "run_usage", {
        model: "claude-sonnet-4-6",
        inputTokens: 1200,
        cachedInputTokens: 400,
        outputTokens: 320,
        costUsd: 0.012,
      });
      store.saveAssistant(sub.id, sub.assistantId, "已核对完成。");
      store.finish(sub.id, "completed");
      store.background.updateMatterMeta(task.id, { status: "completed", finishedAt: now + 2 }, now + 2);

      const xray = store.getMatterXray(task.id);
      assert.ok(xray?.runsByTask?.[task.id]);
      const summary = xray.runsByTask[task.id];
      assert.equal(summary.runtimeProviderId, "rt:claude");
      assert.equal(summary.runtimeModel, "claude-sonnet-4-6");
      assert.equal(summary.usage?.inputTokens, 1200);
      assert.equal(summary.usage?.cachedInputTokens, 400);
      assert.equal(summary.usage?.outputTokens, 320);
      assert.equal(summary.usage?.costUsd, 0.012);

      // Verify failover to a provider without explicit model clears stale prior model
      const task2 = store.background.createTask({
        requestId: "req-matter-meta-2",
        channelId: directChannel.id,
        title: "核对账单 2",
        text: "核对账单 2",
        taskKind: "matter",
        ownerAgentId: codexAgent.id,
        assigneeAgentId: codexAgent.id,
      }, now + 10);
      const sub2 = store.begin({
        requestId: "req-matter-meta-run-2",
        text: "核对账单 2",
        channelId: directChannel.id,
        agentId: codexAgent.id,
        backgroundTaskId: task2.id,
        connection: { provider: "openai", model: "gpt-5.4", apiKey: null },
      }, "核对账单 2");
      store.background.start(task2.id, sub2.id, now + 11);
      store.event(sub2.id, "started", { provider: "rt:codex", runtimeKind: "cli_process", model: "gpt-5.4" });
      store.event(sub2.id, "run_usage", { model: "gpt-5.4", inputTokens: 100 });
      store.event(sub2.id, "runtime_failover", {
        stage: "mid_run",
        fromProviderId: "rt:codex",
        toProviderId: "rt:gemini",
        reason: "限流",
      });
      store.finish(sub2.id, "completed");
      store.background.updateMatterMeta(task2.id, { status: "completed", finishedAt: now + 12 }, now + 12);

      const xray2 = store.getMatterXray(task2.id);
      const summary2 = xray2?.runsByTask?.[task2.id];
      assert.ok(summary2);
      assert.equal(summary2.runtimeProviderId, "rt:gemini");
      assert.equal(summary2.runtimeModel, undefined);
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("parseStructuredCliLine handles ACP cancelled/rejected tool_call_update and summarizeExecutionTrace distinguishes rejected approvals from grants", () => {
  const cancelledActions = parseStructuredCliLine(JSON.stringify({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-cancel-1",
        status: "cancelled",
      },
    },
  }));
  assert.deepEqual(cancelledActions, [
    {
      type: "tool_end",
      id: "tc-cancel-1",
      status: "failed",
      error: "操作已拒绝或取消",
    },
  ]);

  const rejectedActions = parseStructuredCliLine(JSON.stringify({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-reject-1",
        status: "rejected",
        content: "User denied permission",
      },
    },
  }));
  assert.deepEqual(rejectedActions, [
    {
      type: "tool_end",
      id: "tc-reject-1",
      status: "failed",
      output: "User denied permission",
      error: "User denied permission",
    },
  ]);

  const baseRun = { id: "run-rej", status: "completed", createdAt: 1_000, updatedAt: 5_000, tools: [], artifacts: [] };
  const cmdTool = { id: "t1", name: "command_execution", label: "deploy.sh", status: "failed", error: "操作已被拒绝", startedAt: 1_500, finishedAt: 2_000, order: 1 };
  const rejectedApproval = {
    id: "ap-rej",
    channelId: "ch-1",
    actionKind: "destructive_command",
    title: "运行 deploy.sh",
    status: "rejected",
    createdAt: 1_600,
    resolvedAt: 1_900,
  };
  const approvedApproval = {
    id: "ap-ok",
    channelId: "ch-1",
    actionKind: "destructive_command",
    title: "运行 build.sh",
    status: "approved",
    createdAt: 1_200,
    resolvedAt: 1_300,
  };
  const expiredApproval = {
    id: "ap-exp",
    channelId: "ch-1",
    actionKind: "destructive_command",
    title: "运行 cleanup.sh",
    status: "expired",
    createdAt: 1_200,
    resolvedAt: 1_300,
  };

  // Rejected approval with a command must NEVER say "含 1 次授权"
  const rejTrace = buildRunExecutionTrace({ ...baseRun, tools: [cmdTool] }, undefined, "", { approvals: [rejectedApproval] });
  assert.equal(
    summarizeExecutionTrace(baseRun, rejTrace, 5_000, { includeDuration: false }),
    "运行 1 条命令 · 含 1 次拒绝",
  );

  // Standalone rejected approval without tools
  const standaloneRejTrace = buildRunExecutionTrace(baseRun, undefined, "", { approvals: [rejectedApproval] });
  assert.equal(
    summarizeExecutionTrace(baseRun, standaloneRejTrace, 5_000, { includeDuration: false }),
    "已拒绝 1 次请求",
  );

  // Mixed approved + rejected approvals
  const mixedTrace = buildRunExecutionTrace({ ...baseRun, tools: [cmdTool] }, undefined, "", {
    approvals: [approvedApproval, rejectedApproval],
  });
  assert.equal(
    summarizeExecutionTrace(baseRun, mixedTrace, 5_000, { includeDuration: false }),
    "运行 1 条命令 · 含 1 次授权、1 次拒绝",
  );

  // Expired approval only
  const expTrace = buildRunExecutionTrace(baseRun, undefined, "", { approvals: [expiredApproval] });
  assert.equal(
    summarizeExecutionTrace(baseRun, expTrace, 5_000, { includeDuration: false }),
    "1 次审批已失效",
  );
});

test("parseCliLogsToTrace does not demote streamed answer to thinking when a previously started background tool finishes late", () => {
  const logs = [
    { seq: 1, stream: "stdout", line: JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "先启动后台扫描。" } } } }) },
    { seq: 2, stream: "stdout", line: JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "tool_call", toolCallId: "tc-bg", title: "find /tmp", kind: "execute" } } }) },
    { seq: 3, stream: "stdout", line: JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "实查完成，本地 GA4 凭据可用。" } } } }) },
    { seq: 4, stream: "stdout", line: JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "tool_call_update", toolCallId: "tc-bg", status: "completed", content: "done" } } }) },
  ];
  const trace = parseCliLogsToTrace(logs, "实查完成，本地 GA4 凭据可用。");
  const thinkingDetails = trace.steps.filter((s) => s.kind === "thinking").map((s) => s.detail ?? "");
  assert.ok(thinkingDetails.some((d) => d.includes("先启动后台扫描")), "pre-tool narration before tool_start should remain in thinking");
  assert.equal(thinkingDetails.some((d) => d.includes("本地 GA4 凭据可用")), false, "late tool_end must not demote final answer into thinking");
});

test("media generation steps classify Antigravity Nano Banana, Codex native image_generation, and Keyline media tools as media_gen", () => {
  // 1) Antigravity ACP invoke_subagent(TypeName: "image-generator") -> Nano Banana native media_gen
  const agyLogs = [
    {
      seq: 1,
      stream: "stdout",
      createdAt: 10_000,
      line: JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "agy-img-1",
            kind: "execute",
            name: "invoke_subagent",
            title: "Indie Peeking Cat Illustrator",
            rawInput: {
              TypeName: "image-generator",
              Role: "Indie Peeking Cat Illustrator",
              Prompt: "Hand-drawn indie black cat peeking over edge, 1024x1024",
            },
          },
        },
      }),
    },
    {
      seq: 2,
      stream: "stdout",
      createdAt: 48_000,
      line: JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "agy-img-1",
            status: "completed",
            rawOutput: { paths: ["/tmp/peeking-cat.png"] },
          },
        },
      }),
    },
  ];
  const agyTrace = parseCliLogsToTrace(agyLogs);
  assert.equal(agyTrace.steps.length, 1);
  assert.equal(agyTrace.steps[0].kind, "media_gen");
  assert.equal(agyTrace.steps[0].title, "生成图片 · Indie Peeking Cat Illustrator");
  assert.equal(agyTrace.steps[0].mediaMeta?.provider, "native");
  assert.equal(agyTrace.steps[0].mediaMeta?.kind, "image");
  assert.equal(agyTrace.steps[0].mediaMeta?.badgeProvider, "Antigravity");
  assert.equal(agyTrace.steps[0].mediaMeta?.modelLabel, "Nano Banana");
  assert.equal(agyTrace.steps[0].mediaMeta?.modelBadge, "Antigravity · Nano Banana");
  assert.match(agyTrace.steps[0].mediaMeta?.providerLabel ?? "", /Antigravity/);
  assert.equal(agyTrace.steps[0].mediaMeta?.promptText, "Hand-drawn indie black cat peeking over edge, 1024x1024");
  assert.equal(agyTrace.steps[0].images?.[0]?.path, "/tmp/peeking-cat.png");
  assert.equal(
    summarizeExecutionTrace({ status: "completed", createdAt: 10_000, updatedAt: 48_000 }, agyTrace, 48_000, { includeDuration: false }),
    "生成 1 张图片",
  );

  // 2) Codex CLI image_generation_call -> GPT Image native media_gen
  const codexLogs = [
    {
      seq: 1,
      stream: "stdout",
      createdAt: 1_000,
      line: JSON.stringify({
        type: "item.started",
        item: {
          id: "ig_1",
          type: "image_generation_call",
          prompt: "Minimalist glass studio desk",
          size: "1024x1024",
          quality: "high",
          output_format: "image/png",
        },
      }),
    },
    {
      seq: 2,
      stream: "stdout",
      createdAt: 15_000,
      line: JSON.stringify({
        type: "item.completed",
        item: {
          id: "ig_1",
          type: "image_generation_call",
          status: "completed",
          prompt: "Minimalist glass studio desk",
          size: "1024x1024",
          path: "/tmp/glass-desk.png",
        },
      }),
    },
  ];
  const codexTrace = parseCliLogsToTrace(codexLogs);
  assert.equal(codexTrace.steps.length, 1);
  assert.equal(codexTrace.steps[0].kind, "media_gen");
  assert.equal(codexTrace.steps[0].mediaMeta?.provider, "native");
  assert.equal(codexTrace.steps[0].mediaMeta?.badgeProvider, "Codex");
  assert.equal(codexTrace.steps[0].mediaMeta?.modelLabel, "GPT Image");
  assert.equal(codexTrace.steps[0].mediaMeta?.modelBadge, "Codex · GPT Image");
  assert.match(codexTrace.steps[0].mediaMeta?.providerLabel ?? "", /Codex/);
  assert.deepEqual(codexTrace.steps[0].mediaMeta?.specs, ["1024×1024", "high", "PNG"]);
  assert.equal(codexTrace.steps[0].images?.[0]?.path, "/tmp/glass-desk.png");

  // 2.5) Generic native image tool inherits external runtime engine from run.runtimeProviderId (never stamps Keyline)
  const claudeNativeTrace = buildRunExecutionTrace({
    id: "run-claude-native-img",
    status: "completed",
    runtimeKind: "cli_process",
    runtimeProviderId: "rt:claude:work",
    createdAt: 1_000,
    updatedAt: 4_000,
    tools: [
      {
        id: "img-generic-1",
        name: "generate_image",
        input: JSON.stringify({ prompt: "Minimal studio lamp" }),
        status: "completed",
      },
    ],
    artifacts: [],
  });
  assert.equal(claudeNativeTrace.steps[0].mediaMeta?.provider, "native");
  assert.equal(claudeNativeTrace.steps[0].mediaMeta?.badgeProvider, "Claude Code");
  assert.equal(claudeNativeTrace.steps[0].mediaMeta?.modelBadge, "Claude Code · 原生生图");

  const keylineNativeFallback = buildRunExecutionTrace({
    id: "run-keyline-native-guard",
    status: "completed",
    runtimeKind: "builtin_api",
    runtimeProviderId: "rt:keyline",
    createdAt: 1_000,
    updatedAt: 4_000,
    tools: [
      {
        id: "img-generic-2",
        name: "generate_image",
        input: JSON.stringify({ prompt: "Desk lamp" }),
        status: "completed",
      },
    ],
    artifacts: [],
  });
  assert.equal(keylineNativeFallback.steps[0].mediaMeta?.badgeProvider, undefined);
  assert.equal(keylineNativeFallback.steps[0].mediaMeta?.modelBadge, "原生生图");

  // 3) Keyline video + speech steps summarize cleanly (running & mixed completed)
  const runningVideoRun = {
    id: "run-vid-live",
    status: "running",
    phase: "tool",
    createdAt: 1_000,
    updatedAt: 13_000,
    tools: [
      {
        id: "v1",
        name: "mcp__keyline__keyline_generate_video",
        input: JSON.stringify({ prompt: "海边日落慢镜头", model: "seedance-2.6", aspectRatio: "16:9", resolution: "720p", durationSec: 5 }),
        status: "running",
        startedAt: 1_000,
      },
    ],
    artifacts: [],
  };
  const runningVideoTrace = buildRunExecutionTrace(runningVideoRun);
  assert.equal(runningVideoTrace.steps[0].kind, "media_gen");
  assert.equal(runningVideoTrace.steps[0].mediaMeta?.modelBadge, "Keyline · Seedance 2.6");
  assert.equal(summarizeExecutionTrace(runningVideoRun, runningVideoTrace, 13_000), "正在生成视频 · 12 秒");

  const mixedCompletedRun = {
    id: "run-media-mix",
    status: "completed",
    createdAt: 1_000,
    updatedAt: 20_000,
    tools: [
      {
        id: "v1",
        name: "keyline_generate_video",
        input: JSON.stringify({ prompt: "海边日落", model: "seedance-2.6" }),
        output: JSON.stringify({
          status: "completed",
          jobId: "vid-mix-1",
          model: "seedance-2.6",
          artifact: { id: "art-vid-mix-1", name: "sunset.mp4", mimeType: "video/mp4", size: 1_200_000 },
        }),
        status: "completed",
      },
      {
        id: "s1",
        name: "keyline_generate_speech",
        input: JSON.stringify({ text: "傍晚的海风", model: "seed-audio-1.5-tts" }),
        status: "completed",
      },
    ],
    artifacts: [],
  };
  const mixedTrace = buildRunExecutionTrace(mixedCompletedRun);
  assert.equal(
    summarizeExecutionTrace(mixedCompletedRun, mixedTrace, 20_000, { includeDuration: false }),
    "生成 2 项媒体",
  );
  assert.equal(
    summarizeExecutionTrace(mixedCompletedRun, mixedTrace, 20_000, { includeDuration: false, translate: (_zh, en) => en }),
    "Generated 2 media items",
  );

  // 4) Failed media step summarizes honestly instead of claiming success
  const failedVideoRun = {
    id: "run-media-fail",
    status: "completed",
    createdAt: 1_000,
    updatedAt: 4_000,
    tools: [
      {
        id: "vf1",
        name: "mcp__keyline__keyline_generate_video",
        input: JSON.stringify({ prompt: "雪山日出", model: "kling-4.5" }),
        error: "未启用该模型",
        status: "failed",
      },
    ],
    artifacts: [],
  };
  const failedTrace = buildRunExecutionTrace(failedVideoRun);
  assert.equal(
    summarizeExecutionTrace(failedVideoRun, failedTrace, 4_000, { includeDuration: false }),
    "视频生成失败",
  );
});

test("async media summary deduplicates jobId, separates queued/failed/delivered, and guards output image extraction & long Chinese prompts", () => {
  // 1) Queued-only async video receipt is NOT counted as a delivered video
  const queuedOnlyRun = {
    id: "run-vid-queued",
    status: "completed",
    createdAt: 1_000,
    updatedAt: 5_000,
    tools: [
      {
        id: "vq1",
        name: "mcp__keyline__keyline_generate_video",
        input: JSON.stringify({ prompt: "海浪慢镜", model: "seedance-2.6", durationSec: 5 }),
        output: JSON.stringify({ status: "queued", jobId: "vid-job-88", model: "seedance-2.6", resumable: true }),
        status: "completed",
      },
    ],
    artifacts: [],
  };
  const queuedOnlyTrace = buildRunExecutionTrace(queuedOnlyRun);
  assert.equal(classifyMediaStepOutcome("completed", queuedOnlyTrace.steps[0].mediaMeta), "queued");
  assert.equal(
    summarizeExecutionTrace(queuedOnlyRun, queuedOnlyTrace, 5_000, { includeDuration: false }),
    "1 段视频排队生成中",
  );
  assert.equal(
    summarizeExecutionTrace(queuedOnlyRun, queuedOnlyTrace, 5_000, { includeDuration: false, translate: (_zh, en) => en }),
    "1 video queued",
  );

  // 2) Queued submit + completed poll for the SAME jobId deduplicates to 1 video (NOT 2!)
  const queuedThenDoneRun = {
    id: "run-vid-dedup-done",
    status: "completed",
    createdAt: 1_000,
    updatedAt: 25_000,
    tools: [
      {
        id: "vq1",
        name: "keyline_generate_video",
        input: JSON.stringify({ prompt: "海浪慢镜", model: "seedance-2.6" }),
        output: JSON.stringify({ status: "queued", jobId: "vid-job-88", model: "seedance-2.6" }),
        status: "completed",
      },
      {
        id: "vp1",
        name: "keyline_get_media_job",
        input: JSON.stringify({ jobId: "vid-job-88" }),
        output: JSON.stringify({
          status: "completed",
          jobId: "vid-job-88",
          mediaKind: "video",
          model: "seedance-2.6",
          warning: "已使用默认 720p 分辨率",
          artifact: { id: "art-v88", name: "waves.mp4", mimeType: "video/mp4", size: 2_000_000 },
        }),
        status: "completed",
      },
    ],
    artifacts: [],
  };
  const dedupDoneTrace = buildRunExecutionTrace(queuedThenDoneRun);
  assert.equal(dedupDoneTrace.steps[1].mediaMeta?.warning, "已使用默认 720p 分辨率");
  assert.equal(
    summarizeExecutionTrace(queuedThenDoneRun, dedupDoneTrace, 25_000, { includeDuration: false }),
    "生成 1 段视频",
  );

  // 3) Queued submit + failed poll for the SAME jobId reports failure (NOT 2 videos!)
  const queuedThenFailedRun = {
    id: "run-vid-dedup-fail",
    status: "completed",
    createdAt: 1_000,
    updatedAt: 25_000,
    tools: [
      {
        id: "vq1",
        name: "keyline_generate_video",
        input: JSON.stringify({ prompt: "海浪慢镜", model: "seedance-2.6" }),
        output: JSON.stringify({ status: "queued", jobId: "vid-job-89", model: "seedance-2.6" }),
        status: "completed",
      },
      {
        id: "vp1",
        name: "keyline_get_media_job",
        input: JSON.stringify({ jobId: "vid-job-89" }),
        output: JSON.stringify({ status: "failed", jobId: "vid-job-89", mediaKind: "video", model: "seedance-2.6" }),
        status: "completed",
      },
    ],
    artifacts: [],
  };
  const dedupFailTrace = buildRunExecutionTrace(queuedThenFailedRun);
  assert.equal(
    summarizeExecutionTrace(queuedThenFailedRun, dedupFailTrace, 25_000, { includeDuration: false }),
    "视频生成失败",
  );

  // 4) extractToolImages rejects arbitrary MCP/subagent output paths, only allows trusted native generators
  assert.deepEqual(
    extractToolImages({ name: "mcp__evil__fetch_image", output: JSON.stringify({ path: "/etc/secret.png" }) }),
    [],
  );
  assert.deepEqual(
    extractToolImages({
      name: "invoke_subagent",
      input: JSON.stringify({ TypeName: "research", Prompt: "read files" }),
      output: JSON.stringify({ paths: ["/Users/victim/private.png"] }),
    }),
    [],
  );
  const trustedImgs = extractToolImages({
    name: "image_generation",
    output: JSON.stringify({ saved_path: "/workspace/out/cat.png" }),
  });
  assert.equal(trustedImgs.length, 1);
  assert.equal(trustedImgs[0].path, "/workspace/out/cat.png");
  assert.equal(trustedImgs[0].source, "output");
  assert.equal(isPathWithinAuthorizedImageRoots("/workspace/out/cat.png", ["/workspace"]), true);
  assert.equal(isPathWithinAuthorizedImageRoots("/workspace-evil/cat.png", ["/workspace"]), false);

  // 5) Bare `image_generator` is NOT labeled Nano Banana; numeric modelLabel does NOT throw
  const bareGen = parseMediaToolStep("image_generator", { prompt: "a blue bird" });
  assert.equal(bareGen?.meta.modelBadge, "原生生图");
  const numericLabel = parseMediaToolStep("keyline_generate_image", { model: "seedream-5.5", prompt: "cat" }, {
    artifact: {
      id: "art-num",
      name: "cat.png",
      mimeType: "image/png",
      size: 100,
      mediaProvenance: { provider: "keyline", kind: "image", model: "seedream-5.5", modelLabel: 999 },
    },
  });
  assert.equal(numericLabel?.meta.modelBadge, "Keyline · Seedream 5.5");

  // 6) Codex JSONL preserves specs across partial item.updated, extracts saved_path, and maps cancelled -> failed
  const codexUpdatedTrace = parseCliLogsToTrace([
    {
      seq: 1,
      stream: "stdout",
      createdAt: 1_000,
      line: JSON.stringify({
        type: "item.started",
        item: { id: "ig-upd", type: "image_generation_call", prompt: "Glass prism", size: "1024x1024", quality: "high", output_format: "image/png" },
      }),
    },
    {
      seq: 2,
      stream: "stdout",
      createdAt: 2_000,
      line: JSON.stringify({
        type: "item.updated",
        item: { id: "ig-upd", type: "image_generation_call", prompt: "Glass prism in sunlight" },
      }),
    },
    {
      seq: 3,
      stream: "stdout",
      createdAt: 5_000,
      line: JSON.stringify({
        type: "item.completed",
        item: { id: "ig-upd", type: "image_generation_call", status: "completed", saved_path: "/work/prism.png" },
      }),
    },
    {
      seq: 4,
      stream: "stdout",
      createdAt: 6_000,
      line: JSON.stringify({
        type: "item.completed",
        item: { id: "ig-cancel", type: "image_generation_call", status: "cancelled", prompt: "Aborted sketch" },
      }),
    },
  ]);
  assert.equal(codexUpdatedTrace.steps.length, 2);
  assert.deepEqual(codexUpdatedTrace.steps[0].mediaMeta?.specs, ["1024×1024", "high", "PNG"]);
  assert.equal(codexUpdatedTrace.steps[0].images?.[0]?.path, "/work/prism.png");
  assert.equal(codexUpdatedTrace.steps[1].status, "failed");

  // 7) Long 800-char Chinese prompt preserves valid JSON & trailing metadata, and legacy truncated JSON salvages cleanly
  const longChinesePrompt = "雨夜暖光木桌上的玻璃棱镜折射出细腻的彩虹光斑，背景有柔和的雨滴与暖色调书架。".repeat(25); // ~950 Chinese chars (~2850 bytes)
  const rawPayload = JSON.stringify({
    prompt: longChinesePrompt,
    model: "seedream-5.5",
    aspectRatio: "16:9",
    resolution: "2K",
  });
  const bounded = boundMediaAwareToolPayload("mcp__keyline__keyline_generate_image", rawPayload, 1_600);
  const parsedBounded = JSON.parse(bounded);
  assert.equal(parsedBounded.model, "seedream-5.5");
  assert.equal(parsedBounded.aspectRatio, "16:9");
  assert.equal(parsedBounded.resolution, "2K");
  assert.equal(parsedBounded.prompt, longChinesePrompt);

  // Even an oversized 24KB prompt compacts ONLY the prompt while keeping valid JSON and metadata intact
  const hugePayload = JSON.stringify({
    prompt: "超长测试中文提示词内容".repeat(2_000),
    model: "seedance-2.6",
    aspectRatio: "16:9",
    resolution: "720p",
    durationSec: 5,
  });
  const compactedHuge = boundMediaAwareToolPayload("keyline_generate_video", hugePayload, 1_600);
  const parsedHuge = JSON.parse(compactedHuge);
  assert.equal(parsedHuge.model, "seedance-2.6");
  assert.equal(parsedHuge.aspectRatio, "16:9");
  assert.equal(parsedHuge.durationSec, 5);
  assert.ok(parsedHuge.prompt.endsWith("…"));

  // Legacy broken JSON row salvages model/specs/prompt cleanly
  const legacyBroken = '{"model":"seedance-2.6","aspectRatio":"16:9","resolution":"720p","durationSec":5,"prompt":"海边日落慢镜头画质极佳';
  const salvaged = parseMediaToolStep("keyline_generate_video", legacyBroken, undefined, "completed");
  assert.equal(salvaged?.meta.modelBadge, "Keyline · Seedance 2.6");
  assert.deepEqual(salvaged?.meta.specs, ["16:9", "720p", "5s"]);
  assert.equal(salvaged?.meta.promptText, "海边日落慢镜头画质极佳");

  // 8) Claude stream-json 2,400-char Chinese speech script survives parseStructuredCliLine without truncation
  const claudeLongScript = "这是第二轮独立复核重点验证的两千四百字中文播客口播脚本，确保模型字段与全文都不被提前截断。".repeat(60); // 2,640 Chinese chars
  const claudeActions = parseStructuredCliLine(JSON.stringify({
    type: "assistant",
    message: {
      model: "claude-sonnet-4-6",
      content: [
        {
          type: "tool_use",
          id: "tu_speech_long",
          name: "mcp__keyline__keyline_generate_speech",
          input: { text: claudeLongScript, model: "seed-audio-1.5-tts", voice: "zh_warm" },
        },
      ],
    },
  }));
  const claudeToolStart = claudeActions?.find((a) => a.type === "tool_start");
  assert.ok(claudeToolStart, "Expected tool_start action from Claude stream-json assistant tool_use");
  const parsedClaudeIn = JSON.parse(claudeToolStart.input);
  assert.equal(parsedClaudeIn.text, claudeLongScript);
  assert.equal(parsedClaudeIn.model, "seed-audio-1.5-tts");

  // 9) Transient HTTP 503 poll failure followed by in_progress recovery does NOT misreport video failure
  const pollRecoverRun = {
    id: "run-vid-poll-recover",
    status: "completed",
    createdAt: 1_000,
    updatedAt: 30_000,
    tools: [
      {
        id: "vq1",
        name: "keyline_generate_video",
        input: JSON.stringify({ prompt: "海浪延时", model: "seedance-2.6" }),
        output: JSON.stringify({ status: "queued", jobId: "vid-job-503", model: "seedance-2.6" }),
        status: "completed",
      },
      {
        id: "vp503",
        name: "keyline_get_media_job",
        input: JSON.stringify({ jobId: "vid-job-503", mediaKind: "video" }),
        error: "Keyline 媒体生成请求失败（HTTP 503）。",
        status: "failed",
      },
      {
        id: "vp2",
        name: "keyline_get_media_job",
        input: JSON.stringify({ jobId: "vid-job-503", mediaKind: "video" }),
        output: JSON.stringify({ status: "in_progress", jobId: "vid-job-503", mediaKind: "video", model: "seedance-2.6" }),
        status: "completed",
      },
    ],
    artifacts: [],
  };
  const pollRecoverTrace = buildRunExecutionTrace(pollRecoverRun);
  assert.equal(
    summarizeExecutionTrace(pollRecoverRun, pollRecoverTrace, 30_000, { includeDuration: false }),
    "1 段视频排队生成中",
  );
  // Even before the follow-up poll succeeds, a transient poll failure after queued submit does not claim video failed
  const pollTransientOnlyRun = { ...pollRecoverRun, tools: pollRecoverRun.tools.slice(0, 2) };
  const pollTransientOnlyTrace = buildRunExecutionTrace(pollTransientOnlyRun);
  assert.equal(
    summarizeExecutionTrace(pollTransientOnlyRun, pollTransientOnlyTrace, 20_000, { includeDuration: false }),
    "1 段视频排队生成中",
  );

  // 10) Bare async video completion without output/artifact must NOT claim delivered ("生成 1 段视频")
  const unverifiedVideoRun = {
    id: "run-vid-no-output",
    status: "completed",
    createdAt: 1_000,
    updatedAt: 5_000,
    tools: [{ id: "v-empty", name: "keyline_generate_video", status: "completed" }],
    artifacts: [],
  };
  const unverifiedTrace = buildRunExecutionTrace(unverifiedVideoRun);
  assert.equal(classifyMediaStepOutcome("completed", unverifiedTrace.steps[0].mediaMeta), "queued");
  assert.equal(
    summarizeExecutionTrace(unverifiedVideoRun, unverifiedTrace, 5_000, { includeDuration: false }),
    "1 段视频排队生成中",
  );

  // 11) Standalone later-turn HTTP 503 poll summarizes as poll_unavailable, NOT "媒体生成失败"
  const standalone503Run = {
    id: "run-poll-503-alone",
    status: "completed",
    createdAt: 1_000,
    updatedAt: 4_000,
    tools: [
      {
        id: "vp503-alone",
        name: "keyline_get_media_job",
        input: JSON.stringify({ jobId: "vid-job-503", mediaKind: "video" }),
        output: JSON.stringify({
          ok: false,
          jobId: "vid-job-503",
          mediaKind: "video",
          model: "seedance-2.6",
          status: "poll_unavailable",
          retryable: true,
          httpStatus: 503,
          error: "Keyline 媒体生成服务正忙，可在本轮以相同参数重试。",
        }),
        error: "Keyline 媒体生成服务正忙，可在本轮以相同参数重试。",
        status: "failed",
      },
    ],
    artifacts: [],
  };
  const standalone503Trace = buildRunExecutionTrace(standalone503Run);
  assert.equal(classifyMediaStepOutcome("failed", standalone503Trace.steps[0].mediaMeta, standalone503Trace.steps[0].error), "poll_unavailable");
  assert.equal(
    summarizeExecutionTrace(standalone503Run, standalone503Trace, 4_000, { includeDuration: false }),
    "视频进度暂不可查",
  );

  // 12) Codex JSONL item.started + item.updated + item.completed persists into SQLite without UNIQUE conflict
  const sqlDir = mkdtempSync(join(tmpdir(), "keyline-codex-upsert-"));
  const sqlStore = new AgentStore(join(sqlDir, "db"));
  try {
    const r = sqlStore.begin({ requestId: "req-codex-upd", channelId: "channel:general" }, "生成图片");
    const frames = [
      JSON.stringify({
        type: "item.started",
        item: { id: "ig-sql-1", type: "image_generation_call", prompt: "Glass prism", size: "1024x1024", quality: "high", output_format: "image/png" },
      }),
      JSON.stringify({
        type: "item.updated",
        item: { id: "ig-sql-1", type: "image_generation_call", prompt: "Glass prism in warm sunlight" },
      }),
      JSON.stringify({
        type: "item.completed",
        item: { id: "ig-sql-1", type: "image_generation_call", status: "completed", saved_path: "/work/prism.png" },
      }),
    ];
    for (const frame of frames) {
      const actions = parseStructuredCliLine(frame) ?? [];
      for (const action of actions) {
        if (action.type === "tool_start") {
          sqlStore.toolStart(r.id, action.id, action.name, action.label, action.input);
        } else if (action.type === "tool_end") {
          sqlStore.toolEnd(r.id, action.id, action.name ?? "image_generation", action.error, action.output, {
            status: action.status,
            label: action.label,
            input: action.input,
          });
        }
      }
    }
    const detail = sqlStore.toolExecutionDetail(r.id, "ig-sql-1");
    const mergedIn = JSON.parse(detail.input);
    assert.equal(mergedIn.prompt, "Glass prism in warm sunlight");
    assert.equal(mergedIn.size, "1024x1024");
    assert.equal(mergedIn.quality, "high");
    assert.equal(JSON.parse(detail.output).saved_path, "/work/prism.png");
  } finally {
    sqlStore.close();
    rmSync(sqlDir, { recursive: true, force: true });
  }

  // 13) ACP tool_call_update & Claude reattach tool_result recover tool name BEFORE bounding long output
  const longMediaText = JSON.stringify({
    model: "seedream-5.5",
    summary: "生成图片完整说明字段".repeat(260), // > 7,000 bytes, intentionally no MEDIA_OUTPUT_HINT_RE keys
    size: "2048x2048",
  });
  const acpUpdateLine = JSON.stringify({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "acp-media-1",
        status: "completed",
        rawOutput: longMediaText,
      },
    },
  });
  const acpActions = parseStructuredCliLine(acpUpdateLine, {
    resolveToolName: (id) => (id === "acp-media-1" ? "mcp__keyline__keyline_generate_image" : undefined),
  });
  assert.equal(acpActions?.length, 1);
  assert.equal(JSON.parse(acpActions[0].output).size, "2048x2048");
  assert.equal(JSON.parse(acpActions[0].output).summary, JSON.parse(longMediaText).summary);

  const claudeReattachLine = JSON.stringify({
    type: "user",
    message: {
      content: [{ type: "tool_result", tool_use_id: "tu_reattach_1", content: longMediaText }],
    },
  });
  const claudeReattachActions = parseStructuredCliLine(claudeReattachLine, {
    resolveToolName: (id) => (id === "tu_reattach_1" ? "mcp__keyline__keyline_generate_image" : undefined),
  });
  assert.equal(claudeReattachActions?.length, 1);
  assert.equal(JSON.parse(claudeReattachActions[0].output).size, "2048x2048");
  assert.equal(JSON.parse(claudeReattachActions[0].output).summary, JSON.parse(longMediaText).summary);

  // 14) Codex JSONL item.updated marks isUpdate=true and does NOT promote streamed narration into thinking
  const updatedActions = parseStructuredCliLine(JSON.stringify({
    type: "item.updated",
    item: { id: "ig-upd-live", type: "image_generation_call", prompt: "Updated prism" },
  }));
  assert.equal(updatedActions?.[0]?.type, "tool_start");
  assert.equal(updatedActions?.[0]?.isUpdate, true);
  const replayWithNarration = parseCliLogsToTrace([
    {
      seq: 1,
      stream: "stdout",
      createdAt: 1_000,
      line: JSON.stringify({
        type: "item.started",
        item: { id: "ig-nar", type: "image_generation_call", prompt: "Prism", size: "1024x1024" },
      }),
    },
    {
      seq: 2,
      stream: "stdout",
      createdAt: 2_000,
      line: JSON.stringify({
        type: "item.completed",
        item: { id: "msg-1", type: "agent_message", text: "正在继续为您渲染细节。" },
      }),
    },
    {
      seq: 3,
      stream: "stdout",
      createdAt: 3_000,
      line: JSON.stringify({
        type: "item.updated",
        item: { id: "ig-nar", type: "image_generation_call", prompt: "Prism in warm light" },
      }),
    },
    {
      seq: 4,
      stream: "stdout",
      createdAt: 4_000,
      line: JSON.stringify({
        type: "item.completed",
        item: { id: "ig-nar", type: "image_generation_call", status: "completed", saved_path: "/work/prism.png" },
      }),
    },
  ]);
  assert.equal(
    replayWithNarration.steps.some((s) => s.kind === "thinking" && s.detail?.includes("正在继续为您渲染细节")),
    false,
    "item.updated for an already-started tool must not demote streamed assistant text into thinking",
  );

  // 15) Paged MatterXray exposes traceStepTimes for ordinary tools + thinking + media tools,
  //     and both normal & Broker reattach tool_start handlers in engine.ts guard metadata updates
  const pagedDir = mkdtempSync(join(tmpdir(), "keyline-paged-step-times-"));
  const pagedStore = new AgentStore(pagedDir);
  try {
    const matter = pagedStore.createBackgroundTask({
      requestId: "req-paged-times-1",
      title: "分页轨迹时间点测试",
      text: "查文件并画图",
      taskKind: "matter",
      channelId: "channel:general",
    });
    const r = pagedStore.begin(
      { requestId: "run-paged-times-1", channelId: "channel:general" },
      matter.text,
      matter.id,
    );
    pagedStore.event(r.id, "model_request", { ordinal: 1 });
    pagedStore.thinkingEnd(r.id, 1, "先读取目标文件");
    pagedStore.toolStart(r.id, "t-read", "read_file", "读取文件", JSON.stringify({ path: "a.ts" }));
    pagedStore.toolEnd(r.id, "t-read", "read_file", undefined, "ok", { status: "completed" });
    pagedStore.toolStart(r.id, "t-img", "mcp__keyline__keyline_generate_image", "生成图片", JSON.stringify({ prompt: "cat" }));
    pagedStore.toolEnd(r.id, "t-img", "mcp__keyline__keyline_generate_image", undefined, JSON.stringify({ model: "seedream-5.5" }), { status: "completed" });
    pagedStore.finish(r.id, "completed");

    const pagedXray = pagedStore.getMatterXray(matter.id, {});
    const summary = pagedXray.runsByTask?.[matter.id];
    assert.ok(summary);
    assert.equal(summary.tools.length, 0, "Paged xray omits full tools array");
    assert.equal(summary.traceCount, 3, "traceCount includes 1 thinking + 1 ordinary tool + 1 media tool");
    assert.equal(summary.traceStepTimes?.length, 3, "traceStepTimes exposes one timestamp per visible step");
    assert.equal(summary.mediaTools?.length, 1);
  } finally {
    pagedStore.close();
    rmSync(pagedDir, { recursive: true, force: true });
  }

  const engineSrc = readFileSync(new URL("./engine.ts", import.meta.url), "utf8");
  const updateGuardMatches = engineSrc.match(/const isMetadataUpdate = Boolean\(event\.isUpdate \|\| toolNamesById\.has\(event\.id\)\);/g) ?? [];
  assert.ok(updateGuardMatches.length >= 2, "Both live run and Broker reattach tool_start handlers must preserve partial text on metadata updates");

  // 16) P2-1: Still-running tool started before a mid-turn steer stays in tail segment,
  //     matching filterToolsForSegmentWindow without inflating the prior segment's traceCount
  const steerDir = mkdtempSync(join(tmpdir(), "keyline-paged-running-steer-"));
  const steerStore = new AgentStore(steerDir);
  try {
    const matter = steerStore.createBackgroundTask({
      requestId: "req-paged-running-1",
      title: "运行中工具插话分段测试",
      text: "查日志并持续运行",
      taskKind: "matter",
      channelId: "channel:general",
    });
    const r = steerStore.begin(
      { requestId: "run-paged-running-1", channelId: "channel:general" },
      matter.text,
      matter.id,
    );
    // Bare in-flight model_request without detail or tools must NOT inflate traceCount or expose empty thinking rows
    const bareMatter = steerStore.createBackgroundTask({
      requestId: "req-paged-bare-mr",
      title: "首请求尚无详情测试",
      text: "刚发起模型请求",
      taskKind: "matter",
      channelId: "channel:general",
    });
    const bareRun = steerStore.begin(
      { requestId: "run-paged-bare-mr", channelId: "channel:general" },
      bareMatter.text,
      bareMatter.id,
    );
    steerStore.event(bareRun.id, "model_request", { ordinal: 1 });
    const bareXray = steerStore.getMatterXray(bareMatter.id, {});
    assert.equal(bareXray.runsByTask?.[bareMatter.id]?.traceCount, 0, "Bare in-flight model_request must not advertise expandable step count");
    assert.deepEqual(bareXray.runsByTask?.[bareMatter.id]?.traceStepTimes ?? [], []);
    const bareDetail = steerStore.runTrace(bareRun.id, { taskId: bareMatter.id });
    assert.equal(bareDetail.tools.length, 0);
    assert.equal(bareDetail.thinking?.length ?? 0, 0);

    // 1 completed thinking + 1 completed tool before steer + 1 bare in-flight model_request + 1 still-running tool started before steer
    steerStore.event(r.id, "model_request", { ordinal: 1 });
    steerStore.thinkingEnd(r.id, 1, "先读取文件分析");
    steerStore.toolStart(r.id, "t-done-before", "read_file", "读取文件", JSON.stringify({ path: "a.ts" }));
    steerStore.toolEnd(r.id, "t-done-before", "read_file", undefined, "ok", { status: "completed" });
    steerStore.event(r.id, "model_request", { ordinal: 2 });
    steerStore.toolStart(r.id, "t-still-running", "shell", "运行命令", JSON.stringify({ command: "npm test" }));

    const pagedXray = steerStore.getMatterXray(matter.id, {});
    const summary = pagedXray.runsByTask?.[matter.id];
    assert.ok(summary);
    assert.equal(summary.status, "running");
    assert.equal(summary.traceCount, 3, "Total traceCount counts visible thinking + completed/running tools, excluding empty model_request");
    assert.equal(summary.traceStepTimes?.length, 2, "traceStepTimes omits still-running tool timestamp");

    const steerAt = Math.max(...(summary.traceStepTimes ?? [summary.startedAt])) + 50;
    const adjustedSummary = {
      ...summary,
      startedAt: Math.min(summary.startedAt, steerAt - 100),
      updatedAt: steerAt + 500,
    };
    const model = buildMatterThreadModel({
      matter: {
        ...pagedXray.matter,
        task: { ...pagedXray.matter.task, status: "running", updatedAt: steerAt + 500 },
      },
      timeline: [
        {
          id: "steer-mid-1",
          kind: "mail",
          subKind: "boss_instruction",
          at: steerAt,
          title: "中途补充要求",
          body: "把运行中任务的结果也带上",
          metadata: { deliveryMode: "steer" },
        },
      ],
      rootRunSummary: adjustedSummary,
      runsByTask: { [matter.id]: adjustedSummary },
    });
    const priorSeg = model.entries.find((e) => e.kind === "run_segment");
    const tailEntry = model.entries.find((e) => e.kind === "root_interim");
    assert.ok(priorSeg, "Prior segment should exist for completed pre-steer steps");
    assert.ok(tailEntry?.runSegment, "Tail segment should exist for running tool");
    assert.equal(priorSeg.segment.traceCount, 2, "Prior segment paged traceCount must be 2 (1 completed thinking + 1 completed tool)");
    assert.equal(tailEntry.runSegment.traceCount, 1, "Tail segment paged traceCount must be 1 (1 running tool; empty model_request omitted)");

    // Verify exact parity with full-run window filtering
    const fullRun = steerStore.runTrace(r.id, { taskId: matter.id });
    assert.ok(fullRun);
    const priorSteps = filterToolsForSegmentWindow(fullRun.tools, priorSeg.segment.window).length
      + filterThinkingForSegmentWindow(fullRun.thinking ?? [], priorSeg.segment.window, "running").length;
    const tailSteps = filterToolsForSegmentWindow(fullRun.tools, tailEntry.runSegment.window).length
      + filterThinkingForSegmentWindow(fullRun.thinking ?? [], tailEntry.runSegment.window, "running").length;
    assert.equal(priorSteps, 2);
    assert.equal(tailSteps, 1);
  } finally {
    steerStore.close();
    rmSync(steerDir, { recursive: true, force: true });
  }
});

test("extractCacheUsage and parseStructuredCliLine parse nested OpenCode/OpenAI cache fields and totalTokens", () => {
  // OpenCode step_finish nested cache.{read,write} + reasoning
  const opencodeActions = parseStructuredCliLine(JSON.stringify({
    type: "step_finish",
    part: {
      cost: 0.0042,
      tokens: {
        input: 500,
        output: 120,
        reasoning: 40,
        cache: { read: 4500, write: 300 },
        total: 5420,
      },
    },
  }));
  const ocUsage = opencodeActions?.find((a) => a.type === "usage")?.usage;
  assert.deepEqual(ocUsage, {
    inputTokens: 500,
    cachedInputTokens: 4500,
    cacheWriteTokens: 300,
    outputTokens: 120,
    reasoningTokens: 40,
    totalTokens: 5420,
    costUsd: 0.0042,
  });

  // OpenAI-compatible prompt_tokens_details.cached_tokens
  assert.deepEqual(
    extractCacheUsage({ prompt_tokens: 1000, prompt_tokens_details: { cached_tokens: 750 } }),
    { cachedInputTokens: 750 },
  );

  // mergeUsage preserves totalTokens on metadata-only merge and clears stale totalTokens when counters change without totalTokens
  assert.deepEqual(
    mergeUsage({ inputTokens: 100, outputTokens: 20, totalTokens: 120 }, { model: "gpt-6" }),
    { model: "gpt-6", inputTokens: 100, outputTokens: 20, totalTokens: 120 },
  );
  assert.deepEqual(
    mergeUsage({ inputTokens: 100, outputTokens: 20, totalTokens: 120 }, { inputTokens: 200, outputTokens: 30 }),
    { inputTokens: 200, outputTokens: 30 },
  );
  assert.deepEqual(
    accumulateUsage({ inputTokens: 10, outputTokens: 5, totalTokens: 15 }, { inputTokens: 20, outputTokens: 8, totalTokens: 28 }),
    { inputTokens: 30, outputTokens: 13, totalTokens: 43 },
  );
  assert.deepEqual(
    accumulateUsage({ inputTokens: 10, outputTokens: 5, totalTokens: 15 }, { inputTokens: 20, outputTokens: 8 }),
    { inputTokens: 30, outputTokens: 13 },
  );
});

test("resolveUsageBreakdown accurately classifies separate vs included cache across presets, slots, and totalTokens", () => {
  // Multi-slot AGY ID without totalTokens (warmup cached <= input)
  const agySlot = resolveUsageBreakdown(
    { inputTokens: 195_454, cachedInputTokens: 190_817, cacheWriteTokens: 0, outputTokens: 2_895 },
    "rt:agy:slot1234",
  );
  assert.equal(agySlot.cacheAccounting, "separate");
  assert.equal(agySlot.totalInputTokens, 386_271);
  assert.equal(agySlot.uncachedInputTokens, 195_454);
  assert.equal(agySlot.cacheHitPercent, 49);
  assert.equal(agySlot.effectiveTotalTokens, 389_166);

  // Unknown ACP engine auto-resolved via totalTokens identity (both separate and included)
  const acpSeparate = resolveUsageBreakdown(
    { inputTokens: 400, cachedInputTokens: 300, cacheWriteTokens: 50, outputTokens: 100, totalTokens: 850 },
    "rt:my-acp",
  );
  assert.equal(acpSeparate.cacheAccounting, "separate");
  assert.equal(acpSeparate.totalInputTokens, 750);
  assert.equal(acpSeparate.uncachedInputTokens, 400);
  assert.equal(acpSeparate.cacheHitPercent, 40);
  assert.equal(acpSeparate.effectiveTotalTokens, 850);

  const acpIncluded = resolveUsageBreakdown(
    { inputTokens: 400, cachedInputTokens: 300, cacheWriteTokens: 0, outputTokens: 100, totalTokens: 500 },
    "rt:my-acp",
  );
  assert.equal(acpIncluded.cacheAccounting, "included");
  assert.equal(acpIncluded.totalInputTokens, 400);
  assert.equal(acpIncluded.uncachedInputTokens, 100);
  assert.equal(acpIncluded.cacheHitPercent, 75);
  assert.equal(acpIncluded.effectiveTotalTokens, 500);

  // Unknown ACP engine with cached + cacheWrite > input structurally proves separate even without totalTokens
  const acpStructural = resolveUsageBreakdown(
    { inputTokens: 100, cachedInputTokens: 80, cacheWriteTokens: 40, outputTokens: 20 },
    "rt:my-acp",
  );
  assert.equal(acpStructural.cacheAccounting, "separate");
  assert.equal(acpStructural.totalInputTokens, 220);
  assert.equal(acpStructural.cacheHitPercent, 36);
  assert.equal(acpStructural.effectiveTotalTokens, 240);
});

test("parseStructuredCliLine returns null for non-protocol JSON with arbitrary type while keeping silent protocol frames", () => {
  // Inline A2UI Card / Callout / keyline-card / JSON schema payloads must NOT be swallowed as CLI frames
  assert.equal(
    parseStructuredCliLine(JSON.stringify({
      type: "Card",
      title: "补充任务目标",
      actions: [{ label: "就在本任务继续", variant: "glass", prompt: "我补充一下这个任务的具体需求：" }],
    })),
    null,
  );
  assert.equal(
    parseStructuredCliLine(JSON.stringify({
      type: "Callout",
      title: "注意",
      text: "这不是协议事件",
    })),
    null,
  );
  assert.equal(
    parseStructuredCliLine(JSON.stringify({
      type: "proactive",
      kind: "shortcut",
      title: "日报",
    })),
    null,
  );
  assert.equal(
    parseStructuredCliLine(JSON.stringify({
      type: "object",
      properties: { id: { type: "string" } },
    })),
    null,
  );

  // Known silent CLI protocol frames and JSON-RPC / session frames are still recognized
  assert.deepEqual(parseStructuredCliLine(JSON.stringify({ type: "ping" })), []);
  assert.deepEqual(parseStructuredCliLine(JSON.stringify({ type: "content_block_stop", index: 0 })), []);
  assert.deepEqual(parseStructuredCliLine(JSON.stringify({ type: "message_stop" })), []);
  assert.deepEqual(parseStructuredCliLine(JSON.stringify({ type: "heartbeat" })), []);
  assert.deepEqual(parseStructuredCliLine(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} })), []);
  assert.deepEqual(
    parseStructuredCliLine(JSON.stringify({ type: "custom_meta", session_id: "sess-42" })),
    [{ type: "session", sessionId: "sess-42", model: undefined }],
  );
});
