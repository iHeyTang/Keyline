import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { importMicroToolPackage } from "./micro-tool-runner.ts";
import { AgentStore } from "./store.ts";
import { TemplateMarketplaceClient } from "./template-marketplace-client.ts";
import {
  buildPackDraftPreflight,
  exportKlpackArchive,
  findRemixSourceForEntities,
  inspectKlpackArchive,
  installKlpackArchive,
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
        title: "示例微工具",
        version: "1.0.0",
        description: "纯本地示例 A2UI 微工具",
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

test("Sanitization preflight strips secrets, webhooks, and host user paths while discovering linked dependencies", (t) => {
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
  const exported = exportKlpackArchive(store, {
    title: "发布守护全套方案",
    summary: "包含伙伴、指令、微工具、技能与定时草稿",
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

  const preview = inspectKlpackArchive(storeB, exported.archiveBase64);
  assert.equal(preview.checksumVerified, true);
  assert.ok(preview.toolPreviews["hello-calc"]);
  assert.ok(preview.toolPreviews["hello-calc"].permissions.includes("fs:write"));

  const installed = installKlpackArchive(storeB, exported.archiveBase64, {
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

  // Verify Remix lineage detection when user later shares their remixed partner!
  const records = listInstalledTemplates(storeB);
  assert.equal(records.length, 1);
  assert.equal(records[0].templateSlug, "release-guard-suite");

  const remixRef = findRemixSourceForEntities(storeB, { agentIds: [importedPartner.id] });
  assert.equal(remixRef?.slug, "release-guard-suite");
  assert.equal(remixRef?.authorName, "alice");
});

test("Marketplace catalog has no hardcoded built-in templates and AgentEngine RPC installs offline .klpack archives cleanly", async (t) => {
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

  // 3. Offline .klpack export -> inspect -> install still works end-to-end via AgentEngine RPC
  const tool = createSampleCustomMicroTool(store, dir);
  const exported = await engine.handle("marketplace_export_klpack", {
    title: "本地微工具包",
    summary: "离线导出的示例微工具",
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

  const installedList = await targetEngine.handle("marketplace_installed_list", {});
  assert.equal(installedList.records.length, 1);
  assert.equal(installedList.records[0].source, "file");
});
