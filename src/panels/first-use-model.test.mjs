import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { KEYLINE_RUNTIME_ID } from "../../packages/agent/runtime-catalog.ts";
import { activateSync, localEngines, needsAccountChoice, otherComputers, readBackupFile } from "./first-use-model.ts";

const newUser = { deviceId: "current", devices: [], syncCount: 0, teamCount: 0 };
const local = { id: "rt:codex", kind: "cli_process", name: "Codex", available: true };
const cloud = { ...local, id: KEYLINE_RUNTIME_ID };

test("new account, existing work, teams and unavailable sync data follow separate paths", () => {
  assert.equal(needsAccountChoice(newUser), false);
  for (const value of [{ syncCount: 1 }, { teamCount: 1 }, { devices: null }, { syncCount: null }, { teamCount: null }]) {
    assert.equal(needsAccountChoice({ ...newUser, ...value }), true);
  }
  const account = { ...newUser, devices: [
    { deviceId: "current" }, { deviceId: "phone", platform: "ios-web" },
    { deviceId: "remote", platform: "darwin", online: false }, { deviceId: "web", capabilities: { supportsWorkstation: false } },
  ] };
  assert.deepEqual(otherComputers(account).map(d => d.deviceId), ["remote"]);
  assert.equal(needsAccountChoice(account), true);
  assert.deepEqual(localEngines([cloud, local, { ...local, available: false }]), [local]);
});

test("folder setup never enables sync for a blank folder, and rolls back on a failed first pull", async () => {
  const old = { provider: "none", syncFolderPath: "" };
  const calls = [];
  let devices = 0;
  const rpc = async (method, args) => {
    calls.push([method, args]);
    if (method === "workspace_sync_config_get") return old;
    if (method === "workspace_sync_test_connection") return { ok: true, deviceCount: devices };
    if (method === "workspace_sync_run") return { ok: false, message: "not synced" };
  };
  assert.ok((await activateSync(rpc, "/sync")).noBackup);
  assert.equal(calls.length, 2);
  devices = 1;
  await assert.rejects(activateSync(rpc, "/sync"), /not synced/);
  assert.deepEqual(calls.at(-1), ["workspace_sync_config_update", { config: old }]);
  assert.deepEqual(calls.at(-2), ["workspace_sync_run", { action: "pull" }]);
  assert.equal(calls.at(-3)[1].config.syncSecrets, false);
  assert.equal(calls.at(-3)[1].config.preventAutomationDoubleRun, true);
});

test("file chooser delivers both legacy JSON and an intact binary backup", async () => {
  const json = JSON.stringify({ name: "我的资料" });
  assert.deepEqual(await readBackupFile(new File([json], "my.JSON")), { json });
  const bytes = Buffer.alloc(17001, 0xff);
  const backup = await readBackupFile(new File([bytes], "my.keyline-backup"));
  assert.deepEqual(Buffer.from(backup.base64, "base64"), bytes);
});

test("one first screen for every account, with local-only choices and invitation entry visible", async () => {
  const require = createRequire(import.meta.url);
  const result = await build({
    entryPoints: [fileURLToPath(new URL("./FirstUseStage.tsx", import.meta.url))],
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
  const { FirstUseStage } = await import("data:text/javascript;base64," + Buffer.from(result.outputFiles[0].contents).toString("base64"));
  for (const providers of [[], [cloud], [cloud, local, { ...local, id: "rt:claude" }]]) {
    for (const signedIn of [false, true]) {
      const html = renderToStaticMarkup(React.createElement(FirstUseStage, { providers, cloudStatus: { ...newUser, signedIn } }));
      assert.match(html, /欢迎使用 Keyline|Welcome to Keyline/);
      assert.match(html, /选择本机 CLI|Choose a local CLI/);
      assert.match(html, /我有团队邀请|I have a team invitation/);
      assert.match(html, /导入备份|Import backup/);
      assert.doesNotMatch(html, /创建组织|创建你的第一个组织|添加首位伙伴|Create organization/);
      if (providers.length > 1) assert.match(html, /已发现 2 个|2 found/);
    }
  }
  const active = { id: "one", name: "My Work" };
  const legacy = renderToStaticMarkup(React.createElement(FirstUseStage, {
    providers: [], legacy: { active, workspaces: [active, { id: "two", name: "Personal" }] },
    onResumeCreation: () => {},
  }));
  assert.match(legacy, /切换已有工作区|Switch existing workspace/);
  assert.match(legacy, /管理「My Work」|Manage My Work/);
  assert.match(legacy, /继续创建伙伴|Resume partner creation/);
  const previousDocument = globalThis.document;
  try {
    globalThis.document = { documentElement: { dataset: { webShell: "true" } } };
    const browser = renderToStaticMarkup(React.createElement(FirstUseStage, {
      providers: [local], cloudStatus: { ...newUser, signedIn: true }, onOpenTeams: () => {},
    }));
    assert.match(browser, /我有团队邀请|I have a team invitation/);
    assert.match(browser, /我的团队|My teams/);
    assert.match(browser, /查看我的设备|My devices/);
    assert.doesNotMatch(browser, /本机 CLI|local CLI|导入备份|Import backup/);
  } finally {
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
  }
});
