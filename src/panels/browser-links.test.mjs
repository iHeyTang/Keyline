import test from "node:test";
import assert from "node:assert/strict";
import {
  BROWSER_LINK_HREF_ATTR,
  BROWSER_LINK_SELECTOR,
  browserLinkDisplayUrl,
  browserLinkHref,
  browserLinkHrefFromTarget,
  conversationLinkAction,
  isBrowserTabRefHref,
  linkMenuPosition,
  opensSeparateTab,
  resolveConversationPage,
} from "./browser-links.ts";
import {
  getLinkPreferences, linkHostname, preferredLinkBrowser, setDefaultLinkBrowser,
  setSiteLinkBrowser, subscribeLinkPreferences,
} from "../shared/browser-link-preferences.ts";

test("link preferences default to built-in and persist exact hosts without saving URL paths or secrets", (t) => {
  const old = globalThis.window;
  let stored = "";
  globalThis.window = Object.assign(new EventTarget(), { localStorage: {
    getItem: () => stored, setItem: (k, data) => { stored = data; },
  } });
  t.after(() => { if (old) globalThis.window = old; else delete globalThis.window; });
  const url = new URL("https://Canvas.Example.com:8443/scene?id=abc#node");
  const other = new URL("https://example.com/");
  let changes = 0;
  const stop = subscribeLinkPreferences(() => changes++);
  assert.equal(preferredLinkBrowser(url), "builtin");
  assert.equal(setSiteLinkBrowser(url.href, "system"), true);
  assert.equal(preferredLinkBrowser(new URL("http://canvas.example.com./different")), "system");
  assert.equal(preferredLinkBrowser(other), "builtin");
  assert.equal(preferredLinkBrowser(new URL("https://canvas.example.com.fake.test/")), "builtin");
  assert.doesNotMatch(stored, /scene|abc|8443|node/);
  assert.equal(setSiteLinkBrowser("canvas.example.com", "builtin"), true);
  setDefaultLinkBrowser("system");
  assert.equal(preferredLinkBrowser(url), "builtin");
  assert.equal(preferredLinkBrowser(other), "system");
  assert.equal(changes, 3);
  stop();
  setSiteLinkBrowser("canvas.example.com", null);
  assert.equal(preferredLinkBrowser(url), "system");
  assert.equal(changes, 3);
  assert.deepEqual(Object.keys(getLinkPreferences().sites), []);
  stored = '{"defaultBrowser":"bogus","sites":{"constructor":"builtin","bad!":"system","example.com":"oops"}}';
  assert.equal(preferredLinkBrowser(other), "builtin");
  assert.deepEqual(Object.keys(getLinkPreferences().sites), ["constructor"]);
  stored = "{";
  assert.equal(preferredLinkBrowser(url), "builtin");
  globalThis.window.localStorage.setItem = () => { throw new Error("full"); };
  assert.equal(setSiteLinkBrowser("example.org", "system"), false);
});

test("site input accepts hostnames, URLs, international domains and local development servers", () => {
  assert.equal(linkHostname("  WWW.Example.org.  "), "www.example.org");
  assert.equal(linkHostname("https://例子.测试/a?q=1"), "xn--fsqu00a.xn--0zwm56d");
  assert.equal(linkHostname("localhost:8080"), "localhost");
  assert.equal(linkHostname("http://[::1]:5173"), "[::1]");
  for (const raw of ["", "file:///a", "javascript:alert(1)", "bad host", "*.site.test", "http://a:b@site.test",
    "https://", "a..b", "/path", "__proto__", "https://a.test\\@b.test"]) {
    assert.equal(linkHostname(raw), undefined, raw);
  }
});

test("ordinary links, prior browser links and explicit references stay inside the active conversation and profile", () => {
  const chat = { kind: "agent", channelId: "channel", agentId: "p" };
  const task = { kind: "matter", taskId: "matter" };
  const url = "https://canvas.example/a?project=42&space=1#node";
  const tabs = [
    { tabId: "i", url, owner: chat, profileId: "incognito" },
    { tabId: "b", url, owner: { kind: "agent", rootTaskId: "matter" } },
    { tabId: "a", url, owner: chat },
  ];
  const resolve = (link, scope = chat) => resolveConversationPage(link, scope, tabs);
  assert.equal(resolve(url).tabId, "a");
  assert.equal(resolve(url, task).tabId, "b");
  assert.equal(resolve(url + "2").tabId, undefined);
  assert.equal(resolve("keyline://browser/open?url=" + encodeURIComponent(url)).url.href, url);
  assert.equal(resolve("keyline://browser/tab/i").tabId, "i");
  assert.equal(resolve("keyline://browser/tab/b"), undefined);
  assert.equal(resolve("keyline://browser/tab/b", task).url.href, url);
  assert.equal(resolve(url + "a".repeat(3000)).url.href, url + "a".repeat(3000));
  for (const text of ["file:///local", "javascript:alert(1)", "keyline://tool/x", "https://user@site.test", url + "\n", url + "a".repeat(8200)]) {
    assert.equal(resolve(text), undefined);
  }
});

