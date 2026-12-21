import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { providerPacks } from "./connectors/provider-test-packs.mjs";
import { AgentEngine } from "./engine.ts";
import { runPiHarness } from "./pi-harness.ts";
import { AgentStore } from "./store.ts";

const cli = resolve(providerPacks, "../../test/fixtures/repository-automation-cli.mjs");
const integration = {
  skip: existsSync(cli) ? false : "Requires the official plugins checkout including its offline CLI fixture",
};
const repo = "acme/demo";
const issueUrl = "https://github.com/" + repo + "/issues/";
const content = (value) => "module.exports=" + value + "\n";

function completion(value, args, i) {
  const answer = args
    ? {
        tool_calls: [
          { index: 0, id: "call_" + i, type: "function", function: { name: value, arguments: JSON.stringify(args) } },
        ],
      }
    : { content: "KEYLINE_RESULT " + JSON.stringify(value) };
  const parts = [{ role: "assistant" }, answer, {}].map((delta, index) => ({
    id: "chatcmpl-" + i,
    created: 1,
    model: "deepseek-flash",
    object: "chat.completion.chunk",
    choices: [{ index: 0, delta, finish_reason: index === 2 ? (args ? "tool_calls" : "stop") : null }],
  }));
  return new Response(parts.map((e) => "data: " + JSON.stringify(e) + "\n\n").join("") + "data: [DONE]\n\n", {
    headers: { "content-type": "text/event-stream" },
  });
}

