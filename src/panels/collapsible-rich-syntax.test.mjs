import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { parseInlineA2UIBlock } from "../../packages/agent/a2ui.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "../..");
const requireFromRepo = createRequire(path.join(REPO_ROOT, "package.json"));

let cachedRendererModPromise = null;
let tempBundleDir = null;

function resolvePackageUrl(specifier) {
  return pathToFileURL(requireFromRepo.resolve(specifier)).href;
}

function loadKeylineA2UIRenderer() {
  if (!cachedRendererModPromise) {
    cachedRendererModPromise = (async () => {
      const externalUrlMap = new Map([
        ["react", resolvePackageUrl("react")],
        ["react/jsx-runtime", resolvePackageUrl("react/jsx-runtime")],
        ["react-dom", resolvePackageUrl("react-dom")],
        ["react-markdown", pathToFileURL(path.join(REPO_ROOT, "node_modules/react-markdown/index.js")).href],
        ["remark-gfm", pathToFileURL(path.join(REPO_ROOT, "node_modules/remark-gfm/index.js")).href],
      ]);

      const result = await build({
        entryPoints: [path.join(REPO_ROOT, "src/a2ui/KeylineA2UIRenderer.tsx")],
        bundle: true,
        write: false,
        format: "esm",
        platform: "node",
        jsx: "automatic",
        plugins: [
          {
            name: "ssr-test-stubs",
            setup(buildCtx) {
              buildCtx.onResolve({ filter: /^(?:react|react\/jsx-runtime|react-dom|react-markdown|remark-gfm)$/ }, (args) => ({
                path: externalUrlMap.get(args.path) ?? args.path,
                external: true,
              }));
              buildCtx.onResolve({ filter: /\.(?:css|svg|png|jpe?g|webp)$/ }, (args) => ({ path: args.path, namespace: "stub" }));
              buildCtx.onResolve({ filter: /^@tauri-apps\/api\/core$/ }, () => ({ path: "tauri-core", namespace: "stub" }));
              buildCtx.onResolve({ filter: /agent-(?:diagram|chart)-renderer/ }, () => ({ path: "visual-stub", namespace: "stub" }));
              buildCtx.onLoad({ filter: /.*/, namespace: "stub" }, (args) => {
                if (args.path === "tauri-core") {
                  return { contents: "export const invoke = async () => null; export const isTauri = () => false;", loader: "js" };
                }
                if (args.path === "visual-stub") {
                  return { contents: "export const renderDiagram = async () => ({ svg: '<svg></svg>' }); export const renderChart = async () => ({ dispose: () => {} });", loader: "js" };
                }
                return { contents: "", loader: "js" };
              });
            },
          },
        ],
      });

      tempBundleDir = mkdtempSync(path.join(tmpdir(), "keyline-a2ui-ssr-"));
      const bundlePath = path.join(tempBundleDir, "renderer.mjs");
      writeFileSync(bundlePath, result.outputFiles[0].text, "utf8");
      return import(pathToFileURL(bundlePath).href);
    })();
  }
  return cachedRendererModPromise;
}

test.after(() => {
  if (tempBundleDir) {
    rmSync(tempBundleDir, { recursive: true, force: true });
    tempBundleDir = null;
  }
});

test("KeylineA2UIRenderer renders raw unfenced SQL in Collapsible as syntax-highlighted formatted SQL without autolinking URLs", async () => {
  const { KeylineA2UIRenderer } = await loadKeylineA2UIRenderer();

  const rawSql = [
    "CREATE TABLE support_user_traffic_attribution ( id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '内部主键', user_id BIGINT NOT NULL DEFAULT 0 COMMENT '用户ID（唯一）', site_host VARCHAR(64) NOT NULL DEFAULT '' COMMENT '注册站点：www.superun.com / www.superun.ai',",
    "",
    "-- Last-Touch (注册前最后一次有效外链触达，默认主口径)",
    "utm_source VARCHAR(64) NOT NULL DEFAULT '' COMMENT '末次来源，如 mofli', created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY (id), KEY idx_source (utm_source, created_at) ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='用户注册流量归因表';",
  ].join("\n");

  const surface = parseInlineA2UIBlock(JSON.stringify({
    type: "Collapsible",
    title: "展开查看完整建表 SQL（严格遵循 uxa-center DDL 规范）",
    badge: "23 列 · 4 索引",
    defaultOpen: true,
    content: rawSql,
  }), "sql-collapsible");

  assert.ok(surface);
  const html = renderToStaticMarkup(
    React.createElement(KeylineA2UIRenderer, {
      surface,
      onDataChange: () => {},
      onUserAction: () => {},
      onOpenLink: () => {},
      inline: true,
    }),
  );

  // Header & badge
  assert.match(html, /展开查看完整建表 SQL/);
  assert.match(html, /23 列 · 4 索引/);
  // Rendered as highlighted SQL CodeBlock with language badge, format toggle, and copy button
  assert.match(html, /class="a2ui-codeblock"[^>]*data-language="sql"/);
  assert.match(html, /<span class="a2ui-codeblock-lang">SQL<\/span>/);
  assert.match(html, />原文</);
  assert.match(html, />复制</);
  assert.match(html, /<span class="kl-tok-kw">CREATE<\/span>/);
  assert.match(html, /<span class="kl-tok-type">BIGINT<\/span>/);
  assert.match(html, /<span class="kl-tok-type">VARCHAR<\/span>/);
  assert.match(html, /<span class="kl-tok-comment">-- Last-Touch/);
  assert.match(html, /<span class="kl-tok-fn">CURRENT_TIMESTAMP<\/span>/);
  // Formatted across multiple indented lines, NOT collapsed into prose
  assert.match(html, /\n  user_id <span class="kl-tok-type">BIGINT<\/span>/);
  // URL inside SQL string literal must NOT be turned into a hyperlink
  assert.equal(html.includes("<a "), false, "URLs inside SQL strings must stay highlighted strings, not <a> links");
});

