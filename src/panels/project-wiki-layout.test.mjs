import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  DEFAULT_WIKI_DOC_WIDTH_MODE,
  WIKI_DOC_WIDTH_STORAGE_KEY,
  normalizeWikiDocWidthMode,
  readWikiDocWidthMode,
  toggleWikiDocWidthMode,
  writeWikiDocWidthMode,
} from "./project-wiki-layout.ts";

const repoRoot = path.resolve(import.meta.dirname, "../..");

test("wiki doc width mode defaults to constrained, toggles cleanly, and persists to storage", () => {
  assert.equal(DEFAULT_WIKI_DOC_WIDTH_MODE, "constrained");
  assert.equal(normalizeWikiDocWidthMode(null), "constrained");
  assert.equal(normalizeWikiDocWidthMode("unknown"), "constrained");
  assert.equal(normalizeWikiDocWidthMode("constrained"), "constrained");
  assert.equal(normalizeWikiDocWidthMode("full"), "full");

  assert.equal(toggleWikiDocWidthMode("constrained"), "full");
  assert.equal(toggleWikiDocWidthMode("full"), "constrained");

  const map = new Map();
  const storage = {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => { map.set(k, v); },
  };
  assert.equal(readWikiDocWidthMode(storage), "constrained");
  writeWikiDocWidthMode("full", storage);
  assert.equal(map.get(WIKI_DOC_WIDTH_STORAGE_KEY), "full");
  assert.equal(readWikiDocWidthMode(storage), "full");

  writeWikiDocWidthMode("constrained", storage);
  assert.equal(map.get(WIKI_DOC_WIDTH_STORAGE_KEY), "constrained");
  assert.equal(readWikiDocWidthMode(storage), "constrained");

  // Gracefully handles failing storage implementations
  const brokenStorage = {
    getItem: () => { throw new Error("storage blocked"); },
    setItem: () => { throw new Error("quota exceeded"); },
  };
  assert.equal(readWikiDocWidthMode(brokenStorage), "constrained");
  assert.doesNotThrow(() => writeWikiDocWidthMode("full", brokenStorage));
});

test("ProjectWikiView and project-wiki.css wire full-width and constrained-width modes cleanly", () => {
  const viewSrc = fs.readFileSync(path.join(repoRoot, "src/panels/ProjectWikiView.tsx"), "utf8");
  const cssSrc = fs.readFileSync(path.join(repoRoot, "src/panels/project-wiki.css"), "utf8");

  assert.match(viewSrc, /useState<WikiDocWidthMode>\(\(\) => readWikiDocWidthMode\(\)\)/);
  assert.match(viewSrc, /data-width-toggle="true"/);
  assert.match(viewSrc, /aria-pressed=\{docWidthMode === "full"\}/);
  assert.match(viewSrc, /<div className="pw-doc-body" data-mode=\{activeAsset \? "asset" : viewMode\} data-width=\{docWidthMode\}>/);
  // Toggle button is available for any Markdown document (editable or read-only), not binary assets
  assert.match(
    viewSrc,
    /\{!activeAsset && doc && \(\s*<Tooltip[\s\S]*?data-width-toggle="true"/,
  );
  // Ensure there is only a single width toggle button in the toolbar
  const toggleMatches = viewSrc.match(/data-width-toggle="true"/g) ?? [];
  assert.equal(toggleMatches.length, 1);

  assert.match(cssSrc, /\.pw-head-icon-btn\[data-active="true"\]\s*\{/);
  assert.match(cssSrc, /\.pw-read-article\s*\{[^}]*max-width:\s*760px;/s);
  assert.match(cssSrc, /\.pw-doc-body\[data-width="full"\]\s+\.pw-read-article\s*\{[^}]*max-width:\s*none;/s);
  assert.match(
    cssSrc,
    /\.pw-doc-body\[data-width="full"\]\s+\.pw-read-article\s+\.agent-markdown-table\s+:is\(th,\s*td\)\s*\{[^}]*max-width:\s*none;/s,
  );
  assert.match(
    cssSrc,
    /\.pw-doc-body\[data-mode="edit"\]\[data-width="constrained"\]\s+\.pw-editor-textarea\s*\{[^}]*calc\(\(100%\s*-\s*760px\)\s*\/\s*2\)/s,
  );
});

test("ProjectWikiView tree aligns folders and files without a folder chevron", () => {
  const viewSrc = fs.readFileSync(path.join(repoRoot, "src/panels/ProjectWikiView.tsx"), "utf8");
  const cssSrc = fs.readFileSync(path.join(repoRoot, "src/panels/project-wiki.css"), "utf8");

  assert.doesNotMatch(viewSrc, /pw-tree-chevron/);
  assert.doesNotMatch(cssSrc, /\.pw-tree-chevron/);
  assert.match(
    viewSrc,
    /className="pw-tree-row pw-tree-dir-row"[\s\S]*?<ProjectLibraryFolderGlyph open=\{isExpanded && hasChildren\} \/>\s*<span className="pw-tree-label">\{node\.name\}<\/span>/,
  );
  assert.match(
    viewSrc,
    /className="pw-tree-row"[\s\S]*?<ProjectLibraryFileGlyph node=\{node\} \/>\s*<span className="pw-tree-label">\{node\.title \|\| node\.name\}<\/span>/,
  );
  const padMatches = viewSrc.match(/style=\{\{\s*paddingLeft:\s*8 \+ depth \* 12\s*\}\}/g) ?? [];
  assert.equal(padMatches.length, 2);
});
