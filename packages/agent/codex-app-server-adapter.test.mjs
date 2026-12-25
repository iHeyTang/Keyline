import test from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CODEX_EXECUTION_EFFICIENCY_GUIDANCE,
  buildCodexAppServerSpawnArgs,
  buildCodexMcpElicitationResponse,
  clearCodexThreadUsageBaselineCache,
  composeCodexDeveloperInstructions,
  computeCodexTurnUsageDelta,
  extractCodexItemToolInfo,
  mapSafetyModeToCodexAppServerPolicy,
  parseCodexMcpElicitationParams,
  runCodexViaAppServer,
} from "./codex-app-server-adapter.ts";
import { createTemporaryDirectory } from "./test-temp-directory.mjs";
import { trackChildProcesses } from "./test-child-processes.mjs";
import { SPLIT_NATIVE_QA_REMOVAL_GUIDANCE } from "./runtime-permissions.ts";
import { CliProcessAdapter } from "./runtime-adapter.ts";

test("Codex preserves command failures and recognizes standalone searches with no matches", () => {
  const search = { type: "search", query: "term|other" };
  const command = (overrides = {}) => extractCodexItemToolInfo({
    id: "cmd", type: "commandExecution", command: "/bin/zsh -lc \"rg -n 'term|other' src\"",
    commandActions: [search], status: "failed", exitCode: 1, aggregatedOutput: null, ...overrides,
  });
  assert.equal(command().status, "completed");
  assert.equal(command().error, undefined);
  assert.match(command().output, /未找到匹配项.*退出码 1/);
  assert.equal(command({ command: "grep -i term file" }).status, "completed");
  for (const overrides of [
    { commandActions: [] }, { commandActions: [search, search] }, { commandActions: [{ type: "unknown" }] },
    { command: "npm test" }, { command: "rg term | other" }, { command: "rg term && npm test" },
    { command: "rg term\nfalse" }, { command: "rg term 2>/dev/null" }, { status: "declined" },
    { aggregatedOutput: "unexpected output" }, { exitCode: 2 }, { exitCode: -1 },
  ]) assert.equal(command(overrides).status, "failed", JSON.stringify(overrides));
  const error = command({ exitCode: 2, aggregatedOutput: "rg: missing file" });
  assert.equal(error.output, "rg: missing file");
  assert.equal(error.error, "退出码 2");
  assert.equal(command({ status: "declined", aggregatedOutput: "declined" }).error, "命令审批被拒绝");
  assert.equal(command({ status: "completed", exitCode: 0 }).error, undefined);
});

test("Codex honors a reported MCP tool error even when the transport completed", () => {
  const item = { type: "mcpToolCall", id: "mcp", status: "completed", server: "demo", tool: "read" };
  assert.equal(extractCodexItemToolInfo({ ...item, result: { isError: true } }).status, "failed");
  assert.equal(extractCodexItemToolInfo({ ...item, result: { isError: false } }).status, "completed");
});

function makeBaseOptions(dir, executable, overrides = {}) {
  const controller = new AbortController();
  return {
    controller,
    options: {
      executable,
      cfg: {
        command: executable,
        args: [],
        promptMode: "stdin",
        mcpInjectMode: "none",
      },
      request: {
        runId: "run-codex-subagent-test",
        prompt: "排查移动端下载问题",
        cwd: dir,
        timeoutMs: 15_000,
        signal: controller.signal,
        ...overrides.request,
      },
      turnPrompt: "排查移动端下载问题",
      fullPrompt: "排查移动端下载问题",
      extraMcpServers: [],
      extraWritableDirs: [],
      env: process.env,
      safetyMode: "workspace_write",
      signalProcessTree: (child, sig) => {
        try { child.kill(sig); } catch { /* ignore */ }
      },
      killGracefully: (child) => {
        try { child.kill("SIGTERM"); } catch { /* ignore */ }
      },
      appendCodexMcpServerFlags: () => {},
      formatCliFailureMessage: (raw) => String(raw ?? "failed"),
      ...overrides.options,
    },
  };
}

