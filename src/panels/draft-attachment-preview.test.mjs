import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  base64ToBytes,
  bytesToBase64,
  draftAttachmentStreamUrl,
} from "./draft-attachment-preview-helpers.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../..");

test("draftAttachmentStreamUrl builds a keyline-artifact /_draft/ URL preserving extension and params", (t) => {
  for (const [platform, origin] of [
    ["MacIntel", "keyline-artifact://localhost"],
    ["Win32", "http://keyline-artifact.localhost"],
  ]) {
    t.mock.getter(navigator, "platform", () => platform);
    const url = draftAttachmentStreamUrl({
      contextId: "ctx-123",
      id: "att-456",
      name: "设计稿 final.PNG",
    });
    assert.equal(
      url,
      origin + "/_draft/file.png?contextId=ctx-123&id=att-456",
    );

    const noExt = draftAttachmentStreamUrl({
      contextId: "ctx-1",
      id: "att-2",
      name: "README",
    });
    assert.equal(
      noExt,
      origin + "/_draft/file?contextId=ctx-1&id=att-2",
    );
    t.mock.restoreAll();
  }
});

test("bytesToBase64 and base64ToBytes round-trip arbitrary binary payloads cleanly", () => {
  const bytes = new Uint8Array([0, 1, 2, 127, 128, 200, 254, 255, 72, 105]);
  const encoded = bytesToBase64(bytes);
  const decoded = base64ToBytes(encoded);
  assert.deepEqual(Array.from(decoded), Array.from(bytes));
});

test("all input composers wire unified draft attachment preview and occlusion/escape handling", () => {
  const composerSrc = fs.readFileSync(path.join(repoRoot, "src/panels/AgentComposer.tsx"), "utf8");
  const workspaceSrc = fs.readFileSync(path.join(repoRoot, "src/panels/AgentWorkspaceWindow.tsx"), "utf8");
  const xraySrc = fs.readFileSync(path.join(repoRoot, "src/panels/MatterXrayView.tsx"), "utf8");
  const launcherSrc = fs.readFileSync(path.join(repoRoot, "src/panels/Launcher.tsx"), "utf8");
  const petSrc = fs.readFileSync(path.join(repoRoot, "src/panels/DesktopPetWindow.tsx"), "utf8");
  const previewSrc = fs.readFileSync(path.join(repoRoot, "src/panels/AgentArtifactPreview.tsx"), "utf8");

  assert.match(previewSrc, /export function DraftAttachmentPreview\b/);
  assert.match(previewSrc, /export function DraftAttachmentPreviewModal\b/);
  assert.match(previewSrc, /createPortal\(/);

  assert.match(composerSrc, /agent-attachment-preview-trigger/);
  assert.match(composerSrc, /draftAttachmentStreamUrl/);
  assert.match(composerSrc, /<DraftAttachmentPreviewModal\b/);
  assert.match(composerSrc, /onPreviewOpenChange/);

  assert.match(workspaceSrc, /chatComposerPreviewOpen/);
  assert.match(workspaceSrc, /onPreviewOpenChange=\{setChatComposerPreviewOpen\}/);

  assert.match(xraySrc, /composerPreviewOpen/);
  assert.match(xraySrc, /onPreviewOpenChange=\{setComposerPreviewOpen\}/);

  assert.match(launcherSrc, /dispatch-shot-preview-btn/);
  assert.match(launcherSrc, /dispatch-file-chip-main/);
  assert.match(launcherSrc, /<DraftAttachmentPreview\b/);

  assert.match(petSrc, /dp-drop-file-preview-box/);
  assert.match(petSrc, /<DraftAttachmentPreview\b/);
});
