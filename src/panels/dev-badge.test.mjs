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

test("macOS Dev menu bar icon uses clean wireframe silhouette at 36x36 @2x", () => {
  const iconsDir = join(import.meta.dirname, "..", "..", "src-tauri", "icons");
  const svg = readFileSync(join(iconsDir, "status-dev-template.svg"), "utf8");
  assert.match(svg, /id="wireframe-pane"/);
  assert.match(svg, /id="aperture-star"/);
  assert.match(svg, /id="centered-line"/);
  assert.doesNotMatch(svg, /dev-indicator-dot/);

  const png = readFileSync(join(iconsDir, "status-dev-template@2x.png"));
  assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  assert.equal(png.readUInt32BE(16), 36);
  assert.equal(png.readUInt32BE(20), 36);
});
