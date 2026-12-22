import assert from "node:assert/strict";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import test from "node:test";
import { checkKimiAuth, isKimiCodeVersion, isLegacyKimiVersion } from "./kimi-control.ts";
import {
  clearLoginShellPathCache, discoverKnownLocalProviders, KNOWN_LOCAL_PROVIDER_IDS,
  probeLocalProvider, resolveAcpLaunchArgs, setExtraRuntimeBinDirs,
} from "./runtime-adapter.ts";
import { RUNTIME_CATALOG_BY_PRESET } from "./runtime-catalog.ts";
import { trackChildProcesses } from "./test-child-processes.mjs";
import { writeMockRuntime } from "./test-runtime-fixture.mjs";
import { createTemporaryDirectory } from "./test-temp-directory.mjs";

const kimi = RUNTIME_CATALOG_BY_PRESET.get("kimi");

test("Kimi Code preserves the provider ID and ACP invocation while installing the current CLI", () => {
  assert.equal(kimi.id, "rt:kimi");
  assert.equal(kimi.packageSpec.manager, "npm");
  assert.equal(kimi.packageSpec.packageName, "@moonshot-ai/kimi-code");
  assert.equal(kimi.command, "kimi");
  assert.deepEqual(resolveAcpLaunchArgs(kimi, {}), ["acp"]);
  assert.deepEqual(kimi.authSpec.loginArgs, ["login"]);
  assert.equal(kimi.authSpec.mode, "browser_oauth");
  assert.equal(kimi.multiSlotSpec.oauthIsolation.envVar, "KIMI_CODE_HOME");
  for (const label of ["kimi, version v0.58.1-beta.2", "kimi, version 1.52.0", "kimi 1.2.0", "kimi-cli is deprecated"]) {
    assert.equal(isLegacyKimiVersion(label), true);
    assert.equal(isKimiCodeVersion(label), false);
  }
  for (const label of ["2.10.2", "Kimi Code CLI v2.10.2", "3.0.0-beta.1"]) {
    assert.equal(isLegacyKimiVersion(label), false);
    assert.equal(isKimiCodeVersion(label), true);
  }
  assert.equal(isKimiCodeVersion(undefined), false);
  assert.equal(isKimiCodeVersion("node v26.14.0"), false);
  assert.equal(isKimiCodeVersion("v26.14.0"), false);
});

test("Kimi discovery prefers a managed installation to a retired PATH shim without editing the shim", async t => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-kimi-path-");
  const oldPath = process.env.PATH;
  onCleanup(() => {
    process.env.PATH = oldPath;
    clearLoginShellPathCache();
    setExtraRuntimeBinDirs([]);
  });
  function install(bin, version) {
    mkdirSync(bin);
    const launcher = writeMockRuntime(bin, "kimi", `#!/usr/bin/env node
if (process.argv[2] !== "--version") process.exit(3);
console.log(${JSON.stringify(version)});
`);
    if (process.platform === "win32") return launcher;
    const link = join(bin, "kimi");
    symlinkSync(launcher, link);
    return link;
  }
  const legacy = join(dir, "legacy");
  const old = install(legacy, "kimi, version 1.52.0");
  const original = readFileSync(old);
  const managed = join(dir, "managed");
  const current = install(managed, "2.10.2");
  process.env.PATH = legacy + delimiter + oldPath;
  setExtraRuntimeBinDirs([managed]);
  const excluded = new Set(KNOWN_LOCAL_PROVIDER_IDS);
  excluded.delete(kimi.id);
  const providers = await discoverKnownLocalProviders(excluded);
  assert.equal(providers.length, 1);
  assert.equal(providers[0].command, current);
  assert.equal(providers[0].detectedVersion, "2.10.2");
  assert.deepEqual(await discoverKnownLocalProviders(KNOWN_LOCAL_PROVIDER_IDS), []);
  const manual = { ...kimi, command: old, config: { manualCommand: true } };
  const probe = await probeLocalProvider(manual);
  assert.equal(probe.available, false);
  assert.equal(probe.resolvedPath, old);
  assert.match(probe.message, /Python/);
  assert.deepEqual(readFileSync(old), original);
});

const mockACP = `#!/usr/bin/env node
import { createInterface } from "node:readline";
import { appendFileSync } from "node:fs";
if (process.argv[2] !== "acp") process.exit(3);
const mode = process.env.KIMI_TEST_MODE;
const input = createInterface({ input: process.stdin });
input.on("line", (line) => {
  const {id, method, params} = JSON.parse(line);
  appendFileSync(process.env.KIMI_TEST_TRACE, line + "\\n");
  const send = reply => console.log(JSON.stringify({ jsonrpc: "2.0", id, ...reply }));
  if (method === "initialize") {
    console.log("startup notice");
    return send({ result: { authMethods: mode === "unsupported" ? [] : [{ id:"login", type:"terminal" }] } });
  }
  if (method !== "authenticate" || params.methodId !== "login") process.exit(4);
  if (mode === "closed") process.exit(0);
  if (mode === "ok") return send({ result: {} });
  send({ error: { code: mode === "signed-out" ? -32000 : -32602, message: "private diagnostic" } });
});
`;

