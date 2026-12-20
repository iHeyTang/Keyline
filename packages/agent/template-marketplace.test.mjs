import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { AgentEngine } from "./engine.ts";
import { buildChecksumsDocument, createZipArchive, extractZipArchive, sha256Hex } from "./ktool-zip.ts";
import { importMicroToolPackage } from "./micro-tool-runner.ts";
import { KeylinePluginRegistry, packKeylinePluginDir } from "./plugins/plugin-registry.ts";
import { matchesPluginAcquisition } from "./plugins/acquisition.ts";
import { AgentStore } from "./store.ts";
import { TemplateMarketplaceClient } from "./template-marketplace-client.ts";
import {
  buildPackDraftPreflight,
  exportKpackArchive,
  findRemixSourceForEntities,
  inspectKpackArchive,
  installKpackArchive,
  listInstalledTemplates,
} from "./template-pack.ts";
import { seedTestTeam } from "./test-team-fixture.mjs";

function makeTempDir(t, prefix = "kl-market-test-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function createSampleCustomMicroTool(store, rootTmp) {
  const toolSrcDir = join(rootTmp, "sample-tool-src");
  mkdirSync(toolSrcDir, { recursive: true });
  writeFileSync(
    join(toolSrcDir, "manifest.json"),
    JSON.stringify(
      {
        schemaVersion: 2,
        slug: "hello-calc",
        title: "示例小工具",
        version: "1.0.0",
        description: "纯本地示例 A2UI 小工具",
        entry: "command.mjs",
        ui: "a2ui",
        permissions: ["storage", "fs:write"],
        inputSchema: { type: "object", properties: {} },
        outputSchema: { type: "object" },
      },
      null,
      2,
    ),
  );
  writeFileSync(
    join(toolSrcDir, "command.mjs"),
    `export function init() {
  return { rootId: "r", components: [{ id: "r", type: "Text", text: "ok" }], dataModel: {} };
}
export default async function run() { return { output: { ok: true } }; }
`,
  );
  const input = importMicroToolPackage(toolSrcDir, join(store.dataDir, "micro-tools"), "agent_authored");
  return store.workspace.upsertTool(input);
}

test("Sanitization preflight strips secrets, webhooks, and host user paths while discovering linked dependencies", async (t) => {
  const dir = makeTempDir(t);
  const store = new AgentStore(dir);
  t.after(() => store.close());
  seedTestTeam(store.workspace);

  const skill = store.skills.import(
    `---\nname: private-deploy-check\ndescription: 检查 /Users/alice/work/secret-app\n---\n使用 token sk-proj-1234567890abcdef1234567890 和飞书钩子 https://open.feishu.cn/open-apis/bot/v2/hook/abc1234567890\n`,
    true,
  );
  assert.ok(!("conflict" in skill));

  const tool = createSampleCustomMicroTool(store, dir);

  const partner = store.workspace.upsertAgent({
    orgId: store.workspace.getActiveOrganizationId() ?? undefined,
    name: "发布守护官",
    slug: "release-guard",
    roleTitle: "Release Engineer",
    description: "监控 /Users/alice/projects/keyline 发布流程",
    systemPrompt: "连接密钥 ghp_1234567890abcdef1234567890abcd 不要泄露，路径在 /Users/alice/repo",
    executionSafetyMode: "full_auto",
    skillIds: [skill.id],
    extensionIds: [tool.id],
  });

  const playbook = store.workspace.upsertQuickAction({
    title: "一键发布核查",
    description: "检查发布前状态",
    kind: "agent_prompt",
    slashSlug: "ship-check",
    agentId: partner.id,
    promptTemplate: "请核对 /Users/alice/repo 下的发布变更，密码 password=supersecret123",
  });

  const schedule = store.createSchedule({
    requestId: "req-test-sch-1",
    orgId: store.workspace.getActiveOrganizationId() ?? undefined,
    title: "每日发布巡检",
    text: "检查 /Users/alice/repo 是否有未合入分支",
    startsAt: Date.now() + 3600_000,
    timeZone: "Asia/Shanghai",
    cadence: "daily",
    targetAgentId: partner.id,
  });

  // 1. Selecting only the partner should auto-discover all 4 linked dependencies
  const preflight = buildPackDraftPreflight(store, { agentIds: [partner.id] });
  assert.ok(preflight.linkedSuggestions.skillIds.includes(skill.id));
  assert.ok(preflight.linkedSuggestions.toolIds.includes(tool.id));
  assert.ok(preflight.linkedSuggestions.playbookIds.includes(playbook.id));
  assert.ok(preflight.linkedSuggestions.scheduleIds.includes(schedule.id));
  assert.ok(preflight.sanitization.redactedCount >= 2);

  // 2. Export full bundle including linked dependencies
  const exported = exportKpackArchive(store, {
    title: "发布守护全套方案",
    summary: "包含伙伴、指令、小工具、技能与定时草稿",
    category: "ops",
    tags: ["release", "ops"],
    agentIds: [partner.id],
    includeLinkedDependencies: true,
  });

  assert.equal(exported.manifest.kind, "bundle");
  assert.deepEqual(exported.manifest.counts, {
    partners: 1,
    playbooks: 1,
    tools: 1,
    skills: 1,
    automations: 1,
  });
  assert.ok(exported.manifest.securitySummary.elevatedToolPermissions.includes("fs:write"));
  assert.ok(exported.sanitization.redactedCount >= 5);

  const exportedJson = JSON.stringify(exported.manifest);
  assert.ok(!exportedJson.includes("ghp_1234567890"), "GitHub token must be redacted");
  assert.ok(!exportedJson.includes("supersecret123"), "Password must be redacted");
  assert.ok(!exportedJson.includes("/Users/alice"), "Local macOS username path must be anonymized to ~");

  // 3. Install into a completely clean second workspace with Remix overrides
  const dirB = makeTempDir(t, "kl-market-target-");
  const storeB = new AgentStore(dirB);
  t.after(() => storeB.close());
  seedTestTeam(storeB.workspace);

  const preview = inspectKpackArchive(storeB, exported.archiveBase64);
  assert.equal(preview.checksumVerified, true);
  assert.ok(preview.toolPreviews["hello-calc"]);
  assert.ok(preview.toolPreviews["hello-calc"].permissions.includes("fs:write"));

  const installed = await installKpackArchive(storeB, exported.archiveBase64, {
    source: "cloud",
    sourceSlug: "release-guard-suite",
    sourceAuthorName: "alice",
    partnerOverrides: {
      [exported.manifest.contents.partners[0].localKey]: {
        name: "我的专属发布官",
      },
    },
  });

  assert.equal(installed.created.partners.length, 1);
  assert.equal(installed.created.partners[0].name, "我的专属发布官");
  assert.equal(installed.created.playbooks.length, 1);
  assert.equal(installed.created.tools.length, 1);
  assert.equal(installed.created.skills.length, 1);
  assert.equal(installed.created.automations.length, 1);

  // Verify cross-reference rewiring & safety guardrails in target store!
  const importedPartner = storeB.workspace.getAgent(installed.created.partners[0].id);
  assert.ok(importedPartner.skillIds.includes(installed.created.skills[0].id));
  assert.ok(importedPartner.extensionIds.includes(installed.created.tools[0].id));
  assert.equal(
    importedPartner.executionSafetyMode,
    "approve_high_risk",
    "Imported full_auto partner must be safely capped to approve_high_risk",
  );

  const importedPlaybook = storeB.workspace
    .listQuickActions()
    .find((p) => p.id === installed.created.playbooks[0].id);
  assert.equal(importedPlaybook?.agentId, importedPartner.id);

  const importedSchedule = storeB.background
    .schedules()
    .find((s) => s.id === installed.created.automations[0].id);
  assert.equal(importedSchedule?.targetAgentId, importedPartner.id);
  assert.equal(importedSchedule?.enabled, false, "Imported automation drafts must always start disabled");
  assert.equal(importedSchedule.text, "检查 {{本机路径}} 是否有未合入分支");
  assert.deepEqual(importedSchedule.setupRequired, ["shortcut"]);
  assert.match(importedPlaybook.promptTemplate, /核对 {{本机路径}}/);

  // Verify Remix lineage detection when user later shares their remixed partner!
  const records = listInstalledTemplates(storeB);
  assert.equal(records.length, 1);
  assert.equal(records[0].templateSlug, "release-guard-suite");

  const remixRef = findRemixSourceForEntities(storeB, { agentIds: [importedPartner.id] });
  assert.equal(remixRef?.slug, "release-guard-suite");
  assert.equal(remixRef?.authorName, "alice");
});

