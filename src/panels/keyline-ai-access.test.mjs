import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { KEYLINE_RUNTIME } from "../../packages/agent/runtime-catalog.ts";
import {
  filterRuntimeProviders,
  onboardingRuntimeId,
  runtimeCapabilityBadges,
  selectVisibleRuntimeProviders,
} from "./runtime-provider-picker.ts";

const available = { ...KEYLINE_RUNTIME, available: true };
const unavailable = { ...available, available: false };
const cloudVersionDetails = [
  "云端版本暂不支持 AI",
  "当前连接的云端服务版本暂不支持「Keyline AI」，请升级云端服务后重试。",
];
const external = Array.from({ length: 8 }, (_, i) => ({
  id: "rt:local-" + i, name: "Local " + i, kind: "cli_process", available: true,
}));

test("onboarding keeps the built-in engine visible without replacing a usable CLI or losing an overflow selection", () => {
  const all = [...external, unavailable];
  const { visible, overflowCount } = selectVisibleRuntimeProviders(all, external[7].id);
  assert.equal(visible[0].id, KEYLINE_RUNTIME.id);
  assert.equal(visible.at(-1).id, external[7].id);
  assert.equal(visible.length + overflowCount, all.length);
  assert.equal(onboardingRuntimeId([available, ...external]), external[0].id);
  assert.equal(onboardingRuntimeId([{...external[0], available:false}, unavailable]), KEYLINE_RUNTIME.id);
  assert.deepEqual(filterRuntimeProviders(all, "内置", "all"), [unavailable]);
  assert.deepEqual(filterRuntimeProviders(all, "云端", "ready"), []);
  assert.doesNotMatch(runtimeCapabilityBadges(available)[0].label, /ACP|CLI/);
});

async function loadUi() {
  const require = createRequire(import.meta.url);
  const result = await build({
    stdin: {
      contents: 'export { KeylineAiAccess } from "./KeylineAiAccess.tsx"; export { KeylineRuntimePanel } from "../settings/KeylineRuntimePanel.tsx"; export { FirstAgentOnboardingStage } from "./OnboardingFlow.tsx";',
      resolveDir: fileURLToPath(new URL(".", import.meta.url)),
    },
    bundle:true,
    write:false,
    format:"esm",
    platform:"node",
    jsx:"automatic",
    loader: { ".css": "empty", ".svg": "dataurl", ".png": "dataurl" },
    plugins: [{
      name:"ssr-ui",
      setup(ctx) {
        ctx.onResolve({filter:/^(react|react\/jsx-runtime|react-dom)$/}, ({path}) => ({
          path:pathToFileURL(require.resolve(path)).href, external:true,
        }));
      },
    }],
  });
  return import("data:text/javascript;base64," + Buffer.from(result.outputFiles[0].contents).toString("base64"));
}

test("Keyline AI uses the account flow for sign-in and shows service details when disabled", async () => {
  const { KeylineAiAccess, FirstAgentOnboardingStage } = await loadUi();
  const html = (provider, auth) => renderToStaticMarkup(React.createElement(KeylineAiAccess, {provider, auth}));
  const signedOut = html(unavailable, {status:"unauthenticated", detail:cloudVersionDetails[0]});
  assert.match(signedOut, /登录 Keyline|Sign in to Keyline/);
  assert.match(signedOut, /登录后查看额度|Sign in to view quota/);
  const offline = html(unavailable, {status:"unknown", detail:"暂时无法连接云端"});
  assert.match(offline, /暂时无法连接云端|Cloud unavailable/);
  for (const detail of cloudVersionDetails) {
    const access = html(unavailable, {status:"unknown", detail});
    assert.match(access, /Keyline Cloud/);
    assert.match(access, /重新检查|Check again/);
    assert.doesNotMatch(access, /role="status"|云端版本|云端服务版本|Cloud update required/);
  }
  const disabled = html(unavailable, {status:"unknown", detail:"AI_DISABLED"});
  assert.match(disabled, /AI_DISABLED/);
  assert.match(disabled, /重新检查|Check again/);
  assert.doesNotMatch(disabled, /登录 Keyline|Sign in to Keyline/);
  for (const provider of [available,unavailable]) {
    const page = renderToStaticMarkup(React.createElement(FirstAgentOnboardingStage, {
      providers: [provider],
      organization:{id:"sample",name:"Sample"},
    }));
    assert.match(page, /Keyline AI/);
    assert.match(page, /Keyline Cloud/);
    assert.doesNotMatch(page, /DeepSeek Flash/);
    const [builtin, otherEngines] = page.split('<details class="kl-ai-other-engines"');
    assert.doesNotMatch(builtin, /builtin:keyline|未安装|一键安装|Not installed|Install Keyline AI/);
    assert.equal(builtin.includes("pp-model-picker-trigger"), provider.available);
    assert.match(otherEngines, /Codex/);
    const create = page.match(/<button type="submit"[^>]+>/)?.[0];
    assert.ok(create);
    assert.equal(create.includes("disabled"), !provider.available);
  }
});

