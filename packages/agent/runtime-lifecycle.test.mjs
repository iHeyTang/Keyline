import assert from "node:assert/strict";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  RuntimeLifecycleService,
  compareSemver,
  extractSemver,
  managedNpmBinDir,
  managedNpmPrefixDir,
  parseAuthStatusOutput,
  parseLoginLineSignals,
  stripAnsi,
} from "./runtime-lifecycle.ts";
import { writeMockRuntime } from "./test-runtime-fixture.mjs";
import { discoverRuntimeModels } from "./runtime-adapter.ts";
import { resolveCliPackageInstallPlan } from "./cli-package-installer.ts";

function makeTempDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("a managed npm install runs the agent's Node with its paired npm CLI", async t => {
  const managedPrefixDir = makeTempDir(t, "keyline-managed-npm-");
  const plan = await resolveCliPackageInstallPlan({
    manager: "npm",
    packageName: "@tencent-ai/codebuddy-code",
    npmMode: "isolated_prefix",
    managedPrefixDir,
  });
  assert.equal(plan.executable, process.execPath);
  assert.match(plan.args[0], /[/\\]npm[/\\]bin[/\\]npm-cli\.js$/);
  assert.deepEqual(plan.args.slice(1, 4), ["install", "--prefix", realpathSync(managedPrefixDir)]);
});

test("extractSemver and compareSemver handle real CLI version banners and prereleases", () => {
  assert.equal(extractSemver("codex-cli 0.174.0"), "0.174.0");
  assert.equal(extractSemver("2.190.0 (CodeBuddy Code)"), "2.190.0");
  assert.equal(extractSemver("kimi, version v0.58.1-beta.2"), "0.58.1-beta.2");
  assert.equal(extractSemver("\x1b[32mv2.40.2\x1b[0m"), "2.40.2");
  assert.equal(extractSemver("unknown"), undefined);

  assert.equal(compareSemver("2.190.0", "2.90.0"), 1);
  assert.equal(compareSemver("0.174.0", "0.174.0"), 0);
  assert.equal(compareSemver("1.0.0", "1.0.0-beta.1"), 1);
  assert.equal(compareSemver("1.0.0-alpha.1", "1.0.0-beta.1"), -1);
  assert.equal(stripAnsi("\x1b[36mhello\x1b[0m\r"), "hello");
});

test("parseAuthStatusOutput parses codex text, claude JSON, and unauthenticated outputs", () => {
  assert.deepEqual(
    parseAuthStatusOutput(0, "Logged in using ChatGPT\n", ""),
    { status: "authenticated", detail: "Logged in using ChatGPT" },
  );
  assert.deepEqual(
    parseAuthStatusOutput(1, '{"loggedIn":false,"authMethod":"none","apiProvider":"firstParty"}', ""),
    { status: "unauthenticated" },
  );
  assert.deepEqual(
    parseAuthStatusOutput(0, '{"loggedIn":true,"authMethod":"claudeai"}', ""),
    { status: "authenticated", detail: "claudeai" },
  );
  assert.equal(
    parseAuthStatusOutput(0, "Authentication required. Please use /login command", "").status,
    "unauthenticated",
  );
});

test("parseLoginLineSignals extracts OAuth URL, device code, and QR PNG path", () => {
  const urlSignal = parseLoginLineSignals("\x1b[34mOpen https://auth.openai.com/device?code=123.\x1b[0m");
  assert.equal(urlSignal.authUrl, "https://auth.openai.com/device?code=123");

  const codeSignal = parseLoginLineSignals("Please enter code: WXYZ-9876 to verify");
  assert.equal(codeSignal.deviceCode, "WXYZ-9876");

  const localIgnored = parseLoginLineSignals("Listening on http://127.0.0.1:1455/");
  assert.equal(localIgnored.authUrl, undefined);

  const qrSignal = parseLoginLineSignals("QR image saved to /tmp/doubao-qr.png");
  assert.equal(qrSignal.qrPath, "/tmp/doubao-qr.png");
  const windowsPath = String.raw`C:\Users\张 三\AppData\Local\Temp\二维码.png`;
  assert.equal(parseLoginLineSignals(`QR saved to "${windowsPath}"`).qrPath, windowsPath);
});

