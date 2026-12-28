import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";
import { createTemporaryDirectory } from "./test-temp-directory.mjs";

test("quick actions and group reply judgments store cache counters once without a conversation run", async t => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-quick-usage-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  const engine = new AgentEngine(store, async () => ({}), () => {});
  onCleanup(() => engine.close());
  const org = store.workspace.upsertOrganization({ name: "群聊" });
  const provider = store.workspace.upsertProvider({
    id: "rt:quick-test", name: "Local", kind: "cli_process", preset: "codex", command: process.execPath, available: true,
  });
  const agent = store.workspace.upsertAgent({ orgId: org.id, name: "伙伴", runtimeProviderId: provider.id });
  engine.pickQuickExternalRuntime = () => ({ provider, agent });
  engine.adapterFor = () => ({
    async run(request, emit) {
      assert.equal(request.quickMode, true);
      emit({ type: "usage", usage: { inputTokens: 40, cachedInputTokens: 30 } });
      emit({ type: "usage", usage: { inputTokens: 90, cachedInputTokens: 65, outputTokens: 10 } });
      emit({ type: "completed", finalText: '{"reply":false,"reason":"旁听"}' });
    },
  });
  await engine.handle("context_quick_run", { actionId: "polish", orgId: org.id, agentId: agent.id, text: "你好" });
  const judge = text => engine.connectors.deps.onJudgeGroupReply({
    agentId: agent.id, event: { text, mentions: [] }, triageLevel: "P2", recentEvents: [], sameGroupPeers: [],
  });
  assert.equal((await judge("谢谢")).method, "precheck");
  assert.equal((await judge("今天怎么样？")).method, "llm");
  const rows = store.db.prepare("SELECT * FROM usage_ledger ORDER BY rowid").all();
  assert.deepEqual(rows.map(r => [r.tool_id, r.agent_id]), [["polish", agent.id], ["smart_judge", null]]);
  for (const row of rows) {
    assert.equal(row.run_id, null);
    assert.equal(row.provider_id, provider.id);
    assert.equal(row.input_tokens, 90);
    assert.equal(row.cached_input_tokens, 65);
    assert.equal(row.cache_write_tokens, null);
    assert.equal(row.output_tokens, 10);
  }
});

