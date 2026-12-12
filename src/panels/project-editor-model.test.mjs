import assert from "node:assert/strict";
import test from "node:test";
import { extractFolderBaseName, resolveAutoProjectName } from "./project-editor-model.ts";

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
