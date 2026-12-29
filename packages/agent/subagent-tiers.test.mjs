import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fromMarkdown } from "mdast-util-from-markdown";
import { buildAutonomyProtocolLines } from "./autonomy-protocol.ts";
import { buildAsyncSubagentWakeupPrompt } from "./async-subagent-manager.ts";
import { AgentEngine } from "./engine.ts";
import { PI_SUBAGENT_DESCRIPTOR } from "./pi-host-tools.ts";
import { resolveKeylineSubagentModel, runInProcessPiSubagent } from "./pi-subagent.ts";
import { KEYLINE_RUNTIME_ID } from "./runtime-catalog.ts";
import { buildCliProcessArgs, discoverRuntimeModels } from "./runtime-adapter.ts";
import { AgentStore } from "./store.ts";
import { buildMcpCatalogForGrant } from "./mcp/tool-catalog.ts";
import {
  buildSubagentSystemPrompt,
  buildSubagentUserPrompt,
  SUBAGENT_MAX_DOCUMENT_BYTES,
  normalizePiSubagentInput,
  normalizeRunEngineSubagentInput,
} from "./subagent-runner.ts";
import {
  SUBAGENT_BIDIRECTIONAL_SCHEDULING_GUIDANCE,
  appendOutsideMarkdownFence,
  normalizeSubagentTierArg,
  parseSubagentModelArg,
  redactSensitiveSubagentText,
  resolveExternalSubagentTierSelection,
  resolveKeylineSubagentSelection,
} from "./subagent-tiers.ts";

test("Tier normalization lifts pure tier aliases out of run_engine_subagent.model and rejects invalid tier", () => {
  assert.equal(normalizeSubagentTierArg(undefined), undefined);
  assert.equal(normalizeSubagentTierArg("light"), "light");
  assert.equal(normalizeSubagentTierArg("fast"), "light");
  assert.equal(normalizeSubagentTierArg("balanced"), "balanced");
  assert.equal(normalizeSubagentTierArg("heavy"), "heavy");
  assert.equal(normalizeSubagentTierArg("deep"), "heavy");
  assert.throws(() => normalizeSubagentTierArg("turbo-invalid"), /仅支持/);
  assert.throws(() => normalizeSubagentTierArg(123), /仅支持/);

  // Pure tier aliases in `model` must never leak as literal CLI model flags.
  const liftedHeavy = normalizeRunEngineSubagentInput({ engine: "codex", prompt: "audit", model: "heavy" });
  assert.equal(liftedHeavy.tier, "heavy");
  assert.equal(liftedHeavy.model, undefined);

  const liftedFast = normalizeRunEngineSubagentInput({ engine: "claude", prompt: "search", model: "fast" });
  assert.equal(liftedFast.tier, "light");
  assert.equal(liftedFast.model, undefined);

  const explicitModel = normalizeRunEngineSubagentInput({
    engine: "codex",
    prompt: "audit",
    model: "gpt-6.2-sol",
    tier: "heavy",
    wakeNote: "Bearer sk-proj-1234567890abcdef token",
  });
  assert.equal(explicitModel.model, "gpt-6.2-sol");
  assert.equal(explicitModel.tier, "heavy");
  assert.doesNotMatch(explicitModel.wakeNote ?? "", /sk-proj-1234567890abcdef/);
  assert.match(explicitModel.wakeNote ?? "", /\[已脱敏\]/);

  const piInput = normalizePiSubagentInput({ prompt: "check", tier: "heavy", model: "inherit" });
  assert.equal(piInput.tier, "heavy");
  assert.equal(piInput.model, "inherit");

  assert.deepEqual(parseSubagentModelArg("inherit"), { inherit: true });
  assert.deepEqual(parseSubagentModelArg("heavy"), { tier: "heavy" });
  assert.deepEqual(parseSubagentModelArg("claude-opus-4-6"), { explicitModel: "claude-opus-4-6" });
});

