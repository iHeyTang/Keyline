import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, realpathSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";
import {
  computeParentDirectory, createWorkspaceEntry, expandLocalDirPath, listOsQuickPlaces,
  listWorkspaceDirectory, readWorkspaceFileSlice, renameWorkspaceEntry,
  resolveSafeWorkspacePath, resolveWorkspaceTargetInfo, writeWorkspaceFile,
} from "./workspace-files.ts";
import { remoteWorkspaceArgs } from "./remote-workspace.ts";
import { createTemporaryDirectory } from "./test-temp-directory.mjs";

test("workspace-files blocks path traversal, absolute paths, and escaping symlinks", (t) => {
  const { dir: outer } = createTemporaryDirectory(t, "keyline-ws-outer-");
  const root = join(outer, "workspace");
  const secretFile = join(outer, "secret.txt");
  mkdirSync(join(root, "renders"), { recursive: true });
  writeFileSync(secretFile, "top-secret");
  writeFileSync(join(root, "renders", "intro.mp4"), Buffer.from([0x00, 0x00, 0x00, 0x18]));
  symlinkSync(secretFile, join(root, "escape-link.txt"));

  assert.throws(() => resolveSafeWorkspacePath(root, "../secret.txt"), /目录跳转/);
  assert.throws(() => resolveSafeWorkspacePath(root, "renders/../../secret.txt"), /目录跳转/);
  assert.throws(() => resolveSafeWorkspacePath(root, "/etc/passwd"), /相对路径/);
  assert.throws(() => resolveSafeWorkspacePath(root, "C:\\Windows\\win.ini"), /相对路径/);
  assert.throws(() => resolveSafeWorkspacePath(root, "escape-link.txt"), /外部/);

  const listing = listWorkspaceDirectory({
    scope: "agent",
    root: { rootKey: "agent", label: "工作区", path: root, kind: "agent", exists: true, entryCount: 1 },
    roots: [],
  });
  assert.deepEqual(listing.entries.map((e) => e.name), ["renders"]);

  const resolved = resolveSafeWorkspacePath(root, "renders/intro.mp4");
  assert.equal(resolved.relativePath, "renders/intro.mp4");
});

test("workspace-files filters hidden entries, sorts dirs then newest files, and reads slices", (t) => {
  const { dir: root } = createTemporaryDirectory(t, "keyline-ws-sort-");

  mkdirSync(join(root, "beta-dir"));
  mkdirSync(join(root, "alpha-dir"));
  mkdirSync(join(root, ".agents", "skills"), { recursive: true });
  mkdirSync(join(root, "node_modules", "pkg"), { recursive: true });
  writeFileSync(join(root, ".DS_Store"), "finder");
  writeFileSync(join(root, ".env"), "SECRET=1");
  writeFileSync(join(root, "old.txt"), "old-content");
  writeFileSync(join(root, "new.md"), "# Hello Keyline Workspace");

  const oldDate = new Date(Date.now() - 120_000);
  const newDate = new Date(Date.now() - 1_000);
  utimesSync(join(root, "old.txt"), oldDate, oldDate);
  utimesSync(join(root, "new.md"), newDate, newDate);

  const rootInfo = { rootKey: "agent", label: "工作区", path: root, kind: "agent", exists: true, entryCount: 4 };
  const visible = listWorkspaceDirectory({ scope: "agent", root: rootInfo, roots: [rootInfo] });
  assert.deepEqual(visible.entries.map((e) => e.name), ["alpha-dir", "beta-dir", "new.md", "old.txt"]);
  // .agents, node_modules, .env = 3 hidden entries (.DS_Store excluded from hidden count)
  assert.equal(visible.hiddenCount, 3);

  const withHidden = listWorkspaceDirectory({
    scope: "agent",
    root: rootInfo,
    roots: [rootInfo],
    showHidden: true,
  });
  assert.ok(withHidden.entries.some((e) => e.name === ".agents"));
  assert.ok(withHidden.entries.some((e) => e.name === "node_modules"));
  assert.ok(withHidden.entries.some((e) => e.name === ".env"));
  assert.ok(!withHidden.entries.some((e) => e.name === ".DS_Store"));

  const firstChunk = readWorkspaceFileSlice(root, "new.md", 0, 7);
  assert.equal(Buffer.from(firstChunk.base64, "base64").toString("utf8"), "# Hello");
  assert.equal(firstChunk.nextOffset, 7);
  const secondChunk = readWorkspaceFileSlice(root, "new.md", 7, 100);
  assert.equal(Buffer.from(secondChunk.base64, "base64").toString("utf8"), " Keyline Workspace");
  assert.equal(secondChunk.nextOffset, null);
});

