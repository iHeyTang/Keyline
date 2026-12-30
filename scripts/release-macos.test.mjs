import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { verifyReleaseRuntimes } from "./dev-macos.mjs";
import { releaseMacOS } from "./release-macos.mjs";

const commit = "f".repeat(40);
const targets = ["aarch64-apple-darwin", "x86_64-apple-darwin"];
const release = ["--commit=" + commit];
const zip = target => `Keyline-Setup-${target}.zip`;
const receipt = "keyline-macos-verification.json";

function harness(t) {
  const assets = mkdtempSync(join(tmpdir(), "keyline-mac-test-"));
  t.after(() => rmSync(assets, { recursive: true, force: true }));
  const calls = [];
  const state = {
    head: commit, branch: "main", status: "", assets, receipt: join(assets, receipt),
    defaultOtaPublicKeyFile: null,
    nodeVersion: "22.21.1",
    env: {
      CARGO_TARGET_DIR: resolve("target path"),
      APPLE_SIGNING_IDENTITY: "test identity", APPLE_TEAM_ID: "HXTY9H2826", APPLE_NOTARY_PROFILE: "test profile",
      APPLE_ID: "test id", APPLE_PASSWORD: "test password", KEYLINE_SIGNING_KEYCHAIN: "test keychain",
      TAURI_SIGNING_PRIVATE_KEY: "unused", KEYLINE_HOSTS_DEV: "1",
      KEYLINE_MCP_TOKEN: "host-secret", KEYLINE_TASK_ID: "task-123",
      npm_config_userconfig: "/tmp/host-npmrc", NPM_CONFIG_REGISTRY: "https://example.invalid",
    },
    readGit: (args, env) => {
      assert.ok(!env.APPLE_PASSWORD);
      if (args[0] === "rev-parse" && args[1] === "--abbrev-ref") return state.branch;
      if (args[0] === "rev-parse") return state.head;
      return state.status;
    },
    async run(command, args, env) {
      const call = { command, args, env };
      calls.push(call);
      await state.onRun?.(call);
      if (args[0] === "scripts/installer-macos.mjs" && args.includes("--sign-and-package")) {
        const target = args[1].slice("--target=".length);
        writeFileSync(join(assets, zip(target)), target);
      }
    },
    calls,
  };
  return state;
}

test("both macOS builds share one sealed frontend, runtime and full test run before signing", async t => {
  const h = harness(t);
  h.onRun = () => assert.ok(!existsSync(h.receipt));
  await releaseMacOS(release, h);
  const commands = h.calls.map(({ args }) => args);
  assert.deepEqual(commands.slice(0, 4), [
    ["run", "prepare:runtime", "--", "--macos-both"],
    ["run", "build"],
    ["scripts/release-preflight.mjs", "--seal", ...targets],
    ["scripts/run-tests.mjs", "all"],
  ]);
  assert.equal(h.calls[3].env.KEYLINE_DISABLE_CLI_BRIDGE, "1");
  assert.equal(h.calls[3].env.KEYLINE_TEST_FILE_TIMEOUT_MS, "180000");
  assert.equal(h.calls[3].env.KEYLINE_TEST_CASE_TIMEOUT_MS, "60000");
  assert.deepEqual(commands.slice(4, 6), targets.map(target => [
    "run", "tauri", "--", "build", "--ci", "--no-sign", "--target", target, "--bundles", "app",
    "--config", "src-tauri/tauri.release-prebuilt.conf.json", "--", "--locked",
  ]));
  assert.equal(commands.length, 11);
  for (const target of targets) {
    const app = join(h.env.CARGO_TARGET_DIR, target, "release/bundle/macos/Keyline.app");
    const copy = h.calls.find(c => c.command === "ditto" && c.args[0] === app);
    const staged = copy.args[1];
    assert.equal(basename(staged), "Keyline.app");
    assert.notEqual(staged, app);
    assert.ok(!existsSync(dirname(staged)));
    const invocation = ["scripts/installer-macos.mjs", "--target=" + target, "--app=" + staged];
    assert.deepEqual(commands.filter(args => args.includes("--target=" + target)), [
      [...invocation, "--sign-and-package"],
    ]);
  }
  assert.deepEqual(commands.at(-1), [
    "scripts/verify-macos-release.mjs", "--assets", h.assets, "--compare-runtime",
  ]);
  assert.deepEqual(readdirSync(h.assets).sort(), [...targets.map(zip), receipt].sort());
  assert.deepEqual(JSON.parse(readFileSync(h.receipt, "utf8")), {
    tag: "v" + JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version,
    commit,
    files: Object.fromEntries(targets.map(target => [zip(target), createHash("sha256").update(target).digest("hex")])),
  });
  for (const { command, args, env } of h.calls) {
    assert.ok(!env.KEYLINE_HOSTS_DEV && !env.TAURI_SIGNING_PRIVATE_KEY);
    assert.ok(!env.KEYLINE_MCP_TOKEN && !env.KEYLINE_TASK_ID);
    assert.ok(!Object.keys(env).some(k => /^npm_config_/i.test(k)));
    if (args[0] === "scripts/installer-macos.mjs") {
      assert.equal(command, process.execPath);
      assert.equal(env.APPLE_NOTARY_PROFILE, h.env.APPLE_NOTARY_PROFILE);
      assert.ok(!env.APPLE_ID && !env.APPLE_PASSWORD);
    } else {
      assert.ok(!Object.keys(env).some(k => /^(APPLE_|KEYLINE_SIGNING_)/.test(k)));
    }
  }
});

