import assert from "node:assert/strict";
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, parse } from "node:path";
import test from "node:test";
import { createTemporaryDirectory } from "./test-temp-directory.mjs";
import {
  cleanupWorkspaceTemporaryFile,
  createWorkspaceTemporaryFile,
  MAX_WORKSPACE_TEMPORARY_FILE_BYTES,
} from "./workspace-temporary-files.ts";

function fixture(t) {
  // Compare against the same filesystem spelling as the recorded lease, including Windows short names.
  const root = realpathSync.native(createTemporaryDirectory(t, "keyline-owned-temporary-files-").dir);
  const workspace = join(root, "workspace");
  const sources = join(workspace, "SuperunFDETests");
  mkdirSync(sources, { recursive: true });
  const input = {
    workspace, directory: "SuperunFDETests", filename: "TempV11SnapshotTests.swift", content: "// Temporary snapshot harness\n",
  };
  return { root, workspace, sources, input, owner: {} };
}

test("creates a private nonhidden child without overwriting user files and consumes the same-grant receipt once", (t) => {
  const { sources, input, owner } = fixture(t);
  const existing = join(sources, input.filename);
  writeFileSync(existing, "// Existing local test\n");
  const first = createWorkspaceTemporaryFile(owner, input);
  const second = createWorkspaceTemporaryFile(owner, input);
  assert.notEqual(first.path, second.path);
  assert.equal(readFileSync(existing, "utf8"), "// Existing local test\n");
  assert.equal(readFileSync(first.path, "utf8"), input.content);
  assert.match(basename(dirname(first.path)), /^KeylineTemporary-/);
  assert.equal(dirname(dirname(first.path)), sources);
  if (process.platform !== "win32") {
    assert.equal(lstatSync(dirname(first.path)).mode & 0o077, 0);
    assert.equal(lstatSync(first.path).mode & 0o077, 0);
  }

  assert.equal(cleanupWorkspaceTemporaryFile({}, first.id).removed, false);
  assert.equal(cleanupWorkspaceTemporaryFile(owner, first.path).removed, false);
  assert.equal(existsSync(first.path), true);
  assert.deepEqual(cleanupWorkspaceTemporaryFile(owner, first.id), { removed: true, directoryRemoved: true });
  assert.equal(cleanupWorkspaceTemporaryFile(owner, first.id).removed, false);
  assert.equal(existsSync(dirname(first.path)), false);
  assert.equal(existsSync(second.path), true);
  assert.equal(existsSync(existing), true);
});

test("preserves an edited or replaced generated input and any unexpected entries in the private directory", (t) => {
  const { root, sources, input, owner } = fixture(t);
  const edited = createWorkspaceTemporaryFile(owner, input);
  const updated = input.content.replace("Temporary", "Permanent");
  writeFileSync(edited.path, updated);
  assert.equal(cleanupWorkspaceTemporaryFile(owner, edited.id).removed, false);
  assert.equal(readFileSync(edited.path, "utf8"), updated);

  const replaced = createWorkspaceTemporaryFile(owner, input);
  const original = join(root, "original.swift");
  renameSync(replaced.path, original);
  writeFileSync(replaced.path, input.content);
  assert.equal(cleanupWorkspaceTemporaryFile(owner, replaced.id).removed, false);
  assert.equal(readFileSync(replaced.path, "utf8"), input.content);
  assert.equal(existsSync(original), true);

  const added = createWorkspaceTemporaryFile(owner, input);
  const companion = join(dirname(added.path), "other-test.swift");
  writeFileSync(companion, "// Other local test\n");
  assert.equal(cleanupWorkspaceTemporaryFile(owner, added.id).removed, false);
  assert.equal(existsSync(added.path), true);
  assert.equal(existsSync(companion), true);

  const movedParent = join(root, "moved-sources");
  renameSync(sources, movedParent);
  mkdirSync(dirname(added.path), { recursive: true });
  writeFileSync(added.path, input.content);
  assert.equal(cleanupWorkspaceTemporaryFile(owner, added.id).removed, false);
  assert.equal(existsSync(added.path), true);
  assert.equal(existsSync(join(movedParent, basename(dirname(added.path)), input.filename)), true);
});

