import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { deflateRawSync } from "node:zlib";
import test from "node:test";
import {
  ARCHIVE_HORIZONTAL_MIN_PX,
  ARCHIVE_VERTICAL_MIN_PX,
  canOpenArtifactExternally,
  canSniffAsPlainText,
  clampArchiveSplitSize,
  computeArchiveSidebarInitialHeight,
  computeInlineMediaLayout,
  computeMediaGalleryRows,
  detectArtifactPreviewKind,
  extractZipEntryBytes,
  formatArtifactDetails,
  formatMediaTime,
  inferPreviewMimeType,
  isLikelyUtf8Text,
  parseDelimitedTable,
  parseZipDirectory,
  partitionArtifactGallerySegments,
  pickSmartVideoPreviewTime,
  resolvePreviewTextForCopy,
  shouldPreviewArtifactInSidebar,
  supportsNativeVideoPoster,
  MAX_FULL_TEXT_COPY_BYTES,
} from "./artifact-preview-model.ts";

function buildTestZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const item of entries) {
    const nameBytes = Buffer.from(item.name, "utf8");
    const raw = Buffer.from(item.content, "utf8");
    const method = item.deflate ? 8 : 0;
    const payload = item.deflate ? deflateRawSync(raw) : raw;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt32LE(0, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(raw.length, 22);
    localHeader.writeUInt16LE(nameBytes.length, 26);
    localHeader.writeUInt16LE(0, 28);
    localParts.push(localHeader, nameBytes, payload);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt32LE(0, 16);
    centralHeader.writeUInt32LE(payload.length, 20);
    centralHeader.writeUInt32LE(raw.length, 24);
    centralHeader.writeUInt16LE(nameBytes.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt32LE(offset, 42);
    centralParts.push(centralHeader, nameBytes);

    offset += localHeader.length + nameBytes.length + payload.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return new Uint8Array(Buffer.concat([...localParts, centralDir, eocd]));
}

test("detectArtifactPreviewKind and inferPreviewMimeType classify video, audio, images, PDF, ZIP, HTML, CSV, code, and text even from octet-stream", () => {
  assert.equal(detectArtifactPreviewKind({ name: "片头.mp4", mimeType: "application/octet-stream" }), "video");
  assert.equal(inferPreviewMimeType({ name: "片头.mp4", mimeType: "application/octet-stream" }), "video/mp4");
  assert.equal(detectArtifactPreviewKind({ name: "clip.mov", mimeType: "video/quicktime" }), "video");
  assert.equal(detectArtifactPreviewKind({ name: "bgm.mp3", mimeType: "application/octet-stream" }), "audio");
  assert.equal(inferPreviewMimeType({ name: "bgm.mp3", mimeType: "" }), "audio/mpeg");
  assert.equal(detectArtifactPreviewKind({ name: "voice.m4a", mimeType: "audio/mp4" }), "audio");
  assert.equal(detectArtifactPreviewKind({ name: "logo.svg", mimeType: "image/svg+xml" }), "image");
  assert.equal(detectArtifactPreviewKind({ name: "cover.webp", mimeType: "application/octet-stream" }), "image");
  assert.equal(detectArtifactPreviewKind({ name: "report.pdf", mimeType: "application/octet-stream" }), "pdf");
  assert.equal(detectArtifactPreviewKind({ name: "project.zip", mimeType: "application/octet-stream" }), "zip");
  assert.equal(detectArtifactPreviewKind({ name: "index.html", mimeType: "text/html" }), "html");
  assert.equal(detectArtifactPreviewKind({ name: "metrics.csv", mimeType: "application/octet-stream" }), "csv");
  assert.equal(detectArtifactPreviewKind({ name: "intro.tsx", mimeType: "application/octet-stream" }), "code");
  assert.equal(detectArtifactPreviewKind({ name: "subtitles.srt", mimeType: "application/x-subrip" }), "text");
  assert.equal(detectArtifactPreviewKind({ name: "chart.vl.json", mimeType: "application/json" }), "vega-lite");
  assert.equal(detectArtifactPreviewKind({ name: "flow.mmd", mimeType: "text/plain" }), "mermaid");

  assert.match(formatArtifactDetails({ name: "片头.mp4", mimeType: "video/mp4", size: 2.7 * 1024 * 1024 }), /MP4 视频 · 2\.7 MiB/);
  assert.match(formatArtifactDetails({ name: "bgm.mp3", mimeType: "audio/mpeg", size: 512 * 1024 }), /MP3 音频 · 512 KiB/);
  assert.match(formatArtifactDetails({ name: "工程.zip", mimeType: "application/zip", size: 8400 }), /ZIP 压缩包/);

  // Security allowlist for system open
  assert.equal(canOpenArtifactExternally("片头.mp4"), true);
  assert.equal(canOpenArtifactExternally("bgm.mp3"), true);
  assert.equal(canOpenArtifactExternally("slides.pptx"), true);
  assert.equal(canOpenArtifactExternally("隐私说明.docx"), true);
  assert.equal(canOpenArtifactExternally("budget.xlsx"), true);
  assert.equal(canOpenArtifactExternally("book.epub"), true);
  assert.equal(canOpenArtifactExternally("run.sh"), false);
  assert.equal(canOpenArtifactExternally("installer.dmg"), false);
  assert.equal(canOpenArtifactExternally("script.command"), false);
});

test("detectArtifactPreviewKind classifies Office, RTF, iWork, EPUB, EML, TAR/GZ, fonts, and extensionless text files", () => {
  assert.equal(detectArtifactPreviewKind({ name: "02-superun 隐私声明模块说明.docx", mimeType: "application/octet-stream" }), "docx");
  assert.equal(detectArtifactPreviewKind({ name: "notes.odt", mimeType: "application/octet-stream" }), "docx");
  assert.equal(detectArtifactPreviewKind({ name: "memo.rtf", mimeType: "application/rtf" }), "rtf");
  assert.equal(detectArtifactPreviewKind({ name: "legacy.doc", mimeType: "application/msword" }), "legacy-doc");
  assert.equal(detectArtifactPreviewKind({ name: "budget.xlsx", mimeType: "application/octet-stream" }), "spreadsheet");
  assert.equal(detectArtifactPreviewKind({ name: "sheet.ods", mimeType: "application/octet-stream" }), "spreadsheet");
  assert.equal(detectArtifactPreviewKind({ name: "deck.pptx", mimeType: "application/octet-stream" }), "presentation");
  assert.equal(detectArtifactPreviewKind({ name: "talk.odp", mimeType: "application/octet-stream" }), "presentation");
  assert.equal(detectArtifactPreviewKind({ name: "proposal.pages", mimeType: "application/octet-stream" }), "iwork");
  assert.equal(detectArtifactPreviewKind({ name: "finance.numbers", mimeType: "application/octet-stream" }), "iwork");
  assert.equal(detectArtifactPreviewKind({ name: "launch.key", mimeType: "application/octet-stream" }), "iwork");
  assert.equal(detectArtifactPreviewKind({ name: "manual.epub", mimeType: "application/octet-stream" }), "epub");
  assert.equal(detectArtifactPreviewKind({ name: "notice.eml", mimeType: "message/rfc822" }), "email");
  assert.equal(detectArtifactPreviewKind({ name: "release.tar.gz", mimeType: "application/gzip" }), "archive");
  assert.equal(detectArtifactPreviewKind({ name: "bundle.tgz", mimeType: "application/octet-stream" }), "archive");
  assert.equal(detectArtifactPreviewKind({ name: "server.log.gz", mimeType: "application/gzip" }), "archive");
  assert.equal(detectArtifactPreviewKind({ name: "Inter.woff2", mimeType: "application/octet-stream" }), "font");
  assert.equal(detectArtifactPreviewKind({ name: "Dockerfile", mimeType: "application/octet-stream" }), "code");
  assert.equal(detectArtifactPreviewKind({ name: "Makefile", mimeType: "application/octet-stream" }), "code");
  assert.equal(detectArtifactPreviewKind({ name: "LICENSE", mimeType: "application/octet-stream" }), "text");
  assert.equal(detectArtifactPreviewKind({ name: "events.jsonl", mimeType: "application/octet-stream" }), "code");

  assert.match(formatArtifactDetails({ name: "说明.docx", mimeType: "application/octet-stream", size: 19_200 }), /Word 文档/);
  assert.match(formatArtifactDetails({ name: "报表.xlsx", mimeType: "application/octet-stream", size: 40_000 }), /Excel 表格/);
  assert.match(formatArtifactDetails({ name: "路演.pptx", mimeType: "application/octet-stream", size: 120_000 }), /PowerPoint 演示/);
  assert.match(formatArtifactDetails({ name: "归档.tar.gz", mimeType: "application/gzip", size: 4096 }), /TAR\.GZ 压缩包/);

  // Text sniffing guardrails
  assert.equal(canSniffAsPlainText("custom.weirdext"), true);
  assert.equal(canSniffAsPlainText("disk.dmg"), false);
  assert.equal(canSniffAsPlainText("app.sqlite"), false);
  assert.equal(isLikelyUtf8Text(new TextEncoder().encode("你好 Keyline\nline 2")), true);
  assert.equal(isLikelyUtf8Text(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01])), false);
});

