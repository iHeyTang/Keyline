import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { AgentStore } from "./store.ts";
import { verifiedHistoryAnswer } from "./history-answer.ts";

test("a fabricated history citation falls back to the retrieved source messages", () => {
  const sourceId = randomUUID();
  const otherId = randomUUID();
  const turn = { userMessageId: sourceId, request: "给我最近一年的黄金价格走势图", refs: [] };
  const verified = `你问过[黄金价格](keyline://message/${sourceId})。`;
  assert.equal(verifiedHistoryAnswer(verified, [{ turns: [turn] }], true), verified);
  const invented = `你问过[午饭](keyline://message/${otherId})。`;
  const result = verifiedHistoryAnswer(invented, [{ turns: [turn, turn], continuation: "rechecked", totalMatches: 25 }], true);
  assert.match(result, /25 轮.*最后一页/);
  assert.ok(!result.includes("午饭") && !result.includes(otherId));
  assert.ok(result.includes(turn.request));
  assert.equal(result.split(sourceId).length, 2);
  assert.ok(!verifiedHistoryAnswer(invented, [], false).includes(otherId));
});

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "keyline-history-page-"));
  const store = new AgentStore(dir);
  const db = new DatabaseSync(join(dir, "agent.sqlite"));
  t.after(() => { db.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  function begin(text, extras = {}) { return store.begin({ requestId: randomUUID(), ...extras }, text); }
  function finish(turn, reply) {
    if (reply !== undefined) store.saveAssistant(turn.id, turn.assistantId, reply);
    store.finish(turn.id, "completed");
    return turn;
  }
  return { db, store, begin, finish };
}

test("explicit history browse covers the main timeline across restarts and task handoffs, with stable pagination", (t) => {
  const { store, begin, finish, db } = fixture(t);
  const old = finish(begin("老的原始问题"), "旧答复");
  const tracked = begin("给我最近一年的黄金价格走势图");
  store.trackForegroundTask(tracked.id, "金价图");
  finish(tracked, "已给出图表");
  const topic = finish(begin("话题内部问题", { topicAnchorId: old.userId }), "仅话题可见");
  const moved = begin("需要转后台的问题");
  store.moveRunToBackground(moved.id);
  finish(moved, "仅任务详情可见");
  store.restart();
  const newer = Array.from({ length: 28 }, (_, i) => finish(begin("当前段问题" + i), "答复" + i));
  db.exec("UPDATE messages SET created_at=100");
  const recall = begin("告诉我之前都问过哪些");
  const get = (options) => store.searchHistoryPage(recall.id, options);
  const { turns: archived, totalMatches } = get({ scope: "archive", order: "oldest" });
  assert.equal(totalMatches, 3);
  assert.deepEqual(archived.map(x => x.runId), [old.id, tracked.id, moved.id]);
  assert.equal(archived[2].replyMessageId, undefined);
  assert.equal(get({ role: "assistant", query: "仅任务详情" }).turns.length, 0);
  assert.deepEqual(get({ query: "黄金" }).turns.map(x => x.userMessageId), [tracked.userId]);
  assert.deepEqual(get({ query: "话题内部" }).turns, []);
  const withinTopic = begin("翻看话题", { taskId: topic.topicId });
  assert.deepEqual(store.searchHistoryPage(withinTopic.id, { order: "oldest" }).turns.map(x => x.runId), [old.id, topic.id]);
  finish(withinTopic);
  const found = [];
  let result = get({ role: "user", scope: "current", order: "oldest", limit: 4 });
  const initialCursor = result.nextCursor;
  while (true) {
    assert.equal(result.totalMatches, 28);
    found.push(...result.turns.map(x => x.runId));
    if (!result.hasMore) break;
    result = get({ scope: "current", role: "user", order: "oldest", limit: 4, cursor: result.nextCursor });
  }
  assert.deepEqual(found, newer.map(x => x.id));
  assert.deepEqual(get({ continuePrevious: true }), { turns: [], hasMore: false, totalMatches: 28, continuation: "exhausted" });
  assert.throws(() => get({ order: "newest", cursor: initialCursor }), /分页游标/);
  assert.throws(() => get({ cursor: "invalid" }), /分页游标/);
  const first = get({ scope: "all", role: "user", limit: 2 });
  assert.deepEqual(first.turns.map(x=>x.runId), [newer.at(-1).id, newer.at(-2).id]);
  finish(recall);
  const between = finish(begin("这里是另外一件事"), "插入的答复");
  const later = begin("还有呢");
  const next = store.searchHistoryPage(later.id, { continuePrevious: true });
  assert.equal(next.continuation, "resumed");
  assert.equal(next.totalMatches, first.totalMatches);
  assert.deepEqual(next.turns.map(x => x.runId), [newer.at(-3).id, newer.at(-4).id]);
  assert.ok(next.turns.every(x=>x.runId !== between.id && !x.reply));
  finish(later);
  store.restart();
  assert.deepEqual(store.searchHistoryPage(begin("还有吗").id, { continuePrevious: true }), { turns: [], hasMore: false, continuation: "missing" });
});

test("time ranges and role filters use the source message and keep attachment access in scope", (t) => {
  const { store, begin, finish, db } = fixture(t);
  const source = begin("起草一份文档", { attachments: [{ name: "input-scan.txt", mimeType: "text/plain", base64: "YQ==" }] });
  store.putArtifact(source.id, "output-summary.txt", "text/plain", Buffer.from("result"));
  finish(source, "方案已经完成");
  db.prepare("UPDATE messages SET created_at=CASE role WHEN 'user' THEN 100 ELSE 201 END WHERE run_id=?").run(source.id);
  const attachmentOnly = finish(begin("", { attachments: [{ name: "another-input.txt", mimeType: "text/plain", base64: "YQ==" }] }), "收到文件");
  const current = begin("翻找历史");
  const search = (opts) => store.searchHistoryPage(current.id, opts).turns;
  assert.deepEqual(search({ query: "input-scan", role: "assistant" }), []);
  assert.deepEqual(search({ query: "output-summary", role: "user" }), []);
  const [u] = search({ since: 100, until: 201 });
  assert.equal(u.request, "起草一份文档"); assert.equal(u.reply, undefined); assert.equal(u.createdAt, 100);
  assert.equal(u.userMessageId, source.userId);
  assert.deepEqual(u.refs.map(x => x.name), ["input-scan.txt"]);
  const [a] = search({ since: 201, until: 202 });
  assert.equal(a.reply, "方案已经完成"); assert.equal(a.request, ""); assert.equal(a.createdAt, 201);
  assert.equal(a.userMessageId, undefined);
  const [onlyFile] = search({ query: "another-input" });
  assert.equal(onlyFile.request, "");
  assert.equal(onlyFile.userMessageId, attachmentOnly.userId);
  assert.deepEqual(a.refs.map(x => x.name), ["output-summary.txt"]);
  assert.equal(search({ query: "方案" })[0].createdAt, 201);
  assert.deepEqual(search({ since: 202, until: 203 }), []);
  assert.throws(() => search({ since: 202, until: 200 }), /时间范围/);
});

test("explicit search retains an expired or superseded record while respecting corrected and forgotten material", (t) => {
  const { store, begin, finish } = fixture(t);
  const past = Date.now() - 10_000;
  const build = (key, value, extras={}) => {
    const turn = finish(begin(value), "收到");
    const { record } = store.changeMemory({ operation: "save", scope: "global", key, kind: "fact", value, source: "agent",
      effectiveAt: past, evidence: { messageId: turn.userId, quote:value }, ...extras }, turn.id);
    return { turn, record };
  };
  build("temporary", "东门当时临时关闭", { validUntil: past + 1000 });
  build("replaced", "旧的工作地点是杨浦");
  store.changeMemory({ operation:"update", scope:"global", key:"replaced", source:"user", value:"搬到了静安" });
  build("erroneous", "这个记录包含旧错误编号");
  store.changeMemory({ operation:"correct", scope:"global", key:"erroneous", source:"user", value:"修正后的编号" });
  build("forgotten", "这里涉及用户明确要忘记的内容");
  store.memoryDelete("global", "forgotten");
  finish(begin("Bearer abcdefghijklmnop12345"), "凭据输入");
  const current = begin("回顾之前的事");
  const result = store.searchHistoryPage(current.id, { order: "oldest", role: "user" });
  assert.deepEqual(result.turns.map(x => x.request), ["东门当时临时关闭", "旧的工作地点是杨浦"]);
  assert.equal(result.hasMore, false);
});


test("recreating a forgotten key cannot revive legacy or derived history", (t) => {
  const { store, db, begin, finish } = fixture(t);
  const source = finish(begin("仅旧版本才能看到的原文"), "仅旧版本才能看到的答复");
  const item = { scope: "global", key: "alias", kind: "fact", source: "user", operation: "save", value: "旧称呼" };
  store.changeMemory(item, source.id);
  const derived = finish(begin("上次的具体称呼是什么"), "旧称呼在这里");
  store.inheritMemory(derived.id, [source.id]);
  // Reproduce the older format: a key-level trace exists, but no corresponding version.
  db.prepare("DELETE FROM run_memory_versions WHERE run_id=?").run(source.id);
  store.memoryDelete(item.scope, item.key);
  store.changeMemory({ ...item, value: "重新创建的名称" });
  const other = finish(begin("可以正常回顾的问题"));
  const now = begin("回顾之前的问答");
  assert.deepEqual(store.searchHistoryPage(now.id).turns.map(x => x.runId), [other.id]);
});

test("continuePrevious follows the latest keyword, dates and role and cannot revive an older browse", (t) => {
  const { store, db, begin, finish } = fixture(t);
  const first = finish(begin("看一下金价周报"), "找到金价资料");
  const second = finish(begin("今天的金价"), "完成");
  const replyOnly = finish(begin("最近值得读什么"), "金价资讯");
  const outside = finish(begin("金价月报"), "完成");
  const messageTime = db.prepare("UPDATE messages SET created_at=? WHERE run_id=?");
  for (const item of [first, second, replyOnly]) messageTime.run(100, item.id);
  messageTime.run(200, outside.id);
  const request = begin("先回顾，再专门看一看金价");
  assert.equal(store.searchHistoryPage(request.id, { query: "金价", role: "both", since: 100, until: 200, limit: 1 }).totalMatches, 3);
  assert.equal(store.searchHistoryPage(request.id, { limit: 1 }).hasMore, true);
  const gold = store.searchHistoryPage(request.id, { query: "金价", role: "user", order: "oldest", since: 100, until: 200, limit: 1 });
  assert.equal(gold.totalMatches, 2);
  assert.deepEqual(gold.turns.map(turn => turn.runId), [first.id]);
  finish(request);

  const followup = begin("还有吗");
  const next = store.searchHistoryPage(followup.id, { continuePrevious: true });
  assert.deepEqual(next.turns.map(turn => turn.runId), [second.id]);
  assert.equal(next.turns[0].reply, undefined);
  assert.equal(next.hasMore, false);
  assert.equal(next.totalMatches, 2);
  assert.equal(store.searchHistoryPage(followup.id, { continuePrevious: true }).totalMatches, 2);

  store.searchHistoryPage(followup.id, { query: "金价", limit: 1 });
  assert.equal(store.searchHistoryPage(followup.id, { query: "完全没有匹配的查询", limit: 1 }).totalMatches, 0);
  assert.deepEqual(store.searchHistoryPage(followup.id, { continuePrevious: true }), { turns: [], hasMore: false, continuation: "exhausted", totalMatches: 0 });
  store.searchHistoryPage(followup.id, { limit: 1 });
  const secret = "Bearer abcdefghijklmnop12345";
  store.searchHistoryPage(followup.id, { query: secret });
  assert.equal(store.searchHistoryPage(followup.id, { continuePrevious: true }).continuation, "exhausted");
  assert.equal(db.prepare("SELECT count(*) AS n FROM events WHERE kind='history_browse' AND instr(payload,?)>0").get(secret).n, 0);
  assert.ok(!JSON.stringify(store.snapshot()).includes("history_browse"));
});

test("a follow-up rechecks the original final page, including a first and only page", (t) => {
  const { store, begin, finish } = fixture(t);
  const first = finish(begin("金价历史问题一"), "答复一");
  const second = finish(begin("金价历史问题二"), "答复二");
  const recap = begin("之前都问过哪些金价问题");
  assert.equal(store.previousHistoryLookup(recap.id), undefined);
  const initial = store.searchHistoryPage(recap.id, { query: "金价", limit: 2, role: "user", order: "oldest" });
  assert.equal(initial.hasMore, false);
  finish(recap, "列过了。");
  const check = { continuePrevious: true, recheckExhausted: true };
  const follow = begin("没别的了吗");
  assert.equal(store.previousHistoryLookup(follow.id), "之前都问过哪些金价问题");
  const verified = store.searchHistoryPage(follow.id, check);
  assert.equal(verified.continuation, "rechecked");
  assert.equal(verified.totalMatches, 2);
  assert.equal(verified.hasMore, false);
  assert.deepEqual(verified.turns.map(x => x.userMessageId), [first.userId, second.userId]);
  assert.ok(verified.turns.every(x => !x.replyMessageId));
  finish(follow, "以上是两条。");
  const again = begin("再核对一次");
  assert.equal(store.previousHistoryLookup(again.id), "没别的了吗");
  assert.deepEqual(store.searchHistoryPage(again.id, { ...check, limit: 1 }).turns.map(x => x.runId), [first.id]);
  store.excludeFromHistory(first.id);
  assert.equal(store.searchHistoryPage(again.id, check).totalMatches, 1);
  assert.deepEqual(store.searchHistoryPage(again.id, check).turns.map(x => x.runId), [second.id]);
  store.excludeFromHistory(recap.id);
  assert.equal(store.searchHistoryPage(again.id, check).continuation, "missing");
});

test("last-page rechecks use the final pivot and respect immediate lane, restart and credential boundaries", (t) => {
  const { store, begin, finish } = fixture(t);
  const items = Array.from({ length: 3 }, (_, i) => finish(begin("历史问题" + i)));
  const recap = begin("我问过哪些问题");
  store.searchHistoryPage(recap.id, { role: "user", limit: 2, order: "oldest" });
  assert.deepEqual(store.searchHistoryPage(recap.id, { continuePrevious: true }).turns.map(x => x.runId), [items[2].id]);
  finish(recap);
  const child = finish(begin("话题里处理另外一件事", { topicAnchorId: items[0].userId }));
  const childFollowup = begin("话题里继续", { taskId: child.topicId });
  assert.equal(store.previousHistoryLookup(childFollowup.id), undefined);
  finish(childFollowup);
  const check = { continuePrevious: true, recheckExhausted: true };
  const follow = begin("没有更多了吗");
  assert.equal(store.previousHistoryLookup(follow.id), "我问过哪些问题");
  assert.deepEqual(store.searchHistoryPage(follow.id, { ...check, limit: 20 }).turns.map(x => x.runId), [items[2].id]);
  finish(follow);
  finish(begin("换个问题"));
  const afterOther = begin("再验一次");
  assert.equal(store.previousHistoryLookup(afterOther.id), undefined);
  store.searchHistoryPage(afterOther.id, { query: "Bearer abcdefghijklmnop12345" });
  assert.equal(store.searchHistoryPage(afterOther.id, check).continuation, "exhausted");
  store.excludeFromHistory(afterOther.id);
  finish(afterOther);
  const afterExclusion = begin("沿用刚刚的查询吗");
  assert.equal(store.previousHistoryLookup(afterExclusion.id), undefined);
  assert.equal(store.searchHistoryPage(afterExclusion.id, check).continuation, "missing");
  store.searchHistoryPage(afterExclusion.id, { role: "user" });
  finish(afterExclusion);
  store.restart();
  const restarted = begin("现在呢");
  assert.equal(store.previousHistoryLookup(restarted.id), undefined);
  assert.equal(store.searchHistoryPage(restarted.id, check).continuation, "missing");
});
