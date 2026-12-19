import type { ConnectorManager } from "../connector-manager.ts";
import type { McpBridgeCallbacks } from "../../mcp/types.ts";
import type { McpServerInput, McpServerRecord } from "../../protocol.ts";
import type { AgentStore } from "../../store.ts";
import type { StagedActionExecutorDeps } from "../../staged-action-executor.ts";
import { validation } from "../../engine-helpers.ts";
import { feishuSlug } from "./feishu-capabilities.ts";
import { buildFeishuActionCardSnippet, buildOfficialLarkMcpConfig } from "./feishu-workspace.ts";

interface LegacyBridge {
  connectors: ConnectorManager;
  workspace: AgentStore["workspace"];
  saveServer(input: McpServerInput): Promise<McpServerRecord>;
  changed(): void;
}

export function feishuLegacyCallbacks({connectors,workspace,saveServer,changed}: LegacyBridge) {
  return {
    onFeishuWorkspaceStatus: async (params) => {
      const base = await connectors.getFeishuWorkspaceStatus(params);
      const mcpServers = workspace.listMcpServers(true);
      const larkMcp = mcpServers.find((s) =>
        s.id === "feishu-lark-mcp"
        || (s.args ?? []).some((arg) => arg.includes("@larksuiteoapi/lark-mcp")),
      );
      const agent = params.agentId ? workspace.findAgent(params.agentId) : undefined;
      const boundToAgent = Boolean(larkMcp && agent?.mcpPolicy?.serverIds?.includes(larkMcp.id));
      return {
        ...base,
        larkMcp: {
          registered: Boolean(larkMcp),
          ...(larkMcp ? { serverId: larkMcp.id, name: larkMcp.name, enabled: larkMcp.enabled } : {}),
          boundToAgent,
        },
      };
    },
    onFeishuDocRead: async (params) => connectors.readFeishuDocument(params),
    onFeishuDocSearch: async (params) => connectors.searchFeishuDocs(params),
    onFeishuWikiList: async (params) => connectors.listFeishuWiki(params),
    onFeishuDriveList: async (params) => connectors.listFeishuDrive(params),
    onFeishuBitableInspect: async (params) => connectors.inspectFeishuBitableSchema(params),
    onFeishuBitableUpdateRecord: async (params) => connectors.updateFeishuBitableRecord(params),
    onFeishuBitableCreateRecord: async (params) => connectors.createFeishuBitableRecord(params),
    onFeishuDocComment: async (params) => connectors.createFeishuDocComment(params),
    onFeishuOAuthBegin: async (params) => connectors.beginFeishuUserOAuth(params),
    onFeishuOAuthPoll: async ({ sessionId }) => {
      const res = await connectors.pollFeishuUserOAuth(sessionId);
      if (res.status === "success") {
        changed();
      }
      return res;
    },
    onFeishuBridgeInspect: async (params) => connectors.inspectFeishuLarkCliSync({
      agentId: params.agentId,
      ...(params.endpointId ? { endpointId: params.endpointId } : {}),
      ...(params.profileName ? { profileName: params.profileName } : {}),
    }),
    onFeishuBridgeSync: async (params) => {
      const creds = await connectors.getFeishuBridgeCredentials({
        agentId: params.agentId,
        ...(params.endpointId ? { endpointId: params.endpointId } : {}),
      });
      if (!creds) {
        throw new Error("当前尚未接入任何飞书机器人连接器，请先接入飞书后再进行 CLI / MCP 联动。");
      }
      const results: Record<string, unknown> = {
        ok: true,
        reusedExistingBot: true,
        endpointId: creds.endpointId,
        appId: creds.appId,
        domain: creds.domain,
      };
      if (params.target === "lark_cli" || params.target === "both") {
        const larkCliRes = await connectors.syncFeishuToLarkCli({
          agentId: params.agentId,
          endpointId: creds.endpointId,
          ...(params.profileName ? { profileName: params.profileName } : {}),
        });
        results.larkCli = larkCliRes;
        if (params.target === "lark_cli" && larkCliRes.alreadySynced) {
          results.alreadySynced = true;
        }
      }
      if (params.target === "lark_mcp" || params.target === "both") {
        const mcpDraft = buildOfficialLarkMcpConfig({
          appId: creds.appId,
          appSecret: creds.appSecret,
          domain: creds.domain,
        });
        const savedMcp = await saveServer(mcpDraft);
        const targetAgentId = params.bindToAgentId || params.agentId;
        const targetAgent = workspace.findAgent(targetAgentId);
        let bound = false;
        if (targetAgent) {
          const existingIds = targetAgent.mcpPolicy?.serverIds ?? [];
          const nextIds = existingIds.includes(savedMcp.id) ? existingIds : [...existingIds, savedMcp.id];
          workspace.upsertAgent({
            id: targetAgent.id,
            orgId: targetAgent.orgId,
            name: targetAgent.name,
            mcpPolicy: {
              ...targetAgent.mcpPolicy,
              serverIds: nextIds,
            },
          });
          bound = true;
          changed();
        }
        results.larkMcp = {
          serverId: savedMcp.id,
          name: savedMcp.name,
          command: savedMcp.command,
          args: savedMcp.args,
          boundToAgentId: bound ? targetAgentId : undefined,
          note: "已复用现有飞书机器人 App ID，并将 App Secret 加密存入 Keyline 钥匙串；下一轮对话即可直接调用官方飞书 MCP 工具。",
        };
        results.cardSnippet = buildFeishuActionCardSnippet({
          title: `已复用现有机器人挂载飞书官方 MCP（${creds.appId}）`,
          description: "凭证已自动从钥匙串同步，无需新建机器人。可在伙伴配置中查看或调整 MCP 绑定。",
          badge: "已联动",
          actions: [
            { label: "查看伙伴配置", href: `keyline://agent/${targetAgentId}/config`, tone: "primary" },
          ],
        });
      }
      return results;
    },
  } satisfies Partial<McpBridgeCallbacks>;
}