for (const [mode, status] of [
  ["ok", "authenticated"], ["signed-out", "unauthenticated"], ["unsupported", "unknown"],
  ["closed", "unknown"], ["bad-request", "unknown"],
]) {
  test("Kimi ACP checks readiness without creating a chat or inferring login from config.toml: " + mode, async t => {
    const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-kimi-auth-");
    trackChildProcesses(t, dir, onCleanup);
    const executable = writeMockRuntime(dir, "kimi", mockACP);
    const trace = join(dir, "trace.ndjson");
    writeFileSync(join(dir, "config.toml"), "# Empty file created by Kimi\n");
    const env = { ...process.env, HOME: dir, KIMI_CODE_HOME: dir, KIMI_TEST_TRACE: trace, KIMI_TEST_MODE: mode };
    assert.equal(await checkKimiAuth(executable, env), status);
    const methods = readFileSync(trace, "utf8").trim().split("\n").map(line => JSON.parse(line).method);
    assert.deepEqual(methods, mode === "unsupported" ? ["initialize"] : ["initialize", "authenticate"]);
  });
}

test("Kimi browser login passes the selected account region and forgets temporary device codes", async t => {
  const { RuntimeLifecycleService } = await import("./runtime-lifecycle.ts");
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-kimi-login-");
  const service = new RuntimeLifecycleService({ dataDir: dir, onProviderUpsert: input => input });
  onCleanup(() => service.shutdown());
  const command = writeMockRuntime(dir, "kimi", `#!/usr/bin/env node
if (process.argv.slice(2).join(" ") !== "login --region " + process.env.TEST_REGION) process.exit(3);
console.error("Opening browser for Kimi device login: https://example.test/authorize");
console.error("If the browser did not open, paste the URL above and enter code: AAAA-BBBB");
`);
  for (const region of ["mainland-cn", "global"]) {
    const provider = { ...kimi, command, config: { env: { TEST_REGION: region } } };
    let job = service.startLogin("kimi", provider, undefined, region);
    assert.equal(job.opensBrowser, true);
    assert.equal(job.mode, "browser_oauth");
    for (let i = 0; i < 80 && job.status === "running"; i++) {
      await new Promise(resolve => setTimeout(resolve, 50));
      job = service.getLoginJob(job.jobId);
    }
    assert.equal(job.status, "succeeded", job.error);
    assert.doesNotMatch(JSON.stringify(job), /AAAA-BBBB|example\.test/);
  }
});

test("Kimi native installation is private and the old PATH launcher stays untouched", {
  skip: process.platform === "win32",
}, async t => {
  const { RuntimeLifecycleService } = await import("./runtime-lifecycle.ts");
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-kimi-native-");
  const oldPath = process.env.PATH;
  onCleanup(() => {
    process.env.PATH = oldPath;
    clearLoginShellPathCache();
    setExtraRuntimeBinDirs([]);
  });
  const old = join(dir, "kimi");
  const source = '#!/bin/sh\necho "kimi, version 1.52.0"\n';
  writeFileSync(old, source, { mode: 0o755 });
  process.env.PATH = dir + delimiter + oldPath;
  let saved;
  const service = new RuntimeLifecycleService({
    dataDir: dir,
    onProviderUpsert(provider) {
      saved = { ...provider, createdAt: 1, updatedAt: 1 };
      return saved;
    },
    fetchImpl: async url => {
      assert.equal(String(url), "https://code.kimi.com/kimi-code/install.sh");
      // The official installer may rename legacy shims when its own bin
      // directory is on PATH, even if KIMI_NO_MODIFY_PATH is true.
      return new Response(`#!/bin/bash
set -eu
case "$HOME" in "${dir}"/*) ;; *) exit 10 ;; esac
[ "$KIMI_INSTALL_DIR" = "$HOME" ]
[ "$KIMI_CODE_HOME" = "$HOME/.kimi-code" ]
[ "$KIMI_NO_MODIFY_PATH" = "1" ]
case ":$PATH:" in *":$KIMI_INSTALL_DIR/bin:"*) exit 11 ;; esac
mkdir -p "$KIMI_INSTALL_DIR/bin"
cat > "$KIMI_INSTALL_DIR/bin/kimi" <<'CLI'
#!/bin/sh
[ "$*" = "--version" ] || exit 12
echo 2.10.2
CLI
chmod +x "$KIMI_INSTALL_DIR/bin/kimi"
`);
    },
  });
  onCleanup(() => service.shutdown());
  let job = await service.startInstallOrUpgrade("kimi");
  assert.equal(job.manager, "script");
  for (let i = 0; i < 100 && job.status === "running"; i++) {
    await new Promise(resolve => setTimeout(resolve, 50));
    job = service.getInstallJob(job.jobId);
  }
  assert.equal(job.status, "succeeded", job.error);
  assert.equal(saved.detectedVersion, "2.10.2");
  assert.ok(saved.command.startsWith(dir + "/"));
  assert.equal(readFileSync(old, "utf8"), source);
  assert.equal(saved.config.manualCommand, true);
  const result = await probeLocalProvider(saved);
  assert.equal(result.available, true);
  assert.equal(result.resolvedPath, saved.command);
  assert.equal(result.version, "2.10.2");
});