test("Keyline AI zero-config 3-layer tier resolution: explicit priority, Cloud tier metadata, family heuristics, L2 write floor, and DeepSeek effort clamp", () => {
  const catalog = [
    { id: "claude-opus-4-6", displayName: "Claude Opus", supportsImages: true, supportsReasoning: true },
    { id: "claude-sonnet-5-6", displayName: "Claude Sonnet", supportsImages: true, supportsReasoning: true },
    { id: "claude-haiku-4-5", displayName: "Claude Haiku", supportsImages: true, supportsReasoning: false },
    { id: "gemini-3.8-pro", displayName: "Gemini Pro", supportsImages: true, supportsReasoning: true },
    { id: "gemini-3.8-flash-lite", displayName: "Gemini Flash Lite", supportsImages: true, supportsReasoning: false },
    { id: "gemini-3.8-flash", displayName: "Gemini Flash", supportsImages: true, supportsReasoning: true },
    { id: "deepseek-flash", displayName: "DeepSeek Flash", supportsImages: true, supportsReasoning: true },
    { id: "deepseek-v4-pro", displayName: "DeepSeek V4 Pro", supportsImages: true, supportsReasoning: true },
  ];

  // Layer 1: explicit model ID always wins over tier; tier still supplies clamped default effort when omitted.
  const explicitOverride = resolveKeylineSubagentSelection({
    models: catalog,
    requestedModel: "claude-sonnet-5-6",
    requestedTier: "heavy",
    parentModelId: "gemini-3.8-flash",
    defaultModelId: "claude-sonnet-5-6",
  });
  assert.equal(explicitOverride.model.id, "claude-sonnet-5-6");
  assert.equal(explicitOverride.reasoningEffort, "high");
  assert.equal(explicitOverride.source, "explicit");

  // DeepSeek models have supportedReasoningEfforts = [] so tier must never attach unsupported effort.
  const deepseekHeavy = resolveKeylineSubagentSelection({
    models: catalog,
    requestedTier: "heavy",
    parentModelId: "deepseek-flash",
    defaultModelId: "deepseek-flash",
  });
  assert.equal(deepseekHeavy.model.id, "deepseek-v4-pro");
  assert.equal(deepseekHeavy.reasoningEffort, undefined);

  // Layer 2a: Cloud catalog explicit `tier` beats family naming heuristics.
  const cloudTagged = [
    { id: "acme-alpha-1", displayName: "Alpha", supportsImages: false, supportsReasoning: true, tier: "heavy" },
    { id: "acme-beta-1", displayName: "Beta", supportsImages: false, supportsReasoning: false, tier: "light" },
    { id: "acme-mid-1", displayName: "Mid", supportsImages: false, supportsReasoning: true, tier: "balanced" },
  ];
  const taggedHeavy = resolveKeylineSubagentSelection({
    models: cloudTagged,
    requestedTier: "heavy",
    parentModelId: "acme-mid-1",
    defaultModelId: "acme-mid-1",
  });
  assert.equal(taggedHeavy.model.id, "acme-alpha-1");
  assert.equal(taggedHeavy.source, "catalog_tier");
  assert.equal(taggedHeavy.reasoningEffort, "high");

  // Layer 2b: Same-vendor upward & downward resolution from balanced parent.
  const upAnthropic = resolveKeylineSubagentSelection({
    models: catalog,
    requestedTier: "heavy",
    parentModelId: "claude-sonnet-5-6",
    defaultModelId: "claude-sonnet-5-6",
  });
  assert.equal(upAnthropic.model.id, "claude-opus-4-6");
  assert.equal(upAnthropic.reasoningEffort, "high");

  const downAnthropicRO = resolveKeylineSubagentSelection({
    models: catalog,
    requestedTier: "light",
    parentModelId: "claude-sonnet-5-6",
    defaultModelId: "claude-sonnet-5-6",
    readOnly: true,
  });
  assert.equal(downAnthropicRO.model.id, "claude-haiku-4-5");
  assert.equal(downAnthropicRO.reasoningEffort, undefined); // haiku has supportsReasoning: false

  // L2 write floor: readOnly: false must NOT downgrade to ultra-weak haiku / flash-lite.
  const downAnthropicWrite = resolveKeylineSubagentSelection({
    models: catalog,
    requestedTier: "light",
    parentModelId: "claude-sonnet-5-6",
    defaultModelId: "claude-sonnet-5-6",
    readOnly: false,
  });
  assert.notEqual(downAnthropicWrite.model.id, "claude-haiku-4-5");
  assert.notEqual(downAnthropicWrite.model.id, "gemini-3.8-flash-lite");

  const downGeminiWrite = resolveKeylineSubagentSelection({
    models: catalog,
    requestedTier: "light",
    parentModelId: "gemini-3.8-pro",
    defaultModelId: "gemini-3.8-pro",
    readOnly: false,
  });
  assert.equal(downGeminiWrite.model.id, "gemini-3.8-flash");
  assert.equal(downGeminiWrite.reasoningEffort, "low");

  // Layer 3: Single-model catalog keeps model and differentiates via reasoningEffort.
  const singleModel = [{ id: "custom-model-v1", displayName: "Custom", supportsImages: true, supportsReasoning: true }];
  const singleHeavy = resolveKeylineSubagentSelection({
    models: singleModel,
    requestedTier: "heavy",
    parentModelId: "custom-model-v1",
    defaultModelId: "custom-model-v1",
  });
  assert.equal(singleHeavy.model.id, "custom-model-v1");
  assert.equal(singleHeavy.reasoningEffort, "high");
  assert.equal(singleHeavy.source, "effort_fallback");

  // Backward-compatible resolveKeylineSubagentModel wrapper supports optional 5th opts argument.
  assert.equal(
    resolveKeylineSubagentModel(catalog, undefined, "claude-sonnet-5-6", "claude-sonnet-5-6", { tier: "heavy" }).id,
    "claude-opus-4-6",
  );
});

