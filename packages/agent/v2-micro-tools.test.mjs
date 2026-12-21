import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { LocalMcpBridge } from "./mcp-bridge.ts";
import { importMicroToolPackage, runMicroToolSandbox } from "./micro-tool-runner.ts";
import { AgentStore } from "./store.ts";
import { trackChildProcesses } from "./test-child-processes.mjs";
import { createTemporaryDirectory } from "./test-temp-directory.mjs";
import { seedTestTeam } from "./test-team-fixture.mjs";
import {
  coerceFormValues, defaultFormValues, extractSchemaFields, formatToolOutput,
} from "../../src/shared/tool-schema-form.ts";

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function writeSampleMicroTool(dir, options = {}) {
  mkdirSync(dir, { recursive: true });
  const manifest = {
    slug: options.slug ?? "slug-formatter",
    title: options.title ?? "标题转 Slug",
    description: options.description ?? "将输入文本转换为 URL 友好的 slug 并附带摘要产物",
    version: "1.0.0",
    entry: "command.mjs",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: "原始标题文本" },
        separator: { type: "string", enum: ["-", "_"], description: "连接分隔符" },
        upper: { type: "boolean", description: "是否转为大写" },
      },
      required: ["text"],
    },
    permissions: options.permissions ?? [],
  };
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest, null, 2), "utf8");
  writeFileSync(
    join(dir, "command.mjs"),
    options.code ?? `
export default async function run(input, ctx) {
  const sep = input.separator === "_" ? "_" : "-";
  const raw = String(input.text ?? "").trim();
  let slug = raw.toLowerCase().replace(/[^a-z0-9]+/g, sep).replace(new RegExp("^" + sep + "+|" + sep + "+$", "g"), "");
  if (input.upper) slug = slug.toUpperCase();
  return {
    output: { slug, actor: ctx.actor, length: slug.length },
    artifacts: [
      { name: "slug-result.txt", mimeType: "text/plain", text: slug + "\\n" },
    ],
  };
}
`,
    "utf8",
  );
}