test("parseDelimitedTable parses RFC-4180 CSV with quoted commas and escaped quotes", () => {
  const csv = 'name,note,score\n"Alice, A.","Says ""hi""",98\nBob,Simple,87\n';
  const parsed = parseDelimitedTable(csv, ",");
  assert.deepEqual(parsed.headers, ["name", "note", "score"]);
  assert.deepEqual(parsed.rows, [
    ["Alice, A.", 'Says "hi"', "98"],
    ["Bob", "Simple", "87"],
  ]);
  assert.equal(parsed.truncatedRows, false);
});

test("parseZipDirectory and extractZipEntryBytes list and decompress stored and deflated ZIP files", async () => {
  const zip = buildTestZip([
    { name: "src/Intro.tsx", content: "export const FPS = 30;\n", deflate: true },
    { name: "README.md", content: "# 片头工程\n1080x1920", deflate: false },
  ]);
  const entries = parseZipDirectory(zip);
  assert.deepEqual(entries.map((e) => e.name), ["README.md", "src/Intro.tsx"]);

  const readmeBytes = await extractZipEntryBytes(zip, entries[0]);
  assert.equal(new TextDecoder().decode(readmeBytes), "# 片头工程\n1080x1920");

  const tsxBytes = await extractZipEntryBytes(zip, entries[1]);
  assert.equal(new TextDecoder().decode(tsxBytes), "export const FPS = 30;\n");
});

