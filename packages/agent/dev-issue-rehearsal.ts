// Loaded only by the macOS development runner. All inputs are fixed synthetic
// data. The owner starts one exercise, then reads status. There is no API to
// submit tool calls, model responses, external URLs or executable paths.
import { execFileSync } from "node:child_process";
import { randomUUID, createHash } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createLocalGitHub } from "./dev-local-github.ts";
import { AgentEngine } from "./engine.ts";
import type { KeylineCloudService } from "./keyline-cloud.ts";
import type { McpRunGrant } from "./mcp/types.ts";
import type { Run, SignalFlowRule } from "./protocol.ts";
import { KEYLINE_RUNTIME_ID } from "./runtime-catalog.ts";
import { AgentStore } from "./store.ts";
import type { DeliveryRecord } from "./delivery-lifecycle.ts";

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message);
}
const hash = (code: string) => createHash("sha256").update(code).digest("hex");
const sandbox = "(version 1) (allow default) (deny network*) (deny file-write*) (deny process-fork)";
const checks = [
  "const f=require('./cart.cjs');",
  "const items=[[],[{unitCents:399,quantity:3},{unitCents:250,quantity:1}],",
  "[{unitCents:250}],[{unitCents:500,quantity:0}],",
  "[{unitCents:399,quantity:-2},{unitCents:200,quantity:3}],",
  "[{unitCents:600,cancelled:true},{unitCents:220,quantity:2}]];",
  "console.log(JSON.stringify(items.map(x=>f(x))));",
].join("");
const expected = [0, 1447, 250, 0, 600, 440];
const args = ["-p", sandbox, process.execPath, "--permission", "--allow-fs-read=cart.cjs"];
const quote = (arg: string) => "'" + arg.replaceAll("'", "'\\''") + "'";
export const localTestCommand = ["/usr/bin/sandbox-exec", ...args, "--allow-fs-read=check.cjs", "check.cjs"]
  .map(quote)
  .join(" ");