test("Codex App Server isolates sub-agent turns, text, tools, errors, usage, and preserves root steer & sub-agent approvals", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-codex-subagent-iso-");
  trackChildProcesses(t, dir, onCleanup);

  const mockCodex = join(dir, "mock-codex-subagents.mjs");
  writeFileSync(mockCodex, `#!/usr/bin/env node
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

const rootThreadId = "thr-root-1";
const rootTurnId = "turn-root-1";
const subHarmonyThreadId = "thr-sub-harmony";
const subHarmonyTurnId = "turn-sub-harmony";
const subCheckThreadId = "thr-sub-crosscheck";
const subCheckTurnId = "turn-sub-crosscheck";

let steerChecked = null;
let subApprovalDecision = null;

function finishRootIfReady() {
  if (!steerChecked || !subApprovalDecision) return;

  // Root finishes waiting on sub-agents
  send({
    jsonrpc: "2.0",
    method: "item/completed",
    params: {
      threadId: rootThreadId,
      turnId: rootTurnId,
      item: { type: "collabAgentToolCall", id: "collab-wait-1", tool: "wait", status: "completed" },
    },
  });

  // Root starts streaming final_answer; while mid-stream, a late subAgentActivity(completed) arrives on root thread
  send({
    jsonrpc: "2.0",
    method: "item/started",
    params: {
      threadId: rootThreadId,
      turnId: rootTurnId,
      item: { type: "agentMessage", id: "msg-root-final", text: "", phase: "final_answer" },
    },
  });
  const part1 = "主代理完整结论：已定位 SKILL.md 的 charset=utf-8 缺陷并完成全端验证。";
  const part2 = JSON.stringify({ steerChecked, subApprovalDecision });
  send({
    jsonrpc: "2.0",
    method: "item/agentMessage/delta",
    params: { threadId: rootThreadId, turnId: rootTurnId, itemId: "msg-root-final", delta: part1 },
  });
  // Late sub-agent completion notification on root thread must NOT chop root final_answer
  send({
    jsonrpc: "2.0",
    method: "item/started",
    params: {
      threadId: rootThreadId,
      turnId: rootTurnId,
      item: {
        type: "subAgentActivity",
        id: "sub-done-harmony",
        kind: "completed",
        agentThreadId: subHarmonyThreadId,
        agentPath: "/root/harmony_result",
      },
    },
  });
  send({
    jsonrpc: "2.0",
    method: "item/agentMessage/delta",
    params: { threadId: rootThreadId, turnId: rootTurnId, itemId: "msg-root-final", delta: part2 },
  });
  send({
    jsonrpc: "2.0",
    method: "item/completed",
    params: {
      threadId: rootThreadId,
      turnId: rootTurnId,
      item: { type: "agentMessage", id: "msg-root-final", text: part1 + part2, phase: "final_answer" },
    },
  });
  send({
    jsonrpc: "2.0",
    method: "turn/completed",
    params: {
      threadId: rootThreadId,
      turn: { id: rootTurnId, rootTurnId, status: "completed", items: [], error: null },
    },
  });
}

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "codex/test" } });
    return;
  }
  if (msg.method === "thread/start") {
    send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: rootThreadId }, model: "gpt-6.2-astra" } });
    return;
  }
  if (msg.method === "turn/start") {
    send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: rootTurnId, rootTurnId, status: "inProgress", items: [] } } });
    send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: rootThreadId, turn: { id: rootTurnId, rootTurnId, status: "inProgress", items: [] } } });

    // Root commentary before spawning sub-agents
    send({
      jsonrpc: "2.0",
      method: "item/started",
      params: { threadId: rootThreadId, turnId: rootTurnId, item: { type: "agentMessage", id: "msg-root-commentary", text: "", phase: "commentary" } },
    });
    send({
      jsonrpc: "2.0",
      method: "item/agentMessage/delta",
      params: { threadId: rootThreadId, turnId: rootTurnId, itemId: "msg-root-commentary", delta: "我会并发派发鸿蒙核验与四仓交叉检查。" },
    });
    send({
      jsonrpc: "2.0",
      method: "item/completed",
      params: { threadId: rootThreadId, turnId: rootTurnId, item: { type: "agentMessage", id: "msg-root-commentary", text: "我会并发派发鸿蒙核验与四仓交叉检查。", phase: "commentary" } },
    });

    // Root spawns sub-agents and waits
    send({
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        threadId: rootThreadId,
        turnId: rootTurnId,
        item: { type: "subAgentActivity", id: "sub-start-1", kind: "started", agentThreadId: subHarmonyThreadId, agentPath: "/root/harmony_result" },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        threadId: rootThreadId,
        turnId: rootTurnId,
        item: { type: "collabAgentToolCall", id: "collab-wait-1", tool: "wait", status: "inProgress" },
      },
    });

    // Root reports cumulative token usage (55.2M)
    send({
      jsonrpc: "2.0",
      method: "thread/tokenUsage/updated",
      params: {
        threadId: rootThreadId,
        turnId: rootTurnId,
        tokenUsage: { total: { inputTokens: 55_209_051, outputTokens: 67_646, cachedInputTokens: 0, cacheWriteInputTokens: 0, totalTokens: 55_276_697 } },
      },
    });

    // Both sub-agents emit turn/started (must NOT overwrite activeTurnId!)
    send({
      jsonrpc: "2.0",
      method: "turn/started",
      params: { threadId: subHarmonyThreadId, turn: { id: subHarmonyTurnId, rootTurnId, status: "inProgress", items: [] } },
    });
    send({
      jsonrpc: "2.0",
      method: "turn/started",
      params: { threadId: subCheckThreadId, turn: { id: subCheckTurnId, rootTurnId, status: "inProgress", items: [] } },
    });

    // Exact reproduction of the split-sentence bug:
    // crosscheck streams delta part 1, harmony fires commandExecution mid-sentence, crosscheck streams tail + completes!
    send({
      jsonrpc: "2.0",
      method: "item/started",
      params: { threadId: subCheckThreadId, turnId: subCheckTurnId, item: { type: "agentMessage", id: "msg-sub-check", text: "", phase: "final_answer" } },
    });
    send({
      jsonrpc: "2.0",
      method: "item/agentMessage/delta",
      params: { threadId: subCheckThreadId, turnId: subCheckTurnId, itemId: "msg-sub-check", delta: "四仓的工厂入口一致。纯字节文件另" },
    });
    send({
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        threadId: subHarmonyThreadId,
        turnId: subHarmonyTurnId,
        item: { type: "commandExecution", id: "exec-sub-harmony-1", command: "hdc shell uitest dumpLayout", status: "inProgress" },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "item/agentMessage/delta",
      params: { threadId: subCheckThreadId, turnId: subCheckTurnId, itemId: "msg-sub-check", delta: "受 2,000,000 字节上限约束。" },
    });
    send({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        threadId: subCheckThreadId,
        turnId: subCheckTurnId,
        item: { type: "agentMessage", id: "msg-sub-check", text: "四仓的工厂入口一致。纯字节文件另受 2,000,000 字节上限约束。", phase: "final_answer" },
      },
    });
    // Sub-agent reports smaller token usage (2.3M) + error + completes its turn
    send({
      jsonrpc: "2.0",
      method: "thread/tokenUsage/updated",
      params: {
        threadId: subCheckThreadId,
        turnId: subCheckTurnId,
        tokenUsage: { total: { inputTokens: 2_299_108, outputTokens: 1_337, cachedInputTokens: 0, cacheWriteInputTokens: 0, totalTokens: 2_300_445 } },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "error",
      params: { threadId: subCheckThreadId, turnId: subCheckTurnId, error: { message: "sub-agent non-fatal warning" }, willRetry: false },
    });
    send({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: {
        threadId: subCheckThreadId,
        turn: { id: subCheckTurnId, rootTurnId, status: "completed", items: [], error: null },
      },
    });

    // Sub-agent harmony requests interactive approval (must still be answered!)
    send({
      jsonrpc: "2.0",
      id: "req-sub-approval-1",
      method: "item/commandExecution/requestApproval",
      params: { threadId: subHarmonyThreadId, turnId: subHarmonyTurnId, command: "hdc file recv /data/local/tmp/out.json /tmp/out.json", cwd: process.cwd() },
    });
    return;
  }
  if (msg.id === "req-sub-approval-1") {
    subApprovalDecision = msg.result?.decision ?? "missing";
    send({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        threadId: subHarmonyThreadId,
        turnId: subHarmonyTurnId,
        item: { type: "commandExecution", id: "exec-sub-harmony-1", command: "hdc shell uitest dumpLayout", status: "completed", exitCode: 0 },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: {
        threadId: subHarmonyThreadId,
        turn: { id: subHarmonyTurnId, rootTurnId, status: "completed", items: [], error: null },
      },
    });
    finishRootIfReady();
    return;
  }
  if (msg.method === "turn/steer") {
    steerChecked = {
      threadId: msg.params?.threadId,
      expectedTurnId: msg.params?.expectedTurnId,
    };
    if (msg.params?.threadId !== rootThreadId || msg.params?.expectedTurnId !== rootTurnId) {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "wrong turnId for steer" } });
      return;
    }
    send({ jsonrpc: "2.0", id: msg.id, result: { turnId: rootTurnId } });
    finishRootIfReady();
  }
});
`, { mode: 0o755 });

  let steerHandler = null;
  let steerDispatched = false;
  const events = [];

  const { options } = makeBaseOptions(dir, mockCodex, {
    request: {
      onSteerReady: (handler) => {
        steerHandler = handler;
      },
      onPermissionRequest: async () => {
        // Trigger a steer AFTER sub-agents have already emitted turn/started & crosscheck completed!
        if (!steerDispatched && steerHandler) {
          steerDispatched = true;
          const ok = await steerHandler({ text: "顺便补充验证日志" });
          assert.equal(ok, true, "turn/steer must stay bound to root turnId even after sub-agent turns start/complete");
        }
        return { status: "approved", choice: "approve_once" };
      },
    },
  });

  await runCodexViaAppServer(options, (event) => {
    events.push(event);
  });

  const completed = events.find((e) => e.type === "completed");
  const failed = events.find((e) => e.type === "failed");
  assert.equal(failed, undefined, `unexpected failure: ${failed?.error}`);
  assert.ok(completed, "expected root run to complete");

  // 1. Final answer must be the root thread's full final_answer, never the sub-agent's truncated fragment
  assert.ok(
    completed.finalText.startsWith("主代理完整结论：已定位 SKILL.md 的 charset=utf-8 缺陷并完成全端验证。"),
    `unexpected finalText: ${completed.finalText}`,
  );
  assert.ok(!completed.finalText.includes("2,000,000"), "sub-agent message must not leak into finalText");
  assert.ok(!completed.finalText.includes("我会并发派发"), "pre-tool root commentary must not leak into finalText");

  const payloadJson = JSON.parse(completed.finalText.slice(completed.finalText.indexOf("{")));
  assert.deepEqual(payloadJson, {
    steerChecked: { threadId: "thr-root-1", expectedTurnId: "turn-root-1" },
    subApprovalDecision: "accept",
  });

  // 2. Sub-agent text/tools must not appear in text_delta or tool_start/tool_end
  const streamedText = events.filter((e) => e.type === "text_delta").map((e) => e.text).join("");
  assert.ok(!streamedText.includes("2,000,000"), "sub-agent deltas must not leak into text_delta");
  assert.ok(!streamedText.includes("四仓的工厂入口"), "sub-agent deltas must not leak into text_delta");

  const toolStarts = events.filter((e) => e.type === "tool_start");
  assert.equal(toolStarts.some((e) => e.id === "exec-sub-harmony-1"), false, "sub-agent commandExecution must not leak into root tool_start");
  assert.equal(toolStarts.some((e) => e.id === "collab-wait-1"), true, "root collabAgentToolCall should surface as root tool_start");

  // 3. Root usage must not be overwritten by sub-agent's 2.3M token usage
  const usageEvents = events.filter((e) => e.type === "usage" && typeof e.usage?.inputTokens === "number");
  assert.equal(usageEvents.length, 1);
  assert.equal(usageEvents[0].usage.inputTokens, 55_209_051);

  // 4. Root commentary was promoted cleanly to thinking
  const thinkingTexts = events.filter((e) => e.type === "thinking").map((e) => e.detail);
  assert.ok(thinkingTexts.some((txt) => txt.includes("我会并发派发鸿蒙核验与四仓交叉检查")));
  assert.equal(thinkingTexts.some((txt) => txt.includes("四仓的工厂入口")), false);
});