test("computeInlineMediaLayout sizes portrait, square, and landscape media compactly and picks smart preview timestamps", () => {
  // 9:16 portrait video (1080x1920) -> compact 208px height with 156px min card width
  const vertical = computeInlineMediaLayout(1080, 1920, "video");
  assert.deepEqual(vertical, {
    cardWidth: 156,
    stageWidth: 117,
    stageHeight: 208,
    aspectRatio: "1080 / 1920",
    exactFit: false,
    fit: "contain",
  });

  // 3:4 portrait video (1080x1440) -> 156x208 exact fit
  const threeFour = computeInlineMediaLayout(1080, 1440, "video");
  assert.deepEqual(threeFour, {
    cardWidth: 156,
    stageWidth: 156,
    stageHeight: 208,
    aspectRatio: "1080 / 1440",
    exactFit: true,
    fit: "exact",
  });

  // 16:9 landscape video (1920x1080) -> 288x162 exact fit
  const wide = computeInlineMediaLayout(1920, 1080, "video");
  assert.deepEqual(wide, {
    cardWidth: 288,
    stageWidth: 288,
    stageHeight: 162,
    aspectRatio: "1920 / 1080",
    exactFit: true,
    fit: "exact",
  });

  // 1:1 square video -> 184x184 exact fit
  const square = computeInlineMediaLayout(1080, 1080, "video");
  assert.deepEqual(square, {
    cardWidth: 184,
    stageWidth: 184,
    stageHeight: 184,
    aspectRatio: "1080 / 1080",
    exactFit: true,
    fit: "exact",
  });

  // Ultra-tall 9:21 video caps height at 208 and keeps minimum card width
  const ultraTall = computeInlineMediaLayout(900, 2100, "video");
  assert.equal(ultraTall.cardWidth, 156);
  assert.equal(ultraTall.stageWidth, 89);
  assert.equal(ultraTall.stageHeight, 208);
  assert.equal(ultraTall.exactFit, false);
  assert.equal(ultraTall.fit, "contain");

  // Single images share the 228px max height and [0.56, 3.6] ratio clamp with cover fallback
  assert.deepEqual(computeInlineMediaLayout(1920, 1080, "image"), {
    cardWidth: 405,
    stageWidth: 405,
    stageHeight: 228,
    aspectRatio: "1920 / 1080",
    exactFit: true,
    fit: "exact",
  });
  assert.deepEqual(computeInlineMediaLayout(1080, 1920, "image"), {
    cardWidth: 128,
    stageWidth: 128,
    stageHeight: 228,
    aspectRatio: "1080 / 1920",
    exactFit: true,
    fit: "exact",
  });
  assert.deepEqual(computeInlineMediaLayout(2880, 900, "image"), {
    cardWidth: 480,
    stageWidth: 480,
    stageHeight: 150,
    aspectRatio: "2880 / 900",
    exactFit: true,
    fit: "exact",
  });
  // Ultra-tall full-page capture clamps to 0.56 with top-aligned cover crop
  assert.deepEqual(computeInlineMediaLayout(1280, 5000, "image"), {
    cardWidth: 128,
    stageWidth: 128,
    stageHeight: 228,
    aspectRatio: "0.56",
    exactFit: true,
    fit: "cover-top",
  });
  // Ultra-wide ribbon clamps to 3.6 with centered cover crop
  assert.deepEqual(computeInlineMediaLayout(4000, 400, "image"), {
    cardWidth: 480,
    stageWidth: 480,
    stageHeight: 133,
    aspectRatio: "3.6",
    exactFit: true,
    fit: "cover-center",
  });

  // Invalid dimensions
  assert.equal(computeInlineMediaLayout(0, 1080, "video"), null);
  assert.equal(computeInlineMediaLayout(Number.NaN, 1080, "video"), null);

  // Smart fallback preview timestamps skip black intro frames
  assert.equal(pickSmartVideoPreviewTime(0), 0);
  assert.equal(pickSmartVideoPreviewTime(0.3), 0);
  assert.equal(pickSmartVideoPreviewTime(Number.NaN), 0);
  assert.equal(pickSmartVideoPreviewTime(60), 1.8);
  assert.equal(pickSmartVideoPreviewTime(10), 1.2);
  assert.equal(pickSmartVideoPreviewTime(2), 0.5);

  // Time formatting
  assert.equal(formatMediaTime(0), "0:00");
  assert.equal(formatMediaTime(4.8), "0:04");
  assert.equal(formatMediaTime(65), "1:05");
  assert.equal(formatMediaTime(3661), "1:01:01");
  assert.equal(formatMediaTime(Number.NaN), "0:00");

  // Multi-media container wraps horizontally so 16:9 + 9:16 videos sit side by side,
  // while non-media file cards always claim their own full flex row without being clamped by max-width
  const agentCss = readFileSync(new URL("./agent.css", import.meta.url), "utf8");
  const artifactsRule = agentCss.match(/\.agent-artifacts\s*\{[^}]*\}/s)?.[0] ?? "";
  assert.match(artifactsRule, /display:\s*flex/);
  assert.match(artifactsRule, /flex-wrap:\s*wrap/);
  const fileCardRowRule = agentCss.match(/\.agent-artifacts\s*>\s*\.agent-file-card-row\s*\{[^}]*\}/s)?.[0] ?? "";
  assert.match(fileCardRowRule, /flex:\s*0\s+0\s+100%/);
  assert.doesNotMatch(fileCardRowRule, /max-width:/);
  const previewSrc = readFileSync(new URL("./AgentArtifactPreview.tsx", import.meta.url), "utf8");
  assert.match(previewSrc, /<div className="agent-file-card-row">\s*<StreamCard[^>]*className="agent-file-card"/s);
});

