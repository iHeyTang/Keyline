import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  DEFAULT_PROJECT_COLOR,
  PROJECT_COLORS,
  canToggleLocalRemoteExec,
  extractFolderBaseName,
  formatPeerAuditVerdictLabel,
  formatPeerNodeOsLabel,
  formatPeerQueueStatusLabel,
  formatSpacePeerSummaryLabel,
  hasMultiDeviceSpacePeers,
  isPresetProjectColor,
  isProjectDeleteNameMatched,
  normalizeProjectColor,
  pickNextProjectColor,
  resolveAutoProjectName,
  shortProjectDirLabel,
  summarizeToolchainTags,
} from "./project-editor-model.ts";

test("extractFolderBaseName extracts clean directory names across POSIX and Windows paths", () => {
  assert.equal(extractFolderBaseName("/Users/zhangdehui/Documents/CodeRepo/superun"), "superun");
  assert.equal(extractFolderBaseName("/Users/zhangdehui/Documents/CodeRepo/Keyline/"), "Keyline");
  assert.equal(extractFolderBaseName("~/Documents/CodeRepo/My Project"), "My Project");
  assert.equal(extractFolderBaseName("C:\\Work\\ClientApp\\"), "ClientApp");
  assert.equal(extractFolderBaseName("/"), "");
  assert.equal(extractFolderBaseName("~"), "");
  assert.equal(extractFolderBaseName(""), "");
});

test("resolveAutoProjectName auto-fills empty or previously auto-filled name without clobbering manual edits", () => {
  const first = resolveAutoProjectName({
    currentName: "",
    lastAutoName: null,
    nextPath: "/Users/dev/CodeRepo/superun",
    isEditing: false,
  });
  assert.deepEqual(first, { nextName: "superun", nextAutoName: "superun", didAutoFill: true });

  // Picking a different directory updates the auto-filled name
  const switched = resolveAutoProjectName({
    currentName: "superun",
    lastAutoName: "superun",
    nextPath: "/Users/dev/CodeRepo/Keyline",
    isEditing: false,
  });
  assert.deepEqual(switched, { nextName: "Keyline", nextAutoName: "Keyline", didAutoFill: true });

  // Once user customizes name (lastAutoName cleared), picking a directory preserves custom name
  const customKept = resolveAutoProjectName({
    currentName: "我的核心项目",
    lastAutoName: null,
    nextPath: "/Users/dev/CodeRepo/superun",
    isEditing: false,
  });
  assert.deepEqual(customKept, { nextName: "我的核心项目", nextAutoName: null, didAutoFill: false });

  // Edit mode never overwrites existing project name
  const editMode = resolveAutoProjectName({
    currentName: "",
    lastAutoName: null,
    nextPath: "/Users/dev/CodeRepo/superun",
    isEditing: true,
  });
  assert.deepEqual(editMode, { nextName: "", nextAutoName: null, didAutoFill: false });
});

test("PROJECT_COLORS provides 15 distinct presets and normalizes custom hex values", () => {
  assert.equal(PROJECT_COLORS.length, 15);
  assert.equal(new Set(PROJECT_COLORS.map((c) => c.hex)).size, 15);
  assert.equal(normalizeProjectColor(" #2563EB "), "#2563eb");
  assert.equal(normalizeProjectColor("#12ab34"), "#12ab34");
  assert.equal(normalizeProjectColor("not-a-color"), DEFAULT_PROJECT_COLOR);
  assert.equal(isPresetProjectColor("#2563EB"), true);
  assert.equal(isPresetProjectColor("#12ab34"), false);
});

