import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  describeSidebarAccountDock,
  shouldShowSidebarAccountDock,
} from "./sidebar-account-presentation.ts";

test("describeSidebarAccountDock suppresses null/incomplete states and formats guest, expired, online solo, peer workstations, pending approvals, connecting, and offline states", () => {
  assert.equal(shouldShowSidebarAccountDock(null), false);
  assert.equal(shouldShowSidebarAccountDock(undefined), false);
  assert.equal(describeSidebarAccountDock(null), null);

  const baseSignedOut = {
    serverUrl: "https://keyline.iheytang.com",
    defaultServerUrl: "https://keyline.iheytang.com",
    signedIn: false,
    user: null,
    deviceId: "dev-1",
    deviceName: "Mac Studio",
    platform: "darwin",
    arch: "arm64",
    regionRouting: null,
    wsStatus: "disconnected",
    latestSyncSeq: 0,
    devices: [],
    remotePendingApprovals: [],
    activeRemoteRuns: [],
    oauthProviders: [],
  };

  assert.equal(shouldShowSidebarAccountDock(baseSignedOut), true);
  const guest = describeSidebarAccountDock(baseSignedOut);
  assert.ok(guest);
  assert.equal(guest.signedIn, false);
  assert.equal(guest.expired, false);
  assert.equal(guest.title, "登录 Keyline");
  assert.equal(guest.subtitleTone, "muted");
  assert.match(guest.tooltip, /远程访问/);

  const expired = describeSidebarAccountDock({
    ...baseSignedOut,
    sessionEndedReason: "登录凭据已过期",
  });
  assert.ok(expired);
  assert.equal(expired.signedIn, false);
  assert.equal(expired.expired, true);
  assert.equal(expired.title, "重新登录");
  assert.equal(expired.subtitleTone, "warn");
  assert.match(expired.tooltip, /登录凭据已过期/);

  assert.equal(
    shouldShowSidebarAccountDock({
      ...baseSignedOut,
      signedIn: true,
      user: null,
    }),
    false,
  );
  assert.equal(
    describeSidebarAccountDock({
      ...baseSignedOut,
      signedIn: true,
      user: null,
    }),
    null,
  );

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
    platform: "darwin",
    arch: "arm64",
    regionRouting: null,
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

  assert.equal(shouldShowSidebarAccountDock(baseSignedIn), true);

  const onlineSolo = describeSidebarAccountDock(baseSignedIn);
  assert.ok(onlineSolo);
  assert.equal(onlineSolo.signedIn, true);
  assert.equal(onlineSolo.initial, "D");
  assert.equal(onlineSolo.presenceTone, "online");
  assert.equal(onlineSolo.subtitle, "云端已连接");
  assert.equal(onlineSolo.regionLabel, "国内 · 杭州");
  assert.equal(onlineSolo.deviceName, "Mac Studio");

  const renamed = describeSidebarAccountDock({
    ...baseSignedIn,
    devices: [
      { ...baseSignedIn.devices[0], remark: "  家中  " },
      { ...baseSignedIn.devices[0], deviceId: "dev-2", isCurrentDevice: false, remark: "办公室" },
      { ...baseSignedIn.devices[0], deviceId: "dev-3", isCurrentDevice: false, remark: "   " },
    ],
  });
  assert.equal(renamed.deviceName, "家中");
  assert.deepEqual(renamed.onlinePeerNames, ["办公室", "Mac Studio"]);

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
  assert.ok(withPeers);
  assert.equal(withPeers.signedIn, true);
  assert.equal(withPeers.onlinePeerCount, 1);
  assert.deepEqual(withPeers.onlinePeerNames, ["随身 MacBook Air"]);
  assert.equal(withPeers.subtitle, "在线 · 1 台其他电脑");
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
  assert.ok(withApprovals);
  assert.equal(withApprovals.signedIn, true);
  assert.equal(withApprovals.pendingApprovalCount, 1);
  assert.equal(withApprovals.subtitle, "1 项异机审批待处理");
  assert.equal(withApprovals.subtitleTone, "warn");

  const connecting = describeSidebarAccountDock({
    ...baseSignedIn,
    wsStatus: "reconnecting",
  });
  assert.ok(connecting);
  assert.equal(connecting.signedIn, true);
  assert.equal(connecting.presenceTone, "connecting");
  assert.equal(connecting.subtitle, "正在连接云端…");

  const offline = describeSidebarAccountDock({
    ...baseSignedIn,
    wsStatus: "disconnected",
  });
  assert.ok(offline);
  assert.equal(offline.signedIn, true);
  assert.equal(offline.presenceTone, "offline");
  assert.equal(offline.subtitle, "dehui1012@gmail.com");
});

