import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { assertNode22Baseline, releaseTag, sanitizeHostEnv } from "./release-preflight.mjs";

const read = name => readFileSync(new URL("../" + name, import.meta.url), "utf8");

test("release preflight enforces Node 22 baseline (>= 22.19.0) and strips host env vars", () => {
  assert.equal(assertNode22Baseline("22.19.0"), "22.19.0");
  assert.equal(assertNode22Baseline("v22.21.1"), "22.21.1");
  assert.equal(assertNode22Baseline("22.23.5"), "22.23.5");
  for (const bad of ["20.20.2", "22.0.0", "22.18.9", "23.0.0", "24.1.0", "26.14.0", "", "invalid"]) {
    assert.throws(() => assertNode22Baseline(bad), /Node\.js 22\.x/);
  }
  const cleaned = sanitizeHostEnv({
    PATH: "/usr/bin",
    npm_config_userconfig: "/tmp/.npmrc",
    NPM_CONFIG_REGISTRY: "https://registry.example",
    KEYLINE_MCP_TOKEN: "secret",
    KEYLINE_TASK_ID: "task-1",
    KEYLINE_DISABLE_CLI_BRIDGE: "1",
    KEYLINE_TEST_CASE_TIMEOUT_MS: "60000",
  }, { allowKeyline: ["KEYLINE_DISABLE_CLI_BRIDGE", "KEYLINE_TEST_CASE_TIMEOUT_MS"] });
  assert.deepEqual(cleaned, {
    PATH: "/usr/bin",
    KEYLINE_DISABLE_CLI_BRIDGE: "1",
    KEYLINE_TEST_CASE_TIMEOUT_MS: "60000",
  });
});
test("only increasing stable versions qualify for packaging", () => {
  assert.equal(releaseTag("0.4.2", "0.4.2"), "");
  assert.equal(releaseTag("0.4.9", "0.4.10"), "v0.4.10");
  assert.equal(releaseTag("0.9.1", "1.0.0"), "v1.0.0");
  for (const v of ["0.4.2", "0.4.10-beta", "0.4.10\ntag=x", "0.04.20"])
    assert.throws(() => releaseTag("0.4.9", v));
});

test("Windows main CI and recovery dispatch gate one installer on the same build, tests and smoke", () => {
  const ci = parse(read(".github/workflows/ci.yml"));
  const release = parse(read(".github/workflows/release.yml"));
  const { plan, windows } = ci.jobs;
  const detection = plan.steps.find(step => step.id === "release");
  assert.equal(plan.if, "github.event_name == 'push' && github.ref == 'refs/heads/main'");
  assert.equal(detection.run, "node scripts/release-preflight.mjs --detect");
  assert.equal(plan.steps[0].with["fetch-depth"], 2);
  assert.equal(plan.outputs.tag, "${{ steps.release.outputs.tag }}");
  assert.match(
    windows.strategy.matrix.lane,
    /needs\.plan\.outputs\.tag && '\["native","build","installer","1\/3","2\/3","3\/3","release"\]' \|\|/,
  );
  assert.match(ci.concurrency.group, /github.sha/);
  assert.equal(ci.jobs["verify-windows"].needs, "windows");
  assert.equal(ci.jobs["verify-windows"].steps[0].run, 'test "${{ needs.windows.result }}" = success');
  for (const job of [windows, release.jobs["windows-only"]]) {
    const steps = job.steps.filter(step => !step.if?.includes("runner.os == 'macOS'"));
    const commands = steps.map(step => step.run).join("\n");
    assert.equal(commands.match(/npm run prepare:runtime/g)?.length, 1);
    assert.doesNotMatch(commands, /test:core/);
    const buildRe = job === windows ? /npm exec --no -- vite build/ : /npm run build\b/;
    assert.equal(commands.match(buildRe)?.length, 1);
    const positions = [buildRe, /--seal/, /run-tests.mjs all/, /cargo check --locked --all-targets/, /installer:windows -- --check/,
      /--config src-tauri\/tauri.release-prebuilt.conf.json/, /verify-windows-installer.ps1/, /upload-artifact/]
      .map(re => steps.findIndex(step => re.test(step.run || step.uses)));
    assert.match(commands, /cargo check[\s\S]+cargo test[\s\S]+installer:windows -- --check/);
    assert(positions.every((v, i) => v >= 0 && (!i || v >= positions[i - 1])));
    if (job === windows) {
      for (const i of [positions[0], positions[1], ...positions.slice(-3)]) {
        assert.equal(steps[i].if, "matrix.lane == 'release'");
      }
      assert.equal(steps[positions[2]].if, "contains(matrix.lane, '/')");
      assert.match(steps[positions[2]].run, /--test-shard=\$\{\{ matrix\.lane \}\}/);
      assert.equal(steps[positions[3]].if, "matrix.lane == 'native'");
      assert.equal(steps[positions[4]].if, "runner.os == 'Windows' && matrix.lane == 'installer'");
      assert.equal(steps[positions.at(-2)].env.TAG, "${{ needs.plan.outputs.tag }}");
      assert.equal(steps[positions.at(-1)].with.name, "Keyline-${{ needs.plan.outputs.tag }}-windows-x64");
    }
  }
  const config = JSON.parse(read("src-tauri/tauri.release-prebuilt.conf.json"));
  assert.equal(config.build.beforeBuildCommand, "node scripts/release-preflight.mjs --check");
  assert.match(JSON.parse(read("src-tauri/tauri.conf.json")).build.beforeBuildCommand, /npm run build/);
});

