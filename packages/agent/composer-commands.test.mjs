import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BUILTIN_SLASH_COMMANDS,
  SUGGESTED_SLASH_COMMANDS,
  composeComposerPrompt,
  composerSkillDisplay,
  findActiveComposerTrigger,
  matchSkillQuery,
  matchSlashCommand,
  parseLeadingSlashInput,
  parseMatterReviewInstruction,
  searchComposerSkills,
} from "./composer-commands.ts";
import { searchWorkspaceFiles } from "./workspace-files.ts";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";

test("findActiveComposerTrigger detects /, @, and $ triggers with clean boundaries", () => {
  assert.deepEqual(findActiveComposerTrigger("/"), { trigger: "/", query: "", start: 0, end: 1 });
  assert.deepEqual(findActiveComposerTrigger("/pl"), { trigger: "/", query: "pl", start: 0, end: 3 });
  assert.deepEqual(findActiveComposerTrigger("第一行\n  /rev"), { trigger: "/", query: "rev", start: 6, end: 10 });

  // Mid-sentence slashes and URLs must not trigger slash commands
  assert.equal(findActiveComposerTrigger("https://example.com/plan"), null);
  assert.equal(findActiveComposerTrigger("访问 src/panels/App.tsx"), null);
  assert.equal(findActiveComposerTrigger("/plan 重构路由"), null);

  // @ supports partners and file paths, ignores emails
  assert.deepEqual(findActiveComposerTrigger("@"), { trigger: "@", query: "", start: 0, end: 1 });
  assert.deepEqual(findActiveComposerTrigger("帮我让 @动效"), { trigger: "@", query: "动效", start: 4, end: 7 });
  assert.deepEqual(findActiveComposerTrigger("看看 @src/panels/Agent"), {
    trigger: "@",
    query: "src/panels/Agent",
    start: 3,
    end: 20,
  });
  assert.equal(findActiveComposerTrigger("联系 test@example.com"), null);

  // $ supports Codex-style skill trigger without firing on currency like $100
  assert.deepEqual(findActiveComposerTrigger("$"), { trigger: "$", query: "", start: 0, end: 1 });
  assert.deepEqual(findActiveComposerTrigger("用 $data-charts"), {
    trigger: "$",
    query: "data-charts",
    start: 2,
    end: 14,
  });
  assert.equal(findActiveComposerTrigger("预算 $100"), null);
  assert.equal(findActiveComposerTrigger("预算 $100", 4), null);
});

test("matchSlashCommand and matchSkillQuery support aliases, keywords, and Chinese pinyin", () => {
  const planCmd = BUILTIN_SLASH_COMMANDS.find((c) => c.id === "plan");
  const newCmd = BUILTIN_SLASH_COMMANDS.find((c) => c.id === "new");
  assert.ok(planCmd && newCmd);

  assert.equal(matchSlashCommand(planCmd, "plan"), 0);
  assert.equal(matchSlashCommand(planCmd, "方案"), 0);
  assert.ok(matchSlashCommand(planCmd, "zdfa") < Infinity); // 制定方案 pinyin initials
  assert.equal(matchSlashCommand(newCmd, "clear"), 0);
  assert.equal(matchSlashCommand(newCmd, "zzzzz"), Infinity);

  const chartSkill = {
    id: "data-charts",
    name: "数据图表",
    description: "生成柱状图、折线图等数据可视化图表",
    bound: true,
  };
  assert.equal(matchSkillQuery(chartSkill, "data-charts"), 0);
  assert.ok(matchSkillQuery(chartSkill, "sjtb") <= 3); // 数据图表 initials
  assert.ok(matchSkillQuery(chartSkill, "shuju") <= 3); // 数据 pinyin prefix
  assert.equal(matchSkillQuery(chartSkill, "nonexistent-xyz"), Infinity);
});