test("Codex App Server promotes prior root agentMessage when a new agentMessage starts and falls back to turn.items", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-codex-msg-boundary-");
  trackChildProcesses(t, dir, onCleanup);

  const mockCodex = join(dir, "mock-codex-msgs.mjs");
  writeFileSync(mockCodex, `#!/usr/bin/env node
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "codex/test" } });
  } else if (msg.method === "thread/start") {
    send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "thr-msg-1" } } });
  } else if (msg.method === "turn/start") {
    const mode = msg.params?.input?.[0]?.text || "";
    send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "turn-msg-1", status: "inProgress", items: [] } } });
    if (mode.includes("TURN_ITEMS_ONLY")) {
      send({
        jsonrpc: "2.0",
        method: "turn/completed",
        params: {
          threadId: "thr-msg-1",
          turn: {
            id: "turn-msg-1",
            status: "completed",
            items: [{ type: "agentMessage", id: "m-summary", text: "来自 turn.items 的兜底回复", phase: "final_answer" }],
            error: null,
          },
        },
      });
      return;
    }
    // Two consecutive root agentMessages with no tool call in between
    send({
      jsonrpc: "2.0",
      method: "item/started",
      params: { threadId: "thr-msg-1", turnId: "turn-msg-1", item: { type: "agentMessage", id: "m-1", text: "", phase: "commentary" } },
    });
    send({
      jsonrpc: "2.0",
      method: "item/agentMessage/delta",
      params: { threadId: "thr-msg-1", turnId: "turn-msg-1", itemId: "m-1", delta: "先做一次快速核对。" },
    });
    send({
      jsonrpc: "2.0",
      method: "item/completed",
      params: { threadId: "thr-msg-1", turnId: "turn-msg-1", item: { type: "agentMessage", id: "m-1", text: "先做一次快速核对。", phase: "commentary" } },
    });
    send({
      jsonrpc: "2.0",
      method: "item/started",
      params: { threadId: "thr-msg-1", turnId: "turn-msg-1", item: { type: "agentMessage", id: "m-2", text: "", phase: "final_answer" } },
    });
    // Simulate a missed delta so item/completed holds authoritative text
    send({
      jsonrpc: "2.0",
      method: "item/agentMessage/delta",
      params: { threadId: "thr-msg-1", turnId: "turn-msg-1", itemId: "m-2", delta: "最终结论：" },
    });
    send({
      jsonrpc: "2.0",
      method: "item/completed",
      params: { threadId: "thr-msg-1", turnId: "turn-msg-1", item: { type: "agentMessage", id: "m-2", text: "最终结论：全部核验通过。", phase: "final_answer" } },
    });
    send({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId: "thr-msg-1", turn: { id: "turn-msg-1", status: "completed", items: [], error: null } },
    });
  }
});
`, { mode: 0o755 });

  // Case 1: consecutive root messages + authoritative item/completed text
  const events1 = [];
  const { options: opts1 } = makeBaseOptions(dir, mockCodex);
  await runCodexViaAppServer(opts1, (e) => events1.push(e));
  const comp1 = events1.find((e) => e.type === "completed");
  assert.equal(comp1?.finalText, "最终结论：全部核验通过。");
  assert.ok(events1.some((e) => e.type === "thinking" && e.detail.includes("先做一次快速核对")));

  // Case 2: turn.items fallback when no deltas or item/completed were emitted
  const events2 = [];
  const { options: opts2 } = makeBaseOptions(dir, mockCodex, {
    options: { turnPrompt: "TURN_ITEMS_ONLY", fullPrompt: "TURN_ITEMS_ONLY" },
  });
  await runCodexViaAppServer(opts2, (e) => events2.push(e));
  const comp2 = events2.find((e) => e.type === "completed");
  assert.equal(comp2?.finalText, "来自 turn.items 的兜底回复");
});

test("Codex Auto Review declines mixed local Xcode verification and unsafe recursive removal without a card", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-codex-split-qa-");
  trackChildProcesses(t, dir, onCleanup);
  const mock = join(dir, "mock-codex-split-qa.mjs");
  writeFileSync(mock, `#!/usr/bin/env node
import readline from "node:readline";
const lineReader = readline.createInterface({ input: process.stdin });
const send = value => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...value }) + "\\n");
const command = "xcodebuild -scheme Demo test; rm -rf src";
const safeCommand = "xcodebuild -scheme Demo test; rm -f DemoTests/TempSnapshot.swift";
const results = {};
lineReader.on("line", line => {
  const message = JSON.parse(line);
  if (message.method === "initialize") send({ id: message.id, result: { userAgent: "codex/test" } });
  else if (message.method === "thread/start") send({ id: message.id, result: { thread: { id: "thread-qa" } } });
  else if (message.method === "turn/start") {
    send({ id: message.id, result: { turn: { id: "turn-qa", status: "inProgress", items: [] } } });
    send({ id: "mixed", method: "item/commandExecution/requestApproval", params: {
      threadId: "thread-qa", turnId: "turn-qa", itemId: "command-id", command,
    } });
  } else if (message.id === "mixed") {
    results.mixed = message.result.decision;
    send({ id: "legacy", method: "execCommandApproval", params: { command: ["/bin/zsh", "-lc", command] } });
  } else if (message.id === "legacy") {
    results.legacy = message.result.decision;
    send({ id: "safe-single", method: "item/commandExecution/requestApproval", params: {
      threadId: "thread-qa", turnId: "turn-qa", itemId: "command-safe", command: safeCommand,
    } });
  } else if (message.id === "safe-single") {
    results.safeSingle = message.result.decision;
    send({ method: "turn/completed", params: {
      threadId: "thread-qa", turn: { id: "turn-qa", status: "completed", error: null,
        items: [{ type: "agentMessage", id: "answer", text: JSON.stringify(results), phase: "final_answer" }] },
    } });
  }
});
`, { mode: 0o755 });
  let approvals = 0;
  const { options } = makeBaseOptions(dir, mock, {
    options: { safetyMode: "auto_approve" },
    request: { onPermissionRequest: async () => { approvals++; return "approved"; } },
  });
  const events = [];
  await runCodexViaAppServer(options, event => events.push(event));
  // Unsafe mixed QA + `rm -rf src` is split-declined without a card; safe single-file workspace `rm -f` passes to the gate cleanly.
  assert.equal(approvals, 1);
  assert.deepEqual(JSON.parse(events.find(event => event.type === "completed").finalText), {
    mixed: "decline",
    legacy: { denied: { rejection: SPLIT_NATIVE_QA_REMOVAL_GUIDANCE } },
    safeSingle: "accept",
  });
});

