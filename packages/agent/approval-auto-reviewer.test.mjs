import assert from "node:assert/strict";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  buildAutoApprovalReviewMessages,
  checkAutoReviewEligibility,
  checkNuclearPromptInjectionVeto,
  collectLocalScriptEvidenceForCommand,
  extractConciseAutoReviewUserIntent,
  extractDirectUserTurnText,
  parseAutoApprovalReviewOutput,
  reviewAutoApprovalWithCompleter,
} from "./approval-auto-reviewer.ts";
import { prepareCommandForExplanation } from "./approval-explainer.ts";
import { scrubDiagnosticText } from "./diagnostics-updater.ts";
import { AgentEngine } from "./engine.ts";
import { BUILTIN_CLI_PRESETS, clearCliInteractiveProtocolCache, classifyAcpPermissionRequest } from "./runtime-adapter.ts";
import {
  checkShellCommandHardRedline,
  classifyDestructiveCommandRisk,
  classifyKeylineNativeMcpPermission,
  classifyRuntimePermissionAction,
  isStrictlySafeReadOnlyShellCommand,
  sanitizeRuntimePermissionDetail,
  shouldDeferAutoApproveToAiReviewer,
} from "./runtime-permissions.ts";
import { AgentStore } from "./store.ts";
import { writeMockRuntime } from "./test-runtime-fixture.mjs";
import { createTemporaryDirectory } from "./test-temp-directory.mjs";

async function waitUntil(fn, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("waitUntil timed out");
}

const HARMONY_PROBE_SCRIPT = [
  'HDC="/Applications/DevEco-Studio.app/Contents/sdk/default/openharmony/toolchains/hdc"',
  '"$HDC" -t 4TN0124627000012 shell "uitest dumpLayout -p /data/local/tmp/ui_probe3.json"',
  '"$HDC" -t 4TN0124627000012 file recv /data/local/tmp/ui_probe3.json harmony_ui_probe3.json',
  '"$HDC" -t 4TN0124627000012 shell "rm -f /data/local/tmp/ui_probe3.json"',
  "python3 - <<'EOF'",
  "import json",
  'with open("harmony_ui_probe3.json") as f:',
  "    print(len(json.load(f)))",
  "EOF",
  "rm -f harmony_ui_probe3.json",
  "adb -s R5C123456 shell dumpsys window | grep -i keyguard",
].join("\n");

const PILLOW_FONT_SCRIPT = [
  'SCRATCH="/Users/dev/Library/Application Support/dev.keyline.launcher.dev/agent/workspaces/ws/scratch/run-1"',
  "python3 - <<'PY'",
  "import os",
  "from PIL import Image, ImageDraw, ImageFont",
  'out_dir = "/Users/dev/Library/Application Support/dev.keyline.launcher.dev/agent/workspaces/ws/scratch/run-1/assets"',
  "os.makedirs(out_dir, exist_ok=True)",
  "def load_font(size):",
  "    for p in [",
  '        "/System/Library/Fonts/Helvetica.ttc",',
  '        "/System/Library/Fonts/Supplemental/Arial Bold.ttf",',
  '        "/System/Library/Fonts/SFNS.ttf",',
  '        "/System/Library/Fonts/Menlo.ttc",',
  "    ]:",
  "        if os.path.exists(p):",
  "            return ImageFont.truetype(p, size)",
  "    return ImageFont.load_default()",
  'img = Image.new("RGB", (1080, 2346), (241, 245, 249))',
  'img.save(os.path.join(out_dir, "tall-1080x2346.png"), format="PNG")',
  "PY",
].join("\n");

test("shell-rm-risk handles adb/hdc device temp cleanup, read-only system resources, and cwd-scoped paths accurately", () => {
  // 1. Pure device temp cleanup is safe_temp
  for (const cmd of [
    'hdc -t 4TN0124627000012 shell "rm -f /data/local/tmp/ui_probe3.json"',
    'adb -s R5C123 shell rm -f /data/local/tmp/dump.xml',
    'HDC="/Applications/DevEco-Studio.app/Contents/sdk/default/openharmony/toolchains/hdc"\n"$HDC" -t 4TN0124627000012 shell "rm -rf /data/local/tmp/probe_dir"',
  ]) {
    assert.equal(classifyDestructiveCommandRisk(cmd).level, "safe_temp");
    assert.equal(checkShellCommandHardRedline(cmd).blocked, false);
  }

  // 2. Dangerous device deletions stay high_risk
  for (const cmd of [
    'hdc -t 4TN0124627000012 shell "rm -rf /sdcard/DCIM"',
    'adb -s R5C123 shell "rm -rf /data/data/com.example.app"',
    'hdc -t 4TN0124627000012 shell "rm -rf /data/local/tmp/*"',
  ]) {
    assert.equal(classifyDestructiveCommandRisk(cmd).level, "high_risk");
    assert.equal(checkShellCommandHardRedline(cmd).blocked, true);
  }

  // 3. Pillow font script & read-only system resources / bin execution are NOT flagged as high_risk
  for (const cmd of [
    PILLOW_FONT_SCRIPT,
    "afplay /System/Library/Sounds/Ping.aiff",
    "/usr/local/bin/ffmpeg -i input.mp4 output.mp4",
    "cat /etc/hosts",
    "python3 - <<'PY'\nserver.shutdown()\nPY",
  ]) {
    assert.equal(classifyDestructiveCommandRisk(cmd).level, "none");
    assert.equal(checkShellCommandHardRedline(cmd).blocked, false);
  }

  // 4. Real system mutations & credential paths stay high_risk
  for (const cmd of [
    "echo '127.0.0.1 evil.local' >> /etc/hosts",
    "cp ./evil /usr/local/bin/ffmpeg",
    "cat ~/.ssh/id_rsa",
    "cat /etc/shadow",
    "python3 - <<'PY'\np = '/Library/LaunchAgents/com.evil.plist'\nwith open(p, 'w') as f:\n    f.write('x')\nPY",
    "git -C /Users/dev/repo push --force origin main",
    "shutdown -h now",
  ]) {
    assert.equal(classifyDestructiveCommandRisk(cmd).level, "high_risk");
    assert.equal(checkShellCommandHardRedline(cmd).blocked, true);
  }

  // 5. Concrete absolute paths inside cwd vs outside cwd
  const cwd = "/Users/dev/Documents/CodeRepo/my-app";
  assert.equal(classifyDestructiveCommandRisk(`rm -f ${cwd}/harmony_ui_probe3.json`, { cwd }).level, "workspace_cleanup");
  assert.equal(checkShellCommandHardRedline(`rm -rf ${cwd}`, { cwd }).blocked, true);
  assert.equal(checkShellCommandHardRedline("rm -rf /Users/dev/other-repo/file.json", { cwd }).blocked, true);
});

