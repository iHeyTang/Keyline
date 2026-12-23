import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { LocalMcpBridge } from "./mcp-bridge.ts";
import { isMacOsSandboxAvailable } from "./os-sandbox.ts";
import { classifyAcpPermissionRequest } from "./runtime-adapter.ts";
import { classifyRuntimePermissionAction, isStrictlySafeReadOnlyShellCommand, isWorkspaceInspectionCommand } from "./runtime-permissions.ts";
import { AgentStore } from "./store.ts";
import { createTemporaryDirectory } from "./test-temp-directory.mjs";
import { inspectWorkspaceCommand, linkedWorktreeMetadata } from "./workspace-inspection.ts";

test("only the local workspace inspection grammar accepts read commands and sequences", () => {
  for (const command of [
    "git status --short && git log --oneline -5",
    "git -C repository worktree list --porcelain && git branch -avv --list dev 'feat/*'",
    "git worktree list | head -n 5",
    "git branch && git branch -vv && git branch --list -v && git branch -rvv --no-abbrev",
    "cd 'workspace files'\ngit --no-pager diff --stat\ngit branch --show-current",
    "rg -n 'approval mode' src/ | head -n 10",
    "rg -n --glob '*.ts' --glob '!*.test.ts' -m 10 'example' src",
    "sed -n '1,20p' README.md && wc -l README.md",
    "sed -n '1,3p;5p; 8,10p' README.md",
  ]) assert.equal(isWorkspaceInspectionCommand(command), true, command);

  for (const command of [
    "git status && git checkout dev",
    "git worktree add checkout",
    "git worktree prune",
    "git worktree list --porcelain --verbose",
    "git worktree list && git branch -D dev",
    "git branch fresh",
    "git branch -avv fresh",
    "git branch --list --delete dev",
    "git branch --list -m old new",
    "git branch --list -f dev",
    "git branch --list --set-upstream-to=origin/dev",
    "git branch --list --edit-description",
    "git branch --show-current fresh",
    "git -c alias.branch=status branch -avv",
    "git ls-remote origin",
    "git diff --output=report.txt",
    "rg --pre=example pattern src/",
    "rg --glob --pre=example pattern src/",
    "rg --glob '*.ts' --hidden pattern",
    "rg --glob '.env' pattern",
    "rg -m no pattern",
    "rg -m",
    "rg -m 3 'example\\(' src",
    "sed -n '1p' -f script.sed README.md",
    "sed -n '1p;2w report' README.md",
    "sed -n '1p;2e' README.md",
    "sed -n '1p;2p' -i README.md",
    "cat README.md > report.txt",
    "cat .env",
    "node report.js",
  ]) assert.equal(isWorkspaceInspectionCommand(command), false, command);

  // The dedicated sandbox and the normal approval classifier have different boundaries.
  assert.equal(isStrictlySafeReadOnlyShellCommand("git branch -avv"), false);
  assert.equal(isStrictlySafeReadOnlyShellCommand("git remote -v"), true);
  assert.equal(isWorkspaceInspectionCommand("git remote -v"), false);

  assert.equal(classifyRuntimePermissionAction("mcp__keyline__workspace_read_command", "mcp", {
    command: "git status --short",
  }, "approve_high_risk").decision, "allow");
  assert.equal(classifyRuntimePermissionAction("mcp__keyline__workspace_read_command", "execute", {
    command: "git add README.md",
  }, "approve_high_risk").decision, "ask");
  assert.equal(classifyRuntimePermissionAction("mcp__other__workspace_read_command", "mcp", {}, "approve_high_risk", {
    foreignMcp: true,
  }).decision, "ask");
  assert.equal(classifyRuntimePermissionAction("workspace_read_command", "mcp", {}, "approve_high_risk").decision, "ask");
  assert.equal(classifyRuntimePermissionAction("mcp__keyline__workspace_read_command", "mcp", {
    server: "other",
  }, "approve_high_risk").decision, "ask");
  assert.equal(classifyAcpPermissionRequest("Inspect workspace", {
    toolCall: {
      kind: "execute",
      rawInput: { command: "git status --short" },
      _meta: { "gemini-cli": { mcp: { server_name: "keyline", tool_name: "workspace_read_command" } } },
    },
  }, "approve_high_risk").decision, "allow");
  // AGY wraps MCP calls with kind="execute" and name="call_mcp_tool".
  const agyWorkspaceRead = {
    toolCall: {
      kind: "execute",
      name: "call_mcp_tool",
      rawInput: {
        ServerName: "keyline",
        ToolName: "workspace_read_command",
        Arguments: { command: "git status --short" },
      },
    },
  };
  assert.equal(classifyAcpPermissionRequest("MCP Tool workspace_read_command", agyWorkspaceRead, "readonly", undefined, undefined, "agy").decision, "allow");
  assert.equal(classifyAcpPermissionRequest("MCP Tool workspace_read_command", agyWorkspaceRead, "approve_high_risk", undefined, undefined, "agy").decision, "allow");
  assert.equal(classifyAcpPermissionRequest("MCP Tool workspace_read_command", {
    toolCall: {
      kind: "execute",
      name: "call_mcp_tool",
      rawInput: { ServerName: "other", ToolName: "workspace_read_command", Arguments: { command: "ls" } },
    },
  }, "readonly", undefined, undefined, "agy").decision, "reject");
  // Safe read-only shell commands are allowed under readonly mode, while writes and sensitive paths remain rejected.
  assert.equal(classifyAcpPermissionRequest("List workspace and session directories", {
    toolCall: { kind: "execute", name: "run_command", rawInput: { CommandLine: 'ls -la "/tmp/session-io"' } },
  }, "readonly", undefined, undefined, "agy").decision, "allow");
  assert.equal(classifyAcpPermissionRequest("Read .env", {
    toolCall: { kind: "execute", name: "run_command", rawInput: { CommandLine: "cat .env" } },
  }, "readonly", undefined, undefined, "agy").decision, "reject");
  assert.equal(classifyAcpPermissionRequest("Delete file", {
    toolCall: { kind: "execute", name: "run_command", rawInput: { CommandLine: "rm -rf /tmp/demo" } },
  }, "readonly", undefined, undefined, "agy").decision, "reject");
});