test("RuntimeLifecycleService checks npm, PyPI, and Homebrew versions with caching and force refresh", async (t) => {
  const dir = makeTempDir(t, "keyline-rt-updates-");
  const requestedUrls = [];
  let codexRemote = "0.180.0";

  const mockFetch = async (url) => {
    const href = String(url);
    requestedUrls.push(href);
    if (href.includes("registry.npmjs.org") && href.includes("codex")) {
      return new Response(JSON.stringify({ version: codexRemote }), { status: 200 });
    }
    if (href.includes("registry.npmjs.org/@moonshot-ai%2Fkimi-code/latest")) {
      return new Response(JSON.stringify({ version: "2.10.2" }), { status: 200 });
    }
    if (href.includes("pypi.org/pypi/aider-chat")) {
      return new Response(JSON.stringify({ info: { version: "1.2.0" } }), { status: 200 });
    }
    if (href.includes("formulae.brew.sh/api/formula/block-goose-cli")) {
      return new Response(JSON.stringify({ versions: { stable: "0.9.5" } }), { status: 200 });
    }
    return new Response("{}", { status: 404 });
  };

  const svc = new RuntimeLifecycleService({
    dataDir: dir,
    fetchImpl: mockFetch,
    onProviderUpsert: (input) => ({
      ...input,
      id: input.id ?? "rt:test",
      config: input.config ?? {},
      available: Boolean(input.available),
      createdAt: 1,
      updatedAt: 1,
    }),
  });
  t.after(() => svc.shutdown());

  const providers = [
    { id: "rt:codex", name: "Codex CLI", kind: "cli_process", preset: "codex", command: "/bin/codex", config: {}, available: true, detectedVersion: "codex-cli 0.174.0", createdAt: 1, updatedAt: 1 },
    { id: "rt:kimi", name: "Kimi Code CLI", kind: "acp_local", preset: "kimi", command: "/bin/kimi", config: {}, available: true, detectedVersion: "2.10.2", createdAt: 1, updatedAt: 1 },
    { id: "rt:aider", name: "Aider CLI", kind: "cli_process", preset: "aider", command: "/bin/aider", config: {}, available: true, detectedVersion: "aider 1.2.0", createdAt: 1, updatedAt: 1 },
    { id: "rt:goose", name: "Goose Agent", kind: "acp_local", preset: "goose", command: "/bin/goose", config: {}, available: true, detectedVersion: "0.9.0", createdAt: 1, updatedAt: 1 },
    { id: "rt:dsh", name: "DeepSeek Harness", kind: "cli_process", preset: "dsh", command: "/bin/dsh", config: {}, available: true, detectedVersion: "1.0.0", createdAt: 1, updatedAt: 1 },
  ];

  const first = await svc.checkUpdates(providers);
  const byId = new Map(first.map((r) => [r.providerId, r]));
  assert.equal(byId.get("rt:codex")?.updateAvailable, true);
  assert.equal(byId.get("rt:codex")?.latestVersion, "0.180.0");
  assert.equal(byId.get("rt:kimi")?.latestVersion, "2.10.2");
  assert.equal(byId.get("rt:kimi")?.updateAvailable, false);
  assert.equal(byId.get("rt:aider")?.latestVersion, "1.2.0");
  const useBrew = process.platform !== "win32";
  assert.equal(byId.get("rt:goose")?.updateAvailable, useBrew);
  assert.equal(byId.get("rt:goose")?.canAutoUpgrade, useBrew);
  assert.equal(byId.get("rt:dsh")?.canAutoUpgrade, false);
  assert.equal(requestedUrls.length, useBrew ? 4 : 3);

  // Cached second call makes zero extra HTTP requests
  await svc.checkUpdates(providers);
  assert.equal(requestedUrls.length, useBrew ? 4 : 3);

  // force: true refreshes remote version
  codexRemote = "0.181.0";
  const forced = await svc.checkUpdates(providers, { force: true, providerId: "rt:codex" });
  assert.equal(forced.length, 1);
  assert.equal(forced[0].latestVersion, "0.181.0");
  assert.equal(requestedUrls.length, useBrew ? 5 : 4);
});

