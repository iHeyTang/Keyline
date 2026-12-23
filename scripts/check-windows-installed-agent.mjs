// Run only inside the disposable Windows installer job. Exercise the desktop's
// own child, including startup RPCs and the native credential backend on login.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { delimiter, join, normalize } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { runKeylineCli } from "./keyline-cli.mjs";
import { writeMockRuntime } from "../packages/agent/test-runtime-fixture.mjs";

assert.equal(process.platform, "win32");
assert.equal(process.env.RUNNER_ENVIRONMENT, "github-hosted");
const [dir, node18, scratch] = process.argv.slice(2);
const bundledNode = join(dir, "keyline-node.exe");
const bundledNpm = join(dir, "raycast-runtime", "npm", "bin", "npm-cli.js");
const agentRunner = join(dir, "raycast-runtime", "agent-runner.mjs");
const systemBin = join(process.env.SystemRoot, "System32");
const where = join(systemBin, "where.exe");
const npmPackage = "@tencent-ai/codebuddy-code";
const fixtureVersion = "1.2.3";
const data = join(process.env.APPDATA, "dev.keyline.launcher", "agent");
const bridge = join(data, "cli-bridge.json");
assert(!existsSync(data), "Requires a fresh Windows user profile");
const email = "windows-smoke@example.invalid";
const code = "246810";
const calls = [];
const npmFixtureDir = join(scratch, "npm-fixture");
const packageDir = join(npmFixtureDir, "package");
const versionOutput = `${fixtureVersion} ${execFileSync(bundledNode, ["--version"], { encoding: "utf8" }).trim()}`;
const npmVersion = execFileSync(bundledNode, [bundledNpm, "--version"], { encoding: "utf8" }).trim();
assert.match(npmVersion, /^\d+\.\d+\.\d+$/);
assert.notEqual(npmVersion, "10.7.0", "Bundled npm and the Node 18 fixture must be distinguishable");
mkdirSync(join(packageDir, "bin"), { recursive: true });
const fixturePackage = {
  name: npmPackage,
  version: fixtureVersion,
  bin: { codebuddy: "bin/codebuddy", "keyline-smoke-sidecar": "bin/codebuddy" },
  scripts: { postinstall: "node record.cjs" },
};
writeFileSync(join(packageDir, "package.json"), JSON.stringify(fixturePackage));
writeFileSync(join(packageDir, "bin", "codebuddy"), `#!/usr/bin/env node\nconsole.log("${fixtureVersion} " + process.version);\n`);
writeFileSync(join(packageDir, "record.cjs"), `
  require("node:fs").writeFileSync("runtime.json", JSON.stringify({
    version: process.version,
    npmPath: process.env.npm_execpath,
    npmNode: process.env.npm_node_execpath,
    userAgent: process.env.npm_config_user_agent,
  }));
`);
// Keep the Unicode scratch path out of tar.exe's command-line arguments.
const archive = execFileSync(join(systemBin, "tar.exe"), ["-czf", "-", "package"], { cwd: npmFixtureDir });
const integrity = "sha512-" + createHash("sha512").update(archive).digest("base64");
const projectDir = join(scratch, "user-project");
mkdirSync(projectDir);
writeFileSync(join(projectDir, "package.json"), JSON.stringify({ name: "keyline-win-project", private: true }));

