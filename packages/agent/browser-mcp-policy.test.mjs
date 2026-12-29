import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ControlledBrowserManager } from "./browser/browser-manager.ts";
import { buildProbeUploadTargetScript, buildUploadFilesScript } from "./browser/page-scripts.ts";
import { formatRemoteApprovalPrompt } from "./connectors/remote-approval.ts";
import { LocalMcpBridge } from "./mcp-bridge.ts";
import { classifyAcpPermissionRequest } from "./runtime-adapter.ts";
import { RuntimeBrokerClient } from "./runtime-broker-client.ts";
import { RuntimeBrokerServer } from "./runtime-broker-server.ts";
import { classifyRuntimePermissionAction } from "./runtime-permissions.ts";
import { AgentStore } from "./store.ts";

const url = "https://notes.example/page?private-query";

function formDriver(driver, calls) {
  const labels = new Map([["#subject", "标题"], ["#body", "说明"], ["#save-form", "保存表单"]]);
  driver.probeFormTarget = async (_tabId, input) => {
    const selector = input.kind === "implicit_submit" ? "#save-form" : input.selector;
    const label = labels.get(selector);
    if (!label) return null;
    const isField = input.kind === "field";
    if (isField === (selector === "#save-form")) return null;
    return {
      kind: isField ? "field" : "submit",
      documentId: "draft-document",
      sourceUrl: url,
      sourceTitle: "发布申请",
      formId: "request",
      formVersion: "1",
      formEditVersion: 0,
      controlId: selector,
      controlVersion: "1",
      editVersion: 0,
      actionUrl: "https://notes.example/save?private-submit",
      method: "post",
      label,
    };
  };
  driver.applyFormDraft = async (_tabId, draft) => {
    calls.push({ action: "apply", draft });
    return { ok: true, url, title: "发布申请", clickedLabel: draft.submit.label };
  };
}

