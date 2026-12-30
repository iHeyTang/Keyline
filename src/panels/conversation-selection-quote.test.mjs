import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { BUILTIN_SLASH_COMMANDS, composeComposerPrompt } from "../../packages/agent/composer-commands.ts";
import { parseUserBubbleContent } from "../shared/composer-syntax.ts";
import {
  computeQuotePreviewPopoverPosition,
  computeSelectionPopoverPosition,
  extractNormalizedSelectionText,
  formatDraftQuoteBlock,
  formatQuotePreviewText,
  MAX_DRAFT_QUOTES,
  matchSelectionQuoteShortcut,
  prependDraftQuotesToText,
} from "../shared/conversation-selection-quote.ts";
import { addAgentDraftQuote, emptyAgentDraft } from "./agent-draft.ts";
import { createComposerDraftCache, isAgentDraftEmpty } from "./draft-cache.ts";
import { shouldStartPartnerCreation } from "./partner-creation-navigation.ts";

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem(key) {
      return map.has(key) ? map.get(key) : null;
    },
    setItem(key, value) {
      map.set(key, String(value));
    },
    removeItem(key) {
      map.delete(key);
    },
  };
}

test("extractNormalizedSelectionText cleans CRLF, NBSP, blank lines, and truncates long excerpts", () => {
  assert.equal(extractNormalizedSelectionText("   \n\t  "), "");
  assert.equal(
    extractNormalizedSelectionText("  P1\u00a0修复：  \r\n\r\n\r\n1. RoundList   \r\n2. scrollTop\t "),
    "P1 修复：\n\n1. RoundList\n2. scrollTop",
  );
  const long = "a".repeat(50);
  assert.equal(extractNormalizedSelectionText(long, 12), `${"a".repeat(12)}…`);
  assert.equal(formatQuotePreviewText("line 1\n  line 2\tline 3"), "line 1 line 2 line 3");
});

test("formatDraftQuoteBlock and prependDraftQuotesToText compose cleanly with composer directives", () => {
  const planCmd = BUILTIN_SLASH_COMMANDS.find((cmd) => cmd.id === "plan");
  assert.ok(planCmd);

  const single = formatDraftQuoteBlock({
    text: "RoundList 挂载 RoundDisplayMessagesContext.Provider\n\n退出后卸载订阅",
  });
  assert.equal(
    single,
    "> RoundList 挂载 RoundDisplayMessagesContext.Provider\n>\n> 退出后卸载订阅",
  );

  const crossStream = formatDraftQuoteBlock({
    text: "建议把 150 条消息改成 200 条",
    sourceLabel: "来自侧边聊天 · 小白",
    includeSourceInPrompt: true,
  });
  assert.equal(
    crossStream,
    "【来自侧边聊天 · 小白】\n> 建议把 150 条消息改成 200 条",
  );

  const sameContext = formatDraftQuoteBlock({
    text: "第二项需要复测",
    sourceLabel: "主任务",
    includeSourceInPrompt: false,
  });
  assert.equal(sameContext, "> 第二项需要复测");

  const composed = composeComposerPrompt({
    text: prependDraftQuotesToText("请把这一段改成流式更新", [
      { text: "1. RoundList 挂载 Provider" },
      { text: "2. 消除 100px 回跳" },
    ]),
    command: planCmd,
    contextRefs: [{ id: "file:a", kind: "file", label: "a.ts", path: "src/a.ts" }],
  });

  const parsed = parseUserBubbleContent(composed);
  assert.equal(parsed.directives.length, 2);
  assert.equal(parsed.directives[0]?.kind, "command");
  assert.equal(parsed.directives[1]?.kind, "file");
  assert.equal(
    parsed.body,
    "> 1. RoundList 挂载 Provider\n\n> 2. 消除 100px 回跳\n\n请把这一段改成流式更新",
  );

  // Quote-only submission (no extra body text) stays valid.
  assert.equal(
    prependDraftQuotesToText("   ", [{ text: "只引用这段内容" }]),
    "> 只引用这段内容",
  );
});