test("prebuilt hook rejects another target, missing inputs, revision drift or modified output", t => {
  const cwd = mkdtempSync(join(tmpdir(), "keyline-seal-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const script = fileURLToPath(new URL("./release-preflight.mjs", import.meta.url));
  const target = "aarch64-apple-darwin";
  const env = { ...process.env, TAURI_ENV_TARGET_TRIPLE: target, KEYLINE_HOSTS_DEV: "" };
  const launch = (cmd, ...args) => execFileSync(cmd, args, { cwd, stdio: "pipe", env });
  const git = (...args) => launch("git", "-c", "user.email=release@example.com", "-c", "user.name=Release",
    "-c", "commit.gpgsign=false", "-c", "core.hooksPath=none", ...args);
  git("init");
  writeFileSync(join(cwd, ".gitignore"), "src-tauri/binaries/\ndist/\nsrc-tauri/runtime-dist/\n");
  git("add", ".gitignore");
  git("commit", "-m", "fixture");
  const npm = "src-tauri/runtime-dist/npm";
  const npmCli = join(cwd, npm, "bin/npm-cli.js");
  const npmConfig = join(cwd, npm, ".npmrc");
  for (const dir of ["dist", `${npm}/bin`, "src-tauri/binaries"]) mkdirSync(join(cwd, dir), {recursive:true});
  for (const file of ["dist/index.html", "dist/remote.html", "src-tauri/runtime-dist/agent-runner.mjs",
    "src-tauri/runtime-dist/mcp-stdio-bridge.mjs", "src-tauri/runtime-dist/runtime-broker.mjs",
    `${npm}/bin/npm-cli.js`, `${npm}/package.json`, `${npm}/.keyline-node-release`,
    "src-tauri/binaries/keyline-node-" + target]) writeFileSync(join(cwd, file), "fixture");
  writeFileSync(npmConfig, "");
  const check = () => launch(process.execPath, script, "--check");
  assert.throws(check);
  launch(process.execPath, script, "--seal", target);
  check();
  writeFileSync(npmConfig, "modified");
  assert.throws(check);
  writeFileSync(npmConfig, "");
  rmSync(npmCli);
  assert.throws(() => launch(process.execPath, script, "--seal", target), /npm-cli\.js/);
  writeFileSync(npmCli, "fixture");
  env.TAURI_ENV_TARGET_TRIPLE = "x86_64-apple-darwin";
  assert.throws(check);
  env.TAURI_ENV_TARGET_TRIPLE = target;
  writeFileSync(join(cwd, "untested.ts"), "new input");
  assert.throws(check);
  rmSync(join(cwd, "untested.ts"));
  writeFileSync(join(cwd, "dist/index.html"), "replaced");
  assert.throws(check);
  writeFileSync(join(cwd, "dist/index.html"), "fixture");
  git("commit", "--allow-empty", "-m", "new revision");
  assert.throws(check);
});
