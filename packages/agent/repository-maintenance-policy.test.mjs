import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  invokeRepositoryGuard,
  replacePluginExtension,
} from "./plugins/plugin-extensions.ts";
import { deliveryKey, ruleRevision } from "./delivery-lifecycle.ts";
import { keylineProvider } from "./keyline-ai.ts";
import { isMacOsSandboxAvailable } from "./os-sandbox.ts";
import { RepositoryDeliveryFlow } from "./repository-delivery-flow.ts";
import { AgentStore } from "./store.ts";
import { createTemporaryDirectory } from "./test-temp-directory.mjs";

const repo = "iHeyTang/Keyline";
const host = "github.com";
const apiBaseUrl = "https://api.github.com/";
const pluginSlug = "keyline-provider-github";
const oldVersion = "1.3.0";
const actions = [
  "preflight", "label", "deliver", "maintenance_check", "maintenance_rebaseline",
  "maintenance_merge", "maintenance_comment", "maintenance_close",
];
const issueDate = "2026-12-22T06:00:00.000Z";
const issueContentSha = "b".repeat(64);
const macOS = { skip: !isMacOsSandboxAvailable() && "Repository maintenance requires the macOS sandbox executable" };

function fixture(t) {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-repository-policy-");
  const checkout = join(realpathSync(dir), "checkout");
  execFileSync("git", ["init", "--quiet", "-b", "main", checkout]);
  const store = new AgentStore(join(dir, "state"));
  onCleanup(() => store.close());
  const org = store.workspace.upsertOrganization({ name: "Repository policy fixture", activate: true });
  const project = store.workspace.upsertProject({ orgId: org.id, name: "Keyline", defaultCwd: checkout });
  const runtimeProviderId = store.workspace.upsertProvider(keylineProvider(true)).id;
  const agent = store.workspace.upsertAgent({ orgId: org.id, name: "Maintainer", runtimeProviderId });
  const { id: endpointId } = store.connectors.upsertEndpoint({
    platform: "github",
    label: "GitHub",
    config: { githubLogin: "maintainer", githubApiBaseUrl: apiBaseUrl, githubWebBaseUrl: "https://github.com" },
  });
  store.connectors.updateEndpointIdentity(endpointId, { externalActorId: "101", externalActorName: "maintainer" });
  store.connectors.updateEndpointStatus(endpointId, "connected");
  const endpoint = store.connectors.getEndpoint(endpointId);

  const policy = {
    autoPr: true, followUp: false, baseBranch: "main", allowedLabels: ["bug"], repairLabels: ["bug"],
    maxRevisions: 2, testCommand: "grep -Fx fixed README.md", maintenance: { repositoryPath: checkout, minimumIssueNumber: 5 },
  };
  const rule = store.signalFlows.upsertFlow({
    orgId: org.id,
    projectId: project.id,
    title: "Keyline Issue triage",
    source: { kind: "github_repo", repo, endpointId, events: ["issues_opened"], seedExisting: true, ignoreSelf: false },
    filter: { fieldPredicates: [{ field: "payload.issueNumber", op: "gt", value: 5 }] },
    target: {
      kind: "create_matter", ownerAgentId: agent.id, projectId: project.id, promptTemplate: "Classify documentation Issues.",
    },
    governor: { dedupMode: "once_per_entity", batchWindowSec: 0 },
    effectPolicy: { defaultWriteMode: "stage_for_review" },
  });
  assert.ok(rule.enabled);
  store.signalFlows.recordPollState(rule.id, { polledAt: Date.parse(issueDate), cursor: "existing-cursor", seeded: true });
  // The old host hashed the provider version and runtime without a policy
  // revision. Seed that exact persisted shape without calling the new host.
  const grant = {
    id: "legacy-grant",
    orgId: org.id,
    projectId: project.id,
    owner: agent.id,
    revision: ruleRevision(rule),
    since: Date.parse(issueDate) - 60_000,
    principal: deliveryKey(
      org.id, project.id, checkout, agent.id, agent.executionSafetyMode, endpoint.id, endpoint.createdAt,
      endpoint.credentialKey, endpoint.externalActorId, endpoint.config.githubLogin, "https://github.com",
      apiBaseUrl, pluginSlug, oldVersion, agent.runtimeProviderId,
    ),
    policy,
  };
  store.signalFlows.saveDeliveryEntry("rule", rule.id, grant);
  const readGrant = () => store.signalFlows.deliveryEntry("rule", rule.id);
  const readRule = () => store.signalFlows.getFlow(rule.id);

  const flow = new RepositoryDeliveryFlow(store, () => {}, () => {}, process.env.PATH);
  onCleanup(() => flow.close());
  const calls = [];
  onCleanup(() => replacePluginExtension(pluginSlug));
  function installProvider(policyOverrides = {}, opts = {}) {
    const policySpec = opts.noPolicy ? [] : [{
      id: "keyline-documentation-maintenance",
      repository: repo,
      host,
      apiBaseUrl,
      baseBranch: "main",
      branchPrefix: "feat/issue-",
      actions,
      approvalSummary: "Only make bounded documentation repairs.",
      repairSummary: "Only edit existing Markdown.",
      legacyGrantPluginVersion: oldVersion,
      ...policyOverrides,
    }];
    replacePluginExtension(pluginSlug, {
      slug: pluginSlug,
      capabilitySlug: pluginSlug,
      manifest: {
        schemaVersion: 4,
        kind: "plugin",
        slug: pluginSlug,
        name: "GitHub",
        shortName: "GitHub",
        version: opts.version ?? "1.4.0",
        category: "开发协作",
        tagline: "GitHub",
        riskLevel: "standard",
        runtime: { mode: "daemon", transport: "stdio", entry: "worker.mjs", permissions: ["net:all"] },
        contributes: {
          repositoryDelivery: {
            remoteProviders: ["github"],
            supportsAutomation: !opts.noPolicy,
            maintenancePolicies: policySpec,
          },
        },
      },
      platforms: ["github"],
      connectorMetas: [],
      host: opts.noPolicy ? undefined : {
        async request(method, params) {
          assert.equal(method, "repository.automation");
          if (params.guardId) invokeRepositoryGuard(params.guardId);
          calls.push({
            op: params.op,
            repo: params.repo,
            actorId: params.actorId,
            baseBranch: params.baseBranch,
            issueId: params.issueId,
            issueCreatedAt: params.issueCreatedAt,
            issueContentSha: params.issueContentSha,
          });
          return { labels: ["bug"] };
        },
      },
    });
  }

  function signal(number, id) {
    return {
      sourceKind: "github_repo", sourceId: rule.id, originRef: { endpointId },
      entityKey: `github:${repo}:issue:${id}`, occurredAt: Date.parse(issueDate),
      payload: {
        repo, eventType: "issues_opened", state: "open", issueNumber: number,
        issueId: id, issueCreatedAt: issueDate, title: "Fix a documentation assertion",
      },
    };
  }

  const originalSignal = signal(7, "900");
  const oldTask = store.createBackgroundTask({
    requestId: "before-upgrade", orgId: org.id, projectId: project.id,
    channelId: store.workspace.ensureAgentDirectChannel(agent).id,
    title: "Original Issue #7", text: "Original Issue classification", taskKind: "matter",
    ownerAgentId: agent.id, assigneeAgentId: agent.id,
  });
  const jobId = deliveryKey(org.id, repo, originalSignal.payload.issueId);
  store.signalFlows.saveDeliveryEntry("job", jobId, {
    id: jobId, flowId: rule.id, grantId: grant.id, taskId: oldTask.id, stepTaskId: oldTask.id,
    number: 7, repo, branch: `feat/issue-7-${jobId.slice(0, 12)}`, directory: join(dir, "existing-worktree"),
    issueId: originalSignal.payload.issueId, issueCreatedAt: issueDate, issueContentSha,
    step: "label", status: "running", labels: ["bug"], updatedAt: Date.parse(issueDate),
  });
  const readJob = () => store.signalFlows.deliveryEntry("job", jobId);
  return { store, org, agent, endpoint, flow, policy, readRule, readGrant, readJob, grant, installProvider, signal, calls };
}

