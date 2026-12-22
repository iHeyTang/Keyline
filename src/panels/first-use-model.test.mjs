import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { FIRST_USE_TOOLS, KEYLINE_RUNTIME_ID } from "../../packages/agent/runtime-catalog.ts";
import { otherComputers } from "../shared/cloud-presentation.ts";
import { localEngines, needsAccountChoice, readBackupFile } from "./first-use-model.ts";

const newUser = { deviceId: "current", devices: [], teamCount: 0 };
const local = { id: "rt:codex", kind: "cli_process", name: "Codex", available: true };
const cloud = { ...local, id: KEYLINE_RUNTIME_ID };

test("only other computers, teams or an incomplete check prompt for a choice", () => {
  assert.equal(needsAccountChoice(newUser), false);
  assert.equal(needsAccountChoice({ ...newUser, syncCount: 3 }), false);
  for (const value of [{ teamCount: 1 }, { devices: null }, { teamCount: null }]) {
    assert.equal(needsAccountChoice({ ...newUser, ...value }), true);
  }
  const account = { ...newUser, devices: [
    { deviceId: "current" }, { deviceId: "phone", platform: "ios-web" },
    { deviceId: "browser", platform: "darwin", capabilities: { isWebClient: true } },
    { deviceId: "phone", platform: "android" }, { deviceId: "here", isCurrentDevice: true },
    { deviceId: "older", platform: "darwin", online: true, lastSeenAt: 2 },
    { deviceId: "later", platform: "linux", online: true, lastSeenAt: 5 },
    { deviceId: "remote", platform: "darwin", online: false }, { deviceId: "web", capabilities: { supportsWorkstation: false } },
  ] };
  assert.deepEqual(otherComputers(account).map(d => d.deviceId), ["later", "older", "remote"]);
  assert.equal(needsAccountChoice(account), true);
  assert.deepEqual(localEngines([cloud, local, { ...local, available: false }]), [local]);
});

test("file chooser delivers both legacy JSON and an intact binary backup", async () => {
  const json = JSON.stringify({ name: "我的资料" });
  assert.deepEqual(await readBackupFile(new File([json], "my.JSON")), { json });
  const bytes = Buffer.alloc(17001, 0xff);
  const backup = await readBackupFile(new File([bytes], "my.keyline-backup"));
  assert.deepEqual(Buffer.from(backup.base64, "base64"), bytes);
});

test("desktop and web welcome keep setup and team management separate from team invitations", async () => {
  const require = createRequire(import.meta.url);
  const result = await build({
    entryPoints: [fileURLToPath(new URL("./FirstUseStage.tsx", import.meta.url))],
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
  const { FirstUseStage } = await import("data:text/javascript;base64," + Buffer.from(result.outputFiles[0].contents).toString("base64"));
  const invitation = /团队邀请|加入团队|team invitation|join a team/i;
  for (const providers of [[], [cloud], [cloud, local, { ...local, id: "rt:claude" }]]) {
    for (const signedIn of [false, true]) {
      const html = renderToStaticMarkup(React.createElement(FirstUseStage, { providers, cloudStatus: { ...newUser, signedIn } }));
      assert.match(html, /欢迎使用 Keyline|Welcome to Keyline/);
      assert.match(html, signedIn ? /继续使用 Keyline|Continue with Keyline/ : /登录 Keyline|Sign in to Keyline/);
      assert.match(html, /使用内置 AI，或打开其他电脑的工作台|Use built-in AI or access another computer/);
      assert.doesNotMatch(html, /确认创建|Confirm creation/);
      assert.match(html, /连接其他 AI 工具|Connect another AI tool/);
      for (const tool of [/WorkBuddy/, /Codex/, /Antigravity/, /TRAE/, /Claude Code/, /豆包工作|Doubao Work/]) {
        assert.match(html, tool);
      }
      const icons = [...html.matchAll(/data-runtime-brand="([^"]+)"[^>]*><image [^>]*href="(data:image\/[^"]+)"/g)];
      assert.deepEqual(icons.map(match => match[1]), FIRST_USE_TOOLS.map(entry => entry.preset));
      assert.equal(new Set(icons.map(match => match[2])).size, FIRST_USE_TOOLS.length);
      assert.doesNotMatch(html, invitation);
      assert.match(html, /导入备份|Import backup/);
      assert.doesNotMatch(html, /云同步|双向同步|workspace_sync_|创建组织|创建你的第一个组织|添加首位伙伴|Create organization/);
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
  const single = renderToStaticMarkup(React.createElement(FirstUseStage, {
    providers: [], legacy: { active, workspaces: [active] },
  }));
  assert.doesNotMatch(single, /My Work|<select/);
  assert.match(single, /工作区设置|Workspace settings/);
  const previousDocument = globalThis.document;
  try {
    globalThis.document = { documentElement: { dataset: { webShell: "true" } } };
    const browser = renderToStaticMarkup(React.createElement(FirstUseStage, {
      providers: [local], cloudStatus: { ...newUser, signedIn: true }, onOpenTeams: () => {},
    }));
    assert.doesNotMatch(browser, invitation);
    assert.match(browser, /团队管理|Manage teams/);
    const inactive = renderToStaticMarkup(React.createElement(FirstUseStage, {
      providers: [], cloudStatus: { ...newUser, signedIn: true, personalCloudEnabled: false }, onOpenTeams: () => {},
    }));
    assert.match(inactive, /个人云服务未开通|Personal cloud is inactive/);
    assert.match(inactive, /团队管理|Manage teams/);
    assert.match(inactive, /查看我的设备|My devices/);
    assert.doesNotMatch(inactive, invitation);
    const noTeam = renderToStaticMarkup(React.createElement(FirstUseStage, {
      providers: [], cloudStatus: { ...newUser, signedIn: true },
    }));
    assert.doesNotMatch(noTeam, invitation);
    assert.match(noTeam, /权益与用量|Benefits &amp; Usage/);
    assert.doesNotMatch(noTeam, /团队管理|Manage teams/);
    assert.match(browser, /查看我的设备|My devices/);
    assert.doesNotMatch(browser, /WorkBuddy|连接其他 AI 工具|Connect another AI tool|导入备份|Import backup/);
  } finally {
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
  }
});
