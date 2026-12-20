import { providerExports } from "./connectors/provider-test-fixture.mjs";
import { providerUI } from "./connectors/provider-runtime.ts";
import { setProviderUis } from "../../src/plugins/provider-ui.ts";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ConnectorManager } from "./connectors/connector-manager.ts";
import { LocalMcpBridge } from "./mcp-bridge.ts";
import { classifyRuntimePermissionAction } from "./runtime-permissions.ts";
import { AgentStore } from "./store.ts";
import { parseAgentSnippetBlock } from "../../src/panels/agent-snippets.ts";

setProviderUis(providerUI());

const {
  buildOfficialLarkMcpConfig,
  clearFeishuTenantTokenCache,
  defaultLarkCliTokenStoreDir,
  findExecutableOnPath,
  inspectFeishuConnectorLarkCliSync,
  inspectLarkCliStatus,
  parseFeishuResourceRef,
  resolveLarkCliWritableDirs,
  syncFeishuConnectorToLarkCli,
} = providerExports("feishu");

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function createSilentMockPlugin(platform = "feishu") {
  return {
    platform,
    label: "飞书 / Lark",
    capabilities: {
      ingestion: ["push_ws"],
      identities: ["bot", "user_oauth"],
      outbound: { canReply: true, canSendProactive: true, supportsThreads: true, supportsInteractiveCard: true, maxTextChars: 3600 },
    },
    async verify() {
      return { ok: true, message: "ok", externalAppId: "cli_existing_bot", externalActorId: "ou_bot", externalActorName: "小飞" };
    },
  };
}

async function seedFeishuConnector(manager, agentId, extraConfig = {}) {
  return manager.upsertPartnerConnector({
    agentId,
    platform: "feishu",
    identityKind: "bot",
    label: "办公伙伴 · 飞书",
    enabled: true,
    externalAppId: "cli_existing_bot",
    config: {
      domain: "https://open.feishu.cn",
      ...extraConfig,
    },
    secrets: {
      appId: "cli_existing_bot",
      appSecret: "sec_super_secret_123",
    },
    modes: ["interactive"],
    scope: {
      allowDm: true,
      dmPolicy: "owner_only",
      groupPolicy: "mention_only",
    },
    outboundPolicy: "require_approval",
  });
}

test("parseFeishuResourceRef parses Feishu/Lark URLs and raw document tokens", () => {
  assert.deepEqual(
    parseFeishuResourceRef("https://acme.feishu.cn/docx/doxcnAbc123456?from=from_copylink"),
    {
      raw: "https://acme.feishu.cn/docx/doxcnAbc123456?from=from_copylink",
      kind: "docx",
      token: "doxcnAbc123456",
      url: "https://acme.feishu.cn/docx/doxcnAbc123456?from=from_copylink",
      regionHint: "feishu",
    },
  );
  assert.equal(parseFeishuResourceRef("https://org.larksuite.com/wiki/wikcnWiki999")?.kind, "wiki");
  assert.equal(parseFeishuResourceRef("https://org.larksuite.com/wiki/wikcnWiki999")?.regionHint, "lark");
  assert.equal(parseFeishuResourceRef("https://acme.feishu.cn/sheets/shtcnSheet777?sheet=sh01")?.sheetId, "sh01");
  const baseWithView = parseFeishuResourceRef("https://acme.feishu.cn/base/bascnBase888?table=tblTodo1&view=vewMine1");
  assert.equal(baseWithView?.kind, "bitable");
  assert.equal(baseWithView?.tableId, "tblTodo1");
  assert.equal(baseWithView?.viewId, "vewMine1");
  const wikiWithView = parseFeishuResourceRef("https://acme.feishu.cn/wiki/wikcnBase999?table=tblTodo2&view=vewMine2");
  assert.equal(wikiWithView?.kind, "wiki");
  assert.equal(wikiWithView?.tableId, "tblTodo2");
  assert.equal(wikiWithView?.viewId, "vewMine2");
  assert.equal(parseFeishuResourceRef("https://acme.feishu.cn/docs/doccnOld666")?.kind, "doc");
  assert.equal(parseFeishuResourceRef("wikcnRawToken123")?.kind, "wiki");
  assert.equal(parseFeishuResourceRef("doxcnRawToken123")?.kind, "docx");
  assert.equal(parseFeishuResourceRef("not valid spaces!"), null);
});

