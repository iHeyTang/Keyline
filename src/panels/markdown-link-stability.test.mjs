import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import ts from "typescript";
import { agentExternalUrl, agentInternalLink } from "./agent-links.ts";

const PANELS_DIR = import.meta.dirname;

function readPanel(name) {
  return readFileSync(join(PANELS_DIR, name), "utf8");
}

function parseTsx(name) {
  const source = readPanel(name);
  return {
    source,
    sf: ts.createSourceFile(name, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX),
  };
}

test("GitLab MR markdown links pass urlTransform and render external anchors", () => {
  const sample = [
    "尚未合并或部署。[修复 MR !2606](https://gitlab.qima-inc.com/ai-ued/uxarts-glow/-/merge_requests/2606)",
    "",
    "[此前修复 !2594](https://gitlab.qima-inc.com/ai-ued/uxarts-glow/-/merge_requests/2594) · [生产产物 !2605](https://gitlab.qima-inc.com/ai-ued/uxarts-glow/-/merge_requests/2605)",
  ].join("\n");

  const hrefs = [];
  const html = renderToStaticMarkup(
    React.createElement(
      Markdown,
      {
        skipHtml: true,
        remarkPlugins: [[remarkGfm, { singleTilde: false }]],
        urlTransform(url, key) {
          if (key !== "href") return;
          if (url.startsWith("#agent-footnote-test-") || agentInternalLink(url)) return url;
          return agentExternalUrl(url)?.href;
        },
        components: {
          a: ({ href, children }) => {
            hrefs.push(href);
            return React.createElement(
              "a",
              { href, className: "agent-markdown-link", "data-reference-kind": "external" },
              children,
            );
          },
        },
      },
      sample,
    ),
  );

  assert.deepEqual(hrefs, [
    "https://gitlab.qima-inc.com/ai-ued/uxarts-glow/-/merge_requests/2606",
    "https://gitlab.qima-inc.com/ai-ued/uxarts-glow/-/merge_requests/2594",
    "https://gitlab.qima-inc.com/ai-ued/uxarts-glow/-/merge_requests/2605",
  ]);
  assert.match(html, /href="https:\/\/gitlab\.qima-inc\.com\/ai-ued\/uxarts-glow\/-\/merge_requests\/2606"[^>]*>修复 MR !2606<\/a>/);
  assert.match(html, /href="https:\/\/gitlab\.qima-inc\.com\/ai-ued\/uxarts-glow\/-\/merge_requests\/2594"[^>]*>此前修复 !2594<\/a>/);
  assert.match(html, /href="https:\/\/gitlab\.qima-inc\.com\/ai-ued\/uxarts-glow\/-\/merge_requests\/2605"[^>]*>生产产物 !2605<\/a>/);
});

test("AgentMarkdown keeps Markdown components module-stable so <a> DOM nodes never remount mid-click", () => {
  const { source, sf } = parseTsx("AgentMarkdown.tsx");

  assert.match(
    source,
    /const\s+MARKDOWN_COMPONENTS\s*:\s*Components\s*=\s*\{[\s\S]*a:\s*MarkdownAnchor/,
    "AgentMarkdown must pass a module-level MARKDOWN_COMPONENTS map with a stable MarkdownAnchor component",
  );
  assert.match(
    source,
    /components=\{MARKDOWN_COMPONENTS\}/,
    "AgentMarkdown must pass the module-level MARKDOWN_COMPONENTS constant to <Markdown>",
  );

  // Verify AgentMarkdown does NOT build inline `a:` components inside its function body.
  let inlineAnchorInsideComponent = false;
  function visit(node) {
    if (
      ts.isFunctionExpression(node)
      && node.name?.text === "AgentMarkdown"
      && node.body
    ) {
      const bodyText = node.body.getText(sf);
      if (/\ba\s*:\s*\(/.test(bodyText)) {
        inlineAnchorInsideComponent = true;
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
  assert.equal(
    inlineAnchorInsideComponent,
    false,
    "AgentMarkdown must never recreate an inline `a` component inside render/useMemo",
  );
});

test("useDeskListSidebar memoizes its return value to avoid callback/effect invalidation storms", () => {
  const source = readPanel("DeskListSidebar.tsx");
  assert.match(
    source,
    /return\s+useMemo\(\(\)\s*=>\s*\(\{[\s\S]*open,[\s\S]*setOpen,[\s\S]*setResizing,/,
    "useDeskListSidebar should memoize its returned state object",
  );
});

test("AgentWorkspaceWindow startup browser_status effect does not loop on openEmbeddedBrowser and surfaces non-chat errors", () => {
  const { source, sf } = parseTsx("AgentWorkspaceWindow.tsx");

  // Regression guard for the infinite IPC/re-render loop:
  // browser_status -> setBrowserSnapshot -> render -> new partnerListRail -> new setDocSidebarVisible -> new openEmbeddedBrowser -> re-run effect
  let browserEffectDeps = null;
  let setDocSidebarVisibleDeps = null;

  function visit(node) {
    if (
      ts.isCallExpression(node)
      && ts.isIdentifier(node.expression)
      && node.expression.text === "useEffect"
      && node.arguments.length >= 2
      && node.arguments[0].getText(sf).includes("browser_status")
    ) {
      browserEffectDeps = node.arguments[1].getText(sf);
    }
    if (
      ts.isVariableDeclaration(node)
      && ts.isIdentifier(node.name)
      && node.name.text === "setDocSidebarVisible"
      && node.initializer
      && ts.isCallExpression(node.initializer)
      && node.initializer.arguments.length >= 2
    ) {
      setDocSidebarVisibleDeps = node.initializer.arguments[1].getText(sf);
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);

  assert.ok(browserEffectDeps, "Expected startup browser_status useEffect in AgentWorkspaceWindow.tsx");
  assert.equal(
    /\bopenEmbeddedBrowser\b/.test(browserEffectDeps),
    false,
    `Startup browser_status effect must read openEmbeddedBrowser via ref instead of depending on it (got deps: ${browserEffectDeps})`,
  );

  assert.ok(setDocSidebarVisibleDeps, "Expected setDocSidebarVisible useCallback in AgentWorkspaceWindow.tsx");
  assert.equal(
    /\bpartnerListRail\b/.test(setDocSidebarVisibleDeps),
    false,
    `setDocSidebarVisible should depend on specific partnerListRail fields rather than the whole object (got deps: ${setDocSidebarVisibleDeps})`,
  );

  assert.match(
    source,
    /const\s+openExternalLink\s*=\s*useCallback\(\(url:\s*string\)\s*=>\s*\{\s*openExternalLinkImplRef\.current\(url\);\s*\},\s*\[\]\);/,
    "openExternalLink should remain referentially stable via ref indirection",
  );

  assert.match(
    source,
    /bundle\s*&&\s*error\s*&&\s*section\s*!==\s*"chat"\s*\?\s*error\s*:\s*""[\s\S]*?showWorkspaceError\(workspaceError, \{ onDismiss: \(\) => setError\(""\)/,
    "AgentWorkspaceWindow should render a dismissible error toast when errors occur outside the chat composer",
  );

  assert.match(
    source,
    /bundleInFlightRef[\s\S]*?bundleQueuedSyncRef[\s\S]*?silentBundleFailCountRef/,
    "AgentWorkspaceWindow should single-flight passive bundle syncs and retry transient silent errors before surfacing toast",
  );
});
