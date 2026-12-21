import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { readDeskCss } from "./read-desk-css.mjs";
import test from "node:test";
import {
  DEFAULT_PIN_BOTTOM_THRESHOLD,
  applyProgrammaticPin,
  applyScrollEvent,
  applyUnpin,
  createConversationScrollState,
  distanceFromBottom,
  isNearBottom,
} from "./conversation-stream-scroll.ts";

test("conversation stream starts pinned to bottom by default", () => {
  const state = createConversationScrollState();
  assert.equal(state.pinned, true);
  assert.equal(state.scrollingToBottom, false);
});

test("keeps stream pinned when async history loads or content grows without upward scroll", () => {
  // Initial render with short fallback content before async matter xray arrives.
  let state = createConversationScrollState();
  state = applyProgrammaticPin(state, { scrollTop: 0, scrollHeight: 320, clientHeight: 600 });
  assert.equal(state.pinned, true);

  // Async xray arrives and expands scrollHeight drastically before the next snap.
  state = applyScrollEvent(state, { scrollTop: 0, scrollHeight: 4200, clientHeight: 600 });
  assert.equal(state.pinned, true, "content growth alone must never falsely unpin");

  // Snap to bottom succeeds.
  state = applyProgrammaticPin(state, { scrollTop: 3600, scrollHeight: 4200, clientHeight: 600 });
  assert.equal(state.pinned, true);

  // Composer expands / viewport shrinks slightly while pinned at bottom.
  state = applyScrollEvent(state, { scrollTop: 3600, scrollHeight: 4200, clientHeight: 500 });
  assert.equal(state.pinned, true, "viewport shrink without upward scroll keeps pin");
});

test("keeps the bottom pin when an automatic scroll reports the same off-bottom position", () => {
  // Measuring newly visible history after the scroll write can increase the
  // measured extent before the browser delivers the queued scroll event.
  const afterSnap = { scrollTop: 12000, scrollHeight: 12880, clientHeight: 600 };
  const state = applyProgrammaticPin(createConversationScrollState(), afterSnap);
  assert.equal(applyScrollEvent(state, afterSnap).pinned, true);
});

test("keeps following the latest message when viewport growth clamps to the old content bottom", () => {
  const state = applyProgrammaticPin(
    createConversationScrollState(),
    { scrollTop: 20526, scrollHeight: 20796, clientHeight: 270 },
  );

  // The approval panel collapses and the browser clamps to 20796 - 530.
  // By the time the event arrives, the last reply has also grown by 537px.
  const afterResize = { scrollTop: 20266, scrollHeight: 21333, clientHeight: 530 };
  assert.equal(applyScrollEvent(state, afterResize).pinned, true);

  const afterUserScroll = { ...afterResize, scrollTop: 20146 };
  assert.equal(applyScrollEvent(state, afterUserScroll).pinned, false);
});

test("immediately unpins when user scrolls upward, even if content grew in the same frame", () => {
  let state = createConversationScrollState();
  state = applyProgrammaticPin(state, { scrollTop: 2400, scrollHeight: 3000, clientHeight: 600 });

  // User scrolls up by 120px while streaming adds 80px to scrollHeight.
  state = applyScrollEvent(state, { scrollTop: 2280, scrollHeight: 3080, clientHeight: 600 });
  assert.equal(state.pinned, false);
  assert.equal(state.scrollingToBottom, false);

  // Further streaming while reading history must stay unpinned.
  state = applyScrollEvent(state, { scrollTop: 2280, scrollHeight: 3400, clientHeight: 600 });
  assert.equal(state.pinned, false);
});

test("re-pins once user scrolls back within bottom threshold", () => {
  let state = createConversationScrollState(false);
  state = applyScrollEvent(state, { scrollTop: 1000, scrollHeight: 3000, clientHeight: 600 });
  assert.equal(state.pinned, false);

  const nearTop = 3000 - 600 - (DEFAULT_PIN_BOTTOM_THRESHOLD - 10);
  state = applyScrollEvent(state, { scrollTop: nearTop, scrollHeight: 3000, clientHeight: 600 });
  assert.equal(state.pinned, true);
  assert.equal(state.scrollingToBottom, false);
});

