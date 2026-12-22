import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { transformSync } from "esbuild";
import * as jsx from "react/jsx-runtime";
import * as catalog from "../../packages/agent/runtime-catalog.ts";
import * as partner from "../../packages/agent/first-partner.ts";
import * as cloud from "../shared/cloud-presentation.ts";
import { trFor } from "../shared/i18n.ts";
import * as model from "./first-use-model.ts";
import * as picker from "./runtime-provider-picker.ts";

const cli = { id: "rt:codex", kind: "cli_process", name: "Codex", available: true };
const remote = { deviceId: "office", name: "Office Mac", platform: "darwin", online: true };
const tick = () => new Promise(resolve => setImmediate(resolve));

// Exercise the stage and card callbacks together without a webview or real sign-in.
function mount({ devices = [], quota = 50, auth = "authenticated" } = {}) {
  let cursor = 0;
  const slots = [], saved = [], opened = [], ready = [];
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
  async function invoke(_, { method, args }) {
    switch (method) {
      case "runtime_discover": return [cli];
      case "first_use_account": return { userId: "me", deviceId: "here", devices, teamCount: 0 };
      case "cloud_entitlements_get": return { state: "ready", summary: { ai: { remainingPercent: quota } } };
      case "runtime_auth_status": return [{ providerId: args.providerId, status: auth }];
      case "first_use_begin": saved.push(structuredClone(args)); return { orgId: "home", agentId: "new" };
      default: throw Error(method);
    }
  }
  const props = {
    providers: [cli], cloudStatus: { signedIn: false },
    onOpenDevice: d => opened.push(d.deviceId), onReady: result => ready.push(result.agentId),
  };
  const stubs = {
    react: hooks, "react/jsx-runtime": jsx, "@tauri-apps/api/core": { invoke },
    "../../packages/agent/runtime-catalog.ts": catalog, "../../packages/agent/first-partner.ts": partner,
    "./first-use-model": model, "./runtime-provider-picker": picker, "../shared/cloud-presentation": cloud,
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
    runInNewContext(code, { module, require: id => stubs[id] });
    return module.exports;
  }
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
    return elements.find(p => p.label === label || p["aria-label"] === label || p.children === label || p.value === label || p.id === label);
  }
  async function click(label) {
    const button = find(label);
    assert.ok(button?.onClick && !button.disabled, label);
    button.onClick();
    await tick();
  }
  return { find, click, saved, opened, ready };
}

test("opening a remote computer does not create a local partner; only confirmed card edits are saved", async () => {
  const { click, find, saved, opened, ready } = mount({ devices: [remote] });
  await click("登录 Keyline");
  await click(remote.name);
  assert.deepEqual(opened, [remote.deviceId]);
  await click("使用 Keyline AI");
  find("我的搭档").onChange({ target: { value: "小星" } });
  await click("毛绒星星");
  await click("返回");
  await click("使用 Keyline AI");
  assert.ok(find("小星"));
  assert.deepEqual([saved, ready], [[], []]);
  const confirm = find("确认创建").onClick;
  confirm();
  confirm();
  await tick();
  assert.equal(saved.length, 1);
  assert.equal(saved[0].runtimeProviderId, catalog.KEYLINE_RUNTIME_ID);
  assert.deepEqual(saved[0].partner, { ...partner.defaultFirstPartner("zh-CN"), name: "小星", appearanceId: "plush-star" });
  assert.deepEqual(ready, ["new"]);
});

test("a local CLI can be used without signing in; blank names and Back never save", async () => {
  const { click, find, saved } = mount({ auth: "unknown" });
  await click("选择本机 CLI");
  await click("用 Codex 继续");
  find("我的搭档").onChange({ target: { value: " " } });
  assert.equal(find("确认创建").disabled, true);
  find(" ").onChange({ target: { value: "小鹿" } });
  await click("返回");
  await click("用 Codex 继续");
  assert.equal(saved.length, 0);
  await click("确认创建");
  assert.equal(saved[0].runtimeProviderId, cli.id);
  assert.equal(saved[0].partner.name, "小鹿");
});

test("exhausted allowance and an unsigned CLI both stop before confirmation", async () => {
  for (const options of [{ quota: 0 }, { auth: "unauthenticated" }]) {
    const { click, find, saved } = mount(options);
    if (options.auth) {
      await click("选择本机 CLI");
      await click("用 Codex 继续");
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
  await click("改用本机 CLI");
  await click("用 Codex 继续");
  assert.equal(saved.length, 0);
  await click("确认创建");
  assert.equal(saved.length, 1);
  assert.equal(saved[0].runtimeProviderId, cli.id);
  assert.equal(saved[0].partner.description, "陪我打磨每周的读书笔记。");
  assert.equal("roleTitle" in saved[0].partner, false);
});

test("the welcome shows the selected appearance before confirmation and works without editing", async () => {
  const { click, find, saved } = mount();
  await click("登录 Keyline");
  assert.ok(find("先用起来，设置随时能改"));
  assert.ok(find("第一位伙伴会成为你的默认对接人，之后也能换。"));
  assert.ok(find(p => Array.isArray(p.children) && p.children.includes("个人 AI 额度剩余 50%")));
  assert.equal(find("猫咪团子")["aria-pressed"], true);
  assert.deepEqual(find(p => p.size === "hero").mofliConfig, partner.firstPartnerAvatar("cat-mochi").mofli);
  assert.equal(find("紫色礼帽"), undefined);
  assert.equal(saved.length, 0);
  await click("确认创建");
  assert.deepEqual(saved[0].partner, partner.defaultFirstPartner("zh-CN"));
  assert.equal(saved[0].partner.appearanceId, "cat-mochi");
});

test("first partner presets edit just the request and let users recover their own words", async () => {
  const { click, find, saved } = mount();
  await click("登录 Keyline");
  assert.ok(find("你希望它帮你做什么？"));
  assert.equal(find("AI 助手"), undefined);
  assert.equal(find("通用")["aria-pressed"], true);
  find("我的搭档").onChange({ target: { value: "云朵" } });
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
    assert.ok(find("云朵"));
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
  assert.equal(saved[0].partner.name, "云朵");
  assert.equal(saved[0].partner.appearanceId, "wizard");
});