let session;
const server = createServer(async (req, res) => {
  res.setHeader("Content-Type", "application/json");
  const route = decodeURIComponent(new URL(req.url, "http://localhost").pathname);
  if (route === "/npm/" + npmPackage) {
    const dist = { integrity, tarball: serverUrl + "/npm/codebuddy.tgz" };
    res.end(JSON.stringify({ name: npmPackage, "dist-tags": { latest: fixtureVersion },
      versions: { [fixtureVersion]: { ...fixturePackage, dist } } }));
    return;
  }
  if (route === "/npm/codebuddy.tgz") {
    res.setHeader("Content-Type", "application/octet-stream");
    res.end(archive);
    return;
  }
  if (route.startsWith("/npm/")) {
    res.writeHead(404).end(JSON.stringify({ error: "Unexpected fixture package" }));
    return;
  }
  if (req.url === "/v1/ai/status") {
    res.end(JSON.stringify({ enabled: true, model: "deepseek-flash", remainingTokens: 85000,
      limitTokens: 100000, resetsAt: Date.now() + 3600000 }));
    return;
  }
  if (req.method === "POST" && req.url === "/v1/ai/chat/completions") {
    req.resume();
    res.setHeader("Content-Type", "text/event-stream");
    const deltas = [{ role: "assistant" }, { content: "WINDOWS_AI_OK" }, {}];
    for (const [i, delta] of deltas.entries()) {
      res.write("data: " + JSON.stringify({
        id: "chatcmpl-test", object: "chat.completion.chunk", model: "deepseek-flash", created: 1,
        choices: [{ index: 0, delta, finish_reason: i === 2 ? "stop" : null }],
      }) + "\n\n");
    }
    res.end("data: [DONE]\n\n");
    return;
  }
  if (req.method === "POST" && req.url === "/v1/auth/refresh") {
    // The fixture declines WebSocket upgrades. Repeated connection attempts
    // legitimately refresh the session and require a full authentication reply.
    assert(session, "Unexpected session refresh before login");
    req.resume();
    res.end(JSON.stringify(session));
    console.log("Served local test session refresh");
    return;
  }
  if (req.method === "POST" && ["/v1/auth/email/code", "/v1/auth/email/verify"].includes(req.url)) {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    assert.equal(body.email, email);
    calls.push(req.url);
    if (req.url.endsWith("/code")) {
      res.end(JSON.stringify({ ok: true, sent: true, expiresInSeconds: 60 }));
      return;
    }
    assert.equal(body.code, code);
    session = {
      ok: true, user: { id: "fixture-user", email, displayName: "Smoke", plan: "free", region: "test" },
      device: { deviceId: body.device.deviceId, name: "Test PC" },
      tokens: { accessToken: "test-access", refreshToken: "test-refresh", expiresAt: Date.now() + 3_600_000 },
      regionRouting: { region: "test" },
    };
    res.end(JSON.stringify(session));
    return;
  }
  res.end(JSON.stringify({ ok: true, devices: [], items: [] }));
});
server.on("upgrade", (_req, socket) => socket.destroy());
server.listen(0, "127.0.0.1");
await once(server, "listening");
const serverUrl = "http://127.0.0.1:" + server.address().port;
const env = { ...process.env, KEYLINE_CLOUD_SERVER_URL: serverUrl };
delete env.KEYLINE_DISABLE_CLI_BRIDGE;
function withPath(source, path) {
  return { ...Object.fromEntries(Object.entries(source).filter(([key]) => key.toUpperCase() !== "PATH")), PATH: path };
}

async function finishInstall(status, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const job = await status();
    if (job?.status && job.status !== "running") {
      assert.equal(job.status, "succeeded", [job.error, ...job.logs].filter(Boolean).join("\n"));
      assert.equal(job.installScope, "managed");
      return job;
    }
    await delay(250);
  }
  assert.fail("Installed Agent did not finish the npm job");
}

function assertInstallRuntime(prefix) {
  const marker = JSON.parse(readFileSync(join(prefix, "node_modules", npmPackage, "runtime.json"), "utf8"));
  assert.equal(`${fixtureVersion} ${marker.version}`, versionOutput, "npm lifecycle scripts must resolve bundled Node");
  assert.equal(normalize(marker.npmPath).toLowerCase(), normalize(bundledNpm).toLowerCase());
  assert.equal(normalize(marker.npmNode).toLowerCase(), normalize(bundledNode).toLowerCase());
  assert(marker.userAgent.startsWith(`npm/${npmVersion} `), "npm lifecycle must report the bundled npm version");
}

const emptyNpmConfig = join(scratch, "empty.npmrc");
const emptyGlobalNpmConfig = join(scratch, "empty-global.npmrc");
writeFileSync(emptyNpmConfig, "");
writeFileSync(emptyGlobalNpmConfig, "");
function npmFixtureEnv(profile, path) {
  return withPath({
    ...env,
    NPM_CONFIG_REGISTRY: serverUrl + "/npm/",
    NPM_CONFIG_CACHE: join(scratch, profile + "-npm-cache"),
    NPM_CONFIG_USERCONFIG: emptyNpmConfig,
    NPM_CONFIG_FETCH_RETRIES: "0",
    NO_PROXY: "127.0.0.1",
  }, path);
}

