import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { transformSync } from "esbuild";
import * as jsx from "react/jsx-runtime";
import * as codebuddyAuthConfig from "../../packages/agent/codebuddy-auth-config.ts";
import * as catalog from "../../packages/agent/runtime-catalog.ts";
import * as partner from "../../packages/agent/first-partner.ts";
import * as cloud from "../shared/cloud-presentation.ts";
import * as runtimeProbe from "../shared/runtime-probe.ts";
import { trFor } from "../shared/i18n.ts";
import * as model from "./first-use-model.ts";
import * as picker from "./runtime-provider-picker.ts";

const cli = { id: "rt:codex", kind: "cli_process", name: "Codex CLI", preset: "codex", available: true };
const remote = { deviceId: "office", name: "Office Mac", platform: "darwin", online: true };
const tick = () => new Promise(resolve => setImmediate(resolve));

// Exercise the stage and card callbacks together without a webview or real sign-in.
function mount({ devices = [], quota = 50, auth = "authenticated", runtimes = [cli], available = true, override } = {}) {
  let cursor = 0;
  const slots = [], saved = [], opened = [], ready = [], calls = [];
  const hooks = {
    useRef(value) { return slots[cursor++] ??= { current: value }; },
    useState(value) {
      const i = cursor++;
      if (!(i in slots)) slots[i] = typeof value === "function" ? value() : value;
      return [slots[i], next => { slots[i] = typeof next === "function" ? next(slots[i]) : next; }];
    },
    useCallback: fn => fn, useMemo: fn => fn(),
    useEffect(fn, deps) {
      const previous = slots[cursor];
      slots[cursor++] = deps;
      if (!previous || deps.some((d, i) => d !== previous[i])) fn();
    },
  };
  async function invoke(command, payload = {}) {
    const { method, args } = command === "agent_workspace_rpc" ? payload : { method: command, args: payload };
    calls.push({ method, args });
    if (override && method in override) return override[method](args);
    switch (method) {
      case "runtime_discover": return [...runtimes];
      case "runtime_install_start": {
        const entry = catalog.RUNTIME_CATALOG_BY_PRESET.get(args.preset);
        runtimes.push({ ...entry, available: true });
        return { jobId: "install", providerId: entry.id, status: "succeeded" };
      }
      case "runtime_probe": return [{ provider: { ...runtimes.find(p => p.id === args.providerId), available }, probe: { available } }];
      case "runtime_login_start": return { jobId: "login", status: "running", opensBrowser: true, authUrl: "https://example.com" };
      case "runtime_login_status": auth = "authenticated"; return { jobId: "login", status: "succeeded" };
      case "runtime_slot_update": {
        const target = runtimes.find(p => p.id === args.providerId);
        const envPatch = args.envPatch && typeof args.envPatch === "object" ? args.envPatch : {};
        const nextEnv = { ...(target?.config?.env ?? {}) };
        for (const [k, v] of Object.entries(envPatch)) {
          if (v === null) delete nextEnv[k];
          else nextEnv[k] = v;
        }
        const updated = { ...(target ?? { id: args.providerId, available: true }), config: { ...(target?.config ?? {}), env: nextEnv } };
        const idx = runtimes.findIndex(p => p.id === args.providerId);
        if (idx >= 0) runtimes[idx] = updated;
        if (nextEnv.CODEBUDDY_API_KEY || nextEnv.CODEBUDDY_AUTH_TOKEN) auth = "authenticated";
        return updated;
      }
      case "agent_runtime_open_url": return null;
      case "first_use_account": return { userId: "me", deviceId: "here", devices, teamCount: 0 };
      case "cloud_entitlements_get": return { state: "ready", summary: { ai: { remainingPercent: quota } } };
      case "runtime_auth_status": return [{ providerId: args.providerId, status: auth }];
      case "first_use_begin": saved.push(structuredClone(args)); return { orgId: "home", agentId: "new" };
      default: throw Error(method);
    }
  }
  const props = {
    providers: [...runtimes], cloudStatus: { signedIn: false },
    onSettings() { assert.fail("Tool setup must stay inside the welcome flow"); },
    onOpenDevice: d => opened.push(d.deviceId), onReady: result => ready.push(result.agentId),
  };
  const stubs = {
    react: hooks, "react/jsx-runtime": jsx, "@tauri-apps/api/core": { invoke },
    "../../packages/agent/codebuddy-auth-config.ts": codebuddyAuthConfig,
    "../../packages/agent/runtime-catalog.ts": catalog, "../../packages/agent/first-partner.ts": partner,
    "./first-use-model": model, "./runtime-provider-picker": picker, "../shared/cloud-presentation": cloud,
    "../shared/runtime-probe": runtimeProbe,
    "../shared/i18n": { useI18n: () => ({ locale: "zh-CN", tr: trFor.bind(null, "zh-CN") }) },
    "./PartnerAvatar": { PartnerAvatar: "img" }, "./RuntimeEngineIcon": { RuntimeEngineIcon: "svg" },
    "../shared/AccountAuthModal": { openKeylineAccountAuthModal({ onSuccess }) {
      props.cloudStatus = { signedIn: true, user: { id: "me" } };
      onSuccess(props.cloudStatus);
    } },
  };
  function load(file) {
    const source = readFileSync(new URL(file, import.meta.url), "utf8");
    const { code } = transformSync(source, { loader: "tsx", jsx: "automatic", format: "cjs" });
    const module = {};
    runInNewContext(code, { module, AbortController, setTimeout: queueMicrotask, require: id => stubs[id] });
    return module.exports;
  }
  stubs["./FirstUseCli"] = load("./FirstUseCli.tsx");
  stubs["./RuntimeModelSelect"] = { RuntimeModelSelect: "select" };
  stubs["./FirstPartnerCard"] = load("./FirstPartnerCard.tsx");
  const { FirstUseStage } = load("./FirstUseStage.tsx");
  function find(label) {
    cursor = 0;
    const elements = [];
    function visit(node) {
      if (Array.isArray(node)) return node.forEach(visit);
      if (!node?.props) return;
      elements.push(node.props);
      visit(typeof node.type === "function" ? node.type(node.props) : node.props.children);
    }
    visit(FirstUseStage(props));
    if (typeof label === "function") return elements.find(label);
    return elements.find(p => p.label === label || p["aria-label"] === label || p.children === label || p.id === label)
      ?? elements.find(p => p.value === label);
  }
  async function click(label) {
    const button = find(label);
    assert.ok(button?.onClick && !button.disabled, label);
    button.onClick();
    await tick();
  }
  return { find, click, saved, opened, ready, calls };

}

