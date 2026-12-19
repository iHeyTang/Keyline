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
  assert.deepEqual(filterRuntimeProviders(all, "deepseek", "all"), [unavailable]);
  assert.deepEqual(filterRuntimeProviders(all, "deepseek", "ready"), []);
  assert.doesNotMatch(runtimeCapabilityBadges(available)[0].label, /ACP|CLI/);
});

async function loadUi() {
  const require = createRequire(import.meta.url);
  const result = await build({
    stdin: {
      contents: 'export { KeylineAiAccess } from "./KeylineAiAccess.tsx"; export { FirstAgentOnboardingStage } from "./OnboardingFlow.tsx";',
      resolveDir: fileURLToPath(new URL(".", import.meta.url)),
    },
    bundle:true,
    write:false,
    format:"esm",
    platform:"node",
    jsx:"automatic",
    loader: { ".css":"empty" },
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
  const signedOut = html(unavailable, {status:"unauthenticated"});
  assert.match(signedOut, /登录 Keyline|Sign in to Keyline/);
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
    assert.match(page, /DeepSeek Flash/);
    const [builtin, otherEngines] = page.split('<details class="kl-ai-other-engines"');
    assert.doesNotMatch(builtin, /builtin:keyline|未安装|一键安装|Not installed|Install Keyline AI|pp-model-picker-trigger/);
    assert.match(otherEngines, /Codex/);
    const create = page.match(/<button type="submit"[^>]+>/)?.[0];
    assert.ok(create);
    assert.equal(create.includes("disabled"), !provider.available);
  }
});