test("parseCodexMcpElicitationParams and buildCodexMcpElicitationResponse handle persist modes, form content, and URL mode", () => {
  const cua = parseCodexMcpElicitationParams({
    serverName: "cua_repl",
    mode: "form",
    message: 'Allow Computer Use to use "iPhone Mirroring"?',
    requestedSchema: { type: "object", properties: {} },
    _meta: { persist: ["session", "always"] },
  });
  assert.equal(cua.canPersistApproval, true);
  assert.equal(cua.isFormMode, true);
  assert.deepEqual(cua.advertisedPersist, { session: true, always: true });
  assert.deepEqual(
    buildCodexMcpElicitationResponse(cua, { status: "approved", chosenOptionId: "accept" }),
    { action: "accept", content: {}, _meta: null },
  );
  assert.deepEqual(
    buildCodexMcpElicitationResponse(cua, { status: "approved", chosenOptionId: "accept_session" }),
    { action: "accept", content: {}, _meta: { persist: "session" } },
  );
  assert.deepEqual(
    buildCodexMcpElicitationResponse(cua, { status: "approved", chosenOptionId: "accept_always" }),
    { action: "accept", content: {}, _meta: { persist: "always" } },
  );
  assert.deepEqual(
    buildCodexMcpElicitationResponse(cua, { status: "rejected", chosenOptionId: "decline" }),
    { action: "decline", content: null, _meta: null },
  );
  assert.deepEqual(
    buildCodexMcpElicitationResponse(cua, { status: "rejected", chosenOptionId: "cancel" }),
    { action: "decline", content: null, _meta: null },
  );

  // URL mode cannot be blindly auto-persisted
  const urlReq = parseCodexMcpElicitationParams({
    serverName: "figma",
    mode: "url",
    message: "Sign in to Figma",
    url: "https://figma.com/oauth",
    elicitationId: "el-1",
  });
  assert.equal(urlReq.isUrlMode, true);
  assert.equal(urlReq.canPersistApproval, false);
  assert.equal(urlReq.url, "https://figma.com/oauth");
  assert.deepEqual(
    buildCodexMcpElicitationResponse(urlReq, { status: "approved", chosenOptionId: "accept_always" }),
    { action: "accept", content: null, _meta: null },
  );

  // Non-empty form schema populates declared defaults and disables auto-persistence
  const formReq = parseCodexMcpElicitationParams({
    serverName: "custom_mcp",
    mode: "form",
    message: "Fill target",
    requestedSchema: {
      type: "object",
      properties: { env: { type: "string", default: "staging" } },
    },
  });
  assert.equal(formReq.hasFormFields, true);
  assert.equal(formReq.canPersistApproval, false);
  assert.deepEqual(
    buildCodexMcpElicitationResponse(formReq, { status: "approved", chosenOptionId: "accept" }),
    { action: "accept", content: { env: "staging" }, _meta: null },
  );

  // mcp_tool_call keys exact grant on (server, tool_name) across varying message text
  const tool1 = parseCodexMcpElicitationParams({
    serverName: "github",
    mode: "form",
    message: "Allow github.create_comment on #1?",
    requestedSchema: { type: "object", properties: {} },
    _meta: { codex_approval_kind: "mcp_tool_call", tool_name: "create_comment", persist: "always" },
  });
  const tool2 = parseCodexMcpElicitationParams({
    serverName: "github",
    mode: "form",
    message: "Allow github.create_comment on #2?",
    requestedSchema: { type: "object", properties: {} },
    _meta: { codex_approval_kind: "mcp_tool_call", tool_name: "create_comment", persist: "always" },
  });
  assert.equal(tool1.exactKey, tool2.exactKey);
  assert.equal(tool1.exactKey, "tool:github::create_comment");
});

test("Codex App Server caches in-turn MCP elicitation session grants and auto-approves simple confirmations in full_auto", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-codex-mcp-elicit-");
  trackChildProcesses(t, dir, onCleanup);

  const mockCodex = join(dir, "mock-codex-elicit.mjs");
  writeFileSync(mockCodex, `#!/usr/bin/env node
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

const responses = {};

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "codex/test" } });
  } else if (msg.method === "thread/start") {
    send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "thr-elicit-1" } } });
  } else if (msg.method === "turn/start") {
    send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "turn-elicit-1", status: "inProgress", items: [] } } });
    send({
      jsonrpc: "2.0",
      id: "elicit-1",
      method: "mcpServer/elicitation/request",
      params: {
        threadId: "thr-elicit-1",
        turnId: "turn-elicit-1",
        serverName: "cua_repl",
        mode: "form",
        message: 'Allow Computer Use to use "iPhone Mirroring"?',
        requestedSchema: { type: "object", properties: {} },
        _meta: { persist: ["session", "always"] },
      },
    });
  } else if (msg.id === "elicit-1") {
    responses.first = msg.result;
    send({
      jsonrpc: "2.0",
      id: "elicit-2",
      method: "mcpServer/elicitation/request",
      params: {
        threadId: "thr-elicit-1",
        turnId: "turn-elicit-1",
        serverName: "cua_repl",
        mode: "form",
        message: 'Allow Computer Use to use "Simulator"?',
        requestedSchema: { type: "object", properties: {} },
        _meta: { persist: ["session", "always"] },
      },
    });
  } else if (msg.id === "elicit-2") {
    responses.second = msg.result;
    send({
      jsonrpc: "2.0",
      method: "item/agentMessage/delta",
      params: { threadId: "thr-elicit-1", turnId: "turn-elicit-1", itemId: "m-1", delta: JSON.stringify(responses) },
    });
    send({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId: "thr-elicit-1", turn: { id: "turn-elicit-1", status: "completed", items: [], error: null } },
    });
  }
});
`, { mode: 0o755 });

  // 1. workspace_write: first request prompts with accept_session & accept_always; second is cached in-turn
  const prompted = [];
  const events1 = [];
  const { options: opts1 } = makeBaseOptions(dir, mockCodex, {
    request: {
      onPermissionRequest: async (perm) => {
        prompted.push(perm);
        return { status: "approved", chosenOptionId: "accept_session" };
      },
    },
  });
  await runCodexViaAppServer(opts1, (e) => events1.push(e));
  assert.equal(prompted.length, 1, "second cua_repl elicitation in same turn must be auto-approved without re-prompting");
  assert.deepEqual(
    prompted[0].options.map((o) => o.id),
    ["accept", "accept_session", "accept_always", "decline"],
  );
  const res1 = JSON.parse(events1.find((e) => e.type === "completed").finalText);
  assert.deepEqual(res1.first, { action: "accept", content: {}, _meta: { persist: "session" } });
  assert.deepEqual(res1.second, { action: "accept", content: {}, _meta: { persist: "session" } });

  // 2. full_auto: zero popups for simple confirmation elicitations
  let fullAutoPrompts = 0;
  const events2 = [];
  const { options: opts2 } = makeBaseOptions(dir, mockCodex, {
    options: { safetyMode: "full_auto" },
    request: {
      onPermissionRequest: async () => {
        fullAutoPrompts += 1;
        return { status: "approved", chosenOptionId: "accept" };
      },
    },
  });
  await runCodexViaAppServer(opts2, (e) => events2.push(e));
  assert.equal(fullAutoPrompts, 0, "full_auto must auto-approve empty-form MCP confirmation elicitations");
  const res2 = JSON.parse(events2.find((e) => e.type === "completed").finalText);
  assert.deepEqual(res2.first, { action: "accept", content: {}, _meta: { persist: "session" } });
  assert.deepEqual(res2.second, { action: "accept", content: {}, _meta: { persist: "session" } });
});

