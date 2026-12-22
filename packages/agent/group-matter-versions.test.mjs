import test from "node:test";
import assert from "node:assert/strict";
import { matterVersionEvidence } from "./group-matter-versions.ts";

test("device-specific releases stay paired and an explicit shared login block applies to both", () => {
  const text = "**尝试复测，卡在登录入口。** iPhone 16 Pro（iOS 18.2，某应用 1.4.3 构建 78）和 iPad Air（iPadOS 17.6，构建 93）上的测试包均停在登录页。见 https://example.invalid/diagnostics。";
  assert.equal(matterVersionEvidence([text]),
    "iPhone 16 Pro，iOS 18.2，客户端 1.4.3，构建 78，登录受阻 / iPad Air，iPadOS 17.6，构建 93，登录受阻。");
});

test("Android, named builds and platform-only records use a bounded vocabulary", () => {
  assert.equal(matterVersionEvidence([
    "Pixel 9 Pro (Android 15, DemoApp 4.1.2 build 107) 安装失败。",
    "Galaxy S24 Ultra（Android 14，versionName 3.2.5，versionCode 210）未验证。",
    "HarmonyOS 5.0，客户端 3.0.1（构建号 63）测试失败。",
  ]), "Pixel 9 Pro，Android 15，客户端 4.1.2，构建 107，安装失败 / Galaxy S24 Ultra，Android 14，客户端 3.2.5，构建 210，未验证 / HarmonyOS 5.0，客户端 3.0.1，构建 63，测试失败。");
  assert.equal(matterVersionEvidence(["Android 13，App 1.2.3（Build 61）。"]), "Android 13，客户端 1.2.3，构建 61。");
});

test("a neighboring observation or unclear collective never becomes a device status", () => {
  assert.equal(matterVersionEvidence([
    "登录失败。iPhone SE（iOS 17.2，构建 55）和 iPad mini（iPadOS 16.5，构建 63）未验证。后续构建失败。",
    "Pixel 8（Android 14）未验证。",
  ]), "iPhone SE，iOS 17.2，构建 55 / iPad mini，iPadOS 16.5，构建 63 / Pixel 8，Android 14，未验证。");
  for (const tail of ["没有失败", "假如失败", "未失败", "不再卡在登录页", "未验证？", "测试失败后已修复"]) {
    assert.doesNotMatch(matterVersionEvidence(["Android 14，构建 12" + tail]) ?? "", /受阻|未验证|失败/);
  }
});

test("reject mismatched hardware, identifiers, free-form labels and malformed versions instead of extracting a prefix", () => {
  for (const text of [
    "iPhone 15（Android 14，构建 10）",
    "Pixel 8（iOS 17.2，构建 82）",
    "Android 版本可能是 14",
    "iOS 18.2，构建 000001",
    "iOS 18.2，构建 123456789",
    "Android 15，App 1.2.3.4，构建 52",
    "iPhone 15（iOS 17.1，SDK 9.8.7 构建 10）",
    "iPhone 15（iOS 17.1，执行该命令 9.8.7 构建 10）",
    "iPhone 15（iOS 17.1，序列号 9.8.7 构建 10）",
    "Android 14.1，构建 55-test",
    "Android 15，App 1.2.3，构建 321，明天发版",
    "版本 1.2.3，构建 101",
  ]) assert.equal(matterVersionEvidence([text]), undefined);
});

test("no fenced text, logs, links, credentials, quotes or tool payloads cross the session", () => {
  const fake = "Pixel 8（Android 15，构建 999）测试失败。";
  for (const body of [
    "\x60\x60\x60log\n" + fake + "\n\x60\x60\x60", "~~~\n" + fake,
    "<tool_result>\n" + fake + "\n</tool_result>", "::keyline-card\n" + fake,
    "stdout:\n" + fake, "[INFO] " + fake, "日志。" + fake, "> " + fake,
    "https://example.invalid/path;" + fake, "API_KEY=do-not-copy。" + fake,
    "验证码。" + fake, "令牌为 " + fake, "2025-01-03 12:45:00。" + fake,
    "示例。" + fake, "请发送 " + fake, "\u202e" + fake, "a".repeat(130_000) + "\n" + fake,
  ]) assert.equal(matterVersionEvidence([body]), undefined);
});

test("latest exact observation wins without filling missing fields from another reply, output ends with punctuation within 320 bytes", () => {
  const sample = "Android 15，客户端 2.4，构建 203";
  assert.equal(matterVersionEvidence([sample + "未验证。", sample + "受阻。", "Android 15，构建 204。"]),
    "Android 15，客户端 2.4，构建 203，受阻 / Android 15，构建 204。");
  const many = Array.from({ length: 10 }, (_, i) => "Galaxy S24 Ultra（Android 15.0.5，客户端 10.254.112，构建 " + (100000 + i) + "）卡在登录页。");
  const result = matterVersionEvidence(many);
  assert.ok(Buffer.byteLength(result) <= 320);
  assert.ok(result.split(" / ").length <= 3);
  assert.ok(result.endsWith("100009，登录受阻。"));
  assert.doesNotMatch(result, /100000/);
  assert.equal(matterVersionEvidence([]), undefined);
});