test("SidebarAccountDock renders persistent guest/expired sign-in entry and signed-in popover with quick actions", () => {
  const src = readFileSync(new URL("./SidebarAccountDock.tsx", import.meta.url), "utf8");
  const css = readFileSync(new URL("./sidebar-account-dock.css", import.meta.url), "utf8");
  const shellCss = readFileSync(new URL("./styles/desk-shell.css", import.meta.url), "utf8");
  const windowSrc = readFileSync(new URL("./AgentWorkspaceWindow.tsx", import.meta.url), "utf8");
  const paletteSrc = readFileSync(new URL("./CommandPaletteModal.tsx", import.meta.url), "utf8");

  // Guest and expired sessions render a persistent one-click sign-in dock while null/incomplete snapshots return null
  assert.match(src, /if\s*\(!view\)\s*\{\s*return null;\s*\}/s);
  assert.match(src, /if\s*\(!view\.signedIn\)/);
  assert.match(src, /pp-account-dock is-guest/);
  assert.match(src, /aria-label=\{view\.title\}/);
  assert.match(src, /openKeylineAccountAuthModal/);
  assert.match(windowSrc, /\{showSidebarAccountDock && \(\s*<div className="pp-sidebar-account-slot">/s);
  assert.match(
    windowSrc,
    /section === "settings" && \(!isCloudSignedIn \|\| settingsPage !== "account"\)/,
  );
  assert.match(windowSrc, /onSignIn=\{isTauri\(\) \? \(\) => openRemoteAccessSignIn\(\) : undefined\}/);
  assert.match(windowSrc, /onSuccess:\s*setCloudStatus/);
  assert.match(paletteSrc, /id:\s*"cmd:cloud-sign-in"/);
  assert.match(paletteSrc, /cloudSignedIn,\s*cloudSessionExpired,\s*onOpenCloudSignIn,/);

  // Signed-in popover and layout invariants remain intact
  assert.match(src, /className="pp-account-popover"/);
  assert.match(src, /className="pp-account-dock-anchor"/);
  assert.match(src, /账号与设备/);
  assert.match(src, /余额与用量/);
  assert.match(src, /团队管理/);
  assert.doesNotMatch(src, /云同步设置|增值服务|备份与恢复|我的共享资源|账号与我的设备|权益与用量/);
  assert.doesNotMatch(windowSrc, /<CloudNavigation|servicesActive/);
  assert.match(windowSrc, /onOpenServices=.*setSettingsPage\("services"\)/);
  assert.match(src, /账号与设备.*余额与用量.*团队管理.*使用指南/s);
  assert.match(src, /onOpenGuide\?:/);
  assert.match(src, /pp-account-pop-refresh-btn/);
  assert.match(src, /刷新在线状态/);
  assert.match(src, /再次点击确认退出/);
  assert.match(windowSrc, /className="pp-sidebar-foot-utilities"/);
  assert.match(windowSrc, /<SidebarAccountDock/);

  // Tooltip anchor wrappers must stretch full-width inside sidebar footer grid & account slot
  assert.match(css, /\.pp-account-dock-anchor\s*\{[^}]*width:\s*100%/s);
  assert.match(shellCss, /\.pp-sidebar-foot-utilities\s*>\s*\.keyline-tooltip-anchor\s*\{[^}]*width:\s*100%/s);
  assert.match(shellCss, /\.pp-foot-util-btn\s*\{[^}]*width:\s*100%/s);
  assert.match(shellCss, /\.pp-sidebar-account-slot\s*>\s*\.keyline-tooltip-anchor\s*\{[^}]*width:\s*100%/s);

  // Profile customization modal & avatar rendering hooks
  assert.match(src, /UserProfileModal/);
  assert.match(src, /UserMofliAvatar/);
  assert.match(src, /pp-account-pop-head is-editable/);
  assert.match(src, /pp-account-dock-avatar-img/);
});

test("describeSidebarAccountDock resolves relative cloud avatarUrl against serverUrl", () => {
  const view = describeSidebarAccountDock({
    signedIn: true,
    serverUrl: "https://cn.keyline.ai",
    defaultServerUrl: "https://cn.keyline.ai",
    deviceId: "dev-1",
    deviceName: "MacBook Pro",
    platform: "darwin",
    arch: "arm64",
    user: {
      id: "u1",
      email: "dehui@example.com",
      displayName: "德辉",
      avatarUrl: "/v1/auth/avatars/u1/0123456789abcdef.webp",
      plan: "beta",
      region: "cn-hangzhou",
    },
    regionRouting: null,
    wsStatus: "connected",
    devices: [],
    remotePendingApprovals: [],
    oauthProviders: [],
  });
  assert.ok(view && view.signedIn);
  assert.equal(view.displayName, "德辉");
  assert.equal(view.avatarUrl, "https://cn.keyline.ai/v1/auth/avatars/u1/0123456789abcdef.webp");
});