test("a reviewed plugin upgrade preserves an existing repository grant and resumes the original Issue job", macOS, async t => {
  const { store, org, flow, readGrant, readRule, readJob, grant, installProvider, signal, calls } = fixture(t);
  const originalRule = readRule();
  const originalJob = readJob();
  installProvider();
  assert.equal(flow.inspect(originalRule.id, org.id).warning, undefined);
  assert.equal(flow.current(originalJob).workspace.baseBranch, "main");
  assert.equal(flow.dispatch(originalRule, signal(7, "900")).taskId, originalJob.taskId);
  assert.equal(store.signalFlows.deliveryJobs(originalRule.id).length, 1);
  assert.deepEqual(await flow.call(originalJob, "label"), { labels: ["bug"] });
  assert.deepEqual(calls, [{
    op: "label", repo, actorId: "101", baseBranch: "main", issueId: "900", issueCreatedAt: issueDate, issueContentSha,
  }]);
  const newTask = flow.dispatch(originalRule, signal(8, "901"));
  const newJob = store.signalFlows.deliveryJobs(originalRule.id).find(job => job.taskId === newTask.taskId);
  assert.equal(newJob.grantId, grant.id);
  assert.match(newJob.branch, /^feat\/issue-8-[0-9a-f]{12}$/);
  assert.deepEqual(readGrant(), grant);
  assert.deepEqual(readJob(), originalJob);
  assert.deepEqual(readRule(), originalRule);
  assert.equal(readRule().cursor, "existing-cursor");
});

