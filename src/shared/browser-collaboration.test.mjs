import test from "node:test";
import { composeComposerPrompt } from "../../packages/agent/composer-commands.ts";
import assert from "node:assert/strict";
import {
  browserScopeId,
  canPresentBrowser,
  capturePoint,
  collectScopedAgentTabUrls,
  cropBounds,
  isConversationTab,
  isScopedConversation,
  selectAutoOpenAgentBrowserTab,
} from "./browser-collaboration.ts";
import { agentInternalLink } from "../panels/agent-links.ts";

test("presentations never switch channels, open background matters, override manual control or undo a dismissal", () => {
  const request = { channelId: "chat", agentId: "a", tabId: "t" };
  const scope = { kind: "agent", channelId: "chat", agentId: "a" };
  const task = { kind: "matter", taskId: "root" };
  assert.equal(canPresentBrowser(scope, request, false), true);
  assert.equal(canPresentBrowser(scope, request, true), false);
  assert.equal(canPresentBrowser(scope, { ...request, channelId: "elsewhere" }, false), false);
  assert.equal(canPresentBrowser(scope, { ...request, agentId: "other" }, false), false);
  assert.equal(canPresentBrowser(scope, { ...request, taskId: "child" }, false), false);
  assert.equal(canPresentBrowser(task, { ...request, taskId: "child", rootTaskId: "root" }, false), true);
  assert.equal(canPresentBrowser(task, request, false), false);
  assert.equal(canPresentBrowser(scope, request, false, { tabId: "other", controlState: "human" }), false);
  assert.equal(canPresentBrowser(scope, request, false, { tabId: "other", controlState: "awaiting_human" }), false);
  assert.notEqual(browserScopeId(scope), browserScopeId({ kind: "matter", taskId: "chat" }));
  assert.equal(isConversationTab({ owner: { channelId: "chat", agentId: "other" } }, scope), false);
  assert.equal(isConversationTab({ owner: { channelId: "chat", agentId: "a" } }, scope), true);
});

test("sidebar auto-opens agent-visited pages on entry and live visits while respecting dismissals, human takeover, and deep-linked panels", () => {
  const taskScope = { kind: "matter", taskId: "root" };
  const partnerScope = { kind: "agent", channelId: "ch_1", agentId: "ag_1" };
  const unscoped = { kind: "agent" };
  assert.equal(isScopedConversation(taskScope), true);
  assert.equal(isScopedConversation(partnerScope), true);
  assert.equal(isScopedConversation(unscoped), false);

  const tabA = {
    tabId: "t_a",
    url: "https://docs.example.com/a",
    owner: { kind: "agent", rootTaskId: "root", taskId: "sub", agentId: "ag_1" },
    controlState: "agent",
    createdAt: 100,
    updatedAt: 100,
    lastAgentActivityAt: 200,
  };
  const tabB = {
    tabId: "t_b",
    url: "https://docs.example.com/b",
    owner: { kind: "agent", rootTaskId: "root", taskId: "sub", agentId: "ag_1" },
    controlState: "awaiting_human",
    createdAt: 110,
    updatedAt: 110,
    lastAgentActivityAt: 150,
  };
  const userTab = {
    tabId: "t_u",
    url: "https://notes.example.com",
    owner: { kind: "user", rootTaskId: "root" },
    controlState: "idle",
    createdAt: 300,
    updatedAt: 300,
  };

  // Unscoped standalone sidebar never auto-opens agent tabs.
  assert.equal(
    selectAutoOpenAgentBrowserTab(unscoped, [tabA], { dismissed: false, previousAgentTabUrls: null }),
    null,
  );

  // Initial entry into a conversation with agent tabs opens the highest-priority agent tab.
  assert.equal(
    selectAutoOpenAgentBrowserTab(taskScope, [userTab, tabA, tabB], { dismissed: false, previousAgentTabUrls: null })?.tabId,
    "t_b",
  );
  // Deep-linked non-blank sidebar panel (files/wiki/tools) is not overridden on initial entry.
  assert.equal(
    selectAutoOpenAgentBrowserTab(taskScope, [tabA], {
      dismissed: false,
      sidebarShowingOtherPanel: true,
      previousAgentTabUrls: null,
    }),
    null,
  );
  // Manual dismissal suppresses auto-open.
  assert.equal(
    selectAutoOpenAgentBrowserTab(taskScope, [tabA], { dismissed: true, previousAgentTabUrls: null }),
    null,
  );

  // Live update: no new visit -> returns null.
  const seen = collectScopedAgentTabUrls(taskScope, [tabA]);
  assert.equal(
    selectAutoOpenAgentBrowserTab(taskScope, [tabA], { dismissed: false, previousAgentTabUrls: seen }),
    null,
  );
  // Live update: brand-new agent tab opens automatically.
  assert.equal(
    selectAutoOpenAgentBrowserTab(taskScope, [tabA, tabB], { dismissed: false, previousAgentTabUrls: seen })?.tabId,
    "t_b",
  );
  // Live update: agent navigates an existing tab to a new URL while user is not viewing it.
  const navigatedA = { ...tabA, url: "https://docs.example.com/next" };
  assert.equal(
    selectAutoOpenAgentBrowserTab(taskScope, [navigatedA], { dismissed: false, previousAgentTabUrls: seen })?.tabId,
    "t_a",
  );
  // Human manual control on another tab is never interrupted.
  assert.equal(
    selectAutoOpenAgentBrowserTab(taskScope, [tabA, tabB], {
      dismissed: false,
      currentTab: { tabId: "t_a", controlState: "human" },
      previousAgentTabUrls: seen,
    }),
    null,
  );
});

