import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import {
  exceedsHtmlPreviewLimit,
  HTML_PREVIEW_MAX_BYTES,
  htmlPreviewLink,
  htmlPreviewSandbox,
  htmlPreviewUrl,
  htmlPreviewWithLinks,
  htmlPreviewWithToolContext,
  requestHtmlPreviewToolContext,
} from "./html-preview-frame.ts";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));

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
  // The native store reserves 1 KiB beyond the original file limit for the listener.
  assert.ok(Buffer.byteLength(htmlPreviewWithLinks("").html) <= 1024);
});

test("file preview forwards a real linked thumbnail click before a restrictive file CSP and preserves local navigation", () => {
  const start = '<!-- gallery -->\n<!doctype html>\n';
  const body = '<html lang="zh-CN" data-test="a>b"><head><meta http-equiv="Content-Security-Policy" content="default-src \'none\'"></head><body></body>';
  const { html, nonce } = htmlPreviewWithLinks(start + body);
  assert.ok(html.startsWith(start + "<script>"));
  assert.ok(html.endsWith("</script>" + body));
  const frame = {};
  let removed = false;
  let click;
  const messages = [];
  const location = { href: "keyline-preview://localhost/id/index.html" };
  runInNewContext(html.slice(start.length + "<script>".length, html.indexOf("</script>")), {
    document: { currentScript: { remove() { removed = true; } } },
    location,
    parent: { postMessage(data) { messages.push(data); } },
    window: { addEventListener(name, fn) { assert.equal(name, "click"); click = fn; } },
  });
  assert.ok(removed);
  function tap(href, overrides = {}) {
    let prevented = false;
    const link = { getAttribute: () => href, hasAttribute: () => false };
    click({
      target: { closest: () => link },
      button: 0, isTrusted: true, preventDefault() { prevented = true; }, ...overrides,
    });
    return prevented;
  }
  const url = "https://canvas.example/view?projectId=42&spaceId=5&focusNodeId=frame-8#node";
  assert.equal(tap("#part-2"), false);
  location.href = "about:srcdoc";
  assert.equal(tap("#part-2"), true);
  assert.equal(location.hash, "#part-2");
  assert.equal(tap("./other.html"), false);
  assert.equal(tap(url, { defaultPrevented: true }), false);
  assert.equal(tap(url, { isTrusted: false }), true);
  assert.equal(messages.length, 0);
  assert.equal(tap(url), true);
  assert.equal(messages.length, 1);
  assert.equal(htmlPreviewLink({ source: frame, origin: "null", data: messages[0] }, frame, nonce), url);
});

test("only accepts web URLs from the current sandbox and its private click listener", () => {
  const frame = {};
  const { nonce } = htmlPreviewWithLinks("");
  const data = { type: "keyline-preview-link", nonce, href: "http://example.org/page" };
  const event = { source: frame, origin: "null", data };
  assert.equal(htmlPreviewLink(event, frame, nonce), data.href);
  assert.equal(htmlPreviewLink(event, {}, nonce), undefined);
  assert.equal(htmlPreviewLink(event, frame, htmlPreviewWithLinks("").nonce), undefined);
  assert.equal(htmlPreviewLink({ ...event, origin: "https://example.org" }, frame, nonce), undefined);
  assert.equal(htmlPreviewLink({ ...event, data: null }, frame, nonce), undefined);
  for (const href of [42, "#part-1", "//example.org", "javascript:alert(1)", "file:///tmp/doc", "data:text/html,x",
    "keyline://task/new", "https://user@example.org/", "https://example.org/\n", "https://example.org/" + "中".repeat(1000)]) {
    assert.equal(htmlPreviewLink({ ...event, data: { ...data, href } }, frame, nonce), undefined);
  }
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
  assert.match(artifactPreviewSrc, /<SandboxedHtmlFrame[^>]*mode="interactive"[^>]*onOpenLink=\{onOpenLink\}/);
  assert.match(artifactPreviewSrc, /<SandboxedHtmlFrame[^>]*mode="static"[^>]*html=\{effectivePreview\.html\}/);
  assert.match(viewersSrc, /<SandboxedHtmlFrame[^>]*mode="static"[^>]*html=\{data\.htmlBody\}/);
  assert.match(viewersSrc, /<SandboxedHtmlFrame[^>]*mode=\{entryPreview\.mode\}[^>]*onOpenLink=\{onOpenLink\}/);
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

test("tool HTML context runs before file code, responding only to the requesting parent", () => {
  const start = "<!doctype html>";
  const { html, nonce } = htmlPreviewWithToolContext(`${start}<html></html>`);
  const source = html.slice(start.length + "<script>".length, html.indexOf("</script>"));
  const messages = [];
  const parent = { postMessage(message) { messages.push(message); } };
  let receive;
  const document = { currentScript: { remove() {} }, body: null };
  runInNewContext(source, { document, parent, window: { addEventListener(_event, cb) { receive = cb; } } });
  const data = { type: "keyline-preview-tool-context-request", id: "test-request", nonce };
  const event = { data, source: parent, stopImmediatePropagation() {} };
  receive({ ...event, source: {} });
  receive({ ...event, data: { ...data, nonce: "foreign" } });
  assert.equal(messages.length, 0);
  receive(event);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].id, data.id);
  assert.equal(messages[0].type, "keyline-preview-tool-context");
  assert.equal(messages[0].nonce, nonce);
});

test("tool HTML context rejects unrelated frames and caps returned context", async () => {
  const previousWindow = globalThis.window;
  let receive;
  let request;
  const frame = { postMessage(message) { request = message; } };
  globalThis.window = {
    addEventListener(_event, callback) { receive = callback; },
    removeEventListener(_event, callback) { if (callback === receive) receive = undefined; },
  };
  try {
    const pending = requestHtmlPreviewToolContext(frame, "bound-tool-frame");
    const data = { ...request, type: "keyline-preview-tool-context", context: { selection: "选".repeat(2000), visibleText: "A\u0000" + "B".repeat(4000) } };
    const event = { source: frame, origin: "null", data };
    receive({ ...event, source: {} });
    receive({ ...event, origin: "https://unrelated.example" });
    receive({ ...event, data: { ...data, id: "old-request" } });
    assert.ok(receive);
    receive(event);
    const captured = await pending;
    assert.equal(captured.selection.length, 1200);
    assert.equal(captured.visibleText.length, 3599);
    assert.doesNotMatch(captured.visibleText, /\u0000/);
    assert.equal(receive, undefined);
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
});