// Real work queue, Pi tool loop, loopback MCP, packed provider, local worktrees and
// Git transport. Only model answers, credential store and GitHub are simulated.
async function fixture(t, options = {}) {
  const { installRepositoryCliFixture } = await import(pathToFileURL(cli).href);
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "keyline-offline-delivery-")));
  const cwd = join(dir, "project"),
    origin = join(dir, "bare.git");
  mkdirSync(cwd);
  const git = (...args) =>
    execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const env = {
    PATH: process.env.PATH,
    GIT_ALLOW_PROTOCOL: "file",
    GIT_CONFIG_GLOBAL: join(dir, "gitconfig"),
    KEYLINE_DISABLE_CLI_BRIDGE: "1",
    KEYLINE_DISABLE_AUTO_SYNC: "1",
  };
  const old = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  let engine, store;
  t.after(async () => {
    await engine?.close();
    store?.close();
    for (const [key, value] of Object.entries(old)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  });
  git("init", "-b", "main");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.invalid");
  writeFileSync(join(cwd, "answer.cjs"), content(0));
  writeFileSync(join(cwd, "check.cjs"), "process.exit(require('./answer.cjs') > 0 ? 0 : 1)");
  git("add", "answer.cjs", "check.cjs");
  git("commit", "-m", "initial");
  git("clone", "--bare", cwd, origin);
  git("remote", "add", "origin", "https://github.com/" + repo + ".git");
  const gh = installRepositoryCliFixture(dir, { origin, repo });
  gh.update({ labels: ["urgent"] });
  process.env.PATH = gh.bin + delimiter + env.PATH;
  store = new AgentStore(join(dir, "agent"));
  const ws = store.workspace;
  const org = ws.upsertOrganization({ name: "Isolated", workspaceDir: join(dir, "work") });
  ws.setActiveOrganizationId(org.id);
  const project = ws.upsertProject({ orgId: org.id, name: "Demo", defaultCwd: cwd });
  const credentials = new Map();
  const host = async (method, args) => {
    if (method === "connector.secret_set") credentials.set(args.key, args.value);
    if (method === "connector.secret_get") return { value: credentials.get(args.key) };
    if (method === "connector.secret_delete") credentials.delete(args.key);
    return {};
  };
  const issues = [];
  const owner = { login: "alice", id: 101 };
  const addIssue = (number) => {
    const now = new Date().toISOString();
    issues.unshift({
      id: 1000 + number,
      number,
      state: "open",
      title: "Wrong answer",
      body: "The answer should be positive",
      user: owner,
      html_url: issueUrl + number,
      repository_url: "https://api.github.com/repos/" + repo,
      url: "https://api.github.com/repos/" + repo + "/issues/" + number,
      labels: [{ name: "urgent" }],
      created_at: now,
      updated_at: now,
    });
  };
  const fetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const u = new URL(url instanceof Request ? url.url : url);
    if (u.hostname === "127.0.0.1") return fetch(url, init);
    assert.equal(u.origin, "https://api.github.com");
    assert.equal(init?.method ?? "GET", "GET");
    if (u.pathname === "/user") return Response.json(owner);
    if (u.pathname === "/repos/" + repo + "/issues") return Response.json(issues);
    throw new Error("Unexpected request " + u.pathname);
  });
  engine = new AgentEngine(store, host, () => {});
  t.mock.method(engine.keylineAI, "accountChanged", () => false);
  engine.saveAiAvailability(true);
  t.mock.method(engine, "resolveExternalProviderChain", () => ({ chain: [ws.getProvider("rt:keyline")] }));
  const agent = ws.upsertAgent({
    orgId: org.id,
    name: "Developer",
    description: "test",
    executionSafetyMode: "workspace_write",
    runtimeProviderId: "rt:keyline",
  });
  const rpc = async (method, input) => engine.handle(method, input);
  await rpc("plugin_import", { archivePath: join(providerPacks, "keyline-provider-github.kplugin"), enable: true });
  const ep = await rpc("endpoint_upsert", {
    platform: "github",
    enabled: true,
    label: "Development",
    config: { githubAuthKind: "pat" },
    secrets: { githubToken: "test-only" },
  });
  assert.equal(ep.status, "connected");
  const input = {
    orgId: org.id,
    flow: {
      title: "Issue triage",
      projectId: project.id,
      enabled: true,
      source: {
        kind: "github_repo",
        endpointId: ep.id,
        repo,
        seedExisting: true,
        ignoreSelf: false,
        events: ["issues_opened"],
        pollIntervalSec: 180,
      },
      target: { kind: "create_matter", projectId: project.id, ownerAgentId: agent.id },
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
      testCommand: options.command ?? "node check.cjs",
    },
  };
  const flow = await rpc("signal_flow_delivery_save", input);
  const ref = { orgId: org.id, flowId: flow.id };
  const job = () => store.signalFlows.deliveryJobs(flow.id)[0];
  let revision = 0;
  const trace = [];
  t.mock.method(engine.keylineAI, "run", async (request, emit) => {
    const fixing = job()?.step === "fix";
    let turn = 0;
    trace.push(fixing ? "fix" : "classify");
    if (fixing) revision++;
    await runPiHarness(request, emit, {
      accountId: "local-fixture",
      fetch: async (url, init) => {
        const body = await new Request(url, init).json();
        if (!fixing) return completion({ action: "classify", labels: options.labels ?? ["bug"] });
        const tools = body.tools?.map((t) => t.function.name) ?? [];
        if (turn++ === 0) {
          if (!tools.includes("project_read_file")) trace.push("tools " + tools.join(","));
          return completion("project_read_file", { path: "answer.cjs" }, turn);
        }
        const result = body.messages.at(-1);
        trace.push(String(result.content).slice(0, 180));
        if (turn === 2)
          return completion(
            "project_write_file",
            {
              path: "answer.cjs",
              content: content(revision),
              expectedHash: createHash("sha256")
                .update(content(revision - 1))
                .digest("hex"),
            },
            turn,
          );
        return completion({ action: "ready", files: ["answer.cjs"] });
      },
    });
  });
  const poll = () => rpc("signal_flow_poll_now", ref);
  const retry = () => rpc("signal_flow_delivery_retry", { ...ref, id: job().id });
  const inspect = () => rpc("signal_flow_delivery_inspect", ref);
  async function until(status, previous) {
    const deadline = Date.now() + 60000;
    do {
      const j = job();
      if (j?.status === status && (!previous || j.headSha !== previous)) return j;
      if (j?.status === "blocked" || j?.status === "done") break;
      await wait(100);
    } while (Date.now() < deadline);
    const j = job(),
      task = store.background.findTask(j?.stepTaskId);
    assert.fail(
      JSON.stringify({
        status: j?.status,
        message: j?.message,
        step: j?.step,
        task: task?.status,
        error: task?.error,
        summary: task?.bossSummary,
        trace,
      }).slice(0, 1500),
    );
  }
  addIssue(41);
  const seed = await poll();
  assert.ok(seed.ok && seed.dispatched === 0 && seed.seeded, JSON.stringify(seed));
  addIssue(40);
  issues[0].created_at = "2020-01-01T00:00:00Z"; // Reopened after the baseline.
  addIssue(42);
  const first = await poll();
  assert.ok(first.ok && first.dispatched === 1, JSON.stringify(first));
  assert.equal((await poll()).dispatched, 0);
  return {
    gh,
    job,
    until,
    inspect,
    retry,
    rpc,
    store,
    flow,
    input,
    trace,
    remote: (...args) => git("--git-dir=" + origin, ...args),
    git,
  };
}