test("Acquisition history keeps partial installs, renamed copies and schedule-only Remix provenance", async t => {
  const source = new AgentStore(makeTempDir(t));
  const target = new AgentStore(makeTempDir(t));
  t.after(() => { source.close(); target.close(); });
  const schedule = source.createSchedule({
    requestId: "ledger-check", title: "检查日程", text: "检查今天的日程",
    startsAt: Date.now() + 3600_000, timeZone: "Asia/Shanghai", cadence: "daily",
  });
  const skill = source.skills.import("---\nname: day-plan\ndescription: 核对当天的计划\n---\n检查当天的计划。\n");
  const pack = version => exportKpackArchive(source, {
    title: "日程套件", version, slug: "daily", skillIds: [skill.id], scheduleIds: [schedule.id],
  });
  const origin = { source: "cloud", sourceSlug: "daily", templateId: "catalog-daily", originServerUrl: "https://market.test" };
  const first = await installKpackArchive(target, pack("1.0.0").archiveBase64, origin);
  const selection = { scheduleIds: [first.created.automations[0].id] };
  const preflight = buildPackDraftPreflight(target, selection);
  assert.equal(preflight.detectedRemixedFrom?.slug, "daily");
  assert.equal(preflight.detectedRemixedFrom?.version, "1.0.0");
  const exported = exportKpackArchive(target, { ...selection, title: "定时检查" });
  assert.deepEqual(exported.manifest.remixedFrom, preflight.detectedRemixedFrom);

  const v2 = pack("2.0.0");
  const skipped = await installKpackArchive(target, v2.archiveBase64, { ...origin, conflictMode: "skip" });
  assert.equal(skipped.skipped.length, 2);
  assert.equal(skipped.installedRecordId, "");
  assert.equal(listInstalledTemplates(target)[0].id, first.installedRecordId);
  const missingFiles = createZipArchive([{ name: "manifest.json", data: Buffer.from(JSON.stringify(v2.manifest)) }]);
  const failed = await installKpackArchive(target, missingFiles, {
    ...origin, templateId: "another-template", selectedAutomationKeys: [],
  });
  assert.ok(failed.warnings.length);
  assert.equal(failed.installedRecordId, "");
  assert.equal(listInstalledTemplates(target).length, 1);

  const copy = await installKpackArchive(target, v2.archiveBase64, { ...origin, selectedSkillIds: [] });
  const second = await installKpackArchive(target, v2.archiveBase64, {
    ...origin, selectedAutomationKeys: [], conflictMode: "overwrite",
  });
  const records = listInstalledTemplates(target);
  assert.equal(records.length, 1);
  assert.equal(records[0].id, second.installedRecordId);
  assert.deepEqual(records[0].previousVersions, ["1.0.0"]);
  assert.deepEqual(records[0].entityIds.skills, [skill.id]);
  assert.deepEqual(records[0].entityIds.automations, []);
  assert.deepEqual(records[0].previousEntityIds.skills, []);
  assert.deepEqual(records[0].previousEntityIds.automations, [copy.created.automations[0].id, ...selection.scheduleIds]);
  const oldSource = findRemixSourceForEntities(target, selection);
  assert.equal(oldSource?.slug, "daily");
  assert.equal(oldSource?.version, undefined, "An earlier copy must not inherit the latest version");
  await installKpackArchive(target, pack("1.0.0").archiveBase64, { ...origin, conflictMode: "overwrite" });
  assert.deepEqual(listInstalledTemplates(target)[0].previousVersions, ["2.0.0"]);
});

test("Acquisitions isolate public, team, file and replacement templates and bound retained history", async t => {
  const source = new AgentStore(makeTempDir(t));
  const target = new AgentStore(makeTempDir(t));
  t.after(() => { source.close(); target.close(); });
  const shortcut = source.workspace.upsertQuickAction({
    title: "核对", kind: "agent_prompt", slashSlug: "audit", promptTemplate: "核对日程",
  });
  const install = (version, extra = {}) => {
    const { archiveBase64 } = exportKpackArchive(source, { title: "Audit", version, playbookIds: [shortcut.id] });
    return installKpackArchive(target, archiveBase64, {
      source: "cloud", templateId: "a", sourceSlug: "audit", originServerUrl: "https://example.test/", ...extra,
    });
  };
  await install("1.0.0");
  const team = { originScope: "space", originSpaceId: "team-a" };
  await install("1.1.0", team);
  await install("1.2.0", { ...team, originSpaceId: "team-b" });
  await install("1.3.0", { templateId: "b" });
  await install("1.4.0", { originServerUrl: "https://other.test" });
  await install("1.5.0", { source: "file" });
  await install("1.5.0", { source: "file" });
  const initial = listInstalledTemplates(target);
  assert.equal(initial.length, 7);
  assert.ok(initial.every(rec => !rec.previousEntityIds && !rec.previousVersions));
  await install("2.0.0", { ...team, sourceSlug: "audit-renamed" });
  const updated = listInstalledTemplates(target).find(rec => rec.templateSlug === "audit-renamed");
  assert.deepEqual(updated.previousVersions, ["1.1.0"]);
  assert.deepEqual(updated.previousEntityIds.playbooks, initial.find(rec => rec.originSpaceId === "team-a").entityIds.playbooks);

  for (let i = 1; i <= 52; i++) await install(`3.${i}.0`, { originServerUrl: "https://example.test" });
  const records = listInstalledTemplates(target);
  assert.equal(records.length, 7);
  const latest = records.find(rec => rec.version === "3.52.0");
  assert.deepEqual(latest.previousVersions, Array.from({ length: 10 }, (_, i) => `3.${51 - i}.0`));
  assert.equal(latest.previousEntityIds.playbooks.length, 50);
});

