import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createMobileSession, mobileDraftKey } from "./mobile/mobile-session.ts";
import { ALL_WORKSTATIONS_ID, shortComputerName, nativeComputerMenu } from "../shared/workstation-presentation.ts";
import { build } from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

const require = createRequire(import.meta.url);
const result = await build({
  stdin: {
    resolveDir: fileURLToPath(new URL(".", import.meta.url)),
    contents: `export { MobileComputerMenu, MobileComputerNotice, MobileComputerStart } from "./mobile/MobileComputerMenu";
               export { MobileMeTab } from "./mobile/MobileMeTab";
               export { desktopComputerMenu, WorkstationBar } from "./WorkstationBar";
               export { TeamHub } from "../panels/TeamHub";
               export { SpaceMembersSection } from "../panels/SpaceCollaborationModal";
               export { OrgSwitcher } from "../panels/OnboardingFlow";`,
  },
  bundle: true, write: false, format: "esm", platform: "node", jsx: "automatic",
  loader: { ".css": "empty", ".svg": "dataurl", ".png": "dataurl" },
  plugins: [{
    name: "ssr-ui",
    setup(ctx) {
      ctx.onResolve({ filter: /^(react|react\/jsx-runtime|react-dom)$/ }, ({ path }) => ({
        path: pathToFileURL(require.resolve(path)).href, external: true,
      }));
    },
  }],
});
const { desktopComputerMenu, WorkstationBar, TeamHub, SpaceMembersSection, OrgSwitcher, MobileComputerMenu, MobileComputerStart, MobileComputerNotice, MobileMeTab } = await import(
  "data:text/javascript;base64," + Buffer.from(result.outputFiles[0].contents).toString("base64")
);
const home = { deviceId: "home", name: "家里 Mac mini", platform: "darwin", online: true };
const office = { deviceId: "office", name: "办公室 MacBook Pro", platform: "darwin", online: false, lastSeenAt: 1764100000000 };
const browser = { deviceId: "web", name: "Browser", platform: "web", online: true };
const snapshot = {
  devices: [home, browser], workstationState: "selected", workstation: home,
  approvalDeviceIds: new Set(["office"]),
};
const bar = data => renderToStaticMarkup(React.createElement(WorkstationBar, { snapshot: data }));
const popup = (data, organizations) => renderToStaticMarkup(React.createElement(OrgSwitcher, {
  computerMenu: desktopComputerMenu(data, true), onManageComputers: () => {}, organizations, activeOrg: organizations[0], open: true,
}));

const legacy = { id: "old", name: "个人空间", slug: "gerenkongjian" };
const localStatus = {
  deviceId: home.deviceId, deviceName: home.name, signedIn: true, wsStatus: "connected",
  devices: [{ ...home, isCurrentDevice: true }], remotePendingApprovals: [],
};
const renderLocal = (status, organizations = [legacy], open = true) => renderToStaticMarkup(
  React.createElement(OrgSwitcher, {
    computerMenu: nativeComputerMenu(status, () => {}), onManageComputers: () => {},
    organizations, activeOrg: organizations[0], open,
  }),
);

test("one native computer keeps the same title and menu as web, even with one legacy workspace", () => {
  const trigger = renderLocal(localStatus, [legacy], false);
  assert.match(trigger, /data-computer-switcher="true"/);
  assert.match(trigger, /data-online="true"/);
  assert.match(trigger, />家里 Mac mini</);
  assert.doesNotMatch(trigger, /个人空间/);
  const single = renderLocal(localStatus);
  assert.equal((single.match(/data-computer-id="home"/g) ?? []).length, 1);
  assert.match(single, /本机|This computer/);
  assert.match(single, /管理设备|Manage devices/);
  assert.doesNotMatch(single, /个人空间|本机工作区|Local workspace|工作区设置|Workspace settings/);
  assert.equal(nativeComputerMenu(localStatus, () => {}).shortName, desktopComputerMenu(snapshot, true).shortName);
});

