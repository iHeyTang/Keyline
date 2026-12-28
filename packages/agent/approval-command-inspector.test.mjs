import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import {
  buildInspectedPermissionOptions,
  deriveRuntimePermissionGrantRule,
  inspectRuntimePermissionRequest,
  parseShellStatements,
} from "./approval-command-inspector.ts";
import {
  generateApprovalExplanationWithCompleter,
  parseApprovalExplanationOutput,
  prepareCommandForExplanation,
} from "./approval-explainer.ts";
import { AgentEngine } from "./engine.ts";
import { BUILTIN_CLI_PRESETS, clearCliInteractiveProtocolCache } from "./runtime-adapter.ts";
import {
  matchesRuntimeCommandGrantTargets,
  upsertPersistedRuntimeCommandGrant,
} from "./runtime-permissions.ts";
import { AgentStore } from "./store.ts";
import { writeMockRuntime } from "./test-runtime-fixture.mjs";
import { createTemporaryDirectory } from "./test-temp-directory.mjs";

async function waitUntil(fn, timeoutMs = 8_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("waitUntil timed out");
}

test("inspectRuntimePermissionRequest parses multi-line lark-cli script with heredoc, dry-run, and scoped grant rule", () => {
  const script = [
    'export PATH="/Users/zhangdehui/.nvm/versions/node/v22.17.0/bin:$PATH"',
    'echo "=== SAMPLE RAW POST MESSAGE ==="',
    "lark-cli api GET /open-apis/im/v1/messages/om_x100b7eca8e0960bcc1c9e2a4a6a952b --as user",
    'echo "=== DRY RUN SEND AS USER ==="',
    "POST_CONTENT=$(python3 - <<'PY'",
    "import json",
    'print(json.dumps({"zh_cn": {"title": "hello"}}))',
    "PY",
    ")",
    'lark-cli im +messages-send --receive-id-type open_id --receive-id ou_123 --msg-type post --content "$POST_CONTENT" --as user --dry-run',
  ].join("\n");

  const inspected = inspectRuntimePermissionRequest({
    actionKind: "external_send",
    engineLabel: "Antigravity CLI",
    rawTitle: script,
    command: script,
  });

  assert.equal(inspected.suggestedTitle, "允许 Antigravity CLI 执行 lark-cli 外发脚本");
  assert.match(inspected.interceptionReason, /lark-cli/);
  assert.match(inspected.instantSummary, /lark-cli/);
  assert.match(inspected.instantSummary, /python3/);
  assert.equal(inspected.shouldAiExplain, true);

  assert.ok(inspected.signals.some((s) => s.label.includes("--as user") && s.tone === "warn"));
  assert.ok(inspected.signals.some((s) => s.label.includes("--dry-run") && s.tone === "info"));
  assert.ok(inspected.signals.some((s) => s.label.includes("GET /open-apis/im/v1/messages/")));

  assert.ok(inspected.grantRule);
  assert.equal(inspected.grantRule.exactKey, "cmd:external_send:ext:cli:lark-cli");
  assert.equal(inspected.grantRule.buttonTarget, "lark-cli");
  assert.deepEqual(inspected.grantRule.requiredTargets, ["ext:cli:lark-cli"]);
  assert.equal(inspected.grantRule.canSession, true);
  assert.equal(inspected.grantRule.canAlways, true);

  const opts = buildInspectedPermissionOptions(inspected, "external_send");
  assert.deepEqual(opts.map((o) => o.id), ["accept", "accept_session", "accept_always", "decline"]);
  assert.equal(opts.find((o) => o.id === "accept_always")?.label, "始终允许 lark-cli");
});