test("single partner in an organization resolves all quick actions and supports routing snapshot updates", () => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-qa-routing-"));
  try {
    const store = new AgentStore(dir);
    const org = store.workspace.upsertOrganization({ name: "研发团队", mission: "高效交付" });
    store.workspace.setActiveOrganizationId(org.id);

    // Before any agent exists in the new org, no quick-action handler is resolved.
    assert.equal(store.workspace.resolveQuickActionAgent("translate", { orgId: org.id }), undefined);

    // Creating the org's single partner automatically resolves it for all quick actions.
    const first = store.workspace.upsertAgent({
      orgId: org.id,
      name: "一号伙伴",
      description: "全能首发伙伴",
    });
    assert.equal(store.workspace.resolveQuickActionAgent("translate_image", { orgId: org.id })?.id, first.id);
    assert.equal(store.workspace.resolveQuickActionAgent("ocr_image", { orgId: org.id })?.id, first.id);
    assert.equal(store.workspace.resolveQuickActionAgent("polish", { orgId: org.id })?.id, first.id);

    // Creating a second active partner in the same org is rejected in v32 single-partner mode.
    assert.throws(
      () => store.workspace.upsertAgent({ orgId: org.id, name: "代码专家", description: "专精报错与代码优化" }),
      /唯一一位总伙伴/,
    );

    // Storing explicit routing config for the single partner persists cleanly.
    store.workspace.setQuickActionRouting({
      defaultAgentId: first.id,
      actionAgents: { explain_error: first.id },
    }, org.id);
    assert.equal(store.workspace.getQuickActionRouting(org.id).defaultAgentId, first.id);
    assert.equal(store.workspace.getQuickActionRouting(org.id).actionAgents.explain_error, first.id);
    assert.equal(store.workspace.resolveQuickActionAgent("explain_error", { orgId: org.id })?.id, first.id);

    // Archiving the org's partner clears active quick-action resolution until a replacement partner is created.
    store.workspace.setAgentArchived(first.id, true);
    assert.equal(store.workspace.resolveQuickActionAgent("translate_image", { orgId: org.id }), undefined);
    const replacement = store.workspace.upsertAgent({
      orgId: org.id,
      name: "新总伙伴",
      description: "接管工作区",
    });
    assert.equal(store.workspace.resolveQuickActionAgent("explain_error", { orgId: org.id })?.id, replacement.id);

    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("AgentEngine exposes quick_action_routing_get, quick_action_routing_update, and bundle routing", () => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-qa-engine-"));
  try {
    const store = new AgentStore(dir);
    const engine = new AgentEngine(store, async () => ({}), () => {});
    try {
      const org = engine.handle("organization_upsert", { name: "产品部", mission: "打造丝滑桌面体验" });
      const first = engine.handle("agent_upsert", { orgId: org.id, name: "一号伙伴", description: "默认承接" });

      const initial = engine.handle("quick_action_routing_get", { orgId: org.id });
      assert.equal(initial.resolvedDefaultAgentId, first.id);
      assert.equal(initial.resolvedActionAgents.translate_image, first.id);
      assert.equal(initial.resolvedActionAgents.explain_error, first.id);
      assert.equal(initial.agents.length, 1);

      const updated = engine.handle("quick_action_routing_update", {
        orgId: org.id,
        defaultAgentId: first.id,
        actionAgents: { translate: first.id, translate_image: first.id },
      });
      assert.equal(updated.routing.actionAgents.translate, first.id);
      assert.equal(updated.routing.actionAgents.translate_image, first.id);
      assert.equal(updated.resolvedActionAgents.translate_image, first.id);
      assert.equal(updated.resolvedActionAgents.polish, first.id);

      const reset = engine.handle("quick_action_routing_update", {
        orgId: org.id,
        resetActionOverrides: true,
      });
      assert.deepEqual(reset.routing.actionAgents, {});
      assert.equal(reset.resolvedActionAgents.translate_image, first.id);

      const reapplied = engine.handle("quick_action_routing_update", {
        orgId: org.id,
        actionAgents: { translate: first.id },
      });
      assert.equal(reapplied.routing.actionAgents.translate, first.id);

      const bundle = engine.handle("channel_workspace_bundle", { orgId: org.id });
      assert.equal(bundle.quickActionRouting.defaultAgentId, first.id);
      assert.equal(bundle.quickActionRouting.actionAgents.translate, first.id);
    } finally {
      engine.close();
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("unified quick_actions seed canonical 10 prompt actions, resolve single partner, and preserve edits/deletions on restart", () => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-qa-unified-"));
  try {
    const store1 = new AgentStore(dir);
    const org = store1.workspace.upsertOrganization({ name: "统一测试部", mission: "验证合一" });
    store1.workspace.setActiveOrganizationId(org.id);
    const defaultAgent = store1.workspace.upsertAgent({ orgId: org.id, name: "默认伙伴", description: "通用" });

    const seeded = store1.workspace.listQuickActions();
    const promptIds = seeded.filter((a) => a.kind === "agent_prompt").map((a) => a.id);
    for (const id of [
      "qa:translate",
      "qa:polish",
      "qa:summarize",
      "qa:draft_reply",
      "qa:explain_error",
      "qa:improve_code",
      "qa:ocr_image",
      "qa:translate_image",
      "qa:explain_image",
      "qa:summarize_file",
    ]) {
      assert.ok(promptIds.includes(id), `expected canonical built-in ${id}`);
    }
    assert.equal(promptIds.includes("qa:translate-polish"), false);

    // Updating a built-in prompt action preserves acceptsInput ("text") and resolves to the org's single partner.
    const translateQa = store1.workspace.findQuickActionByActionId("translate");
    assert.ok(translateQa);
    const updated = store1.workspace.upsertQuickAction({
      id: translateQa.id,
      title: "地道中译",
      kind: "agent_prompt",
      promptTemplate: "自定义翻译指令\n\n{{input}}",
    });
    assert.equal(updated.acceptsInput, "text");
    assert.equal(store1.workspace.resolveQuickActionAgent("translate", { orgId: org.id })?.id, defaultAgent.id);
    assert.equal(store1.workspace.resolveQuickActionAgent("qa:translate", { orgId: org.id })?.id, defaultAgent.id);
    assert.equal(store1.workspace.resolveQuickActionAgent("polish", { orgId: org.id })?.id, defaultAgent.id);

    // Deleting a built-in shortcut must NOT resurrect it after restart.
    store1.workspace.deleteQuickAction("qa:draft_reply");
    store1.close();

    const store2 = new AgentStore(dir);
    try {
      const afterRestart = store2.workspace.listQuickActions();
      assert.equal(afterRestart.some((a) => a.id === "qa:draft_reply"), false);
      assert.equal(store2.workspace.findQuickActionByActionId("translate")?.title, "地道中译");
    } finally {
      store2.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("legacy quick_actions table upgrades CHECK constraint for 'file' and converges cleanly to v32 single-partner schema", () => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-qa-legacy-upgrade-"));
  try {
    const store1 = new AgentStore(dir);
    const org = store1.workspace.upsertOrganization({ name: "旧版组织", mission: "升级验证" });
    store1.workspace.setActiveOrganizationId(org.id);
    const general = store1.workspace.upsertAgent({ orgId: org.id, name: "默认伙伴", description: "默认" });

    // Simulate pre-unification schema & data: old CHECK without 'file', colliding built-ins, and legacy routing override.
    store1.db.exec(`
      PRAGMA user_version = 10;
      DROP TABLE quick_actions;
      CREATE TABLE quick_actions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        kind TEXT NOT NULL CHECK(kind IN ('agent_prompt', 'extension', 'transform_copy')),
        agent_id TEXT,
        channel_id TEXT,
        prompt_template TEXT,
        auto_send INTEGER NOT NULL DEFAULT 1,
        extension_id TEXT,
        open_in_window INTEGER NOT NULL DEFAULT 0,
        transform TEXT,
        show_in_launcher INTEGER NOT NULL DEFAULT 1,
        show_in_context INTEGER NOT NULL DEFAULT 1,
        accepts_input TEXT NOT NULL DEFAULT 'text' CHECK(accepts_input IN ('any', 'text', 'image', 'none')),
        pinned INTEGER NOT NULL DEFAULT 1,
        sort_order INTEGER NOT NULL DEFAULT 100,
        is_builtin INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;
      INSERT INTO quick_actions (id, title, description, kind, prompt_template, is_builtin, created_at, updated_at)
      VALUES
        ('qa:translate-polish', '翻译并润色', '旧版', 'agent_prompt', '旧提示词', 1, 100, 100),
        ('qa:debug-code', '我改过的查错', '用户改过', 'agent_prompt', '自定义查错', 1, 100, 200);
      DELETE FROM agent_workspace_settings WHERE key IN ('quick_actions.unified_v1_migrated', 'quick_actions.folder_v1_seeded');
    `);
    store1.workspace.setQuickActionRouting({
      defaultAgentId: general.id,
      actionAgents: { ocr_image: general.id },
    }, org.id);
    store1.close();

    const store2 = new AgentStore(dir);
    try {
      const actions = store2.workspace.listQuickActions();
      assert.equal(actions.some((a) => a.id === "qa:summarize_file" && a.acceptsInput === "file"), true);
      assert.equal(actions.some((a) => a.id === "qa:translate-polish"), false, "untouched colliding built-in should be removed");
      assert.equal(actions.some((a) => a.id === "qa:debug-code" && a.title === "我改过的查错"), true, "user-edited built-in must be preserved");

      const ocrQa = store2.workspace.findQuickActionByActionId("ocr_image");
      assert.ok(ocrQa);
      assert.equal(ocrQa.agentId, undefined, "v32 removes per-action agent_id column");
      assert.equal(store2.workspace.resolveQuickActionAgent("ocr_image", { orgId: org.id })?.id, general.id);
      assert.equal(store2.workspace.getQuickActionRouting(org.id).actionAgents.ocr_image, undefined, "migrated override should be cleared from legacy routing map");
      assert.equal(actions.some((a) => a.id === "qa:summarize_folder" && a.acceptsInput === "folder"), true, "folder built-in should be seeded on upgraded DB");
    } finally {
      store2.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("quick_actions persists file acceptExtensions and folder acceptsInput cleanly across updates", () => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-qa-file-folder-"));
  try {
    const store = new AgentStore(dir);
    try {
      const folderBuiltin = store.workspace.findQuickActionByActionId("summarize_folder");
      assert.ok(folderBuiltin);
      assert.equal(folderBuiltin.acceptsInput, "folder");

      const pdfShortcut = store.workspace.upsertQuickAction({
        title: "提取发票金额",
        kind: "agent_prompt",
        promptTemplate: "提取所附发票的抬头、日期与金额",
        acceptsInput: "file",
        acceptExtensions: ["PDF", ".docx", "*.pdf"],
      });
      assert.deepEqual(pdfShortcut.acceptExtensions, [".pdf", ".docx"]);

      // Switching from file -> folder clears acceptExtensions automatically.
      const converted = store.workspace.upsertQuickAction({
        id: pdfShortcut.id,
        title: "梳理发票文件夹",
        kind: "agent_prompt",
        promptTemplate: "统计文件夹内所有发票",
        acceptsInput: "folder",
      });
      assert.equal(converted.acceptsInput, "folder");
      assert.equal(converted.acceptExtensions, undefined);
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("handleContextQuickRun runs in isolated temp cwd, omits partner persona bloat, and reuses configured system assistant runtime when vision-compatible", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-quick-lightweight-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  const engine = new AgentEngine(store, async () => ({}), () => {});
  onCleanup(() => engine.close());

  const org = store.workspace.upsertOrganization({ name: "效率组" });
  store.workspace.setActiveOrganizationId(org.id);
  const heavyProvider = store.workspace.upsertProvider({
    id: "rt:heavy-cli",
    name: "Heavy CLI",
    kind: "cli_process",
    preset: "claude",
    command: process.execPath,
    available: true,
  });
  const lightProvider = store.workspace.upsertProvider({
    id: "rt:light-aux",
    name: "Light Aux",
    kind: "cli_process",
    preset: "gemini",
    command: process.execPath,
    config: { model: "gemini-2.5-flash" },
    available: true,
  });
  const agent = store.workspace.upsertAgent({
    orgId: org.id,
    name: "总伙伴",
    runtimeProviderId: heavyProvider.id,
    systemPrompt: "SUPER_LONG_WORKSPACE_PERSONA_SHOULD_NOT_BE_INJECTED_IN_QUICK_RUN",
    defaultCwd: dir,
  });

  const captured = [];
  engine.adapterFor = () => ({
    async run(request, emit) {
      captured.push({
        providerId: request.provider.id,
        model: request.agent.runtimeOverride?.model,
        cwd: request.cwd,
        taskDir: request.taskDir,
        systemContext: request.systemContext,
        safetyMode: request.executionSafetyMode,
        quickMode: request.quickMode,
      });
      emit({ type: "completed", finalText: "OK" });
    },
  });

  // 1. Default (no explicit system assistant): uses primary partner provider, isolated temp cwd, readonly, no persona bloat
  await engine.handle("context_quick_run", { actionId: "translate", orgId: org.id, text: "Hello" });
  assert.equal(captured.length, 1);
  assert.equal(captured[0].providerId, heavyProvider.id);
  assert.equal(captured[0].cwd, captured[0].taskDir, "quick run must use isolated empty temp dir instead of workspace cwd");
  assert.notEqual(captured[0].cwd, dir);
  assert.equal(captured[0].safetyMode, "readonly");
  assert.equal(captured[0].quickMode, true);
  assert.equal(captured[0].systemContext.includes("SUPER_LONG_WORKSPACE_PERSONA"), false);

  // 2. Explicitly configured system assistant lightweight model is automatically reused for text quick actions
  engine.handle("system_assistant_settings_update", {
    providerId: lightProvider.id,
    model: "deepseek-chat",
  });
  await engine.handle("context_quick_run", { actionId: "polish", orgId: org.id, text: "润色一下" });
  assert.equal(captured.length, 2);
  assert.equal(captured[1].providerId, lightProvider.id);
  assert.equal(captured[1].model, "deepseek-chat");

  // 3. When image input is sent and system assistant model is text-only (deepseek-chat), falls back to primary partner
  await engine.handle("context_quick_run", {
    actionId: "explain_image",
    orgId: org.id,
    images: [{ name: "shot.png", mime: "image/png", base64: "iVBORw0KGgo=" }],
  });
  assert.equal(captured.length, 3);
  assert.equal(captured[2].providerId, heavyProvider.id);
});