test("computeCodexTurnUsageDelta reports per-turn deltas on resumed threads and preserves cachedInputTokens/reasoningTokens", () => {
  clearCodexThreadUsageBaselineCache();

  // 1. Fresh thread reports full cumulative usage with proper RunUsage keys
  const freshState = { resumedExistingThread: false };
  const freshUsage = computeCodexTurnUsageDelta(
    {
      total: {
        inputTokens: 35_000,
        cachedInputTokens: 15_232,
        cacheWriteInputTokens: 0,
        outputTokens: 600,
        reasoningOutputTokens: 180,
        totalTokens: 35_600,
      },
      last: {
        inputTokens: 35_000,
        cachedInputTokens: 15_232,
        outputTokens: 600,
        reasoningOutputTokens: 180,
      },
    },
    freshState,
    { threadId: "thr-usage-1" },
  );
  assert.deepEqual(freshUsage, {
    inputTokens: 35_000,
    cachedInputTokens: 15_232,
    cacheWriteTokens: 0,
    outputTokens: 600,
    reasoningTokens: 180,
  });

  // 2. Resumed thread after Keyline restart (empty baseline cache): derives baseline from total - last
  clearCodexThreadUsageBaselineCache();
  const resumedState = { resumedExistingThread: true };
  const step1 = computeCodexTurnUsageDelta(
    {
      total: {
        inputTokens: 386_493_013,
        cachedInputTokens: 380_290_000,
        outputTokens: 406_200,
        reasoningOutputTokens: 118_060,
      },
      last: {
        inputTokens: 300_000,
        cachedInputTokens: 290_000,
        outputTokens: 203,
        reasoningOutputTokens: 60,
      },
    },
    resumedState,
    { threadId: "thr-usage-resumed" },
  );
  assert.deepEqual(step1, {
    inputTokens: 300_000,
    cachedInputTokens: 290_000,
    outputTokens: 203,
    reasoningTokens: 60,
  });

  // Subsequent model call in same resumed turn accumulates delta cleanly (never emits 387M)
  const step2 = computeCodexTurnUsageDelta(
    {
      total: {
        inputTokens: 387_120_216,
        cachedInputTokens: 380_900_000,
        outputTokens: 406_857,
        reasoningOutputTokens: 118_250,
      },
      last: {
        inputTokens: 627_203,
        cachedInputTokens: 610_000,
        outputTokens: 657,
        reasoningOutputTokens: 190,
      },
    },
    resumedState,
    { threadId: "thr-usage-resumed" },
  );
  assert.deepEqual(step2, {
    inputTokens: 927_203,
    cachedInputTokens: 900_000,
    outputTokens: 860,
    reasoningTokens: 250,
  });

  // 3. Resumed thread where Codex emits a pre-turn snapshot before turn/start, then total-only updates
  const preTurnState = { resumedExistingThread: true };
  const preSnap = computeCodexTurnUsageDelta(
    { total: { inputTokens: 100_000, cachedInputTokens: 90_000, outputTokens: 2_000 } },
    preTurnState,
    { threadId: "thr-pre-snap", beforeTurnStart: true },
  );
  assert.equal(preSnap, undefined);
  const afterStart = computeCodexTurnUsageDelta(
    { total: { inputTokens: 145_000, cachedInputTokens: 130_000, outputTokens: 2_450 } },
    preTurnState,
    { threadId: "thr-pre-snap", beforeTurnStart: false },
  );
  assert.deepEqual(afterStart, {
    inputTokens: 45_000,
    cachedInputTokens: 40_000,
    outputTokens: 450,
  });

  // 4. Total-only resumed thread in same process reuses cached thread total automatically
  const nextTurnState = { resumedExistingThread: true };
  const nextTurnDelta = computeCodexTurnUsageDelta(
    { total: { inputTokens: 165_000, cachedInputTokens: 149_000, outputTokens: 2_600 } },
    nextTurnState,
    { threadId: "thr-pre-snap", beforeTurnStart: false },
  );
  assert.deepEqual(nextTurnDelta, {
    inputTokens: 20_000,
    cachedInputTokens: 19_000,
    outputTokens: 150,
  });
});

test("cold total-only resumes never charge the lifetime total or lose later measurable deltas", () => {
  const state = { resumedExistingThread: true };
  assert.equal(computeCodexTurnUsageDelta({ total: { inputTokens: 25_000_000 } }, state), undefined);
  assert.deepEqual(computeCodexTurnUsageDelta({ total: { inputTokens: 25_100_000 } }, state), { inputTokens: 100_000 });
});

// Dispatch RPC replies and notifications synchronously, as when they arrive
// together in one stdout chunk before the awaiting promise resumes.
async function replayUsageTurn({ timing, warm = false, model, fresh = false, simulate, recovery, cliDir }) {
  clearCodexThreadUsageBaselineCache();
  const threadId = "replay", turn = { id: "new" };
  const totals = (inputTokens, cachedInputTokens, outputTokens) => ({ inputTokens, cachedInputTokens, outputTokens });
  const old = { total: totals(1_000_000, 900_000, 2000), last: totals(96_054, 95_896, 25) };
  if (warm) computeCodexTurnUsageDelta(old, { resumedExistingThread: false }, { threadId });
  let send;
  const usage = (turnId, tokenUsage) => send({ method: "thread/tokenUsage/updated", params: { threadId, turnId, tokenUsage } });
  const events = [];
  const context = [];
  const commands = [];
  const modelRequests = [];
  let turnText;
  const handle = {
    isAlive: () => true, endStdin() {}, kill() {}, release() {},
    setListeners({ onStdoutLine }) { send = obj => onStdoutLine(JSON.stringify(obj)); },
    writeLine(line) {
      const { id, method, params } = JSON.parse(line);
      commands.push(method);
      if (params?.model) modelRequests.push({ method, model: params.model });
      if (method === "initialize") send({ id, result: {} });
      if (method === "thread/resume") {
        if (timing === "early" || timing === "fallback") usage("previous", old);
        if (timing === "fallback") send({ id, error: { message: "missing session" } });
        else send({ id, result: { thread: { id: threadId }, model: "main" } });
      }
      if (method === "thread/start") send({ id, result: { thread: { id: threadId } } });
      if (method !== "turn/start") return;
      turnText = params.input[0].text;
      if (timing === "late") usage("previous", old);
      if (timing === "untagged") usage(undefined, old);
      const previous = timing === "fallback" ? totals(0, 0, 0) : old.total;
      const first = totals(98_043, 0, 69);
      const add = delta => totals(previous.inputTokens + delta.inputTokens,
        previous.cachedInputTokens + delta.cachedInputTokens, previous.outputTokens + delta.outputTokens);
      const firstStep = { total: add(first), last: first };
      if (timing === "beforeAck") usage(turn.id, firstStep);
      send({ id, result: { turn } });
      if (timing !== "ackOnly") send({ method: "turn/started", params: { threadId, turn } });
      const finish = (status = "completed") => send({ method: "turn/completed", params: { threadId, turn: { ...turn, status } } });
      if (simulate) return simulate({ usage, send, finish });
      if (timing !== "beforeAck") usage(turn.id, firstStep);
      usage("previous", old);
      usage(turn.id, { total: add(totals(196_256, 98_040, 213)), last: totals(98_213, 98_040, 144), modelContextWindow: 258_400 });
      finish();
    },
  };
  const brokerClient = { isConnected: () => true, spawnProcess: async () => handle };
  const { options } = makeBaseOptions(cliDir ?? tmpdir(), "codex", {
    request: {
      brokerClient, resumeSessionId: fresh ? undefined : threadId,
      onContextUsage: sample => context.push(sample), ...recovery,
    },
  });
  if (model) options.cfg.model = model;
  let delivered = 0;
  const emit = event => {
    if (event.type === "completed") delivered = context.length;
    events.push(event);
  };
  if (cliDir) {
    const adapter = new CliProcessAdapter();
    try {
      await adapter.run({
        ...options.request, taskDir: cliDir, channelId: "c", agent: { id: "a" },
        provider: { id: "rt:codex", kind: "cli_process", preset: "codex", command: process.execPath },
        systemContext: "SYS", attachments: [],
      }, emit);
    } finally {
      adapter.dispose();
    }
  } else await runCodexViaAppServer(options, emit);
  assert.equal(delivered, context.length, "context must be delivered before completion");
  return { commands, events, context, turnText, modelRequests };
}

