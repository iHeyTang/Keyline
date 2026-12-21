import assert from "node:assert/strict";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { applyA2UIMessages, getDataAtPath } from "./a2ui.ts";
import { AgentEngine } from "./engine.ts";
import {
  createZipArchive,
  createZipArchiveAsync,
  extractZipArchive,
  extractZipArchiveAsync,
  isZipBuffer,
  KTOOL_CHECKSUMS_FILE,
} from "./ktool-zip.ts";
import {
  exportMicroToolPackage,
  importMicroToolArchive,
  inspectMicroToolImport,
  validateMicroToolManifest,
} from "./micro-tool-runner.ts";
import { AgentStore } from "./store.ts";

// Minimal 1x1 PNG header + payload bytes for binary asset round-trip verification
const SAMPLE_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000000020001e221bc330000000049454e44ae426082",
  "hex",
);

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

test("ktool ZIP v2 round-trips binary assets & executable bits, enforces SHA-256 checksums, and never leaks persistent data", async () => {
  const root = makeTempDir("keyline-ktool-v2-zip-");
  const store = new AgentStore(join(root, "data"));
  const emittedEvents = [];
  const engine = new AgentEngine(
    store,
    async () => ({}),
    () => {},
    (event, payload) => { emittedEvents.push({ event, payload }); },
  );
  try {
    const srcDir = join(root, "src-plugin");
    mkdirSync(join(srcDir, "scripts"), { recursive: true });
    mkdirSync(join(srcDir, "assets"), { recursive: true });

    const manifest = {
      schemaVersion: 2,
      slug: "note-vault",
      title: "本地便签库",
      description: "测试二进制图标、脚本权限、校验和与托管持久化隔离",
      version: "1.0.0",
      author: "Keyline QA",
      icon: "icon.png",
      ui: "a2ui",
      entry: "scripts/main.mjs",
      permissions: ["storage", "process:exec"],
      exec: {
        scripts: ["scripts/helper.sh", "scripts/helper.mjs"],
      },
      inputSchema: { type: "object", properties: {} },
    };
    writeFileSync(join(srcDir, "manifest.json"), JSON.stringify(manifest, null, 2), "utf8");
    writeFileSync(join(srcDir, "icon.png"), SAMPLE_PNG);
    writeFileSync(join(srcDir, "assets", "seed.bin"), Buffer.from([0x00, 0xff, 0x10, 0x89, 0x42]));
    writeFileSync(
      join(srcDir, "scripts", "main.mjs"),
      `export function init(_input, ctx) {
        const count = Number(ctx.storage.get("opens", 0)) + 1;
        ctx.storage.set("opens", count);
        return {
          rootId: "root",
          components: [
            { id: "root", type: "Column", children: ["txt"] },
            { id: "txt", type: "Text", text: { path: "/status" } }
          ],
          dataModel: { status: "opens:" + count },
        };
      }
      export async function onAction(_action, _state, ctx) {
        return init({}, ctx);
      }`,
      "utf8",
    );
    const shPath = join(srcDir, "scripts", "helper.sh");
    writeFileSync(shPath, "#!/bin/sh\necho \"SH:$1\"\n", "utf8");
    chmodSync(shPath, 0o755);
    writeFileSync(join(srcDir, "scripts", "helper.mjs"), "console.log('MJS:' + process.argv[2]);\n", "utf8");

    // 1. Pre-install inspection from directory
    const dirPreview = await engine.handle("tool_inspect_import", { sourceDir: srcDir });
    assert.equal(dirPreview.format, "directory");
    assert.equal(dirPreview.slug, "note-vault");
    assert.equal(dirPreview.isUpgrade, false);
    assert.equal(dirPreview.riskLevel, "elevated");
    assert.ok(dirPreview.iconDataUrl?.startsWith("data:image/png;base64,"));
    assert.deepEqual(dirPreview.exec?.scripts, ["scripts/helper.sh", "scripts/helper.mjs"]);

    // 2. Import directory & generate persistent user data in host-managed container
    const installed = await engine.handle("tool_import_package", { sourceDir: srcDir });
    const session1 = await engine.handle("tool_a2ui_init", { toolId: installed.id, input: {} });
    const surface1 = applyA2UIMessages(null, session1.messages);
    assert.equal(getDataAtPath(surface1.dataModel, "/status"), "opens:1");
    await engine.handle("tool_a2ui_close", { sessionId: session1.sessionId });

    // 3. Export .ktool ZIP v2 and verify binary integrity + no persistent user data leaked
    const exportedRpc = await engine.handle("tool_export_package", { toolId: installed.id });
    assert.equal(exportedRpc.format, "keyline.ktool.v2");
    assert.equal(exportedRpc.filename, "note-vault.ktool");
    const zipBuf = Buffer.from(exportedRpc.archiveBase64, "base64");
    assert.equal(isZipBuffer(zipBuf), true);

    const zipEntries = extractZipArchive(zipBuf);
    const names = zipEntries.map((e) => e.name).sort();
    assert.ok(names.includes("manifest.json"));
    assert.ok(names.includes("icon.png"));
    assert.ok(names.includes("assets/seed.bin"));
    assert.ok(names.includes("scripts/helper.sh"));
    assert.ok(names.includes(KTOOL_CHECKSUMS_FILE));
    assert.equal(names.some((n) => n.includes("_kv.json")), false);

    const exportedPng = zipEntries.find((e) => e.name === "icon.png");
    assert.deepEqual(exportedPng?.data, SAMPLE_PNG);
    const exportedSeed = zipEntries.find((e) => e.name === "assets/seed.bin");
    assert.deepEqual(exportedSeed?.data, Buffer.from([0x00, 0xff, 0x10, 0x89, 0x42]));
    const exportedSh = zipEntries.find((e) => e.name === "scripts/helper.sh");
    const sourceExecutable = Boolean(lstatSync(shPath).mode & 0o111);
    assert.equal(exportedSh?.executable, sourceExecutable);

    // 4. Inspect exported .ktool ZIP -> detects upgrade & verified SHA-256 checksums
    const zipPreview = await engine.handle("tool_inspect_import", { archiveBase64: exportedRpc.archiveBase64 });
    assert.equal(zipPreview.format, "ktool-zip-v2");
    assert.equal(zipPreview.hasChecksums, true);
    assert.equal(zipPreview.checksumVerified, true);
    assert.equal(zipPreview.isUpgrade, true);
    assert.equal(zipPreview.existingVersion, "1.0.0");
    assert.ok(zipPreview.iconDataUrl?.startsWith("data:image/png;base64,"));

    // 5. Tamper with 1 file inside ZIP while leaving checksums.json untouched -> MUST fail integrity check
    const tamperedEntries = zipEntries.map((e) => (
      e.name === "scripts/helper.mjs"
        ? { name: e.name, data: Buffer.from("console.log('TAMPERED');\n", "utf8"), mode: e.mode }
        : { name: e.name, data: e.data, mode: e.mode }
    ));
    const tamperedZip = createZipArchive(tamperedEntries);
    assert.throws(
      () => inspectMicroToolImport({ kind: "archive", data: tamperedZip }),
      /完整性校验失败|哈希不匹配/,
    );

    // 6. Single-root-folder ZIP (e.g. Finder manual zip) unwraps automatically
    const wrappedZip = createZipArchive(
      zipEntries
        .filter((e) => e.name !== KTOOL_CHECKSUMS_FILE)
        .map((e) => ({ name: `note-vault-folder/${e.name}`, data: e.data, mode: e.mode })),
    );
    const unwrappedPreview = inspectMicroToolImport({ kind: "archive", data: wrappedZip });
    assert.equal(unwrappedPreview.slug, "note-vault");
    assert.equal(unwrappedPreview.hasChecksums, false);

    // 7. Zip Slip path traversal entry MUST be rejected
    const slipZip = createZipArchive([
      { name: "../escape.txt", data: Buffer.from("evil", "utf8") },
      { name: "manifest.json", data: Buffer.from(JSON.stringify(manifest), "utf8") },
    ]);
    assert.throws(
      () => importMicroToolArchive(slipZip, join(root, "out-tools")),
      /非法文件路径|安全校验/,
    );

    // 8. Re-importing ZIP preserves executable bit on disk
    const reimported = await engine.handle("tool_import_ktool", { archiveBase64: exportedRpc.archiveBase64 });
    assert.equal(reimported.id, installed.id);
    const reimportedScript = join(reimported.packageDir, "scripts", "helper.sh");
    assert.deepEqual(readFileSync(reimportedScript), readFileSync(shPath));
    assert.equal(Boolean(lstatSync(reimportedScript).mode & 0o111), sourceExecutable);
  } finally {
    engine.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("createZipArchiveAsync and extractZipArchiveAsync match sync ZIP format and preserve permissions", async () => {
  const mtime = new Date("2026-01-15T10:20:30.000Z");
  const entries = [
    { name: "small.txt", data: Buffer.from("hi", "utf8"), mode: 0o644, mtime },
    { name: "docs/large.md", data: Buffer.from("Keyline async zip compression test line.\n".repeat(400), "utf8"), mode: 0o644, mtime },
    { name: "bin/run.sh", data: Buffer.from("#!/bin/sh\necho ok\n".repeat(20), "utf8"), mode: 0o755, mtime },
    { name: "assets/pixel.png", data: SAMPLE_PNG, mode: 0o644, mtime },
  ];

  const syncZip = createZipArchive(entries);
  const asyncZip = await createZipArchiveAsync(entries);
  assert.equal(isZipBuffer(asyncZip), true);
  assert.deepEqual(asyncZip, syncZip);

  const extracted = await extractZipArchiveAsync(asyncZip);
  assert.equal(extracted.length, entries.length);
  for (let i = 0; i < entries.length; i += 1) {
    assert.equal(extracted[i].name, entries[i].name);
    assert.deepEqual(extracted[i].data, entries[i].data);
    assert.equal(extracted[i].mode, entries[i].mode);
  }
  assert.equal(extracted[2].executable, true);
  assert.equal(extracted[0].executable, false);
});

test("Host-managed persistent data container survives restarts & upgrades, isolates cross-tool access, and obeys host lifecycle", async () => {
  const root = makeTempDir("keyline-ktool-data-container-");
  const store = new AgentStore(join(root, "data"));
  const emittedEvents = [];
  const engine = new AgentEngine(
    store,
    async () => ({}),
    () => {},
    (event, payload) => { emittedEvents.push({ event, payload }); },
  );
  try {
    const toolADir = join(root, "tool-a");
    mkdirSync(toolADir, { recursive: true });
    writeFileSync(join(toolADir, "manifest.json"), JSON.stringify({
      schemaVersion: 2,
      slug: "tool-alpha",
      title: "工具 Alpha",
      version: "1.0.0",
      entry: "command.mjs",
      ui: "a2ui",
      permissions: ["storage"],
      inputSchema: { type: "object", properties: {} },
    }), "utf8");
    writeFileSync(join(toolADir, "command.mjs"), `
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

function build(count, customLog, dataDir) {
  return {
    rootId: "root",
    components: [
      { id: "root", type: "Column", children: ["t"] },
      { id: "t", type: "Text", text: { path: "/summary" } }
    ],
    dataModel: { summary: "v1:" + count + ":" + customLog, dataDir },
  };
}

export function init(_input, ctx) {
  const count = Number(ctx.storage.get("count", 0));
  const logFile = join(ctx.dataDir, "custom.log");
  const customLog = existsSync(logFile) ? readFileSync(logFile, "utf8").trim() : "empty";
  return build(count, customLog, ctx.dataDir);
}

export async function onAction(action, _state, ctx) {
  if (action.actionName === "save") {
    const next = Number(await ctx.storage.get("count", 0)) + 1;
    await ctx.storage.set("count", next);
    writeFileSync(join(ctx.dataDir, "custom.log"), "saved-" + next, "utf8");
    return build(next, "saved-" + next, ctx.dataDir);
  }
  return init({}, ctx);
}
`, "utf8");

    const alpha = await engine.handle("tool_import_package", { sourceDir: toolADir });

    // 1. Open session 1, trigger save action (writes ctx.storage + custom file inside ctx.dataDir), close session
    const s1 = await engine.handle("tool_a2ui_init", { toolId: alpha.id, input: {} });
    let surf1 = applyA2UIMessages(null, s1.messages);
    assert.equal(getDataAtPath(surf1.dataModel, "/summary"), "v1:0:empty");
    const alphaDataDir = String(getDataAtPath(surf1.dataModel, "/dataDir"));
    assert.ok(alphaDataDir.startsWith(realpathSync(join(store.dataDir, "micro-tools-data"))));

    const act1 = await engine.handle("tool_a2ui_action", {
      sessionId: s1.sessionId,
      action: { surfaceId: surf1.surfaceId, actionName: "save", context: {}, dataModel: surf1.dataModel },
    });
    surf1 = applyA2UIMessages(surf1, act1.messages);
    assert.equal(getDataAtPath(surf1.dataModel, "/summary"), "v1:1:saved-1");
    await engine.handle("tool_a2ui_close", { sessionId: s1.sessionId });

    // 2. Re-open fresh session 2 -> persisted data MUST still be there
    const s2 = await engine.handle("tool_a2ui_init", { toolId: alpha.id, input: {} });
    const surf2 = applyA2UIMessages(null, s2.messages);
    assert.equal(getDataAtPath(surf2.dataModel, "/summary"), "v1:1:saved-1");
    await engine.handle("tool_a2ui_close", { sessionId: s2.sessionId });

    // 3. Upgrade tool-alpha to v2.0.0 -> code updates, persistent data MUST survive intact
    writeFileSync(join(toolADir, "manifest.json"), JSON.stringify({
      schemaVersion: 2,
      slug: "tool-alpha",
      title: "工具 Alpha",
      version: "2.0.0",
      entry: "command.mjs",
      ui: "a2ui",
      permissions: ["storage"],
      inputSchema: { type: "object", properties: {} },
    }), "utf8");
    const upgradedCode = readFileSync(join(toolADir, "command.mjs"), "utf8").replace('"v1:"', '"v2:"');
    writeFileSync(join(toolADir, "command.mjs"), upgradedCode, "utf8");
    await engine.handle("tool_import_package", { sourceDir: toolADir });

    const s3 = await engine.handle("tool_a2ui_init", { toolId: alpha.id, input: {} });
    const surf3 = applyA2UIMessages(null, s3.messages);
    assert.equal(getDataAtPath(surf3.dataModel, "/summary"), "v2:1:saved-1");
    await engine.handle("tool_a2ui_close", { sessionId: s3.sessionId });

    // 4. Second tool (tool-beta) MUST be blocked from reading or writing tool-alpha's data container
    const toolBDir = join(root, "tool-b");
    mkdirSync(toolBDir, { recursive: true });
    writeFileSync(join(toolBDir, "manifest.json"), JSON.stringify({
      schemaVersion: 2,
      slug: "tool-beta",
      title: "工具 Beta",
      version: "1.0.0",
      entry: "command.mjs",
      permissions: ["storage"],
      inputSchema: { type: "object", properties: { targetPath: { type: "string" } } },
    }), "utf8");
    writeFileSync(join(toolBDir, "command.mjs"), `
import { readFileSync } from "node:fs";
export default async function run(input) {
  return { output: readFileSync(input.targetPath, "utf8") };
}
`, "utf8");
    const beta = await engine.handle("tool_import_package", { sourceDir: toolBDir });
    await assert.rejects(
      () => engine.handle("tool_run", {
        toolId: beta.id,
        input: { targetPath: join(alphaDataDir, "custom.log") },
        actor: "human",
      }),
      /ERR_ACCESS_DENIED|小工具执行失败|Access to this API has been restricted/,
    );

    // 5. Host lifecycle: tool_data_info -> tool_data_clear -> tool_delete(purgeData)
    const infoBefore = await engine.handle("tool_data_info", { toolId: alpha.id });
    assert.equal(infoBefore.exists, true);
    assert.equal(infoBefore.fileCount, 2); // _kv.json + custom.log
    assert.ok(infoBefore.bytes > 0);

    const cleared = await engine.handle("tool_data_clear", { toolId: alpha.id });
    assert.equal(cleared.exists, false);
    assert.equal(cleared.fileCount, 0);

    // Re-create data then delete with purgeData: false (keeps data, removes code)
    const s4 = await engine.handle("tool_a2ui_init", { toolId: alpha.id, input: {} });
    const surf4 = applyA2UIMessages(null, s4.messages);
    await engine.handle("tool_a2ui_action", {
      sessionId: s4.sessionId,
      action: { surfaceId: surf4.surfaceId, actionName: "save", context: {}, dataModel: surf4.dataModel },
    });
    const codeDirBeforeDelete = alpha.packageDir;
    assert.equal(existsSync(codeDirBeforeDelete), true);
    await engine.handle("tool_delete", { id: alpha.id, purgeData: false });
    assert.equal(existsSync(codeDirBeforeDelete), false);
    assert.equal(existsSync(join(alphaDataDir, "custom.log")), true);

    // Re-import & delete with purgeData: true -> removes BOTH code and data
    const reinstalled = await engine.handle("tool_import_package", { sourceDir: toolADir });
    await engine.handle("tool_delete", { id: reinstalled.id, purgeData: true });
    assert.equal(existsSync(reinstalled.packageDir), false);
    assert.equal(existsSync(alphaDataDir), false);
  } finally {
    engine.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("createZipArchiveAsync and extractZipArchiveAsync match sync ZIP format and preserve permissions", async () => {
  const mtime = new Date("2026-01-15T10:20:30.000Z");
  const entries = [
    { name: "small.txt", data: Buffer.from("hi", "utf8"), mode: 0o644, mtime },
    { name: "docs/large.md", data: Buffer.from("Keyline async zip compression test line.\n".repeat(400), "utf8"), mode: 0o644, mtime },
    { name: "bin/run.sh", data: Buffer.from("#!/bin/sh\necho ok\n".repeat(20), "utf8"), mode: 0o755, mtime },
    { name: "assets/pixel.png", data: SAMPLE_PNG, mode: 0o644, mtime },
  ];

  const syncZip = createZipArchive(entries);
  const asyncZip = await createZipArchiveAsync(entries);
  assert.equal(isZipBuffer(asyncZip), true);
  assert.deepEqual(asyncZip, syncZip);

  const extracted = await extractZipArchiveAsync(asyncZip);
  assert.equal(extracted.length, entries.length);
  for (let i = 0; i < entries.length; i += 1) {
    assert.equal(extracted[i].name, entries[i].name);
    assert.deepEqual(extracted[i].data, entries[i].data);
    assert.equal(extracted[i].mode, entries[i].mode);
  }
  assert.equal(extracted[2].executable, true);
  assert.equal(extracted[0].executable, false);
});

test("Host-brokered ctx.exec runs whitelisted scripts in tool dataDir while blocking direct child_process & non-whitelisted commands", async () => {
  const root = makeTempDir("keyline-ktool-exec-");
  const store = new AgentStore(join(root, "data"));
  const emittedEvents = [];
  const engine = new AgentEngine(
    store,
    async () => ({}),
    () => {},
    (event, payload) => { emittedEvents.push({ event, payload }); },
  );
  try {
    // 1. Forbidden shell commands in manifest.exec.commands are rejected at validation time
    assert.throws(
      () => validateMicroToolManifest({
        slug: "bad-shell",
        title: "Bad Shell",
        entry: "command.mjs",
        permissions: ["process:exec"],
        exec: { commands: ["bash"] },
      }),
      /禁止在 exec\.commands 中直接声明通用 Shell/,
    );

    const pkgDir = join(root, "script-plugin");
    mkdirSync(join(pkgDir, "scripts"), { recursive: true });
    writeFileSync(join(pkgDir, "manifest.json"), JSON.stringify({
      schemaVersion: 2,
      slug: "script-runner-demo",
      title: "脚本执行插件",
      version: "1.0.0",
      entry: "scripts/main.mjs",
      ui: "a2ui",
      permissions: ["storage", "process:exec"],
      exec: {
        scripts: ["scripts/worker.mjs", "scripts/echo.sh"],
      },
      inputSchema: { type: "object", properties: { mode: { type: "string" }, name: { type: "string" } } },
    }), "utf8");

    writeFileSync(
      join(pkgDir, "scripts", "worker.mjs"),
      `import { writeFileSync } from "node:fs";
import { join } from "node:path";
const name = process.argv[2] || "anon";
writeFileSync(join(process.cwd(), "from-worker.txt"), "worker:" + name, "utf8");
process.stdout.write("WORKER_OK:" + name + ":" + process.env.KEYLINE_TOOL_SLUG);
`,
      "utf8",
    );
    const shFile = join(pkgDir, "scripts", "echo.sh");
    writeFileSync(shFile, "#!/bin/sh\nprintf 'SH_OK:%s' \"$1\"\n", "utf8");
    chmodSync(shFile, 0o755);

    writeFileSync(
      join(pkgDir, "scripts", "main.mjs"),
      `import { readFileSync } from "node:fs";
import { join } from "node:path";

export default async function run(input, ctx) {
  if (input.mode === "direct-spawn") {
    const { spawnSync } = await import("node:child_process");
    return { output: spawnSync(process.execPath, ["-e", "1"]).status };
  }
  if (input.mode === "unlisted") {
    const res = await ctx.exec("uname", ["-a"]);
    return { output: res };
  }
  const workerRes = await ctx.exec("scripts/worker.mjs", [String(input.name || "keyline")]);
  const persisted = readFileSync(join(ctx.dataDir, "from-worker.txt"), "utf8");
  let shOut = "skipped";
  if (process.platform !== "win32") {
    const shRes = await ctx.exec("scripts/echo.sh", ["hi"]);
    shOut = shRes.stdout;
  }
  return { output: { workerOut: workerRes.stdout, persisted, shOut, exitCode: workerRes.exitCode } };
}

export function init(_input, ctx) {
  void ctx.exec("scripts/worker.mjs", ["a2ui-boot"]).then((workerRes) => {
    ctx.update({ dataModel: { msg: workerRes.stdout } });
  });
  return {
    rootId: "root",
    components: [
      { id: "root", type: "Column", children: ["out"] },
      { id: "out", type: "Text", text: { path: "/msg" } }
    ],
    dataModel: { msg: "loading" },
  };
}
`,
      "utf8",
    );

    const installed = await engine.handle("tool_import_package", { sourceDir: pkgDir });

    // 2. Direct child_process spawn inside sandbox is blocked by node --permission (no --allow-child-process)
    await assert.rejects(
      () => engine.handle("tool_run", { toolId: installed.id, input: { mode: "direct-spawn" }, actor: "human" }),
      /ERR_ACCESS_DENIED|Access to this API has been restricted|小工具执行失败/,
    );

    // 3. Unlisted command via ctx.exec is rejected by host whitelist
    await assert.rejects(
      () => engine.handle("tool_run", { toolId: installed.id, input: { mode: "unlisted" }, actor: "human" }),
      /未在 manifest\.json 的 exec 白名单中声明/,
    );

    // 4. Whitelisted package scripts execute inside tool's managed dataDir in one-shot tool_run
    const ran = await engine.handle("tool_run", {
      toolId: installed.id,
      input: { mode: "ok", name: "alice" },
      actor: "human",
    });
    assert.equal(ran.output.exitCode, 0);
    assert.equal(ran.output.workerOut, "WORKER_OK:alice:script-runner-demo");
    assert.equal(ran.output.persisted, "worker:alice");
    if (process.platform !== "win32") {
      assert.equal(ran.output.shOut, "SH_OK:hi");
    }

    // 5. Whitelisted package scripts ALSO work inside live interactive A2UI sessions via async ctx.update
    const a2uiRes = await engine.handle("tool_a2ui_init", { toolId: installed.id, input: {} });
    let surf = applyA2UIMessages(null, a2uiRes.messages);
    assert.equal(getDataAtPath(surf.dataModel, "/msg"), "loading");
    const deadline = Date.now() + 5_000;
    while (
      !emittedEvents.some((e) => e.event === "a2ui-session-update" && e.payload?.sessionId === a2uiRes.sessionId)
      && Date.now() < deadline
    ) {
      await new Promise((r) => setTimeout(r, 25));
    }
    const pushed = emittedEvents.find((e) => e.event === "a2ui-session-update" && e.payload?.sessionId === a2uiRes.sessionId);
    assert.ok(pushed, "expected async ctx.update event after background ctx.exec");
    surf = applyA2UIMessages(surf, pushed.payload.update.messages);
    assert.equal(getDataAtPath(surf.dataModel, "/msg"), "WORKER_OK:a2ui-boot:script-runner-demo");
    await engine.handle("tool_a2ui_close", { sessionId: a2uiRes.sessionId });
  } finally {
    engine.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("createZipArchiveAsync and extractZipArchiveAsync match sync ZIP format and preserve permissions", async () => {
  const mtime = new Date("2026-01-15T10:20:30.000Z");
  const entries = [
    { name: "small.txt", data: Buffer.from("hi", "utf8"), mode: 0o644, mtime },
    { name: "docs/large.md", data: Buffer.from("Keyline async zip compression test line.\n".repeat(400), "utf8"), mode: 0o644, mtime },
    { name: "bin/run.sh", data: Buffer.from("#!/bin/sh\necho ok\n".repeat(20), "utf8"), mode: 0o755, mtime },
    { name: "assets/pixel.png", data: SAMPLE_PNG, mode: 0o644, mtime },
  ];

  const syncZip = createZipArchive(entries);
  const asyncZip = await createZipArchiveAsync(entries);
  assert.equal(isZipBuffer(asyncZip), true);
  assert.deepEqual(asyncZip, syncZip);

  const extracted = await extractZipArchiveAsync(asyncZip);
  assert.equal(extracted.length, entries.length);
  for (let i = 0; i < entries.length; i += 1) {
    assert.equal(extracted[i].name, entries[i].name);
    assert.deepEqual(extracted[i].data, entries[i].data);
    assert.equal(extracted[i].mode, entries[i].mode);
  }
  assert.equal(extracted[2].executable, true);
  assert.equal(extracted[0].executable, false);
});