test("opening a remote computer does not create a local partner; only confirmed card edits are saved", async () => {
  const { click, find, saved, opened, ready } = mount({ devices: [remote] });
  await click("登录 Keyline");
  await click(remote.name);
  assert.deepEqual(opened, [remote.deviceId]);
  await click("使用 Keyline AI");
  assert.equal(find("first-partner-name"), undefined);
  await click("毛绒星星");
  await click("返回");
  await click("使用 Keyline AI");
  assert.equal(find("毛绒星星")["aria-pressed"], true);
  assert.deepEqual([saved, ready], [[], []]);
  const confirm = find("确认创建").onClick;
  confirm();
  confirm();
  await tick();
  assert.equal(saved.length, 1);
  assert.equal(saved[0].runtimeProviderId, catalog.KEYLINE_RUNTIME_ID);
  assert.deepEqual(saved[0].partner, { ...partner.defaultFirstPartner("zh-CN"), appearanceId: "plush-star" });
  assert.deepEqual(ready, ["new"]);
});

test("a local CLI can be used without signing in; blank description and Back never save", async () => {
  const { click, find, saved } = mount({ auth: "unknown", runtimes: [{ ...cli, id: "local", name: "Local", preset: "custom" }] });
  await click("连接其他 AI 工具");
  await click("Local");
  find("first-partner-help").onChange({ target: { value: " " } });
  assert.equal(find("确认创建").disabled, true);
  find("first-partner-help").onChange({ target: { value: "帮我整理每日进展" } });
  await click("返回");
  await click("Local");
  assert.equal(saved.length, 0);
  await click("确认创建");
  assert.equal(saved[0].runtimeProviderId, "local");
  assert.equal(saved[0].partner.description, "帮我整理每日进展");
});

test("installing inside the welcome flow preserves the edited card on later visits", async () => {
  const runtimes = [];
  const { find, click, saved } = mount({ runtimes });
  await click("连接其他 AI 工具");
  await click("Codex");
  await click("安装并登录");
  find("first-partner-help").onChange({ target: { value: "整理周报" } });
  await click("小天使");
  await click("更换引擎");
  runtimes.unshift({ ...cli, id: "rt:claude", name: "Claude Code", preset: "claude" });
  await click("重新检查");
  await click("Codex");
  assert.equal(find("first-partner-help").value, "整理周报");
  assert.equal(find("小天使")["aria-pressed"], true);
  assert.equal(saved.length, 0);
  await click("确认创建");
  assert.equal(saved.length, 1);
  assert.equal(saved[0].runtimeProviderId, cli.id);
});

test("an unavailable executable is not an unverified but usable CLI", async () => {
  const { find, click, saved } = mount({ auth: "unknown", available: false });
  await click("连接其他 AI 工具");
  await click("Codex");
  assert.ok(find("安装并登录"));
  assert.equal(find("确认创建"), undefined);
  assert.equal(saved.length, 0);
});

test("exhausted allowance and an unsigned CLI both stop before confirmation", async () => {
  for (const options of [{ quota: 0 }, { auth: "unauthenticated" }]) {
    const { click, find, saved } = mount(options);
    if (options.auth) {
      await click("连接其他 AI 工具");
      await click("Codex");
      assert.ok(find("登录 Codex"));
    } else {
      await click("登录 Keyline");
      assert.ok(find("个人 AI 额度已用完"));
    }
    assert.equal(find("确认创建"), undefined);
    assert.equal(saved.length, 0);
  }
});

test("a new account can switch from built-in AI to a CLI without losing edits or creating twice", async () => {
  const { click, find, saved } = mount();
  await click("登录 Keyline");
  await click("创作");
  find("first-partner-help").onChange({ target: { value: "陪我打磨每周的读书笔记。" } });
  await click("改用其他 AI 工具");
  await click("Codex");
  assert.equal(saved.length, 0);
  await click("确认创建");
  assert.equal(saved.length, 1);
  assert.equal(saved[0].runtimeProviderId, cli.id);
  assert.equal(saved[0].partner.description, "陪我打磨每周的读书笔记。");
  assert.equal("roleTitle" in saved[0].partner, false);
});

test("the welcome shows the selected appearance without a partner name input and works without editing", async () => {
  const { click, find, saved } = mount();
  await click("登录 Keyline");
  assert.ok(find("先认识你的 AI 伙伴"));
  assert.ok(find("以后有事直接找它；需要分场景整理资料、按空间切换引擎或接入飞书等外部渠道时，随时在空间与渠道中配置。"));
  assert.equal(find("first-partner-name"), undefined);
  assert.ok(find(p => Array.isArray(p.children) && p.children.includes("个人 AI 额度剩余 50%")));
  assert.equal(find("猫咪团子")["aria-pressed"], true);
  for (const { zh } of partner.FIRST_PARTNER_APPEARANCES) {
    assert.equal(find(zh)["aria-label"], zh);
    assert.equal(find(zh).title, undefined);
    assert.equal(find(p => p.children === zh), undefined);
  }
  assert.deepEqual(find(p => p.size === "hero").mofliConfig, partner.firstPartnerAvatar("cat-mochi").mofli);
  assert.equal(find("紫色礼帽"), undefined);
  assert.equal(saved.length, 0);
  await click("确认创建");
  assert.deepEqual(saved[0].partner, partner.defaultFirstPartner("zh-CN"));
  assert.equal(saved[0].partner.appearanceId, "cat-mochi");
});

