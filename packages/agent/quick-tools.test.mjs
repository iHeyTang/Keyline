import assert from "node:assert/strict";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";
import { seedTestTeam } from "./test-team-fixture.mjs";
import {
  evaluateSimpleMath, formatUnixTimestamp, inspectClipboardPreview,
  renderQuickActionPrompt, runQuickTransform,
} from "../../src/shared/quick-tools.ts";
import { createTemporaryDirectory } from "./test-temp-directory.mjs";

test("seeds built-in quick actions, supports CRUD, surface filtering, and launcher pins in SQLite", (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-quick-tools-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  const engine = new AgentEngine(store, async () => ({}), () => {});
  onCleanup(() => engine.close());

  const all = engine.handle("quick_actions_list", {});
  assert.ok(all.length >= 6);
  assert.ok(all.some((a) => a.id === "qa:summarize" && a.kind === "agent_prompt"));
  assert.ok(all.some((a) => a.id === "qa:json-format-copy" && a.kind === "transform_copy"));

  const created = engine.handle("quick_action_upsert", {
    title: "整理周报亮点",
    description: "将工作记录润色成 3 条周报",
    kind: "agent_prompt",
    agentId: "agent:general",
    promptTemplate: "请把以下内容整理为周报：\n\n{{input}}",
    showInLauncher: true,
    showInContext: false,
    pinned: true,
  });
  assert.equal(created.title, "整理周报亮点");
  assert.equal(created.showInContext, false);
  assert.equal(created.isBuiltin, false);

  const contextOnly = engine.handle("quick_actions_list", { surface: "context" });
  assert.equal(contextOnly.some((a) => a.id === created.id), false);

  const launcherOnly = engine.handle("quick_actions_list", { surface: "launcher" });
  assert.equal(launcherOnly.some((a) => a.id === created.id), true);

  const pins = engine.handle("launcher_pins_set", {
    ids: ["keyline.json-viewer", "keyline.translation", "keyline.json-viewer"],
  });
  assert.deepEqual(pins, ["keyline.json-viewer", "keyline.translation"]);
  assert.deepEqual(engine.handle("launcher_pins_get", {}), ["keyline.json-viewer", "keyline.translation"]);

  const bundle = engine.handle("channel_workspace_bundle", {});
  assert.ok(Array.isArray(bundle.quickActions));
  assert.deepEqual(bundle.launcherPins, ["keyline.json-viewer", "keyline.translation"]);

  const removed = engine.handle("quick_action_delete", { id: created.id });
  assert.deepEqual(removed, { deleted: true });
  assert.equal(engine.handle("quick_actions_list", {}).some((a) => a.id === created.id), false);
});

test("migrates an existing v2 database to v3 and seeds built-in quick actions", (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-quick-tools-");
  const store1 = new AgentStore(dir);
  const unregisterStore1 = onCleanup(() => store1.close());
  store1.workspace.upsertAgent({
    id: "agent:coder",
    slug: "coder",
    name: "研发伙伴",
    workspacePolicy: "git_worktree",
  });
  // Simulate a pre-v3 (user_version = 2) database that had no quick_actions seeded yet and legacy builtin git_worktree policy.
  store1.db.exec(`
    PRAGMA foreign_keys = OFF;
    DELETE FROM quick_actions;
    DELETE FROM channels WHERE primary_agent_id != 'agent:coder';
    DELETE FROM agents WHERE id != 'agent:coder';
    UPDATE agents SET is_builtin = 1, workspace_policy = 'git_worktree' WHERE id = 'agent:coder';
    PRAGMA user_version = 2;
  `);
  store1.close();
  unregisterStore1();

  const store2 = new AgentStore(dir);
  onCleanup(() => store2.close());
  const actions = store2.workspace.listQuickActions();
  assert.ok(actions.length >= 6, "v2->v3 migration must seed built-in quick actions");
  assert.ok(actions.some((a) => a.id === "qa:summarize"));
  assert.equal(store2.workspace.getAgent("agent:coder").workspacePolicy, "isolated_dir");
});

test("classifies clipboard content cleanly for zero-jump cards and transforms", () => {
  // Math
  assert.equal(evaluateSimpleMath("(1280 * 0.5) + 42"), "682");
  assert.equal(evaluateSimpleMath("13800138000"), null);
  assert.equal(evaluateSimpleMath("1 / 0"), null);
  const mathCard = inspectClipboardPreview({ sequence: 1, kind: "text", text: "365 * 24" });
  assert.equal(mathCard?.kind, "math");
  assert.equal(mathCard?.copyText, "8760");

  // Color
  const colorCard = inspectClipboardPreview({ sequence: 2, kind: "text", text: "#0ea5e9" });
  assert.equal(colorCard?.kind, "color");
  assert.equal(colorCard?.swatch, "#0EA5E9");
  assert.equal(colorCard?.copyText, "rgb(14, 165, 233)");

  // Timestamp
  const ts = formatUnixTimestamp("1700000000");
  assert.ok(ts && ts.unit === "秒" && ts.formatted.startsWith("2023-"));
  const tsCard = inspectClipboardPreview({ sequence: 3, kind: "text", text: "1700000000" });
  assert.equal(tsCard?.kind, "timestamp");

  // JSON
  const jsonCard = inspectClipboardPreview({ sequence: 4, kind: "text", text: "{\"a\":1,\"b\":[2,3]}" });
  assert.equal(jsonCard?.kind, "json");
  assert.equal(jsonCard?.openExtensionId, "keyline.json-viewer");
  assert.equal(jsonCard?.agentId, "agent:coder");
  assert.ok(jsonCard?.copyText?.includes("\n"));

  // URL
  const urlCard = inspectClipboardPreview({ sequence: 5, kind: "text", text: "https://example.com/docs/v1" });
  assert.equal(urlCard?.kind, "url");
  assert.equal(urlCard?.openExtensionId, "keyline.qr-code");

  // Foreign text
  const foreignCard = inspectClipboardPreview({
    sequence: 6,
    kind: "text",
    text: "Shipping reliable desktop assistants takes careful engineering.",
  });
  assert.equal(foreignCard?.kind, "foreign_text");
  assert.equal(foreignCard?.agentId, "agent:general");
  assert.ok(foreignCard?.agentPrompt?.includes("翻译"));

  // Image
  const imgCard = inspectClipboardPreview({
    sequence: 7,
    kind: "image",
    imageBase64: "iVBORw0KGgo=",
    imageWidth: 1440,
    imageHeight: 900,
  });
  assert.equal(imgCard?.kind, "image");
  assert.equal(imgCard?.openExtensionId, "keyline.qr-code");
  assert.equal(imgCard?.agentId, "agent:general");

  // Deterministic transforms
  assert.equal(runQuickTransform("json_format", "{\"k\":1}").output, "{\n  \"k\": 1\n}");
  assert.equal(runQuickTransform("json_minify", "{\n  \"k\": 1\n}").output, "{\"k\":1}");
  assert.equal(runQuickTransform("strip_formatting", "a  \r\n\r\n\r\nb\u200B").output, "a\n\nb");
  assert.equal(runQuickTransform("url_decode", "hello%20%E4%B8%96%E7%95%8C").output, "hello 世界");
  assert.equal(runQuickTransform("url_encode", "hello 世界").output, "hello%20%E4%B8%96%E7%95%8C");
  assert.throws(() => runQuickTransform("json_format", "not-json"), /JSON/);

  // Prompt rendering
  assert.equal(renderQuickActionPrompt("总结：\n{{input}}", "hello"), "总结：\nhello");
  assert.equal(renderQuickActionPrompt("总结", "hello"), "总结\n\nhello");
});