test("managed npm update checks follow a scoped registry change and never use the external lookup", async t => {
  const dir = makeTempDir(t, "keyline-managed-updates-");
  const requested = [];
  const name = "@tencent-ai/codebuddy-code";
  const registry = createServer((req, res) => {
    const path = decodeURIComponent(req.url);
    requested.push(path);
    const version = path.startsWith("/first/") ? "2.10.1" : "2.10.2";
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ name, "dist-tags": { latest: version }, versions: { [version]: { name, version } } }));
  });
  registry.listen(0, "127.0.0.1");
  await once(registry, "listening");
  t.after(() => { registry.close(); registry.closeAllConnections(); });

  const prefix = managedNpmPrefixDir(dir);
  mkdirSync(prefix, { recursive: true });
  writeFileSync(join(prefix, "package.json"), '{"private":true}');
  const setSource = path => writeFileSync(join(prefix, ".npmrc"),
    `@tencent-ai:registry=http://127.0.0.1:${registry.address().port}/${path}/\ncache=${join(dir, "cache")}\n`);
  setSource("first");
  const svc = new RuntimeLifecycleService({
    dataDir: dir,
    fetchImpl: () => assert.fail("managed providers should use the bundled npm client"),
    onProviderUpsert: () => assert.fail("version checks should never mutate the provider"),
  });
  t.after(() => svc.shutdown());
  const provider = { id: "rt:codebuddy", name: "WorkBuddy CLI", kind: "cli_process", preset: "codebuddy",
    command: join(managedNpmBinDir(dir), process.platform === "win32" ? "codebuddy.cmd" : "codebuddy"),
    config: {}, available: true, detectedVersion: "2.10.0", createdAt: 1, updatedAt: 1 };

  assert.equal((await svc.checkUpdates([provider]))[0].latestVersion, "2.10.1");
  assert.equal((await svc.checkUpdates([provider]))[0].latestVersion, "2.10.1");
  assert.deepEqual(requested, [`/first/${name}`]);
  setSource("second");
  const [updated] = await svc.checkUpdates([provider]);
  assert.equal(updated.latestVersion, "2.10.2");
  assert.equal(updated.updateAvailable, true);
  assert.deepEqual(requested, [`/first/${name}`, `/second/${name}`]);
  assert.doesNotMatch(JSON.stringify(updated), /127\.0\.0\.1|registry/);
});