test("Standalone schedules bring dependencies by package key without exporting local data or binding an unrelated copy", async t => {
  const dirs = [makeTempDir(t), makeTempDir(t)];
  const [sender, receiver] = dirs.map(dir => new AgentStore(dir));
  t.after(() => { sender.close(); receiver.close(); });
  const partner = sender.workspace.upsertAgent({ name: "核对员", description: "核对金额", slug: "auditor" });
  const tool = createSampleCustomMicroTool(sender, dirs[0]);
  const shortcut = sender.workspace.upsertQuickAction({
    title: "门店核对", kind: "agent_prompt", slashSlug: "store-check", agentId: partner.id,
    promptTemplate: "核对 {{门店}} 在 {{date}} 的记录 {{toolOutput}}",
  });
  const schedule = sender.createSchedule({
    requestId: "source-schedule", title: "每周核对", text: shortcut.promptTemplate, useSavedPrompt: true,
    startsAt: Date.UTC(2025, 0, 6, 1, 23), cadence: "weekly", timeZone: "Asia/Shanghai",
    channelId: "channel:private", targetAgentId: partner.id, projectId: "project:private",
    toolId: tool.id, playbookId: shortcut.id, toolGateMode: "on_change", onlyNotifyOnChange: true,
    variableValues: { 门店: "甲店不外传" }, toolInputJson: JSON.stringify({ file: "/Users/alice/private.csv" }),
    notifyConnectorBindingId: "binding:private", notifyExternalChatId: "customer-private",
  });
  const selection = { scheduleIds: [schedule.id] };
  sender.workspace.upsertQuickAction({
    title: "另一个客户的资料", kind: "agent_prompt", agentId: partner.id, promptTemplate: "仅自用",
  });
  sender.createSchedule({
    requestId: "other-schedule", title: "工资核对", text: "内部数据",
    targetAgentId: partner.id, startsAt: Date.now() + 3600_000, cadence: "daily", timeZone: "Asia/Shanghai",
  });
  const preflight = buildPackDraftPreflight(sender, selection);
  assert.deepEqual(preflight.linkedSuggestions.agentIds, [partner.id]);
  assert.deepEqual(preflight.linkedSuggestions.playbookIds, [shortcut.id]);
  assert.deepEqual(preflight.linkedSuggestions.toolIds, [tool.id]);
  assert.equal(preflight.suggestedTitle, schedule.title);
  assert.equal(preflight.suggestedCategory, "ops");
  assert.match(preflight.suggestedSummary, /1 个定时任务/);
  const checked = buildPackDraftPreflight(sender, { ...selection, ...preflight.linkedSuggestions, scheduleIds: [schedule.id] });
  assert.equal(checked.suggestedTitle, schedule.title);
  assert.ok(Object.values(checked.linkedSuggestions).every(ids => !ids.length));
  assert.doesNotMatch(checked.suggestedSummary, /另一个客户|工资核对/);
  assert.match(preflight.warnings.join(" "), /小工具/);
  const single = exportKpackArchive(sender, { ...selection, title: "只分享定时草稿" });
  assert.ok(single.manifest.contents.automations[0].setupRequired.includes("tool"));
  const pack = exportKpackArchive(sender, { ...selection, title: "核对套件", includeLinkedDependencies: true });
  const { automations, playbooks, tools } = pack.manifest.contents;
  const [draft] = automations;
  assert.equal(draft.playbookKey, playbooks[0].localKey);
  assert.equal(draft.toolSlug, tools[0].slug);
  assert.equal(draft.localTime, "09:23");
  assert.equal(draft.weekday, 1);
  assert.doesNotMatch(JSON.stringify(pack.manifest), /private|甲店不外传|alice/);
  assert.equal(draft.text, shortcut.promptTemplate);

  // Simulate existing local assets with the same names. The imported schedule
  // must use its newly created copies and not the similarly named local assets.
  const prior = await installKpackArchive(receiver, pack.archiveBase64);
  const originalTool = receiver.workspace.getTool(prior.created.tools[0].id);
  const originalCode = join(originalTool.packageDir, "command.mjs");
  writeFileSync(originalCode, "// 保留接收者自己的改动\n");
  const result = await installKpackArchive(receiver, pack.archiveBase64, { conflictMode: "rename_copy" });
  const imported = receiver.background.schedule(result.created.automations[0].id);
  assert.notEqual(imported.toolId, prior.created.tools[0].id);
  assert.notEqual(imported.playbookId, prior.created.playbooks[0].id);
  assert.equal(imported.toolId, result.created.tools[0].id);
  const copy = receiver.workspace.getTool(imported.toolId);
  assert.notEqual(copy.packageDir, originalTool.packageDir);
  assert.match(readFileSync(originalCode, "utf8"), /接收者自己的改动/);
  assert.match(readFileSync(join(copy.packageDir, "command.mjs"), "utf8"), /function run/);
  const copyMeta = JSON.parse(readFileSync(join(copy.packageDir, "manifest.json"), "utf8"));
  assert.equal(copyMeta.slug, copy.slug);
  assert.equal(copyMeta.id, copy.id);
  const third = await installKpackArchive(receiver, pack.archiveBase64);
  for (const [kind, key] of [["tools", "title"], ["playbooks", "title"], ["automations", "title"], ["partners", "name"]]) {
    assert.equal(new Set([prior, result, third].map(r => r.created[kind][0][key])).size, 3);
  }
  assert.equal(receiver.background.schedule(third.created.automations[0].id).toolId, third.created.tools[0].id);
  const ledgerBeforeSkip = listInstalledTemplates(receiver);
  const skippedAll = await installKpackArchive(receiver, pack.archiveBase64, { conflictMode: "skip" });
  assert.equal(skippedAll.skipped.length, 4);
  assert.deepEqual(listInstalledTemplates(receiver), ledgerBeforeSkip);
  const omittedTool = await installKpackArchive(receiver, pack.archiveBase64, { selectedToolSlugs: [] });
  const partialRule = receiver.background.schedule(omittedTool.created.automations[0].id);
  assert.equal(partialRule.toolId, undefined);
  assert.ok(partialRule.setupRequired.includes("tool"));
  assert.equal(imported.playbookId, result.created.playbooks[0].id);
  assert.equal(imported.targetAgentId, result.created.partners[0].id);
  assert.equal(imported.toolGateMode, "on_change");
  assert.equal(imported.onlyNotifyOnChange, true);
  assert.equal(imported.enabled, false);
  assert.equal(imported.useSavedPrompt, true);
  assert.equal(imported.toolInputJson, undefined);
  assert.equal(imported.variableValues, undefined);
  assert.equal(imported.notifyExternalChatId, undefined);
  assert.equal(imported.notifyConnectorBindingId, undefined);
  assert.equal(imported.projectId, undefined);
  const when = new Date(imported.startsAt);
  assert.deepEqual([when.getDay(), when.getHours(), when.getMinutes()], [1, 9, 23]);
  assert.deepEqual(new Set(imported.setupRequired), new Set(["input", "shortcut", "project", "notification"]));
  assert.match(result.warnings.join(" "), /工具输入/);
  assert.throws(() => receiver.setScheduleEnabled(imported.id, true), /配置/);
  assert.throws(() => receiver.runScheduleNow(imported.id), /配置/);

  const partial = await installKpackArchive(receiver, pack.archiveBase64, {
    selectedToolSlugs: [], selectedPartnerKeys: [], selectedPlaybookKeys: [],
  });
  const unbound = receiver.background.schedule(partial.created.automations[0].id);
  assert.equal(unbound.toolId, undefined);
  assert.equal(unbound.playbookId, undefined);
  assert.equal(unbound.targetAgentId, undefined);
  for (const field of ["tool", "agent", "shortcut"]) assert.ok(unbound.setupRequired.includes(field));
  assert.throws(() => receiver.runScheduleNow(unbound.id), /配置/);

  const fresh = new AgentStore(makeTempDir(t));
  t.after(() => fresh.close());
  fresh.workspace.upsertQuickAction({
    title: shortcut.title, kind: "agent_prompt", slashSlug: "another-action", promptTemplate: "无关指令",
  });
  const skipped = await installKpackArchive(fresh, pack.archiveBase64, { conflictMode: "skip" });
  const check = fresh.background.schedule(skipped.created.automations[0].id);
  assert.equal(check.playbookId, undefined);
  assert.ok(check.setupRequired.includes("shortcut"));
});