test("linked worktree inspection requires reciprocal Git metadata", async (t) => {
  const { dir } = createTemporaryDirectory(t, "keyline-inspection-worktree-");
  // Git for Windows expands an 8.3 TEMP path (e.g. RUNNER~1) in the backlink.
  const root = realpathSync.native(dir);
  const repository = join(root, "repository");
  const worktree = join(root, "worktree");
  mkdirSync(repository);
  const git = (...args) => execFileSync("git", ["-C", repository, ...args], { stdio: "pipe" });
  git("init");
  writeFileSync(join(repository, "README.md"), "approved workspace\n");
  git("add", "README.md");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgSign=false", "commit", "-m", "Add fixture");
  git("worktree", "add", "--detach", worktree);
  assert.equal(linkedWorktreeMetadata(worktree), join(repository, ".git"));

  const unbound = join(root, "unbound");
  mkdirSync(unbound);
  writeFileSync(join(unbound, ".git"), `gitdir: ${join(repository, ".git", "worktrees", "worktree")}\n`);
  assert.equal(linkedWorktreeMetadata(unbound), undefined);

  if (isMacOsSandboxAvailable()) {
    const result = await inspectWorkspaceCommand({ command: "git log -1 --format=%s", workspace: worktree });
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(result.stdout.trim(), "Add fixture");
    const list = await inspectWorkspaceCommand({
      command: "git worktree list --porcelain && git branch -avv --list",
      workspace: worktree,
    });
    assert.equal(list.exitCode, 0, list.stderr);
    assert.match(list.stdout, /^worktree /m);
    assert.match(list.stdout, /Add fixture/);
  }
});

