#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const DEFAULT_OTA_KEY_DIR = join(homedir(), ".config", "keyline");
export const DEFAULT_OTA_PRIVATE_KEY_FILE = join(DEFAULT_OTA_KEY_DIR, "ota-private.pem");
export const DEFAULT_OTA_PUBLIC_KEY_FILE = join(DEFAULT_OTA_KEY_DIR, "ota-public.hex");

export function assertKeyPathOutsideRepo(filePath, repoRoot = REPO_ROOT) {
  const resolvedRoot = existsSync(repoRoot) ? realpathSync(repoRoot) : resolve(repoRoot);
  const absFile = resolve(filePath);
  const resolvedFile = existsSync(absFile)
    ? realpathSync(absFile)
    : join(existsSync(dirname(absFile)) ? realpathSync(dirname(absFile)) : dirname(absFile), absFile.slice(dirname(absFile).length + 1));
  if (resolvedFile === resolvedRoot || resolvedFile.startsWith(resolvedRoot + sep)) {
    throw new Error(`Refusing to read or write OTA private key inside repository (${resolvedFile}). Keep signing keys outside the git repo (e.g. ${DEFAULT_OTA_PRIVATE_KEY_FILE}).`);
  }
}

export function resolvePrivateKeyPem({
  privateKeyFile,
  env = process.env,
  defaultKeyFile = DEFAULT_OTA_PRIVATE_KEY_FILE,
  repoRoot = REPO_ROOT,
} = {}) {
  const file = privateKeyFile || env.KEYLINE_OTA_PRIVATE_KEY_FILE;
  if (file) {
    assertKeyPathOutsideRepo(file, repoRoot);
    return readFileSync(resolve(file), "utf8");
  }
  if (env.KEYLINE_OTA_PRIVATE_KEY_PEM?.trim()) {
    return env.KEYLINE_OTA_PRIVATE_KEY_PEM;
  }
  if (defaultKeyFile && existsSync(defaultKeyFile)) {
    assertKeyPathOutsideRepo(defaultKeyFile, repoRoot);
    return readFileSync(defaultKeyFile, "utf8");
  }
  return undefined;
}

export function computeRuntimeHashFromDir(runtimeDir) {
  const runnerPath = join(runtimeDir, "agent-runner.mjs");
  const runnerBytes = readFileSync(runnerPath);
  const bridgePath = join(runtimeDir, "mcp-stdio-bridge.mjs");
  const bridgeBytes = existsSync(bridgePath) ? readFileSync(bridgePath) : Buffer.alloc(0);

  const hasher = createHash("sha256");
  hasher.update("agent-runner.mjs\0");
  hasher.update(runnerBytes);
  hasher.update("\0mcp-stdio-bridge.mjs\0");
  hasher.update(bridgeBytes);
  if (existsSync(join(runtimeDir, "npm"))) {
    for (const rel of ["npm/.keyline-node-release", "npm/package.json"]) {
      const p = join(runtimeDir, rel);
      if (existsSync(p)) {
        hasher.update("\0");
        hasher.update(rel);
        hasher.update("\0");
        hasher.update(readFileSync(p));
      }
    }
  }
  return hasher.digest("hex");
}

export function sha256File(filePath) {
  const buf = readFileSync(filePath);
  return {
    sha256: createHash("sha256").update(buf).digest("hex"),
    size: buf.byteLength,
  };
}

export function extractPublicKeyHex(privateKeyPem) {
  const pub = createPublicKey(privateKeyPem);
  const spkiDer = pub.export({ type: "spki", format: "der" });
  // Ed25519 SPKI DER is a 12-byte prefix followed by the raw 32-byte public key.
  return Buffer.from(spkiDer).subarray(-32).toString("hex");
}

export function generateEd25519Keypair() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const privatePem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const publicHex = Buffer.from(publicKey.export({ type: "spki", format: "der" }))
    .subarray(-32)
    .toString("hex");
  return { privatePem, publicHex };
}

export function signManifestBytes(manifestRaw, privateKeyPem) {
  const key = createPrivateKey(privateKeyPem);
  return sign(null, Buffer.from(manifestRaw, "utf8"), key).toString("base64");
}

export function createTarGz(sourceDir, outFile, entries = ["."]) {
  mkdirSync(dirname(outFile), { recursive: true });
  rmSync(outFile, { force: true });
  execFileSync("tar", ["-czf", outFile, "-C", sourceDir, ...entries], {
    stdio: "inherit",
    env: { ...process.env, COPYFILE_DISABLE: "1" },
  });
  return sha256File(outFile);
}

export function readLatestSchemaVersion(repoRoot = REPO_ROOT) {
  const typesPath = join(repoRoot, "packages", "agent", "migrations", "types.ts");
  const raw = readFileSync(typesPath, "utf8");
  const match = raw.match(/export const LATEST_LOCAL_SCHEMA_VERSION\s*=\s*(\d+)/);
  if (!match) {
    throw new Error("Could not parse LATEST_LOCAL_SCHEMA_VERSION from packages/agent/migrations/types.ts");
  }
  return Number.parseInt(match[1], 10);
}