test("computeSelectionPopoverPosition places pill below selection, clamps horizontally, flips above near bottom, and hides offscreen", () => {
  const containerRect = { left: 240, top: 60, right: 980, bottom: 760, width: 740, height: 700 };

  // Standard mid-stream selection -> placed below the selection
  const normal = computeSelectionPopoverPosition({
    boundingRect: { left: 300, top: 200, right: 780, bottom: 260, width: 480, height: 60 },
    lastLineRect: { left: 300, top: 240, right: 640, bottom: 260, width: 340, height: 20 },
    containerRect,
    viewportWidth: 1280,
    viewportHeight: 860,
    popoverWidth: 230,
    popoverHeight: 34,
  });
  assert.ok(normal);
  assert.equal(normal.placement, "below");
  assert.equal(normal.top, 268);
  assert.ok(normal.left >= containerRect.left + 8);
  assert.ok(normal.left + 230 <= containerRect.right - 8);

  // Near bottom of container -> flips above selection
  const nearBottom = computeSelectionPopoverPosition({
    boundingRect: { left: 300, top: 720, right: 620, bottom: 752, width: 320, height: 32 },
    lastLineRect: { left: 300, top: 732, right: 620, bottom: 752, width: 320, height: 20 },
    containerRect,
    viewportWidth: 1280,
    viewportHeight: 800,
    popoverWidth: 230,
    popoverHeight: 34,
  });
  assert.ok(nearBottom);
  assert.equal(nearBottom.placement, "above");
  assert.equal(nearBottom.top, 720 - 34 - 8);

  // Scrolled completely above the visible stream container -> hidden
  const scrolledOut = computeSelectionPopoverPosition({
    boundingRect: { left: 300, top: -40, right: 620, bottom: 20, width: 320, height: 60 },
    containerRect,
    viewportWidth: 1280,
    viewportHeight: 800,
    popoverWidth: 230,
    popoverHeight: 34,
  });
  assert.equal(scrolledOut, null);
});

test("computeQuotePreviewPopoverPosition opens above composer chips, flips below near top, and clamps horizontally", () => {
  // Bottom composer chip -> anchors above the chip aligned to its left edge
  const above = computeQuotePreviewPopoverPosition({
    anchorRect: { left: 260, top: 700, right: 420, bottom: 726, width: 160, height: 26 },
    viewportWidth: 1280,
    viewportHeight: 820,
    popoverWidth: 420,
    popoverHeight: 160,
  });
  assert.equal(above.placement, "above");
  assert.equal(above.left, 260);
  assert.equal(above.top, 700 - 160 - 6);

  // Chip near top of viewport (e.g. quick modal) -> flips below chip
  const below = computeQuotePreviewPopoverPosition({
    anchorRect: { left: 260, top: 64, right: 420, bottom: 90, width: 160, height: 26 },
    viewportWidth: 1280,
    viewportHeight: 820,
    popoverWidth: 420,
    popoverHeight: 160,
  });
  assert.equal(below.placement, "below");
  assert.equal(below.top, 90 + 6);

  // Chip near right edge (e.g. narrow 320px sidechat) -> clamps cleanly inside viewport
  const clampedRight = computeQuotePreviewPopoverPosition({
    anchorRect: { left: 1080, top: 700, right: 1240, bottom: 726, width: 160, height: 26 },
    viewportWidth: 1280,
    viewportHeight: 820,
    popoverWidth: 420,
    popoverHeight: 160,
  });
  assert.equal(clampedRight.left, 1280 - 420 - 12);
});

test("matchSelectionQuoteShortcut handles Mac Cmd and Win/Linux Ctrl without modifier leaks", () => {
  assert.equal(
    matchSelectionQuoteShortcut({ key: "l", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false }, true, true),
    "quote",
  );
  assert.equal(
    matchSelectionQuoteShortcut({ key: "L", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false }, true, false),
    "quote",
  );
  assert.equal(
    matchSelectionQuoteShortcut({ key: "e", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false }, true, true),
    "secondary",
  );
  assert.equal(
    matchSelectionQuoteShortcut({ key: "e", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false }, true, false),
    null,
  );
  assert.equal(
    matchSelectionQuoteShortcut({ key: "l", metaKey: false, ctrlKey: true, altKey: false, shiftKey: false }, false, true),
    "quote",
  );
  assert.equal(
    matchSelectionQuoteShortcut({ key: "e", metaKey: false, ctrlKey: true, altKey: false, shiftKey: false }, false, true),
    "secondary",
  );
  // Wrong platform modifier / Shift / Alt / IME ignored
  assert.equal(
    matchSelectionQuoteShortcut({ key: "l", metaKey: false, ctrlKey: true, altKey: false, shiftKey: false }, true, true),
    null,
  );
  assert.equal(
    matchSelectionQuoteShortcut({ key: "l", metaKey: true, ctrlKey: false, altKey: false, shiftKey: true }, true, true),
    null,
  );
  assert.equal(
    matchSelectionQuoteShortcut({ key: "l", metaKey: true, ctrlKey: false, altKey: true, shiftKey: false }, true, true),
    null,
  );
  assert.equal(
    matchSelectionQuoteShortcut({ key: "l", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false, isComposing: true }, true, true),
    null,
  );
});

