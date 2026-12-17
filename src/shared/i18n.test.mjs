import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import {
  applyLocaleSnapshot,
  formatRelativeTime,
  getLocale,
  getLocalePreference,
  interpolate,
  isEnglish,
  normalizeLocalePreference,
  pickLocale,
  resetLocaleForTest,
  resolveLocaleTag,
  setLocaleForTest,
  setLocalePreference,
  subscribeLocale,
  tr,
  trFor,
} from "./i18n.ts";

describe("shared/i18n", () => {
  afterEach(() => {
    resetLocaleForTest();
  });

  it("normalizes preference values cleanly", () => {
    assert.equal(normalizeLocalePreference("system"), "system");
    assert.equal(normalizeLocalePreference("auto"), "system");
    assert.equal(normalizeLocalePreference("zh"), "zh-CN");
    assert.equal(normalizeLocalePreference("zh-CN"), "zh-CN");
    assert.equal(normalizeLocalePreference("zh_CN"), "zh-CN");
    assert.equal(normalizeLocalePreference("en"), "en-US");
    assert.equal(normalizeLocalePreference("en-US"), "en-US");
    assert.equal(normalizeLocalePreference("en-GB"), "en-US");
    assert.equal(normalizeLocalePreference("invalid"), "system");
  });

  it("resolves BCP-47 tags to zh-CN or en-US", () => {
    assert.equal(resolveLocaleTag("zh-Hans-CN"), "zh-CN");
    assert.equal(resolveLocaleTag("zh-TW"), "zh-CN");
    assert.equal(resolveLocaleTag("zh_CN.UTF-8"), "zh-CN");
    assert.equal(resolveLocaleTag("en-US"), "en-US");
    assert.equal(resolveLocaleTag("ja-JP"), "en-US");
    assert.equal(resolveLocaleTag("fr-FR"), "en-US");
  });

  it("switches locales reactively and interpolates variables", async () => {
    assert.equal(getLocale(), "zh-CN");
    assert.equal(isEnglish(), false);
    assert.equal(tr("共 {count} 项", "{count} items", { count: 4 }), "共 4 项");

    let calls = 0;
    const unsubscribe = subscribeLocale(() => {
      calls += 1;
    });

    await setLocalePreference("en-US");
    assert.equal(getLocalePreference(), "en-US");
    assert.equal(getLocale(), "en-US");
    assert.equal(isEnglish(), true);
    assert.equal(calls, 1);
    assert.equal(tr("共 {count} 项", "{count} items", { count: 4 }), "4 items");
    assert.equal(pickLocale("中文", "English"), "English");

    await setLocalePreference("zh-CN");
    assert.equal(getLocale(), "zh-CN");
    assert.equal(calls, 2);

    unsubscribe();
  });

  it("handles system preference resolution from host snapshot", () => {
    applyLocaleSnapshot({ preference: "system", systemLocale: "en-US" });
    assert.equal(getLocalePreference(), "system");
    assert.equal(getLocale(), "en-US");

    applyLocaleSnapshot({ preference: "system", systemLocale: "zh-CN" });
    assert.equal(getLocale(), "zh-CN");
  });

  it("formats relative time in both languages", () => {
    const now = 1_700_000_000_000;
    setLocaleForTest("zh-CN");
    assert.equal(formatRelativeTime(now - 20_000, now), "刚刚");
    assert.equal(formatRelativeTime(now - 5 * 60_000, now), "5 分钟前");
    assert.equal(formatRelativeTime(now - 3 * 3600_000, now), "3 小时前");

    setLocaleForTest("en-US");
    assert.equal(formatRelativeTime(now - 20_000, now), "Just now");
    assert.equal(formatRelativeTime(now - 5 * 60_000, now), "5m ago");
    assert.equal(formatRelativeTime(now - 3 * 3600_000, now), "3h ago");
  });

  it("keeps unknown interpolation placeholders untouched", () => {
    assert.equal(interpolate("Hello {name}, {missing}", { name: "Keyline" }), "Hello Keyline, {missing}");
    assert.equal(trFor("en-US", "你好 {name}", "Hello {name}", { name: "World" }), "Hello World");
  });
});
