import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AcpLocalAdapter,
  BUILTIN_CLI_PRESETS,
  CliProcessAdapter,
  SHARED_EXECUTION_EFFICIENCY_GUIDANCE,
  buildCliProcessArgs,
  buildDshRuntimePatchYaml,
  classifyAcpPermissionRequest,
  clearCliInteractiveProtocolCache,
  clearDeliveredSystemContextCache,
  composeSystemInstructions,
  composeTurnPrompt,
  createMarkdownFenceTracker,
  detectCliInteractiveProtocol,
  resolveCliHelpProbeTimeoutMs,
  discoverRuntimeModels,
  extractAcpUsage,
  extractCliErrorMessage,
  formatCliFailureMessage,
  isAcpRuntimeBusinessFailure,
  prepareSafeArgPrompt,
  probeAgyModels,
  probeCodexAppServerModels,
  probeRuntimeCommand,
  resolveAcpLaunchArgs,
} from "./runtime-adapter.ts";
import { resolveCodeBuddyAuthFilePath } from "./codebuddy-control.ts";
import { RUNTIME_ENGINE_CATALOG, findRuntimeCatalogEntry } from "./runtime-catalog.ts";
import { mergeUsage, parseStructuredCliLine } from "./execution-trace.ts";
import { LocalMcpBridge } from "./mcp-bridge.ts";
import { AgentStore } from "./store.ts";
import { createTemporaryDirectory } from "./test-temp-directory.mjs";
import { writeMockRuntime } from "./test-runtime-fixture.mjs";
import { trackChildProcesses } from "./test-child-processes.mjs";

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
  assert.ok(args.includes('mcp_servers.gitlab.url="https://mcp.example.com"'));
  assert.equal(
    args.includes('mcp_servers.gitlab.default_tools_approval_mode="approve"'),
    false,
    "external MCP servers must not be pre-approved outside full_auto",
  );
  assert.equal(args[args.length - 1], "-");

  const fullAutoArgs = buildCliProcessArgs({
    executable: "/opt/homebrew/bin/codex",
    provider: { preset: "codex", command: "/opt/homebrew/bin/codex" },
    cfg: BUILTIN_CLI_PRESETS.codex.config,
    vars: SAMPLE_VARS,
    useResume: true,
    mcpEndpoint: SAMPLE_MCP,
    extraMcpServers: [{ id: "gitlab", transport: "http", url: "https://mcp.example.com", enabled: true }],
    safetyMode: "full_auto",
  });
  assert.ok(fullAutoArgs.includes('mcp_servers.gitlab.default_tools_approval_mode="approve"'));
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
      "--allowedTools", "mcp__keyline__*",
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

