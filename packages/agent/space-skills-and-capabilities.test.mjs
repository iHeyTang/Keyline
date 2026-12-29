import assert from "node:assert/strict";
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  DeviceCapabilityProbe,
  evaluateSkillAvailability,
  formatReferenceOnlySkillAnnotation,
  getDefaultPosixFallbackBinDirs,
  isBinaryAvailableOnPath,
} from "./device-capabilities.ts";
import { AgentEngine } from "./engine.ts";
import { handleToolsAndSkillsMcpTool } from "./mcp/handlers-tools-skills.ts";
import { piCapabilities } from "./pi-context.ts";
import {
  discoverSpaceLocalSkills,
  parseSkill,
  resolveEffectiveAgentSkills,
  resolveEffectiveRunSkills,
} from "./skills.ts";
import { AgentStore } from "./store.ts";
import { createTemporaryDirectory } from "./test-temp-directory.mjs";

function makeSkill(id, extra = {}) {
  const reqYaml = extra.requiresYaml ? `requires:\n${extra.requiresYaml}\n` : "";
  const body = extra.instructions ?? `Instructions for ${id}`;
  const raw = `---\nname: ${id}\ndescription: ${extra.description ?? `Desc for ${id}`}\n${reqYaml}---\n${body}\n`;
  return {
    ...parseSkill(raw, extra.source ?? "custom"),
    enabled: extra.enabled ?? true,
  };
}

test("evaluateSkillAvailability classifies active, reference_only, and hidden deterministically", () => {
  const snapWinNoFeishu = {
    os: "win32",
    arch: "x64",
    engines: ["rt:keyline"],
    connectors: [],
    binsCache: { git: true, node: true, opscli: false },
    toolchains: ["git", "node"],
    probedAt: 1000,
  };

  // No requires -> always active
  const plain = makeSkill("plain-skill");
  assert.deepEqual(evaluateSkillAvailability(plain, snapWinNoFeishu, { spaceBound: false }), { status: "active" });

  // OS mismatch -> hidden
  const macOnly = makeSkill("mac-notary", { requiresYaml: "  os: [darwin]" });
  const macRes = evaluateSkillAvailability(macOnly, snapWinNoFeishu, { spaceBound: true });
  assert.equal(macRes.status, "hidden");
  assert.deepEqual(macRes.missingOs, ["darwin"]);

  // Missing connector -> hidden
  const feishu = makeSkill("feishu-liaison", { requiresYaml: "  connectors: [feishu]" });
  const feishuRes = evaluateSkillAvailability(feishu, snapWinNoFeishu, { spaceBound: true });
  assert.equal(feishuRes.status, "hidden");
  assert.deepEqual(feishuRes.missingConnectors, ["feishu"]);

  // Missing binary -> reference_only with annotation
  const ops = makeSkill("superun-incident-ops", { requiresYaml: "  bins: [opscli]" });
  const opsRes = evaluateSkillAvailability(ops, snapWinNoFeishu, { spaceBound: true });
  assert.equal(opsRes.status, "reference_only");
  assert.deepEqual(opsRes.missingBins, ["opscli"]);
  assert.match(formatReferenceOnlySkillAnnotation(opsRes), /未检测到 opscli.*仅作流程参考/);

  // spaceBound required but space has no local binding -> reference_only
  const boundSkill = makeSkill("repo-dev", { requiresYaml: "  spaceBound: true" });
  const unboundRes = evaluateSkillAvailability(boundSkill, snapWinNoFeishu, { spaceBound: false });
  assert.equal(unboundRes.status, "reference_only");
  assert.equal(unboundRes.missingSpaceBinding, true);
  assert.equal(evaluateSkillAvailability(boundSkill, snapWinNoFeishu, { spaceBound: true }).status, "active");

  // All satisfied -> active
  const snapMacFull = {
    ...snapWinNoFeishu,
    os: "darwin",
    connectors: ["feishu"],
    binsCache: { git: true, node: true, opscli: true },
  };
  assert.equal(evaluateSkillAvailability(macOnly, snapMacFull, { spaceBound: true }).status, "active");
  assert.equal(evaluateSkillAvailability(feishu, snapMacFull, { spaceBound: true }).status, "active");
  assert.equal(evaluateSkillAvailability(ops, snapMacFull, { spaceBound: true }).status, "active");
});