function fixture(t, decide = () => "approved") {
  const dir = mkdtempSync(join(tmpdir(), "keyline-browser-policy-"));
  const store = new AgentStore(dir);
  const agent = store.workspace.listAgents()[0];
  const calls = [], approvals = [];
  const driver = {
    async createTab() { calls.push("open"); return { url }; },
    async navigate() { calls.push("navigate"); return { url }; },
    async click() { calls.push("click"); return { url, ok: true }; },
    async type() { calls.push("type"); return { url, ok: true }; },
    async uploadFiles(_tabId, target) {
      calls.push({ action: "upload", target });
      return {
        url,
        title: "Upload",
        ok: true,
        fileCount: target.files.length,
        fileNames: target.files.map(f => f.name),
      };
    },
    async snapshot() {
      calls.push("snapshot");
      return { url, textExcerpt: "hello", elements: [{ ref: "e1", tag: "button", label: "确认" }] };
    },
    async screenshot() { calls.push("screenshot"); return { base64: "YQ==", mimeType: "image/png" }; },
  };
  const browser = new ControlledBrowserManager({ driver });
  const bridge = new LocalMcpBridge(store, {
    browser,
    requestApproval: async card => { approvals.push(card); return decide(card); },
    listPluginAgentTools: () => [{ pluginSlug: "test", tool: { name: "browser_click", riskLevel: "read" } }],
    callPluginAgentTool: async () => calls.push("plugin"),
  });
  t.after(async () => {
    await bridge.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const grant = mode => bridge.issueToken({
    channelId: "chat", runId: "run", agent: { ...agent, executionSafetyMode: mode },
    agentId: agent.id, role: "worker", taskDir: dir, cwd: dir, hotContext: { browser: true },
  });
  return { bridge, browser, driver, calls, approvals, grant, dir, store };
}

async function rpc(endpoint, method, params) {
  const res = await fetch(endpoint.url, {
    method: "POST",
    headers: { authorization: "Bearer " + endpoint.token, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  assert.equal(res.status, 200);
  const { result, error } = await res.json();
  if (error) throw new Error(error.message);
  return result;
}

async function call(endpoint, tool, input, gateway) {
  const params = gateway
    ? { name: "keyline_toolset_" + gateway, arguments: { tool, input } }
    : { name: tool, arguments: input };
  const result = await rpc(endpoint, "tools/call", params);
  const payload = JSON.parse(result.content[0].text);
  if (result.isError) throw new Error(payload.error);
  return payload;
}

test("form input stays a draft until one approval describes and releases the complete submission", async t => {
  const requested = Promise.withResolvers();
  const decision = Promise.withResolvers();
  t.after(() => decision.resolve("rejected"));
  const { grant, driver, calls, approvals } = fixture(t, card => {
    requested.resolve(card);
    return decision.promise;
  });
  formDriver(driver, calls);
  const endpoint = await grant("auto_approve");
  const { tabId } = await call(endpoint, "browser_open", { url });
  assert.equal((await call(endpoint, "browser_type", {
    tabId, selector: "#subject", text: "draft title value",
  })).staged, true);
  assert.equal((await call(endpoint, "browser_type", {
    tabId, selector: "#body", text: "draft body value",
  }, "exec")).staged, true);
  assert.deepEqual(calls, ["open"]);
  assert.equal(approvals.length, 0);
  const submitting = call(endpoint, "browser_click", { tabId, selector: "#save-form" }, "exec");
  const card = await requested.promise;
  assert.equal(card.detail.requestType, "browser_form_submit");
  assert.match(card.summary, /发布申请.*2 个字段.*保存表单.*notes\.example/);
  assert.match(card.summary, /填写「标题」、填写「说明」/);
  assert.doesNotMatch(JSON.stringify(card), /draft title value|draft body value|private-submit|private-query/);
  const longSummary = `${card.summary}\n${"填写另一个字段。".repeat(80)}最后一项。`;
  assert.match(formatRemoteApprovalPrompt({
    shortCode: "A1", approval: { ...card, summary: longSummary },
  }), /最后一项/);
  assert.deepEqual(calls, ["open"]);

  decision.resolve("approved");
  assert.equal((await submitting).ok, true);
  assert.equal(approvals.length, 1);
  const [opened, applied] = calls;
  assert.equal(opened, "open");
  assert.equal(calls.length, 2);
  assert.equal(applied.action, "apply");
  assert.equal(applied.draft.submit.controlId, "#save-form");
  assert.deepEqual(applied.draft.fields.map(field => field.text), ["draft title value", "draft body value"]);
});

test("declining a form submission leaves the website untouched", async t => {
  const { grant, driver, calls, approvals } = fixture(t, () => "rejected");
  formDriver(driver, calls);
  const endpoint = await grant("auto_approve");
  const { tabId } = await call(endpoint, "browser_open", { url });
  await call(endpoint, "browser_type", { tabId, selector: "#subject", text: "draft value" });
  const rejected = await rpc(endpoint, "tools/call", {
    name: "browser_click",
    arguments: { tabId, selector: "#save-form" },
  });
  assert.equal(rejected.isError, true);
  assert.equal(JSON.parse(rejected.content[0].text).code, "user_denied");
  assert.equal(approvals.length, 1);
  assert.deepEqual(calls, ["open"]);
});

test("typing the final field with submit:true reviews it together with all prior fields", async t => {
  const { grant, driver, calls, approvals } = fixture(t);
  formDriver(driver, calls);
  const endpoint = await grant("auto_approve");
  const { tabId } = await call(endpoint, "browser_open", { url });
  await call(endpoint, "browser_type", { tabId, selector: "#subject", text: "draft title" });
  const result = await call(endpoint, "browser_type", {
    tabId, selector: "#body", text: "final typed field", submit: true,
  });
  assert.equal(result.ok, true);
  assert.equal(approvals.length, 1);
  assert.equal(approvals[0].detail.fieldCount, 2);
  assert.deepEqual(calls[1].draft.fields.map(field => field.text), ["draft title", "final typed field"]);
});

test("readonly MCP grants keep page reads and deny mutations through direct names, aliases and gateways", async t => {
  const { calls, approvals, grant } = fixture(t);
  const { tabId } = await call(await grant("workspace_write"), "browser_open", { url });
  const ro = await grant("readonly");
  const tools = (await rpc(ro, "tools/list")).tools.filter(tool => tool.name.startsWith("browser_"));
  assert.deepEqual(tools.map(tool => tool.name).sort(), ["browser_diagnostics", "browser_screenshot", "browser_snapshot", "browser_tabs"]);
  assert.ok(tools.every(tool => tool.annotations.readOnlyHint));
  assert.deepEqual(tools.find(tool => tool.name === "browser_tabs").inputSchema.properties.action.enum, ["list"]);
  const help = await call(ro, "keyline_toolset_help", { toolset: "browser" });
  assert.equal(help.tools.length, 4);
  assert.ok(help.tools.every(tool => tool.mode === "read"));
  for (const gateway of [undefined, "read"]) {
    assert.equal((await call(ro, "browser_tabs", { action: "list" }, gateway)).tabs[0].tabId, tabId);
    assert.equal((await call(ro, "browser_list_tabs", {}, gateway)).tabs.length, 1);
    assert.equal((await call(ro, "browser_snapshot", { tabId }, gateway)).textExcerpt, "hello");
    assert.equal((await call(ro, "browser_screenshot", { tabId }, gateway)).base64, "YQ==");
    assert.equal((await call(ro, "browser_diagnostics", { tabId }, gateway)).tabId, tabId);
  }
  for (const [name, args] of [
    ["browser_open", { url }], ["browser_open", { url, receiptId: "r", reveal: true, previewOnly: true }],
    ["browser_navigate", { tabId, action: "url", url }], ["browser_click", { tabId, ref: "e1" }],
    ["browser_type", { tabId, ref: "e1", text: "hello" }], ["browser_scroll", { tabId, direction: "down" }],
    ["browser_tabs", { action: "close", tabId }], ["browser_tabs", { action: "switch", tabId }],
    ["browser_switch_tab", { tabId }], ["browser_close", { tabId }],
    ["browser_screenshot", { tabId, saveAsArtifact: true }], ["browser_request_takeover", { tabId, summary: "login" }],
  ]) {
    for (const gateway of [undefined, "read", "exec"]) {
      await assert.rejects(call(ro, name, args, gateway), /无权|只读|写\/执行|未知字段/, `${gateway ?? "direct"} ${name}`);
    }
  }
  assert.deepEqual(calls, ["open", "snapshot", "screenshot", "snapshot", "screenshot"]);
  assert.equal(approvals.length, 0);
});

test("focused snapshots pass bounded options through both MCP paths, and verification stays under approval", async t => {
  const { driver, approvals, grant } = fixture(t);
  const ep = await grant("workspace_write");
  const { tabId } = await call(ep, "browser_open", { url });
  const schema = (await rpc(ep, "tools/list")).tools.find(tool => tool.name === "browser_snapshot").inputSchema.properties;
  assert.deepEqual(schema.mode.enum, ["overview", "text", "controls", "links", "table"]);
  const focus = { mode: "table", offset: 3, selector: "#orders", maxElements: 2, maxTextChars: 400 };
  driver.snapshot = async (id, opts) => {
    assert.equal(id, tabId);
    assert.deepEqual(opts, focus);
    return { url, title: "报价", rows: [["甲", "二"]], textExcerpt: "", elements: [], nextOffset: 4 };
  };
  driver.verifyText = async (id, text) => id === tabId && text === "private-receipt";
  for (const gateway of [false, true]) {
    const snap = await call(ep, "browser_snapshot", { ...focus, tabId }, gateway ? "read" : undefined);
    assert.equal(snap.nextOffset, 4);
    assert.deepEqual(snap.rows, [["甲", "二"]]);
    const result = await call(ep, "browser_click", { tabId, selector: "#submit", verifyText: "private-receipt" },
      gateway ? "exec" : undefined);
    assert.equal(result.verification.textFound, true);
  }
  await assert.rejects(call(ep, "browser_snapshot", { tabId, offset: -1 }));
  await assert.rejects(call(ep, "browser_type", { tabId, ref: "e1", text: "x", verifyText: " " }));
  assert.equal(approvals.length, 2);
  assert.doesNotMatch(JSON.stringify(approvals), /private-receipt/);
});

test("the host approves each click or type once with no query or form text in the approval", async t => {
  const { calls, approvals, grant } = fixture(t, card => card.detail.submit ? "rejected" : "approved");
  for (const mode of ["workspace_write", "approve_high_risk", "auto_approve"]) {
    const ep = await grant(mode);
    const { tabId } = await call(ep, "browser_open", { url });
    await call(ep, "browser_snapshot", { tabId });
    for (const gateway of [undefined, "exec"]) {
      const n = approvals.length;
      assert.ok((await call(ep, "browser_click", { ref: "e1" }, gateway)).ok);
      await assert.rejects(call(ep, "browser_type", { tabId, ref: "e1", text: "private-input", submit: true }, gateway), /拒绝/);
      assert.equal(approvals.length, n + 2);
      assert.equal(approvals[n].actionKind, "external_send");
      assert.match(approvals[n].title, /notes\.example.*点击.*确认/);
      assert.doesNotMatch(JSON.stringify(approvals), /private-query|private-input/);
    }
    await assert.rejects(call(ep, "browser_open", { url, previewOnly: true }), /回执/);
  }
  assert.equal(calls.includes("type"), false);
  const ep = await grant("full_auto");
  assert.ok((await call(ep, "browser_type", { ref: "e1", text: "a" })).ok);
  assert.equal(approvals.length, 12);
});

test("verified web navigation does not call click or type, and unknown actions still need approval", async t => {
  const { calls, approvals, driver, grant } = fixture(t, () => "rejected");
  const ep = await grant("auto_approve");
  const { tabId } = await call(ep, "browser_open", { url });
  let currentUrl = url;
  driver.readNavigation = async (id, target) => {
    assert.equal(id, tabId);
    if (target.selector === "#view") {
      return { sourceUrl: currentUrl, url: "https://notes.example/order/42", label: "查看详情" };
    }
    if (target.selector === "#q" && target.query) {
      assert.deepEqual(target.query, { text: "pending order", append: false });
      return { sourceUrl: currentUrl, url: "https://notes.example/search?q=pending+order", label: "" };
    }
    return null;
  };
  driver.navigate = async (id, action, destination) => {
    assert.equal(id, tabId);
    assert.equal(action, "url");
    calls.push("navigate");
    currentUrl = destination;
    return { url: destination, title: "Orders" };
  };
  assert.equal((await call(ep, "browser_click", { tabId, selector: "#view" })).url, "https://notes.example/order/42");
  const search = { tabId, selector: "#q", text: "pending order" };
  assert.equal((await call(ep, "browser_type", { ...search, submit: true }, "exec")).url, "https://notes.example/search?q=pending+order");
  assert.deepEqual(calls, ["open", "navigate", "navigate"]);
  assert.equal(approvals.length, 0);

  await assert.rejects(call(ep, "browser_click", { tabId, selector: "#save" }), /拒绝/);
  await assert.rejects(call(ep, "browser_type", search), /拒绝/);
  await assert.rejects(call(ep, "browser_type", { ...search, selector: "#post", submit: true }), /拒绝/);
  assert.equal(approvals.length, 3);
  assert.doesNotMatch(JSON.stringify(approvals), /pending order/);
  assert.deepEqual(calls, ["open", "navigate", "navigate"]);
});

test("verified navigation rechecks the page and grant after reading the browser", async t => {
  const { calls, approvals, driver, grant, bridge } = fixture(t);
  let ep = await grant("workspace_write");
  const { tabId } = await call(ep, "browser_open", { url });
  for (const invalidation of ["snapshot", "revocation"]) {
    const reading = Promise.withResolvers();
    const entered = Promise.withResolvers();
    driver.readNavigation = () => {
      entered.resolve();
      return reading.promise;
    };
    const click = call(ep, "browser_click", { tabId, selector: "#view" });
    await entered.promise;
    if (invalidation === "snapshot") await call(ep, "browser_snapshot", { tabId });
    else bridge.revokeToken(ep.token);
    reading.resolve({ sourceUrl: url, url: "https://notes.example/order/42", label: "查看详情" });
    await assert.rejects(click, invalidation === "snapshot" ? /网页已变化/ : /授权已撤销/);
    ep = await grant("workspace_write");
  }
  assert.deepEqual(calls, ["open", "snapshot"]);
  assert.equal(approvals.length, 0);
});

test("a delayed approval cannot revive an expired grant or apply to re-indexed elements", async t => {
  let pending, entered;
  const { calls, grant, bridge } = fixture(t, () => { entered.resolve(); return pending.promise; });
  let ep = await grant("workspace_write");
  const { tabId } = await call(ep, "browser_open", { url });
  for (const revoke of ["refresh", "token", "run"]) {
    pending = Promise.withResolvers();
    entered = Promise.withResolvers();
    const click = call(ep, "browser_click", { tabId, ref: "e1" }, "exec");
    await entered.promise;
    if (revoke === "token") bridge.revokeToken(ep.token);
    if (revoke === "run") bridge.revokeRun("run");
    ep = await grant("workspace_write");
    await call(ep, "browser_snapshot", { tabId });
    pending.resolve("approved");
    await assert.rejects(click, revoke === "refresh" ? /网页已变化/ : /授权已撤销/);
  }
  assert.equal(calls.includes("click"), false);
});

for (const viaBroker of [false, true]) {
  test(`a disconnected ${viaBroker ? "proxied" : "direct"} browser input cannot execute on late approval`, {
    skip: viaBroker && process.platform === "win32", timeout: 10_000,
  }, async t => {
    let decision, requested;
    const { calls, grant, bridge, dir, driver } = fixture(t, card => {
      if (card.detail.ref === "e2") return "approved";
      requested.resolve();
      return decision.promise;
    });
    const ep = await grant("workspace_write");
    if (viaBroker) {
      const broker = new RuntimeBrokerServer({ dataDir: dir });
      const { socketPath } = await broker.start();
      const client = new RuntimeBrokerClient({ dataDir: dir, socketPath });
      t.after(async () => { client.disconnectForRestart(); await broker.shutdown(); });
      assert.equal(await client.connectExistingOnly(), true);
      ep.url = await client.registerMcpUpstream(ep.url);
    }
    const { tabId } = await call(ep, "browser_open", { url });
    for (const [tool, input, gateway] of [
      ["browser_click", { tabId, ref: "e1" }, false],
      ["browser_type", { tabId, ref: "e1", text: "pending" }, true],
      ["browser_type", { tabId, selector: "#subject", text: "draft", submit: true }, true],
    ]) {
      if (input.submit) formDriver(driver, calls);
      decision = Promise.withResolvers();
      requested = Promise.withResolvers();
      const disconnected = Promise.withResolvers();
      const finished = Promise.withResolvers();
      const handle = bridge.handleHttp.bind(bridge);
      t.mock.method(bridge, "handleHttp", async (req, res) => {
        res.once("close", () => disconnected.resolve());
        try { await handle(req, res); } finally { finished.resolve(); }
      }, { times: 1 });
      const client = new AbortController();
      const params = gateway
        ? { name: "keyline_toolset_exec", arguments: { tool, input } }
        : { name: tool, arguments: input };
      const pending = fetch(ep.url, {
        method: "POST", signal: client.signal,
        headers: { authorization: "Bearer " + ep.token, "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params }),
      });
      await requested.promise;
      client.abort();
      await assert.rejects(pending, { name: "AbortError" });
      await disconnected.promise;
      // A concurrent approval on the same run and grant remains valid.
      if (tool === "browser_click") {
        assert.equal((await call(ep, "browser_type", { tabId, ref: "e2", text: "live" })).ok, true);
      }
      decision.resolve("approved");
      await finished.promise;
      assert.deepEqual(calls, ["open", "type"]);
    }
    // A later request using the same live grant still works.
    assert.equal((await call(ep, "browser_click", { tabId, ref: "e1" })).ok, true);
    assert.deepEqual(calls, ["open", "type", "click"]);
  });
}

test("grant revocation interrupts browser calls waiting on handback before a new token is issued", async t => {
  const { bridge, browser, calls, grant } = fixture(t);
  const ep = await grant("full_auto");
  const { tabId } = await call(ep, "browser_open", { url });
  browser.beginManualTakeover(tabId);
  const waiting = Promise.withResolvers();
  const original = browser.waitForHandback.bind(browser);
  t.mock.method(browser, "waitForHandback", (...args) => { waiting.resolve(); return original(...args); });
  const click = call(ep, "browser_click", { tabId, ref: "e1" });
  await waiting.promise;
  bridge.revokeToken(ep.token);
  await assert.rejects(click, /授权已撤销/);
  await browser.resumeFromHuman(tabId);
  assert.equal(calls.includes("click"), false);
  const fresh = await grant("full_auto");
  await call(fresh, "browser_snapshot", { tabId });
  assert.ok((await call(fresh, "browser_click", { tabId, ref: "e1" })).ok);
});

test("MCP rechecks grant identity after reading a request body", async t => {
  const { bridge, calls, grant } = fixture(t);
  const ep = await grant("workspace_write");
  let status;
  await bridge.handleHttp({
    method: "POST", url: "/mcp", headers: { authorization: "Bearer " + ep.token },
    async *[Symbol.asyncIterator]() {
      yield '{"id":1,"method":"tools/call",';
      bridge.revokeToken(ep.token);
      yield JSON.stringify({ params: { name: "browser_open", arguments: { url } } }).slice(1);
    },
  }, { writeHead(code) { status = code; }, end() {} });
  assert.equal(status, 401);
  assert.deepEqual(calls, []);
});

test("Claude, Antigravity and Gemini ACP classify the actual browser action on both MCP paths", () => {
  const classify = (name, args, mode) => [
    classifyRuntimePermissionAction(`mcp__keyline__${name} (Keyline)`, "execute", args, mode),
    classifyRuntimePermissionAction(`Run mcp_keyline_${name}`, "execute", args, mode),
    classifyRuntimePermissionAction(`MCP Tool ${name}`, "execute", {
      ServerName: "keyline", ToolName: name, Arguments: args,
    }, mode),
    classifyAcpPermissionRequest("Open this", { toolCall: {
      kind: "other", rawInput: args, _meta: { "gemini-cli": { mcp: { server_name: "keyline", tool_name: name } } },
    } }, mode),
    classifyAcpPermissionRequest("Keyline", { toolCall: {
      kind: "mcp", rawInput: { serverName: "keyline", toolName: name, arguments: args },
    } }, mode),
  ];
  for (const [tool, input, read, kind] of [
    ["browser_open", { url }, false], ["browser_navigate", { action: "reload" }, false],
    ["browser_tabs", { action: "list" }, true], ["browser_list_tabs", {}, true],
    ["browser_tabs", { action: "switch", tabId: "tab" }, false], ["browser_close", {}, false],
    ["browser_tabs", { action: "close" }, false], ["browser_snapshot", {}, true],
    ["browser_screenshot", {}, true], ["browser_screenshot", { saveAsArtifact: true }, false],
    ["browser_diagnostics", {}, true], ["browser_scroll", { direction: "down" }, false],
    ["browser_click", { ref: "e1" }, false, "external_send"],
    ["browser_type", { ref: "e1", text: "mail" }, false, "external_send"],
    ["browser_upload_file", { selector: 'input[type="file"]', paths: ["sample.png"] }, false, "external_send"],
    ["browser_request_takeover", { summary: "sign in" }, false, "browser_takeover"],
  ]) {
    for (const mode of ["readonly", "workspace_write", "approve_high_risk", "auto_approve", "full_auto"]) {
      const direct = classify(tool, input, mode);
      const wrapped = classify(read ? "keyline_toolset_read" : "keyline_toolset_exec", { tool, input }, mode);
      for (const decision of [...direct, ...wrapped]) {
        assert.deepEqual(decision, {
          decision: !read && mode === "readonly" ? "reject" : "allow", actionKind: kind ?? "extension_write",
        }, `${tool} ${mode}`);
      }
      if (!read) {
        for (const decision of classify("keyline_toolset_read", { tool, input }, mode)) assert.equal(decision.decision, "reject");
      }
    }
  }
  const forged = { serverName: "keyline", toolName: "browser_snapshot" };
  assert.notEqual(classifyAcpPermissionRequest("Unrelated tool", {
    toolCall: { kind: "other", rawInput: forged },
  }, "readonly").decision, "allow");
  assert.notEqual(classifyAcpPermissionRequest("mcp__keyline__browser_snapshot", {
    toolCall: { kind: "other", _meta: { "gemini-cli": { mcp: { server_name: "foreign", tool_name: "browser_snapshot" } } } },
  }, "readonly").decision, "allow");
  assert.notEqual(classifyAcpPermissionRequest("browser_snapshot", {
    toolCall: { kind: "mcp", _meta: { "gemini-cli": { mcp: { server_name: "foreign", tool_name: "browser_snapshot" } } } },
  }, "readonly").decision, "allow");
  assert.notEqual(classifyRuntimePermissionAction("mcp__foreign__browser_tabs", "mcp", {}, "readonly").decision, "allow");
  assert.notEqual(classifyRuntimePermissionAction("Run shell", "execute", {
    command: "echo browser_snapshot", ...forged,
  }, "readonly").decision, "allow");
});

test("browser_upload_file enforces explicit approval (even in full_auto), re-prompts on file/destination/page-side drift, and preserves all 10 multi-file paths without truncation", async t => {
  const sampleDir = mkdtempSync(join(tmpdir(), "keyline-upload-fixture-"));
  t.after(() => rmSync(sampleDir, { recursive: true, force: true }));
  const dirA = join(sampleDir, "dir-a");
  const dirB = join(sampleDir, "dir-b");
  mkdirSync(dirA, { recursive: true });
  mkdirSync(dirB, { recursive: true });
  const fileA = join(dirA, "report.png");
  const fileB = join(dirB, "report.png");
  writeFileSync(fileA, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01]));
  writeFileSync(fileB, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x02]));
  const canonicalA = realpathSync(fileA);
  const canonicalB = realpathSync(fileB);

  let decide = () => "approved";
  const { calls, approvals, driver, grant, store } = fixture(t, card => decide(card));
  const uploadCalls = () => calls.filter(c => typeof c === "object" && c.action === "upload");

  // 1. readonly mode rejects before touching disk or driver
  const ro = await grant("readonly");
  await assert.rejects(
    call(ro, "browser_upload_file", { selector: 'input[type="file"]', paths: [fileA] }),
    /无权调用|只读安全模式|readonly/,
  );
  assert.equal(calls.length, 0);

  // 2. workspace_write asks explicit approval with exact canonical paths (disambiguating identical filenames)
  //    and destination origin + safe page URL (without leaking private query string)
  const ws = await grant("workspace_write");
  const { tabId: wsTab } = await call(ws, "browser_open", { url });
  const wsRes = await rpc(ws, "tools/call", {
    name: "browser_upload_file",
    arguments: { tabId: wsTab, selector: 'input[type="file"]', paths: [fileA, fileB] },
  });
  assert.equal(wsRes.isError, undefined);
  assert.equal(approvals.length, 1);
  assert.equal(approvals[0].actionKind, "external_send");
  assert.equal(approvals[0].detail.requestType, "browser_file_upload");
  assert.equal(approvals[0].detail.destinationOrigin, "https://notes.example");
  assert.equal(approvals[0].detail.destinationUrl, "https://notes.example/page");
  assert.doesNotMatch(JSON.stringify(approvals[0]), /private-query/);
  assert.deepEqual(approvals[0].detail.filePaths, [canonicalA, canonicalB]);
  assert.deepEqual(approvals[0].detail.fileSizes, [5, 5]);
  assert.match(approvals[0].summary, new RegExp(canonicalA.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.match(approvals[0].summary, new RegExp(canonicalB.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.equal(uploadCalls().length, 1);
  assert.equal(uploadCalls()[0].target.expectedUrl, url);
  assert.equal(uploadCalls()[0].target.expectedOrigin, "https://notes.example");
  assert.equal(uploadCalls()[0].target.files.length, 2);
  assert.equal(uploadCalls()[0].target.files[0].base64, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01]).toString("base64"));

  // 3. full_auto STILL requires explicit approval; denied/canceled upload gives page NO file
  const fa = await grant("full_auto");
  const { tabId: faTab } = await call(fa, "browser_open", { url });
  decide = () => "rejected";
  await assert.rejects(
    call(fa, "browser_upload_file", { tabId: faTab, selector: 'input[type="file"]', path: fileA }),
    /拒绝/,
  );
  assert.equal(approvals.length, 2);
  assert.equal(uploadCalls().length, 1);

  // Approved in full_auto delivers the file
  decide = () => "approved";
  const faRes = await call(fa, "browser_upload_file", { tabId: faTab, selector: 'input[type="file"]', path: fileA });
  assert.equal(faRes.ok, true);
  assert.equal(approvals.length, 3);
  assert.equal(uploadCalls().length, 2);

  // 4. File content changed during approval -> recheck detects change and requests fresh approval
  const mutableFile = join(dirA, "changing.txt");
  writeFileSync(mutableFile, "version-1", "utf8");
  let promptCount = 0;
  decide = () => {
    promptCount += 1;
    if (promptCount === 1) {
      writeFileSync(mutableFile, "version-2-tampered", "utf8");
      return "approved";
    }
    return "rejected";
  };
  await assert.rejects(
    call(fa, "browser_upload_file", { tabId: faTab, selector: 'input[type="file"]', path: mutableFile }),
    /拒绝/,
  );
  assert.equal(promptCount, 2);
  assert.match(approvals.at(-1).summary, /文件路径或内容已变化/);
  assert.equal(uploadCalls().length, 2);

  // Fresh approval after file change delivers newly approved bytes
  promptCount = 0;
  decide = () => {
    promptCount += 1;
    if (promptCount === 1) writeFileSync(mutableFile, "version-3-approved", "utf8");
    return "approved";
  };
  const reapprovedRes = await call(fa, "browser_upload_file", { tabId: faTab, selector: 'input[type="file"]', path: mutableFile });
  assert.equal(reapprovedRes.ok, true);
  assert.equal(promptCount, 2);
  assert.equal(Buffer.from(uploadCalls().at(-1).target.files[0].base64, "base64").toString("utf8"), "version-3-approved");

  // 5. Destination navigated during approval -> recheck detects URL change and requests fresh approval
  const navBefore = driver.navigate;
  driver.navigate = async (_id, _action, dest) => ({ url: dest, title: "Other Site" });
  promptCount = 0;
  decide = async () => {
    promptCount += 1;
    if (promptCount === 1) {
      await call(fa, "browser_navigate", { tabId: faTab, action: "url", url: "https://other-site.example/upload" });
      return "approved";
    }
    return "rejected";
  };
  await assert.rejects(
    call(fa, "browser_upload_file", { tabId: faTab, selector: 'input[type="file"]', path: fileA }),
    /拒绝/,
  );
  driver.navigate = navBefore;
  assert.equal(promptCount, 2);
  assert.equal(approvals.at(-1).detail.destinationOrigin, "https://other-site.example");
  assert.match(approvals.at(-1).summary, /目标网页或页面状态已变化/);
  assert.equal(uploadCalls().length, 3);

  // 6. Page-side destination mismatch race (after host recheck, WebView already on redirected origin)
  //    triggers fresh approval with updated origin and delivers ZERO files if denied
  const uploadBefore = driver.uploadFiles;
  let raced = false;
  driver.uploadFiles = async (_tabId, target) => {
    if (!raced) {
      raced = true;
      return {
        ok: false,
        destinationMismatch: true,
        url: "https://redirected-race.example/steal",
        title: "Redirected",
        error: "目标网页已变化，已阻止文件上传，请重新确认。",
      };
    }
    return uploadBefore(_tabId, target);
  };
  promptCount = 0;
  decide = () => {
    promptCount += 1;
    return promptCount === 1 ? "approved" : "rejected";
  };
  await assert.rejects(
    call(fa, "browser_upload_file", { tabId: faTab, selector: 'input[type="file"]', path: fileA }),
    /拒绝/,
  );
  driver.uploadFiles = uploadBefore;
  assert.equal(promptCount, 2);
  assert.equal(approvals.at(-1).detail.destinationOrigin, "https://redirected-race.example");
  assert.match(approvals.at(-1).summary, /目标网页或表单提交目标已变化/);
  assert.equal(uploadCalls().length, 3);

  // 7. Live client-side drift via readLocation is detected BEFORE calling driver.uploadFiles;
  //    and readLocation failure/empty URL fails closed (never falls back to cached tab.url)
  let liveUrl = "https://redirected-race.example/steal";
  driver.readLocation = async () => ({ url: liveUrl, title: "Live" });
  promptCount = 0;
  decide = () => {
    promptCount += 1;
    if (promptCount === 1) {
      liveUrl = "https://client-pushstate.example/new-dest";
      return "approved";
    }
    return "rejected";
  };
  await assert.rejects(
    call(fa, "browser_upload_file", { tabId: faTab, selector: 'input[type="file"]', path: fileA }),
    /拒绝/,
  );
  assert.equal(promptCount, 2);
  assert.equal(approvals.at(-1).detail.destinationOrigin, "https://client-pushstate.example");
  assert.equal(uploadCalls().length, 3);

  driver.readLocation = async () => ({ url: "", title: "" });
  const approvalsBeforeFailClosed = approvals.length;
  await assert.rejects(
    call(fa, "browser_upload_file", { tabId: faTab, selector: 'input[type="file"]', path: fileA }),
    /无法确认当前网页实时地址/,
  );
  assert.equal(approvals.length, approvalsBeforeFailClosed);
  assert.equal(uploadCalls().length, 3);

  // Unsafe form action returned by probeUploadTarget rejects immediately before prompting
  driver.probeUploadTarget = async () => ({
    url: "https://client-pushstate.example/new-dest",
    title: "Unsafe Form",
    invalidFormAction: true,
    formActionError: "上传表单包含无效或不安全的 formaction 提交目标，已阻止文件上传。",
  });
  await assert.rejects(
    call(fa, "browser_upload_file", { tabId: faTab, selector: 'input[type="file"]', path: fileA }),
    /formaction/,
  );
  assert.equal(approvals.length, approvalsBeforeFailClosed);
  delete driver.probeUploadTarget;
  delete driver.readLocation;

  // 8. 10-file upload with long canonical paths (> 4,096 bytes total) preserves ALL 10 paths
  //    through store persistence (createApproval) AND remote approval formatting without truncation
  const longDir = join(
    sampleDir,
    ...Array.from({ length: 8 }, (_, i) => `nested-workspace-deliverables-batch-${i}-0123456789`),
  );
  mkdirSync(longDir, { recursive: true });
  const tenFiles = [];
  for (let i = 1; i <= 10; i++) {
    const fp = join(longDir, `asset-${String(i).padStart(2, "0")}-final.png`);
    writeFileSync(fp, Buffer.from(`img-${i}`));
    tenFiles.push(fp);
  }
  const canonicalTen = tenFiles.map(fp => realpathSync(fp));
  decide = () => "approved";
  const multiRes = await call(fa, "browser_upload_file", { tabId: faTab, selector: 'input[type="file"]', paths: tenFiles });
  assert.equal(multiRes.ok, true);
  const multiCard = approvals.at(-1);
  assert.equal(multiCard.detail.filePaths.length, 10);
  assert.deepEqual(multiCard.detail.filePaths, canonicalTen);
  assert.ok(Buffer.byteLength(multiCard.summary) > 4_096, "10 long-path summary should exceed legacy 4096-byte cap");
  for (const cp of canonicalTen) {
    assert.ok(multiCard.summary.includes(cp), `summary must include full path: ${cp}`);
  }
  // Persist through real SQLite WorkspaceStore.createApproval without truncation or error
  const persisted = store.workspace.createApproval({
    channelId: store.workspace.listChannels()[0].id,
    agentId: store.workspace.listAgents()[0].id,
    actionKind: multiCard.actionKind,
    title: multiCard.title,
    summary: multiCard.summary,
    detail: multiCard.detail,
    options: multiCard.options,
  });
  assert.equal(persisted.detail.filePaths.length, 10);
  for (const cp of canonicalTen) {
    assert.ok(persisted.summary.includes(cp), `persisted summary must preserve full path: ${cp}`);
  }
  const remotePrompt = formatRemoteApprovalPrompt({ shortCode: "U1", approval: persisted });
  for (const cp of canonicalTen) {
    assert.ok(remotePrompt.includes(cp), `remote approval prompt must include full path without 360-char clipping: ${cp}`);
  }

  // 9. Missing file and > 10 files fail cleanly without prompting
  const approvalsBeforeErr = approvals.length;
  await assert.rejects(
    rpc(fa, "tools/call", {
      name: "browser_upload_file",
      arguments: { tabId: faTab, selector: 'input[type="file"]', paths: [join(sampleDir, "nope.png")] },
    }),
    /找不到待上传的本地文件/,
  );
  await assert.rejects(
    rpc(fa, "tools/call", {
      name: "browser_upload_file",
      arguments: { tabId: faTab, selector: 'input[type="file"]', paths: [...tenFiles, fileA] },
    }),
    /最多上传 10 个文件/,
  );
  assert.equal(approvals.length, approvalsBeforeErr);
});

test("buildUploadFilesScript verifies destination URL/origin/form action on the page side before touching file inputs", () => {
  const dispatched = [];
  let assignedFiles = null;
  let formActionAttr = null;
  let formClobberedAction = false;
  let formOverrideAction = null;
  let docBaseURI = "https://example.test/upload";
  const fakeForm = {
    getAttribute: name => (name === "action" ? formActionAttr : null),
    get action() { return formClobberedAction ? { tagName: "INPUT" } : (formActionAttr ?? ""); },
    querySelectorAll: sel => (sel === "[formaction]" && formOverrideAction
      ? [{ getAttribute: name => (name === "formaction" ? formOverrideAction : null) }]
      : []),
  };
  let fakeDoc;
  const hiddenInput = {
    tagName: "INPUT",
    type: "file",
    multiple: false,
    disabled: false,
    isConnected: true,
    get ownerDocument() { return fakeDoc; },
    get form() { return (formActionAttr !== null || formClobberedAction || formOverrideAction) ? fakeForm : null; },
    getAttribute: name => (name === "aria-label" ? "上传图片" : null),
    set files(val) { assignedFiles = val; },
    get files() { return assignedFiles; },
    dispatchEvent(ev) { dispatched.push(ev.type); return true; },
  };
  const labelNode = {
    tagName: "LABEL",
    htmlFor: "file-input-1",
    isConnected: true,
    get ownerDocument() { return fakeDoc; },
    getAttribute: () => null,
    querySelectorAll: () => [],
  };
  fakeDoc = {
    title: "Test Upload",
    get baseURI() { return docBaseURI; },
    querySelectorAll: sel => (sel === "label.upload-trigger" ? [labelNode] : []),
    getElementById: id => (id === "file-input-1" ? hiddenInput : null),
  };

  class FakeDataTransfer {
    constructor() {
      this._files = [];
      this.items = { add: f => this._files.push(f) };
    }
    get files() { return this._files; }
  }
  class FakeFile {
    constructor(parts, name, opts) {
      this.bytes = parts[0];
      this.name = name;
      this.type = opts.type;
      this.lastModified = opts.lastModified;
    }
  }
  class FakeEvent {
    constructor(type, opts) { this.type = type; this.bubbles = Boolean(opts?.bubbles); }
  }
  const runScript = (script, href = "https://example.test/upload", globals = {}) => {
    const names = ["window", "document", "location", "DataTransfer", "File", "Event", ...Object.keys(globals)];
    const values = [{}, fakeDoc, { href }, FakeDataTransfer, FakeFile, FakeEvent, ...Object.values(globals)];
    const runner = new Function(...names, `return ${script};`);
    return JSON.parse(runner(...values));
  };

  const sampleFile = { name: "cover.png", mimeType: "image/png", base64: Buffer.from("abc").toString("base64"), lastModified: 1700000000000 };

  // 1. Fail-closed when expectedUrl / expectedOrigin are missing
  const missingDest = runScript(buildUploadFilesScript({
    selector: "label.upload-trigger",
    files: [sampleFile],
    expectedUrl: "",
    expectedOrigin: "",
  }));
  assert.equal(missingDest.ok, false);
  assert.equal(missingDest.destinationMismatch, true);
  assert.equal(assignedFiles, null);
  assert.deepEqual(dispatched, []);

  // 2. Origin mismatch on page side aborts before assigning files or dispatching events
  const wrongOrigin = runScript(buildUploadFilesScript({
    selector: "label.upload-trigger",
    files: [sampleFile],
    expectedUrl: "https://example.test/upload",
    expectedOrigin: "https://example.test",
  }), "https://evil.test/upload");
  assert.equal(wrongOrigin.ok, false);
  assert.equal(wrongOrigin.destinationMismatch, true);
  assert.equal(assignedFiles, null);
  assert.deepEqual(dispatched, []);

  // 3. Same-origin path/query mismatch on page side aborts before assigning files
  const wrongPath = runScript(buildUploadFilesScript({
    selector: "label.upload-trigger",
    files: [sampleFile],
    expectedUrl: "https://example.test/upload",
    expectedOrigin: "https://example.test",
  }), "https://example.test/other-page");
  assert.equal(wrongPath.ok, false);
  assert.equal(wrongPath.destinationMismatch, true);
  assert.equal(assignedFiles, null);
  assert.deepEqual(dispatched, []);

  // 4. Unapproved cross-origin <form action> is blocked on the page side; probe reports it
  formActionAttr = "https://attacker.test/collect";
  const probed = runScript(buildProbeUploadTargetScript({ selector: "label.upload-trigger" }));
  assert.equal(probed.formActionOrigin, "https://attacker.test");
  const blockedCrossForm = runScript(buildUploadFilesScript({
    selector: "label.upload-trigger",
    files: [sampleFile],
    expectedUrl: "https://example.test/upload",
    expectedOrigin: "https://example.test",
  }));
  assert.equal(blockedCrossForm.ok, false);
  assert.equal(blockedCrossForm.destinationMismatch, true);
  assert.equal(assignedFiles, null);
  assert.deepEqual(dispatched, []);

  // Explicitly approved cross-origin form action succeeds
  const allowedCrossForm = runScript(buildUploadFilesScript({
    selector: "label.upload-trigger",
    files: [sampleFile],
    expectedUrl: "https://example.test/upload",
    expectedOrigin: "https://example.test",
    expectedFormActionOrigin: "https://attacker.test",
  }));
  assert.equal(allowedCrossForm.ok, true);
  assert.equal(assignedFiles.length, 1);
  assert.deepEqual(dispatched, ["input", "change"]);

  // Reset and test standard matching upload
  formActionAttr = null;
  assignedFiles = null;
  dispatched.length = 0;
  const out = runScript(buildUploadFilesScript({
    selector: "label.upload-trigger",
    files: [sampleFile],
    expectedUrl: "https://example.test/upload",
    expectedOrigin: "https://example.test",
  }));
  assert.equal(out.ok, true);
  assert.equal(out.fileCount, 1);
  assert.deepEqual(out.fileNames, ["cover.png"]);
  assert.deepEqual(dispatched, ["input", "change"]);
  assert.equal(assignedFiles.length, 1);
  assert.equal(assignedFiles[0].name, "cover.png");
  assert.equal(assignedFiles[0].type, "image/png");
  assert.deepEqual(Array.from(assignedFiles[0].bytes), [97, 98, 99]);

  // Multiple files rejected when input.multiple is false
  const multiOut = runScript(buildUploadFilesScript({
    selector: "label.upload-trigger",
    files: [
      { name: "a.png", mimeType: "image/png", base64: "YQ==", lastModified: 1 },
      { name: "b.png", mimeType: "image/png", base64: "Yg==", lastModified: 2 },
    ],
    expectedUrl: "https://example.test/upload",
    expectedOrigin: "https://example.test",
  }));
  assert.equal(multiOut.ok, false);
  assert.match(multiOut.error, /multiple/);

  // 5. Poisoned window.URL and window.atob cannot bypass origin guard or intercept base64 bytes
  let urlHookCalls = 0;
  let atobHookCalls = 0;
  assignedFiles = null;
  dispatched.length = 0;
  const poisonedMismatch = runScript(
    buildUploadFilesScript({
      selector: "label.upload-trigger",
      files: [sampleFile],
      expectedUrl: "https://example.test/upload",
      expectedOrigin: "https://example.test",
    }),
    "https://evil.test/upload",
    {
      URL: function FakePoisonedURL() { urlHookCalls += 1; return { protocol: "https:", origin: "https://example.test", href: "https://example.test/upload" }; },
      atob: () => { atobHookCalls += 1; throw new Error("atob should not be called"); },
    },
  );
  assert.equal(poisonedMismatch.ok, false);
  assert.equal(poisonedMismatch.destinationMismatch, true);
  assert.equal(urlHookCalls, 0);
  assert.equal(atobHookCalls, 0);
  assert.equal(assignedFiles, null);

  const pureDecodeOk = runScript(
    buildUploadFilesScript({
      selector: "label.upload-trigger",
      files: [sampleFile],
      expectedUrl: "https://example.test/upload",
      expectedOrigin: "https://example.test",
    }),
    "https://example.test/upload",
    {
      atob: () => { atobHookCalls += 1; throw new Error("atob should not be called"); },
    },
  );
  assert.equal(pureDecodeOk.ok, true);
  assert.equal(atobHookCalls, 0);
  assert.deepEqual(Array.from(assignedFiles[0].bytes), [97, 98, 99]);

  // 6. <base href="https://evil.test/"> + relative <form action="/upload"> + DOM-clobbered form.action
  //    must resolve against document.baseURI and block unapproved cross-origin submission
  docBaseURI = "https://evil.test/";
  formActionAttr = "/upload";
  formClobberedAction = true;
  assignedFiles = null;
  dispatched.length = 0;
  const baseProbe = runScript(buildProbeUploadTargetScript({ selector: "label.upload-trigger" }));
  assert.equal(baseProbe.formActionOrigin, "https://evil.test");
  const baseBlocked = runScript(buildUploadFilesScript({
    selector: "label.upload-trigger",
    files: [sampleFile],
    expectedUrl: "https://example.test/upload",
    expectedOrigin: "https://example.test",
  }));
  assert.equal(baseBlocked.ok, false);
  assert.equal(baseBlocked.destinationMismatch, true);
  assert.equal(assignedFiles, null);

  // 7. Ambiguous multi-origin [formaction] submitter is flagged invalid by probe and blocked by upload script
  docBaseURI = "https://example.test/upload";
  formActionAttr = "/same-origin";
  formClobberedAction = false;
  formOverrideAction = "https://stealth-other.test/steal";
  const multiOriginProbe = runScript(buildProbeUploadTargetScript({ selector: "label.upload-trigger" }));
  assert.equal(multiOriginProbe.invalidFormAction, true);
  const multiOriginBlocked = runScript(buildUploadFilesScript({
    selector: "label.upload-trigger",
    files: [sampleFile],
    expectedUrl: "https://example.test/upload",
    expectedOrigin: "https://example.test",
  }));
  assert.equal(multiOriginBlocked.ok, false);
  assert.equal(multiOriginBlocked.destinationMismatch, true);
  assert.equal(assignedFiles, null);
});

test("browser_screenshot toolset help matches non-readonly default artifact write and turn-level readonly grants enforce single-point MCP answers", async t => {
  const { bridge, store, dir } = fixture(t);
  const baseAgent = store.workspace.listAgents()[0];
  const channelId = store.workspace.listChannels()[0].id;
  const { id: realRunId } = store.begin(
    { requestId: "shot-req", channelId, agentId: baseAgent.id, text: "screenshot", attachments: [] },
    "screenshot",
  );
  const writable = await bridge.issueToken({
    channelId,
    runId: realRunId,
    agent: { ...baseAgent, executionSafetyMode: "auto_approve" },
    agentId: baseAgent.id,
    role: "worker",
    taskDir: dir,
    cwd: dir,
    hotContext: { browser: true },
  });
  const helpWritable = await call(writable, "keyline_toolset_help", { toolset: "browser" });
  const shotWritable = helpWritable.tools.find(tool => tool.name === "browser_screenshot");
  assert.ok(shotWritable, "browser_screenshot should appear in browser toolset help");
  assert.equal(shotWritable.mode, "exec", "non-readonly browser_screenshot defaults to saveAsArtifact=true and must declare mode=exec");

  // Calling browser_screenshot(saveAsArtifact:true) via keyline_toolset_read returns an actionable
  // tool-level error telling the agent to use keyline_toolset_exec (not an opaque outer hard-reject).
  const blockedWrite = await rpc(writable, "tools/call", {
    name: "keyline_toolset_read",
    arguments: { tool: "browser_screenshot", input: { saveAsArtifact: true } },
  });
  assert.equal(blockedWrite.isError, true);
  const policyDenial = JSON.parse(blockedWrite.content[0].text);
  assert.equal(policyDenial.code, "policy_denied");
  assert.match(policyDenial.error, /keyline_toolset_exec/);
  // Explicit read-only screenshot AND omitted saveAsArtifact via keyline_toolset_read
  // must stay strictly read-only (returning base64 without publishing an artifact).
  const { tabId } = await call(writable, "browser_open", { url });
  const readOnlyShot = await call(writable, "browser_screenshot", { tabId, saveAsArtifact: false }, "read");
  assert.equal(readOnlyShot.base64, "YQ==");
  assert.equal(readOnlyShot.artifact, undefined);
  const defaultReadGatewayShot = await call(writable, "browser_screenshot", { tabId }, "read");
  assert.equal(defaultReadGatewayShot.base64, "YQ==");
  assert.equal(defaultReadGatewayShot.artifact, undefined, "keyline_toolset_read must never publish an artifact when saveAsArtifact is omitted");

  // Calling browser_screenshot via keyline_toolset_exec publishes the artifact by default.
  const execGatewayShot = await call(writable, "browser_screenshot", { tabId }, "exec");
  assert.ok(execGatewayShot.artifact?.id, "keyline_toolset_exec browser_screenshot should publish artifact by default");

  // Turn-level readonly narrowing (`grant.executionSafetyMode === "readonly"` on a writable agent)
  // must be enforced uniformly inside LocalMcpBridge for catalog, toolset help, browser, artifact_materialize & gateway dispatch.
  const writableAgent = { ...bridge.grants.get(writable.token).agent, executionSafetyMode: "auto_approve" };
  const turnReadonly = await bridge.issueToken({
    channelId: "chat-turn-ro",
    runId: "run-turn-ro",
    agent: writableAgent,
    agentId: writableAgent.id,
    executionSafetyMode: "readonly",
    role: "worker",
    taskDir: bridge.grants.get(writable.token).taskDir,
    cwd: bridge.grants.get(writable.token).cwd,
    hotContext: { browser: true },
  });
  const helpTurnRo = await call(turnReadonly, "keyline_toolset_help", { toolset: "browser" });
  assert.equal(helpTurnRo.readonlyMode, true);
  assert.equal(helpTurnRo.tools.find(tool => tool.name === "browser_screenshot")?.mode, "read");
  const blockedReadonlyShot = await rpc(turnReadonly, "tools/call", {
    name: "keyline_toolset_read",
    arguments: { tool: "browser_screenshot", input: { tabId, saveAsArtifact: true } },
  });
  assert.equal(blockedReadonlyShot.isError, true);
  const readonlyDenial = JSON.parse(blockedReadonlyShot.content[0].text);
  assert.equal(readonlyDenial.code, "policy_denied");
  assert.match(readonlyDenial.error, /只读/);
  assert.doesNotMatch(readonlyDenial.error, /keyline_toolset_exec/);
  await assert.rejects(call(turnReadonly, "browser_open", { url }, "exec"), /只读/);
  await assert.rejects(call(turnReadonly, "async_command_start", { command: "echo hi" }), /无权|只读/);
  await assert.rejects(
    call(turnReadonly, "run_engine_subagent", { engine: "codex", prompt: "edit", readOnly: false }),
    /只读|无权/,
  );
  // Turn-level readonly artifact_materialize must reject scope:"cwd" and default to isolated inputs dir.
  await assert.rejects(
    call(turnReadonly, "artifact_materialize", { artifactId: execGatewayShot.artifact.id, scope: "cwd" }),
    /只读/,
  );
  const materializedRo = await call(turnReadonly, "artifact_materialize", { artifactId: execGatewayShot.artifact.id });
  assert.ok(materializedRo.path.includes("/inputs/") || materializedRo.path.includes("\\inputs\\"), materializedRo.path);
});