test("sidebar links preserve encoded project URLs and reject unsafe destinations", () => {
  const url = "https://studio.example/work?p=1&z=2#position";
  const link = "keyline://browser/open?url=";
  assert.deepEqual(agentInternalLink(link + encodeURIComponent(url)), { kind: "browser", url });
  assert.deepEqual(agentInternalLink("keyline://browser/tab/tab_123"), { kind: "browser", tabId: "tab_123" });
  for (const value of ["javascript:alert(1)", "file:///etc/hosts", "https://a:b@example.org", "keyline://tools", "https://example.org/" + "a".repeat(2049)]) {
    assert.equal(agentInternalLink(link + encodeURIComponent(value)), undefined);
  }
  assert.equal(agentInternalLink(link + "%ZZ"), undefined);
  assert.equal(agentInternalLink("keyline://browser/tab/../other"), undefined);
});

test("crop coordinates scale to the source pixels and support reversed or out of bounds drags", () => {
  const rect = { left: 10, top: 30, width: 400, height: 240 };
  const a = capturePoint(310, 210, rect);
  const b = capturePoint(110, 90, rect);
  const crop = { x: 200, y: 120, width: 400, height: 240 };
  assert.deepEqual(cropBounds(a, b, 800, 480), crop);
  assert.deepEqual(cropBounds(b, a, 800, 480), crop);
  assert.deepEqual(cropBounds(capturePoint(-5, -5, rect), capturePoint(450, 350, rect), 800, 480),
    { x: 0, y: 0, width: 800, height: 480 });
});

test("captured region descriptions follow the attachment and disappear when removed", () => {
  const text = "调整这里";
  const source = "网页框选 · sketch.png · example.org";
  assert.equal(composeComposerPrompt({ text, browserSources: [undefined, source] }), text + "\n\n[网页引用 · " + source + "]");
  assert.equal(composeComposerPrompt({ text, browserSources: [undefined] }), text);
});

test("page, element and selection references stay as removable chips before and after sending", async () => {
  const { emptyAgentDraft, addBrowserReference } = await import("../panels/agent-draft.ts");
  const { parseUserBubbleContent, splitBrowserReferences, copyableBrowserText } = await import("./composer-syntax.ts");
  const { isAgentDraftEmpty, createComposerDraftCache } = await import("../panels/draft-cache.ts");
  const { referenceLabel } = await import("../../packages/agent/browser/references.ts");
  const original = { ...emptyAgentDraft(), text: "帮我看看" };
  let draft = original;
  for (const source of ["page", "element", "selection"]) {
    const ref = { kind: "browser", source, label: referenceLabel('标题 "[]"\n@伙伴 ' + "正文".repeat(200)),
      id: "bref_" + crypto.randomUUID(), host: "studio.example" };
    draft = addBrowserReference(draft, ref);
    assert.equal(addBrowserReference(draft, ref), draft);
    assert.equal(draft.text, original.text);
    assert.equal(draft.attachments.length, 0);
    assert.ok(!isAgentDraftEmpty({ ...draft, text: "" }));
  }
  const data = new Map();
  const storage = { getItem: k => data.get(k), setItem: (k,v) => data.set(k,v), removeItem: k => data.delete(k) };
  const cache = createComposerDraftCache({ storage, debounceMs: 0 });
  cache.set("partner:chat", draft);
  cache.flush();
  const restored = createComposerDraftCache({ storage }).get("partner:chat");
  assert.deepEqual(restored.contextRefs, draft.contextRefs);
  const prompt = composeComposerPrompt(restored);
  assert.match(prompt, /内置浏览器引用·元素 browser_snapshot\(tabId="bref_/);
  assert.doesNotMatch(prompt, /@伙伴|页面正文摘录|https:\/\//);
  const { body, directives } = parseUserBubbleContent(prompt);
  assert.equal(body, original.text);
  assert.equal(directives.length, 3);
  assert.deepEqual(splitBrowserReferences(prompt), { body: original.text, refs: draft.contextRefs });
  assert.doesNotMatch(copyableBrowserText(prompt), /bref_|browser_snapshot/);
  assert.match(copyableBrowserText(prompt), /studio\.example/);
  assert.equal(splitBrowserReferences("[内置浏览器引用·网页 example]").body, "[内置浏览器引用·网页 example]");
  for (const item of directives) {
    assert.equal(item.kind, "browser");
    assert.doesNotMatch(item.label + item.raw, /bref_|browser_snapshot/);
  }
  assert.equal(composeComposerPrompt({ ...draft, contextRefs: [] }), original.text);
});
