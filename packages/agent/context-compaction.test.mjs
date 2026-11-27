import assert from "node:assert/strict";
import test from "node:test";
import { buildContext, tokenLimit } from "./context.ts";

const prompt = { role: "user", content: "对比这两个来源，保留价格单位和日期。", timestamp: 1 };
const tmpl = {
  role: "assistant", api: "openai-completions", provider: "openai", model: "fixture",
  content: [], stopReason: "toolUse", timestamp: 2,
};
const source = "https://example.org/data_(monthly)?currency=USD&unit=oz";
const archive = { id: "archived-output", name: "web_search.txt", mimeType: "text/plain", size: 200_000, createdAt: 3 };

function toolBatch(calls) {
  return [
    { ...tmpl, content: calls.map(({ name, id, args = {} }) => ({ type: "toolCall", name, id, arguments: args })) },
    ...calls.map(({ name, id, output, isError = false }) => ({
      role: "toolResult", toolName: name, toolCallId: id, content: [{ type: "text", text: output }], isError, timestamp: 3,
    })),
  ];
}

function context(messages, overrides) {
  return buildContext({
    messages, limit: 4_096, template: tmpl, history: [], memories: [], episodes: [],
    ambiguousTask: false, matchesMemoryScope: () => true, turnCheckpoints: [], ...overrides,
  });
}

test("a relative time in memory stays anchored to its source message in a later conversation", () => {
  const reportedAt = new Date(2026, 4, 12, 15, 30).getTime();
  const later = new Date(2026, 9, 1, 10, 0).getTime();
  const recent = { scope: "global", key: "workspace", kind: "situation", value: "上周换了工作室",
    version: 1, temporality: "recent", timeExpression: "上周", reportedAt, updatedAt: reportedAt + 50,
    validFrom: reportedAt + 50, validUntil: null, messageId: "source-message" };
  const manual = { ...recent, key: "manual", version: 2, messageId: null, timeExpression: null };
  const result = context([{ ...prompt, content: "工作室是什么时候换的？", timestamp: later }], { memories: [recent, manual] });
  const saved = result.messages.filter((m) => typeof m.content === "string" && m.content.startsWith("Saved memory"));
  const records = saved.map((m) => JSON.parse(m.content.slice(m.content.indexOf("{"))));
  const report = records.find((m) => m.key === recent.key);
  const note = records.find((m) => m.key === manual.key);
  assert.equal(saved[0].timestamp, reportedAt);
  assert.equal(report.reportedAt, new Date(reportedAt).toLocaleString("sv-SE"));
  assert.equal(report.timeExpression, "上周");
  assert.deepEqual(report.calendarReference, { from: "2026-05-04", through: "2026-05-10" });
  assert.equal(report.temporality, "recent");
  assert.equal(report.validUntil, undefined);
  assert.equal(note.reportedAt, undefined);
  assert.equal(note.savedAt, report.reportedAt);
});

test("a large model compacts at 244,800 while retaining its full input budget", () => {
  const budget = tokenLimit({ contextWindow: 1_000_000, maxTokens: 384_000 });
  assert.deepEqual(budget, {
    compactAt: 244_800, input: 995_904, output: 4_096,
  });
  assert.deepEqual(tokenLimit({ contextWindow: 16_384, maxTokens: 2_048 }), {
    compactAt: 12_902, input: 14_336, output: 2_048,
  });
  const prepareSearch = (length) => context([prompt, ...toolBatch([
    { name: "web_search", id: "search", output: "价".repeat(length) },
  ])], { limit: budget.compactAt, hardLimit: budget.input });
  assert.deepEqual(prepareSearch(180_000).compactedToolCalls, []);
  assert.deepEqual(prepareSearch(185_000).compactedToolCalls, ["search"]);
});

test("a large search reply is compacted as a paired result with its source and a readable reference", () => {
  const full = JSON.stringify({ title: "Gold price", snippet: "行情".repeat(100_000), url: source });
  const calls = [
    { name: "web_search", id: "search-1", output: full },
    { name: "web_search", id: "search-2", output: "Small result with exact value 2300 USD." },
  ];
  const messages = [prompt, ...toolBatch(calls)];
  const archived = [];
  const result = context(messages, { archiveToolResult: (msg) => { archived.push(msg); return archive; } });
  assert.ok(result.charged <= 4_096);
  assert.equal(result.messages[0], prompt);
  assert.equal(result.messages[1], messages[1]);
  const [large, small] = result.messages.slice(2);
  assert.equal(large.toolCallId, "search-1");
  const preview = JSON.parse(large.content[0].text);
  assert.equal(preview.partial, true);
  assert.ok(preview.excerpt.includes("Gold price"));
  assert.deepEqual(preview.sources, [source]);
  assert.equal(preview.fullOutputRef, archive.id);
  assert.ok(result.refs.has(archive.id));
  assert.deepEqual(small.content, messages[3].content);
  assert.deepEqual(result.compactedToolCalls, ["search-1"]);
  assert.equal(archived.length, 1);
  assert.equal(archived[0].content[0].text, full);
  assert.equal(messages[2].content[0].text, full);
});

