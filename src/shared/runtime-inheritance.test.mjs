import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  buildRuntimeHoverSummary,
  formatCompactModelLabel,
  resolveProviderDefaultModel,
  resolveRuntimeInheritance,
  resolveRuntimeTriggerLabel,
} from "./runtime-inheritance.ts";
import { selectActiveParallelSubtasks } from "./matter-review-learning.ts";

const PROVIDERS = [
  {
    id: "rt:codex",
    kind: "cli_process",
    preset: "codex",
    name: "Codex CLI",
    available: true,
    config: { model: "gpt-5.4" },
  },
  {
    id: "rt:claude",
    kind: "cli_process",
    preset: "claude",
    name: "Claude Code CLI",
    available: true,
    config: { model: "claude-sonnet-4-6" },
  },
  {
    id: "rt:keyline",
    kind: "acp_local",
    preset: "keyline",
    name: "Keyline AI",
    available: true,
    config: {},
  },
];

const PARTNER = {
  id: "agent:chief",
  name: "幕僚长",
  runtimeProviderId: "rt:codex",
  runtimeOverride: { model: "gpt-5.4", reasoningEffort: "high" },
  reasoningEffort: "high",
};

const SPACE = {
  id: "proj:writing",
  name: "内容方案空间",
  runtimeProviderId: "rt:claude",
  runtimeOverride: { model: "claude-sonnet-4-6", reasoningEffort: "medium" },
};

test("resolveRuntimeInheritance follows strict 3-tier precedence: task > space > partner", () => {
  // 1. No space override, no task override -> Partner global default
  const fromPartner = resolveRuntimeInheritance({
    providers: PROVIDERS,
    partner: PARTNER,
  });
  assert.equal(fromPartner.source, "partner");
  assert.equal(fromPartner.effectiveProviderId, "rt:codex");
  assert.equal(fromPartner.effectiveModel, "gpt-5.4");
  assert.equal(fromPartner.effectiveReasoningEffort, "high");
  assert.equal(fromPartner.isOverridden, false);

  // 2. Space configured, no task override -> inherits Space engine + model + effort
  const fromSpace = resolveRuntimeInheritance({
    providers: PROVIDERS,
    space: SPACE,
    partner: PARTNER,
  });
  assert.equal(fromSpace.source, "space");
  assert.equal(fromSpace.effectiveProviderId, "rt:claude");
  assert.equal(fromSpace.effectiveModel, "claude-sonnet-4-6");
  assert.equal(fromSpace.effectiveReasoningEffort, "medium");
  assert.equal(fromSpace.isOverridden, false);
  assert.equal(fromSpace.spaceName, "内容方案空间");

  // 3. Task switches engine to Keyline AI without specifying model -> MUST NOT leak Space/Partner model
  const crossEngine = resolveRuntimeInheritance({
    providers: PROVIDERS,
    space: SPACE,
    partner: PARTNER,
    override: { runtimeProviderId: "rt:keyline" },
  });
  assert.equal(crossEngine.source, "task");
  assert.equal(crossEngine.isOverridden, true);
  assert.equal(crossEngine.effectiveProviderId, "rt:keyline");
  assert.equal(crossEngine.effectiveModel, "");
  assert.equal(crossEngine.effectiveReasoningEffort, "");

  // 4. Task overrides model + effort on the inherited Space engine
  const modelOverride = resolveRuntimeInheritance({
    providers: PROVIDERS,
    space: SPACE,
    partner: PARTNER,
    override: {
      runtimeProviderId: "rt:claude",
      runtimeModel: "claude-opus-4-6",
      reasoningEffort: "high",
    },
  });
  assert.equal(modelOverride.source, "task");
  assert.equal(modelOverride.isOverridden, true);
  assert.equal(modelOverride.effectiveProviderId, "rt:claude");
  assert.equal(modelOverride.effectiveModel, "claude-opus-4-6");
  assert.equal(modelOverride.effectiveReasoningEffort, "high");

  // 5. Explicit values equal to inherited Space default do not mark as overridden
  const identical = resolveRuntimeInheritance({
    providers: PROVIDERS,
    space: SPACE,
    partner: PARTNER,
    override: {
      runtimeProviderId: "rt:claude",
      runtimeModel: "claude-sonnet-4-6",
      reasoningEffort: "medium",
    },
  });
  assert.equal(identical.isOverridden, false);
  assert.equal(identical.source, "space");
});