test("pickNextProjectColor prefers unused presets and balances once all presets are used", () => {
  assert.equal(pickNextProjectColor([]), "#2563eb");
  assert.equal(pickNextProjectColor(["#2563EB"]), "#0f766e");
  assert.equal(pickNextProjectColor(["#2563eb", "#0f766e", "#6d28d9"]), "#ea580c");
  // Non-preset custom colors are ignored for preset rotation
  assert.equal(pickNextProjectColor(["#123456"]), "#2563eb");
  // When every preset is used once, wraps cleanly to the first preset
  const allOnce = PROJECT_COLORS.map((c) => c.hex);
  assert.equal(pickNextProjectColor(allOnce), "#2563eb");
  // When first preset is used twice, picks the next least-used preset
  assert.equal(pickNextProjectColor([...allOnce, "#2563eb"]), "#0f766e");
});

test("isProjectDeleteNameMatched requires exact trimmed project name match", () => {
  assert.equal(isProjectDeleteNameMatched("superun", "superun"), true);
  assert.equal(isProjectDeleteNameMatched("  superun  ", "superun"), true);
  assert.equal(isProjectDeleteNameMatched("Superun", "superun"), false);
  assert.equal(isProjectDeleteNameMatched("super", "superun"), false);
  assert.equal(isProjectDeleteNameMatched("", "superun"), false);
  assert.equal(isProjectDeleteNameMatched("", ""), false);
});

test("shortProjectDirLabel compacts long paths to trailing two segments", () => {
  assert.equal(shortProjectDirLabel("/Users/zhangdehui/Documents/CodeRepo/superun"), "…/CodeRepo/superun");
  assert.equal(shortProjectDirLabel("C:\\Work\\ClientApp\\"), "…/Work/ClientApp");
  assert.equal(shortProjectDirLabel("superun"), "superun");
});

test("ProjectEditorModal keeps new-space form minimal (folder, name, reference scope) without icon picker or presets", () => {
  const modalSrc = readFileSync(new URL("./ProjectEditorModal.tsx", import.meta.url), "utf8");
  const cssSrc = readFileSync(new URL("./styles/desk-workbench-and-rail.css", import.meta.url), "utf8");

  assert.doesNotMatch(modalSrc, /SPACE_ICONS|空间图标|Space Icon|pp-project-presets|常见空间场景/);
  assert.doesNotMatch(cssSrc, /\.pp-project-presets\b/);
  assert.match(cssSrc, /:root\[data-keyline-appearance="dark"\] \.pp-space-linked-chip\[data-selected="true"\] \.pp-space-linked-dot/);
  assert.match(modalSrc, /id="pp-project-cwd"/);
  assert.match(modalSrc, /id="pp-project-name"/);
  assert.match(modalSrc, /tr\("参考范围",\s*"Reference Scope"\)/);
  assert.match(modalSrc, /aria-pressed=\{checked\}/);
  assert.match(modalSrc, /icon:\s*project \? \(project\.icon \?\? ""\) : ""/);

  // AI auto-initialize stays tucked inside collapsible "More Settings"
  const advancedStart = modalSrc.indexOf("{showMore && (");
  const bootstrapPos = modalSrc.indexOf('className="pp-project-bootstrap-card"');
  assert.ok(advancedStart > 0 && bootstrapPos > advancedStart);
});

