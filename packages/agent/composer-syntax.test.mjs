import assert from "node:assert/strict";
import test from "node:test";
import { extractMentionTokens, matchMentionTextInBody } from "./agent-mention.ts";
import { composeComposerPrompt } from "./composer-commands.ts";
import { parseUserBubbleContent, tokenizeComposerSyntax } from "../../src/shared/composer-syntax.ts";

const sampleAgents = [
  { id: "a:chief", name: "幕僚长", slug: "muliaozhang" },
  { id: "a:review", name: "superun 代码审查", slug: "superun-code-review" },
  { id: "a:dev", name: "superun 开发工程师", slug: "superun-dev" },
  { id: "a:feishu", name: "飞书事务助理", slug: "feishu-assistant" },
  { id: "a:short", name: "dev", slug: "dev" },
];

const sampleSkills = [
  { id: "feishu-liaison", name: "飞书联络与代办" },
  { id: "data-charts", name: "数据图表" },
];

const samplePlaybooks = [
  { id: "pb:weekly", title: "生成周报", slashSlug: "weekly" },
];

test("historical review commands keep their label and body while plain partner requests stay plain", () => {
  const body = "@财务伙伴 帮我检查预算";
  const historical = parseUserBubbleContent(`[指令 /review：旧版指令]\n\n${body}`);
  assert.equal(historical.body, body);
  assert.deepEqual(historical.directives.map(({ token, label }) => [token, label]), [["/review", "独立复核"]]);
  assert.deepEqual(parseUserBubbleContent(body).directives, []);
});

test("tokenizeComposerSyntax highlights multi-word partner mentions, files, commands, and skills accurately", () => {
  const text = "后面如果在飞书，你可以自行去联系 @superun 代码审查 和 @superun 开发工程师，顺便看看 @src/panels/AgentComposer.tsx";
  const segments = tokenizeComposerSyntax(text, {
    agents: sampleAgents,
    skills: sampleSkills,
    playbooks: samplePlaybooks,
  });

  // Concatenated segments must reproduce the input string verbatim (exact offset alignment for textarea backdrop)
  assert.equal(segments.map((s) => s.text).join(""), text);

  const tokens = segments.filter((s) => s.kind !== "text");
  assert.deepEqual(
    tokens.map((t) => [t.kind, t.text, t.agentId ?? t.filePath]),
    [
      ["partner", "@superun 代码审查", "a:review"],
      ["partner", "@superun 开发工程师", "a:dev"],
      ["file", "@src/panels/AgentComposer.tsx", "src/panels/AgentComposer.tsx"],
    ],
  );
});

test("tokenizeComposerSyntax handles start-of-line slash commands, playbooks, $skills, CJK-adjacent @mentions, and avoids false positives", () => {
  const input = [
    "/plan 请先找@幕僚长和 @mlz 讨论",
    "/weekly 按 $feishu-liaison 和 $data-charts 整理",
    "预算 $100，邮箱 alice@example.com，网址 https://example.com/plan，能否发起 @ 联络，变量 $HOME，测试 @developer 边界，文件 @dev/index.ts",
  ].join("\n");

  const segments = tokenizeComposerSyntax(input, {
    agents: sampleAgents,
    skills: sampleSkills,
    playbooks: samplePlaybooks,
  });

  assert.equal(segments.map((s) => s.text).join(""), input);

  const tokens = segments.filter((s) => s.kind !== "text");
  assert.deepEqual(
    tokens.map((t) => [t.kind, t.text]),
    [
      ["command", "/plan"],
      ["partner", "@幕僚长"],
      ["partner", "@mlz"],
      ["command", "/weekly"],
      ["skill", "$feishu-liaison"],
      ["skill", "$data-charts"],
      ["file", "@dev/index.ts"],
    ],
  );
});

test("extractMentionTokens & matchMentionTextInBody resolve multi-word partner names with spaces", () => {
  const body = "你可以自行去联系 @superun 代码审查 和 @superun 开发工程师，发邮件到 alice@example.com";
  assert.deepEqual(
    extractMentionTokens(body, sampleAgents),
    ["superun 代码审查", "superun 开发工程师"],
  );
  assert.equal(matchMentionTextInBody(sampleAgents[1], body), "@superun 代码审查");
  assert.equal(matchMentionTextInBody(sampleAgents[2], body), "@superun 开发工程师");
  assert.equal(matchMentionTextInBody(sampleAgents[0], body), undefined);
});

test("parseUserBubbleContent separates structured composer directives from user prose cleanly", () => {
  const composed = composeComposerPrompt({
    text: "请帮我评估 @superun 代码审查 的建议",
    command: { id: "plan", label: "/plan", title: "制定方案" },
    skills: [{ id: "feishu-liaison", name: "飞书联络与代办" }],
    contextRefs: [
      { id: "doc:1", kind: "doc", label: "架构评审纪要", docId: "doc:1", docKind: "doc" },
      { id: "file:README.md", kind: "file", label: "README.md", path: "README.md" },
    ],
  });

  const parsed = parseUserBubbleContent(composed);
  assert.deepEqual(
    parsed.directives.map((d) => [d.kind, d.token ?? null, d.label]),
    [
      ["command", "/plan", "制定方案"],
      ["skill", null, "飞书联络与代办"],
      ["doc", null, "架构评审纪要"],
      ["file", null, "README.md"],
    ],
  );
  assert.equal(parsed.body, "请帮我评估 @superun 代码审查 的建议");

  // Plain messages without structured directives are returned verbatim
  const plain = "联系 @幕僚长 处理 [普通中括号说明]";
  const plainParsed = parseUserBubbleContent(plain);
  assert.deepEqual(plainParsed.directives, []);
  assert.equal(plainParsed.body, plain);
});
