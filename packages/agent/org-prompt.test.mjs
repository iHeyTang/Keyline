import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  hasHardcodedOrgName,
  normalizeOrgNameMentionsToVariable,
  resolveOrgPromptVariables,
} from "./org-prompt.ts";
import { AgentStore } from "./store.ts";

test("resolveOrgPromptVariables resolves {{org_name}}, {{org}}, and {{org_mission}} dynamically", () => {
  const prompt = "你是{{org_name}}的「飞书事务助理」。组织目标：{{org_mission}}。别名：{{org}}。";
  assert.equal(
    resolveOrgPromptVariables(prompt, { name: "德辉工作室", mission: "高效协作交付" }),
    "你是德辉工作室的「飞书事务助理」。组织目标：高效协作交付。别名：德辉工作室。",
  );
  assert.equal(
    resolveOrgPromptVariables("你是「{{ org_name }}」的幕僚长。", null),
    "你是「本组织」的幕僚长。",
  );
});

test("normalizeOrgNameMentionsToVariable converts hardcoded org references safely without touching paths or short generic words", () => {
  // User's exact Feishu assistant prompt
  const feishuPrompt = "你是个人空间的「飞书事务助理」，代表助手身份做同事联络、主人专属汇总与受托执行。";
  assert.equal(hasHardcodedOrgName(feishuPrompt, "个人空间"), true);
  const converted = normalizeOrgNameMentionsToVariable(feishuPrompt, "个人空间");
  assert.equal(converted.changed, true);
  assert.equal(
    converted.text,
    "你是{{org_name}}的「飞书事务助理」，代表助手身份做同事联络、主人专属汇总与受托执行。",
  );

  // Quoted onboarding prompt
  const onboarding = normalizeOrgNameMentionsToVariable("你是「个人空间」的幕僚长。", "个人空间");
  assert.equal(onboarding.text, "你是「{{org_name}}」的幕僚长。");

  // Protects paths and inline code spans
  const withPath = normalizeOrgNameMentionsToVariable(
    "你是个人空间的整理助手，工作目录在 `/Users/me/个人空间/docs` 或 /Volumes/个人空间/archive。",
    "个人空间",
  );
  assert.equal(
    withPath.text,
    "你是{{org_name}}的整理助手，工作目录在 `/Users/me/个人空间/docs` 或 /Volumes/个人空间/archive。",
  );

  // Short 2-char org name only converts explicit org-framing, never generic compound words
  const shortOrg = normalizeOrgNameMentionsToVariable(
    "你是研发的架构师，也是资深研发伙伴，负责研发流程优化。",
    "研发",
  );
  assert.equal(
    shortOrg.text,
    "你是{{org_name}}的架构师，也是资深研发伙伴，负责研发流程优化。",
  );
});

test("renaming an organization automatically upgrades hardcoded partner systemPrompts in that org to {{org_name}}", () => {
  const root = mkdtempSync(join(tmpdir(), "keyline-org-rename-prompt-"));
  const store = new AgentStore(join(root, "data"));
  try {
    store.workspace.upsertProvider({
      id: "runtime:test-cli",
      name: "Test CLI",
      kind: "cli_process",
      command: "echo",
      available: true,
    });
    const orgA = store.workspace.upsertOrganization({ name: "个人空间", mission: "日常事务", activate: true });
    const orgB = store.workspace.upsertOrganization({ name: "其他空间", mission: "独立业务", activate: false });

    const assistantA = store.workspace.upsertAgent({
      orgId: orgA.id,
      name: "飞书事务助理",
      description: "飞书联络与汇总",
      systemPrompt: "你是个人空间的「飞书事务助理」，代表助手身份做同事联络。",
      runtimeProviderId: "runtime:test-cli",
    });
    const assistantB = store.workspace.upsertAgent({
      orgId: orgB.id,
      name: "外部顾问",
      description: "其他组织伙伴",
      systemPrompt: "你是其他空间的顾问，不要把个人空间的习惯带过来。",
      runtimeProviderId: "runtime:test-cli",
    });

    // Rename orgA: 个人空间 -> 德辉工作室
    store.workspace.upsertOrganization({ id: orgA.id, name: "德辉工作室", mission: "日常事务", activate: true });

    const updatedA = store.workspace.getAgent(assistantA.id);
    assert.equal(
      updatedA.systemPrompt,
      "你是{{org_name}}的「飞书事务助理」，代表助手身份做同事联络。",
    );
    assert.equal(
      resolveOrgPromptVariables(updatedA.systemPrompt, store.workspace.getOrganization(orgA.id)),
      "你是德辉工作室的「飞书事务助理」，代表助手身份做同事联络。",
    );

    // Unrelated orgB partner must remain untouched
    const updatedB = store.workspace.getAgent(assistantB.id);
    assert.equal(updatedB.systemPrompt, "你是其他空间的顾问，不要把个人空间的习惯带过来。");

    // Second rename: 德辉工作室 -> 效率实验室 — resolves dynamically with zero further DB rewrites needed
    store.workspace.upsertOrganization({ id: orgA.id, name: "效率实验室", activate: true });
    assert.equal(
      resolveOrgPromptVariables(store.workspace.getAgent(assistantA.id).systemPrompt, store.workspace.getOrganization(orgA.id)),
      "你是效率实验室的「飞书事务助理」，代表助手身份做同事联络。",
    );
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
