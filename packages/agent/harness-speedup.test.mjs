import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { buildMacOsSeatbeltProfile } from "./os-sandbox.ts";
import {
  ACP_POOL_IDLE_TTL_MS,
  AcpLocalAdapter,
  CODEBUDDY_ACP_POOL_IDLE_TTL_MS,
  resolveAcpPoolIdleTtlMs,
  resolveRuntimeSandboxStateDirs,
} from "./runtime-adapter.ts";
import {
  classifyKeylineNativeMcpPermission,
  classifyRuntimePermissionAction,
  isStrictlySafeReadOnlyShellCommand,
  isWorkspaceInspectionCommand,
  shouldDeferAutoApproveToAiReviewer,
} from "./runtime-permissions.ts";
import { createTemporaryDirectory } from "./test-temp-directory.mjs";

test("Harness #1: resolveRuntimeSandboxStateDirs covers ~/.gemini, ~/.codex, ~/.claude, ~/.kimi-code, ~/.trae, CodeBuddyExtension and env overrides", () => {
  const fakeHome = "/tmp/fake-home-kl";
  const dirs = resolveRuntimeSandboxStateDirs({
    GEMINI_CLI_HOME: "/tmp/custom-gemini-home",
    CODEX_HOME: "/tmp/custom-codex-home",
    CLAUDE_CONFIG_DIR: "/tmp/custom-claude-home",
    DSH_HOME: "/tmp/custom-dsh-home",
    GROK_HOME: "/tmp/custom-grok-home",
    AMP_HOME: "/tmp/custom-amp-home",
    COPILOT_HOME: "/tmp/custom-copilot-home",
    PI_CODING_AGENT_DIR: "/tmp/custom-pi-home",
  }, fakeHome);

  for (const expected of [
    join(fakeHome, ".gemini"),
    join(fakeHome, ".codex"),
    join(fakeHome, ".claude"),
    join(fakeHome, ".agy"),
    join(fakeHome, ".antigravity"),
    join(fakeHome, ".kimi"),
    join(fakeHome, ".kimi-code"),
    join(fakeHome, ".trae"),
    join(fakeHome, ".codebuddy"),
    join(fakeHome, ".workbuddy"),
    join(fakeHome, ".doubao"),
    join(fakeHome, "Doubao"),
    join(fakeHome, ".dsh"),
    join(fakeHome, "DSH"),
    join(fakeHome, ".iflow"),
    join(fakeHome, ".augment"),
    join(fakeHome, ".config"),
    join(fakeHome, ".cache"),
    join(fakeHome, ".local"),
    join("/tmp/custom-gemini-home", ".gemini"),
    "/tmp/custom-codex-home",
    "/tmp/custom-claude-home",
    "/tmp/custom-dsh-home",
    "/tmp/custom-grok-home",
    "/tmp/custom-amp-home",
    "/tmp/custom-copilot-home",
    "/tmp/custom-pi-home",
    ...(process.platform === "darwin" ? [
      join(fakeHome, "Library", "Application Support", "CodeBuddyExtension"),
      join(fakeHome, "Library", "Application Support", "CodeBuddy"),
      join(fakeHome, "Library", "Application Support", "WorkBuddy"),
      join(fakeHome, "Library", "Application Support", "doubao_cli"),
      join(fakeHome, "Library", "Application Support", "DeepSeek"),
      join(fakeHome, "Library", "Application Support", "@deepseek-ai"),
      join(fakeHome, "Library", "Application Support", "DeepSeek Harness"),
      join(fakeHome, "Library", "Logs", "DeepSeek Harness"),
      join(fakeHome, "Library", "Caches", "com.deepseek.dsh"),
      join(fakeHome, "Library", "Caches", "keyline-node"),
    ] : []),
  ]) {
    assert.ok(dirs.includes(expected), `expected ${expected} in sandbox state dirs`);
  }

  // Seatbelt profile with these state dirs allows ~/.gemini, CodeBuddyExtension, and keyline-node cache writes while still denying ~/.ssh and ~/.aws
  const posixDirs = dirs.map((d) => d.replace(/\\/g, "/"));
  const sbpl = buildMacOsSeatbeltProfile({
    safetyMode: "auto_approve",
    homeDir: fakeHome,
    allowedWriteDirs: ["/tmp/work", ...posixDirs],
    protectSensitivePaths: true,
  });
  assert.match(sbpl, /\(allow file-write\* \(subpath ".*\/\.gemini"\)\)/);
  if (process.platform === "darwin") {
    assert.match(sbpl, /\(allow file-write\* \(subpath ".*\/Library\/Application Support\/CodeBuddyExtension"\)\)/);
    assert.match(sbpl, /\(allow file-write\* \(subpath ".*\/Library\/Caches\/keyline-node"\)\)/);
  }
  assert.match(sbpl, /\(deny file-read\* file-write\* \(subpath ".*\/\.ssh"\)\)/);
  assert.match(sbpl, /\(deny file-read\* file-write\* \(subpath ".*\/\.aws"\)\)/);
});

