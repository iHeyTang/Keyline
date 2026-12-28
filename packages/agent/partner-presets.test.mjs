import test from "node:test";
import assert from "node:assert/strict";
import {
  PARTNER_CAPABILITY_TIERS,
  applyPartnerCapabilityTier,
  detectPartnerCapabilityTier,
  filterPlaybooks,
} from "../../src/shared/partner-presets.ts";

function sampleDraft() {
  return {
    name: "架构搭子",
    roleTitle: "Staff Engineer",
    providerId: "runtime:codex",
    cliModel: "gpt-5.4",
    systemPrompt: "保持克制清晰",
    skillIds: ["data-charts"],
    extensionIds: ["*"],
    mcpServerIds: ["mcp:github"],
    workspacePolicy: "isolated_dir",
    executionSafetyMode: "auto_approve",
    memoryMode: "read_global_write_private",
    mcpTeam: true,
    mcpPartnerAdmin: false,
  };
}

test("applyPartnerCapabilityTier applies each tier cleanly without clobbering unrelated fields", () => {
  assert.equal(PARTNER_CAPABILITY_TIERS.length, 3);

  const base = sampleDraft();

  const readonly = applyPartnerCapabilityTier(base, "readonly_advisor");
  assert.equal(readonly.executionSafetyMode, "readonly");
  assert.equal(readonly.workspacePolicy, "isolated_dir");
  assert.equal(readonly.memoryMode, "read_global_write_private");
  assert.equal(readonly.mcpTeam, false);
  assert.equal(readonly.mcpPartnerAdmin, false);
  assert.equal(detectPartnerCapabilityTier(readonly), "readonly_advisor");
  // Unrelated fields preserved
  assert.equal(readonly.name, base.name);
  assert.equal(readonly.providerId, base.providerId);
  assert.equal(readonly.systemPrompt, base.systemPrompt);
  assert.deepEqual(readonly.skillIds, base.skillIds);
  assert.deepEqual(readonly.mcpServerIds, base.mcpServerIds);

  const daily = applyPartnerCapabilityTier(readonly, "daily_partner");
  assert.equal(daily.executionSafetyMode, "auto_approve");
  assert.equal(daily.workspacePolicy, "isolated_dir");
  assert.equal(daily.memoryMode, "read_global_write_private");
  assert.equal(daily.mcpTeam, true);
  assert.equal(daily.mcpPartnerAdmin, false);
  assert.equal(detectPartnerCapabilityTier(daily), "daily_partner");

  const full = applyPartnerCapabilityTier(daily, "full_engineering");
  assert.equal(full.executionSafetyMode, "auto_approve");
  assert.equal(full.workspacePolicy, "git_worktree");
  assert.equal(full.memoryMode, "shared_global");
  assert.equal(full.mcpTeam, true);
  assert.equal(full.mcpPartnerAdmin, true);
  assert.equal(detectPartnerCapabilityTier(full), "full_engineering");
  assert.equal(full.name, base.name);
  assert.deepEqual(full.extensionIds, base.extensionIds);
});

test("detectPartnerCapabilityTier handles isolated_dir/git_worktree cleanly and returns custom on overrides", () => {
  const full = applyPartnerCapabilityTier(sampleDraft(), "full_engineering");
  // Treating isolated_dir and git_worktree equivalently as safe automatic isolation
  assert.equal(
    detectPartnerCapabilityTier({ ...full, workspacePolicy: "isolated_dir" }),
    "full_engineering",
  );
  assert.equal(
    detectPartnerCapabilityTier({ ...applyPartnerCapabilityTier(sampleDraft(), "daily_partner"), workspacePolicy: "git_worktree" }),
    "daily_partner",
  );

  // Manual overrides yield "custom"
  assert.equal(
    detectPartnerCapabilityTier({ ...full, executionSafetyMode: "full_auto" }),
    "custom",
  );
  assert.equal(
    detectPartnerCapabilityTier({ ...full, executionSafetyMode: "approve_high_risk" }),
    "custom",
  );
  assert.equal(
    detectPartnerCapabilityTier({ ...full, memoryMode: "private_only" }),
    "custom",
  );
  assert.equal(
    detectPartnerCapabilityTier({ ...full, workspacePolicy: "shared" }),
    "custom",
  );
  assert.equal(
    detectPartnerCapabilityTier({ ...applyPartnerCapabilityTier(sampleDraft(), "readonly_advisor"), mcpTeam: true }),
    "custom",
  );
  assert.equal(
    detectPartnerCapabilityTier({ ...applyPartnerCapabilityTier(sampleDraft(), "daily_partner"), mcpPartnerAdmin: true }),
    "custom",
  );
});

test("filterPlaybooks matches by title, slashSlug, description, promptTemplate, and agentId", () => {
  const playbooks = [
    {
      id: "pb:mr",
      title: "MR 深度代码审查",
      slashSlug: "mr-review",
      description: "按 P0/P1/P2 分级审查变更风险",
      promptTemplate: "请审查 {{MR链接}} 的权限与性能回归",
      agentId: "agent:coder",
    },
    {
      id: "pb:weekly",
      title: "周报提炼",
      slashSlug: "weekly-summary",
      description: "汇总本周关键进展与下周计划",
      promptTemplate: "将以下零散记录整理为高管可读周报：{{记录}}",
      agentId: "agent:writer",
    },
    {
      id: "pb:translate",
      title: "地道英译",
      slashSlug: "en-polish",
      description: "保持技术术语准确并润色表达",
      promptTemplate: "Translate into crisp engineering English: {{text}}",
      agentId: undefined,
    },
  ];

  // Empty options returns all
  assert.equal(filterPlaybooks(playbooks, {}).length, 3);
  assert.equal(filterPlaybooks(playbooks, { agentId: "all" }).length, 3);

  // Match by title
  assert.deepEqual(
    filterPlaybooks(playbooks, { query: "周报" }).map((p) => p.id),
    ["pb:weekly"],
  );

  // Match by slashSlug (with and without leading slash, case-insensitive)
  assert.deepEqual(
    filterPlaybooks(playbooks, { query: "MR-REVIEW" }).map((p) => p.id),
    ["pb:mr"],
  );
  assert.deepEqual(
    filterPlaybooks(playbooks, { query: "/en-polish" }).map((p) => p.id),
    ["pb:translate"],
  );

  // Match by description
  assert.deepEqual(
    filterPlaybooks(playbooks, { query: "P0/P1/P2" }).map((p) => p.id),
    ["pb:mr"],
  );

  // Match by promptTemplate
  assert.deepEqual(
    filterPlaybooks(playbooks, { query: "engineering English" }).map((p) => p.id),
    ["pb:translate"],
  );

  // Filter by agentId (unscoped single-partner playbooks remain included; mismatched agentId excluded)
  assert.deepEqual(
    filterPlaybooks(playbooks, { agentId: "agent:coder" }).map((p) => p.id),
    ["pb:mr", "pb:translate"],
  );

  // Combined query + agentId
  assert.deepEqual(
    filterPlaybooks(playbooks, { query: "审查", agentId: "agent:writer" }).map((p) => p.id),
    [],
  );
  assert.deepEqual(
    filterPlaybooks(playbooks, { query: "高管", agentId: "agent:writer" }).map((p) => p.id),
    ["pb:weekly"],
  );
});