test("formatCompactModelLabel keeps long vendor-prefixed model names concise", () => {
  assert.equal(formatCompactModelLabel("gpt-5.4"), "gpt-5.4");
  assert.equal(formatCompactModelLabel("anthropic/claude-opus-4-6-20261201"), "claude-opus-4-6-20261201");
  assert.equal(formatCompactModelLabel("anthropic/claude-opus-4-6-extended-preview"), "claude-opus-4-6-extend…");
  assert.equal(formatCompactModelLabel("models/gemini-2.5-pro", "Gemini 2.5 Pro"), "Gemini 2.5 Pro");
});

test("resolveRuntimeTriggerLabel shows only engine name in composers and full summary in fields", () => {
  assert.equal(
    resolveRuntimeTriggerLabel({
      variant: "composer",
      engineLabel: "Antigravity",
      compactModel: "gemini-4-neon-xhigh",
      effortLabel: "高",
    }),
    "Antigravity",
  );
  assert.equal(
    resolveRuntimeTriggerLabel({
      variant: "field",
      engineLabel: "Antigravity",
      compactModel: "gemini-4-neon-xhigh",
      effortLabel: "",
    }),
    "Antigravity · gemini-4-neon-xhigh",
  );
  assert.equal(
    resolveRuntimeTriggerLabel({
      variant: "field",
      engineLabel: "Codex",
      compactModel: "gpt-5.4",
      effortLabel: "高",
    }),
    "Codex · gpt-5.4 · 高",
  );
});

test("buildRuntimeHoverSummary preserves full untruncated model, effort, and source without redundant hints", () => {
  assert.equal(resolveProviderDefaultModel(PROVIDERS[0]), "gpt-5.4");
  assert.equal(resolveProviderDefaultModel(PROVIDERS[2]), "");

  // 1. Long model ID without independent reasoning effort (e.g. Antigravity)
  const agy = buildRuntimeHoverSummary({
    engineLabel: "Antigravity",
    effectiveModel: "gemini-4-neon-extended-xhigh-20261228",
    supportsEffort: false,
    isOverridden: false,
    scopeLabel: "当前任务",
    inheritedLabel: "跟随全局默认",
    locale: "zh",
  });
  assert.equal(agy.engineLabel, "Antigravity");
  assert.equal(agy.sourceLabel, "跟随全局默认");
  assert.equal(agy.rows.length, 1);
  assert.equal(agy.rows[0]?.value, "gemini-4-neon-extended-xhigh-20261228");
  assert.equal(agy.rows[0]?.mono, true);

  // 2. Overridden engine shows displayName + raw ID + reasoning effort only (no redundant "默认" fallback row)
  const codexCustom = buildRuntimeHoverSummary({
    engineLabel: "Codex",
    effectiveModel: "gpt-5.4-codex",
    modelDisplayName: "GPT-5.4 Codex",
    effectiveEffortLabel: "高",
    supportsEffort: true,
    isOverridden: true,
    scopeLabel: "当前任务",
    inheritedLabel: "跟随空间「Keyline」",
    locale: "zh",
  });
  assert.equal(codexCustom.sourceLabel, "当前任务已指定");
  assert.deepEqual(codexCustom.rows, [
    { id: "model", label: "模型", value: "GPT-5.4 Codex", secondary: "gpt-5.4-codex", mono: false },
    { id: "effort", label: "思考深度", value: "高" },
  ]);

  // 3. Engine default model fallback + default effort
  const claudeDefault = buildRuntimeHoverSummary({
    engineLabel: "Claude Code",
    effectiveModel: "",
    defaultModelHint: "claude-sonnet-4-6",
    supportsEffort: true,
    defaultEffortLabel: "Medium",
    isOverridden: false,
    scopeLabel: "this task",
    inheritedLabel: "Global default",
    locale: "en",
  });
  assert.deepEqual(claudeDefault.rows, [
    { id: "model", label: "Model", value: "Engine default (claude-sonnet-4-6)", mono: false },
    { id: "effort", label: "Reasoning", value: "Default (Medium)" },
  ]);
});