test("first partner presets let users switch focus, keep appearance, and recover their own words", async () => {
  const { click, find, saved } = mount();
  await click("登录 Keyline");
  assert.ok(find("你希望它帮你做什么？"));
  assert.equal(find("AI 助手"), undefined);
  assert.equal(find("first-partner-name"), undefined);
  assert.equal(find("通用")["aria-pressed"], true);
  await click("魔法师");
  assert.deepEqual(find(p => p.size === "hero").mofliConfig, partner.firstPartnerAvatar("wizard").mofli);
  const text = () => find("first-partner-help");
  const custom = "每周给我推荐两份素食食谱。";
  text().onChange({ target: { value: custom } });
  const seen = new Set();
  for (const label of ["工作", "生活", "学习", "创作", "通用"]) {
    await click(label);
    assert.equal(find(label)["aria-pressed"], true);
    assert.ok(text().value);
    seen.add(text().value);
    assert.equal(find("魔法师")["aria-pressed"], true);
  }
  assert.equal(seen.size, 5);
  assert.equal(saved.length, 0);
  await click("恢复我的内容");
  assert.equal(text().value, custom);
  assert.equal(find("通用")["aria-pressed"], false);
  text().onChange({ target: { value: "" } });
  assert.equal(find("确认创建").disabled, true);
  await click("工作");
  await click("确认创建");
  assert.match(saved[0].partner.description, /会议记录/);
  assert.equal(saved[0].partner.appearanceId, "wizard");
});

test("WorkBuddy installs, configures API Key or Auth Token with portal link, and offers a model before confirming creation", async () => {
  for (const [site, rawInput, expectedEnvVar, expectedPortal] of [
    ["internal", 'export CODEBUDDY_API_KEY="ck_live_cn_123"', "CODEBUDDY_API_KEY", "https://www.codebuddy.cn/profile/keys"],
    ["external", "Bearer ext-auth-token-999", "CODEBUDDY_AUTH_TOKEN", "https://www.codebuddy.ai/profile/keys"],
  ]) {
    const { click, find, saved, calls } = mount({ runtimes: [], auth: "unauthenticated" });
    await click("WorkBuddy");
    assert.equal(calls.some(c => c.method === "runtime_install_start"), false);
    if (site === "external") await click("切换到国际站");
    await click("安装并继续");
    assert.equal(calls.some(c => c.method === "runtime_login_start"), false);
    const portalLabel = site === "internal"
      ? "1. 前往 WorkBuddy 国内站控制台获取 API Key ↗"
      : "1. 前往 WorkBuddy 国际站控制台获取 API Key ↗";
    await click(portalLabel);
    assert.equal(calls.find(c => c.method === "agent_runtime_open_url")?.args.url, expectedPortal);
    find(p => p.className === "kl-cli-key-input").onChange({ target: { value: rawInput } });
    await click("保存并启用 WorkBuddy");
    const slotCall = calls.find(c => c.method === "runtime_slot_update");
    assert.ok(slotCall);
    assert.equal(slotCall.args.envPatch.CODEBUDDY_INTERNET_ENVIRONMENT, site);
    assert.ok(slotCall.args.envPatch[expectedEnvVar]);
    assert.equal(calls.filter(c => c.method === "runtime_auth_status").length, 2);
    assert.equal(saved.length, 0);
    find(p => p.provider?.id === "rt:codebuddy" && p.onChange).onChange("fast-model");
    await click("确认创建");
    assert.equal(saved[0].runtimeProviderId, "rt:codebuddy");
    assert.equal(saved[0].model, "fast-model");
  }
});

test("first use polls the same WorkBuddy install through automatic fallback before API key setup", async () => {
  const entry = catalog.RUNTIME_CATALOG_BY_PRESET.get("codebuddy");
  const runtimes = [];
  let polled = false;
  const { click, find, calls } = mount({ runtimes, auth: "unauthenticated", override: {
    runtime_install_start: () => ({ jobId: "install", status: "running" }),
    runtime_install_status: () => {
      assert.equal(calls.some(c => c.method === "runtime_login_start"), false);
      if (!polled) {
        polled = true;
        return { jobId: "install", status: "running", logs: ["Trying another registry"] };
      }
      runtimes.push({ ...entry, available: true });
      return { jobId: "install", providerId: entry.id, status: "succeeded" };
    },
  } });

  await click("WorkBuddy");
  await click("安装并继续");
  assert.deepEqual(structuredClone(calls.filter(c => c.method === "runtime_install_start").map(c => c.args)), [
    { preset: "codebuddy", installOnly: true },
  ]);
  assert.deepEqual(calls.filter(c => c.method === "runtime_install_status").map(c => c.args.jobId), ["install", "install"]);
  assert.equal(calls.some(c => c.method === "runtime_login_start"), false);
  assert.ok(find("保存并启用 WorkBuddy"));
  find(p => p.className === "kl-cli-key-input").onChange({ target: { value: "ck_after_install_123" } });
  await click("保存并启用 WorkBuddy");
  assert.ok(find("确认创建"));
});

test("first use keeps ordinary retry after a terminal install failure", async () => {
  for (const npmFailure of [
    { kind: "network", registryHost: "registry.npmjs.org", mirrorRetry: true },
    { kind: "authentication", registryHost: "registry.corp.invalid" },
    undefined,
  ]) {
    const { click, find, calls } = mount({ runtimes: [], override: {
      runtime_install_start: () => ({
        jobId: "install-failed", preset: "codebuddy", status: "failed", error: "安装失败", npmFailure,
      }),
    } });
    await click("WorkBuddy");
    await click("安装并继续");
    assert.equal(find(p => p.role === "alert")?.children, "安装失败");
    assert.equal(find("用国内镜像重试"), undefined);
    assert.ok(find("已安装，选择文件位置"));
    await click("安装并继续");
    assert.deepEqual(structuredClone(calls.filter(c => c.method === "runtime_install_start").map(c => c.args)), [
      { preset: "codebuddy", installOnly: true },
      { preset: "codebuddy", installOnly: true },
    ]);
    assert.equal(calls.some(c => c.method === "runtime_login_start"), false);
  }
});

