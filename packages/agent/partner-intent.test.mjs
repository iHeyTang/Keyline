import test from "node:test";
import assert from "node:assert/strict";
import {
  isExplicitPartnerCreationRequest, partnerGoal, requestsKeylineGeneration, resolvePartnerRuntime,
} from "./partner-intent.ts";
import {
  buildPartnerArchitectPrompt, draftPartnerLocally, finalizePartnerDraft, mergeArchitectAiOutput,
} from "./partner-architect.ts";

const screenshot = "用keyline自带的ai作为引擎吧，一个单独用来处理简单任务的智能体，名字的话你想想起一个有趣的名字";
const providers = [
  { id: "rt:codex", name: "Codex CLI", kind: "cli_process", preset: "codex", config: {}, available: true },
  { id: "rt:keyline", name: "Keyline AI", kind: "acp_local", preset: "keyline", config: {}, available: true },
  { id: "rt:gemini", name: "Gemini CLI", kind: "cli_process", preset: "gemini", config: {}, available: true },
];
const catalog = {
  providerId: "rt:keyline", source: "builtin_catalog",
  models: [{id: "deepseek-flash", displayName: "DeepSeek V4.1 Flash"}, {id: "deepseek-v4-pro", displayName: "DeepSeek V4 Pro"}],
  configuredDefault: "deepseek-flash",
};

test("screenshot request produces an independent named helper that follows Keyline's account default", () => {
  for (const brief of [screenshot, "要用 Keyline 的模型", "Keyline的模型", "选用内置的 AI", "执行引擎选 Keyline AI", "用 KEYLINE 自带的模型"]) {
    assert.deepEqual(resolvePartnerRuntime(brief, providers), {providerId: "rt:keyline", explicit: true}, brief);
    assert.equal(requestsKeylineGeneration(brief), false, brief);
  }
  assert.equal(partnerGoal(screenshot), "独立处理简单任务");
  const local = draftPartnerLocally(screenshot);
  assert.equal(local.usedAi, false);
  const wrong = mergeArchitectAiOutput(JSON.stringify({
    name: "专属伙伴", roleTitle: "Specialist Partner", description: screenshot, systemPrompt: screenshot,
    defaultCwd: "/tmp/wrong", runtimeProviderId: "rt:codex",
  }), local, []);
  const corrected = finalizePartnerDraft(screenshot, wrong);
  for (const d of [local, corrected]) {
    assert.match(d.name, /^[\p{Script=Han}]{2,6}$/u);
    assert.doesNotMatch(d.name, /伙伴|智能体|助手/);
    assert.equal(d.roleTitle, "日常事务助手");
    assert.match(d.description, /简单任务/);
    assert.match(d.systemPrompt, /简单任务/);
    assert.doesNotMatch(d.description + d.systemPrompt, /keyline|名字|引擎/i);
    assert.equal(d.defaultCwd, "");
    assert.equal(d.workspacePolicy, "isolated_dir");
  }
  assert.notEqual(finalizePartnerDraft(screenshot, wrong, [corrected.name]).name, corrected.name);
  assert.match(buildPartnerArchitectPrompt(screenshot, []), /有趣的中文昵称/);
});

test("chat creation only takes over explicit requests, not daily work or feature discussion", () => {
  for (const command of [
    "帮我建个伙伴，负责审查代码", "新建伙伴", "创建一名智能体，调研竞品", "给我新建一个做周报的助手",
    "帮我用 Keyline AI 创建一个日常伙伴", "请帮我创建一个叫小贝的伙伴，处理简单任务", "Create a code review agent",
  ]) assert.equal(isExplicitPartnerCreationRequest(command), true, command);
  for (const request of [
    "你看看新建伙伴的交互怎么设计", "不要创建伙伴", "创建伙伴的页面怎么调整？", "帮我整理待办",
    "现在的伙伴用什么引擎？", "帮我做一个周报发给研发伙伴", "请帮我创建一个新建伙伴按钮", "帮我配置已有的伙伴",
    "怎么创建一个助手", "创建伙伴后如何修改引擎", "请不要创建新伙伴", "Create a new partner page",
  ]) assert.equal(isExplicitPartnerCreationRequest(request), false, request);
});

test("runtime constraints survive disabled providers, excluded alternatives and ambiguity", () => {
  const disabled = providers.map(p => p.preset === "keyline" ? {...p, available: false} : p);
  for (const env of [disabled, [providers[0]]]) {
    const x = resolvePartnerRuntime(screenshot, env);
    assert.equal(x.providerId, "rt:keyline");
    assert.match(x.error, /Keyline AI/);
  }
  assert.equal(resolvePartnerRuntime("别用 Codex，用 Keyline 的引擎", providers).providerId, "rt:keyline");
  assert.equal(resolvePartnerRuntime("不用 Codex", providers).providerId, "rt:keyline");
  assert.equal(resolvePartnerRuntime("不要用内置 AI，指定 Gemini", providers).providerId, "rt:gemini");
  assert.ok(resolvePartnerRuntime("用 Keyline 或者 Codex", providers).error);
  assert.equal(resolvePartnerRuntime("在 Keyline 里创建一个追踪 Gemini 动态的伙伴", providers).explicit, false);
  assert.equal(resolvePartnerRuntime("用 Codex，改用 Keyline AI", providers).providerId, "rt:keyline");
  const selected = resolvePartnerRuntime("用 Keyline AI 的 deepseek-flash 模型", providers, {providerId: "rt:gemini"});
  assert.deepEqual(selected, {providerId: "rt:gemini", explicit: true});
});

