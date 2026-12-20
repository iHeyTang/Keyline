import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createMobileSession, mobileDraftKey } from "./mobile/mobile-session.ts";
import { shortComputerName } from "./workstation-presentation.ts";
import { build } from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

const require = createRequire(import.meta.url);
const result = await build({
  stdin: {
    resolveDir: fileURLToPath(new URL(".", import.meta.url)),
    contents: `export { MobileComputerMenu, MobileComputerNotice, MobileComputerStart } from "./mobile/MobileComputerMenu";
               export { desktopComputerMenu, WorkstationBar } from "./WorkstationBar";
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
const { desktopComputerMenu, WorkstationBar, OrgSwitcher, MobileComputerMenu, MobileComputerStart, MobileComputerNotice } = await import(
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

test("desktop browser uses no extra row or computer menu for a single online computer", () => {
  assert.equal(desktopComputerMenu(snapshot, true), undefined);
  assert.equal(bar(snapshot), "");
  const offline = { ...snapshot, workstation: office, offlineRecordsReady: true, devices: [office, browser] };
  assert.equal(desktopComputerMenu(offline, true), undefined);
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
  assert.doesNotMatch(popup({ ...data, workstation: office }, orgs), /Writing|kl-workstation-request/);
  assert.doesNotMatch(popup(snapshot, orgs), /data-computer-switcher/);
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

const renderMobile = (Component, props, tab = "tasks") => renderToStaticMarkup(React.createElement(Component, {
  tab, store: {
    bridge: snapshot, workstations: [home], matters: [], computerLabel: "家里", availableOrganizations: [], workstationOnline: true,
    ...props,
  },
}));

test("mobile roots show a single left title control only when there is a choice", () => {
  assert.equal(renderMobile(MobileComputerMenu, {}), "");
  const two = renderMobile(MobileComputerMenu, { workstations: [home, office] });
  assert.match(two, /m-workstation-trigger/);
  assert.match(two, />家里</);
  assert.match(two, /家里 Mac mini/);
  assert.match(two, /m-computer-pending/);
  const org = { id: "a", name: "摄影" };
  const workspaces = { canSwitchOrganization: true, activeOrg: org, availableOrganizations: [org, { id: "b", name: "旅行" }] };
  const single = renderMobile(MobileComputerMenu, workspaces);
  assert.match(single, /摄影/);
  assert.doesNotMatch(single, /家里|m-computer-pending/);
  const both = renderMobile(MobileComputerMenu, { ...workspaces, workstations: [home, office] });
  assert.equal((both.match(/aria-haspopup="dialog"/g) ?? []).length, 1);
  assert.match(both, /摄影/);
  assert.match(both, /家里/);
});

test("offline and invalid computer states stay explicit and keep teams accessible", () => {
  const offline = { ...snapshot, workstation: office, offlineRecordsReady: true };
  const pending = { bridge: { ...offline, offlineRecordsReady: false } };
  assert.doesNotMatch(renderMobile(MobileComputerNotice, pending), /暂无保存的记录|No saved records/);
  const queued = { bridge: offline, matters: [{ task: { cloudQueued: true } }] };
  assert.match(renderMobile(MobileComputerNotice, queued), /已排队|Queued tasks/);
  assert.match(renderMobile(MobileComputerNotice, { bridge: offline }), /暂无保存的记录|No saved records/);
  assert.match(renderMobile(MobileComputerNotice, { bridge: offline }, "approvals"), /暂不可审批|Approvals paused/);
  const invalid = renderMobile(MobileComputerStart, {
    bridge: { ...snapshot, workstationState: "unavailable", workstation: null },
  });
  assert.match(invalid, /指定的电脑不可用|Computer unavailable/);
  assert.match(invalid, /我的团队|My Teams/);
  assert.match(invalid, /选择电脑|Choose computer/);
});

test("title abbreviations never collapse two distinct computers with the same prefix", () => {
  assert.equal(shortComputerName(office.name, [office, home]), "办公室");
  assert.equal(shortComputerName("Studio PC", [{ name: "Studio PC" }, { name: "Studio Mac mini" }]), "Studio PC");
  assert.equal(shortComputerName("MacBook Pro", [home]), "MacBook Pro");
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