test("unsigned rehearsal never signs, notarizes or verifies stale ZIPs", async t => {
  const h = harness(t);
  h.env = {};
  h.status = "?? draft";
  writeFileSync(h.receipt, "previous");
  await releaseMacOS(["--build-only"], h);
  assert.equal(readFileSync(h.receipt, "utf8"), "previous");
  assert.equal(h.calls.length, 6);
  assert.equal(h.calls.filter(({ args }) => args.includes("--no-sign")).length, 2);
  assert.ok(!h.calls.some(({ args }) => /installer|verify-macos/.test(args[0])));
});

test("reject an unpinned, dirty or drifting release without proceeding to signing", async t => {
  const h = harness(t);
  await assert.rejects(releaseMacOS([], h), /commit/);
  await assert.rejects(releaseMacOS(["--commit=main"], h), /commit/);
  await assert.rejects(releaseMacOS(release, { ...h, env: {} }), /Developer ID/);
  h.status = " M package.json";
  await assert.rejects(releaseMacOS(release, h), /clean checkout/);
  assert.equal(h.calls.length, 0);
  h.status = "";
  h.onRun = ({ args }) => { if (args.includes("--no-sign")) h.head = "0".repeat(40); };
  await assert.rejects(releaseMacOS(release, h), /clean checkout/);
  assert.equal(h.calls.length, 5);
});

test("a failed regression blocks both builds and failed notarization cannot pass archive checks", async t => {
  const h = harness(t);
  h.onRun = ({ args }) => { if (args[0] === "scripts/run-tests.mjs") throw new Error("regression failure"); };
  await assert.rejects(releaseMacOS(release, h), /regression failure/);
  assert.equal(h.calls.length, 4);
  const signing = harness(t);
  writeFileSync(signing.receipt, "previous");
  delete signing.env.APPLE_NOTARY_PROFILE;
  signing.onRun = ({ args, env }) => {
    if (args[0] === "scripts/installer-macos.mjs") {
      assert.equal(env.APPLE_PASSWORD, signing.env.APPLE_PASSWORD);
      if (args.includes("--target=" + targets[1])) throw new Error("notarization failure");
    } else assert.ok(!env.APPLE_PASSWORD);
  };
  await assert.rejects(releaseMacOS(release, signing), /notarization failure/);
  assert.ok(!existsSync(signing.receipt));
  assert.ok(!signing.calls.some(({ args }) => args[0] === "scripts/verify-macos-release.mjs"));
  assert.equal(signing.calls.filter(({ args }) => args.includes("--target=" + targets[1])).length, 1);
});