test("plugin skills display short labels but select and submit their exact qualified IDs", () => {
  const guide = {id:"plugin:studio-media:cut",name:"分镜剪辑",pluginName:"Studio",description:"Edit clips.",summary:"剪辑视频和音轨"};
  const second = {...guide,id:"plugin:studio-media:render",name:"Studio 渲染",summary:"导出成片"};
  const unrelated = {id:"plugin:builtin-project:drive",pluginName:"项目",name:"资料库",description:"Read project files."};
  const skills = [guide, second, unrelated, {...unrelated,id:"plugin:docs:cut",description:"Studio example"}];
  // A subsequence crossing the "plugin" prefix, slug and key is not a match.
  assert.equal(matchSkillQuery(unrelated,"libjv"), Infinity);
  assert.deepEqual(searchComposerSkills(skills, "$STUDIO"), [second, guide]);
  assert.deepEqual(searchComposerSkills(skills, "studio 音轨"), [guide]);
  assert.deepEqual(searchComposerSkills(skills, "/fjjj"), [guide]);
  assert.deepEqual(searchComposerSkills(skills, "$cut"), [guide, skills[3]]);
  const personal = { id: "cut", name: "剪切", description: "自定义" };
  assert.equal(searchComposerSkills([...skills, personal], "$cut")[0], personal);
  assert.deepEqual(searchComposerSkills(skills, "$" + guide.id), [guide]);
  assert.equal(findActiveComposerTrigger("$" + guide.id)?.query, guide.id);
  assert.equal(parseLeadingSlashInput("/cut", skills), null);
  assert.equal(parseLeadingSlashInput("/" + guide.id, skills)?.skill.id,guide.id);
  assert.deepEqual(composerSkillDisplay(guide), {source:"Studio",name:"分镜剪辑",detail:"剪辑视频和音轨",chip:"Studio · 分镜剪辑"});
  assert.equal(composerSkillDisplay(second).chip,"Studio 渲染");
  const prompt = composeComposerPrompt({text:"执行",skills:[guide]});
  assert.ok(prompt.includes("skillId: " + guide.id));
  assert.ok(!prompt.includes(guide.summary));
  const legacy = composerSkillDisplay({id:guide.id, name:guide.id, description:"studio-media · Edit clips."});
  assert.equal(legacy.name,"cut");
  assert.equal(legacy.detail,"Edit clips.");
});

test("parseLeadingSlashInput and composeComposerPrompt handle builtin commands, skills, and context refs", () => {
  const skills = [{ id: "data-charts", name: "数据图表", description: "可视化图表" }];

  const parsedPlan = parseLeadingSlashInput("/plan 给输入框加上指令体系", skills);
  assert.equal(parsedPlan?.kind, "builtin");
  assert.equal(parsedPlan?.command.id, "plan");
  assert.equal(parsedPlan?.body, "给输入框加上指令体系");

  const parsedAlias = parseLeadingSlashInput("/clear", skills);
  assert.equal(parsedAlias?.kind, "builtin");
  assert.equal(parsedAlias?.command.id, "new");
  assert.equal(parsedAlias?.body, "");

  const parsedSkill = parseLeadingSlashInput("/data-charts 画季度增长曲线", skills);
  assert.equal(parsedSkill?.kind, "skill");
  assert.equal(parsedSkill?.skill.id, "data-charts");
  assert.equal(parsedSkill?.body, "画季度增长曲线");

  // Unix paths should not match commands
  assert.equal(parseLeadingSlashInput("/usr/local/bin/node", skills), null);

  const composed = composeComposerPrompt({
    text: "帮我分析 @src/main.ts 的入口流程",
    command: BUILTIN_SLASH_COMMANDS.find((c) => c.id === "review"),
    skills,
    contextRefs: [
      { id: "file:src/main.ts", kind: "file", label: "main.ts", path: "src/main.ts" },
      { id: "file:README.md", kind: "file", label: "README.md", path: "README.md" },
      { id: "doc:doc-1", kind: "doc", label: "架构方案", docId: "doc-1", docKind: "plan" },
    ],
  });
  assert.match(composed, /指令 \/review/);
  assert.match(composed, /调用技能：数据图表 \(skillId: data-charts\)/);
  assert.doesNotMatch(composed, /参考文件：src\/main\.ts/); // Already inline as @src/main.ts
  assert.match(composed, /参考文件：README\.md/);
  assert.match(composed, /参考计划：架构方案 \(docId: doc-1\)/);

  const bareSummarize = composeComposerPrompt({
    text: "",
    command: BUILTIN_SLASH_COMMANDS.find((c) => c.id === "summarize"),
  });
  assert.match(bareSummarize, /总结本轮对话/);
});

