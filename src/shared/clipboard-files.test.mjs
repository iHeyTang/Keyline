import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { getClipboardFiles, insertPlainTextIntoEditable, resolvePastedContent } from "./clipboard-files.ts";
import { detectArtifactPreviewKind, inferPreviewMimeType } from "../panels/artifact-preview-model.ts";
import { inspectClipboardPreview } from "./quick-tools.ts";

describe("clipboard-files paste resolution", () => {
  it("extracts video and non-image files from both clipboardData.files and items without duplicates", () => {
    const video = new File([new Uint8Array([0, 0, 0, 24])], "demo.mp4", { type: "video/mp4", lastModified: 1000 });
    const mov = new File([new Uint8Array([1, 2, 3, 4])], "clip.mov", { type: "video/quicktime", lastModified: 2000 });
    const data = {
      files: [video],
      items: [
        { kind: "file", getAsFile: () => video },
        { kind: "file", getAsFile: () => mov },
        { kind: "string", getAsFile: () => null },
      ],
    };
    const result = getClipboardFiles(data);
    assert.equal(result.length, 2);
    assert.equal(result[0].name, "demo.mp4");
    assert.equal(result[1].name, "clip.mov");
  });

  it("prefers native OS clipboard files over Finder icon PNG and filename text on Tauri", async () => {
    const finderIcon = new File([new Uint8Array([137, 80, 78, 71])], "icon.png", { type: "image/png" });
    const res = await resolvePastedContent({
      isTauri: true,
      limit: 6,
      domFiles: [finderIcon],
      plainText: "demo.mp4",
      readNativeClipboardFiles: async () => ({
        status: "files",
        files: [{
          contextId: "ctx-1",
          id: "file-1",
          name: "demo.mp4",
          mime: "video/mp4",
          size: 42_000_000,
          isImage: false,
        }],
      }),
    });
    assert.equal(res.kind, "native_files");
    if (res.kind === "native_files") {
      assert.equal(res.files.length, 1);
      assert.equal(res.files[0].name, "demo.mp4");
      assert.equal(res.files[0].mime, "video/mp4");
    }
  });

  it("returns error instead of pasting filenames text when native clipboard files exceed limit or include folders", async () => {
    const res = await resolvePastedContent({
      isTauri: true,
      limit: 1,
      domFiles: [],
      plainText: "a.mp4\nb.mp4",
      readNativeClipboardFiles: async () => ({
        status: "error",
        message: "还可以添加 1 个附件。",
      }),
    });
    assert.deepEqual(res, { kind: "error", message: "还可以添加 1 个附件。" });
  });

  it("falls back to DOM screenshot image when native clipboard has no file URLs", async () => {
    const screenshot = new File([new Uint8Array([1, 2, 3])], "image.png", { type: "image/png" });
    const res = await resolvePastedContent({
      isTauri: true,
      limit: 6,
      domFiles: [screenshot],
      plainText: "",
      readNativeClipboardFiles: async () => ({ status: "none" }),
    });
    assert.equal(res.kind, "dom_files");
    if (res.kind === "dom_files") {
      assert.equal(res.files[0].name, "image.png");
    }
  });

  it("falls back to plain text insertion when Tauri clipboard has neither native files nor DOM files", async () => {
    const res = await resolvePastedContent({
      isTauri: true,
      limit: 6,
      domFiles: [],
      plainText: "hello keyline",
      readNativeClipboardFiles: async () => ({ status: "none" }),
    });
    assert.deepEqual(res, { kind: "text", text: "hello keyline" });
  });

  it("handles browser mode synchronously without calling native clipboard", async () => {
    let called = false;
    const video = new File([new Uint8Array([9, 9])], "clip.mp4", { type: "video/mp4" });
    const withVideo = await resolvePastedContent({
      isTauri: false,
      limit: 6,
      domFiles: [video],
      plainText: "clip.mp4",
      readNativeClipboardFiles: async () => {
        called = true;
        return { status: "none" };
      },
    });
    assert.equal(called, false);
    assert.equal(withVideo.kind, "dom_files");

    const plainOnly = await resolvePastedContent({
      isTauri: false,
      limit: 6,
      domFiles: [],
      plainText: "plain",
      readNativeClipboardFiles: async () => ({ status: "none" }),
    });
    assert.deepEqual(plainOnly, { kind: "passthrough" });
  });

  it("recognizes common video extensions and keeps quick-tools preview safe for files kind", () => {
    for (const [name, expectedMime] of [
      ["demo.mp4", "video/mp4"],
      ["clip.mov", "video/quicktime"],
      ["screen.mkv", "video/x-matroska"],
      ["legacy.avi", "video/x-msvideo"],
      ["mobile.3gp", "video/3gpp"],
    ]) {
      assert.equal(detectArtifactPreviewKind({ name, mimeType: "application/octet-stream" }), "video");
      assert.equal(inferPreviewMimeType({ name, mimeType: "application/octet-stream" }), expectedMime);
    }
    assert.equal(
      inspectClipboardPreview({
        sequence: 9,
        kind: "files",
        files: [{ name: "demo.mp4", mime: "video/mp4", size: 1024 }],
      }),
      null,
    );
  });

  it("wires native clipboard paste and copy-file commands across composer, launcher, pet, and previews", () => {
    const root = new URL("../", import.meta.url);
    const composer = readFileSync(new URL("panels/AgentComposer.tsx", root), "utf8");
    const launcher = readFileSync(new URL("panels/Launcher.tsx", root), "utf8");
    const pet = readFileSync(new URL("panels/DesktopPetWindow.tsx", root), "utf8");
    const preview = readFileSync(new URL("panels/AgentArtifactPreview.tsx", root), "utf8");
    const mobile = readFileSync(new URL("web/mobile/MobilePrimitives.tsx", root), "utf8");

    assert.match(composer, /agent_read_clipboard_files/);
    assert.match(launcher, /agent_read_clipboard_files/);
    assert.match(pet, /agent_read_clipboard_files/);
    assert.match(preview, /agent_artifact_copy_file/);
    assert.match(preview, /agent_workspace_copy_file/);
    assert.match(preview, /agent_draft_attachment_copy/);
    assert.match(mobile, /getClipboardFiles/);
  });

  it("does not double-insert when replacing selected text with identical text via execCommand", () => {
    const fakeEl = {
      isConnected: true,
      disabled: false,
      readOnly: false,
      value: "hello",
      selectionStart: 0,
      selectionEnd: 5,
      focus() {},
    };
    const prevDoc = globalThis.document;
    let fallbackCalled = false;
    globalThis.document = {
      activeElement: fakeEl,
      execCommand(_cmd, _ui, text) {
        fakeEl.value = `${fakeEl.value.slice(0, fakeEl.selectionStart)}${text}${fakeEl.value.slice(fakeEl.selectionEnd)}`;
        fakeEl.selectionStart = fakeEl.selectionEnd = text.length;
        return true;
      },
    };
    try {
      insertPlainTextIntoEditable(fakeEl, "hello", () => {
        fallbackCalled = true;
      });
      assert.equal(fallbackCalled, false);
      assert.equal(fakeEl.value, "hello");
    } finally {
      globalThis.document = prevDoc;
    }
  });

  it("falls back cleanly to controlled state update when execCommand is unavailable", () => {
    const fakeEl = {
      isConnected: true,
      disabled: false,
      readOnly: false,
      value: "ab",
      selectionStart: 1,
      selectionEnd: 1,
      focus() {},
    };
    let result = null;
    insertPlainTextIntoEditable(fakeEl, "XY", (nextText, nextCaret) => {
      result = { nextText, nextCaret };
    });
    assert.deepEqual(result, { nextText: "aXYb", nextCaret: 3 });
  });
});