test("External engine zero-config 3-layer tier resolution: Claude, Antigravity, Codex, and empty-catalog effort fallback", () => {
  const claudeProvider = { id: "rt:claude", preset: "claude", kind: "cli_process" };
  const claudeCatalog = {
    providerId: "rt:claude",
    source: "live_cli",
    configuredDefault: "claude-sonnet-4-6",
    models: [
      { id: "claude-opus-4-6", displayName: "Claude Opus", supportsReasoning: true, supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max"] },
      { id: "claude-sonnet-4-6", displayName: "Claude Sonnet", isDefault: true, supportsReasoning: true, supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max"] },
      { id: "claude-haiku-4-5", displayName: "Claude Haiku", supportsReasoning: true, supportedReasoningEfforts: ["low", "medium", "high"] },
    ],
  };

  assert.deepEqual(
    resolveExternalSubagentTierSelection({
      targetProvider: claudeProvider,
      requestedTier: "heavy",
      catalog: claudeCatalog,
    }),
    { model: "claude-opus-4-6", reasoningEffort: "high", tier: "heavy", source: "heuristic" },
  );

  assert.deepEqual(
    resolveExternalSubagentTierSelection({
      targetProvider: claudeProvider,
      requestedTier: "light",
      catalog: claudeCatalog,
      readOnly: true,
    }),
    { model: "claude-haiku-4-5", reasoningEffort: "low", tier: "light", source: "heuristic" },
  );

  // L2 write floor on external engine blocks ultra-weak haiku when readOnly: false.
  const claudeLightWrite = resolveExternalSubagentTierSelection({
    targetProvider: claudeProvider,
    requestedTier: "light",
    catalog: claudeCatalog,
    readOnly: false,
  });
  assert.equal(claudeLightWrite.model, "claude-sonnet-4-6");
  assert.equal(claudeLightWrite.reasoningEffort, "low");

  // Layer 1 explicit model & effort override (e.g. from memory/wiki preference) always win.
  assert.deepEqual(
    resolveExternalSubagentTierSelection({
      targetProvider: claudeProvider,
      explicitModel: "claude-sonnet-4-6",
      requestedTier: "heavy",
      explicitReasoningEffort: "xhigh",
      catalog: claudeCatalog,
    }),
    { model: "claude-sonnet-4-6", reasoningEffort: "xhigh", tier: "heavy", source: "explicit" },
  );

  // Antigravity encodes effort inside model IDs and does NOT take an independent reasoningEffort flag.
  const agyProvider = { id: "rt:agy", preset: "agy", kind: "acp_local" };
  const agyCatalog = {
    providerId: "rt:agy",
    source: "live_cli",
    configuredDefault: "Gemini Carbon (Medium)",
    models: [
      { id: "Gemini Flash", displayName: "Gemini Flash" },
      { id: "Gemini Carbon (Medium)", displayName: "Gemini Carbon (Medium)", isDefault: true },
      { id: "Gemini Neon (Low)", displayName: "Gemini Neon (Low)" },
      { id: "Gemini Neon (High)", displayName: "Gemini Neon (High)" },
      { id: "Gemini Neon (XHigh)", displayName: "Gemini Neon (XHigh)" },
    ],
  };
  const agyHeavy = resolveExternalSubagentTierSelection({
    targetProvider: agyProvider,
    requestedTier: "heavy",
    catalog: agyCatalog,
  });
  assert.equal(agyHeavy.model, "Gemini Neon (High)");
  assert.equal(agyHeavy.reasoningEffort, undefined);

  const agyLight = resolveExternalSubagentTierSelection({
    targetProvider: agyProvider,
    requestedTier: "light",
    catalog: agyCatalog,
  });
  assert.equal(agyLight.model, "Gemini Flash");
  assert.equal(agyLight.reasoningEffort, undefined);

  const agyBalanced = resolveExternalSubagentTierSelection({
    targetProvider: agyProvider,
    requestedTier: "balanced",
    catalog: agyCatalog,
  });
  assert.equal(agyBalanced.model, "Gemini Carbon (Medium)");
  assert.equal(agyBalanced.reasoningEffort, undefined);

  // Layer 3 universal fallback: empty catalog on Codex NEVER fabricates a model ID and maps tier -> reasoningEffort.
  const codexProvider = { id: "rt:codex", preset: "codex", kind: "cli_process" };
  const codexEmptyHeavy = resolveExternalSubagentTierSelection({
    targetProvider: codexProvider,
    requestedTier: "heavy",
    catalog: null,
  });
  assert.equal(codexEmptyHeavy.model, undefined);
  assert.equal(codexEmptyHeavy.reasoningEffort, "high");
  assert.equal(codexEmptyHeavy.source, "effort_fallback");

  const codexSingleModelLight = resolveExternalSubagentTierSelection({
    targetProvider: codexProvider,
    requestedTier: "light",
    defaultModel: "gpt-6.2-sol",
    catalog: {
      providerId: "rt:codex",
      source: "local_config",
      configuredDefault: "gpt-6.2-sol",
      models: [{ id: "gpt-6.2-sol", displayName: "GPT-6.2 Sol", isDefault: true, supportsReasoning: true, supportedReasoningEfforts: ["low", "medium", "high", "xhigh"] }],
    },
  });
  assert.equal(codexSingleModelLight.model, "gpt-6.2-sol");
  assert.equal(codexSingleModelLight.reasoningEffort, "low");
  assert.equal(codexSingleModelLight.source, "effort_fallback");

  // Non-effort CLI with empty catalog stays completely safe without errors or fabricated values.
  const customAcp = { id: "rt:opencode", preset: "opencode", kind: "acp_local" };
  assert.deepEqual(
    resolveExternalSubagentTierSelection({
      targetProvider: customAcp,
      requestedTier: "heavy",
      catalog: null,
    }),
    { tier: "heavy", source: "default" },
  );
});

test("Subagent handoff redacts PEM/secrets in place while preserving adjacent prose and closes unclosed Markdown/HTML fences", () => {
  const secretPrompt = [
    "排查鉴权失败原因，注意：",
    "-----BEGIN RSA PRIVATE KEY-----",
    "MIIEpAIBAAKCAQEAnFakeBase64PayloadLine1234567890",
    "-----END RSA PRIVATE KEY-----",
    "同时测试 Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.abc.def 和 api_key=super_secret_val_99。",
    "禁止修改生产数据库，只读核查即可。",
    "```ts",
    "const unclosedSnippet = 1;",
  ].join("\n");

  const rendered = buildSubagentUserPrompt({
    prompt: secretPrompt,
    checkedPaths: [{ raw: "src/auth.ts", resolved: "/repo/src/auth.ts", exists: true, kind: "file" }],
    documents: [{
      id: "doc-1",
      title: "背景文档",
      currentRevision: 2,
      content: "附带 token: ghp_1234567890abcdef1234567890 仅核查结构",
    }],
  });

  assert.doesNotMatch(rendered, /MIIEpAIBAAKCAQEAnFakeBase64PayloadLine/);
  assert.doesNotMatch(rendered, /eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9/);
  assert.doesNotMatch(rendered, /super_secret_val_99/);
  assert.doesNotMatch(rendered, /ghp_1234567890abcdef1234567890/);
  assert.match(rendered, /禁止修改生产数据库，只读核查即可/);

  // Verify via real CommonMark AST that host sections are parsed as root headings, NOT inside the unclosed code block.
  const ast = fromMarkdown(rendered);
  const headings = ast.children
    .filter((node) => node.type === "heading")
    .map((node) => node.children.map((c) => ("value" in c ? c.value : "")).join(""));
  assert.ok(headings.includes("重点关注路径"), `expected root heading 重点关注路径, got ${JSON.stringify(headings)}`);
  assert.ok(headings.includes("附带任务文档"), `expected root heading 附带任务文档, got ${JSON.stringify(headings)}`);

  // Unterminated PEM followed by English prose must preserve prose.
  const unterminated = redactSensitiveSubagentText(
    "-----BEGIN PRIVATE KEY----- MIIE1234567890ABCD Never push to main branch.",
  );
  assert.doesNotMatch(unterminated, /MIIE1234567890ABCD/);
  assert.match(unterminated, /Never push to main branch\./);

  // Unclosed HTML block is also closed before appended host section.
  const htmlGuarded = appendOutsideMarkdownFence("<pre>\nraw log line", "## 重点关注路径\n- a.ts");
  const htmlAst = fromMarkdown(htmlGuarded);
  assert.ok(htmlAst.children.some((n) => n.type === "heading"), "host heading must sit outside unclosed <pre>");
});

test("Static bidirectional scheduling guidance, MCP schemas, cache stability, and AgentEngine tier wiring", async (t) => {
  // Static autonomy protocol stays within prompt-efficiency budget and includes bidirectional rules.
  const ownerProtocol = buildAutonomyProtocolLines({
    mode: "matter_owner",
    trustScope: "owner",
    canWriteMemory: true,
    canAskDirectDecision: true,
  }).join("\n\n");
  assert.ok(ownerProtocol.includes(SUBAGENT_BIDIRECTIONAL_SCHEDULING_GUIDANCE));
  assert.ok(Buffer.byteLength(ownerProtocol) < 6000, `ownerProtocol exceeded 6000 bytes: ${Buffer.byteLength(ownerProtocol)}`);

  // System prompt stays byte-identical for sibling subagents at same tier and differs cleanly by tier.
  const lightPromptA = buildSubagentSystemPrompt({ readOnly: true, executionPath: "in_process_pi", tier: "light" });
  const lightPromptB = buildSubagentSystemPrompt({ readOnly: true, executionPath: "in_process_pi", tier: "light" });
  const heavyPrompt = buildSubagentSystemPrompt({ readOnly: true, executionPath: "in_process_pi", tier: "heavy" });
  assert.equal(lightPromptA, lightPromptB);
  assert.notEqual(lightPromptA, heavyPrompt);
  assert.match(lightPromptA, /轻装交付/);
  assert.match(heavyPrompt, /深度攻坚/);

  // Both PI subagent descriptor and run_engine_subagent MCP schema expose `tier`.
  assert.deepEqual(PI_SUBAGENT_DESCRIPTOR.inputSchema.properties.tier.enum, ["light", "balanced", "heavy"]);

  const dir = mkdtempSync(join(tmpdir(), "kl-subagent-tiers-"));
  const workDir = join(dir, "repo");
  writeFileSync(join(dir, "dummy.txt"), "ok", "utf8");
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  t.after(async () => {
    await engine.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const claude = store.workspace.upsertProvider({
    id: "rt:claude", name: "Claude Code", preset: "claude", kind: "cli_process", command: process.execPath, available: true,
  });
  const codex = store.workspace.upsertProvider({
    id: "rt:codex", name: "Codex", preset: "codex", kind: "cli_process", command: process.execPath, available: true,
  });
  const org = store.workspace.upsertOrganization({ name: "TestOrg" });
  const agent = store.workspace.upsertAgent({ name: "主伙伴", orgId: org.id, runtimeProviderId: claude.id });
  const channel = store.workspace.ensureAgentDirectChannel(agent);
  const run = store.begin({
    requestId: "req-subagent-tier-e2e",
    channelId: channel.id,
    agentId: agent.id,
    text: "测试三档子代理",
  }, "测试三档子代理");

  const grant = {
    token: "tok",
    runId: run.id,
    channelId: channel.id,
    agentId: agent.id,
    agent,
    runtimeProviderId: claude.id,
    cwd: dir,
    taskDir: dir,
    isMatterOwner: true,
    externalTrustScope: "owner",
  };
  const catalog = buildMcpCatalogForGrant(grant, { store, callbacks: {} });
  const runEngineTool = catalog.authorizedTools.get("run_engine_subagent");
  assert.ok(runEngineTool, "run_engine_subagent must be exposed");
  assert.deepEqual(runEngineTool.inputSchema.properties.tier.enum, ["light", "balanced", "heavy"]);

  // End-to-end AgentEngine external tier wiring with empty-catalog Layer 3 fallback (no fabricated model ID).
  const launched = [];
  engine.listRuntimeModels = async () => ({ providerId: codex.id, source: "none", models: [] });
  engine.adapterFor = () => ({
    async run(req, emit) {
      launched.push(req);
      emit({ type: "completed", finalText: "核查通过" });
    },
  });

  const res = await engine.executeRunEngineSubagent(grant, normalizeRunEngineSubagentInput({
    engine: "codex",
    tier: "heavy",
    prompt: "只读深度核查",
  }));
  assert.equal(res.ok, true);
  assert.equal(res.tier, "heavy");
  assert.equal(launched.length, 1);
  assert.equal(launched[0].agent.runtimeOverride?.model, undefined, "must not fabricate model ID on empty catalog");
  assert.equal(launched[0].agent.runtimeOverride?.reasoningEffort, "high");

  const claudeSlot = store.workspace.upsertProvider({
    id: "slot:claude-test", name: "Claude test slot", preset: "claude", kind: "cli_process",
    command: process.execPath, available: true, config: { model: "haiku", reasoningEffort: "max" },
  });
  const agy = store.workspace.upsertProvider({
    id: "rt:agy", name: "Antigravity", preset: "agy", kind: "cli_process",
    command: process.execPath, available: true, config: { model: "Gemini Flash", reasoningEffort: "xhigh" },
  });
  engine.listRuntimeModels = async (providerId) => ({ providerId, source: "none", models: [] });
  for (const [target, executable, model, effort] of [
    [claudeSlot, "claude", "haiku", "high"],
    [agy, "agy", "Gemini Flash", undefined],
  ]) {
    await engine.executeRunEngineSubagent(grant, normalizeRunEngineSubagentInput({
      engine: target.id, tier: "heavy", reasoningEffort: "max", prompt: "只读深度核查",
    }));
    const request = launched.at(-1);
    const cfg = { ...target.config, ...request.agent.runtimeOverride };
    assert.equal(cfg.model, model);
    assert.equal(cfg.reasoningEffort, effort);
    const args = buildCliProcessArgs({ executable, provider: target, cfg, vars: {}, useResume: false });
    assert.deepEqual(args.filter((arg) => arg === "--effort"), effort ? ["--effort"] : []);
    if (effort) assert.equal(args[args.indexOf("--effort") + 1], effort);
  }

  // Pi subagent forwards tier into promptCacheKeySeed & runHarness.
  const piSeeds = [];
  const piGrant = { ...grant, runtimeProviderId: KEYLINE_RUNTIME_ID, piHostMode: "local" };
  const piRes = await runInProcessPiSubagent({
    grant: piGrant,
    input: normalizePiSubagentInput({ prompt: "分析根因", tier: "heavy" }),
    parentModelId: "claude-sonnet-5-6",
    effectiveSafetyMode: "workspace_write",
    documents: [],
    touchRunTimeout: () => {},
    onProgress: () => {},
    runHarness: async ({ requestedTier, promptCacheKeySeed, emit }) => {
      piSeeds.push({ requestedTier, promptCacheKeySeed });
      emit({ type: "completed", finalText: "根因已确认" });
      return { modelId: "claude-opus-4-6" };
    },
  });
  assert.equal(piRes.tier, "heavy");
  assert.equal(piRes.model, "claude-opus-4-6");
  assert.equal(piSeeds[0].requestedTier, "heavy");
  assert.ok(piSeeds[0].promptCacheKeySeed.endsWith("|heavy"));
  void workDir;
});

test("Handoff redacts credentials before truncation across every input field", () => {
  const syntheticSecrets = ["SyntheticQuoted123", "SyntheticJson456", "U3ludGhldGljQmFzaWM=", "MIIQuotedSyntheticPayload123", "SyntheticPath789", "SyntheticTitle321"];
  const prompt = [
    `api_key="${syntheticSecrets[0]}"`,
    `{"access_token":"${syntheticSecrets[1]}"}`,
    `Authorization: Basic ${syntheticSecrets[2]}`,
    "> -----BEGIN PRIVATE KEY-----",
    `> ${syntheticSecrets[3]}`,
    "> -----END PRIVATE KEY-----",
    JSON.stringify({ pem: "-----BEGIN PRIVATE KEY-----\nMIIEscapedSyntheticPayload999\n-----END PRIVATE KEY-----" }),
    'access_token="IncompleteSyntheticQuoted789',
    "Review src/api_key=lookup.ts and password=disabled; never deploy.",
  ].join("\n");
  const rendered = buildSubagentUserPrompt({
    prompt,
    checkedPaths: [{ raw: `src/ghp_${syntheticSecrets[4]}.ts`, resolved: `/repo/access_token=${syntheticSecrets[4]}.ts`, exists: true, kind: "file" }],
    documents: [{
      id: "doc-1",
      title: `password='${syntheticSecrets[5]}'`,
      currentRevision: 1,
      content: `${"x".repeat(SUBAGENT_MAX_DOCUMENT_BYTES - 10)}\nghp_SyntheticCutoffCredential12345`,
    }],
  });
  for (const secret of syntheticSecrets) assert.ok(!rendered.includes(secret), "synthetic credential must be removed");
  assert.doesNotMatch(rendered, /ghp_/);
  assert.doesNotMatch(rendered, /MIIEscapedSyntheticPayload999|IncompleteSyntheticQuoted789/);
  assert.match(rendered, /\{"access_token":"\[已脱敏\]"}/);
  assert.equal(redactSensitiveSubagentText(redactSensitiveSubagentText(prompt)), redactSensitiveSubagentText(prompt));
  assert.match(rendered, /src\/api_key=lookup\.ts and password=disabled; never deploy/);

  const input = normalizeRunEngineSubagentInput({ engine: "codex", prompt: "check", wakeNote: `api_key="${syntheticSecrets[0]}"` });
  assert.ok(!input.wakeNote.includes(syntheticSecrets[0]));
});

test("Handoff documents and host wake instructions each start outside preceding Markdown blocks", () => {
  for (const content of ["```sh\nraw", "<pre>\nraw", "<!--\nraw"]) {
    const rendered = buildSubagentUserPrompt({ prompt: "check", documents: [
      { id: "first", title: "First", currentRevision: 1, content },
      { id: "second", title: "Second", currentRevision: 1, content: "never deploy" },
    ] });
    const { children } = fromMarkdown(rendered);
    assert.equal(children.filter((node) => node.type === "heading").length, 3);
    assert.equal(children.at(-1).children[0].value, "never deploy");

    const wake = buildAsyncSubagentWakeupPrompt({
      jobId: "sub_test", providerName: "Codex", title: "check", status: "completed",
      durationMs: 1, stepCount: 0, wakeNote: `check\n\n${content}`,
      output: "result\n```\n<pre>\nraw",
    });
    const wakeNodes = fromMarkdown(wake).children;
    assert.ok(wakeNodes.some((node) => node.type === "code" && node.value.includes("result\n```\n<pre>")));
    assert.match(wakeNodes.at(-1).children[0].value, /请直接基于上述子代理结果/);
  }
});

test("External automatic routing only selects verified, concrete model IDs from the target slot", async () => {
  const gemini = { id: "rt:gemini", name: "Gemini", preset: "gemini", kind: "cli_process" };
  const discovery = await discoverRuntimeModels(gemini);
  assert.equal(resolveExternalSubagentTierSelection({ targetProvider: gemini, requestedTier: "heavy", catalog: discovery }).model, undefined);
  for (const source of ["preset", "builtin_catalog", "local_config", "live_cli"]) {
    const model = { id: source === "live_cli" ? "balanced" : "gemini-pro", displayName: "Gemini Pro", isDefault: true };
    const catalog = { providerId: gemini.id, source, configuredDefault: "inherit", models: [model] };
    const result = resolveExternalSubagentTierSelection({ targetProvider: gemini, requestedTier: "heavy", defaultModel: "inherit", catalog });
    assert.equal(result.model, undefined);
  }
  const available = { id: "gemini-pro", displayName: "Gemini Pro", availableForAutoSelection: true };
  const suggestion = { id: "gemini-ultra", displayName: "Gemini Ultra", availableForAutoSelection: false };
  for (const source of ["live_cli", "local_config"]) {
    assert.equal(resolveExternalSubagentTierSelection({
      targetProvider: gemini, requestedTier: "heavy",
      catalog: { providerId: gemini.id, source, models: [suggestion, available] },
    }).model, available.id);
  }
});

test("Automatic writes filter extreme models on both selection and fallback", () => {
  const weak = { id: "gemini-flash-lite", tier: "light" };
  const standard = { id: "gemini-standard", tier: "balanced" };
  const cloud = { requestedTier: "light", parentModelId: weak.id, defaultModelId: standard.id, readOnly: false };
  assert.equal(resolveKeylineSubagentSelection({ ...cloud, models: [weak, standard] }).model.id, standard.id);
  assert.throws(() => resolveKeylineSubagentSelection({ ...cloud, models: [weak] }), /可写/);
  assert.equal(resolveKeylineSubagentSelection({ ...cloud, models: [weak], requestedModel: weak.id }).model.id, weak.id);

  const targetProvider = { id: "rt:opencode", preset: "opencode", kind: "acp_local" };
  const catalog = { providerId: targetProvider.id, source: "live_cli", models: [
    { id: "foo-flash_lite", displayName: "Flash Lite" }, { id: "foo-flash", displayName: "Flash" },
  ] };
  const args = { targetProvider, catalog, requestedTier: "light", readOnly: false };
  assert.equal(resolveExternalSubagentTierSelection(args).model, "foo-flash");
  assert.throws(() => resolveExternalSubagentTierSelection({ ...args, catalog: null, defaultModel: "foo-flash_lite" }), /可写/);
});

test("Tier fallback clamps explicit and inherited efforts and skips unsupported transports", () => {
  const claude = { id: "rt:claude", preset: "claude", kind: "cli_process" };
  const result = resolveExternalSubagentTierSelection({
    targetProvider: claude, defaultModel: "haiku", requestedTier: "heavy", explicitReasoningEffort: "max",
  });
  const args = buildCliProcessArgs({ executable: "claude", provider: claude, cfg: result, vars: {}, useResume: false });
  assert.equal(args[args.indexOf("--effort") + 1], "high");
  const agy = { id: "rt:agy", preset: "agy", kind: "acp_local" };
  assert.equal(resolveExternalSubagentTierSelection({
    targetProvider: agy, defaultModel: "Gemini Flash", requestedTier: "heavy", defaultReasoningEffort: "xhigh",
  }).reasoningEffort, undefined);
});