test("a large signed tool-call message folds together with its results and preserves the execution outcome", () => {
  const messages = [prompt, ...toolBatch([
    { name: "work", id: "call", args: { request: "x".repeat(200_000) }, output: "Error with source " + source, isError: true },
  ])];
  const result = context(messages);
  assert.equal(result.messages[0], prompt);
  assert.ok(result.charged <= 4_096);
  assert.ok(result.messages.every((message) => message.role === "user"));
  assert.match(result.messages[1].content, /"status":"failed"/);
  assert.match(result.messages[1].content, /Error with source/);
  assert.deepEqual(result.compactedToolCalls, ["call"]);
});

test("a retry's smaller target never discards an intact current input that still fits the actual window", () => {
  const long = { ...prompt, content: "original input ".repeat(400) };
  const messages = [long, ...toolBatch([{ name: "task", id: "call", output: "Completed" }])];
  const result = context(messages, { limit: 1_200, hardLimit: 16_384 });
  assert.equal(result.messages[0], long);
  assert.ok(result.charged > 1_200 && result.charged <= 16_384);
  assert.deepEqual(result.messages.map(({ role }) => role), ["user", "assistant", "toolResult"]);
  assert.deepEqual(result.messages.at(-1).content, messages.at(-1).content);
  assert.throws(() => context([long], { limit: 1_200, hardLimit: 1_200 }), /超过模型预算/);
});

test("sufficient budget preserves the whole tool result and creates no archive", () => {
  const messages = [prompt, ...toolBatch([{ name: "search", id: "call", output: "A short result" }])];
  const result = context(messages, { archiveToolResult: () => assert.fail("unexpected archive") });
  assert.deepEqual(result.messages.at(-1).content, messages.at(-1).content);
  assert.deepEqual(result.compactedToolCalls, []);
});

test("later tool iterations can still read the previous compacted batch via its checkpoint", () => {
  const full = JSON.stringify({ date: "January", prices: "sample ".repeat(40_000), latest: "December 1234 USD" });
  const first = toolBatch([{ name: "web_search", id: "query", output: full }]);
  const previous = {
    range: { start: "start", end: "query" }, constraints: [], exactValues: [],
    completed: ["Looked up prices"], unresolved: [], refs: [],
  };
  const options = { turnCheckpoints: [previous], archiveToolResult: () => archive };
  const once = context([prompt, ...first], options);
  const excerpt = JSON.parse(once.messages.at(-1).content[0].text);
  assert.ok(excerpt.excerpt.includes("January"));
  assert.ok(excerpt.excerpt.includes("December 1234 USD"));
  const next = context([prompt, ...first, ...toolBatch([{ name: "web_read", id: "page", output: "Small source details." }])], options);
  const checkpoint = next.messages.find((message) => typeof message.content === "string" && message.content.includes("Background checkpoint"));
  assert.ok(checkpoint.content.includes(archive.id));
  assert.ok(next.refs.has(archive.id));
  assert.equal(next.messages.at(-1).toolCallId, "page");
});

test("ample budget keeps six selected topic turns in full including original wording and sources", () => {
  const history = Array.from({ length: 6 }, (_, i) => ({
    id: `run-${i}`, status: "completed", userText: `Task question ${i}`,
    assistantText: `Result ${i} https://example.org/${i}`, updatedAt: i, createdAt: i, refs: [], checkpoint: null,
  }));
  const result = context([prompt], { history, limit: 12_000 });
  assert.deepEqual(result.fullHistory.map(({ id }) => id).sort(), history.map(({ id }) => id));
  assert.deepEqual(result.messages.slice(0, -1).map(({ content }) => Array.isArray(content) ? content[0].text : content),
    history.flatMap(({ userText, assistantText }) => [userText, assistantText]));
});

test("topic evidence retains every lookup status and complete source links under pressure", () => {
  const records = [
    { label: "A", lookup: "found", record: { id: "a", status: "completed", link: "keyline://task/a",
      source: { text: "x".repeat(100_000), link: "keyline://message/source-a" },
      result: { text: "y".repeat(100_000), link: "keyline://message/result-a" } } },
    { label: "B", lookup: "not_found" }, { label: "C", lookup: "unavailable" },
  ];
  const result = context([prompt], { comparisonEvidence: records });
  assert.equal(result.messages.at(-1), prompt);
  const evidence = JSON.parse(result.messages[0].content.split("\n")[1]);
  assert.equal(evidence.partial, true);
  assert.deepEqual(evidence.items.map(({ label, lookup }) => [label, lookup]), [["A", "found"], ["B", "not_found"], ["C", "unavailable"]]);
  assert.equal(evidence.items[0].record.status, "completed");
  assert.equal(evidence.items[0].record.result.link, "keyline://message/result-a");
  assert.equal(evidence.items[1].record, undefined);
  assert.ok(result.charged <= 4_096);
});