test("failed acceptance, a replaced ZIP or a dirty checkout cannot produce a macOS receipt", async t => {
  for (const [failure, message] of [
    [() => { throw new Error("acceptance failure"); }, /acceptance failure/],
    [h => writeFileSync(join(h.assets, zip(targets[1])), "replaced"), /ZIP contents changed/],
    [h => { h.status = " M package.json"; }, /clean checkout/],
    [h => { h.head = "a".repeat(40); }, /clean checkout/],
  ]) {
    const h = harness(t);
    h.onRun = ({ args }) => {
      if (args[0] === "scripts/verify-macos-release.mjs") failure(h);
    };
    await assert.rejects(releaseMacOS(release, h), message);
    assert.deepEqual(readdirSync(h.assets).sort(), targets.map(zip).sort());
  }
});

test("release Node preflight runs separately before the Agent and allows both universal slices", () => {
  for (const [slice, arch] of [["arm64", "arm64"], ["x86_64", "x64"]]) {
    for (const slices of [[slice], ["arm64", "x86_64"]]) {
      const calls = [];
      verifyReleaseRuntimes("Keyline.app", "work", slices, {
        runNode(command, args, options) {
          assert.equal(command, join("Keyline.app", "Contents", "MacOS", "keyline-node"));
          assert.deepEqual(options.env, {});
          assert.equal(options.timeout, 30_000);
          assert.deepEqual(args.slice(0, 2), ["--permission", "-p"]);
          calls.push("node");
          return `darwin ${arch} 22.21.1\n`;
        },
        verifyAgent(bundle, work) { calls.push(bundle, work); },
      });
      assert.deepEqual(calls, ["node", "Keyline.app", "work"]);
    }
  }
});

test("wrong architecture, wrong Node version or a startup timeout blocks the Agent check", () => {
  const verifyAgent = () => assert.fail("unexpected Agent startup");
  for (const info of ["darwin arm64 22.21.1", "darwin x64 24.0.1", "linux x64 22.21.1"]) {
    assert.throws(() => verifyReleaseRuntimes("app", "work", ["x86_64"], {
      runNode: () => info, verifyAgent,
    }), /Expected macOS Node 22/);
  }
  assert.throws(() => verifyReleaseRuntimes("app", "work", ["x86_64"], {
    runNode: () => { throw new Error("timeout"); }, verifyAgent,
  }), /timeout/);
});

test("releaseMacOS validates and forwards OTA public key while stripping OTA private keys", async t => {
  const h = harness(t);
  const pubHex = "A".repeat(64);
  h.env.KEYLINE_OTA_PUBLIC_KEY_HEX = pubHex;
  h.env.KEYLINE_OTA_PRIVATE_KEY_PEM = "secret-pem";
  h.env.KEYLINE_OTA_PRIVATE_KEY_FILE = "/tmp/secret.pem";
  await releaseMacOS(["--build-only", "--require-ota-key"], h);
  for (const { env } of h.calls) {
    assert.equal(env.KEYLINE_OTA_PUBLIC_KEY_HEX, pubHex.toLowerCase());
    assert.equal(env.KEYLINE_OTA_KEY_ID, "official-v1");
    assert.equal(env.KEYLINE_OTA_PRIVATE_KEY_PEM, undefined);
    assert.equal(env.KEYLINE_OTA_PRIVATE_KEY_FILE, undefined);
  }

  const bad = harness(t);
  bad.env.KEYLINE_OTA_PUBLIC_KEY_HEX = "not-hex";
  await assert.rejects(releaseMacOS(["--build-only"], bad), /KEYLINE_OTA_PUBLIC_KEY_HEX/);
  assert.equal(bad.calls.length, 0);

  const missing = harness(t);
  await assert.rejects(releaseMacOS(["--build-only", "--require-ota-key"], missing), /Missing KEYLINE_OTA_PUBLIC_KEY_HEX/);
  assert.equal(missing.calls.length, 0);

  const nonMain = harness(t);
  nonMain.branch = "dev";
  await assert.rejects(releaseMacOS(release, nonMain), /Only the "main" branch/);
  assert.equal(nonMain.calls.length, 0);

  for (const badNode of ["20.20.2", "22.18.0", "24.0.0", "26.14.0"]) {
    const wrongNode = harness(t);
    wrongNode.nodeVersion = badNode;
    await assert.rejects(releaseMacOS(["--build-only"], wrongNode), /Node\.js 22\.x/);
    assert.equal(wrongNode.calls.length, 0);
  }
});
