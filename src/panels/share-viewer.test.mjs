import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));

test("vite.web.config.ts exposes standalone share.html entry alongside web.html", () => {
  const viteCfg = readFileSync(join(repoRoot, "vite.web.config.ts"), "utf8");
  const shareHtml = readFileSync(join(repoRoot, "share.html"), "utf8");
  assert.match(viteCfg, /share:\s*resolve\(import\.meta\.dirname,\s*["']share\.html["']\)/);
  assert.match(shareHtml, /data-window="share-viewer"/);
  assert.match(shareHtml, /\/src\/share\/main\.tsx/);
  assert.match(shareHtml, /name="robots"\s+content="noindex,\s*nofollow"/);
});

test("KeylineA2UIRenderer readOnly mode blocks backend actions while keeping client-side Table/Chart/Collapsible/Copy/https links active", () => {
  const rendererSrc = readFileSync(join(repoRoot, "src/a2ui/KeylineA2UIRenderer.tsx"), "utf8");
  assert.match(rendererSrc, /readOnly\?:\s*boolean/);
  assert.match(rendererSrc, /if\s*\(readOnly\s*&&\s*!isSafeReadOnlyAction\(spec,\s*dm,\s*scopePath\)\)/);
  assert.match(rendererSrc, /data-readonly=\{readOnly \? "true" : undefined\}/);
  // Table keeps searchable, sortable, pageSize active in readOnly, while locking selectable/rowClick/cellAction
  assert.match(rendererSrc, /selectable=\{!readOnly && selectable\}/);
  assert.match(rendererSrc, /onCellAction=\{readOnly \? undefined :/);
});

test("InlineA2UIToolWindow and AgentReferenceLink support read-only snapshot rendering without Tauri RPC calls", () => {
  const inlineToolSrc = readFileSync(join(repoRoot, "src/a2ui/InlineA2UIToolWindow.tsx"), "utf8");
  const refLinkSrc = readFileSync(join(repoRoot, "src/panels/AgentReferenceLink.tsx"), "utf8");
  const inlineCardSrc = readFileSync(join(repoRoot, "src/a2ui/InlineA2UICard.tsx"), "utf8");

  assert.match(inlineToolSrc, /frozenSnapshot\?:\s*SharedInlineToolSnapshot/);
  assert.match(inlineToolSrc, /if\s*\(isReadOnlySnapshot\)\s*\{[\s\S]{0,160}return;/);
  assert.match(inlineToolSrc, /<KeylineA2UIRenderer[\s\S]{0,140}readOnly/);
  assert.match(refLinkSrc, /if\s*\(readOnlySnapshot\)/);
  assert.match(refLinkSrc, /is-readonly-disabled/);
  assert.match(inlineCardSrc, /readOnly=\{readOnlySnapshot\}/);
});

test("ShareViewerApp parses public and team routes, handles authenticated team blob assets, and uses readOnly renderers", () => {
  const viewerSrc = readFileSync(join(repoRoot, "src/share/ShareViewerApp.tsx"), "utf8");
  const contentSrc = readFileSync(join(repoRoot, "src/share/ShareViewerContent.tsx"), "utf8");
  const modalSrc = readFileSync(join(repoRoot, "src/panels/ShareViewModal.tsx"), "utf8");
  assert.match(viewerSrc, /\\\/share\\\/\(\[a-zA-Z0-9_-\]\{8,128\}\)/);
  assert.match(viewerSrc, /\\\/s\\\/\(\[\^\/\]\+\)\\\/share\\\/\(\[a-zA-Z0-9_-\]\{4,128\}\)/);
  assert.match(viewerSrc, /URL\.createObjectURL\(blob\)/);
  assert.match(viewerSrc, /URL\.revokeObjectURL/);
  assert.match(viewerSrc, /<WebAuthGate/);
  assert.match(contentSrc, /readOnlySnapshot/);
  assert.match(contentSrc, /data-preview-appearance/);
  assert.match(contentSrc, /<PartnerAvatar/);
  assert.match(contentSrc, /<UserMessageText/);
  assert.match(contentSrc, /className="pp-chat-user-bubble"/);
  assert.match(contentSrc, /className="pp-assistant-msg"/);
  assert.match(modalSrc, /LazyShareViewerContent/);
  assert.match(modalSrc, /URL\.createObjectURL\(blob\)/);
  assert.match(modalSrc, /URL\.revokeObjectURL/);
});

test("in-stream share selection stays borderless and keeps autonomous work chains unified as one selectable reply", () => {
  const selBarSrc = readFileSync(join(repoRoot, "src/panels/ConversationShareSelectBar.tsx"), "utf8");
  const selCss = readFileSync(join(repoRoot, "src/panels/conversation-share-select.css"), "utf8");
  const xraySrc = readFileSync(join(repoRoot, "src/panels/MatterXrayView.tsx"), "utf8");

  assert.match(selBarSrc, /hideCheck\?:\s*boolean/);
  assert.match(selBarSrc, /groupPart\?:\s*"head"\s*\|\s*"middle"\s*\|\s*"tail"/);
  assert.match(selBarSrc, /kl-share-sel-spacer/);
  // Borderless paper selection: no full-row blue box border on selected messages
  assert.doesNotMatch(selCss, /\.kl-share-sel-row\[data-selected="true"\]\s*\{[\s\S]*box-shadow:/);
  assert.match(selCss, /\.kl-share-sel-body\s*\{[\s\S]*opacity:\s*0\.44/);
  assert.match(selCss, /\.kl-share-sel-row\[data-selected="true"\]\s+\.kl-share-sel-body\s*\{[\s\S]*opacity:\s*1/);
  // Autonomous work chain exposes a single checkbox on the partner-header row only
  assert.match(xraySrc, /hideCheck:\s*!showPartnerHeader/);
  assert.match(xraySrc, /data-share-select=\{shareSelectMode \|\| undefined\}/);
});