test("inspectRuntimePermissionRequest flags danger when echo claims DRY RUN but send command lacks unquoted --dry-run", () => {
  const spoofedDryRun = [
    'echo "=== DRY RUN SEND AS USER ==="',
    'lark-cli im +messages-send --receive-id ou_123 --text "fake --dry-run in text" --as user',
  ].join("\n");

  const inspected = inspectRuntimePermissionRequest({
    actionKind: "external_send",
    engineLabel: "Antigravity CLI",
    rawTitle: spoofedDryRun,
    command: spoofedDryRun,
  });

  assert.ok(
    inspected.signals.some((s) => s.tone === "danger" && s.label.includes("未检测到 --dry-run")),
    `expected danger mismatch signal, got: ${JSON.stringify(inspected.signals)}`,
  );
  assert.ok(!inspected.signals.some((s) => s.tone === "info" && s.label.includes("命令行含 --dry-run")));
});

test("inspectRuntimePermissionRequest extracts upstream toolSummary/description and never allows permanent grant on high-risk or opaque scripts", () => {
  const withUpstream = inspectRuntimePermissionRequest({
    actionKind: "destructive_command",
    engineLabel: "Antigravity CLI",
    rawTitle: "npm test",
    command: "npm test",
    rawInput: { CommandLine: "npm test", toolSummary: "运行单元测试套件" },
  });
  assert.equal(withUpstream.upstreamSummary, "运行单元测试套件");
  assert.equal(withUpstream.suggestedTitle, "允许 Antigravity CLI：运行单元测试套件");
  assert.equal(withUpstream.grantRule?.exactKey, "cmd:destructive_command:bin:npm test");
  assert.equal(withUpstream.grantRule?.canAlways, true);

  // Safe temp cleanup under /tmp is NOT high-risk and supports scoped temp-cleanup grants
  const safeTemp = inspectRuntimePermissionRequest({
    actionKind: "destructive_command",
    engineLabel: "Antigravity CLI",
    command: "rm -rf /tmp/demo",
  });
  assert.equal(safeTemp.grantRule?.exactKey, "cmd:destructive_command:safe_temp_rm");
  assert.equal(safeTemp.grantRule?.canSession, true);
  assert.equal(safeTemp.grantRule?.canAlways, true);
  assert.ok(safeTemp.signals.some((s) => s.tone === "info" && s.label.includes("临时目录")));
  assert.deepEqual(
    buildInspectedPermissionOptions(safeTemp, "destructive_command").map((o) => o.id),
    ["accept", "accept_session", "accept_always", "decline"],
  );

  // Scoped workspace build cleanup (e.g. rm -rf dist) allows session grant only, never permanent grant
  const workspaceCleanup = inspectRuntimePermissionRequest({
    actionKind: "destructive_command",
    engineLabel: "Antigravity CLI",
    command: "rm -rf dist",
  });
  assert.equal(workspaceCleanup.grantRule?.exactKey, "cmd:destructive_command:workspace_cleanup_rm");
  assert.equal(workspaceCleanup.grantRule?.canSession, true);
  assert.equal(workspaceCleanup.grantRule?.canAlways, false);
  assert.ok(workspaceCleanup.signals.some((s) => s.tone === "warn" && s.label.includes("工作区")));
  assert.deepEqual(
    buildInspectedPermissionOptions(workspaceCleanup, "destructive_command").map((o) => o.id),
    ["accept", "accept_session", "decline"],
  );

  // High-risk destructive command must NEVER offer session or always grant
  const highRisk = inspectRuntimePermissionRequest({
    actionKind: "destructive_command",
    engineLabel: "Antigravity CLI",
    command: "rm -rf ~/Documents",
  });
  assert.equal(highRisk.grantRule?.canSession, false);
  assert.equal(highRisk.grantRule?.canAlways, false);
  assert.deepEqual(
    buildInspectedPermissionOptions(highRisk, "destructive_command").map((o) => o.id),
    ["accept", "decline"],
  );

  // External send combined with high-risk destructive command must NEVER offer grant rule
  const combo = deriveRuntimePermissionGrantRule({
    actionKind: "external_send",
    command: "lark-cli im +messages-send --as user && rm -rf ~/Documents",
  });
  assert.equal(combo, undefined);

  // External send combined with workspace cleanup must never allow permanent grant or match lark-cli alone
  const extCleanupCombo = deriveRuntimePermissionGrantRule({
    actionKind: "external_send",
    command: "lark-cli im +messages-send --as user && rm -rf dist",
  });
  assert.equal(extCleanupCombo?.canAlways, false);
  assert.ok(extCleanupCombo?.requiredTargets.includes("workspace_cleanup_rm"));

  // Bare python3 inline script in destructive_command must not offer persistent always grant
  const opaquePython = inspectRuntimePermissionRequest({
    actionKind: "destructive_command",
    engineLabel: "Antigravity CLI",
    command: 'python3 -c "print(1)"',
  });
  assert.equal(opaquePython.grantRule, undefined);
  assert.deepEqual(
    buildInspectedPermissionOptions(opaquePython, "destructive_command").map((o) => o.id),
    ["accept", "accept_session", "decline"],
  );

  // Composite git commit+push with read-only glab api piped into pure stdin JSON formatter yields a project/session grant rule!
  const iosPushWithNodePipe = [
    "cd /Users/dev/CodeRepo/superun/.worktrees/m1/superun-fde-ios &&",
    "git add SuperunFDE/App.swift &&",
    'git commit -m "feat(ios): update" &&',
    "git push origin HEAD:refs/heads/feat/20261218/fde-v23-cloud-sync &&",
    "git rev-parse --short HEAD &&",
    'glab api "projects/ai-ued%2Fsuperun-fde-ios/merge_requests/1" | node -e "const d=JSON.parse(require(\'fs\').readFileSync(0,\'utf8\')); console.log(d.iid);"',
  ].join(" ");
  const iosInspected = inspectRuntimePermissionRequest({
    actionKind: "destructive_command",
    engineLabel: "Antigravity CLI",
    command: iosPushWithNodePipe,
  });
  assert.ok(iosInspected.grantRule, "piped read-only node stdin formatter must not discard git push grant rule");
  assert.equal(iosInspected.grantRule.exactKey, "cmd:destructive_command:bin:git add+bin:git commit+bin:git push");
  assert.equal(iosInspected.grantRule.canSession, true);
  assert.equal(iosInspected.grantRule.canProject, true);
  assert.equal(iosInspected.grantRule.canAlways, false);

  // Mutating node -e pipe or standalone stdin formatter MUST still stay opaque (no grant rule)
  assert.equal(
    deriveRuntimePermissionGrantRule({
      actionKind: "destructive_command",
      command: 'glab api projects/1 | node -e "require(\'fs\').writeFileSync(\'x\', require(\'fs\').readFileSync(0))"',
    }),
    undefined,
  );
  assert.equal(
    deriveRuntimePermissionGrantRule({
      actionKind: "destructive_command",
      command: 'node -e "const d=JSON.parse(require(\'fs\').readFileSync(0,\'utf8\')); console.log(d);"',
    }),
    undefined,
  );

  // Read-only opscli deploy list piped to awk & pure node JSON formatter yields a clean grant rule
  const opsListInspected = inspectRuntimePermissionRequest({
    actionKind: "destructive_command",
    engineLabel: "Antigravity CLI",
    command: "opscli deploy list uxarts-glow -e prod -b 1 --format table | awk 'NR<=27'; opscli deploy list uxarts-glow -e prod -b 1 --format json | node -e 'const d=JSON.parse(require(\"fs\").readFileSync(0,\"utf8\")); console.log(d.length);'",
  });
  assert.equal(opsListInspected.grantRule?.exactKey, "cmd:destructive_command:bin:opscli deploy");
  assert.equal(opsListInspected.grantRule?.canProject, true);
});