test("Codex replaces only the request on an exact resume and keeps the full prompt on fallback", async (t) => {
  const { dir: cliDir } = createTemporaryDirectory(t, "keyline-codex-resumed-prompt-");
  const recovery = { prompt: "FULL_REQUEST", resumedPrompt: "SHORT_REQUEST", turnContext: "CURRENT_HINT" };
  const resumed = await replayUsageTurn({ cliDir, recovery });
  assert.match(resumed.turnText, /CURRENT_HINT\n\nUser request:\nSHORT_REQUEST$/);
  assert.doesNotMatch(resumed.turnText, /FULL_REQUEST/);
  for (const flags of [
    { fresh: true },
    { timing: "fallback" },
    { recovery: { ...recovery, resumeSessionId: "different" } },
    { recovery: { ...recovery, resumedPrompt: "  " } },
  ]) {
    const turn = await replayUsageTurn({ cliDir, recovery, ...flags });
    assert.match(turn.turnText, /CURRENT_HINT\n\nUser request:\nFULL_REQUEST$/);
    assert.doesNotMatch(turn.turnText, /SHORT_REQUEST/);
  }
});

test("Codex loads history only when thread/resume falls back and sends it once in turn/start", async () => {
  let loads = 0;
  const recovery = { loadResumeFallbackContext() { loads++; return "GROUP_EXCERPT"; } };
  const fresh = await replayUsageTurn({ fresh: true, recovery });
  const resumed = await replayUsageTurn({ recovery });
  const explicit = await replayUsageTurn({ timing: "fallback", recovery: { ...recovery, resumeFallbackContext: "RESTORE" } });
  assert.equal(loads, 0);
  for (const turn of [fresh, resumed, explicit]) assert.doesNotMatch(turn.turnText, /GROUP_EXCERPT/);
  assert.equal(explicit.turnText, "RESTORE\n\n排查移动端下载问题");
  const fallback = await replayUsageTurn({ timing: "fallback", recovery });
  assert.deepEqual(fallback.commands.filter(m => m.startsWith("thread/")), ["thread/resume", "thread/start"]);
  assert.equal(loads, 1);
  assert.equal(fallback.turnText, "GROUP_EXCERPT\n\n排查移动端下载问题");
});

test("Codex only attributes current turn usage across resume snapshot orderings and fresh fallback", async () => {
  for (const warm of [false, true]) {
    for (const timing of ["none", "early", "late", "untagged", "beforeAck", "ackOnly", "fallback"]) {
      const { events, context } = await replayUsageTurn({ warm, timing });
      assert.equal(events.at(-1).type, "completed");
      assert.deepEqual(context, [{ inputTokens: 98_213, windowTokens: 258_400 }]);
      const usage = events.filter(e => e.type === "usage" && e.usage.inputTokens !== undefined).map(e => e.usage);
      assert.deepEqual(usage, [
        { inputTokens: 98_043, cachedInputTokens: 0, outputTokens: 69 },
        { inputTokens: 196_256, cachedInputTokens: 98_040, outputTokens: 213 },
      ], JSON.stringify({ warm, timing }));
    }
  }
});

test("Codex uses the latest main-turn input after compaction, skipping stale and malformed snapshots", async () => {
  const high = { last: { inputTokens: 171_000 }, modelContextWindow: 200_000 };
  const { context } = await replayUsageTurn({
    timing: "beforeAck",
    simulate({ usage, send, finish }) {
      usage("new", high);
      usage("new", { last: { input_tokens: 21_000, cached_input_tokens: 20_000 }, model_context_window: 200_000 });
      usage("previous", high);
      usage(undefined, high);
      send({ method: "thread/tokenUsage/updated", params: { turnId: "new", tokenUsage: high } });
      send({ method: "thread/tokenUsage/updated", params: { threadId: "child", turnId: "new", tokenUsage: high } });
      usage("new", { total: { inputTokens: 8_000_000 } });
      usage("new", { last: { inputTokens: -1 } });
      finish();
      usage("new", high);
    },
  });
  assert.deepEqual(context, [{ inputTokens: 21_000, windowTokens: 200_000 }]);
  for (const fresh of [false, true]) {
    const early = await replayUsageTurn({ timing: "beforeAck", fresh, simulate: ({ finish }) => finish() });
    assert.deepEqual(early.context, [{ inputTokens: 98_043 }]);
  }
});

test("Codex suppresses context samples for replay-only, total-only or interrupted turns", async () => {
  for (const status of ["completed", "failed", "interrupted"]) {
    const { context, events } = await replayUsageTurn({
      timing: "late",
      simulate({ usage, finish }) {
        usage("new", { total: { inputTokens: 9_000_000 } });
        if (status !== "completed") usage("new", { last: { inputTokens: 90_000 } });
        finish(status);
      },
    });
    assert.equal(events.at(-1).type, status === "completed" ? "completed" : "failed");
    assert.deepEqual(context, []);
  }
});

test("Codex passes an explicit model through resume and turn start and reports the server's model", async () => {
  const { events, modelRequests } = await replayUsageTurn({ model: "preferred" });
  assert.deepEqual(modelRequests, [
    { method: "thread/resume", model: "preferred" },
    { method: "turn/start", model: "preferred" },
  ]);
  assert.equal(events.find(event => event.type === "session_bound").model, "main");
  assert.ok(events.some(event => event.type === "usage" && event.usage.model === "main"));
  assert.equal(events.at(-1).type, "completed");
});