test("a managed npm engine install checks public registries and reports the original source when all are unreachable", async t => {
  const dir = makeTempDir(t, "keyline-npm-registry-fallback-");
  const attempts = [];
  const proxy = createServer();
  proxy.on("connect", (req, socket) => {
    attempts.push(req.url);
    socket.destroy();
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  t.after(() => { proxy.close(); proxy.closeAllConnections(); });

  const prefix = managedNpmPrefixDir(dir);
  mkdirSync(prefix, { recursive: true });
  const userConfig = join(dir, "user.npmrc");
  const globalConfig = join(dir, "global.npmrc");
  writeFileSync(userConfig, "");
  writeFileSync(globalConfig, "");
  const npmrc = [
    "registry=https://registry.npmjs.org/",
    `userconfig=${userConfig.replaceAll("\\", "/")}`,
    `globalconfig=${globalConfig.replaceAll("\\", "/")}`,
    `https-proxy=http://127.0.0.1:${proxy.address().port}/`,
    "noproxy=unused.invalid",
    "fetch-retries=0",
    `cache=${join(dir, "cache").replaceAll("\\", "/")}`,
    "",
  ].join("\n");
  const npmrcPath = join(prefix, ".npmrc");
  writeFileSync(npmrcPath, npmrc);
  const svc = new RuntimeLifecycleService({ dataDir: dir, onProviderUpsert: () => assert.fail("the proxy never installs a package") });
  t.after(() => svc.shutdown());
  const waitForFailure = async started => {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const job = svc.getInstallJob(started.jobId);
      if (job.status !== "running") {
        assert.equal(job.status, "failed");
        return job;
      }
      await delay(50);
    }
    assert.fail("expected the job to fail through the local proxy");
  };

  const started = await svc.startInstallOrUpgrade("codebuddy");
  const failed = await waitForFailure(started);
  assert.deepEqual(failed.npmFailure, {
    kind: "network",
    registryHost: "registry.npmjs.org",
  }, failed.logs.join("\n"));
  assert.deepEqual(svc.listInstallJobs().map(job => job.jobId), [started.jobId]);
  assert.deepEqual(new Set(attempts.slice(0, 3)), new Set([
    "registry.npmjs.org:443",
    "registry.npmmirror.com:443",
    "mirrors.huaweicloud.com:443",
  ]));
  const installAttempts = attempts.slice(3);
  assert.deepEqual(installAttempts, ["registry.npmjs.org:443"]);
  assert.equal(readFileSync(npmrcPath, "utf8"), npmrc);
});

test("RuntimeLifecycleService runs terminal-free login job, captures URL/deviceCode/QR PNG, and updates auth status", async (t) => {
  const dir = makeTempDir(t, "keyline-rt-login-");
  const qrPath = join(dir, "mock-qr.png");
  // Minimal valid 1x1 PNG header + bytes
  const minimalPng = Buffer.from(
    "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
    "hex",
  );
  writeFileSync(qrPath, minimalPng);

  const fakeCli = join(dir, "fake-doubao.mjs");
  writeFileSync(fakeCli, `#!/usr/bin/env node
if (process.argv[2] === "auth" && process.argv[3] === "status") {
  console.log('{"loggedIn":false}');
  process.exit(1);
}
console.log("Open https://auth.example.com/verify");
console.log("Enter code: ABCD-5678");
console.log("QR saved to " + ${JSON.stringify(qrPath)});
`);
  chmodSync(fakeCli, 0o755);

  const svc = new RuntimeLifecycleService({
    dataDir: dir,
    onProviderUpsert: (input) => ({
      ...input,
      id: input.id ?? "rt:doubao",
      config: input.config ?? {},
      available: Boolean(input.available),
      createdAt: 1,
      updatedAt: 1,
    }),
  });
  t.after(() => svc.shutdown());

  const provider = {
    id: "rt:doubao",
    name: "Doubao CLI",
    kind: "cli_process",
    preset: "doubao",
    command: fakeCli,
    config: {},
    available: true,
    detectedVersion: "2.40.2",
    createdAt: 1,
    updatedAt: 1,
  };

  const preStatus = await svc.checkAuthStatus(provider, true);
  assert.equal(preStatus.status, "unauthenticated");

  const started = svc.startLogin("doubao", provider);
  assert.equal(started.status, "running");

  let latest = started;
  for (let i = 0; i < 40 && latest.status === "running"; i += 1) {
    await new Promise((r) => setTimeout(r, 50));
    latest = svc.getLoginJob(started.jobId) ?? latest;
  }

  assert.equal(latest.status, "succeeded");
  assert.equal(latest.authUrl, "https://auth.example.com/verify");
  assert.equal(latest.deviceCode, "ABCD-5678");
  assert.ok(latest.qrDataUrl?.startsWith("data:image/png;base64,"));

  // Cached auth status immediately reflects authenticated after login succeeds
  const postStatus = await svc.checkAuthStatus(provider, false);
  assert.equal(postStatus.status, "authenticated");
});

test("OpenCode 2 can list included models before any provider is connected", async t => {
  const dir = makeTempDir(t, "keyline-opencode-");
  const command = writeMockRuntime(dir, "opencode", `#!/usr/bin/env node
const args = process.argv.slice(2).join(" ");
if (args === "--standalone auth list --format json") console.log(process.env.TEST_ACCOUNTS);
else if (args === "--standalone models") console.log("opencode/example");
else process.exit(1);
`);
  const service = new RuntimeLifecycleService({ dataDir: dir, onProviderUpsert: input => input });
  t.after(() => service.shutdown());
  const provider = {
    id: "rt:opencode", preset: "opencode", name: "OpenCode", kind: "acp_local", command,
    available: true, detectedVersion: "2.6.7", config: { env: { TEST_ACCOUNTS: "[]" } },
  };
  assert.equal((await service.checkAuthStatus(provider, true)).status, "unknown");
  assert.equal((await discoverRuntimeModels(provider)).models[0]?.id, "opencode/example");
  provider.config.env.TEST_ACCOUNTS = '[{"id":"example"}]';
  assert.equal((await service.checkAuthStatus(provider, true)).status, "authenticated");
});

test("RuntimeLifecycleService confines the Grok installer and its aliases to the managed home", async (t) => {
  const dir = makeTempDir(t, "keyline-rt-script-");
  const home = join(dir, "runtimes", "grok");
  const targetBin = join(home, ".local", "bin", "grok");
  const upserted = [];

  const mockFetch = async (url) => {
    assert.equal(String(url), "https://x.ai/cli/unified/install.sh");
    const script = `#!/usr/bin/env bash
set -euo pipefail
[ "$HOME" = "${home}" ]
[ "$GROK_HOME" = "$HOME/.grok" ]
mkdir -p "$HOME/.local/bin"
cat <<'EOF' > "${targetBin}"
#!/bin/sh
echo "grok 2.0.25 (d45bc0d81417, public 1.0.116) [unified]"
EOF
chmod +x "${targetBin}"
ln -s grok "$HOME/.local/bin/cursor-agent"
echo "Grok 2.0.25 installed."
`;
    return new Response(script, { status: 200 });
  };

  const svc = new RuntimeLifecycleService({
    dataDir: dir,
    fetchImpl: mockFetch,
    onProviderUpsert: (input) => {
      upserted.push(input);
      return {
        ...input,
        id: input.id ?? "rt:grok",
        config: input.config ?? {},
        available: Boolean(input.available),
        createdAt: 1,
        updatedAt: 1,
      };
    },
  });
  t.after(() => svc.shutdown());

  if (process.platform === "win32") {
    await assert.rejects(svc.startInstallOrUpgrade("grok"), /Windows/);
    assert.equal(svc.listInstallJobs().length, 0);
    return;
  }
  const started = await svc.startInstallOrUpgrade("grok");
  assert.equal(started.manager, "script");
  assert.equal(started.installScope, "managed");
  assert.equal(started.status, "running");

  const activeJobs = svc.listInstallJobs({ activeOnly: true });
  assert.equal(activeJobs.length, 1);
  assert.equal(activeJobs[0].jobId, started.jobId);

  let latest = started;
  const deadline = Date.now() + 10_000;
  while (latest.status === "running" && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50));
    latest = svc.getInstallJob(started.jobId) ?? latest;
  }

  assert.equal(latest.status, "succeeded", latest.error);
  assert.equal(svc.listInstallJobs({ activeOnly: true }).length, 0);
  const allJobs = svc.listInstallJobs();
  assert.equal(allJobs.length, 1);
  assert.equal(allJobs[0].status, "succeeded");
  assert.equal(existsSync(targetBin), true);
  assert.equal(existsSync(join(home, ".local", "bin", "cursor-agent")), true);
  assert.equal(latest.installedPath, targetBin);
  assert.equal(extractSemver(latest.detectedVersion), "2.0.25");
  assert.equal(upserted.length, 1);
  assert.equal(upserted[0].preset, "grok");
  assert.equal(upserted[0].command, targetBin);
  assert.equal(upserted[0].kind, "acp_local");
  assert.equal(upserted[0].config.manualCommand, true);
  assert.ok(latest.logs.some((line) => line.includes("Grok 2.0.25 installed.")));
});

