#!/usr/bin/env node
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import {
  buildOtaArtifacts,
  DEFAULT_OTA_PRIVATE_KEY_FILE,
  extractPublicKeyHex,
  resolvePrivateKeyPem,
} from "./build-ota-bundles.mjs";
import {
  checkArchitectureInvariants,
  detectEmbeddedNodeChange,
  evaluateReleaseTier,
  resolveLatestReleaseTag,
} from "./check-layer-boundaries.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export function parseStrictSemverTriplet(raw) {
  const clean = String(raw ?? "").trim().replace(/^v/i, "");
  const match = clean.match(/^(\d+)\.(\d+)\.(\d+)$/);
  if (!match) return null;
  return [
    Number.parseInt(match[1], 10),
    Number.parseInt(match[2], 10),
    Number.parseInt(match[3], 10),
  ];
}

export function compareSemverTriplet(a, b) {
  const pa = parseStrictSemverTriplet(a);
  const pb = parseStrictSemverTriplet(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return pa[i] > pb[i] ? 1 : -1;
  }
  return 0;
}

export function bumpPatchSemver(raw) {
  const p = parseStrictSemverTriplet(raw);
  if (!p) return null;
  return `${p[0]}.${p[1]}.${p[2] + 1}`;
}

function execInherit(command, args, { cwd = REPO_ROOT, env = process.env } = {}) {
  return new Promise((done, fail) => {
    const child = spawn(command, args, { cwd, env, stdio: "inherit" });
    child.once("error", fail);
    child.once("close", (code, signal) => {
      if (code === 0) done();
      else fail(new Error(`${command} ${args.join(" ")} failed (${signal ?? code})`));
    });
  });
}

function defaultReadGit(args, cwd = REPO_ROOT) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

export function locateCloudDirectScript(repoRoot, explicitCloudRepo) {
  const candidates = [
    explicitCloudRepo,
    process.env.KEYLINE_CLOUD_REPO,
    resolve(repoRoot, "..", "Keyline-Cloud"),
    resolve(repoRoot, "..", "..", "Keyline-Cloud"),
  ].filter(Boolean);
  for (const dir of candidates) {
    const script = join(resolve(dir), "deploy", "ota-release", "direct.mjs");
    if (existsSync(script)) return script;
  }
  return null;
}

