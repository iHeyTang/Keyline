import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { buildProjectBootstrapTaskPrompt } from "../../packages/agent/project-wiki.ts";
import {
  remarkUserMessageMarkdown,
  transformUserMarkdownUrl,
} from "./user-message-markdown.ts";

const PANELS_DIR = import.meta.dirname;

const sampleAgents = [
  { id: "a:chief", name: "幕僚长", slug: "muliaozhang" },
  { id: "a:review", name: "superun 代码审查", slug: "superun-code-review" },
];

const sampleSkills = [
  { id: "feishu-liaison", name: "飞书联络与代办" },
];

const samplePlaybooks = [
  { id: "pb:weekly", title: "生成周报", slashSlug: "weekly" },
];

function renderUserMarkdown(markdown, syntaxContext = {}) {
  return renderToStaticMarkup(
    React.createElement(
      Markdown,
      {
        remarkPlugins: [
          [remarkGfm, { singleTilde: false }],
          [remarkUserMessageMarkdown, syntaxContext],
        ],
        urlTransform: transformUserMarkdownUrl,
        components: {
          a: ({ href, children }) => (
            href
              ? React.createElement("a", { href, className: "pp-user-md-link" }, children)
              : React.createElement("span", null, children)
          ),
          img: ({ alt }) => (
            alt ? React.createElement("span", { className: "pp-user-md-image" }, alt) : null
          ),
        },
      },
      markdown,
    ),
  );
}

test("renders project bootstrap prompt with structured lists, bold headings, inline code, and preserved single tilde", () => {
  const { text } = buildProjectBootstrapTaskPrompt({
    id: "proj:f18a7811-7",
    name: "Superun",
    defaultCwd: "/Users/zhangdehui/Documents/uxarts/CodeRepo",
  });

  const html = renderUserMarkdown(text, { agents: sampleAgents });

  assert.match(html, /请为新空间「Superun」/);
  assert.match(html, /<ol>[\s\S]*<li>[\s\S]*<strong>只读巡检项目边界与核心内容<\/strong>/);
  assert.match(html, /<code>\/Users\/zhangdehui\/Documents\/uxarts\/CodeRepo<\/code>/);
  assert.match(html, /<strong>严禁修改或往原工作目录写入任何文件<\/strong>/);
  assert.match(html, /用户已预先指定默认负责伙伴/);
  assert.match(html, /<code>project_wiki_write<\/code>/);
  assert.match(html, /<ul>[\s\S]*<li>顶部 frontmatter <code>description:/);
  assert.match(html, /1~2 篇精炼的初始 Wiki/);
  assert.doesNotMatch(html, /<del>/);
  assert.doesNotMatch(html, /\*\*只读巡检/);

  const { text: unassignedText } = buildProjectBootstrapTaskPrompt(
    {
      id: "proj:f18a7811-7",
      name: "Superun",
      defaultCwd: "/Users/zhangdehui/Documents/uxarts/CodeRepo",
    },
    { hasExplicitOwner: false },
  );
  const unassignedHtml = renderUserMarkdown(unassignedText, { agents: sampleAgents });
  assert.match(unassignedHtml, /<code>project_upsert<\/code>/);
  assert.match(unassignedHtml, /&lt;选中伙伴ID&gt;/);
});

test("preserves single line breaks in plain multi-line user messages without duplicating hard breaks", () => {
  const html = renderUserMarkdown("第一行需求\n第二行需求\n第三行需求");
  assert.equal(html, "<p>第一行需求<br/>\n第二行需求<br/>\n第三行需求</p>");

  const hardBreakHtml = renderUserMarkdown("第一行  \n第二行");
  assert.equal(hardBreakHtml, "<p>第一行<br/>\n第二行</p>");
});

test("keeps composer syntax pills inside Markdown prose while ignoring code, links, and mid-line slashes", () => {
  const md = [
    "/plan 请 **@幕僚长** 和 @superun 代码审查 一起看 @src/panels/UserMessageText.tsx",
    "/weekly 按 $feishu-liaison 整理，预算 $100，邮箱 alice@example.com",
    "",
    "- 列表里提及 @幕僚长，但不要触发 /plan 指令",
    "- 行内样式紧接 **重点**/plan 也不触发指令",
    "- 行内代码 `@幕僚长 /plan $feishu-liaison` 保持原样",
    "- 链接文本 [联系 @幕僚长](https://example.com/chat) 不嵌套胶囊",
    "",
    "```bash",
    "/plan @幕僚长 $feishu-liaison",
    "```",
  ].join("\n");

  const html = renderUserMarkdown(md, {
    agents: sampleAgents,
    skills: sampleSkills,
    playbooks: samplePlaybooks,
  });

  // Top-level slash commands & playbooks
  assert.match(html, /<span class="pp-user-syntax-pill" data-user-syntax="true" data-kind="command"[^>]*>\/plan<\/span>/);
  assert.match(html, /<span class="pp-user-syntax-pill" data-user-syntax="true" data-kind="command"[^>]*>\/weekly<\/span>/);
  // Partner pill inside <strong>, multi-word partner pill, file pill, skill pill
  assert.match(html, /<strong><span class="pp-user-syntax-pill" data-user-syntax="true" data-kind="partner" data-agent-id="a:chief"[^>]*>@幕僚长<\/span><\/strong>/);
  assert.match(html, /<span class="pp-user-syntax-pill" data-user-syntax="true" data-kind="partner" data-agent-id="a:review"[^>]*>@superun 代码审查<\/span>/);
  assert.match(html, /<span class="pp-user-syntax-pill" data-user-syntax="true" data-kind="file"[^>]*>@src\/panels\/UserMessageText\.tsx<\/span>/);
  assert.match(html, /<span class="pp-user-syntax-pill" data-user-syntax="true" data-kind="skill"[^>]*>\$feishu-liaison<\/span>/);
  // Currency & email untouched
  assert.match(html, /预算 \$100，邮箱 <span>alice@example\.com<\/span>/);
  // No false command pills in list item or mid-line after strong
  assert.match(html, /但不要触发 \/plan 指令<\/li>/);
  assert.match(html, /<strong>重点<\/strong>\/plan 也不触发指令<\/li>/);
  // Inline code and fenced code remain untouched
  assert.match(html, /<code>@幕僚长 \/plan \$feishu-liaison<\/code>/);
  assert.match(html, /<pre><code class="language-bash">\/plan @幕僚长 \$feishu-liaison\n<\/code><\/pre>/);
  // Link text never nests a syntax pill inside <a>
  assert.match(html, /<a href="https:\/\/example\.com\/chat" class="pp-user-md-link">联系 @幕僚长<\/a>/);
});