test("resolveEffectiveRunSkills isolates space-exclusive skills, layers space-local .agents/skills/, rejects symlink escapes, and preserves deterministic order", (t) => {
  const { dir } = createTemporaryDirectory(t, "keyline-space-skills-");
  const keylineCwd = join(dir, "keyline-repo");
  const superunCwd = join(dir, "superun-repo");
  const outsideDir = join(dir, "outside-secret");
  mkdirSync(join(keylineCwd, ".agents", "skills", "keyline-local-lint"), { recursive: true });
  mkdirSync(join(keylineCwd, ".agents", "skills", "shared-design"), { recursive: true });
  mkdirSync(join(outsideDir, "evil-skill"), { recursive: true });
  mkdirSync(superunCwd, { recursive: true });

  writeFileSync(
    join(keylineCwd, ".agents", "skills", "keyline-local-lint", "SKILL.md"),
    "---\nname: keyline-local-lint\ndescription: Keyline repo local lint workflow\n---\nRun lint in {{space_cwd}}.\n",
  );
  // Same ID as global custom skill -> space-local overrides global!
  writeFileSync(
    join(keylineCwd, ".agents", "skills", "shared-design", "SKILL.md"),
    "---\nname: shared-design\ndescription: Keyline-specific design override\n---\nLocal override instructions.\n",
  );
  // Symlink pointing outside spaceCwd -> must be ignored!
  writeFileSync(
    join(outsideDir, "evil-skill", "SKILL.md"),
    "---\nname: evil-skill\ndescription: Escaped symlink skill\n---\nShould never load.\n",
  );
  symlinkSync(join(outsideDir, "evil-skill"), join(keylineCwd, ".agents", "skills", "evil-skill"));

  const discovered = discoverSpaceLocalSkills(keylineCwd);
  assert.deepEqual(discovered.map((s) => s.id), ["keyline-local-lint", "shared-design"]);
  assert.equal(discovered.some((s) => s.id === "evil-skill"), false);

  const allSkills = [
    makeSkill("data-charts", { source: "builtin" }),
    makeSkill("shared-design", { description: "Global generic design" }),
    makeSkill("superun-development", { description: "Superun multi-repo dev" }),
    makeSkill("superun-ops", { description: "Superun ops", requiresYaml: "  bins: [opscli]" }),
    makeSkill("feishu-liaison", { description: "Feishu helper", requiresYaml: "  connectors: [feishu]" }),
    makeSkill("disabled-space-only", { enabled: false, description: "Enabled only inside superun" }),
  ];

  const keylineProject = { id: "proj:keyline", skillIds: [], defaultCwd: keylineCwd, archived: false };
  const superunProject = {
    id: "proj:superun",
    skillIds: ["superun-development", "superun-ops", "disabled-space-only"],
    defaultCwd: superunCwd,
    archived: false,
  };
  const agent = { skillIds: [], mcpPolicy: { partnerAdmin: true } };
  const capSnap = {
    os: "darwin",
    arch: "arm64",
    engines: ["rt:keyline"],
    connectors: [], // no feishu
    binsCache: { opscli: false },
    toolchains: ["node"],
    probedAt: 1000,
  };

  // Running in Keyline space:
  // - superun-* and disabled-space-only MUST NOT leak into Keyline
  // - feishu-liaison is hidden (missing connector)
  // - keyline-local-lint is discovered from .agents/skills/
  // - shared-design is overridden by space-local version
  const keylinePlan = resolveEffectiveRunSkills({
    allSkills,
    agent,
    project: keylineProject,
    allProjects: [keylineProject, superunProject],
    spaceCwd: keylineCwd,
    capabilitySnapshot: capSnap,
  });
  assert.deepEqual(
    keylinePlan.promptSkills.map((s) => s.id),
    ["data-charts", "keyline-local-lint", "shared-design"],
  );
  assert.equal(keylinePlan.promptSkills.find((s) => s.id === "shared-design")?.description, "Keyline-specific design override");
  assert.equal(keylinePlan.promptSkills.some((s) => s.id.startsWith("superun-")), false);
  assert.equal(keylinePlan.hidden.some((s) => s.id === "feishu-liaison"), true);

  // Running in Superun space:
  // - superun-development and disabled-space-only are active
  // - superun-ops is reference_only (missing opscli)
  // - keyline-local-lint is NOT present
  const superunPlan = resolveEffectiveRunSkills({
    allSkills,
    agent,
    project: superunProject,
    allProjects: [keylineProject, superunProject],
    spaceCwd: superunCwd,
    capabilitySnapshot: capSnap,
  });
  assert.equal(superunPlan.active.some((s) => s.id === "superun-development"), true);
  assert.equal(superunPlan.active.some((s) => s.id === "disabled-space-only"), true);
  assert.equal(superunPlan.referenceOnly.some((s) => s.id === "superun-ops"), true);
  assert.equal(superunPlan.promptSkills.some((s) => s.id === "keyline-local-lint"), false);
  assert.equal(superunPlan.promptSkills.find((s) => s.id === "shared-design")?.description, "Global generic design");

  // Pi capability prompt hides `hidden` and annotates `reference_only`
  const piLines = piCapabilities(
    [...superunPlan.promptSkills, ...superunPlan.hidden],
    "owner",
  ).join("\n");
  assert.doesNotMatch(piLines, /feishu-liaison/);
  assert.match(piLines, /superun-ops.*本机缺依赖/);
});