test("KeylineA2UIRenderer renders rich Markdown syntax (GFM tables, fenced code blocks, blockquotes, links) inside Collapsible", async () => {
  const { KeylineA2UIRenderer } = await loadKeylineA2UIRenderer();

  const richMarkdown = [
    "### 字段核查摘要",
    "",
    "> 所有字段均遵循 `NOT NULL` + 默认值规范。",
    "",
    "| 字段 | 类型 | 说明 |",
    "| --- | --- | --- |",
    "| `id` | `BIGINT` | 主键 |",
    "| `utm_source` | `VARCHAR(64)` | 来源 |",
    "",
    "```ts",
    "export interface TrafficAttribution {",
    "  userId: number;",
    "  utmSource: string;",
    "}",
    "```",
    "",
    "详见 [DDL 规范](https://docs.example.com/ddl)。",
  ].join("\n");

  const surface = parseInlineA2UIBlock(JSON.stringify({
    type: "Collapsible",
    title: "展开查看表结构说明与 TS 类型",
    defaultOpen: true,
    content: richMarkdown,
  }), "rich-md-collapsible");

  assert.ok(surface);
  const html = renderToStaticMarkup(
    React.createElement(KeylineA2UIRenderer, {
      surface,
      onDataChange: () => {},
      onUserAction: () => {},
      onOpenLink: () => {},
      inline: true,
    }),
  );

  assert.match(html, /<h3>字段核查摘要<\/h3>/);
  assert.match(html, /<blockquote>/);
  assert.match(html, /<div class="a2ui-markdown-table"/);
  assert.match(html, /<table>/);
  assert.match(html, /<span class="a2ui-codeblock-lang">TypeScript<\/span>/);
  assert.match(html, /<span class="kl-tok-kw">export<\/span>/);
  assert.match(html, /<span class="kl-tok-kw">interface<\/span>/);
  assert.match(html, /<a[^>]+href="https:\/\/docs\.example\.com\/ddl"[^>]*>DDL 规范<\/a>/);
});

test("JsonTree uses decorative chevrons and exposes each node's expanded state on its button", async () => {
  const { KeylineA2UIRenderer } = await loadKeylineA2UIRenderer();
  const surface = parseInlineA2UIBlock(JSON.stringify({
    type: "JsonTree",
    data: { group: { nested: { value: 42 } } },
  }), "json-tree");

  assert.ok(surface);
  const html = renderToStaticMarkup(
    React.createElement(KeylineA2UIRenderer, {
      surface,
      onDataChange: () => {},
      onUserAction: () => {},
      inline: false,
    }),
  );

  const toggles = html.match(/<button[^>]*class="a2ui-json-toggle"[^>]*>.*?<\/button>/g) ?? [];
  assert.equal(toggles.length, 3);
  for (const [depth, toggle] of toggles.entries()) {
    assert.match(toggle, /aria-label="[^"]+"/);
    assert.ok(toggle.includes(`aria-expanded="${depth < 2}"`));
    assert.match(toggle, /^<button[^>]*><span class="keyline-disclosure-chevron" aria-hidden="true"><\/span><\/button>$/);
  }
});

test("KeylineA2UIRenderer preserves standalone non-inline JSON CodeBlock without auto-expanding minified JSON", async () => {
  const { KeylineA2UIRenderer } = await loadKeylineA2UIRenderer();

  const minified = '{"alpha":1,"beta":"two","gamma":true,"delta":null,"epsilon":"long-value-for-test"}';
  const surface = parseInlineA2UIBlock(JSON.stringify({
    type: "CodeBlock",
    language: "json",
    code: minified,
    copyable: false,
  }), "tool-json-minified");

  assert.ok(surface);
  const html = renderToStaticMarkup(
    React.createElement(KeylineA2UIRenderer, {
      surface,
      onDataChange: () => {},
      onUserAction: () => {},
      inline: false,
    }),
  );

  // Must highlight JSON tokens without adding an unexpected header bar or expanding minified JSON
  assert.match(html, /<span class="kl-tok-prop">&quot;alpha&quot;<\/span>/);
  assert.match(html, /<span class="kl-tok-bool">true<\/span>/);
  assert.equal(html.includes("a2ui-codeblock-head"), false);
  assert.equal(html.includes("\n"), false, "non-inline tool CodeBlock must respect minified output verbatim");
});

