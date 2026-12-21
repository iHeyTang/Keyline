import assert from "node:assert/strict";
import test from "node:test";
import { recommendCapabilities } from "./capability-recommendations.ts";
import { setLocaleForTest, resetLocaleForTest } from "./i18n.ts";

const materials = ["甲报价.xlsx", "乙报价.xlsx", "丙报价.pdf"].map((name, id) => ({ name, id: String(id) }));
const materialInput = { extensions: ["xlsx", "pdf"], maxFiles: 4, acceptsText: true, extractTables: true };
const tool = (title, keywords, options = {}) => ({
  title, keywords, description: "", slug: title, id: "tool:" + title,
  enabled: true, hasCustomView: true, materialInput, ...options,
});
const quote = tool("采购比价", ["报价", "供应商"]);
const stock = tool("经营分析", ["库存", "销售额"]);
const translate = tool("表格翻译", ["translate"]);
const agent = { id: "agent:sales", name: "经营分析伙伴", description: "分析库存和销售额变化", extensionIds: [stock.id] };
const listing = {
  kind: "bundle", id: "market:price", slug: "price", official: true, visibility: "public",
  moderationStatus: "approved", title: "采购比价套装", summary: "比较供应商报价", tags: ["报价"],
  counts: { tools: 1, partners: 1 },
};
const query = "这三家供应商哪家最划算";
const rank = (question, options = {}) => recommendCapabilities({ question, tools: [quote, stock], materials, ...options });
const best = (...args) => rank(...args)[0]?.id;

test("same selection follows the actual question, including long prompts and existing tools without new declarations", () => {
  const tools = [quote, stock, translate];
  assert.equal(best("请先统一商品、数量和税费，再算一下每家的整批运费，加上单价和服务费，最后看看" + query), quote.id);
  assert.equal(best("查一下库存不足的商品", { tools }), stock.id);
  assert.equal(best("把库存表里的商品名称翻译成英文", { tools }), translate.id);
  assert.equal(best("帮我比较这三家里哪家性价比最高"), quote.id);
  assert.equal(best("不要翻译，只核对库存", { tools }), stock.id);
  assert.equal(best("帮我分析为什么销售额下降", { agents: [agent] }), agent.id);
  assert.equal(best("用经营分析工具帮我看销售额下降的原因", { agents: [agent] }), stock.id);
  assert.equal(best("核对库存", { agents: [agent] }), stock.id);
});

test("unrelated, declined, explicit and ambiguous requests stay quiet", () => {
  for (const q of ["@张三 核对库存", "/check 核对库存", "不要比价", "把报价单翻译成英文",
    "合并库存表", "报价单转成 PDF", "给供应商写封邮件", "什么是库存", "下午开会", "帮我看看有哪些重复数据"]) {
    assert.deepEqual(rank(q, { catalog: [listing] }), [], q);
  }
  const broad = tool("广泛处理", ["文件", "xlsx", "PDF", "数据", "分析"]);
  assert.deepEqual(rank("分析文件中的数据", { tools: [broad] }), []);
  assert.deepEqual(rank("", { tools: [], catalog: [listing] }), []);
  assert.equal(best(""), quote.id);
});

test("use the requested action, not an incidental filename or an action the user rejected", () => {
  for (const text of ["先别比价，只看排版", "报价单这次不比价了", "这份报价先别处理", "报价是啥意思",
    "我想了解下比价是怎么做的", "报价单里有错别字吗", "不要推荐工具，直接比较报价",
    "别再给我推荐了，帮我比较报价", "不要用工具，帮我比价", "请关闭自动推荐，采购比价",
    "Don't suggest tools, compare prices", "Compare prices without tools"]) {
    assert.deepEqual(rank(text, { catalog: [listing], agents: [agent] }), [], text);
  }
  assert.equal(best("比较下三家的到手价"), quote.id);
  assert.equal(best("算上运费哪家更合算"), quote.id);
  assert.equal(best("别用上次的报价，重新比价"), quote.id);
  assert.equal(best("这次不比价，先核对库存"), stock.id);
  assert.equal(best("不是要看库存，而是要比价"), quote.id);
  assert.equal(best("分别查库存和补货量"), stock.id);
});

