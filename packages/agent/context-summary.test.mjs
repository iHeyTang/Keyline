import assert from "node:assert/strict";
import test from "node:test";
import { summarizeContext } from "./context-summary.ts";
import { estimateContextTokens } from "./context.ts";

function summaryModel(contextWindow = 16_384, respond) {
  const calls = [];
  const model = { id: "selected-agent-model", contextWindow, maxTokens: 4_096 };
  const transport = () => assert.fail("unused fixture transport");
  const api = { model, transport, apiKey: "fixture-secret-key", models: {
    async completeSimple(selected, context, options) {
      assert.equal(selected, model);
      assert.equal(options.apiKey, api.apiKey);
      assert.equal(options.fetch, transport);
      assert.equal(context.tools, undefined);
      assert.equal(options.onPayload, undefined);
      const input = context.messages[0].content;
      const batch = JSON.parse(input);
      calls.push(batch);
      assert.ok(estimateContextTokens(context.systemPrompt) + estimateContextTokens(input) + options.maxTokens < contextWindow);
      assert.ok(options.maxTokens <= 1_536);
      const notes = await (respond ? respond(batch, calls.length) : batch.map(({ part, text }) => ({
        part, summary: "Selected source text", evidence: text.slice(0, 24),
      })));
      return notes?.stopReason ? notes : { stopReason: "stop", content: [{ type: "text", text: JSON.stringify({ notes }) }] };
    },
  } };
  return { run: (records, signal = new AbortController().signal) => summarizeContext({ api, records, signal }), calls };
}

test("summarizes with the selected connection and retains exact source attribution and failure status", async () => {
  const url = "https://example.org/data_(gold)?unit=USD&per=oz";
  const records = [{ source: "tool:read", status: "failed", fullOutputRef: "original-archive-id",
    text: JSON.stringify({ url, error: "Missing January price." }) }];
  const { run, calls } = summaryModel();
  const { complete, coveredSources, text } = await run(records);
  assert.equal(calls.length, 1);
  assert.equal(complete, true);
  assert.deepEqual(coveredSources, ["tool:read"]);
  const [note] = JSON.parse(text).notes;
  assert.equal(note.source, records[0].source);
  assert.equal(note.status, "failed");
  assert.equal(note.fullOutputRef, "original-archive-id");
  assert.deepEqual(note.recordUrls, [url]);
  assert.ok(records[0].text.includes(note.evidence));
});

test("splits on whole records and Unicode boundaries within the hard window, covers all split parts", async () => {
  const records = [
    { source: "a", text: "Alfa ".repeat(125), status: "completed" },
    { source: "b", text: "🙂来源 ".repeat(750), status: "completed", fullOutputRef: "archive-across-page-boundaries" },
  ];
  const { run, calls } = summaryModel(4_096);
  const result = await run(records);
  assert.ok(calls.length > 1 && calls.length <= 4);
  assert.equal(result.complete, true);
  assert.deepEqual(result.coveredSources, ["a", "b"]);
  for (const note of JSON.parse(result.text).notes.filter((item) => item.source === "b")) {
    assert.equal(note.fullOutputRef, "archive-across-page-boundaries");
  }
  for (const { source, text } of records) {
    const joined = calls.flat().filter((part) => part.source === source).map((part) => part.text).join("");
    assert.equal(joined, text);
  }
});

test("a capped or failed later batch does not claim coverage of the unfinished source", async () => {
  const records = [{ source: "a", text: "initial" }, { source: "b", text: "记录内容 ".repeat(6_000) }];
  for (const fail of [false, true]) {
    const { run, calls } = summaryModel(4_096, (batch, call) => {
      if (fail && call === 3) throw Error("upstream unavailable");
      return batch.map(({ part, text }) => ({ part, summary: "prior evidence", evidence: text.slice(0, 16) }));
    });
    const result = await run(records);
    assert.ok(calls.length <= 4);
    assert.deepEqual(result.coveredSources, ["a"]);
    assert.equal(result.complete, false);
    assert.match(JSON.parse(result.text).coverage, /partial/);
  }
});

test("omits credentials and serialized images, rejects fabricated evidence, citations and source IDs", async () => {
  const records = [
    { source: "a", text: "January amount unknown" },
    { source: "b", text: '{"apiKey":"abc12345"}' },
    { source: "c", text: "data:image/png;base64,abcdef" },
    { source: "d", text: "This contains fixture-secret-key" },
  ];
  const { calls, run } = summaryModel(16_384, () => [
    { part: 99, summary: "wrong source", evidence: "January" },
    { part: 0, summary: "fabricated amount", evidence: "120" },
    { part: 0, summary: "See https://fabricated.invalid/price", evidence: "January" },
  ]);
  const result = await run(records);
  assert.deepEqual(calls.flat().map(({ source }) => source), ["a"]);
  assert.deepEqual(result, { text: "", complete: false, coveredSources: [] });
});

test("aborting a pending independent summary promptly propagates cancellation", async () => {
  const controller = new AbortController();
  const { run } = summaryModel(16_384, () => {
    setImmediate(() => controller.abort(new Error("user cancelled")));
    return new Promise(() => {});
  });
  await assert.rejects(run([{ source: "a", text: "still pending" }], controller.signal), /user cancelled/);
});

test("uses a large model window in one independent call when the full record fits", async () => {
  const text = "January observations were incomplete. ".repeat(9_000);
  const { run, calls } = summaryModel(150_000);
  assert.ok(Buffer.byteLength(text) > 256 * 1024);
  const result = await run([{ source: "original", text }]);
  assert.ok(result.complete);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0].text, text);
});

test("a provider's real context refusal safely subdivides and still covers the original record", async () => {
  const { run, calls } = summaryModel(16_384, (batch, n) => n === 1
    ? { stopReason: "error", errorMessage: "context_length_exceeded", content: [] }
    : batch.map(({ part, text }) => ({ part, summary: "Verified excerpt", evidence: text.slice(0, 16) })));
  const text = "January 0101, December 1201. ".repeat(45);
  const result = await run([{ source: "source", text, status: "completed" }]);
  assert.equal(calls.length, 3);
  assert.equal(calls.slice(1).flat().map((part) => part.text).join(""), text);
  assert.deepEqual(result.coveredSources, ["source"]);
  assert.equal(result.complete, true);
});

test("repeated rolling compaction keeps the original tool-to-archive mapping even when model notes omit it", async () => {
  const { run } = summaryModel();
  const original = { source: "tool:web-search", status: "completed", fullOutputRef: "saved-original-009" };
  let result = await run([{ ...original, text: "January measurement: 124 GBP." }]);
  for (let i = 0; i < 2; i++) {
    result = await run([{ source: "previous-summary", text: result.text }, { source: "run:" + i, text: "Additional work." }]);
    assert.equal(result.complete, true);
    assert.deepEqual(JSON.parse(result.text).references, [original]);
  }
});