test("Stage 1: RuntimeSelectionPicker, primary brain settings, reply attribution, and review entry removal are wired across surfaces", () => {
  const xraySrc = readFileSync(new URL("../panels/MatterXrayView.tsx", import.meta.url), "utf8");
  const workspaceSrc = readFileSync(new URL("../panels/AgentWorkspaceWindow.tsx", import.meta.url), "utf8");
  const projectModalSrc = readFileSync(new URL("../panels/ProjectEditorModal.tsx", import.meta.url), "utf8");
  const signalFlowSrc = readFileSync(new URL("../panels/SignalFlowEditorModal.tsx", import.meta.url), "utf8");
  const launcherSrc = readFileSync(new URL("../panels/Launcher.tsx", import.meta.url), "utf8");
  const runtimeSettingsSrc = readFileSync(new URL("../settings/AgentRuntimeSettings.tsx", import.meta.url), "utf8");
  const partnerSettingsSrc = readFileSync(new URL("../panels/PartnerSettingsView.tsx", import.meta.url), "utf8");
  const badgeSrc = readFileSync(new URL("../panels/TurnRuntimeBadge.tsx", import.meta.url), "utf8");
  const mobileDetailSrc = readFileSync(new URL("../web/mobile/MobileMatterDetail.tsx", import.meta.url), "utf8");
  const mobileNewTaskSrc = readFileSync(new URL("../web/mobile/MobileNewTaskPage.tsx", import.meta.url), "utf8");

  // Unified RuntimeSelectionPicker / ComposerRuntimePicker across desktop + launcher + modals
  assert.match(xraySrc, /<ComposerRuntimePicker\b/);
  assert.match(workspaceSrc, /<ComposerRuntimePicker\b/);
  assert.match(workspaceSrc, /<RuntimeSelectionPicker\b/);
  assert.match(workspaceSrc, /"matter_set_runtime"/);
  assert.match(projectModalSrc, /<RuntimeSelectionPicker\b/);
  assert.match(projectModalSrc, /runtimeOverride:/);
  assert.match(signalFlowSrc, /<RuntimeSelectionPicker\b/);
  assert.match(launcherSrc, /<ComposerRuntimePicker\b/);

  // Sole editable Global Primary Brain entry in AgentRuntimeSettings (no duplicate runtime card in PartnerSettingsView)
  assert.match(runtimeSettingsSrc, /全局主力大脑/);
  assert.doesNotMatch(partnerSettingsSrc, /前往「AI 与模型」修改/);

  // Reply attribution corner avatar badge + switch divider (permanent re-answer entry removed; failure recovery preserved)
  const chatTurnSrc = readFileSync(new URL("../panels/ChatTurnRow.tsx", import.meta.url), "utf8");
  const firstCardSrc = readFileSync(new URL("../panels/FirstPartnerCard.tsx", import.meta.url), "utf8");
  const avatarCss = readFileSync(new URL("../panels/partner-avatar.css", import.meta.url), "utf8");
  assert.doesNotMatch(badgeSrc, /换引擎重答本轮/);
  assert.doesNotMatch(badgeSrc, /export function TurnRuntimeBadge/);
  assert.match(badgeSrc, /export function TurnAvatarWithEngine/);
  assert.match(badgeSrc, /export function EngineSwitchDivider/);
  assert.match(xraySrc, /<TurnAvatarWithEngine\b/);
  assert.doesNotMatch(xraySrc, /<TurnRuntimeBadge\b/);
  assert.match(xraySrc, /onRetryWithProvider=/);
  assert.match(xraySrc, /<EngineSwitchDivider\b/);
  assert.doesNotMatch(xraySrc, /<strong className="pp-assistant-name">/);
  assert.match(chatTurnSrc, /<TurnAvatarWithEngine\b/);
  assert.doesNotMatch(partnerSettingsSrc, /id="partner-name"/);
  assert.doesNotMatch(firstCardSrc, /id="first-partner-name"/);
  assert.match(avatarCss, /\.pp-mofli-avatar\s*\{[^}]*background:\s*transparent/);
  assert.match(avatarCss, /\.pp-mofli-avatar\s*\{[^}]*border:\s*0/);

  // Mobile runtime selection & attribution (manual model switch remains available; re-answer menu entry removed, failure retry preserved)
  assert.match(mobileNewTaskSrc, /selectedRuntimeProviderId/);
  assert.match(mobileDetailSrc, /切换执行引擎/);
  assert.doesNotMatch(mobileDetailSrc, /换引擎重答本轮/);
  assert.match(mobileDetailSrc, /retryMatterWithProvider/);
  assert.doesNotMatch(xraySrc, /locked=\{Boolean\(/);

  // Independent review initiation UI removed, historical read-only verdict bar preserved
  assert.doesNotMatch(xraySrc, /IndependentVerifyButton/);
  assert.match(xraySrc, /ReviewVerdictActionBar/);
  assert.doesNotMatch(mobileDetailSrc, /MobileIndependentVerifySheet/);
  assert.match(mobileDetailSrc, /MobileReviewVerdictBox/);

  // ComposerRuntimePicker descender clipping, split left-right engine list, engine-only trigger + hover tooltip, and narrow single-row footer invariants
  const pickerSrc = readFileSync(new URL("../panels/ComposerRuntimePicker.tsx", import.meta.url), "utf8");
  const tooltipCss = readFileSync(new URL("../panels/composer-runtime-tooltip.css", import.meta.url), "utf8");
  const agentCss = readFileSync(new URL("../panels/agent.css", import.meta.url), "utf8");
  const railCss = readFileSync(new URL("../panels/styles/desk-workbench-and-rail.css", import.meta.url), "utf8");
  const shellCss = readFileSync(new URL("../panels/styles/desk-shell.css", import.meta.url), "utf8");
  assert.match(agentCss, /\.agent-composer-footer\s*\{[^}]*flex-wrap:\s*nowrap/);
  assert.match(agentCss, /\.agent-composer-submit\s*\{[^}]*flex:\s*none/);
  assert.match(railCss, /\.pp-runtime-trigger\s*\{[^}]*line-height:\s*1\.35/);
  assert.match(railCss, /\.pp-runtime-trigger-label\s*\{[^}]*line-height:\s*1\.35/);
  assert.match(railCss, /\.pp-composer-leading-group\s*\{[^}]*flex:\s*1 1 0/);
  assert.match(pickerSrc, /resolveRuntimeTriggerLabel\(/);
  assert.match(pickerSrc, /buildRuntimeHoverSummary\(/);
  assert.match(pickerSrc, /useRuntimeModelCatalog\(\s*\(open \|\| catalogRequested\)/);
  assert.match(pickerSrc, /onPointerEnter=\{\(\) => setCatalogRequested\(true\)\}/);
  assert.match(pickerSrc, /onFocus=\{\(\) => setCatalogRequested\(true\)\}/);
  assert.match(pickerSrc, /<Tooltip\b[\s\S]*className="pp-runtime-tooltip-anchor"/);
  assert.doesNotMatch(pickerSrc, /className="pp-runtime-trigger"[\s\S]{0,300}\btitle=/);
  assert.doesNotMatch(pickerSrc, /pp-runtime-tooltip-hint/);
  assert.doesNotMatch(tooltipCss, /pp-runtime-tooltip-hint/);
  assert.match(tooltipCss, /\.pp-runtime-picker\[data-open="true"\]\s*>\s*\.keyline-tooltip-anchor\.pp-runtime-tooltip-anchor\s*>\s*\.keyline-tooltip/);
  assert.match(shellCss, /\.pp-quick-task-chip\.keyline-capsule-select\s*>\s*:is\(\.keyline-select,\s*\.keyline-capsule-select-measure\)/);
  assert.match(pickerSrc, /className="pp-runtime-popover-body"/);
  assert.match(pickerSrc, /className="pp-runtime-engine-pane"/);
  assert.match(pickerSrc, /className="pp-runtime-engine-list"/);
  assert.match(pickerSrc, /className="pp-runtime-engine-item"/);
  assert.match(pickerSrc, /className="pp-runtime-model-pane"/);
  assert.doesNotMatch(pickerSrc, /pp-runtime-engine-grid|pp-runtime-engine-pill/);
  assert.match(railCss, /\.pp-runtime-popover-body\s*\{[^}]*display:\s*grid[^}]*grid-template-columns:/s);
  assert.match(railCss, /\.pp-runtime-engine-list\s*\{[^}]*flex-direction:\s*column/s);
  assert.match(railCss, /\.pp-runtime-picker\[data-variant="field"\]\s+\.pp-runtime-popover\s*\{[^}]*right:\s*0/s);

  // QuietParallelSquadCard: no retired squad copy, deduplicated engine icons, centered composer width
  const cardsSrc = readFileSync(new URL("../panels/MatterReviewAndLearningCards.tsx", import.meta.url), "utf8");
  const v2Css = readFileSync(new URL("../panels/styles/unified-workstation-v2.css", import.meta.url), "utf8");
  assert.doesNotMatch(cardsSrc, /专精小队|专精经验/);
  assert.match(cardsSrc, /后台并行推进中/);
  assert.match(cardsSrc, /kl-quiet-squad-engine-chip/);
  assert.match(v2Css, /\.pp-task-thread-composer \.kl-quiet-squad-card/);
  assert.match(xraySrc, /selectActiveParallelSubtasks/);
});

test("selectActiveParallelSubtasks hides pinned dock when all subtasks finish and isolates only the active wave", () => {
  const now = 1_700_000_000_000;
  const oldCompleted = Array.from({ length: 17 }, (_, i) => ({
    id: `old-${i}`,
    status: "completed",
    parentTaskId: "root",
    createdAt: now - 600_000 + i * 1_000,
    finishedAt: now - 500_000 + i * 1_000,
  }));

  // 1. All 17 historical subtasks finished -> dock MUST disappear completely
  assert.deepEqual(selectActiveParallelSubtasks(oldCompleted, "root"), []);

  // 2. Only 1 single active subtask (e.g., single handoff) alongside 17 old completed -> do NOT fold into parallel dock
  const singleActive = [
    ...oldCompleted,
    { id: "hop-1", status: "running", parentTaskId: "root", createdAt: now, finishedAt: null },
  ];
  assert.deepEqual(selectActiveParallelSubtasks(singleActive, "root"), []);

  // 3. Active parallel wave (2 running + 1 just completed in same wave) alongside 17 old completed -> ONLY the 3 live-wave items
  const liveWave = [
    ...oldCompleted,
    { id: "w-1", status: "completed", parentTaskId: "root", createdAt: now, finishedAt: now + 5_000 },
    { id: "w-2", status: "running", parentTaskId: "root", createdAt: now + 100, finishedAt: null },
    { id: "w-3", status: "queued", parentTaskId: "root", createdAt: now + 200, finishedAt: null },
  ];
  const selected = selectActiveParallelSubtasks(liveWave, "root");
  assert.deepEqual(selected.map((s) => s.id), ["w-1", "w-2", "w-3"]);
});
