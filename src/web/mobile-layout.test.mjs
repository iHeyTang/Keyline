import { chooseConversationDevice, invokeMobileDeviceWorkspace } from "./mobile/mobile-device-routing.ts";
import { cloudBridge } from "./cloud-bridge.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  formatMobileLocationHash,
  parseMobileLocationHash,
  personalFilesPage,
  useMobileNavigation,
} from "./mobile/mobile-navigation.ts";
import {
  shouldCloseMobileListRailOnClick,
  shouldCloseMobileNavOnClick,
} from "../shared/mobile-web.ts";
import { buildMatterThreadModel, filterToolsForSegmentWindow } from "../shared/matter-thread-order.ts";
import {
  formatAgentEngineSummary,
  normalizeEngineProviderLabel,
  selectSuggestedIndependentReviewer,
} from "../shared/partner-squad.ts";
import {
  canActOnReviewVerdict,
  isLegacyMigratableChannel,
  matchReviewForTimelineItem,
  mergeLearningReceipts,
  normalizeLearningReceipt,
} from "../shared/matter-review-learning.ts";
import {
  buildMobileCollaborationGroups,
  buildMobilePartnerRows,
  computeMobileSheetStatusBarColor,
  describeMobileMatterStatus,
  detectMobileInstallEnvironment,
  extractHandoffCodeFromText,
  extractLearningReceiptFromTimelineItem,
  filterMobileMatters,
  findChiefOfStaffAgent,
  formatMobileAgentEngineSummary,
  formatMobileBytes,
  formatMobileTime,
  isChiefOfStaffAgent,
  isLegacyLocalChannel,
  isMobileChannelUnread,
  mergePendingApprovals,
  mobileNewTaskDraftSlotId,
  normalizeMobileNewTaskProjectId,
  normalizeMobileRootTab,
  resolveAgentAvatarEmoji,
  sanitizeExternalHref,
} from "./mobile/mobile-helpers.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../..");

test("mobile Me keeps personal sharing and usage accessible and restores old team links to the member list", () => {
  for (const capabilities of [undefined, [], ["team_relay.v1"]]) {
    assert.equal(personalFilesPage(capabilities), undefined);
  }
  const shared = personalFilesPage(["personal_sharing.v1"]);
  assert.deepEqual(shared, { kind: "services", target: "personal-files" });

  const saved = globalThis.window;
  const root = { accountId: "alice", tab: "me", pages: [], picker: null, rootScrollY: 0 };
  const history = {
    state: { keylineMobile: root },
    replaceState(state) { this.state = state; },
    pushState(state) { this.state = state; },
  };
  let navigation;
  function Page() {
    navigation = useMobileNavigation(root.accountId, "me");
    return null;
  }
  try {
    globalThis.window = { history, scrollY: 48 };
    for (const page of [shared, { kind: "services" }, { kind: "teams", teamId: "lab" }]) {
      history.state = { keylineMobile: root };
      renderToStaticMarkup(createElement(Page));
      navigation.pushPage(page);
      renderToStaticMarkup(createElement(Page));
      assert.equal(navigation.location.tab, "me");
      assert.equal(navigation.location.rootScrollY, 48);
      const [{ key, ...restored }] = navigation.location.pages;
      assert.ok(key);
      assert.deepEqual(restored, page);
    }
    for (const legacy of [{ kind: "services" }, { kind: "teams", initialTab: "plan" }]) {
      history.state = { keylineMobile: { ...root, pages: [{ ...legacy, teamId: "lab", key: "saved" }] } };
      renderToStaticMarkup(createElement(Page));
      assert.deepEqual(navigation.location.pages, [{ kind: "teams", teamId: "lab", key: "saved" }]);
    }
    // Partners is a root route. Retired approvals, inbox and devices tabs resolve to Tasks.
    assert.equal(normalizeMobileRootTab("partners"), "partners");
    assert.equal(normalizeMobileRootTab("approvals"), "tasks");
    assert.equal(normalizeMobileRootTab("inbox"), "tasks");
    assert.equal(normalizeMobileRootTab("devices"), "tasks");
    assert.equal(normalizeMobileRootTab("me"), "me");
    assert.equal(normalizeMobileRootTab("unknown", "tasks"), "tasks");
    history.state = {
      keylineMobile: {
        accountId: "alice",
        tab: "partners",
        pages: [{ kind: "chat", target: { channelId: "ext:feishu:g1", title: "群" }, key: "c1" }],
        picker: null,
        rootScrollY: 12,
      },
    };
    renderToStaticMarkup(createElement(Page));
    assert.equal(navigation.location.tab, "partners");
    assert.equal(navigation.location.pages[0]?.kind, "chat");

    history.state = { keylineMobile: { accountId: "alice", tab: "tasks", pages: [], picker: null, rootScrollY: 0 } };
    renderToStaticMarkup(createElement(Page));
    navigation.pushPage({ kind: "external-channels" });
    renderToStaticMarkup(createElement(Page));
    assert.equal(navigation.location.tab, "tasks");
    assert.equal(navigation.location.pages[0]?.kind, "external-channels");
  } finally {
    if (saved === undefined) delete globalThis.window;
    else globalThis.window = saved;
  }
});

function makeElement({ classes = [], attrs = {}, tag = "button", parent = null } = {}) {
  const classSet = new Set(classes);
  const tagLower = tag.toLowerCase();
  const el = {
    tagName: tag.toUpperCase(),
    parentElement: parent,
    hasAttribute: (name) => Object.prototype.hasOwnProperty.call(attrs, name),
    getAttribute: (name) => (Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null),
    matches(selector) {
      return selector.split(",").some((raw) => {
        const part = raw.trim();
        if (!part) return false;
        const tokens = part.split(/\s+/);
        if (tokens.length > 1) {
          const leaf = tokens[tokens.length - 1];
          const ancestor = tokens.slice(0, -1).join(" ");
          return this.matches(leaf) && Boolean(this.parentElement?.closest(ancestor));
        }
        const attrMatch = part.match(/^\[([a-zA-Z0-9_-]+)(?:=['"]([^'"]+)['"])?\]$/);
        if (attrMatch) {
          const [, name, val] = attrMatch;
          if (!this.hasAttribute(name)) return false;
          return val === undefined || this.getAttribute(name) === val;
        }
        if (part.startsWith(".")) return classSet.has(part.slice(1));
        return part.toLowerCase() === tagLower;
      });
    },
    closest(selector) {
      let cur = this;
      while (cur) {
        if (cur.matches(selector)) return cur;
        cur = cur.parentElement;
      }
      return null;
    },
  };
  return el;
}

