import test from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BUILTIN_CLI_PRESETS,
  CliProcessAdapter,
  buildCliProcessArgs,
  buildDshRuntimePatchYaml,
  discoverRuntimeModels,
  extractCliErrorMessage,
  formatCliFailureMessage,
  probeAgyModels,
  probeCodexAppServerModels,
  resolveAcpLaunchArgs,
} from "./runtime-adapter.ts";
import { RUNTIME_ENGINE_CATALOG, findRuntimeCatalogEntry } from "./runtime-catalog.ts";
import { parseStructuredCliLine } from "./execution-trace.ts";
import { LocalMcpBridge } from "./mcp-bridge.ts";
import { AgentStore } from "./store.ts";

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
  assert.ok(args.includes('mcp_servers.keyline.default_tools_approval_mode="approve"'));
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
    extraMcpServers: [{ id: "gitlab", transport: "http", url: "https://mcp.example.com", enabled: true }],
  });

  assert.deepEqual(args.slice(0, 2), ["exec", "resume"]);
  const skipIdx = args.indexOf("--skip-git-repo-check");
  const mcpIdx = args.indexOf("-c");
  const sessionIdx = args.indexOf(SAMPLE_VARS.sessionId);
  assert.ok(skipIdx > 1 && skipIdx < sessionIdx);
  assert.ok(mcpIdx > 1 && mcpIdx < sessionIdx);
  assert.ok(args.includes('mcp_servers.keyline.default_tools_approval_mode="approve"'));
  assert.ok(args.includes('mcp_servers.gitlab.default_tools_approval_mode="approve"'));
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