test("native device remarks survive reconnects, clear on sign-out and never block local workspace switching", () => {
  const labeled = { ...localStatus, devices: [{ ...home, remark: "书房电脑" }] };
  assert.match(renderLocal(labeled, [legacy], false), />书房电脑</);
  assert.match(renderLocal(labeled), /家里 Mac mini/);
  const offline = { ...labeled, wsStatus: "reconnecting" };
  assert.match(renderLocal(offline), /正在重连|Reconnecting/);
  assert.match(renderLocal(offline), /data-online="false"/);
  assert.match(renderLocal(offline), /书房电脑/);
  const signedOut = { ...labeled, signedIn: false, devices: [...labeled.devices, office] };
  assert.doesNotMatch(renderLocal(signedOut), /书房电脑|办公室|data-online="true"/);
  assert.match(renderLocal(signedOut), />家里 Mac mini</);
  assert.match(renderLocal(null, [], false), /本机|This computer/);
  assert.match(renderLocal({ ...localStatus, devices: [] }), />家里 Mac mini</);
  for (const state of [offline, signedOut, localStatus]) {
    const multiple = renderLocal(state, [legacy, { id: "other", name: "Studio" }]);
    assert.match(multiple, /本机工作区|Local workspace/);
    assert.match(multiple, /Studio/);
    assert.match(multiple, /工作区设置|Workspace settings/);
    assert.doesNotMatch(multiple, /删除|Delete/);
  }
});

test("native selection defaults to All computers when peers exist, opens peers, and keeps local switchable", () => {
  const opened = [];
  const scopes = [];
  const data = {
    ...localStatus, devices: [browser, office, home, { ...office, deviceId: "phone", platform: "ios" }],
    remotePendingApprovals: [{ requestDeviceId: office.deviceId }],
  };
  const menu = nativeComputerMenu(data, d => opened.push(d), undefined, {
    activeScope: "all",
    selectScope: s => scopes.push(s),
  });
  assert.deepEqual(menu.options.map(d => d.deviceId), ["home", "office"]);
  assert.equal(menu.supportsAllOption, true);
  assert.equal(menu.activeId, "__all__");
  assert.match(menu.shortName, /全部设备|All computers/);
  for (const id of ["home", "web", "phone", "missing", "office"]) menu.select(id);
  assert.deepEqual(scopes, ["local"]);
  assert.deepEqual(opened, [office]);
  const view = renderLocal(data);
  assert.match(view, /data-computer-id="__all__"/);
  assert.match(view, /kl-workstation-request/);
  assert.match(view, /办公室 MacBook Pro/);
  assert.doesNotMatch(view, /Browser/);
});

test("an empty team directory accepts invitations inline with creation below, and keeps retries separate", () => {
  const view = props => renderToStaticMarkup(React.createElement(TeamHub, { teams: [], current: "", ...props }));
  const dialog = view({ onClose() {} });
  assert.match(dialog, /kl-team-compact/);
  assert.match(dialog, /class="kl-team-close"/);
  assert.match(dialog, /id="kl-team-invite".*?class="kl-team-join" disabled="".*?class="kl-team-create"/);
  assert.doesNotMatch(dialog, /<footer|刷新团队|Refresh teams|No teams yet|还没有团队/);
  const mobile = view({});
  assert.match(mobile, /id="kl-team-invite"/);
  assert.doesNotMatch(mobile, /<dialog|kl-team-close/);
  assert.doesNotMatch(view({ loading: true }), /kl-team-invite|kl-team-create/);
  const error = view({ error: "offline" });
  assert.match(error, /role="alert".*offline.*(重试|Retry)/);
  assert.doesNotMatch(error, /kl-team-invite/);
});