test("each other recommended tool uses the in-wizard install and login path and reuses a signed-in installation", async () => {
  for (const entry of catalog.FIRST_USE_TOOLS.filter(tool => tool.preset !== "codebuddy")) {
    const label = picker.providerDisplayLabel(entry);
    const fresh = mount({ runtimes: [], auth: "unauthenticated" });
    await fresh.click(label);
    await fresh.click("安装并登录");
    assert.deepEqual(fresh.calls.filter(c => c.method === "runtime_install_start").map(c => c.args.preset), [entry.preset]);
    assert.deepEqual(fresh.calls.filter(c => c.method === "runtime_login_start").map(c => c.args.providerId), [entry.id]);
    assert.equal(fresh.calls.some(c => c.method.includes("terminal")), false);
    assert.equal(fresh.saved.length, 0);
    await fresh.click("确认创建");
    assert.equal(fresh.saved[0].runtimeProviderId, entry.id);

    const installed = mount({ runtimes: [{ ...entry, available: true }] });
    await installed.click(label);
    assert.ok(installed.find("确认创建"));
    assert.equal(installed.calls.some(c => c.method.endsWith("_start")), false);
  }
});

test("More tools resolves renamed products, signs in inline, and excludes removed entries even after a scan", async () => {
  for (const [query, preset] of [["Cursor Agent", "grok"], ["Gemini CLI", "agy"], ["Kimi CLI", "kimi"],
    ["Copilot", "copilot"], ["Kiro", "kiro"], ["Auggie", "auggie"], ["Qoder", "qoder"], ["Amp", "amp"]]) {
    const entry = catalog.RUNTIME_CATALOG_BY_PRESET.get(preset);
    const runtimes = ["cursor", "gemini", "iflow"].map(name => ({ ...cli, id: "rt:" + name, preset: name, name }));
    const { find, click, saved, calls } = mount({ runtimes, auth: "unauthenticated" });
    await click("连接其他 AI 工具");
    for (const old of runtimes) assert.equal(find(old.name), undefined);
    await click("更多工具");
    const search = value => find("搜索工具名称").onChange({ target: { value } });
    search("iFlow");
    assert.ok(find("没有找到匹配的工具。"));
    search(query);
    await tick();
    await click(picker.providerDisplayLabel(entry));
    if (preset === "kimi") await click("切换到国际站");
    await click("安装并登录");
    const login = calls.find(c => c.method === "runtime_login_start");
    assert.equal(login?.args.providerId, entry.id);
    if (preset === "kimi") assert.equal(login.args.kimiRegion, "global");
    assert.equal(calls.filter(c => c.method === "runtime_auth_status").length, 2);
    assert.equal(calls.some(c => c.method.includes("terminal")), false);
    await click("确认创建");
    assert.equal(saved[0].runtimeProviderId, entry.id);
  }
});

test("OpenCode allows continuing with the included models without opening a terminal", async () => {
  const { click, find, calls } = mount({ runtimes: [], auth: "unknown" });
  await click("连接其他 AI 工具");
  await click("更多工具");
  await click("OpenCode");
  await click("安装并配置");
  assert.ok(find("在终端打开 OpenCode 配置"));
  assert.equal(find("确认创建"), undefined);
  assert.equal(calls.some(c => c.method.includes("terminal")), false);
  await click("直接使用");
  assert.ok(find("确认创建"));
});

test("manual provider setup only launches on request and returns to the same wizard", async () => {
  const { click, find, calls } = mount({
    runtimes: [], auth: "unknown", override: {
      runtime_terminal_login_command: () => ({ executable: "/example/qwen", args: [] }),
      agent_runtime_open_terminal_login: () => {},
    },
  });
  await click("连接其他 AI 工具");
  await click("更多工具");
  await click("Qwen Code");
  await click("安装并配置");
  assert.equal(calls.some(c => c.method.includes("terminal")), false);
  await click("在终端打开 Qwen Code 配置");
  assert.equal(calls.find(c => c.method === "agent_runtime_open_terminal_login").args.executable, "/example/qwen");
  await click("已配置，继续");
  assert.ok(find("确认创建"));
});

test("failed verification never silently creates an unverified WorkBuddy card", async () => {
  const buddy = { ...catalog.RUNTIME_CATALOG_BY_PRESET.get("codebuddy"), available: true };
  for (const auth of ["unknown", "unauthenticated"]) {
    const { click, find, saved, calls } = mount({
      runtimes: [buddy], auth,
      override: { runtime_auth_status: () => [{ providerId: buddy.id, status: auth }] },
    });
    await click("WorkBuddy");
    find(p => p.className === "kl-cli-key-input").onChange({ target: { value: "ck_invalid_key_000" } });
    await click("保存并启用 WorkBuddy");
    assert.ok(find(p => p.role === "alert"));
    assert.equal(find("确认创建"), undefined);
    assert.equal(calls.some(c => c.method === "runtime_install_start"), false);
    assert.equal(saved.length, 0);
  }
});

test("leaving the wizard cancels even a late install receipt and cannot launch a sign-in", async () => {
  const start = Promise.withResolvers();
  const { click, calls, find } = mount({ runtimes: [], override: {
    runtime_install_start: () => start.promise,
    runtime_install_cancel: () => null,
  } });
  await click("WorkBuddy");
  await click("安装并继续");
  await click("返回");
  start.resolve({ jobId: "late", status: "running" });
  await tick();
  assert.equal(calls.find(c => c.method === "runtime_install_cancel")?.args.jobId, "late");
  assert.equal(calls.some(c => c.method === "runtime_login_start"), false);
  assert.ok(find("选择 AI 工具"));
});