test("AgentEngine RPC lists partner and matter workspaces including isolated run fallback", async (t) => {
  const { dir: dataDir, onCleanup } = createTemporaryDirectory(t, "keyline-ws-engine-");
  const store = new AgentStore(dataDir);
  onCleanup(() => store.close());
  const engine = new AgentEngine(store, async () => ({}), () => {});
  onCleanup(() => engine.close());

  const org = await engine.handle("organization_upsert", { name: "动效工作室" });
  const partner = await engine.handle("agent_upsert", {
    orgId: org.id,
    name: "动效导演",
    roleTitle: "视频动效与剪辑",
    systemPrompt: "制作片头视频",
  });
  const info = await engine.handle("agent_workspace_info", { id: partner.id });
  writeFileSync(join(info.workspaceDir, "storyboard.md"), "# 分镜稿\n5秒片头");

  const agentListing = await engine.handle("workspace_files_list", {
    scope: "agent",
    agentId: partner.id,
  });
  assert.equal(agentListing.rootKey, "agent");
  assert.ok(agentListing.entries.some((e) => e.name === "storyboard.md"));

  const readRes = await engine.handle("workspace_file_read", {
    scope: "agent",
    agentId: partner.id,
    relativePath: "storyboard.md",
  });
  assert.equal(Buffer.from(readRes.base64, "base64").toString("utf8"), "# 分镜稿\n5秒片头");

  const resolved = await engine.handle("workspace_file_resolve", {
    scope: "agent",
    agentId: partner.id,
    relativePath: "storyboard.md",
  });
  assert.equal(resolved.isDir, false);
  assert.equal(resolved.name, "storyboard.md");

  // Create a matter whose shared dir is empty, but whose isolated run workspace has an output file
  const channel = store.workspace.ensureAgentDirectChannel(partner);
  const task = store.createBackgroundTask({
    orgId: org.id,
    requestId: "req-ws-matter-1",
    title: "生成 5 秒竖屏片头",
    text: "输出 mp4 和工程文件",
    channelId: channel.id,
    assigneeAgentId: partner.id,
    ownerAgentId: partner.id,
    taskKind: "matter",
    matterPhase: "completed",
  });
  const runScratchDir = join(store.orgWorkspaceRoot(org.id), "scratch", "run-test-1");
  mkdirSync(runScratchDir, { recursive: true });
  writeFileSync(join(runScratchDir, "片头成片.mp4"), Buffer.from("fake-mp4-bytes"));
  const now = Date.now();
  store.db.prepare(`INSERT INTO runs
    (id, request_id, user_id, assistant_id, status, created_at, updated_at, background_task_id, channel_id, agent_id, workspace_path)
    VALUES (?, ?, ?, ?, 'completed', ?, ?, ?, ?, ?, ?)`).run(
    "run-test-1",
    "req-run-1",
    "u-1",
    "a-1",
    now,
    now,
    task.id,
    channel.id,
    partner.id,
    runScratchDir,
  );

  const matterListing = await engine.handle("workspace_files_list", {
    scope: "matter",
    taskId: task.id,
  });
  // Because matter_shared is empty while run:run-test-1 has files, auto-selects run:run-test-1
  assert.equal(matterListing.rootKey, "run:run-test-1");
  assert.ok(matterListing.entries.some((e) => e.name === "片头成片.mp4"));
  assert.ok(matterListing.roots.some((r) => r.rootKey === "matter_shared"));
  assert.ok(matterListing.roots.some((r) => r.rootKey === "owner_agent"));

  // Explicit invalid rootKey must be rejected
  assert.throws(() => engine.handle("workspace_files_list", {
    scope: "matter",
    taskId: task.id,
    rootKey: "nonexistent",
  }), /未找到指定的工作区根目录/);
});

