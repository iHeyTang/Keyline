import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { AgentEngine } from "./engine.ts";
import { PiTools } from "./pi-harness-tools.ts";
import { remoteWorkspaceArgs } from "./remote-workspace.ts";
import { AgentStore } from "./store.ts";
import { SYSTEM_ASSISTANT_SETTING_KEY } from "./system-assistant.ts";
import { createTemporaryDirectory } from "./test-temp-directory.mjs";
import { formatWorkbenchReference } from "./workbench-reference.ts";
import { WorkbenchReferences } from "./workbench-references.ts";

const create = "workbench_reference_create";
const read = "workbench_context_read";
const label = "Superun GA 日报";
const text = "仅快照可见的分渠道新增 123456789";
const ask = id => "昨天的新增为什么下降了？\n\n" + formatWorkbenchReference(id, label);

function fixture(t) {
  const { dir, onCleanup } = createTemporaryDirectory(t, "kl-workbench-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  const engine = new AgentEngine(store, async () => ({}), () => {});
  onCleanup(() => engine.close());
  const ws = store.workspace;
  const orgId = ws.upsertOrganization({ name: "测试空间" }).id;
  ws.setActiveOrganizationId(orgId);
  ws.setWorkspaceSettingJson(SYSTEM_ASSISTANT_SETTING_KEY, { autoGenerateTitle: false, autoCurateOverview: false });
  const provider = ws.upsertProvider({ id: "rt:workbench", name: "CLI", kind: "cli_process",
    preset: "codex", command: process.execPath, enabled: true, available: true });
  const agent = ws.upsertAgent({ name: "测试伙伴", orgId, runtimeProviderId: provider.id });
  const channelId = ws.createChannel({ title: "伙伴", kind: "direct", orgId, primaryAgentId: agent.id }).id;
  const input = { orgId, scopeId: "channel:" + channelId, kind: "tool", label, text };
  return { store, engine, agent, orgId, channelId, input };
}

test("workbench snapshots have finite size and lifetime, isolated from other workspaces, channels and turns", t => {
  const { store, input, channelId, agent } = fixture(t);
  let now = 10_000;
  const refs = new WorkbenchReferences(() => now);
  const { id } = refs.create(store, { ...input, text: text.repeat(500) });
  const grant = { agent, channelId, workbenchReferenceIds: new Set([id]) };
  assert.equal(refs.read(grant, id).text.length, 6000);
  assert.equal(refs.read(grant, id).capturedAt, now);
  for (const patch of [
    { agent: { ...agent, orgId: "other" } }, { channelId: "other" }, { taskId: "other" },
    { workbenchReferenceIds: new Set() }, { externalLink: {} }, { externalTrustScope: "trusted_external" },
  ]) assert.throws(() => refs.read({ ...grant, ...patch }, id), /已失效/);
  for (const patch of [{ orgId: "other" }, { scopeId: "project:other" }, { text: " " }]) {
    assert.throws(() => refs.create(store, { ...input, ...patch }));
  }
  assert.deepEqual(remoteWorkspaceArgs(create, { ...input, url: "private", targetDeviceId: "other" }), input);
  assert.throws(() => remoteWorkspaceArgs(read, { id }), /无法远程/);
  now += 6 * 60 * 60 * 1000;
  assert.throws(() => refs.read(grant, id), /已失效/);
  const oldest = refs.create(store, input);
  for (let i = 0; i < 256; ++i) refs.create(store, input);
  assert.throws(() => refs.read({ ...grant, workbenchReferenceIds: new Set([oldest.id]) }, oldest.id), /已失效/);
});

test("UI handles survive task creation, queued instructions and private chat without embedding the snapshot", async t => {
  const { engine, store, agent, orgId, channelId, input } = fixture(t);
  const records = [];
  engine.browser.visibleContext = () => assert.fail("execution must not reattach the browser after removal or queueing");
  let target;
  engine.adapterFor = () => ({
    async run(launch, emit) {
      try {
        if (!launch.quickMode) {
          const grant = engine.mcp.grants.get(launch.mcpEndpoint.token);
          const tools = await engine.mcp.handleRpc(grant, "tools/list", {});
          const record = { launch, descriptor: tools.tools.find(tool => tool.name === read) };
          records.push(record);
          if (target) {
            const call = id => engine.mcp.handleRpc(grant, "tools/call", { name: read, arguments: { id } });
            record.data = JSON.parse((await call(target)).content[0].text);
            await assert.rejects(call("wref_other"), /已失效/);
            if (launch.privateChatTaskRouting) {
              const pi = new PiTools(launch, new AbortController().signal, {});
              await pi.load();
              const native = pi.current().find(tool => tool.name === read);
              assert.equal(await pi.before(read, { id: target }), undefined);
              record.pi = (await native.execute("read", { id: target })).content[0].text;
            }
          }
        }
      } catch (error) {
        records.push({ error });
      }
      emit({ type: "completed", finalText: "已核对。" });
    },
  });
  const submit = async (method, args, ref) => {
    target = ref;
    const result = await engine.handleDesktopRpc(method, args);
    const deadline = Date.now() + 10000;
    while (engine.foregroundRuns.size || engine.backgroundRuns.size || engine.orchestrator.selectRunnableTasks().length) {
      if (Date.now() >= deadline) assert.fail("Run did not settle");
      await delay(15);
    }
    const record = records.pop();
    if (record?.error) throw record.error;
    assert.ok(record?.launch, result.task && store.background.task(result.task.id).error);
    assert.equal(records.length, 0);
    assert.equal(record.launch.attachments.length, 0);
    assert.ok(!record.launch.prompt.includes(text));
    if (ref) {
      assert.equal(record.descriptor.annotations.readOnlyHint, true);
      assert.equal(record.data.text, text);
      if (method === "send") assert.ok(record.pi.includes(text));
    } else assert.equal(record.descriptor, undefined);
    return result;
  };
  const ref = (scopeId) => engine.handleDesktopRpc(create, { ...input, scopeId }).id;
  const first = ref("new");
  const { task } = await submit("matter_create", { orgId, channelId, ownerAgentId: agent.id,
    text: ask(first), title: "核对增长" }, first);
  const next = ref("task:" + task.id);
  await submit("matter_instruct", { taskId: task.id, instruction: ask(next), deliveryMode: "queue" }, next);
  await submit("matter_instruct", { taskId: task.id, instruction: "不用看日报，继续。", deliveryMode: "queue" });
  const direct = ref("channel:" + channelId);
  await submit("send", { text: ask(direct), requestId: "private-message", channelId }, direct);
  assert.ok(!JSON.stringify(store.getMatterXray(task.id)).includes(text));
  assert.ok(!JSON.stringify(store.snapshot(undefined, channelId)).includes(text));
  const grant = { agent, channelId, taskId: task.id, workbenchReferenceIds: new Set([first, direct, next]) };
  engine.workbenchReferences.bindNewTask(ask(first), { id: "another", orgId });
  assert.throws(() => engine.workbenchReferences.read({ ...grant, taskId: "another" }, first), /已失效/);
  assert.throws(() => engine.workbenchReferences.read(grant, direct), /已失效/);
  assert.throws(() => engine.workbenchReferences.read({ ...grant, taskId: undefined }, next), /已失效/);
});