test("Codex App Server applies low effort in quickMode (with fallback), appends efficiency guidance in normal mode, and sorts writableRoots", async (t) => {
  clearCodexThreadUsageBaselineCache();

  // Helper checks
  const quickArgs = buildCodexAppServerSpawnArgs({
    quickMode: true,
    appendCodexMcpServerFlags: () => {},
  });
  assert.ok(quickArgs.includes('model_reasoning_effort="low"'));
  const normalArgs = buildCodexAppServerSpawnArgs({
    quickMode: false,
    appendCodexMcpServerFlags: () => {},
  });
  assert.equal(normalArgs.includes('model_reasoning_effort="low"'), false);

  const policy = mapSafetyModeToCodexAppServerPolicy("workspace_write", ["/b", "/a", "/b"], true);
  assert.deepEqual(policy.sandboxPolicy.writableRoots, ["/a", "/b"]);

  const normalDev = composeCodexDeveloperInstructions("BASE_ROLE", false);
  assert.ok(normalDev.includes("BASE_ROLE"));
  assert.ok(normalDev.includes(CODEX_EXECUTION_EFFICIENCY_GUIDANCE));
  assert.ok(CODEX_EXECUTION_EFFICIENCY_GUIDANCE.includes("async_command_start"));
  assert.ok(CODEX_EXECUTION_EFFICIENCY_GUIDANCE.includes('fork_turns="none"'));
  assert.equal(CODEX_EXECUTION_EFFICIENCY_GUIDANCE.includes("退避"), false, "Codex addendum should not encourage unbounded backoff");
  assert.equal(composeCodexDeveloperInstructions(normalDev, false), normalDev, "efficiency guidance must be idempotent");
  assert.equal(composeCodexDeveloperInstructions("BASE_ROLE", true), "BASE_ROLE", "quickMode must skip efficiency block");
  assert.equal(composeCodexDeveloperInstructions("BASE_ROLE", false, "readonly"), "BASE_ROLE", "readonly must skip async_command_start efficiency block");

  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-codex-quick-effort-");
  trackChildProcesses(t, dir, onCleanup);

  const mockCodex = join(dir, "mock-codex-effort.mjs");
  writeFileSync(mockCodex, `#!/usr/bin/env node
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

const seen = { threadConfig: null, devInstr: null, turnEfforts: [] };
let rejectedOnce = false;

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "codex/test" } });
  } else if (msg.method === "thread/start" || msg.method === "thread/resume") {
    seen.threadConfig = msg.params?.config ?? null;
    seen.devInstr = msg.params?.developerInstructions ?? null;
    send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "thr-quick-1" }, model: "gpt-6.2-sol" } });
  } else if (msg.method === "turn/start") {
    seen.turnEfforts.push(msg.params?.effort ?? null);
    if (msg.params?.effort && process.env.MOCK_REJECT_EFFORT === "1" && !rejectedOnce) {
      rejectedOnce = true;
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "unknown field \`effort\`" } });
      return;
    }
    send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "turn-q-1", status: "inProgress", items: [] } } });
    // Simulate resumed thread lifetime usage (50M prior + 120k this turn)
    send({
      jsonrpc: "2.0",
      method: "thread/tokenUsage/updated",
      params: {
        threadId: "thr-quick-1",
        turnId: "turn-q-1",
        tokenUsage: {
          total: { inputTokens: 50_120_000, cachedInputTokens: 50_100_000, outputTokens: 80_450, reasoningOutputTokens: 12_050 },
          last: { inputTokens: 120_000, cachedInputTokens: 100_000, outputTokens: 450, reasoningOutputTokens: 50 },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "item/agentMessage/delta",
      params: { threadId: "thr-quick-1", turnId: "turn-q-1", itemId: "m-1", delta: JSON.stringify(seen) },
    });
    send({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId: "thr-quick-1", turn: { id: "turn-q-1", status: "completed", items: [], error: null } },
    });
  }
});
`, { mode: 0o755 });

  // Case 1: quickMode sends effort="low" & model_reasoning_effort="low" without efficiency wall
  const events1 = [];
  const { options: opts1 } = makeBaseOptions(dir, mockCodex, {
    request: { quickMode: true },
    options: { systemInstructions: "QUICK_CURATOR" },
  });
  await runCodexViaAppServer(opts1, (e) => events1.push(e));
  const payload1 = JSON.parse(events1.find((e) => e.type === "completed").finalText);
  assert.equal(payload1.threadConfig?.model_reasoning_effort, "low");
  assert.deepEqual(payload1.turnEfforts, ["low"]);
  assert.equal(payload1.devInstr, "QUICK_CURATOR");

  // Case 2: legacy binary rejecting `effort` on turn/start falls back cleanly + resumed thread emits incremental delta
  const events2 = [];
  const { options: opts2 } = makeBaseOptions(dir, mockCodex, {
    request: { quickMode: true, resumeSessionId: "thr-quick-1" },
    options: {
      systemInstructions: "QUICK_CURATOR",
      env: { ...process.env, MOCK_REJECT_EFFORT: "1" },
    },
  });
  await runCodexViaAppServer(opts2, (e) => events2.push(e));
  const payload2 = JSON.parse(events2.find((e) => e.type === "completed").finalText);
  assert.deepEqual(payload2.turnEfforts, ["low", null]);
  const usage2 = events2.find((e) => e.type === "usage" && typeof e.usage?.inputTokens === "number")?.usage;
  assert.deepEqual(usage2, {
    inputTokens: 120_000,
    cachedInputTokens: 100_000,
    outputTokens: 450,
    reasoningTokens: 50,
  });
});

test("Codex App Server preserves fileChange paths from sub-agent threads so in-workspace edits are not blinded", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-codex-subagent-fc-");
  trackChildProcesses(t, dir, onCleanup);

  const editedFile = join(dir, "src", "feature.ts");
  const mockCodex = join(dir, "mock-codex-subagent-fc.mjs");
  writeFileSync(mockCodex, `#!/usr/bin/env node
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "codex/test" } });
  } else if (msg.method === "thread/start") {
    send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "thr-main" }, model: "gpt-test" } });
  } else if (msg.method === "turn/start") {
    send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "turn-main-1", status: "inProgress", items: [] } } });
    // Sub-agent thread emits item/started with a DIFFERENT threadId before requesting fileChange approval
    send({
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        threadId: "thr-subagent-99",
        turnId: "turn-sub-1",
        item: {
          type: "fileChange",
          id: "fc-sub-1",
          changes: [{ path: ${JSON.stringify(editedFile)}, kind: { type: "update" }, diff: "@@ -1 +1 @@" }],
        },
      },
    });
    send({
      jsonrpc: "2.0",
      id: 77,
      method: "item/fileChange/requestApproval",
      params: {
        threadId: "thr-subagent-99",
        turnId: "turn-sub-1",
        itemId: "fc-sub-1",
        reason: null,
        grantRoot: null,
      },
    });
  } else if (msg.id === 77 && msg.result) {
    send({
      jsonrpc: "2.0",
      method: "item/agentMessage/delta",
      params: { threadId: "thr-main", turnId: "turn-main-1", itemId: "m-1", delta: "subagent-edit-ok" },
    });
    send({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId: "thr-main", turn: { id: "turn-main-1", status: "completed", items: [], error: null } },
    });
  }
});
`, { mode: 0o755 });

  const permissionRequests = [];
  const events = [];
  const { options } = makeBaseOptions(dir, mockCodex, {
    request: {
      executionSafetyMode: "auto_approve",
      onPermissionRequest: async (perm) => {
        permissionRequests.push(perm);
        return { status: "approved", chosenOptionId: "accept" };
      },
    },
  });
  await runCodexViaAppServer(options, (e) => events.push(e));

  assert.equal(permissionRequests.length, 1);
  assert.deepEqual(permissionRequests[0].detail.paths, [editedFile]);
  assert.equal(permissionRequests[0].detail.inWorkspaceEdit, true);
  assert.equal(permissionRequests[0].detail.staticAutoApproveDecision, "allow");
  assert.match(permissionRequests[0].title, /允许 Codex 修改工作区文件/);
});