test("shouldPreviewArtifactInSidebar routes all artifact badges and cards (including media) to the Files sidebar", () => {
  assert.equal(shouldPreviewArtifactInSidebar({ name: "Mofli产品机会评估.md", mimeType: "text/markdown" }), true);
  assert.equal(shouldPreviewArtifactInSidebar({ name: "report.pdf", mimeType: "application/pdf" }), true);
  assert.equal(shouldPreviewArtifactInSidebar({ name: "metrics.csv", mimeType: "text/csv" }), true);
  assert.equal(shouldPreviewArtifactInSidebar({ name: "preview.html", mimeType: "text/html" }), true);
  assert.equal(shouldPreviewArtifactInSidebar({ name: "config.json", mimeType: "application/json" }), true);
  assert.equal(shouldPreviewArtifactInSidebar({ name: "notes.txt", mimeType: "text/plain" }), true);
  assert.equal(shouldPreviewArtifactInSidebar({ name: "bundle.zip", mimeType: "application/zip" }), true);
  assert.equal(shouldPreviewArtifactInSidebar({ name: "brief.docx", mimeType: "application/octet-stream" }), true);
  assert.equal(shouldPreviewArtifactInSidebar({ name: "cover.png", mimeType: "image/png" }), true);
  assert.equal(shouldPreviewArtifactInSidebar({ name: "demo.mp4", mimeType: "video/mp4" }), true);
  assert.equal(shouldPreviewArtifactInSidebar({ name: "voice.mp3", mimeType: "audio/mpeg" }), true);
});

test("MatterXrayView and AgentWorkspaceWindow route all artifact badges and cards into the Files sidebar", () => {
  const matterSrc = readFileSync(new URL("./MatterXrayView.tsx", import.meta.url), "utf8");
  const workspaceSrc = readFileSync(new URL("./AgentWorkspaceWindow.tsx", import.meta.url), "utf8");
  const filesExtSrc = readFileSync(new URL("./ConversationFilesExtension.tsx", import.meta.url), "utf8");
  const chatTurnSrc = readFileSync(new URL("./ChatTurnRow.tsx", import.meta.url), "utf8");

  assert.match(matterSrc, /shouldPreviewArtifactInSidebar/);
  assert.match(matterSrc, /activeArtifact:\s*activeSidebarArtifact/);
  assert.match(matterSrc, /artifactOpenSeq:\s*matterArtifactOpenSeq/);
  assert.doesNotMatch(matterSrc, /onPreviewArtifact=\{setPreviewArtifact\}/);
  assert.doesNotMatch(matterSrc, /onOpenPreview=\{setPreviewArtifact\}/);
  assert.doesNotMatch(matterSrc, /<AgentArtifactCard[^>]*setPreviewArtifact/);

  assert.match(workspaceSrc, /shouldPreviewArtifactInSidebar/);
  assert.match(workspaceSrc, /activeArtifact:\s*activeSidebarArtifact/);
  assert.match(workspaceSrc, /artifactOpenSeq:\s*sidebarArtifactOpenSeq/);
  assert.doesNotMatch(workspaceSrc, /onPreviewArtifact=\{setChatPreviewArtifact\}/);
  assert.doesNotMatch(workspaceSrc, /onOpenPreview=\{setChatPreviewArtifact\}/);
  assert.doesNotMatch(workspaceSrc, /<AgentArtifactCard[^>]*setChatPreviewArtifact/);

  assert.match(filesExtSrc, /artifactOpenSeq/);
  assert.match(filesExtSrc, /setSelectedSharedKey\(`art:\$\{activeArtifact\.id\}`\)/);
  assert.match(chatTurnSrc, /dedupeTurnArtifacts/);
});