export function buildOtaArtifacts(options) {
  const {
    repoRoot = REPO_ROOT,
    outDir,
    version,
    releaseId,
    sequence,
    channel = "stable",
    commitSha,
    minHostApiVersion = 1,
    requiredHostCapabilities = ["hot_ui.v1", "hot_runtime.v1"],
    minNativeVersion,
    latestNativeVersion,
    notes,
    uiOnly = false,
    skipBuild = false,
    privateKeyPem,
    keyId = "official-v1",
    assetBasePath = `/v1/ota/assets/${releaseId}`,
  } = options;

  if (!version || !releaseId || !Number.isInteger(sequence) || sequence <= 0) {
    throw new Error("Expected valid version, releaseId, and positive integer sequence");
  }
  if (channel !== "stable" && channel !== "canary") {
    throw new Error("channel must be stable or canary");
  }
  if (!skipBuild) {
    execFileSync("npm", ["run", "build"], { cwd: repoRoot, stdio: "inherit" });
    execFileSync("npm", ["run", "build:web"], { cwd: repoRoot, stdio: "inherit" });
    if (!uiOnly) {
      execFileSync("node", ["scripts/prepare-runtime.mjs", "--runner-only"], {
        cwd: repoRoot,
        stdio: "inherit",
      });
    }
  }

  const distDir = join(repoRoot, "dist");
  const distWebDir = join(repoRoot, "dist-web");
  const runtimeDir = join(repoRoot, "src-tauri", "runtime-dist");

  if (!existsSync(join(distDir, "index.html")) || !existsSync(join(distDir, "remote.html"))) {
    throw new Error("Missing built desktop UI artifacts in dist/ (index.html, remote.html)");
  }

  mkdirSync(outDir, { recursive: true });

  const uiArchivePath = join(outDir, "desktop-ui-bundle.tar.gz");
  const uiMeta = createTarGz(distDir, uiArchivePath, ["."]);

  let webArchivePath;
  if (existsSync(join(distWebDir, "index.html"))) {
    webArchivePath = join(outDir, "web-app-dist.tar.gz");
    createTarGz(distWebDir, webArchivePath, ["."]);
  }

  let runtimeDescriptor;
  let runtimeArchivePath;
  if (!uiOnly) {
    const runtimeEntries = ["agent-runner.mjs", "mcp-stdio-bridge.mjs", "runtime-broker.mjs"];
    for (const file of runtimeEntries) {
      if (!existsSync(join(runtimeDir, file))) {
        throw new Error(`Missing built runtime artifact: ${file}`);
      }
    }
    if (existsSync(join(runtimeDir, "builtin-skills"))) {
      runtimeEntries.push("builtin-skills");
    }
    runtimeArchivePath = join(outDir, "agent-runtime-bundle.tar.gz");
    const runtimeMeta = createTarGz(runtimeDir, runtimeArchivePath, runtimeEntries);
    const runtimeHash = computeRuntimeHashFromDir(runtimeDir);
    const schemaVersion = readLatestSchemaVersion(repoRoot);
    runtimeDescriptor = {
      version,
      runtimeHash,
      schemaVersion,
      sha256: runtimeMeta.sha256,
      size: runtimeMeta.size,
      url: `${assetBasePath}/agent-runtime-bundle.tar.gz`,
    };
  }

  const effectiveCaps = uiOnly
    ? requiredHostCapabilities.filter((c) => c !== "hot_runtime.v1")
    : requiredHostCapabilities;

  const manifest = {
    manifestVersion: 1,
    sequence,
    channel,
    releaseId,
    commitSha,
    publishedAt: new Date().toISOString(),
    minHostApiVersion,
    requiredHostCapabilities: effectiveCaps,
    ...(minNativeVersion ? { minNativeVersion } : {}),
    ...(latestNativeVersion ? { latestNativeVersion } : {}),
    ui: {
      version,
      sha256: uiMeta.sha256,
      size: uiMeta.size,
      url: `${assetBasePath}/desktop-ui-bundle.tar.gz`,
    },
    ...(runtimeDescriptor ? { runtime: runtimeDescriptor } : {}),
    web: {
      version,
      commitSha,
    },
    ...(notes ? { notes } : {}),
  };

  const manifestRaw = JSON.stringify(manifest, null, 2) + "\n";
  const manifestPath = join(outDir, "ota-manifest.json");
  writeFileSync(manifestPath, manifestRaw, "utf8");

  let signature;
  let publicKeyHex;
  if (privateKeyPem) {
    signature = signManifestBytes(manifestRaw, privateKeyPem);
    publicKeyHex = extractPublicKeyHex(privateKeyPem);
    if (options.expectedPublicKeyHex) {
      const expected = String(options.expectedPublicKeyHex).trim().toLowerCase();
      if (expected !== publicKeyHex.toLowerCase()) {
        throw new Error(
          `Private key public hex (${publicKeyHex.slice(0, 12)}...) does not match expected KEYLINE_OTA_PUBLIC_KEY_HEX (${expected.slice(0, 12)}...)`,
        );
      }
    }
    writeFileSync(join(outDir, "ota-manifest.json.sig"), signature + "\n", "utf8");
  }

  writeFileSync(
    join(outDir, "ota-publish-meta.json"),
    JSON.stringify({ keyId, ...(publicKeyHex ? { publicKeyHex } : {}), uiOnly }, null, 2) + "\n",
    "utf8",
  );

  return {
    outDir,
    manifestPath,
    manifestRaw,
    manifest,
    signature,
    publicKeyHex,
    uiArchivePath,
    runtimeArchivePath,
    webArchivePath,
  };
}

