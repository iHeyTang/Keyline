import assert from "node:assert/strict";
import test from "node:test";
import {
  applyBrowserFaviconBatch,
  getBrowserFaviconVersion,
  getCachedBrowserFavicon,
  originFaviconKey,
  originVariantKeys,
  resetBrowserFaviconCacheForTest,
  subscribeBrowserFavicons,
} from "./browser-favicons.ts";

test("originFaviconKey and originVariantKeys match Rust normalization", () => {
  assert.equal(originFaviconKey("https://GitHub.com:443/user/repo"), "https://github.com");
  assert.equal(originFaviconKey("http://127.0.0.1:8080/dashboard"), "http://127.0.0.1:8080");
  assert.equal(originFaviconKey("about:blank"), null);
  assert.equal(originFaviconKey("chrome://settings"), null);

  assert.deepEqual(originVariantKeys("https://feishu.cn"), [
    "https://feishu.cn",
    "https://www.feishu.cn",
    "http://feishu.cn",
    "http://www.feishu.cn",
  ]);
  assert.deepEqual(originVariantKeys("http://127.0.0.1:3000"), [
    "http://127.0.0.1:3000",
  ]);
});

test("applyBrowserFaviconBatch resolves page overrides, origin matches, and www variants", () => {
  resetBrowserFaviconCacheForTest();

  let notifications = 0;
  const unsub = subscribeBrowserFavicons(() => {
    notifications += 1;
  });

  const changed = applyBrowserFaviconBatch({
    blobs: {
      aaa111: "data:image/png;base64,iVBORw0KGgo=",
      bbb222: "data:image/png;base64,R0lGODlhAQAB",
    },
    origins: {
      "https://www.feishu.cn": "aaa111",
    },
    pages: {
      "https://www.feishu.cn/sheets/abc": "bbb222",
    },
  });

  assert.equal(changed, true);
  assert.equal(notifications, 1);
  assert.equal(getBrowserFaviconVersion(), 1);

  // Page-specific override takes precedence over origin icon
  assert.equal(
    getCachedBrowserFavicon("https://www.feishu.cn/sheets/abc/"),
    "data:image/png;base64,R0lGODlhAQAB",
  );
  // Bare domain falls back to www origin variant
  assert.equal(
    getCachedBrowserFavicon("https://feishu.cn/docs/xyz"),
    "data:image/png;base64,iVBORw0KGgo=",
  );
  // Unknown host returns null
  assert.equal(getCachedBrowserFavicon("https://unknown.example.org"), null);

  // Re-applying identical batch is a no-op
  const changedAgain = applyBrowserFaviconBatch({
    blobs: { aaa111: "data:image/png;base64,iVBORw0KGgo=" },
    origins: { "https://www.feishu.cn": "aaa111" },
    pages: {},
  });
  assert.equal(changedAgain, false);
  assert.equal(notifications, 1);

  unsub();
  resetBrowserFaviconCacheForTest();
});