test("addAgentDraftQuote deduplicates, caps max quotes, persists via draft-cache, and guards partner creation", () => {
  let draft = emptyAgentDraft();
  assert.equal(isAgentDraftEmpty(draft), true);

  draft = addAgentDraftQuote(draft, { text: "  第一段引用  " });
  assert.equal(draft.quotes?.length, 1);
  assert.equal(draft.quotes?.[0]?.text, "第一段引用");
  assert.equal(isAgentDraftEmpty(draft), false);

  // Deduplicating exact same text returns identical draft object
  const deduped = addAgentDraftQuote(draft, { text: "第一段引用" });
  assert.equal(deduped, draft);

  // Partner creation detector treats quoted drafts as structured input
  assert.equal(
    shouldStartPartnerCreation({
      ...draft,
      text: "帮我创建一个处理琐事的伙伴，使用 Keyline AI",
    }),
    false,
  );

  // Adding beyond MAX_DRAFT_QUOTES keeps the newest quotes
  for (let i = 2; i <= MAX_DRAFT_QUOTES + 2; i += 1) {
    draft = addAgentDraftQuote(draft, {
      text: `引用片段 ${i}`,
      sourceLabel: i === MAX_DRAFT_QUOTES + 2 ? "主任务" : undefined,
      includeSourceInPrompt: i === MAX_DRAFT_QUOTES + 2 ? true : undefined,
    });
  }
  assert.equal(draft.quotes?.length, MAX_DRAFT_QUOTES);
  assert.equal(draft.quotes?.[0]?.text, "引用片段 3");
  assert.equal(draft.quotes?.[MAX_DRAFT_QUOTES - 1]?.text, `引用片段 ${MAX_DRAFT_QUOTES + 2}`);

  // Persist & hydrate via composer draft cache
  const storage = createMemoryStorage();
  const writer = createComposerDraftCache({ storage, debounceMs: 0 });
  writer.set("matter:m-1", draft, { immediate: true });

  const reader = createComposerDraftCache({ storage, debounceMs: 0 });
  const restored = reader.get("matter:m-1");
  assert.equal(restored.quotes?.length, MAX_DRAFT_QUOTES);
  assert.equal(restored.quotes?.[MAX_DRAFT_QUOTES - 1]?.sourceLabel, "主任务");
  assert.equal(restored.quotes?.[MAX_DRAFT_QUOTES - 1]?.includeSourceInPrompt, true);
});