function main() {
  const { values } = parseArgs({
    options: {
      keygen: { type: "boolean", default: false },
      "show-public": { type: "boolean", default: false },
      force: { type: "boolean", default: false },
      "key-out": { type: "string" },
      out: { type: "string", default: join(REPO_ROOT, "dist-ota") },
      version: { type: "string" },
      "release-id": { type: "string" },
      sequence: { type: "string" },
      channel: { type: "string", default: "stable" },
      "min-host-api": { type: "string", default: "1" },
      "private-key": { type: "string" },
      "key-id": { type: "string", default: "official-v1" },
      notes: { type: "string" },
      "ui-only": { type: "boolean", default: false },
      "skip-build": { type: "boolean", default: false },
    },
  });

  if (values.keygen) {
    const target = resolve(values["key-out"] || DEFAULT_OTA_PRIVATE_KEY_FILE);
    assertKeyPathOutsideRepo(target, REPO_ROOT);
    const publicFile = values["key-out"] ? `${target}.pub.hex` : DEFAULT_OTA_PUBLIC_KEY_FILE;
    if (existsSync(target) && !values.force) {
      const existingPem = readFileSync(target, "utf8");
      const existingHex = extractPublicKeyHex(existingPem);
      console.log(`OTA private key already exists at ${target} (pass --force to rotate).`);
      console.log(`KEYLINE_OTA_PUBLIC_KEY_HEX=${existingHex}`);
      console.log(`gh variable set KEYLINE_OTA_PUBLIC_KEY_HEX --body "${existingHex}"`);
      return;
    }
    const { privatePem, publicHex } = generateEd25519Keypair();
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    writeFileSync(target, privatePem, { encoding: "utf8", mode: 0o600 });
    writeFileSync(publicFile, `${publicHex}\n`, { encoding: "utf8", mode: 0o644 });
    console.log(`Wrote Ed25519 private key (0600) to ${target}`);
    console.log(`Wrote Ed25519 public hex to ${publicFile}`);
    console.log(`KEYLINE_OTA_PUBLIC_KEY_HEX=${publicHex}`);
    console.log(`Next (one-time GitHub CI setup):`);
    console.log(`  gh variable set KEYLINE_OTA_PUBLIC_KEY_HEX --body "${publicHex}"`);
    return;
  }

  if (values["show-public"]) {
    const pem = resolvePrivateKeyPem({ privateKeyFile: values["private-key"] });
    if (!pem) {
      throw new Error(`No OTA private key found (checked --private-key, env, and ${DEFAULT_OTA_PRIVATE_KEY_FILE}). Run "npm run ota:keygen" first.`);
    }
    const publicHex = extractPublicKeyHex(pem);
    console.log(`KEYLINE_OTA_PUBLIC_KEY_HEX=${publicHex}`);
    console.log(`gh variable set KEYLINE_OTA_PUBLIC_KEY_HEX --body "${publicHex}"`);
    return;
  }

  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"));
  const commitSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8" }).trim();
  const version = values.version || pkg.version;
  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, ".");
  const releaseId = values["release-id"] || `${stamp}-${commitSha.slice(0, 8)}`;
  const sequence = Number.parseInt(values.sequence || String(Math.floor(Date.now() / 1000)), 10);
  const minHostApiVersion = Number.parseInt(values["min-host-api"] || "1", 10);
  const privateKeyPem = resolvePrivateKeyPem({ privateKeyFile: values["private-key"] });

  const result = buildOtaArtifacts({
    repoRoot: REPO_ROOT,
    outDir: resolve(values.out),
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
    skipBuild: values["skip-build"],
    privateKeyPem,
    expectedPublicKeyHex: process.env.KEYLINE_OTA_PUBLIC_KEY_HEX,
    keyId: values["key-id"],
  });

  console.log(`Built OTA release ${result.manifest.releaseId} (${result.manifest.channel}, seq=${result.manifest.sequence})`);
  console.log(`  UI bundle: ${result.uiArchivePath} (${statSync(result.uiArchivePath).size} bytes)`);
  if (result.runtimeArchivePath) {
    console.log(`  Runtime bundle: ${result.runtimeArchivePath} (${statSync(result.runtimeArchivePath).size} bytes)`);
  }
  if (result.webArchivePath) {
    console.log(`  Cloud Web bundle: ${result.webArchivePath} (${statSync(result.webArchivePath).size} bytes)`);
  }
  console.log(`  Signed: ${result.signature ? "yes" : "no (provide --private-key or KEYLINE_OTA_PRIVATE_KEY_FILE)"}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