export async function releaseOta(args, {
  repoRoot = REPO_ROOT,
  env = process.env,
  run = execInherit,
  readGit = defaultReadGit,
  resolveBaseTag = resolveLatestReleaseTag,
  checkEmbeddedNodeChange = detectEmbeddedNodeChange,
  buildFn = buildOtaArtifacts,
  defaultKeyFile = DEFAULT_OTA_PRIVATE_KEY_FILE,
  log = console.log,
} = {}) {
  const { values } = parseArgs({
    args,
    options: {
      rehearse: { type: "boolean", default: false },
      publish: { type: "boolean", default: false },
      "build-only": { type: "boolean", default: false },
      channel: { type: "string", default: "stable" },
      version: { type: "string" },
      "release-id": { type: "string" },
      sequence: { type: "string" },
      "min-host-api": { type: "string", default: "1" },
      "private-key": { type: "string" },
      "key-id": { type: "string", default: "official-v1" },
      notes: { type: "string" },
      "ui-only": { type: "boolean", default: false },
      "skip-build": { type: "boolean", default: false },
      "skip-tests": { type: "boolean", default: false },
      "allow-dirty": { type: "boolean", default: false },
      "allow-non-main": { type: "boolean", default: false },
      "allow-l1-changes": { type: "boolean", default: false },
      base: { type: "string" },
      out: { type: "string" },
      "cloud-repo": { type: "string" },
      site: { type: "string" },
      "sync-web": { type: "boolean", default: false },
      "no-sync-web": { type: "boolean", default: false },
    },
  });

  const modeCount = [values.rehearse, values.publish, values["build-only"]].filter(Boolean).length;
  if (modeCount !== 1) {
    throw new Error("Choose exactly one mode: --rehearse, --publish, or --build-only");
  }
  if (values.channel !== "stable" && values.channel !== "canary") {
    throw new Error("channel must be stable or canary");
  }

  // 1. Enforce main-only branch policy, tracked-secret hygiene, and architecture invariants
  const invariants = checkArchitectureInvariants(repoRoot);
  if (invariants.length > 0) {
    throw new Error(`Architecture boundary check failed: ${invariants.join("; ")}`);
  }

  const branch = readGit(["rev-parse", "--abbrev-ref", "HEAD"], repoRoot);
  const allowNonMain = values["build-only"] && values["allow-non-main"];
  if (!allowNonMain && branch !== "main") {
    throw new Error(
      `Only the "main" branch can be released (current branch: ${branch || "unknown"}). Merge verified changes into main first.`,
    );
  }

  const trackedRaw = readGit(["ls-files"], repoRoot);
  const leakedTracked = (trackedRaw ? trackedRaw.split("\n") : []).filter((file) =>
    /(?:^|\/)\.env(?:\.local|\.(?!example$)[^/]+)?$|\.(?:pem|p12|key)$/i.test(file.trim()),
  );
  if (leakedTracked.length > 0) {
    throw new Error(`Refusing release: forbidden secret/key files are tracked in git: ${leakedTracked.join(", ")}`);
  }

  if (!values["build-only"] || !values["allow-dirty"]) {
    const status = readGit(["status", "--porcelain", "--untracked-files=normal"], repoRoot);
    if (status) {
      throw new Error(
        values["build-only"]
          ? "Expected a clean git working tree (commit first or pass --allow-dirty with --build-only)"
          : "Expected a clean git working tree on main before OTA release",
      );
    }
  }

  const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
  const version = (values.version || pkg.version || "").trim();
  if (!parseStrictSemverTriplet(version)) {
    throw new Error(
      `Invalid OTA version "${version}". Desktop OTA requires a strict 3-part semver (e.g. 0.4.7).`,
    );
  }

  const baseRef = values.base || resolveBaseTag(repoRoot);
  if (baseRef) {
    if (parseStrictSemverTriplet(baseRef) && compareSemverTriplet(version, baseRef) <= 0) {
      const suggested = bumpPatchSemver(baseRef);
      throw new Error(
        `OTA version "${version}" must be strictly greater than native baseline ${baseRef} (desktop clients require semver > embedded_version to download & activate OTA). Re-run with --version ${suggested}.`,
      );
    }
    const diffRaw = readGit(["diff", "--name-only", `${baseRef}...HEAD`], repoRoot);
    const changedFiles = diffRaw ? diffRaw.split("\n").filter(Boolean) : [];
    const embeddedNodeChanged = checkEmbeddedNodeChange(baseRef, repoRoot);
    const tierInfo = evaluateReleaseTier(changedFiles, { embeddedNodeChanged });
    if (tierInfo.tier === "native-release-required" && !values["allow-l1-changes"]) {
      const sample = tierInfo.byLayer.L1_NATIVE.slice(0, 8).join(", ");
      const more = tierInfo.byLayer.L1_NATIVE.length > 8
        ? ` (+${tierInfo.byLayer.L1_NATIVE.length - 8} more)`
        : "";
      throw new Error(
        `Diff against ${baseRef} modifies ${tierInfo.counts.L1_NATIVE} L1 native file(s) [${sample}${more}]; publish a native desktop release first (run "npm run release:plan" for details) or pass --allow-l1-changes if backward-compatible.`,
      );
    }
    if (tierInfo.tier === "ota-ui-only" && !values["ui-only"]) {
      log(`Tip: only L3 UI changed since ${baseRef}; next time you can pass --ui-only for a zero-restart UI-only hot update.`);
    }
  }

  // 2. Resolve & verify OTA signing key up front (must live outside repository)
  const privateKeyPem = resolvePrivateKeyPem({
    privateKeyFile: values["private-key"],
    env,
    defaultKeyFile,
    repoRoot,
  });
  if (!privateKeyPem) {
    throw new Error(
      `Missing Ed25519 OTA signing key. Run "npm run ota:keygen" once (writes ${DEFAULT_OTA_PRIVATE_KEY_FILE}) or pass --private-key / KEYLINE_OTA_PRIVATE_KEY_FILE.`,
    );
  }
  const publicKeyHex = extractPublicKeyHex(privateKeyPem);
  if (env.KEYLINE_OTA_PUBLIC_KEY_HEX?.trim()) {
    const expected = env.KEYLINE_OTA_PUBLIC_KEY_HEX.trim().toLowerCase();
    if (expected !== publicKeyHex.toLowerCase()) {
      throw new Error("KEYLINE_OTA_PUBLIC_KEY_HEX does not match the selected private signing key");
    }
  }

  // 3. Build & run fast OTA/ACL/boundary verification gate before packaging
  const safeEnv = Object.fromEntries(
    Object.entries(env).filter(([k]) => !/^KEYLINE_OTA_PRIVATE_KEY/.test(k)),
  );
  if (!values["skip-build"]) {
    await run("npm", ["run", "build"], { cwd: repoRoot, env: safeEnv });
    await run("npm", ["run", "build:web"], { cwd: repoRoot, env: safeEnv });
    if (!values["ui-only"]) {
      await run(process.execPath, ["scripts/prepare-runtime.mjs", "--runner-only"], { cwd: repoRoot, env: safeEnv });
    }
  }
  if (!values["skip-tests"]) {
    await run(process.execPath, [
      "scripts/run-tests.mjs",
      "packages/agent/rpc-acl.test.mjs",
      "packages/agent/workspace-rpc-allowlist.test.mjs",
      "packages/agent/ota-updater.test.mjs",
      "packages/agent/daemon-tcp.test.mjs",
      "scripts/build-ota-bundles.test.mjs",
      "scripts/check-layer-boundaries.test.mjs",
    ], {
      cwd: repoRoot,
      env: { ...safeEnv, KEYLINE_DISABLE_CLI_BRIDGE: "1" },
    });
  }

  // 4. Package & Ed25519-sign OTA bundles
  const commitSha = readGit(["rev-parse", "HEAD"], repoRoot);
  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, ".");
  const releaseId = values["release-id"] || `${stamp}-${commitSha.slice(0, 8)}`;
  const sequence = Number.parseInt(values.sequence || String(Math.floor(Date.now() / 1000)), 10);
  const minHostApiVersion = Number.parseInt(values["min-host-api"] || "1", 10);

  const ephemeralOut = !values.out;
  const outDir = values.out ? resolve(values.out) : mkdtempSync(join(tmpdir(), "keyline-ota-release-"));
  try {
    const built = buildFn({
      repoRoot,
      outDir,
      version,
      releaseId,
      sequence,
      channel: values.channel,
      commitSha,
      minHostApiVersion,
      minNativeVersion: pkg.version,
      latestNativeVersion: pkg.version,
      notes: values.notes,
      uiOnly: values["ui-only"],
      skipBuild: true,
      privateKeyPem,
      expectedPublicKeyHex: publicKeyHex,
      keyId: values["key-id"],
    });

    log(`Signed OTA release ${built.manifest.releaseId} (channel=${built.manifest.channel}, seq=${built.manifest.sequence})`);

    if (values["build-only"]) {
      log(`Artifacts written to ${outDir}`);
      return { mode: "build-only", outDir, built };
    }

    // 5. Hand off to Keyline-Cloud remote OTA delivery script
    const directScript = locateCloudDirectScript(repoRoot, values["cloud-repo"]);
    if (!directScript) {
      throw new Error(
        "Could not locate Keyline-Cloud/deploy/ota-release/direct.mjs. Pass --cloud-repo <path> or set KEYLINE_CLOUD_REPO.",
      );
    }
    const directArgs = [
      directScript,
      "--bundles", outDir,
      values.rehearse ? "--rehearse" : "--publish",
      "--public-key-hex", publicKeyHex,
    ];
    if (values.site) directArgs.push("--site", values.site);
    if (values["sync-web"]) directArgs.push("--sync-web");
    if (values["no-sync-web"]) directArgs.push("--no-sync-web");

    await run(process.execPath, directArgs, {
      cwd: dirname(dirname(dirname(directScript))),
      env: { ...safeEnv, KEYLINE_OTA_PUBLIC_KEY_HEX: publicKeyHex },
    });

    return {
      mode: values.rehearse ? "rehearse" : "publish",
      releaseId: built.manifest.releaseId,
      channel: built.manifest.channel,
      sequence: built.manifest.sequence,
    };
  } finally {
    if (ephemeralOut && !values["build-only"]) {
      rmSync(outDir, { recursive: true, force: true });
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await releaseOta(process.argv.slice(2));
}