test("Codex App Server supports native imageGeneration items (camelCase), merges start/completed metadata, strips base64 result, and preserves long media MCP payloads", async (t) => {
  // 1) Unit check on extractCodexItemToolInfo for imageGeneration + cancelled status + media MCP tool
  const startedInfo = extractCodexItemToolInfo({
    id: "img-app-1",
    type: "imageGeneration",
    prompt: "Warm studio desk with glass prism",
    model: "gpt-image-1.5",
    size: "1024x1024",
    quality: "high",
    outputFormat: "image/png",
  });
  assert.equal(startedInfo?.name, "image_generation");
  const completedInfo = extractCodexItemToolInfo(
    {
      id: "img-app-1",
      type: "imageGeneration",
      status: "completed",
      revisedPrompt: "Warm sunlit wooden studio desk with refractive prism",
      savedPath: "/workspace/prism.png",
      result: "A".repeat(40_000),
    },
    startedInfo?.input,
  );
  assert.equal(completedInfo?.status, "completed");
  const mergedIn = JSON.parse(completedInfo.input);
  assert.equal(mergedIn.size, "1024x1024");
  assert.equal(mergedIn.quality, "high");
  assert.equal(mergedIn.model, "gpt-image-1.5");
  const parsedOut = JSON.parse(completedInfo.output);
  assert.equal(parsedOut.savedPath, "/workspace/prism.png");
  assert.equal(parsedOut.result, undefined, "Huge base64 result blob must not be dumped into tool output");

  const cancelledInfo = extractCodexItemToolInfo({
    id: "img-app-2",
    type: "imageGeneration",
    status: "cancelled",
    prompt: "Canceled render",
  });
  assert.equal(cancelledInfo?.status, "failed");

  const longSpeechScript = "这是一段超过八百字的中文播客口播脚本，用于验证 Codex App Server 调用 Keyline 语音工具时参数不被截断。".repeat(25);
  const mcpSpeechInfo = extractCodexItemToolInfo({
    id: "mcp-speech-1",
    type: "mcpToolCall",
    server: "keyline",
    tool: "keyline_generate_speech",
    status: "completed",
    arguments: { text: longSpeechScript, model: "seed-audio-1.5-tts", voice: "zh_warm" },
    result: { content: [{ type: "text", text: JSON.stringify({ model: "seed-audio-1.5-tts", durationSec: 18 }) }] },
  });
  const parsedSpeechArgs = JSON.parse(mcpSpeechInfo.input);
  assert.equal(parsedSpeechArgs.model, "seed-audio-1.5-tts");
  assert.equal(parsedSpeechArgs.voice, "zh_warm");
  assert.equal(parsedSpeechArgs.text, longSpeechScript);

  // 2) Full mock Codex App Server replay emitting camelCase item/started + item/completed imageGeneration
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-codex-imggen-");
  trackChildProcesses(t, dir, onCleanup);
  const savedImagePath = join(dir, "rendered-cat.png");
  const mockCodex = join(dir, "mock-codex-imggen.mjs");
  writeFileSync(mockCodex, `#!/usr/bin/env node
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "codex/0.174.0" } });
  } else if (msg.method === "thread/start") {
    send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "thr-img" }, model: "gpt-5.4" } });
  } else if (msg.method === "turn/start") {
    send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "turn-img-1", status: "inProgress", items: [] } } });
    send({
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        threadId: "thr-img",
        turnId: "turn-img-1",
        item: {
          type: "imageGeneration",
          id: "ig_live_1",
          prompt: "Cyberpunk orange cat in rain",
          size: "1024x1024",
          quality: "high",
          outputFormat: "image/png",
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        threadId: "thr-img",
        turnId: "turn-img-1",
        item: {
          type: "imageGeneration",
          id: "ig_live_1",
          status: "completed",
          revisedPrompt: "A cinematic cyberpunk orange tabby cat under neon rain",
          savedPath: ${JSON.stringify(savedImagePath)},
          result: "base64payload".repeat(2000),
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "item/agentMessage/delta",
      params: { threadId: "thr-img", turnId: "turn-img-1", itemId: "m-img", delta: "图片已生成完成。" },
    });
    send({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId: "thr-img", turn: { id: "turn-img-1", status: "completed", items: [], error: null } },
    });
  }
});
`, { mode: 0o755 });

  const events = [];
  const { options } = makeBaseOptions(dir, mockCodex);
  await runCodexViaAppServer(options, (ev) => events.push(ev));

  const startEv = events.find((e) => e.type === "tool_start" && e.name === "image_generation");
  const endEv = events.find((e) => e.type === "tool_end" && e.name === "image_generation");
  assert.ok(startEv, "Expected tool_start for Codex App Server imageGeneration");
  assert.ok(endEv, "Expected tool_end for Codex App Server imageGeneration");
  assert.equal(endEv.status, "completed");
  const endInput = JSON.parse(endEv.input);
  assert.equal(endInput.prompt, "Cyberpunk orange cat in rain");
  assert.equal(endInput.size, "1024x1024");
  assert.equal(endInput.quality, "high");
  const endOutput = JSON.parse(endEv.output);
  assert.equal(endOutput.savedPath, savedImagePath);
  assert.equal(endOutput.result, undefined);

  // Structured MCP isError payload from Keyline media tools preserves machine-readable job status and clean error text
  const failedPoll = extractCodexItemToolInfo({
    id: "mcp-poll-fail-1",
    type: "mcpToolCall",
    server: "keyline",
    tool: "keyline_get_media_job",
    status: "completed",
    arguments: { jobId: "vid-99" },
    result: {
      isError: true,
      content: [{
        type: "text",
        text: JSON.stringify({
          ok: false,
          jobId: "vid-99",
          mediaKind: "video",
          model: "seedance-2.6",
          status: "failed",
          errorCode: "generation_rejected",
          error: "生成服务拒绝了这次请求。",
        }),
      }],
    },
  });
  assert.equal(failedPoll?.status, "failed");
  assert.equal(failedPoll?.error, "生成服务拒绝了这次请求。");
  const parsedEnvelope = JSON.parse(failedPoll?.output ?? "{}");
  assert.equal(parsedEnvelope.isError, true);
  assert.equal(JSON.parse(parsedEnvelope.content[0].text).status, "failed");
  assert.equal(JSON.parse(parsedEnvelope.content[0].text).jobId, "vid-99");
});

test("Codex App Server conveys rejection note via turn/steer when declining v2 command approval", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-codex-decline-note-");
  trackChildProcesses(t, dir, onCleanup);

  const mockCodex = join(dir, "mock-codex-decline-note.mjs");
  writeFileSync(mockCodex, `#!/usr/bin/env node
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

let decision = null;
let steerText = null;
function maybeFinish() {
  if (!decision || !steerText) return;
  send({
    jsonrpc: "2.0",
    method: "item/agentMessage/delta",
    params: { threadId: "thr-note", turnId: "turn-note", itemId: "m-1", delta: JSON.stringify({ decision, steerText }) },
  });
  send({
    jsonrpc: "2.0",
    method: "turn/completed",
    params: { threadId: "thr-note", turn: { id: "turn-note", status: "completed", items: [], error: null } },
  });
}
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "codex/test" } });
  } else if (msg.method === "thread/start") {
    send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "thr-note" }, model: "gpt-test" } });
  } else if (msg.method === "turn/start") {
    send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "turn-note", status: "inProgress", items: [] } } });
    send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: "thr-note", turn: { id: "turn-note", status: "inProgress", items: [] } } });
    send({
      jsonrpc: "2.0",
      id: "req-decline-1",
      method: "item/commandExecution/requestApproval",
      params: { threadId: "thr-note", turnId: "turn-note", itemId: "cmd-1", command: "rm -rf dist", cwd: process.cwd() },
    });
  } else if (msg.id === "req-decline-1") {
    decision = msg.result?.decision;
    maybeFinish();
  } else if (msg.method === "turn/steer") {
    steerText = msg.params?.input?.[0]?.text ?? "";
    send({ jsonrpc: "2.0", id: msg.id, result: { turnId: "turn-note" } });
    maybeFinish();
  }
});
`, { mode: 0o755 });

  const events = [];
  const { options } = makeBaseOptions(dir, mockCodex, {
    request: {
      onPermissionRequest: async () => ({
        status: "rejected",
        chosenOptionId: "decline",
        note: "不要删 dist，直接读取构建日志",
      }),
    },
  });
  await runCodexViaAppServer(options, (e) => events.push(e));

  const completed = events.find((e) => e.type === "completed");
  assert.ok(completed, "expected turn to complete after decline + steer");
  const payload = JSON.parse(completed.finalText);
  assert.equal(payload.decision, "decline");
  assert.match(payload.steerText, /不要删 dist，直接读取构建日志/);
});