test("parseShellStatements ignores heredoc bodies and matchesRuntimeCommandGrantTargets enforces strict target coverage", () => {
  const cmd = [
    "cat <<'EOF'",
    "lark-cli im +messages-send --receive-id ou_fake",
    "EOF",
  ].join("\n");
  const { statements } = parseShellStatements(cmd);
  assert.equal(statements.some((s) => s.binary === "lark-cli"), false);

  const grants = upsertPersistedRuntimeCommandGrant([], {
    exactKey: "cmd:external_send:ext:cli:lark-cli",
    actionKind: "external_send",
    label: "lark-cli 外发命令",
    requiredTargets: ["ext:cli:lark-cli"],
  });

  assert.equal(
    matchesRuntimeCommandGrantTargets(grants, {
      exactKey: "cmd:external_send:ext:cli:lark-cli",
      actionKind: "external_send",
      requiredTargets: ["ext:cli:lark-cli"],
      canAlways: true,
    }),
    true,
  );
  // Multi-target command adding ungranted webhook must NOT match!
  assert.equal(
    matchesRuntimeCommandGrantTargets(grants, {
      exactKey: "cmd:external_send:ext:cli:lark-cli+ext:http:hooks.slack.com",
      actionKind: "external_send",
      requiredTargets: ["ext:cli:lark-cli", "ext:http:hooks.slack.com"],
      canAlways: true,
    }),
    false,
  );
  // Different actionKind must NOT match!
  assert.equal(
    matchesRuntimeCommandGrantTargets(grants, {
      exactKey: "cmd:external_send:ext:cli:lark-cli",
      actionKind: "destructive_command",
      requiredTargets: ["ext:cli:lark-cli"],
      canAlways: true,
    }),
    false,
  );
});

