import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  exceedsHtmlPreviewLimit,
  HTML_PREVIEW_MAX_BYTES,
  htmlPreviewSandbox,
  htmlPreviewUrl,
} from "./html-preview-frame.ts";

const repoRoot = path.resolve(new URL("../..", import.meta.url).pathname);

test("htmlPreviewUrl builds isolated keyline-preview URLs for macOS and Windows", () => {
  const token = "123e4567-e89b-12d3-a456-426614174000";
  assert.equal(
    htmlPreviewUrl(token, "MacIntel"),
    `keyline-preview://localhost/${token}/index.html`,
  );
  assert.equal(
    htmlPreviewUrl(token, "Win32"),
    `http://keyline-preview.localhost/${token}/index.html`,
  );
});

test("htmlPreviewSandbox enables sandboxed scripts for interactive mode and disables scripts for static mode", () => {
  const interactive = htmlPreviewSandbox("interactive");
  assert.equal(interactive, "allow-scripts allow-forms");
  assert.doesNotMatch(interactive, /allow-same-origin/);
  assert.doesNotMatch(interactive, /allow-top-navigation/);
  assert.doesNotMatch(interactive, /allow-popups/);
  assert.doesNotMatch(interactive, /allow-modals/);
  assert.doesNotMatch(interactive, /allow-downloads/);

  assert.equal(htmlPreviewSandbox("static"), "");
});

test("exceedsHtmlPreviewLimit respects UTF-8 byte lengths including multibyte CJK text", () => {
  assert.equal(exceedsHtmlPreviewLimit("hello", 5), false);
  assert.equal(exceedsHtmlPreviewLimit("hello!", 5), true);
  // Each Chinese character is 3 UTF-8 bytes
  assert.equal(exceedsHtmlPreviewLimit("日报", 6), false);
  assert.equal(exceedsHtmlPreviewLimit("日报", 5), true);
  assert.equal(HTML_PREVIEW_MAX_BYTES, 16 * 1024 * 1024);
});

test("all HTML preview surfaces use SandboxedHtmlFrame with appropriate modes and isolated CSP", () => {
  const artifactPreviewSrc = readFileSync(path.join(repoRoot, "src/panels/AgentArtifactPreview.tsx"), "utf8");
  const viewersSrc = readFileSync(path.join(repoRoot, "src/panels/RichFileViewers.tsx"), "utf8");
  const toolFormSrc = readFileSync(path.join(repoRoot, "src/panels/ToolSchemaForm.tsx"), "utf8");
  const pluginHostSrc = readFileSync(path.join(repoRoot, "src/panels/PluginWebviewHost.tsx"), "utf8");
  const frameSrc = readFileSync(path.join(repoRoot, "src/panels/SandboxedHtmlFrame.tsx"), "utf8");
  const tauriConf = JSON.parse(readFileSync(path.join(repoRoot, "src-tauri/tauri.conf.json"), "utf8"));

  // No remaining raw srcDoc iframes in preview or plugin panel views
  assert.doesNotMatch(artifactPreviewSrc, /<iframe\b[^>]*\bsrcDoc=/);
  assert.doesNotMatch(viewersSrc, /<iframe\b[^>]*\bsrcDoc=/);
  assert.doesNotMatch(toolFormSrc, /<iframe\b[^>]*\bsrcDoc=/);
  assert.doesNotMatch(pluginHostSrc, /<iframe\b[^>]*\bsrcDoc=/);

  // Interactive mode for HTML files, micro-tool HTML views, and plugin webview panels; static mode for legacy docs and emails
  assert.match(artifactPreviewSrc, /<SandboxedHtmlFrame[\s\S]*?mode="interactive"/);
  assert.match(artifactPreviewSrc, /<SandboxedHtmlFrame[^>]*mode="static"[^>]*html=\{effectivePreview\.html\}/);
  assert.match(viewersSrc, /<SandboxedHtmlFrame[^>]*mode="static"[^>]*html=\{data\.htmlBody\}/);
  assert.match(viewersSrc, /<SandboxedHtmlFrame[\s\S]*?mode=\{entryPreview\.mode\}/);
  assert.match(toolFormSrc, /<SandboxedHtmlFrame[\s\S]*?mode="interactive"[\s\S]*?html=\{result\.viewHtml\}/);
  assert.match(pluginHostSrc, /<SandboxedHtmlFrame[\s\S]*?mode="interactive"[\s\S]*?html=\{html\}/);

  // SandboxedHtmlFrame registers & releases preview tokens via Tauri IPC
  assert.match(frameSrc, /agent_html_preview_register/);
  assert.match(frameSrc, /agent_html_preview_release/);
  assert.match(frameSrc, /referrerPolicy="no-referrer"/);

  // Main window CSP stays strict (style-src 'self') while frame-src permits keyline-preview:
  const csp = tauriConf.app.security.csp;
  assert.match(csp, /style-src 'self';/);
  assert.match(csp, /frame-src [^;]*keyline-preview:/);
  assert.match(csp, /frame-src [^;]*http:\/\/keyline-preview\.localhost/);
});