test("readFeishuDocument resolves Wiki -> Docx, reads content, and distinguishes 99991672 / 1770032 / 99991679 permission guidance", async () => {
  clearFeishuTenantTokenCache();
  const dataDir = makeTempDir("keyline-feishu-ws-");
  const store = new AgentStore(dataDir);
  try {
    const org = store.workspace.upsertOrganization({ name: "Feishu Test Org" });
    const agent = store.workspace.upsertAgent({ orgId: org.id, name: "飞书助手", description: "docs" });

    let scenario = "wiki_docx_ok";
    const seenAuthHeaders = [];
    const mockFetch = async (url, init) => {
      const u = String(url);
      const auth = init?.headers && typeof init.headers === "object"
        ? (init.headers.authorization || init.headers.Authorization || "")
        : "";
      if (u.includes("/open-apis/auth/v3/tenant_access_token/internal")) {
        return jsonResponse({ code: 0, tenant_access_token: "t-bot-token", expire: 7200 });
      }
      seenAuthHeaders.push({ url: u, auth });

      if (scenario === "wiki_docx_ok") {
        if (u.includes("/open-apis/wiki/v2/spaces/get_node")) {
          return jsonResponse({
            code: 0,
            data: {
              node: {
                space_id: "sp_001",
                node_token: "wikcnNode1",
                obj_type: "docx",
                obj_token: "doxcnTarget1",
                title: "季度产品规划",
              },
            },
          });
        }
        if (u.includes("/open-apis/docx/v1/documents/doxcnTarget1/raw_content")) {
          return jsonResponse({ code: 0, data: { content: "# 季度产品规划\n第一项：打通飞书文档联动。" } });
        }
        if (u.includes("/open-apis/docx/v1/documents/doxcnTarget1")) {
          return jsonResponse({ code: 0, data: { document: { title: "季度产品规划", revision_id: 12 } } });
        }
      }

      if (scenario === "app_scope_99991672") {
        return jsonResponse({
          code: 99991672,
          msg: "Access denied. One of the following scopes is required: [docx:document:readonly, docx:document]",
          error: {
            permission_violations: [{ subject: "docx:document:readonly" }],
          },
        }, 403);
      }

      if (scenario === "bot_doc_403") {
        return jsonResponse({ code: 1770032, msg: "forbid: no permission to view document" }, 403);
      }

      if (scenario === "user_scope_99991679") {
        return jsonResponse({
          code: 99991679,
          msg: "Unauthorized. User has not consented to [docx:document:readonly]",
          error: { permission_violations: [{ subject: "docx:document:readonly" }] },
        }, 403);
      }

      return jsonResponse({ code: 404, msg: "not found" }, 404);
    };

    const manager = new ConnectorManager({
      store: store.connectors,
      getAgentName: () => agent.name,
      getAgentOrgId: () => org.id,
      ensureChannelRecord: () => {},
      onTriggerPartnerTurn: async () => {},
      onRequestExternalSendApproval: () => {},
      plugins: [createSilentMockPlugin("feishu")],
      fetchImpl: mockFetch,
    });

    await seedFeishuConnector(manager, agent.id);

    // 1. Wiki -> Docx happy path
    const okRes = await manager.readFeishuDocument({
      agentId: agent.id,
      urlOrToken: "https://acme.feishu.cn/wiki/wikcnNode1",
    });
    assert.equal(okRes.ok, true);
    if (okRes.ok) {
      assert.equal(okRes.kind, "docx");
      assert.equal(okRes.token, "doxcnTarget1");
      assert.equal(okRes.title, "季度产品规划");
      assert.equal(okRes.wikiNode?.nodeToken, "wikcnNode1");
      assert.match(okRes.content, /打通飞书文档联动/);
      assert.equal(okRes.identityUsed, "bot");
    }

    // 2. 99991672 App Scope Missing -> actionable direct console URL + action keyline-card reusing existing App ID
    scenario = "app_scope_99991672";
    const scopeRes = await manager.readFeishuDocument({
      agentId: agent.id,
      urlOrToken: "https://acme.feishu.cn/docx/doxcnBlocked",
    });
    assert.equal(scopeRes.ok, false);
    if (!scopeRes.ok) {
      assert.equal(scopeRes.guidance.reason, "app_scope_missing");
      assert.deepEqual(scopeRes.guidance.missingScopes, ["docx:document:readonly"]);
      assert.equal(
        scopeRes.guidance.authConsoleUrl,
        "https://open.feishu.cn/app/cli_existing_bot/auth?q=docx%3Adocument%3Areadonly&op_from=openapi",
      );
      assert.ok(scopeRes.guidance.cardSnippet, "should generate ready-to-render action cardSnippet");
      const jsonMatch = /```keyline-card\n([\s\S]+?)\n```/.exec(scopeRes.guidance.cardSnippet);
      assert.ok(jsonMatch);
      const parsedCards = parseAgentSnippetBlock(jsonMatch[1]);
      assert.equal(parsedCards?.[0]?.type, "action");
      assert.match(scopeRes.guidance.message, /无需新建机器人/);
    }

    // 3. 1770032 Bot identity denied on private doc -> suggests User OAuth upgrade on EXISTING bot
    scenario = "bot_doc_403";
    const botDenied = await manager.readFeishuDocument({
      agentId: agent.id,
      urlOrToken: "https://acme.feishu.cn/docx/doxcnPrivate",
    });
    assert.equal(botDenied.ok, false);
    if (!botDenied.ok) {
      assert.equal(botDenied.guidance.reason, "doc_permission_denied");
      assert.equal(botDenied.guidance.identityUsed, "bot");
      assert.equal(botDenied.guidance.canStartUserOAuth, true);
      assert.match(botDenied.guidance.message, /无需新建机器人/);
    }

    // 4. Non-owner external chat MUST force Bot identity even when User OAuth exists
    scenario = "user_scope_99991679";
    const userDenied = await manager.readFeishuDocument({
      agentId: agent.id,
      urlOrToken: "https://acme.feishu.cn/docx/doxcnScope",
    });
    assert.equal(userDenied.ok, false);
    if (!userDenied.ok) {
      assert.equal(userDenied.guidance.reason, "user_scope_missing");
      assert.equal(userDenied.guidance.canStartUserOAuth, true);
    }

    manager.close();
  } finally {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("Feishu User OAuth Device Flow authorizes existing App ID, persists tokens, refreshes single-use refresh_token, and isolates non-owner chats", async () => {
  clearFeishuTenantTokenCache();
  const dataDir = makeTempDir("keyline-feishu-oauth-");
  const store = new AgentStore(dataDir);
  const secretsByKey = new Map();
  try {
    const org = store.workspace.upsertOrganization({ name: "Feishu Test Org" });
    const agent = store.workspace.upsertAgent({ orgId: org.id, name: "飞书文档伙伴", description: "docs" });

    let pollCount = 0;
    let searchAuthHeader = "";
    let docAuthHeader = "";
    let refreshCalled = false;

    const mockFetch = async (url, init) => {
      const u = String(url);
      const bodyStr = typeof init?.body === "string" ? init.body : "";
      const auth = init?.headers && typeof init.headers === "object"
        ? (init.headers.authorization || init.headers.Authorization || "")
        : "";

      if (u.includes("/open-apis/auth/v3/tenant_access_token/internal")) {
        return jsonResponse({ code: 0, tenant_access_token: "t-bot-only", expire: 7200 });
      }
      if (u.includes("/oauth/v1/device_authorization")) {
        assert.match(bodyStr, /client_id=cli_existing_bot/);
        assert.match(bodyStr, /offline_access/);
        return jsonResponse({
          device_code: "dev_code_001",
          user_code: "KEY-8888",
          verification_uri_complete: "https://accounts.feishu.cn/device?user_code=KEY-8888",
          expires_in: 240,
          interval: 3,
        });
      }
      if (u.includes("/open-apis/authen/v2/oauth/token")) {
        if (bodyStr.includes("refresh_token")) {
          refreshCalled = true;
          return jsonResponse({
            code: 0,
            access_token: "u-fresh-token-2",
            refresh_token: "ur-rotated-refresh-2",
            expires_in: 7200,
            refresh_token_expires_in: 2592000,
            scope: "docx:document:readonly wiki:wiki:readonly drive:drive:readonly search:docs:read offline_access",
          });
        }
        pollCount += 1;
        if (pollCount === 1) {
          return jsonResponse({ error: "authorization_pending" }, 400);
        }
        return jsonResponse({
          access_token: "u-initial-token-1",
          refresh_token: "ur-initial-refresh-1",
          expires_in: 7200,
          refresh_token_expires_in: 2592000,
          scope: "docx:document:readonly wiki:wiki:readonly drive:drive:readonly search:docs:read offline_access",
        });
      }
      if (u.includes("/open-apis/suite/docs-api/search/object")) {
        searchAuthHeader = auth;
        return jsonResponse({
          code: 0,
          data: {
            has_more: false,
            total: 1,
            docs_entities: [{ docs_token: "doxcnFound1", docs_type: "docx", title: "架构设计评审" }],
          },
        });
      }
      if (u.includes("/open-apis/docx/v1/documents/doxcnCheck/raw_content")) {
        docAuthHeader = auth;
        return jsonResponse({ code: 0, data: { content: "文档正文内容" } });
      }
      if (u.includes("/open-apis/docx/v1/documents/doxcnCheck")) {
        return jsonResponse({ code: 0, data: { document: { title: "测试文档" } } });
      }
      return jsonResponse({ code: 404, msg: "unexpected " + u }, 404);
    };

    const manager = new ConnectorManager({
      store: store.connectors,
      getAgentName: () => agent.name,
      getAgentOrgId: () => org.id,
      ensureChannelRecord: () => {},
      hostSecretGet: async (k) => secretsByKey.get(k) ?? null,
      hostSecretSet: async (k, v) => { secretsByKey.set(k, v); },
      hostSecretDelete: async (k) => { secretsByKey.delete(k); },
      onTriggerPartnerTurn: async () => {},
      onRequestExternalSendApproval: () => {},
      plugins: [createSilentMockPlugin("feishu")],
      fetchImpl: mockFetch,
    });

    const record = await seedFeishuConnector(manager, agent.id);

    // Before OAuth: searchFeishuDocs requires user identity -> returns structured user_oauth_required
    const preSearch = await manager.searchFeishuDocs({ agentId: agent.id, query: "架构" });
    assert.equal(preSearch.ok, false);
    if (!preSearch.ok) {
      assert.equal(preSearch.guidance.reason, "user_oauth_required");
      assert.equal(preSearch.guidance.canStartUserOAuth, true);
    }

    // Begin OAuth Device Flow on EXISTING endpoint
    const begun = await manager.beginFeishuUserOAuth({ agentId: agent.id });
    assert.equal(begun.ok, true);
    if (!begun.ok) throw new Error("expected ok");
    assert.equal(begun.appId, "cli_existing_bot");
    assert.equal(begun.userCode, "KEY-8888");

    // Poll #1 -> pending; Poll #2 -> success & persisted to keychain + endpoint config
    const p1 = await manager.pollFeishuUserOAuth(begun.sessionId);
    assert.equal(p1.status, "pending");
    const p2 = await manager.pollFeishuUserOAuth(begun.sessionId);
    assert.equal(p2.status, "success");
    if (p2.status === "success") {
      assert.equal(p2.appId, "cli_existing_bot");
      assert.equal(p2.hasRefreshToken, true);
      assert.ok(p2.scopes.includes("docx:document:readonly"));
    }

    // Search now succeeds using user_access_token
    const postSearch = await manager.searchFeishuDocs({ agentId: agent.id, query: "架构" });
    assert.equal(postSearch.ok, true);
    assert.equal(searchAuthHeader, "Bearer u-initial-token-1");
    if (postSearch.ok) {
      assert.equal(postSearch.items[0]?.title, "架构设计评审");
    }

    // Force access token expiry -> silent refresh rotates single-use refresh_token
    const storedSecret = JSON.parse(secretsByKey.get(record.endpoint.credentialKey));
    storedSecret.userAccessTokenExpiresAt = String(Date.now() - 10_000);
    secretsByKey.set(record.endpoint.credentialKey, JSON.stringify(storedSecret));

    const refreshedRead = await manager.readFeishuDocument({
      agentId: agent.id,
      urlOrToken: "https://acme.feishu.cn/docx/doxcnCheck",
      allowUserIdentity: true,
    });
    assert.equal(refreshedRead.ok, true);
    assert.equal(refreshCalled, true);
    assert.equal(docAuthHeader, "Bearer u-fresh-token-2");
    const rotatedSecret = JSON.parse(secretsByKey.get(record.endpoint.credentialKey));
    assert.equal(rotatedSecret.userRefreshToken, "ur-rotated-refresh-2");

    // Security boundary: non-owner external chat (allowUserIdentity=false) MUST use Bot token, NEVER user_access_token
    const extRead = await manager.readFeishuDocument({
      agentId: agent.id,
      urlOrToken: "https://acme.feishu.cn/docx/doxcnCheck",
      allowUserIdentity: false,
    });
    assert.equal(extRead.ok, true);
    assert.equal(docAuthHeader, "Bearer t-bot-only");
    if (extRead.ok) {
      assert.equal(extRead.identityUsed, "bot");
    }

    manager.close();
  } finally {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("syncFeishuConnectorToLarkCli and buildOfficialLarkMcpConfig reuse existing bot credentials safely without leaking appSecret", () => {
  const dir = makeTempDir("keyline-lark-cli-");
  try {
    const configPath = join(dir, ".lark-cli", "config.json");
    // Pre-seed another unrelated profile to verify merge preservation
    const initialDir = join(dir, ".lark-cli");
    syncFeishuConnectorToLarkCli({
      appId: "cli_other_app",
      appSecret: "sec_other",
      domain: "https://open.larksuite.com",
      profileName: "work-lark",
      configPath,
    });

    const synced = syncFeishuConnectorToLarkCli({
      appId: "cli_existing_bot",
      appSecret: "sec_super_secret_123",
      domain: "https://open.feishu.cn",
      configPath,
    });
    assert.equal(synced.ok, true);
    assert.equal(synced.appId, "cli_existing_bot");
    assert.equal(synced.brand, "feishu");
    assert.equal(synced.profileName, "keyline");
    assert.equal(JSON.stringify(synced).includes("sec_super_secret_123"), false, "must never leak appSecret in result");

    const rawFile = JSON.parse(readFileSync(configPath, "utf8"));
    assert.equal(rawFile.apps.length, 2);
    assert.equal(rawFile.apps[0].name, "work-lark");
    assert.equal(rawFile.apps[1].name, "keyline");
    assert.equal(rawFile.apps[1].appId, "cli_existing_bot");
    assert.equal(rawFile.apps[1].appSecret, "sec_super_secret_123");

    if (process.platform !== "win32") {
      assert.equal(statSync(configPath).mode & 0o777, 0o600);
    }

    const status = inspectLarkCliStatus("cli_existing_bot", configPath);
    assert.equal(status.configuredForThisApp, true);
    assert.equal(status.profileName, "keyline");

    const mcpConfig = buildOfficialLarkMcpConfig({
      appId: "cli_existing_bot",
      appSecret: "sec_super_secret_123",
      domain: "https://open.feishu.cn",
    });
    assert.equal(mcpConfig.id, "feishu-lark-mcp");
    assert.equal(mcpConfig.command, "npx");
    assert.deepEqual(mcpConfig.args, ["-y", "@larksuiteoapi/lark-mcp", "mcp", "-d", "https://open.feishu.cn"]);
    assert.equal(mcpConfig.args.join(" ").includes("sec_super_secret_123"), false, "secret must stay in env, not CLI args");
    assert.equal(mcpConfig.env.APP_ID, "cli_existing_bot");
    assert.equal(mcpConfig.env.APP_SECRET, "sec_super_secret_123");
    assert.ok(initialDir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("LocalMcpBridge exposes native Feishu tools by trust scope, returns parseable OAuth QR card, and classifies permissions without false external_send prompts", async () => {
  const dataDir = makeTempDir("keyline-feishu-mcp-");
  const store = new AgentStore(dataDir);
  const approvalRequests = [];
  let syncedTarget = null;
  let bridge = null;
  try {
    const org = store.workspace.upsertOrganization({ name: "Feishu Test Org" });
    const partner = store.workspace.upsertAgent({ orgId: org.id, name: "办公秘书", description: "feishu" });
    const manager = new ConnectorManager({
      store: store.connectors,
      getAgentName: () => partner.name,
      getAgentOrgId: () => org.id,
      ensureChannelRecord: () => {},
      onTriggerPartnerTurn: async () => {},
      onRequestExternalSendApproval: () => {},
      plugins: [createSilentMockPlugin("feishu")],
    });
    const record = await seedFeishuConnector(manager, partner.id);

    bridge = new LocalMcpBridge(store, {
      hostCall: async () => ({}),
      onTaskCreated: () => {},
      onMailSent: () => {},
      onSubmitReview: () => ({}),
      requestApproval: async (req) => {
        approvalRequests.push(req);
        return "approved";
      },
      listRunningAgentCounts: () => ({}),
      onFeishuWorkspaceStatus: async (p) => manager.getFeishuWorkspaceStatus(p),
      onFeishuDocRead: async (p) => ({ ok: true, allowUserIdentity: p.allowUserIdentity, authMode: p.authMode }),
      onFeishuDocSearch: async () => ({ ok: true, items: [] }),
      onFeishuWikiList: async () => ({ ok: true, items: [] }),
      onFeishuDriveList: async () => ({ ok: true, items: [] }),
      onFeishuOAuthBegin: async () => ({
        ok: true,
        sessionId: "oauth-sess-42",
        endpointId: record.endpoint.id,
        appId: "cli_existing_bot",
        isLark: false,
        verificationUri: "https://accounts.feishu.cn/device?user_code=FEI-42",
        userCode: "FEI-42",
        scopes: ["docx:document:readonly", "offline_access"],
        expiresInSeconds: 240,
        intervalSeconds: 5,
        agentId: partner.id,
        agentName: partner.name,
      }),
      onFeishuOAuthPoll: async () => ({ status: "pending", intervalSeconds: 5 }),
      onFeishuBridgeSync: async (p) => {
        syncedTarget = p.target;
        return { ok: true, target: p.target };
      },
    });

    const ownerGrant = await bridge.issueToken({
      runId: "run-owner",
      channelId: "default",
      agentId: partner.id,
      role: "leader",
      agent: partner,
      taskDir: dataDir,
      cwd: dataDir,
      externalTrustScope: "owner",
    });

    const callRpc = async (token, method, params = {}) => {
      const res = await fetch(ownerGrant.url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      return res.json();
    };

    // Default owner grant folds Feishu into on-demand `feishu` toolset; unlocking exposes all canonical Feishu tools
    const initialOwnerTools = (await callRpc(ownerGrant.token, "tools/list")).result.tools.map((t) => t.name);
    assert.ok(initialOwnerTools.includes("keyline_toolset_help"));
    const feishuHelpRes = await callRpc(ownerGrant.token, "tools/call", {
      name: "keyline_toolset_help",
      arguments: { toolset: "feishu" },
    });
    const feishuHelpTools = JSON.parse(feishuHelpRes.result.content[0].text).tools.map((t) => t.name);
    for (const expected of [
      "feishu_workspace_status",
      "feishu_doc_read",
      "feishu_doc_search",
      "feishu_wiki_list",
      "feishu_drive_list",
      "feishu_oauth",
      "feishu_bridge_sync",
    ]) {
      assert.ok(feishuHelpTools.includes(expected), `owner should see ${expected} in feishu toolset`);
    }
    const ownerTools = (await callRpc(ownerGrant.token, "tools/list")).result.tools.map((t) => t.name);
    assert.ok(ownerTools.includes("feishu_doc_read"));
    assert.ok(ownerTools.includes("feishu_oauth"));

    // feishu_oauth_begin returns a valid connector_qr card with flow="feishu_user_oauth"
    const oauthCall = await callRpc(ownerGrant.token, "tools/call", {
      name: "feishu_oauth_begin",
      arguments: {},
    });
    const oauthPayload = JSON.parse(oauthCall.result.content[0].text);
    assert.equal(oauthPayload.keylineCard.type, "connector_qr");
    assert.equal(oauthPayload.keylineCard.flow, "feishu_user_oauth");
    assert.equal(oauthPayload.keylineCard.endpointId, record.endpoint.id);
    const snippetMatch = /```keyline-card\n([\s\S]+?)\n```/.exec(oauthPayload.cardSnippet);
    assert.ok(snippetMatch);
    const parsedCards = parseAgentSnippetBlock(snippetMatch[1]);
    assert.equal(parsedCards?.[0]?.type, "connector_qr");
    assert.equal(parsedCards?.[0]?.flow, "feishu_user_oauth");

    // feishu_bridge_sync for lark_cli requests explicit approval first
    await callRpc(ownerGrant.token, "tools/call", {
      name: "feishu_bridge_sync",
      arguments: { target: "lark_cli" },
    });
    assert.equal(approvalRequests.length, 1);
    assert.equal(syncedTarget, "lark_cli");

    // External colleague chat ONLY gets bot-scoped feishu_doc_read (no search/OAuth/bridge)
    const extGrant = await bridge.issueToken({
      runId: "run-ext",
      channelId: "ext:feishu:group1",
      agentId: partner.id,
      role: "worker",
      agent: partner,
      taskDir: dataDir,
      cwd: dataDir,
      externalTrustScope: "trusted_external",
    });
    const extTools = (await callRpc(extGrant.token, "tools/list")).result.tools.map((t) => t.name);
    assert.ok(extTools.includes("feishu_doc_read"));
    assert.equal(extTools.includes("feishu_doc_search"), false);
    assert.equal(extTools.includes("feishu_oauth_begin"), false);
    assert.equal(extTools.includes("feishu_bridge_sync"), false);

    const extDocCall = await callRpc(extGrant.token, "tools/call", {
      name: "feishu_doc_read",
      arguments: { urlOrToken: "https://acme.feishu.cn/docx/doxcn1", authMode: "user" },
    });
    const extDocPayload = JSON.parse(extDocCall.result.content[0].text);
    assert.equal(extDocPayload.allowUserIdentity, false);
    assert.equal(extDocPayload.authMode, "bot");

    // Runtime permission classifier must allow read-only feishu_* tools without false external_send prompts
    for (const toolName of [
      "mcp__keyline__feishu_workspace_status",
      "mcp__keyline__feishu_doc_read",
      "mcp__keyline__feishu_doc_search",
      "mcp__keyline__feishu_wiki_list",
      "mcp__keyline__feishu_drive_list",
      "mcp__keyline__feishu_oauth_begin",
      "mcp__keyline__feishu_oauth_poll",
    ]) {
      const decision = classifyRuntimePermissionAction(toolName, "mcp", {}, "workspace_write");
      assert.equal(decision.decision, "allow", `${toolName} should auto-allow`);
    }
    const bridgeDecision = classifyRuntimePermissionAction("mcp__keyline__feishu_bridge_sync", "mcp", {}, "workspace_write");
    assert.equal(bridgeDecision.decision, "allow");
    assert.equal(classifyRuntimePermissionAction("mcp__keyline__feishu_bridge_sync", "mcp", {}, "readonly").decision, "reject");

    manager.close();
  } finally {
    if (bridge) await bridge.close();
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("readFeishuDocument honors Bitable URL ?table & ?view filters, auto-paginates past 30 records, supports pageToken continuation, and falls back to GET /records", async () => {
  clearFeishuTenantTokenCache();
  const dataDir = makeTempDir("keyline-feishu-bitable-");
  const store = new AgentStore(dataDir);
  try {
    const org = store.workspace.upsertOrganization({ name: "Feishu Bitable Org" });
    const agent = store.workspace.upsertAgent({ orgId: org.id, name: "飞书事务助理", description: "bitable" });

    const searchCalls = [];
    const legacyGetCalls = [];
    let forceSearch404 = false;

    const allRows = Array.from({ length: 75 }, (_, i) => ({
      record_id: `rec_${i + 1}`,
      fields: {
        "待办事项": [{ type: "text", text: `任务 #${i + 1}` }],
        "执行人": [{ id: "ou_1", name: i % 2 === 0 ? "张三" : "李四" }],
        "优先级": i < 10 ? "P0" : "P1",
        "空白列": "",
      },
    }));

    const mockFetch = async (url, init) => {
      const u = String(url);
      const parsedUrl = new URL(u);
      const method = (init?.method || "GET").toUpperCase();

      if (u.includes("/open-apis/auth/v3/tenant_access_token/internal")) {
        return jsonResponse({ code: 0, tenant_access_token: "t-bitable", expire: 7200 });
      }
      if (u.includes("/open-apis/wiki/v2/spaces/get_node")) {
        return jsonResponse({
          code: 0,
          data: {
            node: {
              space_id: "sp_1",
              node_token: "wikcnTodo",
              obj_type: "bitable",
              obj_token: "bascnTodoApp",
              title: "superun 待办需求",
            },
          },
        });
      }
      if (parsedUrl.pathname === "/open-apis/bitable/v1/apps/bascnTodoApp") {
        return jsonResponse({ code: 0, data: { app: { name: "superun 待办需求" } } });
      }
      if (parsedUrl.pathname === "/open-apis/bitable/v1/apps/bascnTodoApp/tables") {
        return jsonResponse({
          code: 0,
          data: {
            has_more: false,
            items: [
              { table_id: "tblOther", name: "归档表" },
              { table_id: "tblTodo", name: "Todo跟进" },
            ],
          },
        });
      }
      if (parsedUrl.pathname === "/open-apis/bitable/v1/apps/bascnTodoApp/tables/tblTodo/views") {
        return jsonResponse({
          code: 0,
          data: {
            items: [
              { view_id: "vewAll", view_name: "全部任务", view_type: "grid" },
              { view_id: "vewActive", view_name: "进行中视图", view_type: "grid" },
            ],
          },
        });
      }
      if (parsedUrl.pathname === "/open-apis/bitable/v1/apps/bascnTodoApp/tables/tblTodo/records/search" && method === "POST") {
        if (forceSearch404) {
          return jsonResponse({ code: 404, msg: "not found" }, 404);
        }
        const body = JSON.parse(String(init?.body || "{}"));
        const pageSize = Number(parsedUrl.searchParams.get("page_size") || "50");
        const pageToken = parsedUrl.searchParams.get("page_token") || "0";
        searchCalls.push({ pageSize, pageToken, body });

        // Simulate view filtering: vewActive has 75 rows; simulate max 30 per server page to force multi-page loop
        const start = Number(pageToken) || 0;
        const effectiveStep = Math.min(pageSize, 30);
        const slice = allRows.slice(start, start + effectiveStep);
        const nextIdx = start + slice.length;
        const hasMore = nextIdx < allRows.length;
        return jsonResponse({
          code: 0,
          data: {
            total: allRows.length,
            has_more: hasMore,
            ...(hasMore ? { page_token: String(nextIdx) } : {}),
            items: slice,
          },
        });
      }
      if (parsedUrl.pathname === "/open-apis/bitable/v1/apps/bascnTodoApp/tables/tblTodo/records" && method === "GET") {
        const viewId = parsedUrl.searchParams.get("view_id");
        const pageSize = Number(parsedUrl.searchParams.get("page_size") || "50");
        legacyGetCalls.push({ viewId, pageSize });
        return jsonResponse({
          code: 0,
          data: {
            total: 2,
            has_more: false,
            items: allRows.slice(0, 2),
          },
        });
      }
      return jsonResponse({ code: 404, msg: "unexpected " + u }, 404);
    };

    const manager = new ConnectorManager({
      store: store.connectors,
      getAgentName: () => agent.name,
      getAgentOrgId: () => org.id,
      ensureChannelRecord: () => {},
      onTriggerPartnerTurn: async () => {},
      onRequestExternalSendApproval: () => {},
      plugins: [createSilentMockPlugin("feishu")],
      fetchImpl: mockFetch,
    });
    await seedFeishuConnector(manager, agent.id);

    // 1. Wiki-wrapped Bitable URL with ?table=tblTodo&view=vewActive auto-paginates ALL 75 rows across 3 pages!
    const fullRes = await manager.readFeishuDocument({
      agentId: agent.id,
      urlOrToken: "https://acme.feishu.cn/wiki/wikcnTodo?table=tblTodo&view=vewActive",
    });
    assert.equal(fullRes.ok, true);
    if (fullRes.ok) {
      assert.equal(fullRes.kind, "bitable");
      assert.equal(fullRes.meta?.activeTableId, "tblTodo");
      assert.equal(fullRes.meta?.activeViewId, "vewActive");
      assert.equal(fullRes.meta?.activeViewName, "进行中视图");
      assert.equal(fullRes.meta?.returnedCount, 75);
      assert.equal(fullRes.meta?.total, 75);
      assert.equal(fullRes.meta?.hasMore, false);
      assert.equal(searchCalls.length, 3, "should auto-paginate across 3 pages to fetch all 75 rows");
      assert.equal(searchCalls[0].body.view_id, "vewActive");
      assert.match(fullRes.content, /已应用视图筛选：进行中视图 \(vewActive\)/);
      assert.match(fullRes.content, /任务 #75/);
      assert.match(fullRes.content, /"执行人":"张三"/);
      assert.equal(fullRes.content.includes("空白列"), false, "empty fields should be omitted");
    }

    // 2. Explicit maxRecords=40 returns 40 rows + nextPageToken="40", and passing pageToken="40" fetches remaining 35 rows!
    const page1 = await manager.readFeishuDocument({
      agentId: agent.id,
      urlOrToken: "https://acme.feishu.cn/base/bascnTodoApp?table=tblTodo&view=vewActive",
      maxRecords: 40,
    });
    assert.equal(page1.ok, true);
    if (page1.ok) {
      assert.equal(page1.meta?.returnedCount, 40);
      assert.equal(page1.meta?.hasMore, true);
      assert.equal(page1.meta?.nextPageToken, "40");
    }
    const page2 = await manager.readFeishuDocument({
      agentId: agent.id,
      urlOrToken: "https://acme.feishu.cn/base/bascnTodoApp?table=tblTodo&view=vewActive",
      pageToken: "40",
      maxRecords: 100,
    });
    assert.equal(page2.ok, true);
    if (page2.ok) {
      assert.equal(page2.meta?.returnedCount, 35);
      assert.equal(page2.meta?.hasMore, false);
      assert.match(page2.content, /任务 #41/);
      assert.match(page2.content, /任务 #75/);
    }

    // 3. Graceful fallback to GET /records?view_id=... when records/search returns 404
    forceSearch404 = true;
    const fallbackRes = await manager.readFeishuDocument({
      agentId: agent.id,
      urlOrToken: "https://acme.feishu.cn/base/bascnTodoApp?table=tblTodo&view=vewActive",
    });
    assert.equal(fallbackRes.ok, true);
    assert.equal(legacyGetCalls.length, 1);
    assert.equal(legacyGetCalls[0].viewId, "vewActive");

    manager.close();
  } finally {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("packaged feishu-liaison skill guides agents to inspect lark-cli auth scopes and initiate same-turn OAuth", () => {
  const skillText = providerExports("feishu").feishuLegacySkills[0].instructions;
  assert.match(skillText, /lark-cli auth scopes/);
  assert.match(skillText, /lark-cli auth login --no-wait --json/);
  assert.match(skillText, /feishu_oauth/);
  assert.match(skillText, /https:\/\/open\.feishu\.cn\/app\/<App ID>\/auth/);
});

test("packaged feishu-liaison skill guides agents to inspect thread context, handle 230027 proactively, and materialize image/file attachments instead of stopping at placeholders", () => {
  const skillText = providerExports("feishu").feishuLegacySkills[0].instructions;
  assert.match(skillText, /当前话题 \/ 被回复的上文消息/);
  assert.match(skillText, /partner_search_channel_history/);
  assert.match(skillText, /attachments\[\]\.artifactId/);
  assert.match(skillText, /artifact_list/);
  assert.match(skillText, /artifact_materialize/);
  assert.match(skillText, /230027/);
  assert.match(skillText, /im:message\.group_msg/);
  assert.match(skillText, /im:message\.group_msg:get_as_user/);
  assert.match(skillText, /senderId/);
  assert.match(skillText, /externalThreadId/);
});

test("classifyFeishuApiError handles IM 230027 with existing-app permission card and user OAuth option", async () => {
  const { classifyFeishuApiError } = providerExports("feishu");
  const guidance = classifyFeishuApiError({
    httpStatus: 400,
    data: { code: 230027, msg: "Lack of necessary permissions" },
    endpointId: "ep_230027",
    appId: "cli_existing_230027",
    apiDomain: "https://open.feishu.cn",
    identityUsed: "bot",
    hasUserOAuth: false,
    requiredScopes: [],
  });
  assert.equal(guidance.reason, "app_scope_missing");
  assert.equal(guidance.code, 230027);
  assert.equal(guidance.canStartUserOAuth, true);
  assert.ok(guidance.missingScopes.includes("im:message.group_msg"));
  assert.ok(guidance.authConsoleUrl?.includes("cli_existing_230027"));
  assert.ok(guidance.cardSnippet?.includes("cli_existing_230027"));
});

test("feishu_bridge_sync is idempotent: skips disk write and approval popup when ~/.lark-cli/config.json already matches", async () => {
  const dir = makeTempDir("keyline-lark-cli-idem-");
  const dataDir = makeTempDir("keyline-lark-cli-idem-db-");
  const store = new AgentStore(dataDir);
  let bridge = null;
  try {
    const configPath = join(dir, ".lark-cli", "config.json");
    const first = syncFeishuConnectorToLarkCli({
      appId: "cli_existing_bot",
      appSecret: "sec_existing_secret",
      domain: "https://open.feishu.cn",
      profileName: "keyline",
      configPath,
    });
    assert.equal(first.ok, true);
    assert.equal(first.alreadySynced, false);

    // Simulate lark-cli adding logged-in users metadata to config.json
    const withUsers = JSON.parse(readFileSync(configPath, "utf8"));
    withUsers.apps[0].users = [{ userOpenId: "ou_owner_1", userName: "张德辉" }];
    writeFileSync(configPath, `${JSON.stringify(withUsers, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    const rawBefore = readFileSync(configPath, "utf8");

    const check = inspectFeishuConnectorLarkCliSync({
      appId: "cli_existing_bot",
      appSecret: "sec_existing_secret",
      domain: "https://open.feishu.cn",
      profileName: "keyline",
      configPath,
    });
    assert.equal(check.alreadySynced, true);
    assert.equal(JSON.stringify(check).includes("sec_existing_secret"), false, "inspect must never expose appSecret");

    // Identical re-sync (both with explicit profileName and omitted profileName) is a no-op
    const second = syncFeishuConnectorToLarkCli({
      appId: "cli_existing_bot",
      appSecret: "sec_existing_secret",
      domain: "https://open.feishu.cn",
      configPath,
    });
    assert.equal(second.ok, true);
    assert.equal(second.alreadySynced, true);
    assert.equal(second.profileName, "keyline");
    assert.equal(readFileSync(configPath, "utf8"), rawBefore, "must not overwrite config.json when already synced");

    // Different secret or different requested profileName must report alreadySynced=false
    const diffSecret = inspectFeishuConnectorLarkCliSync({
      appId: "cli_existing_bot",
      appSecret: "sec_rotated_secret",
      domain: "https://open.feishu.cn",
      profileName: "keyline",
      configPath,
    });
    assert.equal(diffSecret.alreadySynced, false);

    const diffProfile = inspectFeishuConnectorLarkCliSync({
      appId: "cli_existing_bot",
      appSecret: "sec_existing_secret",
      domain: "https://open.feishu.cn",
      profileName: "another-profile",
      configPath,
    });
    assert.equal(diffProfile.alreadySynced, false);

    // End-to-end through LocalMcpBridge with onFeishuBridgeInspect wired
    const org = store.workspace.upsertOrganization({ name: "Idem Org" });
    const partner = store.workspace.upsertAgent({ orgId: org.id, name: "飞书助理", description: "feishu" });
    const manager = new ConnectorManager({
      store: store.connectors,
      getAgentName: () => partner.name,
      getAgentOrgId: () => org.id,
      ensureChannelRecord: () => {},
      onTriggerPartnerTurn: async () => {},
      onRequestExternalSendApproval: () => {},
      plugins: [createSilentMockPlugin("feishu")],
    });
    await seedFeishuConnector(manager, partner.id);

    const approvalRequests = [];
    const bridgeConfigPath = join(dir, ".lark-cli-bridge", "config.json");
    bridge = new LocalMcpBridge(store, {
      hostCall: async () => ({}),
      onTaskCreated: () => {},
      onMailSent: () => {},
      onSubmitReview: () => ({}),
      requestApproval: async (req) => {
        approvalRequests.push(req);
        return "approved";
      },
      listRunningAgentCounts: () => ({}),
      onFeishuDocRead: async () => ({ ok: true }),
      onFeishuBridgeInspect: async (p) => manager.inspectFeishuLarkCliSync({ ...p, configPath: bridgeConfigPath }),
      onFeishuBridgeSync: async (p) => ({
        ok: true,
        larkCli: await manager.syncFeishuToLarkCli({ ...p, configPath: bridgeConfigPath }),
      }),
    });

    const grant = await bridge.issueToken({
      runId: "run-idem",
      channelId: "default",
      agentId: partner.id,
      role: "leader",
      agent: partner,
      taskDir: dataDir,
      cwd: dataDir,
      externalTrustScope: "owner",
    });
    const callSync = async (args) => {
      const res = await fetch(grant.url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${grant.token}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "feishu_bridge_sync", arguments: args } }),
      });
      const json = await res.json();
      return JSON.parse(json.result.content[0].text);
    };

    // 1st call: config does not exist yet -> prompts once and writes
    const res1 = await callSync({ target: "lark_cli", profileName: "keyline" });
    assert.equal(approvalRequests.length, 1);
    assert.equal(res1.larkCli.alreadySynced, false);

    // 2nd call (same profile) and 3rd call (omitted profileName): ZERO extra approval popups
    const res2 = await callSync({ target: "lark_cli", profileName: "keyline" });
    assert.equal(approvalRequests.length, 1, "already-synced lark_cli must not pop approval again");
    assert.equal(res2.larkCli.alreadySynced, true);

    const res3 = await callSync({ target: "lark_cli" });
    assert.equal(approvalRequests.length, 1, "omitted profileName matching existing appId must not pop approval again");
    assert.equal(res3.larkCli.alreadySynced, true);

    // 4th call requesting a profile rename -> prompts again
    const res4 = await callSync({ target: "lark_cli", profileName: "renamed" });
    assert.equal(approvalRequests.length, 2, "changing profile name must still require approval");
    assert.equal(res4.larkCli.alreadySynced, false);
    assert.equal(res4.larkCli.profileName, "renamed");

    manager.close();
  } finally {
    if (bridge) await bridge.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("findExecutableOnPath and inspectLarkCliStatus detect NVM-installed lark-cli sorted by semver descending", () => {
  const fakeHome = makeTempDir("keyline-nvm-home-");
  try {
    const v8Bin = join(fakeHome, ".nvm", "versions", "node", "v8.9.0", "bin");
    const v20Bin = join(fakeHome, ".nvm", "versions", "node", "v20.11.0", "bin");
    const v22Bin = join(fakeHome, ".nvm", "versions", "node", "v22.17.0", "bin");
    mkdirSync(v8Bin, { recursive: true });
    mkdirSync(v20Bin, { recursive: true });
    mkdirSync(v22Bin, { recursive: true });

    const binName = process.platform === "win32" ? "lark-cli.cmd" : "lark-cli";
    const v8Exe = join(v8Bin, binName);
    const v22Exe = join(v22Bin, binName);
    writeFileSync(v8Exe, "#!/bin/sh\necho old\n");
    writeFileSync(v22Exe, "#!/bin/sh\necho new\n");
    if (process.platform !== "win32") {
      chmodSync(v8Exe, 0o755);
      chmodSync(v22Exe, 0o755);
    }

    const found = findExecutableOnPath("lark-cli", { homeDir: fakeHome, pathEnv: "" });
    assert.equal(found, v22Exe, "must prefer v22.17.0 over v8.9.0 under ~/.nvm/versions/node");

    const configPath = join(fakeHome, ".lark-cli", "config.json");
    syncFeishuConnectorToLarkCli({
      appId: "cli_nvm_app",
      appSecret: "sec_nvm_secret",
      profileName: "keyline",
      configPath,
      homeDir: fakeHome,
      pathEnv: "",
    });
    const status = inspectLarkCliStatus("cli_nvm_app", configPath, { homeDir: fakeHome, pathEnv: "" });
    assert.equal(status.installed, true);
    assert.equal(status.path, v22Exe);
    assert.equal(status.configuredForThisApp, true);
    assert.equal(status.profileName, "keyline");
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test("resolveLarkCliWritableDirs exposes ~/.lark-cli and platform token store directory only when configured", () => {
  const fakeHome = makeTempDir("keyline-lark-writable-");
  try {
    // Nothing configured yet -> returns empty list
    assert.deepEqual(
      resolveLarkCliWritableDirs({ homeDir: fakeHome, platform: "darwin", ensureTokenDir: true }),
      [],
    );

    // Once ~/.lark-cli exists -> ensures macOS token store dir and returns both
    const configDir = join(fakeHome, ".lark-cli");
    mkdirSync(configDir, { recursive: true });
    const darwinDirs = resolveLarkCliWritableDirs({ homeDir: fakeHome, platform: "darwin", ensureTokenDir: true });
    const expectedDarwinTokenDir = defaultLarkCliTokenStoreDir({ homeDir: fakeHome, platform: "darwin" });
    assert.equal(expectedDarwinTokenDir, join(fakeHome, "Library", "Application Support", "lark-cli"));
    assert.equal(existsSync(expectedDarwinTokenDir), true);
    assert.deepEqual(darwinDirs, [configDir, expectedDarwinTokenDir]);

    // Linux XDG path check
    const linuxTokenDir = defaultLarkCliTokenStoreDir({
      homeDir: fakeHome,
      platform: "linux",
      xdgConfigHome: join(fakeHome, ".xdg-config"),
    });
    assert.equal(linuxTokenDir, join(fakeHome, ".xdg-config", "lark-cli"));
    const linuxDirs = resolveLarkCliWritableDirs({
      homeDir: fakeHome,
      platform: "linux",
      xdgConfigHome: join(fakeHome, ".xdg-config"),
      ensureTokenDir: true,
    });
    assert.deepEqual(linuxDirs, [configDir, linuxTokenDir]);
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test("packaged feishu-liaison skill prevents redundant feishu_bridge_sync calls and blind member-lookup detours", () => {
  const skillText = providerExports("feishu").feishuLegacySkills[0].instructions;
  assert.match(skillText, /configuredForThisApp:\s*true/);
  assert.match(skillText, /严禁重复调用 `feishu_bridge_sync`/);
  assert.match(skillText, /不要为了 `lark-cli --as user` 盲调 `feishu_oauth`/);
  assert.match(skillText, /严禁联网搜索飞书 API 文档/);
});