test("Built-in settings show one shared percentage and run counts without exposing cloud models", async () => {
  const { KeylineRuntimePanel } = await loadUi();
  const modelCatalog = { cloudDefault: "v", models: [{ id: "v", displayName: "Vista" }, { id: "t", displayName: "Text" }] };
  const quota = {
    coverage: "live_quota", modelCatalog, localUsage: { todayRuns: 3, monthRuns: 9 },
    windows: [{ id: "daily-tokens", used: 55, remaining: 945, limit: 1000, remainingPercent: 94.5 }],
    todayModelRequests: 101,
  };
  const render = (props = {}) => renderToStaticMarkup(React.createElement(KeylineRuntimePanel,
    { provider: available, quota, busy: false, resetText: "08:00", ...props }));
  const ready = render();
  assert.match(ready, /class="rt-quota-row-pct"[^>]*>94\.5%<\/span>/);
  assert.match(ready, /aria-valuenow="94\.5"/);
  assert.match(ready, /刷新额度|Refresh quota/);
  assert.doesNotMatch(ready, /945|1,?000|已用 55|55 used|Token|Vista|<select|rt-ai-model/);
  assert.match(ready, /今日模型请求 101 次|Model requests today 101/);
  assert.match(ready, /今日 3 次|Today 3/);
  assert.match(ready, /本月 9 次|This month 9/);
  assert.match(ready, /08:00/);
  const weekly = resetsAt => render({ quota: { ...quota, windows: [{ ...quota.windows[0], id: "weekly-tokens", resetsAt }] } });
  assert.match(weekly(null), /首次使用后每 7 天重置|Resets every 7 days from first use/);
  assert.doesNotMatch(weekly(null), /08:00|1970|今日剩余额度|Remaining quota today/);
  const period = weekly(new Date(2030,0,21,16,33).valueOf());
  assert.match(period, /下次为 [^<]*21[^<]*:33|Next reset [^<]*21[^<]*:33/);
  assert.match(period, /本周期剩余额度|Remaining quota this period/);
  assert.match(period, /94\.5%/);
  assert.doesNotMatch(ready, /请求已用完|请求详情|额度已用完|Limit reached|DeepSeek|无需安装|手动输入/);
  assert.equal(ready.match(/role="meter"/g)?.length, 1);
  const empty = render({quota:{...quota, limitReached:true, windows:[{...quota.windows[0], used:1000, remaining:0, remainingPercent:0}]}});
  assert.match(empty, /额度已用完|Limit reached/);
  assert.match(empty, /data-tone="danger">0%<\/span>/);
  const full = render({quota:{...quota,
    modelCatalog:{cloudDefault:"deepseek-flash",models:[{id:"deepseek-flash",displayName:"DeepSeek Flash"}]},
    windows:[{...quota.windows[0], used:0, remaining:300000, limit:300000, remainingPercent:100}],
  }});
  assert.match(full, />100%<\/span>/);
  assert.doesNotMatch(full, /300,?000|已用 0|0 used|deepseek|Token|rt-ai-model/i);
  const retired = render({quota:{...quota, modelCatalog:{...modelCatalog, preferredModel:"retired"}}});
  assert.equal(retired, ready);
  for (const detail of cloudVersionDetails) {
    const old = render({ provider:unavailable, auth:{status:"unknown", detail} });
    assert.match(old, /重新检查|Check again/);
    assert.doesNotMatch(old, /kl-ai-access-copy|role="status"|云端版本|云端服务版本|Cloud update required|请升级/);
    assert.doesNotMatch(old, /101|Vista|额度已用完|Limit reached/);
  }
});

