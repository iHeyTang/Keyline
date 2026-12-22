import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import {
  AcpLocalAdapter, BUILTIN_CLI_PRESETS, discoverRuntimeModels, extraPathsForCommand, resolveAcpLaunchArgs,
} from "./runtime-adapter.ts";
import { ALL_RUNTIME_PRESETS, findRuntimeCatalogEntry } from "./runtime-catalog.ts";
import { trackChildProcesses } from "./test-child-processes.mjs";
import { writeMockRuntime } from "./test-runtime-fixture.mjs";
import { createTemporaryDirectory } from "./test-temp-directory.mjs";

const grok = { ...BUILTIN_CLI_PRESETS.grok, id: "rt:grok", preset: "grok", available: true };

test("Grok Build uses its own executable and passes the selected model before the ACP subcommand", () => {
  const entry = findRuntimeCatalogEntry({ command: "/example/bin/grok" });
  assert.ok(ALL_RUNTIME_PRESETS.includes("grok"));
  assert.equal(entry.id, grok.id);
  assert.equal(entry.kind, "acp_local");
  assert.equal(entry.command, "grok");
  assert.equal(grok.command, entry.command);
  assert.equal(entry.fallbackCommands, undefined);
  assert.ok(extraPathsForCommand("grok").every((path) => path.endsWith(join("bin", "grok"))));
  const defaults = ["--no-auto-update", "agent", "stdio"];
  assert.deepEqual(resolveAcpLaunchArgs(grok, { model: " " }), defaults);
  assert.deepEqual(resolveAcpLaunchArgs(grok, { ...grok.config, model: " model-1 " }), ["--model", "model-1", ...defaults]);
  for (const flag of [["--model", "pinned"], ["-m", "pinned"], ["--model=pinned"]]) {
    const args = [...flag, ...defaults];
    assert.deepEqual(resolveAcpLaunchArgs(grok, { args, model: "model-1" }), args);
  }
  assert.deepEqual(grok.config.args, defaults);
});

test("Grok models use the provider environment and exclude diagnostics and the signed-out placeholder", async (t) => {
  const { dir } = createTemporaryDirectory(t, "keyline-grok-models-");
  const command = writeMockRuntime(dir, "grok", `#!/usr/bin/env node
if (process.argv.slice(2).join(" ") !== "--no-auto-update models") process.exit(1);
if (process.env.GROK_HOME !== ${JSON.stringify(dir)}) process.exit(1);
console.log(process.env.MODEL_OUTPUT);
`);
  const inspect = (output) => discoverRuntimeModels({
    ...grok, command, config: { env: { GROK_HOME: dir, MODEL_OUTPUT: output } },
  });
  const live = await inspect([
    "  - ignore-before-heading", "You are not authenticated.", "", "Default model: test/one", "", "Available models:",
    "  * test/one (default)", "  - test-two", "  - test-two",
    "  - user@example.test", "  - https://example.test", "  failed to read profile",
  ].join("\r\n"));
  assert.equal(live.source, "live_cli");
  assert.equal(live.configuredDefault, "test/one");
  assert.deepEqual(live.models, [
    { id: "test/one", displayName: "test/one", isDefault: true },
    { id: "test-two", displayName: "test-two" },
  ]);
  const signedOut = await inspect("You are not authenticated.\n\nDefault model: default\n\nAvailable models:\n  * default (default)");
  assert.deepEqual(signedOut.models, []);
  assert.match(signedOut.note, /登录/);
  assert.deepEqual((await inspect("unexpected output")).models, []);
});

test("Grok ACP switches models between turns and resumes with HTTP MCP", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-grok-acp-");
  trackChildProcesses(t, dir, onCleanup);
  const command = writeMockRuntime(dir, "grok", `#!/usr/bin/env node
import { createInterface } from "node:readline";
const args = process.argv.slice(2);
if (args[0] !== "--model" || args.slice(2).join(" ") !== "--no-auto-update agent stdio") process.exit(1);
let action, selected;
createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line);
  const reply = result => console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
  if (method === "initialize") {
    reply({ protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} }, mcpCapabilities: { http: true } } });
  } else if (method === "session/new" || method === "session/resume") {
    action = method + "/" + params.mcpServers[0].type;
    reply({ sessionId: params.sessionId || "mock-session" });
  } else if (method === "session/set_model") {
    selected = params.modelId;
    reply({ currentModelId: selected });
  } else if (method === "session/prompt") {
    reply({ text: [action, args[1], selected].join(",") });
  } else process.exit(1);
});
`);
  const adapter = new AcpLocalAdapter();
  onCleanup(() => adapter.dispose());
  for (const [model, method] of [["test-one", "session/new"], ["test-two", "session/resume"]]) {
    const events = [];
    await adapter.run({
      runId: model, channelId: "test", agent: { id: "test", runtimeOverride: { model } },
      provider: { ...grok, command }, cwd: dir, taskDir: dir, prompt: "fixture", attachments: [], systemContext: "",
      timeoutMs: 5_000, signal: new AbortController().signal,
      mcpEndpoint: { token: "test", url: "http://localhost:1234/mcp" },
      ...(method === "session/resume" ? { resumeSessionId: "mock-session" } : {}),
    }, event => events.push(event));
    assert.equal(events.find(event => event.type === "failed"), undefined);
    assert.equal(events.find(event => event.type === "session_bound")?.model, model);
    assert.equal(events.find(event => event.type === "completed")?.finalText, [method + "/http", model, model].join(","));
  }
});
