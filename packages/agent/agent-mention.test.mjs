import test from "node:test";
import assert from "node:assert/strict";
import {
  agentMonogram,
  agentNamePinyinKeys,
  deriveInternalAgentSlug,
  extractLeadingMentionTokens,
  extractMentionTokens,
  findTrailingMentionQuery,
  matchAgentMentionQuery,
  matchMentionTextInBody,
  resolveMentionToken,
} from "./agent-mention.ts";

test("agentNamePinyinKeys produces full pinyin, initials, polyphones, and ü/v variants", () => {
  const chief = agentNamePinyinKeys("幕僚长");
  assert.ok(chief.full.includes("muliaozhang"));
  assert.ok(chief.full.includes("muliaochang"));
  assert.ok(chief.initials.includes("mlz"));
  assert.ok(chief.initials.includes("mlc"));

  const steward = agentNamePinyinKeys("大管家");
  assert.deepEqual(steward.full, ["daguanjia"]);
  assert.deepEqual(steward.initials, ["dgj"]);

  const legal = agentNamePinyinKeys("法律顾问");
  assert.ok(legal.full.includes("falvguwen"));
  assert.ok(legal.full.includes("faluguwen"));
  assert.ok(legal.initials.includes("flgw"));

  const mixed = agentNamePinyinKeys("AI 架构师");
  assert.ok(mixed.full.includes("aijiagoushi"));
  assert.ok(mixed.initials.includes("aijgs"));
});

test("deriveInternalAgentSlug derives clean ASCII slugs from Chinese & English names without collision", () => {
  assert.equal(deriveInternalAgentSlug("幕僚长"), "muliaozhang");
  assert.equal(deriveInternalAgentSlug("大管家"), "daguanjia");
  assert.equal(deriveInternalAgentSlug("Chief of Staff"), "chief-of-staff");
  assert.equal(
    deriveInternalAgentSlug("大管家", new Set(["daguanjia", "daguanjia-2"])),
    "daguanjia-3",
  );
});

test("resolveMentionToken and matchAgentMentionQuery resolve by name, full pinyin, initials, and legacy slug", () => {
  const agents = [
    { id: "a1", name: "幕僚长", slug: "muliaozhang", roleTitle: "Chief of Staff", description: "统筹协调" },
    { id: "a2", name: "大管家", slug: "daguanjia", roleTitle: "组织管家", description: "日常打理" },
    { id: "a3", name: "研发工程师", slug: "coder", roleTitle: "全栈开发", description: "编写代码" },
  ];

  // Exact name
  assert.equal(resolveMentionToken(agents, "幕僚长")?.id, "a1");
  assert.equal(resolveMentionToken(agents, "大管家")?.id, "a2");
  // Full pinyin
  assert.equal(resolveMentionToken(agents, "muliaozhang")?.id, "a1");
  assert.equal(resolveMentionToken(agents, "daguanjia")?.id, "a2");
  assert.equal(resolveMentionToken(agents, "yanfagongchengshi")?.id, "a3");
  // Initials
  assert.equal(resolveMentionToken(agents, "mlz")?.id, "a1");
  assert.equal(resolveMentionToken(agents, "dgj")?.id, "a2");
  assert.equal(resolveMentionToken(agents, "yfgcs")?.id, "a3");
  // Unambiguous prefix
  assert.equal(resolveMentionToken(agents, "muliao")?.id, "a1");
  assert.equal(resolveMentionToken(agents, "幕僚")?.id, "a1");
  // Silent backward-compatible legacy slug
  assert.equal(resolveMentionToken(agents, "coder")?.id, "a3");

  // Ranking order: exact name < pinyin exact < prefix < unrelated
  assert.ok(matchAgentMentionQuery(agents[0], "幕僚长") < matchAgentMentionQuery(agents[0], "mlz"));
  assert.ok(matchAgentMentionQuery(agents[0], "mlz") < matchAgentMentionQuery(agents[0], "muliao"));
  assert.equal(matchAgentMentionQuery(agents[0], "完全不相关"), Infinity);
});