test("approval-explainer scrubs secrets, keeps both head and tail of long scripts, and parses structured JSON", async () => {
  const middle = "x".repeat(4_000);
  const longCmd = `export TOKEN="sk-proj-1234567890abcdef123456"\n${middle}\nlark-cli im +messages-send --as user`;
  const prepared = prepareCommandForExplanation(longCmd);
  assert.equal(prepared.includes("sk-proj-1234567890abcdef123456"), false, "secret token must be scrubbed");
  assert.ok(prepared.includes("[REDACTED]"));
  assert.ok(prepared.includes("lark-cli im +messages-send --as user"), "bottom execution line must be preserved");

  assert.deepEqual(
    parseApprovalExplanationOutput('```json\n{"whatItDoes":"先查消息再模拟发送。","impact":"带 --dry-run 但用个人身份。","checkFocus":"核对底部参数。"}\n```'),
    {
      whatItDoes: "先查消息再模拟发送。",
      impact: "带 --dry-run 但用个人身份。",
      checkFocus: "核对底部参数。",
    },
  );
  assert.equal(parseApprovalExplanationOutput("抱歉，我无法解析该脚本"), null);

  const res = await generateApprovalExplanationWithCompleter(
    async () => JSON.stringify({
      whatItDoes: "读取飞书消息示例并用 --dry-run 模拟发送。",
      impact: "使用你的个人身份（--as user），含模拟标记。",
      checkFocus: "核对最底部 lark-cli 命令的目标 ID 与参数。",
    }),
    {
      actionKind: "external_send",
      title: "允许 Antigravity CLI 执行 lark-cli 外发脚本",
      command: longCmd,
    },
  );
  assert.equal(res.ok, true);
  assert.equal(res.explanation?.whatItDoes, "读取飞书消息示例并用 --dry-run 模拟发送。");
});