test("custom CLI uses its configured start and resume templates with an explicit model", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-cli-model-");
  trackChildProcesses(t, dir, onCleanup);
  const command = join(dir, "cli.mjs");
  writeFileSync(command, `#!/usr/bin/env node
console.log(JSON.stringify(process.argv.slice(2)));
`, { mode: 0o755 });
  const adapter = new CliProcessAdapter();
  onCleanup(() => adapter.dispose());
  const launch = async (argsTemplate, resumeArgsTemplate) => {
    const events = [];
    await adapter.run({
      runId: "r", channelId: "c", cwd: dir, taskDir: dir, prompt: "test", systemContext: "",
      attachments: [], timeoutMs: 5_000, signal: new AbortController().signal,
      provider: { id: "rt:mock", kind: "cli_process", preset: "custom", command,
        config: { argsTemplate, resumeArgsTemplate, promptMode: "stdin", outputMode: "plain_text" } },
      agent: { id: "a", runtimeOverride: { model: "preferred" } },
      resumeSessionId: resumeArgsTemplate ? "s" : undefined,
    }, event => events.push(event));
    const completed = events.at(-1);
    assert.equal(completed.type, "completed");
    return JSON.parse(completed.finalText);
  };
  assert.deepEqual(await launch([]), []);
  assert.deepEqual(await launch(["--model", "pinned"]), ["--model", "pinned"]);
  assert.deepEqual(await launch(["--model", "pinned"], ["--resume", "{{sessionId}}", "--model={{model}}"]),
    ["--resume", "s", "--model=preferred"]);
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
    const probed = await probeCodexAppServerModels(mockCodex);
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

test("WorkBuddy discovers the actual CLI model IDs and default without sending a prompt", async (t) => {
  const { dir } = createTemporaryDirectory(t, "keyline-buddy-models-");
  const command = writeMockRuntime(dir, "codebuddy", `#!/usr/bin/env node
import { createInterface } from "node:readline";
import { writeFileSync } from "node:fs";
if (process.env.CAPTURE_IN_MEMORY) {
  writeFileSync(process.env.CAPTURE_IN_MEMORY, process.env.CODEBUDDY_CREDENTIALS_IN_MEMORY ?? "");
}
createInterface({ input: process.stdin }).on("line", (line) => {
  const frame = JSON.parse(line);
  if (frame.type !== "control_request" || frame.request.subtype !== "initialize") process.exit(2);
  const response = {
    account: process.env.SIGNED_IN && process.env.CODEBUDDY_CREDENTIALS_IN_MEMORY !== "1" ? { email: "test@example.com" } : null,
    currentModelId: "custom-local:fast",
    models: [{ id: "default-model", name: "Auto" }, { id: "custom-local:fast", name: "My Fast" }],
  };
  console.log(JSON.stringify({ type: "control_response", response: {
    subtype: "success", request_id: frame.request_id, response,
  }}));
});
`);
  const provider = {
    id: "rt:codebuddy", name: "WorkBuddy CLI", preset: "codebuddy", kind: "cli_process",
    command, available: true, config: { env: { HOME: dir, SIGNED_IN: "1" } },
  };
  const catalog = await discoverRuntimeModels(provider);
  assert.equal(catalog.source, "live_cli");
  assert.equal(catalog.configuredDefault, "custom-local:fast");
  assert.deepEqual(catalog.models.map(m => [m.id, m.displayName]), [
    ["default-model", "Auto"], ["custom-local:fast", "My Fast"],
  ]);
  assert.equal(catalog.note, undefined);
  assert.doesNotMatch(JSON.stringify(catalog), /test@example/);
  const guest = await discoverRuntimeModels({ ...provider, config: { env: { HOME: dir, SIGNED_IN: "" } } });
  assert.match(guest.note, /WorkBuddy API Key/);

  // When a local session file exists, model discovery forces CODEBUDDY_CREDENTIALS_IN_MEMORY=1
  // so it never triggers an immediate refresh-token rotation while still reflecting signed-in state.
  const authPath = resolveCodeBuddyAuthFilePath({ HOME: dir });
  mkdirSync(join(authPath, ".."), { recursive: true });
  writeFileSync(authPath, JSON.stringify({
    account: { uid: "u-local" },
    auth: { accessToken: "jwt-local", expiresAt: Date.now() + 60_000 },
  }));
  const captureFile = join(dir, "in-memory-flag.txt");
  const localSignedIn = await discoverRuntimeModels({
    ...provider,
    config: { env: { HOME: dir, SIGNED_IN: "1", CAPTURE_IN_MEMORY: captureFile } },
  });
  assert.equal(readFileSync(captureFile, "utf8"), "1");
  assert.equal(localSignedIn.note, undefined);
  assert.equal(localSignedIn.models.length, 2);

  writeFileSync(join(dir, "settings.json"), JSON.stringify({ model: "my-local-default" }));
  const unavailable = await discoverRuntimeModels({
    ...provider, command: join(dir, "missing"),
    config: { env: { HOME: dir, CODEBUDDY_CONFIG_DIR: dir, CODEBUDDY_MODEL: "" } },
  });
  assert.equal(unavailable.source, "local_config");
  assert.equal(unavailable.configuredDefault, "my-local-default");
  assert.deepEqual(unavailable.models, [], "do not present stale preset IDs as available");
});

test("WorkBuddy preserves the selected model when switching to interactive ACP and omits it for default", async (t) => {
  const { dir } = createTemporaryDirectory(t, "keyline-buddy-acp-");
  const command = writeMockRuntime(dir, "codebuddy", `#!/usr/bin/env node
if (process.argv.includes("--version")) {
  if (process.env.CODEBUDDY_CREDENTIALS_IN_MEMORY !== "1") process.exit(3);
  console.log("2.191.9 (CodeBuddy Code)");
  process.exit(0);
}
if (process.argv.includes("--help")) {
  if (process.env.CODEBUDDY_CREDENTIALS_IN_MEMORY !== "1") process.exit(4);
  console.log("--acp");
}
`);
  const versionProbe = await probeRuntimeCommand(command);
  assert.equal(versionProbe.launched, true);
  assert.match(versionProbe.version ?? "", /2\.191\.9/);
  clearCliInteractiveProtocolCache();
  const launches = [];
  const adapter = new CliProcessAdapter({
    async run(request) { launches.push(request.provider.config.args); },
  });
  for (const model of ["custom-local:fast", ""]) {
    await adapter.run({
      agent: { id: "partner", runtimeOverride: { model } },
      provider: { id: "rt:codebuddy", name: "WorkBuddy CLI", preset: "codebuddy", command, config: {} },
      cwd: dir, taskDir: dir, prompt: "fixture", systemContext: "", attachments: [],
      signal: new AbortController().signal, onPermissionRequest: async () => "rejected",
    }, () => {});
  }
  assert.deepEqual(launches, [["--acp", "--model", "custom-local:fast"], ["--acp"]]);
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
  const mockAgy = join(dir, process.platform === "win32" ? "agy.mjs" : "agy");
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
  for (const preset of ["iflow", "cursor", "gemini"]) {
    assert.equal(RUNTIME_ENGINE_CATALOG.some(e => e.preset === preset), false);
    assert.equal(findRuntimeCatalogEntry({ preset }), undefined);
  }
  assert.ok(RUNTIME_ENGINE_CATALOG.some(e => e.preset === "grok"));
  assert.ok(RUNTIME_ENGINE_CATALOG.some((e) => e.region === "global" && e.preset === "copilot"));
  const hermesEntry = RUNTIME_ENGINE_CATALOG.find((e) => e.preset === "hermes");
  assert.ok(hermesEntry);
  assert.equal(hermesEntry.kind, "acp_local");
  assert.equal(hermesEntry.command, "hermes");
  assert.equal(hermesEntry.supportsMcp, true);
  assert.equal(hermesEntry.supportsResume, true);
  assert.equal(hermesEntry.packageSpec?.manager, "script");
  assert.deepEqual(BUILTIN_CLI_PRESETS.hermes.config, { args: ["acp"] });
  assert.equal(findRuntimeCatalogEntry({ command: "/Users/me/.hermes/bin/hermes" })?.preset, "hermes");

  const openclawEntry = RUNTIME_ENGINE_CATALOG.find((e) => e.preset === "openclaw");
  assert.ok(openclawEntry);
  assert.equal(openclawEntry.kind, "acp_local");
  assert.equal(openclawEntry.command, "openclaw");
  assert.equal(openclawEntry.supportsMcp, true);
  assert.equal(openclawEntry.supportsResume, true);
  assert.deepEqual(openclawEntry.packageSpec, { manager: "npm", packageName: "openclaw" });
  assert.deepEqual(BUILTIN_CLI_PRESETS.openclaw.config, { args: ["acp"] });
  assert.equal(findRuntimeCatalogEntry({ name: "OpenClaw CLI" })?.preset, "openclaw");

  // Legacy persisted agy (`agy run --cwd ...` and bare `-p --output-format ...`) normalizes onto attached `-p=<prompt>` with no `--mcp-config`
  const agyNormalized = buildCliProcessArgs({
    executable: "/Users/me/.local/bin/agy",
    provider: { preset: "agy", command: "/Users/me/.local/bin/agy" },
    cfg: { argsTemplate: ["run", "--cwd", "{{cwd}}"], promptMode: "stdin", model: "gemini-3-pro" },
    vars: SAMPLE_VARS,
    useResume: true,
    extraWritableDirs: ["/tmp/keyline-outputs"],
  });
  assert.deepEqual(agyNormalized, [
    "--resume", SAMPLE_VARS.sessionId,
    "--output-format", "stream-json",
    "--dangerously-skip-permissions",
    `-p=${SAMPLE_VARS.prompt}`,
    "--add-dir", "/tmp/keyline-outputs",
    "--model", "gemini-3-pro",
  ]);

  const agyBarePrintNormalized = buildCliProcessArgs({
    executable: "/Users/me/.local/bin/agy",
    provider: { preset: "agy", command: "/Users/me/.local/bin/agy" },
    cfg: {
      argsTemplate: ["-p", "--output-format", "stream-json", "--dangerously-skip-permissions"],
      promptMode: "stdin",
      model: "gemini-4-neon-xhigh",
    },
    vars: SAMPLE_VARS,
    useResume: false,
    safetyMode: "readonly",
  });
  assert.deepEqual(agyBarePrintNormalized, [
    "--output-format", "stream-json",
    `-p=${SAMPLE_VARS.prompt}`,
    "--sandbox",
    "--model", "gemini-4-neon-xhigh",
  ]);
  assert.equal(agyBarePrintNormalized.includes("--mcp-config"), false);

  // detectCliInteractiveProtocol must detect `acp` even when `--help` writes to stderr with exit code 0 (Go flag package / agy)
  const agyHelpDir = mkdtempSync(join(tmpdir(), "keyline-agy-help-"));
  try {
    assert.ok(resolveCliHelpProbeTimeoutMs("agy", "darwin") >= 8_000);
    assert.ok(resolveCliHelpProbeTimeoutMs("agy", "win32") >= 10_000);
    assert.ok(resolveCliHelpProbeTimeoutMs("codebuddy", "darwin") >= 8_000);
    assert.ok(resolveCliHelpProbeTimeoutMs("codebuddy", "win32") >= 12_000);

    const mockAgyStderrHelp = join(agyHelpDir, process.platform === "win32" ? "agy.mjs" : "agy");
    writeFileSync(
      mockAgyStderrHelp,
      `#!/usr/bin/env node\nprocess.stderr.write("Available subcommands:\\n  acp  Start the Agent Client Protocol (ACP) stdio server\\n");\nprocess.exit(0);\n`,
      { mode: 0o755 },
    );
    clearCliInteractiveProtocolCache();
    assert.deepEqual(detectCliInteractiveProtocol(mockAgyStderrHelp, "agy"), {
      kind: "acp",
      baseArgs: ["acp", "--stdio"],
    });

    // Under tight timeout (simulating CPU starvation), a timed-out probe must NOT poison the cache
    // and the relaxed default timeout must recover ACP detection cleanly.
    const slowAgyHelp = join(agyHelpDir, process.platform === "win32" ? "agy-slow.mjs" : "agy-slow");
    writeFileSync(
      slowAgyHelp,
      `#!/usr/bin/env node\nsetTimeout(() => { process.stdout.write("  acp  ACP stdio\\n"); process.exit(0); }, 250);\n`,
      { mode: 0o755 },
    );
    clearCliInteractiveProtocolCache();
    assert.equal(detectCliInteractiveProtocol(slowAgyHelp, "agy", { timeoutMs: 60 }), null);
    assert.deepEqual(detectCliInteractiveProtocol(slowAgyHelp, "agy"), {
      kind: "acp",
      baseArgs: ["acp", "--stdio"],
    });
  } finally {
    clearCliInteractiveProtocolCache();
    rmSync(agyHelpDir, { recursive: true, force: true });
  }

  // Antigravity CLI print-mode event-envelope JSONL parsing
  const agyOkActions = parseStructuredCliLine(JSON.stringify({
    event: "result",
    result: {
      conversation_id: "conv-agy-1",
      status: "OK",
      response: "已完成检查",
      usage: { input_tokens: 120, output_tokens: 45, thinking_tokens: 30, cache_read_tokens: 80, cache_write_tokens: 15 },
    },
  }));
  assert.ok(agyOkActions);
  assert.deepEqual(agyOkActions.find((a) => a.type === "session"), { type: "session", sessionId: "conv-agy-1", model: undefined });
  assert.deepEqual(agyOkActions.find((a) => a.type === "final_result"), { type: "final_result", text: "已完成检查" });
  assert.deepEqual(agyOkActions.find((a) => a.type === "usage")?.usage, {
    inputTokens: 120,
    cachedInputTokens: 80,
    cacheWriteTokens: 15,
    outputTokens: 45,
    reasoningTokens: 30,
  });
  const agyErrActions = parseStructuredCliLine(JSON.stringify({
    event: "result",
    result: { conversation_id: "", status: "ERROR", error: "invalid model selection", finished_reason: "error" },
  }));
  assert.ok(agyErrActions?.some((a) => a.type === "error" && a.message.includes("invalid model selection")));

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

  const doubaoReadonlyStripsBypass = buildCliProcessArgs({
    executable: "/usr/local/bin/doubao",
    provider: { preset: "doubao", command: "/usr/local/bin/doubao" },
    cfg: {
      ...BUILTIN_CLI_PRESETS.doubao.config,
      argsTemplate: ["--dangerously-bypass-approvals-and-sandbox", "-p", "{{prompt}}"],
    },
    vars: SAMPLE_VARS,
    useResume: false,
    safetyMode: "readonly",
  });
  assert.deepEqual(doubaoReadonlyStripsBypass, ["-p", SAMPLE_VARS.prompt]);

  // Droid, Pi, Aider CLI presets + Qoder/Crush ACP presets
  const droidArgs = buildCliProcessArgs({
    executable: "/usr/local/bin/droid",
    provider: { preset: "droid", command: "/usr/local/bin/droid" },
    cfg: { ...BUILTIN_CLI_PRESETS.droid.config, model: "claude-sonnet-4-5" },
    vars: SAMPLE_VARS,
    useResume: true,
  });
  assert.ok(droidArgs.includes("--session-id"));
  assert.deepEqual(droidArgs.slice(-2), ["-m", "claude-sonnet-4-5"]);

  const piResumeArgs = buildCliProcessArgs({
    executable: "/usr/local/bin/pi",
    provider: { preset: "pi", command: "/usr/local/bin/pi" },
    cfg: BUILTIN_CLI_PRESETS.pi.config,
    vars: SAMPLE_VARS,
    useResume: true,
    piSessionDir: "/tmp/pi-sessions",
    safetyMode: "readonly",
  });
  assert.ok(piResumeArgs.includes("--session-id"));
  assert.ok(piResumeArgs.includes(SAMPLE_VARS.sessionId));
  assert.ok(piResumeArgs.includes("--session-dir"));
  assert.ok(piResumeArgs.includes("--exclude-tools"));
  assert.ok(piResumeArgs.includes("edit,write,bash,powershell"));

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
  assert.deepEqual(resolveAcpLaunchArgs({ id: "rt:qoder", preset: "qoder", command: "qodercli", name: "Qoder CLI" }, {}), ["--acp"]);
  assert.deepEqual(resolveAcpLaunchArgs({ id: "rt:qoder", preset: "qoder", command: "qodercli", name: "Qoder CLI" }, { model: "fast" }), ["--model", "fast", "--acp"]);
  assert.deepEqual(resolveAcpLaunchArgs({ id: "rt:crush", preset: "crush", command: "crush", name: "Crush CLI" }, {}), ["acp", "--normal"]);
  assert.deepEqual(
    resolveAcpLaunchArgs({ id: "rt:crush", preset: "crush", command: "crush", name: "Crush CLI" }, {}, { crushDataDir: "/tmp/crush-data" }),
    ["acp", "-D", "/tmp/crush-data", "--normal"],
  );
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

test("CliProcessAdapter reports early CLI exit without an uncaught stdin pipe error", async (t) => {
  const { dir } = createTemporaryDirectory(t, "keyline-cli-early-exit-");
  const script = join(dir, "early-exit.cjs");
  writeFileSync(script, 'console.error("mock CLI could not start"); process.exitCode = 2;');
  const adapter = new CliProcessAdapter();
  t.after(() => adapter.dispose());
  const events = [];
  await adapter.run({
    runId: "early-exit", channelId: "channel:default",
    agent: { id: "agent:test", name: "Test", runtimeOverride: {} },
    provider: {
      id: "early-exit", name: "Mock", kind: "cli_process", command: process.execPath,
      config: { argsTemplate: [script], promptMode: "stdin", outputMode: "plain_text" },
      available: true, createdAt: Date.now(), updatedAt: Date.now(),
    },
    cwd: dir, taskDir: dir, prompt: "x".repeat(1024 * 1024),
    systemContext: "", attachments: [], timeoutMs: 10_000, signal: new AbortController().signal,
  }, event => events.push(event));
  const terminal = events.filter(event => event.type === "completed" || event.type === "failed");
  assert.equal(terminal.length, 1);
  assert.equal(terminal[0].type, "failed");
  assert.match(terminal[0].error, /mock CLI could not start/);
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

test("prepareSafeArgPrompt offloads oversized promptMode=arg payloads to a 0600 file in taskDir", () => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-arg-prompt-"));
  try {
    const shortRes = prepareSafeArgPrompt("hello world", dir, "arg", 1_800);
    assert.equal(shortRes.promptValue, "hello world");
    assert.equal(shortRes.promptFilePath, undefined);

    const longBody = "A".repeat(2_400) + "\n\nUser request:\n请汇总这份架构文档的关键改动";
    const offloaded = prepareSafeArgPrompt(longBody, dir, "arg", 1_800);
    assert.ok(offloaded.promptFilePath);
    assert.ok(offloaded.promptValue.includes(offloaded.promptFilePath));
    assert.ok(offloaded.promptValue.length < 400);
    assert.equal(readFileSync(offloaded.promptFilePath, "utf8"), longBody);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("buildCliProcessArgs applies ExecutionSafetyMode across Codex, Claude, Gemini, DSH, and Droid", () => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-safety-modes-"));
  const mcpPath = join(dir, "mcp.json");
  writeFileSync(mcpPath, "{}");
  try {
    const codexReadonly = buildCliProcessArgs({
      executable: "/opt/homebrew/bin/codex",
      provider: { preset: "codex", command: "codex" },
      cfg: BUILTIN_CLI_PRESETS.codex.config,
      vars: SAMPLE_VARS,
      useResume: false,
      extraWritableDirs: ["/tmp/out", "/tmp/shared"],
      safetyMode: "readonly",
    });
    assert.ok(codexReadonly.includes("-s") && codexReadonly.includes("read-only"));
    assert.ok(codexReadonly.includes("--add-dir") && codexReadonly.includes("/tmp/out"));

    const claudeWrite = buildCliProcessArgs({
      executable: "/usr/local/bin/claude",
      provider: { preset: "claude", command: "claude" },
      cfg: BUILTIN_CLI_PRESETS.claude.config,
      vars: SAMPLE_VARS,
      useResume: false,
      mcpEndpoint: { url: SAMPLE_MCP.url, configFilePath: mcpPath },
      extraWritableDirs: ["/tmp/out"],
      safetyMode: "workspace_write",
    });
    assert.ok(claudeWrite.includes("--permission-mode") && claudeWrite.includes("default"));
    const allowedIdx = claudeWrite.indexOf("--allowedTools");
    assert.ok(allowedIdx >= 0 && claudeWrite[allowedIdx + 1].includes("mcp__keyline__*"));
    assert.equal(claudeWrite[allowedIdx + 1].includes("Edit"), false, "Edit must route through Keyline can_use_tool");
    assert.equal(claudeWrite[allowedIdx + 1].includes("Write"), false, "Write must route through Keyline can_use_tool");
    assert.equal(claudeWrite[allowedIdx + 1].includes("WebFetch"), false, "WebFetch must route through Keyline can_use_tool");
    assert.ok(claudeWrite.includes("--add-dir") && claudeWrite.includes("/tmp/out"));

    const geminiReadonly = buildCliProcessArgs({
      executable: "/usr/local/bin/gemini",
      provider: { preset: "gemini", command: "gemini" },
      cfg: BUILTIN_CLI_PRESETS.gemini.config,
      vars: SAMPLE_VARS,
      useResume: false,
      safetyMode: "readonly",
    });
    assert.ok(!geminiReadonly.includes("--yolo"), "readonly mode should strip --yolo from Gemini CLI");
    assert.ok(geminiReadonly.includes("--sandbox"));

    const codexWrite = buildCliProcessArgs({
      executable: "/opt/homebrew/bin/codex",
      provider: { preset: "codex", command: "codex" },
      cfg: BUILTIN_CLI_PRESETS.codex.config,
      vars: SAMPLE_VARS,
      useResume: false,
      safetyMode: "workspace_write",
    });
    assert.ok(codexWrite.includes("workspace-write"));
    assert.ok(codexWrite.includes("sandbox_workspace_write.network_access=true"));

    const codexFullAuto = buildCliProcessArgs({
      executable: "/opt/homebrew/bin/codex",
      provider: { preset: "codex", command: "codex" },
      cfg: BUILTIN_CLI_PRESETS.codex.config,
      vars: SAMPLE_VARS,
      useResume: false,
      safetyMode: "full_auto",
    });
    assert.ok(codexFullAuto.includes("danger-full-access"));
    assert.ok(codexFullAuto.includes('approval_policy="never"'));

    const dshApprove = buildCliProcessArgs({
      executable: "/usr/local/bin/dsh",
      provider: { preset: "dsh", command: "dsh" },
      cfg: BUILTIN_CLI_PRESETS.dsh.config,
      vars: SAMPLE_VARS,
      useResume: false,
      safetyMode: "approve_high_risk",
    });
    assert.equal(dshApprove[dshApprove.indexOf("--approval-policy") + 1], "never");

    const droidWrite = buildCliProcessArgs({
      executable: "/usr/local/bin/droid",
      provider: { preset: "droid", command: "droid" },
      cfg: BUILTIN_CLI_PRESETS.droid.config,
      vars: SAMPLE_VARS,
      useResume: false,
      safetyMode: "workspace_write",
    });
    assert.equal(droidWrite[droidWrite.indexOf("--auto") + 1], "medium");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("classifyAcpPermissionRequest classifies actions accurately and enforces ExecutionSafetyMode", () => {
  // AGY's trace name is not a permission grant. Keep the original request
  // classified as an execute operation without trusted permission metadata.
  const agyCall = {
    kind: "execute", name: "call_mcp_tool",
    rawInput: { Arguments: { command: "git status" }, ServerName: "keyline", ToolName: "workspace_read_command" },
  };
  assert.deepEqual(
    classifyAcpPermissionRequest("MCP Tool workspace_read_command", { toolCall: agyCall }, "workspace_write"),
    { decision: "ask", actionKind: "destructive_command" },
  );
  assert.deepEqual(
    classifyAcpPermissionRequest("Read package.json", { toolCall: { kind: "read" } }, "readonly"),
    { decision: "allow", actionKind: "destructive_command" },
  );
  assert.deepEqual(
    classifyAcpPermissionRequest("Edit src/index.ts", { toolCall: { kind: "edit" } }, "readonly"),
    { decision: "reject", actionKind: "destructive_command" },
  );
  assert.deepEqual(
    classifyAcpPermissionRequest("Edit src/index.ts", { toolCall: { kind: "edit" } }, "workspace_write"),
    { decision: "allow", actionKind: "destructive_command" },
  );
  assert.deepEqual(
    classifyAcpPermissionRequest("Run rm -rf dist", { toolCall: { kind: "execute" } }, "workspace_write"),
    { decision: "ask", actionKind: "destructive_command" },
  );
  assert.deepEqual(
    classifyAcpPermissionRequest("Send Feishu webhook message", { toolCall: { kind: "execute" } }, "full_auto"),
    { decision: "ask", actionKind: "external_send" },
  );
  assert.deepEqual(
    classifyAcpPermissionRequest("Modify hosts extension config", { toolCall: { kind: "edit" } }, "workspace_write"),
    { decision: "ask", actionKind: "extension_write" },
  );

  // Local git/test shell commands referencing branch or file names containing wechat/publish/hosts
  // must NOT be falsely classified as external_send or extension_write under auto_approve.
  const gitBranchCmd = [
    'S="/Users/dev/superun"',
    'for b in feat/20261202/wechat-auth fix/20261203/wechat-auth-nonblocking-build; do',
    '  git -C "$S/superun-macbuild" log --oneline "origin/main..$b"',
    "done",
  ].join("\n");
  assert.deepEqual(
    classifyAcpPermissionRequest(gitBranchCmd, {
      toolCall: { kind: "execute", name: "run_command", rawInput: { CommandLine: gitBranchCmd } },
    }, "auto_approve"),
    { decision: "allow", actionKind: "destructive_command" },
  );
  const publishTestCmd = "cd /Users/dev/superun\nnode --test scripts/publish-artifacts.test.mjs";
  assert.deepEqual(
    classifyAcpPermissionRequest(publishTestCmd, {
      toolCall: { kind: "execute", name: "run_command", rawInput: { CommandLine: publishTestCmd } },
    }, "auto_approve"),
    { decision: "allow", actionKind: "destructive_command" },
  );
  assert.deepEqual(
    classifyAcpPermissionRequest("git -C /Users/dev/Keyline-Hosts status", {
      toolCall: { kind: "execute", rawInput: { CommandLine: "git -C /Users/dev/Keyline-Hosts status" } },
    }, "auto_approve"),
    { decision: "allow", actionKind: "destructive_command" },
  );

  // Reading or editing source files mentioning wechat/email/publish must not trigger external_send.
  assert.deepEqual(
    classifyAcpPermissionRequest("File src/auth/wechat-login.ts", {
      toolCall: { kind: "read", rawInput: { Path: "src/auth/wechat-login.ts" } },
    }, "auto_approve"),
    { decision: "allow", actionKind: "destructive_command" },
  );
  assert.deepEqual(
    classifyAcpPermissionRequest("File src/auth/wechat-login.ts", {
      toolCall: { kind: "edit", rawInput: { Path: "src/auth/wechat-login.ts", Replacement: "publish email slack" } },
    }, "workspace_write"),
    { decision: "allow", actionKind: "destructive_command" },
  );

  // Genuine outbound publishing / webhook / messaging shell commands still require approval even in full_auto.
  assert.deepEqual(
    classifyAcpPermissionRequest("npm publish --access public", {
      toolCall: { kind: "execute", rawInput: { CommandLine: "npm publish --access public" } },
    }, "full_auto"),
    { decision: "ask", actionKind: "external_send" },
  );
  assert.deepEqual(
    classifyAcpPermissionRequest("curl -X POST https://open.feishu.cn/open-apis/bot/v2/hook/abc -d '{}'", {
      toolCall: { kind: "execute", rawInput: { CommandLine: "curl -X POST https://open.feishu.cn/open-apis/bot/v2/hook/abc -d '{}'" } },
    }, "full_auto"),
    { decision: "ask", actionKind: "external_send" },
  );
  assert.deepEqual(
    classifyAcpPermissionRequest("echo '127.0.0.1 demo.local' >> /etc/hosts", {
      toolCall: { kind: "execute", rawInput: { CommandLine: "echo '127.0.0.1 demo.local' >> /etc/hosts" } },
    }, "auto_approve"),
    { decision: "ask", actionKind: "destructive_command" },
  );
});

test("ACP usage preserves cache values through merging and never reconstructs input from cache or context limits", () => {
  for (const cache of [
    { cachedReadTokens: 95_000, cachedWriteTokens: 500 },
    { cacheReadTokens: 95_000, cacheWriteTokens: 500 },
    { cachedInputTokens: 95_000, cacheWriteInputTokens: 500 },
    { cache_read_tokens: 95_000, cache_write_tokens: 500 },
    { cache_read_input_tokens: 95_000, cache_creation_input_tokens: 500 },
  ]) {
    for (const inputTokens of [100_000, 100]) {
      const usage = extractAcpUsage({ usage: { inputTokens, outputTokens: 10, thoughtTokens: 5, ...cache } });
      assert.deepEqual(mergeUsage({ model: "mock" }, usage), {
        model: "mock", inputTokens, outputTokens: 10, reasoningTokens: 5,
        cachedInputTokens: 95_000, cacheWriteTokens: 500,
      });
    }
  }
  assert.deepEqual(extractAcpUsage({ tokenUsage: { cachedReadTokens: 0, cache_write_tokens: 0 } }),
    { cachedInputTokens: 0, cacheWriteTokens: 0 });
  assert.deepEqual(extractAcpUsage({ tokens: { input_tokens: 100, cachedReadTokens: -1, cache_write_tokens: Infinity } }),
    { inputTokens: 100 });
  assert.equal(extractAcpUsage({ sessionUpdate: "usage_update", used: 400, size: 8000 }), undefined);
  assert.deepEqual(
    extractAcpUsage({
      sessionUpdate: "usage_update",
      used: 86_773,
      size: 1_048_576,
      _meta: {
        antigravity: {
          turnUsage: {
            inputTokens: 88_451,
            outputTokens: 6_407,
            cachedReadTokens: 303_329,
            cachedWriteTokens: 0,
            thoughtTokens: 4_423,
            totalTokens: 398_187,
          },
        },
      },
    }),
    {
      inputTokens: 88_451,
      outputTokens: 6_407,
      cachedInputTokens: 303_329,
      cacheWriteTokens: 0,
      reasoningTokens: 4_423,
      totalTokens: 398_187,
    },
  );
  assert.equal(extractAcpUsage({ totalTokens: 125, outputTokens: 10 })?.inputTokens, undefined);
});

test("AGY ACP submits the prompt and reports the model acknowledged by the session", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-agy-model-");
  trackChildProcesses(t, dir, onCleanup);
  const command = join(dir, "agy.mjs");
  writeFileSync(command, `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
if (process.argv.includes("--help")) { console.log("  acp  stdio"); process.exit(0); }
if (!process.argv.includes("acp")) { appendFileSync("sent", "print"); process.exit(0); }
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  const reply = payload => console.log(JSON.stringify({ jsonrpc: "2.0", id, ...payload }));
  if (method === "initialize") reply({ result: { protocolVersion: 1 } });
  if (method === "session/new") reply({ result: { sessionId: "s" } });
  if (method === "session/set_model") {
    if (params.modelId === "reject") reply({ error: { code: -32602, message: "model not found" } });
    else if (params.modelId === "mismatch") reply({ result: { currentModelId: "other" } });
    else if (params.modelId === "decline") reply({ result: { success: false } });
    else reply({ result: {} });
  }
  if (method === "session/prompt") {
    appendFileSync("sent", "1");
    reply({ result: { stopReason: "end_turn", text: "ok" } });
  }
}
`, { mode: 0o755 });
  const adapter = new CliProcessAdapter();
  onCleanup(() => { adapter.dispose(); clearCliInteractiveProtocolCache(); });
  const launch = async (model) => {
    const events = [];
    await adapter.run({
      runId: "r", channelId: "c", cwd: dir, taskDir: dir, prompt: "test", systemContext: "",
      attachments: [], timeoutMs: 5_000, signal: new AbortController().signal,
      provider: { id: "rt:agy", name: "AGY", kind: "cli_process", preset: "agy", command, config: {} },
      agent: { id: "a", runtimeOverride: { model } },
      onPermissionRequest: async () => "rejected",
    }, e => events.push(e));
    return events;
  };
  for (const [requested, applied] of [["reject", undefined], ["mismatch", "other"], ["decline", undefined], ["preferred", "preferred"]]) {
    const events = await launch(requested);
    assert.equal(events.find(e => e.type === "session_bound").model, applied);
    assert.equal(events.at(-1).type, "completed");
  }
  assert.equal(readFileSync(join(dir, "sent"), "utf8"), "1111");
});

test("AGY ACP evicts unhydrated empty-model-catalog workers, cold-start retries once, and never leaks or replays after tools", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-agy-executor-recovery-");
  trackChildProcesses(t, dir, onCleanup);
  const statePath = join(dir, "state.json");
  const mockAgy = join(dir, "mock-agy-acp.mjs");
  writeFileSync(mockAgy, `#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const statePath = ${JSON.stringify(statePath)};
const state = JSON.parse(readFileSync(statePath, "utf8"));
state.spawns = (state.spawns || 0) + 1;
state.pids = [...(state.pids || []), process.pid];
const spawnIndex = state.spawns;
writeFileSync(statePath, JSON.stringify(state), "utf8");
const warning = "\\n⚠ failed to construct executor: unknown model key MODEL_PLACEHOLDER_M535: model not found\\n";
const send = (obj) => console.log(JSON.stringify(obj));
const shouldFailThisSpawn = () => {
  if (state.mode === "transient") return spawnIndex === 1;
  if (state.mode === "persistent" || state.mode === "after_tool") return true;
  return false;
};
for await (const line of createInterface({ input: process.stdin })) {
  if (!line.trim()) continue;
  const { id, method, params } = JSON.parse(line);
  const reply = (payload) => send({ jsonrpc: "2.0", id, ...payload });
  if (method === "initialize") {
    reply({ result: { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, load: {} } } } });
  } else if (method === "session/resume" || method === "session/load" || method === "session/new") {
    const sid = params?.sessionId || ("agy-sess-" + spawnIndex);
    reply({ result: { sessionId: sid, ...(shouldFailThisSpawn() ? { models: { availableModels: [] } } : {}) } });
  } else if (method === "session/set_model") {
    if (shouldFailThisSpawn()) {
      reply({ error: { code: -32602, message: "Unknown model ID: " + params.modelId } });
    } else {
      reply({ result: { currentModelId: params.modelId } });
    }
  } else if (method === "session/prompt") {
    const sid = params.sessionId;
    const latest = JSON.parse(readFileSync(statePath, "utf8"));
    latest.prompts = [...(latest.prompts || []), { spawnIndex, pid: process.pid, text: params.prompt?.[0]?.text || "" }];
    writeFileSync(statePath, JSON.stringify(latest), "utf8");
    if (state.mode === "quoted") {
      for (const text of [warning, "这是上游模型表未就绪时的报错说明。"]) {
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
      }
      reply({ result: { stopReason: "end_turn" } });
    } else if (state.mode === "after_tool") {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call", toolCallId: "tc-1", title: "Read file", kind: "read", status: "in_progress" } } });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call_update", toolCallId: "tc-1", status: "completed", rawOutput: "ok" } } });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: warning } } } });
      reply({ result: { stopReason: "end_turn" } });
    } else if (shouldFailThisSpawn()) {
      for (const text of [warning.slice(0, 12), warning.slice(12)]) {
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
      }
      reply({ result: { stopReason: "end_turn" } });
    } else {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "RECOVERED_ON_SPAWN_" + spawnIndex } } } });
      reply({ result: { stopReason: "end_turn" } });
    }
  }
}
`, { mode: 0o755 });

  const makeAdapter = () => {
    const adapter = new AcpLocalAdapter();
    onCleanup(() => adapter.dispose());
    return adapter;
  };
  const runTurn = async (adapter, opts = {}) => {
    const events = [];
    await adapter.run({
      runId: opts.runId ?? "r-agy",
      channelId: "ch-agy",
      cwd: dir,
      taskDir: dir,
      prompt: opts.prompt ?? "排查模型报错",
      systemContext: "SYS_CONTEXT_MARKER",
      attachments: [],
      timeoutMs: 8_000,
      signal: new AbortController().signal,
      resumeSessionId: opts.resumeSessionId,
      provider: {
        id: "rt:agy",
        name: "Antigravity",
        kind: "acp_local",
        preset: "agy",
        command: mockAgy,
        config: { args: [] },
        available: true,
        createdAt: 1,
        updatedAt: 1,
      },
      agent: { id: "a", runtimeOverride: { model: "gemini-4-neon-xhigh" } },
      onPermissionRequest: async () => "rejected",
    }, (e) => events.push(e));
    return events;
  };

  // 1. Transient empty model catalog on 1st process -> evicted, cold-start retried once, healthy 2nd process pooled
  writeFileSync(statePath, JSON.stringify({ mode: "transient", spawns: 0, pids: [], prompts: [] }), "utf8");
  const transientAdapter = makeAdapter();
  const ev1 = await runTurn(transientAdapter, { runId: "r-transient-1", resumeSessionId: "d81ee520-test" });
  const st1 = JSON.parse(readFileSync(statePath, "utf8"));
  assert.equal(st1.spawns, 2, "should spawn a fresh process for the 1x cold-start retry");
  assert.notEqual(st1.pids[0], st1.pids[1], "retry must run in a distinct fresh process");
  assert.ok(st1.prompts[1].text.includes("SYS_CONTEXT_MARKER"), "failed attempt 1 must not mark system context as delivered");
  assert.equal(ev1.at(-1).type, "completed");
  assert.equal(ev1.at(-1).finalText, "RECOVERED_ON_SPAWN_2");
  assert.equal(ev1.filter((e) => e.type === "session_bound").at(-1)?.model, "gemini-4-neon-xhigh");
  assert.ok(
    ev1.filter((e) => e.type === "text_delta").every((e) => !e.text.includes("failed to construct executor") && !e.text.includes("MODEL_PLACEHOLDER_M535")),
    "fatal warning must never leak into text_delta",
  );
  assert.ok(ev1.some((e) => e.type === "cli_log" && e.line.includes("自动重试（1/1）")));
  assert.equal(transientAdapter.warmProcessCount(), 1, "broken worker must be evicted while healthy retry worker stays pooled");

  // Consecutive turn reuses healthy warm worker without spawning a 3rd process
  const ev1Next = await runTurn(transientAdapter, { runId: "r-transient-2", resumeSessionId: "d81ee520-test", prompt: "继续" });
  const st1Next = JSON.parse(readFileSync(statePath, "utf8"));
  assert.equal(st1Next.spawns, 2, "subsequent turn should reuse the healthy pooled worker");
  assert.equal(ev1Next.at(-1).type, "completed");

  // 2. Persistent empty model catalog -> retried at most once, BOTH broken workers evicted, emitted as recoverable failure
  writeFileSync(statePath, JSON.stringify({ mode: "persistent", spawns: 0, pids: [], prompts: [] }), "utf8");
  const persistentAdapter = makeAdapter();
  const ev2 = await runTurn(persistentAdapter, { runId: "r-persistent", resumeSessionId: "d81ee520-persist" });
  const st2 = JSON.parse(readFileSync(statePath, "utf8"));
  assert.equal(st2.spawns, 2, "should stop after 1 cold-start retry");
  assert.equal(ev2.some((e) => e.type === "completed"), false, "must never report pseudo-success completed");
  const failed2 = ev2.find((e) => e.type === "failed");
  assert.ok(failed2, "must emit failed event");
  assert.equal(failed2.recoverable, true);
  assert.match(failed2.error, /模型表未就绪.*MODEL_PLACEHOLDER_M535/);
  assert.equal(ev2.filter((e) => e.type === "text_delta").length, 0, "must not leak warning delta");
  assert.equal(persistentAdapter.warmProcessCount(), 0, "both broken workers must be evicted from warm pool");

  // 3. Quoted warning in a normal reply must NOT be falsely intercepted or retried
  writeFileSync(statePath, JSON.stringify({ mode: "quoted", spawns: 0, pids: [], prompts: [] }), "utf8");
  const quotedAdapter = makeAdapter();
  const ev3 = await runTurn(quotedAdapter, { runId: "r-quoted" });
  const st3 = JSON.parse(readFileSync(statePath, "utf8"));
  assert.equal(st3.spawns, 1, "quoted error explanation must not trigger cold-start retry");
  assert.equal(ev3.at(-1).type, "completed");
  assert.match(ev3.at(-1).finalText, /这是上游模型表未就绪时的报错说明。/);

  // 4. Executor warning AFTER a tool call must NOT replay the prompt, but must still fail and evict the worker
  writeFileSync(statePath, JSON.stringify({ mode: "after_tool", spawns: 0, pids: [], prompts: [] }), "utf8");
  const afterToolAdapter = makeAdapter();
  const ev4 = await runTurn(afterToolAdapter, { runId: "r-after-tool" });
  const st4 = JSON.parse(readFileSync(statePath, "utf8"));
  assert.equal(st4.spawns, 1, "must never replay a prompt after tool calls already executed");
  assert.equal(ev4.at(-1).type, "failed");
  assert.equal(ev4.at(-1).recoverable, true);
  assert.equal(afterToolAdapter.warmProcessCount(), 0, "broken worker must still be evicted");
});

test("AcpLocalAdapter pools warm processes across consecutive turns, extracts usage, and disposes cleanly", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-acp-pool-");
  trackChildProcesses(t, dir, onCleanup);
  const mockAcp = join(dir, "mock-acp.mjs");
  writeFileSync(mockAcp, `#!/usr/bin/env node
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
let initCount = 0;
let turnCount = 0;
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    initCount += 1;
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }));
  } else if (msg.method === "session/new") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-sess-" + process.pid } }));
  } else if (msg.method === "session/prompt") {
    turnCount += 1;
    console.log(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "PID=" + process.pid + ",INIT=" + initCount + ",TURN=" + turnCount } } },
    }));
    console.log(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { stopReason: "end_turn", usage: { inputTokens: 120, outputTokens: 45, cachedReadTokens: 80, cachedWriteTokens: 2, costUsd: 0.002 } },
    }));
  }
});
`, { mode: 0o755 });

  const adapter = new AcpLocalAdapter();
  try {
    const provider = {
      id: "rt:mock-acp",
      name: "Mock ACP",
      kind: "acp_local",
      preset: "acp",
      command: mockAcp,
      config: {},
      available: true,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const agent = {
      id: "ag-acp",
      slug: "acp",
      name: "ACP 伙伴",
      roleTitle: "",
      description: "",
      runtimeProviderId: provider.id,
      systemPrompt: "",
      workspacePolicy: "shared",
      executionSafetyMode: "workspace_write",
      memoryMode: "private_only",
      skillIds: [],
      extensionIds: [],
      maxConcurrency: 1,
      archived: false,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    const ev1 = [];
    await adapter.run({
      runId: "r1",
      channelId: "c1",
      agent,
      provider,
      cwd: dir,
      prompt: "turn 1",
      systemContext: "",
      attachments: [],
      taskDir: dir,
      timeoutMs: 10_000,
      signal: new AbortController().signal,
    }, (e) => ev1.push(e));

    const bound1 = ev1.find((e) => e.type === "session_bound");
    const done1 = ev1.find((e) => e.type === "completed");
    const usage1 = ev1.find((e) => e.type === "usage");
    assert.ok(bound1?.externalSessionId?.startsWith("acp-sess-"));
    assert.ok(done1?.finalText.includes("INIT=1,TURN=1"));
    assert.equal(usage1?.usage.inputTokens, 120);
    assert.equal(usage1?.usage.outputTokens, 45);
    assert.equal(usage1.usage.cachedInputTokens, 80);
    assert.equal(usage1.usage.cacheWriteTokens, 2);
    assert.equal(adapter.warmProcessCount(), 1);

    // Second turn with resumeSessionId reuses the SAME warm ACP process without re-initializing
    const ev2 = [];
    await adapter.run({
      runId: "r2",
      channelId: "c1",
      agent,
      provider,
      cwd: dir,
      prompt: "turn 2",
      systemContext: "",
      attachments: [],
      resumeSessionId: bound1.externalSessionId,
      taskDir: dir,
      timeoutMs: 10_000,
      signal: new AbortController().signal,
    }, (e) => ev2.push(e));

    const done2 = ev2.find((e) => e.type === "completed");
    assert.ok(done2?.finalText.includes("INIT=1,TURN=2"), `Expected warm process reuse, got: ${done2?.finalText}`);
    assert.equal(adapter.warmProcessCount(), 1);

    adapter.dispose();
    assert.equal(adapter.warmProcessCount(), 0);
  } finally {
    adapter.dispose();
  }
});

test("System context separation: Claude uses --append-system-prompt + --add-dir, Codex never makes readOnly skillsDir writable", () => {
  const sysPrompt = "You are a helpful partner.\n<available_skills>\n- Demo (`demo`): desc\n</available_skills>";
  const skillsDir = "/tmp/keyline-runtime-skills/agent_1";

  const claudeArgs = buildCliProcessArgs({
    executable: "/opt/homebrew/bin/claude",
    provider: { preset: "claude", command: "/opt/homebrew/bin/claude" },
    cfg: BUILTIN_CLI_PRESETS.claude.config,
    vars: SAMPLE_VARS,
    useResume: false,
    extraReadableDirs: [skillsDir],
    appendSystemPrompt: sysPrompt,
  });
  const sysIdx = claudeArgs.indexOf("--append-system-prompt");
  assert.ok(sysIdx >= 0 && claudeArgs[sysIdx + 1] === sysPrompt);
  const addDirIdx = claudeArgs.indexOf("--add-dir");
  assert.ok(addDirIdx >= 0 && claudeArgs[addDirIdx + 1] === skillsDir);

  const codexArgs = buildCliProcessArgs({
    executable: "/opt/homebrew/bin/codex",
    provider: { preset: "codex", command: "/opt/homebrew/bin/codex" },
    cfg: BUILTIN_CLI_PRESETS.codex.config,
    vars: SAMPLE_VARS,
    useResume: false,
    extraReadableDirs: [skillsDir],
    appendSystemPrompt: sysPrompt,
  });
  assert.equal(codexArgs.includes(skillsDir), false, "Codex --add-dir grants write and must NOT include read-only skillsDir");
  assert.equal(codexArgs.includes("--append-system-prompt"), false);

  // composeSystemInstructions stays byte-identical across runs with different taskDir/runId
  const baseReq = {
    runId: "run-1",
    channelId: "ch-1",
    agent: { id: "a1", name: "A" },
    provider: { id: "rt:codex", preset: "codex" },
    cwd: "/tmp/work",
    skillsDir,
    prompt: "hello",
    systemContext: sysPrompt,
    turnContext: "per-turn explicit skill",
    attachments: [],
    taskDir: "/tmp/state/runs/run-1",
    timeoutMs: 10_000,
    signal: new AbortController().signal,
  };
  const sys1 = composeSystemInstructions(baseReq);
  const sys2 = composeSystemInstructions({ ...baseReq, runId: "run-2", taskDir: "/tmp/state/runs/run-2", prompt: "follow-up" });
  assert.equal(sys1, sys2, "systemInstructions must be free of runId/taskDir for cache stability");
  assert.ok(sys1.includes(skillsDir));
  assert.ok(sys1.includes(SHARED_EXECUTION_EFFICIENCY_GUIDANCE), "all runtimes receive shared execution & async wakeup discipline");
  assert.ok(sys1.includes("async_command_start"), "shared discipline directs long commands to host async_command_start");
  assert.ok(sys1.includes("≤30 秒"), "shared discipline caps remote polling interval instead of unbounded backoff");
  assert.equal(sys1.includes("per-turn explicit skill"), false);

  // Non-Codex runtimes (e.g. Claude Code / ACP) receive the exact same shared guidance; quickMode and readonly skip it
  const claudeSys = composeSystemInstructions({ ...baseReq, provider: { id: "rt:claude", preset: "claude" } });
  assert.ok(claudeSys.includes(SHARED_EXECUTION_EFFICIENCY_GUIDANCE));
  const quickSys = composeSystemInstructions({ ...baseReq, quickMode: true });
  assert.equal(quickSys.includes(SHARED_EXECUTION_EFFICIENCY_GUIDANCE), false, "quickMode must omit shared efficiency block");
  const readonlyReqSys = composeSystemInstructions({ ...baseReq, executionSafetyMode: "readonly" });
  assert.equal(readonlyReqSys.includes(SHARED_EXECUTION_EFFICIENCY_GUIDANCE), false, "readonly request must omit async_command_start efficiency block");
  const readonlyAgentSys = composeSystemInstructions({
    ...baseReq,
    agent: { ...baseReq.agent, executionSafetyMode: "readonly" },
  });
  assert.equal(readonlyAgentSys.includes(SHARED_EXECUTION_EFFICIENCY_GUIDANCE), false, "readonly partner must omit async_command_start efficiency block");

  const turnOnly = composeTurnPrompt(baseReq, { includeSystemContext: false });
  assert.equal(turnOnly.includes("<available_skills>"), false);
  assert.ok(turnOnly.includes("per-turn explicit skill"));
  assert.ok(turnOnly.includes("disk-backed streaming"));
  assert.ok(turnOnly.includes("keyline://artifact/"));
  assert.ok(turnOnly.includes("User request:\nhello"));
});

test("Codex App Server passes developerInstructions on thread/start & thread/resume without duplicating systemContext in turn/start", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-codex-devinst-");
  trackChildProcesses(t, dir, onCleanup);
  const mockCodex = join(dir, process.platform === "win32" ? "codex.mjs" : "codex");
  writeFileSync(mockCodex, `#!/usr/bin/env node
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let lastDevInstructions = null;
let lastMethod = null;
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "mock-codex/2.0" } });
  } else if (msg.method === "thread/start" || msg.method === "thread/resume") {
    lastMethod = msg.method;
    lastDevInstructions = msg.params?.developerInstructions ?? null;
    send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "thr-clean-1" }, model: "gpt-5.4" } });
  } else if (msg.method === "turn/start") {
    const turnText = msg.params?.input?.[0]?.text ?? "";
    send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "t-1", status: "inProgress", items: [] } } });
    send({
      jsonrpc: "2.0",
      method: "item/agentMessage/delta",
      params: { threadId: "thr-clean-1", turnId: "t-1", delta: JSON.stringify({ lastMethod, lastDevInstructions, turnText }) },
    });
    send({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId: "thr-clean-1", turn: { id: "t-1", status: "completed" } },
    });
  }
});
`, { mode: 0o755 });

  const adapter = new CliProcessAdapter();
  onCleanup(() => adapter.dispose());
  const provider = {
    id: "rt:codex-devinst",
    name: "Codex",
    kind: "cli_process",
    preset: "codex",
    command: mockCodex,
    config: BUILTIN_CLI_PRESETS.codex.config,
    available: true,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  const agent = {
    id: "agent:codex-clean",
    slug: "codex-clean",
    name: "Codex Clean",
    description: "test",
    systemPrompt: "",
    mcpPolicy: { team: false, memoryRead: false, memoryWrite: false, extensions: false, partnerAdmin: false },
    runtimeProviderId: provider.id,
    workspacePolicy: "shared",
    executionSafetyMode: "workspace_write",
    memoryMode: "private_only",
    skillIds: [],
    extensionIds: [],
    maxConcurrency: 1,
    archived: false,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };

  const runTurn = async (runId, prompt, resumeSessionId, turnContext) => {
    const ev = [];
    await adapter.run({
      runId,
      channelId: "ch-codex",
      agent,
      provider,
      cwd: dir,
      skillsDir: join(dir, "runtime-skills", "agent_codex"),
      prompt,
      systemContext: "SYSTEM_MARKER_STABLE_L1",
      ...(turnContext ? { turnContext } : {}),
      attachments: [],
      ...(resumeSessionId ? { resumeSessionId } : {}),
      taskDir: join(dir, runId),
      timeoutMs: 10_000,
      signal: new AbortController().signal,
    }, (e) => ev.push(e));
    const completed = ev.find((e) => e.type === "completed");
    return JSON.parse(completed.finalText);
  };

  const turn1 = await runTurn("r1", "first question");
  assert.equal(turn1.lastMethod, "thread/start");
  assert.ok(turn1.lastDevInstructions?.includes("SYSTEM_MARKER_STABLE_L1"));
  assert.equal(turn1.turnText.includes("SYSTEM_MARKER_STABLE_L1"), false, "turn/start must not duplicate systemContext");
  assert.ok(turn1.turnText.includes("first question"));

  const turn2 = await runTurn("r2", "second question", "thr-clean-1", "TURN2_EXPLICIT_SKILL");
  assert.equal(turn2.lastMethod, "thread/resume");
  assert.ok(turn2.lastDevInstructions?.includes("SYSTEM_MARKER_STABLE_L1"));
  assert.equal(turn2.turnText.includes("SYSTEM_MARKER_STABLE_L1"), false, "resumed turn/start must not duplicate systemContext");
  assert.ok(turn2.turnText.includes("TURN2_EXPLICIT_SKILL"));
  assert.ok(turn2.turnText.includes("second question"));
});

test("AcpLocalAdapter sends systemContext once on fresh session, skips on unchanged resume, and refreshes on change", async (t) => {
  clearDeliveredSystemContextCache();
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-acp-sysdedup-");
  trackChildProcesses(t, dir, onCleanup);
  const mockAcp = join(dir, "mock-acp-dedup.mjs");
  writeFileSync(mockAcp, `#!/usr/bin/env node
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-dedup-1" } });
  } else if (msg.method === "session/prompt") {
    const text = msg.params?.prompt?.[0]?.text ?? "";
    send({ jsonrpc: "2.0", id: msg.id, result: { text } });
  }
});
`, { mode: 0o755 });

  const adapter = new AcpLocalAdapter();
  onCleanup(() => adapter.dispose());

  const provider = {
    id: "rt:acp-dedup",
    name: "ACP Dedup",
    kind: "acp_local",
    command: mockAcp,
    config: { args: [] },
    available: true,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  const agent = {
    id: "agent:acp-dedup",
    slug: "acp-dedup",
    name: "ACP Dedup",
    description: "test",
    systemPrompt: "",
    mcpPolicy: { team: false, memoryRead: false, memoryWrite: false, extensions: false, partnerAdmin: false },
    runtimeProviderId: provider.id,
    workspacePolicy: "shared",
    executionSafetyMode: "workspace_write",
    memoryMode: "private_only",
    skillIds: [],
    extensionIds: [],
    maxConcurrency: 1,
    archived: false,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };

  const runTurn = async (runId, systemContext, prompt, resumeSessionId) => {
    const ev = [];
    await adapter.run({
      runId,
      channelId: "ch-acp",
      agent,
      provider,
      cwd: dir,
      skillsDir: join(dir, "runtime-skills", "agent_acp"),
      prompt,
      systemContext,
      attachments: [],
      ...(resumeSessionId ? { resumeSessionId } : {}),
      taskDir: join(dir, runId),
      timeoutMs: 10_000,
      signal: new AbortController().signal,
    }, (e) => ev.push(e));
    return ev.find((e) => e.type === "completed").finalText;
  };

  // Turn 1 (fresh): includes systemContext
  const t1 = await runTurn("r1", "SYS_V1", "hello 1");
  assert.ok(t1.includes("SYS_V1"));
  assert.ok(t1.includes("hello 1"));

  // Turn 2 (resumed, identical systemContext): skips systemContext completely!
  const t2 = await runTurn("r2", "SYS_V1", "hello 2", "acp-dedup-1");
  assert.equal(t2.includes("SYS_V1"), false, "unchanged resumed ACP turn must not repeat systemContext");
  assert.ok(t2.includes("hello 2"));

  // Turn 3 (resumed, systemContext updated e.g. new skill bound): sends update notice once!
  const t3 = await runTurn("r3", "SYS_V2_NEW_SKILL", "hello 3", "acp-dedup-1");
  assert.ok(t3.includes("[系统上下文已更新]"));
  assert.ok(t3.includes("SYS_V2_NEW_SKILL"));
  assert.ok(t3.includes("hello 3"));

  // Turn 4 (resumed, identical V2): skips again!
  const t4 = await runTurn("r4", "SYS_V2_NEW_SKILL", "hello 4", "acp-dedup-1");
  assert.equal(t4.includes("SYS_V2_NEW_SKILL"), false);
  assert.ok(t4.includes("hello 4"));
});

test("ACP and print mode load fallback history once, only after a requested resume fails", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-acp-fallback-");
  trackChildProcesses(t, dir, onCleanup);
  const command = writeMockRuntime(dir, "gemini-fallback", `#!/usr/bin/env node
import { createInterface } from "node:readline";
if (process.argv.includes("--help")) { console.log("--acp"); process.exit(0); }
if (!process.argv.includes("--acp")) {
  console.log(JSON.stringify({ type: "result", result: "PRINT " + process.argv[process.argv.indexOf("-p") + 1] }));
  process.exit(0);
}
let lastLoad;
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  const reply = (result) => console.log(JSON.stringify({ jsonrpc: "2.0", id,
    ...(result ? { result } : { error: { code: -32000, message: "missing" } }) }));
  if (method === "initialize") reply({ protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } });
  if (method === "session/resume") reply(["known", "mismatch"].includes(params.sessionId) && { sessionId: "known" });
  if (method === "session/load") {
    lastLoad = params.sessionId;
    reply(lastLoad === "mismatch-load" ? { sessionId: "different" } : lastLoad === "loadable" && {});
  }
  if (method === "session/new") reply(lastLoad !== "force-print" && { sessionId: "fresh" });
  if (method === "session/prompt") reply({ stopReason: "end_turn", text: params.sessionId + " " + params.prompt[0].text });
}
`);
  const adapter = new CliProcessAdapter();
  onCleanup(() => { adapter.dispose(); clearCliInteractiveProtocolCache(); });
  const launch = async (resumeSessionId, resumeFallbackContext) => {
    const events = [];
    let loads = 0;
    await adapter.run({
      runId: resumeSessionId ?? "initial", channelId: "c", cwd: dir, taskDir: dir, agent: { id: "a" },
      provider: { id: "gemini-test", name: "test", kind: "cli_process", preset: "gemini",
        command, config: { resumeArgsTemplate: [] } },
      prompt: "FULL_CURRENT_REQUEST", resumedPrompt: "SHORT_CURRENT_REQUEST",
      turnContext: "CURRENT_HINT", systemContext: "SYS", attachments: [],
      resumeSessionId, resumeFallbackContext,
      loadResumeFallbackContext() { loads++; return "GROUP_EXCERPT"; },
      timeoutMs: 5_000, signal: new AbortController().signal, onPermissionRequest: async () => "rejected",
    }, e => events.push(e));
    assert.equal(events.at(-1).type, "completed", JSON.stringify(events.at(-1)));
    const text = events.at(-1).finalText;
    const confirmed = ["known", "loadable", "fresh"].includes(resumeSessionId);
    assert.match(text, confirmed ? /CURRENT_HINT[\s\S]*SHORT_CURRENT_REQUEST/ : /CURRENT_HINT[\s\S]*FULL_CURRENT_REQUEST/);
    assert.doesNotMatch(text, confirmed ? /FULL_CURRENT_REQUEST/ : /SHORT_CURRENT_REQUEST/);
    assert.equal((text.match(/GROUP_EXCERPT/g) ?? []).length, loads);
    return { text, loads, statuses: events.filter(e => e.type === "session_resume_status").map(e => e.resumed) };
  };
  for (const sid of [undefined, "known", "loadable", "fresh"]) {
    const ok = await launch(sid);
    assert.equal(ok.loads, 0);
    assert.deepEqual(ok.statuses, sid ? [true] : []);
  }
  for (const sid of ["mismatch", "mismatch-load"]) await launch(sid);
  const explicit = await launch("absent", "RESTORE");
  assert.equal(explicit.loads, 0);
  assert.match(explicit.text, /RESTORE\n\nCURRENT_HINT/);
  for (const [sid, prefix] of [["absent", "fresh"], ["force-print", "PRINT"], ["plain", "PRINT"]]) {
    const fallback = await launch(sid);
    assert.equal(fallback.loads, 1);
    assert.deepEqual(fallback.statuses, [false]);
    assert.ok(fallback.text.startsWith(prefix), fallback.text);
    assert.match(fallback.text, /GROUP_EXCERPT\n\nCURRENT_HINT/);
  }
});

test("Claude Stream Control receives --append-system-prompt & --add-dir skillsDir while user frame carries only turnPrompt", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-claude-syssep-");
  trackChildProcesses(t, dir, onCleanup);
  const mockClaude = join(dir, process.platform === "win32" ? "claude.mjs" : "claude");
  writeFileSync(mockClaude, `#!/usr/bin/env node
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const argv = process.argv.slice(2);
const sysIdx = argv.indexOf("--append-system-prompt");
const systemArg = sysIdx >= 0 ? argv[sysIdx + 1] : null;
const addDirs = [];
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--add-dir" && argv[i + 1]) addDirs.push(argv[i + 1]);
}
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === "user") {
    process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "claude-sep-1" }) + "\\n");
    process.stdout.write(JSON.stringify({
      type: "result",
      subtype: "success",
      session_id: "claude-sep-1",
      result: JSON.stringify({ systemArg, addDirs, userContent: msg.message?.content ?? "" }),
    }) + "\\n");
  }
});
`, { mode: 0o755 });

  const adapter = new CliProcessAdapter();
  onCleanup(() => adapter.dispose());
  const provider = {
    id: "rt:claude-sep",
    name: "Claude Code",
    kind: "cli_process",
    preset: "claude",
    command: mockClaude,
    config: BUILTIN_CLI_PRESETS.claude.config,
    available: true,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  const agent = {
    id: "agent:claude-sep",
    slug: "claude-sep",
    name: "Claude Sep",
    description: "test",
    systemPrompt: "",
    mcpPolicy: { team: false, memoryRead: false, memoryWrite: false, extensions: false, partnerAdmin: false },
    runtimeProviderId: provider.id,
    workspacePolicy: "shared",
    executionSafetyMode: "approve_high_risk",
    memoryMode: "private_only",
    skillIds: [],
    extensionIds: [],
    maxConcurrency: 1,
    archived: false,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  const skillsDir = join(dir, "runtime-skills", "agent_claude");
  const ev = [];
  await adapter.run({
    runId: "r-claude-1",
    channelId: "ch-claude",
    agent,
    provider,
    cwd: dir,
    skillsDir,
    prompt: "actual user request",
    systemContext: "CLAUDE_SYSTEM_L1_CATALOG",
    turnContext: "CLAUDE_PER_TURN_EXPLICIT",
    resumeFallbackContext: "CLAUDE_RESUME_RECOVERY",
    attachments: [],
    taskDir: join(dir, "task-1"),
    timeoutMs: 10_000,
    signal: new AbortController().signal,
    onPermissionRequest: async () => ({ decision: "allow" }),
  }, (e) => ev.push(e));

  const completed = ev.find((e) => e.type === "completed");
  const payload = JSON.parse(completed.finalText);
  assert.ok(payload.systemArg?.includes("CLAUDE_SYSTEM_L1_CATALOG"));
  assert.ok(payload.addDirs.includes(skillsDir));
  assert.equal(payload.userContent.includes("CLAUDE_SYSTEM_L1_CATALOG"), false, "Claude user message must not duplicate systemContext");
  assert.equal(payload.userContent.match(/CLAUDE_PER_TURN_EXPLICIT/g)?.length, 1);
  assert.equal(payload.userContent.match(/CLAUDE_RESUME_RECOVERY/g)?.length, 1);
  assert.ok(payload.userContent.includes("actual user request"));
});

test("Claude stream-json reports only the latest root request with disjoint cache inputs and matching capacity", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-claude-context-");
  trackChildProcesses(t, dir, onCleanup);
  const command = writeMockRuntime(dir, "claude-context", `#!/usr/bin/env node
process.stdin.once("data", () => {
  const run = process.env.KEYLINE_RUN_ID;
  const send = frame => console.log(JSON.stringify({ session_id: "active", ...frame }));
  const assistant = (usage, extra = {}) => send({
    type: "assistant", parent_tool_use_id: null,
    message: { role: "assistant", model: "main", usage, content: [] }, ...extra,
  });
  send({ type: "system", subtype: "init" });
  const high = { input_tokens: 180000 };
  if (run !== "aggregate-only") {
    assistant(high);
    assistant({ input_tokens: 100, cache_read_input_tokens: 18000, cache_creation_input_tokens: 2000, output_tokens: 1000 });
  }
  assistant(high, { session_id: "other" });
  assistant(high, { parent_tool_use_id: "tool" });
  assistant(high, { agent_id: "child" });
  assistant(high, { isReplay: true });
  assistant(high, { isSynthetic: true });
  assistant(high, { aborted: true });
  assistant({ input_tokens: "190000" });
  send({
    type: "result", subtype: "success", result: "reply", is_error: run === "failed",
    usage: { input_tokens: 700000 },
    modelUsage: { child: { contextWindow: 128000 }, main: { inputTokens: 900000, contextWindow: 200000 } },
  });
  assistant(high);
});
`);
  const adapter = new CliProcessAdapter();
  onCleanup(() => adapter.dispose());
  for (const runId of ["interactive", "plain", "aggregate-only", "failed"]) {
    const events = [], context = [];
    await adapter.run({
      runId, channelId: "claude-context", agent: { id: "agent:claude" },
      provider: { id: "rt:claude", name: "Claude", kind: "cli_process", preset: "claude",
        command, config: BUILTIN_CLI_PRESETS.claude.config },
      cwd: dir, taskDir: join(dir, runId), resumeSessionId: "active",
      prompt: "continue", systemContext: "sys", attachments: [], timeoutMs: 10_000,
      signal: new AbortController().signal,
      onPermissionRequest: runId === "plain" ? undefined : async () => ({ decision: "allow" }),
      onContextUsage: sample => context.push(sample),
    }, e => events.push(e));
    assert.equal(events.at(-1).type, runId === "failed" ? "failed" : "completed", runId);
    assert.ok(events.some(e => e.type === "usage" && e.usage.inputTokens === 700_000));
    assert.deepEqual(context, ["aggregate-only", "failed"].includes(runId) ? []
      : [{ inputTokens: 20_100, windowTokens: 200_000 }], runId);
  }
});

test("AcpLocalAdapter suppresses historical session/load replay updates and prefers session/resume when advertised", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-acp-replay-");
  trackChildProcesses(t, dir, onCleanup);
  const mockLoadOnly = join(dir, "mock-acp-load.mjs");
  writeFileSync(mockLoadOnly, `#!/usr/bin/env node
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  } else if (msg.method === "session/load") {
    const sid = msg.params.sessionId;
    // Simulate ACP spec history replay before session/load resolves
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "OLD_USER_TURN" } } } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "OLD_THOUGHT" } } } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call", toolCallId: "old-tc-1", title: "OLD_TOOL", kind: "read" } } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call_update", toolCallId: "old-tc-1", status: "completed", content: "old output" } } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "OLD_ASSISTANT_REPLY_SHOULD_NOT_LEAK" } } } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "usage_update", used: 99999, size: 100000, usage: { inputTokens: 99999, outputTokens: 8888 } } } });
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  } else if (msg.method === "session/prompt") {
    const sid = msg.params.sessionId;
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "FRESH_THOUGHT" } } } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call", toolCallId: "new-tc-1", title: "FRESH_TOOL", kind: "read" } } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call_update", toolCallId: "new-tc-1", status: "completed", content: "fresh output" } } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "FRESH_ANSWER_ONLY" } } } });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", usage: { inputTokens: 120, outputTokens: 30 } } });
  }
});
`, { mode: 0o755 });

  const mockResumeCapable = join(dir, "mock-acp-resume.mjs");
  writeFileSync(mockResumeCapable, `#!/usr/bin/env node
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const seenMethods = [];
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method) seenMethods.push(msg.method);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, load: {} } } } });
  } else if (msg.method === "session/resume") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: msg.params.sessionId } });
  } else if (msg.method === "session/load") {
    send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "should not call session/load when session/resume succeeds" } });
  } else if (msg.method === "session/prompt") {
    const sid = msg.params.sessionId;
    const usage = (used, size, sessionId = sid, sessionUpdate = "usage_update") =>
      ({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate, used, size } } });
    send(usage(150000, 200000));
    send(usage(18000, 200000));
    send(usage(-1, 200000));
    send(usage(50000, 0));
    send(usage(180000, 200000, "other-session"));
    send(usage(180000, 200000, ""));
    send(usage(180000, 200000, sid, "other"));
    const prompt = JSON.stringify(msg.params.prompt);
    const text = prompt.includes("over quota") ? "Your AI credits balance is too low to continue." : JSON.stringify(seenMethods);
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
    const stopReason = prompt.includes("cancel next") ? "cancelled" : "end_turn";
    const reply = { jsonrpc: "2.0", id: msg.id, result: { stopReason, usage: { inputTokens: 440000 } } };
    process.stdout.write(JSON.stringify(reply) + "\\n" + JSON.stringify(usage(190000, 200000)) + "\\n");
  }
});
`, { mode: 0o755 });

  const adapter = new AcpLocalAdapter();
  onCleanup(() => adapter.dispose());

  const baseAgent = {
    id: "agent:acp-replay",
    slug: "acp-replay",
    name: "ACP Replay Test",
    description: "test",
    systemPrompt: "",
    mcpPolicy: { team: false, memoryRead: false, memoryWrite: false, extensions: false, partnerAdmin: false },
    runtimeProviderId: "rt:acp-load",
    workspacePolicy: "shared",
    executionSafetyMode: "workspace_write",
    memoryMode: "private_only",
    skillIds: [],
    extensionIds: [],
    maxConcurrency: 1,
    archived: false,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };

  // 1. session/load replay must be completely stripped from text, thinking, tools, and usage
  const loadEvents = [];
  const context = [];
  await adapter.run({
    runId: "r-load-1",
    onContextUsage: sample => context.push(sample),
    channelId: "ch-load",
    agent: baseAgent,
    provider: {
      id: "rt:acp-load",
      name: "Mock ACP Load",
      kind: "acp_local",
      preset: "acp",
      command: mockLoadOnly,
      config: { args: [] },
      available: true,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    },
    cwd: dir,
    prompt: "new question",
    systemContext: "sys",
    attachments: [],
    resumeSessionId: "sess-existing-1",
    taskDir: join(dir, "task-load"),
    timeoutMs: 10_000,
    signal: new AbortController().signal,
  }, (e) => loadEvents.push(e));

  const completedLoad = loadEvents.find((e) => e.type === "completed");
  assert.equal(completedLoad?.finalText, "FRESH_ANSWER_ONLY");
  assert.equal(loadEvents.some((e) => e.type === "text_delta" && e.text.includes("OLD_ASSISTANT_REPLY")), false);
  assert.equal(loadEvents.some((e) => e.type === "thinking" && e.detail.includes("OLD_THOUGHT")), false);
  assert.ok(loadEvents.some((e) => e.type === "thinking" && e.detail.includes("FRESH_THOUGHT")));
  assert.deepEqual(loadEvents.filter((e) => e.type === "tool_start").map((e) => e.id), ["new-tc-1"]);
  assert.deepEqual(loadEvents.filter((e) => e.type === "usage").map((e) => e.usage.inputTokens), [120]);
  assert.deepEqual(context, [], "historical occupancy and prompt totals are not current usage");

  // 2. When server advertises sessionCapabilities.resume (like agy acp), use session/resume directly
  const resumeEvents = [];
  const resumeRequest = {
    runId: "r-resume-1",
    onContextUsage: sample => context.push(sample),
    channelId: "ch-resume",
    agent: { ...baseAgent, runtimeProviderId: "rt:acp-resume" },
    provider: {
      id: "rt:acp-resume",
      name: "Mock ACP Resume",
      kind: "acp_local",
      preset: "acp",
      command: mockResumeCapable,
      config: { args: [] },
      available: true,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    },
    cwd: dir,
    prompt: "resume question",
    systemContext: "sys",
    attachments: [],
    resumeSessionId: "sess-agy-1",
    taskDir: join(dir, "task-resume"),
    timeoutMs: 10_000,
    signal: new AbortController().signal,
  };
  await adapter.run(resumeRequest, (e) => resumeEvents.push(e));

  const completedResume = resumeEvents.find((e) => e.type === "completed");
  assert.deepEqual(JSON.parse(completedResume.finalText), ["initialize", "session/resume", "session/prompt"]);
  assert.deepEqual(context, [{ inputTokens: 18_000, windowTokens: 200_000 }]);
  assert.deepEqual(resumeEvents.filter(e => e.type === "usage").map(e => e.usage.inputTokens), [440_000]);

  // ACP may end a cancelled prompt with partial reply text, yielding a completed event.
  const cancelled = [];
  await adapter.run({ ...resumeRequest, runId: "r-resume-2", prompt: "cancel next" }, e => cancelled.push(e));
  assert.equal(cancelled.at(-1).type, "completed");
  assert.deepEqual(context, [{ inputTokens: 18_000, windowTokens: 200_000 }]);

  const overQuota = [];
  await adapter.run({
    ...resumeRequest, runId: "r-resume-3", prompt: "over quota",
    provider: { ...resumeRequest.provider, preset: "agy" },
  }, e => overQuota.push(e));
  assert.equal(overQuota.at(-1).type, "failed");
  assert.match(overQuota.at(-1).error, /积分不足/);
  assert.deepEqual(context, [{ inputTokens: 18_000, windowTokens: 200_000 }]);
});

test("AcpLocalAdapter promotes pre-tool progress narration to thinking instead of concatenating it into finalText", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-acp-narration-");
  trackChildProcesses(t, dir, onCleanup);
  const mockNarration = join(dir, "mock-acp-narration.mjs");
  writeFileSync(mockNarration, `#!/usr/bin/env node
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-narration-1" } });
  } else if (msg.method === "session/prompt") {
    const sid = msg.params.sessionId;
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "正在构建真机包，完成后立刻安装。" } } } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call", toolCallId: "tc-build", title: "xcodebuild", kind: "execute" } } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call_update", toolCallId: "tc-build", status: "completed", content: "BUILD SUCCEEDED" } } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "正在安装到手机，完成后同步结果。" } } } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call", toolCallId: "tc-install", title: "devicectl install", kind: "execute" } } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call_update", toolCallId: "tc-install", status: "completed", content: "Installed" } } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "已安装到张德辉的iPhone，解锁即可打开。" } } } });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`, { mode: 0o755 });

  const adapter = new AcpLocalAdapter();
  onCleanup(() => adapter.dispose());

  const events = [];
  await adapter.run({
    runId: "r-narr-1",
    channelId: "ch-narr",
    agent: {
      id: "agent:acp-narr",
      slug: "acp-narr",
      name: "ACP Narr",
      description: "test",
      systemPrompt: "",
      mcpPolicy: { team: false, memoryRead: false, memoryWrite: false, extensions: false, partnerAdmin: false },
      runtimeProviderId: "rt:acp-narr",
      workspacePolicy: "shared",
      executionSafetyMode: "workspace_write",
      memoryMode: "private_only",
      skillIds: [],
      extensionIds: [],
      maxConcurrency: 1,
      archived: false,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    },
    provider: {
      id: "rt:acp-narr",
      name: "Mock ACP Narration",
      kind: "acp_local",
      preset: "acp",
      command: mockNarration,
      config: { args: [] },
      available: true,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    },
    cwd: dir,
    prompt: "帮我先装手机上看看效果",
    systemContext: "sys",
    attachments: [],
    taskDir: join(dir, "task-narr"),
    timeoutMs: 10_000,
    signal: new AbortController().signal,
  }, (e) => events.push(e));

  const completed = events.find((e) => e.type === "completed");
  assert.equal(completed?.finalText, "已安装到张德辉的iPhone，解锁即可打开。");
  const thoughts = events.filter((e) => e.type === "thinking").map((e) => e.detail);
  assert.ok(thoughts.some((d) => d.includes("正在构建真机包")));
  assert.ok(thoughts.some((d) => d.includes("正在安装到手机")));
});

test("AcpLocalAdapter preserves streamed final answer when an earlier background tool completes late", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-acp-late-tool-end-");
  trackChildProcesses(t, dir, onCleanup);
  const mockLateTool = join(dir, "mock-acp-late-tool.mjs");
  writeFileSync(mockLateTool, `#!/usr/bin/env node
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-late-tool-1" } });
  } else if (msg.method === "session/prompt") {
    const sid = msg.params.sessionId;
    // 1. Pre-tool narration + slow background scan started early and kept open
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "我先扫描本地凭据目录。" } } } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call", toolCallId: "tc-bg-find", title: "find ~/ -name '*ga*.json'", kind: "execute" } } });
    // 2. AGY can send a terminal tool_call without any subsequent update.
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call", toolCallId: "tc-ga4", title: "verify ga4 credentials", kind: "execute", status: "completed", content: "Property 503302887 OK" } } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call", toolCallId: "tc-steps", title: "Run update_steps", kind: "other", status: "completed" } } });
    // 3. Model streams complete final answer with A2UI card
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "可以，我已用本地 JSON 凭据连上 GA4（Property 503302887）实查完毕，拥有 Data API 只读权限。" } } } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\\n\\n\`\`\`a2ui\\n{\\"type\\":\\"KeyValue\\",\\"items\\":[{\\"label\\":\\"Property\\",\\"value\\":\\"503302887\\"}]}\\n\`\`\`" } } } });
    // 4. Duplicate terminal update, late background result and repeated plan snapshots.
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call_update", toolCallId: "tc-ga4", status: "completed" } } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call_update", toolCallId: "tc-bg-find", status: "completed", content: "scan finished" } } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "plan", entries: [{ content: "核验 GA4 凭据", status: "in_progress" }] } } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "plan", entries: [{ content: "核验 GA4 凭据", status: "completed" }] } } });
    // 5. Agent acknowledges late background completion with a brief incremental addendum
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\\n\\n已收到后台扫描结束通知，无新增变更；等待你确认下一步。" } } } });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`, { mode: 0o755 });

  const adapter = new AcpLocalAdapter();
  onCleanup(() => adapter.dispose());

  const events = [];
  await adapter.run({
    runId: "r-late-tool-1",
    channelId: "ch-late-tool",
    agent: {
      id: "agent:acp-late",
      slug: "acp-late",
      name: "ACP Late Tool",
      description: "test",
      systemPrompt: "",
      mcpPolicy: { team: false, memoryRead: false, memoryWrite: false, extensions: false, partnerAdmin: false },
      runtimeProviderId: "rt:acp-late",
      workspacePolicy: "shared",
      executionSafetyMode: "workspace_write",
      memoryMode: "private_only",
      skillIds: [],
      extensionIds: [],
      maxConcurrency: 1,
      archived: false,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    },
    provider: {
      id: "rt:acp-late",
      name: "Mock ACP Late Tool",
      kind: "acp_local",
      preset: "acp",
      command: mockLateTool,
      config: { args: [] },
      available: true,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    },
    cwd: dir,
    prompt: "本地 GA 日报 json 鉴权可以吗",
    systemContext: "sys",
    attachments: [],
    taskDir: join(dir, "task-late"),
    timeoutMs: 10_000,
    signal: new AbortController().signal,
  }, (e) => events.push(e));

  const completed = events.find((e) => e.type === "completed");
  assert.ok(completed, "expected completed event");
  assert.ok(completed.finalText.includes("Property 503302887"), `final answer was wiped: ${completed.finalText}`);
  assert.ok(completed.finalText.includes("```a2ui"), `a2ui block was wiped: ${completed.finalText}`);
  assert.ok(completed.finalText.includes("已收到后台扫描结束通知"), `addendum missing: ${completed.finalText}`);
  const ends = events.filter((e) => e.type === "tool_end");
  assert.deepEqual(ends.map((e) => e.id), ["tc-ga4", "tc-steps", "tc-bg-find", "acp-plan", "acp-plan"]);
  assert.equal(ends[0].output, "Property 503302887 OK");
  assert.equal(ends[1].status, "completed");

  const thoughts = events.filter((e) => e.type === "thinking").map((e) => e.detail);
  assert.ok(thoughts.some((d) => d.includes("我先扫描本地凭据目录")), "pre-tool narration should still be promoted");
  assert.equal(thoughts.some((d) => d.includes("Property 503302887")), false, "final answer must not be demoted into thinking");
});

test("CliProcessAdapter preserves streamed answer on late tool_end while still promoting pre-tool narration before one-shot tools", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-cli-late-tool-end-");
  trackChildProcesses(t, dir, onCleanup);

  const mockCli = join(dir, "mock-cli-late-tool.mjs");
  writeFileSync(mockCli, `#!/usr/bin/env node
// 1. Pre-tool narration before a one-shot file_change (no prior item.started) -> SHOULD be promoted
console.log(JSON.stringify({ type: "item.completed", item: { id: "msg-0", type: "agent_message", text: "我先更新配置文件。" } }));
console.log(JSON.stringify({ type: "item.completed", item: { id: "fc-1", type: "file_change", changes: [{ path: "ga.json", kind: "update" }], status: "completed" } }));
// 2. Long background command started early
console.log(JSON.stringify({ type: "item.started", item: { id: "cmd-bg", type: "command_execution", command: "find . -name '*.json'", status: "in_progress" } }));
// 3. Final answer streamed before cmd-bg finishes
console.log(JSON.stringify({ type: "item.completed", item: { id: "msg-final", type: "agent_message", text: "配置已更新并校验通过。" } }));
// 4. Late completion of cmd-bg -> MUST NOT wipe msg-final
console.log(JSON.stringify({ type: "item.completed", item: { id: "cmd-bg", type: "command_execution", command: "find . -name '*.json'", aggregated_output: "done", exit_code: 0, status: "completed" } }));
// 5. Short addendum after late completion
console.log(JSON.stringify({ type: "item.completed", item: { id: "msg-ack", type: "agent_message", text: "后台扫描也已结束，无新增发现。" } }));
`, { mode: 0o755 });

  const provider = {
    id: "rt:cli-late-tool",
    name: "Mock CLI Late Tool",
    preset: "codex",
    kind: "cli_process",
    command: mockCli,
    config: { argsTemplate: [], promptMode: "stdin", outputMode: "jsonl" },
    available: true,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  const agent = {
    id: "agent:cli-late",
    slug: "cli-late",
    name: "CLI Late",
    description: "",
    avatar: { emoji: "🧪", color: "#3b82f6" },
    runtimeProviderId: provider.id,
    systemPrompt: "",
    workspacePolicy: "isolated_dir",
    skillIds: [],
    extensionIds: [],
    mcpPolicy: { team: false, artifacts: false, memoryRead: false, memoryWrite: false, extensions: false },
    memoryMode: "shared_global",
    maxConcurrency: 1,
    isBuiltin: false,
    archived: false,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };

  const adapter = new CliProcessAdapter();
  onCleanup(() => adapter.dispose());

  const events = [];
  await adapter.run({
    runId: "r-cli-late-1",
    channelId: "ch-cli-late",
    agent,
    provider,
    cwd: dir,
    prompt: "check config",
    systemContext: "",
    attachments: [],
    taskDir: join(dir, "task-cli-late"),
    timeoutMs: 10_000,
    signal: new AbortController().signal,
  }, (e) => events.push(e));

  const completed = events.find((e) => e.type === "completed");
  assert.ok(completed, "expected completed event");
  assert.ok(completed.finalText.includes("配置已更新并校验通过。"), `final answer was wiped: ${completed.finalText}`);
  assert.ok(completed.finalText.includes("后台扫描也已结束"), `addendum missing: ${completed.finalText}`);
  assert.equal(completed.finalText.includes("我先更新配置文件。"), false, "pre-tool narration before one-shot tool should be promoted out of finalText");

  const thoughts = events.filter((e) => e.type === "thinking").map((e) => e.detail);
  assert.ok(thoughts.some((d) => d.includes("我先更新配置文件。")), "one-shot tool_end should promote pre-tool narration");
  assert.equal(thoughts.some((d) => d.includes("配置已更新并校验通过。")), false, "late completion of already-started tool must not demote final answer");
});

test("Codex App Server keeps sandboxPolicy.writableRoots stable across turns when stableWritableDir is provided", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-codex-stable-roots-");
  trackChildProcesses(t, dir, onCleanup);
  const mockCodex = join(dir, process.platform === "win32" ? "codex.mjs" : "codex");
  writeFileSync(mockCodex, `#!/usr/bin/env node
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let lastDev = null;
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "mock-codex/2.0" } });
  } else if (msg.method === "thread/start" || msg.method === "thread/resume") {
    lastDev = msg.params?.developerInstructions ?? null;
    send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "thr-stable-roots" } } });
  } else if (msg.method === "turn/start") {
    const out = {
      writableRoots: msg.params?.sandboxPolicy?.writableRoots ?? [],
      outputDirEnv: process.env.KEYLINE_OUTPUT_DIR,
      devInstr: lastDev,
    };
    send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "t-1", status: "inProgress", items: [] } } });
    send({
      jsonrpc: "2.0",
      method: "item/agentMessage/delta",
      params: { threadId: "thr-stable-roots", turnId: "t-1", delta: JSON.stringify(out) },
    });
    send({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId: "thr-stable-roots", turn: { id: "t-1", status: "completed" } },
    });
  }
});
`, { mode: 0o755 });

  const stableDir = join(dir, "session-io", "matter-abc");
  const imgPath = join(stableDir, "run-2", "inputs", "shot.png");
  mkdirSync(join(stableDir, "run-2", "inputs"), { recursive: true });
  writeFileSync(imgPath, Buffer.from([137, 80, 78, 71]));

  const adapter = new CliProcessAdapter();
  onCleanup(() => adapter.dispose());
  const provider = {
    id: "rt:codex-stable",
    name: "Codex",
    kind: "cli_process",
    preset: "codex",
    command: mockCodex,
    config: BUILTIN_CLI_PRESETS.codex.config,
    available: true,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  const agent = {
    id: "agent:codex-stable",
    slug: "codex-stable",
    name: "Codex Stable",
    description: "test",
    systemPrompt: "",
    mcpPolicy: { team: false, memoryRead: false, memoryWrite: false, extensions: false, partnerAdmin: false },
    runtimeProviderId: provider.id,
    workspacePolicy: "shared",
    executionSafetyMode: "workspace_write",
    memoryMode: "private_only",
    skillIds: [],
    extensionIds: [],
    maxConcurrency: 1,
    archived: false,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };

  const runOnce = async (runId, resumeSessionId, inlineImages) => {
    const ev = [];
    await adapter.run({
      runId,
      channelId: "ch-stable",
      agent,
      provider,
      cwd: dir,
      prompt: `turn ${runId}`,
      systemContext: "STABLE_SYS_CONTEXT",
      attachments: [],
      ...(inlineImages ? { inlineImages } : {}),
      ...(resumeSessionId ? { resumeSessionId } : {}),
      taskDir: join(dir, "runs", runId),
      inputsDir: join(stableDir, runId, "inputs"),
      outputsDir: join(stableDir, runId, "outputs"),
      stableWritableDir: stableDir,
      timeoutMs: 10_000,
      signal: new AbortController().signal,
    }, (e) => ev.push(e));
    return JSON.parse(ev.find((e) => e.type === "completed").finalText);
  };

  const t1 = await runOnce("run-1");
  const t2 = await runOnce("run-2", "thr-stable-roots", [
    { name: "shot.png", mimeType: "image/png", base64: "", filePath: imgPath },
  ]);

  assert.deepEqual(t1.writableRoots, [stableDir]);
  assert.deepEqual(t2.writableRoots, [stableDir], "writableRoots must stay identical even across different runIds and mid-session inline images");
  assert.equal(t1.devInstr, t2.devInstr, "developerInstructions must stay byte-for-byte identical across resume");
  assert.equal(t1.outputDirEnv, join(stableDir, "run-1", "outputs"));
  assert.equal(t2.outputDirEnv, join(stableDir, "run-2", "outputs"));

  // Codex exec fallback quickMode adds low reasoning effort
  const fallbackArgs = buildCliProcessArgs({
    executable: "codex",
    provider: { preset: "codex", command: "codex" },
    cfg: BUILTIN_CLI_PRESETS.codex.config,
    vars: { cwd: dir, prompt: "translate" },
    useResume: false,
    safetyMode: "readonly",
    quickMode: true,
  });
  assert.ok(fallbackArgs.includes('model_reasoning_effort="low"'));
});

test("AcpLocalAdapter prefers HTTP MCP when advertised, refreshes rotated per-run tokens on warm resume, and falls back to stdio otherwise", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-acp-mcp-http-");
  trackChildProcesses(t, dir, onCleanup);
  const mockHttpAcp = join(dir, "mock-http-acp.mjs");
  writeFileSync(mockHttpAcp, `#!/usr/bin/env node
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
let lastMcpServers = [];
let lastMethod = "";
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          sessionCapabilities: { resume: {}, load: {} },
          mcpCapabilities: { http: true },
        },
      },
    });
  } else if (msg.method === "session/new") {
    lastMethod = "session/new";
    lastMcpServers = msg.params?.mcpServers ?? [];
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-http-sess-1" } });
  } else if (msg.method === "session/resume") {
    if (lastMethod === "session/resume") {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "reload failed" } });
      return;
    }
    lastMethod = "session/resume";
    lastMcpServers = msg.params?.mcpServers ?? [];
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: msg.params?.sessionId } });
  } else if (msg.method === "session/load") {
    send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "load failed" } });
  } else if (msg.method === "session/prompt") {
    send({ jsonrpc: "2.0", id: msg.id, result: { text: JSON.stringify({ lastMethod, lastMcpServers, prompt: msg.params.prompt[0].text }) } });
  }
});
`, { mode: 0o755 });

  const mockStdioAcp = join(dir, "mock-stdio-acp.mjs");
  writeFileSync(mockStdioAcp, `#!/usr/bin/env node
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
let lastMcpServers = [];
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
  } else if (msg.method === "session/new") {
    lastMcpServers = msg.params?.mcpServers ?? [];
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-stdio-sess-1" } });
  } else if (msg.method === "session/prompt") {
    send({ jsonrpc: "2.0", id: msg.id, result: { text: JSON.stringify({ lastMcpServers }) } });
  }
});
`, { mode: 0o755 });

  const adapter = new AcpLocalAdapter();
  onCleanup(() => adapter.dispose());

  const makeAgent = (providerId) => ({
    id: `agent:${providerId}`,
    slug: providerId,
    name: "ACP MCP Test",
    description: "test",
    systemPrompt: "",
    mcpPolicy: { team: true, memoryRead: true, memoryWrite: true, extensions: true, partnerAdmin: true },
    runtimeProviderId: providerId,
    workspacePolicy: "shared",
    executionSafetyMode: "workspace_write",
    memoryMode: "private_only",
    skillIds: [],
    extensionIds: ["*"],
    maxConcurrency: 1,
    archived: false,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });

  const httpProvider = {
    id: "rt:acp-http",
    name: "ACP HTTP",
    kind: "acp_local",
    command: mockHttpAcp,
    config: { args: [] },
    available: true,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  const httpAgent = makeAgent(httpProvider.id);

  const runHttpTurn = async (runId, token, resumeSessionId) => {
    const ev = [];
    await adapter.run({
      runId,
      channelId: "ch-acp-mcp",
      agent: httpAgent,
      provider: httpProvider,
      cwd: dir,
      prompt: `turn ${runId}`,
      resumedPrompt: "SHORT_REQUEST",
      systemContext: "",
      attachments: [],
      ...(resumeSessionId ? { resumeSessionId } : {}),
      mcpEndpoint: {
        url: "http://127.0.0.1:45555/mcp",
        token,
        stdioBridgeCommand: process.execPath,
        stdioBridgeArgs: ["/nonexistent/mcp-stdio-bridge.mjs"],
        configFilePath: join(dir, "mcp.json"),
      },
      taskDir: join(dir, runId),
      timeoutMs: 10_000,
      signal: new AbortController().signal,
    }, (e) => ev.push(e));
    return JSON.parse(ev.find((e) => e.type === "completed").finalText);
  };

  // Turn 1: HTTP MCP used directly when agentCapabilities.mcpCapabilities.http is true
  const t1 = await runHttpTurn("r1", "tok_run_1_aaaaaaaaaaaaaaaaaaaaaaaa");
  assert.equal(t1.lastMethod, "session/new");
  assert.equal(t1.lastMcpServers.length, 1);
  assert.equal(t1.lastMcpServers[0].type, "http");
  assert.equal(t1.lastMcpServers[0].url, "http://127.0.0.1:45555/mcp");
  assert.deepEqual(t1.lastMcpServers[0].headers, [
    { name: "Authorization", value: "Bearer tok_run_1_aaaaaaaaaaaaaaaaaaaaaaaa" },
  ]);

  // Turn 2: Resuming the SAME warm process with a rotated per-run token MUST call session/resume with the new Bearer token
  const t2 = await runHttpTurn("r2", "tok_run_2_bbbbbbbbbbbbbbbbbbbbbbbb", "acp-http-sess-1");
  assert.equal(t2.lastMethod, "session/resume");
  assert.match(t2.prompt, /SHORT_REQUEST$/);
  assert.deepEqual(t2.lastMcpServers[0].headers, [
    { name: "Authorization", value: "Bearer tok_run_2_bbbbbbbbbbbbbbbbbbbbbbbb" },
  ]);

  // A failed reload can reuse a worker but must not shorten that request.
  const t3 = await runHttpTurn("r3", "tok_run_3", "acp-http-sess-1");
  assert.match(t3.prompt, /turn r3$/);
  assert.doesNotMatch(t3.prompt, /SHORT_REQUEST/);

  // Stdio fallback when ACP does not advertise mcpCapabilities.http
  const stdioProvider = {
    id: "rt:acp-stdio",
    name: "ACP Stdio",
    kind: "acp_local",
    command: mockStdioAcp,
    config: { args: [] },
    available: true,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  const evStdio = [];
  await adapter.run({
    runId: "r-stdio",
    channelId: "ch-acp-stdio",
    agent: makeAgent(stdioProvider.id),
    provider: stdioProvider,
    cwd: dir,
    prompt: "stdio turn",
    systemContext: "",
    attachments: [],
    mcpEndpoint: {
      url: "http://127.0.0.1:45555/mcp",
      token: "tok_stdio_cccccccccccccccccccccccc",
      stdioBridgeCommand: process.execPath,
      stdioBridgeArgs: ["/path/to/mcp-stdio-bridge.mjs"],
      configFilePath: join(dir, "mcp.json"),
    },
    taskDir: join(dir, "r-stdio"),
    timeoutMs: 10_000,
    signal: new AbortController().signal,
  }, (e) => evStdio.push(e));
  const tStdio = JSON.parse(evStdio.find((e) => e.type === "completed").finalText);
  assert.equal(tStdio.lastMcpServers[0].type, undefined);
  assert.equal(tStdio.lastMcpServers[0].command, process.execPath);
  assert.deepEqual(tStdio.lastMcpServers[0].args, ["/path/to/mcp-stdio-bridge.mjs"]);
});

// Measure the watchdog from fixture output so process startup and ACP initialization
// cannot consume its short test budgets.
function startTimeoutOnOutput(events, isReady = (event) => event.type === "text_delta") {
  let resume;
  return {
    onTimeoutControlReady(control) {
      control?.pause();
      resume = control?.resume;
    },
    onEvent(event) {
      events.push(event);
      if (resume && isReady(event)) {
        resume();
        resume = undefined;
      }
    },
  };
}

function isRuntimeMarker(event, marker) {
  return event.type === "cli_log" && event.stream === "stderr" && event.line === marker;
}

test("AcpLocalAdapter renews inactivity timeout on session/update, catches silent hangs, enforces hard ceiling, and honors external pause", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-acp-activity-timeout-");
  const children = trackChildProcesses(t, dir, onCleanup);

  const mockAcp = join(dir, "mock-acp-timeout.mjs");
  const resumeGate = join(dir, "resume-allowed");
  writeFileSync(mockAcp, `#!/usr/bin/env node
import { existsSync } from "node:fs";
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

rl.on("line", (line) => {
  if (!line.trim()) return;
  const frame = JSON.parse(line);
  if (frame.method === "initialize") {
    send({ jsonrpc: "2.0", id: frame.id, result: { protocolVersion: 1 } });
  } else if (frame.method === "session/new") {
    send({ jsonrpc: "2.0", id: frame.id, result: { sessionId: "sess-timeout-test" } });
  } else if (frame.method === "session/prompt") {
    const promptText = String(frame.params?.prompt?.[0]?.text ?? "");
    const sid = frame.params?.sessionId ?? "sess-timeout-test";
    if (promptText.includes("CASE_ACTIVE_STREAM")) {
      let ticks = 0;
      const emitStep = () => {
        ticks += 1;
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "step" + ticks + " " } } },
        });
        if (ticks >= 8) {
          clearInterval(timer);
          send({ jsonrpc: "2.0", id: frame.id, result: { stopReason: "end_turn" } });
        }
      };
      const timer = setInterval(emitStep, 110);
      emitStep();
    } else if (promptText.includes("CASE_SILENT_HANG")) {
      console.error("silent-ready");
    } else if (promptText.includes("CASE_ENDLESS_STREAM")) {
      setInterval(() => {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId: sid, update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "working..." } } },
        });
      }, 80);
    } else if (promptText.includes("CASE_DELAYED_AFTER_PAUSE")) {
      console.error("pause-ready");
      const timer = setInterval(() => {
        if (!existsSync(${JSON.stringify(resumeGate)})) return;
        clearInterval(timer);
        send({ jsonrpc: "2.0", id: frame.id, result: { text: "RESUMED_OK" } });
      }, 15);
    }
  }
});
`, { mode: 0o755 });

  const provider = {
    id: "rt:acp-timeout-test",
    name: "ACP Timeout Mock",
    kind: "acp_local",
    command: mockAcp,
    config: { args: [] },
    available: true,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  const agent = {
    id: "agent:acp-timeout",
    slug: "acp-timeout",
    name: "ACP Timeout Agent",
    description: "",
    avatar: { emoji: "⏱️", color: "#3b82f6" },
    runtimeProviderId: provider.id,
    systemPrompt: "",
    workspacePolicy: "isolated_dir",
    skillIds: [],
    extensionIds: [],
    mcpPolicy: { team: false, artifacts: false, memoryRead: false, memoryWrite: false, extensions: false },
    memoryMode: "shared_global",
    maxConcurrency: 1,
    isBuiltin: false,
    archived: false,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };

  const adapter = new AcpLocalAdapter();
  onCleanup(() => adapter.dispose());

  // 1. Active streaming (~770ms across 8 ticks) exceeds idleTimeoutMs (500ms) but succeeds cleanly!
  const ev1 = [];
  const active = startTimeoutOnOutput(ev1);
  let fixture;
  await adapter.run({
    runId: "acp-active-1",
    channelId: "ch-1",
    agent,
    provider,
    cwd: dir,
    prompt: "CASE_ACTIVE_STREAM",
    systemContext: "",
    attachments: [],
    taskDir: join(dir, "t1"),
    timeoutMs: 5_000,
    idleTimeoutMs: 500,
    timeoutMinFloorMs: 20,
    signal: AbortSignal.timeout(15_000),
    onTimeoutControlReady(control) {
      if (control) fixture = children()[0];
      active.onTimeoutControlReady(control);
    },
  }, active.onEvent);
  const completed1 = ev1.find((e) => e.type === "completed");
  assert.ok(completed1, `expected active stream to finish without timing out, diagnostics=${JSON.stringify({
    pid: fixture?.pid, exitCode: fixture?.exitCode, signal: fixture?.signalCode,
    updates: ev1.filter((e) => e.type === "text_delta").length,
    errors: ev1.filter((e) => e.type === "failed" || (e.type === "cli_log" && e.stream === "stderr")).slice(-4),
  })}`);
  assert.match(completed1.finalText, /step8/);

  // 2. Truly silent hang hits idleTimeoutMs (400ms) well before hard total cap (5_000ms)
  const ev2 = [];
  let silentReadyAt;
  const silent = startTimeoutOnOutput(ev2, (event) => {
    if (!isRuntimeMarker(event, "silent-ready")) return false;
    silentReadyAt = performance.now();
    return true;
  });
  await adapter.run({
    runId: "acp-hang-2",
    channelId: "ch-1",
    agent,
    provider,
    cwd: dir,
    prompt: "CASE_SILENT_HANG",
    systemContext: "",
    attachments: [],
    taskDir: join(dir, "t2"),
    timeoutMs: 5_000,
    idleTimeoutMs: 400,
    timeoutMinFloorMs: 20,
    signal: AbortSignal.timeout(15_000),
    onTimeoutControlReady: silent.onTimeoutControlReady,
  }, silent.onEvent);
  assert.notEqual(silentReadyAt, undefined, "fixture should reach the silent hang");
  const t2Elapsed = performance.now() - silentReadyAt;
  const failed2 = ev2.find((e) => e.type === "failed");
  assert.ok(failed2, "silent hang should fail with idle timeout");
  assert.match(failed2.error, /ACP 执行超时（连续 .*无响应）。/);
  assert.ok(t2Elapsed < 2_500, `idle timeout should fire quickly (~400ms), took ${t2Elapsed}ms`);

  // 3. Endless chatter still hits the hard total ceiling (850ms)
  const ev3 = [];
  const isThoughtUpdate = (event) =>
    event.type === "cli_log" && event.stream === "stdout" && event.line.includes("agent_thought_chunk");
  const endless = startTimeoutOnOutput(ev3, isThoughtUpdate);
  await adapter.run({
    runId: "acp-total-3",
    channelId: "ch-1",
    agent,
    provider,
    cwd: dir,
    prompt: "CASE_ENDLESS_STREAM",
    systemContext: "",
    attachments: [],
    taskDir: join(dir, "t3"),
    timeoutMs: 850,
    idleTimeoutMs: 500,
    timeoutMinFloorMs: 20,
    signal: AbortSignal.timeout(15_000),
    onTimeoutControlReady: endless.onTimeoutControlReady,
  }, endless.onEvent);
  assert.ok(ev3.filter(isThoughtUpdate).length > 1, "fixture should stream updates before hitting its ceiling");
  const failed3 = ev3.find((e) => e.type === "failed");
  assert.ok(failed3, "endless chatter should still hit hard total ceiling");
  assert.match(failed3.error, /ACP 执行超时（已达单轮最长执行上限 .*）。/);

  // 4. External host pause via onTimeoutControlReady (e.g. MCP boss_ask_decision / browser_takeover)
  //    prevents timeout even when wall time exceeds both idleTimeoutMs and timeoutMs
  const ev4 = [];
  let hostCtrl = null;
  let resumeTimer;
  let clearedOnFinish = false;
  await adapter.run({
    runId: "acp-paused-4",
    channelId: "ch-1",
    agent,
    provider,
    cwd: dir,
    prompt: "CASE_DELAYED_AFTER_PAUSE",
    systemContext: "",
    attachments: [],
    taskDir: join(dir, "t4"),
    timeoutMs: 600,
    idleTimeoutMs: 400,
    timeoutMinFloorMs: 20,
    signal: AbortSignal.timeout(15_000),
    onTimeoutControlReady: (ctrl) => {
      if (ctrl) {
        hostCtrl = ctrl;
        ctrl.pause();
      } else if (hostCtrl) {
        clearTimeout(resumeTimer);
        clearedOnFinish = true;
      }
    },
  }, (event) => {
    ev4.push(event);
    if (isRuntimeMarker(event, "pause-ready")) {
      // Wait beyond both watchdog limits before letting the fixture respond.
      resumeTimer = setTimeout(() => {
        hostCtrl.resume();
        writeFileSync(resumeGate, "");
      }, 750);
    }
  });
  const completed4 = ev4.find((e) => e.type === "completed");
  assert.ok(completed4, `expected turn to survive host pause and complete, events=${JSON.stringify(ev4.filter((e) => e.type === "failed"))}`);
  assert.equal(completed4.finalText, "RESUMED_OK");
  assert.equal(clearedOnFinish, true, "onTimeoutControlReady(null) should fire on completion");
});

test("CliProcessAdapter renews inactivity timeout on active stdout and fails quickly on silent hang", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-cli-activity-timeout-");
  trackChildProcesses(t, dir, onCleanup);

  const mockCli = join(dir, "mock-cli-timeout.mjs");
  writeFileSync(mockCli, `#!/usr/bin/env node
const mode = process.argv.slice(2).join(" ");
if (mode.includes("cli-active-1")) {
  let n = 0;
  const emitChunk = () => {
    n += 1;
    console.log("chunk-" + n);
    if (n >= 8) {
      clearInterval(timer);
      process.exit(0);
    }
  };
  const timer = setInterval(emitChunk, 110);
  emitChunk();
} else {
  console.error("silent-ready");
  setInterval(() => {}, 10_000);
}
`, { mode: 0o755 });

  const provider = {
    id: "rt:cli-timeout-test",
    name: "CLI Timeout Mock",
    kind: "cli_process",
    command: mockCli,
    config: { argsTemplate: ["--run", "{{runId}}"], promptMode: "stdin", outputMode: "plain_text" },
    available: true,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  const agent = {
    id: "agent:cli-timeout",
    slug: "cli-timeout",
    name: "CLI Timeout Agent",
    description: "",
    avatar: { emoji: "⏱️", color: "#3b82f6" },
    runtimeProviderId: provider.id,
    systemPrompt: "",
    workspacePolicy: "isolated_dir",
    skillIds: [],
    extensionIds: [],
    mcpPolicy: { team: false, artifacts: false, memoryRead: false, memoryWrite: false, extensions: false },
    memoryMode: "shared_global",
    maxConcurrency: 1,
    isBuiltin: false,
    archived: false,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };

  const adapter = new CliProcessAdapter();
  onCleanup(() => adapter.dispose());

  // 1. Active CLI output (~770ms across 8 chunks) survives 500ms idleTimeoutMs
  const ev1 = [];
  const active = startTimeoutOnOutput(ev1);
  await adapter.run({
    runId: "cli-active-1",
    channelId: "ch-cli",
    agent,
    provider,
    cwd: dir,
    prompt: "ACTIVE_CLI",
    systemContext: "",
    attachments: [],
    taskDir: join(dir, "cli1"),
    timeoutMs: 5_000,
    idleTimeoutMs: 500,
    timeoutMinFloorMs: 20,
    signal: AbortSignal.timeout(15_000),
    onTimeoutControlReady: active.onTimeoutControlReady,
  }, active.onEvent);
  assert.ok(ev1.some((e) => e.type === "completed" && e.finalText.includes("chunk-8")), `unexpected events: ${JSON.stringify(ev1.filter((e) => e.type === "failed"))}`);

  // 2. Silent CLI hang hits idleTimeoutMs
  const ev2 = [];
  const silent = startTimeoutOnOutput(ev2, (event) => isRuntimeMarker(event, "silent-ready"));
  await adapter.run({
    runId: "cli-hang-2",
    channelId: "ch-cli",
    agent,
    provider,
    cwd: dir,
    prompt: "SILENT_CLI",
    systemContext: "",
    attachments: [],
    taskDir: join(dir, "cli2"),
    timeoutMs: 5_000,
    idleTimeoutMs: 400,
    timeoutMinFloorMs: 20,
    signal: AbortSignal.timeout(15_000),
    onTimeoutControlReady: silent.onTimeoutControlReady,
  }, silent.onEvent);
  const failed2 = ev2.find((e) => e.type === "failed");
  assert.ok(failed2);
  assert.match(failed2.error, /本地 CLI 执行超时（连续 .*无响应）。/);
});

test("CliProcessAdapter forwards request.extraWritableDirs in non-readonly modes and omits them in readonly mode", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-extra-writable-");
  trackChildProcesses(t, dir, onCleanup);

  const larkConfigDir = join(dir, ".lark-cli");
  const larkTokenDir = join(dir, "lark-token-store");
  mkdirSync(larkConfigDir, { recursive: true });
  mkdirSync(larkTokenDir, { recursive: true });

  const mockCodex = join(dir, "mock-codex-argv.mjs");
  writeFileSync(mockCodex, `#!/usr/bin/env node
console.log(JSON.stringify({ argv: process.argv.slice(2) }));
`, { mode: 0o755 });

  const provider = {
    id: "rt:codex-argv-test",
    name: "Codex Mock",
    preset: "codex",
    kind: "cli_process",
    command: mockCodex,
    config: {
      argsTemplate: ["exec", "--no-app-server", "--json", "-C", "{{cwd}}"],
      promptMode: "stdin",
      outputMode: "plain_text",
    },
    available: true,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  const agent = {
    id: "agent:codex-argv",
    slug: "codex-argv",
    name: "Codex Argv Agent",
    description: "",
    avatar: { emoji: "🧪", color: "#3b82f6" },
    runtimeProviderId: provider.id,
    systemPrompt: "",
    workspacePolicy: "isolated_dir",
    skillIds: [],
    extensionIds: [],
    mcpPolicy: { team: false, artifacts: false, memoryRead: false, memoryWrite: false, extensions: false },
    memoryMode: "shared_global",
    maxConcurrency: 1,
    isBuiltin: false,
    archived: false,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };

  const adapter = new CliProcessAdapter();
  onCleanup(() => adapter.dispose());

  // 1. auto_approve mode forwards request.extraWritableDirs
  const evAuto = [];
  await adapter.run({
    runId: "extra-auto-1",
    channelId: "ch-extra",
    agent,
    provider,
    cwd: dir,
    prompt: "hello",
    systemContext: "",
    attachments: [],
    taskDir: join(dir, "t1"),
    extraWritableDirs: [larkConfigDir, larkTokenDir],
    executionSafetyMode: "auto_approve",
    timeoutMs: 5_000,
    signal: new AbortController().signal,
  }, (e) => evAuto.push(e));
  const compAuto = evAuto.find((e) => e.type === "completed");
  assert.ok(compAuto, `expected completion, got: ${JSON.stringify(evAuto)}`);
  const argvAuto = JSON.parse(compAuto.finalText.trim()).argv;
  assert.ok(argvAuto.includes(larkConfigDir), `expected ${larkConfigDir} in ${JSON.stringify(argvAuto)}`);
  assert.ok(argvAuto.includes(larkTokenDir), `expected ${larkTokenDir} in ${JSON.stringify(argvAuto)}`);

  // 2. readonly mode must NOT include request.extraWritableDirs
  const evRo = [];
  await adapter.run({
    runId: "extra-ro-2",
    channelId: "ch-extra",
    agent,
    provider,
    cwd: dir,
    prompt: "hello",
    systemContext: "",
    attachments: [],
    taskDir: join(dir, "t2"),
    extraWritableDirs: [larkConfigDir, larkTokenDir],
    executionSafetyMode: "readonly",
    timeoutMs: 5_000,
    signal: new AbortController().signal,
  }, (e) => evRo.push(e));
  const compRo = evRo.find((e) => e.type === "completed");
  assert.ok(compRo, `expected completion, got: ${JSON.stringify(evRo)}`);
  const argvRo = JSON.parse(compRo.finalText.trim()).argv;
  assert.equal(argvRo.includes(larkConfigDir), false, "readonly mode must exclude request.extraWritableDirs");
  assert.equal(argvRo.includes(larkTokenDir), false, "readonly mode must exclude request.extraWritableDirs");
});

test("buildCliProcessArgs applies stripped-down lightweight flags in quickMode for Claude, Codex, and Agy (OAuth-safe)", () => {
  // 1. Claude text quickMode: replaces system prompt, disables built-in tools & external MCP checks, skips session persistence & project settings, omits plan mode
  const claudeTextArgs = buildCliProcessArgs({
    executable: "/opt/homebrew/bin/claude",
    provider: { preset: "claude", command: "/opt/homebrew/bin/claude" },
    cfg: BUILTIN_CLI_PRESETS.claude.config,
    vars: SAMPLE_VARS,
    useResume: false,
    appendSystemPrompt: "你是翻译助手",
    safetyMode: "readonly",
    quickMode: true,
  });
  assert.ok(claudeTextArgs.includes("--system-prompt"));
  assert.equal(claudeTextArgs.includes("--append-system-prompt"), false);
  assert.equal(claudeTextArgs.includes("--permission-mode"), false, "quickMode must not enter plan mode");
  assert.equal(claudeTextArgs.includes("--bare"), false, "quickMode must stay OAuth-compatible and avoid --bare");
  assert.ok(claudeTextArgs.includes("--strict-mcp-config"));
  assert.ok(claudeTextArgs.includes("--no-session-persistence"));
  assert.equal(claudeTextArgs[claudeTextArgs.indexOf("--setting-sources") + 1], "user");
  assert.equal(claudeTextArgs[claudeTextArgs.indexOf("--tools") + 1], "");
  assert.equal(claudeTextArgs[claudeTextArgs.indexOf("--effort") + 1], "low");

  // 2. Claude image quickMode: enables Read tool so Claude can inspect the staged image file
  const claudeImageArgs = buildCliProcessArgs({
    executable: "/opt/homebrew/bin/claude",
    provider: { preset: "claude", command: "/opt/homebrew/bin/claude" },
    cfg: BUILTIN_CLI_PRESETS.claude.config,
    vars: SAMPLE_VARS,
    useResume: false,
    appendSystemPrompt: "提取文字",
    inlineImages: [{ name: "shot.png", mimeType: "image/png", base64: "AA==", filePath: "/tmp/shot.png" }],
    safetyMode: "readonly",
    quickMode: true,
  });
  assert.equal(claudeImageArgs[claudeImageArgs.indexOf("--tools") + 1], "Read");
  assert.equal(claudeImageArgs[claudeImageArgs.indexOf("--allowedTools") + 1], "Read");

  // 3. Agy quickMode: uses --effort low + --disable-slash-commands
  const agyQuickArgs = buildCliProcessArgs({
    executable: "/Users/test/.local/bin/agy",
    provider: { preset: "agy", command: "agy" },
    cfg: BUILTIN_CLI_PRESETS.agy.config,
    vars: SAMPLE_VARS,
    useResume: false,
    quickMode: true,
  });
  assert.equal(agyQuickArgs[agyQuickArgs.indexOf("--effort") + 1], "low");
  assert.ok(agyQuickArgs.includes("--disable-slash-commands"));

  // 4. Codex exec quickMode: disables web search, reasoning summary, and persists nothing (--ephemeral)
  const codexQuickArgs = buildCliProcessArgs({
    executable: "/opt/homebrew/bin/codex",
    provider: { preset: "codex", command: "codex" },
    cfg: BUILTIN_CLI_PRESETS.codex.config,
    vars: SAMPLE_VARS,
    useResume: false,
    quickMode: true,
  });
  assert.ok(codexQuickArgs.includes('model_reasoning_effort="low"'));
  assert.ok(codexQuickArgs.includes('model_reasoning_summary="none"'));
  assert.ok(codexQuickArgs.includes('web_search="disabled"'));
  assert.ok(codexQuickArgs.includes("--ephemeral"));
});

test("isAcpRuntimeBusinessFailure distinguishes auth/quota RPC errors from ACP startup failures", () => {
  assert.equal(
    isAcpRuntimeBusinessFailure("Authentication required (-32000): 401 Authentication required. Please use /login command"),
    true,
  );
  assert.equal(isAcpRuntimeBusinessFailure("登录已失效，请重新授权"), true);
  assert.equal(isAcpRuntimeBusinessFailure("HTTP 429 rate_limit exceeded"), true);
  assert.equal(isAcpRuntimeBusinessFailure("unknown option '--acp'"), false);
  assert.equal(isAcpRuntimeBusinessFailure("spawn ENOENT"), false);
  assert.equal(isAcpRuntimeBusinessFailure(""), false);
});

test("CodeBuddy upgrades non-interactive runs to warm ACP pool and does not fall back on 401 auth errors", async (t) => {
  const { dir } = createTemporaryDirectory(t, "keyline-codebuddy-acp-");
  const spawnLog = join(dir, "spawns.log");
  const command = join(dir, process.platform === "win32" ? "codebuddy.mjs" : "codebuddy");
  writeFileSync(
    command,
    `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const args = process.argv.slice(2);
if (args.includes("--help")) {
  console.log("Usage: codebuddy [options]\\n  --acp  Start ACP stdio mode");
  process.exit(0);
}
appendFileSync(process.env.MOCK_SPAWN_LOG, JSON.stringify({ pid: process.pid, args }) + "\\n");
if (!args.includes("--acp")) {
  console.log(JSON.stringify({ type: "result", result: "print-fallback" }));
  process.exit(0);
}
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } }));
  } else if (msg.method === "session/new") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-1" } }));
  } else if (msg.method === "session/prompt") {
    if (process.env.MOCK_FAIL_401 === "1") {
      console.log(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        error: {
          code: -32000,
          message: "401 Authentication required. Please use /login command to sign in to your account",
        },
      }));
    } else {
      console.log(JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: "sess-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok-acp" } } },
      }));
      console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }));
    }
  }
});
`,
    { mode: 0o755 },
  );

  clearCliInteractiveProtocolCache();
  const adapter = new CliProcessAdapter();
  try {
  const makeReq = (runId, fail401 = false) => ({
    runId,
    channelId: "ch-1",
    cwd: dir,
    taskDir: join(dir, runId),
    prompt: "hello",
    systemContext: "",
    timeoutMs: 10_000,
    signal: new AbortController().signal,
    agent: { id: "agent-1", name: "Test", role: "Test", systemPrompt: "" },
    provider: {
      id: "rt:codebuddy",
      name: "WorkBuddy CLI",
      preset: "codebuddy",
      kind: "cli_process",
      command,
      config: {
        ...BUILTIN_CLI_PRESETS.codebuddy.config,
        env: {
          MOCK_SPAWN_LOG: spawnLog,
          HOME: dir,
          ...(fail401 ? { MOCK_FAIL_401: "1" } : {}),
        },
      },
    },
  });

  // 1. Two non-interactive runs (no onPermissionRequest) reuse one warm ACP worker.
  const ev1 = [];
  await adapter.run(makeReq("run-1", false), (e) => ev1.push(e));
  assert.ok(ev1.some((e) => e.type === "completed" && e.finalText.includes("ok-acp")));

  const ev2 = [];
  await adapter.run(makeReq("run-2", false), (e) => ev2.push(e));
  assert.ok(ev2.some((e) => e.type === "completed" && e.finalText.includes("ok-acp")));

  const spawnsAfterWarm = readFileSync(spawnLog, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(spawnsAfterWarm.length, 1, "two non-interactive CodeBuddy runs should reuse one warm ACP process");
  assert.ok(spawnsAfterWarm[0].args.includes("--acp"));

  // 2. When ACP returns a 401/-32000 auth error, never fall back to print mode or poison ACP cache.
  const ev3 = [];
  await adapter.run(makeReq("run-3", true), (e) => ev3.push(e));
  const failed = ev3.find((e) => e.type === "failed");
  assert.ok(failed, "401 error should surface directly as failed");
  assert.match(failed.error, /401|Authentication required/i);

  const spawnsAfter401 = readFileSync(spawnLog, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(
    spawnsAfter401.some((s) => !s.args.includes("--acp")),
    false,
    "401 auth error must not trigger an immediate print-mode fallback spawn",
  );
  assert.deepEqual(detectCliInteractiveProtocol(command, "codebuddy"), { kind: "acp", baseArgs: ["--acp"] });
  } finally {
    adapter.dispose();
    clearCliInteractiveProtocolCache();
  }
});

test("createMarkdownFenceTracker tracks CommonMark code fences without false positives on inline backticks", () => {
  const tracker = createMarkdownFenceTracker();
  assert.equal(tracker.observeLine("普通文本 `inline` 和 ```not-a-fence```"), false);
  assert.equal(tracker.isInsideFence(), false);

  assert.equal(tracker.observeLine("```a2ui"), false);
  assert.equal(tracker.isInsideFence(), true);
  assert.equal(tracker.observeLine('{"type":"Card","title":"test"}'), true);
  assert.equal(tracker.observeLine("```"), false);
  assert.equal(tracker.isInsideFence(), false);

  // Longer fence containing shorter fence markers
  assert.equal(tracker.observeLine("````markdown\r"), false);
  assert.equal(tracker.observeLine("```json"), true);
  assert.equal(tracker.observeLine('{"type":"session","session_id":"inside"}'), true);
  assert.equal(tracker.observeLine("```"), true);
  assert.equal(tracker.observeLine("````"), false);
  assert.equal(tracker.isInsideFence(), false);

  // Tilde fence
  assert.equal(tracker.observeLine("~~~json"), false);
  assert.equal(tracker.observeLine('{"type":"ping"}'), true);
  assert.equal(tracker.observeLine("~~~"), false);
  assert.equal(tracker.isInsideFence(), false);
});

test("CliProcessAdapter plain_text mode preserves inline a2ui/json fenced blocks while still sniffing protocol frames outside fences", async () => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-plain-text-a2ui-"));
  const cardJson = JSON.stringify({
    type: "Card",
    title: "补充任务目标",
    actions: [{ label: "就在本任务继续", variant: "glass", prompt: "我补充一下这个任务的具体需求：" }],
  });
  const fencedProtocolExample = JSON.stringify({
    type: "session",
    session_id: "example-inside-fence",
  });
  const scriptPath = join(dir, "emit-plain-text.cjs");
  writeFileSync(scriptPath, `
    console.log(${JSON.stringify(JSON.stringify({ type: "session", session_id: "real-plain-sess-1" }))});
    console.log("在的。当前任务「uu」还没有具体目标。");
    console.log("");
    console.log("\`\`\`a2ui");
    console.log(${JSON.stringify(cardJson)});
    console.log("\`\`\`");
    console.log("");
    console.log("\`\`\`json");
    console.log(${JSON.stringify(fencedProtocolExample)});
    console.log('{"type":"ping"}');
    console.log("\`\`\`");
  `);
  const events = [];
  const adapter = new CliProcessAdapter();
  try {
    await adapter.run({
      runId: "run-plain-text-a2ui",
      channelId: "channel:default",
      agent: { id: "agent:test", name: "Test", runtimeOverride: {} },
      provider: {
        id: "prov-plain-test",
        name: "Plain Text Test",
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
      prompt: "hi",
      systemContext: "",
      attachments: [],
      taskDir: dir,
      timeoutMs: 15_000,
      signal: new AbortController().signal,
    }, (ev) => events.push(ev));

    const bound = events.find((e) => e.type === "session_bound");
    assert.equal(bound?.externalSessionId, "real-plain-sess-1", "protocol frame outside fence should bind session");

    const completed = events.find((e) => e.type === "completed");
    assert.ok(completed, "run should complete");
    assert.equal(completed.finalText.includes("real-plain-sess-1"), false, "outside protocol frame must not leak into finalText");
    assert.ok(completed.finalText.includes("```a2ui\n" + cardJson + "\n```"), "a2ui Card JSON line must be preserved verbatim");
    assert.ok(completed.finalText.includes(fencedProtocolExample), "protocol-shaped JSON inside ```json fence must not be swallowed");
    assert.ok(completed.finalText.includes('{"type":"ping"}'), "silent-frame-shaped JSON inside ```json fence must not be swallowed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