test("Built-in settings display prepaid compute balance cleanly without legacy trial or jargon", async () => {
  const { KeylineRuntimePanel } = await loadUi();
  const baseQuota = {
    coverage: "live_quota",
    modelCatalog: { cloudDefault: "v", models: [{ id: "v", displayName: "Vista" }] },
    localUsage: { todayRuns: 2, monthRuns: 8 },
    windows: [{ id: "weekly-tokens", used: 0, remaining: 50_000_000, limit: 50_000_000, remainingPercent: 100 }],
    prepaid: {
      balanceTokens: 50_000_000, balanceCny: 50,
      paidTokens: 40_000_000, paidCny: 40,
      bonusTokens: 10_000_000, bonusCny: 10,
      expiringBonusTokens: 0, nextBonusExpiresAt: null,
    },
    freeAllowance: {
      enabled: true, limitTokens: 200_000, usedTokens: 50_000, remainingTokens: 150_000,
      remainingPercent: 75, resetPeriodDays: 7, resetsAt: null,
    },
  };
  const render = (patch = {}) => renderToStaticMarkup(React.createElement(KeylineRuntimePanel, {
    provider: available, quota: { ...baseQuota, ...patch }, busy: false, resetText: "08:00",
  }));
  const withTrial = render();
  assert.match(withTrial, /class="rt-ai-balance"/);
  assert.match(withTrial, />(余额|Balance)<\/span>/);
  assert.match(withTrial, /¥50\.00/);
  assert.match(withTrial, /¥40\.00/);
  assert.match(withTrial, /¥10\.00/);
  assert.doesNotMatch(withTrial, /Vista|Token|余额不足|Low balance|免费体验额度|Free trial|role="meter"|rt-ai-counter|永久有效|按量计费|Never expires|Pay as you go|算力|Compute/i);

  const paidPlusExpiringBonus = render({
    prepaid: {
      ...baseQuota.prepaid,
      expiringBonusTokens: 10_000_000,
      nextBonusExpiresAt: Date.now() + 5 * 86_400_000,
    },
  });
  assert.match(paidPlusExpiringBonus, /¥50\.00/);
  assert.match(paidPlusExpiringBonus, /¥40\.00/);
  assert.match(paidPlusExpiringBonus, /¥10\.00/);
  assert.match(paidPlusExpiringBonus, /到期|expires/i);

  const paidOnly = render({
    prepaid: {
      balanceTokens: 1_860_000, balanceCny: 1.86, paidTokens: 1_860_000, paidCny: 1.86,
      bonusTokens: 0, bonusCny: 0, expiringBonusTokens: 0, nextBonusExpiresAt: null,
    },
    freeAllowance: {
      enabled: false, limitTokens: 0, usedTokens: 0, remainingTokens: 0,
      remainingPercent: 0, resetPeriodDays: 7, resetsAt: null,
    },
  });
  assert.match(paidOnly, /class="rt-ai-balance"/);
  assert.match(paidOnly, />(余额|Balance)<\/span>/);
  assert.match(paidOnly, /¥1\.86/);
  assert.doesNotMatch(paidOnly, /rt-ai-balance-meta|rt-ai-counter|算力|Compute|永久有效|按量计费|Never expires|Pay as you go|余额不足|Low balance/i);

  const noTrialExhausted = render({
    prepaid: {
      balanceTokens: 0, balanceCny: 0, paidTokens: 0, paidCny: 0,
      bonusTokens: 0, bonusCny: 0, expiringBonusTokens: 0, nextBonusExpiresAt: null,
    },
    freeAllowance: {
      enabled: false, limitTokens: 0, usedTokens: 0, remainingTokens: 0,
      remainingPercent: 0, resetPeriodDays: 7, resetsAt: null,
    },
  });
  assert.match(noTrialExhausted, /class="rt-ai-balance-value" data-tone="danger">¥0\.00<\/strong>/);
  assert.match(noTrialExhausted, /余额不足|Low balance/);
  assert.doesNotMatch(noTrialExhausted, /role="meter"|rt-ai-balance-meta|永久有效|按量计费|Never expires|Pay as you go/);

  const bonusOnly = render({
    prepaid: {
      balanceTokens: 5_000_000, balanceCny: 5, paidTokens: 0, paidCny: 0,
      bonusTokens: 5_000_000, bonusCny: 5, expiringBonusTokens: 5_000_000,
      nextBonusExpiresAt: Date.now() + 7 * 86_400_000,
    },
    freeAllowance: {
      enabled: false, limitTokens: 0, usedTokens: 0, remainingTokens: 0,
      remainingPercent: 0, resetPeriodDays: 7, resetsAt: null,
    },
  });
  assert.match(bonusOnly, /¥5\.00/);
  assert.match(bonusOnly, /赠送额度|Bonus/);
  assert.match(bonusOnly, /到期|Expires/);
  assert.doesNotMatch(bonusOnly, /role="meter"|余额不足|Low balance|免费体验额度|Free trial|永久有效|按量计费|Never expires|Pay as you go/);

  const bonusPermanent = render({
    prepaid: {
      balanceTokens: 5_000_000, balanceCny: 5, paidTokens: 0, paidCny: 0,
      bonusTokens: 5_000_000, bonusCny: 5, expiringBonusTokens: 0,
      nextBonusExpiresAt: null,
    },
    freeAllowance: {
      enabled: false, limitTokens: 0, usedTokens: 0, remainingTokens: 0,
      remainingPercent: 0, resetPeriodDays: 7, resetsAt: null,
    },
  });
  assert.match(bonusPermanent, /¥5\.00/);
  assert.match(bonusPermanent, /赠送额度|Bonus credit/);
  assert.doesNotMatch(bonusPermanent, /到期|Expires|永久有效|按量计费/);
});