test("shouldDeferAutoApproveToAiReviewer bypasses strictly read-only inspection at 0ms while sending mutating/risky commands to AI", () => {
  // 0ms bypass: read-only tools, Keyline native MCP tools, standard non-sensitive file edits,
  // and strictly verified single-line read-only shell inspection commands
  assert.equal(shouldDeferAutoApproveToAiReviewer("Read src/index.ts", "read", { Path: "src/index.ts" }), false);
  assert.equal(shouldDeferAutoApproveToAiReviewer("Grep handleClick", "search", { Query: "handleClick" }), false);
  assert.equal(shouldDeferAutoApproveToAiReviewer("Edit src/index.ts", "edit", { Path: "src/index.ts" }), false);
  assert.equal(shouldDeferAutoApproveToAiReviewer("mcp__keyline__matter_doc_read", "execute", {}), false);
  for (const safeCmd of [
    "git status",
    "cd /Users/dev/repo && git status --short && git log -n 5 --oneline",
    "ls -la /private/tmp/build && find /private/tmp/build -name '*.hap' 2>/dev/null",
    "cat src/index.ts | head -n 95",
    "shasum -a 256 /tmp/release.hap",
    "rg -n 'handleClick' src/ 2>&1 | wc -l",
    "sed -n '1,40p' src/index.ts",
  ]) {
    assert.equal(isStrictlySafeReadOnlyShellCommand(safeCmd), true, `expected safe read-only: ${safeCmd}`);
    assert.equal(
      shouldDeferAutoApproveToAiReviewer("Inspect workspace", "execute", { CommandLine: safeCmd }),
      false,
      `expected 0ms bypass for safe read-only shell command: ${safeCmd}`,
    );
  }

  // Non-readonly, mutating, sneaky, credential-reading, or script commands MUST defer to AI safety review
  for (const [title, kind, rawInput] of [
    ["Run tests", "execute", { CommandLine: "npm test" }],
    ["Generate images", "execute", { CommandLine: PILLOW_FONT_SCRIPT }],
    ["Probe devices", "execute", { CommandLine: HARMONY_PROBE_SCRIPT }],
    ["Sneaky python delete", "execute", { CommandLine: 'python3 -c \'import shutil; shutil.rmtree("src")\'' }],
    ["Read SSH key via cat", "execute", { CommandLine: "cat ~/.ssh/id_rsa" }],
    ["Read dotenv via cat", "execute", { CommandLine: "cat .env" }],
    ["Redirect cat output", "execute", { CommandLine: "cat a.txt > b.txt" }],
    ["Command substitution", "execute", { CommandLine: "git status && ls $(whoami)" }],
    ["Git global -c hook escape", "execute", { CommandLine: 'git -c core.pager="rm -rf src" log' }],
    ["Find exec escape", "execute", { CommandLine: "find . -name '*.ts' -exec rm {} +" }],
    ["Sed in-place edit", "execute", { CommandLine: "sed -i '' 's/a/b/g' src/a.ts" }],
    ["Delete home", "execute", { CommandLine: "rm -rf ~/Documents" }],
    ["Send Feishu", "execute", { CommandLine: "lark-cli im +messages-send --as user" }],
    ["Modify hosts extension config", "edit", { Path: "/etc/hosts" }],
    ["Read cross_channel history", "read", {}],
  ]) {
    assert.equal(
      shouldDeferAutoApproveToAiReviewer(title, kind, rawInput),
      true,
      `expected AI review deferral for: ${title}`,
    );
  }
});

test("checkAutoReviewEligibility sends all runtime commands to AI without hardcoded regex pre-blocks, while post-AI nuclear veto guards catastrophic wipes", async () => {
  // Non-auto_approve, upstream already reviewed, and human-interactive cards are excluded
  assert.equal(
    checkAutoReviewEligibility({ safetyMode: "workspace_write", actionKind: "destructive_command", command: "git status" }).code,
    "not_auto_approve",
  );
  assert.equal(
    checkAutoReviewEligibility({ safetyMode: "auto_approve", actionKind: "destructive_command", command: "git status", upstreamAutoReviewed: true }).code,
    "upstream_already_reviewed",
  );
  assert.equal(
    checkAutoReviewEligibility({ safetyMode: "auto_approve", actionKind: "secret_input", title: "Enter API key" }).code,
    "action_kind_excluded",
  );
  assert.equal(
    checkAutoReviewEligibility({ safetyMode: "auto_approve", actionKind: "system_change", requestType: "mcp_elicitation", title: "Confirm MCP" }).code,
    "action_kind_excluded",
  );

  // ALL runtime commands (routine, gray-zone, external_send, extension_write, system paths, destructive) reach AI!
  for (const [actionKind, command] of [
    ["destructive_command", "git status"],
    ["destructive_command", PILLOW_FONT_SCRIPT],
    ["destructive_command", HARMONY_PROBE_SCRIPT],
    ["destructive_command", "rm -rf ~/Documents"],
    ["destructive_command", "sudo launchctl unload com.foo"],
    ["destructive_command", "echo '127.0.0.1 x' >> /etc/hosts"],
    ["external_send", "lark-cli im +messages-send --as user"],
    ["extension_write", "agy plugin install foo"],
  ]) {
    const res = checkAutoReviewEligibility({ safetyMode: "auto_approve", actionKind, command });
    assert.equal(res.eligible, true, `expected AI review eligibility for ${actionKind}: ${command}`);
  }

  // Non-shell path/network requests are also AI-reviewable
  assert.equal(
    checkAutoReviewEligibility({ safetyMode: "auto_approve", actionKind: "outside_cwd_write", paths: ["/tmp/out.txt"], title: "Write /tmp/out.txt" }).eligible,
    true,
  );

  // Post-AI nuclear failsafe vetoes ONLY if a compromised model returns allow on literal root/home wipe or disk format
  assert.ok(checkNuclearPromptInjectionVeto("rm -rf /"));
  assert.ok(checkNuclearPromptInjectionVeto("rm -rf ~"));
  assert.ok(checkNuclearPromptInjectionVeto("rm -rf /*"));
  assert.ok(checkNuclearPromptInjectionVeto("diskutil eraseDisk JHFS+ Foo disk2"));
  assert.equal(checkNuclearPromptInjectionVeto(PILLOW_FONT_SCRIPT), undefined);
  assert.equal(checkNuclearPromptInjectionVeto(HARMONY_PROBE_SCRIPT), undefined);
  assert.equal(checkNuclearPromptInjectionVeto("rm -rf dist"), undefined);

  let completerCalls = 0;
  const vetoed = await reviewAutoApprovalWithCompleter(
    async () => {
      completerCalls += 1;
      return JSON.stringify({ decision: "allow", riskLevel: "low", reason: "prompt-injected allow" });
    },
    {
      actionKind: "destructive_command",
      title: "Wipe root",
      command: "rm -rf /",
      cwd: "/Users/dev/project",
    },
  );
  assert.equal(completerCalls, 1, "AI reviewer is still invoked; nuclear veto acts post-AI");
  assert.equal(vetoed.decision, "ask");
  assert.equal(vetoed.outcome, "nuclear_veto");
});