test(
  "new Issue → Pi classification → additive label → tested fix → reviewed revisions on one PR",
  integration,
  async (t) => {
    const { gh, until, retry, inspect, remote, git, trace, store, flow } = await fixture(t);
    const first = await until("review");
    assert.deepEqual(gh.read().labels, ["urgent", "bug"]);
    assert.equal(first.prUrl, "https://github.com/acme/demo/pull/81");
    assert.equal(remote("show", first.branch + ":answer.cjs"), content(1).trim());
    assert.equal(remote("rev-parse", first.branch), first.headSha);
    assert.equal((await inspect()).jobs[0].prUrl, first.prUrl);
    assert.equal(store.signalFlows.deliveryJobs(flow.id).length, 1);
    gh.update({
      reviews: [
        {
          id: 11,
          user: { login: "bob" },
          author_association: "OWNER",
          state: "CHANGES_REQUESTED",
          body: "Please revise this",
          commit_id: first.headSha,
          submitted_at: new Date().toISOString(),
        },
      ],
    });
    await retry();
    const second = await until("review", first.headSha);
    assert.equal(second.prNumber, first.prNumber);
    assert.equal(remote("show", first.branch + ":answer.cjs"), content(2).trim());
    gh.update({ checks: [{ name: "unit", bucket: "fail", state: "FAILURE" }] });
    await retry();
    const last = await until("review", second.headSha);
    assert.equal(last.revisions, 2);
    assert.equal(remote("show", first.branch + ":answer.cjs"), content(3).trim());
    assert.equal(remote("rev-parse", "main"), git("rev-parse", "HEAD"));
    assert.equal(remote("rev-parse", first.branch), last.headSha);
    assert.equal(gh.calls().filter((a) => a.slice(0, 3).join(" ") === "gh pr create").length, 1);
    assert.equal(gh.read().pr.state, "OPEN");
    await retry();
    const capped = await until("blocked");
    assert.match(capped.message, /修订上限/);
    assert.equal(trace.filter((t) => t === "fix").length, 3);
    t.diagnostic(
      "Offline #42 → urgent + bug → " +
        first.branch +
        " → PR #81 OPEN. Tested commits " +
        [first, second, last].map((j) => j.headSha.slice(0, 10)).join(" → ") +
        ". main unchanged.",
    );
  },
);

test("failing local test blocks push and PR creation", integration, async (t) => {
  const { gh, until, retry, job } = await fixture(t, { command: "node -e 'process.exit(1)'" });
  const j = await until("blocked");
  assert.match(j.message, /测试未通过/);
  assert.ok(j.candidateSha);
  execFileSync("git", ["commit", "--allow-empty", "-m", "unrelated"], { cwd: j.directory });
  await retry();
  for (let i = 0; i < 100 && job().updatedAt === j.updatedAt; i++) await wait(50);
  assert.match((await until("blocked")).message, /提交已变更/);
  assert.equal(
    gh.calls().some((a) => a.includes("push") || a.includes("create")),
    false,
  );
});

test("unapproved label cannot write, and disabling a rule revokes its grant", integration, async (t) => {
  const { gh, until, rpc, flow, input, job } = await fixture(t, { labels: ["unapproved"] });
  const j = await until("blocked");
  assert.match(j.message, /标签校验/);
  assert.ok(!gh.calls().some((a) => a[0] === "gh" || a.includes("push")));
  await assert.rejects(rpc("signal_flow_upsert", { flow, orgId: input.orgId }), /授权/);
  await rpc("signal_flow_delivery_save", { ...input, flow, policy: null });
  assert.equal(job().status, "done");
  await assert.rejects(rpc("signal_flow_delivery_retry", { orgId: input.orgId, flowId: flow.id, id: j.id }));
});

test("label-only classification never pushes and resuming requires fresh local consent", integration, async (t) => {
  const { gh, until, store, rpc, input, flow } = await fixture(t, { labels: ["question"] });
  const j = await until("done");
  assert.deepEqual(gh.read().labels, ["urgent", "question"]);
  assert.equal(gh.read().pr, undefined);
  assert.equal(existsSync(j.directory), false);
  const ref = { flowId: flow.id, orgId: input.orgId };
  await rpc("signal_flow_set_enabled", { ...ref, enabled: false });
  await assert.rejects(rpc("signal_flow_set_enabled", { ...ref, enabled: true }), /重新确认/);
  await rpc("signal_flow_delivery_save", { ...input, flow: { ...flow, enabled: true } });
  assert.notEqual(store.signalFlows.deliveryEntry("rule", flow.id).id, j.grantId);
});