test("extractMentionTokens & findTrailingMentionQuery handle Chinese, pinyin, punctuation, and ignore emails", () => {
  assert.deepEqual(
    extractMentionTokens("请 @幕僚长 和 @dgj 一起看下，发邮件到 foo@bar.com"),
    ["幕僚长", "dgj"],
  );
  assert.deepEqual(
    extractMentionTokens("@大管家，帮我安排明天的日程"),
    ["大管家"],
  );

  assert.deepEqual(findTrailingMentionQuery("帮我问 @mlz"), { query: "mlz", start: 4, end: 8 });
  assert.deepEqual(findTrailingMentionQuery("@幕僚"), { query: "幕僚", start: 0, end: 3 });
  assert.equal(findTrailingMentionQuery("contact foo@bar"), null);
  assert.equal(findTrailingMentionQuery("hello @幕僚长 "), null);

  const steward = { id: "a2", name: "大管家", slug: "steward" };
  assert.equal(matchMentionTextInBody(steward, "交给 @大管家 跟进"), "@大管家");
  assert.equal(matchMentionTextInBody(steward, "交给 @daguanjia 跟进"), "@daguanjia");
  assert.equal(matchMentionTextInBody(steward, "交给 @dgj 跟进"), "@dgj");
  assert.equal(matchMentionTextInBody(steward, "交给 @steward 跟进"), "@steward");
});

test("extractLeadingMentionTokens addresses only leading @mentions and ignores mid-sentence contextual references", () => {
  const pool = [
    { id: "a1", name: "设计帮手", slug: "design" },
    { id: "a2", name: "后端帮手", slug: "backend" },
    { id: "a3", name: "superun 运维工程师", slug: "ops" },
  ];

  // Mid-sentence mentions must NOT hijack routing or trigger fan-out
  assert.deepEqual(
    extractLeadingMentionTokens("你先梳理下这个需求，如果遇到 UI 问题可以找 @设计帮手", pool),
    [],
  );
  assert.deepEqual(
    extractLeadingMentionTokens("你先做方案，如果遇到 UI 找 @设计帮手，接口找 @后端帮手", pool),
    [],
  );
  assert.deepEqual(
    extractLeadingMentionTokens("请帮我整理文档，遇到问题再找 @设计帮手", pool),
    [],
  );
  assert.deepEqual(
    extractLeadingMentionTokens("遇到问题请 @设计帮手 协助", pool),
    [],
  );

  // Leading @mentions (single, multi, polite lead-in, or after slash command) directly address recipients
  assert.deepEqual(
    extractLeadingMentionTokens("@设计帮手 帮我画一版草图", pool),
    ["设计帮手"],
  );
  assert.deepEqual(
    extractLeadingMentionTokens("@设计帮手 帮我画一版草图，缺接口时再找 @后端帮手", pool),
    ["设计帮手"],
  );
  assert.deepEqual(
    extractLeadingMentionTokens("@设计帮手 @后端帮手 分别给一版方案", pool),
    ["设计帮手", "后端帮手"],
  );
  assert.deepEqual(
    extractLeadingMentionTokens("请 @superun 运维工程师 和 @后端帮手 一起复核上线状态", pool),
    ["superun 运维工程师", "后端帮手"],
  );
  assert.deepEqual(
    extractLeadingMentionTokens("[指令 /review：请调用 independent_verify]\n\n@设计帮手 @后端帮手 核对一下", pool),
    ["设计帮手", "后端帮手"],
  );
  assert.deepEqual(
    extractLeadingMentionTokens("/review @后端帮手 检查 SQL 性能", pool),
    ["后端帮手"],
  );
});

test("agentMonogram displays Chinese first character or ASCII initials", () => {
  assert.equal(agentMonogram("幕僚长"), "幕");
  assert.equal(agentMonogram("大管家"), "大");
  assert.equal(agentMonogram("Chief of Staff"), "CS");
  assert.equal(agentMonogram("Jarvis"), "JA");
});
