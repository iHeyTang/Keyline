import test from "node:test";
import assert from "node:assert/strict";
import { buildSkillFileTree, collectAncestorDirPaths } from "./skill-file-tree.ts";

test("buildSkillFileTree keeps SKILL.md first, groups nested folders, and computes file counts", () => {
  const tree = buildSkillFileTree([
    { relativePath: "references/api/v2/endpoints.md", size: 500, kind: "reference" },
    { relativePath: "references/guide.md", size: 300, kind: "reference" },
    { relativePath: "LICENSE.txt", size: 100, kind: "other" },
    { relativePath: "scripts/run.sh", size: 200, kind: "script", executable: true },
    { relativePath: "SKILL.md", size: 1200, kind: "skill_doc" },
    { relativePath: "agents/grader.md", size: 400, kind: "other" },
  ]);

  assert.equal(tree.length, 5);
  assert.equal(tree[0].type, "file");
  assert.equal(tree[0].name, "SKILL.md");

  assert.equal(tree[1].type, "dir");
  assert.equal(tree[1].name, "agents");
  assert.equal(tree[1].fileCount, 1);

  assert.equal(tree[2].type, "dir");
  assert.equal(tree[2].name, "references");
  assert.equal(tree[2].fileCount, 2);
  assert.equal(tree[2].children[0].type, "dir");
  assert.equal(tree[2].children[0].name, "api");
  assert.equal(tree[2].children[0].path, "references/api");
  assert.equal(tree[2].children[0].children[0].type, "dir");
  assert.equal(tree[2].children[0].children[0].name, "v2");
  assert.equal(tree[2].children[0].children[0].path, "references/api/v2");
  assert.equal(tree[2].children[0].children[0].children[0].type, "file");
  assert.equal(tree[2].children[0].children[0].children[0].name, "endpoints.md");
  assert.equal(tree[2].children[1].type, "file");
  assert.equal(tree[2].children[1].name, "guide.md");

  assert.equal(tree[3].type, "dir");
  assert.equal(tree[3].name, "scripts");
  assert.equal(tree[3].fileCount, 1);

  assert.equal(tree[4].type, "file");
  assert.equal(tree[4].name, "LICENSE.txt");
});

test("buildSkillFileTree handles single-file skills cleanly", () => {
  const tree = buildSkillFileTree([
    { relativePath: "SKILL.md", size: 256, kind: "skill_doc" },
  ]);

  assert.equal(tree.length, 1);
  assert.equal(tree[0].type, "file");
  assert.equal(tree[0].name, "SKILL.md");
  assert.equal(tree[0].path, "SKILL.md");
});

test("collectAncestorDirPaths returns all parent folder paths", () => {
  assert.deepEqual(collectAncestorDirPaths("SKILL.md"), []);
  assert.deepEqual(collectAncestorDirPaths("references/api/v2/endpoints.md"), [
    "references",
    "references/api",
    "references/api/v2",
  ]);
});
