import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { applyPlaybookVariables, extractPlaybookVariables } from "./composer-commands.ts";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";
import { editProactiveDraft } from "./proactive-draft-edit.ts";

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "keyline-draft-"));
  const store = new AgentStore(root);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  t.after(async () => {
    await engine.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const { id: orgId } = store.workspace.upsertOrganization({ name: "试用", activate: true });
  const { id: agentId } = store.workspace.upsertAgent({ orgId, name: "采买伙伴" });
  const { id: projectId } = store.workspace.upsertProject({ orgId, name: "采购" });
  const args = { orgId, agentId, projectId, title: "采购整理", body: "核对每件报价，标出异常。", slug: "采购" };
  const preview = opts => engine.handle("proactive_draft_preview", { ...args, action: "trial", ...opts });
  const save = opts => engine.handle("proactive_draft_save", { ...args, ...opts });
  return { root, store, engine, preview, save, ...args };
}

test("a project standard is a non-sending shortcut unless local library sharing is explicitly confirmed", async t => {
  const { preview, store, save, projectId } = fixture(t);
  const count = store.skills.list().length;
  const { projectName, agents } = await preview({ kind: "skill", action: "context" });
  assert.equal(projectName, "采购");
  assert.ok(agents.some(a => a.name === "采买伙伴"));
  await assert.rejects(save({ kind: "skill", scope: "library" }), /跨项目/);
  const project = await save({ kind: "skill", scope: "project" });
  assert.equal(project.kind, "shortcut");
  const saved = store.workspace.listQuickActions().find(q => q.id === project.id);
  assert.equal(saved.projectId, projectId);
  assert.equal(saved.autoSend, false);
  assert.equal(saved.pinned, false);
  assert.equal(saved.showInContext, false);
  assert.equal(saved.showInLauncher, false);
  assert.deepEqual(extractPlaybookVariables(saved.promptTemplate), ["input"]);
  assert.equal(applyPlaybookVariables(saved.promptTemplate, {}, "本周报价"), "核对每件报价，标出异常。\n\n本周报价");
  await assert.rejects(save({ kind: "shortcut", title: "另一份", slug: "review" }), /系统保留/);
  assert.equal(saved.slashSlug, "采购");
  assert.equal(store.skills.list().length, count);
  await assert.rejects(save({ kind: "shortcut", body: "不可覆盖已有的内容" }), /已有/);
  const shared = await save({ kind: "skill", scope: "library", shareConfirmed: true });
  assert.ok(store.skills.get(shared.id));
  assert.equal(store.skills.list().length, count + 1);
  await assert.rejects(save({ kind: "skill", scope: "library", shareConfirmed: true }), /已有/);
});

test("partner is not created by opening, editing or failed trial, requires confirmation and has no bindings", async t => {
  const { preview, save, store, orgId, body } = fixture(t);
  const partner = { kind: "partner" };
  const before = store.workspace.listAgents(false, orgId).length;
  const ctx = await preview({ ...partner, action: "context" });
  assert.ok(ctx.avatar);
  const patch = await preview({ ...partner, action: "edit", change: "改名为成本专员" });
  assert.deepEqual(patch, { title: "成本专员" });
  await assert.rejects(save(partner), /名片/);
  await assert.rejects(preview({ ...partner, runtimeProviderId: "missing", sample: "样例" }), /执行引擎/);
  assert.equal(before, store.workspace.listAgents(false, orgId).length);
  const { id } = await save({ ...partner, ...patch, confirmed: true });
  const agent = store.workspace.getAgent(id);
  assert.equal(agent.name, "成本专员");
  assert.equal(agent.systemPrompt, body);
  assert.equal(agent.memoryMode, "private_only");
  assert.deepEqual(agent.skillIds, []);
  assert.deepEqual(agent.extensionIds, []);
  assert.equal(agent.mcpPolicy.partnerAdmin, false);
  await assert.rejects(save({ ...partner, ...patch, confirmed: true }), /已有/);
});

test("folder preview only matches visible files in the selected folder; save stays paused", async t => {
  const { preview, save, store, root, orgId } = fixture(t);
  const path = join(root, "inbox");
  mkdirSync(path);
  for (const name of ["报价.PDF", ".a.pdf", "忽略.txt", "临时.pdf.tmp", "~$样本.pdf"]) writeFileSync(join(path, name), "");
  mkdirSync(join(path, "子目录.pdf"));
  const args = { kind: "watcher", extensions: ".pdf,PDF", folderPath: path };
  const match = await preview(args);
  assert.equal(match.matched, 1);
  assert.deepEqual(match.examples, ["报价.PDF"]);
  assert.equal(store.background.listWatchers(orgId).length, 0);
  await assert.rejects(save({ ...args, folderPath: "" }), /文件夹/);
  const { id } = await save(args);
  const rule = store.background.listWatchers(orgId).find(r => r.id === id);
  assert.equal(rule.enabled, false);
  assert.deepEqual(rule.extensions, [".pdf"]);
  assert.equal(Boolean(rule.recursive), false);
  await assert.rejects(save(args), /已有/);
});

test("schedule rehearsal creates nothing; weekly day and local clock survive save and cannot start automatically", async t => {
  const { preview, save, store, orgId } = fixture(t);
  const schedule = { kind: "schedule", cadence: "weekly", weekday: 0, time: "17:35" };
  const timing = await preview(schedule);
  assert.equal(new Date(timing.startsAt).getDay(), 0);
  assert.equal(new Date(timing.startsAt).getHours(), 17);
  assert.equal(store.listTaskSchedules(undefined, orgId).length, 0);
  await assert.rejects(save({ ...schedule, time: "26:35" }), /频率/);
  const { id } = await save({ ...schedule, startPaused: false, notifyExternalChatId: "ignore" });
  const rule = store.background.schedule(id);
  assert.equal(rule.enabled, false);
  assert.equal(rule.requireApprovalOnWrite, true);
  assert.equal(rule.notifyExternalChatId, undefined);
  assert.equal(new Date(rule.startsAt).getMinutes(), 35);
  await assert.rejects(save(schedule), /已有/);
});

test("cross-workspace and stale requests cannot save", async t => {
  const { preview, save, store, orgId } = fixture(t);
  const other = store.workspace.upsertOrganization({ name: "另一工作区", activate: false });
  const project = store.workspace.upsertProject({ orgId: other.id, name: "私人项目" });
  const agent = store.workspace.upsertAgent({ orgId: other.id, name: "另一伙伴" });
  await assert.rejects(save({ kind: "shortcut", projectId: project.id }), /当前项目/);
  await assert.rejects(save({ kind: "shortcut", agentId: agent.id }), /本工作区/);
  await assert.rejects(preview({ action: "context", orgId: other.id }), /切换/);
  assert.equal(orgId, store.workspace.getActiveOrganizationId());
});

test("natural edits keep unrelated settings and reject unsupported time changes", () => {
  const edit = change => editProactiveDraft("schedule", "按门店统计", change);
  assert.deepEqual(edit("改到每周五下午三点半，再加上退款数"), { cadence: "weekly", weekday: 5, time: "15:30", body: "按门店统计\n退款数" });
  assert.deepEqual(edit("改到每周五 16:30"), { cadence: "weekly", weekday: 5, time: "16:30" });
  assert.deepEqual(edit("改成周一八点"), { cadence: "weekly", weekday: 1, time: "08:00" });
  assert.deepEqual(edit("每天早上九点半检查付款金额"), { cadence: "daily", time: "09:30", body: "按门店统计\n检查付款金额" });
  assert.deepEqual(edit("Every Friday at 3 pm"), { cadence: "weekly", weekday: 5, time: "15:00" });
  assert.throws(() => edit("改到24:61"), /时间/);
  assert.throws(() => edit("改到每天9点和下午3点"), /时间/);
  assert.deepEqual(edit("改成11:15"), { time: "11:15" });
  assert.deepEqual(edit("改到工作日"), { cadence: "weekdays" });
  assert.throws(() => edit("改为每月一号"), /频率/);
  assert.deepEqual(editProactiveDraft("watcher", "", "只处理 PDF 和 DOCX"), { extensions: "pdf, docx" });
  assert.deepEqual(editProactiveDraft("skill", "一\n二", "去掉第2条"), { body: "一" });
  assert.deepEqual(editProactiveDraft("shortcut", "按门店统计", "把门店换成城市"), { body: "按城市统计" });
});

test("a live preview isolates source state, hides other workspaces, and needs a matching fresh receipt to save", async t => {
  const { preview, save, store, orgId, root } = fixture(t);
  const slug = "store-insights";
  const packageDir = join(root, "mock-tool");
  mkdirSync(packageDir);
  const manifest = {
    schemaVersion: 2, slug, title: "库存", description: "在测试目录内读取来源", version: "1.0.0",
    entry: "tool.mjs", permissions: ["storage", "keyline:sources:read"],
    inputSchema: { type: "object", properties: { source: { type: "string" } } }, outputSchema: { type: "object" },
  };
  writeFileSync(join(packageDir, "manifest.json"), JSON.stringify(manifest));
  writeFileSync(join(packageDir, "tool.mjs"), `
    import { createHash } from "node:crypto";
    export default async function run(input,ctx) {
      const {orgId} = await ctx.keyline.capabilities();
      const key = "source:" + createHash("sha256").update(JSON.stringify(orgId)).digest("hex") + ":" + input.source;
      const record = ctx.storage.get(key);
      const summary = record.state === "checked" ? "已读" : "发现 1 个变化";
      ctx.storage.set(key, { ...record, state: "checked" });
      return { output: {summary} };
    }`);
  const tool = store.workspace.upsertTool({ ...manifest, sourceKind: "community_package", packageDir });
  const folder = join(root, "micro-tools-data", slug);
  mkdirSync(folder, { recursive: true });
  const file = join(folder, "_kv.json");
  const key = id => "source:" + createHash("sha256").update(JSON.stringify(id)).digest("hex") + ":报表";
  const data = { [key(orgId)]: { id: "1", handle: "should-not-render", state: "new" }, [key("other")]: { id: "2", name: "其他工作区" } };
  writeFileSync(file, JSON.stringify(data));
  const args = { kind: "schedule", cadence: "daily", time: "09:00", toolId: tool.id };
  const ctx = await preview({ ...args, action: "context" });
  assert.equal(ctx.sources.length, 1);
  assert.equal(ctx.sources[0].name, "报表");
  assert.doesNotMatch(JSON.stringify(ctx), /should-not-render|其他工作区/);
  const current = { ...args, source: "报表", revision: ctx.sources[0].revision };
  await assert.rejects(save(current), /试跑/);
  const first = await preview(current);
  assert.equal(first.output, "发现 1 个变化");
  assert.equal((await preview(current)).output, first.output);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), data);
  const checked = { ...current, receipt: first.receipt };
  const { id } = await save(checked);
  const rule = store.background.schedule(id);
  assert.equal(rule.enabled, false);
  assert.equal(rule.toolGateMode, "on_change");
  assert.deepEqual(JSON.parse(rule.toolInputJson), { source: "报表" });
  data[key(orgId)].id = "new";
  writeFileSync(file, JSON.stringify(data));
  await assert.rejects(save(checked), /来源已变更/);
});