test("a retry's summary is available ahead of optional history and cannot displace the user's input", () => {
  const history = [{ id: "old", userText: "A".repeat(60_000), assistantText: "old answer", createdAt: 0, updatedAt: 1, refs: [], checkpoint: null }];
  const summary = "Latest verified price 2300 USD, source https://example.org/series";
  const result = context([prompt], { history, contextSummary: summary });
  assert.ok(result.messages[0].content.includes(summary));
  assert.equal(result.messages.at(-1), prompt);
  assert.deepEqual(result.fullHistory, []);
  assert.deepEqual(context([prompt], { history, contextSummary: "x".repeat(60_000) }).messages, [prompt]);
});

test("stored summaries are scoped to every original run and never replace the owner's final answer", async (t) => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { AgentStore } = await import("./store.ts");
  const directory = mkdtempSync(join(tmpdir(), "keyline-summary-"));
  const store = new AgentStore(directory);
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  const done = (id) => { store.finish(id, "completed"); return id; };
  const source = store.begin({ requestId: "source" }, "Original, eligible topic root");
  const original = store.archiveSearchResult(source.id, "search-1", "first source text");
  assert.equal(store.archiveSearchResult(source.id, "search-1", "second version").id, original.id);
  assert.deepEqual(store.runArtifacts(source.id), []);
  assert.equal(store.readArtifact(original.id, 6, 6).buffer.toString(), "source");
  assert.deepEqual(store.summarySearchRefs([source.id], original.id), [original.id]);
  assert.deepEqual(store.summarySearchRefs([], original.id), []);
  done(source.id);
  const owner = store.begin({ requestId: "owner" }, "Summarize earlier work");
  store.saveContextSummary(owner.id, { text: "A verified result", sourceRuns: [source.id], coveredRuns: [source.id, owner.id] });
  assert.equal(store.restoreContextSummary([source.id, owner.id]), undefined, "running owners do not supply prior work");
  done(owner.id);
  const next = store.begin({ requestId: "next" }, "Continue");
  const eligible = store.history(next.id, 48).map(({ id }) => id);
  const restored = store.restoreContextSummary(eligible);
  assert.equal(restored.text, "A verified result");
  assert.deepEqual(restored.coveredRuns, [source.id]);
  assert.deepEqual(new Set(restored.sourceRuns), new Set([owner.id, source.id]));
  assert.equal(store.restoreContextSummary([owner.id]), undefined, "omitted dependencies cannot cross task lanes");
  done(next.id);
  const topic = store.begin({ requestId: "topic", topicAnchorId: source.userId }, "Topic follow-up");
  assert.equal(store.restoreContextSummary(store.history(topic.id, 48).map(({ id }) => id)), undefined);
  done(topic.id);
  store.restart();
  const fresh = store.begin({ requestId: "fresh" }, "Starting over");
  assert.equal(store.restoreContextSummary(store.history(fresh.id, 48).map(({ id }) => id)), undefined);
  store.excludeFromHistory(source.id);
  assert.equal(store.restoreContextSummary(eligible), undefined, "stale eligibility cannot revive invalidated records");
  store.saveContextSummary(fresh.id, { text: "stale", coveredRuns: [], sourceRuns: [source.id] });
  done(fresh.id);
  assert.equal(store.restoreContextSummary([...eligible, fresh.id]), undefined);
});