test("team management opens on membership with shared resources independent of billing", () => {
  const teams = [{ id: "lab", name: "Lab", myRole: "owner", memberCount: 2, templateCount: 7 }];
  const view = props => renderToStaticMarkup(React.createElement(TeamHub, { teams, current: "lab", ...props }));
  const detail = view();
  assert.match(detail, /aria-pressed="true"[^>]*>(成员与权限|Members &amp; access)/);
  assert.match(detail, /aria-pressed="false"[^>]*>(共享视图|Shared views)/);
  assert.match(detail, /生成邀请链接|Invite Link/);
  assert.doesNotMatch(detail, /共享文件|>Files</);
  assert.equal((detail.match(/aria-pressed=/g) ?? []).length, 3);
  assert.doesNotMatch(detail, /席位|套餐|[Ss]eats|[Pp]lans/);
  assert.doesNotMatch(detail, /团队中转|Team transfer|团队容量|team storage/);
  const list = view({current: ""});
  assert.match(list, /2 人|2 members/);
  assert.doesNotMatch(list, /7 项资源|7 resources/);
  const oldTab = view({initialTab: "plan", personalSharing: true});
  assert.match(oldTab, /aria-pressed="true"[^>]*>(成员与权限|Members &amp; access)/);
  assert.doesNotMatch(oldTab, /团队编号|Team ID|席位|套餐|[Ss]eats|[Pp]lans/);
  assert.match(oldTab, /归分享者所有|Members own what they share/);
  const membership = personalSharing => renderToStaticMarkup(React.createElement(SpaceMembersSection, {
    cloudSignedIn: true, personalSharing, organization: { id: "lab", cloudSpaceId: "lab", cloudSpaceRole: "member" },
  }));
  assert.match(membership(true), /归分享者所有|Members own what they share/);
  assert.doesNotMatch(membership(false), /归分享者所有|Members own what they share/);
  assert.doesNotMatch(membership(true), /生成邀请链接|Invite Link/);
});

test("desktop shows even a single computer in the existing switcher without an extra row", () => {
  assert.equal(desktopComputerMenu(snapshot, true).shortName, home.name);
  assert.equal(desktopComputerMenu(snapshot, true).openInitially, false);
  assert.match(popup(snapshot, []), /data-computer-id="home"/);
  assert.equal(bar(snapshot), "");
  const offline = { ...snapshot, workstation: office, offlineRecordsReady: true, devices: [office, browser] };
  assert.equal(desktopComputerMenu(offline, true).shortName, office.name);
  assert.match(bar(offline), /办公室 MacBook Pro/);
  assert.match(bar(offline), /实时连接|connect live/);
  assert.doesNotMatch(bar(offline), /上次记录|Saved |暂无保存的记录|No saved records/);
});

test("desktop browser shares one menu between computers and the selected computer's workspaces", () => {
  const data = { ...snapshot, devices: [home, office, browser] };
  const orgs = [{ id: "a", name: "Design" }, { id: "b", name: "Writing" }];
  const html = popup(data, orgs);
  assert.equal(bar(data), "");
  assert.equal((html.match(/aria-haspopup="menu"/g) ?? []).length, 1);
  assert.equal((html.match(/data-computer-id=/g) ?? []).length, 3);
  assert.match(html, /data-computer-id="__all__"/);
  assert.match(html, /家里 Mac mini/);
  assert.match(html, /办公室 MacBook Pro/);
  assert.doesNotMatch(html, /Browser/);
  assert.match(html, /kl-workstation-request/);
  assert.match(html, /有待审批|Pending approval/);
  assert.match(html, /Writing/);
  assert.match(html, /管理设备|Manage devices/);
  const sameName = popup({ ...data, devices: [home, { ...office, name: home.name, deviceId: "office-1234" }] }, orgs);
  assert.match(sameName, / · 1234/);
  assert.doesNotMatch(popup(data, [{ id: "a", slug: "personal", name: "Default" }]), /Default/);
  assert.doesNotMatch(popup(data, [{ id: "legacy", slug: "gerenkongjian", name: "个人空间" }]), /个人空间/);
  assert.doesNotMatch(popup({ ...data, workstation: office }, orgs), /Writing|kl-workstation-request/);
  assert.match(popup(snapshot, orgs), /data-computer-switcher/);
});

