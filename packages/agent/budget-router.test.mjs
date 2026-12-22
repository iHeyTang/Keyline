import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { evaluateBudgetAndRoute, normalizeBudgetRoutingPolicy } from "./budget-router.ts";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";
import { createTemporaryDirectory } from "./test-temp-directory.mjs";

const prompt = "今天怎么样？";
const stockCodex = "gpt-5.3-codex";
const catalog = (providerId, ids, configuredDefault) => ({
  providerId, source: ids.length ? "live_cli" : "none", configuredDefault,
  models: ids.map(id => ({ id, displayName: id })),
});

function decide({ preset = "codex", model, ids, configuredDefault, economy, spent = 0 }) {
  const id = "rt:" + preset;
  return evaluateBudgetAndRoute({
    prompt, provider: { id, preset, available: true }, currentModel: model,
    catalogs: new Map([[id, catalog(id, ids, configuredDefault)]]),
    policy: normalizeBudgetRoutingPolicy({
      tieredRoutingEnabled: true, dailyBudgetUsd: 1, onExceedAction: "downgrade_model",
      ...(economy ? { economyModelByPreset: { [preset]: economy } } : {}),
    }),
    spend: { dailyUsd: spent },
  });
}

test("tiered and over-budget routing reject the effective model and unavailable economy IDs", () => {
  for (const config of [
    { model: " GPT-5.3-CODEX ", ids: [stockCodex, "other"] },
    { ids: [stockCodex, "other"], configuredDefault: stockCodex },
    { ids: [stockCodex, "other"] },
    { model: "other", ids: ["other"] },
    { model: "other", ids: [], economy: stockCodex },
    { model: "other", ids: [stockCodex, "other"], economy: "not-listed" },
  ]) {
    assert.equal(decide(config).decision, "allow");
    assert.equal(decide({ ...config, spent: 0.9 }).decision, "warn");
    assert.equal(decide({ ...config, spent: 1 }).decision, "ask_approval");
  }
  const custom = { model: "other", ids: [], economy: "local-custom" };
  assert.equal(decide(custom).routedModelOverride, "local-custom");
  assert.equal(decide({ ...custom, spent: 1 }).decision, "ask_approval");
  const valid = { model: "other", ids: [stockCodex, "other"], configuredDefault: stockCodex };
  assert.equal(decide(valid).routedModelOverride, stockCodex);
  assert.equal(decide({ ...valid, spent: 1 }).routedModelOverride, stockCodex);
});

test("AGY auto-selects only a listed low effort variant of the active family", () => {
  const base = { preset: "agy", model: "family-xhigh", ids: ["family-xhigh", "family-low", "other-low"] };
  assert.equal(decide(base).routedModelOverride, "family-low");
  assert.equal(decide({ ...base, economy: "other-low" }).routedModelOverride, "other-low");
  assert.equal(decide({ ...base, model: "family-low" }).decision, "allow");
  assert.equal(decide({ ...base, ids: ["family-xhigh", "other-low"] }).decision, "allow");
  assert.equal(decide({ ...base, ids: [], spent: 2 }).decision, "ask_approval");
});

function fixture(t) {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-budget-route-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  const engine = new AgentEngine(store, async () => ({}), () => {});
  onCleanup(() => engine.close());
  engine.mcp.issueToken = async () => undefined;
  const addProvider = (preset, model) => store.workspace.upsertProvider({
    id: "rt:" + preset, name: preset, preset, kind: "cli_process", command: process.execPath,
    available: true, config: { model },
  });
  const primary = addProvider("codex", "expensive");
  const other = addProvider("claude", "sonnet");
  const agent = store.workspace.upsertAgent({
    name: "伙伴", runtimeProviderId: primary.id, runtimeOverride: { model: stockCodex },
    workspacePolicy: "shared",
  });
  const channel = engine.handle("channel_create", { kind: "team", title: "预算", primaryAgentId: agent.id });
  const probes = [], launches = [], approvals = [];
  engine.listRuntimeModels = async id => {
    probes.push(id);
    return id === primary.id ? catalog(id, ["expensive", stockCodex, "light"]) : catalog(id, ["sonnet", "haiku"]);
  };
  engine.orchestrator.requestApproval = async request => {
    approvals.push(request.actionKind);
    return "rejected";
  };
  engine.cliAdapter.run = async (request, emit) => {
    if (request.channelId === channel.id) launches.push(request);
    if (request.prompt === "429") return emit({ type: "failed", error: "HTTP 429 rate limit exceeded" });
    emit({ type: "session_bound", externalSessionId: request.provider.id + "-session" });
    emit({ type: "completed", finalText: "完成" });
  };
  let id = 0;
  const run = async (text = prompt) => {
    const { runId } = engine.handle("send", { requestId: "budget-" + ++id, channelId: channel.id, text });
    for (let i = 0; i < 300; i++) {
      await delay(10);
      const item = store.db.prepare("SELECT status, error FROM runs WHERE id = ?").get(runId);
      if (item.status !== "running") return item;
    }
    assert.fail("Run did not finish");
  };
  const preview = () => engine.handle("budget_routing_preview", { agentId: agent.id, prompt });
  const set = policy => engine.handle("budget_routing_update", { policy });
  const exhaust = () => {
    store.workspace.recordUsageLedger({ estimatedCostUsd: 2 });
    set({ dailyBudgetUsd: 1, onExceedAction: "downgrade_model" });
  };
  return { engine, store, agent, primary, other, probes, launches, approvals, preview, set, run, exhaust };
}