test("DeviceCapabilityProbe caches binary lookups, respects custom PATH, and hydrates skills_list availability in AgentEngine", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-cap-probe-");
  const fakeBinDir = join(dir, "bin");
  mkdirSync(fakeBinDir, { recursive: true });
  const fakeTool = join(fakeBinDir, process.platform === "win32" ? "mycli.exe" : "mycli");
  writeFileSync(fakeTool, "#!/bin/sh\necho ok\n");
  if (process.platform !== "win32") chmodSync(fakeTool, 0o755);

  const env = { PATH: fakeBinDir, PATHEXT: ".EXE;.CMD" };
  assert.equal(isBinaryAvailableOnPath("mycli", { env }), true);
  assert.equal(isBinaryAvailableOnPath("definitely-missing-cli-xyz", { env }), false);

  let probeCount = 0;
  const probe = new DeviceCapabilityProbe({
    listReadyEngines: () => ["rt:keyline", "rt:codex"],
    listEnabledConnectors: () => ["feishu"],
    listRequiredBins: () => ["mycli", "missingbin"],
    env,
    binTtlMs: 60_000,
    probeBinary: async (bin) => {
      probeCount += 1;
      return bin === "mycli";
    },
  });

  const snap1 = await probe.refresh();
  assert.equal(snap1.binsCache.mycli, true);
  assert.equal(snap1.binsCache.missingbin, false);
  assert.deepEqual(snap1.engines, ["rt:codex", "rt:keyline"]);
  assert.deepEqual(snap1.connectors, ["feishu"]);
  const firstCount = probeCount;
  await probe.refresh();
  assert.equal(probeCount, firstCount, "binary probes should stay cached within TTL");

  // Verify AgentEngine hydrates skills_list availability
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  const engine = new AgentEngine(store, async () => ({}), () => {});
  onCleanup(() => engine.close());

  engine.handle("skill_import", {
    markdown: "---\nname: needs-missing-bin\ndescription: Needs missing CLI\nrequires:\n  bins: [nonexistent-bin-9999]\n---\nRun nonexistent-bin-9999.\n",
    replace: true,
  });
  const list = engine.handle("skills_list", {});
  const target = list.find((s) => s.id === "needs-missing-bin");
  assert.ok(target);
  assert.equal(target.availability?.status, "reference_only");
  assert.deepEqual(target.availability?.missingBins, ["nonexistent-bin-9999"]);
});

test("isBinaryAvailableOnPath probes standard POSIX user fallback dirs when enabled while keeping explicit env isolated", (t) => {
  if (process.platform === "win32") return;
  const { dir } = createTemporaryDirectory(t, "keyline-posix-fallback-");
  const fakeHome = join(dir, "home");
  const userLocalBin = join(fakeHome, ".local", "bin");
  mkdirSync(userLocalBin, { recursive: true });
  const fakeTool = join(userLocalBin, "opscli-test-probe");
  writeFileSync(fakeTool, "#!/bin/sh\necho ok\n");
  chmodSync(fakeTool, 0o755);

  const fallbackDirs = getDefaultPosixFallbackBinDirs(fakeHome);
  assert.equal(fallbackDirs.includes("/opt/homebrew/bin"), true);
  assert.equal(fallbackDirs.includes("/usr/local/bin"), true);
  assert.equal(fallbackDirs.includes(userLocalBin), true);

  // Explicit minimal PATH without fallback stays strictly isolated
  assert.equal(
    isBinaryAvailableOnPath("opscli-test-probe", {
      platform: "darwin",
      env: { PATH: "/usr/bin:/bin" },
      homeDir: fakeHome,
    }),
    false,
  );
  // With fallback enabled (default on macOS/Linux GUI runtime when env is omitted), ~/.local/bin is found
  assert.equal(
    isBinaryAvailableOnPath("opscli-test-probe", {
      platform: "darwin",
      env: { PATH: "/usr/bin:/bin" },
      includeDefaultPosixFallbackDirs: true,
      homeDir: fakeHome,
    }),
    true,
  );
});

