import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createMobileSession, mobileDraftKey } from "./mobile/mobile-session.ts";
import { shortComputerName, nativeComputerMenu } from "../shared/workstation-presentation.ts";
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
               export { CloudNavigation } from "../panels/CloudNavigation";
               export { OrgSwitcher } from "../panels/OnboardingFlow";`,
  },
  bundle: true, write: false, format: "esm", platform: "node", jsx: "automatic",
  loader: { ".css": "empty", ".svg": "dataurl" },
  plugins: [{
    name: "ssr-ui",
    setup(ctx) {
      ctx.onResolve({ filter: /^(react|react\/jsx-runtime|react-dom)$/ }, ({ path }) => ({
        path: pathToFileURL(require.resolve(path)).href, external: true,
      }));
    },
  }],
});
const { desktopComputerMenu, WorkstationBar, CloudNavigation, OrgSwitcher, MobileComputerMenu, MobileComputerStart, MobileComputerNotice, MobileMeTab } = await import(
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

test("native selection only opens other computers and keeps the local host selected", () => {
  const opened = [];
  const data = {
    ...localStatus, devices: [browser, office, home, { ...office, deviceId: "phone", platform: "ios" }],
    remotePendingApprovals: [{ requestDeviceId: office.deviceId }],
  };
  const menu = nativeComputerMenu(data, d => opened.push(d));
  assert.deepEqual(menu.options.map(d => d.deviceId), ["home", "office"]);
  assert.equal(menu.shortName, desktopComputerMenu({ ...snapshot, devices: data.devices }, true).shortName);
  for (const id of ["home", "web", "phone", "missing", "office"]) menu.select(id);
  assert.deepEqual(opened, [office]);
  assert.equal(menu.activeId, "home");
  const view = renderLocal(data);
  assert.match(view, /kl-workstation-request/);
  assert.match(view, /办公室 MacBook Pro/);
  assert.doesNotMatch(view, /Browser/);
});

test("team membership controls the footer independently of the current computer", () => {
  for (const teamCount of [0, 1, 3]) {
    const footer = renderToStaticMarkup(React.createElement(CloudNavigation, {
      teamCount, servicesActive: true, teamsOpen: false,
    }));
    assert.match(footer, /云服务|Cloud services/);
    assert.equal((footer.match(/aria-current="page"/g) ?? []).length, 1);
    assert.equal(/我的团队|My teams/.test(footer), teamCount > 0);
    assert.equal(footer.includes("<small>" + teamCount + "</small>"), teamCount > 0);
  }
});

test("desktop shows even a single computer in the existing switcher without an extra row", () => {
  assert.equal(desktopComputerMenu(snapshot, true).shortName, home.name);
  assert.equal(desktopComputerMenu(snapshot, true).openInitially, false);
  assert.match(popup(snapshot, []), /data-computer-id="home"/);
  assert.equal(bar(snapshot), "");
  const offline = { ...snapshot, workstation: office, offlineRecordsReady: true, devices: [office, browser] };
  assert.equal(desktopComputerMenu(offline, true).shortName, office.name);
  assert.match(bar(offline), /办公室 MacBook Pro/);
  assert.doesNotMatch(bar({ ...offline, offlineRecordsReady: false }), /暂无保存的记录|No saved records/);
  assert.match(bar(offline), /暂无保存的记录|No saved records/);
  assert.match(bar({ ...offline, lastRecordAt: office.lastSeenAt }), /上次记录|Saved /);
});

test("desktop browser shares one menu between computers and the selected computer's workspaces", () => {
  const data = { ...snapshot, devices: [home, office, browser] };
  const orgs = [{ id: "a", name: "Design" }, { id: "b", name: "Writing" }];
  const html = popup(data, orgs);
  assert.equal(bar(data), "");
  assert.equal((html.match(/aria-haspopup="menu"/g) ?? []).length, 1);
  assert.equal((html.match(/data-computer-id=/g) ?? []).length, 2);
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

test("desktop browser keeps unavailable targets explicit and team invitations independent", () => {
  const choosing = { ...snapshot, workstation: null, workstationState: "choose", devices: [home, office] };
  assert.equal(desktopComputerMenu(choosing, true).openInitially, true);
  assert.equal(desktopComputerMenu(choosing, false).openInitially, false);
  const invalid = { ...choosing, workstationState: "unavailable", devices: [home] };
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

test("mobile Me keeps cloud services and devices available and only shows joined teams", () => {
  const me = teamCount => renderMobile(MobileMeTab, { workstations: [] }, "me", {
    teamCount, installGuide: { isStandalone: true },
  });
  const personal = me(0);
  assert.match(personal, /云服务|Cloud services/);
  assert.match(personal, /设备管理|Devices/);
  assert.doesNotMatch(personal, /增值服务|Add-on Services|我的团队|My teams/);
  assert.match(me(2), /(?:云服务|Cloud services).*?(?:我的团队|My teams).*?m-cell-value">2<.*?(?:设备管理|Devices)/);
});

test("offline and invalid computer states stay explicit and keep cloud services accessible", () => {
  const offline = { ...snapshot, workstation: office, offlineRecordsReady: true };
  const pending = { bridge: { ...offline, offlineRecordsReady: false } };
  assert.doesNotMatch(renderMobile(MobileComputerNotice, pending), /暂无保存的记录|No saved records/);
  const queued = { bridge: offline, matters: [{ task: { cloudQueued: true } }] };
  assert.match(renderMobile(MobileComputerNotice, queued), /已排队|Queued tasks/);
  assert.match(renderMobile(MobileComputerNotice, { bridge: offline }), /暂无保存的记录|No saved records/);
  assert.match(renderMobile(MobileComputerNotice, { bridge: offline }, "approvals"), /暂不可审批|Approvals paused/);
  const unavailable = {
    bridge: { ...snapshot, workstationState: "unavailable", workstation: null },
  };
  const invalid = renderMobile(MobileComputerStart, unavailable);
  assert.match(invalid, /指定的电脑不可用|Computer unavailable/);
  assert.match(invalid, /云服务|Cloud services/);
  assert.doesNotMatch(invalid, /我的团队|My teams/);
  assert.match(invalid, /选择电脑|Choose computer/);
  assert.match(renderMobile(MobileComputerStart, unavailable, "tasks", { onTeams() {} }), /我的团队|My teams/);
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