test("ConversationSelectionQuoteBar and quote serialization are wired across Task, Direct Chat, Side Chat, and AgentComposer", () => {
  const panelsDir = import.meta.dirname;
  const composerSrc = readFileSync(join(panelsDir, "AgentComposer.tsx"), "utf8");
  const xraySrc = readFileSync(join(panelsDir, "MatterXrayView.tsx"), "utf8");
  const workspaceSrc = readFileSync(join(panelsDir, "AgentWorkspaceWindow.tsx"), "utf8");
  const sideChatSrc = readFileSync(join(panelsDir, "TaskSideChatExtension.tsx"), "utf8");

  assert.match(composerSrc, /className="agent-composer-context-tray"/);
  assert.match(composerSrc, /className="agent-draft-quotes"/);
  assert.match(composerSrc, /\(draft\.quotes\?\.length \?\? 0\) > 0/);
  assert.match(composerSrc, /<DraftQuotePreviewPopover\b/);
  assert.match(composerSrc, /className="agent-draft-quote-popover"/);

  assert.match(xraySrc, /<ConversationSelectionQuoteBar[\s\S]*container=\{threadScroll\.streamEl\}/);
  assert.match(xraySrc, /shortcutKey:\s*"L"/);
  assert.match(xraySrc, /shortcutKey:\s*"E"/);
  assert.match(xraySrc, /prependDraftQuotesToText\(bodyText,\s*submission\.quotes\)/);

  assert.match(workspaceSrc, /<ConversationSelectionQuoteBar[\s\S]*container=\{chatScroll\.streamEl\}/);
  assert.match(workspaceSrc, /prependDraftQuotesToText\(bodyText,\s*submission\.quotes\)/);

  assert.match(sideChatSrc, /<ConversationSelectionQuoteBar[\s\S]*container=\{streamEl\}/);
  assert.match(sideChatSrc, /quoteToActiveTab/);
  assert.match(sideChatSrc, /prependDraftQuotesToText\(bodyText,\s*submission\.quotes\)/);
});

test("Sidebar documents, artifacts, workspace files, and project wiki unify on ConversationSelectionQuoteBar", () => {
  const panelsDir = import.meta.dirname;
  const docSrc = readFileSync(join(panelsDir, "DocumentSidebar.tsx"), "utf8");
  const previewSrc = readFileSync(join(panelsDir, "AgentArtifactPreview.tsx"), "utf8");
  const editorSrc = readFileSync(join(panelsDir, "WorkspaceFileEditor.tsx"), "utf8");
  const wikiSrc = readFileSync(join(panelsDir, "ProjectWikiView.tsx"), "utf8");
  const filesExtSrc = readFileSync(join(panelsDir, "ConversationFilesExtension.tsx"), "utf8");
  const wikiExtSrc = readFileSync(join(panelsDir, "ConversationWikiExtension.tsx"), "utf8");
  const xraySrc = readFileSync(join(panelsDir, "MatterXrayView.tsx"), "utf8");
  const workspaceSrc = readFileSync(join(panelsDir, "AgentWorkspaceWindow.tsx"), "utf8");

  // Legacy SelectionAnnotationRegion (+ 批注修订) is replaced by ConversationSelectionQuoteBar.
  assert.doesNotMatch(docSrc, /SelectionAnnotationRegion/);
  assert.match(docSrc, /<ConversationSelectionQuoteBar[\s\S]*container=\{bodyScrollEl\}/);
  assert.match(docSrc, /includeSourceInPrompt:\s*true/);

  assert.doesNotMatch(wikiSrc, /SelectionAnnotationRegion/);
  assert.match(wikiSrc, /<ConversationSelectionQuoteBar[\s\S]*container=\{readScrollEl\}/);
  assert.match(wikiSrc, /<WorkspaceFilePreview[\s\S]*onQuoteSelection=\{onQuoteSelection\}/);

  assert.match(previewSrc, /<ConversationSelectionQuoteBar[\s\S]*container=\{contentScrollEl\}/);
  assert.match(previewSrc, /quoteSourceLabel=\{target\.relativePath \|\| target\.name\}/);

  assert.match(editorSrc, /<ConversationSelectionQuoteBar[\s\S]*container=\{previewPaneEl\}/);
  assert.match(editorSrc, /<WorkspaceFilePreview[\s\S]*onQuoteSelection=\{onQuoteSelection\}/);
  assert.match(editorSrc, /className="kfe-quote-btn"/);
  assert.match(editorSrc, /handleQuoteCodeSelection/);

  assert.match(filesExtSrc, /onQuoteSelection=\{onQuoteSelection\}/);
  assert.match(wikiExtSrc, /onQuoteSelection=\{onQuoteSelection\}/);
  assert.match(xraySrc, /useConversationFilesExtension\(\{[\s\S]*onQuoteSelection:\s*handleQuoteSelectionToMainTask/);
  assert.match(xraySrc, /useConversationWikiExtension\(\{[\s\S]*onQuoteSelection:\s*handleQuoteSelectionToMainTask/);
  assert.match(workspaceSrc, /useConversationFilesExtension\(\{[\s\S]*onQuoteSelection:\s*handleQuoteSelectionToChat/);
});
