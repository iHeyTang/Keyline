import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { transformSync } from "esbuild";
import * as jsx from "react/jsx-runtime";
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
function mount({ devices = [], quota = 50, auth = "authenticated", runtimes = [cli], available = true } = {}) {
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
      case "runtime_discover": return [...runtimes];
      case "runtime_probe": return [{ provider: { ...cli, available }, probe: { available } }];
      case "first_use_account": return { userId: "me", deviceId: "here", devices, teamCount: 0 };
      case "cloud_entitlements_get": return { state: "ready", summary: { ai: { remainingPercent: quota } } };
      case "runtime_auth_status": return [{ providerId: args.providerId, status: auth }];
      case "first_use_begin": saved.push(structuredClone(args)); return { orgId: "home", agentId: "new" };
      default: throw Error(method);
    }
  }
  const props = {
    providers: [...runtimes], cloudStatus: { signedIn: false },
    onSettings(page, from) {
      assert.equal(page, "runtimes");
      assert.equal(from, "cli");
      props.configuringCli = true;
    },
    onOpenDevice: d => opened.push(d.deviceId), onReady: result => ready.push(result.agentId),
  };
  const stubs = {
    react: hooks, "react/jsx-runtime": jsx, "@tauri-apps/api/core": { invoke },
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
    return elements.find(p => p.label === label || p["aria-label"] === label || p.children === label || p.id === label)
      ?? elements.find(p => p.value === label);
  }
  async function click(label) {
    const button = find(label);
    assert.ok(button?.onClick && !button.disabled, label);
    button.onClick();
    await tick();
  }
  async function closeSettings() {
    assert.equal(props.configuringCli, true);
    assert.equal(find("选择本机 CLI"), undefined);
    props.configuringCli = false;
    find("选择本机 CLI");
    await tick();
  }
  return { find, click, saved, opened, ready, closeSettings };
}

test("opening a remote computer does not create a local partner; only confirmed card edits are saved", async () => {
  const { click, find, saved, opened, ready } = mount({ devices: [remote] });
  await click("登录 Keyline");
  await click(remote.name);
  assert.deepEqual(opened, [remote.deviceId]);
  await click("使用 Keyline AI");
  find("first-partner-name").onChange({ target: { value: "小星" } });
  await click("毛绒星星");
  await click("返回");
  await click("使用 Keyline AI");
  assert.equal(find("first-partner-name").value, "小星");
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
  find("first-partner-name").onChange({ target: { value: " " } });
  assert.equal(find("确认创建").disabled, true);
  find("first-partner-name").onChange({ target: { value: "小鹿" } });
  await click("返回");
  await click("用 Codex 继续");
  assert.equal(saved.length, 0);
  await click("确认创建");
  assert.equal(saved[0].runtimeProviderId, cli.id);
  assert.equal(saved[0].partner.name, "小鹿");
});

test("setting up a missing CLI returns to selection and preserves the edited card on later visits", async () => {
  const runtimes = [];
  const { find, click, saved, closeSettings } = mount({ runtimes });
  await click("选择本机 CLI");
  await click("配置本机 CLI");
  runtimes.push(cli);
  await closeSettings();
  await click("用 Codex 继续");
  find("first-partner-name").onChange({ target: { value: "小蓝" } });
  find("first-partner-help").onChange({ target: { value: "整理周报" } });
  await click("小天使");
  await click("更换引擎");
  await click("执行引擎设置");
  runtimes.unshift({ ...cli, id: "rt:claude", name: "Claude Code", preset: "claude" });
  await closeSettings();
  await click("用 Codex 继续");
  assert.equal(find("first-partner-name").value, "小蓝");
  assert.equal(find("first-partner-help").value, "整理周报");
  assert.equal(find("小天使")["aria-pressed"], true);
  assert.equal(saved.length, 0);
  await click("确认创建");
  assert.equal(saved.length, 1);
  assert.equal(saved[0].runtimeProviderId, cli.id);
});

test("an unavailable executable is not an unverified but usable CLI", async () => {
  const { find, click, saved } = mount({ auth: "unknown", available: false });
  await click("选择本机 CLI");
  await click("用 Codex 继续");
  assert.ok(find("配置本机 CLI"));
  assert.equal(find("确认创建"), undefined);
  assert.equal(saved.length, 0);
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
  assert.ok(find("先跟它聊聊吧"));
  assert.ok(find("以后有事就先找它。这里填的都能改，想换个伙伴也行。"));
  assert.equal(find("first-partner-name").value, "大管家");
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

test("suggested names follow the use case until the user types a name", async () => {
  const { click, find, saved } = mount();
  await click("登录 Keyline");
  for (const [label, name] of [["工作", "幕僚长"], ["生活", "大管家"], ["学习", "小先生"], ["创作", "点子王"], ["通用", "大管家"]]) {
    await click(label);
    assert.equal(find("first-partner-name").value, name);
    assert.equal(find(name)["aria-pressed"], true);
  }
  await click("工作");
  find("first-partner-help").onChange({ target: { value: "替我整理报价。" } });
  await click("学习");
  await click("恢复我的内容");
  assert.equal(find("first-partner-help").value, "替我整理报价。");
  assert.equal(find("first-partner-name").value, "幕僚长");
  find("first-partner-name").onChange({ target: { value: "大管家" } });
  await click("改用本机 CLI");
  await click("用 Codex 继续");
  await click("工作");
  assert.equal(find("first-partner-name").value, "大管家");
  await click("确认创建");
  assert.deepEqual(saved[0].partner, { ...partner.defaultFirstPartner("zh-CN"), description: find("first-partner-help").value });
});

test("choosing even the current name pins it across presets and Back, and typing still wins", async () => {
  const { click, find, saved } = mount({ devices: [remote] });
  await click("登录 Keyline");
  await click("使用 Keyline AI");
  const input = () => find("first-partner-name");
  const typeName = value => input().onChange({ target: { value } });
  assert.equal(input().value, "大管家");
  await click("大管家");
  await click("工作");
  assert.equal(input().value, "大管家");
  assert.equal(find("幕僚长")["aria-pressed"], false);
  const work = find("first-partner-help").value;
  for (const name of ["幕僚长", "小先生", "点子王"]) {
    await click(name);
    assert.equal(input().value, name);
    assert.equal(find(name)["aria-pressed"], true);
    assert.equal(find("first-partner-help").value, work);
  }
  await click("返回");
  await click("使用 Keyline AI");
  await click("学习");
  assert.equal(input().value, "点子王");
  typeName(" 小先生 ");
  assert.equal(find("小先生")["aria-pressed"], true);
  typeName("小先生阿茶");
  assert.equal(find("小先生")["aria-pressed"], false);
  await click("生活");
  assert.equal(saved.length, 0);
  await click("确认创建");
  assert.equal(saved.length, 1);
  assert.equal(saved[0].partner.name, "小先生阿茶");
});

test("first partner presets keep a custom name and let users recover their own words", async () => {
  const { click, find, saved } = mount();
  await click("登录 Keyline");
  assert.ok(find("你希望它帮你做什么？"));
  assert.equal(find("AI 助手"), undefined);
  assert.equal(find("通用")["aria-pressed"], true);
  find("first-partner-name").onChange({ target: { value: "云朵" } });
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
    assert.equal(find("first-partner-name").value, "云朵");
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