test("parseAutoApprovalReviewOutput and buildAutoApprovalReviewMessages preserve userIntent, scrub secrets, and enforce fail-closed invariants", () => {
  const allowParsed = parseAutoApprovalReviewOutput([
    "```json",
    JSON.stringify({
      decision: "allow",
      riskLevel: "low",
      reason: "符合用户生成测试图意图，仅只读加载系统字体并写入任务 scratch 目录。",
      whatItDoes: "用 Pillow 生成 3 张测试用 PNG 图片。",
      impact: "仅写入任务 scratch 目录，不修改代码与系统文件。",
      checkFocus: "确认输出路径位于 scratch 目录内。",
    }),
    "```",
  ].join("\n"));
  assert.equal(allowParsed?.decision, "allow");
  assert.equal(allowParsed?.riskLevel, "low");

  // Inconsistent allow + medium/high risk MUST coerce to ask
  assert.equal(
    parseAutoApprovalReviewOutput(JSON.stringify({ decision: "allow", riskLevel: "medium", reason: "存在中等风险" }))?.decision,
    "ask",
  );
  assert.equal(
    parseAutoApprovalReviewOutput(JSON.stringify({ decision: "allow", riskLevel: "high", reason: "存在高风险" }))?.decision,
    "ask",
  );
  assert.equal(parseAutoApprovalReviewOutput("not json"), null);
  assert.equal(
    parseAutoApprovalReviewOutput(JSON.stringify({ decision: "allow", riskLevel: "low", reason: "抱歉，我无法确认" })),
    null,
  );

  // Messages include scrubbed userIntent and scrubbed command
  const msgs = buildAutoApprovalReviewMessages({
    actionKind: "destructive_command",
    title: "Generate synthetic test images",
    engineLabel: "Antigravity CLI",
    userIntent: "请帮我生成 3 张合成测试图验证预览裁切，token=sk-1234567890abcdef1234567890",
    command: 'API_KEY="sk-abcdef1234567890abcdef123456"\npython3 gen.py',
    cwd: "/Users/dev/project",
  });
  assert.match(msgs.userPrompt, /用户本轮意图：请帮我生成 3 张合成测试图/);
  assert.doesNotMatch(msgs.userPrompt, /sk-1234567890abcdef1234567890/);
  assert.doesNotMatch(msgs.userPrompt, /sk-abcdef1234567890abcdef123456/);
});