function assertSystemTools(fixtureEnv, cwd, expectedSystemNode) {
  const entries = expectedSystemNode ? [expectedSystemNode, systemBin] : [systemBin];
  assert.deepEqual(fixtureEnv.PATH.split(delimiter), entries);
  for (const command of ["node.exe", "npm.cmd"]) {
    // Rely on the native lookup result without decoding the Unicode path it finds.
    const probe = spawnSync(where, ["/q", "$PATH:" + command], { cwd, env: fixtureEnv });
    assert.ifError(probe.error);
    assert.equal(probe.status, expectedSystemNode ? 0 : 1, `Unexpected PATH lookup for ${command}`);
  }
}

async function verifyNpmFixtures(request, dataDir, profile) {
  const { jobId } = await request("runtime_install_start", { preset: "codebuddy", installOnly: true });
  const job = await finishInstall(() => request("runtime_install_status", { jobId }));
  assert.equal(job.detectedVersion, versionOutput);
  assertInstallRuntime(join(dataDir, "cli-tools", "npm"));

  const plugin = await request("plugin_import", { directoryPath: sidecarFixture, enable: false });
  await request("plugin_sidecar_install", { slug: plugin.slug });
  const sidecarJob = await finishInstall(async () => (await request("plugin_sidecar_status", { slug: plugin.slug })).job);
  assert.equal(sidecarJob.detectedVersion, versionOutput);
  assertInstallRuntime(join(plugin.dataDir, "sidecar-tools"));

  const tool = await request("micro_tool_test", {
    slug: "windows-smoke", code: "export default (input) => ({ output: input.value });", input: { value: "TOOL_OK" },
  });
  assert.equal(tool.output, "TOOL_OK");
  console.log(`Verified bundled Node/npm for WorkBuddy and sidecar installs and ran a micro-tool (${profile})`);
}

async function withInstalledAgent(profile, agentEnv, expectedSystemNode, verify) {
  const testData = join(scratch, profile);
  mkdirSync(testData);
  assertSystemTools(agentEnv, testData, expectedSystemNode);
  const child = spawn(bundledNode, [agentRunner, "--data-dir", testData], {
    cwd: testData,
    env: { ...agentEnv, KEYLINE_DISABLE_CLI_BRIDGE: "1" },
  });
  const childExited = once(child, "exit");
  const lines = createInterface({ input: child.stdout });
  const replies = lines[Symbol.asyncIterator]();
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", chunk => { stderr = (stderr + chunk).slice(-6000); });
  let requestId = 0;
  async function request(method, args) {
    const id = ++requestId;
    const deadline = setTimeout(() => child.kill(), 30_000);
    try {
      child.stdin.write(JSON.stringify({ id, method, args }) + "\n");
      for (;;) {
        const line = await replies.next();
        assert(!line.done, `Installed Agent closed during ${method}\n${stderr}`);
        const reply = JSON.parse(line.value);
        if (reply.id !== id) continue;
        assert.equal(reply.ok, true, `${method}: ${JSON.stringify(reply.error)}`);
        return reply.result;
      }
    } finally {
      clearTimeout(deadline);
    }
  }
  try {
    await verify(request, testData, profile);
  } finally {
    lines.close();
    child.stdin.end();
    const deadline = setTimeout(() => child.kill(), 5000);
    try { await childExited; } finally { clearTimeout(deadline); }
  }
}