test("Harness #1b: resolveAcpPoolIdleTtlMs extends idle keepalive for WorkBuddy/CodeBuddy while preserving 5m default for others", () => {
  assert.equal(ACP_POOL_IDLE_TTL_MS, 300_000);
  assert.equal(CODEBUDDY_ACP_POOL_IDLE_TTL_MS, 2 * 60 * 60_000);
  assert.equal(resolveAcpPoolIdleTtlMs({ id: "rt:codebuddy", preset: "codebuddy" }), CODEBUDDY_ACP_POOL_IDLE_TTL_MS);
  assert.equal(resolveAcpPoolIdleTtlMs({ id: "rt:codebuddy" }), CODEBUDDY_ACP_POOL_IDLE_TTL_MS);
  assert.equal(resolveAcpPoolIdleTtlMs({ id: "rt:codebuddy:slot-2", preset: "codebuddy" }), CODEBUDDY_ACP_POOL_IDLE_TTL_MS);
  assert.equal(resolveAcpPoolIdleTtlMs({ id: "rt:agy", preset: "agy" }), ACP_POOL_IDLE_TTL_MS);
  assert.equal(resolveAcpPoolIdleTtlMs({ id: "rt:claude", preset: "claude" }), ACP_POOL_IDLE_TTL_MS);
});

test("Harness #2a: project_wiki_history is fast-allowed as read-only Keyline native MCP tool without AI review", () => {
  const input = { action: "diff", fromRevision: 137, relativePath: "wiki/overview.md" };
  assert.deepEqual(
    classifyKeylineNativeMcpPermission("run mcp_keyline_project_wiki_history", "readonly", input, false, true),
    { decision: "allow", actionKind: "extension_write" },
  );
  assert.deepEqual(
    classifyRuntimePermissionAction("Run mcp_keyline_project_wiki_history", "other", input, "auto_approve"),
    { decision: "allow", actionKind: "extension_write" },
  );
  assert.equal(
    shouldDeferAutoApproveToAiReviewer("Run mcp_keyline_project_wiki_history", "other", input),
    false,
  );
  // Spoofing with a shell payload MUST still be rejected / deferred
  assert.equal(
    shouldDeferAutoApproveToAiReviewer("Run mcp_keyline_project_wiki_history", "execute", { CommandLine: "rm -rf src" }),
    true,
  );
});

test("Harness #2b: strictly read-only multi-line inspection scripts bypass AI reviewer while unsafe/mutating scripts stay gated", () => {
  const safeWorktreeScript = [
    "set -e",
    "# Inspect sibling worktrees",
    'echo "=== Worktrees Website ==="',
    "git -C /Users/dev/Keyline-Website worktree list",
    'echo "=== Worktrees Cloud ==="',
    "git -C /Users/dev/Keyline-Cloud worktree list",
    "git --version",
    "command -v node",
  ].join("\n");
  assert.equal(isStrictlySafeReadOnlyShellCommand(safeWorktreeScript), true);
  assert.equal(shouldDeferAutoApproveToAiReviewer("Inspect worktrees", "execute", { CommandLine: safeWorktreeScript }), false);

  // >12 segments strictly read-only script (e.g. banners + git + find + version checks)
  const longReadOnlyScript = [
    "set -euo pipefail",
    "git status -sb",
    'echo "=== BRANCHES ==="',
    "git branch -a",
    'echo "=== LOG ==="',
    "git log -n 5 --oneline",
    'echo "=== FILES ==="',
    "find . -maxdepth 4 -not -path '*/.*' -not -path './node_modules*' | sort",
    'echo "=== VERSIONS ==="',
    "node -v",
    "npm -v",
    "git --version",
    "ls -la",
    "pwd",
    "wc -l README.md",
  ].join(" && ");
  assert.equal(isStrictlySafeReadOnlyShellCommand(longReadOnlyScript), true);
  assert.equal(shouldDeferAutoApproveToAiReviewer("Inspect repo", "execute", { CommandLine: longReadOnlyScript }), false);

  // Security invariants: MUST stay false and defer to AI review!
  for (const unsafe of [
    "set", // dumps env vars!
    "set -e", // no substantive read-only command
    "set -e\necho hello", // no substantive read-only command
    "set -- foo && git status", // arbitrary set positional args
    "set -o xtrace && git status", // non-pipefail -o option
    "set -e\ngit status\nrm -rf dist",
    "set -e\ngit status\ncat .env",
    "set -e\ncommand rm -rf src",
    "set -e\ngit status > out.txt",
    "set -e\n# comment; rm -rf src",
    "set -e\nnpm test",
  ]) {
    assert.equal(isStrictlySafeReadOnlyShellCommand(unsafe), false, `expected unsafe to return false: ${unsafe}`);
  }

  // isWorkspaceInspectionCommand must remain strict (does NOT allow `set -e`)
  assert.equal(isWorkspaceInspectionCommand("set -e\ngit status"), false);
});