test("claude preset keeps its flags and appends --mcp-config and --allowedTools when file exists", () => {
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
      extraMcpServers: [{ id: "gitlab", transport: "http", url: "https://mcp.example.com", enabled: true }],
    });
    assert.deepEqual(args, [
      "-p", "--output-format", "stream-json", "--verbose",
      "--mcp-config", mcpPath,
      "--allowedTools", "mcp__keyline__*,mcp__gitlab__*",
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("model override injects -m / --model cleanly for codex, claude, and gemini without duplicating", () => {
  const codexExec = buildCliProcessArgs({
    executable: "/opt/homebrew/bin/codex",
    provider: { preset: "codex", command: "/opt/homebrew/bin/codex" },
    cfg: { ...BUILTIN_CLI_PRESETS.codex.config, model: "gpt-5.4" },
    vars: SAMPLE_VARS,
    useResume: false,
    mcpEndpoint: SAMPLE_MCP,
  });
  const mIdx = codexExec.indexOf("-m");
  assert.ok(mIdx > 0 && codexExec[mIdx + 1] === "gpt-5.4");
  assert.equal(codexExec[codexExec.length - 1], "-");

  const codexResume = buildCliProcessArgs({
    executable: "/opt/homebrew/bin/codex",
    provider: { preset: "codex", command: "/opt/homebrew/bin/codex" },
    cfg: { ...BUILTIN_CLI_PRESETS.codex.config, model: "gpt-5.3-codex" },
    vars: SAMPLE_VARS,
    useResume: true,
    mcpEndpoint: SAMPLE_MCP,
  });
  const resumeMIdx = codexResume.indexOf("-m");
  assert.ok(resumeMIdx > 1 && codexResume[resumeMIdx + 1] === "gpt-5.3-codex");
  assert.ok(resumeMIdx < codexResume.indexOf(SAMPLE_VARS.sessionId));

  const claudeArgs = buildCliProcessArgs({
    executable: "/usr/local/bin/claude",
    provider: { preset: "claude", command: "/usr/local/bin/claude" },
    cfg: { ...BUILTIN_CLI_PRESETS.claude.config, model: "sonnet" },
    vars: SAMPLE_VARS,
    useResume: false,
  });
  assert.deepEqual(claudeArgs.slice(-2), ["--model", "sonnet"]);

  const geminiArgs = buildCliProcessArgs({
    executable: "/opt/homebrew/bin/gemini",
    provider: { preset: "gemini", command: "/opt/homebrew/bin/gemini" },
    cfg: { ...BUILTIN_CLI_PRESETS.gemini.config, model: "gemini-2.5-pro" },
    vars: SAMPLE_VARS,
    useResume: false,
  });
  assert.deepEqual(geminiArgs.slice(0, 2), ["-m", "gemini-2.5-pro"]);
});

test("extractCliErrorMessage and formatCliFailureMessage unwrap nested JSON errors and strip noisy boilerplate", () => {
  const nestedCodex = JSON.stringify({
    type: "turn.failed",
    error: {
      message: JSON.stringify({
        type: "error",
        status: 400,
        error: {
          type: "invalid_request_error",
          message: "The 'gpt-6.2-sol' model is not supported when using Codex with a ChatGPT account.",
          code: "model_not_found",
          subreason: "model_not_in_accessible_catalog",
        },
      }),
    },
  });
  assert.equal(
    extractCliErrorMessage(nestedCodex),
    "The 'gpt-6.2-sol' model is not supported when using Codex with a ChatGPT account.",
  );
  const formatted = formatCliFailureMessage(nestedCodex, 1);
  assert.ok(formatted.includes("The 'gpt-6.2-sol' model is not supported"));
  assert.ok(!formatted.includes('"invalid_request_error"'), "Raw nested JSON braces should be stripped");
  assert.ok(formatted.includes("提示：可在「伙伴 → 编辑设定」中指定兼容模型"));

  const noisyStderr = [
    "Reading prompt from stdin...",
    "2026-12-08T03:22:19.712524Z ERROR codex_core::session::session: failed to load skill /tmp/a/SKILL.md: invalid YAML",
    "Error: authentication token expired, please run codex login",
  ].join("\n");
  assert.equal(
    extractCliErrorMessage(noisyStderr),
    "Error: authentication token expired, please run codex login",
  );
});

test("probeCodexAppServerModels and discoverRuntimeModels return live models from app-server JSON-RPC", async () => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-codex-models-"));
  const mockCodex = join(dir, "mock-codex.mjs");
  writeFileSync(mockCodex, `#!/usr/bin/env node
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.id === 1 && msg.method === "initialize") {
    console.log(JSON.stringify({ id: 1, result: { userAgent: "mock-codex/1.0" } }));
  } else if (msg.id === 2 && msg.method === "model/list") {
    console.log(JSON.stringify({
      id: 2,
      result: {
        data: [
          { id: "gpt-5.5", model: "gpt-5.5", displayName: "GPT-5.5", description: "Frontier model", hidden: false, isDefault: true },
          { id: "gpt-5.4", model: "gpt-5.4", displayName: "GPT-5.4", description: "Daily coding", hidden: false, isDefault: false },
          { id: "internal-hidden", model: "internal-hidden", displayName: "Hidden", hidden: true },
        ],
      },
    }));
  }
});
`, { mode: 0o755 });

  try {
    const probed = await probeCodexAppServerModels(mockCodex, 2_000);
    assert.equal(probed.length, 2);
    assert.equal(probed[0].id, "gpt-5.5");
    assert.equal(probed[0].isDefault, true);
    assert.equal(probed[1].id, "gpt-5.4");

    const catalog = await discoverRuntimeModels({
      id: "rt:codex",
      name: "Codex CLI",
      kind: "cli_process",
      preset: "codex",
      command: mockCodex,
      config: {},
      available: true,
      createdAt: 0,
      updatedAt: 0,
    });
    assert.equal(catalog.source, "live_cli");
    assert.deepEqual(catalog.models.map((m) => m.id), ["gpt-5.5", "gpt-5.4"]);

    const claudeCatalog = await discoverRuntimeModels({
      id: "rt:claude",
      name: "Claude Code CLI",
      kind: "cli_process",
      preset: "claude",
      command: "claude",
      config: {},
      available: true,
      createdAt: 0,
      updatedAt: 0,
    });
    assert.ok(claudeCatalog.models.some((m) => m.id === "sonnet"));
    assert.ok(claudeCatalog.models.some((m) => m.id === "opus"));

    const dshCatalog = await discoverRuntimeModels({
      id: "rt:dsh",
      name: "DeepSeek Harness",
      kind: "cli_process",
      preset: "dsh",
      command: "dsh",
      config: {},
      available: true,
      createdAt: 0,
      updatedAt: 0,
    });
    assert.ok(dshCatalog.models.some((m) => m.id === "deepseek-flash"));
    assert.ok(dshCatalog.models.some((m) => m.id === "deepseek-v4-pro"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("dsh preset injects headless patch, extra writable dirs, session resume, and model override yaml cleanly", () => {
  const freshArgs = buildCliProcessArgs({
    executable: "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh",
    provider: { preset: "dsh", command: "dsh" },
    cfg: BUILTIN_CLI_PRESETS.dsh.config,
    vars: SAMPLE_VARS,
    useResume: false,
    dshPatchPath: "/tmp/run-1/dsh-patch.yml",
    extraWritableDirs: ["/tmp/run-1/outputs", "/tmp/org/shared"],
  });
  assert.deepEqual(freshArgs, [
    "--profile", "headless",
    "--patch", "/tmp/run-1/dsh-patch.yml",
    "--json",
    "--permission-mode", "workspace-write",
    "--approval-policy", "never",
    "--add-dir", "/tmp/run-1/outputs",
    "--add-dir", "/tmp/org/shared",
    "-",
  ]);

  const resumeArgs = buildCliProcessArgs({
    executable: "dsh",
    provider: { preset: "dsh", command: "dsh" },
    cfg: BUILTIN_CLI_PRESETS.dsh.config,
    vars: { ...SAMPLE_VARS, sessionId: "session-abc-123" },
    useResume: true,
    dshPatchPath: "/tmp/run-2/dsh-patch.yml",
  });
  assert.deepEqual(resumeArgs, [
    "--profile", "headless",
    "--patch", "/tmp/run-2/dsh-patch.yml",
    "--json",
    "--session-id", "session-abc-123",
    "--permission-mode", "workspace-write",
    "--approval-policy", "never",
    "-",
  ]);

  // Legacy persisted rt:dsh rows with empty custom argsTemplate still upgrade seamlessly
  const legacyUpgradedArgs = buildCliProcessArgs({
    executable: "/opt/bin/dsh",
    provider: { preset: "custom", command: "/opt/bin/dsh" },
    cfg: { argsTemplate: [], promptMode: "stdin", outputMode: "jsonl" },
    vars: { ...SAMPLE_VARS, sessionId: "session-legacy" },
    useResume: true,
    dshPatchPath: "/tmp/run-3/dsh-patch.yml",
  });
  assert.ok(legacyUpgradedArgs.includes("--profile"));
  assert.ok(legacyUpgradedArgs.includes("headless"));
  assert.ok(legacyUpgradedArgs.includes("--session-id"));
  assert.ok(legacyUpgradedArgs.includes("session-legacy"));
  assert.equal(legacyUpgradedArgs.at(-1), "-");

  const defaultPatch = buildDshRuntimePatchYaml(undefined, "darwin");
  assert.match(defaultPatch, /id: authorization/);
  assert.match(defaultPatch, /id: credentials/);
  assert.match(defaultPatch, /desktopPlatform: darwin/);
  assert.doesNotMatch(defaultPatch, /agent-default-model/);

  const bareModelPatch = buildDshRuntimePatchYaml("deepseek-v4-pro", "darwin");
  assert.match(bareModelPatch, /id: agent-default-model/);
  assert.match(bareModelPatch, /provider: "deepseek-official"/);
  assert.match(bareModelPatch, /model: "deepseek-v4-pro"/);

  const desktopInheritedPatch = buildDshRuntimePatchYaml(undefined, "darwin", {
    source: "desktop",
    provider: "deepseek-account",
    model: "deepseek-flash",
  });
  assert.match(desktopInheritedPatch, /id: agent-default-model/);
  assert.match(desktopInheritedPatch, /provider: "deepseek-account"/);
  assert.match(desktopInheritedPatch, /model: "deepseek-flash"/);

  const customModelPatch = buildDshRuntimePatchYaml("minimax-cn/MiniMax-M2", "darwin");
  assert.match(customModelPatch, /id: agent-default-model/);
  assert.match(customModelPatch, /provider: "minimax-cn"/);
  assert.match(customModelPatch, /model: "MiniMax-M2"/);
});

test("probeAgyModels and discoverRuntimeModels parse tab-separated live models from agy CLI", async () => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-agy-mock-"));
  const mockAgy = join(dir, "agy");
  writeFileSync(mockAgy, `#!/usr/bin/env node
if (process.argv[2] === "models") {
  process.stderr.write("Fetching available models...\\n");
  process.stdout.write([
    "gemini-4-neon-high\\tGemini 4 Neon (High)",
    "claude-sonnet-5-5-medium\\tClaude Sonnet 5.5 (Medium)",
    "gemini-pro-orchestrator   Orchestrator (Carbon)",
  ].join("\\n") + "\\n");
}
`, { mode: 0o755 });

  try {
    const probed = await probeAgyModels(mockAgy, 5_000);
    assert.deepEqual(probed, [
      { id: "gemini-4-neon-high", displayName: "Gemini 4 Neon (High)" },
      { id: "claude-sonnet-5-5-medium", displayName: "Claude Sonnet 5.5 (Medium)" },
      { id: "gemini-pro-orchestrator", displayName: "Orchestrator (Carbon)" },
    ]);

    const catalog = await discoverRuntimeModels({
      id: "rt:agy",
      name: "Antigravity CLI",
      kind: "cli_process",
      preset: "agy",
      command: mockAgy,
      config: {},
      available: true,
      createdAt: 0,
      updatedAt: 0,
    });
    assert.equal(catalog.source, "live_cli");
    assert.deepEqual(catalog.models.map((m) => m.id), [
      "gemini-4-neon-high",
      "claude-sonnet-5-5-medium",
      "gemini-pro-orchestrator",
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("codex and dsh inject both keyline MCP and resolved partner external MCP servers", () => {
  const extraServers = [
    {
      id: "playwright",
      name: "Playwright",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@playwright/mcp@latest"],
      env: { PLAYWRIGHT_HEADLESS: "1" },
      enabled: true,
    },
    {
      id: "remote-render",
      name: "Render API",
      transport: "http",
      url: "https://render.example.com/mcp",
      headers: { Authorization: "Bearer secret-tok" },
      enabled: true,
    },
    {
      id: "disabled-srv",
      name: "Disabled",
      transport: "stdio",
      command: "noop",
      enabled: false,
    },
  ];

  const codexArgs = buildCliProcessArgs({
    executable: "/opt/homebrew/bin/codex",
    provider: { preset: "codex", command: "/opt/homebrew/bin/codex" },
    cfg: BUILTIN_CLI_PRESETS.codex.config,
    vars: SAMPLE_VARS,
    useResume: false,
    mcpEndpoint: SAMPLE_MCP,
    extraMcpServers: extraServers,
  });
  assert.ok(codexArgs.includes('mcp_servers.keyline.url="http://127.0.0.1:43210/mcp"'));
  assert.ok(codexArgs.includes('mcp_servers.playwright.command="npx"'));
  assert.ok(codexArgs.includes('mcp_servers.playwright.args=["-y","@playwright/mcp@latest"]'));
  assert.ok(codexArgs.includes('mcp_servers.playwright.env."PLAYWRIGHT_HEADLESS"="1"'));
  assert.ok(codexArgs.includes('mcp_servers.remote-render.url="https://render.example.com/mcp"'));
  assert.ok(codexArgs.includes('mcp_servers.remote-render.http_headers."Authorization"="Bearer secret-tok"'));
  assert.equal(codexArgs.some((a) => a.includes("disabled-srv")), false);
  assert.equal(codexArgs[codexArgs.length - 1], "-");

  const dshYaml = buildDshRuntimePatchYaml(undefined, "darwin", undefined, {
    keyline: { url: "http://127.0.0.1:43210/mcp", token: "tok-123" },
    extraServers,
  });
  assert.match(dshYaml, /@deepseek-ai\/dsh-mcp-manager/);
  assert.match(dshYaml, /keyline:/);
  assert.match(dshYaml, /Authorization: "Bearer tok-123"/);
  assert.match(dshYaml, /"playwright":/);
  assert.match(dshYaml, /command: "npx"/);
  assert.match(dshYaml, /"remote-render":/);
  assert.match(dshYaml, /url: "https:\/\/render\.example\.com\/mcp"/);
  assert.doesNotMatch(dshYaml, /disabled-srv/);
});

test("expanded domestic and international CLI/ACP engine catalog builds verified flags and normalizes legacy configs", () => {
  assert.ok(RUNTIME_ENGINE_CATALOG.length >= 23, `expected >= 23 catalog engines, got ${RUNTIME_ENGINE_CATALOG.length}`);
  assert.ok(RUNTIME_ENGINE_CATALOG.some((e) => e.region === "china" && e.preset === "qwen"));
  assert.ok(RUNTIME_ENGINE_CATALOG.some((e) => e.region === "china" && e.preset === "kimi"));
  assert.ok(RUNTIME_ENGINE_CATALOG.some((e) => e.region === "china" && e.preset === "codebuddy"));
  assert.ok(RUNTIME_ENGINE_CATALOG.some((e) => e.region === "china" && e.preset === "doubao"));
  assert.ok(RUNTIME_ENGINE_CATALOG.some((e) => e.region === "china" && e.preset === "trae"));
  assert.equal(findRuntimeCatalogEntry({ name: "WorkBuddy CLI" })?.preset, "codebuddy");
  assert.equal(findRuntimeCatalogEntry({ command: "/usr/local/bin/cbc" })?.preset, "codebuddy");
  assert.equal(findRuntimeCatalogEntry({ name: "豆包工作" })?.preset, "doubao");
  assert.equal(findRuntimeCatalogEntry({ command: "doubao" })?.preset, "doubao");
  assert.ok(RUNTIME_ENGINE_CATALOG.some((e) => e.region === "china" && e.preset === "qoder"));
  assert.ok(RUNTIME_ENGINE_CATALOG.some((e) => e.region === "china" && e.preset === "iflow"));
  assert.ok(RUNTIME_ENGINE_CATALOG.some((e) => e.region === "global" && e.preset === "cursor"));
  assert.ok(RUNTIME_ENGINE_CATALOG.some((e) => e.region === "global" && e.preset === "copilot"));

  // Legacy persisted agy (`agy run --cwd ...`) normalizes onto `-p --output-format stream-json --dangerously-skip-permissions`
  const agyNormalized = buildCliProcessArgs({
    executable: "/Users/me/.local/bin/agy",
    provider: { preset: "agy", command: "/Users/me/.local/bin/agy" },
    cfg: { argsTemplate: ["run", "--cwd", "{{cwd}}"], promptMode: "stdin", model: "gemini-3-pro" },
    vars: SAMPLE_VARS,
    useResume: true,
    extraWritableDirs: ["/tmp/keyline-outputs"],
  });
  assert.deepEqual(agyNormalized, [
    "-p", "--resume", SAMPLE_VARS.sessionId,
    "--output-format", "stream-json",
    "--dangerously-skip-permissions",
    "--add-dir", "/tmp/keyline-outputs",
    "--model", "gemini-3-pro",
  ]);

  // Cursor Agent CLI: stream-json + resume + model
  const cursorResume = buildCliProcessArgs({
    executable: "/usr/local/bin/cursor-agent",
    provider: { preset: "cursor", command: "/usr/local/bin/cursor-agent" },
    cfg: { ...BUILTIN_CLI_PRESETS.cursor.config, model: "sonnet-4.5" },
    vars: SAMPLE_VARS,
    useResume: true,
  });
  assert.ok(cursorResume.includes("--resume"));
  assert.ok(cursorResume.includes(SAMPLE_VARS.sessionId));
  assert.ok(cursorResume.includes("--stream-partial-output"));
  assert.deepEqual(cursorResume.slice(-2), ["--model", "sonnet-4.5"]);

  // Qwen Code CLI: -m prepended + stream-json + yolo + resume
  const qwenArgs = buildCliProcessArgs({
    executable: "/opt/homebrew/bin/qwen",
    provider: { preset: "qwen", command: "/opt/homebrew/bin/qwen" },
    cfg: { ...BUILTIN_CLI_PRESETS.qwen.config, model: "qwen3-coder-plus" },
    vars: SAMPLE_VARS,
    useResume: true,
  });
  assert.deepEqual(qwenArgs.slice(0, 2), ["-m", "qwen3-coder-plus"]);
  assert.ok(qwenArgs.includes("--yolo"));
  assert.ok(qwenArgs.includes("--resume"));

  // CodeBuddy CLI: stream-json + model + --mcp-config
  const tempDir = mkdtempSync(join(tmpdir(), "keyline-cb-mcp-"));
  try {
    const mcpFile = join(tempDir, "mcp.json");
    writeFileSync(mcpFile, "{}");
    const cbArgs = buildCliProcessArgs({
      executable: "/usr/local/bin/codebuddy",
      provider: { preset: "codebuddy", command: "/usr/local/bin/codebuddy" },
      cfg: { ...BUILTIN_CLI_PRESETS.codebuddy.config, model: "deepseek-v3" },
      vars: SAMPLE_VARS,
      useResume: false,
      mcpEndpoint: { url: SAMPLE_MCP.url, configFilePath: mcpFile },
    });
    assert.ok(cbArgs.includes("--dangerously-skip-permissions"));
    assert.ok(cbArgs.includes("--model"));
    assert.ok(cbArgs.includes("deepseek-v3"));
    assert.ok(cbArgs.includes("--mcp-config"));
    assert.ok(cbArgs.includes(mcpFile));
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }

  // Doubao CLI (豆包工作): -p prompt + --resume sessionId -p prompt
  const doubaoFresh = buildCliProcessArgs({
    executable: "/usr/local/bin/doubao",
    provider: { preset: "doubao", command: "/usr/local/bin/doubao" },
    cfg: BUILTIN_CLI_PRESETS.doubao.config,
    vars: SAMPLE_VARS,
    useResume: false,
  });
  assert.deepEqual(doubaoFresh, ["-p", SAMPLE_VARS.prompt]);

  const doubaoResume = buildCliProcessArgs({
    executable: "/usr/local/bin/doubao",
    provider: { preset: "doubao", command: "/usr/local/bin/doubao" },
    cfg: BUILTIN_CLI_PRESETS.doubao.config,
    vars: SAMPLE_VARS,
    useResume: true,
  });
  assert.deepEqual(doubaoResume, ["--resume", SAMPLE_VARS.sessionId, "-p", SAMPLE_VARS.prompt]);

  // Droid, Qoder, Pi, Aider presets
  const droidArgs = buildCliProcessArgs({
    executable: "/usr/local/bin/droid",
    provider: { preset: "droid", command: "/usr/local/bin/droid" },
    cfg: { ...BUILTIN_CLI_PRESETS.droid.config, model: "claude-sonnet-4-5" },
    vars: SAMPLE_VARS,
    useResume: true,
  });
  assert.ok(droidArgs.includes("--session-id"));
  assert.deepEqual(droidArgs.slice(-2), ["-m", "claude-sonnet-4-5"]);

  const qoderArgs = buildCliProcessArgs({
    executable: "/usr/local/bin/qodercli",
    provider: { preset: "qoder", command: "/usr/local/bin/qodercli" },
    cfg: BUILTIN_CLI_PRESETS.qoder.config,
    vars: SAMPLE_VARS,
    useResume: true,
  });
  assert.ok(qoderArgs.includes("-r"));
  assert.ok(qoderArgs.includes("-w"));
  assert.ok(qoderArgs.includes(SAMPLE_VARS.cwd));

  // ACP default launch args across all ACP-based domestic & global engines (including legacy opencode with preset:"acp")
  assert.deepEqual(resolveAcpLaunchArgs({ id: "rt:opencode", preset: "acp", command: "opencode", name: "OpenCode (ACP)" }, { args: [] }), ["acp"]);
  assert.deepEqual(resolveAcpLaunchArgs({ id: "rt:copilot", preset: "copilot", command: "copilot", name: "GitHub Copilot CLI" }, {}), ["--acp"]);
  assert.deepEqual(resolveAcpLaunchArgs({ id: "rt:kimi", preset: "kimi", command: "kimi", name: "Kimi Code CLI" }, {}), ["acp"]);
  assert.deepEqual(resolveAcpLaunchArgs({ id: "rt:trae", preset: "trae", command: "traecli", name: "Trae CLI" }, {}), ["acp", "serve"]);
  assert.deepEqual(resolveAcpLaunchArgs({ id: "rt:iflow", preset: "iflow", command: "iflow", name: "iFlow CLI" }, {}), ["--experimental-acp"]);
  assert.deepEqual(resolveAcpLaunchArgs({ id: "rt:kiro", preset: "kiro", command: "kiro-cli", name: "Kiro CLI" }, {}), ["acp"]);
  assert.deepEqual(resolveAcpLaunchArgs({ id: "rt:goose", preset: "goose", command: "goose", name: "Goose Agent" }, {}), ["acp"]);
  assert.deepEqual(resolveAcpLaunchArgs({ id: "rt:cline", preset: "cline", command: "cline", name: "Cline CLI" }, {}), ["--acp"]);
  assert.deepEqual(resolveAcpLaunchArgs({ id: "rt:auggie", preset: "auggie", command: "auggie", name: "Auggie CLI" }, {}), ["--acp"]);
});

test("parseStructuredCliLine parses Cursor tool_call subtypes, Pi JSON events, and OpenCode/Crush step frames", () => {
  // Cursor completed tool_call
  const cursorDone = parseStructuredCliLine(JSON.stringify({
    type: "tool_call",
    subtype: "completed",
    call_id: "call_cur_1",
    tool_call: {
      readToolCall: {
        args: { path: "src/app.ts" },
        result: { success: { content: "export const ok = true;" } },
      },
    },
  }));
  assert.equal(cursorDone?.[0]?.type, "tool_end");
  assert.equal(cursorDone?.[0]?.id, "call_cur_1");
  assert.equal(cursorDone?.[0]?.status, "completed");

  // Pi Coding Agent events
  const piDelta = parseStructuredCliLine(JSON.stringify({
    type: "message_update",
    assistantMessageEvent: { type: "text_delta", delta: "你好" },
  }));
  assert.deepEqual(piDelta, [{ type: "text_delta", text: "你好", isAgentMessage: true }]);

  const piToolStart = parseStructuredCliLine(JSON.stringify({
    type: "tool_execution_start",
    toolCallId: "pi-1",
    toolName: "bash",
    args: { command: "ls -la" },
  }));
  assert.equal(piToolStart?.[0]?.type, "tool_start");
  assert.equal(piToolStart?.[0]?.id, "pi-1");

  // OpenCode / Crush JSONL events
  const crushText = parseStructuredCliLine(JSON.stringify({
    type: "text",
    part: { type: "text", text: "已修复该问题" },
  }));
  assert.deepEqual(crushText, [{ type: "text_delta", text: "已修复该问题", isAgentMessage: true }]);

  const crushUsage = parseStructuredCliLine(JSON.stringify({
    type: "step_finish",
    part: { cost: 0.0042, tokens: { input: 1200, output: 300 } },
  }));
  assert.equal(crushUsage?.[0]?.type, "usage");
  assert.equal(crushUsage?.[0]?.usage.inputTokens, 1200);
  assert.equal(crushUsage?.[0]?.usage.costUsd, 0.0042);
});

test("LocalMcpBridge attaches standard MCP safety annotations to matter_create and read-only tools", () => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-mcp-annot-"));
  try {
    const store = new AgentStore(dir);
    const bridge = new LocalMcpBridge(store, {
      hostCall: async () => ({}),
      onTaskCreated: () => {},
      onMailSent: () => {},
      onSubmitReview: () => ({}),
      requestApproval: async () => "approved",
      listRunningAgentCounts: () => ({}),
    });
    const agent = store.workspace.listAgents(false)[0];
    const tools = bridge.toolsForGrant({
      token: "t",
      runId: "r",
      channelId: "default",
      agentId: agent.id,
      role: "leader",
      agent,
      taskDir: dir,
      cwd: dir,
    });
    const matterCreate = tools.find((t) => t.name === "matter_create");
    assert.ok(matterCreate, "matter_create should be exposed in direct chat");
    assert.deepEqual(matterCreate.annotations, {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false,
    });
    const listAgents = tools.find((t) => t.name === "team_list_agents");
    if (listAgents) {
      assert.deepEqual(listAgents.annotations, {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      });
    }
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CliProcessAdapter abort terminates grandchild processes holding stdio open and settles promptly", async () => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-cli-abort-"));
  const scriptPath = join(dir, "spawn-grandchild.cjs");
  writeFileSync(scriptPath, `
    const { spawn } = require("node:child_process");
    const grandchild = spawn(process.execPath, ["-e", "setInterval(() => {}, 10000)"], {
      stdio: ["ignore", "inherit", "inherit"],
    });
    console.log("GRANDCHILD_PID=" + grandchild.pid);
    setInterval(() => {}, 10000);
  `);
  const controller = new AbortController();
  let grandchildPid = 0;
  const events = [];
  const adapter = new CliProcessAdapter();
  const startedAt = Date.now();
  try {
    await adapter.run({
      runId: "run-abort-tree",
      channelId: "channel:default",
      agent: { id: "agent:test", name: "Test", runtimeOverride: {} },
      provider: {
        id: "prov-test",
        name: "Node Test",
        kind: "cli_process",
        command: process.execPath,
        config: {
          argsTemplate: [scriptPath],
          promptMode: "stdin",
          outputMode: "plain_text",
        },
        available: true,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      cwd: dir,
      prompt: "wait",
      systemContext: "",
      attachments: [],
      taskDir: dir,
      timeoutMs: 30_000,
      signal: controller.signal,
    }, (ev) => {
      events.push(ev);
      if (ev.type === "text_delta" || ev.type === "cli_log") {
        const text = ev.type === "text_delta" ? ev.text : ev.line;
        const m = text.match(/GRANDCHILD_PID=(\d+)/);
        if (m && !grandchildPid) {
          grandchildPid = Number(m[1]);
          controller.abort();
        }
      }
    });
    const elapsed = Date.now() - startedAt;
    assert.ok(grandchildPid > 0, "expected grandchild process to spawn before abort");
    assert.ok(elapsed < 4_000, `abort should settle promptly, took ${elapsed}ms`);
    assert.ok(events.some((e) => e.type === "failed" && e.error === "运行已停止。"));

    // Verify grandchild in the process group was also terminated (give OS brief cleanup time).
    let alive = true;
    for (let i = 0; i < 20; i += 1) {
      try {
        process.kill(grandchildPid, 0);
        await new Promise((r) => setTimeout(r, 50));
      } catch {
        alive = false;
        break;
      }
    }
    assert.equal(alive, false, `grandchild PID ${grandchildPid} should be terminated with process group`);
  } finally {
    if (grandchildPid > 0) {
      try { process.kill(grandchildPid, "SIGKILL"); } catch { /* already gone */ }
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