test("AgentMarkdown highlights both labeled ```sql and unlabeled SQL code fences and provides tinted code surfaces everywhere", async () => {
  const externalUrlMap = new Map([
    ["react", resolvePackageUrl("react")],
    ["react/jsx-runtime", resolvePackageUrl("react/jsx-runtime")],
    ["react-dom", resolvePackageUrl("react-dom")],
    ["react-markdown", pathToFileURL(path.join(REPO_ROOT, "node_modules/react-markdown/index.js")).href],
    ["remark-gfm", pathToFileURL(path.join(REPO_ROOT, "node_modules/remark-gfm/index.js")).href],
    ["remend", pathToFileURL(path.join(REPO_ROOT, "node_modules/remend/dist/index.js")).href],
  ]);
  const result = await build({
    entryPoints: [path.join(REPO_ROOT, "src/panels/AgentMarkdown.tsx")],
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    jsx: "automatic",
    plugins: [
      {
        name: "agent-md-ssr-stubs",
        setup(buildCtx) {
          buildCtx.onResolve({ filter: /^(?:react|react\/jsx-runtime|react-dom|react-markdown|remark-gfm|remend)$/ }, (args) => ({
            path: externalUrlMap.get(args.path) ?? args.path,
            external: true,
          }));
          buildCtx.onResolve({ filter: /\.(?:css|svg|png|jpe?g|webp)$/ }, (args) => ({ path: args.path, namespace: "stub" }));
          buildCtx.onResolve({ filter: /^@tauri-apps\/api\/core$/ }, () => ({ path: "tauri-core", namespace: "stub" }));
          buildCtx.onResolve({ filter: /agent-(?:diagram|chart)-renderer/ }, () => ({ path: "visual-stub", namespace: "stub" }));
          buildCtx.onLoad({ filter: /.*/, namespace: "stub" }, (args) => {
            if (args.path === "tauri-core") {
              return { contents: "export const invoke = async () => null; export const isTauri = () => false;", loader: "js" };
            }
            if (args.path === "visual-stub") {
              return { contents: "export const renderDiagram = async () => ({ svg: '<svg></svg>' }); export const renderChart = async () => ({ dispose: () => {} });", loader: "js" };
            }
            if (/\.(?:svg|png|jpe?g|webp)$/.test(args.path)) {
              return { contents: 'export default "";', loader: "js" };
            }
            return { contents: "", loader: "js" };
          });
        },
      },
    ],
  });
  const dir = mkdtempSync(path.join(tmpdir(), "keyline-agent-md-ssr-"));
  try {
    const bundlePath = path.join(dir, "agent-md.mjs");
    writeFileSync(bundlePath, result.outputFiles[0].text, "utf8");
    const { AgentMarkdown } = await import(pathToFileURL(bundlePath).href);

    const unlabeledSqlFence = [
      "建表 SQL 如下：",
      "",
      "```",
      "CREATE TABLE `support_user_traffic_attribution` (",
      "  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '内部主键',",
      "  -- Last-Touch: 注册前最后一次有效外链触达",
      "  `utm_source` VARCHAR(64) NOT NULL DEFAULT '' COMMENT '末次来源'",
      ") ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;",
      "```",
    ].join("\n");

    const html = renderToStaticMarkup(
      React.createElement(AgentMarkdown, {
        text: unlabeledSqlFence,
        incomplete: false,
        onOpenLink: () => {},
      }),
    );

    assert.match(html, /class="agent-code-block"[^>]*data-has-header="true"[^>]*data-language="sql"/);
    assert.match(html, /<span class="agent-code-lang">SQL<\/span>/);
    assert.match(html, /<span class="kl-tok-kw">CREATE<\/span>/);
    assert.match(html, /<span class="kl-tok-prop">`support_user_traffic_attribution`<\/span>/);
    assert.match(html, /<span class="kl-tok-type">BIGINT<\/span>/);
    assert.match(html, /<span class="kl-tok-comment">-- Last-Touch:/);
    assert.match(html, /<span class="kl-tok-str">&#x27;内部主键&#x27;<\/span>/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // Verify CSS surface tokens apply directly to `.agent-markdown` (so MatterXrayView never gets transparent code blocks)
  const agentCss = readFileSync(path.join(REPO_ROOT, "src/panels/agent.css"), "utf8");
  const highlightTsx = readFileSync(path.join(REPO_ROOT, "src/shared/code-highlight.tsx"), "utf8");
  assert.match(agentCss, /\.agent-view,\s*\n\.agent-markdown\s*\{[\s\S]*?--agent-code-fill:\s*#f5f6f8;/);
  assert.match(agentCss, /\.agent-code-block\s*\{[\s\S]*?border:\s*1px solid var\(--agent-code-border\);[\s\S]*?background:\s*var\(--agent-code-fill\);/);
  assert.match(highlightTsx, /import "\.\/code-highlight\.css";/);
});
