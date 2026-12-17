import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { describeSidebarAccountDock } from "./sidebar-account-presentation.ts";

test("describeSidebarAccountDock formats guest, online solo, online peer workstations, pending approvals, connecting, and offline states", () => {
  const guest = describeSidebarAccountDock(null);
  assert.equal(guest.signedIn, false);
  assert.equal(guest.title, "登录账号");
  assert.match(guest.subtitle, /云同步/);

  const baseSignedIn = {
    serverUrl: "https://keyline.iheytang.com",
    defaultServerUrl: "https://keyline.iheytang.com",
    signedIn: true,
    user: {
      id: "u1",
      email: "dehui1012@gmail.com",
      displayName: "dehui1012",
      plan: "beta",
      region: "cn-hangzhou",
    },
    deviceId: "dev-1",
    deviceName: "Mac Studio",
    wsStatus: "connected",
    latestSyncSeq: 4,
    devices: [
      {
        deviceId: "dev-1",
        name: "Mac Studio",
        platform: "darwin",
        arch: "arm64",
        appVersion: "0.4.0",
        online: true,
        lastSeenAt: 1000,
        isCurrentDevice: true,
      },
    ],
    remotePendingApprovals: [],
    activeRemoteRuns: [],
    oauthProviders: [],
  };

  const onlineSolo = describeSidebarAccountDock(baseSignedIn);
  assert.equal(onlineSolo.signedIn, true);
  assert.equal(onlineSolo.initial, "D");
  assert.equal(onlineSolo.presenceTone, "online");
  assert.equal(onlineSolo.subtitle, "云端已连接");
  assert.equal(onlineSolo.regionLabel, "国内 · 杭州");

  const withPeers = describeSidebarAccountDock({
    ...baseSignedIn,
    devices: [
      ...baseSignedIn.devices,
      {
        deviceId: "dev-2",
        name: "随身 MacBook Air",
        platform: "darwin",
        arch: "arm64",
        appVersion: "0.4.0",
        online: true,
        lastSeenAt: 2000,
        isCurrentDevice: false,
      },
    ],
  });
  assert.equal(withPeers.signedIn, true);
  assert.equal(withPeers.onlinePeerCount, 1);
  assert.deepEqual(withPeers.onlinePeerNames, ["随身 MacBook Air"]);
  assert.equal(withPeers.subtitle, "在线 · 1 台同事工位");
  assert.equal(withPeers.subtitleTone, "online");

  const withApprovals = describeSidebarAccountDock({
    ...baseSignedIn,
    remotePendingApprovals: [
      {
        approvalId: "ap-1",
        requestDeviceId: "dev-2",
        requestDeviceName: "随身 MacBook Air",
        actionKind: "destructive_command",
        title: "执行构建脚本",
        summary: "需要审批",
        status: "pending",
        createdAt: 1000,
      },
    ],
  });
  assert.equal(withApprovals.signedIn, true);
  assert.equal(withApprovals.pendingApprovalCount, 1);
  assert.equal(withApprovals.subtitle, "1 项异机审批待处理");
  assert.equal(withApprovals.subtitleTone, "warn");

  const connecting = describeSidebarAccountDock({
    ...baseSignedIn,
    wsStatus: "reconnecting",
  });
  assert.equal(connecting.signedIn, true);
  assert.equal(connecting.presenceTone, "connecting");
  assert.equal(connecting.subtitle, "正在连接云端…");

  const offline = describeSidebarAccountDock({
    ...baseSignedIn,
    wsStatus: "disconnected",
  });
  assert.equal(offline.signedIn, true);
  assert.equal(offline.presenceTone, "offline");
  assert.equal(offline.subtitle, "dehui1012@gmail.com");
});

test("SidebarAccountDock renders in-place popover with quick actions and two-step logout confirmation", () => {
  const src = readFileSync(new URL("./SidebarAccountDock.tsx", import.meta.url), "utf8");
  const css = readFileSync(new URL("./sidebar-account-dock.css", import.meta.url), "utf8");
  const shellCss = readFileSync(new URL("./styles/desk-shell.css", import.meta.url), "utf8");
  const windowSrc = readFileSync(new URL("./AgentWorkspaceWindow.tsx", import.meta.url), "utf8");

  assert.match(src, /className="pp-account-popover"/);
  assert.match(src, /className="pp-account-dock-anchor"/);
  assert.match(src, /账号与在线设备/);
  assert.match(src, /云同步设置/);
  assert.match(src, /刷新在线状态/);
  assert.match(src, /再次点击确认退出/);
  assert.match(windowSrc, /className="pp-sidebar-foot-utilities"/);
  assert.match(windowSrc, /<SidebarAccountDock/);

  // Tooltip anchor wrappers must stretch full-width inside sidebar footer grid & account slot
  assert.match(css, /\.pp-account-dock-anchor\s*\{[^}]*width:\s*100%/s);
  assert.match(shellCss, /\.pp-sidebar-foot-utilities\s*>\s*\.keyline-tooltip-anchor\s*\{[^}]*width:\s*100%/s);
  assert.match(shellCss, /\.pp-foot-util-btn\s*\{[^}]*width:\s*100%/s);
  assert.match(shellCss, /\.pp-sidebar-account-slot\s*>\s*\.keyline-tooltip-anchor\s*\{[^}]*width:\s*100%/s);
});
