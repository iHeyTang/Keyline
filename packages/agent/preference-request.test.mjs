import assert from "node:assert/strict";
import test from "node:test";
import { isStandalonePreference } from "./preference-request.ts";

test("recognizes a standalone durable choice of format across topics", () => {
  for (const text of [
    "以后提到金额的问题，都要用人民币的", "以后金额都用人民币。", "以后金额用人民币", "以后默认用摄氏度。",
    "以后回答问题时，请使用简体中文。", "今后长度一律用厘米", "以后统一用 Markdown",
    "From now on, use metric units for measurements.", "Please use short headings by default.",
    "Always reply in French.", "Going forward, please keep replies concise.",
  ]) assert.equal(isStandalonePreference(text), true, text);
});

test("leaves mixed requests, references and quotations to the conversation", () => {
  for (const text of [
    "以后金额都用人民币，顺便把上次的图重画一下", "以后用人民币并帮我换算这笔钱",
    "以后用人民币 把这三笔金额加起来", "以后都用英文给我写封邮件", "以后他默认用美元", "以后不默认用美元",
    "以后默认用摄氏度，继续刚才的任务。", "以后就用这个格式", "那就按第一套来。",
    "以后用这个就行了？", "以后都用人民币可以吗", "我没有说以后都用人民币。",
    "他说“以后用美元”。", "只在这次回答用英文。", "以后把称呼改成 Vega。",
    "以后用 Juniper 这个名字称呼我", "今天默认用摄氏度", "我想了解以后怎么用人民币",
    "From now on, use metric units and convert the earlier figures.",
    "Use the same format as before by default.", "Should we use EUR by default?",
    "For now please use inches.", "Always call me Wren.", 'They wrote "always use dollars".',
  ]) assert.equal(isStandalonePreference(text), false, text);
});
