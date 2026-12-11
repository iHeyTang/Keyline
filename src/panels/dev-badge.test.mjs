import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

test("sidebar DEV badge renders frosted capsule with live indicator dot, Tooltip, and yielding state", () => {
  const workspaceSource = readFileSync(join(import.meta.dirname, "AgentWorkspaceWindow.tsx"), "utf8");
  assert.match(
    workspaceSource,
    /<Tooltip[\s\S]*?className="pp-sidebar-dev-anchor"[\s\S]*?className="pp-sidebar-dev-pill"[\s\S]*?className="pp-sidebar-dev-dot"[\s\S]*?className="pp-sidebar-dev-label">DEV<\/span>/,
  );
  assert.match(
    workspaceSource,
    /className="pp-sidebar-dev-sep"[\s\S]*?className="pp-sidebar-dev-state">避让<\/span>/,
  );

  const deskCss = readFileSync(join(import.meta.dirname, "paperclip-desk.css"), "utf8");
  assert.match(
    deskCss,
    /\.pp-sidebar-dev-pill\s*\{[^}]*border:\s*0;[^}]*border-radius:\s*999px;/,
  );
  assert.match(
    deskCss,
    /\.pp-sidebar-dev-label\s*\{[^}]*font-family:\s*var\(--keyline-font-mono\);/,
  );
  assert.match(
    deskCss,
    /:root\[data-window="agent-workspace"\]\[data-keyline-appearance="dark"\]\s+\.pp-sidebar-dev-pill\s*\{/,
  );
});

test("macOS menu bar icons use clean winking Mallow silhouettes (solid Release & wireframe Dev) at 36x36 @2x", () => {
  const iconsDir = join(import.meta.dirname, "..", "..", "src-tauri", "icons");
  const releaseSvg = readFileSync(join(iconsDir, "status-template.svg"), "utf8");
  assert.match(releaseSvg, /id="mallow-silhouette"/);
  assert.match(releaseSvg, /fill-rule="evenodd"/);

  const devSvg = readFileSync(join(iconsDir, "status-dev-template.svg"), "utf8");
  assert.match(devSvg, /id="wireframe-mallow"/);
  assert.match(devSvg, /id="eye-left"/);
  assert.match(devSvg, /id="eye-right-wink"/);
  assert.doesNotMatch(devSvg, /dev-indicator-dot/);

  for (const name of ["status-template@2x.png", "status-dev-template@2x.png"]) {
    const png = readFileSync(join(iconsDir, name));
    assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
    assert.equal(png.readUInt32BE(16), 36);
    assert.equal(png.readUInt32BE(20), 36);
  }

  const sourceSvg = readFileSync(join(iconsDir, "source.svg"), "utf8");
  assert.doesNotMatch(sourceSvg, /icon-mask|clip-path/);
  assert.match(sourceSvg, /<rect width="100" height="100" fill="url\(#bg\)"\/>/);
});
