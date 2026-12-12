import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  STREAM_CARD_CATEGORY_DEFAULTS,
  formatStreamCardMeta,
  resolveStreamCardSize,
  resolveStreamCardTone,
} from "./stream-card-model.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../..");

test("STREAM_CARD_CATEGORY_DEFAULTS defines calm tone and width rhythm for all five categories", () => {
  assert.deepEqual(Object.keys(STREAM_CARD_CATEGORY_DEFAULTS).sort(), [
    "decision",
    "entity",
    "handoff",
    "resource",
    "suggestion",
  ]);
  assert.equal(resolveStreamCardTone("resource"), "neutral");
  assert.equal(resolveStreamCardSize("resource"), "compact");
  assert.equal(resolveStreamCardTone("entity"), "progress");
  assert.equal(resolveStreamCardSize("entity"), "compact");
  assert.equal(resolveStreamCardTone("suggestion"), "info");
  assert.equal(resolveStreamCardSize("suggestion"), "compact");
  assert.equal(resolveStreamCardTone("handoff"), "neutral");
  assert.equal(resolveStreamCardSize("handoff"), "fill");
  assert.equal(resolveStreamCardTone("decision"), "attention");
  assert.equal(resolveStreamCardSize("decision"), "fill");
});

test("resolveStreamCardTone and resolveStreamCardSize honor explicit overrides", () => {
  assert.equal(resolveStreamCardTone("handoff", "success"), "success");
  assert.equal(resolveStreamCardTone("resource", "info"), "info");
  assert.equal(resolveStreamCardSize("entity", "wide"), "wide");
  assert.equal(resolveStreamCardSize("suggestion", "fill"), "fill");
});

test("all inline stream card surfaces build on the shared StreamCard primitive", () => {
  const cardFiles = [
    "src/panels/AgentArtifactPreview.tsx",
    "src/panels/DocumentSidebar.tsx",
    "src/panels/AgentSnippetCard.tsx",
    "src/panels/AgentWorkspaceWindow.tsx",
    "src/panels/MatterXrayView.tsx",
    "src/panels/PaperclipViews.tsx",
  ];
  for (const rel of cardFiles) {
    const src = fs.readFileSync(path.join(repoRoot, rel), "utf8");
    assert.match(src, /from\s+["']\.\.\/shared\/StreamCard["']/, `${rel} should import StreamCard`);
    assert.match(src, /<StreamCard\b/, `${rel} should render StreamCard`);
  }
});

test("stream-card.css enforces single-line non-wrapping trailing actions and unified 11px geometry", () => {
  const css = fs.readFileSync(path.join(repoRoot, "src/shared/stream-card.css"), "utf8");
  assert.match(css, /--kl-sc-radius:\s*11px/);
  assert.match(css, /\.kl-sc-trailing\s*\{[^}]*flex-wrap:\s*nowrap/s);

  const artifactCss = fs.readFileSync(path.join(repoRoot, "src/panels/agent-artifact.css"), "utf8");
  assert.doesNotMatch(
    artifactCss,
    /\.agent-file-card\s*\{[^}]*grid-template-columns/s,
    "agent-file-card must not use the old 2-column grid that wrapped trailing buttons onto row 2",
  );
});

test("AgentArtifactPreview removes technical 0-Token jargon from tool handoff tooltip", () => {
  const src = fs.readFileSync(path.join(repoRoot, "src/panels/AgentArtifactPreview.tsx"), "utf8");
  assert.doesNotMatch(src, /0-Token/);
});

test("formatStreamCardMeta deduplicates, caps, and joins subtitle metadata cleanly", () => {
  assert.equal(formatStreamCardMeta([undefined, "", "  "]), undefined);
  assert.equal(
    formatStreamCardMeta(["飞书联络与代办", "1 项技能", "1 项技能", "2 项工具", "多余项"], 3),
    "飞书联络与代办 · 1 项技能 · 2 项工具",
  );
});

test("PartnerCardView avoids orphan tag rows and single-line truncated prefill bars", () => {
  const snippetSrc = fs.readFileSync(path.join(repoRoot, "src/panels/AgentSnippetCard.tsx"), "utf8");
  assert.doesNotMatch(snippetSrc, /agent-snippet-tags/);
  assert.doesNotMatch(snippetSrc, /预填对话：「/);
  assert.match(snippetSrc, /<StreamCardPreview\s+label="将带入对话"/);

  const cardCss = fs.readFileSync(path.join(repoRoot, "src/shared/stream-card.css"), "utf8");
  assert.match(cardCss, /\.kl-sc-preview-text\s*\{[^}]*-webkit-line-clamp:\s*2/s);
});
