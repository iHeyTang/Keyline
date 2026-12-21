import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { providerPacks } from "./connectors/provider-test-packs.mjs";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";

const slug = "keyline-provider-github";
const repo = "acme/mobile";
const api = "https://api.github.com";
const repoPath = "/repos/" + repo;
const issuePath = repoPath + "/issues/42";
const issueUrl = "https://github.com/" + repo + "/issues/42";
const target = { repo, number: "42" };

// Exercise the installed archive through the desktop and partner MCP entry points.
// Only the network boundary and native keychain / tab creation are simulated.
async function fixture(t, { mismatchedReadback = false, issueReads = [] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "keyline-github-capability-"));
  const store = new AgentStore(dir);
  const workspace = store.workspace;
  const org = workspace.upsertOrganization({ name: "GitHub integration" });
  workspace.setActiveOrganizationId(org.id);
  const agent = workspace.upsertAgent({ orgId: org.id, name: "Developer", description: "GitHub tests" });
  const scope = { agentId: agent.id, channelId: workspace.ensureAgentDirectChannel(agent).id };
  const credentials = new Map();
  const host = async (method, args) => {
    if (method === "connector.secret_set") credentials.set(args.key, args.value);
    if (method === "connector.secret_get") return { value: credentials.get(args.key) };
    if (method === "connector.secret_delete") credentials.delete(args.key);
    return {};
  };
  const owner = { login: "alice", id: 101 };
  const issue = {
    id: 1001, number: 42, node_id: "I_1001", state: "open", title: "Regression",
    body: "Check the new build", user: owner, url: api + issuePath, html_url: issueUrl,
    repository_url: api + repoPath, comments: 0, labels: [], updated_at: "2026-12-01T10:00:00Z",
  };
  const pull = {
    id: 2001, number: 52, title: "Adjust layout", state: "open", html_url: "https://github.com/" + repo + "/pull/52",
    user: owner, head: { ref: "fix/layout" }, base: { ref: "main", repo: { full_name: repo } },
    updated_at: issue.updated_at, changed_files: 1,
  };
  const calls = [];
  let comment;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const { origin, pathname } = new URL(url);
    assert.equal(origin, api);
    const auth = new Headers(init.headers).get("authorization");
    const user = auth === "Bearer example-one" ? owner
      : auth === "Bearer example-two" ? { login: "bob", id: 202 } : undefined;
    assert.ok(user, "Missing fixture account");
    const method = init.method ?? "GET";
    calls.push({ method, pathname, actor: user.login });
    if (method === "GET") {
      if (pathname === "/user") return Response.json(user);
      if (pathname === repoPath) return Response.json({ id: 501, full_name: repo, html_url: "https://github.com/" + repo });
      if (pathname === issuePath) return Response.json({ ...issue, ...issueReads.shift() });
      if (pathname === repoPath + "/pulls/52") return Response.json(pull);
      if (pathname === repoPath + "/pulls/52/files") return Response.json([{ filename: "app.css", status: "modified" }]);
      if (pathname === repoPath + "/issues/43") return Response.json({
        ...issue, id: 1002, node_id: "I_1002", number: 43, url: api + pathname,
        html_url: "https://github.com/" + repo + "/issues/43", title: "Another bug",
      });
      if (comment && pathname === repoPath + "/issues/comments/211") {
        return Response.json(mismatchedReadback ? { ...comment, issue_url: api + repoPath + "/issues/43" } : comment);
      }
    }
    if (method === "POST" && pathname === issuePath + "/comments") {
      comment = {
        id: 211, node_id: "IC_211", issue_url: api + issuePath, body: JSON.parse(init.body).body,
        html_url: issueUrl + "#issuecomment-211", user,
      };
      return Response.json(comment, { status: 201 });
    }
    throw new Error("Unexpected GitHub request " + method + " " + pathname);
  });

  const engine = new AgentEngine(store, host, () => {});
  t.after(async () => {
    await engine.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const rpc = (method, input = {}) => engine.handle(method, input);
  const context = {
    ...scope, agent, runId: "github-run", cwd: dir, taskDir: dir, role: "partner",
    externalTrustScope: "owner", hotContext: { github: true },
  };
  const list = (options = {}) => rpc("plugin_capability_list", { ...scope, ...options });
  const connect = (token, endpointId) => rpc("endpoint_upsert", {
    platform: "github", endpointId, enabled: true, label: "Development", config: { githubAuthKind: "pat" },
    secrets: { githubToken: token },
  });
  assert.equal((await list()).plugins.some(p => p.slug === slug), false);
  await rpc("plugin_import", { archivePath: join(providerPacks, slug + ".kplugin"), enable: true });
  const endpoint = await connect("example-one");
  assert.equal(endpoint.status, "connected");
  const grant = (actionId, enabled = true) => rpc("plugin_capability_grant", {
    slug, agentId: agent.id, endpointId: endpoint.id, actionId, resourceId: repo, enabled,
  });
  const tools = () => engine.capabilities.listTools(scope).filter(tool => tool.pluginSlug === slug);
  const invoke = async (actionId, input) => {
    const item = tools().find(t => t.target.actionId === actionId);
    assert.ok(item, "Missing authorized tool " + actionId);
    const result = await engine.mcp.handleRpc(context, "tools/call", { name: item.tool.name, arguments: input });
    return JSON.parse(result.content[0].text);
  };
  const decide = (id, approve = true) => rpc("plugin_capability_decide", { id, approve });
  return { engine, workspace, rpc, list, connect, grant, tools, invoke, decide, scope, context, endpoint, calls, issue, pull };
}

test("GitHub exposes connected identities, browser origin and scoped skills only while enabled", async t => {
  const { engine, rpc, list, scope, context, grant, tools, endpoint, invoke, decide, calls } = await fixture(t);
  const plugin = (await list({ includeIcons: true })).plugins.find(p => p.slug === slug);
  assert.ok(plugin?.iconDataUrl);
  assert.ok(plugin.identities.some(i => i.connected && i.endpointId === endpoint.id && i.account === "github"));
  for (const resource of ["repo", "issue", "pr"]) assert.ok(plugin.resources.some(r => r.id === resource));
  for (const id of ["repo.list", "issue.list", "issue.search", "issue.read", "pr.read", "issue.create", "issue.comment"]) {
    const action = plugin.actions.find(a => a.id === id);
    assert.ok(action?.expose.includes("agent"), id);
    assert.equal(action.risk === "read", !["issue.create", "issue.comment"].includes(id));
  }
  const sites = await list({ sitesOnly: true });
  assert.ok(sites.some(s => new URL(s.homeUrl).origin === "https://github.com"));
  const skills = () => engine.capabilities.listSkills(scope).filter(s => s.slug === slug);
  assert.deepEqual(plugin.skillChoices.map(s => s.id).sort(), ["github-issues", "github-review"]);
  assert.deepEqual(skills(), []);
  await grant("issue.read");
  assert.deepEqual(skills().map(s => s.id), ["github-review"]);
  const skill = skills()[0];
  assert.ok(skill?.qualifiedId);
  const read = await engine.mcp.executeHandlerTool(context, "skill_read", { id: skill.qualifiedId });
  assert.match(read.content, /GitHub/);
  await rpc("plugin_capability_skill", { agentId: scope.agentId, slug, skillId: skill.id, enabled: false });
  assert.ok(!skills().some(s => s.id === skill.id));
  assert.equal(tools().length, 1);
  await grant("issue.comment");
  const pending = await invoke("issue.comment", { ...target, body: "Old approval" });
  await rpc("plugin_toggle", { slug, enabled: false });
  assert.deepEqual(tools(), []);
  assert.equal((await list()).plugins.some(p => p.slug === slug), false);
  assert.deepEqual(await list({ sitesOnly: true }), []);
  await rpc("plugin_toggle", { slug, enabled: true });
  // The provider restarts existing connections asynchronously, including /user.
  await setImmediate();
  const restored = (await list()).plugins.find(p => p.slug === slug);
  assert.ok(restored.identities.some(i => i.connected && i.endpointId === endpoint.id));
  assert.deepEqual(tools(), []);
  await grant("issue.comment");
  await assert.rejects(decide(pending.id), /变更|获准|找不到/);
  assert.equal(calls.some(c => c.method === "POST"), false);
});

test("GitHub repository grants retire broad MCP calls even after revoke and open only a scoped receipt", async t => {
  const { engine, rpc, scope, context, calls, grant, tools, invoke } = await fixture(t);
  const legacy = () => [...engine.mcp.catalogForGrant(context).authorizedTools.keys()].filter(n => n.startsWith("github_"));
  assert.ok(legacy().includes("github_issue_read"));
  await grant("issue.read");
  assert.deepEqual(legacy(), []);
  assert.deepEqual(tools().map(t => t.target.actionId), ["issue.read"]);
  const initial = calls.length;
  await assert.rejects(invoke("issue.read", { ...target, repo: "acme/other" }), /获准/);
  await assert.rejects(engine.mcp.executeHandlerTool(context, "github_issue_comment", {}), /授权/);
  await assert.rejects(engine.mcp.executeHandlerTool(context, "action_stage", { actionType: "github_issue_comment" }), /授权/);
  assert.equal(calls.length, initial);

  const read = await invoke("issue.read", target);
  assert.equal(read.status, "success", read.error ?? "Issue was not read");
  assert.equal(read.result.url, issueUrl);
  assert.doesNotMatch(JSON.stringify(read), /example-one/);
  const open = () => rpc("plugin_capability_open", { ...scope, id: read.id });
  t.mock.method(engine.browser, "open", async options => options);
  const tab = await open();
  assert.equal(tab.url, issueUrl);
  assert.equal(tab.context.actor, "human");
  assert.match(tab.profileId, /^kl-site-/);
  await grant("issue.read", false);
  assert.deepEqual(tools(), []);
  assert.deepEqual(legacy(), []);
  await assert.rejects(open());
  await assert.rejects(engine.mcp.handleRpc(context, "tools/call", {
    name: "github_issue_read", arguments: { repo, issueNumber: 42 },
  }), /无权|授权/);
});

test("a GitHub comment needs approval and exact readback, repeated decisions never post again", async t => {
  const { calls, list, grant, invoke, decide } = await fixture(t);
  await grant("issue.comment");
  const input = { ...target, body: "Reviewed" };
  const submitted = await invoke("issue.comment", input);
  assert.equal(submitted.status, "pending");
  assert.equal(submitted.before, undefined);
  const pending = (await list()).receipts.find(r => r.id === submitted.id);
  assert.deepEqual(pending.input, input);
  assert.ok(pending.before);
  assert.equal(calls.some(c => c.method === "POST"), false);
  const result = await decide(submitted.id);
  assert.equal(result.status, "success", result.error ?? "Comment was not confirmed");
  assert.equal(result.result.url, issueUrl + "#issuecomment-211");
  assert.equal((await decide(submitted.id)).status, "success");
  assert.equal((await invoke("issue.comment", input)).id, submitted.id);
  assert.deepEqual(calls.filter(c => c.method === "POST"), [
    { method: "POST", pathname: issuePath + "/comments", actor: "alice" },
  ]);
  assert.ok(calls.some(c => c.method === "GET" && c.pathname === repoPath + "/issues/comments/211"));
});

test("changing the GitHub identity or revoking a pending grant blocks delivery", async t => {
  const { calls, connect, endpoint, grant, tools, invoke, decide } = await fixture(t);
  await grant("issue.comment");
  const first = await invoke("issue.comment", { ...target, body: "First" });
  await grant("issue.comment", false);
  await assert.rejects(decide(first.id), /获准/);
  await grant("issue.comment");
  assert.equal((await decide(first.id)).status, "rejected");
  const next = await invoke("issue.comment", { ...target, body: "Second" });
  const other = await connect("example-two", endpoint.id);
  assert.equal(other.id, endpoint.id);
  assert.notEqual(other.externalActorId, endpoint.externalActorId);
  assert.deepEqual(tools(), []);
  await assert.rejects(decide(next.id), /变更|获准/);
  assert.equal(calls.some(c => c.method === "POST"), false);
});

test("a changed GitHub issue invalidates approval, and ambiguous delivery never retries automatically", async t => {
  const { issue, calls, grant, invoke, decide } = await fixture(t, { mismatchedReadback: true });
  await grant("issue.comment");
  const first = await invoke("issue.comment", { ...target, body: "First review" });
  issue.title = "Updated reproduction steps";
  await assert.rejects(decide(first.id), /目标数据已变更/);
  assert.equal(calls.some(c => c.method === "POST"), false);

  const input = { ...target, body: "Revised review" };
  const next = await invoke("issue.comment", input);
  assert.equal((await decide(next.id)).status, "unknown");
  assert.equal((await invoke("issue.comment", input)).status, "unknown");
  assert.equal(calls.filter(c => c.method === "POST").length, 1);
});

test("GitHub changes seed only once, publish each transition locally and respect organization and grant boundaries", async t => {
  const { engine, workspace, rpc, scope, calls, grant, list, endpoint, issue } = await fixture(t);
  await grant("issue.read");
  const flow = {
    ...scope, slug, endpointId: endpoint.id, actionId: "issue.read", sourceId: "issue.changed",
    enabled: true, filters: target, delivery: "summary",
  };
  const save = patch => rpc("plugin_capability_flow_upsert", { ...flow, ...patch });
  const initial = calls.length;
  await assert.rejects(save({ filters: { repo } }), /编号|参数|必填/);
  await assert.rejects(save({ filters: { ...target, repo: "acme/other" } }), /授权|获准/);
  assert.equal(calls.length, initial);
  const { id } = await save();
  assert.ok(id);
  const poll = async () => rpc("signal_flow_poll_now", { id });
  const summaries = async () => (await list()).receipts.filter(r => r.showChange);
  const first = await poll();
  assert.equal(first.ok, true, first.error ?? "Baseline unavailable");
  assert.equal(first.seeded, true);
  assert.equal(first.dispatched, 0);
  assert.deepEqual(await summaries(), []);
  assert.equal((await poll()).dispatched, 0);

  const original = { title: issue.title, updated_at: issue.updated_at };
  const changed = { title: "New build fails", updated_at: "2026-12-02T11:00:00Z" };
  // Revisiting the same content after another state still counts as a change.
  for (const revision of [changed, original, changed]) {
    Object.assign(issue, revision);
    const result = await poll();
    assert.equal(result.dispatched, 1, result.error ?? "Change was not delivered");
    assert.equal((await poll()).dispatched, 0);
  }
  const rows = await summaries();
  assert.equal(rows.length, 3);
  assert.equal(rows.filter(r => r.result.change.summary.includes(changed.title)).length, 2);
  assert.ok(rows.every(r => r.source === "automation" && r.result.url === issueUrl));
  assert.equal(calls.some(c => c.method === "POST"), false);

  // Editing a rule must not publish the new issue's pre-existing content as a change.
  for (let i = 0; i < 10; i++) engine.store.signalFlows.recordPollState(id,{polledAt:Date.now(),error:"old object"});
  const replacement = await save({ filters: { repo, number: "43" } });
  assert.equal(engine.store.signalFlows.getFlow(id).consecutiveErrors,0);
  assert.equal(replacement.id, id);
  const baseline = await poll();
  assert.deepEqual([baseline.seeded, baseline.dispatched], [true, 0], baseline.error ?? "Replaced subscription needs a new baseline");
  assert.equal((await summaries()).length, 3);
  // Returning to #42 at the original state must supersede the old #42 fingerprint.
  Object.assign(issue, original);
  await save();
  assert.equal((await poll()).seeded, true);
  Object.assign(issue, changed);
  assert.equal((await poll()).dispatched, 1);

  await save({delivery:undefined});
  Object.assign(issue, original);
  assert.equal((await poll()).dispatched, 1);
  await save();
  Object.assign(issue, changed);
  assert.equal((await poll()).dispatched, 1, "A silent read must supersede the previously delivered digest");

  const count = calls.length;
  const active = workspace.getActiveOrganizationId();
  workspace.setActiveOrganizationId(workspace.upsertOrganization({ name: "Another team" }).id);
  assert.ok(!(await rpc("signal_flows_list")).some(rule => rule.id === id));
  await assert.rejects(poll(), /组织/);
  await assert.rejects(save({ enabled: false }), /组织/);
  workspace.setActiveOrganizationId(active);
  await save({ enabled: false });
  assert.equal((await poll()).dispatched, 0);
  assert.equal((await save()).id, id);
  await grant("issue.read", false);
  assert.equal((await poll()).dispatched, 0);
  assert.equal(calls.length, count, "Another team, paused rules and revoked grants must never fetch the issue");
  assert.deepEqual(await summaries(), []);
});

test("PR and issue subscriptions share an account but resolve separate actions, URLs and repository references", async t => {
  const { rpc, scope, list, endpoint, grant, pull } = await fixture(t);
  const subscribe = (resource, number) => rpc("plugin_capability_flow_upsert", {
    ...scope, slug, endpointId: endpoint.id, sourceId: resource + ".changed", actionId: resource + ".read",
    enabled: true, delivery: "summary", filters: { repo, number },
  });
  await grant("issue.read");
  const issueFlow = await subscribe("issue", "42");
  await assert.rejects(subscribe("pr", "52"), /授权/);
  await grant("pr.read");
  const prFlow = await subscribe("pr", "52");
  assert.notEqual(prFlow.id, issueFlow.id);
  const poll = flow => rpc("signal_flow_poll_now", { id: flow.id });
  assert.equal((await poll(issueFlow)).seeded, true);
  assert.equal((await poll(prFlow)).seeded, true);
  pull.state = "closed";
  pull.merged = true;
  assert.equal((await poll(issueFlow)).dispatched, 0);
  assert.equal((await poll(prFlow)).dispatched, 1);
  const changes = (await list()).receipts.filter(r => r.showChange);
  assert.equal(changes.length, 1);
  const [change] = changes;
  assert.equal(change.actionId, "pr.read");
  assert.equal(change.result.url, pull.html_url);
  const reference = await rpc("plugin_capability_reference", { ...scope, id: change.id });
  assert.equal(reference.resourceId, repo + "#52");
  assert.equal(reference.url, pull.html_url);
});

test("a change during polling is deduplicated against the confirmed read, not the earlier probe", async t => {
  const revisions = ["A","B","A","B","C","C","B","B"].map(title => ({title}));
  const { rpc, grant, scope, endpoint, list } = await fixture(t, {issueReads:revisions});
  await grant("issue.read");
  const {id} = await rpc("plugin_capability_flow_upsert", {
    ...scope, slug, endpointId:endpoint.id, actionId:"issue.read", sourceId:"issue.changed",
    filters:target, enabled:true, delivery:"summary",
  });
  const poll = () => rpc("signal_flow_poll_now",{id});
  assert.equal((await poll()).seeded,true);
  assert.equal((await poll()).dispatched,0, "B reverted to the baseline before delivery");
  assert.equal((await poll()).dispatched,1, "B advanced to C during readback");
  assert.equal((await poll()).dispatched,0, "C is already visible");
  assert.equal((await poll()).dispatched,1, "C went back to B");
  const visible = (await list()).receipts.filter(r=>r.showChange);
  assert.deepEqual(visible.map(r=>r.result.data.issue.title).sort(),["B","C"]);
});
