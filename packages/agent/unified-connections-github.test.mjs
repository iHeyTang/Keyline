import { providerExports } from "./connectors/provider-test-fixture.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";
import { classifyAcpPermissionRequest } from "./runtime-adapter.ts";
import { QrOnboardingService } from "./connectors/qr-onboarding.ts";

const { parseGitHubRepoSlug } = providerExports("github");

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), "keyline-unified-conn-"));
}

function createMockKeychainHost() {
  const secrets = new Map();
  return {
    secrets,
    host: async (method, args) => {
      if (method === "connector.secret_set") {
        secrets.set(args.key, args.value);
        return { ok: true };
      }
      if (method === "connector.secret_get") {
        return { value: secrets.get(args.key) ?? null };
      }
      if (method === "connector.secret_delete") {
        secrets.delete(args.key);
        return { ok: true };
      }
      return {};
    },
  };
}

describe("Unified Software Connections, Standalone Notifications & GitHub Watchers", () => {
  it("publishes late stream status changes after endpoint_sync_now without repeating heartbeats", async () => {
    const dir = makeTempDir();
    const store = new AgentStore(dir);
    const changes = [];
    const engine = new AgentEngine(store, createMockKeychainHost().host, () => {}, (name, payload) => {
      if (name === "connector-status-changed") changes.push(payload);
    });
    try {
      const started = Promise.withResolvers();
      engine.connectors.registerPlugin({
        platform: "feishu",
        verifySendsMessage: true,
        async startStream(ctx, _emit, signal) {
          ctx.onStatus("connecting");
          started.resolve(ctx.onStatus);
          await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
        },
      });
      const endpoint = store.connectors.upsertEndpoint({ platform: "feishu", label: "test", enabled: true });
      const result = await engine.handle("endpoint_sync_now", { endpointId: endpoint.id });
      assert.equal(result.ok, true);
      const report = await started.promise;
      const [snapshot] = await engine.handle("endpoints_list", {});
      assert.equal(snapshot.endpoint.status, "connecting");
      report("reconnecting", "offline");
      report("reconnecting", "retrying");
      report("connected");
      const saved = store.connectors.getEndpoint(endpoint.id);
      report("connected");
      engine.connectors.stopEndpoint(endpoint.id);
      report("error", "late callback from the stopped stream");
      assert.equal(store.connectors.getEndpoint(endpoint.id).status, "connected");
      assert.deepEqual(changes.map(change => change.status), ["connecting", "reconnecting", "reconnecting", "connected"]);
      assert.equal(changes[2].lastError, "retrying");
      assert.deepEqual(changes.at(-1), { id: endpoint.id, status: "connected", lastError: undefined, updatedAt: saved.updatedAt });
    } finally {
      engine.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("decouples software endpoints from partner bindings, supports standalone owner DM remote approvals, preserves secrets on unbind, and transfers IM endpoints cleanly", async () => {
    const dir = makeTempDir();
    const sentFeishu = [];
    const server = createServer((req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        const url = new URL(req.url || "/", "http://127.0.0.1");
        if (url.pathname.endsWith("/auth/v3/tenant_access_token/internal")) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ code: 0, tenant_access_token: "t-standalone", expire: 7200 }));
          return;
        }
        if (url.pathname.endsWith("/bot/v3/info")) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ code: 0, bot: { open_id: "ou_bot_standalone", app_name: "Keyline管家" } }));
          return;
        }
        if (url.pathname.endsWith("/im/v1/messages") && req.method === "POST") {
          const parsed = raw ? JSON.parse(raw) : {};
          sentFeishu.push({ receive_id: url.searchParams.get("receive_id"), ...parsed });
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ code: 0, data: { message_id: `om_sent_${sentFeishu.length}` } }));
          return;
        }
        if (url.pathname.includes("/im/v1/messages/") && req.method === "PATCH") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ code: 0, data: {} }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: 0, data: {} }));
      });
    });

    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const store = new AgentStore(dir);
    const { host, secrets } = createMockKeychainHost();
    const engine = new AgentEngine(store, host, () => {});

    try {
      const agentA = store.workspace.upsertAgent({ id: "agent:alpha", slug: "alpha", name: "伙伴A", description: "A" });
      const agentB = store.workspace.upsertAgent({ id: "agent:beta", slug: "beta", name: "伙伴B", description: "B" });

      // 1. Create a standalone software-level Feishu endpoint with ZERO partner bindings!
      const ep = await engine.handle("endpoint_upsert", {
        platform: "feishu",
        label: "软件级管家飞书",
        enabled: true,
        externalAppId: "cli_standalone",
        config: { domain: baseUrl, ownerOpenIds: ["ou_boss_solo"] },
        secrets: { appId: "cli_standalone", appSecret: "sec_standalone" },
      });
      assert.equal(ep.platform, "feishu");
      assert.equal(ep.enabled, true);
      assert.equal(ep.hasSecret, true);
      assert.ok(secrets.has(ep.credentialKey));

      // Verify endpoints_list shows 0 bindings
      const summaries0 = await engine.handle("endpoints_list", {});
      const found0 = summaries0.find((s) => s.endpoint.id === ep.id);
      assert.ok(found0);
      assert.equal(found0.bindings.length, 0);
      assert.equal(found0.hasOwnerDm, false);

      // 2. Owner sends a DM to the standalone bot -> persists ownerDmChatId without any partner binding!
      const handledFirst = await engine.connectors.handleInboundEvent({
        externalEventId: "ev-standalone-dm-1",
        externalMessageId: "om-standalone-dm-1",
        platform: "feishu",
        endpointId: ep.id,
        sourceKind: "peer_dm",
        externalChatId: "oc_boss_solo_dm",
        senderOpenId: "ou_boss_solo",
        senderName: "老板",
        senderType: "user",
        text: "你好",
        mentions: [],
        mentionsBotSelf: false,
        mentionsAll: false,
        timestamp: Date.now(),
      });
      assert.equal(handledFirst, true);

      // 3. Remote approval settings immediately recognize standalone endpoint even with 0 partner bindings
      await engine.handle("remote_approval_settings_update", {
        mode: "connector",
        endpointId: ep.id,
        delaySeconds: 0,
      });
      const remoteSnap = await engine.handle("remote_approval_settings_get", {});
      assert.equal(remoteSnap.effectiveCandidate?.endpointId, ep.id);
      assert.equal(remoteSnap.effectiveCandidate?.hasOwnerDm, true);
      assert.equal(remoteSnap.effectiveCandidate?.bindingId, undefined);

      // Forward an approval via the standalone endpoint and resolve it by replying from mobile!
      const beforeCount = sentFeishu.length;
      const approval = await engine.handle("approval_create", {
        channelId: "channel:general",
        agentId: agentA.id,
        actionKind: "destructive_command",
        title: "独立软件渠道审批测试",
        detail: { command: "rm -rf tmp" },
      });
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(sentFeishu.length, beforeCount + 1);
      assert.equal(sentFeishu[sentFeishu.length - 1].receive_id, "oc_boss_solo_dm");

      await engine.connectors.handleInboundEvent({
        externalEventId: "ev-standalone-approve-1",
        externalMessageId: "om-standalone-approve-1",
        platform: "feishu",
        endpointId: ep.id,
        sourceKind: "peer_dm",
        externalChatId: "oc_boss_solo_dm",
        senderOpenId: "ou_boss_solo",
        senderName: "老板",
        senderType: "user",
        text: "批准",
        mentions: [],
        mentionsBotSelf: false,
        mentionsAll: false,
        timestamp: Date.now(),
      });
      const resolvedApproval = store.workspace.getApproval(approval.id);
      assert.equal(resolvedApproval?.status, "approved");
      await new Promise((r) => setTimeout(r, 30));

      // 4. Bind existing software endpoint to Agent A, then transfer cleanly to Agent B
      const boundA = await engine.handle("connector_upsert", {
        agentId: agentA.id,
        endpointId: ep.id,
        platform: "feishu",
        label: ep.label,
        enabled: true,
      });
      assert.equal(boundA.endpoint.id, ep.id);
      assert.equal(boundA.binding.agentId, agentA.id);

      // Reassigning IM endpoint with transferFromOtherAgent=true cleanly moves ownership from A -> B
      const boundB = await engine.handle("connector_upsert", {
        agentId: agentB.id,
        endpointId: ep.id,
        platform: "feishu",
        label: ep.label,
        enabled: true,
        transferFromOtherAgent: true,
      });
      assert.equal(boundB.endpoint.id, ep.id);
      assert.equal(boundB.binding.agentId, agentB.id);
      const listA = await engine.handle("connectors_list", { agentId: agentA.id });
      assert.equal(listA.length, 0, "Agent A must be unbound after transfer");

      // 5. Unbinding Agent B (connector_delete) MUST NOT delete software endpoint or keychain secret!
      await engine.handle("connector_delete", { bindingId: boundB.binding.id });
      const epStillThere = store.connectors.getEndpoint(ep.id);
      assert.ok(epStillThere, "software endpoint must survive partner unbind");
      assert.equal(secrets.has(ep.credentialKey), true, "keychain secret must survive partner unbind");

      // 6. Explicit endpoint_delete permanently removes endpoint & secret
      await engine.handle("endpoint_delete", { endpointId: ep.id });
      assert.equal(store.connectors.getEndpoint(ep.id), undefined);
      assert.equal(secrets.has(ep.credentialKey), false);
    } finally {
      engine.close();
      store.close();
      await new Promise((r) => server.close(r));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("supports standalone software-level QR onboarding without agentId", async () => {
    const fetchMock = async (url, init) => {
      const body = String(init?.body ?? "");
      if (String(url).includes("/oauth/v1/app/registration") && body.includes("action=init")) {
        return new Response(JSON.stringify({ supported_auth_methods: ["client_secret"] }), { status: 200 });
      }
      if (String(url).includes("/oauth/v1/app/registration") && body.includes("action=begin")) {
        return new Response(JSON.stringify({
          device_code: "dev_code_solo",
          verification_uri_complete: "https://accounts.feishu.cn/verify?code=solo",
          expires_in: 600,
          interval: 2,
        }), { status: 200 });
      }
      if (String(url).includes("/oauth/v1/app/registration") && body.includes("action=poll")) {
        return new Response(JSON.stringify({
          client_id: "cli_qr_solo",
          client_secret: "sec_qr_solo",
          user_info: { open_id: "ou_qr_owner" },
        }), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    };

    const qr = new QrOnboardingService(fetchMock);
    const begun = await qr.begin({ platform: "feishu" });
    let capturedEndpointPayload = null;
    const polled = await qr.poll(
      { sessionId: begun.sessionId, label: "独立扫码飞书" },
      async () => {
        throw new Error("should not call partner upsert when agentId is omitted");
      },
      async (epPayload) => {
        capturedEndpointPayload = epPayload;
        return {
          id: "ep:feishu:qrsolo",
          platform: "feishu",
          identityKind: "bot",
          label: epPayload.label,
          enabled: true,
          credentialKey: "connector:ep:feishu:qrsolo",
          config: epPayload.config ?? {},
          status: "idle",
          createdAt: Date.now(),
          updatedAt: Date.now(),
        };
      },
    );
    assert.equal(polled.status, "success");
    assert.equal(polled.record, undefined);
    assert.equal(polled.endpoint.id, "ep:feishu:qrsolo");
    assert.equal(capturedEndpointPayload.externalAppId, "cli_qr_solo");
  });

  it("supports multi-account GitHub connections, repo watchers dispatching to distinct agents, ETag 304 caching, and self-echo comment prevention", async () => {
    assert.equal(parseGitHubRepoSlug("https://github.com/acme/web-app.git"), "acme/web-app");
    assert.equal(parseGitHubRepoSlug("acme/api-server"), "acme/api-server");

    const dir = makeTempDir();
    const state = {
      webIssues: [
        {
          id: 1001,
          number: 1,
          title: "Historical web issue (must be seeded, not triggered)",
          state: "open",
          user: { login: "alice" },
          labels: [{ name: "bug" }],
          body: "old bug",
          html_url: "https://github.com/acme/web-app/issues/1",
          comments: 0,
          created_at: "2026-12-01T00:00:00Z",
          updated_at: "2026-12-01T00:00:00Z",
        },
      ],
      webComments: [],
      apiIssues: [],
      apiComments: [],
      postedComments: [],
      etagVersion: 1,
      nextCommentId: 5001,
    };

    const server = createServer((req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        const auth = req.headers.authorization || "";
        const url = new URL(req.url || "/", "http://127.0.0.1");

        if (url.pathname === "/user") {
          const login = auth.includes("tok_work") ? "work-bot" : "personal-dev";
          res.writeHead(200, { "content-type": "application/json", "x-oauth-scopes": "repo, read:org" });
          res.end(JSON.stringify({ id: login === "work-bot" ? 202 : 101, login, name: login }));
          return;
        }
        if (url.pathname === "/user/repos") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify([
            { full_name: "acme/web-app", name: "web-app", owner: { login: "acme" }, private: true, html_url: "https://github.com/acme/web-app", open_issues_count: 2 },
            { full_name: "acme/api-server", name: "api-server", owner: { login: "acme" }, private: false, html_url: "https://github.com/acme/api-server", open_issues_count: 1 },
          ]));
          return;
        }
        if (url.pathname === "/repos/acme/web-app/issues" && req.method === "GET") {
          const etag = `"web-v${state.etagVersion}"`;
          if (req.headers["if-none-match"] === etag) {
            res.writeHead(304, { etag });
            res.end();
            return;
          }
          res.writeHead(200, { "content-type": "application/json", etag });
          res.end(JSON.stringify(state.webIssues));
          return;
        }
        if (url.pathname === "/repos/acme/web-app/issues/comments" && req.method === "GET") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(state.webComments));
          return;
        }
        if (url.pathname === "/repos/acme/api-server/issues" && req.method === "GET") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(state.apiIssues));
          return;
        }
        if (url.pathname === "/repos/acme/api-server/issues/comments" && req.method === "GET") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(state.apiComments));
          return;
        }
        const commentPostMatch = url.pathname.match(/^\/repos\/([^/]+\/[^/]+)\/issues\/(\d+)\/comments$/);
        if (commentPostMatch && req.method === "POST") {
          const parsed = raw ? JSON.parse(raw) : {};
          const commentId = state.nextCommentId++;
          const created = {
            id: commentId,
            issue_url: `https://api.github.com/repos/${commentPostMatch[1]}/issues/${commentPostMatch[2]}`,
            html_url: `https://github.com/${commentPostMatch[1]}/issues/${commentPostMatch[2]}#issuecomment-${commentId}`,
            user: { login: "personal-dev" },
            body: parsed.body,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          };
          state.postedComments.push(created);
          if (commentPostMatch[1] === "acme/web-app") {
            state.webComments.unshift(created);
          }
          res.writeHead(201, { "content-type": "application/json" });
          res.end(JSON.stringify(created));
          return;
        }
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ message: "Not Found" }));
      });
    });

    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const apiBase = `http://127.0.0.1:${server.address().port}`;
    const store = new AgentStore(dir);
    const { host } = createMockKeychainHost();
    const engine = new AgentEngine(store, host, () => {});

    try {
      const feAgent = store.workspace.upsertAgent({ id: "agent:frontend", slug: "frontend", name: "前端伙伴", description: "FE" });
      const beAgent = store.workspace.upsertAgent({ id: "agent:backend", slug: "backend", name: "后端伙伴", description: "BE" });

      // 1. Add TWO software-level GitHub accounts (personal + work) simultaneously!
      const ghPersonal = await engine.handle("endpoint_upsert", {
        platform: "github",
        label: "个人 GitHub",
        enabled: true,
        config: { githubApiBaseUrl: apiBase, githubAuthKind: "pat" },
        secrets: { githubToken: "tok_personal" },
      });
      const ghWork = await engine.handle("endpoint_upsert", {
        platform: "github",
        label: "公司 GitHub",
        enabled: true,
        config: { githubApiBaseUrl: apiBase, githubAuthKind: "pat" },
        secrets: { githubToken: "tok_work" },
      });
      assert.equal(ghPersonal.status, "connected");
      assert.equal(ghPersonal.externalActorName, "personal-dev");
      assert.equal(ghWork.status, "connected");
      assert.equal(ghWork.externalActorName, "work-bot");

      const reposRes = await engine.handle("github_repos_list", { endpointId: ghPersonal.id });
      assert.equal(reposRes.repos.length, 2);

      // 2. Create two GitHub watchers on the SAME account targeting DIFFERENT repos -> DIFFERENT agents!
      const wWeb = await engine.handle("github_watcher_create", {
        title: "前端仓库 Issue",
        endpointId: ghPersonal.id,
        repo: "acme/web-app",
        events: ["issues_opened", "issue_comments"],
        replyMode: "auto_reply",
        targetAgentId: feAgent.id,
      });
      const wApi = await engine.handle("github_watcher_create", {
        title: "后端仓库 Issue",
        endpointId: ghPersonal.id,
        repo: "acme/api-server",
        events: ["issues_opened"],
        replyMode: "require_approval",
        targetAgentId: beAgent.id,
      });

      // Wait briefly for initial async seed poll
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(store.background.isGitHubWatcherSeeded(wWeb.id), true);
      assert.equal(store.listAllBackgroundTasks(20).length, 0, "Seeding must NOT trigger historical issues!");

      // 3. New issue appears on BOTH repos -> each triggers ONLY its own assigned partner
      state.etagVersion += 1;
      state.webIssues.unshift({
        id: 1002,
        number: 2,
        title: "Button misaligned on Safari",
        state: "open",
        user: { login: "bob" },
        labels: [{ name: "bug" }],
        body: "CSS glitch",
        html_url: "https://github.com/acme/web-app/issues/2",
        comments: 0,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });
      state.apiIssues.unshift({
        id: 2001,
        number: 10,
        title: "500 on POST /orders",
        state: "open",
        user: { login: "carol" },
        labels: [],
        body: "Stacktrace...",
        html_url: "https://github.com/acme/api-server/issues/10",
        comments: 0,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });

      const pollWeb = await engine.handle("github_watcher_poll_now", { watcherId: wWeb.id });
      const pollApi = await engine.handle("github_watcher_poll_now", { watcherId: wApi.id });
      assert.equal(pollWeb.triggered, 1);
      assert.equal(pollApi.triggered, 1);

      const tasks = store.listAllBackgroundTasks(20);
      assert.equal(tasks.length, 2);
      const webTask = tasks.find((t) => t.title.includes("acme/web-app #2"));
      const apiTask = tasks.find((t) => t.title.includes("acme/api-server #10"));
      assert.equal(webTask?.assigneeAgentId, feAgent.id);
      assert.equal(apiTask?.assigneeAgentId, beAgent.id);

      // 4. Keyline posts a reply comment -> self-echo guard MUST prevent re-triggering on next poll!
      const posted = await engine.connectors.commentGitHubIssue({
        endpointId: ghPersonal.id,
        repo: "acme/web-app",
        issueNumber: 2,
        body: "已定位 Safari flex 问题，将在下一个 PR 修复。",
      });
      assert.ok(posted.id > 0);
      assert.equal(engine.connectors.hasPostedExternalItem(ghPersonal.id, `comment:${posted.id}`), true);

      const pollAfterSelfComment = await engine.handle("github_watcher_poll_now", { watcherId: wWeb.id });
      assert.equal(pollAfterSelfComment.triggered, 0, "Keyline's own comment must NEVER re-trigger watcher!");

      // 5. External human replies on the same issue -> DOES trigger!
      state.webComments.unshift({
        id: 9999,
        issue_url: "https://api.github.com/repos/acme/web-app/issues/2",
        html_url: "https://github.com/acme/web-app/issues/2#issuecomment-9999",
        user: { login: "bob" },
        body: "谢谢，大概什么时候发布？",
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });
      const pollHumanFollowup = await engine.handle("github_watcher_poll_now", { watcherId: wWeb.id });
      assert.equal(pollHumanFollowup.triggered, 1);

      // 6. ACP permission classification for native GitHub MCP tools
      assert.equal(
        classifyAcpPermissionRequest("mcp__keyline__github_issue_read", { input: { repo: "acme/web-app", issueNumber: 2 } }, "workspace_write").decision,
        "allow",
      );
      assert.equal(
        classifyAcpPermissionRequest("mcp__keyline__github_issue_comment", { input: { repo: "acme/web-app", issueNumber: 2, body: "hi" } }, "workspace_write").decision,
        "allow",
      );
      assert.equal(
        classifyAcpPermissionRequest("mcp__keyline__github_issue_comment", { input: { repo: "acme/web-app", issueNumber: 2, body: "hi" } }, "readonly").decision,
        "reject",
      );

      // 7. Deleting the GitHub endpoint disables its dependent watchers safely
      await engine.handle("endpoint_delete", { endpointId: ghPersonal.id });
      const refreshedWeb = store.background.githubWatcher(wWeb.id);
      assert.equal(refreshedWeb.enabled, false);
    } finally {
      engine.close();
      store.close();
      await new Promise((r) => server.close(r));
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