test("desktop browser defaults to all devices without forcing a picker and keeps unavailable targets explicit", () => {
  const allDevices = { ...snapshot, workstation: null, workstationState: "all", devices: [home, office] };
  assert.equal(desktopComputerMenu(allDevices, true).openInitially, false);
  assert.equal(desktopComputerMenu(allDevices, true).activeId, "__all__");
  assert.equal(bar(allDevices), "");
  assert.match(popup(allDevices, []), /data-computer-id="__all__"/);
  const invalid = { ...allDevices, workstationState: "unavailable", devices: [home] };
  assert.equal(desktopComputerMenu(invalid, true).activeId, undefined);
  assert.match(popup(invalid, []), /data-computer-id="home"/);
  for (const state of ["none", "error", "unsupported", "unavailable"]) {
    const data = { ...invalid, workstationState: state, devices: [] };
    assert.equal(desktopComputerMenu(data, true), undefined);
    assert.match(bar(data), /刷新|Refresh/);
  }
});

const renderMobile = (Component, props, tab = "tasks", extra = {}) => renderToStaticMarkup(React.createElement(Component, {
  ...extra,
  tab, store: {
    bridge: snapshot, workstations: [home], matters: [], computerLabel: "家里", availableOrganizations: [], workstationOnline: true,
    ...props,
  },
}));

test("inactive personal cloud keeps local work, team membership and free receiving", () => {
  const menu = nativeComputerMenu({
    ...localStatus, personalCloudEnabled: false, devices: [home, office],
    remotePendingApprovals: [{ requestDeviceId: office.deviceId }],
  }, () => assert.fail("Remote access must not start"));
  assert.deepEqual(menu.options.map(device => device.deviceId), ["home"]);
  assert.equal(menu.approvalDeviceIds.size, 0);
  menu.select(office.deviceId);
  const inactive = { ...snapshot, personalCloudEnabled: false, workstation: null, workstationState: "inactive" };
  assert.equal(desktopComputerMenu(inactive, true), undefined);
  assert.equal(bar(inactive), "");
  const panel = renderMobile(MobileComputerStart, { bridge: inactive }, "tasks", { onTeams() {} });
  assert.match(panel, /个人云服务未开通|Personal cloud is inactive/);
  assert.match(panel, /权益与用量|Benefits &amp; Usage/);
  assert.match(panel, /团队管理|Manage teams/);
  assert.doesNotMatch(panel, /选择电脑|Choose computer|电脑离线|Computer offline/);
  const hub = renderToStaticMarkup(React.createElement(TeamHub, { teams: [], current: "", canShare: false }));
  assert.match(hub, /免费接收|for free/);
  assert.match(hub, /kl-team-invite.*kl-team-create/);
});

test("mobile roots identify the current computer even when it is the only one", () => {
  assert.equal(renderMobile(MobileComputerMenu, { bridge: { ...snapshot, workstation: null } }), "");
  const only = renderMobile(MobileComputerMenu, { computerLabel: home.name });
  assert.match(only, /m-workstation-trigger/);
  assert.match(only, /m-live-dot/);
  assert.match(only, />家里 Mac mini</);
  assert.doesNotMatch(only, /m-computer-pending/);
  assert.match(renderMobile(MobileComputerMenu, { bridge: { ...snapshot, workstation: office }, workstations: [office] }), /m-live-dot is-off/);
  const two = renderMobile(MobileComputerMenu, { workstations: [home, office] });
  assert.match(two, /m-workstation-trigger/);
  assert.match(two, />家里</);
  assert.match(two, /家里 Mac mini/);
  assert.match(two, /m-computer-pending/);
  const org = { id: "a", name: "摄影" };
  const workspaces = { canSwitchOrganization: true, activeOrg: org, availableOrganizations: [org, { id: "b", name: "旅行" }] };
  const single = renderMobile(MobileComputerMenu, workspaces);
  assert.match(single, /摄影/);
  assert.match(single, /家里/);
  assert.doesNotMatch(single, /m-computer-pending/);
  const both = renderMobile(MobileComputerMenu, { ...workspaces, workstations: [home, office] });
  assert.equal((both.match(/aria-haspopup="dialog"/g) ?? []).length, 1);
  assert.match(both, /摄影/);
  assert.match(both, /家里/);
});