test("ordinary clicks preview or focus an exact match, explicit new tabs bypass both", () => {
  const page = { url: new URL("https://example.org/node?x=1#two") };
  const match = { ...page, tabId: "open" };
  assert.deepEqual(conversationLinkAction(page, "builtin"), { kind: "create", preview: true });
  assert.deepEqual(conversationLinkAction(match, "builtin"), { kind: "activate", tabId: "open" });
  for (const target of [page, match]) {
    assert.deepEqual(conversationLinkAction(target, "new-tab"), { kind: "create", preview: false });
    assert.deepEqual(conversationLinkAction(target, "system"), { kind: "system" });
  }
  assert.equal(opensSeparateTab({ button: 0, ctrlKey: false, metaKey: false }), false);
  assert.equal(opensSeparateTab({ button: 0, metaKey: true }), true);
  assert.equal(opensSeparateTab({ button: 0, ctrlKey: true }), true);
  assert.equal(opensSeparateTab({ button: 1 }), true);
  assert.equal(opensSeparateTab({ button: 2, metaKey: true }), false);
});

test("the context menu fits beside a native web view near the divider and at the bottom of a window", () => {
  const size = { width: 224, height: 188 };
  const screen = { width: 1440, height: 800 };
  const page = { left: 519, top: 110, bottom: 800 };
  const point = { x: 515, y: 771 };
  const pos = linkMenuPosition(point, size, screen, page);
  assert.ok(pos.left >= 0 && pos.left + size.width < page.left);
  assert.ok(pos.top >= 0 && pos.top + size.height < screen.height);
  assert.deepEqual(linkMenuPosition({ x: 180, y: 300 }, size, screen, page), { left: 180, top: 300 });
  assert.deepEqual(linkMenuPosition({ x: 515, y: 300 }, size, screen), { left: 515, top: 300 });
});

test("browserLinkHref accepts web and browser links while excluding non-browser internal links", () => {
  assert.equal(browserLinkHref("  https://appstoreconnect.apple.com/apps  "), "https://appstoreconnect.apple.com/apps");
  assert.equal(browserLinkHref("http://localhost:5173/demo"), "http://localhost:5173/demo");
  assert.equal(
    browserLinkHref("keyline://browser/open?url=https%3A%2F%2Fappstoreconnect.apple.com%2Fapps"),
    "keyline://browser/open?url=https%3A%2F%2Fappstoreconnect.apple.com%2Fapps",
  );
  assert.equal(browserLinkHref("keyline://browser/tab/tab_123"), "keyline://browser/tab/tab_123");
  for (const nonWeb of [
    "",
    undefined,
    null,
    "keyline://task/task-123",
    "keyline://agent/coder",
    "keyline://tool/release",
    "javascript:alert(1)",
    "file:///etc/hosts",
    "https://user:pass@example.com/",
    "https://example.com/\n",
  ]) {
    assert.equal(browserLinkHref(nonWeb), undefined, String(nonWeb));
  }
});

test("browserLinkHrefFromTarget resolves action buttons, nested icons, anchors, and skips disabled controls", () => {
  const makeEl = ({ attrs = {}, disabled = false, matchesSelector = false, ancestor = null } = {}) => ({
    closest(selector) {
      assert.equal(selector, BROWSER_LINK_SELECTOR);
      return matchesSelector ? this : ancestor;
    },
    matches(selector) {
      return disabled && selector.includes(":disabled");
    },
    getAttribute(name) {
      return Object.hasOwn(attrs, name) ? attrs[name] : null;
    },
  });

  const actionButton = makeEl({
    attrs: { [BROWSER_LINK_HREF_ATTR]: "https://appstoreconnect.apple.com/apps" },
    matchesSelector: true,
  });
  const nestedSpan = makeEl({ ancestor: actionButton });
  const textNode = { parentElement: nestedSpan };
  assert.equal(browserLinkHrefFromTarget(actionButton), "https://appstoreconnect.apple.com/apps");
  assert.equal(browserLinkHrefFromTarget(nestedSpan), "https://appstoreconnect.apple.com/apps");
  assert.equal(browserLinkHrefFromTarget(textNode), "https://appstoreconnect.apple.com/apps");

  const disabledButton = makeEl({
    attrs: { [BROWSER_LINK_HREF_ATTR]: "https://appstoreconnect.apple.com/apps" },
    disabled: true,
    matchesSelector: true,
  });
  assert.equal(browserLinkHrefFromTarget(disabledButton), undefined);

  const markdownAnchor = makeEl({
    attrs: { href: "https://example.org/docs" },
    matchesSelector: true,
  });
  assert.equal(browserLinkHrefFromTarget(markdownAnchor), "https://example.org/docs");

  const plainButton = makeEl();
  assert.equal(browserLinkHrefFromTarget(plainButton), undefined);
  assert.equal(browserLinkHrefFromTarget(null), undefined);
});

