import assert from "node:assert/strict";
import { delimiter, join } from "node:path";
import test from "node:test";
import {
  buildCrossCheckTauriConfig,
  hasNativeChanges,
  HEADLESS_REGRESSION_FILES,
  resolveLlvmRcBinDir,
  runNativePreflight,
  WINDOWS_TARGET,
} from "./native-preflight.mjs";

test("hasNativeChanges detects src-tauri and installer paths only", () => {
  assert.equal(hasNativeChanges(["src/App.tsx", "packages/agent/engine.ts"]), false);
  assert.equal(hasNativeChanges(["src-tauri/src/browser.rs"]), true);
  assert.equal(hasNativeChanges(["./installer/windows/src/main.rs"]), true);
  assert.equal(hasNativeChanges(["src-tauri\\Cargo.toml"]), true);
});

test("resolveLlvmRcBinDir finds PATH llvm-rc first, then Homebrew LLVM", () => {
  const pathHit = resolveLlvmRcBinDir(["/custom/bin", "/usr/bin"].join(delimiter), {
    platform: "darwin",
    existsSync: p => p === join("/custom/bin", "llvm-rc"),
  });
  assert.equal(pathHit, "/custom/bin");

  const brewHit = resolveLlvmRcBinDir("/usr/bin", {
    platform: "darwin",
    existsSync: p => p === "/opt/homebrew/opt/llvm/bin/llvm-rc",
  });
  assert.equal(brewHit, "/opt/homebrew/opt/llvm/bin");

  const missing = resolveLlvmRcBinDir("/usr/bin", {
    platform: "darwin",
    existsSync: () => false,
  });
  assert.equal(missing, null);
});

test("buildCrossCheckTauriConfig skips only missing bundle assets", () => {
  const allMissing = JSON.parse(buildCrossCheckTauriConfig({
    repoRoot: "/repo",
    target: WINDOWS_TARGET,
    existsSync: () => false,
  }));
  assert.deepEqual(allMissing, {
    build: { frontendDist: "." },
    bundle: { externalBin: [], resources: {} },
  });

  const onlyWinBinMissing = JSON.parse(buildCrossCheckTauriConfig({
    repoRoot: "/repo",
    target: WINDOWS_TARGET,
    existsSync: p => !p.endsWith(".exe"),
  }));
  assert.deepEqual(onlyWinBinMissing, { bundle: { externalBin: [] } });

  const allPresent = buildCrossCheckTauriConfig({
    repoRoot: "/repo",
    target: WINDOWS_TARGET,
    existsSync: () => true,
  });
  assert.equal(allPresent, null);
});

test("runNativePreflight runs boundaries, host cargo, Windows cross-check and headless regression on macOS", async () => {
  const calls = [];
  await runNativePreflight([], {
    nodeVersion: "22.21.1",
    platform: "darwin",
    repoRoot: "/repo",
    env: {
      PATH: "/usr/bin",
      npm_config_userconfig: "/tmp/leaked.npmrc",
      KEYLINE_MCP_TOKEN: "leaked",
    },
    listTargets: () => ["aarch64-apple-darwin", WINDOWS_TARGET],
    existsSync: p => p === "/opt/homebrew/opt/llvm/bin/llvm-rc"
      || p === "/repo/dist/index.html"
      || p.endsWith("/cargo-xwin"),
    async run(command, args, env) {
      calls.push({ command, args, env });
    },
  });

  assert.deepEqual(calls.map(c => [c.command, c.args[0], c.args[1]]), [
    [process.execPath, "scripts/check-layer-boundaries.mjs", undefined],
    ["cargo", "check", "--locked"],
    ["cargo", "test", "--locked"],
    ["cargo", "xwin", "check"],
    [process.execPath, "scripts/prepare-runtime.mjs", "--runner-only"],
    [process.execPath, "scripts/run-tests.mjs", HEADLESS_REGRESSION_FILES[0]],
  ]);

  const winCall = calls[3];
  assert.equal(winCall.args[3], WINDOWS_TARGET);
  assert.equal(winCall.env.RUSTFLAGS, "-D warnings");
  assert.ok(winCall.env.PATH.startsWith("/opt/homebrew/opt/llvm/bin"));
  assert.deepEqual(JSON.parse(winCall.env.TAURI_CONFIG), {
    bundle: { externalBin: [], resources: {} },
  });

  const testCall = calls[5];
  assert.equal(testCall.env.KEYLINE_DISABLE_CLI_BRIDGE, "1");
  assert.equal(testCall.env.KEYLINE_TEST_FILE_TIMEOUT_MS, "180000");
  assert.equal(testCall.env.KEYLINE_TEST_CASE_TIMEOUT_MS, "60000");

  for (const { env } of calls) {
    assert.equal(env.npm_config_userconfig, undefined);
    assert.equal(env.KEYLINE_MCP_TOKEN, undefined);
  }
});

test("runNativePreflight skips cleanly on --changed-only without native changes and fails fast on missing prereqs", async () => {
  const skippedCalls = [];
  const res = await runNativePreflight(["--changed-only", "--base=origin/main"], {
    nodeVersion: "22.21.1",
    platform: "darwin",
    readGit: args => (args[0] === "diff" ? "src/App.tsx\n" : ""),
    async run(command, args) { skippedCalls.push([command, args]); },
    log: () => {},
  });
  assert.equal(res.skipped, true);
  assert.equal(skippedCalls.length, 0);

  await assert.rejects(
    runNativePreflight(["--windows-only"], {
      nodeVersion: "26.14.0",
      platform: "darwin",
      async run() {},
    }),
    /Node\.js 22\.x/,
  );

  await assert.rejects(
    runNativePreflight(["--windows-only"], {
      nodeVersion: "22.21.1",
      platform: "darwin",
      listTargets: () => ["aarch64-apple-darwin"],
      async run() {},
    }),
    /rustup target add x86_64-pc-windows-msvc/,
  );

  await assert.rejects(
    runNativePreflight(["--windows-only"], {
      nodeVersion: "22.21.1",
      platform: "darwin",
      listTargets: () => [WINDOWS_TARGET],
      existsSync: () => false,
      async run() {},
    }),
    /brew install llvm/,
  );

  await assert.rejects(
    runNativePreflight(["--windows-only"], {
      nodeVersion: "22.21.1",
      platform: "darwin",
      listTargets: () => [WINDOWS_TARGET],
      existsSync: p => p === "/opt/homebrew/opt/llvm/bin/llvm-rc",
      async run() {},
    }),
    /cargo install cargo-xwin/,
  );

  const customSdkCalls = [];
  await runNativePreflight(["--windows-only"], {
    nodeVersion: "22.21.1",
    platform: "darwin",
    env: { PATH: "/usr/bin", CC_x86_64_pc_windows_msvc: "/opt/win-cc" },
    listTargets: () => [WINDOWS_TARGET],
    existsSync: p => p === "/opt/homebrew/opt/llvm/bin/llvm-rc",
    async run(command, args, env) { customSdkCalls.push({ command, args, env }); },
  });
  assert.equal(customSdkCalls.length, 1);
  assert.deepEqual(customSdkCalls[0].args.slice(0, 3), ["check", "--target", WINDOWS_TARGET]);
});