test("agent-file-document fills available sidebar width without a narrow column cap", () => {
  const artifactCss = readFileSync(new URL("./agent-artifact.css", import.meta.url), "utf8");
  const docRule = artifactCss.match(/^\.agent-file-document\s*\{[^}]*\}/ms)?.[0] ?? "";
  assert.ok(docRule, "expected base .agent-file-document rule in agent-artifact.css");
  assert.match(docRule, /width:\s*100%/);
  assert.match(docRule, /max-width:\s*none/);
  assert.doesNotMatch(docRule, /max-width:\s*70ch/);
  assert.doesNotMatch(docRule, /margin-inline:\s*auto/);

  const compactRule = artifactCss.match(/\.agent-file-preview\[data-compact="true"\]\s+\.agent-file-document\s*\{[^}]*\}/s)?.[0] ?? "";
  assert.ok(compactRule, "expected compact .agent-file-document rule in agent-artifact.css");
  assert.doesNotMatch(compactRule, /max-width:/);
});

test("archive explorer computes tight initial height for small archives and clamps dragged split sizes", () => {
  // 3 files should hug tightly around ~140px instead of wasting 38% of a tall sidebar
  const threeFiles = computeArchiveSidebarInitialHeight(3, 900);
  assert.equal(threeFiles, 140);
  assert.ok(threeFiles < 180);

  // 1 file respects compact floor
  const oneFile = computeArchiveSidebarInitialHeight(1, 900);
  assert.ok(oneFile >= ARCHIVE_VERTICAL_MIN_PX && oneFile <= 90);

  // Many files cap cleanly at <= 260px
  const manyFiles = computeArchiveSidebarInitialHeight(50, 900);
  assert.equal(manyFiles, 260);

  // Vertical drag clamps between min and max while leaving room for the preview pane
  assert.equal(clampArchiveSplitSize(10, 800, "vertical"), ARCHIVE_VERTICAL_MIN_PX);
  assert.equal(clampArchiveSplitSize(760, 800, "vertical"), 624);
  assert.equal(clampArchiveSplitSize(280, 800, "vertical"), 280);

  // Horizontal drag clamps cleanly
  assert.equal(clampArchiveSplitSize(50, 900, "horizontal"), ARCHIVE_HORIZONTAL_MIN_PX);
  assert.equal(clampArchiveSplitSize(700, 900, "horizontal"), 540);

  // Verify resizer handle & collapse controls are wired in RichFileViewers and CSS
  const viewersSrc = readFileSync(new URL("./RichFileViewers.tsx", import.meta.url), "utf8");
  const artifactCss = readFileSync(new URL("./agent-artifact.css", import.meta.url), "utf8");
  assert.match(viewersSrc, /className="agent-zip-resizer"/);
  assert.match(viewersSrc, /role="separator"/);
  assert.match(viewersSrc, /agent-zip-collapse-btn/);
  assert.match(artifactCss, /cursor:\s*row-resize/);
  assert.match(artifactCss, /cursor:\s*col-resize/);
});

test("resolvePreviewTextForCopy handles plain text, formatted/raw JSON, full-file fetch for truncated previews, gzip text archives, and safe fallbacks", async () => {
  // Non-truncated Markdown / plain text returns exact source without calling loadFullBytes
  let loadCalled = false;
  const md = await resolvePreviewTextForCopy({
    text: "# 标题\n正文内容",
    truncated: false,
    loadFullBytes: async () => {
      loadCalled = true;
      return new Uint8Array();
    },
  });
  assert.deepEqual(md, { text: "# 标题\n正文内容", copiedFullFile: true });
  assert.equal(loadCalled, false);

  // JSON respects active view mode (formatted vs raw)
  const rawJson = '{"a":1,"b":2}';
  const prettyJson = '{\n  "a": 1,\n  "b": 2\n}';
  assert.deepEqual(
    await resolvePreviewTextForCopy({
      text: rawJson,
      truncated: false,
      formattedJson: prettyJson,
      jsonViewMode: "formatted",
    }),
    { text: prettyJson, copiedFullFile: true },
  );
  assert.deepEqual(
    await resolvePreviewTextForCopy({
      text: rawJson,
      truncated: false,
      formattedJson: prettyJson,
      jsonViewMode: "raw",
    }),
    { text: rawJson, copiedFullFile: true },
  );

  // Truncated plain-text preview fetches and decodes the complete file when within size cap
  const fullContent = "第一段\n" + "x".repeat(400) + "\n结尾";
  const truncatedResult = await resolvePreviewTextForCopy({
    text: "第一段\n",
    truncated: true,
    fileSize: fullContent.length,
    loadFullBytes: async () => new TextEncoder().encode(fullContent),
  });
  assert.deepEqual(truncatedResult, { text: fullContent, copiedFullFile: true });

  // Truncated standalone .gz text archive decompresses via gunzip before decoding
  const gzDecoded = await resolvePreviewTextForCopy({
    text: "preview-slice",
    truncated: true,
    fileSize: 1024,
    isGzipTextArchive: true,
    loadFullBytes: async () => new Uint8Array([1, 2, 3]),
    gunzip: async () => new TextEncoder().encode("full-gunzipped-log-line\n"),
  });
  assert.deepEqual(gzDecoded, { text: "full-gunzipped-log-line\n", copiedFullFile: true });

  // Files exceeding MAX_FULL_TEXT_COPY_BYTES skip full read and gracefully copy preview slice
  let oversizedReadCalled = false;
  const oversized = await resolvePreviewTextForCopy({
    text: "partial-preview",
    truncated: true,
    fileSize: MAX_FULL_TEXT_COPY_BYTES + 1,
    loadFullBytes: async () => {
      oversizedReadCalled = true;
      return new Uint8Array();
    },
  });
  assert.deepEqual(oversized, { text: "partial-preview", copiedFullFile: false });
  assert.equal(oversizedReadCalled, false);

  // Read failure falls back to preview slice, while AbortError propagates
  const fallback = await resolvePreviewTextForCopy({
    text: "partial-preview",
    truncated: true,
    fileSize: 512 * 1024,
    loadFullBytes: async () => {
      throw new Error("disk error");
    },
  });
  assert.deepEqual(fallback, { text: "partial-preview", copiedFullFile: false });

  await assert.rejects(
    () => resolvePreviewTextForCopy({
      text: "partial-preview",
      truncated: true,
      fileSize: 512 * 1024,
      loadFullBytes: async () => {
        const err = new Error("aborted");
        err.name = "AbortError";
        throw err;
      },
    }),
    { name: "AbortError" },
  );
});

