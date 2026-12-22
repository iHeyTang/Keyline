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

test("each required check waits for its platform's complete matrix and fails closed", () => {
  for (const os of ["macos", "windows"]) {
    const platform = jobs[os];
    const gate = jobs["verify-" + os];
    assert.equal(gate.name, "Verify (" + os + "-latest)");
    assert.equal(gate.needs, os);
    assert.equal(gate.if, "always()");
    assert.equal(gate.steps[0].run, 'test "${{ needs.' + os + '.result }}" = success');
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
    assert.match(step(/npm run build/).if, /runner.os == 'Windows' && \(matrix.lane == 'build'/);
    assert.match(step(/cargo check --locked --all-targets/).if, /matrix.lane == 'native'/);
    assert.match(step(/cargo test --locked --manifest-path src-tauri/).if, /matrix.lane == 'native'/);
    const setup = step(os === "macos" ? /installer:mac .*universal-apple-darwin/ : /installer:windows -- --check/);
    if (os === "macos") {
      assert.equal(setup.if, "runner.os == 'macOS' && matrix.lane == 'build'");
      assert.match(setup.run, /npm run build/);
      assert.match(setup.run, /bash installer\/macos\/test-window.sh/);
    } else {
      assert.match(setup.if, /runner.os == 'Windows' && \(matrix.lane == 'installer'/);
      assert.match(setup.run, /cargo test --locked --manifest-path installer\/windows/);
    }
    const regression = step(/run-tests.mjs all/);
    assert.match(regression.if, /contains\(matrix.lane, '\/'\)/);
    assert.match(regression.run, /--test-shard=\{0\}', matrix.lane/);
    assert.equal(regression.env.KEYLINE_DISABLE_CLI_BRIDGE, "1");
    assert.equal(regression.env.KEYLINE_TEST_FILE_TIMEOUT_MS, "180000");
  }
});

test("parallel Mac build propagates each independent failure", { skip: process.platform !== "darwin" }, () => {
  const { run } = jobs.macos.steps.find(step => step.run?.includes("installer:mac"));
  const shell = `
    npm() { case "$2" in build) return "$BUILD";; installer:mac) return "$SETUP";; *) return 1;; esac; }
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
  const dirs = ["packages/agent", "src/panels", "src/plugins", "src/settings", "src/shared", "src/web", "packages/ui", "scripts"];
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
  const windows = JSON.parse(jobs.windows.strategy.matrix.lane.match(/\|\| '([^']+)'/)[1]);
  assert.equal(windows.filter(lane => lane === "installer").length, 1);
  for (const lanes of [jobs.macos.strategy.matrix.lane, windows]) {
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