test("closed conversation tab references resolve for reopen while preserving scope, profile, and incognito isolation", () => {
  const chat = { kind: "agent", channelId: "channel", agentId: "p" };
  const task = { kind: "matter", taskId: "matter" };
  const previewUrl = "http://localhost:3000/demo";
  const siteUrl = "https://board.example/project/1";
  const liveTabs = [
    { tabId: "reopened_default", url: previewUrl, owner: chat },
  ];
  const closedTabs = [
    { tabId: "closed_default", url: previewUrl, title: "Demo", owner: chat, updatedAt: 1, closedAt: 2 },
    { tabId: "closed_unique", url: "http://localhost:3000/other", title: "Other", owner: chat, updatedAt: 1, closedAt: 2 },
    { tabId: "closed_isolated", url: siteUrl, title: "Board", profileId: "kl-site-abc", owner: chat, updatedAt: 1, closedAt: 2 },
    { tabId: "closed_incognito", url: "https://secret.example/", title: "Secret", profileId: "incognito", owner: chat, updatedAt: 1, closedAt: 2 },
    { tabId: "closed_task", url: previewUrl, title: "Task", owner: { kind: "agent", rootTaskId: "matter" }, updatedAt: 1, closedAt: 2 },
  ];

  // Closed default tab whose URL is already open again focuses the live tab without reopening a duplicate
  const alreadyOpen = resolveConversationPage("keyline://browser/tab/closed_default", chat, liveTabs, closedTabs);
  assert.equal(alreadyOpen?.url.href, previewUrl);
  assert.equal(alreadyOpen?.tabId, "reopened_default");
  assert.equal(alreadyOpen?.reopenTabId, undefined);

  // Closed default tab with no live match resolves with reopenTabId so clicking reopens it
  const needsReopen = resolveConversationPage("keyline://browser/tab/closed_unique", chat, liveTabs, closedTabs);
  assert.equal(needsReopen?.url.href, "http://localhost:3000/other");
  assert.equal(needsReopen?.tabId, undefined);
  assert.equal(needsReopen?.reopenTabId, "closed_unique");

  // Closed isolated profile tab preserves profileId & reopenTabId and never attaches to a default-profile live tab
  const isolated = resolveConversationPage("keyline://browser/tab/closed_isolated", chat, liveTabs, closedTabs);
  assert.equal(isolated?.url.href, siteUrl);
  assert.equal(isolated?.profileId, "kl-site-abc");
  assert.equal(isolated?.reopenTabId, "closed_isolated");
  assert.equal(isolated?.tabId, undefined);

  // Closed incognito and cross-conversation tabs never resolve
  assert.equal(resolveConversationPage("keyline://browser/tab/closed_incognito", chat, liveTabs, closedTabs), undefined);
  assert.equal(resolveConversationPage("keyline://browser/tab/closed_task", chat, liveTabs, closedTabs), undefined);
  assert.equal(resolveConversationPage("keyline://browser/tab/closed_task", task, liveTabs, closedTabs)?.reopenTabId, "closed_task");
});

test("browserLinkDisplayUrl hides internal browser wrappers and reveals clean target URLs", () => {
  assert.equal(browserLinkDisplayUrl("https://console.example.com/a"), "https://console.example.com/a");
  assert.equal(
    browserLinkDisplayUrl("keyline://browser/open?url=https%3A%2F%2Fconsole.example.com%2Fa"),
    "https://console.example.com/a",
  );
  assert.equal(browserLinkDisplayUrl("keyline://browser/tab/tab_fdceee89"), undefined);
  assert.equal(
    browserLinkDisplayUrl("keyline://browser/tab/tab_fdceee89", "http://localhost:3000/"),
    "http://localhost:3000/",
  );
  assert.equal(isBrowserTabRefHref("keyline://browser/tab/tab_fdceee89"), true);
  assert.equal(isBrowserTabRefHref("keyline://browser/open?url=https%3A%2F%2Fconsole.example.com"), false);
  assert.equal(isBrowserTabRefHref("https://console.example.com"), false);
});