test("Ready templates still start paused, and legacy or one-off schedules ask for time confirmation", async t => {
  const dir = makeTempDir(t);
  const sender = new AgentStore(dir);
  const receiver = new AgentStore(makeTempDir(t));
  t.after(() => { sender.close(); receiver.close(); });
  const tool = createSampleCustomMicroTool(sender, dir);
  const daily = sender.createSchedule({
    requestId: "recurring", title: "核对日程", text: "检查 {{date}} {{time}} {{datetime}} {{toolOutput}}",
    startsAt: Date.now() + 3600_000, timeZone: "Asia/Shanghai", cadence: "weekdays",
    toolId: tool.id, toolGateMode: "on_non_empty", useSavedPrompt: true,
  });
  const once = sender.createSchedule({
    requestId: "once", title: "提醒", text: "提醒检查日程",
    startsAt: Date.now() + 3600_000, timeZone: "Asia/Shanghai", cadence: "once",
  });
  const pack = exportKpackArchive(sender, {
    title: "检查", scheduleIds: [daily.id, once.id], includeLinkedDependencies: true,
  });
  const { created } = await installKpackArchive(receiver, pack.archiveBase64);
  const [ready, pending] = created.automations.map(a => receiver.background.schedule(a.id));
  assert.equal(ready.enabled, false);
  assert.equal(ready.toolGateMode, "on_non_empty");
  assert.equal(ready.setupRequired?.length || 0, 0);
  assert.ok(ready.startsAt > Date.now());
  assert.ok([1, 2, 3, 4, 5].includes(new Date(ready.startsAt).getDay()));
  receiver.setScheduleEnabled(ready.id, true);
  assert.equal(receiver.background.schedule(ready.id).enabled, true);
  assert.deepEqual(pending.setupRequired, ["time"]);

  const legacy = exportKpackArchive(sender, { title: "旧提醒", scheduleIds: [once.id] });
  legacy.manifest.contents.automations = [{
    localKey: "old", kind: "schedule", title: "旧提醒", text: "提醒批阅", cadence: "daily",
  }];
  const entries = [{ name: "manifest.json", data: Buffer.from(JSON.stringify(legacy.manifest)) }];
  const data = Buffer.from(JSON.stringify(buildChecksumsDocument(entries)));
  const archive = createZipArchive([...entries, { name: "checksums.json", data }]);
  const oldInstall = await installKpackArchive(receiver, archive.toString("base64"));
  const old = receiver.background.schedule(oldInstall.created.automations[0].id);
  assert.equal(old.enabled, false);
  assert.equal(old.cadence, "daily");
  assert.equal(old.text, "提醒批阅");
  assert.deepEqual(old.setupRequired, ["time"]);
});

test("A remixed schedule uses the recipient's data on its first run, then skips AI on the next unchanged occurrence", async t => {
  const source = new AgentStore(makeTempDir(t));
  const target = new AgentStore(makeTempDir(t));
  const first = new AgentEngine(source, async () => ({}), () => {});
  const second = new AgentEngine(target, async () => ({}), () => {});
  t.after(async () => {
    await first.close();
    await second.close();
    source.close();
    target.close();
  });
  const tool = await first.handle("micro_tool_publish", {
    slug: "paid-sales", title: "实收核对", description: "汇总实收", permissions: [],
    inputSchema: { type: "object", properties: { rows: { type: "array", items: { type: "number" } } } },
    code: "export default async function run({rows}) { return {output:{total:rows.reduce((sum,r)=>sum+r,0)}}; }",
  });
  const schedule = source.createSchedule({
    requestId: "check-paid", title: "核对实收", text: "核对 {{门店}} {{toolOutput}}", useSavedPrompt: true,
    startsAt: Date.now() + 3600_000, timeZone: "Asia/Shanghai", cadence: "hourly",
    toolId: tool.id, toolInputJson: JSON.stringify({ rows: [50, 80] }), variableValues: { 门店: "甲店" },
    toolGateMode: "on_change",
  });
  const pack = exportKpackArchive(source, { title: "核对", scheduleIds: [schedule.id], includeLinkedDependencies: true });
  const { created } = await installKpackArchive(target, pack.archiveBase64);
  const draft = target.background.schedule(created.automations[0].id);
  assert.throws(() => second.handle("schedule_run_now", { scheduleId: draft.id }), /配置/);
  const provider = target.workspace.upsertProvider({
    id: "rt:fake", kind: "cli_process", name: "Fake", preset: "codex", command: process.execPath,
    args: [], available: true, enabled: true, config: { model: "fake" },
  });
  const agent = second.handle("agent_upsert", { name: "本地伙伴", description: "核对", runtimeProviderId: provider.id });
  const prompts = [];
  second.startExternalRun = (request, _agent, _provider, taskId, options) => {
    prompts.push(request.text);
    target.updateMatterMeta(taskId, { status: "completed", matterPhase: "completed", finishedAt: Date.now() });
    second.handleAutomationTaskFinished(taskId, "completed", "已核对", options.scheduleOutput);
  };
  const configured = second.handle("schedule_update", {
    ...draft, scheduleId: draft.id, setupRequired: [], targetAgentId: agent.id,
    toolInputJson: JSON.stringify({ rows: [240, 120, 40] }), variableValues: { 门店: "乙店" },
  });
  assert.equal(configured.enabled, false);
  async function settle() {
    const deadline = Date.now() + 10000;
    while (second.runningZeroTokenTaskIds.size && Date.now() < deadline) await delay(15);
    assert.equal(second.runningZeroTokenTaskIds.size, 0);
  }
  const spawned = second.handle("schedule_run_now", { scheduleId: draft.id });
  await settle();
  assert.equal(target.background.task(spawned.id).status, "completed", target.background.task(spawned.id).error);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /乙店[\s\S]*400/);
  assert.ok(target.background.schedule(draft.id).lastToolOutputHash);
  target.setScheduleEnabled(draft.id, true);
  assert.equal(target.materializeSchedules(target.background.schedule(draft.id).nextAt), true);
  second.tickBackground();
  await settle();
  assert.equal(prompts.length, 1);
  assert.ok(target.background.schedule(draft.id).lastSkippedUnchangedAt);
});

test("Automation discovery finds schedules beyond the first page of mixed bundles", async () => {
  const server = { getServerUrl: () => "https://cloud.example.test", isSignedIn: () => false };
  const pages = [];
  const client = new TemplateMarketplaceClient(server, async url => {
    const params = new URL(url).searchParams;
    assert.equal(params.get("kind"), "bundle");
    assert.equal(params.get("q"), "review");
    const offset = Number(params.get("offset"));
    pages.push(offset);
    const items = offset === 0
      ? [{ id: "empty", counts: { automations: 0 } }, { id: "legacy", counts: {} }]
      : [{ id: "schedule", counts: { automations: 1 } }];
    return Response.json({ ok: true, total: 3, items });
  });
  const result = await client.listCatalog({ q: "review", kind: "bundle", withAutomations: true, limit: 1 });
  assert.deepEqual(pages, [0, 2]);
  assert.deepEqual(result.items.map(item => item.id), ["schedule"]);
});

