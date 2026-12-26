import assert from "node:assert/strict";
import { createPublicKey, verify } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  assertKeyPathOutsideRepo,
  buildOtaArtifacts,
  generateEd25519Keypair,
} from "./build-ota-bundles.mjs";

test("assertKeyPathOutsideRepo blocks private signing keys stored inside the repository", () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "keyline-key-guard-"));
  const outsideDir = mkdtempSync(join(tmpdir(), "keyline-key-outside-"));
  try {
    assert.throws(
      () => assertKeyPathOutsideRepo(join(tempRoot, "ota-private.pem"), tempRoot),
      /outside the git repo/,
    );
    assert.doesNotThrow(
      () => assertKeyPathOutsideRepo(join(outsideDir, "ota-private.pem"), tempRoot),
    );
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  }
});

test("buildOtaArtifacts packages UI, runtime, and web bundles with valid Ed25519 signature", () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "keyline-ota-build-test-"));
  const outDir = join(tempRoot, "out");
  try {
    mkdirSync(join(tempRoot, "dist", "assets"), { recursive: true });
    writeFileSync(join(tempRoot, "dist", "index.html"), "<!doctype html><html><body>ui</body></html>");
    writeFileSync(join(tempRoot, "dist", "remote.html"), "<!doctype html><html><body>remote</body></html>");
    writeFileSync(join(tempRoot, "dist", "assets", "app.js"), "console.log('ok');");

    mkdirSync(join(tempRoot, "dist-web"), { recursive: true });
    writeFileSync(join(tempRoot, "dist-web", "index.html"), "<!doctype html><html><body>web</body></html>");

    mkdirSync(join(tempRoot, "src-tauri", "runtime-dist", "builtin-skills", "demo"), { recursive: true });
    writeFileSync(join(tempRoot, "src-tauri", "runtime-dist", "agent-runner.mjs"), "export const a = 1;");
    writeFileSync(join(tempRoot, "src-tauri", "runtime-dist", "mcp-stdio-bridge.mjs"), "export const b = 2;");
    writeFileSync(join(tempRoot, "src-tauri", "runtime-dist", "runtime-broker.mjs"), "export const c = 3;");
    writeFileSync(join(tempRoot, "src-tauri", "runtime-dist", "builtin-skills", "demo", "SKILL.md"), "# Demo");

    mkdirSync(join(tempRoot, "packages", "agent", "migrations"), { recursive: true });
    writeFileSync(
      join(tempRoot, "packages", "agent", "migrations", "types.ts"),
      "export const LATEST_LOCAL_SCHEMA_VERSION = 31;\n",
    );

    const { privatePem, publicHex } = generateEd25519Keypair();
    const result = buildOtaArtifacts({
      repoRoot: tempRoot,
      outDir,
      version: "0.5.1",
      releaseId: "2026.12.26-test",
      sequence: 100,
      channel: "canary",
      commitSha: "abcdef1234567890",
      minHostApiVersion: 1,
      skipBuild: true,
      privateKeyPem: privatePem,
      keyId: "test-v1",
    });

    assert.equal(result.publicKeyHex, publicHex);
    assert.ok(result.signature);
    assert.equal(result.manifest.channel, "canary");
    assert.equal(result.manifest.ui.version, "0.5.1");
    assert.equal(result.manifest.runtime.version, "0.5.1");
    assert.equal(result.manifest.runtime.schemaVersion, 31);

    // Verify signature using derived public key
    const pubDer = Buffer.concat([
      Buffer.from("302a300506032b6570032100", "hex"),
      Buffer.from(publicHex, "hex"),
    ]);
    const pubKey = createPublicKey({ key: pubDer, format: "der", type: "spki" });
    const raw = readFileSync(result.manifestPath);
    const sig = Buffer.from(readFileSync(join(outDir, "ota-manifest.json.sig"), "utf8").trim(), "base64");
    assert.equal(verify(null, raw, pubKey, sig), true);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});