test("only offer a compatible material set, never grant or read the file behind a reference", () => {
  const forbidden = { id: "file", name: "一.xlsx", path: "/private/" + query,
    file: { size: 32, arrayBuffer() { throw Error("No reads during ranking"); } } };
  assert.equal(best("", { materials: [forbidden] }), undefined);
  assert.equal(best(query, { materials: [forbidden] }), quote.id);
  for (const selection of [
    [...materials, { id: "doc", name: "合同.docx" }], [...materials, ...materials],
    [{ id: "huge", name: "大文件.xlsx", size: 13 * 1024 * 1024 }],
    [{ id: "url", name: "网页链接", selectedText: "https://example.com/quotes" }],
  ]) {
    assert.deepEqual(rank(query, { materials: selection }), []);
  }
  assert.equal(best(query, { materials: [{ id: "table", name: "选区", selectedText: "供应商,单价\n甲,3" }] }), quote.id);
  for (const input of [{ minFiles: 4 }, { maxFiles: 2 }, { extensions: ["xlsx"] }]) {
    assert.deepEqual(rank(query, { tools: [{ ...quote, materialInput: { ...materialInput, ...input } }] }), []);
  }
  for (const options of [{ enabled: false }, { hasCustomView: false }, { uiKind: "schema" }, { materialInput: undefined }]) {
    assert.deepEqual(rank(query, { tools: [{ ...quote, ...options }] }), []);
  }
});

test("independent extensions can describe new, unrelated jobs, narrow the audience or veto a match", () => {
  const report = tool("图表工作室", ["科学绘图"], {
    recommendation: { intents: ["绘制误差棒", "error bars"], exclude: ["三维图", "3d"] },
    contextRules: { enabled: true, resources: ["file"], extensions: [".xlsx"], apps: ["浏览器"], urlPatterns: ["intra.example"] },
  });
  const scoped = { tools: [report], appId: "com.apple.safari", url: "https://intra.example/lab" };
  assert.equal(best("帮我绘制误差棒", scoped), report.id);
  assert.equal(best("add error bars", scoped), report.id);
  assert.equal(best("为三维图绘制误差棒", scoped), undefined);
  assert.equal(best("绘制误差棒", { ...scoped, appId: "finder" }), undefined);
  assert.equal(best("绘制误差棒", { ...scoped, url: "" }), undefined);
  assert.equal(best("绘制误差棒", { ...scoped, materials: [materials[2]] }), undefined);
  const personal = { id: "transcriber", name: "阿青", roleTitle: "录音转写伙伴", description: "" };
  assert.equal(best("录音转写后整理访谈", { tools: [], agents: [personal] }), personal.id);
  const safe = tool("图库", ["stock", ".*"]);
  assert.equal(best("Stockholm", { tools: [safe] }), undefined);
});

test("current task and project can break ties without recommending the active or archived partner", () => {
  const other = { ...agent, name: "甲伙伴", id: "agent:other" };
  const agents = [other, agent, { ...agent, archived: true, id: "disabled" }];
  assert.equal(best("解释库存", { agents, projectAgentId: other.id }), other.id);
  assert.equal(best("解释库存", { agents, currentAgentId: other.id }), agent.id);
  assert.equal(best("解释库存", { agents: [{ ...agent, archived: true }] }), stock.id);
  const alternative = { ...stock, title: "库存工具", id: "custom" };
  assert.equal(best("找出库存不足的商品", { tools: [stock, alternative], currentToolId: alternative.id }), alternative.id);
  assert.equal(best("找出库存不足的商品", { tools: [stock, alternative], projectAgentId: agent.id, agents }), stock.id);
});

test("approved official discovery is a fallback, and known file constraints are enforced before install", () => {
  const first = item => rank(query, { tools: [], catalog: [item] })[0];
  const cloud = first(listing);
  assert.equal(cloud.kind, "install");
  assert.match(cloud.reason, /格式/);
  assert.equal(best(query, { catalog: [listing] }), quote.id);
  const local = { ...listing, localKitId: "kit", visibility: undefined, moderationStatus: undefined, materialInput };
  assert.equal(first(local).kind, "install");
  assert.equal(first({ ...local, materialInput: { ...materialInput, maxFiles: 1 } }), undefined);
  assert.equal(first({ ...listing, kind: "partner" }).kind, "install");
  for (const partial of [
    { official: false }, { visibility: "space" }, { spaceId: "x" }, { kind: "plugin" },
    { moderationStatus: "pending" }, { counts: { tools: 0, partners: 0 } },
  ]) assert.equal(first({ ...listing, ...partial }), undefined);
  assert.equal(best(query, { tools: [{ ...quote, enabled: false }], catalog: [{ ...listing, title: quote.title }] }), undefined);
});

test("English intent, reasons and Latin word boundaries are local and deterministic", () => {
  setLocaleForTest("en-US");
  try {
    assert.equal(best("Which supplier is cheapest?"), quote.id);
    assert.match(rank("Compare quotes")[0].reason, /Compare quotes/);
    assert.equal(best("How many items are out of stock?"), stock.id);
    assert.equal(best("Why are sales falling?", { agents: [agent] }), agent.id);
    assert.equal(best("Help me translate the quotes"), undefined);
  } finally {
    resetLocaleForTest();
  }
});