test("Marketplace catalog has no hardcoded built-in templates and AgentEngine RPC installs offline .kpack archives cleanly", async (t) => {
  const dir = makeTempDir(t, "kl-market-clean-");
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  t.after(() => {
    engine.close();
    store.close();
  });
  seedTestTeam(store.workspace);

  const requestedUrls = [];
  const fakeCloud = {
    getServerUrl: () => "https://cloud.example.test",
    isSignedIn: () => false,
    getValidAccessToken: async () => "",
    authenticatedJson: async () => {
      throw new Error("not signed in");
    },
  };

  // 1. Empty cloud catalog returns 0 items for both discover & official tabs (no local built-in seed cards)
  const emptyClient = new TemplateMarketplaceClient(fakeCloud, async (url) => {
    requestedUrls.push(String(url));
    return new Response(JSON.stringify({ ok: true, items: [] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  });

  const discoverRes = await emptyClient.listCatalog({});
  assert.equal(discoverRes.cloudReachable, true);
  assert.deepEqual(discoverRes.items, []);
  assert.equal(discoverRes.total, 0);

  const officialRes = await emptyClient.listCatalog({ officialOnly: true });
  assert.equal(officialRes.cloudReachable, true);
  assert.deepEqual(officialRes.items, []);
  assert.ok(
    requestedUrls.some((u) => u.includes("/v1/marketplace/templates?") && u.includes("featured=1")),
    "officialOnly must query cloud templates with featured=1",
  );

  // 2. Unreachable cloud returns 0 items and cloudReachable=false instead of injecting local seeds
  const offlineClient = new TemplateMarketplaceClient(fakeCloud, async () => {
    throw new Error("network down");
  });
  const offlineRes = await offlineClient.listCatalog({});
  assert.equal(offlineRes.cloudReachable, false);
  assert.deepEqual(offlineRes.items, []);
  assert.equal(await offlineClient.getTemplateDetail("official-pr-review-kit"), null);
  await assert.rejects(
    () => offlineClient.downloadTemplateArchive("official-pr-review-kit"),
    /未找到模板/,
  );

  // 3. Offline .kpack installs a standalone tool, even when the source uses an older registry.
  const tool = createSampleCustomMicroTool(store, dir);
  store.db.prepare("UPDATE tool_registry SET scope_mode = 'project_bound' WHERE id = ?").run(tool.id);
  const exported = await engine.handle("marketplace_export_kpack", {
    title: "本地小工具包",
    summary: "离线导出的示例小工具",
    category: "engineering",
    tags: ["local"],
    toolIds: [tool.id],
  });

  const targetDir = makeTempDir(t, "kl-market-rpc-target-");
  const targetStore = new AgentStore(targetDir);
  const targetEngine = new AgentEngine(targetStore, async () => ({}), () => {});
  t.after(() => {
    targetEngine.close();
    targetStore.close();
  });
  seedTestTeam(targetStore.workspace);

  const inspectRes = await targetEngine.handle("marketplace_inspect_template", {
    archiveBase64: exported.archiveBase64,
  });
  assert.equal(inspectRes.source, "file");
  assert.equal(inspectRes.preview.checksumVerified, true);
  assert.ok(inspectRes.preview.toolPreviews["hello-calc"]);

  const installRes = await targetEngine.handle("marketplace_install_remix", {
    source: "file",
    archiveBase64: inspectRes.archiveBase64,
  });
  assert.equal(installRes.created.tools.length, 1);
  assert.equal(installRes.created.tools[0].slug, "hello-calc");
  const installedTool = targetStore.workspace.getTool(installRes.created.tools[0].id);
  assert.equal(installedTool.scopeMode, "global");
  assert.equal(installedTool.projectId, undefined);

  const installedList = await targetEngine.handle("marketplace_installed_list", {});
  assert.equal(installedList.records.length, 1);
  assert.equal(installedList.records[0].source, "file");
});

test("Native .kplugin standalone publish/inspect/install and .kpack bundle with embedded .kplugin work end-to-end", async (t) => {
  const srcTmp = makeTempDir(t, "kl-market-kplugin-src-");
  const pluginDir = join(srcTmp, "demo-wechat-plugin");
  mkdirSync(pluginDir, { recursive: true });
  writeFileSync(
    join(pluginDir, "manifest.json"),
    JSON.stringify(
      {
        schemaVersion: 1,
        kind: "plugin",
        slug: "demo-wechat",
        name: "微信测试插件",
        shortName: "微信",
        version: "0.2.0",
        author: "Keyline Community",
        category: "即时通讯",
        tagline: "接入个人微信并支持远程审批",
        os: ["macos", "linux", "windows"],
        riskLevel: "elevated",
        riskNotice: "此插件基于非官方微信协议，存在账号风控风险。",
        runtime: {
          mode: "daemon",
          transport: "stdio",
          entry: "bridge.mjs",
          permissions: ["net:all", "fs:data", "process:sidecar"],
          sidecar: {
            command: "wx",
            args: ["serve"],
            install: {
              manager: "npm",
              packageName: "@agent-wechat/cli",
            },
          },
        },
        contributes: {
          connectors: [
            {
              role: "im_chat",
              capabilities: {
                ingestion: ["push_ws"],
                identities: ["bot"],
                outbound: {
                  canReply: true,
                  canSendProactive: true,
                  supportsThreads: false,
                  supportsInteractiveCard: false,
                },
                supportsGroups: true,
                supportsRemoteApproval: true,
                supportsQrOnboarding: true,
              },
              defaultPolicies: {
                allowDm: true,
                dmPolicy: "owner_only",
                groupPolicy: "disabled",
                groupReplyMode: "mention_only",
                outboundPolicy: "require_approval",
                modes: ["interactive"],
              },
              configFields: [{ key: "baseUrl", label: "服务地址", type: "url", defaultValue: "http://127.0.0.1:6174" }],
              secretFields: [],
            },
          ],
        },
      },
      null,
      2,
    ),
  );
  writeFileSync(join(pluginDir, "bridge.mjs"), "export default {};\n");
  const packed = packKeylinePluginDir(pluginDir);
  const rawPluginB64 = packed.archive.toString("base64");

  // 1. Author preflights & exports uploaded local .kplugin directly (before even installing it locally)
  const dirA = makeTempDir(t, "kl-market-plugin-author-");
  const storeA = new AgentStore(dirA);
  const engineA = new AgentEngine(storeA, async () => ({}), () => {});
  t.after(() => {
    engineA.close();
    storeA.close();
  });
  seedTestTeam(storeA.workspace);

  const preflight = await engineA.handle("marketplace_preflight_pack", {
    pluginArchiveBase64: rawPluginB64,
  });
  assert.equal(preflight.suggestedKind, "plugin");
  assert.equal(preflight.isStandalonePlugin, true);
  assert.equal(preflight.suggestedSlug, "demo-wechat");
  assert.equal(preflight.suggestedVersion, "0.2.0");
  assert.equal(preflight.suggestedCategory, "product");
  assert.equal(preflight.counts.plugins, 1);
  assert.equal(preflight.securitySummary.hasPluginDaemon, true);
  assert.equal(preflight.securitySummary.hasPluginSidecar, true);
  assert.ok(preflight.pluginPreviews["demo-wechat"]?.checksumVerified);

  const exportedStandalone = await engineA.handle("marketplace_export_kpack", {
    title: "微信测试插件",
    slug: "demo-wechat",
    summary: "接入个人微信并支持远程审批",
    category: "product",
    version: "0.2.0",
    pluginArchiveBase64: rawPluginB64,
  });
  assert.equal(exportedStandalone.filename, "demo-wechat.kplugin");
  assert.equal(exportedStandalone.manifest.kind, "plugin");
  assert.equal(exportedStandalone.manifest.counts.plugins, 1);
  assert.equal(exportedStandalone.archiveBase64, rawPluginB64, "Standalone .kplugin archive must stay untouched");

  // 2. Consumer inspects & installs the native .kplugin via marketplace RPCs
  const dirB = makeTempDir(t, "kl-market-plugin-consumer-");
  const storeB = new AgentStore(dirB);
  const engineB = new AgentEngine(storeB, async () => ({}), () => {});
  t.after(() => {
    engineB.close();
    storeB.close();
  });
  seedTestTeam(storeB.workspace);

  const inspected = await engineB.handle("marketplace_inspect_template", {
    archiveBase64: exportedStandalone.archiveBase64,
  });
  assert.equal(inspected.preview.isNativeKplugin, true);
  assert.equal(inspected.preview.checksumVerified, true);
  assert.equal(inspected.preview.manifest.kind, "plugin");
  assert.equal(inspected.preview.pluginPreviews["demo-wechat"]?.sidecarCommand, "wx");
  assert.equal(inspected.preview.pluginPreviews["demo-wechat"]?.sidecarInstallPackage, "@agent-wechat/cli");
  assert.match(inspected.preview.pluginPreviews["demo-wechat"]?.riskNotice ?? "", /风控风险/);

  const installed = await engineB.handle("marketplace_install_remix", {
    source: "cloud",
    slug: "demo-wechat",
    archiveBase64: inspected.archiveBase64,
  });
  assert.equal(installed.created.plugins.length, 1);
  assert.equal(installed.created.plugins[0].slug, "demo-wechat");
  assert.equal(installed.created.plugins[0].name, "微信测试插件");
  assert.equal(installed.created.plugins[0].version, "0.2.0");
  assert.equal(installed.created.plugins[0].hasConnectors, true);

  const pluginsAfter = await engineB.handle("plugins_list", {});
  assert.ok(pluginsAfter.some((p) => p.slug === "demo-wechat" && p.enabled));

  // Re-inspecting shows upgrade conflict cleanly
  const reInspected = await engineB.handle("marketplace_inspect_template", {
    archiveBase64: exportedStandalone.archiveBase64,
  });
  assert.equal(reInspected.preview.pluginPreviews["demo-wechat"]?.isUpgrade, true);
  assert.ok(reInspected.preview.conflicts.plugins.includes("demo-wechat"));
  const skipped = await engineB.handle("marketplace_install_remix", {
    source: "cloud", slug: "demo-wechat", archiveBase64: inspected.archiveBase64, conflictMode: "skip",
  });
  assert.equal(skipped.installedRecordId, "");
  assert.equal(listInstalledTemplates(storeB)[0].id, installed.installedRecordId);

  // 3. Re-export installed plugin TOGETHER with a Partner as a .kpack bundle, and install into Workspace C
  const partnerB = storeB.workspace.upsertAgent({
    orgId: storeB.workspace.getActiveOrganizationId() ?? undefined,
    name: "微信值班助理",
    slug: "wechat-duty-assistant",
    description: "自动处理微信远程审批与消息摘要",
    systemPrompt: "你是微信值班助理。",
  });
  const exportedBundle = await engineB.handle("marketplace_export_kpack", {
    title: "微信值班完整套件",
    summary: "含值班助理伙伴与微信插件",
    category: "product",
    agentIds: [partnerB.id],
    pluginSlugs: ["demo-wechat"],
  });
  assert.equal(exportedBundle.filename, "wechat-duty-suite.kpack".replace("wechat-duty-suite", exportedBundle.slug));
  assert.equal(exportedBundle.manifest.kind, "bundle");
  assert.equal(exportedBundle.manifest.counts.partners, 1);
  assert.equal(exportedBundle.manifest.counts.plugins, 1);

  const dirC = makeTempDir(t, "kl-market-bundle-consumer-");
  const storeC = new AgentStore(dirC);
  const engineC = new AgentEngine(storeC, async () => ({}), () => {});
  t.after(() => {
    engineC.close();
    storeC.close();
  });
  seedTestTeam(storeC.workspace);

  const bundleInspect = await engineC.handle("marketplace_inspect_template", {
    archiveBase64: exportedBundle.archiveBase64,
  });
  assert.equal(bundleInspect.preview.isNativeKplugin, undefined);
  assert.equal(bundleInspect.preview.checksumVerified, true);
  assert.ok(bundleInspect.preview.pluginPreviews["demo-wechat"]);

  const bundleInstall = await engineC.handle("marketplace_install_remix", {
    source: "file",
    archiveBase64: bundleInspect.archiveBase64,
  });
  assert.equal(bundleInstall.created.partners.length, 1);
  assert.equal(bundleInstall.created.plugins.length, 1);
  assert.equal(bundleInstall.created.plugins[0].slug, "demo-wechat");

  // 4. Verify real agent-wechat.kplugin binary (if present in sibling dev worktree) passes full preflight + inspect + install
  const testDir = dirname(fileURLToPath(import.meta.url));
  const realWechatKplugin = resolve(testDir, "../../../dev/Keyline-Agent-WeChat/dist/agent-wechat.kplugin");
  const siblingWechatKplugin = resolve(testDir, "../../../Keyline-Agent-WeChat/dist/agent-wechat.kplugin");
  const resolvedWechatPath = existsSync(realWechatKplugin)
    ? realWechatKplugin
    : existsSync(siblingWechatKplugin)
      ? siblingWechatKplugin
      : null;
  if (resolvedWechatPath) {
    const wechatB64 = readFileSync(resolvedWechatPath).toString("base64");
    const wechatPreflight = await engineA.handle("marketplace_preflight_pack", {
      pluginArchiveBase64: wechatB64,
    });
    assert.equal(wechatPreflight.suggestedKind, "plugin");
    assert.equal(wechatPreflight.suggestedSlug, "agent-wechat");
    assert.equal(wechatPreflight.isStandalonePlugin, true);
    const entries = extractZipArchive(Buffer.from(wechatB64, "base64"));
    const { icon } = JSON.parse(entries.find(entry => entry.name === "manifest.json").data);
    const image = entries.find(entry => entry.name === icon).data;
    assert.match(wechatPreflight.suggestedIcon ?? "", /^data:image\/(?:svg\+xml|png|jpeg|webp);base64,/);
    assert.equal(wechatPreflight.suggestedIcon.split(",")[1], image.toString("base64"));
    assert.equal(wechatPreflight.pluginPreviews["agent-wechat"]?.checksumVerified, true);

    const wechatInstall = await engineC.handle("marketplace_install_remix", {
      source: "file",
      archiveBase64: wechatB64,
    });
    assert.equal(wechatInstall.created.plugins.length, 1);
    assert.equal(wechatInstall.created.plugins[0].slug, "agent-wechat");
    assert.equal(wechatInstall.created.plugins[0].hasConnectors, true);
  }
});

test("Marketplace negotiates the same compatible artifact on every public route and guards legacy servers", async () => {
  const calls = [];
  let connectorProvider;
  let compatibilityVersion;
  let stale = false;
  const cloud = {
    getServerUrl: () => "https://market.example.test",
    isSignedIn: () => false,
    authenticatedJson: async (path, opts) => {
      calls.push([new URL(path, cloud.getServerUrl()), opts.method]);
      return { ok: true, template: { slug: "sample" }, items: [] };
    },
  };
  const client = new TemplateMarketplaceClient(cloud, async url => {
    const u = new URL(url);
    calls.push([u, "GET"]);
    if (u.pathname.endsWith("/download")) return new Response("sample");
    return Response.json({ok: true, compatibilityVersion, connectorProvider, items: [], template: {
      slug: "sample", ...(stale ? {packSha256: "0".repeat(64)} : {}),
    }});
  });
  await client.listCatalog({kind:"plugin"});
  await client.listMine();
  await client.updateTemplate("sample", {title:"updated"});
  await client.downloadTemplateArchive("sample", {trackInstall:false});
  assert.equal(calls.length, 5);
  assert.equal(calls[3][0].searchParams.get("track"), "0");
  for (const [url] of calls) {
    assert.equal(url.searchParams.get("pluginSchema"), "3");
    assert.equal(url.searchParams.get("connectorProvider"), "1");
    assert.equal(url.searchParams.get("startOnEnable"), "1");
    assert.equal(url.searchParams.get("os"), {darwin:"macos",win32:"windows"}[process.platform] || "linux");
  }
  const publish = compatibility => client.publishTemplate({manifest: {compatibility}});
  await assert.rejects(publish({pluginSchema:1,os:["windows"]}), /升级市场服务/);
  await assert.rejects(publish({pluginSchema:3}), /升级市场服务/);
  await assert.rejects(publish({pluginSchema:1,startOnEnable:true}), /升级市场服务/);
  assert.equal(calls.filter(([,m])=>m==="POST").length,0);
  await publish({pluginSchema:1});
  compatibilityVersion = 1;
  await publish({pluginSchema:3});
  assert.equal(calls.filter(([,m])=>m==="POST").length,2);
  await assert.rejects(publish({pluginSchema:3,connectorProvider:1}), /升级市场服务/);
  assert.equal(calls.filter(([,m]) => m==="POST").length, 2);
  connectorProvider = 1;
  await publish({pluginSchema:3,connectorProvider:1});
  assert.equal(calls.filter(([,m]) => m==="POST").length, 3);
  stale = true;
  await assert.rejects(client.downloadTemplateArchive("sample"), /版本不一致/);
  await client.listCatalog({spaceId:"space"});
  assert.equal(calls.at(-1)[0].searchParams.has("pluginSchema"),false);
});

test("Cross-platform publishing checks archive and keeps local install gates; bundle requirements use intersection", async t => {
  const dir = makeTempDir(t);
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  t.after(() => { engine.close(); store.close(); });
  seedTestTeam(store.workspace);
  const other = process.platform === "win32" ? "macos" : "windows";
  const local = {darwin:"macos",win32:"windows"}[process.platform] || "linux";
  function archive(slug, os, version, startOnEnable) {
    const pkg = join(dir,slug);
    mkdirSync(pkg);
    writeFileSync(join(pkg,"manifest.json"),JSON.stringify({
      schemaVersion:version,kind:"plugin",slug,os,name:"Test Plugin",author:"Test",version:"1.2.3",
      category:"product",tagline:"Test",riskLevel:"standard",
      runtime:{mode:"daemon",transport:"stdio",entry:"bridge.mjs",permissions:["process:sidecar","net:all"],
        ...(startOnEnable ? {startOnEnable,sidecar:{command:"helper"}} : {})},
      contributes: version > 1 ? {accounts:[{id:"work", title:"Work", mcpUrl:"https://example.test/mcp",mcpDiscovery:true}]} : {},
    }));
    writeFileSync(join(pkg,"bridge.mjs"),"export default {};");
    return packKeylinePluginDir(pkg).archive;
  }
  const remote = archive("test-other",[other],1,true);
  const pluginArchiveBase64 = remote.toString("base64");
  const exported = await engine.handle("marketplace_export_kpack",{title:"Test",pluginArchiveBase64});
  assert.deepEqual(exported.manifest.compatibility,{pluginSchema:1,os:[other],startOnEnable:true});
  assert.equal(exported.archiveBase64,pluginArchiveBase64);
  await assert.rejects(async()=>engine.handle("marketplace_inspect_template",{archiveBase64:pluginArchiveBase64}),/仅支持/);
  await assert.rejects(engine.plugins.importPlugin({archiveBuffer:remote,enable:false}),/仅支持/);
  for (const [slug,os] of [["test-common",[local,other]],["test-local",[local]]]) {
    await engine.plugins.importPlugin({archiveBuffer:archive(slug,os,3,false),enable:false});
  }
  const mix = pluginSlugs => engine.handle("marketplace_export_kpack",{title:"Bundle",pluginArchiveBase64,pluginSlugs});
  const bundle = await mix(["test-common"]);
  assert.deepEqual(bundle.manifest.compatibility,{pluginSchema:3,os:[other],startOnEnable:true});
  const inspected = inspectKpackArchive(store, bundle.archiveBase64, engine.plugins);
  assert.equal(inspected.checksumVerified,true);
  assert.equal(inspected.pluginPreviews["test-other"], undefined);
  await assert.rejects(installKpackArchive(store,bundle.archiveBase64,{},engine.plugins),/仅支持/);
  assert.equal(engine.plugins.getPlugin("test-common").enabled,false);
  await assert.rejects(async()=>mix(["test-local"]),/共同支持/);
});

test("Plugin receipts follow package installs across toggles and restarts, never local overrides or reinstalls", async t => {
  const dataDir = makeTempDir(t);
  const store = new AgentStore(dataDir);
  t.after(() => store.close());
  const pkg = makeTempDir(t);
  const slug = "daily-clock";
  writeFileSync(join(pkg, "manifest.json"), JSON.stringify({
    schemaVersion: 1, kind: "plugin", slug, name: "Clock", author: "Test", version: "1.0.0", tagline: "Clock",
    runtime: { mode: "daemon", transport: "stdio", entry: "bridge.mjs", permissions: [] }, contributes: {},
  }));
  writeFileSync(join(pkg, "bridge.mjs"), "export default {};");
  const archiveBuffer = packKeylinePluginDir(pkg).archive;
  const registry = new KeylinePluginRegistry({ dataDir });
  t.after(() => registry.stopAll());
  const origin = { source: "cloud", sourceSlug: "original-clock", templateId: "clock" };
  await installKpackArchive(store, archiveBuffer, origin, registry);
  const [receipt] = listInstalledTemplates(store);
  const plugin = registry.getPlugin(slug);
  assert.ok(plugin.packageInstallId);
  assert.equal(receipt.pluginInstallIds[slug], plugin.packageInstallId);
  const selection = { pluginSlugs: [slug] };
  const provenance = () => buildPackDraftPreflight(store, selection, registry).detectedRemixedFrom;
  assert.equal(provenance().slug, origin.sourceSlug);
  const pluginArchiveBase64 = archiveBuffer.toString("base64");
  assert.equal(buildPackDraftPreflight(store, { pluginArchiveBase64 }, registry).detectedRemixedFrom, undefined);
  for (const enabled of [false, true]) {
    const toggled = await registry.togglePlugin(slug, enabled);
    assert.equal(matchesPluginAcquisition(receipt, toggled), true);
    const restarted = new KeylinePluginRegistry({ dataDir });
    restarted.loadInstalledPlugins();
    assert.equal(matchesPluginAcquisition(receipt, restarted.getPlugin(slug)), true);
    await restarted.stopAll();
  }

  const replacement = await registry.importPlugin({ directoryPath: pkg });
  assert.equal(replacement.installedAt, plugin.installedAt);
  assert.notEqual(replacement.packageInstallId, plugin.packageInstallId);
  assert.equal(matchesPluginAcquisition(receipt, replacement), false);
  assert.equal(provenance(), undefined);
  await registry.uninstallPlugin(slug);
  const local = await registry.importPlugin({ archiveBuffer });
  assert.equal(matchesPluginAcquisition(receipt, local), false);
  assert.equal(provenance(), undefined);

  const shortcut = store.workspace.upsertQuickAction({ title: "Clock", kind: "agent_prompt", promptTemplate: "Time" });
  const bundle = exportKpackArchive(store, { title: "Team clock", playbookIds: [shortcut.id], ...selection }, registry);
  assert.equal(bundle.manifest.remixedFrom, undefined);
  const team = { ...origin, originScope: "space", originSpaceId: "team", sourceSlug: "team-clock" };
  await installKpackArchive(store, bundle.archiveBase64, team, registry);
  const fromTeam = registry.getPlugin(slug);
  assert.equal(provenance().slug, team.sourceSlug);
  await installKpackArchive(store, bundle.archiveBase64, { ...team, selectedPluginSlugs: [] }, registry);
  const kept = listInstalledTemplates(store).find(record => record.originSpaceId === team.originSpaceId);
  assert.deepEqual(kept.previousEntityIds.plugins, [slug]);
  assert.equal(matchesPluginAcquisition(kept, fromTeam), true);
  assert.equal(provenance().slug, team.sourceSlug);
  await registry.importPlugin({ archiveBuffer });
  assert.equal(provenance(), undefined);
});

test("Prebuilt marketplace packs are revalidated offline and preserve reviewed bytes", async t => {
  const dir = makeTempDir(t);
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  t.after(() => { engine.close(); store.close(); });
  seedTestTeam(store.workspace);
  const tool = createSampleCustomMicroTool(store, dir);
  engine.cloudService.init = async () => {};
  engine.cloudService.isSignedIn = () => true;
  const requests = [];
  engine.marketplaceClient.publishTemplate = async payload => {
    requests.push(payload);
    return { template: { slug: payload.slug }, updatedExisting: false };
  };
  const spec = { kind: "tool", title: "Sample", slug: "sample-tool", version: "1.0.0", toolIds: [tool.id] };
  const pack = exportKpackArchive(store, spec, engine.plugins);
  const pkg = join(dir, "sample-plugin");
  mkdirSync(pkg);
  writeFileSync(join(pkg, "manifest.json"), JSON.stringify({
    schemaVersion: 1, kind: "plugin", slug: "sample-plugin", name: "Sample Plugin", author: "Test",
    version: "1.0.0", category: "product", tagline: "Sample", riskLevel: "standard",
    runtime: { mode: "daemon", transport: "stdio", entry: "bridge.mjs", permissions: [] }, contributes: {},
  }));
  writeFileSync(join(pkg, "bridge.mjs"), 'throw new Error("Should not execute");');
  const pluginArchiveBase64 = packKeylinePluginDir(pkg).archive.toString("base64");
  const bundle = exportKpackArchive(store, { ...spec, kind: "bundle", slug: "sample-bundle", pluginArchiveBase64 }, engine.plugins);
  function publish(source, buffer = Buffer.from(source.archiveBase64, "base64"), extra = {}) {
    const { title, slug, version, kind } = source.manifest;
    return engine.handle("marketplace_publish", {
      title, slug, version, kind, visibility: "public", archiveSha256: sha256Hex(buffer),
      archiveBase64: buffer.toString("base64"), ...extra,
    });
  }
  for (const source of [pack, bundle]) {
    await publish(source);
    assert.equal(requests.at(-1).archiveBase64, source.archiveBase64);
    assert.deepEqual(requests.at(-1).manifest, source.manifest);
  }
  assert.equal(engine.plugins.getPlugin("sample-plugin"), null);
  function tamper(change, source = pack) {
    const entries = extractZipArchive(Buffer.from(source.archiveBase64, "base64")).filter(e => e.name !== "checksums.json");
    change(entries);
    const data = Buffer.from(JSON.stringify(buildChecksumsDocument(entries), null, 2));
    return createZipArchive([...entries, { name: "checksums.json", data }]);
  }
  for (const extra of [{ slug: "other" }, { pluginArchiveBase64 }, { visibility: "space" }, { archiveSha256: "0".repeat(64) }]) {
    await assert.rejects(publish(pack, undefined, extra));
  }
  for (const suffix of [".ktool", ".kplugin"]) {
    const unsigned = tamper(entries => {
      const item = entries.find(e => e.name.endsWith(suffix));
      item.data = createZipArchive(extractZipArchive(item.data).filter(e => e.name !== "checksums.json"));
    }, bundle);
    await assert.rejects(publish(bundle, unsigned), /校验清单/);
  }
  for (const change of [
    m => { m.summary = "Workspace /Users/alice/work"; },
    m => { m.contents.tools[0].archivePath = "../sample.ktool"; },
    m => { m.securitySummary = {}; },
    m => { m.contents.skills = [{ id: "unknown" }]; },
  ]) {
    await assert.rejects(publish(pack, tamper(entries => {
      const file = entries.find(e => e.name === "manifest.json");
      const m = JSON.parse(file.data);
      change(m);
      file.data = Buffer.from(JSON.stringify(m, null, 2));
    })));
  }
  const extras = tamper(entries => entries.push({ name: "other", data: Buffer.from("unrelated") }));
  await assert.rejects(publish(pack, extras), /未声明/);
  const renamed = Buffer.from(pack.archiveBase64, "base64");
  renamed[30] = 0x78;
  await assert.rejects(publish(pack, renamed), /原始导出/);
  assert.equal(requests.length, 2);
});

test("Pack start remaps to the actual acquisition and never launches a skipped or unrelated tool", async t => {
  const dir = makeTempDir(t);
  const sender = new AgentStore(dir), receiver = new AgentStore(makeTempDir(t));
  t.after(() => { sender.close(); receiver.close(); });
  const tool = createSampleCustomMicroTool(sender, dir);
  const options = { title: "比价", toolIds: [tool.id], start: { kind: "tool", key: tool.id, label: "开始比价", example: true } };
  const pack = exportKpackArchive(sender, options);
  assert.equal(pack.manifest.start.key, tool.slug);
  assert.throws(() => exportKpackArchive(sender, { ...options, start: {kind:"tool", key:"unselected"} }), /入口/);
  const first = await installKpackArchive(receiver, pack.archiveBase64);
  assert.deepEqual(first.start, { ...options.start, key: first.created.tools[0].id });
  const copy = await installKpackArchive(receiver, pack.archiveBase64, { conflictMode: "rename_copy" });
  assert.notEqual(copy.start.key, first.start.key);
  assert.equal(copy.start.key, copy.created.tools[0].id);
  assert.deepEqual(listInstalledTemplates(receiver).find(r => r.id === copy.installedRecordId).start, copy.start);
  const skipped = await installKpackArchive(receiver, pack.archiveBase64, { conflictMode: "skip" });
  assert.equal(skipped.start, undefined);
});

test("Repeated installations keep active rules intact and prevent duplicate sources on enable and edit", async t => {
  const sender = new AgentStore(makeTempDir(t)), receiver = new AgentStore(makeTempDir(t));
  t.after(() => { sender.close(); receiver.close(); });
  const daily = sender.createSchedule({
    requestId: "once-per-day", title: "检查门店", text: "整理经营变化", startsAt: Date.now() + 3600000,
    timeZone: "Asia/Shanghai", cadence: "daily",
  });
  const pack = exportKpackArchive(sender, { title: "门店", scheduleIds: [daily.id], start: { kind: "automation", key: daily.id } });
  const install = async () => {
    const result = await installKpackArchive(receiver, pack.archiveBase64, { conflictMode: "overwrite" });
    const rule = receiver.background.schedule(result.created.automations[0].id);
    assert.equal(result.start.key, rule.id);
    assert.equal(rule.enabled, false);
    return rule;
  };
  const first = await install();
  const configure = (rule, projectId, toolInputJson) => receiver.updateSchedule(rule.id, { ...rule, projectId, toolInputJson });
  configure(first, "store-a", '{"x":1,"y":2}');
  receiver.setScheduleEnabled(first.id, true);
  const second = await install();
  assert.ok(first.packRuleId && first.packRuleId === second.packRuleId);
  assert.equal(second.projectId, undefined);
  assert.equal(receiver.background.schedule(first.id).enabled, true);
  configure(second, "store-a", '{"y":2, "x":1}');
  assert.throws(() => receiver.setScheduleEnabled(second.id, true), /先暂停/);
  configure(second, "store-b", '{"y":2,"x":1}');
  receiver.setScheduleEnabled(second.id, true);
  assert.throws(() => configure(second, "store-a", '{"y":2,"x":1}'), /先暂停/);
  receiver.setScheduleEnabled(first.id, false);
  assert.equal(configure(second, "store-a", '{"x":1,"y":2}').enabled, true);
  const exported = exportKpackArchive(receiver, { title: "安全分享", scheduleIds: [second.id] });
  assert.ok(!JSON.stringify(exported.manifest).includes(first.packRuleId));
});