test("WP5 space peer helpers, local-only path copy, space skills, device memory UI, and skill requires badges", () => {
  assert.equal(formatPeerNodeOsLabel("darwin"), "macOS");
  assert.equal(formatPeerNodeOsLabel("win32"), "Windows");
  assert.equal(formatPeerNodeOsLabel("linux"), "Linux");
  assert.equal(hasMultiDeviceSpacePeers([]), false);
  assert.equal(hasMultiDeviceSpacePeers([{ isCurrentDevice: true }]), false);
  assert.equal(hasMultiDeviceSpacePeers([{ isCurrentDevice: true }, { isCurrentDevice: false }]), true);
  assert.deepEqual(summarizeToolchainTags(["node", "git", "cargo", "rustc", "python3"], 4), {
    visible: ["node", "git", "cargo", "rustc"],
    overflow: 1,
  });

  const modalSrc = readFileSync(new URL("./ProjectEditorModal.tsx", import.meta.url), "utf8");
  assert.match(modalSrc, /仅本机生效，不同步路径/);
  // Plan 1: Space Settings no longer shows a global skill chip picker; space skills are Space-internal assets
  assert.doesNotMatch(modalSrc, /空间专属技能|sharedCustomSkills|toggleSpaceSkill/);
  // Slim Plan A: peer toggle & collapsible details stay tucked inside "More Settings" (no main-view device wall)
  const showMoreIdx = modalSrc.indexOf("{showMore && (");
  const remoteToggleIdx = modalSrc.indexOf('className="pp-space-remote-toggle-card"');
  const detailsToggleIdx = modalSrc.indexOf('className="pp-space-peer-details-toggle"');
  assert.ok(showMoreIdx > 0 && remoteToggleIdx > showMoreIdx && detailsToggleIdx > remoteToggleIdx);
  assert.doesNotMatch(modalSrc, /pp-space-peers-card|summarizeToolchainTags/);
  assert.match(modalSrc, /allowRemoteExec/);
  assert.match(modalSrc, /允许同空间可信设备远程协同执行/);
  assert.match(modalSrc, /离线待执行队列/);
  assert.match(modalSrc, /协同执行审计记录/);
  assert.match(modalSrc, /space_peer_emergency_stop/);

  assert.equal(canToggleLocalRemoteExec(""), false);
  assert.equal(canToggleLocalRemoteExec("   "), false);
  assert.equal(canToggleLocalRemoteExec("/Users/dev/Keyline"), true);
  assert.match(formatPeerQueueStatusLabel("queued"), /等待上线|Queued/);
  assert.match(formatPeerAuditVerdictLabel("denied_signature"), /验签拦截|Bad signature/);
  assert.equal(
    formatSpacePeerSummaryLabel({ peerNodes: [{ isCurrentDevice: true, online: true }], queuedCount: 0, auditCount: 0 }),
    "",
  );
  assert.match(
    formatSpacePeerSummaryLabel({
      peerNodes: [
        { isCurrentDevice: true, online: true },
        { isCurrentDevice: false, online: true },
        { isCurrentDevice: false, online: false },
      ],
      queuedCount: 1,
      auditCount: 3,
    }),
    /3 台设备（2 在线） · 1 排队 · 3 条审计|3 devices \(2 online\) · 1 queued · 3 audit/,
  );

  const bannerSrc = readFileSync(new URL("./SpacePeerActiveBanner.tsx", import.meta.url), "utf8");
  assert.match(bannerSrc, /中止并关闭远程执行/);
  assert.match(bannerSrc, /onEmergencyStop/);

  const memSrc = readFileSync(new URL("./PartnerMemoryPanel.tsx", import.meta.url), "utf8");
  assert.match(memSrc, /本机环境 · 仅本机不同步/);
  assert.match(memSrc, /data-scope-filter="device"/);

  const skillsSrc = readFileSync(new URL("../shared/SkillsManagerPanel.tsx", import.meta.url), "utf8");
  assert.match(skillsSrc, /缺依赖·仅参考/);
  assert.match(skillsSrc, /本机不适用/);
  assert.match(skillsSrc, /skm-pill-ready/);
  assert.match(skillsSrc, /mode === "space"/);
  assert.match(skillsSrc, /skill_set_project/);
  assert.match(skillsSrc, /移入空间/);
  assert.match(skillsSrc, /移回全局通用/);
  assert.match(skillsSrc, /空间专属技能/);
  assert.match(skillsSrc, /\.agents\/skills\//);

  const viewsSrc = readFileSync(new URL("./PaperclipViews.tsx", import.meta.url), "utf8");
  assert.match(viewsSrc, /label=\{tr\("空间技能", "Space Skills"\)\}/);
  assert.match(viewsSrc, /activeStage\.kind === "skills"/);
  assert.match(viewsSrc, /activeStage\.kind === "skills" && \(\s*<DeskHeader/s);
  assert.match(viewsSrc, /mode="space"/);
});