test("tool_registry CRUD, builtin sync preserves counters, and prevents deleting builtins", () => {
  const dir = makeTempDir("keyline-tools-store-");
  const store = new AgentStore(dir);
  try {
    const synced = store.workspace.syncBuiltinTools([
      { id: "keyline.calculator", title: "计算器", hasCustomView: true, enabled: true },
      { id: "keyline.diff", title: "文本对比", hasCustomView: true, enabled: true },
    ]);
    assert.equal(synced.length, 2);

    store.workspace.recordToolRun("keyline.calculator", "human", null);
    store.workspace.recordToolRun("keyline.calculator", "agent", null);
    store.workspace.setToolLauncherVisibility("keyline.calculator", false);

    // Re-syncing builtins must preserve run counters & showInLauncher preference, and drop removed builtins
    const resynced = store.workspace.syncBuiltinTools([
      { id: "keyline.calculator", title: "科学计算器", hasCustomView: true, enabled: true },
    ]);
    assert.equal(resynced.length, 1);
    const calc = store.workspace.getTool("keyline.calculator");
    assert.equal(calc.title, "科学计算器");
    assert.equal(calc.humanRunCount, 1);
    assert.equal(calc.agentRunCount, 1);
    assert.equal(calc.showInLauncher, false);

    // Builtins cannot be deleted
    assert.throws(() => store.workspace.deleteTool("keyline.calculator"), /内置扩展不能/);

    // Custom tools can be upserted, queried, disabled, and deleted
    const custom = store.workspace.upsertTool({
      slug: "csv-cleaner",
      title: "CSV 清洗器",
      description: "自动清理空行并规范列头",
      sourceKind: "community_package",
      inputSchema: { type: "object", properties: { csv: { type: "string" } }, required: ["csv"] },
    });
    assert.equal(custom.id, "tool:csv-cleaner");
    assert.equal(store.workspace.listTools({ sourceKind: "community_package" }).length, 1);
    assert.equal(store.workspace.listTools({ query: "清洗" }).length, 1);
    assert.equal(store.workspace.listTools({ showInLauncherOnly: true }).length, 1);

    const disabled = store.workspace.setToolEnabled(custom.id, false);
    assert.equal(disabled.enabled, false);
    assert.equal(store.workspace.listTools({ enabledOnly: true }).some((t) => t.id === custom.id), false);

    const del = store.workspace.deleteTool(custom.id);
    assert.equal(del.deleted, true);
    assert.equal(store.workspace.findTool(custom.id), undefined);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("listTools keeps canonical builtin order and stable custom order even after runs increment usage counts", () => {
  const dir = makeTempDir("keyline-tools-order-");
  const store = new AgentStore(dir);
  try {
    store.workspace.syncBuiltinTools([
      { id: "test.first", title: "First test tool" },
      { id: "test.second", title: "Second test tool" },
    ]);
    const initialIds = store.workspace.listTools({ sourceKind: "builtin" }).map((t) => t.id);
    assert.deepEqual(initialIds, ["test.first", "test.second"]);

    // Clicking/running tools later in the list must NOT make them jump ahead in listTools()
    const targetId = initialIds[initialIds.length - 1];
    store.workspace.recordToolRun(targetId, "human", null);
    store.workspace.recordToolRun(targetId, "human", null);
    store.workspace.recordToolRun(targetId, "agent", null);

    const afterRunIds = store.workspace.listTools({ sourceKind: "builtin" }).map((t) => t.id);
    assert.deepEqual(afterRunIds, initialIds);
    assert.equal(store.workspace.getTool(targetId).humanRunCount, 2);
    assert.equal(store.workspace.getTool(targetId).agentRunCount, 1);

    // Custom tools also keep stable creation order regardless of run count
    const firstCustom = store.workspace.upsertTool({
      slug: "alpha-helper",
      title: "Alpha Helper",
      description: "First custom tool",
      sourceKind: "agent_authored",
      inputSchema: { type: "object", properties: {} },
    }, 1000);
    const secondCustom = store.workspace.upsertTool({
      slug: "beta-helper",
      title: "Beta Helper",
      description: "Second custom tool",
      sourceKind: "agent_authored",
      inputSchema: { type: "object", properties: {} },
    }, 2000);
    store.workspace.recordToolRun(secondCustom.id, "human", null);
    store.workspace.recordToolRun(secondCustom.id, "human", null);

    const customIds = store.workspace.listTools({ sourceKind: "agent_authored" }).map((t) => t.id);
    assert.deepEqual(customIds, [firstCustom.id, secondCustom.id]);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("importMicroToolPackage rejects symlinks & unsupported permissions, and sandbox blocks outside fs reads", async (t) => {
  const { dir: workDir, onCleanup } = createTemporaryDirectory(t, "keyline-micro-sec-");
  const pendingChildren = trackChildProcesses(t, workDir, onCleanup);
  const toolsRoot = join(workDir, "installed-tools");
  const secretFile = join(workDir, "host-secret.txt");
  writeFileSync(secretFile, "TOP_SECRET_VALUE", "utf8");

  // 1. Reject symlink inside package
  const symPkg = join(workDir, "symlink-pkg");
  writeSampleMicroTool(symPkg, { slug: "symlink-bad" });
  symlinkSync(secretFile, join(symPkg, "leak.txt"));
  assert.throws(() => importMicroToolPackage(symPkg, toolsRoot), /符号链接/);

  // 2. Reject undeclared/disallowed permissions
  const permPkg = join(workDir, "bad-perm-pkg");
  writeSampleMicroTool(permPkg, { slug: "perm-bad", permissions: ["shell:exec"] });
  assert.throws(() => importMicroToolPackage(permPkg, toolsRoot), /不支持的权限/);

  // 3. Valid package trying to read outside its packageDir is blocked by node --permission
  const escapePkg = join(workDir, "escape-pkg");
  writeSampleMicroTool(escapePkg, {
    slug: "escape-test",
    code: `
import { readFileSync } from "node:fs";
export default async function run(input) {
return { leaked: readFileSync(input.path, "utf8") };
}
`,
  });
  const imported = importMicroToolPackage(escapePkg, toolsRoot);
  const fakeRecord = {
    id: imported.id,
    slug: imported.slug,
    title: imported.title,
    description: imported.description ?? "",
    sourceKind: imported.sourceKind,
    version: imported.version ?? "1.0.0",
    packageDir: imported.packageDir,
    hasCustomView: false,
    inputSchema: imported.inputSchema ?? {},
    outputSchema: {},
    permissions: [],
    showInLauncher: true,
    enabled: true,
    humanRunCount: 0,
    agentRunCount: 0,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  await assert.rejects(
    () => runMicroToolSandbox(fakeRecord, { path: secretFile }),
    /小工具执行失败|ERR_ACCESS_DENIED/,
  );
  assert.equal(pendingChildren().length, 0, "sandbox rejection must release its process");
});

test("Dual-Use execution: Human via AgentEngine RPC and Agent via LocalMcpBridge run the same micro-tool", async () => {
  const dataDir = makeTempDir("keyline-dual-data-");
  const pkgSrc = makeTempDir("keyline-dual-pkg-");
  writeSampleMicroTool(pkgSrc, { slug: "hello-slug" });

  const store = new AgentStore(dataDir);
  seedTestTeam(store.workspace);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  let bridge;
  try {
    // Import package via engine RPC
    const imported = await engine.handle("tool_import_package", { sourceDir: pkgSrc });
    assert.equal(imported.slug, "hello-slug");
    assert.equal(imported.sourceKind, "community_package");

    // 1. Human runs the tool via AgentEngine RPC
    const humanRes = await engine.handle("tool_run", {
      toolId: imported.id,
      input: { text: "Keyline Micro Tool!", separator: "_", upper: true },
      actor: "human",
    });
    assert.deepEqual(humanRes.output, {
      slug: "KEYLINE_MICRO_TOOL",
      actor: "human",
      length: 18,
    });
    assert.equal(humanRes.artifacts.length, 1);
    assert.equal(humanRes.artifacts[0].name, "slug-result.txt");

    // Verify bundle includes tools and humanRunCount incremented
    const bundle = await engine.handle("channel_workspace_bundle", {});
    const listedAfterHuman = bundle.tools.find((t) => t.id === imported.id);
    assert.ok(listedAfterHuman);
    assert.equal(listedAfterHuman.humanRunCount, 1);
    assert.equal(listedAfterHuman.agentRunCount, 0);

    // 2. Agent runs the EXACT SAME tool via LocalMcpBridge
    bridge = new LocalMcpBridge(store, {
      hostCall: async () => ({}),
      onTaskCreated: () => {},
      onMailSent: () => {},
      onSubmitReview: () => ({}),
      requestApproval: async () => "approved",
      listRunningAgentCounts: () => ({}),
    });
    const coder = store.workspace.setAgentExtensions("agent:coder", ["*"]);
    const startedRun = store.begin(
      { requestId: "req:dual-tool-run", text: "run slug tool", attachments: [], channelId: "channel:secretary", agentId: coder.id },
      "run slug tool",
    );
    const { url, token } = await bridge.issueToken({
      runId: startedRun.id,
      channelId: "channel:secretary",
      agentId: coder.id,
      role: "worker",
      agent: coder,
      taskDir: dataDir,
      cwd: dataDir,
    });

    const mcpCall = async (method, params) => {
      const resp = await fetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      return resp.json();
    };

    const listed = await mcpCall("tools/call", {
      name: "keyline_list_tools",
      arguments: { query: "hello-slug" },
    });
    const listPayload = JSON.parse(listed.result.content[0].text);
    assert.equal(listPayload.tools.length, 1);
    assert.equal(listPayload.tools[0].slug, "hello-slug");

    const ran = await mcpCall("tools/call", {
      name: "keyline_run_tool",
      arguments: {
        toolId: "hello-slug",
        input: { text: "Agent Shared Run", separator: "-" },
      },
    });
    const runPayload = JSON.parse(ran.result.content[0].text);
    assert.deepEqual(runPayload.output, {
      slug: "agent-shared-run",
      actor: "agent",
      length: 16,
    });
    assert.equal(runPayload.artifacts.length, 1);

    // Verify dual-use telemetry: humanRunCount === 1 AND agentRunCount === 1
    const finalRecord = store.workspace.getTool(imported.id);
    assert.equal(finalRecord.humanRunCount, 1);
    assert.equal(finalRecord.agentRunCount, 1);

    // 3. Unauthorized agent is blocked from running the tool
    const restricted = store.workspace.setAgentExtensions("agent:reviewer", ["keyline.calculator"]);
    const restrictedGrant = await bridge.issueToken({
      runId: "run:test-denied",
      channelId: "channel:secretary",
      agentId: restricted.id,
      role: "reviewer",
      agent: restricted,
      taskDir: dataDir,
      cwd: dataDir,
    });
    const deniedResp = await fetch(restrictedGrant.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${restrictedGrant.token}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "keyline_run_tool",
          arguments: { toolId: "hello-slug", input: { text: "nope" } },
        },
      }),
    }).then((r) => r.json());
    assert.match(deniedResp.error.message, /未被授权/);
  } finally {
    if (bridge) await bridge.close();
    engine.close();
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(pkgSrc, { recursive: true, force: true });
  }
});

test("tool-schema-form extracts fields, coerces types, omits empty optionals, and formats outputs", () => {
  const schema = {
    type: "object",
    properties: {
      text: { type: "string", description: "多行输入文本" },
      mode: { type: "string", enum: ["fast", "strict"], description: "执行模式" },
      limit: { type: "integer", description: "条数上限" },
      ratio: { type: "number", description: "阈值" },
      dryRun: { type: "boolean", description: "仅预演", default: true },
      meta: { type: "object", description: "附加 JSON 配置" },
      note: { type: "string", description: "可选备注" },
    },
    required: ["text", "mode"],
  };

  const fields = extractSchemaFields(schema);
  assert.deepEqual(
    fields.map((f) => [f.name, f.kind, f.required]),
    [
      ["text", "textarea", true],
      ["mode", "select", true],
      ["limit", "integer", false],
      ["ratio", "number", false],
      ["dryRun", "boolean", false],
      ["meta", "json", false],
      ["note", "string", false],
    ],
  );

  const defaults = defaultFormValues(fields);
  assert.equal(defaults.mode, "fast");
  assert.equal(defaults.dryRun, true);

  // Missing required text fails
  const missing = coerceFormValues(fields, defaults);
  assert.equal(missing.ok, false);
  assert.ok(missing.errors.text);

  // Valid values coerce properly and omit blank optional strings
  const ok = coerceFormValues(fields, {
    ...defaults,
    text: "Hello Keyline",
    limit: "10",
    ratio: "0.75",
    meta: '{"tag":"v2"}',
    note: "   ",
  });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.value, {
    text: "Hello Keyline",
    mode: "fast",
    limit: 10,
    ratio: 0.75,
    dryRun: true,
    meta: { tag: "v2" },
  });

  // Invalid integer & invalid JSON report field errors
  const bad = coerceFormValues(fields, {
    ...defaults,
    text: "ok",
    limit: "3.5",
    meta: "{bad json",
  });
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.limit);
  assert.ok(bad.errors.meta);

  assert.deepEqual(formatToolOutput(null), { kind: "empty", text: "" });
  assert.deepEqual(formatToolOutput("plain text"), { kind: "text", text: "plain text" });
  assert.equal(formatToolOutput({ a: 1 }).kind, "json");
});