test("renders angle-bracket placeholders and raw HTML blocks as safely escaped literal text instead of dropping them", () => {
  const md = [
    "请把 <ComponentName> 的泛型 `Array<T>` 改成支持 <agentId> 与 <script>alert(1)</script>",
    "",
    "<div class=\"box\">",
    "  hello",
    "</div>",
  ].join("\n");

  const html = renderUserMarkdown(md);

  assert.match(html, /&lt;ComponentName&gt;/);
  assert.match(html, /<code>Array&lt;T&gt;<\/code>/);
  assert.match(html, /&lt;agentId&gt;/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /<p>&lt;div class=&quot;box&quot;&gt;<br\/>\nhello<br\/>\n&lt;\/div&gt;<\/p>/);
  assert.doesNotMatch(html, /<script>/);
  assert.doesNotMatch(html, /<div class="box">/);
});

test("supports GFM tables, strikethrough, blockquotes, headings, and safe URL filtering", () => {
  const md = [
    "## 评审清单",
    "",
    "> 请重点核对 ~~旧接口~~ 新方案",
    "",
    "| 模块 | 链接 |",
    "| --- | --- |",
    "| 文档 | [打开](https://example.com/doc) |",
    "| 内部 | [任务](keyline://task/task-123) |",
    "| 危险 | [忽略](javascript:alert(1)) |",
    "",
    "![示意图](https://evil.example/pixel.png)",
  ].join("\n");

  const html = renderUserMarkdown(md);

  assert.match(html, /<h2>评审清单<\/h2>/);
  assert.match(html, /<blockquote>[\s\S]*<del>旧接口<\/del>/);
  assert.match(html, /<table>[\s\S]*<th>模块<\/th>[\s\S]*<td><a href="https:\/\/example\.com\/doc" class="pp-user-md-link">打开<\/a><\/td>/);
  assert.match(html, /<td><a href="keyline:\/\/task\/task-123" class="pp-user-md-link">任务<\/a><\/td>/);
  assert.match(html, /<td><span>忽略<\/span><\/td>/);
  assert.doesNotMatch(html, /javascript:/);
  assert.match(html, /<span class="pp-user-md-image">示意图<\/span>/);
  assert.doesNotMatch(html, /<img/);
});

test("UserMessageText keeps Markdown components module-stable and all call sites wire onOpenLink", () => {
  const componentSource = readFileSync(join(PANELS_DIR, "UserMessageText.tsx"), "utf8");
  assert.match(
    componentSource,
    /const\s+USER_MARKDOWN_COMPONENTS\s*:\s*Components\s*=\s*\{[\s\S]*a:\s*UserMarkdownAnchor/,
    "UserMessageText must define module-level USER_MARKDOWN_COMPONENTS so interactive elements never remount",
  );
  assert.match(
    componentSource,
    /components=\{USER_MARKDOWN_COMPONENTS\}/,
    "UserMessageText must pass USER_MARKDOWN_COMPONENTS to <Markdown>",
  );

  const matterSource = readFileSync(join(PANELS_DIR, "MatterXrayView.tsx"), "utf8");
  const matterMatches = [...matterSource.matchAll(/<UserMessageText[\s\S]*?\/>/g)];
  assert.equal(matterMatches.length, 2, "Expected 2 UserMessageText usages in MatterXrayView.tsx");
  for (const match of matterMatches) {
    assert.match(match[0], /onOpenLink=\{onOpenLink\}/, "MatterXrayView UserMessageText must pass onOpenLink");
  }

  const turnRowSource = readFileSync(join(PANELS_DIR, "ChatTurnRow.tsx"), "utf8");
  const turnRowMatches = [...turnRowSource.matchAll(/<UserMessageText[\s\S]*?\/>/g)];
  assert.equal(turnRowMatches.length, 1, "Expected 1 UserMessageText usage in ChatTurnRow.tsx");
  assert.match(
    turnRowMatches[0][0],
    /onOpenLink=\{onOpenLink\}/,
    "ChatTurnRow UserMessageText must pass onOpenLink={onOpenLink}",
  );
  const workspaceSource = readFileSync(join(PANELS_DIR, "AgentWorkspaceWindow.tsx"), "utf8");
  assert.match(
    workspaceSource,
    /<ChatTurnRow[\s\S]*?onOpenLink=\{openExternalLink\}/,
    "AgentWorkspaceWindow ChatTurnRow must wire onOpenLink={openExternalLink}",
  );
});