export function checkCart(cwd: string): number[] {
  const output = execFileSync("/usr/bin/sandbox-exec", [...args, "-e", checks], {
    cwd,
    env: { PATH: "/usr/bin:/bin", HOME: cwd },
    timeout: 5000,
    encoding: "utf8",
    maxBuffer: 8192,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const result = JSON.parse(output);
  check(
    Array.isArray(result) && result.length === expected.length && result.every(Number.isFinite),
    "测试未返回可核对的数值。",
  );
  return result;
}

export function allowedInRehearsal(grant: McpRunGrant, name: string, input?: Record<string, unknown>) {
  if (grant.piHostMode === "local" && !grant.taskId) {
    if (name === "external_mcp_list") return !input || input.server === undefined || input.server === "local-review";
    if (name === "external_mcp_call") {
      return (
        !input ||
        (input.server === "local-review" &&
          input.tool === "pull_status" &&
          !!input.input &&
          typeof input.input === "object" &&
          !Array.isArray(input.input) &&
          !Object.keys(input.input).length)
      );
    }
    return name === "shell" && (!input || (input.command === "git --version" && !input.cwd));
  }
  if (!grant.piProjectEdit || !grant.taskId) return false;
  if (name === "project_read_file") return !input || input.path === "cart.cjs" || input.path === "check.cjs";
  if (name === "project_list_files") return !input || !input.path || input.path === ".";
  return (
    name === "project_write_file" &&
    (!input || (input.path === "cart.cjs" && typeof input.content === "string" && input.content.length <= 4096))
  );
}

type Job = DeliveryRecord & {
  step: string;
  directory: string;
  branch: string;
  number: number;
  prNumber?: number;
  headSha?: string;
  revisions: number;
};
function evidence(run: Run) {
  return {
    id: run.id,
    provider: run.runtimeProviderId,
    model: run.runtimeModel ?? run.usage?.model,
    status: run.status,
    usage: run.usage,
    error: run.error?.slice(0, 200),
    tools: run.tools.map(({ name, status, error }) => ({ name, status, error: error?.slice(0, 120) })),
  };
}

async function until<T>(get: () => T | undefined, label: string, deadline: number) {
  while (Date.now() < deadline) {
    const value = get();
    if (value !== undefined) return value;
    await delay(250);
  }
  throw new Error("等待超时，当前环节为" + label);
}

export async function runNativeIssue(
  cloud: KeylineCloudService,
  pluginDir: string,
  update: (progress: object) => void,
) {
  const owner = cloud.getAiAccountId();
  check(owner && process.platform === "darwin", "需要已登录的 macOS 开发版。");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "keyline-native-issue-")));
  let store: AgentStore | undefined;
  let engine: AgentEngine | undefined;
  const runs: ReturnType<typeof evidence>[] = [];
  const deadline = Date.now() + 5 * 60_000;
  const report = (step: string, extra: object = {}) => update({ step, runs, ...extra });
  try {
    report("local_repository");
    const local = createLocalGitHub(root);
    const before = checkCart(local.cwd);
    check(before[1] === 649, "未重现原始计价问题。");
    const initial = readFileSync(join(local.cwd, "cart.cjs"), "utf8");
    const db = (store = new AgentStore(join(root, "profile")));
    const ws = db.workspace;
    const org = ws.upsertOrganization({ name: "GitHub 本地演练" });
    ws.setActiveOrganizationId(org.id);
    const project = ws.upsertProject({ orgId: org.id, name: "购物车示例", defaultCwd: local.cwd });
    const secrets = new Map<string, unknown>();
    const native = (engine = new AgentEngine(
      db,
      async (method, params) => {
        const { key, value } = params as { key: string; value?: unknown };
        if (method === "connector.secret_get") return { value: secrets.get(key) };
        if (method === "connector.secret_set") secrets.set(key, value);
        if (method === "connector.secret_delete") secrets.delete(key);
        return {};
      },
      () => {},
      undefined,
      {
        enableRuntimeBroker: false,
        isolatedWorkspace: {
          aiCloud: cloud,
          connectorFetch: local.fetchImpl,
          providerSearchPath: local.searchPath,
          allowsNativeTool: allowedInRehearsal,
        },
      },
    ));
    // Normal workspace operations. No model or tool traffic enters this driver.
    const rpc = async <T>(name: string, input: Record<string, unknown>): Promise<T> => {
      check(owner === cloud.getAiAccountId(), "账号已切换，停止演练。");
      return (await native.handle(name, input)) as T;
    };
    report("load_installed_plugin");
    const plugin = await rpc<{ enabled: boolean; slug: string; manifest: { version: string } }>("plugin_import", {
      directoryPath: pluginDir,
      enable: true,
    });
    check(plugin.enabled && (plugin.slug === "keyline-github" || plugin.slug === "keyline-provider-github"), "未能加载 GitHub 插件。");
    const auth = await rpc<Array<{ status: string; detail?: string }>>("runtime_auth_status", {
      providerId: KEYLINE_RUNTIME_ID,
      force: true,
    });
    check(auth[0]?.status === "authenticated", auth[0]?.detail ?? "内置引擎未就绪。");
    const service = await rpc<{ id: string }>("mcp_server_upsert", local.mcp);
    check(service.id === local.mcp.id, "无法绑定本地只读 MCP。");
    const agent = ws.upsertAgent({
      orgId: org.id,
      name: "开发伙伴",
      description: "维护购物车计价逻辑，遵循每轮任务的授权范围。",
      runtimeProviderId: KEYLINE_RUNTIME_ID,
      executionSafetyMode: "workspace_write",
      defaultCwd: local.cwd,
      mcpPolicy: {
        team: false,
        artifacts: false,
        extensions: false,
        memoryRead: false,
        memoryWrite: false,
        partnerAdmin: false,
        serverIds: [service.id],
        servers: [],
      },
    });
    const channel = ws.ensureAgentDirectChannel(agent);
    const verifyRun = (run: Run | undefined, required: string[]) => {
      check(run, "未找到原生运行记录。");
      runs.push(evidence(run));
      check(
        run.status === "completed" && run.runtimeProviderId === KEYLINE_RUNTIME_ID && run.usage?.outputTokens,
        run.error || "未收到内置引擎用量和完成回执。",
      );
      for (const name of required)
        check(
          run.tools.some((t) => t.name === name && t.status === "completed"),
          "未确认原生工具调用 " + name,
        );
    };

    const chat = async (text: string) => {
      const { runId } = await rpc<{ runId: string }>("send", {
        requestId: randomUUID(),
        channelId: channel.id,
        agentId: agent.id,
        runtimeProviderId: KEYLINE_RUNTIME_ID,
        text,
        executionSafetyMode: "workspace_write",
        connection: { provider: "compatible", model: "", apiKey: null },
      });
      return until(
        () => {
          const snapshot = db.snapshot(undefined, channel.id);
          const run = snapshot.runs.find((r) => r.id === runId);
          if (!run || run.status === "running") return;
          return {
            run,
            answer: snapshot.messages.find((m) => m.runId === runId && m.role === "assistant")?.text ?? "",
          };
        },
        "伙伴私聊",
        deadline,
      );
    };
    report("direct_message");
    const direct = await chat("请实际调用 shell 执行 git --version，原样返回命令输出。不要猜测版本号。");
    verifyRun(direct.run, ["shell"]);
    const job = native.asyncCommands
      .listJobs({ channelId: channel.id })
      .find((j) => j.runId === direct.run.id && j.command === "git --version" && j.exitCode === 0);
    const version = job?.tailOutput.trim();
    check(version?.startsWith("git version ") && direct.answer.includes(version), "私聊回复与 Shell 实际输出不符。");
    report("connect_local_github", { version });
    const endpoint = await rpc<{ id: string; status: string }>("endpoint_upsert", {
      platform: "github",
      label: "本地演练",
      enabled: true,
      config: local.endpointConfig,
      secrets: { githubToken: "test-only" },
    });
    check(endpoint.status === "connected", "无法连接本地 GitHub 样例。");
    const flow = await rpc<SignalFlowRule>("signal_flow_delivery_save", {
      orgId: org.id,
      flow: {
        title: "新 Issue 分类和修复",
        projectId: project.id,
        enabled: true,
        source: {
          kind: "github_repo",
          endpointId: endpoint.id,
          repo: "acme/demo",
          seedExisting: true,
          ignoreSelf: false,
          events: ["issues_opened"],
          pollIntervalSec: 180,
        },
        target: {
          kind: "create_matter",
          projectId: project.id,
          ownerAgentId: agent.id,
          promptTemplate: "只修复 cart.cjs。使用工作区文件工具，保持原有导出接口。本机自动执行测试，无需自己运行命令。",
        },
        governor: { batchWindowSec: 0, dedupMode: "once_per_entity" },
        effectPolicy: { defaultWriteMode: "stage_for_review" },
      },
      policy: {
        allowedLabels: ["bug", "question"],
        repairLabels: ["bug"],
        autoPr: true,
        followUp: true,
        maxRevisions: 2,
        baseBranch: "main",
        testCommand: localTestCommand,
      },
    });
    const jobs = () => db.signalFlows.deliveryJobs<Job>(flow.id);
    report("baseline", { version });
    await until(
      () => {
        const f = db.signalFlows.getFlow(flow.id);
        check(!f?.lastError, f?.lastError ?? "基线检查失败。");
        return f?.seeded ? true : undefined;
      },
      "初次轮询",
      deadline,
    );
    check(!jobs().length, "不应处理已有 Issue。");
    local.addIssue();
    // Only change due dates inside the private database. The normal timers
    // dispatch both the Issue and the subsequent review.
    db.signalFlows.recordPollState(flow.id, { polledAt: Date.now() - 86400000 });
    const review = (previous?: string) =>
      until(
        () => {
          check(owner === cloud.getAiAccountId(), "账号已切换。");
          const f = db.signalFlows.getFlow(flow.id);
          check(!f?.lastError, f?.lastError ?? "轮询失败。");
          const j = jobs()[0];
          if (!j) return;
          const active = db.backgroundDetail(j.stepTaskId, false);
          report(j.step, {
            status: j.status,
            revision: j.revisions,
            active: active.run && evidence(active.run),
            message: j.message?.slice(0, 180),
          });
          check(j.status !== "blocked" && j.status !== "done", j.message);
          if (j.status !== "review" || !j.headSha || j.headSha === previous) return;
          check(jobs().length === 1 && j.number === 42 && j.prNumber === 81, "未回读到唯一的目标 PR。");
          const task = db.backgroundDetail(j.taskId, false);
          check(task.task.disposition === "needs_action", "交付未返回待审核。");
          if (!previous) verifyRun(task.run, []);
          verifyRun(active.run, ["project_read_file", "project_write_file"]);
          const code = local.verifyHead(j.branch, j.headSha);
          const values = checkCart(j.directory);
          check(
            values.every((v, i) => (!previous && i >= 4) || v === expected[i]),
            "本地复测未通过。",
          );
          return { id: j.id, head: j.headSha, branch: j.branch, code, sha256: hash(code), values };
        },
        previous ? "审核修订" : "首次修复",
        deadline,
      );
    const first = await review();
    local.requestChanges(first.head);
    const pending = jobs()[0];
    db.signalFlows.saveDeliveryEntry("job", first.id, { ...pending, nextCheck: Date.now() - 1 });
    report("review_requested", { head: first.head });
    const revision = await review(first.head);
    const { labels, pr, pushes, created } = local.read();
    check(
      pr?.state === "OPEN" &&
        pushes === 2 &&
        created === 1 &&
        labels.includes("urgent") &&
        labels.includes("bug") &&
        first.branch === revision.branch &&
        first.id === revision.id &&
        jobs()[0].revisions === 1,
      "PR 或标签回执不符。",
    );
    report("read_pr_via_mcp", { version });
    const status = await chat(
      "用已绑定的外部 MCP 服务 local-review 查询本地 PR 最新状态。先用 external_mcp_list 发现工具，再用 external_mcp_call 查询。只返回 PR 编号、状态和最新 head 前 12 位。",
    );
    verifyRun(status.run, ["external_mcp_list", "external_mcp_call"]);
    const mcpHead = revision.head.slice(0, 12);
    check(
      status.answer.includes(mcpHead) &&
        status.answer.includes(String(pr.number)) &&
        status.answer.toUpperCase().includes(pr.state),
      "私聊查询结果与本地 PR 不一致。",
    );
    const last = jobs()[0];
    check(
      last.status === "review" &&
        last.headSha === revision.head &&
        db.backgroundDetail(last.taskId, false).task.disposition === "needs_action",
      "回读后任务状态已变化。",
    );
    return {
      plugin: plugin.manifest.version,
      shell: { command: job?.command, exitCode: job?.exitCode, matched: true },
      mcp: {
        transport: local.mcp.transport,
        service: service.id,
        tool: "pull_status",
        head: mcpHead,
        number: pr.number,
        state: pr.state,
        matched: true,
      },
      version,
      runs,
      channel: channel.id,
      flow: flow.id,
      issue: 42,
      labels,
      pr,
      pushes,
      created,
      task: "needs_action",
      initial,
      before,
      first,
      revision,
      expected,
      bundle: local.bundle(first.branch),
    };
  } finally {
    engine?.close();
    store?.close();
    rmSync(root, { recursive: true, force: true });
  }
}