test("review stays available by explicit command and in history without a menu recommendation", () => {
  const modes = SUGGESTED_SLASH_COMMANDS.filter((cmd) => cmd.kind === "mode");
  assert.ok(modes.some((cmd) => cmd.id === "plan"));
  assert.ok(modes.some((cmd) => cmd.id === "summarize"));
  assert.ok(SUGGESTED_SLASH_COMMANDS.some((cmd) => cmd.id === "task"));
  assert.ok(!SUGGESTED_SLASH_COMMANDS.some((cmd) => cmd.id === "review"));

  const focusText = "@财务伙伴 核对预算金额";
  const expected = { isReview: true, focusText };
  for (const alias of ["review", "audit", "复核", "审查", "检查", "复盘"]) {
    const raw = `/${alias} ${focusText}`;
    assert.equal(findActiveComposerTrigger(`/${alias}`), null);
    assert.equal(parseLeadingSlashInput(raw)?.command?.id, "review");
    assert.deepEqual(parseMatterReviewInstruction(raw), expected);
  }
  assert.equal(findActiveComposerTrigger("/review @财务")?.trigger, "@");
  assert.equal(findActiveComposerTrigger("/review-notes")?.trigger, "/");
  assert.equal(findActiveComposerTrigger("$review")?.trigger, "$");
  const command = parseLeadingSlashInput("/review")?.command;
  for (const text of ["", focusText]) {
    const composed = composeComposerPrompt({ command, text });
    assert.match(composed, /independent_verify/);
    assert.doesNotMatch(composed, /污染/);
    assert.deepEqual(parseMatterReviewInstruction(composed), { isReview: true, focusText: text });
  }
  assert.deepEqual(parseMatterReviewInstruction(`[指令 /review：旧版指令]\n\n${focusText}`), expected);
  assert.equal(parseMatterReviewInstruction("@财务伙伴 帮我检查").isReview, false);
  const skill = { id: "review", name: "审校报告" };
  assert.equal(parseLeadingSlashInput("/review 预算", [skill], modes)?.skill, skill);
});

test("searchWorkspaceFiles performs bounded fuzzy & pinyin search and blocks escaping symlinks", () => {
  const rootDir = mkdtempSync(join(tmpdir(), "keyline-ws-search-"));
  const outsideDir = mkdtempSync(join(tmpdir(), "keyline-ws-outside-"));
  try {
    mkdirSync(join(rootDir, "src", "panels"), { recursive: true });
    mkdirSync(join(rootDir, "node_modules", "ignored-pkg"), { recursive: true });
    writeFileSync(join(rootDir, "README.md"), "# Keyline\n");
    writeFileSync(join(rootDir, "src", "panels", "AgentComposer.tsx"), "export {};\n");
    writeFileSync(join(rootDir, "src", "产品方案.md"), "# 方案\n");
    writeFileSync(join(rootDir, "node_modules", "ignored-pkg", "index.js"), "");
    writeFileSync(join(outsideDir, "secret.txt"), "secret");
    symlinkSync(join(outsideDir, "secret.txt"), join(rootDir, "escape-link.txt"));

    const rootInfo = {
      rootKey: "agent",
      label: "工作区",
      path: rootDir,
      kind: "agent_default",
      exists: true,
      entryCount: 4,
    };

    const all = searchWorkspaceFiles({ scope: "agent", root: rootInfo, query: "", limit: 20 });
    const paths = all.entries.map((e) => e.relativePath);
    assert.ok(paths.includes("README.md"));
    assert.ok(paths.includes("src/panels/AgentComposer.tsx"));
    assert.ok(!paths.some((p) => p.includes("node_modules")));
    assert.ok(!paths.some((p) => p.includes("escape-link.txt")));

    const fuzzy = searchWorkspaceFiles({ scope: "agent", root: rootInfo, query: "agcomp", limit: 10 });
    assert.equal(fuzzy.entries[0]?.relativePath, "src/panels/AgentComposer.tsx");

    const pinyin = searchWorkspaceFiles({ scope: "agent", root: rootInfo, query: "cpfa", limit: 10 });
    assert.equal(pinyin.entries[0]?.relativePath, "src/产品方案.md");
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  }
});

test("AgentEngine workspace_files_search RPC returns partner workspace matches", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "keyline-engine-ws-search-data-"));
  const workDir = mkdtempSync(join(tmpdir(), "keyline-engine-ws-search-cwd-"));
  try {
    mkdirSync(join(workDir, "docs"), { recursive: true });
    writeFileSync(join(workDir, "docs", "roadmap.md"), "# Roadmap\n");
    writeFileSync(join(workDir, "notes.txt"), "hello\n");

    const store = new AgentStore(dataDir);
    const engine = new AgentEngine(store, async () => ({}), () => {});
    const partner = store.workspace.upsertAgent({
      name: "架构师",
      defaultCwd: workDir,
    });

    const result = engine.handle("workspace_files_search", {
      scope: "agent",
      agentId: partner.id,
      query: "road",
      limit: 10,
    });
    assert.equal(result.exists, true);
    assert.equal(result.entries[0]?.relativePath, "docs/roadmap.md");

    engine.close();
    store.close();
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(workDir, { recursive: true, force: true });
  }
});
