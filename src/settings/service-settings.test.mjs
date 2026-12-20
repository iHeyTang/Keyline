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
const { ServiceOverview } = await import("data:text/javascript;base64," +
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
  cloud: { storageMB: null, usedBytes: 3145728, retentionDays: 6, hubItems: null, usedHubItems: 5 },
  teams: [{id:"space", name:"Lab", role:"owner", seats:12, usedSeats:4, hubItems:56, usedHubItems:11}],
  plans: [plan, {...plan, id:"paused", active:false, name:"Paused"}],
  grants: ["active","expired","revoked"].map((status,i) => ({
    id:status, status, subjectId:"user", plan:{...plan, name:"Snapshot-"+status, active:false},
    startsAt:now-60000, expiresAt:i===1 ? now : now+86400000,
  })),
};
const html = (result, props) => renderToStaticMarkup(React.createElement(ServiceOverview, { result, busy: false, ...props }));
const page = (overrides, props) => html({ state:"ready", serverUrl, summary:{...summary,...overrides} }, props);

test("account navigation and sign-in, upgrade and retry states", () => {
  for (const query of ["云服务", "Cloud services", "增值服务", "Add-on Services", "席位", "团队协作", "我的团队", "团队管理", "私有发布", "Manage teams"]) {
    assert.equal(searchSettings(query, "zh-CN")[0].page, "services");
    assert.equal(searchSettings(query, "en-US")[0].label, "Cloud services");
  }
  for (const query of ["本机工作区", "个人空间", "Local workspace"]) {
    const [hit] = searchSettings(query, "zh-CN");
    assert.deepEqual([hit.page, hit.target], ["general", "local-workspace"]);
  }
  assert.match(html(undefined), /正在读取|Loading/);
  assert.match(html({state:"signedOut"}), /登录 Keyline|Sign in to Keyline/);
  assert.match(html({state:"unsupported"}), /暂不支持|does not support/);
  assert.match(html({state:"upgrade"}), /更新 Keyline|Update Keyline/);
  assert.match(html({state:"error"}), /检查网络|Check your connection/);
});

test("team seats are reachable from cloud services before joining a team or signing in", () => {
  const nav = { onOpenTeams() {} };
  const signedOut = html({state:"signedOut"}, nav);
  assert.match(signedOut, /登录 Keyline 账号|Sign in to Keyline/);
  for (const view of [signedOut, page({teams:[]}, nav)]) {
    assert.match(view, /团队席位|Team seats/);
    assert.match(view, /创建或加入团队|Create or join a team/);
    assert.doesNotMatch(view, /团队管理|Manage teams/);
  }
  assert.match(page({}, nav), /团队管理|Manage teams/);
  assert.match(html({state:"error"}, nav), /团队管理|Manage teams/);
});

test("a team's plan page keeps that team's usage and grants without exposing unrelated offers", () => {
  const nav = { teamId:"space", onBackToTeam() {}, onOpenTeams() {} };
  const teamPlan = {...plan, id:"team-plan", kind:"team", name:"Team Plus", limits:{seats:20}};
  const grants = ["space", "other"].map(subjectId => ({
    ...summary.grants[0], id:subjectId, subjectId, plan:{...teamPlan, name:"Active-"+subjectId},
  }));
  const view = page({
    teams:[...summary.teams, {...summary.teams[0], id:"other", name:"Other team"}],
    grants:[...summary.grants, ...grants, {...summary.grants[0], subjectId:"space"}],
    plans:[...summary.plans, teamPlan],
  }, nav);
  assert.match(view, /返回团队|Back to team/);
  assert.match(view, /Lab/);
  assert.match(view, /团队编号|Team ID/);
  assert.match(view, />space<\/span>/);
  assert.match(view, /4 \/ 12/);
  assert.match(view, /Active-space/);
  assert.match(view, /Team Plus/);
  assert.match(view, /开通或升级|activate or upgrade/);
  assert.doesNotMatch(view, /Active-other|Other team|Snapshot-active|Daily|94.5%|3 MiB|团队管理|Manage teams|套餐说明|Plan details/);
  for (const unavailable of [page({teams:[]}, nav), html({state:"error"}, nav), html(undefined, nav)]) {
    assert.match(unavailable, /返回团队|Back to team/);
    assert.doesNotMatch(unavailable, /94.5%|3 MiB|Daily|Snapshot-active/);
  }
  assert.match(page({teams:[]}, nav), /已无法访问这个团队|team is no longer available/);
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
  assert.doesNotMatch(empty, /94.5%|Snapshot-/);
  assert.doesNotMatch(empty, /团队用量|Team usage/);
});