test("workspace-files supports arbitrary local browsing, editing with conflict check, create, and rename", async (t) => {
  const { dir: base, onCleanup } = createTemporaryDirectory(t, "keyline-ws-local-");
  const projectDir = join(base, "demo-project");
  mkdirSync(projectDir, { recursive: true });
  writeFileSync(join(projectDir, "hello.ts"), "export const answer = 42;\n");
  writeFileSync(join(projectDir, "b.txt"), "short");
  writeFileSync(join(projectDir, "a.txt"), "longer-file-content-here");

  const canonicalBase = realpathSync(base);
  const canonicalProjectDir = realpathSync(projectDir);
  assert.equal(expandLocalDirPath(projectDir), canonicalProjectDir);
  assert.throws(() => expandLocalDirPath(join(projectDir, "hello.ts")), /不是目录/);
  assert.throws(() => expandLocalDirPath("relative/dir"), /绝对路径/);
  assert.equal(computeParentDirectory(canonicalProjectDir), canonicalBase);
  assert.equal(computeParentDirectory("/"), null);

  const places = listOsQuickPlaces();
  assert.ok(places.homeDir.length > 0);
  assert.ok(places.places.some((p) => p.kind === "home"));

  // Sort by name and by size
  const localRoot = { rootKey: "local", label: "demo-project", path: canonicalProjectDir, kind: "local_dir", exists: true, entryCount: 0 };
  const byName = listWorkspaceDirectory({
    scope: "local",
    root: localRoot,
    roots: [localRoot],
    sortBy: "name",
    skipChildCount: true,
    allowExternalSymlinks: true,
  });
  assert.equal(byName.parentPath, canonicalBase);
  assert.equal(byName.writable, true);
  assert.deepEqual(byName.entries.map((e) => e.name), ["a.txt", "b.txt", "hello.ts"]);

  const bySize = listWorkspaceDirectory({
    scope: "local",
    root: localRoot,
    roots: [localRoot],
    sortBy: "size",
    allowExternalSymlinks: true,
  });
  assert.equal(bySize.entries[0].name, "hello.ts");

  // Read with mtimeMs, edit, conflict check, force overwrite
  const initialChunk = readWorkspaceFileSlice(projectDir, "hello.ts", 0, 1024);
  assert.ok(typeof initialChunk.mtimeMs === "number" && initialChunk.mtimeMs > 0);

  const saved = writeWorkspaceFile(projectDir, "hello.ts", "export const answer = 99;\n", {
    expectedMtimeMs: initialChunk.mtimeMs,
  });
  assert.equal(saved.ok, true);
  if (saved.ok) {
    assert.equal(saved.name, "hello.ts");
  }

  // Simulated stale expectedMtimeMs triggers conflict without clobbering disk
  const conflict = writeWorkspaceFile(projectDir, "hello.ts", "export const answer = 0;\n", {
    expectedMtimeMs: initialChunk.mtimeMs - 5_000,
  });
  assert.equal(conflict.ok, false);
  if (!conflict.ok) {
    assert.equal(conflict.conflict, true);
  }
  const verifyStill99 = readWorkspaceFileSlice(projectDir, "hello.ts", 0, 1024);
  assert.equal(Buffer.from(verifyStill99.base64, "base64").toString("utf8"), "export const answer = 99;\n");

  const forced = writeWorkspaceFile(projectDir, "hello.ts", "export const answer = 100;\n", {
    expectedMtimeMs: initialChunk.mtimeMs - 5_000,
    force: true,
  });
  assert.equal(forced.ok, true);

  // Create nested file & directory, reject duplicates & traversal
  const createdFile = createWorkspaceEntry(projectDir, {
    name: "src/utils/math.ts",
    kind: "file",
    content: "export const add = (a: number, b: number) => a + b;\n",
  });
  assert.equal(createdFile.entry.relativePath, "src/utils/math.ts");
  assert.equal(createdFile.entry.kind, "file");
  assert.throws(() => createWorkspaceEntry(projectDir, { name: "src/utils/math.ts", kind: "file" }), /已存在/);
  assert.throws(() => createWorkspaceEntry(projectDir, { name: "../escape.ts", kind: "file" }), /不能为/);

  const createdDir = createWorkspaceEntry(projectDir, { parentSubpath: "src", name: "components", kind: "dir" });
  assert.equal(createdDir.entry.relativePath, "src/components");
  assert.equal(createdDir.entry.kind, "dir");

  // Rename file and reject duplicate rename
  const renamed = renameWorkspaceEntry(projectDir, "src/utils/math.ts", "calc.ts");
  assert.equal(renamed.oldRelativePath, "src/utils/math.ts");
  assert.equal(renamed.newRelativePath, "src/utils/calc.ts");
  assert.throws(() => renameWorkspaceEntry(projectDir, "a.txt", "b.txt"), /已存在/);
  assert.throws(() => renameWorkspaceEntry(projectDir, "a.txt", "../x.txt"), /路径分隔符/);

  // Security regression (P0-1, P0-2, P1-2): symlink-safe create, rename, and noFollowLeaf resolve
  const outsideDir = join(base, "outside-secret");
  mkdirSync(outsideDir, { recursive: true });
  symlinkSync(outsideDir, join(projectDir, "out-link"));
  assert.throws(
    () => createWorkspaceEntry(projectDir, { name: "out-link/pwn.txt", kind: "file", content: "bad" }),
    /符号链接指向工作区外部/,
  );
  assert.equal(existsSync(join(outsideDir, "pwn.txt")), false, "Must reject escaping symlink BEFORE creating anything on disk");

  // Internal symlink rename must rename the symlink itself, leaving its target untouched
  symlinkSync(join(projectDir, "src", "utils", "calc.ts"), join(projectDir, "alias.ts"));
  const renamedLink = renameWorkspaceEntry(projectDir, "alias.ts", "alias2.ts");
  assert.equal(renamedLink.oldRelativePath, "alias.ts");
  assert.equal(renamedLink.newRelativePath, "alias2.ts");
  assert.equal(lstatSync(join(projectDir, "alias2.ts")).isSymbolicLink(), true);
  assert.equal(existsSync(join(projectDir, "src", "utils", "calc.ts")), true);

  // noFollowLeaf resolve must return the symlink path itself (never dereferencing target for trash)
  const noFollow = resolveWorkspaceTargetInfo(localRoot, "out-link", {
    allowExternalSymlinks: true,
    noFollowLeaf: true,
  });
  assert.equal(noFollow.path, join(canonicalProjectDir, "out-link"));
  assert.equal(noFollow.relativePath, "out-link");

  // Engine RPCs + strict remote cloud boundary checks
  const { dir: dataDir } = createTemporaryDirectory(t, "keyline-ws-local-engine-");
  const store = new AgentStore(dataDir);
  onCleanup(() => store.close());
  const engine = new AgentEngine(store, async () => ({}), () => {});
  onCleanup(() => engine.close());

  const localList = await engine.handle("workspace_files_list", {
    scope: "local",
    rootPath: projectDir,
    sortBy: "name",
  });
  assert.equal(localList.scope, "local");
  assert.equal(localList.parentPath, canonicalBase);
  assert.ok(localList.entries.some((e) => e.name === "src" && e.kind === "dir"));

  const placesRes = await engine.handle("workspace_fs_places", { scope: "local" });
  assert.ok(Array.isArray(placesRes.places) && placesRes.places.length > 0);

  // Remote cloud RPCs MUST strictly reject local arbitrary browsing and all FS mutations
  await assert.rejects(
    () => engine.handleInboundCloudRpc({ method: "workspace_files_list", args: { scope: "local", rootPath: projectDir } }),
    /仅限在本机桌面端执行/,
  );
  await assert.rejects(
    () => engine.handleInboundCloudRpc({ method: "workspace_file_read", args: { scope: "local", rootPath: projectDir, relativePath: "hello.ts" } }),
    /仅限在本机桌面端执行/,
  );
  for (const blockedMethod of ["workspace_file_write", "workspace_fs_create", "workspace_fs_rename", "workspace_fs_places"]) {
    await assert.rejects(
      () => engine.handleInboundCloudRpc({ method: blockedMethod, args: { scope: "local", rootPath: projectDir } }),
      /仅限在本机桌面端执行/,
    );
    assert.throws(() => remoteWorkspaceArgs(blockedMethod, { scope: "local" }), /无法远程/);
  }
  assert.throws(
    () => remoteWorkspaceArgs("workspace_files_list", { scope: "local", rootPath: projectDir }),
    /仅限在本机桌面端执行/,
  );
});