test("Top-Level Chief Partner Crown Architecture & Unified Workstation v2 contracts hold across workspace, chief popover, xray, settings, and island", () => {
  const workspaceSrc = readFileSync(new URL("./AgentWorkspaceWindow.tsx", import.meta.url), "utf8");
  const chiefPopoverSrc = readFileSync(new URL("./ChiefCommandPopover.tsx", import.meta.url), "utf8");
  const settingsSrc = readFileSync(new URL("./PartnerSettingsView.tsx", import.meta.url), "utf8");
  const memorySrc = readFileSync(new URL("./PartnerMemoryPanel.tsx", import.meta.url), "utf8");
  const xraySrc = readFileSync(new URL("./MatterXrayView.tsx", import.meta.url), "utf8");
  const cardsSrc = readFileSync(new URL("./MatterReviewAndLearningCards.tsx", import.meta.url), "utf8");
  const islandSrc = readFileSync(new URL("./DynamicIslandWindow.tsx", import.meta.url), "utf8");
  const cssSrc = readFileSync(new URL("./styles/unified-workstation-v2.css", import.meta.url), "utf8");
  const deskShellCss = readFileSync(new URL("./styles/desk-shell.css", import.meta.url), "utf8");

  // PartnerSquadHub is retired completely
  assert.equal(existsSync(new URL("./PartnerSquadHub.tsx", import.meta.url)), false);
  assert.doesNotMatch(workspaceSrc, /PartnerSquadHub/);
  assert.doesNotMatch(workspaceSrc, /openPartnerStudio/);
  assert.doesNotMatch(workspaceSrc, /data-partner-hub/);
  assert.doesNotMatch(workspaceSrc, /pp-sidebar-partners/);

  // P0: Global new task submission never leaks stale currentChannel.id (ext:*) into matter_create
  const submitIdx = workspaceSrc.indexOf("const created = await workspaceRpc<MatterSummary>(\"matter_create\", {");
  assert.ok(submitIdx > 0);
  const submitBlock = workspaceSrc.slice(submitIdx, submitIdx + 700);
  assert.doesNotMatch(submitBlock, /currentChannel\?\.id/);

  // P1: Onboarding lands on Unified Tasks (⌘1) + opens new-task intake modal
  const onReadyIdx = workspaceSrc.indexOf("onReady={async ({ orgId, agentId }) => {");
  assert.ok(onReadyIdx > 0);
  const onReadyBlock = workspaceSrc.slice(onReadyIdx, onReadyIdx + 950);
  assert.match(onReadyBlock, /setSection\("tasks"\)/);
  assert.match(onReadyBlock, /openNewTaskModal\(/);

  // P1: External channel sidebar isolation & CommandPalette routing without legacy direct chat
  assert.doesNotMatch(workspaceSrc, /Keyline 本地主对话/);
  assert.doesNotMatch(workspaceSrc, /回到本地主对话/);
  assert.doesNotMatch(workspaceSrc, /历史独立对话/);
  assert.match(workspaceSrc, /nextSection === "chat" && !target\.channelId && !target\.agentId/);
  const paletteIdx = workspaceSrc.indexOf("onSelectAgent={(agentId) => {");
  assert.ok(paletteIdx > 0);
  const paletteBlock = workspaceSrc.slice(paletteIdx, paletteIdx + 240);
  assert.doesNotMatch(paletteBlock, /ensureDirectChannel/);
  assert.match(paletteBlock, /openNewTaskModal\(target\.id\)/);
  assert.match(workspaceSrc, /onSelectMemory=\{\(hit\) => \{[\s\S]*?openPartnerConfig\(targetAgent\.id,\s*\{[\s\S]*?focusTarget:\s*"memory"/);

  // P1: Dynamic Island shows up to 3 options for project disambiguation / 3-option approvals and never clips project:none
  assert.match(islandSrc, /projectAssignDisambiguation/);
  assert.match(islandSrc, /project:none/);
  assert.match(islandSrc, /hasOverflowOpts/);

  // P1: QuietParallelSquadCard filters folded rows BEFORE VirtualThread, shows rows when expanded, and jumps on click
  assert.doesNotMatch(xraySrc, /if \(isSubtaskOrReviewTurn && !isReviewTurn && canFoldQuietParallelSquad && !squadProcessExpanded && isSubtaskFoldable\)/);
  assert.match(xraySrc, /showRowsWhenExpanded=\{true\}/);
  assert.match(xraySrc, /onSelectSubtask=\{\(subtaskId\)/);
  assert.match(cardsSrc, /onSelectSubtask\?: \(subtaskId: string\) => void/);

  // P1: PartnerSettingsView embedded support, memory deep-link pre-filtering, and studioInline cleanup
  assert.match(settingsSrc, /memorySectionRef\.current\?\.scrollIntoView/);
  assert.match(settingsSrc, /initialFilter=\{initialMemoryFilter\}/);
  assert.doesNotMatch(settingsSrc, /const studioInline =/);
  assert.match(memorySrc, /initialFilter\?: MemoryScopeFilter/);
  assert.doesNotMatch(settingsSrc, /伙伴私聊始终以只读顾问方式沟通/);
  assert.doesNotMatch(settingsSrc, /← 返回对话/);

  // P1 + P2: MatterXrayView paused-matter Stop guard, independent verify button removed, review metadata keys, CapsuleSelect replacement
  assert.match(xraySrc, /const hasQueuedStandaloneTurn = activeRunningTurnCount === 0 && pendingDecisions\.length === 0/);
  assert.match(xraySrc, /workstationOffline/);
  assert.doesNotMatch(xraySrc, /IndependentVerifyButton/);
  assert.doesNotMatch(xraySrc, /<TurnRuntimeBadge\b/);
  assert.match(xraySrc, /onRetryWithProvider=/);
  assert.match(xraySrc, /ev\.metadata\?\.reviewRound/);
  assert.match(xraySrc, /ev\.metadata\?\.parentTaskId/);
  assert.doesNotMatch(xraySrc, /<select\b/);
  assert.match(xraySrc, /<CapsuleSelect\b/);

  // Sidebar collapse toggle lives inline on the top traffic-drag row; primary partner chat sits
  // directly at the top of primary nav, while the device switcher sits as an icon beside Settings in the single-row footer.
  const trafficDragPos = workspaceSrc.indexOf('className="pp-sidebar-traffic-drag"');
  const collapseTogglePos = workspaceSrc.indexOf('className="pp-sidebar-collapse-toggle"');
  const primaryNavStart = workspaceSrc.indexOf('<div className="pp-sidebar-nav-primary">');
  const lobbyNavPos = workspaceSrc.indexOf('data-tour-target="lobby"');
  const tasksNavPos = workspaceSrc.indexOf('data-tour-target="tasks"');
  const newTaskBtnPos = workspaceSrc.indexOf('data-tour-target="new-task"');
  const sectionsScrollStart = workspaceSrc.indexOf('<div className="pp-sidebar-sections-scroll">');
  const projectsSectionStart = workspaceSrc.indexOf('<div className="pp-sidebar-projects"');
  const footStart = workspaceSrc.indexOf('<div className="pp-sidebar-foot">');
  const footBarPos = workspaceSrc.indexOf('className="pp-sidebar-foot-bar"');
  const footUtilitiesPos = workspaceSrc.indexOf('className="pp-sidebar-foot-utilities"');
  const footerDeviceIconPos = workspaceSrc.indexOf('renderWorkspaceSwitcher("up", "icon")');
  assert.ok(
    trafficDragPos > 0
      && collapseTogglePos > trafficDragPos
      && primaryNavStart > collapseTogglePos
      && lobbyNavPos > primaryNavStart
      && tasksNavPos > lobbyNavPos
      && newTaskBtnPos > tasksNavPos
      && sectionsScrollStart > newTaskBtnPos
      && projectsSectionStart > sectionsScrollStart
      && footStart > projectsSectionStart
      && footBarPos > footStart
      && footUtilitiesPos > footBarPos
      && footerDeviceIconPos > footUtilitiesPos,
  );
  assert.match(workspaceSrc, /renderWorkspaceSwitcher\("up",\s*"icon"\)/);
  assert.match(workspaceSrc, /renderWorkspaceSwitcher\("down"\)/);
  assert.match(workspaceSrc, /onOpenGuide=\{\(\) => \{/);
  assert.doesNotMatch(workspaceSrc, /pp-sidebar-device-slot/);
  assert.doesNotMatch(workspaceSrc, /data-tour-target="guide"/);
  assert.doesNotMatch(workspaceSrc, /pp-sidebar-top-bar/);
  assert.doesNotMatch(workspaceSrc, /pp-sidebar-cta-wrap|pp-sidebar-new-task-btn/);
  assert.doesNotMatch(workspaceSrc, /pp-chief-crown-wrap|pp-chief-crown-btn|pp-chief-crown-name|pp-chief-crown-legacy-dot|pp-chief-crown-role/);
  assert.doesNotMatch(workspaceSrc, /pp-sidebar-workbench-dock/);
  assert.doesNotMatch(workspaceSrc, /pp-sidebar-specialists|pp-partner-dock-btn|pp-partner-dock-stack/);

  // Primary Nav order: Tasks -> Tools -> Automations -> Browser -> External -> Marketplace.
  // Tasks shows a single numeric badge; External Messages never shows a channel count badge.
  const primaryNavBlock = workspaceSrc.slice(primaryNavStart, sectionsScrollStart);
  assert.doesNotMatch(primaryNavBlock, /tr\("伙伴",\s*"Partners"\)/);
  assert.match(primaryNavBlock, /data-tour-target="external"/);
  assert.match(primaryNavBlock, /tr\("外部消息",\s*"External"\)/);
  assert.match(
    primaryNavBlock,
    /data-tour-target="tasks"[\s\S]*?data-tour-target="tools"[\s\S]*?data-tour-target="automations"[\s\S]*?data-tour-target="browser"[\s\S]*?data-tour-target="external"[\s\S]*?data-tour-target="marketplace"/,
  );
  assert.doesNotMatch(primaryNavBlock, /data-split-counts|pp-count-long|pp-count-short/);
  assert.doesNotMatch(primaryNavBlock, /allExternalChannels\.length\s*\}\s*<\/span>/);
  const paperclipViewsSrc = readFileSync(new URL("./PaperclipViews.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(paperclipViewsSrc, /className="pp-task-rail-foot-btn pp-task-rail-ext-btn"/);
  assert.doesNotMatch(paperclipViewsSrc, /指令与自动化/);
  assert.doesNotMatch(paperclipViewsSrc, /railAutomations\.map\(/);
  assert.doesNotMatch(workspaceSrc, /pp-partner-tree-item|pp-partner-ext-toggle|pp-ext-switcher|pp-ext-channel-banner/);
  assert.match(workspaceSrc, /<ExternalMessagesReaderBar/);
  assert.doesNotMatch(workspaceSrc, /specialistAgents\.slice\(0,\s*2\)/);
  assert.match(workspaceSrc, /setSettingsPage\("partner",\s*opts\?\.initialSection\)/);
  assert.match(workspaceSrc, /partnerSettingsNode=\{/);
  assert.match(workspaceSrc, /inSettingsPage/);
  assert.match(workspaceSrc, /proj\.icon && proj\.icon !== "📁" && proj\.icon !== "folder"/);
  assert.match(workspaceSrc, /useStartupAppUpdate\(\)/);
  assert.match(workspaceSrc, /appUpdate=\{startupAppUpdate\}/);
  const startupNoticeSrc = readFileSync(new URL("../app/StartupUpdateNotice.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(startupNoticeSrc, /useNotice\("info"\)/);
  assert.doesNotMatch(workspaceSrc, /pp-partner-dock-count|pp-sidebar-specialist-strip|pp-chief-dock-solo-btn|pp-specialist-strip-sep/);
  assert.match(workspaceSrc, /browserOccluded[\s\S]*?chiefPopoverOpen/);
  assert.match(workspaceSrc, /partnerConfigReturnSectionRef/);
  assert.match(workspaceSrc, /const closePartnerConfig = useCallback\(/);
  assert.match(workspaceSrc, /if \(allExternalChannels\.length === 0\) \{\s*setSection\("tasks"\);/);
  assert.match(workspaceSrc, /preserveExistingDraft:\s*true/);
  assert.doesNotMatch(workspaceSrc, /默认对接人/);
  assert.doesNotMatch(workspaceSrc, /浮窗聊天未指定伙伴时/);

  // Level 3 ChiefCommandPopover: portaled macOS floating command panel with interactive Mofli + subordinate helpers + quiet legacy strip
  assert.match(chiefPopoverSrc, /createPortal\(/);
  assert.match(chiefPopoverSrc, /role="dialog"/);
  assert.match(chiefPopoverSrc, /<PartnerAvatar[\s\S]*?size="lg"[\s\S]*?interactive[\s\S]*?gazeContainerRef=\{popoverRef\}/);
  assert.match(chiefPopoverSrc, /tr\("全局记忆",\s*"Global Memory"\)/);
  assert.match(chiefPopoverSrc, /tr\("配置首席",\s*"Configure Chief"\)/);
  assert.match(chiefPopoverSrc, /tr\("专精帮手",\s*"Specialists"\)/);
  assert.match(chiefPopoverSrc, /tr\("派活",\s*"Task"\)/);
  assert.match(chiefPopoverSrc, /tr\("配置",\s*"Config"\)/);
  assert.doesNotMatch(chiefPopoverSrc, /设为首席搭档|Set as Chief of Staff|kl-chief-pop-promote-btn/);
  assert.doesNotMatch(workspaceSrc, /设为首席搭档|Set as Chief of Staff/);
  assert.match(chiefPopoverSrc, /tr\("\+ 添加专精帮手",\s*"\+ Add Specialist"\)/);
  assert.match(chiefPopoverSrc, /tr\("去广场发现",\s*"Discover"\)/);
  assert.match(chiefPopoverSrc, /tr\(\s*"检测到 \{count\} 条历史私聊"/);
  assert.match(chiefPopoverSrc, /tr\("一键归档",\s*"Archive"\)/);

  // CSS hygiene: dead .kl-studio-* / .kl-squad-* / .pp-sidebar-partners rules stripped; crisp .pp-chief-crown-* & .kl-chief-pop-* present
  assert.doesNotMatch(cssSrc, /\.kl-studio-/);
  assert.doesNotMatch(cssSrc, /\.kl-squad-/);
  assert.doesNotMatch(cssSrc, /\.pp-chat-layout\[data-partner-hub\]/);
  assert.match(cssSrc, /\.kl-chief-pop\s*\{[^}]*z-index:\s*1200;[^}]*border:\s*0;[^}]*-webkit-app-region:\s*no-drag;/);
  assert.match(cssSrc, /\.kl-chief-pop-helper-list\s*\{[^}]*border:\s*0;/);
  assert.match(cssSrc, /data-keyline-appearance="dark"\]\s*\.kl-chief-pop\s*\{/);
  assert.doesNotMatch(deskShellCss, /\.pp-sidebar-partners\s*\{/);
  assert.doesNotMatch(deskShellCss, /\.pp-chat-layout\[data-partner-hub\]/);
  assert.doesNotMatch(deskShellCss, /\.pp-chief-crown-wrap/);
  assert.match(deskShellCss, /\.pp-sidebar-specialists\s*\{/);
  assert.match(deskShellCss, /\.pp-partner-dock-btn\s*\{/);
  assert.match(deskShellCss, /\.pp-partner-dock-stack\s*\{/);
  assert.match(deskShellCss, /\.pp-partner-dock-avatar\s*\{/);
  assert.doesNotMatch(deskShellCss, /\.pp-partner-dock-count|\.pp-sidebar-specialist-strip|\.pp-chief-dock-solo-btn|\.pp-specialist-strip-sep/);
  assert.doesNotMatch(deskShellCss, /\.pp-sidebar-workbench-dock/);
  assert.doesNotMatch(deskShellCss, /--pp-nav-active-surface/);
  assert.doesNotMatch(workspaceSrc, /MatterOwnerChangeModal|更换负责人|id="task-assignee"/);
  assert.equal(existsSync(new URL("./MatterOwnerChangeModal.tsx", import.meta.url)), false);
  const membersBtnSrc = readFileSync(new URL("./MatterGroupMembersButton.tsx", import.meta.url), "utf8");
  const partnerTasksSrc = readFileSync(new URL("./PartnerTasksExtension.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(membersBtnSrc, /pp-matter-member-role|负责人/);
  assert.doesNotMatch(partnerTasksSrc, /pp-ws-role-badge|负责人：|由 \{name\} 负责/);
  assert.doesNotMatch(xraySrc, /pp-ws-role-badge|由 \{name\} 负责/);
});

test("ChiefCommandPopover renders Chief identity, quick actions, subordinate helpers, offline promote guard, unused-engine hint, and quiet legacy archive flow", async () => {
  const reasoningEffort = await import("../../packages/agent/reasoning-effort.ts");
  const partnerStatus = await import("./partner-sidebar-status.ts");

  function mountPopover(overrideProps = {}) {
    let cursor = 0;
    const slots = [];
    const events = [];
    const hooks = {
      useRef(value) { return slots[cursor++] ??= { current: value }; },
      useState(value) {
        const i = cursor++;
        if (!(i in slots)) slots[i] = typeof value === "function" ? value() : value;
        return [slots[i], next => { slots[i] = typeof next === "function" ? next(slots[i]) : next; }];
      },
      useCallback: fn => fn,
      useMemo: fn => fn(),
      useEffect() { cursor++; },
      useLayoutEffect() { cursor++; },
    };
    const stubs = {
      react: hooks,
      "react/jsx-runtime": jsx,
      "react-dom": { createPortal: (node) => node },
      "../../packages/agent/reasoning-effort.ts": reasoningEffort,
      "../shared/i18n": { useI18n: () => ({ locale: "zh-CN", tr: trFor.bind(null, "zh-CN") }) },
      "./PartnerAvatar": { PartnerAvatar: "avatar" },
      "./RuntimeEngineIcon": { RuntimeEngineIcon: "icon" },
      "./partner-sidebar-status": partnerStatus,
      "./runtime-provider-picker": picker,
    };
    const source = readFileSync(new URL("./ChiefCommandPopover.tsx", import.meta.url), "utf8");
    const { code } = transformSync(source, { loader: "tsx", jsx: "automatic", format: "cjs" });
    const module = {};
    runInNewContext(code, {
      module,
      document: { body: {} },
      window: { innerWidth: 1280, innerHeight: 800 },
      require: id => stubs[id],
    });
    const { ChiefCommandPopover } = module.exports;

    const codex = { id: "rt:codex", kind: "cli_process", name: "Codex CLI", preset: "codex", available: true };
    const claude = { id: "rt:claude", kind: "cli_process", name: "Claude Code CLI", preset: "claude", available: true };
    const offline = { id: "rt:offline", kind: "cli_process", name: "Offline CLI", preset: "custom", available: false };
    const chief = {
      id: "ag-chief",
      name: "大管家",
      runtimeProviderId: codex.id,
      reasoningEffort: "high",
      executionSafetyMode: "auto_approve",
      description: "统筹全局任务与日常节奏",
    };
    const helperReady = {
      id: "ag-claude",
      name: "复核官",
      runtimeProviderId: claude.id,
    };
    const helperOffline = {
      id: "ag-off",
      name: "离线帮手",
      runtimeProviderId: offline.id,
    };

    const props = {
      open: true,
      anchorRef: { current: null },
      chief,
      specialists: [helperReady, helperOffline],
      providersById: new Map([
        [codex.id, codex],
        [claude.id, claude],
        [offline.id, offline],
      ]),
      externalChannelsByAgentId: new Map(),
      liveRuns: [],
      activeAsyncCommands: [],
      activeRunCountByAgent: {},
      pendingApprovalsByChannel: new Map(),
      legacyChatCount: 2,
      onClose: () => events.push(["close"]),
      onOpenChiefMemory: () => events.push(["memory"]),
      onConfigurePartner: (ag, sec) => events.push(["config", ag.id, sec]),
      onDispatchTask: (ag) => events.push(["dispatch", ag.id]),
      onCreatePartner: () => events.push(["create"]),
      onDiscoverMarketplace: () => events.push(["marketplace"]),
      onDismissLegacy: () => events.push(["dismissLegacy"]),
      onMigrateLegacyChats: async () => {
        events.push(["migrate"]);
        return { migratedCount: 2, archivedEmptyCount: 0 };
      },
      ...overrideProps,
    };

    function renderTree() {
      cursor = 0;
      const tree = ChiefCommandPopover(props);
      const nodes = [];
      const texts = [];
      function visit(node) {
        if (node == null || typeof node === "boolean") return;
        if (typeof node === "string" || typeof node === "number") {
          texts.push(String(node));
          return;
        }
        if (Array.isArray(node)) {
          node.forEach(visit);
          return;
        }
        if (node.props) {
          nodes.push(node);
          visit(node.props.children);
        }
      }
      visit(tree);
      return { tree, nodes, text: texts.join(" ") };
    }

    return { renderTree, events, props };
  }

  // 1. Closed state renders nothing
  assert.equal(mountPopover({ open: false }).renderTree().tree, null);

  // 2. Open state renders Chief identity, quick actions, helpers, offline promote guard, and legacy strip
  const inst = mountPopover();
  const { nodes, text } = inst.renderTree();
  assert.match(text, /大管家/);
  assert.match(text, /首席搭档/);
  assert.match(text, /Codex · High · 日常主力/);
  assert.match(text, /复核官/);
  assert.match(text, /离线帮手/);
  assert.match(text, /检测到 2 条历史私聊/);

  const chiefAvatar = nodes.find((n) => n.type === "avatar" && n.props.size === "lg");
  assert.ok(chiefAvatar?.props.interactive);

  const findBtn = (pred) => nodes.find((n) => n.type === "button" && pred(n.props))?.props;
  const btnText = (p) => {
    const out = [];
    const walk = (c) => {
      if (typeof c === "string" || typeof c === "number") out.push(String(c));
      else if (Array.isArray(c)) c.forEach(walk);
      else if (c?.props?.children) walk(c.props.children);
    };
    walk(p.children);
    return out.join("");
  };

  findBtn((p) => btnText(p) === "全局记忆").onClick();
  findBtn((p) => btnText(p) === "配置首席").onClick();
  findBtn((p) => btnText(p) === "派活").onClick();
  findBtn((p) => btnText(p) === "配置").onClick();

  assert.equal(findBtn((p) => p["aria-label"] === "将 复核官 设为首席搭档"), undefined);

  findBtn((p) => btnText(p) === "一键归档").onClick();
  assert.match(inst.renderTree().text, /归档中…/);
  await tick();
  const afterMigrateText = inst.renderTree().text;
  assert.match(afterMigrateText, /已无损归档 2 条历史私聊至任务记录/);

  assert.deepEqual(inst.events, [
    ["close"],
    ["memory"],
    ["close"],
    ["config", "ag-chief", "general"],
    ["close"],
    ["dispatch", "ag-claude"],
    ["close"],
    ["config", "ag-claude", "general"],
    ["migrate"],
  ]);

  // 3. Zero specialists with an unused available local engine shows multi-engine handoff hint
  const solo = mountPopover({ specialists: [], legacyChatCount: 0 });
  const soloText = solo.renderTree().text;
  assert.match(soloText, /本机已就绪「Claude Code」，可在任务或空间中随时切换与接力/);
  assert.doesNotMatch(soloText, /历史私聊/);
});