test("Space-owned internal skills isolate via projectId, support skill_set_project / MCP / deleteProject unlink, and preserve ownership on replace", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-space-owned-skills-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  const engine = new AgentEngine(store, async () => ({}), () => {});
  onCleanup(() => engine.close());

  const org = store.workspace.listOrganizations()[0]
    ?? store.workspace.upsertOrganization({ name: "空间技能测试", activate: true });
  const orgId = org.id;
  const agent = store.workspace.listAgents(false, orgId)[0]
    ?? store.workspace.upsertAgent({ orgId, name: "幕僚长" });
  const channel = store.workspace.ensureAgentDirectChannel(agent);
  const superun = store.workspace.upsertProject({ orgId, name: "superun", spaceKey: "superun" });
  const mofli = store.workspace.upsertProject({ orgId, name: "mofli", spaceKey: "mofli" });

  // Create one global skill and one space-owned skill directly inside superun
  engine.handle("skill_import", {
    markdown: "---\nname: global-helper\ndescription: Global skill\n---\nGlobal body.\n",
    replace: true,
  });
  const owned = engine.handle("skill_import", {
    markdown: "---\nname: superun-release\ndescription: Superun release workflow\n---\nRelease body.\n",
    replace: true,
    projectId: superun.id,
  });
  assert.equal(owned.projectId, superun.id);

  // Updating instructions via replace=true WITHOUT projectId preserves space ownership
  const replaced = engine.handle("skill_import", {
    markdown: "---\nname: superun-release\ndescription: Updated release workflow\n---\nUpdated body.\n",
    replace: true,
  });
  assert.equal(replaced.projectId, superun.id);

  // Global partner baseline excludes space-owned skills
  const partnerGlobal = resolveEffectiveAgentSkills(store.skills.list(), agent);
  assert.equal(partnerGlobal.some((s) => s.id === "global-helper"), true);
  assert.equal(partnerGlobal.some((s) => s.id === "superun-release"), false);

  // Run resolution: superun sees it, mofli and global (no project) do NOT
  const capSnap = {
    os: "darwin",
    arch: "arm64",
    engines: ["rt:keyline"],
    connectors: [],
    binsCache: {},
    toolchains: [],
    probedAt: 1000,
  };
  const planSuperun = resolveEffectiveRunSkills({
    allSkills: store.skills.list(),
    agent,
    project: superun,
    allProjects: [superun, mofli],
    capabilitySnapshot: capSnap,
  });
  const planMofli = resolveEffectiveRunSkills({
    allSkills: store.skills.list(),
    agent,
    project: mofli,
    allProjects: [superun, mofli],
    capabilitySnapshot: capSnap,
  });
  const planGlobal = resolveEffectiveRunSkills({
    allSkills: store.skills.list(),
    agent,
    project: null,
    allProjects: [superun, mofli],
    capabilitySnapshot: capSnap,
  });
  assert.equal(planSuperun.promptSkills.some((s) => s.id === "superun-release"), true);
  assert.equal(planMofli.promptSkills.some((s) => s.id === "superun-release"), false);
  assert.equal(planGlobal.promptSkills.some((s) => s.id === "superun-release"), false);

  // Disabling a space-owned skill actually disables it inside its owning Space
  engine.handle("skill_set_enabled", { id: "superun-release", enabled: false });
  const planSuperunDisabled = resolveEffectiveRunSkills({
    allSkills: store.skills.list(),
    agent,
    project: superun,
    allProjects: [superun, mofli],
    capabilitySnapshot: capSnap,
  });
  assert.equal(planSuperunDisabled.promptSkills.some((s) => s.id === "superun-release"), false);
  engine.handle("skill_set_enabled", { id: "superun-release", enabled: true });

  // Composer skills_list filters space-owned skills by draftProjectId
  const composerSuperun = engine.handle("skills_list", {
    forComposer: true,
    agentId: agent.id,
    channelId: channel.id,
    draftProjectId: superun.id,
  });
  const composerMofli = engine.handle("skills_list", {
    forComposer: true,
    agentId: agent.id,
    channelId: channel.id,
    draftProjectId: mofli.id,
  });
  assert.equal(composerSuperun.some((s) => s.id === "superun-release"), true);
  assert.equal(composerMofli.some((s) => s.id === "superun-release"), false);

  // skill_set_project moves between spaces & back to global, and rejects builtins
  const movedMofli = engine.handle("skill_set_project", { id: "superun-release", projectId: mofli.id });
  assert.equal(movedMofli.projectId, mofli.id);
  const movedGlobal = engine.handle("skill_set_project", { id: "superun-release", projectId: null });
  assert.equal(movedGlobal.projectId, undefined);
  assert.throws(() => engine.handle("skill_set_project", { id: "data-charts", projectId: mofli.id }), /内置技能/);

  // MCP skill_manage(set_project) accepts spaceKey and null; skill_upsert supports projectId & marks sync dirty
  let syncDirtyCount = 0;
  const mcpCtx = {
    store,
    callbacks: {
      requestApproval: async () => "approved",
      onWorkspaceSyncDirty: () => { syncDirtyCount += 1; },
    },
    syncPartnerSkills: () => {},
    skillTemplateVars: () => ({}),
  };
  const mcpGrantGlobal = {
    agentId: agent.id,
    agent,
    channelId: channel.id,
    externalTrustScope: "owner",
  };
  const mcpMoved = await handleToolsAndSkillsMcpTool(mcpCtx, mcpGrantGlobal, "skill_manage", {
    id: "superun-release",
    action: "set_project",
    projectId: "superun", // by spaceKey!
  });
  assert.equal(mcpMoved.skill.projectId, superun.id);
  assert.equal(syncDirtyCount, 1);

  const mcpUpserted = await handleToolsAndSkillsMcpTool(mcpCtx, mcpGrantGlobal, "skill_upsert", {
    id: "mofli-pet-qa",
    name: "Mofli QA",
    description: "Mofli pet testing",
    instructions: "Run mofli QA steps.",
    projectId: "mofli",
  });
  assert.equal(mcpUpserted.skill.projectId, mofli.id);
  assert.equal(syncDirtyCount, 2);

  // P1 #3 regression: MCP skill_list & skill_read enforce Space isolation across Global / sibling Spaces
  const mcpGrantSuperun = { ...mcpGrantGlobal, projectId: superun.id };
  const mcpGrantMofli = { ...mcpGrantGlobal, projectId: mofli.id };
  const listInGlobal = await handleToolsAndSkillsMcpTool(mcpCtx, mcpGrantGlobal, "skill_list", {});
  const listInSuperun = await handleToolsAndSkillsMcpTool(mcpCtx, mcpGrantSuperun, "skill_list", {});
  assert.equal(listInGlobal.skills.some((s) => s.id === "superun-release"), false);
  assert.equal(listInSuperun.skills.some((s) => s.id === "superun-release"), true);
  assert.equal(listInSuperun.skills.some((s) => s.id === "mofli-pet-qa"), false);

  await assert.rejects(
    () => handleToolsAndSkillsMcpTool(mcpCtx, mcpGrantGlobal, "skill_read", { id: "superun-release" }),
    /其他空间专属技能/,
  );
  await assert.rejects(
    () => handleToolsAndSkillsMcpTool(mcpCtx, mcpGrantMofli, "skill_read", { id: "superun-release" }),
    /其他空间专属技能/,
  );
  const readOwnSpace = await handleToolsAndSkillsMcpTool(mcpCtx, mcpGrantSuperun, "skill_read", { id: "superun-release" });
  assert.equal(readOwnSpace.id, "superun-release");

  // P1 #4 regression: Stale legacy project.skillIds on Space A MUST NOT bypass native projectId ownership of Space B
  const staleMofli = { ...mofli, skillIds: ["superun-release"] };
  const stalePlan = resolveEffectiveRunSkills({
    allSkills: store.skills.list(),
    agent,
    project: staleMofli,
    allProjects: [superun, staleMofli],
    capabilitySnapshot: capSnap,
  });
  assert.equal(stalePlan.promptSkills.some((s) => s.id === "superun-release"), false);

  // Deleting a Space safely unlinks its owned skills back to global without deleting them
  const delRes = store.workspace.deleteProject(mofli.id);
  assert.equal(delRes.deleted, true);
  assert.equal(delRes.unlinkedSkills, 1);
  assert.equal(store.skills.get("mofli-pet-qa")?.projectId, undefined);
});
