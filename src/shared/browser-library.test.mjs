import assert from "node:assert/strict";
import test from "node:test";
import {
  browserTabMatchesScope,
  buildBookmarkBarEntries,
  buildBookmarkTree,
  DEFAULT_QUICK_SITES,
  groupBookmarksByFolder,
  isUrlBookmarked,
  mergeChromeImportIntoLibrary,
  normalizeBrowserUrl,
  queryOmniboxSuggestions,
  recordVisitedPageInList,
  resolveBrowserAddressInput,
  resolveBrowserTabConversationTarget,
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

test("buildBookmarkBarEntries preserves top-level order and folds nested bookmarks into folder entries", () => {
  const items = [
    { id: "1", title: "iHeyTang", url: "https://iheytang.com/", bucket: "bookmark_bar", folderPath: ["书签栏"], addedAt: 1, source: "chrome" },
    { id: "2", title: "Apollo配置中心", url: "https://apollo.internal/", bucket: "bookmark_bar", folderPath: ["书签栏", "研发", "运维"], addedAt: 2, source: "chrome" },
    { id: "3", title: "Superun", url: "https://superun.ai/", bucket: "bookmark_bar", folderPath: ["书签栏", "研发"], addedAt: 3, source: "chrome" },
    { id: "4", title: "GitLab", url: "https://gitlab.com/", bucket: "bookmark_bar", folderPath: ["书签栏"], addedAt: 4, source: "chrome" },
  ];

  const entries = buildBookmarkBarEntries(items);
  assert.equal(entries.length, 3);
  assert.equal(entries[0].kind, "bookmark");
  assert.equal(entries[0].bookmark.title, "iHeyTang");
  assert.equal(entries[1].kind, "folder");
  assert.equal(entries[1].name, "研发");
  assert.equal(entries[1].node.totalCount, 2);
  assert.equal(entries[1].node.bookmarks.length, 1);
  assert.equal(entries[1].node.folders.length, 1);
  assert.equal(entries[1].node.folders[0].name, "运维");
  assert.equal(entries[2].kind, "bookmark");
  assert.equal(entries[2].bookmark.title, "GitLab");
});

test("buildBookmarkTree constructs recursive nested folders and filters cleanly", () => {
  const items = [
    { id: "1", title: "Apollo", url: "https://apollo.internal/", bucket: "bookmark_bar", folderPath: ["书签栏", "研发", "运维"], addedAt: 1, source: "chrome" },
    { id: "2", title: "Docs", url: "https://docs.internal/", bucket: "bookmark_bar", folderPath: ["书签栏", "研发"], addedAt: 2, source: "chrome" },
    { id: "3", title: "Other", url: "https://example.org/", bucket: "other", folderPath: ["其他书签"], addedAt: 3, source: "chrome" },
  ];

  const roots = buildBookmarkTree(items);
  assert.equal(roots.length, 2);
  assert.equal(roots[0].name, "书签栏");
  assert.equal(roots[0].totalCount, 2);
  assert.equal(roots[0].folders[0].name, "研发");
  assert.equal(roots[0].folders[0].folders[0].name, "运维");
  assert.equal(roots[0].folders[0].folders[0].bookmarks[0].title, "Apollo");

  const searched = buildBookmarkTree(items, "apollo");
  assert.equal(searched.length, 1);
  assert.equal(searched[0].totalCount, 1);
});

test("resolveBrowserAddressInput respects searchEngine preference and normalizes URLs", () => {
  assert.equal(resolveBrowserAddressInput("", "google"), "about:blank");
  assert.equal(resolveBrowserAddressInput("github.com", "google"), "https://github.com/");
  assert.equal(resolveBrowserAddressInput("localhost:5173/demo", "baidu"), "http://localhost:5173/demo");
  assert.equal(resolveBrowserAddressInput("keyline desktop", "bing"), "https://www.bing.com/search?q=keyline%20desktop");
  assert.equal(resolveBrowserAddressInput("keyline desktop", "google"), "https://www.google.com/search?q=keyline%20desktop");
  assert.equal(resolveBrowserAddressInput("设计规范", "baidu"), "https://www.baidu.com/s?wd=%E8%AE%BE%E8%AE%A1%E8%A7%84%E8%8C%83");
  assert.equal(resolveBrowserAddressInput("tauri webview", "duckduckgo"), "https://duckduckgo.com/?q=tauri%20webview");
});

test("browserTabMatchesScope isolates task conversations and partner conversations cleanly", () => {
  const taskAgentTab = { owner: { kind: "agent", rootTaskId: "task_A", taskId: "sub_1", channelId: "ch_partner_1", agentId: "ag_1", scopeKey: "task_A" } };
  const taskUserTab = { owner: { kind: "user", rootTaskId: "task_A", taskId: "task_A", scopeKey: "task_A" } };
  const partnerAgentTab = { owner: { kind: "agent", channelId: "ch_partner_1", agentId: "ag_1", scopeKey: "ch_partner_1" } };
  const partnerUserTab = { owner: { kind: "user", channelId: "ch_partner_1", agentId: "ag_1", scopeKey: "ch_partner_1" } };
  const otherPartnerTab = { owner: { kind: "agent", channelId: "ch_partner_2", agentId: "ag_2", scopeKey: "ch_partner_2" } };
  const unscopedUserTab = { owner: { kind: "user" } };

  const taskScope = { kind: "matter", taskId: "task_A" };
  assert.equal(browserTabMatchesScope(taskAgentTab, taskScope), true);
  assert.equal(browserTabMatchesScope(taskUserTab, taskScope), true);
  assert.equal(browserTabMatchesScope(partnerAgentTab, taskScope), false);
  assert.equal(browserTabMatchesScope(partnerUserTab, taskScope), false);
  assert.equal(browserTabMatchesScope(unscopedUserTab, taskScope), false);

  const partnerScope = { kind: "agent", channelId: "ch_partner_1", agentId: "ag_1" };
  assert.equal(browserTabMatchesScope(partnerAgentTab, partnerScope), true);
  assert.equal(browserTabMatchesScope(partnerUserTab, partnerScope), true);
  // Task tabs belonging to a background matter should not bleed into direct partner chat
  assert.equal(browserTabMatchesScope(taskAgentTab, partnerScope), false);
  assert.equal(browserTabMatchesScope(taskUserTab, partnerScope), false);
  assert.equal(browserTabMatchesScope(otherPartnerTab, partnerScope), false);
  assert.equal(browserTabMatchesScope(unscopedUserTab, partnerScope), false);
});

test("resolveBrowserTabConversationTarget routes tabs to owning task or partner conversation", () => {
  const tabs = [
    { tabId: "tab_task", owner: { kind: "agent", rootTaskId: "matter_1", channelId: "ch_1", agentId: "ag_1" } },
    { tabId: "tab_chat", owner: { kind: "agent", channelId: "ch_2", agentId: "ag_2" } },
    { tabId: "tab_plain", owner: { kind: "user" } },
  ];

  assert.deepEqual(
    resolveBrowserTabConversationTarget({ tabId: "tab_task" }, tabs),
    { kind: "matter", taskId: "matter_1" },
  );
  assert.deepEqual(
    resolveBrowserTabConversationTarget({ tabId: "tab_chat" }, tabs),
    { kind: "agent", channelId: "ch_2", agentId: "ag_2" },
  );
  assert.deepEqual(
    resolveBrowserTabConversationTarget({ rootTaskId: "matter_override", channelId: "ch_2" }, tabs),
    { kind: "matter", taskId: "matter_override" },
  );
  assert.equal(resolveBrowserTabConversationTarget({ tabId: "tab_plain" }, tabs), null);
});
