import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readEntitlements } from "../../packages/agent/service-entitlements.ts";
import { searchSettings } from "./settings-navigation.ts";

const require = createRequire(import.meta.url);
const buildResult = await build({
  entryPoints: [fileURLToPath(new URL("./ServiceSettings.tsx", import.meta.url))],
  bundle: true, write: false, format: "esm", platform: "node", jsx: "automatic", loader: { ".css": "empty" },
  plugins: [{
    name: "ssr-services",
    setup(ctx) {
      ctx.onResolve({filter: /^(react|react\/jsx-runtime|react-dom)$/}, ({path}) => ({
        path: pathToFileURL(require.resolve(path)).href, external: true,
      }));
    },
  }],
});
const { ServiceOverview, servicesAdminUrl } = await import("data:text/javascript;base64," +
  Buffer.from(buildResult.outputFiles[0].contents).toString("base64"));

const serverUrl = "https://cloud.test:8443/path?example=1";
const identity = () => ({ userId: "user", serverUrl });
const plan = {
  id: "p", version: 1, kind: "ai", name: "Daily", description: "Sample description",
  priceFen: 1234, durationDays: 7, active: true, limits: { dailyTokens: 987654321 },
};
const now = Date.now();
const summary = {
  ok: true, account: { id: "user", email: "sample@example.invalid" }, isAdmin: false,
  ai: { enabled: true, remainingPercent: 94.5, resetsAt: now + 86400000, packRemainingPercent: 36 },
  cloud: { storageMB: null, usedBytes: 3145728, retentionDays: 6 },
  teams: [{id:"space", name:"Lab", role:"owner", seats:12, usedSeats:4, hubItems:null, usedHubItems:5}],
  plans: [plan, {...plan, id:"paused", active:false, name:"Paused"}],
  grants: ["active","expired","revoked"].map((status,i) => ({
    id:status, status, subjectId:"user", plan:{...plan, name:"Snapshot-"+status, active:false},
    startsAt:now-60000, expiresAt:i===1 ? now : now+86400000,
  })),
};
const html = result => renderToStaticMarkup(React.createElement(ServiceOverview, { result, busy: false }));
const page = overrides => html({ state:"ready", serverUrl, summary:{...summary,...overrides} });

test("account navigation and sign-in, upgrade and retry states", () => {
  for (const query of ["增值服务", "Add-on Services", "席位"]) assert.equal(searchSettings(query, "zh-CN")[0].page, "services");
  assert.match(html(undefined), /正在读取|Loading/);
  assert.match(html({state:"signedOut"}), /登录 Keyline|Sign in to Keyline/);
  assert.match(html({state:"unsupported"}), /暂不支持|does not support/);
  assert.match(html({state:"upgrade"}), /更新 Keyline|Update Keyline/);
  assert.match(html({state:"error"}), /检查网络|Check your connection/);
});

test("summary shows only the combined percent, effective grants and published plans", () => {
  const view = page();
  assert.match(view, /94.5%/);
  assert.match(view, /3 MiB \/ (不限|Unlimited)/);
  assert.match(view, /4 \/ 12/);
  assert.match(view, /5 \/ (不限|Unlimited)/);
  assert.match(view, /Snapshot-active/);
  assert.match(view, /Sample description/);
  assert.match(view, /12\.34/);
  assert.doesNotMatch(view, /987|36%|Snapshot-expired|Snapshot-revoked|Paused|Manage services|管理增值服务|Token|Buy now|立即购买/);
  const empty = page({teams:[],plans:[],grants:[],ai:{...summary.ai,enabled:false},cloud:{...summary.cloud,storageMB:0}});
  assert.match(empty, /未开通 AI|AI is disabled/);
  assert.match(empty, /未开通附件中转|File transfer is disabled/);
  assert.match(empty, /加入协作空间|Join a space/);
  assert.doesNotMatch(empty, /94.5%|Snapshot-/);
});

test("official admin link opens the protected origin without forwarding any login parameters", () => {
  const official = "https://keyline.iheytang.com";
  const protectedUrl = "https://ai.keyline.iheytang.com/admin/services";
  assert.equal(servicesAdminUrl(official), protectedUrl);
  assert.equal(servicesAdminUrl(official + ":443/app?source=desktop#login"), protectedUrl);
  const view = isAdmin => html({ state:"ready", serverUrl:official, summary:{...summary,isAdmin,adminUrl:protectedUrl} });
  assert.match(view(true), /管理增值服务|Manage services/);
  for (const value of [false, undefined, "false"]) assert.doesNotMatch(view(value), /管理增值服务|Manage services/);
});

test("self-hosted admin links stay on the actual HTTP origin and ignore server-supplied links", () => {
  assert.equal(servicesAdminUrl(serverUrl), "https://cloud.test:8443/admin/services");
  for (const origin of ["https://keyline.iheytang.com.example.org", "https://keyline.iheytang.com:8443", "http://localhost:8787"]) {
    assert.equal(servicesAdminUrl(origin + "/app"), origin + "/admin/services");
  }
  assert.equal(servicesAdminUrl("file:///unexpected"), undefined);
  assert.match(page({isAdmin:true,adminUrl:"https://wrong.invalid"}), /管理增值服务|Manage services/);
  assert.doesNotMatch(page({adminUrl:"/admin/services"}), /管理增值服务|Manage services/);
});

test("entitlements gate missing sessions and capabilities, and reject stale account results", async () => {
  const unused = () => assert.fail("should not request");
  assert.equal((await readEntitlements(() => ({serverUrl}), true, unused)).state, "signedOut");
  assert.equal((await readEntitlements(identity, false, unused)).state, "unsupported");
  let current = identity();
  const changed = await readEntitlements(() => current, true, async () => {
    current = { ...current, userId:"different" };
    return summary;
  });
  assert.deepEqual(changed, {state:"error"});
  const success = await readEntitlements(identity, true, async path => {
    assert.equal(path, "/v1/entitlements");
    return summary;
  });
  assert.equal(success.state,"ready");
  for (const [status,state] of [[401,"signedOut"],[404,"unsupported"],[426,"upgrade"],[500,"error"]]) {
    assert.deepEqual(await readEntitlements(identity,true,async () => { throw {status}; }), {state});
  }
});
