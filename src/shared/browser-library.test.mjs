import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_QUICK_SITES,
  groupBookmarksByFolder,
  isUrlBookmarked,
  mergeChromeImportIntoLibrary,
  normalizeBrowserUrl,
  queryOmniboxSuggestions,
  recordVisitedPageInList,
  toggleBookmarkInList,
} from "./browser-library.ts";

test("normalizeBrowserUrl accepts safe http/https and rejects unsafe schemes", () => {
  assert.equal(normalizeBrowserUrl("github.com"), "https://github.com/");
  assert.equal(normalizeBrowserUrl("localhost:3000/app"), "http://localhost:3000/app");
  assert.equal(normalizeBrowserUrl("https://feishu.cn/docs"), "https://feishu.cn/docs");
  assert.equal(normalizeBrowserUrl("javascript:alert(1)"), null);
  assert.equal(normalizeBrowserUrl("chrome://settings"), null);
  assert.equal(normalizeBrowserUrl("file:///etc/passwd"), null);
});

test("mergeChromeImportIntoLibrary merges bookmarks, quick sites, and history without duplicates", () => {
  const initial = {
    quickSites: DEFAULT_QUICK_SITES,
    quickSitesCustomized: false,
    bookmarks: [
      {
        id: "manual:1",
        title: "GitHub",
        url: "https://github.com/",
        bucket: "bookmark_bar",
        folderPath: ["书签栏"],
        addedAt: 1000,
        source: "manual",
      },
    ],
    history: [
      {
        url: "https://linear.app/",
        title: "Linear",
        visitCount: 2,
        lastVisitAt: 2000,
        source: "keyline",
      },
    ],
    prefs: { showBookmarksBar: false },
  };

  const imported = {
    browserName: "Google Chrome",
    profileName: "Default",
    bookmarks: [
      { title: "GitHub Dup", url: "https://github.com", bucket: "bookmark_bar", folderPath: ["书签栏"] },
      { title: "Linear Issues", url: "https://linear.app/issues", bucket: "bookmark_bar", folderPath: ["书签栏", "工作"] },
      { title: "MDN Docs", url: "https://developer.mozilla.org/", bucket: "other", folderPath: ["其他书签"] },
    ],
    topSites: [
      { title: "GitHub", url: "https://github.com/", rank: 0 },
      { title: "Linear — Issues", url: "https://linear.app/", rank: 1 },
      { title: "Vercel Dashboard", url: "https://vercel.com/", rank: 2 },
    ],
    history: [
      { title: "Linear", url: "https://linear.app", visitCount: 15, lastVisitMs: 5000 },
      { title: "Cloudflare", url: "https://dash.cloudflare.com/", visitCount: 9, lastVisitMs: 6000 },
    ],
    cookiesStatus: "imported",
    cookiesImported: 42,
    cookiesSkipped: 0,
    cookiesDomains: 8,
    warnings: [],
  };

  const { nextState, summary } = mergeChromeImportIntoLibrary(initial, imported, { now: 9000 });
  assert.equal(summary.bookmarksAdded, 2);
  assert.equal(nextState.bookmarks.length, 3);
  // GitHub already exists in DEFAULT_QUICK_SITES so only Linear & Vercel are added
  assert.equal(summary.quickSitesAdded, 2);
  assert.equal(nextState.quickSites.length, DEFAULT_QUICK_SITES.length + 2);
  assert.equal(nextState.quickSitesCustomized, true);
  // History merges visitCount & timestamp for existing Linear URL and adds Cloudflare
  assert.equal(summary.historyAdded, 1);
  assert.equal(nextState.history.length, 2);
  assert.equal(nextState.history[0].url, "https://dash.cloudflare.com/");
  assert.equal(nextState.history[1].visitCount, 15);
  assert.equal(nextState.history[1].lastVisitAt, 5000);
  // Auto-enables bookmarks bar on first Chrome bookmark_bar import
  assert.equal(nextState.prefs.showBookmarksBar, true);
});

test("toggleBookmarkInList and isUrlBookmarked handle canonical matching", () => {
  const added = toggleBookmarkInList([], "https://linear.app/roadmap/", "Linear Roadmap", 100);
  assert.equal(added.added, true);
  assert.equal(isUrlBookmarked(added.items, "https://linear.app/roadmap"), true);

  const removed = toggleBookmarkInList(added.items, "https://linear.app/roadmap", "Linear Roadmap", 200);
  assert.equal(removed.added, false);
  assert.equal(removed.items.length, 0);
});

test("recordVisitedPageInList avoids double-counting rapid title updates during the same load", () => {
  const first = recordVisitedPageInList([], "https://vercel.com/docs", "", 10_000);
  assert.equal(first.length, 1);
  assert.equal(first[0].visitCount, 1);

  const sameLoadTitle = recordVisitedPageInList(first, "https://vercel.com/docs", "Vercel Docs", 12_000);
  assert.equal(sameLoadTitle.length, 1);
  assert.equal(sameLoadTitle[0].visitCount, 1);
  assert.equal(sameLoadTitle[0].title, "Vercel Docs");

  const laterVisit = recordVisitedPageInList(sameLoadTitle, "https://vercel.com/docs", "Vercel Docs", 30_000);
  assert.equal(laterVisit[0].visitCount, 2);
});

test("queryOmniboxSuggestions ranks tabs, bookmarks, quick sites, and history cleanly", () => {
  const suggestions = queryOmniboxSuggestions("lin", {
    tabs: [
      { tabId: "tab_1", url: "https://linear.app/keyline", title: "Keyline Sprint", ownerLabel: "伙伴" },
    ],
    bookmarks: [
      {
        id: "bm:1",
        title: "Linear Roadmap",
        url: "https://linear.app/roadmap",
        bucket: "bookmark_bar",
        folderPath: ["书签栏"],
        addedAt: 1000,
        source: "chrome",
      },
    ],
    history: [
      { url: "https://linear.app/roadmap", title: "Linear Roadmap", visitCount: 5, lastVisitAt: Date.now(), source: "chrome" },
      { url: "https://www.linkedin.com/", title: "LinkedIn", visitCount: 3, lastVisitAt: Date.now() - 86_400_000, source: "chrome" },
    ],
  });

  assert.equal(suggestions.length, 3);
  assert.equal(suggestions[0].kind, "tab");
  assert.equal(suggestions[0].tabId, "tab_1");
  // Duplicate URL between bookmark and history keeps the higher-ranked bookmark entry
  const roadmap = suggestions.find((s) => s.url === "https://linear.app/roadmap");
  assert.equal(roadmap?.kind, "bookmark");
});

test("groupBookmarksByFolder orders bookmark bar first and supports search filtering", () => {
  const items = [
    { id: "1", title: "Other Item", url: "https://other.dev/", bucket: "other", folderPath: ["其他书签"], addedAt: 1, source: "chrome" },
    { id: "2", title: "Work Doc", url: "https://feishu.cn/doc", bucket: "bookmark_bar", folderPath: ["书签栏", "工作"], addedAt: 2, source: "chrome" },
    { id: "3", title: "Bar Root", url: "https://github.com/", bucket: "bookmark_bar", folderPath: ["书签栏"], addedAt: 3, source: "chrome" },
  ];

  const allGroups = groupBookmarksByFolder(items);
  assert.deepEqual(
    allGroups.map((g) => g.label),
    ["书签栏", "书签栏 / 工作", "其他书签"],
  );

  const filtered = groupBookmarksByFolder(items, "工作 feishu");
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].items[0].title, "Work Doc");
});