test("FilePreviewCore and ArchiveExplorerView wire one-click copy actions for plain-text previews", () => {
  const previewSrc = readFileSync(new URL("./AgentArtifactPreview.tsx", import.meta.url), "utf8");
  const viewersSrc = readFileSync(new URL("./RichFileViewers.tsx", import.meta.url), "utf8");
  const artifactCss = readFileSync(new URL("./agent-artifact.css", import.meta.url), "utf8");

  assert.match(previewSrc, /resolvePreviewTextForCopy/);
  assert.match(previewSrc, /copyTextToClipboard/);
  assert.match(previewSrc, /const canCopyText = effectivePreview\?\.kind === "text" && effectivePreview\.text\.length > 0/);
  assert.match(previewSrc, /<CopyTextAction\b/);
  assert.match(previewSrc, /className="agent-file-copy-btn"/);

  assert.match(viewersSrc, /resolvePreviewTextForCopy/);
  assert.match(viewersSrc, /copyTextToClipboard/);
  assert.match(viewersSrc, /className="agent-file-copy-btn agent-zip-copy-btn"/);

  assert.match(artifactCss, /\.agent-file-copy-btn\[data-copied="true"\]/);
  assert.match(artifactCss, /\.agent-zip-copy-btn\b/);
});

test("supportsNativeVideoPoster is enabled only on macOS Tauri runtimes", () => {
  assert.equal(supportsNativeVideoPoster("demo.mp4", "MacIntel", true), true);
  assert.equal(supportsNativeVideoPoster("clip.mov", "MacARM64", true), true);
  assert.equal(supportsNativeVideoPoster("demo.webm", "MacIntel", true), false);
  assert.equal(supportsNativeVideoPoster("demo.mp4", "Win32", true), false);
  assert.equal(supportsNativeVideoPoster("demo.mp4", "Linux x86_64", true), false);
  assert.equal(supportsNativeVideoPoster("demo.mp4", "MacIntel", false), false);
});

test("computeMediaGalleryRows aligns mixed wide, desktop, and mobile screenshots into equal-height rows", () => {
  // Mirrors a real 5-shot deliverable: stitched comparison + 3 desktop screenshots + 1 mobile shot
  const fiveMixed = computeMediaGalleryRows([
    { id: "diff", kind: "image", width: 2880, height: 900 },
    { id: "desk-1", kind: "image", width: 1440, height: 900 },
    { id: "desk-2", kind: "image", width: 1440, height: 900 },
    { id: "desk-3", kind: "image", width: 1440, height: 900 },
    { id: "mobile", kind: "image", width: 390, height: 520 },
  ], 704);

  assert.equal(fiveMixed.length, 2);
  assert.deepEqual(fiveMixed[0].items.map((item) => item.id), ["diff", "desk-1"]);
  assert.deepEqual(fiveMixed[1].items.map((item) => item.id), ["desk-2", "desk-3", "mobile"]);

  for (const row of fiveMixed) {
    assert.equal(row.justified, true);
    assert.ok(row.height >= 124 && row.height <= 228, `unexpected row height ${row.height}`);
    const totalWidth = row.items.reduce((sum, tile) => sum + tile.width, 0) + 8 * (row.items.length - 1);
    assert.equal(totalWidth, 704);
    for (const tile of row.items) {
      assert.equal(tile.height, row.height);
      assert.equal(tile.fit, "exact");
    }
  }

  // Narrow sidebar container reflows the same 5 screenshots cleanly without crushing the stitched diff
  const narrow = computeMediaGalleryRows([
    { id: "diff", kind: "image", width: 2880, height: 900 },
    { id: "desk-1", kind: "image", width: 1440, height: 900 },
    { id: "desk-2", kind: "image", width: 1440, height: 900 },
    { id: "desk-3", kind: "image", width: 1440, height: 900 },
    { id: "mobile", kind: "image", width: 390, height: 520 },
  ], 420);
  assert.equal(narrow.length, 3);
  assert.deepEqual(narrow[0].items.map((item) => item.id), ["diff"]);
  assert.deepEqual(narrow[1].items.map((item) => item.id), ["desk-1", "desk-2"]);
  assert.deepEqual(narrow[2].items.map((item) => item.id), ["desk-3", "mobile"]);
  for (const row of narrow) {
    const totalWidth = row.items.reduce((sum, tile) => sum + tile.width, 0) + 8 * (row.items.length - 1);
    assert.equal(totalWidth, 420);
  }
});

