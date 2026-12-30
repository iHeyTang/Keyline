import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { LOBBY_INTENT_CHIPS, buildLobbyPromoteToTaskPrefill, resolveLobbyGreeting } from "./lobby-promote.ts";

test("resolveLobbyGreeting returns warm time-aware first-person copy in zh and en", () => {
  assert.deepEqual(resolveLobbyGreeting(8, false), {
    title: "早上好，我在",
    subtitle: "有什么随口想问的，直接说就好。",
  });
  assert.equal(resolveLobbyGreeting(12, false).title, "中午好，我在");
  assert.equal(resolveLobbyGreeting(15, false).title, "下午好，我在");
  assert.equal(resolveLobbyGreeting(20, false).title, "晚上好，我在");
  assert.equal(resolveLobbyGreeting(23, false).title, "夜深了，我还在");
  assert.equal(resolveLobbyGreeting(2, false).title, "夜深了，我还在");

  assert.equal(resolveLobbyGreeting(9, true).title, "Good morning, I'm here");
  assert.equal(resolveLobbyGreeting(15, true).title, "Good afternoon, I'm here");
  assert.equal(resolveLobbyGreeting(19, true).title, "Good evening, I'm here");
  assert.equal(resolveLobbyGreeting(1, true).title, "Still here with you");
  assert.match(resolveLobbyGreeting(15, true).subtitle, /Just say the word/);
});

test("LOBBY_INTENT_CHIPS exposes 4 conversational bilingual quick starters", () => {
  assert.equal(LOBBY_INTENT_CHIPS.length, 4);
  assert.deepEqual(
    LOBBY_INTENT_CHIPS.map((c) => c.labelZh),
    ["帮我翻译一下", "顺手问个事", "理一下思路", "帮我写段回复"],
  );
  for (const chip of LOBBY_INTENT_CHIPS) {
    assert.ok(chip.id.length > 0);
    assert.ok(chip.labelZh.length > 0);
    assert.ok(chip.labelEn.length > 0);
    assert.ok(chip.prefillZh.length > 0);
    assert.ok(chip.prefillEn.length > 0);
  }
});

test("MatterXrayView lobby empty state mounts interactive hero PartnerAvatar cleanly without background aura", () => {
  const xraySrc = fs.readFileSync(path.join(import.meta.dirname, "MatterXrayView.tsx"), "utf8");
  const deskShellCss = fs.readFileSync(path.join(import.meta.dirname, "styles", "desk-shell.css"), "utf8");
  assert.match(xraySrc, /resolveLobbyGreeting\(new Date\(\), isEn\)/);
  assert.match(
    xraySrc,
    /<PartnerAvatar[\s\S]*?agent=\{owner\}[\s\S]*?size="hero"[\s\S]*?interactive[\s\S]*?scene="idle"[\s\S]*?gazeContainerRef=\{threadStreamElRef\}/,
  );
  assert.doesNotMatch(xraySrc, /pp-lobby-welcome-aura/);
  assert.doesNotMatch(deskShellCss, /pp-lobby-welcome-aura/);
  assert.doesNotMatch(xraySrc, /不占任务列表；聊深了可随时转为正式任务/);
});

test("buildLobbyPromoteToTaskPrefill packs user prompt and assistant reply into a clean task brief", () => {
  const res = buildLobbyPromoteToTaskPrefill({
    userText: "帮我把这份季度复盘翻译成英文，顺便看看有没有漏掉的关键指标",
    assistantText: "已翻译初稿，另外发现缺少留存率和毛利对比两项指标。",
    isEn: false,
  });
  assert.equal(res.title, "帮我把这份季度复盘翻译成英文，顺便看看有没有漏掉的关键指标");
  assert.match(res.text, /帮我把这份季度复盘翻译成英文/);
  assert.match(res.text, /对话已有整理\/回复：/);
  assert.match(res.text, /缺少留存率和毛利对比/);
});

test("buildLobbyPromoteToTaskPrefill strips leading markdown syntax and truncates long titles", () => {
  const res = buildLobbyPromoteToTaskPrefill({
    userText: "## 这是一个非常非常非常非常非常非常非常非常非常非常非常非常长的标题用来测试自动截断逻辑",
    assistantText: "",
    isEn: false,
  });
  assert.ok(!res.title.startsWith("#"));
  assert.ok(res.title.endsWith("…"));
  assert.ok(res.title.length <= 37);
});

test("buildLobbyPromoteToTaskPrefill falls back gracefully when both inputs are empty", () => {
  const zh = buildLobbyPromoteToTaskPrefill({ userText: "   ", assistantText: "", isEn: false });
  assert.equal(zh.title, "来自对话的任务");
  assert.ok(zh.text.length > 0);

  const en = buildLobbyPromoteToTaskPrefill({ userText: "", assistantText: "", isEn: true });
  assert.equal(en.title, "Follow-up task from chat");
  assert.match(en.text, /formal task/i);
});