test("only an intentional trial uses the configured sandbox, with no tasks or draft persisted", async t => {
  const { preview, store, engine, body, orgId } = fixture(t);
  const provider = store.workspace.upsertProvider({
    id: "rt:test", name: "演示", command: "test-only", kind: "cli_process", available: true,
  });
  const calls = [];
  engine.adapterFor = () => ({
    async run(request, emit) {
      calls.push(request);
      emit({ type: "completed", finalText: "检测到 2 项差异。" });
    },
  });
  const count = table => store.db.prepare("SELECT count(*) AS n FROM " + table).get().n;
  const counts = () => [count("background_tasks"), count("messages"), store.workspace.listQuickActions().length,
    store.workspace.listAgents(false, orgId).length, store.skills.list().length];
  const before = counts();
  const args = { kind: "shortcut", runtimeProviderId: provider.id, sample: "M12" };
  await preview({ ...args, action: "context" });
  assert.equal(calls.length, 0);
  const trial = await preview(args);
  assert.equal(trial.output, "检测到 2 项差异。");
  assert.equal(calls[0].prompt, body + "\n\nM12");
  assert.equal(calls[0].agent.executionSafetyMode, "readonly");
  assert.equal(calls[0].agent.mcpPolicy.memoryWrite, false);
  assert.equal(calls[0].agent.mcpPolicy.extensions, false);
  await preview({ ...args, kind: "partner" });
  assert.equal(calls[1].prompt, "M12");
  assert.ok(calls[1].systemContext.includes(body));
  assert.deepEqual(counts(), before);
});
