#!/usr/bin/env node
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { assertNode22Baseline, sanitizeHostEnv } from "./release-preflight.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const targets = ["aarch64-apple-darwin", "x86_64-apple-darwin"];

function execute(command, args, env) {
  return new Promise((done, fail) => {
    const child = spawn(command, args, { cwd: root, env, stdio: "inherit" });
    child.once("error", fail);
    child.once("close", (code, signal) => {
      if (code === 0) done();
      else fail(new Error(`${command} ${args.join(" ")} failed (${signal ?? code})`));
    });
  });
}

function git(args, env) {
  return execFileSync("git", args, { cwd: root, env, encoding: "utf8" }).trim();
}

function zipDigests(directory) {
  return Object.fromEntries(targets.map(target => {
    const name = `Keyline-Setup-${target}.zip`;
    const path = join(directory, name);
    const info = lstatSync(path);
    if (!info.isFile() || !info.size || info.size > 128 * 1024 * 1024) throw new Error(`Invalid release file ${name}`);
    return [name, createHash("sha256").update(readFileSync(path)).digest("hex")];
  }));
}

export async function releaseMacOS(args, {
  env = process.env,
  nodeVersion = process.versions.node,
  run = execute,
  readGit = git,
  assets = "installer/macos/target",
  defaultOtaPublicKeyFile = join(homedir(), ".config", "keyline", "ota-public.hex"),
} = {}) {
  assertNode22Baseline(nodeVersion);
  const { values: { "build-only": buildOnly, "require-ota-key": requireOtaKey, commit } } = parseArgs({
    args,
    options: {
      "build-only": { type: "boolean" },
      "require-ota-key": { type: "boolean" },
      commit: { type: "string" },
    },
  });
  if ((!buildOnly || commit !== undefined) && !/^[0-9a-f]{40}$/.test(commit ?? "")) {
    throw new Error("Expected --commit=<full commit SHA> for release, or --build-only for unsigned builds");
  }

  // Strip host-inherited npm_config_* and KEYLINE_* (plus signing/Tauri overrides) so
  // nested npm/test/Cargo runs never inherit host agent tokens or npmrc overrides.
  const build = Object.fromEntries(Object.entries(sanitizeHostEnv(env)).filter(([name]) =>
    !/^(APPLE_|TAURI_SIGNING_|TAURI_ENV_TARGET_TRIPLE$|TAURI_CONFIG$)/.test(name)));
  let otaPublicKeyHex = (env.KEYLINE_OTA_PUBLIC_KEY_HEX || "").trim();
  if (!otaPublicKeyHex && env.KEYLINE_OTA_PUBLIC_KEY_FILE) {
    otaPublicKeyHex = readFileSync(resolve(env.KEYLINE_OTA_PUBLIC_KEY_FILE), "utf8").trim();
  } else if (!otaPublicKeyHex && defaultOtaPublicKeyFile && existsSync(defaultOtaPublicKeyFile)) {
    otaPublicKeyHex = readFileSync(defaultOtaPublicKeyFile, "utf8").trim();
  }
  if (otaPublicKeyHex) {
    if (!/^[0-9a-f]{64}$/i.test(otaPublicKeyHex)) {
      throw new Error("Invalid KEYLINE_OTA_PUBLIC_KEY_HEX: expected 64 hex characters");
    }
    build.KEYLINE_OTA_PUBLIC_KEY_HEX = otaPublicKeyHex.toLowerCase();
    build.KEYLINE_OTA_KEY_ID = (env.KEYLINE_OTA_KEY_ID || "official-v1").trim() || "official-v1";
  } else if (requireOtaKey) {
    throw new Error("Missing KEYLINE_OTA_PUBLIC_KEY_HEX (required by --require-ota-key)");
  }
  build.CARGO_TARGET_DIR = resolve(root, build.CARGO_TARGET_DIR || "src-tauri/target");
  const signing = { ...build };
  if (!buildOnly) {
    if (!env.APPLE_SIGNING_IDENTITY || env.APPLE_SIGNING_IDENTITY === "-" || env.APPLE_TEAM_ID !== "HXTY9H2826" ||
        !(env.APPLE_NOTARY_PROFILE || (env.APPLE_ID && env.APPLE_PASSWORD))) {
      throw new Error("Expected Developer ID, Apple team and notarization configuration");
    }
    const auth = env.APPLE_NOTARY_PROFILE ? ["APPLE_NOTARY_PROFILE"] : ["APPLE_ID", "APPLE_PASSWORD"];
    for (const name of ["APPLE_SIGNING_IDENTITY", "APPLE_TEAM_ID", "KEYLINE_SIGNING_KEYCHAIN", ...auth]) {
      if (env[name]) signing[name] = env[name];
    }
  }

  function checkSource() {
    if (!buildOnly) {
      const branch = readGit(["rev-parse", "--abbrev-ref", "HEAD"], build);
      if (branch !== "main") {
        throw new Error(`Only the "main" branch can be released (current branch: ${branch || "unknown"})`);
      }
    }
    if (commit && (readGit(["rev-parse", "HEAD"], build) !== commit ||
        readGit(["status", "--porcelain", "--untracked-files=normal"], build))) {
      throw new Error("Expected a clean checkout of " + commit);
    }
  }

  checkSource();
  await run("npm", ["run", "prepare:runtime", "--", "--macos-both"], build);
  await run("npm", ["run", "build"], build);
  await run(process.execPath, ["scripts/release-preflight.mjs", "--seal", ...targets], build);
  await run(process.execPath, ["scripts/run-tests.mjs", "all"], {
    ...build,
    KEYLINE_DISABLE_CLI_BRIDGE: "1",
    KEYLINE_TEST_FILE_TIMEOUT_MS: env.KEYLINE_TEST_FILE_TIMEOUT_MS || "180000",
    KEYLINE_TEST_CASE_TIMEOUT_MS: env.KEYLINE_TEST_CASE_TIMEOUT_MS || "60000",
  });
  for (const target of targets) {
    checkSource();
    await run("npm", ["run", "tauri", "--", "build", "--ci", "--no-sign", "--target", target, "--bundles", "app",
      "--config", "src-tauri/tauri.release-prebuilt.conf.json", "--", "--locked"], build);
  }
  checkSource();
  if (buildOnly) return;

  const directory = resolve(root, assets);
  const receipt = join(directory, "keyline-macos-verification.json");
  // A new signing attempt can overwrite either ZIP, even if the other one fails.
  rmSync(receipt, { force: true });

  // Keep notarization tickets out of Cargo's reusable build directories. Only
  // overlap the two signing chains once both builds and the regression run are done.
  async function sign(target) {
    const work = mkdtempSync(join(tmpdir(), "keyline-release-"));
    try {
      const app = join(work, "Keyline.app");
      await run("ditto", [join(build.CARGO_TARGET_DIR, target, "release/bundle/macos/Keyline.app"), app], build);
      const installer = ["scripts/installer-macos.mjs", "--target=" + target, "--app=" + app];
      checkSource();
      await run(process.execPath, [...installer, "--sign-and-package"], signing);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }
  const results = await Promise.allSettled(targets.map(sign));
  const failed = results.find(result => result.status === "rejected");
  if (failed) throw failed.reason;

  checkSource();
  const files = zipDigests(directory);
  await run(process.execPath, ["scripts/verify-macos-release.mjs", "--assets", assets, "--compare-runtime"], build);
  const verified = zipDigests(directory);
  if (Object.keys(files).some(name => files[name] !== verified[name])) {
    throw new Error("macOS ZIP contents changed during verification");
  }
  const tag = "v" + JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;
  checkSource();
  const temp = mkdtempSync(join(directory, ".verify-"));
  try {
    const pending = join(temp, "receipt.json");
    writeFileSync(pending, JSON.stringify({ tag, commit, files }, null, 2) + "\n");
    renameSync(pending, receipt);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.platform !== "darwin") throw new Error("macOS release builds require a Mac");
  await releaseMacOS(process.argv.slice(2));
}