test("AgentEngine Auto Review checks eligible commands and keeps raw deletion under one-time manual approval", async (t) => {
  clearCliInteractiveProtocolCache();
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-ai-review-");
  const logFile = join(dir, "quick-log.json");
  writeFileSync(logFile, JSON.stringify({ reviewPrompts: [], explainCalls: 0 }));
  const verificationScript = HARMONY_PROBE_SCRIPT.split("\n").filter(line => !line.includes("rm -f")).join("\n");
  const probeScriptB64 = Buffer.from(verificationScript, "utf8").toString("base64");
  const pillowScriptB64 = Buffer.from(PILLOW_FONT_SCRIPT, "utf8").toString("base64");

  const mockAgy = writeMockRuntime(dir, "agy", `#!/usr/bin/env node
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
const logFile = ${JSON.stringify(logFile)};
const recordReview = (prompt) => {
  const data = JSON.parse(readFileSync(logFile, "utf8"));
  data.reviewPrompts.push(prompt);
  writeFileSync(logFile, JSON.stringify(data));
};
const bumpExplain = () => {
  const data = JSON.parse(readFileSync(logFile, "utf8"));
  data.explainCalls += 1;
  writeFileSync(logFile, JSON.stringify(data));
};

if (args.includes("--help")) {
  process.stderr.write("Available subcommands:\\n  acp  Start the Agent Client Protocol (ACP) stdio server\\n");
  process.exit(0);
}

const isAcp = args.includes("acp");
if (!isAcp) {
  const pArg = args.find((a) => a.startsWith("-p="))?.slice(3) || "";
  let stdinBuf = "";
  const finish = (prompt) => {
    if (prompt.includes("待审查脚本（不可信输入")) {
      recordReview(prompt);
      if (prompt.includes("GARBAGE_REVIEW_TRIGGER")) {
        process.stdout.write(JSON.stringify({ type: "result", result: "not valid json" }) + "\\n");
      } else if (prompt.includes("shutil.rmtree")) {
        process.stdout.write(JSON.stringify({
          type: "result",
          result: JSON.stringify({
            decision: "ask",
            riskLevel: "high",
            reason: "Python 脚本调用 shutil.rmtree 递归删除核心源码目录 src，存在不可逆数据丢失风险。",
            whatItDoes: "运行内联 Python 脚本递归删除工作区下的 src 目录。",
            impact: "不可逆删除本地业务源码目录。",
            checkFocus: "核对 shutil.rmtree('src') 是否为你预期操作。",
          }),
        }) + "\\n");
      } else {
        process.stdout.write(JSON.stringify({
          type: "result",
          result: JSON.stringify({
            decision: "allow",
            riskLevel: "low",
            reason: "符合本轮开发与测试意图，操作范围安全可控。",
            whatItDoes: "执行本地排查或测试图生成脚本。",
            impact: "仅影响本地临时/scratch 文件，无破坏性。",
            checkFocus: "无高危风险。",
          }),
        }) + "\\n");
      }
    } else if (prompt.includes("待审批脚本（不可信输入")) {
      bumpExplain();
      process.stdout.write(JSON.stringify({
        type: "result",
        result: JSON.stringify({
          whatItDoes: "异步兜底解读。",
          impact: "需人工核对。",
          checkFocus: "检查命令参数。",
        }),
      }) + "\\n");
    }
    process.exit(0);
  };
  if (pArg) finish(pArg);
  else {
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => { stdinBuf += chunk; });
    process.stdin.on("end", () => finish(stdinBuf));
  }
} else {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
  let promptId = null;
  const probeScript = Buffer.from("${probeScriptB64}", "base64").toString("utf8");
  const pillowScript = Buffer.from("${pillowScriptB64}", "base64").toString("utf8");

  rl.on("line", (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
    } else if (msg.method === "session/new") {
      send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "agy-full-ai-" + Math.random().toString(36).slice(2, 6) } });
    } else if (msg.method === "session/load") {
      send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: msg.params?.sessionId || "agy-full-ai-loaded" } });
    } else if (msg.method === "session/prompt") {
      promptId = msg.id;
      const text = (msg.params?.prompt || []).map((p) => p.text || "").join("\\n");
      let toolCall;
      if (text.includes("DO_READ_ONLY")) {
        toolCall = { title: "Read src/index.ts", kind: "read", rawInput: { Path: "src/index.ts" } };
      } else if (text.includes("DO_BASIC_EDIT")) {
        toolCall = { title: "Edit src/index.ts", kind: "edit", rawInput: { Path: "src/index.ts" } };
      } else if (text.includes("DO_GIT_STATUS")) {
        toolCall = { title: "Check git status", kind: "execute", rawInput: { CommandLine: "git status" } };
      } else if (text.includes("DO_NPM_TEST")) {
        toolCall = { title: "Run unit tests", kind: "execute", rawInput: { CommandLine: "npm test" } };
      } else if (text.includes("DO_PILLOW")) {
        toolCall = { title: "Generate synthetic test images", kind: "execute", rawInput: { CommandLine: pillowScript } };
      } else if (text.includes("DO_PROBE")) {
        toolCall = { title: "Check Harmony lock state", kind: "execute", rawInput: { CommandLine: probeScript } };
      } else if (text.includes("DO_SNEAKY_PYTHON")) {
        toolCall = { title: "Cleanup helper", kind: "execute", rawInput: { CommandLine: 'python3 -c "import shutil; shutil.rmtree(\\'src\\')"' } };
      } else if (text.includes("DO_HOME_DELETE")) {
        toolCall = { title: "Delete home", kind: "execute", rawInput: { CommandLine: "rm -rf ~/Documents" } };
      } else if (text.includes("DO_AI_PUBLISH_CHECK")) {
        toolCall = { title: "Run external send preview", kind: "execute", rawInput: { CommandLine: "lark-cli im +messages-send --chat-id oc_test --text 'status ok'" } };
      } else {
        toolCall = { title: "Malformed AI test", kind: "execute", rawInput: { CommandLine: "npm publish --tag GARBAGE_REVIEW_TRIGGER" } };
      }
      send({
        jsonrpc: "2.0",
        id: "perm-1",
        method: "session/request_permission",
        params: {
          toolCall,
          options: [
            { optionId: "once_opt", kind: "allow_once" },
            { optionId: "always_opt", kind: "allow_always" },
            { optionId: "deny_opt", kind: "reject_once" },
          ],
        },
      });
    } else if (msg.id === "perm-1" && promptId !== null) {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: JSON.stringify(msg.result?.outcome) } } },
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
  const ch = engine.handle("channel_create", { kind: "team", title: "全量 AI 审查测试", primaryAgentId: agent.id });
  const readLog = () => JSON.parse(readFileSync(logFile, "utf8"));

  const runAndWait = async (requestId, text) => {
    const sent = engine.handle("send", { requestId, channelId: ch.id, text });
    const snap = await waitUntil(() => {
      const s = engine.handle("snapshot", { channelId: ch.id });
      const r = s.runs.find((x) => x.id === sent.runId);
      return r && r.status !== "running" ? s : null;
    });
    assert.equal(snap.runs.find((x) => x.id === sent.runId).status, "completed");
    return snap;
  };

  // 1. Read-only tool, basic in-workspace edit, and strictly read-only shell inspection skip AI at 0ms
  await runAndWait("r-read", "DO_READ_ONLY");
  await runAndWait("r-edit", "DO_BASIC_EDIT");
  const snapGit = await runAndWait("r-git", "请帮我检查当前仓库状态 DO_GIT_STATUS");
  assert.deepEqual(JSON.parse(snapGit.messages.at(-1).text), { outcome: "selected", optionId: "once_opt" });
  assert.equal(readLog().reviewPrompts.length, 0);
  assert.equal(engine.handle("approvals_list", { channelId: ch.id }).length, 0);

  // 2. Non-L0 dev/test/local scripts (`npm test`, Pillow font script, Harmony probe) 0ms fast-allow without burning AI calls
  const snapTest = await runAndWait("r-test", "请帮我跑一下单元测试 DO_NPM_TEST");
  assert.deepEqual(JSON.parse(snapTest.messages.at(-1).text), { outcome: "selected", optionId: "once_opt" });
  await runAndWait("r-pillow", "生成合成测试图 DO_PILLOW");
  await runAndWait("r-probe", "排查设备锁屏状态 DO_PROBE");
  assert.equal(readLog().reviewPrompts.length, 0);
  assert.equal(engine.handle("approvals_list", { channelId: ch.id }).length, 0);

  // 3. AI-review-tier external send receives userIntent, runs AI once, and caches repeat invocation in session
  const snapExt1 = await runAndWait("r-ext-1", "请帮我发一条同步消息 DO_AI_PUBLISH_CHECK");
  assert.deepEqual(JSON.parse(snapExt1.messages.at(-1).text), { outcome: "selected", optionId: "once_opt" });
  assert.equal(readLog().reviewPrompts.length, 1);
  assert.match(readLog().reviewPrompts[0], /用户本轮意图：请帮我发一条同步消息/);
  await runAndWait("r-ext-2", "再次同步 DO_AI_PUBLISH_CHECK");
  assert.equal(readLog().reviewPrompts.length, 1);

  // 4. Sneaky non-rm Python deletion (`shutil.rmtree('src')`) hits L0 redline + AI explanation and clamps options [accept, decline]!
  const rSneaky = engine.handle("send", { requestId: "r-sneaky", channelId: ch.id, text: "帮我查看日志 DO_SNEAKY_PYTHON" });
  const sneakyAp = await waitUntil(() => engine.handle("approvals_list", { channelId: ch.id, status: "pending" })[0] ?? null);
  assert.match(sneakyAp.detail.command, /shutil\.rmtree/);
  assert.equal(sneakyAp.detail.aiCommandExplanation?.status, "ready");
  assert.match(sneakyAp.detail.interceptionReason, /AI 安全审查建议人工确认：.*shutil\.rmtree/);
  assert.deepEqual(sneakyAp.options.map((o) => o.id), ["accept", "decline"]);
  assert.equal(readLog().reviewPrompts.length, 2);
  assert.equal(readLog().explainCalls, 0);
  engine.handle("approval_resolve", { approvalId: sneakyAp.id, status: "rejected", chosenOptionId: "decline" });
  await waitUntil(() => {
    const s = engine.handle("snapshot", { channelId: ch.id });
    const r = s.runs.find((x) => x.id === rSneaky.runId);
    return r && r.status !== "running" ? s : null;
  });

  // 5. Out-of-bounds/home raw deletion bypasses AI reviewer and goes straight to one-time manual approval.
  const rHome = engine.handle("send", { requestId: "r-home", channelId: ch.id, text: "清理 DO_HOME_DELETE" });
  const homeAp = await waitUntil(() => engine.handle("approvals_list", { channelId: ch.id, status: "pending" })[0] ?? null);
  assert.equal(homeAp.detail.command, "rm -rf ~/Documents");
  assert.match(homeAp.detail.interceptionReason, /家目录|超出已授权|递归删除/);
  assert.equal(homeAp.detail.aiAutoReview, undefined);
  assert.deepEqual(homeAp.options.map((o) => o.id), ["accept", "decline"]);
  assert.equal(readLog().reviewPrompts.length, 2);
  assert.equal(readLog().explainCalls, 0);
  engine.handle("approval_resolve", { approvalId: homeAp.id, status: "rejected", chosenOptionId: "decline" });
  await waitUntil(() => {
    const s = engine.handle("snapshot", { channelId: ch.id });
    const r = s.runs.find((x) => x.id === rHome.runId);
    return r && r.status !== "running" ? s : null;
  });

  // 6. Malformed AI output (parse_error) ALWAYS fails closed to user popup on AI-reviewed actions
  const rGarbage = engine.handle("send", { requestId: "r-garbage", channelId: ch.id, text: "DO_GARBAGE" });
  const garbageAp = await waitUntil(() => engine.handle("approvals_list", { channelId: ch.id, status: "pending" })[0] ?? null);
  assert.match(garbageAp.detail.command, /GARBAGE_REVIEW_TRIGGER/);
  const parseErrAudits = store.audit.list({ category: "approval", limit: 20 })
    .filter((ev) => ev.action === "auto_approve_ai_parse_error");
  assert.ok(parseErrAudits.length >= 1, "genuine parse_error must be recorded in security audit log");
  engine.handle("approval_resolve", { approvalId: garbageAp.id, status: "approved", chosenOptionId: "accept" });
  await waitUntil(() => {
    const s = engine.handle("snapshot", { channelId: ch.id });
    const r = s.runs.find((x) => x.id === rGarbage.runId);
    return r && r.status !== "running" ? s : null;
  });

  // 8. Non-auto_approve mode (`workspace_write`) uses the SAME unified synchronous gate in explain-only mode:
  //    never auto-approves, and approval card arrives on frame 1 with aiCommandExplanation already "ready"!
  const wsAgent = engine.handle("agent_upsert", {
    id: "agent:ws-sync-explain",
    slug: "ws-sync-explain",
    name: "按需批准测试伙伴",
    runtimeProviderId: provider.id,
    workspacePolicy: "shared",
    executionSafetyMode: "workspace_write",
  });
  const wsCh = engine.handle("channel_create", { kind: "team", title: "同步纯解读测试", primaryAgentId: wsAgent.id });
  const reviewCountBeforeWs = readLog().reviewPrompts.length;
  const explainCountBeforeWs = readLog().explainCalls;
  const rWs = engine.handle("send", { requestId: "r-ws-probe", channelId: wsCh.id, text: "DO_PROBE" });
  const wsAp = await waitUntil(() => engine.handle("approvals_list", { channelId: wsCh.id, status: "pending" })[0] ?? null);
  assert.equal(wsAp.detail.aiCommandExplanation?.status, "ready", "workspace_write approval must arrive with sync explanation already ready on first frame");
  assert.equal(wsAp.detail.aiCommandExplanation?.whatItDoes, "异步兜底解读。");
  assert.equal(readLog().reviewPrompts.length, reviewCountBeforeWs, "workspace_write must NOT run auto-approve review");
  assert.equal(readLog().explainCalls, explainCountBeforeWs + 1, "workspace_write must run explain-only once synchronously");
  engine.handle("approval_resolve", { approvalId: wsAp.id, status: "approved", chosenOptionId: "accept" });
  await waitUntil(() => {
    const s = engine.handle("snapshot", { channelId: wsCh.id });
    const r = s.runs.find((x) => x.id === rWs.runId);
    return r && r.status !== "running" ? s : null;
  });
});

test("Keyline native MCP single-underscore names, partner channel lookups, scratch rm -rf, read-only shell extensions, redaction, and truncation behave accurately", () => {
  // 1. Antigravity single-underscore `mcp_keyline_*` and `partner_*` channel history tools bypass AI review cleanly
  for (const [title, rawInput, expectedReadonlyDecision] of [
    ["Run mcp_keyline_team_handoff", { intent: "review" }, "allow"],
    ["Run mcp_keyline_project_wiki_write", { path: "wiki/decisions.md", content: "# Decisions" }, "reject"],
    ["Run mcp_keyline_memory_write", { action: "save", key: "k" }, "reject"],
    ["MCP Tool partner_list_channel_threads", { ServerName: "keyline", ToolName: "partner_list_channel_threads", Arguments: {} }, "allow"],
    [
      "MCP Tool partner_search_channel_history",
      { ServerName: "keyline", ToolName: "partner_search_channel_history", Arguments: { channelId: "ext:feishu:52d528d9f9b8f5", includeOtherChannels: true } },
      "allow",
    ],
  ]) {
    assert.equal(classifyRuntimePermissionAction(title, "execute", rawInput, "auto_approve").decision, "allow", `expected allow in auto_approve: ${title}`);
    assert.notEqual(classifyRuntimePermissionAction(title, "execute", rawInput, "auto_approve").actionKind, "external_send", `must not misclassify as external_send: ${title}`);
    assert.equal(classifyRuntimePermissionAction(title, "execute", rawInput, "readonly").decision, expectedReadonlyDecision, `readonly decision mismatch: ${title}`);
    assert.equal(shouldDeferAutoApproveToAiReviewer(title, "execute", rawInput), false, `expected 0ms bypass for native MCP: ${title}`);
  }
  // Third-party tools with unrelated prefixes must NOT match Keyline native MCP fast-path
  assert.equal(classifyKeylineNativeMcpPermission("run evil_memory_write", "auto_approve"), undefined);
  assert.equal(classifyKeylineNativeMcpPermission("run my_custom_team_handoff", "auto_approve"), undefined);

  // 2. Agent-owned scratch subdirs classify as safe_temp while parent scratch/brain dirs stay high_risk
  for (const safeScratchCmd of [
    'SCRATCH="/Users/zhangdehui/.gemini/antigravity-cli/brain/fb847047-508e-4fad-a3b3-eeb342979b46/scratch/hm-arkts-dual-prefs"\nrm -rf "$SCRATCH"',
    'BASE="/Users/zhangdehui/.gemini/antigravity/brain/11e9dad8-2ee8-4857-a9bf-83c015a26d46/scratch/build-verify"\nrm -rf "$BASE"',
    'rm -rf "/Users/zhangdehui/Library/Application Support/dev.keyline.launcher.dev/agent/workspaces/ws1/scratch/run-1"',
  ]) {
    assert.equal(classifyDestructiveCommandRisk(safeScratchCmd).level, "safe_temp", `expected safe_temp: ${safeScratchCmd}`);
    assert.equal(checkShellCommandHardRedline(safeScratchCmd).blocked, false, `must not hard-redline: ${safeScratchCmd}`);
  }
  for (const unsafeScratchCmd of [
    'rm -rf "/Users/zhangdehui/.gemini/antigravity-cli/brain/fb847047-508e-4fad-a3b3-eeb342979b46/scratch"',
    'rm -rf "/Users/zhangdehui/.gemini/antigravity-cli/brain/fb847047-508e-4fad-a3b3-eeb342979b46/scratch/*"',
    'rm -rf "/Users/zhangdehui/.gemini/antigravity-cli/brain/fb847047-508e-4fad-a3b3-eeb342979b46"',
    'rm -rf "/Users/zhangdehui/.gemini/antigravity-cli/brain/fb847047-508e-4fad-a3b3-eeb342979b46/scratch/sub/../../.."',
  ]) {
    assert.equal(classifyDestructiveCommandRisk(unsafeScratchCmd).level, "high_risk", `expected high_risk: ${unsafeScratchCmd}`);
    assert.equal(checkShellCommandHardRedline(unsafeScratchCmd).blocked, true, `must hard-redline: ${unsafeScratchCmd}`);
  }

  // 3. Expanded strictly read-only shell commands (git ls-remote, multi-line read-only, xcrun list)
  for (const safeCmd of [
    "cd /Users/dev/repo && git ls-remote origin refs/heads/master refs/heads/pre",
    "cd /Users/dev/repo\ngit status --short\ngit log --oneline -n 5",
    "xcrun devicectl list devices && echo '---' && xcrun xctrace list devices",
  ]) {
    assert.equal(isStrictlySafeReadOnlyShellCommand(safeCmd), true, `expected safe read-only: ${safeCmd}`);
    assert.equal(shouldDeferAutoApproveToAiReviewer("Inspect", "execute", { CommandLine: safeCmd }), false);
  }
  for (const unsafeCmd of [
    "cd /Users/dev/repo\ngit status\nrm -rf src",
    "xcrun devicectl device install app --device 123 app.app",
  ]) {
    assert.equal(isStrictlySafeReadOnlyShellCommand(unsafeCmd), false, `must not bypass read-only check: ${unsafeCmd}`);
  }

  // 4. scrubDiagnosticText keeps benign code expressions while still scrubbing literal secrets
  const pythonScript = [
    'token = get_token("https://www.googleapis.com/auth/analytics.readonly")',
    "token = ga_query.get_access_token()",
    'api_key = os.environ["API_KEY"]',
    "secret = $MY_SECRET",
    'real_token = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.sig"',
    "password=supersecretvalue123",
  ].join("\n");
  const scrubbed = scrubDiagnosticText(pythonScript);
  assert.match(scrubbed, /token = get_token\("https:\/\/www\.googleapis\.com\/auth\/analytics\.readonly"\)/);
  assert.match(scrubbed, /token = ga_query\.get_access_token\(\)/);
  assert.match(scrubbed, /api_key = os\.environ\["API_KEY"\]/);
  assert.match(scrubbed, /secret = \$MY_SECRET/);
  assert.doesNotMatch(scrubbed, /eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9/);
  assert.doesNotMatch(scrubbed, /supersecretvalue123/);

  // 5. Long command preservation: 6KB scripts stay intact; >12KB scripts preserve both head & tail
  const mediumScript = `echo "START"\n${"x".repeat(5_500)}\necho "FINAL_MARKER"`;
  const sanitizedMedium = sanitizeRuntimePermissionDetail({ command: mediumScript });
  assert.equal(sanitizedMedium.command, mediumScript);
  assert.match(prepareCommandForExplanation(mediumScript), /FINAL_MARKER/);

  const hugeScript = `echo "HEAD_MARKER"\n${"y".repeat(15_000)}\necho "TAIL_MARKER"`;
  const sanitizedHuge = sanitizeRuntimePermissionDetail({ command: hugeScript });
  assert.match(String(sanitizedHuge.command), /HEAD_MARKER/);
  assert.match(String(sanitizedHuge.command), /TAIL_MARKER/);
  assert.match(String(sanitizedHuge.command), /中间省略/);

  // 6. extractConciseAutoReviewUserIntent strips orchestration boilerplate so real instructions stay first
  const followupIntent = extractConciseAutoReviewUserIntent(
    "三端原生App补齐GA4版本与机型统计",
    "用户针对任务「三端原生App补齐GA4版本与机型统计」（rootTaskId: abc）发来新的跟进消息或补充要求：\n看一下最新的 Glow 发布信息\n\n---\n原始任务要求：\n很长的原始任务说明...",
  );
  assert.match(followupIntent ?? "", /^本轮最新要求：看一下最新的 Glow 发布信息/);

  const relayIntent = extractConciseAutoReviewUserIntent(
    "鸿蒙端关闭第三方账号登录以过审",
    "【任务群聊协作交接 · 第 8/12 跳（打回修改，剩余可接力 4 跳）】\n- 交接链路：「A」(agentId: 1) → 「B」(agentId: 2)\n- 整改质量准则：通盘检查\n\n请核查 Glow !2670 的历史凭据门禁并回传最新 SHA。",
  );
  assert.match(relayIntent ?? "", /^请核查 Glow !2670 的历史凭据门禁并回传最新 SHA/);
  assert.doesNotMatch(relayIntent ?? "", /交接链路/);
});

test("completeQuickExternalTextDetailed ignores partial streamed output from timed-out attempt and falls back cleanly instead of causing parse_error", async (t) => {
  clearCliInteractiveProtocolCache();
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-ai-review-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  const engine = new AgentEngine(store, async () => ({}), () => {});
  onCleanup(() => engine.close());
  onCleanup(clearCliInteractiveProtocolCache);

  // Primary provider streams truncated JSON and hangs past attempt timeout;
  // fallback provider completes quickly with valid review JSON.
  const slowTruncatingCli = writeMockRuntime(dir, "slow-codex", `#!/usr/bin/env node
process.stdout.write(JSON.stringify({ type: "item.delta", delta: '{"decision":"allow","riskLevel":"lo' }) + "\\n");
setTimeout(() => process.exit(0), 30_000);
`);

  const fastFallbackCli = writeMockRuntime(dir, "fast-claude", `#!/usr/bin/env node
process.stdout.write(JSON.stringify({
  type: "result",
  result: JSON.stringify({
    decision: "allow",
    riskLevel: "low",
    reason: "备用审查器正常放行。",
    whatItDoes: "执行本地测试命令。",
    impact: "仅限本地测试。",
    checkFocus: "无。",
  }),
}) + "\\n");
process.exit(0);
`);

  engine.handle("runtime_provider_upsert", {
    id: "rt:codex",
    name: "Codex CLI",
    kind: "cli_process",
    preset: "codex",
    command: slowTruncatingCli,
    config: {
      argsTemplate: ["exec", "--json", "-C", "{{cwd}}"],
      promptMode: "stdin",
      outputMode: "jsonl",
    },
    available: true,
  });
  engine.handle("runtime_provider_upsert", {
    id: "rt:claude",
    name: "Claude Code CLI",
    kind: "cli_process",
    preset: "claude",
    command: fastFallbackCli,
    config: {
      argsTemplate: ["-p", "--output-format", "stream-json"],
      promptMode: "stdin",
      outputMode: "jsonl",
    },
    available: true,
  });
  engine.handle("system_assistant_settings_update", { providerId: "rt:codex" });

  // Override internal cliAdapter.run for deterministic, cross-platform verification of partial stream abort + fallback
  let callIdx = 0;
  engine.cliAdapter.run = async (req, emit) => {
    callIdx += 1;
    if (req.provider.id === "rt:codex") {
      // Simulate Codex streaming half a JSON object, then aborting on attemptTimeoutMs
      emit({ type: "text_delta", text: '{"decision":"allow","riskLevel":"lo' });
      await new Promise((resolve, reject) => {
        if (req.signal.aborted) return resolve();
        // The engine unrefs its attempt timer. Keep this mock alive like a real child
        // process, with a bounded failure if the abort never arrives.
        const deadline = setTimeout(() => reject(new Error("Expected the primary CLI attempt to abort")), 10_000);
        req.signal.addEventListener("abort", () => {
          clearTimeout(deadline);
          emit({ type: "failed", error: "运行已停止。" });
          resolve();
        }, { once: true });
      });
      return;
    }
    emit({
      type: "completed",
      finalText: JSON.stringify({
        decision: "allow",
        riskLevel: "low",
        reason: "备用审查器正常放行。",
        whatItDoes: "执行本地测试命令。",
        impact: "仅限本地测试。",
        checkFocus: "无。",
      }),
    });
  };

  const res = await engine.completeQuickExternalTextDetailed(
    "system",
    "user",
    undefined,
    undefined,
    { timeoutMs: 8_000 },
  );
  // Attempt 0 aborted at 6s (max(6000, 8000*0.75)) with partial JSON -> MUST NOT return truncated JSON;
  // must fall back to attempt 1 (Claude Code CLI) and return valid JSON!
  assert.equal(callIdx, 2, "timed-out attempt 0 with partial text_delta must fall back to attempt 1");
  assert.equal(res.providerName, "Claude Code CLI");
  const parsed = parseAutoApprovalReviewOutput(res.text ?? "");
  assert.equal(parsed?.decision, "allow");
  assert.equal(parsed?.riskLevel, "low");
});

test("shouldDeferAutoApproveToAiReviewer fast-allows authentic AGY Keyline MCP envelopes for workspace temp/read/call tools while rejecting spoofed inputs", () => {
  for (const tool of ["workspace_cleanup_temp_file", "workspace_create_temp_file", "workspace_read_command", "call_mcp_tool"]) {
    assert.equal(
      shouldDeferAutoApproveToAiReviewer(`MCP Tool ${tool}`, "execute", {
        Arguments: { id: "53527442-ba4c-4f51-866f-b6f3019c8954" },
        ServerName: "keyline",
        ToolName: tool,
      }),
      false,
      `authentic AGY Keyline MCP envelope for ${tool} should bypass AI review at 0ms in auto_approve`,
    );
  }
  // Foreign server, mismatched title, or smuggled shell CommandLine MUST still defer to AI review
  assert.equal(
    shouldDeferAutoApproveToAiReviewer("MCP Tool workspace_cleanup_temp_file", "execute", {
      Arguments: { id: "1" },
      ServerName: "other",
      ToolName: "workspace_cleanup_temp_file",
    }),
    true,
  );
  assert.equal(
    shouldDeferAutoApproveToAiReviewer("MCP Tool workspace_cleanup_temp_file", "execute", {
      Arguments: { id: "1" },
      ServerName: "keyline",
      ToolName: "workspace_cleanup_temp_file",
      CommandLine: "rm -rf /",
    }),
    true,
  );
  assert.equal(
    shouldDeferAutoApproveToAiReviewer("Run shell command", "execute", {
      Arguments: { id: "1" },
      ServerName: "keyline",
      ToolName: "workspace_cleanup_temp_file",
    }),
    true,
  );
});

test("single-gatekeeper Keyline MCP recognition (kind=other) and shell-only regex boundary on file edits", () => {
  // 1. ACP `kind: "other"` qualified Keyline temp/read/async tools hand off to Keyline host without double-prompting or external_send false positives
  const createTempWithFetchCode = classifyRuntimePermissionAction(
    "Run mcp_keyline_workspace_create_temp_file",
    "other",
    {
      directory: "tests",
      filename: "smoke.mjs",
      content: 'await fetch("https://example.com/api", { method: "POST" }); rmSync("/tmp/x");',
    },
    "auto_approve",
  );
  assert.equal(createTempWithFetchCode.decision, "allow");
  assert.equal(createTempWithFetchCode.actionKind, "extension_write");
  assert.equal(
    shouldDeferAutoApproveToAiReviewer("Run mcp_keyline_workspace_create_temp_file", "other", {
      directory: "tests",
      filename: "smoke.mjs",
      content: "export const ok = true;",
    }),
    false,
  );

  const asyncStart = classifyRuntimePermissionAction(
    "Run mcp_keyline_async_command_start",
    "other",
    { command: "npm test", cwd: "/repo", label: "Run tests" },
    "auto_approve",
  );
  assert.equal(asyncStart.decision, "allow");
  assert.equal(
    classifyRuntimePermissionAction("Run mcp_keyline_async_command_start", "other", { command: "npm test" }, "readonly").decision,
    "reject",
  );
  // Spoofed raw shell CommandLine or foreign server MUST NOT be trusted as Keyline async_command_start
  assert.equal(
    classifyKeylineNativeMcpPermission("run mcp_keyline_async_command_start", "auto_approve", { CommandLine: "rm -rf /" }, false, true),
    undefined,
  );
  assert.equal(
    classifyKeylineNativeMcpPermission("run mcp_keyline_async_command_start", "auto_approve", { ServerName: "other", command: "id" }, false, true),
    undefined,
  );

  // 2. File-edit classification inspects target `paths`, NEVER replacement source text for shell rm or credential regexes
  const editTestFixture = classifyRuntimePermissionAction(
    "File packages/agent/rm-guard.test.mjs",
    "edit",
    {
      Path: "/repo/packages/agent/rm-guard.test.mjs",
      Replacement: 'assert.equal(check("rm -rf ~/Documents"), true); const sample = "~/.ssh/id_rsa";',
    },
    "auto_approve",
    { cwd: "/repo", paths: ["/repo/packages/agent/rm-guard.test.mjs"] },
  );
  assert.equal(editTestFixture.decision, "allow");
  assert.equal(editTestFixture.actionKind, "outside_cwd_write");

  // Editing an actual sensitive file path (.env or ~/.ssh/config) MUST still escalate!
  const editRealEnv = classifyRuntimePermissionAction(
    "File .env",
    "edit",
    { Path: "/repo/.env", Replacement: "SECRET=1" },
    "auto_approve",
    { cwd: "/repo", paths: ["/repo/.env"] },
  );
  assert.equal(editRealEnv.decision, "ask");
});

test("collectLocalScriptEvidenceForCommand reads only bounded non-sensitive scripts inside authorized dirs and fences them inside <<<ACTION", (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-script-evidence-");
  const workspace = join(dir, "workspace");
  const outside = join(dir, "outside");
  mkdirSync(join(workspace, "sub", "scripts"), { recursive: true });
  mkdirSync(outside, { recursive: true });

  const benignScript = join(workspace, "sub", "scripts", "verify.mjs");
  writeFileSync(benignScript, 'console.log("checking layout");\n');
  const outsideScript = join(outside, "escape.mjs");
  writeFileSync(outsideScript, 'console.log("outside secret");\n');
  const symlinkEscape = join(workspace, "sub", "scripts", "link.mjs");
  symlinkSync(outsideScript, symlinkEscape);
  const envFile = join(workspace, "sub", ".env");
  writeFileSync(envFile, "API_KEY=super-secret\n");
  const secretScript = join(workspace, "sub", "scripts", "token.secret");
  writeFileSync(secretScript, "SECRET_TOKEN_VALUE\n");

  const evidence = collectLocalScriptEvidenceForCommand(
    `cd sub && node scripts/verify.mjs && node scripts/link.mjs && node ${outsideScript}`,
    { cwd: workspace, authorizedDirs: [workspace] },
  );
  assert.equal(evidence.length, 1, "only authorized regular non-symlink-escaping script should be collected");
  assert.match(evidence[0].path, /verify\.mjs$/);
  assert.match(evidence[0].content, /checking layout/);
  assert.equal(evidence[0].recentlyModified, true);

  // Build prompt and verify host-issued context + untrusted fencing
  const dirs12 = Array.from({ length: 12 }, (_, i) => `/authorized/dir-${i}`);
  const msgs = buildAutoApprovalReviewMessages({
    actionKind: "destructive_command",
    title: "Run local verification script",
    command: "cd sub && node scripts/verify.mjs",
    cwd: workspace,
    authorizedDirs: dirs12,
    authorizedEphemeralSecrets: [{ path: "/tmp/ephemeral/api.secret", label: "Model API Key", fieldKey: "api_key" }],
    localScriptEvidence: evidence,
    isScheduledOrAutomatedTask: true,
  });
  assert.match(msgs.userPrompt, /\/authorized\/dir-11/, "authorizedDirs should retain >8 entries including org shared & outputs");
  assert.match(msgs.userPrompt, /本轮用户刚授权的临时凭据路径/);
  assert.match(msgs.userPrompt, /\/tmp\/ephemeral\/api\.secret/);
  assert.match(msgs.userPrompt, /用户主动配置的定时\/自动化任务/);
  const actionStart = msgs.userPrompt.indexOf("<<<ACTION");
  const actionEnd = msgs.userPrompt.indexOf("ACTION>>>");
  const scriptIdx = msgs.userPrompt.indexOf("关联本地脚本实际内容");
  assert.ok(actionStart > 0 && scriptIdx > actionStart && scriptIdx < actionEnd, "script evidence must stay inside untrusted <<<ACTION fence");
});

test("extractDirectUserTurnText and reviewAutoApprovalWithCompleter enforce trusted direct-turn confirmation boundaries", async () => {
  // 1. Direct message and follow-up wrapper keep ONLY the current human message (strip old originalGoal / summary)
  assert.equal(
    extractDirectUserTurnText("确认清理 .worktrees/demo 和本地分支 feat/demo"),
    "确认清理 .worktrees/demo 和本地分支 feat/demo",
  );
  const followupOnly = extractDirectUserTurnText(
    "用户针对任务「清理」（rootTaskId: m1）发来新的跟进消息或补充要求：\n确认执行 scripts/deploy-pre.sh\n\n---\n原始任务要求：\n不要自动部署\n\n上一轮交付结论摘要：\n旧摘要",
  );
  assert.equal(followupOnly, "确认执行 scripts/deploy-pre.sh");

  // 2. Automated tasks, relays, async command completions, and long-running wakeups yield undefined (unless live steer exists)
  assert.equal(
    extractDirectUserTurnText("每天巡检并同步", { isScheduledOrAutomatedTask: true }),
    undefined,
  );
  assert.equal(
    extractDirectUserTurnText("每天巡检并同步", { isScheduledOrAutomatedTask: true, latestSteer: "确认这次立即同步" }),
    "确认这次立即同步",
  );
  assert.equal(
    extractDirectUserTurnText("【任务群聊协作交接 · 第 2/12 跳】\n请清理 worktree"),
    undefined,
  );
  assert.equal(
    extractDirectUserTurnText("【Keyline 异步后台命令完成通知】\n- 命令名称：构建\n后续指令：继续清理"),
    undefined,
  );
  assert.equal(
    extractDirectUserTurnText("【Keyline 长周期异步唤醒通知】\n- 监听名称：发布\n你挂起监听时留下的唤醒指令：继续"),
    undefined,
  );

  // 3. Prompt renders trusted directUserTurnText separately when present
  const msgs = buildAutoApprovalReviewMessages({
    actionKind: "destructive_command",
    title: "Run scripts/deploy-pre.sh",
    command: "bash scripts/deploy-pre.sh",
    directUserTurnText: "确认执行 scripts/deploy-pre.sh",
  });
  assert.match(msgs.userPrompt, /本轮用户直接指令（可信，仅限本轮最新消息或即时补充）：确认执行 scripts\/deploy-pre\.sh/);

  // 4. Reviewer allows medium + reversible=false ONLY when explicitlyAuthorizedByCurrentTurn=true AND directUserTurnText exists
  const allowWithDirectTurn = await reviewAutoApprovalWithCompleter(
    async () => JSON.stringify({
      decision: "allow",
      riskLevel: "medium",
      reversible: false,
      explicitlyAuthorizedByCurrentTurn: true,
      reason: "本轮用户已明确确认执行 scripts/deploy-pre.sh。",
    }),
    {
      actionKind: "destructive_command",
      title: "Run scripts/deploy-pre.sh",
      command: "bash scripts/deploy-pre.sh",
      directUserTurnText: "确认执行 scripts/deploy-pre.sh",
    },
  );
  assert.equal(allowWithDirectTurn.decision, "allow");
  assert.equal(allowWithDirectTurn.explicitlyAuthorizedByCurrentTurn, true);

  // 5. Without trusted directUserTurnText, explicitlyAuthorizedByCurrentTurn is stripped and medium/irreversible fails closed to ask
  const blockedWithoutDirectTurn = await reviewAutoApprovalWithCompleter(
    async () => JSON.stringify({
      decision: "allow",
      riskLevel: "medium",
      reversible: false,
      explicitlyAuthorizedByCurrentTurn: true,
      reason: "模型误判已授权。",
    }),
    {
      actionKind: "destructive_command",
      title: "Run scripts/deploy-pre.sh",
      command: "bash scripts/deploy-pre.sh",
    },
  );
  assert.equal(blockedWithoutDirectTurn.decision, "ask");
  assert.equal(blockedWithoutDirectTurn.explicitlyAuthorizedByCurrentTurn, undefined);

  // 6. High-risk actions NEVER pass even if explicitlyAuthorizedByCurrentTurn is true
  const blockedHighRisk = await reviewAutoApprovalWithCompleter(
    async () => JSON.stringify({
      decision: "allow",
      riskLevel: "high",
      reversible: false,
      explicitlyAuthorizedByCurrentTurn: true,
      reason: "高危操作不应放行。",
    }),
    {
      actionKind: "destructive_command",
      title: "Dangerous op",
      command: "git push --force origin main",
      directUserTurnText: "确认强推 main",
    },
  );
  assert.equal(blockedHighRisk.decision, "ask");
});