test("computeMediaGalleryRows avoids orphan rows, caps portrait rows, and clamps extreme ratios gracefully", () => {
  // 4 identical 16:10 screenshots choose symmetrical 2+2 rather than 3+1 orphan
  const fourDesk = computeMediaGalleryRows(
    [1, 2, 3, 4].map((idx) => ({ id: `d${idx}`, kind: "image", width: 1440, height: 900 })),
    704,
  );
  assert.deepEqual(fourDesk.map((r) => r.items.length), [2, 2]);
  assert.equal(fourDesk[0].height, fourDesk[1].height);

  // 2 narrow 9:16 mobile screenshots do NOT stretch to 600px tall; they stay compact and left-aligned
  const twoPortraits = computeMediaGalleryRows([
    { id: "p1", kind: "image", width: 1080, height: 1920 },
    { id: "p2", kind: "image", width: 1080, height: 1920 },
  ], 704);
  assert.equal(twoPortraits.length, 1);
  assert.equal(twoPortraits[0].justified, false);
  assert.equal(twoPortraits[0].height, 180);
  assert.equal(twoPortraits[0].items[0].height, twoPortraits[0].items[1].height);
  assert.equal(twoPortraits[0].items[0].fit, "exact");

  // Extreme full-page capture and ultra-wide strip clamp safely without sliver collapse
  const extremes = computeMediaGalleryRows([
    { id: "fullpage", kind: "image", width: 1280, height: 5000 },
    { id: "ribbon", kind: "image", width: 4800, height: 400 },
    { id: "portrait-video", kind: "video", width: 1080, height: 1920 },
  ], 704);
  const byId = new Map(extremes.flatMap((row) => row.items).map((tile) => [tile.id, tile]));
  assert.equal(byId.get("fullpage")?.fit, "cover-top");
  assert.ok((byId.get("fullpage")?.width ?? 0) >= 84);
  assert.equal(byId.get("ribbon")?.fit, "cover-center");
  assert.ok((byId.get("ribbon")?.height ?? 0) >= 124);
  assert.equal(byId.get("portrait-video")?.fit, "contain");
  assert.ok((byId.get("portrait-video")?.width ?? 0) >= 100);

  // Unloaded items still produce clean equal-height rows
  const unloaded = computeMediaGalleryRows([
    { id: "u1", kind: "image", width: null, height: null },
    { id: "u2", kind: "video", width: null, height: null },
  ], 704);
  assert.equal(unloaded.length, 1);
  assert.equal(unloaded[0].items[0].height, unloaded[0].items[1].height);
});

test("partitionArtifactGallerySegments groups consecutive visual runs while preserving order for files and audio", () => {
  const artifacts = [
    { name: "shot-1.png", mimeType: "image/png" },
    { name: "demo.mp4", mimeType: "video/mp4" },
    { name: "report.pdf", mimeType: "application/pdf" },
    { name: "solo.png", mimeType: "image/png" },
    { name: "voice.mp3", mimeType: "audio/mpeg" },
    { name: "a.jpg", mimeType: "image/jpeg" },
    { name: "b.webp", mimeType: "image/webp" },
  ];
  const segments = partitionArtifactGallerySegments(artifacts);
  assert.equal(segments.length, 5);
  assert.equal(segments[0].type, "gallery");
  assert.deepEqual(segments[0].items.map((x) => x.artifact.name), ["shot-1.png", "demo.mp4"]);
  assert.equal(segments[1].type, "single");
  assert.equal(segments[1].artifact.name, "report.pdf");
  assert.equal(segments[2].type, "single");
  assert.equal(segments[2].artifact.name, "solo.png");
  assert.equal(segments[3].type, "single");
  assert.equal(segments[3].artifact.name, "voice.mp3");
  assert.equal(segments[4].type, "gallery");
  assert.deepEqual(segments[4].items.map((x) => x.artifact.name), ["a.jpg", "b.webp"]);

  // Disabled inlineMedia keeps everything as single file cards
  const disabled = partitionArtifactGallerySegments(artifacts, false);
  assert.equal(disabled.length, artifacts.length);
  assert.ok(disabled.every((seg) => seg.type === "single"));
});

