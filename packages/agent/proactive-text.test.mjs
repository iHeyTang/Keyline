import assert from "node:assert/strict";
import test from "node:test";
import {
  extractReadableSummary, renderInlineBlocksForExternalText, stripAgentDirectives, stripProactiveHints,
} from "./text-sanitize.ts";

const open = "```keyline-card";
const payload = JSON.stringify({type:"proactive",kind:"tool",title:"内部提示",brief:"计算毛利"});
const hint = [open,payload,"```"].join("\n");
const result = "毛利为 32 元。";

test("Private hints stay out of the transcript, clipboard, summaries and external preview", () => {
  const text = result + "\n\n" + hint;
  assert.equal(stripAgentDirectives(text), result);
  assert.equal(stripProactiveHints(text), result);
  assert.equal(renderInlineBlocksForExternalText(text), result);
  assert.equal(extractReadableSummary(text), result);
  assert.equal(stripAgentDirectives(hint), "");
  assert.equal(stripProactiveHints([result,hint,"补充说明"].join("\n")), result + "\n补充说明");
  assert.equal(stripProactiveHints([result,"~~~ keyline-card",'{"title":"提示", "type":"proactive"}',"~~~"].join("\r\n")), result);
});

test("Private hints never flash a pending card or JSON during streaming or after interruption", () => {
  for (let i = open.length; i <= hint.length; ++i) {
    assert.equal(stripAgentDirectives(result + "\n" + hint.slice(0,i), true), result);
  }
  assert.equal(stripProactiveHints(result + "\n" + hint.slice(0,-12)), result);
});

test("Normal action cards, code examples and copied data are not changed", () => {
  const card = [open,'{"type":"playbook","prompt":"复用","meta":{"type":"proactive"}}',"```"].join("\n");
  const samples = [
    card, ["````md", hint, "````"].join("\n"), ["~~~", hint, "~~~"].join("\n"),
    ["```json", payload, "```"].join("\n"), [open,'{"type":"task"'].join("\n"),
    "说明文字 " + hint, "    " + hint, payload,
  ];
  for (const sample of samples) {
    assert.equal(stripProactiveHints(sample), sample);
    assert.equal(stripAgentDirectives(sample, true), sample);
  }
  assert.equal(stripProactiveHints(card + "\n" + hint), card);
});

test("Search indexes and excerpts show the answer without metadata, including after rebuilding", async t => {
  const { AgentStore } = await import("./store.ts");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "keyline-proactive-text-"));
  const store = new AgentStore(dir);
  t.after(() => { store.close(); rmSync(dir, { recursive:true, force:true }); });
  const orgId = store.workspace.upsertOrganization({ name:"测试空间", activate:true }).id;
  const agent = store.workspace.upsertAgent({ orgId, name:"试算伙伴" });
  const channel = store.workspace.ensureAgentDirectChannel(agent, Date.now());
  const run = store.begin({ requestId:"test-search", agentId:agent.id, channelId:channel.id, attachments:[] }, "输入样例\n" + hint);
  store.saveAssistant(run.id, run.assistantId, result + "\n" + hint);
  store.finish(run.id, "completed");
  const check = () => {
    const match = store.workspaceFulltextSearch("毛利", orgId).messages.find(m=>m.role === "assistant");
    assert.equal(match?.snippet, result);
    const privateWord = store.workspaceFulltextSearch("proactive", orgId).messages;
    assert.deepEqual(privateWord.map(m=>m.role), ["user"]);
  };
  check();
  store.db.exec("DELETE FROM workspace_fts");
  check();
});