test("protects programmatic smooth scroll toward bottom until arrival or upward interruption", () => {
  let state = createConversationScrollState(false);
  // Start smooth scroll from scrolled-up position.
  state = applyProgrammaticPin(state, { scrollTop: 400, scrollHeight: 3000, clientHeight: 600 }, true);
  assert.equal(state.pinned, true);
  assert.equal(state.scrollingToBottom, true);

  // Intermediate downward frame still far from bottom stays pinned.
  state = applyScrollEvent(state, { scrollTop: 1500, scrollHeight: 3000, clientHeight: 600 });
  assert.equal(state.pinned, true);
  assert.equal(state.scrollingToBottom, true);

  // Reaching bottom finishes smooth scroll cleanly.
  state = applyScrollEvent(state, { scrollTop: 2390, scrollHeight: 3000, clientHeight: 600 });
  assert.equal(state.pinned, true);
  assert.equal(state.scrollingToBottom, false);

  // Upward gesture mid-smooth-scroll immediately yields to the user.
  state = applyProgrammaticPin(state, { scrollTop: 400, scrollHeight: 3000, clientHeight: 600 }, true);
  state = applyScrollEvent(state, { scrollTop: 900, scrollHeight: 3000, clientHeight: 600 });
  state = applyScrollEvent(state, { scrollTop: 820, scrollHeight: 3000, clientHeight: 600 });
  assert.equal(state.pinned, false);
  assert.equal(state.scrollingToBottom, false);
});

test("applyUnpin releases auto-scroll when jumping to an earlier search hit", () => {
  let state = createConversationScrollState(true);
  state = applyProgrammaticPin(state, { scrollTop: 2400, scrollHeight: 3000, clientHeight: 600 });
  state = applyUnpin(state, { scrollTop: 2400, scrollHeight: 3000, clientHeight: 600 });
  assert.equal(state.pinned, false);
  assert.equal(distanceFromBottom({ scrollTop: 2400, scrollHeight: 3000, clientHeight: 600 }), 0);
  assert.equal(isNearBottom({ scrollTop: 100, scrollHeight: 3000, clientHeight: 600 }), false);
});

test("task and chat conversation views share unified collapsed-by-default ConversationSidebar and wire stream auto-scroll", () => {
  const sidebarSource = readFileSync(join(import.meta.dirname, "ConversationSidebar.tsx"), "utf8");
  assert.match(sidebarSource, /const \[open, setOpenState\] = useState\(false\);/);

  const matterSource = readFileSync(join(import.meta.dirname, "MatterXrayView.tsx"), "utf8");
  assert.match(matterSource, /useConversationSidebar\(/);
  assert.doesNotMatch(matterSource, /keyline\.paperclip\.taskRailOpen/);
  assert.match(matterSource, /taskSidebar\.setOpen\(false\);/);
  assert.match(matterSource, /<ConversationSidebar\b/);
  assert.match(matterSource, /useConversationBrowserExtension\(/);
  assert.match(matterSource, /useConversationStreamScroll\(/);

  const workspaceSource = readFileSync(join(import.meta.dirname, "AgentWorkspaceWindow.tsx"), "utf8");
  assert.match(workspaceSource, /const \[docSidebarOpen, setDocSidebarOpen\] = useState<boolean>\(false\);/);
  assert.doesNotMatch(workspaceSource, /keyline\.paperclip\.docSidebar/);
  assert.match(workspaceSource, /<ConversationSidebar\b/);
  assert.match(workspaceSource, /useConversationBrowserExtension\(/);
  assert.doesNotMatch(workspaceSource, /(?<!\.)section === "browser"/);
  assert.doesNotMatch(workspaceSource, /<NavIcon kind="browser"/);
  assert.match(workspaceSource, /useConversationStreamScroll\(/);
  assert.match(workspaceSource, /<ScrollToBottomButton\s+onClick=/);
  assert.match(matterSource, /<ScrollToBottomButton\s+onClick=/);

  const viewsSource = readFileSync(join(import.meta.dirname, "PaperclipViews.tsx"), "utf8");
  assert.match(viewsSource, /activePage === "browser"/);
  assert.match(viewsSource, /<BrowserSettings\s*\/>/);
});

test("scroll-to-bottom down arrow button is unified and styled as a circular control", () => {
  const buttonSource = readFileSync(join(import.meta.dirname, "ScrollToBottomButton.tsx"), "utf8");
  assert.match(buttonSource, /className="agent-latest"/);
  assert.match(buttonSource, /iconOnly/);
  assert.match(buttonSource, /<path d="M8 3\.5v9m-3\.5-3\.5L8 12\.5 11\.5 9" \/>/);

  const agentCss = readFileSync(join(import.meta.dirname, "agent.css"), "utf8");
  assert.match(
    agentCss,
    /\.keyline-button\.agent-latest\s*\{[^}]*border-radius:\s*var\(--keyline-radius-pill\)/,
  );

  const deskCss = readDeskCss(join(import.meta.dirname, "paperclip-desk.css"));
  assert.match(
    deskCss,
    /:root\[data-window="agent-workspace"\]\s+\.keyline-button\.agent-latest\s*\{[^}]*inline-size:\s*34px;[^}]*block-size:\s*34px;[^}]*border-radius:\s*var\(--keyline-radius-pill\)/,
  );
});