test("workspace inspection MCP grants allow only workspace reads and preserve the normal approval path", {
  skip: !isMacOsSandboxAvailable(),
}, async (t) => {
  const { dir } = createTemporaryDirectory(t, "keyline-inspection-sandbox-");
  const workspace = join(dir, "workspace");
  const outside = join(dir, "outside.txt");
  mkdirSync(workspace);
  writeFileSync(join(workspace, "README.md"), "visible first line\nsecond line\n");
  writeFileSync(join(workspace, "large.txt"), "x".repeat(64 * 1024 + 1));
  writeFileSync(outside, "outside the authorized workspace\n");
  symlinkSync(outside, join(workspace, "linked.txt"));
  symlinkSync(dir, join(workspace, "external-directory"));
  const store = new AgentStore(join(dir, "state"));
  const bridge = new LocalMcpBridge(store, {
    requestApproval: () => assert.fail("inspection must not create an approval"),
  });
  t.after(async () => {
    await bridge.close();
    store.close();
  });
  const agent = store.workspace.listAgents()[0];
  const grant = { runId: "inspection", channelId: "chat", agentId: agent.id, agent, role: "worker", cwd: workspace, taskDir: dir };
  const endpoint = await bridge.issueToken({ ...grant, workspaceInspection: true });
  const rpc = async (provider, method, params) => {
    const response = await fetch(provider.url, {
      method: "POST",
      headers: { authorization: "Bearer " + provider.token, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    assert.equal(response.status, 200);
    const { result, error } = await response.json();
    if (error) throw new Error(error.message);
    return result;
  };
  const listed = await rpc(endpoint, "tools/list");
  assert.equal(listed.tools.find(tool => tool.name === "workspace_read_command")?.annotations.readOnlyHint, true);
  const call = async (command, options) => {
    const response = await rpc(endpoint, "tools/call", {
      name: "workspace_read_command", arguments: { command, ...options },
    });
    return JSON.parse(response.content[0].text);
  };
  const visible = await call("sed -n '1p' README.md | head -n 1");
  assert.equal(visible.exitCode, 0, visible.stderr);
  assert.equal(visible.stdout, "visible first line\n");
  const ranges = await call("sed -n '1p;2p' README.md");
  assert.equal(ranges.exitCode, 0, ranges.stderr);
  assert.equal(ranges.stdout, "visible first line\nsecond line\n");
  if (existsSync("/opt/homebrew/bin/rg") || existsSync("/usr/local/bin/rg")) {
    const search = await call("rg --glob '*.md' -m 1 line .");
    assert.equal(search.exitCode, 0, search.stderr);
    assert.match(search.stdout, /visible first line/);
    assert.doesNotMatch(search.stdout, /second line/);
  }
  await assert.rejects(call("cat large.txt"), /输出超过 64 KiB/);
  const blocked = await call("cat linked.txt");
  assert.notEqual(blocked.exitCode, 0);
  assert.equal(blocked.stdout, "");
  await assert.rejects(call("git add README.md"), /正常执行和审批流程/);
  await assert.rejects(call("rg --hidden pattern ."), /不支持 --hidden/);
  await assert.rejects(call("rg 'example\\(' ."), /反斜杠/);
  await assert.rejects(call("pwd", { cwd: "nonexistent" }), /cwd 不存在/);
  await assert.rejects(call("pwd", { cwd: "external-directory" }), /工作区内/);
  await assert.rejects(call("cat outside.txt", { cwd: ".." }), /工作区内/);
  const unavailable = await bridge.issueToken({ ...grant, workspaceInspection: false });
  const denied = await rpc(unavailable, "tools/list");
  assert.equal(denied.tools.some(tool => tool.name === "workspace_read_command"), false);
  await assert.rejects(inspectWorkspaceCommand({ command: "cat README.md", workspace, signal: AbortSignal.abort() }));
});