test("mobile Me offers team management before joining a team and shows the count after joining", () => {
  const me = (teamCount, capabilities) => renderMobile(MobileMeTab, { workstations: [], bridge: { ...snapshot, meta: { capabilities } } }, "me", {
    teamCount, installGuide: { isStandalone: true },
  });
  const personal = me(0);
  assert.match(personal, /权益与用量|Benefits &amp; Usage/);
  assert.doesNotMatch(personal, /我的共享资源|My Shared Resources/);
  assert.doesNotMatch(me(0, ["team_relay.v1"]), /我的共享资源|My Shared Resources/);
  assert.match(me(0, ["personal_sharing.v1"]), /(?:权益与用量|Benefits &amp; Usage).*?(?:我的共享资源|My Shared Resources).*?(?:团队管理|Manage teams)/);
  assert.match(personal, /设备管理|Devices/);
  assert.match(personal, /团队管理|Manage teams/);
  assert.doesNotMatch(personal, /增值服务|Add-on Services|m-cell-value">0</);
  assert.match(me(2), /(?:权益与用量|Benefits &amp; Usage).*?(?:团队管理|Manage teams).*?m-cell-value">2<.*?(?:设备管理|Devices)/);
});

test("offline and invalid computer states stay explicit and keep cloud services accessible", () => {
  const offline = { ...snapshot, workstation: office, offlineRecordsReady: true };
  assert.match(renderMobile(MobileComputerNotice, { bridge: offline }), /电脑离线.*实时连接|Computer offline.*connect live/);
  assert.match(renderMobile(MobileComputerNotice, { bridge: offline }, "approvals"), /电脑离线.*处理审批|Computer offline.*approvals/);
  assert.doesNotMatch(renderMobile(MobileComputerNotice, { bridge: offline }), /已排队|Queued tasks|暂无保存的记录|No saved records/);
  const unavailable = {
    bridge: { ...snapshot, workstationState: "unavailable", workstation: null },
  };
  const invalid = renderMobile(MobileComputerStart, unavailable);
  assert.match(invalid, /指定的电脑不可用|Computer unavailable/);
  assert.match(invalid, /权益与用量|Benefits &amp; Usage/);
  assert.doesNotMatch(invalid, /团队管理|Manage teams/);
  assert.match(invalid, /选择电脑|Choose computer/);
  assert.match(renderMobile(MobileComputerStart, unavailable, "tasks", { onTeams() {} }), /团队管理|Manage teams/);
});

test("title abbreviations never collapse two distinct computers with the same prefix", () => {
  assert.equal(shortComputerName(office, [office, home]), "办公室");
  assert.equal(shortComputerName({ name: "Studio PC" }, [{ name: "Studio PC" }, { name: "Studio Mac mini" }]), "Studio PC");
  assert.equal(shortComputerName({ name: "MacBook Pro" }, [home]), "MacBook Pro");
});

test("draft slots are isolated per login, device, workspace and composer", () => {
  const session = createMobileSession();
  const key = mobileDraftKey("office", "work", "chat", "12");
  session.drafts.set(key, { text: "office draft", attachments: [] });
  assert.equal(session.drafts.get(key).text, "office draft");
  assert.equal(createMobileSession().drafts.has(key), false);
  assert.equal(session.drafts.has(mobileDraftKey("home", "work", "chat", "12")), false);
  assert.equal(session.drafts.has(mobileDraftKey("office", "other", "chat", "12")), false);
  assert.equal(session.drafts.has(mobileDraftKey("office", "work", "task", "12")), false);
});

test("explicit computer labels take priority, preserve model suffixes and leave the original name in the menu", () => {
  const labeled = { ...home, remark: "剪辑 Mac mini" };
  const data = { ...snapshot, workstation: labeled, devices: [labeled, office, browser] };
  const label = shortComputerName(labeled, data.devices);
  assert.equal(label, labeled.remark);
  assert.equal(desktopComputerMenu(data, false).shortName, label);
  const html = popup(data, []);
  assert.match(html, /剪辑 Mac mini/);
  assert.match(html, /家里 Mac mini/);
  assert.match(renderMobile(MobileComputerMenu, { bridge: data, workstations: [labeled], computerLabel: label }), />剪辑 Mac mini</);
  assert.match(popup({ ...data, devices: [labeled, { ...office, deviceId: "other-4321", remark: labeled.remark }] }, []), /4321/);
  assert.equal(shortComputerName(home, [home, { ...office, remark: "家里" }]), home.name);
});

test("freeRemoteAccess keeps peer computers and remote approval badges available even without Personal Cloud", () => {
  const opened = [];
  const menu = nativeComputerMenu({
    ...localStatus,
    personalCloudEnabled: false,
    freeRemoteAccess: true,
    devices: [home, office],
    remotePendingApprovals: [{ requestDeviceId: office.deviceId }],
  }, d => opened.push(d));
  assert.deepEqual(menu.options.map(device => device.deviceId), ["home", "office"]);
  assert.deepEqual([...menu.approvalDeviceIds], [office.deviceId]);
  menu.select(office.deviceId);
  assert.deepEqual(opened, [office]);
});

test("OrgSwitcher surfaces direct remote-access sign-in action when signed out and highlights expired sessions", () => {
  const signedOut = { ...localStatus, signedIn: false, devices: [] };
  const guestMenu = renderToStaticMarkup(React.createElement(OrgSwitcher, {
    computerMenu: nativeComputerMenu(signedOut, () => {}),
    onManageComputers: () => {},
    onSignIn: () => {},
    organizations: [legacy],
    activeOrg: legacy,
    open: true,
  }));
  assert.match(guestMenu, /pp-org-popover-signin/);
  assert.match(guestMenu, /登录开启远程访问|Sign in for remote access/);
  assert.doesNotMatch(guestMenu, /管理设备|Manage devices/);
  assert.doesNotMatch(guestMenu, /data-expired="true"/);
  assert.doesNotMatch(guestMenu, /data-attention="true"/);

  const expiredMenu = renderToStaticMarkup(React.createElement(OrgSwitcher, {
    computerMenu: nativeComputerMenu(signedOut, () => {}),
    onManageComputers: () => {},
    onSignIn: () => {},
    sessionEndedReason: "登录凭据已失效",
    organizations: [legacy],
    activeOrg: legacy,
    open: true,
  }));
  assert.match(expiredMenu, /data-expired="true"/);
  assert.match(expiredMenu, /data-attention="true"/);
  assert.match(expiredMenu, /pp-org-popover-signin is-expired/);
  assert.match(expiredMenu, /重新登录以恢复远程访问|Sign in again for remote access/);

  const signedInMenu = renderToStaticMarkup(React.createElement(OrgSwitcher, {
    computerMenu: nativeComputerMenu(localStatus, () => {}),
    onManageComputers: () => {},
    onSignIn: () => {},
    organizations: [legacy],
    activeOrg: legacy,
    open: true,
  }));
  assert.doesNotMatch(signedInMenu, /pp-org-popover-signin/);
  assert.match(signedInMenu, /管理设备|Manage devices/);
  assert.match(signedInMenu, /data-placement="down"/);
  assert.doesNotMatch(signedInMenu, /data-attention="true"/);

  const upwardRemoteMenu = renderToStaticMarkup(React.createElement(OrgSwitcher, {
    computerMenu: {
      ...nativeComputerMenu(localStatus, () => {}),
      localId: "d-local",
      activeId: "d-remote",
      options: [
        { deviceId: "d-local", name: "MacBook Pro", remark: "", online: true, lastSeenAt: 0 },
        { deviceId: "d-remote", name: "Mac Studio", remark: "公司主机", online: true, lastSeenAt: 0 },
      ],
    },
    organizations: [legacy],
    activeOrg: legacy,
    open: true,
    popoverPlacement: "up",
  }));
  assert.match(upwardRemoteMenu, /data-placement="up"/);
  assert.match(upwardRemoteMenu, /data-remote="true"/);
  assert.match(upwardRemoteMenu, /data-attention="true"/);

  const allOfflineMenu = renderToStaticMarkup(React.createElement(OrgSwitcher, {
    computerMenu: {
      ...nativeComputerMenu(localStatus, () => {}),
      localId: "d-local",
      activeId: ALL_WORKSTATIONS_ID,
      supportsAllOption: true,
      onlineCount: 0,
      options: [
        { deviceId: "d-local", name: "MacBook Pro", remark: "", online: false, lastSeenAt: 0 },
        { deviceId: "d-remote", name: "Mac Studio", remark: "公司主机", online: false, lastSeenAt: 0 },
      ],
    },
    organizations: [legacy],
    activeOrg: legacy,
    open: false,
    popoverPlacement: "up",
  }));
  assert.match(allOfflineMenu, /data-attention="true"/);

  const pendingApprovalMenu = renderToStaticMarkup(React.createElement(OrgSwitcher, {
    computerMenu: {
      ...nativeComputerMenu(localStatus, () => {}),
      localId: "d-local",
      activeId: ALL_WORKSTATIONS_ID,
      supportsAllOption: true,
      onlineCount: 2,
      approvalDeviceIds: new Set(["d-remote"]),
      options: [
        { deviceId: "d-local", name: "MacBook Pro", remark: "", online: true, lastSeenAt: 0 },
        { deviceId: "d-remote", name: "Mac Studio", remark: "公司主机", online: true, lastSeenAt: 0 },
      ],
    },
    organizations: [legacy],
    activeOrg: legacy,
    open: false,
    popoverPlacement: "up",
  }));
  assert.match(pendingApprovalMenu, /data-attention="true"/);

  const footerIconQuiet = renderToStaticMarkup(React.createElement(OrgSwitcher, {
    computerMenu: {
      ...nativeComputerMenu(localStatus, () => {}),
      localId: "d-local",
      activeId: ALL_WORKSTATIONS_ID,
      supportsAllOption: true,
      onlineCount: 2,
      options: [
        { deviceId: "d-local", name: "MacBook Pro", remark: "", online: true, lastSeenAt: 0 },
        { deviceId: "d-remote", name: "Mac Studio", remark: "公司主机", online: true, lastSeenAt: 0 },
      ],
    },
    organizations: [legacy],
    activeOrg: legacy,
    open: false,
    popoverPlacement: "up",
    triggerVariant: "icon",
  }));
  assert.match(footerIconQuiet, /data-variant="icon"/);
  assert.match(footerIconQuiet, /data-placement="up"/);
  assert.match(footerIconQuiet, /pp-org-switcher-device-icon/);
  assert.match(footerIconQuiet, /keyline-tooltip/);
  assert.match(footerIconQuiet, /全部设备 · 2\/2 台在线|All computers · 2\/2 online/);
  assert.doesNotMatch(footerIconQuiet, /pp-org-switcher-name/);
  assert.doesNotMatch(footerIconQuiet, /data-attention="true"/);

  const footerIconAttentionOpen = renderToStaticMarkup(React.createElement(OrgSwitcher, {
    computerMenu: {
      ...nativeComputerMenu(localStatus, () => {}),
      localId: "d-local",
      activeId: ALL_WORKSTATIONS_ID,
      supportsAllOption: true,
      onlineCount: 2,
      approvalDeviceIds: new Set(["d-remote"]),
      options: [
        { deviceId: "d-local", name: "MacBook Pro", remark: "", online: true, lastSeenAt: 0 },
        { deviceId: "d-remote", name: "Mac Studio", remark: "公司主机", online: true, lastSeenAt: 0 },
      ],
    },
    organizations: [legacy],
    activeOrg: legacy,
    open: true,
    popoverPlacement: "up",
    triggerVariant: "icon",
  }));
  assert.match(footerIconAttentionOpen, /data-variant="icon"/);
  assert.match(footerIconAttentionOpen, /data-open="true"/);
  assert.match(footerIconAttentionOpen, /data-request="true"/);
  assert.match(footerIconAttentionOpen, /data-attention="true"/);
  assert.match(footerIconAttentionOpen, /pp-org-popover/);
  assert.match(footerIconAttentionOpen, /keyline-tooltip-anchor/);
});
