import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { readDeskCss } from "./read-desk-css.mjs";

test("sidebar DEV badge renders frosted capsule with live indicator dot, Tooltip, and yielding state", () => {
  const workspaceSource = readFileSync(join(import.meta.dirname, "AgentWorkspaceWindow.tsx"), "utf8");
  assert.match(
    workspaceSource,
    /<Tooltip[\s\S]*?className="pp-sidebar-dev-anchor"[\s\S]*?className="pp-sidebar-dev-pill"[\s\S]*?className="pp-sidebar-dev-dot"[\s\S]*?className="pp-sidebar-dev-label">DEV<\/span>/,
  );
  assert.match(
    workspaceSource,
    /className="pp-sidebar-dev-sep"[\s\S]*?className="pp-sidebar-dev-state">(?:避让|\{tr\("避让",[^}]*\})<\/span>/,
  );

  const deskCss = readDeskCss(join(import.meta.dirname, "paperclip-desk.css"));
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

test("macOS menu bar icons use solid winking Mallow silhouettes for Release and Dev at 36x36 @2x", () => {
  const iconsDir = join(import.meta.dirname, "..", "..", "src-tauri", "icons");
  for (const name of ["status-template.svg", "status-dev-template.svg"]) {
    const svg = readFileSync(join(iconsDir, name), "utf8");
    assert.match(svg, /id="mallow-silhouette"/);
    assert.match(svg, /fill="#000"/);
    assert.match(svg, /fill-rule="evenodd"/);
    assert.doesNotMatch(svg, /dev-indicator-dot|wireframe/);
  }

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