test("A missing managed Grok executable cannot pass verification using a different install", {
  skip: process.platform === "win32",
}, async (t) => {
  const dir = makeTempDir(t, "keyline-grok-missing-");
  const other = managedNpmBinDir(dir);
  mkdirSync(other, { recursive: true });
  writeFileSync(join(other, "grok"), "#!/bin/sh\necho 'grok 1.0.0'\n", { mode: 0o755 });
  const saved = [];
  const svc = new RuntimeLifecycleService({
    dataDir: dir,
    fetchImpl: async () => new Response("#!/bin/bash\nexit 0\n"),
    onProviderUpsert: (input) => saved.push(input),
  });
  t.after(() => svc.shutdown());
  let job = await svc.startInstallOrUpgrade("grok");
  const deadline = Date.now() + 10_000;
  while (job.status === "running" && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    job = svc.getInstallJob(job.jobId);
  }
  assert.equal(job.status, "failed");
  assert.equal(job.installedPath, undefined);
  assert.equal(saved.length, 0);
});

test("Grok browser login uses OAuth and checks whoami JSON without exposing account details", async (t) => {
  const dir = makeTempDir(t, "keyline-grok-login-");
  const marker = join(dir, "signed-in");
  const command = writeMockRuntime(dir, "grok", `#!/usr/bin/env node
import { existsSync, writeFileSync } from "node:fs";
const marker = ${JSON.stringify(marker)};
const args = process.argv.slice(2).join(" ");
if (args === "--no-auto-update whoami --format json") {
  if (process.env.MALFORMED === "1") {
    console.log(JSON.stringify({ isAuthenticated: "false", email: "private@example.test" }));
  } else {
    const signedIn = existsSync(marker);
    console.log(JSON.stringify({
      status: signedIn ? "authenticated" : "unauthenticated",
      isAuthenticated: signedIn, hasAccessToken: signedIn, hasRefreshToken: signedIn,
      message: signedIn ? "private@example.test" : "Not logged in", email: "private@example.test"
    }, null, 2));
  }
} else if (args === "--no-auto-update login --oauth") {
  writeFileSync(marker, "ok");
} else process.exit(1);
`);
  const svc = new RuntimeLifecycleService({ dataDir: dir, onProviderUpsert: (input) => input });
  t.after(() => svc.shutdown());
  const provider = {
    id: "rt:grok", preset: "grok", name: "Grok Build", kind: "acp_local",
    available: true, command, config: {}, createdAt: 1, updatedAt: 1,
  };
  const pre = await svc.checkAuthStatus(provider, true);
  assert.equal(pre.status, "unauthenticated");
  assert.equal(pre.detail, undefined);
  let job = svc.startLogin("grok", provider);
  assert.equal(job.mode, "browser_oauth");
  assert.equal(job.opensBrowser, true);
  for (let i = 0; i < 60 && job.status === "running"; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    job = svc.getLoginJob(job.jobId);
  }
  assert.equal(job.status, "succeeded", job.error);
  const post = await svc.checkAuthStatus(provider, true);
  assert.equal(post.status, "authenticated");
  assert.equal(post.detail, undefined);
  const malformed = await svc.checkAuthStatus({ ...provider, config: { env: { MALFORMED: "1" } } }, true);
  assert.equal(malformed.status, "unknown");
  assert.doesNotMatch(JSON.stringify([pre, job, post, malformed]), /private@example\.test|hasAccessToken/);
});

