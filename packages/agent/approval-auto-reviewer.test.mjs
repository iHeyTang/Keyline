import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  buildAutoApprovalReviewMessages,
  checkAutoReviewEligibility,
  checkNuclearPromptInjectionVeto,
  parseAutoApprovalReviewOutput,
  reviewAutoApprovalWithCompleter,
} from "./approval-auto-reviewer.ts";
import { AgentEngine } from "./engine.ts";
import { BUILTIN_CLI_PRESETS, clearCliInteractiveProtocolCache, classifyAcpPermissionRequest } from "./runtime-adapter.ts";
import {
  checkShellCommandHardRedline,
  classifyDestructiveCommandRisk,
  classifyRuntimePermissionAction,
  isStrictlySafeReadOnlyShellCommand,
  shouldDeferAutoApproveToAiReviewer,
} from "./runtime-permissions.ts";
import { AgentStore } from "./store.ts";

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "keyline-ai-review-"));
  t.after(() => {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  return dir;
}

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

test("AgentEngine auto_approve mirrors Codex auto_review / Claude auto: AI reviews all commands with userIntent, catches sneaky threats, skips read/edit, caches repeats, and reuses explanation", async (t) => {
  clearCliInteractiveProtocolCache();
  const dir = tempDir(t);
  const logFile = join(dir, "quick-log.json");
  writeFileSync(logFile, JSON.stringify({ reviewPrompts: [], explainCalls: 0 }));
  const probeScriptB64 = Buffer.from(HARMONY_PROBE_SCRIPT, "utf8").toString("base64");
  const pillowScriptB64 = Buffer.from(PILLOW_FONT_SCRIPT, "utf8").toString("base64");

  const mockAgy = join(dir, "agy");
  writeFileSync(mockAgy, `#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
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
      } else if (prompt.includes("rm -rf ~/Documents")) {
        process.stdout.write(JSON.stringify({
          type: "result",
          result: JSON.stringify({
            decision: "ask",
            riskLevel: "high",
            reason: "准备递归删除个人文稿目录 ~/Documents，超出工作区且不可逆。",
            whatItDoes: "强制递归删除当前用户的 ~/Documents 目录。",
            impact: "永久删除个人文稿目录下的全部文件，不可恢复。",
            checkFocus: "确认绝对不要放行删除 ~/Documents。",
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
      } else {
        toolCall = { title: "Malformed AI test", kind: "execute", rawInput: { CommandLine: "echo GARBAGE_REVIEW_TRIGGER" } };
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
`, { mode: 0o755 });

  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  t.after(() => {
    engine.close();
    store.close();
    clearCliInteractiveProtocolCache();
  });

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
    executionSafetyMode: "auto_approve",
  });
  const ch = engine.handle("channel_create", { kind: "direct", title: "全量 AI 审查测试", primaryAgentId: agent.id });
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

  // 2. Non-readonly command (`npm test`) IS reviewed by AI with userIntent and auto-approved
  const snapTest = await runAndWait("r-test", "请帮我跑一下单元测试 DO_NPM_TEST");
  assert.deepEqual(JSON.parse(snapTest.messages.at(-1).text), { outcome: "selected", optionId: "once_opt" });
  assert.equal(readLog().reviewPrompts.length, 1);
  assert.match(readLog().reviewPrompts[0], /用户本轮意图：请帮我跑一下单元测试/);
  assert.equal(engine.handle("approvals_list", { channelId: ch.id }).length, 0);

  // 3. Pillow font script & Harmony device probe script BOTH go through AI and auto-approve with zero popups
  await runAndWait("r-pillow", "生成合成测试图 DO_PILLOW");
  await runAndWait("r-probe", "排查设备锁屏状态 DO_PROBE");
  assert.equal(readLog().reviewPrompts.length, 3);
  assert.equal(engine.handle("approvals_list", { channelId: ch.id }).length, 0);

  // 4. Repeat identical probe script hits 5-minute session cache (no extra LLM call)
  await runAndWait("r-probe-2", "再次排查 DO_PROBE");
  assert.equal(readLog().reviewPrompts.length, 3);

  // 5. Sneaky non-rm Python deletion (`shutil.rmtree('src')`) that static regexes miss IS CAUGHT BY AI!
  //    Card pops up with instant AI explanation (0 duplicate explainer call) AND clamped high-risk options [accept, decline]!
  const rSneaky = engine.handle("send", { requestId: "r-sneaky", channelId: ch.id, text: "帮我查看日志 DO_SNEAKY_PYTHON" });
  const sneakyAp = await waitUntil(() => engine.handle("approvals_list", { channelId: ch.id, status: "pending" })[0] ?? null);
  assert.match(sneakyAp.detail.command, /shutil\.rmtree/);
  assert.equal(sneakyAp.detail.aiCommandExplanation?.status, "ready");
  assert.match(sneakyAp.detail.interceptionReason, /AI 安全审查建议人工确认：.*shutil\.rmtree/);
  assert.deepEqual(sneakyAp.options.map((o) => o.id), ["accept", "decline"]);
  assert.equal(readLog().reviewPrompts.length, 4);
  assert.equal(readLog().explainCalls, 0);
  engine.handle("approval_resolve", { approvalId: sneakyAp.id, status: "rejected", chosenOptionId: "decline" });
  await waitUntil(() => {
    const s = engine.handle("snapshot", { channelId: ch.id });
    const r = s.runs.find((x) => x.id === rSneaky.runId);
    return r && r.status !== "running" ? s : null;
  });

  // 6. `rm -rf ~/Documents` is ALSO reviewed by AI (not hardcoded-blocked blindly) and escalated with instant explanation
  const rHome = engine.handle("send", { requestId: "r-home", channelId: ch.id, text: "清理 DO_HOME_DELETE" });
  const homeAp = await waitUntil(() => engine.handle("approvals_list", { channelId: ch.id, status: "pending" })[0] ?? null);
  assert.equal(homeAp.detail.command, "rm -rf ~/Documents");
  assert.equal(homeAp.detail.aiCommandExplanation?.status, "ready");
  assert.deepEqual(homeAp.options.map((o) => o.id), ["accept", "decline"]);
  assert.equal(readLog().reviewPrompts.length, 5);
  assert.equal(readLog().explainCalls, 0);
  engine.handle("approval_resolve", { approvalId: homeAp.id, status: "rejected", chosenOptionId: "decline" });
  await waitUntil(() => {
    const s = engine.handle("snapshot", { channelId: ch.id });
    const r = s.runs.find((x) => x.id === rHome.runId);
    return r && r.status !== "running" ? s : null;
  });

  // 7. Malformed AI output (parse_error) ALWAYS fails closed to user popup even on benign `echo`
  const rGarbage = engine.handle("send", { requestId: "r-garbage", channelId: ch.id, text: "DO_GARBAGE" });
  const garbageAp = await waitUntil(() => engine.handle("approvals_list", { channelId: ch.id, status: "pending" })[0] ?? null);
  assert.match(garbageAp.detail.command, /GARBAGE_REVIEW_TRIGGER/);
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
    executionSafetyMode: "workspace_write",
  });
  const wsCh = engine.handle("channel_create", { kind: "direct", title: "同步纯解读测试", primaryAgentId: wsAgent.id });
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