test("the generator is selected independently of the partner's future runtime", () => {
  const brief = "用 Keyline AI 生成草稿，伙伴用 Gemini";
  assert.equal(requestsKeylineGeneration(brief), true);
  assert.equal(requestsKeylineGeneration("这次生成也用 Keyline"), true);
  assert.equal(requestsKeylineGeneration("不用 Keyline 生成草稿"), false);
  assert.equal(requestsKeylineGeneration("使用 Keyline AI 引擎帮我整理文章草稿"), false);
  assert.equal(resolvePartnerRuntime(brief, providers).providerId, "rt:gemini");
  assert.equal(resolvePartnerRuntime("用 Keyline AI 写文章草稿", providers).providerId, "rt:keyline");
});

test("only current Keyline model IDs or unique display names bind, never stale or foreign catalog entries", () => {
  for (const brief of ["用 Keyline AI 的 deepseek-flash 模型", "用 Keyline，模型名称为 DeepSeek V4.1 Flash", "用 Keyline 的模型 DeepSeek Flash"]) {
    const pending = resolvePartnerRuntime(brief, providers);
    assert.equal(pending.needsCatalog, true, brief);
    assert.equal(resolvePartnerRuntime(brief, providers, {catalog}).model, "deepseek-flash", brief);
  }
  const options = { providerId: "rt:keyline", model: "unknown-model" };
  assert.ok(resolvePartnerRuntime(screenshot, providers, {...options, catalog}).error);
  assert.ok(resolvePartnerRuntime(screenshot, providers, {catalog:{...catalog, providerId:"other"}}).error);
  assert.ok(resolvePartnerRuntime(screenshot, providers, {catalog:{...catalog, configuredDefault:"removed"}}).error);
  assert.equal(resolvePartnerRuntime(screenshot, providers, {catalog}).model, undefined);
  assert.equal(resolvePartnerRuntime(screenshot, providers, {catalog, model:"deepseek-v4-pro"}).model, "deepseek-v4-pro");
});

test("explicit name, directory and empty skill selection override suggested values", () => {
  const brief = "给我建一个叫「小飞」的代码审查伙伴，默认工作目录为「~/Projects/Project Space」，用 Keyline AI";
  const skills = [{id:"review", name:"代码审查", description:"review"}];
  const local = draftPartnerLocally(brief, skills);
  assert.equal(local.name, "小飞");
  assert.equal(draftPartnerLocally("建一个叫小飞的代码审查伙伴").name, "小飞");
  assert.equal(draftPartnerLocally("专门处理简单任务，取名叫小飞").name, "小飞");
  assert.equal(finalizePartnerDraft("改名为小诺", local).name, "小诺");
  assert.equal(local.defaultCwd, "~/Projects/Project Space");
  const ai = mergeArchitectAiOutput(JSON.stringify({
    name:"小鱼", roleTitle:"Code Reviewer", description:"只读审查每个变更", systemPrompt:"你是小鱼，输出只读审查结论。",
    skillIds:[], defaultCwd:"/tmp/ai-invented",
  }), local, skills);
  const result = finalizePartnerDraft(brief, ai);
  assert.equal(result.name, "小飞");
  assert.equal(result.defaultCwd, "~/Projects/Project Space");
  assert.match(result.systemPrompt, /小飞/);
  assert.equal(result.roleTitle, "代码审查");
  assert.deepEqual(result.skillIds, []);
  assert.equal(mergeArchitectAiOutput("{}", local, skills).usedAi, false);
  assert.equal(mergeArchitectAiOutput('{"name":"小飞"}', local, skills).usedAi, false);
});

test("follow-ups can change just a model, preserve the selected engine, or explicitly exclude it", () => {
  const old = {preferredProviderId:"rt:keyline", catalog};
  const selected = resolvePartnerRuntime("模型改成 deepseek-v4-pro", providers, old);
  assert.deepEqual(selected, {providerId: "rt:keyline", explicit: true, model: "deepseek-v4-pro"});
  assert.equal(resolvePartnerRuntime("改用 Gemini", providers, {preferredProviderId:"rt:keyline"}).providerId, "rt:gemini");
  assert.equal(resolvePartnerRuntime("不用 Keyline", providers, {preferredProviderId:"rt:keyline"}).providerId, "rt:codex");
  assert.equal(resolvePartnerRuntime("名字换一个", providers, old).explicit, false);
  assert.ok(resolvePartnerRuntime("模型换成 deepseek-v4-pro", [], old).error);
  assert.notEqual(draftPartnerLocally("用 Keyline AI，模型名为 DeepSeek Flash，专门处理简单任务").name, "DeepSeek");
  assert.equal(draftPartnerLocally("审查 ~/Projects/app里的代码").defaultCwd, "~/Projects/app");
  assert.equal(partnerGoal("给我创建一个用 Keyline 的模型处理简单任务的伙伴，名字叫小闪"),"处理简单任务");
});