test("WebWorkbenchShell cleanly splits desktop 1:1 workbench and pure mobile PWA via lazy chunks", () => {
  const shellSrc = fs.readFileSync(path.join(repoRoot, "src/web/WebWorkbenchShell.tsx"), "utf8");
  const mainSrc = fs.readFileSync(path.join(repoRoot, "src/web/main.tsx"), "utf8");
  const mobileCss = fs.readFileSync(path.join(repoRoot, "src/web/mobile/mobile.css"), "utf8");
  const webHtml = fs.readFileSync(path.join(repoRoot, "web.html"), "utf8");

  assert.match(shellSrc, /lazy\(\(\)\s*=>\s*import\("\.\/DesktopWebWorkbench"\)/);
  assert.match(shellSrc, /lazy\(\(\)\s*=>\s*import\("\.\/mobile\/MobileWorkbenchApp"\)/);
  assert.match(shellSrc, /isMobileWeb\s*\?/);
  assert.doesNotMatch(shellSrc, /kl-web-mobile-fab/, "mobile PWA must not use floating desktop hamburger drawer hacks");

  // Desktop UI CSS must be deferred to DesktopWebWorkbench, not eagerly imported by main.tsx
  assert.doesNotMatch(mainSrc, /panel\.css/);
  assert.match(mainSrc, /tokens\.css/);

  // Mobile PWA matches Keyline desktop opaque paper aesthetic + fixes iOS 26 top blur
  const partnersSrc = fs.readFileSync(path.join(repoRoot, "src/web/mobile/MobilePartnersTab.tsx"), "utf8");
  const tasksSrc = fs.readFileSync(path.join(repoRoot, "src/web/mobile/MobileTasksTab.tsx"), "utf8");
  assert.match(partnersSrc, /PartnerAvatar/, "mobile partners list must reuse Desktop Mofli PartnerAvatar");
  assert.match(tasksSrc, /MatterStatusGlyph/, "mobile tasks list must reuse Desktop MatterStatusGlyph");
  const primitivesSrc = fs.readFileSync(path.join(repoRoot, "src/web/mobile/MobilePrimitives.tsx"), "utf8");
  const approvalsTabSrc = fs.readFileSync(path.join(repoRoot, "src/web/mobile/MobileApprovalsTab.tsx"), "utf8");
  const authGateSrc = fs.readFileSync(path.join(repoRoot, "src/web/WebAuthGate.tsx"), "utf8");
  const mobileAppSrc = fs.readFileSync(path.join(repoRoot, "src/web/mobile/MobileWorkbenchApp.tsx"), "utf8");
  const partnerAvatarCss = fs.readFileSync(path.join(repoRoot, "src/panels/partner-avatar.css"), "utf8");
  const themeRuntimeSrc = fs.readFileSync(path.join(repoRoot, "src/shared/theme-runtime.ts"), "utf8");
  assert.match(mobileCss, /\.m-tabbar\b/);
  assert.match(mobileCss, /\.m-tab-btn\.is-active\s*\{\s*color:\s*var\(--m-accent\);\s*\}/, "active tab must use the theme accent color");
  assert.doesNotMatch(mobileCss, /\.m-tab-btn\.is-active\s+\.m-tab-icon-wrap/, "active tab must never paint an icon-only pill background");
  assert.match(primitivesSrc, /TasksTabIcon[\s\S]*fill="currentColor"/, "active tab icons must render solid filled variants");
  assert.match(primitivesSrc, /setMetaThemeColorOverride/, "bottom sheet must sync iOS status bar theme-color with its backdrop scrim");
  assert.match(themeRuntimeSrc, /el\.remove\(\)/, "theme-runtime must remove static duplicate meta[name=theme-color] tags so iOS honors live updates");
  assert.match(mobileCss, /data-mobile-sheet-open="true"/, "root html/body must sync overscroll & status-bar color when a sheet is open");
  assert.match(partnerAvatarCss, /\.pp-mofli-avatar\s+\.pp-conv-dot[\s\S]*position:\s*absolute/, "PartnerAvatar dot must be self-contained position:absolute so busy avatars never squish");
  assert.match(partnerAvatarCss, /grid-template-rows:\s*100%/, "PartnerAvatar grid must lock row height so children cannot compress the Mofli canvas");
  assert.match(approvalsTabSrc, /MobileBottomSheet/, "Approvals tab must list compact rows and open details in a Bottom Sheet on demand");
  assert.match(approvalsTabSrc, /m-flat-list/, "Approvals tab must render a compact flat list instead of expanded detail cards");
  assert.match(authGateSrc, /showPreLoginInstallCard/, "Login gate must surface Add-to-Home-Screen guide before mobile browser users sign in");
  assert.match(authGateSrc, /redeemHandoffCode/, "Login gate must support 60s one-time handoff code sign-in");
  assert.doesNotMatch(mobileAppSrc, /MobileInstallBanner/, "Authenticated mobile workspace must not repeat the top install banner");
  assert.match(mobileCss, /\.m-navbar\b/);
  assert.match(mobileCss, /\.m-sheet\b/);
  assert.match(mobileCss, /\.m-pushed-page\b/);
  assert.match(mobileCss, /\.m-sheet-portal\s*\{[\s\S]*--m-surface-elevated/);
  assert.match(mobileCss, /--m-primary-bg:\s*var\(--pp-primary-bg,\s*#18191c\)/);
  assert.match(mobileCss, /html\[data-web-mobile-pwa="true"\]:not\(\[data-mobile-pushed="true"\]\)/);
  assert.doesNotMatch(mobileCss, /backdrop-filter\s*:/, "mobile navbar/tabbar must stay strictly opaque to prevent iOS 26 top blur");
  assert.match(mobileCss, /:where\(\.m-app,\s*\.m-sheet-portal\)\s*:where\(button/);
  assert.match(mobileCss, /env\(safe-area-inset-bottom/);
  assert.match(mobileCss, /env\(safe-area-inset-top/);
  // Keep the offset and the height on the same fixed surface. Height alone
  // would put the whole task above the keyboard-panned iOS visual viewport.
  const shellCss = fs.readFileSync(path.join(repoRoot, "src/web/web-shell.css"), "utf8");
  assert.match(shellSrc, /if \(isMobileWeb\) return bindMobileViewport\(\)/);
  assert.match(mobileCss, /\.m-pushed-page,\s*\.m-sheet-portal\s*\{[^}]*inset:\s*var\(--m-vv-top[^}]*height:\s*var\(--m-vvh/);
  assert.match(shellCss, /\.kl-web-auth-page\s*\{[^}]*inset:\s*var\(--m-vv-top[^}]*height:\s*var\(--m-vvh/);
  assert.match(mobileCss, /font-size:\s*16px/);
  assert.match(webHtml, /interactive-widget=resizes-content/);
});

test("mobile navigation reserves the same safe area as the root flow and keeps full-height touch targets", () => {
  const css = fs.readFileSync(path.join(repoRoot, "src/web/mobile/mobile.css"), "utf8");
  assert.match(css, /--m-navbar-h:\s*44px;/);
  assert.match(css, /--m-navbar-total:\s*calc\(var\(--m-navbar-h\) \+ env\(safe-area-inset-top, 0px\)\);/);
  assert.match(css, /\.m-navbar\s*\{[^}]*min-height:\s*var\(--m-navbar-total\)/);
  assert.match(css, /\.m-root-body\s*\{[^}]*padding-top:\s*var\(--m-navbar-total\)/);
  assert.match(css, /\.m-nav-icon-btn\s*\{[^}]*min-width:\s*var\(--m-navbar-h\);[^}]*height:\s*var\(--m-navbar-h\)/);
  assert.match(css, /\.m-nav-back-btn\s*\{[^}]*min-height:\s*var\(--m-navbar-h\)/);
  assert.doesNotMatch(css, /env\(safe-area-inset-top, 0px\)\s*\+\s*\d+px/, "standalone mode must not add a second top inset");
});

test("mobile task detail and partner chat auto-scroll to the bottom on open and hydration", () => {
  const matterDetailSrc = fs.readFileSync(path.join(repoRoot, "src/web/mobile/MobileMatterDetail.tsx"), "utf8");
  const partnerChatSrc = fs.readFileSync(path.join(repoRoot, "src/web/mobile/MobilePartnerChat.tsx"), "utf8");
  const mobileAppSrc = fs.readFileSync(path.join(repoRoot, "src/web/mobile/MobileWorkbenchApp.tsx"), "utf8");
  const mobileCss = fs.readFileSync(path.join(repoRoot, "src/web/mobile/mobile.css"), "utf8");

  const historySrc = fs.readFileSync(path.join(repoRoot, "src/web/mobile/mobile-conversation-history.tsx"), "utf8");
  assert.match(historySrc, /scroll\.streamRef\(element\)/);
  assert.match(historySrc, /scroll\.handleScroll\(event\)/);

  // MobileMatterDetail uses the shared conversation stream auto-scroll controller
  assert.match(matterDetailSrc, /useConversationStreamScroll\(/);
  assert.match(matterDetailSrc, /resetKey:\s*`\$\{taskId\}:\$\{tab\}:\$\{isThreadReady \? "ready" : "loading"\}`/);
  assert.match(matterDetailSrc, /ref=\{setThreadStreamRef\}/);
  assert.match(matterDetailSrc, /history\.setStream\(el\)/);
  assert.match(matterDetailSrc, /ref=\{threadScroll\.contentRef\}/);
  assert.match(matterDetailSrc, /onScroll=\{history\.handleScroll\}/);
  assert.match(matterDetailSrc, /threadScroll\.showLatest && \(\s*<MobileScrollToBottomButton\b/);
  assert.match(matterDetailSrc, /threadScroll\.scrollToBottom\("instant"\)/);

  // Pending approvals render at the bottom of the task thread so auto-scrolling to bottom reveals them
  const entriesIdx = matterDetailSrc.indexOf("interleavedItems.map");
  const approvalsIdx = matterDetailSrc.indexOf("<MobileApprovalDeck");
  assert.ok(entriesIdx !== -1 && approvalsIdx > entriesIdx, "pending task approvals must render at the bottom of the thread");

  // P2-2 & P2-8: Full lifecycle sheets, status strip, running deliveryMode toggle, and thread-only composer
  assert.match(matterDetailSrc, /shelveSheetOpen/);
  assert.match(matterDetailSrc, /renameSheetOpen/);
  assert.match(matterDetailSrc, /projectSheetOpen/);
  assert.doesNotMatch(matterDetailSrc, /ownerSheetOpen|更换负责伙伴/);
  assert.match(matterDetailSrc, /deleteSheetOpen/);
  assert.match(matterDetailSrc, /m-composer-state-strip/);
  assert.doesNotMatch(matterDetailSrc, /m-segmented-wrap/, "task detail defaults to thread stream without top segmented bar");
  assert.match(matterDetailSrc, /label=\{tr\("任务总览", "Overview"\)\}/, "overview entry lives in top-right menu");
  assert.match(matterDetailSrc, /label=\{tr\("交付物", "Deliverables"\)\}/, "deliverables entry lives in top-right menu");
  assert.match(matterDetailSrc, /runningSendModeToDeliveryMode\("insert"\)/, "running mobile task composer defaults to insert delivery");
  assert.doesNotMatch(matterDetailSrc, /runningSendMode=/, "mobile composer omits running send-mode selector");
  assert.match(matterDetailSrc, /<MobileUnifiedLiveBar/);
  assert.match(matterDetailSrc, /partitionMatterWikiReceipts/);
  assert.match(matterDetailSrc, /m-approval-sticky-bar/);
  assert.match(matterDetailSrc, /formatApprovalDisplayTitle\(primaryApproval/, "sticky approval bar must format approval title consistently");
  assert.match(matterDetailSrc, /approvalDeckRef\.current\?\.scrollIntoView\(\{\s*behavior:\s*"smooth",\s*block:\s*"start"\s*\}\)/);
  assert.doesNotMatch(mobileCss, /\.m-composer-mode-pill\s*\{/, "retired composer mode-pill CSS must be cleaned up");
  assert.doesNotMatch(mobileCss, /\.m-voice-trigger\s*\{/, "voice trigger must inherit unified composer control color and icon size");
  assert.doesNotMatch(mobileCss, /\.m-delivery-mode-bar\s*\{/, "retired delivery-mode-bar CSS must be cleaned up");
  assert.match(mobileCss, /\.m-msg-meta\.is-turn-head\s*>\s*strong\s*\{[^}]*text-overflow:\s*ellipsis/);
  assert.match(mobileCss, /\.m-msg-row\.is-user > \.m-message-foot\s*\{[^}]*align-self:\s*flex-end/);
  assert.match(mobileCss, /\.m-exec-plan-rail\s*\{/);
  assert.match(mobileCss, /\.m-cross-engine-step\s*\{/);
  assert.match(mobileCss, /\.m-approval-details-fold\s*\{/);
  assert.match(mobileCss, /\.m-approval-sticky-bar\s*\{/);
  const threadExtrasSrc = fs.readFileSync(path.join(repoRoot, "src/web/mobile/MobileThreadExtras.tsx"), "utf8");
  assert.match(threadExtrasSrc, /createWikiDiffLoader\(/, "mobile wiki diff sheet must reuse shared createWikiDiffLoader");
  assert.match(threadExtrasSrc, /buildWikiDiffCacheKey\(/, "mobile wiki diff cache must key by project + path + revision ranges");
  assert.match(threadExtrasSrc, /buildWikiReceiptIdentityKey\(/, "mobile scoped rollback must bind to receipt identity key");
  assert.match(threadExtrasSrc, /isMatchingPendingRollbackConflict\(/, "mobile rollback conflict confirmation must validate receipt identity");
  assert.doesNotMatch(threadExtrasSrc, /useEffect\([\s\S]*?\[[^\]]*\bdiffBy(?:Path|Key)\b/, "diff state must never appear in diff-loading useEffect deps");
  assert.doesNotMatch(threadExtrasSrc, /subtitle=\{tr\("v\{seq\} · \{time\}",\s*"v\{seq\} · \{time\}",\s*\{\s*seq:\s*primary\.lastSeq/, "multi-file diff sheet subtitle must follow activeFile rather than fixed primary.lastSeq");
  assert.match(matterDetailSrc, /\{tab === "thread" && \(\s*(?:<>|<div[^>]*inert=\{anySheetOpen\}[^>]*>)[\s\S]*<MobileComposer/);

  // P2-3 & P2-7: New-task draft slot normalization & unread partner indicator
  const newTaskSrc = fs.readFileSync(path.join(repoRoot, "src/web/mobile/MobileNewTaskPage.tsx"), "utf8");
  const partnersTabSrc = fs.readFileSync(path.join(repoRoot, "src/web/mobile/MobilePartnersTab.tsx"), "utf8");
  const execTraceSrc = fs.readFileSync(path.join(repoRoot, "src/web/mobile/MobileExecutionTrace.tsx"), "utf8");
  assert.match(newTaskSrc, /normalizeMobileNewTaskProjectId/);
  assert.match(partnersTabSrc, /m-unread-dot/);
  assert.match(execTraceSrc, /runTraceCache/);
  assert.match(execTraceSrc, /tool_output/);
  assert.match(execTraceSrc, /buildRunExecutionTrace/);

  // MobilePartnerChat uses the same auto-scroll controller and keeps pending approvals at the bottom
  assert.match(partnerChatSrc, /useConversationStreamScroll\(/);
  assert.match(partnerChatSrc, /resetKey:\s*`\$\{target\.channelId\}:\$\{isChatReady \? "ready" : "loading"\}`/);
  assert.match(partnerChatSrc, /ref=\{setChatStream\}/);
  assert.match(partnerChatSrc, /history\.setStream\(element\)/);
  assert.match(partnerChatSrc, /ref=\{chatScroll\.contentRef\}/);
  assert.match(partnerChatSrc, /onScroll=\{history\.handleScroll\}/);
  assert.match(partnerChatSrc, /chatScroll\.showLatest && \(\s*<MobileScrollToBottomButton\b/);
  const activeRunsIdx = partnerChatSrc.indexOf("activeRuns.map((run) =>");
  const channelApprovalsIdx = partnerChatSrc.indexOf("<MobileApprovalDeck");
  assert.ok(activeRunsIdx !== -1 && channelApprovalsIdx > activeRunsIdx, "pending chat approvals must render at the bottom of the stream");

  // Each history entry owns its view so backing out reveals the same parent screen.
  assert.match(mobileAppSrc, /pages\.map\(\(page, index\) =>/);
  assert.match(mobileAppSrc, /<div key=\{page\.key\} hidden=\{!current\}>/);
  assert.match(mobileAppSrc, /<MobileMatterDetail\s+taskId=\{page\.taskId\}/);
  assert.match(mobileAppSrc, /<MobilePartnerChat\b[\s\S]*?target=\{resolveChatTarget\(page\.target\)\}/);

  // Stream stage & inner wrapper ensure ResizeObserver tracks content growth and floats the scroll-to-bottom button over the stream
  assert.match(mobileCss, /\.m-chat-stream-stage\s*\{[\s\S]*position:\s*relative;/);
  assert.match(mobileCss, /\.m-chat-stream-stage::before\s*\{[\s\S]*top:\s*0;/, "stream top keeps symmetric fade mask under header");
  assert.match(mobileCss, /\.m-chat-stream-stage::after\s*\{[\s\S]*bottom:\s*0;/, "stream bottom keeps fade mask above composer");
  assert.match(mobileCss, /\.m-chat-stream-inner\s*\{[\s\S]*flex-direction:\s*column;/);
  assert.match(mobileCss, /\.m-scroll-bottom-btn\s*\{[^}]*position:\s*absolute;[^}]*left:\s*50%;[^}]*bottom:\s*14px;[^}]*width:\s*38px;[^}]*height:\s*38px;/);

  // Turn head row hugs its content so the chevron sits right after the text, and idle composer collapses to a single compact pill
  assert.match(mobileCss, /\.m-msg-meta\.is-turn-head\s*\{[^}]*width:\s*fit-content;/);
  assert.match(mobileCss, /\.m-msg-meta\.is-turn-head\s+\.m-autowork-trigger\s*\{[^}]*flex:\s*0 1 auto;/);
  assert.match(mobileCss, /\.m-msg-meta\.is-turn-head\s+\.m-autowork-headline\s*\{[^}]*flex:\s*0 1 auto;/);
  assert.match(mobileCss, /\.m-composer-box\.is-compact\s*\{[^}]*grid-template-areas:\s*"attach input end";/);

  // Opening any matter always stays in the conversation thread by default (no auto-switch to deliverables tab on doc/artifact attention targets)
  assert.doesNotMatch(matterDetailSrc, /if\s*\(requestedDoc\)\s*\{\s*setTab\("deliverables"\)/);
  assert.doesNotMatch(matterDetailSrc, /target\.kind === "artifact" && tab !== "deliverables"/);
});

test("mobile closing card actions are centered and mobile pills define accent and error tones", () => {
  const cardsCss = fs.readFileSync(path.join(repoRoot, "src/web/mobile/mobile-cards.css"), "utf8");
  const mobileCss = fs.readFileSync(path.join(repoRoot, "src/web/mobile/mobile.css"), "utf8");

  assert.match(cardsCss, /\[data-action-group\]\s+button\.keyline-button:not\(\[data-icon-only\]\)\s*\{[^}]*justify-content:\s*center;[^}]*text-align:\s*center;/);
  assert.doesNotMatch(cardsCss, /\[data-action-group\][\s\S]*justify-content:\s*flex-start/);
  assert.doesNotMatch(cardsCss, /\[data-action-group\][\s\S]*text-align:\s*left/);
  assert.doesNotMatch(cardsCss, /\[data-action-kind="send"\]\s*>\s*svg\s*\{\s*display:\s*none;/);
  assert.match(mobileCss, /\.m-pill\.is-accent\s*\{/);
  assert.match(mobileCss, /\.m-pill\.is-error\s*\{/);
  assert.match(mobileCss, /\.m-sys-notice\s*\{/);
  assert.match(mobileCss, /\.m-md-disclosure\s*\{/);
  assert.match(mobileCss, /\.m-recovery-card\s*\{/);
  assert.match(mobileCss, /\.m-queue-dock\s*\{/);
  assert.match(mobileCss, /\.m-live-dock\s*\{/);
  assert.match(mobileCss, /\.m-approval-deck\s*\{/);
  assert.match(mobileCss, /\.m-ledger-wrap\s*\{/);
  assert.match(mobileCss, /\.m-origin-pill\s*\{/);

  // P1 A2UI & snippet mobile adaptations prevent fixed-column crush, drawer clipping, and iOS focus zoom
  assert.match(cardsCss, /\.a2ui-grid\[data-cols\]:not\(\[data-cols="auto"\]\)/);
  assert.match(cardsCss, /\.a2ui-drawer-backdrop\s*\{[^}]*position:\s*fixed;/);
  assert.match(cardsCss, /\.a2ui-select-trigger\)/);
  assert.match(cardsCss, /\.a2ui-choice-item\s*\{[^}]*min-height:\s*44px;/);
  assert.match(cardsCss, /\.a2ui-slider-input\s*\{[^}]*min-height:\s*44px;/);
  assert.match(cardsCss, /\.a2ui-json-path-copy\s*\{[^}]*opacity:\s*0\.85;/);
  assert.match(cardsCss, /\.a2ui-diff-side-table\s*\{[^}]*min-width:\s*520px;/);
  assert.match(cardsCss, /\.a2ui-codeblock-head\s+\.keyline-button:not\(\[data-icon-only\]\)/);
  assert.match(cardsCss, /\.agent-table-search\s*\{[^}]*font-size:\s*16px;/);
  assert.match(cardsCss, /\.agent-triage-group-select\s*\{[^}]*font-size:\s*16px;/);

  const tasksSrc = fs.readFileSync(path.join(repoRoot, "src/web/mobile/MobileTasksTab.tsx"), "utf8");
  assert.match(tasksSrc, /onOpenMatter\(matter\.task\.id,\s*attention\?\.target,\s*matter\.sourceDeviceId\)/, "mobile task rows must forward attention.target on tap");
});

test("filterMobileMatters partitions matters by interaction state, project, and search query", () => {
  const now = Date.now();
  const makeMatter = (overrides) => ({
    task: {
      id: overrides.id,
      title: overrides.title,
      text: overrides.text ?? "",
      status: overrides.status ?? "completed",
      projectId: overrides.projectId,
      createdAt: now - 10_000,
      updatedAt: now - 5_000,
    },
    ownerAgentId: overrides.ownerAgentId ?? "ag_1",
    collaboratorIds: [],
    matterPhase: overrides.matterPhase ?? "completed",
    disposition: overrides.disposition ?? "needs_action",
    lastDeliveredAt: overrides.lastDeliveredAt ?? now - 2_000,
    lastViewedAt: overrides.lastViewedAt,
    progressDone: 0,
    progressTotal: 0,
    bossSummary: overrides.bossSummary ?? "",
    pendingDecisionCount: overrides.pendingDecisionCount ?? 0,
    subtaskCount: 0,
    artifactCount: 0,
  });

  const matters = [
    makeMatter({ id: "m_appr", title: "Deploy Prod", pendingDecisionCount: 1, projectId: "p1", ownerAgentId: "ag_1" }),
    makeMatter({ id: "m_run", title: "Build Mobile PWA", status: "running", matterPhase: "running", disposition: "in_progress", projectId: "p1", ownerAgentId: "ag_2" }),
    makeMatter({ id: "m_done", title: "Audit Logs", disposition: "closed", projectId: "p2", ownerAgentId: "ag_1" }),
  ];

  const agentsById = new Map([
    ["ag_1", { id: "ag_1", name: "Alice" }],
    ["ag_2", { id: "ag_2", name: "Bob" }],
  ]);

  const allRes = filterMobileMatters({ matters, filter: "all", projectId: "all", query: "", agentsById });
  assert.equal(allRes.counts.all, 3);
  assert.equal(allRes.counts.my_turn, 1);
  assert.equal(allRes.counts.in_progress, 1);
  assert.equal(allRes.counts.closed, 1);
  assert.equal(allRes.items[0].task.id, "m_appr");

  const waiting = makeMatter({ id: "m_wait", title: "Shelved work", disposition: "waiting" });
  const withWaiting = filterMobileMatters({ matters: [waiting, ...matters], filter: "all", projectId: "all", query: "", agentsById });
  assert.deepEqual(withWaiting.items.map(({ task }) => task.id), ["m_appr", "m_run", "m_wait", "m_done"]);

  const projRes = filterMobileMatters({ matters, filter: "all", projectId: "p1", query: "", agentsById });
  assert.equal(projRes.items.length, 2);

  const searchRes = filterMobileMatters({ matters, filter: "all", projectId: "all", query: "bob", agentsById });
  assert.equal(searchRes.items.length, 1);
  assert.equal(searchRes.items[0].task.id, "m_run");

  const delivery = { ...matters[0], pendingDecisionCount: 0, latestDeliverable: { kind: "artifact", id: "file", name: "清单.xlsx" } };
  const byFile = filterMobileMatters({ matters: [delivery], filter: "all", projectId: "all", query: "清单", agentsById });
  assert.equal(byFile.items[0]?.task.id, delivery.task.id);
  const byDecision = filterMobileMatters({
    matters, filter: "my_turn", projectId: "all", query: "发给客户", agentsById,
    pendingApprovalsByMatter: new Map([["m_appr", { id: "ap", taskId: "m_appr", status: "pending", title: "是否发给客户" }]]),
  });
  assert.equal(byDecision.items[0]?.task.id, "m_appr");

  const statusAppr = describeMobileMatterStatus(matters[0], 1);
  assert.equal(statusAppr.state, "awaiting_approval");
  assert.equal(statusAppr.tone, "warn");

  // P2-3: automated runs fold out of primary list until searched or userIntervened
  const autoMatter = {
    ...makeMatter({ id: "m_auto", title: "Hourly Digest", ownerAgentId: "ag_1" }),
    task: {
      ...makeMatter({ id: "m_auto", title: "Hourly Digest", ownerAgentId: "ag_1" }).task,
      scheduleId: "sched-hourly",
      automationSource: { kind: "schedule", ruleId: "sched-hourly" },
    },
  };
  const foldedRes = filterMobileMatters({ matters: [...matters, autoMatter], filter: "all", projectId: "all", query: "", agentsById });
  assert.equal(foldedRes.items.length, 3);
  assert.equal(foldedRes.automatedItems.length, 1);
  assert.equal(foldedRes.automatedItems[0].task.id, "m_auto");
  const searchedAuto = filterMobileMatters({ matters: [...matters, autoMatter], filter: "all", projectId: "all", query: "hourly", agentsById });
  assert.equal(searchedAuto.items.length, 1);
  assert.equal(searchedAuto.automatedItems.length, 0);
  assert.equal(normalizeMobileNewTaskProjectId("all"), undefined);
  assert.equal(normalizeMobileNewTaskProjectId("unassigned"), undefined);
  assert.equal(normalizeMobileNewTaskProjectId("p1"), "p1");
});

test("mergePendingApprovals deduplicates bridge and bundle records and drops non-pending entries", () => {
  const merged = mergePendingApprovals(
    [
      { id: "ap_1", channelId: "c1", agentId: "a1", actionKind: "destructive_command", title: "rm", detail: {}, status: "pending", createdAt: 100 },
      { id: "ap_2", channelId: "c1", agentId: "a1", actionKind: "plan_approval", title: "plan", detail: {}, status: "approved", createdAt: 200 },
    ],
    [
      { approvalId: "ap_1", channelId: "c1", agentId: "a1", actionKind: "destructive_command", title: "rm live", detail: {}, status: "pending", createdAt: 150 },
      { approvalId: "ap_3", channelId: "c2", agentId: "a2", actionKind: "external_send", title: "send", detail: {}, status: "pending", createdAt: 300 },
    ],
  );

  assert.equal(merged.length, 2);
  assert.equal(merged[0].id, "ap_3");
  assert.equal(merged[1].id, "ap_1");
});

test("buildMobilePartnerRows prioritizes pending approvals and active runs", () => {
  const agents = [
    { id: "a_idle", slug: "idle", name: "Idle Bot", description: "", avatar: { icon: "bot" }, runtimeProviderId: "p", systemPrompt: "", workspacePolicy: "workspace", skillIds: [], extensionIds: [], mcpPolicy: {}, memoryMode: "auto", maxConcurrency: 1, isBuiltin: false, archived: false, createdAt: 1, updatedAt: 100 },
    { id: "a_busy", slug: "busy", name: "Busy Bot", description: "", avatar: { icon: "🤖" }, runtimeProviderId: "p", systemPrompt: "", workspacePolicy: "workspace", skillIds: [], extensionIds: [], mcpPolicy: {}, memoryMode: "auto", maxConcurrency: 1, isBuiltin: false, archived: false, createdAt: 1, updatedAt: 50 },
    { id: "a_appr", slug: "appr", name: "Approval Bot", description: "", avatar: { icon: "spark" }, runtimeProviderId: "p", systemPrompt: "", workspacePolicy: "workspace", skillIds: [], extensionIds: [], mcpPolicy: {}, memoryMode: "auto", maxConcurrency: 1, isBuiltin: false, archived: false, createdAt: 1, updatedAt: 10 },
  ];
  const channels = [
    { id: "ch_idle", kind: "direct", title: "Idle", primaryAgentId: "a_idle", archived: false, lastActivityAt: 100 },
    { id: "ch_busy", kind: "direct", title: "Busy", primaryAgentId: "a_busy", archived: false, lastActivityAt: 50 },
    { id: "ch_appr", kind: "direct", title: "Appr", primaryAgentId: "a_appr", archived: false, lastActivityAt: 10 },
  ];
  const approvals = [
    { id: "ap1", channelId: "ch_appr", agentId: "a_appr", actionKind: "destructive_command", title: "cmd", detail: {}, status: "pending", createdAt: 99 },
  ];
  const liveRuns = [
    { id: "r1", channelId: "ch_busy", agentId: "a_busy", phase: "answer", kind: "chat", startedAt: 80 },
  ];

  const res = buildMobilePartnerRows({
    agents,
    channels,
    approvals,
    liveRuns,
    activeAsyncCommands: [],
  });

  assert.deepEqual(res.partners.map((p) => p.agent.id), ["a_appr", "a_busy", "a_idle"]);
  assert.equal(res.partners[0].hasUnread, false);
  assert.equal(isMobileChannelUnread({ lastReplyAt: 200, lastViewedAt: 100 }), true);
  assert.equal(isMobileChannelUnread({ lastReplyAt: 200, lastViewedAt: 200 }), false);
  assert.equal(resolveAgentAvatarEmoji(agents[0]), undefined);
  assert.equal(resolveAgentAvatarEmoji(agents[1]), "🤖");
  assert.equal(resolveAgentAvatarEmoji(agents[2]), undefined);
});

test("mobile formatting and URL sanitization helpers handle edge cases safely", () => {
  const now = new Date("2026-12-18T14:30:00+08:00").getTime();
  assert.ok(formatMobileTime(now - 5_000, now).length > 0);
  assert.equal(formatMobileBytes(512), "512 B");
  assert.equal(formatMobileBytes(2048), "2.0 KB");
  assert.equal(sanitizeExternalHref("https://example.com/docs"), "https://example.com/docs");
  assert.equal(sanitizeExternalHref("javascript:alert(1)"), null);
  assert.equal(computeMobileSheetStatusBarColor("#ffffff", false), "#a4a5a6");
  assert.equal(computeMobileSheetStatusBarColor("#1c1c1e", true), "#0d0d0e");
  assert.equal(computeMobileSheetStatusBarColor("#f7f4ee", false), "#9f9e9c");
  assert.equal(detectMobileInstallEnvironment("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1", true), "standalone");
  assert.equal(detectMobileInstallEnvironment("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.50", false), "in_app_browser");
  assert.equal(detectMobileInstallEnvironment("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1", false), "ios_safari");
  assert.equal(detectMobileInstallEnvironment("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/130.0.0.0 Mobile/15E148 Safari/604.1", false), "ios_other");
  assert.equal(detectMobileInstallEnvironment("Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36", false), "android_browser");
  assert.equal(extractHandoffCodeFromText("KL-A7K9-M4P2"), "KL-A7K9-M4P2");
  assert.equal(extractHandoffCodeFromText("  kl a7k9 m4p2  "), "KL-A7K9-M4P2");
  assert.equal(extractHandoffCodeFromText("A7K9M4P2"), "KL-A7K9-M4P2");
  assert.equal(extractHandoffCodeFromText("口令：KL-A7K9-M4P2（60秒内有效）"), "KL-A7K9-M4P2");
  assert.equal(extractHandoffCodeFromText("not-a-code"), null);
});

test("legacy shared mobile drawer helpers remain intact for desktop components", () => {
  const sidebar = makeElement({ tag: "aside", classes: ["pp-sidebar"] });
  const navTasks = makeElement({ tag: "button", classes: ["pp-nav-item"], parent: sidebar });
  const orgTrigger = makeElement({
    tag: "button",
    classes: ["pp-org-switcher-btn"],
    attrs: { "aria-expanded": "false" },
    parent: sidebar,
  });
  assert.equal(shouldCloseMobileNavOnClick(navTasks), true);
  assert.equal(shouldCloseMobileNavOnClick(orgTrigger), false);

  const pane = makeElement({ tag: "aside", classes: ["pp-list-rail-pane"] });
  const railItem = makeElement({ tag: "button", classes: ["pp-rail-item"], parent: pane });
  const searchInput = makeElement({ tag: "input", parent: pane });
  assert.equal(shouldCloseMobileListRailOnClick(railItem), true);
  assert.equal(shouldCloseMobileListRailOnClick(searchInput), false);
});

test("paged matter mid-turn steer buckets mediaTools chronologically without leaking later media into earlier segments", () => {
  const matter = {
    task: {
      id: "matter-paged-steer",
      title: "中途插话生图测试",
      text: "帮我先做一张草图，再做一张终稿",
      status: "completed",
      createdAt: 1_000,
      updatedAt: 10_000,
      finishedAt: 10_000,
      result: { text: "两张图都已生成。" },
    },
    ownerAgentId: "ag-1",
    collaboratorIds: [],
    matterPhase: "completed",
    disposition: "needs_action",
    progressDone: 0,
    progressTotal: 0,
    bossSummary: "",
    pendingDecisionCount: 0,
    subtaskCount: 0,
    artifactCount: 0,
  };
  const rootRunSummary = {
    runId: "run-paged-steer-1",
    taskId: matter.task.id,
    agentId: "ag-1",
    status: "completed",
    startedAt: 1_000,
    updatedAt: 10_000,
    finishedAt: 10_000,
    traceCount: 3,
    tools: [],
    thinking: [
      { ordinal: 1, detail: "先构思第一版", startedAt: 1_500, finishedAt: 2_000 },
      { ordinal: 2, detail: "收到中途补充指令，改画夜景", startedAt: 6_000, finishedAt: 6_500 },
    ],
    mediaTools: [
      {
        id: "img-after-steer",
        name: "mcp__keyline__keyline_generate_image",
        input: JSON.stringify({ prompt: "夜景终稿", model: "seedream-5.5" }),
        output: JSON.stringify({ model: "seedream-5.5", artifact: { id: "art-night", name: "night.png", mimeType: "image/png", size: 100 } }),
        status: "completed",
        startedAt: 7_000,
        finishedAt: 8_000,
      },
    ],
    cliLogCount: 0,
  };
  const timeline = [
    {
      id: "ev-steer-1",
      kind: "mail",
      subKind: "boss_instruction",
      at: 5_000,
      taskId: matter.task.id,
      title: "中途指令",
      body: "改成夜景吧",
      metadata: { deliveryMode: "steer" },
    },
  ];
  const model = buildMatterThreadModel({ matter, timeline, rootRunSummary });
  const priorSeg = model.entries.find((e) => e.kind === "run_segment");
  const rootReport = model.entries.find((e) => e.kind === "root_report");
  assert.ok(priorSeg && priorSeg.kind === "run_segment", "Expected pre-steer segment");
  assert.ok(rootReport && rootReport.kind === "root_report", "Expected root_report tail segment");
  assert.equal(priorSeg.segment.mediaTools, undefined, "Later image must NOT appear in pre-steer segment");
  assert.deepEqual(priorSeg.segment.window, { untilAt: 5_000, isTail: false });
  assert.equal(rootReport.runSegment?.mediaTools?.length, 1, "Later image must appear only in post-steer tail segment");
  assert.equal(rootReport.runSegment?.mediaTools?.[0]?.id, "img-after-steer");
  assert.deepEqual(rootReport.runSegment?.window, { afterAt: 5_000, isTail: true });

  // Filtering full-run RPC tools by each segment's window prevents cross-segment leakage on expand
  const fullRpcTools = [
    { id: "early-tool", name: "read_file", status: "completed", startedAt: 2_000, finishedAt: 2_500 },
    rootRunSummary.mediaTools[0],
  ];
  assert.deepEqual(
    filterToolsForSegmentWindow(fullRpcTools, priorSeg.segment.window).map((t) => t.id),
    ["early-tool"],
  );
  assert.deepEqual(
    filterToolsForSegmentWindow(fullRpcTools, rootReport.runSegment?.window).map((t) => t.id),
    ["img-after-steer"],
  );

  // Two mid-turn steers on a paged summary (tools=[], thinking=[], traceStepTimes populated):
  // ordinary tools between steers must produce their own intermediate run_segment with exact traceCount so nothing vanishes!
  const pagedTwoSteerRun = {
    runId: "run-paged-two-steers",
    taskId: matter.task.id,
    agentId: "ag-1",
    status: "completed",
    startedAt: 1_000,
    updatedAt: 10_000,
    finishedAt: 10_000,
    traceCount: 3,
    traceStepTimes: [1_500, 3_500, 7_000],
    tools: [],
    thinking: [],
    mediaTools: [rootRunSummary.mediaTools[0]],
    cliLogCount: 0,
  };
  const twoSteerTimeline = [
    {
      id: "ev-steer-a",
      kind: "mail",
      subKind: "boss_instruction",
      at: 2_500,
      taskId: matter.task.id,
      title: "插话 1",
      body: "先查一下资料",
      metadata: { deliveryMode: "steer" },
    },
    {
      id: "ev-steer-b",
      kind: "mail",
      subKind: "boss_instruction",
      at: 5_000,
      taskId: matter.task.id,
      title: "插话 2",
      body: "现在开始画夜景",
      metadata: { deliveryMode: "steer" },
    },
  ];
  const twoSteerModel = buildMatterThreadModel({ matter, timeline: twoSteerTimeline, rootRunSummary: pagedTwoSteerRun });
  const twoSteerPriors = twoSteerModel.entries.filter((e) => e.kind === "run_segment");
  const twoSteerRoot = twoSteerModel.entries.find((e) => e.kind === "root_report");
  assert.equal(twoSteerPriors.length, 2, "Both pre-steer-1 and between-steer ordinary tool windows must emit run_segment entries");
  assert.deepEqual(twoSteerPriors[0].segment.window, { untilAt: 2_500, isTail: false });
  assert.equal(twoSteerPriors[0].segment.traceCount, 1);
  assert.deepEqual(twoSteerPriors[1].segment.window, { afterAt: 2_500, untilAt: 5_000, isTail: false });
  assert.equal(twoSteerPriors[1].segment.traceCount, 1);
  assert.deepEqual(twoSteerRoot.runSegment?.window, { afterAt: 5_000, isTail: true });
  assert.equal(twoSteerRoot.runSegment?.traceCount, 1);
  assert.equal(twoSteerRoot.runSegment?.mediaTools?.[0]?.id, "img-after-steer");

  // Full RPC tools split across all 3 windows without losing the middle ordinary tool
  const threeWindowTools = [
    { id: "tool-win-0", name: "read_file", status: "completed", startedAt: 1_500, finishedAt: 1_800 },
    { id: "tool-win-1", name: "grep", status: "completed", startedAt: 3_500, finishedAt: 3_800 },
    rootRunSummary.mediaTools[0],
  ];
  assert.deepEqual(filterToolsForSegmentWindow(threeWindowTools, twoSteerPriors[0].segment.window).map((t) => t.id), ["tool-win-0"]);
  assert.deepEqual(filterToolsForSegmentWindow(threeWindowTools, twoSteerPriors[1].segment.window).map((t) => t.id), ["tool-win-1"]);
  assert.deepEqual(filterToolsForSegmentWindow(threeWindowTools, twoSteerRoot.runSegment?.window).map((t) => t.id), ["img-after-steer"]);

  // Also verify Desktop MatterXrayView, MobileMatterDetail, MobileExecutionTrace, and mobile.css wire segment traceCount/windows, sequence guards & warn contrast
  const xrayViewSrc = fs.readFileSync(path.join(repoRoot, "src/panels/MatterXrayView.tsx"), "utf8");
  const matterDetailSrc = fs.readFileSync(path.join(repoRoot, "src/web/mobile/MobileMatterDetail.tsx"), "utf8");
  const execTraceSrc = fs.readFileSync(path.join(repoRoot, "src/web/mobile/MobileExecutionTrace.tsx"), "utf8");
  const mobileCssSrc = fs.readFileSync(path.join(repoRoot, "src/web/mobile/mobile.css"), "utf8");
  assert.match(xrayViewSrc, /segment\.traceCount !== undefined/);
  assert.match(matterDetailSrc, /count:\s*segment\?\.traceCount !== undefined \? segment\.traceCount : run\?\.traceCount/);
  assert.match(matterDetailSrc, /<MobileExecutionTrace key=\{entry\.id\}/);
  assert.match(matterDetailSrc, /mediaTools:\s*segment\s*\?\s*segment\.mediaTools\s*:\s*run\?\.mediaTools/);
  assert.match(matterDetailSrc, /segmentWindow:\s*segment\?\.window/);
  assert.match(execTraceSrc, /filterToolsForSegmentWindow/);
  assert.match(execTraceSrc, /traceLoadSeqRef/);
  assert.match(execTraceSrc, /deferredReqSeqRef/);
  assert.match(execTraceSrc, /poll_unavailable/);
  assert.match(execTraceSrc, /download_expired/);
  assert.match(execTraceSrc, /auth_required/);
  assert.match(execTraceSrc, /not_found/);
  assert.match(execTraceSrc, /data-inline-glyph="true"/);
  assert.match(execTraceSrc, /m-media-inline-error/);
  assert.match(execTraceSrc, /MediaModelIcon/);
  assert.match(execTraceSrc, /showSubtitle\s*=\s*Boolean\(step\.subtitle && !\(inline && mediaMeta\)\)/);
  assert.match(execTraceSrc, /复制摘要/);
  assert.doesNotMatch(execTraceSrc, /m-media-artifact-btn|m-media-meta-line/);
  assert.match(mobileCssSrc, /\.m-trace-step \.m-pill\.is-warn\s*\{[^}]*#92400e/);
  assert.match(mobileCssSrc, /\.m-media-beats \.m-trace-step\[data-kind="media_gen"\] \.m-trace-tool-main\s*\{\s*flex-wrap:\s*nowrap;/);
  assert.match(mobileCssSrc, /--m-media-accent:/);
});

test("unified workstation v2 mobile helpers partition Chief, specialists, external messages, legacy chats, and parallel collaboration", () => {
  const chief = { id: "agent:coordinator", slug: "chief", name: "总管家", isSecretary: true, runtimeProviderId: "rt:claude", runtimeOverride: { model: "sonnet-4" }, archived: false, updatedAt: 100 };
  const coder = { id: "ag_code", slug: "coder", name: "研发专家", isSecretary: false, runtimeProviderId: "rt:codex", archived: false, updatedAt: 90 };
  const archived = { id: "ag_old", slug: "old", name: "归档", isSecretary: false, runtimeProviderId: "rt:pi", archived: true, updatedAt: 50 };

  assert.equal(isChiefOfStaffAgent(chief), true);
  assert.equal(isChiefOfStaffAgent({ id: "agent:general", isSecretary: false }), true);
  assert.equal(isChiefOfStaffAgent(coder), false);
  assert.equal(findChiefOfStaffAgent([coder, archived, chief])?.id, chief.id);
  assert.equal(findChiefOfStaffAgent([coder])?.id, coder.id);
  assert.equal(formatMobileAgentEngineSummary(chief), "Claude Code · sonnet-4");
  assert.equal(formatMobileAgentEngineSummary(coder), "Codex");
  assert.equal(mobileNewTaskDraftSlotId("proj-1", "ag_code"), "proj-1:ag_code");
  assert.equal(mobileNewTaskDraftSlotId("all", "ag_code"), "agent:ag_code");
  assert.equal(mobileNewTaskDraftSlotId("all", undefined), "");

  const channels = [
    { id: "channel:general", kind: "direct", title: "总管家", primaryAgentId: chief.id, archived: false, lastActivityAt: 100 },
    { id: "channel:ag_code", kind: "direct", title: "研发专家", primaryAgentId: coder.id, archived: false, lastActivityAt: 200, lastReplyAt: 200 },
    { id: "channel:topic:t1", kind: "direct", title: "旧话题", primaryAgentId: chief.id, archived: false, lastActivityAt: 300 },
    { id: "ext:feishu:g1", kind: "direct", title: "[飞书] 研发群", primaryAgentId: chief.id, archived: false, lastActivityAt: 400 },
    { id: "sidechat:m1", kind: "direct", title: "边聊", parentTaskId: "m1", archived: false, lastActivityAt: 500 },
  ];

  assert.equal(isLegacyLocalChannel(channels[0]), false, "empty core direct channel is not flagged as legacy chat");
  assert.equal(isLegacyLocalChannel(channels[1]), true, "non-empty direct channel is flagged as legacy chat");
  assert.equal(isLegacyLocalChannel(channels[2]), true, "topic channel is flagged as legacy chat");
  assert.equal(isLegacyLocalChannel(channels[3]), false, "ext:* channel is external, never legacy");
  assert.equal(isLegacyLocalChannel(channels[4]), false, "sidechat is never legacy");

  const rows = buildMobilePartnerRows({
    agents: [coder, archived, chief],
    channels,
    approvals: [],
    liveRuns: [],
    activeAsyncCommands: [],
    matters: [
      {
        task: { id: "m1", title: "开发任务", text: "", status: "running", ownerAgentId: coder.id, createdAt: 10, updatedAt: 20 },
        ownerAgentId: coder.id,
        collaboratorIds: [],
        matterPhase: "running",
        disposition: "in_progress",
        pendingDecisionCount: 0,
      },
    ],
  });
  assert.equal(rows.chiefPartner?.agent.id, chief.id);
  assert.deepEqual(rows.specialists.map((s) => s.agent.id), [coder.id]);
  assert.equal(rows.specialists[0].activeTaskCount, 1);
  assert.deepEqual(rows.externalChannels.map((c) => c.id), ["ext:feishu:g1"]);
  assert.deepEqual(rows.legacyLocalChannels.map((c) => c.id), ["channel:topic:t1", "channel:ag_code"]);

  const receipt = extractLearningReceiptFromTimelineItem({
    kind: "mail",
    subKind: "status",
    at: 1000,
    title: "已沉淀全局偏好：输出",
    body: "输出：保持精简",
    metadata: {
      learningReceipt: { id: "r1", scope: "global", scopeLabel: "全局偏好", key: "输出", summary: "输出：保持精简", createdAt: 1000 },
    },
  });
  assert.equal(receipt?.scope, "global");
  assert.equal(receipt?.key, "输出");

  const entries = [
    { kind: "timeline", id: "e-del", at: 100, item: { id: "i-del", kind: "mail", subKind: "delegate", taskId: "s1", title: "分工", body: "", at: 100, toAgentId: coder.id } },
    { kind: "timeline", id: "e-s1", at: 200, item: { id: "i-s1", kind: "subtask_event", subKind: "completed", taskId: "s1", fromAgentId: coder.id, title: "子步骤 1", body: "完成", at: 200, metadata: { taskKind: "subtask", status: "completed" } } },
    { kind: "timeline", id: "e-rev", at: 300, item: { id: "i-rev", kind: "subtask_event", subKind: "review_completed", taskId: "r1", fromAgentId: chief.id, title: "独立复核", body: "建议修正", at: 300, metadata: { taskKind: "review", status: "completed" } } },
  ];
  const presentations = new Map([
    ["i-del", { kind: "system_notice", icon: "branch", tone: "accent", label: "指派子步骤", displayAt: 100 }],
    ["i-s1", { kind: "agent_message", turnKind: "subtask", taskStatus: "completed" }],
    ["i-rev", { kind: "agent_message", turnKind: "review", taskStatus: "completed" }],
  ]);
  const collab = buildMobileCollaborationGroups({ entries, presentations });
  assert.equal(collab.groups.length, 1);
  assert.equal(collab.groups[0].anchorEntryId, "e-del");
  assert.equal(collab.foldedEntryIds.has("e-s1"), true);
  assert.equal(collab.foldedEntryIds.has("e-rev"), false, "review turns must never be folded into collaboration card");
  presentations.set("i-del", { kind: "hidden" });
  presentations.set("i-s1", { ...presentations.get("i-s1"), plannedSubtask: { instructions: "运行构建" } });
  const plannedCollab = buildMobileCollaborationGroups({ entries, presentations });
  assert.equal(plannedCollab.groups.length, 0, "planned subtasks have their own timeline nodes");

});

test("unified workstation v2 mobile RPCs, UI views, decomposed components, shared helpers, and design tokens are cleanly wired", () => {
  const storeSrc = fs.readFileSync(path.join(repoRoot, "src/web/mobile/mobile-workspace-store.ts"), "utf8");
  const partnersSrc = fs.readFileSync(path.join(repoRoot, "src/web/mobile/MobilePartnersTab.tsx"), "utf8");
  const detailSrc = fs.readFileSync(path.join(repoRoot, "src/web/mobile/MobileMatterDetail.tsx"), "utf8");
  const reviewCtrlSrc = fs.readFileSync(path.join(repoRoot, "src/web/mobile/MobileMatterReviewControls.tsx"), "utf8");
  const receiptRowSrc = fs.readFileSync(path.join(repoRoot, "src/web/mobile/MobileLearningReceiptRow.tsx"), "utf8");
  const collabRowSrc = fs.readFileSync(path.join(repoRoot, "src/web/mobile/MobileParallelCollabRow.tsx"), "utf8");
  const newTaskSrc = fs.readFileSync(path.join(repoRoot, "src/web/mobile/MobileNewTaskPage.tsx"), "utf8");
  const mobileAppSrc = fs.readFileSync(path.join(repoRoot, "src/web/mobile/MobileWorkbenchApp.tsx"), "utf8");
  const mobileCss = fs.readFileSync(path.join(repoRoot, "src/web/mobile/mobile.css"), "utf8");
  const v2Css = fs.readFileSync(path.join(repoRoot, "src/panels/styles/unified-workstation-v2.css"), "utf8");
  const xraySrc = fs.readFileSync(path.join(repoRoot, "src/panels/MatterXrayView.tsx"), "utf8");
  const reviewCardsSrc = fs.readFileSync(path.join(repoRoot, "src/panels/MatterReviewAndLearningCards.tsx"), "utf8");

  assert.match(storeSrc, /"matter_independent_verify"/);
  assert.match(storeSrc, /"matter_review_action"/);
  assert.match(storeSrc, /"workspace_migrate_legacy_chats"/);
  assert.match(storeSrc, /"memory_undo_learning_receipt"/);
  assert.match(storeSrc, /"agent_set_secretary"/);
  assert.match(storeSrc, /reconcileWorkstationApprovals/);
  assert.match(storeSrc, /已恢复原有记忆/);
  assert.match(storeSrc, /已撤销该条经验/);
  assert.match(storeSrc, /addEventListener\("learning-receipt"/);
  assert.match(storeSrc, /previousValue/);
  assert.match(storeSrc, /legacyMigratableChannelIds/);

  const primitivesSrc = fs.readFileSync(path.join(repoRoot, "src/web/mobile/MobilePrimitives.tsx"), "utf8");
  const execTraceSrc = fs.readFileSync(path.join(repoRoot, "src/web/mobile/MobileExecutionTrace.tsx"), "utf8");
  const liveDocksSrc = fs.readFileSync(path.join(repoRoot, "src/web/mobile/MobileLiveDocks.tsx"), "utf8");
  const overviewSrc = fs.readFileSync(path.join(repoRoot, "src/web/mobile/MobileMatterOverview.tsx"), "utf8");
  const tasksTabSrc = fs.readFileSync(path.join(repoRoot, "src/web/mobile/MobileTasksTab.tsx"), "utf8");
  const meTabSrc = fs.readFileSync(path.join(repoRoot, "src/web/mobile/MobileMeTab.tsx"), "utf8");
  const profileSheetSrc = fs.readFileSync(path.join(repoRoot, "src/web/mobile/MobilePartnerProfileSheet.tsx"), "utf8");
  const externalPageSrc = fs.readFileSync(path.join(repoRoot, "src/web/mobile/MobileExternalChannelsPage.tsx"), "utf8");
  const draftSrc = fs.readFileSync(path.join(repoRoot, "src/web/mobile/mobile-draft.ts"), "utf8");
  assert.match(primitivesSrc, /mobileSheetStack/);
  assert.match(primitivesSrc, /m-sheet-subtitle/);
  assert.match(primitivesSrc, /handleHeadTouchStart/);
  assert.match(primitivesSrc, /ExternalPlatformIcon/);
  assert.match(primitivesSrc, /MobileHomeSegmentSwitch/);
  assert.match(primitivesSrc, /m-tabbar-pill/);
  assert.match(primitivesSrc, /m-tab-create-btn/);
  assert.match(execTraceSrc, /presentation = "sheet"/);
  assert.match(execTraceSrc, /MobileBottomSheet/);
  assert.match(liveDocksSrc, /MobileBottomSheet/);
  assert.match(overviewSrc, /MobileBottomSheet/);
  assert.match(tasksTabSrc, /automatedSheetOpen/);
  assert.doesNotMatch(tasksTabSrc, /m-squad-strip|m-squad-avatar-chip/, "Tasks tab must not render the horizontal multi-partner squad wall");
  assert.doesNotMatch(tasksTabSrc, /m-nav-chief-btn|MobileChiefCommandSheet|PartnerAvatar/, "Tasks tab must not render Chief button in navbar or owner avatars on task rows");
  assert.doesNotMatch(tasksTabSrc, /m-ext-inbox-chip/, "External messages entry must live in Partners tab rather than Tasks tab");
  assert.match(tasksTabSrc, /m-task-filter-bar/);
  assert.match(tasksTabSrc, /inert=\{anySheetOpen\}/);
  assert.doesNotMatch(meTabSrc, /数字伙伴/);
  assert.match(profileSheetSrc, /MobileChiefCommandSheet/);
  assert.match(profileSheetSrc, /MobileChiefCommandContent/);
  assert.match(profileSheetSrc, /进入对话/);
  assert.match(profileSheetSrc, /归档历史私聊至任务/);
  assert.doesNotMatch(profileSheetSrc, /向首席发起任务|专精帮手|用 TA 发起任务|设为首席搭档|Set as Chief of Staff/);
  assert.match(profileSheetSrc, /已绑定外部消息/);
  assert.match(profileSheetSrc, /ExternalPlatformIcon/);
  assert.match(externalPageSrc, /ExternalPlatformIcon/);
  assert.match(externalPageSrc, /formatExternalChannelBadge/);
  assert.match(externalPageSrc, /打开外部对话/);
  assert.match(externalPageSrc, /转为任务/);
  assert.match(externalPageSrc, /allExternalChannels\.length > 5/);
  assert.match(externalPageSrc, /inert=\{anySheetOpen\}/);
  assert.match(detailSrc, /presentation="inline"/);
  assert.match(collabRowSrc, /presentation="inline"/);
  assert.match(collabRowSrc, /pendingDecisions/);
  assert.match(reviewCtrlSrc, /busyAction/);
  assert.match(draftSrc, /hasDraftContent/);
  assert.match(mobileAppSrc, /lastPrefilledText/);
  assert.match(mobileAppSrc, /page\.kind === "external-channels"/);
  assert.match(mobileAppSrc, /MobileExternalChannelsPage/);
  assert.match(mobileAppSrc, /activeTab === "partners"[\s\S]*?<MobilePartnersTab/);
  assert.doesNotMatch(mobileCss, /@container m-trace-header/, "execution trace summary label must never vanish via narrow container query");

  assert.match(partnersSrc, /m-partners-hub/);
  assert.doesNotMatch(partnersSrc, /m-partner-hero|m-specialist-grid|专精小队|RefreshIcon/);
  assert.match(partnersSrc, /外部消息/);
  assert.match(partnersSrc, /协作伙伴/);
  assert.match(partnersSrc, /转为任务/);
  assert.doesNotMatch(partnersSrc, /总管家/);
  assert.doesNotMatch(partnersSrc, /独立对话 \(/);
  assert.doesNotMatch(newTaskSrc, /总管家/);

  // MobileMatterDetail decomposition + inert + independent verify initiation removed (historical read-only preserved) + runtime switching
  assert.doesNotMatch(detailSrc, /verifySheetOpen/);
  assert.doesNotMatch(detailSrc, /requestIndependentVerify/);
  assert.doesNotMatch(detailSrc, /MobileIndependentVerifySheet/);
  assert.match(detailSrc, /setMatterRuntime/);
  assert.doesNotMatch(detailSrc, /retryMatterWithRuntime/);
  assert.match(detailSrc, /retryMatterWithProvider/);
  assert.match(detailSrc, /handleReviewAction/);
  assert.match(detailSrc, /undoLearningReceipt/);
  assert.match(detailSrc, /MobileParallelCollabRow/);
  assert.match(detailSrc, /MobileLearningReceiptRow/);
  assert.match(detailSrc, /MobileReviewVerdictBox/);
  assert.match(detailSrc, /inert=\{anySheetOpen\}/);
  assert.match(reviewCtrlSrc, /按意见修订/);
  assert.match(reviewCtrlSrc, /忽略，直接采用/);
  assert.match(reviewCtrlSrc, /canActOnReviewVerdict/);
  assert.doesNotMatch(reviewCtrlSrc, /老板已确认/);
  assert.match(receiptRowSrc, /receipt\.undone/);
  assert.match(collabRowSrc, /hoistedArtifacts/);

  assert.match(newTaskSrc, /"auto"/);
  assert.match(newTaskSrc, /findChiefOfStaffAgent/);
  assert.doesNotMatch(newTaskSrc, /m-partner-quick-rail|选择负责伙伴|执行伙伴/);

  // Mobile CSS opaque & >= 44px touch targets + compact floating capsule dock + circular create button + bottom compose sheet + Me tab partners entry
  assert.match(mobileCss, /\.m-tabbar-dock\s*\{/);
  assert.match(mobileCss, /\.m-tabbar-pill\s*\{[^}]*border-radius:\s*999px/);
  assert.match(mobileCss, /\.m-tab-create-btn\s*\{[^}]*var\(--m-primary-bg\)/);
  assert.match(mobileCss, /\.m-home-segment\s*\{/);
  assert.match(mobileCss, /\.m-compose-sheet\b/);
  assert.match(mobileCss, /\.m-approval-pin\b/);
  assert.doesNotMatch(mobileCss, /\.m-squad-strip\b/, "unused multi-partner squad wall CSS must be removed");
  assert.doesNotMatch(mobileCss, /\.m-nav-chief-btn\b/, "unused navbar Chief button CSS must be removed");
  assert.match(mobileCss, /\.m-me-partners-value\s*\{/);
  assert.match(mobileCss, /\.m-ext-inbox-chip\s*\{[^}]*min-height:\s*44px/);
  assert.match(mobileCss, /\.m-chief-cmd-sheet\s*\{/);
  assert.match(mobileCss, /\.m-chief-cmd-specialist-row\s*\{[^}]*min-height:\s*54px/);
  assert.match(mobileCss, /\.m-chief-cmd-dispatch-btn\s*\{[^}]*min-height:\s*44px/);
  assert.match(mobileCss, /\.m-chief-cmd-legacy-row\s*\{[^}]*min-height:\s*48px/);
  assert.match(mobileCss, /\.m-ext-platform-icon\s*\{/);
  assert.match(mobileCss, /\.m-partner-hero\s*\{/);
  assert.match(mobileCss, /\.m-specialist-grid\s*\{/);
  assert.match(mobileCss, /\.m-review-verdict-box\s*\{/);
  assert.match(mobileCss, /\.m-learning-receipt\s*\{/);
  assert.match(mobileCss, /\.m-collab-card\s*\{/);
  assert.doesNotMatch(mobileCss, /\.m-partner-quick-rail\b|\.m-partner-quick-chip\b/);
  assert.match(mobileCss, /\.m-legacy-disclosure-trigger\s*\{[^}]*min-height:\s*44px/);
  assert.match(mobileCss, /\.m-learning-undo-btn\s*\{[^}]*min-height:\s*44px/);
  assert.doesNotMatch(mobileCss, /backdrop-filter\s*:/);

  // Desktop CSS uses real Keyline tokens (zero invented vars), no-drag, and dark mode support
  assert.doesNotMatch(v2Css, /var\(--(?:surface|surface-elevated|surface-soft|text|muted|border-subtle|border-strong|accent)\b/);
  assert.match(v2Css, /var\(--pp-paper-bg/);
  assert.match(v2Css, /var\(--keyline-text-primary/);
  assert.match(v2Css, /var\(--pp-primary-bg/);
  assert.match(v2Css, /-webkit-app-region:\s*no-drag/);
  assert.match(v2Css, /\[data-keyline-appearance="dark"\]/);

  // Desktop P0-1 TDZ fix, P0-2 live learning-receipt, P1-1 folding guard & review verdict controls
  const linkedRunIdx = xraySrc.indexOf("const linkedRunSummary = isSubtaskOrReviewTurn");
  const matchReviewIdx = xraySrc.indexOf("const matchingReviewRecord = isReviewTurn");
  assert.ok(linkedRunIdx !== -1 && matchReviewIdx > linkedRunIdx, "linkedRunSummary must be initialized BEFORE matchingReviewRecord (no TDZ)");
  assert.match(xraySrc, /listen<unknown>\("learning-receipt"/);
  assert.match(xraySrc, /matchReviewForTimelineItem\(/);
  assert.match(xraySrc, /liveParallelSubtasks\.length >= 2/);
  assert.doesNotMatch(reviewCardsSrc, /IndependentVerifyButton/);
  assert.match(reviewCardsSrc, /canActOnReviewVerdict/);
});

test("shared partner-squad & matter-review-learning helpers handle priority tiers, review matching, verdict guards, receipts, and legacy channels", () => {
  const providers = [
    { id: "claude-code", name: "Claude Code", available: true },
    { id: "codex", name: "Codex", available: true },
  ];
  const chief = { id: "ag-chief", name: "首席搭档", isSecretary: true, runtimeProviderId: "claude-code", runtimeOverride: { model: "sonnet-4" } };
  const sameEnginePeer = { id: "ag-peer", name: "写作专家", runtimeProviderId: "claude-code" };
  const altEnginePeer = { id: "ag-codex", name: "工程专家", runtimeProviderId: "codex" };

  assert.equal(normalizeEngineProviderLabel("rt:claude-code"), "Claude Code");
  assert.equal(normalizeEngineProviderLabel("codex", providers), "Codex");
  assert.equal(formatAgentEngineSummary(chief, providers), "Claude Code · sonnet-4");

  // Reviewer suggestion priority (Single Partner + Cross-Engine Verify):
  // 1) alternate available engine provider (crossEngine: true), 2) clean-context workspace partner, 3) fallback provider
  assert.deepEqual(
    selectSuggestedIndependentReviewer([chief, sameEnginePeer, altEnginePeer], chief.id, providers),
    { kind: "provider", providerId: "codex", crossEngine: true, sameAsOwner: true },
  );
  assert.deepEqual(
    selectSuggestedIndependentReviewer([chief, sameEnginePeer], chief.id, providers),
    { kind: "provider", providerId: "codex", crossEngine: true, sameAsOwner: true },
  );
  assert.deepEqual(
    selectSuggestedIndependentReviewer([chief, sameEnginePeer], chief.id, [providers[0]]),
    { kind: "agent", agentId: chief.id, providerId: "claude-code", crossEngine: false, sameAsOwner: true },
  );
  assert.deepEqual(
    selectSuggestedIndependentReviewer([chief], chief.id, [providers[0]]),
    { kind: "agent", agentId: chief.id, providerId: "claude-code", crossEngine: false, sameAsOwner: true },
  );
  assert.deepEqual(
    selectSuggestedIndependentReviewer([], undefined, [{ id: "keyline-ai", name: "Keyline AI", available: true }]),
    { kind: "provider", providerId: "keyline-ai", crossEngine: false, sameAsOwner: true },
  );

  // Review matching priority & ambiguity guard
  const reviews = [
    { id: "r1", taskId: "t1", reviewerAgentId: "ag-codex", reviewRunId: "run-1", round: 1, verdict: "changes_requested", decidedAt: 1000 },
    { id: "r2", taskId: "t1", reviewerAgentId: "ag-codex", reviewRunId: "run-2", round: 2, verdict: "approved", decidedAt: 2000 },
  ];
  assert.equal(matchReviewForTimelineItem(reviews, { reviewId: "r1" })?.id, "r1");
  assert.equal(matchReviewForTimelineItem(reviews, { runId: "run-2" })?.id, "r2");
  assert.equal(matchReviewForTimelineItem(reviews, { taskId: "t1", round: 1 })?.id, "r1");
  assert.equal(matchReviewForTimelineItem(reviews, { taskId: "t1", reviewerAgentId: "ag-codex" }), undefined, "ambiguous multi-round match must not blindly guess last review");

  // Verdict actionability
  assert.equal(canActOnReviewVerdict(reviews[0]), true);
  assert.equal(canActOnReviewVerdict(reviews[1]), false, "approved verdict is never actionable");
  assert.equal(canActOnReviewVerdict({ ...reviews[0], acknowledgedAction: "accept" }), false);
  assert.equal(canActOnReviewVerdict({ ...reviews[0], superseded: true }), false);
  assert.equal(canActOnReviewVerdict(reviews[0], { latestFollowupCreatedAt: 1500 }), false);

  // Learning receipt normalization & merge preserving undone: true
  const rPersisted = normalizeLearningReceipt({ id: "lr1", scope: "global", key: "style", summary: "concise", createdAt: 100, previousValue: "verbose", undone: false });
  const rLiveUndo = normalizeLearningReceipt({ id: "lr1", scope: "global", key: "style", summary: "concise", createdAt: 100, previousValue: "verbose", undone: true });
  assert.equal(rPersisted?.previousValue, "verbose");
  const merged = mergeLearningReceipts([rPersisted], [rLiveUndo]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].undone, true);

  // Legacy migratable channel detection with authoritative IDs
  assert.equal(isLegacyMigratableChannel({ id: "channel:general", kind: "direct", lastReplyAt: 999 }, []), false);
  assert.equal(isLegacyMigratableChannel({ id: "channel:old", kind: "direct", lastReplyAt: 999 }, ["channel:old"]), true);
  assert.equal(isLegacyMigratableChannel({ id: "ext:feishu:1", kind: "direct", lastReplyAt: 999 }, ["ext:feishu:1"]), false);
});

test("mobile grouped action sheet primitives and detail polish are wired consistently across surfaces", () => {
  const primitivesSrc = fs.readFileSync(path.join(repoRoot, "src/web/mobile/MobilePrimitives.tsx"), "utf8");
  const detailSrc = fs.readFileSync(path.join(repoRoot, "src/web/mobile/MobileMatterDetail.tsx"), "utf8");
  const computerSrc = fs.readFileSync(path.join(repoRoot, "src/web/mobile/MobileComputerMenu.tsx"), "utf8");
  const extChannelsSrc = fs.readFileSync(path.join(repoRoot, "src/web/mobile/MobileExternalChannelsPage.tsx"), "utf8");
  const partnersSrc = fs.readFileSync(path.join(repoRoot, "src/web/mobile/MobilePartnersTab.tsx"), "utf8");
  const mobileCss = fs.readFileSync(path.join(repoRoot, "src/web/mobile/mobile.css"), "utf8");
  const mobileCardsCss = fs.readFileSync(path.join(repoRoot, "src/web/mobile/mobile-cards.css"), "utf8");

  for (const name of ["MobileActionQuickGrid", "MobileActionQuickTile", "MobileActionGroup", "MobileActionRow"]) {
    assert.match(primitivesSrc, new RegExp(`export function ${name}\\b`));
  }
  assert.match(primitivesSrc, /surface\?:\s*"default"\s*\|\s*"grouped"/);
  assert.match(primitivesSrc, /className=\{`m-sheet-skirt\$\{groupedClass\}`\}/);

  assert.match(detailSrc, /surface="grouped"/);
  assert.match(detailSrc, /<MobileActionQuickGrid>/);
  assert.match(detailSrc, /<MobileActionGroup\b/);
  assert.match(detailSrc, /<MobileActionRow\b/);
  assert.doesNotMatch(detailSrc, /className="m-action-item/);

  assert.match(computerSrc, /<MobileActionGroup>/);
  assert.match(computerSrc, /<MobileActionRow\b/);
  assert.match(extChannelsSrc, /surface="grouped"/);
  assert.match(extChannelsSrc, /<MobileActionRow\b/);
  assert.match(partnersSrc, /surface="grouped"/);
  assert.match(partnersSrc, /<MobileActionRow\b/);

  assert.match(mobileCss, /--m-sheet-grouped-bg:/);
  assert.match(mobileCss, /\.m-sheet\.is-grouped\b/);
  assert.match(mobileCss, /\.m-sheet-skirt\.is-grouped\b/);
  assert.match(mobileCss, /\.m-action-quick-grid\b/);
  assert.match(mobileCss, /\.m-action-group\b/);
  assert.match(mobileCss, /\.m-action-row\b/);
  assert.match(mobileCardsCss, /\.m-md \.a2ui-inline-host \.a2ui-card\b/);
});

test("mobile composers anchor the native file picker to the visible attachment control", () => {
  const primitives = fs.readFileSync(path.join(here, "mobile/MobilePrimitives.tsx"), "utf8");
  const newTask = fs.readFileSync(path.join(here, "mobile/MobileNewTaskPage.tsx"), "utf8");

  assert.match(primitives, /function MobileAttachmentPicker[\s\S]*className="m-attachment-picker-input"\s+type="file"/);
  assert.match(primitives, /className="m-composer-control"[\s\S]*onFiles=\{handleFiles\}/);
  assert.match(newTask, /<MobileAttachmentPicker[\s\S]*onFiles=\{handleFiles\}/);
  assert.match(newTask, /panelClassName="m-compose-sheet"\s+closeOnBackdrop=\{false\}/);
  assert.doesNotMatch(newTask, /fileRef\.current\?\.click\(\)/);
});

test("mobile hash routing writes hierarchical URLs for tasks and sub-views and guards back navigation", () => {
  assert.equal(formatMobileLocationHash({ tab: "tasks", pages: [] }), "#/tasks");
  assert.equal(formatMobileLocationHash({ tab: "partners", pages: [] }), "#/partners");
  assert.equal(formatMobileLocationHash({ tab: "me", pages: [] }), "#/me");
  assert.equal(
    formatMobileLocationHash({ tab: "tasks", pages: [{ kind: "matter", taskId: "task-1", key: "k1" }] }),
    "#/tasks/task-1",
  );
  assert.equal(
    formatMobileLocationHash({ tab: "tasks", pages: [{ kind: "matter", taskId: "task-1", view: "overview", key: "k1" }] }),
    "#/tasks/task-1/overview",
  );
  assert.equal(
    formatMobileLocationHash({ tab: "tasks", pages: [{ kind: "matter", taskId: "task-1", view: "deliverables", key: "k1" }] }),
    "#/tasks/task-1/deliverables",
  );

  const deep = parseMobileLocationHash("#/tasks/task%2042/overview", "acc1", "tasks");
  assert.equal(deep?.tab, "tasks");
  assert.equal(deep?.pages.length, 1);
  assert.equal(deep?.pages[0]?.kind, "matter");
  assert.equal(deep?.pages[0]?.taskId, "task 42");
  assert.equal(deep?.pages[0]?.view, "overview");

  const saved = globalThis.window;
  const entries = [];
  let cursor = -1;
  const locationObj = { pathname: "/app/", search: "", hash: "#/tasks" };
  const history = {
    get state() { return cursor >= 0 ? entries[cursor]?.state : null; },
    replaceState(state, _title, url) {
      const nextUrl = typeof url === "string" ? url : `${locationObj.pathname}${locationObj.search}${locationObj.hash}`;
      const hashIndex = nextUrl.indexOf("#");
      locationObj.hash = hashIndex >= 0 ? nextUrl.slice(hashIndex) : "";
      if (cursor < 0) {
        entries.push({ state, url: nextUrl });
        cursor = 0;
      } else {
        entries[cursor] = { state, url: nextUrl };
      }
    },
    pushState(state, _title, url) {
      const nextUrl = typeof url === "string" ? url : `${locationObj.pathname}${locationObj.search}${locationObj.hash}`;
      const hashIndex = nextUrl.indexOf("#");
      locationObj.hash = hashIndex >= 0 ? nextUrl.slice(hashIndex) : "";
      entries.splice(cursor + 1);
      entries.push({ state, url: nextUrl });
      cursor = entries.length - 1;
    },
    back() {
      if (cursor > 0) {
        cursor -= 1;
        const url = entries[cursor].url;
        const hashIndex = url.indexOf("#");
        locationObj.hash = hashIndex >= 0 ? url.slice(hashIndex) : "";
      }
    },
  };
  let navigation;
  function Page() {
    navigation = useMobileNavigation("alice", "tasks");
    return null;
  }
  try {
    globalThis.window = { history, location: locationObj, scrollY: 0 };
    history.replaceState({ keylineMobile: { accountId: "alice", tab: "tasks", pages: [], picker: null, rootScrollY: 0, depth: 0 } }, "", "/app/#/tasks");
    renderToStaticMarkup(createElement(Page));

    navigation.pushPage({ kind: "matter", taskId: "m1" });
    assert.equal(locationObj.hash, "#/tasks/m1");
    assert.equal(entries.length, 2);

    navigation.setMatterView("overview");
    assert.equal(locationObj.hash, "#/tasks/m1/overview");
    assert.equal(entries.length, 3);

    // Switching directly between overview and deliverables replaces the sub-view entry.
    navigation.setMatterView("deliverables");
    assert.equal(locationObj.hash, "#/tasks/m1/deliverables");
    assert.equal(entries.length, 3);

    // Stepping back pops deliverables -> thread -> task list.
    navigation.goBack();
    assert.equal(locationObj.hash, "#/tasks/m1");
    renderToStaticMarkup(createElement(Page));
    assert.equal(navigation.location.pages[0]?.kind, "matter");
    assert.equal(navigation.location.pages[0]?.view, undefined);

    navigation.goBack();
    assert.equal(locationObj.hash, "#/tasks");
    renderToStaticMarkup(createElement(Page));
    assert.equal(navigation.location.pages.length, 0);

    // Guard: if depth is 0 on a sub-page, goBack falls back in-app instead of leaving /app/.
    const prevCursor = cursor;
    history.replaceState({
      keylineMobile: {
        accountId: "alice",
        tab: "tasks",
        pages: [{ kind: "matter", taskId: "m2", key: "k2" }],
        picker: null,
        rootScrollY: 0,
        depth: 0,
      },
    }, "", "/app/#/tasks/m2");
    renderToStaticMarkup(createElement(Page));
    navigation.goBack();
    assert.equal(cursor, prevCursor);
    assert.equal(locationObj.hash, "#/tasks");
  } finally {
    if (saved === undefined) delete globalThis.window;
    else globalThis.window = saved;
  }
});

test("mobile fullscreen image viewer uses pure frosted glass backdrop and pull-down-to-dismiss gesture", () => {
  const viewerSrc = fs.readFileSync(path.join(repoRoot, "src/web/mobile/MobileAttachments.tsx"), "utf8");
  const viewerCss = fs.readFileSync(path.join(repoRoot, "src/web/mobile/mobile-attachments.css"), "utf8");

  assert.match(viewerCss, /--m-viewer-backdrop-blur:\s*24px;/);
  assert.match(viewerCss, /\.m-attachment-viewer\s*\{[^}]*background:\s*transparent;/);
  assert.match(viewerCss, /backdrop-filter:\s*blur\(var\(--m-viewer-backdrop-blur\)\)/);
  assert.match(viewerCss, /\.m-attachment-viewer::backdrop\s*\{\s*background:\s*transparent;\s*\}/);
  assert.match(viewerCss, /\.m-attachment-viewer-stage\s*\{[^}]*touch-action:\s*pinch-zoom;/);
  assert.match(viewerSrc, /animateDismissClose/);
  assert.match(viewerSrc, /snapDismissBack/);
  assert.match(viewerSrc, /start\.axis === "y"/);
  assert.match(viewerSrc, /--m-viewer-backdrop-blur/);
});

test("mobile conversation and task links retain the source device across reload", () => {
  const channelId = "channel:general";
  for (const deviceId of ["mac-home", "mac-office"]) {
    const target = { channelId, deviceId, title: "伙伴" };
    const chatHash = formatMobileLocationHash({ tab: "partners", pages: [{ kind: "chat", target }] });
    const chat = parseMobileLocationHash(chatHash, "account").pages[0];
    assert.equal(chat.target.channelId, channelId);
    assert.equal(chat.target.deviceId, deviceId);

    const taskHash = formatMobileLocationHash({
      tab: "tasks",
      pages: [{ kind: "matter", taskId: "task:123", deviceId, view: "deliverables" }],
    });
    const task = parseMobileLocationHash(taskHash, "account").pages[0];
    assert.equal(task.taskId, "task:123");
    assert.equal(task.deviceId, deviceId);
    assert.equal(task.view, "deliverables");
  }
});

test("new conversation chooses a preferred online device or the latest available device", () => {
  const home = { deviceId: "home", online: true, lastSeenAt: 10 };
  const work = { deviceId: "office", online: true, lastSeenAt: 20 };
  const offline = { deviceId: "tablet", online: false, lastSeenAt: 30 };
  assert.equal(chooseConversationDevice([home, work, offline], home.deviceId), home);
  assert.equal(chooseConversationDevice([home, work, offline], offline.deviceId), work);
  assert.equal(chooseConversationDevice([offline], offline.deviceId), undefined);
});

test("a conversation or task pinned to a peer never retries on the selected device", async ctx => {
  ctx.mock.method(cloudBridge, "getSnapshot", () => ({ workstation: { deviceId: "home" } }));
  const onCurrent = ctx.mock.method(cloudBridge, "invokeCloudWorkspaceRpc", async () => {});
  const onPeer = ctx.mock.method(cloudBridge, "invokeDeviceWorkspaceRpc", async () => {
    throw new Error("office offline");
  });
  const scope = { channelId: "channel:general" };
  await assert.rejects(invokeMobileDeviceWorkspace("send", scope, "office"), /office offline/);
  const task = { taskId: "task:123" };
  await assert.rejects(invokeMobileDeviceWorkspace("matter_instruct", task, "office"), /office offline/);
  assert.deepEqual(onPeer.mock.calls.map(call => call.arguments), [
    ["office", "send", scope], ["office", "matter_instruct", task],
  ]);
  assert.equal(onCurrent.mock.callCount(), 0);
});
