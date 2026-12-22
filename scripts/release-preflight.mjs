// Bind the Tauri fast path to the exact checkout and tested build outputs.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, lstatSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const manifest = "src-tauri/binaries/.release-inputs.json";
const platforms = ["aarch64-apple-darwin", "x86_64-apple-darwin", "x86_64-pc-windows-msvc"];
const npmDirectory = "src-tauri/runtime-dist/npm";
const npmRequired = ["bin/npm-cli.js", "package.json", ".keyline-node-release"]
  .map(file => npmDirectory + "/" + file);
const git = (...args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 }).trimEnd();

export function releaseTag(previous, next) {
  const version = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/;
  assert(version.test(next) && version.test(previous), "Expected a stable Keyline version");
  const a = previous.split(".").map(Number), b = next.split(".").map(Number);
  const change = a.findIndex((part, i) => b[i] !== part);
  if (change < 0) return "";
  assert(b[change] > a[change], "Refusing a version rollback");
  return "v" + next;
}

function digestFile(path, { allowEmpty = false } = {}) {
  const stat = lstatSync(path);
  assert(stat.isFile() && (allowEmpty || stat.size > 0), "Missing or invalid build output " + path);
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

export function fingerprint(target) {
  assert(platforms.includes(target), "Unexpected or missing Tauri target");
  assert(process.env.KEYLINE_HOSTS_DEV !== "1", "Release cannot use the development runtime");
  const hash = createHash("sha256");
  hash.update(git("rev-parse", "HEAD"));
  // Include tracked edits as well, so dry runs cannot mix worktree revisions.
  hash.update(git("diff", "--binary", "--no-ext-diff", "HEAD"));
  const extra = git("ls-files", "-z", "--others", "--exclude-standard");
  for (const path of extra.split("\0").filter(Boolean)) {
    hash.update(JSON.stringify([path, digestFile(path)]));
  }
  for (const path of ["dist/index.html", "dist/remote.html", "src-tauri/runtime-dist/agent-runner.mjs",
    "src-tauri/runtime-dist/mcp-stdio-bridge.mjs", "src-tauri/runtime-dist/runtime-broker.mjs", ...npmRequired]) {
    assert(lstatSync(path).isFile(), "Missing " + path);
  }
  function visit(path) {
    if (lstatSync(path).isDirectory()) {
      for (const file of readdirSync(path).sort()) visit(path + "/" + file);
    } else {
      // The official npm tree includes empty files, such as its default .npmrc.
      const allowEmpty = path.startsWith(npmDirectory + "/") && !npmRequired.includes(path);
      hash.update(JSON.stringify([path, digestFile(path, { allowEmpty })]));
    }
  }
  visit("dist");
  visit("src-tauri/runtime-dist");
  visit("src-tauri/binaries/keyline-node-" + target + (target.includes("windows") ? ".exe" : ""));
  return hash.digest("hex");
}

function main([mode, ...targets]) {
  if (mode === "--detect") {
    const before = JSON.parse(git("show", "HEAD^:package.json")).version;
    const current = JSON.parse(readFileSync("package.json", "utf8")).version;
    const tag = releaseTag(before, current);
    if (tag) appendFileSync(process.env.GITHUB_OUTPUT, "tag=" + tag + "\n");
  } else if (mode === "--seal") {
    assert(targets.length > 0);
    writeFileSync(manifest, JSON.stringify(Object.fromEntries(targets.map(t => [t, fingerprint(t)]))));
  } else {
    assert.equal(mode, "--check");
    const target = process.env.TAURI_ENV_TARGET_TRIPLE;
    const sealed = JSON.parse(readFileSync(manifest, "utf8"));
    assert.equal(fingerprint(target), sealed[target], "Build output changed after preparation");
    if (target.endsWith("-windows-msvc")) {
      execFileSync(process.execPath, ["scripts/installer-windows.mjs"], { stdio: "inherit" });
    }
    console.log("Verified prebuilt Keyline assets for " + target);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