test("the legacy grant cannot authorize a different account, repository, target branch or unlisted action", macOS, async t => {
  const { store, org, endpoint, flow, readGrant, readRule, readJob, grant, installProvider, signal, calls } = fixture(t);
  const originalRule = readRule();
  const originalJob = readJob();
  installProvider();
  const mismatchedRepo = signal(8, "901");
  mismatchedRepo.payload.repo = "someone/another-repo";
  assert.throws(() => flow.dispatch(originalRule, mismatchedRepo), /不属于已授权/);
  assert.throws(() => flow.current({ ...originalJob, repo: "someone/another-repo" }), /需重新确认/);

  store.connectors.updateEndpointIdentity(endpoint.id, { externalActorId: "202" });
  assert.throws(() => flow.dispatch(originalRule, signal(8, "901")), /不属于已授权/);
  await assert.rejects(flow.call(originalJob, "label"), /需重新确认/);
  store.connectors.updateEndpointIdentity(endpoint.id, { externalActorId: "101" });

  installProvider({ baseBranch: "release" });
  assert.throws(() => flow.current(originalJob), /目标分支的维护策略/);
  assert.match(flow.inspect(originalRule.id, org.id).warning, /目标分支的维护策略/);

  installProvider({ actions: actions.filter(action => action !== "maintenance_close") });
  await assert.rejects(flow.call(originalJob, "maintenance_close"), /动作不在已确认的插件维护范围/);
  installProvider({ actions: [...actions, "feedback"], legacyGrantPluginVersion: undefined });
  await assert.rejects(flow.call(originalJob, "label"), /需重新确认/);
  assert.deepEqual(calls, []);
  assert.deepEqual(readGrant(), grant);
  assert.deepEqual(readJob(), originalJob);
  assert.deepEqual(readRule(), originalRule);
});

test("changes to the plugin action scope invalidate a pending desktop confirmation", macOS, t => {
  const { org, agent, flow, policy, readGrant, readRule, grant, installProvider } = fixture(t);
  const originalRule = readRule();
  installProvider();
  const request = {
    flowId: originalRule.id, ownerAgentId: agent.id, repositoryPath: policy.maintenance.repositoryPath,
    minimumIssueNumber: policy.maintenance.minimumIssueNumber, allowedLabels: policy.allowedLabels,
    repairLabels: policy.repairLabels, testCommand: policy.testCommand, promptTemplate: originalRule.target.promptTemplate,
  };
  const draft = flow.prepareMaintenanceApproval(request, org.id);
  installProvider({ actions: actions.filter(action => action !== "maintenance_comment") });
  assert.throws(draft.apply, /授权范围已变化/);
  assert.deepEqual(readGrant(), grant);
  assert.deepEqual(readRule(), originalRule);
});

test("a scheduled maintenance job keeps its checkpoint while waiting for the policy-capable plugin", macOS, async t => {
  const { store, flow, readJob, readGrant, grant, installProvider } = fixture(t);
  const job = { ...readJob(), step: "maintenance_comment", status: "review", nextCheck: Date.now() - 1 };
  store.signalFlows.saveDeliveryEntry("job", job.id, job);
  const start = t.mock.method(flow.life, "start", () => {});
  const advance = t.mock.method(flow, "advance", async () => {});
  installProvider({}, { noPolicy: true, version: oldVersion });
  flow.start();
  const [resume] = start.mock.calls[0].arguments;
  await resume(job);
  assert.equal(advance.mock.callCount(), 0);
  assert.deepEqual(readJob(), job);
  installProvider();
  await resume(job);
  assert.equal(advance.mock.callCount(), 1);
  assert.deepEqual(readGrant(), grant);
});