async function verifyPublicWorkBuddy(profile, path, expectedSystemNode) {
  const publicEnv = withPath({
    ...Object.fromEntries(Object.entries(env).filter(([key]) => !/^NPM_CONFIG_/i.test(key))),
    NPM_CONFIG_USERCONFIG: emptyNpmConfig,
    NPM_CONFIG_GLOBALCONFIG: emptyGlobalNpmConfig,
    NPM_CONFIG_CACHE: join(scratch, profile + "-npm-cache"),
    CODEBUDDY_CONFIG_DIR: join(scratch, profile + "-codebuddy"),
    DISABLE_AUTOUPDATER: "1",
  }, path);
  return withInstalledAgent(profile, publicEnv, expectedSystemNode, async (request, testData) => {
    const { jobId } = await request("runtime_install_start", { preset: "codebuddy", installOnly: true });
    const job = await finishInstall(() => request("runtime_install_status", { jobId }), 150_000);
    assert.match(job.detectedVersion, /\d+\.\d+\.\d+/);
    assert.equal(normalize(job.installedPath).toLowerCase(),
      join(testData, "cli-tools", "npm", "node_modules", ".bin", "codebuddy.cmd").toLowerCase());
    const sources = job.logs.filter(line => /^npm 源：(registry\.npmjs\.org|registry\.npmmirror\.com|mirrors\.huaweicloud\.com)$/.test(line));
    assert(sources.length, `Expected automatic public npm selection for ${profile}`);
    console.log(`Verified real WorkBuddy ${job.detectedVersion} with ${sources.at(-1)} (${profile})`);
  });
}

const sidecarFixture = join(scratch, "sidecar-fixture");
mkdirSync(sidecarFixture);
writeFileSync(join(sidecarFixture, "manifest.json"), JSON.stringify({
  schemaVersion: 1, kind: "plugin", slug: "windows-sidecar-smoke", name: "Windows Sidecar Smoke", version: "1.0.0",
  category: "Test", tagline: "Tests local npm installation",
  runtime: {
    mode: "daemon", transport: "stdio", entry: "bridge.mjs", permissions: ["net:localhost", "fs:data", "process:sidecar"],
    sidecar: { command: "keyline-smoke-sidecar", install: { manager: "npm", packageName: npmPackage } },
  },
  contributes: {},
}));
writeFileSync(join(sidecarFixture, "bridge.mjs"), "process.stdin.resume();\n");
const node18Path = [node18, systemBin].join(delimiter);
const desktopEnv = npmFixtureEnv("node-18-on-path", node18Path);
assertSystemTools(desktopEnv, projectDir, node18);
const app = spawn(join(dir, "keyline.exe"), ["--show"], { cwd: dir, env: desktopEnv, stdio: "ignore" });
const cli = async (...args) => (await runKeylineCli([...args, "--bridge", bridge, "--json"])).data;
const rpc = (method, args = {}) => cli("rpc", method, "--args", JSON.stringify(args));

// Sign-in alone does not exercise the real desktop's task and output directories.
async function verifyTurn(slug, runtimeProviderId, reply, artifact, defaultCwd) {
  const agent = await rpc("agent_upsert", {
    id: "agent:" + slug, slug, name: slug, runtimeProviderId, workspacePolicy: defaultCwd ? "shared" : "isolated_dir",
  });
  const channel = await rpc("channel_create", { kind: "team", title: slug, primaryAgentId: agent.id, defaultCwd });
  const { runId } = await rpc("send", { channelId: channel.id, requestId: slug + "-turn", text: "中文测试 & spaces" });
  for (let i = 0; i < 120; i++) {
    await delay(250);
    const snapshot = await rpc("snapshot", { channelId: channel.id });
    const run = snapshot.runs.find(r => r.id === runId);
    if (!run || run.status === "running" || run.status === "queued") continue;
    assert.equal(run.status, "completed", run.error);
    assert.equal(run.runtimeProviderId, runtimeProviderId);
    assert(snapshot.messages.some(m => m.text?.includes(reply)), "Missing engine reply");
    if (artifact) assert(run.artifacts.some(a => a.name === artifact), "Missing output file");
    return;
  }
  assert.fail("No completed Windows turn for " + slug);
}

