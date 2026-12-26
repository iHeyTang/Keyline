import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { LATEST_LOCAL_SCHEMA_VERSION } from "./migrations/index.ts";
import { checkAndStageOtaUpdate } from "./ota-updater.ts";

function baseHostInfo(overrides = {}) {
  return {
    hostVersion: "0.5.0",
    hostApiVersion: 1,
    hostCapabilities: ["hot_ui.v1", "hot_runtime.v1", "daemon_acl.v1"],
    embeddedVersion: "0.5.0",
    activeUiVersion: "0.5.0",
    activeUiSource: "embedded",
    activeUiTrial: false,
    pendingUiVersion: null,
    activeRuntimeVersion: "0.5.0",
    activeRuntimeSource: "embedded",
    activeRuntimeTrial: false,
    pendingRuntimeVersion: null,
    channel: "stable",
    otaEnabled: true,
    platform: "macos",
    arch: "aarch64",
    bundleId: "dev.keyline.launcher",
    lastAppliedSequence: 0,
    ...overrides,
  };
}

test("checkAndStageOtaUpdate skips when OTA is disabled on dev bundle", async () => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-ota-test-"));
  try {
    const res = await checkAndStageOtaUpdate({
      hostInfo: baseHostInfo({ otaEnabled: false }),
      dataDir: dir,
      stageInHost: async () => { throw new Error("should not stage"); },
    });
    assert.equal(res.status, "disabled");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("checkAndStageOtaUpdate detects native upgrade required when hostApiVersion or capability is missing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-ota-cap-"));
  try {
    const manifest = {
      manifestVersion: 1,
      sequence: 5,
      channel: "stable",
      releaseId: "2026.12.26-cap",
      commitSha: "abcdef123456",
      minHostApiVersion: 2,
      requiredHostCapabilities: ["future_native.v1"],
      latestNativeVersion: "0.6.0",
    };
    const manifestRaw = JSON.stringify(manifest);
    const res = await checkAndStageOtaUpdate({
      hostInfo: baseHostInfo(),
      dataDir: dir,
      origin: "https://ota.example.test",
      fetchImpl: async () => new Response(JSON.stringify({
        ok: true,
        manifestRaw,
        signature: "AAAA",
        manifest,
        downloadMacUrl: "https://ota.example.test/downloads/latest/mac.zip",
      }), { status: 200, headers: { "content-type": "application/json" } }),
      stageInHost: async () => { throw new Error("should not stage incompatible manifest"); },
    });
    assert.equal(res.status, "native_upgrade_required");
    assert.equal(res.latestNativeVersion, "0.6.0");
    assert.equal(res.downloadUrl, "https://ota.example.test/downloads/latest/mac.zip");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("checkAndStageOtaUpdate downloads UI + runtime bundles, verifies SHA-256, backs up SQLite on schema bump, and hands off to L1 host", async () => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-ota-stage-"));
  try {
    const dbPath = join(dir, "agent.sqlite");
    writeFileSync(dbPath, "sqlite-placeholder-v1");

    const uiBytes = Buffer.from("fake-ui-tar-gz-bytes");
    const uiSha = createHash("sha256").update(uiBytes).digest("hex");
    const rtBytes = Buffer.from("fake-runtime-tar-gz-bytes");
    const rtSha = createHash("sha256").update(rtBytes).digest("hex");

    const manifest = {
      manifestVersion: 1,
      sequence: 12,
      channel: "stable",
      releaseId: "2026.12.26-01",
      commitSha: "1234567890ab",
      minHostApiVersion: 1,
      requiredHostCapabilities: ["hot_ui.v1", "hot_runtime.v1"],
      ui: {
        version: "0.5.1",
        sha256: uiSha,
        size: uiBytes.length,
        url: "/v1/ota/assets/2026.12.26-01/desktop-ui-bundle.tar.gz",
      },
      runtime: {
        version: "0.5.1",
        runtimeHash: "new-runtime-hash",
        schemaVersion: LATEST_LOCAL_SCHEMA_VERSION + 1,
        sha256: rtSha,
        size: rtBytes.length,
        url: "/v1/ota/assets/2026.12.26-01/agent-runtime-bundle.tar.gz",
      },
    };
    const manifestRaw = JSON.stringify(manifest);

    let stagedPayload = null;
    const res = await checkAndStageOtaUpdate({
      hostInfo: baseHostInfo(),
      dataDir: dir,
      dbPath,
      currentRuntimeHash: "old-runtime-hash",
      origin: "https://ota.example.test",
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.includes("/v1/meta/ota")) {
          return new Response(JSON.stringify({
            ok: true,
            manifestRaw,
            signature: "c2lnbmF0dXJl",
            keyId: "official-v1",
            manifest,
          }), { status: 200, headers: { "content-type": "application/json" } });
        }
        if (url.endsWith("desktop-ui-bundle.tar.gz")) {
          return new Response(uiBytes, { status: 200 });
        }
        if (url.endsWith("agent-runtime-bundle.tar.gz")) {
          return new Response(rtBytes, { status: 200 });
        }
        return new Response("not found", { status: 404 });
      },
      stageInHost: async (payload) => {
        stagedPayload = payload;
        assert.equal(readFileSync(payload.uiArchivePath).toString(), uiBytes.toString());
        assert.equal(readFileSync(payload.runtimeArchivePath).toString(), rtBytes.toString());
        assert.ok(payload.preOtaDbBackupPath && existsSync(payload.preOtaDbBackupPath));
        return {
          ok: true,
          releaseId: manifest.releaseId,
          sequence: manifest.sequence,
          uiOnly: false,
          stagedUiVersion: "0.5.1",
          stagedRuntimeVersion: "0.5.1",
        };
      },
    });

    assert.equal(res.status, "staged");
    assert.equal(res.uiOnly, false);
    assert.equal(res.stagedUiVersion, "0.5.1");
    assert.equal(res.stagedRuntimeVersion, "0.5.1");
    assert.ok(stagedPayload);
    // Temp download archives are cleaned up after L1 staging.
    assert.equal(existsSync(stagedPayload.uiArchivePath), false);
    assert.equal(existsSync(stagedPayload.runtimeArchivePath), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("checkAndStageOtaUpdate rejects corrupted download archive before calling L1", async () => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-ota-corrupt-"));
  try {
    const manifest = {
      manifestVersion: 1,
      sequence: 13,
      channel: "stable",
      releaseId: "2026.12.26-bad",
      commitSha: "deadbeef1234",
      minHostApiVersion: 1,
      ui: {
        version: "0.5.2",
        sha256: "0".repeat(64),
        size: 7,
        url: "/v1/ota/assets/2026.12.26-bad/desktop-ui-bundle.tar.gz",
      },
    };
    const manifestRaw = JSON.stringify(manifest);
    let hostCalled = false;
    const res = await checkAndStageOtaUpdate({
      hostInfo: baseHostInfo(),
      dataDir: dir,
      origin: "https://ota.example.test",
      fetchImpl: async (input) => {
        if (String(input).includes("/v1/meta/ota")) {
          return new Response(JSON.stringify({
            ok: true,
            manifestRaw,
            signature: "c2ln",
            manifest,
          }), { status: 200 });
        }
        return new Response("tamperd", { status: 200 });
      },
      stageInHost: async () => {
        hostCalled = true;
        throw new Error("should not reach host");
      },
    });
    assert.equal(res.status, "error");
    assert.match(res.message, /SHA-256/);
    assert.equal(hostCalled, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
