import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const loadingSrc = readFileSync(new URL("./WorkspaceLoading.tsx", import.meta.url), "utf8");
const loadingCss = readFileSync(new URL("./workspace-loading.css", import.meta.url), "utf8");

test("WorkspaceLoading renders a frameless inline Mallow mark with scoped SVG ids and masked eyes", () => {
  assert.match(loadingSrc, /useId\s*\(\s*\)/);
  assert.match(loadingSrc, /stopColor="var\(--kl-loading-mallow-/);
  assert.match(loadingSrc, /className="kl-workspace-mark"/);
  assert.match(loadingSrc, /fill=\{`url\(#\$\{bodyGradientId\}\)`\}/);
  assert.match(loadingSrc, /mask=\{`url\(#\$\{faceMaskId\}\)`\}/);
  assert.match(loadingSrc, /role="status"/);
  assert.match(loadingSrc, /data-tauri-drag-region/);
  assert.match(loadingSrc, /syncLoadingMotion/);
  assert.doesNotMatch(loadingSrc, /Mallow\.svg\?inline/);
  assert.doesNotMatch(loadingSrc, /kl-workspace-mallow|kl-workspace-emblem/);
  assert.doesNotMatch(loadingSrc, /viewBox="0 0 160 104"/);
});

test("WorkspaceLoading adapts frameless monochrome Mallow tones for light (black) and dark (white) surfaces", () => {
  assert.doesNotMatch(loadingCss, /--keyline-accent|#007aff|#2563eb|#64a9ff/i);
  assert.doesNotMatch(loadingCss, /kl-mallow-float|kl-workspace-emblem/);
  assert.match(loadingCss, /--kl-loading-mallow-mid:\s*#1c1e22/);
  assert.match(loadingCss, /@media \(prefers-color-scheme: dark\)/);
  assert.match(loadingCss, /:root:not\(\[data-keyline-appearance="light"\]\) \.kl-workspace-loading/);
  assert.match(loadingCss, /:root\[data-keyline-appearance="dark"\] \.kl-workspace-loading[\s\S]*?--kl-loading-mallow-hi:\s*#ffffff/);
  assert.match(loadingCss, /\.kl-workspace-loading > \*[\s\S]*?pointer-events:\s*none/);
  assert.match(loadingCss, /@media \(max-height: 420px\)/);
  assert.match(loadingCss, /@media \(prefers-reduced-motion: no-preference\)/);
  assert.match(loadingCss, /@media \(prefers-reduced-motion: reduce\)/);
  assert.match(loadingCss, /\.pp-main > \.kl-workspace-loading/);
  assert.match(loadingCss, /\.m-root-body:not\(:has\(\.m-search-wrap, \.m-conn-banner\)\) > \.kl-workspace-loading/);
});