test("AgentArtifactList and gallery CSS wire justified equal-height multi-media rows across chat and matter surfaces", () => {
  const previewSrc = readFileSync(new URL("./AgentArtifactPreview.tsx", import.meta.url), "utf8");
  const agentCss = readFileSync(new URL("./agent.css", import.meta.url), "utf8");
  const artifactCss = readFileSync(new URL("./agent-artifact.css", import.meta.url), "utf8");
  const chatTurnSrc = readFileSync(new URL("./ChatTurnRow.tsx", import.meta.url), "utf8");
  const matterSrc = readFileSync(new URL("./MatterXrayView.tsx", import.meta.url), "utf8");
  const inboxSrc = readFileSync(new URL("./InboxView.tsx", import.meta.url), "utf8");
  const autoRowSrc = readFileSync(new URL("./AutonomousWorkGroupRow.tsx", import.meta.url), "utf8");

  assert.match(previewSrc, /export function AgentArtifactList\b/);
  assert.match(previewSrc, /computeMediaGalleryRows/);
  assert.match(previewSrc, /partitionArtifactGallerySegments/);
  assert.match(previewSrc, /data-gallery-tile=/);
  assert.match(previewSrc, /data-gallery-fit=/);
  assert.match(previewSrc, /data-media-fit=/);

  assert.match(agentCss, /\.agent-artifacts\s*>\s*\.agent-media-gallery\s*\{[^}]*flex:\s*0\s+0\s+100%/s);
  assert.match(artifactCss, /\.agent-media-card\[data-gallery-tile="true"\]/);
  assert.match(artifactCss, /\[data-media-fit="cover-top"\][^}]*object-position:\s*top center/s);

  assert.match(chatTurnSrc, /<AgentArtifactList\b/);
  assert.match(matterSrc, /<AgentArtifactList\b/);
  assert.match(inboxSrc, /<AgentArtifactList\b/);
  assert.match(autoRowSrc, /<AgentArtifactList\b/);
});

test("InlineMediaArtifactCard avoids mount-effect footer reset race and keeps overlay positioning independent of tone sampling", () => {
  const previewSrc = readFileSync(new URL("./AgentArtifactPreview.tsx", import.meta.url), "utf8");
  const artifactCss = readFileSync(new URL("./agent-artifact.css", import.meta.url), "utf8");

  // Regression guard: passive mount useEffect must not wipe footer or stream stage after fast cached img.onLoad/onError.
  assert.doesNotMatch(previewSrc, /useEffect\(\(\)\s*=>\s*\{[^}]*setFooter\(undefined\)/s);
  assert.doesNotMatch(previewSrc, /useEffect\(\(\)\s*=>\s*\{[^}]*setStage\("stream"\)/s);

  // Render-time prop-change reset + cached-image layout-effect recovery + fit-aware tone cache.
  assert.match(previewSrc, /if\s*\(prevArtifactId\s*!==\s*artifact\.id\)/);
  assert.match(previewSrc, /if\s*\(prevTargetKey\s*!==\s*targetKey\)/);
  assert.match(previewSrc, /mediaFooterToneCacheKey\(/);
  assert.match(previewSrc, /if\s*\(!width\s*\|\|\s*!height\s*\|\|\s*!clientWidth\s*\|\|\s*!clientHeight\)\s*\{\s*return null;/s);
  assert.match(previewSrc, /useLayoutEffect\(\(\)\s*=>\s*\{[\s\S]*?imageRef\.current[\s\S]*?posterImageRef\.current[\s\S]*?img\.complete[\s\S]*?ResizeObserver/);
  assert.match(previewSrc, /data-footer-overlay=\{footerOverlay \? "true" : undefined\}/);

  // CSS: unified top overlay bar for both image and video inline cards (driven by
  // [data-footer-overlay="true"], never pushing video playback controls or center play),
  // and fullscreen stays in-app via a top-layer <dialog> lightbox instead of macOS Space fullscreen.
  assert.match(artifactCss, /\.agent-media-visual\[data-footer-overlay="true"\]\s+\.agent-media-bar\s*\{[^}]*position:\s*absolute;[^}]*inset:\s*0 0 auto;/s);
  assert.match(artifactCss, /\.agent-media-visual\[data-footer-overlay="true"\]:not\(:hover,\s*:has\(:focus-visible\),\s*:has\(\[aria-expanded="true"\]\)\)/);
  assert.doesNotMatch(artifactCss, /--agent-media-footer-offset/);
  assert.doesNotMatch(artifactCss, /--agent-media-center-play-offset/);
  assert.doesNotMatch(previewSrc, /requestFullscreen|webkitRequestFullscreen|webkitEnterFullscreen/);
  assert.match(previewSrc, /function ArtifactVideoLightbox\(/);
  assert.match(artifactCss, /\.agent-video-lightbox\s*\{[^}]*position:\s*fixed;[^}]*inset:\s*0;/s);
});