test("RuntimeLifecycleService deduplicates concurrent checkAuthStatus probes and shields cache from stale invalidated probes", async (t) => {
  const dir = makeTempDir(t, "keyline-auth-dedupe-");
  const traceFile = join(dir, "invocations.log");
  const stateFile = join(dir, "auth-state.txt");
  writeFileSync(stateFile, "logged-in");
  const command = writeMockRuntime(dir, "grok", `#!/usr/bin/env node
import { appendFileSync, readFileSync } from "node:fs";
const trace = ${JSON.stringify(traceFile)};
const stateFile = ${JSON.stringify(stateFile)};
const state = readFileSync(stateFile, "utf8").trim();
appendFileSync(trace, state + "\\n");
const delayMs = state === "slow-unauth" ? 220 : 60;
setTimeout(() => {
  console.log(JSON.stringify({ isAuthenticated: state === "logged-in" }));
}, delayMs);
`);
  const svc = new RuntimeLifecycleService({ dataDir: dir, onProviderUpsert: (input) => input });
  t.after(() => svc.shutdown());
  const provider = {
    id: "rt:grok", preset: "grok", name: "Grok Build", kind: "acp_local",
    available: true, command, config: {}, createdAt: 1, updatedAt: 1,
  };

  // Concurrent calls (e.g. Dynamic Island quota + auth polling at the same tick) coalesce into a single CLI spawn
  const [a, b, c] = await Promise.all([
    svc.checkAuthStatus(provider, true),
    svc.checkAuthStatus(provider, false),
    svc.checkAuthStatus(provider, true),
  ]);
  assert.equal(a.status, "authenticated");
  assert.equal(b.status, "authenticated");
  assert.equal(c.status, "authenticated");
  const firstRuns = readFileSync(traceFile, "utf8").trim().split("\n");
  assert.equal(firstRuns.length, 1, "concurrent checkAuthStatus calls must share one in-flight probe");

  // If invalidateAuthCache happens while a slow probe is in flight, a fresh probe runs and the stale one cannot overwrite cache
  writeFileSync(stateFile, "slow-unauth");
  const slowProbe = svc.checkAuthStatus(provider, true);
  // Wait deterministically until the slow probe process has actually read "slow-unauth"
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const lines = readFileSync(traceFile, "utf8").trim().split("\n");
    if (lines.includes("slow-unauth")) break;
    await delay(10);
  }
  assert.ok(readFileSync(traceFile, "utf8").includes("slow-unauth"), "slow probe must read slow-unauth before invalidation");
  writeFileSync(stateFile, "logged-in");
  svc.invalidateAuthCache(provider.id);
  const fresh = await svc.checkAuthStatus(provider, false);
  assert.equal(fresh.status, "authenticated");
  const stale = await slowProbe;
  assert.equal(stale.status, "unauthenticated");
  assert.equal((await svc.checkAuthStatus(provider, false)).status, "authenticated");
});
