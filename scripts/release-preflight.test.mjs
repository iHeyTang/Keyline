import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { releaseTag } from "./release-preflight.mjs";

const read = name => readFileSync(new URL("../" + name, import.meta.url), "utf8");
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
  assert.deepEqual(ci.jobs.verify.strategy.matrix.os, ["macos-latest", "windows-latest"]);
  const detection = ci.jobs.verify.steps.find(step => step.id === "release");
  assert.equal(detection.if, "github.event_name == 'push' && github.ref == 'refs/heads/main' && runner.os == 'Windows'");
  assert.match(ci.concurrency.group, /github.sha/);
  for (const job of [ci.jobs.verify, release.jobs["windows-only"]]) {
    const { steps } = job;
    const commands = steps.map(step => step.run).join("\n");
    assert.equal(commands.match(/npm run build\b/g)?.length, 1);
    assert.equal(commands.match(/npm run prepare:runtime/g)?.length, 1);
    assert.doesNotMatch(commands, /test:core/);
    const positions = [/--seal/, /run-tests.mjs all/, /cargo check --locked --all-targets/, /installer:windows -- --check/,
      /--config src-tauri\/tauri.release-prebuilt.conf.json/, /verify-windows-installer.ps1/, /upload-artifact/]
      .map(re => steps.findIndex(step => re.test(step.run || step.uses)));
    assert.match(commands, /cargo check[\s\S]+cargo test[\s\S]+installer:windows -- --check/);
    assert(positions.every((v, i) => v >= 0 && (!i || v >= positions[i - 1])));
    if (job === ci.jobs.verify) {
      for (const i of [positions[0], ...positions.slice(-3)]) assert.equal(steps[i].if, "steps.release.outputs.tag != ''");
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
  for (const dir of ["dist", "src-tauri/runtime-dist", "src-tauri/binaries"]) mkdirSync(join(cwd, dir), {recursive:true});
  for (const file of ["dist/index.html", "dist/remote.html", "src-tauri/runtime-dist/agent-runner.mjs",
    "src-tauri/runtime-dist/mcp-stdio-bridge.mjs", "src-tauri/runtime-dist/runtime-broker.mjs",
    "src-tauri/binaries/keyline-node-" + target]) writeFileSync(join(cwd, file), "fixture");
  const check = () => launch(process.execPath, script, "--check");
  assert.throws(check);
  launch(process.execPath, script, "--seal", target);
  check();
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