test("only personal storage and publication allowances are offered, legacy grants retain their seats", () => {
  const teams = [{...summary.teams[0], teamStorageMB:256, teamUsedBytes:8388608, teamRetentionDays:11}];
  const old = {...plan, kind:"team", name:"Legacy", limits:{seats:3,hubItems:10,teamStorageMB:1024,teamRetentionDays:14}};
  const cloud = {...plan, id:"cloud", kind:"cloud", name:"Cloud", limits:{storageMB:128,retentionDays:9,hubItems:40}};
  const view = page({teams, plans:[old, cloud], grants:[{...summary.grants[0],subjectId:"space",plan:old}]});
  assert.match(view, /共用个人容量|use your storage/);
  assert.match(view, /多个团队只计一次|multiple teams counts once/);
  assert.match(view, /我的共享资源|My Shared Resources/);
  assert.doesNotMatch(view, /<details[^>]* open=""/);
  assert.match(page({}, { resourceRequest: {} }), /<details[^>]* open=""[^>]*data-settings-target="personal-files"/);
  assert.match(view, /3 MiB \/ (不限|Unlimited)/);
  assert.match(view, /5 \/ (不限|Unlimited)/);
  assert.doesNotMatch(view, /11 \/ 56|8 MiB \/ 256 MiB|团队中转|Team transfer|1 GiB|14 天|14 days/);
  const [granted, options] = view.split('class="service-catalog"');
  assert.match(granted, /Legacy/);
  assert.match(granted, /3 个成员席位|3 member seats/);
  assert.doesNotMatch(options, /Legacy/);
  assert.match(options, /40 项私有发布|40 private publications/);
  assert.match(page({cloud:{...summary.cloud,hubItems:12}}), /5 \/ 12/);
  const previous = page({teams,cloud:{storageMB:null,usedBytes:3145728,retentionDays:6}});
  assert.doesNotMatch(previous, /私有发布|Private publications|11 \/ 56|共用个人容量|use your storage|我的共享资源|My Shared Resources/);
  assert.match(previous, /3 MiB \/ (不限|Unlimited)/);
  assert.match(previous, /4 \/ 12/);
});

test("each personal bundle has one price and expiry for AI and cloud, including an unlisted snapshot", () => {
  const bundle = {
    ...plan, kind:"bundle", id:"bundle", name:"Flexible plan", priceFen:2571, durationDays:43,
    limits:{ storageMB:1536, retentionDays:11, packTokens:123456789, hubItems:25 },
  };
  const snapshot = {
    ...bundle, version:1, active:false, name:"Earlier plan", priceFen:1983,
    limits:{ storageMB:768, retentionDays:8, dailyTokens:87654321 },
  };
  const grant = { ...summary.grants[0], plan:snapshot, subjectName:"private-account-name" };
  const view = page({plans:[bundle, {...snapshot,name:"Off shelf"}], grants:[grant], teams:[]});
  const [active, catalog] = view.split('class="service-catalog"');
  assert.equal(active.match(/Earlier plan/g)?.length, 1);
  assert.equal(active.match(/19\.83/g)?.length, 1);
  assert.equal(active.match(/到期|Expires/g)?.length, 1);
  assert.match(active, /Keyline AI · (每日额度|Daily allowance)/);
  assert.match(active, /(个人云服务|Personal cloud) · 768 MiB · (附件保留 8 天|Files retained for 8 days)/);
  assert.equal(catalog.match(/Flexible plan/g)?.length, 1);
  assert.equal(catalog.match(/25\.71/g)?.length, 1);
  assert.match(catalog, /个人组合套餐|Personal bundles/);
  assert.match(catalog, /43 天|43 days/);
  assert.match(catalog, /Keyline AI · (一次性加量包|One-time boost)/);
  assert.match(catalog, /(个人云服务|Personal cloud) · 1\.5 GiB · (25 项私有发布|25 private publications) · (附件保留 11 天|Files retained for 11 days)/);
  assert.doesNotMatch(view, /123456789|87654321|Token|private-account-name|Off shelf|Manage services|管理增值服务/);
  const expired = page({plans:[], grants:[{...grant,expiresAt:now}]});
  assert.doesNotMatch(expired, /Earlier plan|19\.83/);
});

test("unknown service kinds are skipped instead of being labelled as collaboration", () => {
  const unknown = {...plan, kind:"future", name:"Future entitlement"};
  assert.doesNotMatch(page({plans:[unknown],grants:[{...summary.grants[0],plan:unknown}]}), /Future entitlement/);
});

test("plan details use only the official public URL without client parameters or referrers", () => {
  const render = serverUrl => html({ state:"ready", serverUrl, summary });
  const official = render("https://keyline.iheytang.com/app/?settings=services#private");
  assert.match(official, /套餐说明|Plan details/);
  assert.match(official, /href="https:\/\/keyline\.iheytang\.com\/services" target="_blank" rel="noopener noreferrer"/);
  assert.doesNotMatch(official, /#private|settings=services|admin\/services/);
  for (const host of [serverUrl, "https://keyline.iheytang.com.example.org", "https://keyline.iheytang.com:8443", "http://keyline.iheytang.com", "bad-url"]) {
    assert.doesNotMatch(render(host), /套餐说明|Plan details|keyline\.iheytang\.com/);
  }
});

test("personal benefits never offer service administration, even for legacy admin replies", () => {
  for (const origin of [serverUrl, "https://keyline.iheytang.com"]) {
    const view = html({
      state: "ready", serverUrl: origin, summary: { ...summary, isAdmin: true, adminUrl: "/admin/services" },
    });
    assert.match(view, /94.5%/);
    assert.match(view, /刷新|Refresh/);
    assert.doesNotMatch(view, /管理增值服务|Manage services|admin\/services/);
  }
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
    assert.equal(path, "/v1/entitlements?bundles=1");
    return summary;
  });
  assert.equal(success.state,"ready");
  for (const [status,state] of [[401,"signedOut"],[404,"unsupported"],[426,"upgrade"],[500,"error"]]) {
    assert.deepEqual(await readEntitlements(identity,true,async () => { throw {status}; }), {state});
  }
});