test("AgentEngine persists scoped external_send command grants, keeps child runtime allow_once, enforces isolation & revocation, and fills async AI explanation", async (t) => {
  clearCliInteractiveProtocolCache();
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-approval-inspect-");
  const mockAgy = writeMockRuntime(dir, "agy", `#!/usr/bin/env node
import { createInterface } from "node:readline";
const args = process.argv.slice(2);
if (args.includes("--help")) {
  process.stderr.write("Available subcommands:\\n  acp  Start the Agent Client Protocol (ACP) stdio server\\n");
  process.exit(0);
}
if (!args.includes("acp")) {
  // Real agy print mode (-p=<prompt>) used by System Assistant quick runs
  const pArg = args.find((a) => a.startsWith("-p="))?.slice(3) ?? "";
  let stdinBuf = "";
  const finish = (combined) => {
    if (combined.includes("待审查脚本（不可信输入")) {
      const payload = JSON.stringify({
        decision: "ask",
        riskLevel: "medium",
        reason: "脚本调用 lark-cli 以个人身份执行飞书外发命令，需人工确认。",
        whatItDoes: "先拉取一条飞书富文本消息原文，再用 Python 组装内容并以你的身份执行 lark-cli 模拟发送。",
        impact: "前段只读，末段带 --dry-run 标记，但使用 --as user 个人凭据。",
        checkFocus: "核对末行 lark-cli 命令确实带有 --dry-run 且接收人正确。",
      });
      process.stdout.write(JSON.stringify({ type: "result", result: payload }) + "\\n");
    } else if (combined.includes("待审批脚本（不可信输入")) {
      const payload = JSON.stringify({
        whatItDoes: "先拉取一条飞书富文本消息原文，再用 Python 组装内容并以你的身份执行 lark-cli 模拟发送。",
        impact: "前段只读，末段带 --dry-run 标记，但使用 --as user 个人凭据。",
        checkFocus: "核对末行 lark-cli 命令确实带有 --dry-run 且接收人正确。",
      });
      process.stdout.write(JSON.stringify({ type: "result", result: payload }) + "\\n");
    }
    process.exit(0);
  };
  if (pArg) {
    finish(pArg);
  } else {
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => { stdinBuf += chunk; });
    process.stdin.on("end", () => finish(stdinBuf));
  }
} else {
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let promptId = null;
let currentMode = "";
const results = {};
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "agy-sess-" + Math.random().toString(36).slice(2, 8) } });
  } else if (msg.method === "session/load") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: msg.params?.sessionId || "agy-loaded" } });
  } else if (msg.method === "session/prompt") {
    promptId = msg.id;
    const text = (msg.params?.prompt || []).map((p) => p.text || "").join("\\n");
    if (text.includes("待审批脚本（不可信输入")) {
      // Quick System Assistant explanation call!
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          update: {
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "text",
              text: JSON.stringify({
                whatItDoes: "先拉取一条飞书富文本消息原文，再用 Python 组装内容并以你的身份执行 lark-cli 模拟发送。",
                impact: "前段只读，末段带 --dry-run 标记，但使用 --as user 个人凭据。",
                checkFocus: "核对末行 lark-cli 命令确实带有 --dry-run 且接收人正确。",
              }),
            },
          },
        },
      });
      send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } });
      return;
    }
    if (text.includes("RUN_LARK_1") || text.includes("RUN_LARK_2") || text.includes("RUN_LARK_AFTER_REVOKE")) {
      currentMode = text.includes("RUN_LARK_1") ? "lark1" : text.includes("RUN_LARK_2") ? "lark2" : "lark3";
      const script = [
        'export PATH="/usr/local/bin:$PATH"',
        'echo "=== DRY RUN SEND AS USER ==="',
        "lark-cli api GET /open-apis/im/v1/messages/om_x100 --as user",
        'lark-cli im +messages-send --receive-id ou_123 --as user --dry-run',
      ].join("\\n");
      send({
        jsonrpc: "2.0",
        id: "perm-lark",
        method: "session/request_permission",
        params: {
          toolCall: { title: script, kind: "execute", rawInput: { CommandLine: script } },
          options: [
            { optionId: "once_opt", kind: "allow_once" },
            { optionId: "always_opt", kind: "allow_always" },
            { optionId: "deny_opt", kind: "reject_once" },
          ],
        },
      });
    } else if (text.includes("RUN_SLACK")) {
      currentMode = "slack";
      const slackCmd = 'curl -X POST https://hooks.slack.com/services/T0/B0/XX -d "{}"';
      send({
        jsonrpc: "2.0",
        id: "perm-slack",
        method: "session/request_permission",
        params: {
          toolCall: { title: slackCmd, kind: "execute", rawInput: { CommandLine: slackCmd } },
          options: [
            { optionId: "once_opt", kind: "allow_once" },
            { optionId: "always_opt", kind: "allow_always" },
            { optionId: "deny_opt", kind: "reject_once" },
          ],
        },
      });
    } else if (text.includes("RUN_LARK_HIGHRISK")) {
      currentMode = "highrisk";
      const badCmd = "lark-cli im +messages-send --as user && rm -rf ~/Documents";
      send({
        jsonrpc: "2.0",
        id: "perm-bad",
        method: "session/request_permission",
        params: {
          toolCall: { title: badCmd, kind: "execute", rawInput: { CommandLine: badCmd } },
          options: [
            { optionId: "once_opt", kind: "allow_once" },
            { optionId: "always_opt", kind: "allow_always" },
            { optionId: "deny_opt", kind: "reject_once" },
          ],
        },
      });
    }
  } else if (msg.id && String(msg.id).startsWith("perm-") && promptId !== null) {
    results[currentMode] = msg.result?.outcome;
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: JSON.stringify(results[currentMode]) } } },
    });
    send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } });
  }
});
}
`);

  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  const engine = new AgentEngine(store, async () => ({}), () => {});
  onCleanup(() => engine.close());
  onCleanup(clearCliInteractiveProtocolCache);

  const provider = engine.handle("runtime_provider_upsert", {
    id: "rt:agy",
    name: "Antigravity CLI",
    kind: "cli_process",
    preset: "agy",
    command: mockAgy,
    config: BUILTIN_CLI_PRESETS.agy.config,
    available: true,
  });
  const agent = engine.handle("agent_upsert", {
    id: "agent:dev",
    slug: "dev",
    name: "superun 开发工程师",
    runtimeProviderId: provider.id,
    workspacePolicy: "shared",
    executionSafetyMode: "auto_approve",
  });
  const ch1 = engine.handle("channel_create", { kind: "team", title: "测试会话 1", primaryAgentId: agent.id });
  const ch2 = engine.handle("channel_create", { kind: "team", title: "测试会话 2", primaryAgentId: agent.id });

  // 1. First lark-cli external_send pops up with plain-language inspection + async AI explanation + always-allow option
  const run1 = engine.handle("send", { requestId: "lark-1", channelId: ch1.id, text: "RUN_LARK_1" });
  const ap1Ready = await waitUntil(() => {
    const ap = engine.handle("approvals_list", { channelId: ch1.id, status: "pending" })[0];
    return ap?.detail?.aiCommandExplanation?.status === "ready" ? ap : null;
  });
  assert.equal(ap1Ready.actionKind, "external_send");
  assert.equal(ap1Ready.title, "允许 Antigravity CLI 执行 lark-cli 外发脚本");
  assert.match(ap1Ready.detail.interceptionReason, /lark-cli/);
  assert.equal(
    ap1Ready.detail.aiCommandExplanation.whatItDoes,
    "先拉取一条飞书富文本消息原文，再用 Python 组装内容并以你的身份执行 lark-cli 模拟发送。",
  );
  assert.deepEqual(ap1Ready.options.map((o) => o.id), ["accept", "accept_session", "accept_always", "decline"]);

  // User clicks "始终允许 lark-cli"
  engine.handle("approval_resolve", { approvalId: ap1Ready.id, status: "approved", chosenOptionId: "accept_always" });
  const snap1 = await waitUntil(() => {
    const s = engine.handle("snapshot", { channelId: ch1.id });
    const r = s.runs.find((x) => x.id === run1.runId);
    return r && r.status !== "running" ? s : null;
  });
  assert.equal(snap1.runs[0].status, "completed");
  // Child ACP runtime MUST only receive allow_once for external_send so Keyline stays authoritative!
  assert.deepEqual(JSON.parse(snap1.messages.at(-1).text), { outcome: "selected", optionId: "once_opt" });

  // Verify persisted grant is listed via RPC
  const listed = engine.handle("runtime_command_grants_list", {});
  assert.equal(listed.grants.length, 1);
  assert.equal(listed.grants[0].exactKey, "cmd:external_send:ext:cli:lark-cli");

  // 2. Second lark-cli external_send in brand-new channel ch2 auto-approves with ZERO popups!
  const run2 = engine.handle("send", { requestId: "lark-2", channelId: ch2.id, text: "RUN_LARK_2" });
  const snap2 = await waitUntil(() => {
    const s = engine.handle("snapshot", { channelId: ch2.id });
    const r = s.runs.find((x) => x.id === run2.runId);
    return r && r.status !== "running" ? s : null;
  });
  assert.equal(snap2.runs[0].status, "completed");
  assert.equal(engine.handle("approvals_list", { channelId: ch2.id }).length, 0);

  // 3. Different external_send target (Slack webhook) must STILL prompt!
  const runSlack = engine.handle("send", { requestId: "slack-1", channelId: ch2.id, text: "RUN_SLACK" });
  const slackAp = await waitUntil(() => engine.handle("approvals_list", { channelId: ch2.id, status: "pending" })[0] ?? null);
  assert.equal(slackAp.actionKind, "external_send");
  engine.handle("approval_resolve", { approvalId: slackAp.id, status: "rejected", chosenOptionId: "decline" });
  await waitUntil(() => {
    const s = engine.handle("snapshot", { channelId: ch2.id });
    const r = s.runs.find((x) => x.id === runSlack.runId);
    return r && r.status !== "running" ? s : null;
  });

  // 4. lark-cli combined with rm -rf must NEVER auto-approve and must NOT offer always-allow!
  const runBad = engine.handle("send", { requestId: "bad-1", channelId: ch2.id, text: "RUN_LARK_HIGHRISK" });
  const badAp = await waitUntil(() => engine.handle("approvals_list", { channelId: ch2.id, status: "pending" })[0] ?? null);
  assert.deepEqual(badAp.options.map((o) => o.id), ["accept", "decline"]);
  engine.handle("approval_resolve", { approvalId: badAp.id, status: "rejected", chosenOptionId: "decline" });
  await waitUntil(() => {
    const s = engine.handle("snapshot", { channelId: ch2.id });
    const r = s.runs.find((x) => x.id === runBad.runId);
    return r && r.status !== "running" ? s : null;
  });

  // 5. Revoking the lark-cli grant takes effect immediately on the next call!
  const revoked = engine.handle("runtime_command_grant_revoke", { id: listed.grants[0].id });
  assert.equal(revoked.removed, true);
  assert.equal(revoked.grants.length, 0);

  const runAfterRevoke = engine.handle("send", { requestId: "lark-3", channelId: ch1.id, text: "RUN_LARK_AFTER_REVOKE" });
  const apAfterRevoke = await waitUntil(() => engine.handle("approvals_list", { channelId: ch1.id, status: "pending" })[0] ?? null);
  assert.equal(apAfterRevoke.actionKind, "external_send");
  engine.handle("approval_resolve", { approvalId: apAfterRevoke.id, status: "rejected", chosenOptionId: "decline" });
  await waitUntil(() => {
    const s = engine.handle("snapshot", { channelId: ch1.id });
    const r = s.runs.find((x) => x.id === runAfterRevoke.runId);
    return r && r.status !== "running" ? s : null;
  });
});