test("allows writes into reserved output files and preserves new inodes and extra hard links", (t) => {
  const { root, input, owner } = fixture(t);
  const output = createWorkspaceTemporaryFile(owner, { ...input, filename: "capture.log", content: undefined });
  assert.equal(readFileSync(output.path, "utf8"), "");
  const inode = lstatSync(output.path).ino;
  writeFileSync(output.path, "simulator screenshot created\n");
  assert.equal(lstatSync(output.path).ino, inode);
  assert.deepEqual(cleanupWorkspaceTemporaryFile(owner, output.id), { removed: true, directoryRemoved: true });

  const generatedEmpty = createWorkspaceTemporaryFile(owner, { ...input, content: "" });
  writeFileSync(generatedEmpty.path, "expected input was empty");
  assert.equal(cleanupWorkspaceTemporaryFile(owner, generatedEmpty.id).removed, false);
  assert.equal(readFileSync(generatedEmpty.path, "utf8"), "expected input was empty");

  const linkedOutput = createWorkspaceTemporaryFile(owner, { ...input, filename: "linked.log", content: undefined });
  const linked = join(root, "second-link.log");
  linkSync(linkedOutput.path, linked);
  assert.equal(cleanupWorkspaceTemporaryFile(owner, linkedOutput.id).removed, false);
  assert.equal(existsSync(linkedOutput.path), true);
  assert.equal(existsSync(linked), true);

  const replacedOutput = createWorkspaceTemporaryFile(owner, { ...input, filename: "replaced.log", content: undefined });
  renameSync(replacedOutput.path, join(root, "previous-output.log"));
  writeFileSync(replacedOutput.path, "unrelated output");
  assert.equal(cleanupWorkspaceTemporaryFile(owner, replacedOutput.id).removed, false);
  assert.equal(readFileSync(replacedOutput.path, "utf8"), "unrelated output");
});

test("rejects outside, protected and malformed destinations before creating files, and honors changed cleanup policy", (t) => {
  const { root, sources, workspace, input, owner } = fixture(t);
  const outside = join(root, "outside");
  const alias = join(workspace, "linked-outside");
  const policyAlias = join(root, "protected-alias");
  mkdirSync(outside);
  symlinkSync(outside, alias, "junction");
  symlinkSync(sources, policyAlias, "junction");
  assert.throws(() => createWorkspaceTemporaryFile(owner, { ...input, workspace: parse(root).root, directory: sources }), /具体的工作区/);
  assert.throws(() => createWorkspaceTemporaryFile(owner, { ...input, workspace: homedir(), directory: sources }), /具体的工作区/);
  assert.throws(() => createWorkspaceTemporaryFile(owner, { ...input, directory: "../outside" }), /当前工作区内/);
  assert.throws(() => createWorkspaceTemporaryFile(owner, { ...input, directory: alias }), /当前工作区内/);
  for (const directory of [".git", ".ssh", ".aws", ".codex", ".agents"]) {
    mkdirSync(join(workspace, directory));
    assert.throws(() => createWorkspaceTemporaryFile(owner, { ...input, directory }), /受保护目录/);
    assert.deepEqual(readdirSync(join(workspace, directory)), []);
  }
  assert.throws(() => createWorkspaceTemporaryFile(owner, { ...input, deniedPaths: [policyAlias] }), /受保护目录/);
  const caseAlias = join(workspace, "superunfdetests");
  if (existsSync(caseAlias)) {
    assert.throws(() => createWorkspaceTemporaryFile(owner, { ...input, directory: caseAlias, deniedPaths: [sources] }), /受保护目录/);
  }
  for (const filename of ["../escape", "nested/file", "nested\\file", "/absolute", "embedded\0nul", "file:alternate", "...", "..", "NUL.txt"]) {
    assert.throws(() => createWorkspaceTemporaryFile(owner, { ...input, filename }), /有效的文件名/);
  }
  assert.throws(() => createWorkspaceTemporaryFile(owner, {
    ...input, content: "字".repeat(Math.ceil(MAX_WORKSPACE_TEMPORARY_FILE_BYTES / 3)),
  }), /256 KiB/);
  assert.deepEqual(readdirSync(sources), []);
  assert.deepEqual(readdirSync(outside), []);

  const created = createWorkspaceTemporaryFile(owner, input);
  assert.equal(cleanupWorkspaceTemporaryFile(owner, created.id, { deniedPaths: [policyAlias] }).removed, false);
  assert.equal(cleanupWorkspaceTemporaryFile(owner, created.id, { deniedPaths: [created.path] }).removed, false);
  assert.equal(existsSync(created.path), true);
  assert.deepEqual(cleanupWorkspaceTemporaryFile(owner, created.id), { removed: true, directoryRemoved: true });
});
