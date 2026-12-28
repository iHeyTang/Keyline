import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  BUILTIN_CLI_PRESETS,
  buildCliProcessArgs,
  prepareCliMcpInjectionEnv,
} from "./runtime-adapter.ts";
import { RUNTIME_CATALOG_BY_PRESET } from "./runtime-catalog.ts";
import { AgentStore } from "./store.ts";
import { AgentEngine } from "./engine.ts";

test("Mainstream CLI runtimes expose MCP parity and inject MCP configs cleanly", () => {
  for (const preset of ["codex", "claude", "agy", "grok", "qwen", "qoder", "crush", "pi", "droid", "amp", "dsh", "codebuddy"]) {
    const entry = RUNTIME_CATALOG_BY_PRESET.get(preset);
    assert.ok(entry, `catalog entry missing for ${preset}`);
    assert.equal(entry.supportsMcp, true, `${preset} should report supportsMcp=true`);
  }

  const tempDir = mkdtempSync(join(tmpdir(), "keyline-mcp-parity-"));
  try {
    const mcpFile = join(tempDir, "mcp.json");
    writeFileSync(mcpFile, JSON.stringify({ mcpServers: { keyline: { command: "node", args: ["bridge.mjs"] } } }));
    const endpoint = {
      url: "http://127.0.0.1:43210/mcp",
      token: "tok-test",
      configFilePath: mcpFile,
      stdioBridgeCommand: "node",
      stdioBridgeArgs: ["bridge.mjs"],
    };

    // Gemini & Qwen write task-scoped system settings JSON with trust:true and expose env path
    const geminiEnv = prepareCliMcpInjectionEnv({
      taskDir: tempDir,
      mcpInjectMode: "gemini_settings",
      mcpEndpoint: endpoint,
      extraMcpServers: [{ id: "docs", name: "Docs", transport: "http", url: "https://example.com/mcp", enabled: true }],
    });
    assert.ok(geminiEnv.GEMINI_CLI_SYSTEM_SETTINGS_PATH);
    assert.equal(existsSync(geminiEnv.GEMINI_CLI_SYSTEM_SETTINGS_PATH), true);
    const geminiJson = JSON.parse(readFileSync(geminiEnv.GEMINI_CLI_SYSTEM_SETTINGS_PATH, "utf8"));
    assert.equal(geminiJson.mcpServers.keyline.trust, true);
    assert.equal(geminiJson.mcpServers.keyline.env.KEYLINE_MCP_URL, endpoint.url);
    assert.equal(geminiJson.mcpServers.docs.httpUrl, "https://example.com/mcp");

    const qwenEnv = prepareCliMcpInjectionEnv({
      taskDir: tempDir,
      mcpInjectMode: "qwen_settings",
      mcpEndpoint: endpoint,
    });
    assert.ok(qwenEnv.QWEN_CLI_SYSTEM_SETTINGS_PATH);
    assert.equal(existsSync(qwenEnv.QWEN_CLI_SYSTEM_SETTINGS_PATH), true);

    // Agy print mode uses attached `-p=<prompt>` and never passes unsupported `--mcp-config` (MCP routes through `agy acp --stdio`).
    // Cursor, Droid, Amp pass --mcp-config (and Cursor passes --approve-mcps in write mode).
    const vars = { cwd: tempDir, taskDir: tempDir, briefFile: join(tempDir, "brief.md"), prompt: "hello", model: "", sessionId: "", runId: "r1", channelId: "c1", agentId: "a1" };
    const agyArgs = buildCliProcessArgs({
      executable: "/usr/local/bin/agy",
      provider: { preset: "agy", command: "agy" },
      cfg: BUILTIN_CLI_PRESETS.agy.config,
      vars,
      useResume: false,
      mcpEndpoint: endpoint,
    });
    assert.equal(agyArgs.includes("--mcp-config"), false);
    assert.ok(agyArgs.includes("-p=hello"));

    const cursorWriteArgs = buildCliProcessArgs({
      executable: "/usr/local/bin/cursor-agent",
      provider: { preset: "cursor", command: "cursor-agent" },
      cfg: BUILTIN_CLI_PRESETS.cursor.config,
      vars,
      useResume: false,
      mcpEndpoint: endpoint,
      safetyMode: "workspace_write",
    });
    assert.ok(cursorWriteArgs.includes("--mcp-config"));
    assert.ok(cursorWriteArgs.includes("--approve-mcps"));

    const cursorReadonlyArgs = buildCliProcessArgs({
      executable: "/usr/local/bin/cursor-agent",
      provider: { preset: "cursor", command: "cursor-agent" },
      cfg: BUILTIN_CLI_PRESETS.cursor.config,
      vars,
      useResume: false,
      mcpEndpoint: endpoint,
      safetyMode: "readonly",
    });
    assert.ok(cursorReadonlyArgs.includes("--mcp-config"));
    assert.equal(cursorReadonlyArgs.includes("--approve-mcps"), false);

    const droidArgs = buildCliProcessArgs({
      executable: "/usr/local/bin/droid",
      provider: { preset: "droid", command: "droid" },
      cfg: BUILTIN_CLI_PRESETS.droid.config,
      vars,
      useResume: false,
      mcpEndpoint: endpoint,
    });
    assert.ok(droidArgs.includes("--mcp-config"));

    const ampArgs = buildCliProcessArgs({
      executable: "/usr/local/bin/amp",
      provider: { preset: "amp", command: "amp" },
      cfg: BUILTIN_CLI_PRESETS.amp.config,
      vars,
      useResume: false,
      mcpEndpoint: endpoint,
    });
    assert.ok(ampArgs.includes("--mcp-config"));
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("Engine no longer exposes matter_start_cross_review RPC", async () => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-cross-review-rpc-"));
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({ output: null }), () => {});
  try {
    assert.throws(
      () => engine.handle("matter_start_cross_review", { rootTaskId: "nonexistent" }),
      /未知的 Agent 请求/,
    );
  } finally {
    await engine.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
