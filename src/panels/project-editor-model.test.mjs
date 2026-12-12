import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_PROJECT_COLOR,
  PROJECT_COLORS,
  extractFolderBaseName,
  isPresetProjectColor,
  normalizeProjectColor,
  pickNextProjectColor,
  resolveAutoProjectName,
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