test("rollup selects older scoped text first, omits internal reads, and archives only visible web outputs", async () => {
  const { rollupRecords } = await import("./context-rollup.ts");
  const secret = "MUST NOT APPEAR";
  const entry = { id: "older", userId: "q", assistantId: "a", userText: "Older question", assistantText: "Older answer",
    refs: [], memoryScopes: [], status: "completed" };
  const allowed = toolBatch([{ name: "web_search", id: "query", args: { privateArgument: secret }, output: "A public source" }]);
  allowed[0].content.unshift({ type: "thinking", thinking: secret, thinkingSignature: secret });
  allowed[1].details = { internal: secret };
  const input = {
    limit: 2_400, matchesMemoryScope: () => false,
    history: [entry, { ...entry, id: "unavailable", memoryScopes: ["project:private"], userText: secret }],
    messages: [prompt, ...toolBatch([{ name: "keyline_list_memory", id: "private", output: secret }]), ...allowed,
      ...toolBatch([
        { name: "tool_catalog", id: "skill", args: { scope: "skills", skillId: "example" }, output: secret },
        { name: "tool_catalog", id: "extension", args: { scope: "extension" }, output: "An available extension." },
      ])],
    archiveToolResult: (result) => { assert.equal(result.toolCallId, "query"); return archive; },
  };
  const previous = { text: "Older summary", sourceRuns: [], coveredRuns: [] };
  const sources = rollupRecords(input, previous);
  assert.deepEqual(sources.map(({ source }) => source), ["previous-summary", "run:older", "tool:query", "tool:extension"]);
  assert.equal(sources[1].status, "completed");
  assert.equal(sources[2].status, "completed");
  assert.ok(sources[1].text.includes("keyline://message/q"));
  assert.ok(sources[2].text.includes(archive.id));
  assert.ok(!JSON.stringify(sources).includes(secret));
  const enough = rollupRecords({ ...input, history: [{ ...entry, assistantText: "x".repeat(3_000) }] }, previous);
  assert.deepEqual(enough.map(({ source }) => source), ["previous-summary", "run:older"]);
});

test("applyRollup removes only covered complete older batches and holds the latest pair and all system updates", async () => {
  const { applyRollup } = await import("./context-rollup.ts");
  const one = toolBatch([{ name: "web", id: "a", output: "First event" }]);
  const two = toolBatch([{ name: "web", id: "b", output: "Second" }, { name: "web", id: "c", output: "Third" }]);
  const last = toolBatch([{ name: "web", id: "last", output: "Latest" }]);
  const head = { role: "system", content: "Keep current tools", timestamp: 1 };
  const records = { messages: [prompt, one[0], head, one[1], ...two, ...last],
    history: [{ id: "runA" }, { id: "runB" }], turnCheckpoints: ["first", "second", "last"] };
  const result = applyRollup(records, { text: "Verified summary", coveredRuns: ["runA"], sourceRuns: ["runA"], coveredTools: ["a", "b", "last"] });
  assert.deepEqual(result.messages, [prompt, head, ...two, ...last]);
  assert.deepEqual(result.turnCheckpoints, ["second", "last"]);
  assert.deepEqual(result.history, [{ id: "runB" }]);
  assert.equal(result.contextSummary, "Verified summary");
});

test("matches an older memory under budget among unrelated recent changes and preserves standing rules", () => {
  const base = { scope: "global", source: "agent", messageId: "source", validFrom: null, validUntil: null, timeExpression: null };
  const noise = Array.from({ length: 35 }, (_, index) => ({ ...base, id: "f" + index, version: 100 + index,
    key: "furniture_" + index, kind: "situation", temporality: "recent", value: "客厅更换了家具" + index, reportedAt: 100 + index }));
  const statement = { ...base, id: "pottery", version: 2, key: "studio", value: "我开始学陶艺", kind: "situation", temporality: "recent", reportedAt: 2 };
  const standing = { ...base, id: "style", version: 1, key: "style", value: "先给结论", kind: "preference", temporality: "ongoing", reportedAt: 1 };
  const outsideScope = { ...statement, id: "secret", scope: "project:unrelated" };
  const overrides = { memories: [...noise, outsideScope, statement, standing], matchesMemoryScope: (scope) => scope === "global" };
  const result = context([{ ...prompt, content: "推荐一个陶艺练习" }], overrides);
  assert.deepEqual(result.usedMemories.map(({ id }) => id), ["pottery", "style"]);
  assert.deepEqual(context([{ ...prompt, content: "五加七是多少" }], overrides).usedMemories.map(({ id }) => id), ["style"]);
});

test("a chosen name is retrieved for identity or direct mention, while a standing sign-off still applies to ordinary replies", () => {
  const memory = { scope: "global", source: "user", id: "name", kind: "preference",
    version: 1, reportedAt: 100, temporality: "unspecified", value: "Juniper" };
  const used = (row, request) => context([{ ...prompt, content: request }], { memories: [row] }).usedMemories.length;
  for (const key of ["assistant_nickname", "assistant nickname", "助手的名字"]) {
    const row = { ...memory, key };
    for (const request of ["以后金额都用本地货币。", "给这个文件改名", "给猫起名", "想一个项目的昵称", "rename the document"]) {
      assert.equal(used(row, request), 0, key + " / " + request);
    }
    for (const request of ["你现在叫什么名字？", "我给你取的昵称是什么？", "以后把称呼改成 Cedar。", "Juniper，请帮我看看", "What should I call you?", "昵称"]) {
      assert.equal(used(row, request), 1, key + " / " + request);
    }
    assert.equal(used({ ...row, quote: "每次回复都要署名 Juniper。" }, "帮我整理购物清单"), 1);
  }
});
