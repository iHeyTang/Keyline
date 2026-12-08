import test from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUILTIN_CLI_PRESETS, buildCliProcessArgs } from "./runtime-adapter.ts";

const SAMPLE_VARS = {
  cwd: "/tmp/keyline-org-workspace",
  sessionId: "01955555-5555-7555-8555-555555555555",
  prompt: "你好",
};

const SAMPLE_MCP = {
  url: "http://127.0.0.1:43210/mcp",
  configFilePath: "/tmp/nonexistent-mcp.json",
};

test("codex preset exec includes --skip-git-repo-check, MCP options before stdin marker, and no duplicates", () => {
  const args = buildCliProcessArgs({
    executable: "/opt/homebrew/bin/codex",
    provider: { preset: "codex", command: "/opt/homebrew/bin/codex" },
    cfg: BUILTIN_CLI_PRESETS.codex.config,
    vars: SAMPLE_VARS,
    useResume: false,
    mcpEndpoint: SAMPLE_MCP,
  });

  assert.equal(args[0], "exec");
  assert.equal(args.filter((a) => a === "--skip-git-repo-check").length, 1);
  assert.ok(args.includes("-C"));
  assert.ok(args.includes("/tmp/keyline-org-workspace"));
  assert.ok(args.includes('mcp_servers.keyline.url="http://127.0.0.1:43210/mcp"'));
  assert.equal(args[args.length - 1], "-");
});

test("codex preset exec resume places options before sessionId and ends with stdin marker", () => {
  const args = buildCliProcessArgs({
    executable: "/opt/homebrew/bin/codex",
    provider: { preset: "codex", command: "/opt/homebrew/bin/codex" },
    cfg: BUILTIN_CLI_PRESETS.codex.config,
    vars: SAMPLE_VARS,
    useResume: true,
    mcpEndpoint: SAMPLE_MCP,
  });

  assert.deepEqual(args.slice(0, 2), ["exec", "resume"]);
  const skipIdx = args.indexOf("--skip-git-repo-check");
  const mcpIdx = args.indexOf("-c");
  const sessionIdx = args.indexOf(SAMPLE_VARS.sessionId);
  assert.ok(skipIdx > 1 && skipIdx < sessionIdx);
  assert.ok(mcpIdx > 1 && mcpIdx < sessionIdx);
  assert.equal(args[args.length - 1], "-");
});

test("legacy persisted codex config without --skip-git-repo-check is upgraded automatically at runtime", () => {
  const legacyCfg = {
    argsTemplate: ["exec", "--json", "-C", "{{cwd}}"],
    resumeArgsTemplate: ["exec", "resume", "{{sessionId}}", "--json"],
    promptMode: "stdin",
    outputMode: "jsonl",
    mcpInjectMode: "codex_config",
  };

  const execArgs = buildCliProcessArgs({
    executable: "/opt/homebrew/bin/codex",
    provider: { preset: "codex", command: "/opt/homebrew/bin/codex" },
    cfg: legacyCfg,
    vars: SAMPLE_VARS,
    useResume: false,
    mcpEndpoint: SAMPLE_MCP,
  });
  assert.equal(execArgs[0], "exec");
  assert.equal(execArgs[1], "--skip-git-repo-check");
  assert.equal(execArgs[execArgs.length - 1], "-");

  const resumeArgs = buildCliProcessArgs({
    executable: "/opt/homebrew/bin/codex",
    provider: { preset: "codex", command: "/opt/homebrew/bin/codex" },
    cfg: legacyCfg,
    vars: SAMPLE_VARS,
    useResume: true,
    mcpEndpoint: SAMPLE_MCP,
  });
  assert.deepEqual(resumeArgs.slice(0, 3), ["exec", "resume", "--skip-git-repo-check"]);
  assert.ok(resumeArgs.indexOf("-c") < resumeArgs.indexOf(SAMPLE_VARS.sessionId));
  assert.equal(resumeArgs[resumeArgs.length - 1], "-");
});

test("claude preset keeps its flags and appends --mcp-config when file exists", () => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-claude-mcp-"));
  const mcpPath = join(dir, "mcp.json");
  writeFileSync(mcpPath, "{}");
  try {
    const args = buildCliProcessArgs({
      executable: "/usr/local/bin/claude",
      provider: { preset: "claude", command: "/usr/local/bin/claude" },
      cfg: BUILTIN_CLI_PRESETS.claude.config,
      vars: SAMPLE_VARS,
      useResume: false,
      mcpEndpoint: { url: SAMPLE_MCP.url, configFilePath: mcpPath },
    });
    assert.deepEqual(args, [
      "-p", "--output-format", "stream-json", "--verbose",
      "--mcp-config", mcpPath,
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
