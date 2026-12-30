import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

const { jobs } = parse(readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8"));
const runner = fileURLToPath(new URL("./run-tests.mjs", import.meta.url));

test("incremental CI still runs the entire build and restores only TypeScript state after npm ci", () => {
  const { scripts } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const extra = / --incremental --tsBuildInfoFile (\S+)/g;
  const files = Array.from(scripts["ci:build"].matchAll(extra), match => match[1]);
  assert.equal(scripts["ci:build"].replace(extra, ""), scripts.build);
  assert.equal(files.length, 2);
  assert.equal(new Set(files).size, 2);
  const steps = jobs.macos.steps;
  const restore = steps.find(s => s.id === "ts");
  const save = steps.find(s => s.uses === "actions/cache/save@v4");
  assert.equal(restore.if, "matrix.lane == 'build'");
  assert.equal(restore.with.path, "node_modules/.cache/keyline-ts");
  assert(files.every(path => path.startsWith(restore.with.path + "/") && path.endsWith(".tsbuildinfo")));
  assert.equal(save.with.path, restore.with.path);
  assert(restore.with.key.startsWith(restore.with["restore-keys"]));
  const install = steps.findIndex(s => s.run?.includes("npm ci "));
  assert(install >= 0 && install < steps.indexOf(restore));
  for (const build of steps.filter(s => s.run?.includes("npm run ci:build"))) {
    assert(steps.indexOf(restore) < steps.indexOf(build) && steps.indexOf(build) < steps.indexOf(save));
  }
});

test("parallel dependency setup fails on either tool and leaves Node lanes independent of Rust",
  { skip: process.platform !== "darwin" }, () => {
    const { run } = jobs.macos.steps.find(s => s.run?.includes("npm ci "));
    const shell = `rustc() { return "$RUST"; }
      npm() { return "$NPM"; }
      ${run}`;
    const check = env => execFileSync("/bin/bash", ["-eo", "pipefail", "-c", shell], {
      stdio: "pipe", env: { NEED_RUST: "true", RUST: "0", NPM: "0", ...env },
    });
    check({});
    check({ NEED_RUST: "false", RUST: "1" });
    assert.throws(() => check({ RUST: "1" }), { status: 1 });
    assert.throws(() => check({ NPM: "1" }), { status: 1 });
  });

test("each required check waits for its platform's complete matrix and fails closed", () => {
  for (const os of ["macos", "windows"]) {
    const platform = jobs[os];
    const gate = jobs["verify-" + os];
    assert.equal(gate.name, "Verify (" + os + "-latest)");
    assert.equal(gate.needs, os);
    assert.equal(gate.if, "always()");
    assert.equal(gate.steps[0].run, 'test "${{ needs.' + os + '.result }}" = success');
    assert(!gate.steps[0]["continue-on-error"]);
    assert.deepEqual(gate.permissions, { contents: "read", actions: "read" });
    assert(gate.steps.slice(1).every(s => s["continue-on-error"] && s["timeout-minutes"] === 1));
    assert.equal(platform.strategy["fail-fast"], false);
    assert.equal(platform.needs, "plan");
    if (os === "macos") {
      assert.equal(platform["runs-on"], "${{ matrix.lane == 'native' && 'macos-26-intel' || 'macos-15-intel' }}");
    } else {
      assert.equal(platform["runs-on"], "windows-latest");
    }
    assert.equal(platform.if, "${{ !cancelled() && (needs.plan.result == 'success' || needs.plan.result == 'skipped') }}");
    assert(!platform["continue-on-error"] && !platform.steps.some(s => s["continue-on-error"]));
    const step = re => {
      const selected = platform.steps.find(s => re.test(s.run));
      assert.ok(selected, String(re));
      return selected;
    };
    assert.equal(step(/npm run ci:build/).if, "runner.os == 'Windows' && matrix.lane == 'build'");
    assert.equal(step(/npm exec --no -- vite build/).if, "matrix.lane == 'release'");
    assert.equal(step(/cargo check --locked --all-targets/).if, "matrix.lane == 'native'");
    assert.equal(step(/cargo test --locked --manifest-path src-tauri/).if, "matrix.lane == 'native'");
    const setup = step(os === "macos" ? /installer:mac .*universal-apple-darwin/ : /installer:windows -- --check/);
    if (os === "macos") {
      assert.equal(setup.if, "runner.os == 'macOS' && matrix.lane == 'build'");
      assert.match(setup.run, /npm run ci:build/);
      assert.match(setup.run, /bash installer\/macos\/test-window.sh/);
    } else {
      assert.equal(setup.if, "runner.os == 'Windows' && matrix.lane == 'installer'");
      assert.match(setup.run, /cargo test --locked --manifest-path installer\/windows/);
    }
    const regression = step(/run-tests.mjs all/);
    assert.equal(regression.if, "contains(matrix.lane, '/')");
    assert.equal(regression.run, "node scripts/run-tests.mjs all --test-shard=${{ matrix.lane }}");
    assert.equal(regression.env.KEYLINE_DISABLE_CLI_BRIDGE, "1");
    assert.equal(regression.env.KEYLINE_TEST_FILE_TIMEOUT_MS, "180000");
    assert.equal(regression.env.KEYLINE_TEST_CASE_TIMEOUT_MS, "60000");
  }
});

test("parallel Mac build propagates each independent failure", { skip: process.platform !== "darwin" }, () => {
  const { run } = jobs.macos.steps.find(step => step.run?.includes("installer:mac"));
  const shell = `
    npm() { case "$2" in ci:build) return "$BUILD";; installer:mac) return "$SETUP";; *) return 1;; esac; }
    bash() { return "$WINDOW"; }
    ${run}
  `;
  const check = overrides => execFileSync("/bin/bash", ["-eo", "pipefail", "-c", shell], {
    stdio: "pipe", env: { BUILD: "0", SETUP: "0", WINDOW: "0", ...overrides },
  });
  check({});
  for (const step of ["BUILD", "SETUP", "WINDOW"]) assert.throws(() => check({ [step]: "1" }), { status: 1 });
});

test("the actual Node runner schedules every file once across each CI matrix", t => {
  const cwd = mkdtempSync(join(tmpdir(), "keyline-shards-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const dirs = ["packages/agent", "packages/agent/triggers", "src/panels", "src/plugins", "src/settings", "src/shared", "src/web", "packages/ui", "scripts"];
  for (const dir of dirs) mkdirSync(join(cwd, dir), { recursive: true });
  const fixtures = [...dirs, "packages/agent", "packages/agent", "scripts"].map((dir, i) => {
    writeFileSync(join(cwd, dir, i + ".test.mjs"), `console.log("probe-${i}");`);
    return "probe-" + i;
  }).sort();
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const run = (...flags) => execFileSync(process.execPath, [runner, "all", ...flags], { cwd, env, encoding: "utf8", stdio: "pipe" })
    .match(/probe-\d+/g) ?? [];
  assert.deepEqual(run().sort(), fixtures);
  const windowsRelease = JSON.parse(jobs.windows.strategy.matrix.lane.match(/&& '([^']+)' \|\|/)[1]);
  const windows = JSON.parse(jobs.windows.strategy.matrix.lane.match(/\|\| '([^']+)'/)[1]);
  assert.deepEqual(windowsRelease.slice(0, windows.length), windows);
  assert.deepEqual(windowsRelease.slice(windows.length), ["release"]);
  assert.equal(windows.filter(lane => lane === "installer").length, 1);
  for (const lanes of [jobs.macos.strategy.matrix.lane, windows, windowsRelease]) {
    assert.equal(lanes.filter(lane => lane === "build").length, 1);
    assert.equal(lanes.filter(lane => lane === "native").length, 1);
    const shards = lanes.filter(lane => lane.includes("/"));
    assert.ok(shards.length > 1);
    assert.deepEqual(shards.flatMap(shard => run("--test-shard=" + shard)).sort(), fixtures);
  }
  assert.throws(() => run("--test-shard=0/2"));
  assert.throws(() => run("--test-shard=3/2"));
  writeFileSync(join(cwd, "packages/agent/0.test.mjs"), 'throw new Error("failed shard");');
  assert.throws(() => run("--test-shard=1/2"), { status: 1 });
});

test("run-tests strips host npm_config_* and KEYLINE_* env and enforces per-case timeout", t => {
  const cwd = mkdtempSync(join(tmpdir(), "keyline-runner-env-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, "env-check.test.mjs"), `
import test from "node:test";
import assert from "node:assert/strict";
test("host env is stripped", () => {
  assert.equal(process.env.npm_config_userconfig, undefined);
  assert.equal(process.env.NPM_CONFIG_REGISTRY, undefined);
  assert.equal(process.env.KEYLINE_MCP_TOKEN, undefined);
  assert.equal(process.env.KEYLINE_TASK_ID, undefined);
  assert.equal(process.env.KEYLINE_DISABLE_CLI_BRIDGE, "1");
});
`);
  const env = {
    ...process.env,
    npm_config_userconfig: "/tmp/leaked.npmrc",
    NPM_CONFIG_REGISTRY: "https://leaked.example",
    KEYLINE_MCP_TOKEN: "leaked-token",
    KEYLINE_TASK_ID: "leaked-task",
    KEYLINE_DISABLE_CLI_BRIDGE: "1",
    KEYLINE_TEST_CASE_TIMEOUT_MS: "5000",
  };
  delete env.NODE_TEST_CONTEXT;
  execFileSync(process.execPath, [runner, join(cwd, "env-check.test.mjs")], {
    cwd,
    env,
    encoding: "utf8",
    stdio: "pipe",
  });

  writeFileSync(join(cwd, "hang.test.mjs"), `
import test, { it } from "node:test";
test("default import hangs", async () => { await new Promise((r) => setTimeout(r, 10000)); });
it("named import ok", () => {});
`);
  const started = Date.now();
  assert.throws(() => {
    execFileSync(process.execPath, [runner, join(cwd, "hang.test.mjs")], {
      cwd,
      env: { ...env, KEYLINE_TEST_CASE_TIMEOUT_MS: "400" },
      encoding: "utf8",
      stdio: "pipe",
    });
  }, { status: 1 });
  assert.ok(Date.now() - started < 5000, "Hanging test case should fail fast under KEYLINE_TEST_CASE_TIMEOUT_MS");
});
