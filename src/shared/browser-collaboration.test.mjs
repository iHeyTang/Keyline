import test from "node:test";
import { composeComposerPrompt } from "../../packages/agent/composer-commands.ts";
import assert from "node:assert/strict";
import { browserScopeId, canPresentBrowser, capturePoint, cropBounds, isConversationTab } from "./browser-collaboration.ts";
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