export function feishuSignalCallbacks(connectors: ConnectorManager) {
  return {
    listFeishuBitableRecords: connectors.listFeishuBitableRecords.bind(connectors),
  };
}

export function feishuStagedCallbacks(connectors: ConnectorManager) {
  return {
    updateFeishuBitableRecord: async (params) => {
      const res = await connectors.updateFeishuBitableRecord(params);
      if (!res.ok) return { ok: false, error: res.guidance.message };
      return { ok: true, fields: res.fields, recordUrl: res.recordUrl };
    },
    createFeishuBitableRecord: async (params) => {
      const res = await connectors.createFeishuBitableRecord(params);
      if (!res.ok) return { ok: false, error: res.guidance.message };
      return { ok: true, recordId: res.recordId, fields: res.fields, recordUrl: res.recordUrl };
    },
    createFeishuDocComment: async (params) => {
      const res = await connectors.createFeishuDocComment(params);
      if (!res.ok) return { ok: false, error: res.guidance.message };
      return { ok: true, commentId: res.commentId };
    },
  } satisfies Partial<StagedActionExecutorDeps>;
}

// Existing local workbench requests keep their protocol and credential flow.
export const feishuLegacyRpc = {
  slug: feishuSlug,
  methods: ["feishu_oauth_begin", "feishu_oauth_poll", "feishu_workspace_status", "feishu_bitable_inspect", "feishu_bitable_records", "feishu_bitable_update_record", "feishu_bitable_create_record", "feishu_doc_comment"],
  setupMethods: ["feishu_oauth_begin", "feishu_oauth_poll", "feishu_workspace_status"],
  call(connectors: ConnectorManager, method:string, args:Record<string,unknown>, changed:()=>void) {
    switch (method) {
      case "feishu_oauth_begin": {
        const agentId = typeof args.agentId === "string" && args.agentId.trim() ? args.agentId.trim() : undefined;
        const endpointId = typeof args.endpointId === "string" && args.endpointId.trim() ? args.endpointId.trim() : undefined;
        const scopes = Array.isArray(args.scopes)
          ? args.scopes.map((s) => String(s).trim()).filter(Boolean)
          : undefined;
        return connectors.beginFeishuUserOAuth({
          ...(agentId ? { agentId } : {}),
          ...(endpointId ? { endpointId } : {}),
          ...(scopes?.length ? { scopes } : {}),
          includeDefaultDocScopes: args.includeDefaultDocScopes !== false,
        });
      }
      case "feishu_oauth_poll": {
        const sessionId = validation(args.sessionId, "飞书授权会话标识", 120);
        return connectors.pollFeishuUserOAuth(sessionId).then((res) => {
          if (res.status === "success") {
            changed();
          }
          return res;
        });
      }
      case "feishu_workspace_status": {
        const agentId = typeof args.agentId === "string" && args.agentId.trim() ? args.agentId.trim() : undefined;
        const endpointId = typeof args.endpointId === "string" && args.endpointId.trim() ? args.endpointId.trim() : undefined;
        return connectors.getFeishuWorkspaceStatus({
          ...(agentId ? { agentId } : {}),
          ...(endpointId ? { endpointId } : {}),
        });
      }
      case "feishu_bitable_inspect": {
        const urlOrToken = validation(args.urlOrToken, "多维表格链接或 Token", 2_048);
        return connectors.inspectFeishuBitableSchema({
          urlOrToken,
          ...(typeof args.endpointId === "string" && args.endpointId.trim() ? { endpointId: args.endpointId.trim() } : {}),
          ...(typeof args.agentId === "string" && args.agentId.trim() ? { agentId: args.agentId.trim() } : {}),
          ...(typeof args.tableId === "string" && args.tableId.trim() ? { tableId: args.tableId.trim() } : {}),
          ...(typeof args.viewId === "string" && args.viewId.trim() ? { viewId: args.viewId.trim() } : {}),
          ...(typeof args.sampleCount === "number" ? { sampleCount: args.sampleCount } : {}),
        });
      }
      case "feishu_bitable_records": {
        const urlOrToken = validation(args.urlOrToken, "多维表格链接或 Token", 2_048);
        return connectors.listFeishuBitableRecords({
          urlOrToken,
          ...(typeof args.endpointId === "string" && args.endpointId.trim() ? { endpointId: args.endpointId.trim() } : {}),
          ...(typeof args.agentId === "string" && args.agentId.trim() ? { agentId: args.agentId.trim() } : {}),
          ...(typeof args.tableId === "string" && args.tableId.trim() ? { tableId: args.tableId.trim() } : {}),
          ...(typeof args.viewId === "string" && args.viewId.trim() ? { viewId: args.viewId.trim() } : {}),
          ...(Array.isArray(args.fieldNames) ? { fieldNames: args.fieldNames.filter((s): s is string => typeof s === "string") } : {}),
          ...(args.filter && typeof args.filter === "object" ? { filter: args.filter as Record<string, unknown> } : {}),
          ...(typeof args.maxRecords === "number" ? { maxRecords: args.maxRecords } : {}),
        });
      }
      case "feishu_bitable_update_record": {
        const urlOrToken = validation(args.urlOrToken, "多维表格链接或 Token", 2_048);
        const recordId = validation(args.recordId, "记录标识", 128);
        const fields = args.fields && typeof args.fields === "object" && !Array.isArray(args.fields)
          ? (args.fields as Record<string, unknown>)
          : {};
        return connectors.updateFeishuBitableRecord({
          urlOrToken,
          recordId,
          fields,
          ...(typeof args.endpointId === "string" && args.endpointId.trim() ? { endpointId: args.endpointId.trim() } : {}),
          ...(typeof args.agentId === "string" && args.agentId.trim() ? { agentId: args.agentId.trim() } : {}),
          ...(typeof args.tableId === "string" && args.tableId.trim() ? { tableId: args.tableId.trim() } : {}),
        });
      }
      case "feishu_bitable_create_record": {
        const urlOrToken = validation(args.urlOrToken, "多维表格链接或 Token", 2_048);
        const fields = args.fields && typeof args.fields === "object" && !Array.isArray(args.fields)
          ? (args.fields as Record<string, unknown>)
          : {};
        return connectors.createFeishuBitableRecord({
          urlOrToken,
          fields,
          ...(typeof args.endpointId === "string" && args.endpointId.trim() ? { endpointId: args.endpointId.trim() } : {}),
          ...(typeof args.agentId === "string" && args.agentId.trim() ? { agentId: args.agentId.trim() } : {}),
          ...(typeof args.tableId === "string" && args.tableId.trim() ? { tableId: args.tableId.trim() } : {}),
        });
      }
      case "feishu_doc_comment": {
        const urlOrToken = validation(args.urlOrToken, "文档链接或 Token", 2_048);
        const content = validation(args.content, "评论内容", 10_000);
        return connectors.createFeishuDocComment({
          urlOrToken,
          content,
          ...(typeof args.endpointId === "string" && args.endpointId.trim() ? { endpointId: args.endpointId.trim() } : {}),
          ...(typeof args.agentId === "string" && args.agentId.trim() ? { agentId: args.agentId.trim() } : {}),
        });
      }
    }
  },
};