test("preview and actual dispatch use the partner override, skip no-op audits and ask before overspending", async t => {
  const { store, probes, launches, approvals, preview, set, run, exhaust } = fixture(t);
  assert.equal((await run()).status, "completed");
  set({ tieredRoutingEnabled: true });
  assert.equal((await preview()).decision, "allow");
  assert.equal((await run()).status, "completed");
  assert.deepEqual(probes, []);
  assert.equal(launches[1].agent.runtimeOverride.model, stockCodex);
  assert.equal(launches[1].requireRoutedModel, undefined);
  assert.equal(store.audit.list({ category: "budget_guardrail" }).some(e => e.action === "tiered_or_budget_downgrade"), false);
  exhaust();
  assert.equal((await preview()).decision, "ask_approval");
  assert.equal((await run()).status, "failed");
  assert.deepEqual(approvals, ["budget_override"]);
  assert.equal(launches.length, 2);
});

test("a slow model catalog cannot stall a short reply or bypass the budget cap", async t => {
  const { engine, preview, set, exhaust } = fixture(t);
  engine.listRuntimeModels = () => new Promise(() => {});
  set({ tieredRoutingEnabled: true, economyModelByPreset: { codex: "light" } });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const ordinary = preview();
  t.mock.timers.tick(1500);
  assert.equal((await ordinary).decision, "allow");
  exhaust();
  const over = preview();
  t.mock.timers.tick(1500);
  assert.equal((await over).decision, "ask_approval");
});

test("a real same-provider switch preserves the session and applies only a catalog model", async t => {
  const { agent, primary, store, launches, preview, set, run } = fixture(t);
  await run();
  set({ tieredRoutingEnabled: true, economyModelByPreset: { codex: "unavailable" } });
  assert.equal((await preview()).decision, "allow");
  await run();
  assert.equal(launches.at(-1).agent.runtimeOverride.model, stockCodex);
  set({ economyModelByPreset: { codex: "light" } });
  assert.equal((await preview()).routedModelOverride, "light");
  await run();
  const last = launches.at(-1);
  assert.equal(last.agent.runtimeOverride.model, "light");
  assert.equal(last.requireRoutedModel, true);
  assert.equal(last.resumeSessionId, primary.id + "-session");
  assert.equal(store.workspace.getAgent(agent.id).runtimeOverride.model, stockCodex);
});

test("cross-provider economy calls isolate sessions and cannot fail over to the primary above cap", async t => {
  const { primary, other, launches, preview, set, run, exhaust } = fixture(t);
  await run();
  set({ economyProviderId: other.id, tieredRoutingEnabled: true });
  assert.equal((await preview()).routedProviderId, other.id);
  assert.equal((await run()).status, "completed");
  assert.equal(launches[1].provider.id, other.id);
  assert.equal(launches[1].requireRoutedModel, true);
  assert.equal(launches[1].agent.runtimeOverride.model, "haiku");
  assert.equal(launches[1].resumeSessionId, undefined);
  exhaust();
  assert.equal((await run("429")).status, "failed");
  assert.equal(launches.at(-1).resumeSessionId, other.id + "-session");
  assert.deepEqual(launches.map(l => l.provider.id), [primary.id, other.id, other.id]);
});

test("ineligible economy providers are not probed and cannot waive approvals", async t => {
  const { engine, store, other, probes, preview, set, exhaust } = fixture(t);
  set({ economyProviderId: other.id });
  exhaust();
  for (const config of [{ poolRole: "disabled" }, { authMode: "oauth_isolated" }]) {
    store.workspace.upsertProvider({ ...other, config });
    assert.equal((await preview()).decision, "ask_approval");
  }
  store.workspace.upsertProvider({ ...other, available: false });
  assert.equal((await preview()).decision, "ask_approval");
  store.workspace.upsertProvider(other);
  engine.runtimeQuota.getQuickHealth = p => ({ status: p.id === other.id ? "rate_limited" : "ok" });
  assert.equal((await preview()).decision, "ask_approval");
  assert.deepEqual(probes, []);
});

test("budget previews follow a changed Codex account on the same provider and executable", async t => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-budget-catalog-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  const engine = new AgentEngine(store, async () => ({}), () => {});
  onCleanup(() => engine.close());
  const provider = { id: "rt:codex", preset: "codex", name: "Codex", kind: "cli_process",
    command: join(dir, "missing-cli"), available: true };
  const switchAccount = (name, ids) => {
    const home = join(dir, name);
    mkdirSync(home);
    writeFileSync(join(home, "models_cache.json"), JSON.stringify({ models: ids.map(slug => ({ slug })) }));
    engine.handle("runtime_provider_upsert", { ...provider, config: { model: "pro", env: { CODEX_HOME: home } } });
  };
  switchAccount("a", ["pro", stockCodex]);
  const agent = store.workspace.upsertAgent({ name: "测试伙伴", runtimeProviderId: provider.id });
  engine.handle("budget_routing_update", { tieredRoutingEnabled: true });
  const preview = () => engine.handle("budget_routing_preview", { agentId: agent.id, prompt });
  assert.equal((await preview()).routedModelOverride, stockCodex);
  switchAccount("b", ["pro"]);
  assert.equal((await preview()).decision, "allow");
});