test("Harness #3: AcpLocalAdapter pools concurrent workers per key and prefers warm worker holding resumeSessionId", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "kl-acp-pool-");
  const mockScript = join(dir, "mock-acp.mjs");
  writeFileSync(mockScript, `
import { createInterface } from "node:readline";
let seq = 0;
const sessions = new Set();
const rl = createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } } });
  } else if (msg.method === "session/new") {
    const sid = "sess-" + process.pid + "-" + (++seq);
    sessions.add(sid);
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: sid } });
  } else if (msg.method === "session/resume" || msg.method === "session/load") {
    if (sessions.has(msg.params.sessionId)) {
      send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: msg.params.sessionId } });
    } else {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32002, message: "not found" } });
    }
  } else if (msg.method === "session/prompt") {
    const sid = msg.params.sessionId;
    const delayMs = String(msg.params.prompt?.[0]?.text || "").includes("SLOW") ? 120 : 10;
    setTimeout(() => {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "pid=" + process.pid + " sid=" + sid } },
        },
      });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    }, delayMs);
  }
});
`, "utf8");

  const adapter = new AcpLocalAdapter();
  onCleanup(() => adapter.dispose());
  const provider = {
    id: "rt:mock-acp",
    name: "Mock ACP",
    kind: "acp_local",
    command: process.execPath,
    config: { args: [mockScript] },
    available: true,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  const agent = {
    id: "agent:test",
    name: "Tester",
    systemPrompt: "",
    executionSafetyMode: "workspace_write",
    mcpPolicy: {},
  };

  const runOnce = async (prompt, resumeSessionId) => {
    let boundSid = "";
    let finalText = "";
    let resumedFlag;
    await adapter.run({
      runId: "r-" + Math.random().toString(36).slice(2),
      channelId: "ch-1",
      agent,
      provider,
      cwd: dir,
      prompt,
      systemContext: "",
      attachments: [],
      taskDir: dir,
      stableWritableDir: dir,
      resumeSessionId,
      timeoutMs: 10_000,
      signal: new AbortController().signal,
    }, (ev) => {
      if (ev.type === "session_bound") boundSid = ev.externalSessionId;
      if (ev.type === "session_resume_status") resumedFlag = ev.resumed;
      if (ev.type === "completed") finalText = ev.finalText;
    });
    return { boundSid, finalText, resumedFlag };
  };

  try {
    // Spawn 2 concurrent runs on the same poolKey -> both workers stay warm in multi-slot pool
    const [r1, r2] = await Promise.all([runOnce("SLOW-1"), runOnce("SLOW-2")]);
    assert.notEqual(r1.boundSid, r2.boundSid);
    assert.equal(adapter.warmProcessCount(), 2, "both concurrent workers should stay warm in multi-slot pool");

    // Resume r1's session -> should pick worker #1 by session affinity (0ms alreadyKnown, same pid!)
    const r1Follow = await runOnce("FOLLOW-1", r1.boundSid);
    assert.equal(r1Follow.boundSid, r1.boundSid);
    assert.equal(r1Follow.resumedFlag, true);
    assert.equal(r1Follow.finalText, r1.finalText);

    // Resume r2's session -> should pick worker #2 by session affinity (0ms alreadyKnown, same pid!)
    const r2Follow = await runOnce("FOLLOW-2", r2.boundSid);
    assert.equal(r2Follow.boundSid, r2.boundSid);
    assert.equal(r2Follow.resumedFlag, true);
    assert.equal(r2Follow.finalText, r2.finalText);
    assert.equal(adapter.warmProcessCount(), 2, "reusing both warm workers must not spawn a 3rd process");
  } finally {
    adapter.dispose();
  }
});
