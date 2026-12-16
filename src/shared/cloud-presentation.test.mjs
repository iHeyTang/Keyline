import assert from "node:assert/strict";
import test from "node:test";
import {
  evaluateLocalEngineConsistencyClient,
  formatCloudRegionLabel,
  formatCloudWsStatusLabel,
  pickOnlinePeerWorkstations,
  summarizeAvailableDeviceEngines,
} from "./cloud-presentation.ts";

test("cloud presentation formatters and workstation filters handle status, regions, and engine chips", () => {
  assert.equal(formatCloudWsStatusLabel("connected"), "实时在线");
  assert.equal(formatCloudWsStatusLabel("reconnecting"), "正在重连…");
  assert.equal(formatCloudRegionLabel("cn-hangzhou"), "国内 · 杭州");
  assert.equal(formatCloudRegionLabel("global-us"), "海外 · 美国");

  const devices = [
    {
      deviceId: "dev-self",
      name: "本机",
      platform: "darwin",
      arch: "arm64",
      appVersion: "0.4.0",
      online: true,
      lastSeenAt: 1000,
      isCurrentDevice: true,
      capabilities: { engines: [] },
    },
    {
      deviceId: "dev-office",
      name: "公司 Mac",
      platform: "darwin",
      arch: "arm64",
      appVersion: "0.4.0",
      online: true,
      lastSeenAt: 2000,
      isCurrentDevice: false,
      capabilities: {
        engines: [
          { id: "rt:claude", name: "Claude Code", preset: "claude", kind: "cli_process", available: true },
          { id: "rt:codex", name: "Codex CLI", preset: "codex", kind: "cli_process", available: false },
        ],
      },
    },
    {
      deviceId: "dev-home",
      name: "家里 PC",
      platform: "win32",
      arch: "x64",
      appVersion: "0.4.0",
      online: false,
      lastSeenAt: 500,
      isCurrentDevice: false,
    },
  ];

  const peers = pickOnlinePeerWorkstations(devices);
  assert.equal(peers.length, 1);
  assert.equal(peers[0].deviceId, "dev-office");
  assert.deepEqual(summarizeAvailableDeviceEngines(peers[0]), ["Claude Code"]);

  const consistency = evaluateLocalEngineConsistencyClient({
    agent: { id: "a1", name: "研发专家", runtimeProviderId: "rt:claude" },
    localProviders: [{ id: "rt:gemini", name: "Gemini CLI", preset: "gemini", available: true }],
    remoteDevices: devices,
  });
  assert.equal(consistency.status, "missing_remote_available");
  assert.equal(consistency.silentDowngradeBlocked, true);
  assert.equal(consistency.matchingRemoteDevices[0].deviceName, "公司 Mac");
  assert.equal(consistency.localAlternatives[0].name, "Gemini CLI");
});