try {
  assert.equal(execFileSync(join(node18, "node.exe"), ["--version"], { encoding: "utf8" }).trim(), "v18.20.4");
  assert.equal(execFileSync(join(node18, "node.exe"), [join(node18, "node_modules", "npm", "bin", "npm-cli.js"), "--version"],
    { encoding: "utf8" }).trim(), "10.7.0");
  const noNodeProfile = "no-node-on-path";
  await withInstalledAgent(noNodeProfile, npmFixtureEnv(noNodeProfile, systemBin), undefined, verifyNpmFixtures);
  for (let i = 0; i < 120 && app.exitCode === null && !existsSync(bridge); i++) await delay(500);
  assert.equal(app.exitCode, null, "Desktop exited during startup");
  assert(existsSync(bridge) && existsSync(join(data, "agent.sqlite")), "Desktop Agent did not start");
  const worker = await cli("status");
  assert(worker.pid > 0);
  assert(Array.isArray((await rpc("channel_workspace_bundle")).snapshot.messages));
  const initial = await rpc("cloud_status_get");
  assert.equal(initial.signedIn, false);
  assert.equal(initial.serverUrl, serverUrl);
  console.log("Installed desktop opened workspace and loaded signed-out status");
  assert.equal((await rpc("cloud_auth_send_code", { email, serverUrl })).sent, true);
  console.log("Local email code request passed");
  const signedIn = await rpc("cloud_auth_verify_code", { email, code, serverUrl });
  assert.equal(signedIn.signedIn, true);
  assert.equal(signedIn.user.email, email);
  assert.deepEqual(calls, ["/v1/auth/email/code", "/v1/auth/email/verify"]);
  await delay(6000);
  assert.equal((await cli("status")).pid, worker.pid, "Desktop replaced the Agent during sign-in");
  assert.equal((await rpc("cloud_status_get")).signedIn, true);
  assert(Array.isArray((await rpc("snapshot")).messages));
  assert.equal(app.exitCode, null);
  console.log("Verified mock sign-in and post-login snapshot on one continuous desktop Agent");
  await verifyNpmFixtures(rpc, data, "node-18-on-path");
  await verifyTurn("builtin", "rt:keyline", "WINDOWS_AI_OK");
  const bin = join(data, "cli-tools", "npm", "node_modules", ".bin");
  mkdirSync(bin, { recursive: true });
  const command = writeMockRuntime(bin, "test-engine", `
    import assert from "node:assert/strict";
    import { execSync } from "node:child_process";
    import { readFileSync, writeFileSync } from "node:fs";
    import { join } from "node:path";
    if (process.argv.includes("--version")) { console.log("test 1.2.3"); process.exit(0); }
    if (!readFileSync(0, "utf8").includes("中文测试")) process.exit(1);
    assert.equal(JSON.parse(readFileSync("package.json", "utf8")).name, "keyline-win-project");
    assert.equal(process.version, ${JSON.stringify(versionOutput.split(" ")[1])});
    assert.equal(execSync("node --version", { encoding: "utf8" }).trim(), "v18.20.4");
    assert.equal(execSync("npm --version", { encoding: "utf8" }).trim(), "10.7.0");
    writeFileSync(join(process.env.KEYLINE_OUTPUT_DIR, "结果.md"), "OK");
    console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "WINDOWS_CLI_OK" } }));
  `);
  const provider = await rpc("runtime_provider_upsert", {
    id: "rt:installed-test", name: "Windows CLI", kind: "cli_process", preset: "custom", command,
    config: { argsTemplate: [], promptMode: "stdin", outputMode: "jsonl", mcpInjectMode: "env_only" }, available: true,
  });
  await verifyTurn("external", provider.id, "WINDOWS_CLI_OK", "结果.md", projectDir);
  assert.equal((await cli("status")).pid, worker.pid, "Agent restarted during an engine turn");
  console.log("Verified built-in AI reply and Unicode output, and that the user project kept Node 18/npm 10.7");
  const publicResults = await Promise.allSettled([
    verifyPublicWorkBuddy("public-no-node-on-path", systemBin),
    verifyPublicWorkBuddy("public-node-18-on-path", node18Path, node18),
  ]);
  const publicErrors = publicResults.flatMap(result => result.status === "rejected" ? [result.reason] : []);
  if (publicErrors.length) throw new AggregateError(publicErrors, "Public WorkBuddy installation failed");
} finally {
  if (app.exitCode === null) {
    const closed = once(app, "exit");
    app.kill();
    await closed;
  }
  server.close();
  server.closeAllConnections();
}
