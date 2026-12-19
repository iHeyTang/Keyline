import { join } from "node:path";
import { homedir } from "node:os";
import { UNHANDLED_MCP_TOOL, type McpRunGrant, type McpToolContext, type McpToolsetId } from "../../mcp/types.ts";
import type { LegacyToolRegistration } from "./bundled-legacy.ts";
import { feishuSlug } from "./feishu-capabilities.ts";

export const feishuStagedActions: readonly string[] = [
  "feishu_bitable_update", "feishu_bitable_create", "feishu_doc_comment",
];

export const feishuLegacyTools = {
  slug: feishuSlug,
  platform: "feishu",
  stagedActions: feishuStagedActions,
  acceptsTool: (name:string) => name.startsWith("feishu_"),
  register: registerLegacyTools,
  handle: handleLegacyTool,
};

function registerLegacyTools(ctx: McpToolContext, grant: McpRunGrant, unlocked: Set<McpToolsetId>, add: LegacyToolRegistration) {
  const isOwner = (grant.externalTrustScope ?? "owner") === "owner";
  const hot = grant.hotContext ?? {};
  const register: LegacyToolRegistration = (tool, options) => {
    if (grant.agent.executionSafetyMode === "readonly" &&
      ["feishu_bridge_sync", "feishu_bitable_update_record", "feishu_bitable_create_record", "feishu_doc_comment"].includes(tool.name)) return;
    add(tool, options);
  };
  // --- Toolset: feishu ---
  const feishuEndpoints = ctx.store.connectors.listEndpoints("feishu");
  const hasAnyFeishuConnector = feishuEndpoints.length > 0;
  const agentHasFeishuBinding = ctx.store.connectors
    .listPartnerConnectors(grant.agentId)
    .some((r) => r.endpoint.platform === "feishu" && r.binding.enabled);

  if (ctx.callbacks.onFeishuDocRead && hasAnyFeishuConnector && isOwner) {
    const exposeFeishuHot = Boolean(hot.feishu || unlocked.has("feishu"));
    const exposeFeishuAll = unlocked.has("feishu");

    register(
      {
        name: "feishu_doc_read",
        description: "Read a Feishu/Lark doc, Wiki, Sheet, or Bitable via OpenAPI (prefers owner User OAuth, then Bot). Use this for data retrieval. For viewing or opening the original link, use browser_open. Honors URL `?table=&view=` & auto-paginates Bitables; returns structured permission/OAuth guidance on 99991672/99991679/1770032.",
        inputSchema: {
          type: "object",
          properties: {
            urlOrToken: { type: "string" },
            kind: { type: "string", enum: ["auto", "docx", "doc", "wiki", "sheet", "bitable", "file", "folder"] },
            endpointId: { type: "string" },
            authMode: { type: "string", enum: ["auto", "user", "bot"] },
            maxChars: { type: "integer" },
            tableId: { type: "string" },
            viewId: { type: "string" },
            sheetId: { type: "string" },
            range: { type: "string" },
            pageSize: { type: "integer" },
            maxRecords: { type: "integer" },
            pageToken: { type: "string" },
            fieldNames: { type: "array", items: { type: "string" } },
            filter: { type: "object" },
            sort: {
              type: "array",
              items: {
                type: "object",
                properties: { field_name: { type: "string" }, desc: { type: "boolean" } },
                required: ["field_name"],
                additionalProperties: false,
              },
            },
          },
          required: ["urlOrToken"],
          additionalProperties: false,
        },
      },
      { expose: exposeFeishuHot, toolset: "feishu" },
    );

    register(
      {
        name: "feishu_doc_search",
        description: "Search Feishu/Lark cloud docs, wikis, sheets, and bitables by keyword (owner User OAuth).",
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string" },
            docsTypes: { type: "array", items: { type: "string" } },
            count: { type: "integer" },
            offset: { type: "integer" },
            endpointId: { type: "string" },
          },
          required: ["query"],
          additionalProperties: false,
        },
      },
      { expose: exposeFeishuHot, toolset: "feishu" },
    );

    register(
      {
        name: "feishu_wiki_list",
        description: "List Feishu/Lark Wiki spaces (omit `spaceId`) or child nodes inside a space.",
        inputSchema: {
          type: "object",
          properties: {
            spaceId: { type: "string" },
            parentNodeToken: { type: "string" },
            pageSize: { type: "integer" },
            endpointId: { type: "string" },
            authMode: { type: "string", enum: ["auto", "user", "bot"] },
          },
          additionalProperties: false,
        },
      },
      { expose: exposeFeishuHot, toolset: "feishu" },
    );

    register(
      {
        name: "feishu_drive_list",
        description: "List files and folders in Feishu/Lark Drive.",
        inputSchema: {
          type: "object",
          properties: {
            folderToken: { type: "string" },
            pageSize: { type: "integer" },
            endpointId: { type: "string" },
            authMode: { type: "string", enum: ["auto", "user", "bot"] },
          },
          additionalProperties: false,
        },
      },
      { expose: exposeFeishuHot, toolset: "feishu" },
    );

    register(
      {
        name: "feishu_bitable_inspect",
        description: "Inspect a Feishu Bitable (or Wiki-embedded Bitable) URL/token to retrieve its tables, views, field names/types/options, and sample records.",
        inputSchema: {
          type: "object",
          properties: {
            urlOrToken: { type: "string" },
            tableId: { type: "string" },
            viewId: { type: "string" },
            sampleCount: { type: "integer" },
            endpointId: { type: "string" },
            authMode: { type: "string", enum: ["auto", "user", "bot"] },
          },
          required: ["urlOrToken"],
          additionalProperties: false,
        },
      },
      { expose: exposeFeishuHot, toolset: "feishu" },
    );

    register(
      {
        name: "feishu_bitable_update_record",
        description: "Update fields of a Feishu Bitable record. Pass `stageForReview: true` (recommended for autonomous tasks) to stage the update in the owner's review queue instead of mutating Feishu immediately.",
        inputSchema: {
          type: "object",
          properties: {
            urlOrToken: { type: "string" },
            tableId: { type: "string" },
            recordId: { type: "string" },
            fields: { type: "object" },
            endpointId: { type: "string" },
            authMode: { type: "string", enum: ["auto", "user", "bot"] },
            stageForReview: { type: "boolean" },
            stageTitle: { type: "string" },
          },
          required: ["urlOrToken", "recordId", "fields"],
          additionalProperties: false,
        },
      },
      { expose: exposeFeishuAll, toolset: "feishu" },
    );

    register(
      {
        name: "feishu_bitable_create_record",
        description: "Create a new record in a Feishu Bitable. Pass `stageForReview: true` to stage it for owner sign-off instead of writing immediately.",
        inputSchema: {
          type: "object",
          properties: {
            urlOrToken: { type: "string" },
            tableId: { type: "string" },
            fields: { type: "object" },
            endpointId: { type: "string" },
            authMode: { type: "string", enum: ["auto", "user", "bot"] },
            stageForReview: { type: "boolean" },
            stageTitle: { type: "string" },
          },
          required: ["urlOrToken", "fields"],
          additionalProperties: false,
        },
      },
      { expose: exposeFeishuAll, toolset: "feishu" },
    );

    register(
      {
        name: "feishu_doc_comment",
        description: "Post a whole-document comment on a Feishu cloud doc or Wiki page. Pass `stageForReview: true` to stage for human approval.",
        inputSchema: {
          type: "object",
          properties: {
            urlOrToken: { type: "string" },
            content: { type: "string" },
            fileType: { type: "string", enum: ["doc", "docx", "sheet", "file", "slides"] },
            endpointId: { type: "string" },
            authMode: { type: "string", enum: ["auto", "user", "bot"] },
            stageForReview: { type: "boolean" },
          },
          required: ["urlOrToken", "content"],
          additionalProperties: false,
        },
      },
      { expose: exposeFeishuAll, toolset: "feishu" },
    );

    register(
      {
        name: "feishu_workspace_status",
        description: "Inspect existing Feishu connector(s), User OAuth status/scopes, and `lark-cli` / `lark-mcp` linkage (`cli.configuredForThisApp`, `cli.profileName`). Skip `feishu_bridge_sync` when already configured.",
        inputSchema: {
          type: "object",
          properties: { endpointId: { type: "string" } },
          additionalProperties: false,
        },
      },
      { expose: exposeFeishuAll, toolset: "feishu" },
    );

    register(
      {
        name: "feishu_oauth",
        description: "Run Feishu User OAuth 2.0 Device Flow on the EXISTING bot App ID (never creates a new bot): `action='begin'` returns a QR card; `action='poll'` (space retries >=5-10s) saves authorized user tokens.",
        inputSchema: {
          type: "object",
          properties: {
            action: { type: "string", enum: ["begin", "poll"] },
            endpointId: { type: "string" },
            scopes: { type: "array", items: { type: "string" } },
            includeDefaultDocScopes: { type: "boolean" },
            sessionId: { type: "string", description: "Required when action='poll'." },
          },
          required: ["action"],
          additionalProperties: false,
        },
      },
      { expose: exposeFeishuAll, toolset: "feishu" },
    );

    register(
      {
        name: "feishu_bridge_sync",
        description: "Reuse existing Feishu connector credentials from Keychain to sync `~/.lark-cli/config.json` (`lark_cli`) and/or register `@larksuiteoapi/lark-mcp` (`lark_mcp`). Only call when `feishu_workspace_status` shows not yet configured.",
        inputSchema: {
          type: "object",
          properties: {
            target: { type: "string", enum: ["lark_cli", "lark_mcp", "both"] },
            endpointId: { type: "string" },
            profileName: { type: "string" },
            bindToAgentId: { type: "string" },
          },
          required: ["target"],
          additionalProperties: false,
        },
      },
      { expose: exposeFeishuAll, toolset: "feishu" },
    );
  } else if (ctx.callbacks.onFeishuDocRead && agentHasFeishuBinding && !isOwner) {
    // External colleague chats: always mount strictly bot-scoped read-only feishu_doc_read
    register(
      {
        name: "feishu_doc_read",
        description: "Read a Feishu/Lark doc, Wiki, Sheet, or Bitable explicitly shared with this bot (strictly Bot identity; never accesses owner's private docs).",
        inputSchema: {
          type: "object",
          properties: {
            urlOrToken: { type: "string" },
            kind: { type: "string", enum: ["auto", "docx", "doc", "wiki", "sheet", "bitable"] },
            maxChars: { type: "integer" },
            tableId: { type: "string" },
            viewId: { type: "string" },
            sheetId: { type: "string" },
            range: { type: "string" },
            pageSize: { type: "integer" },
            maxRecords: { type: "integer" },
            pageToken: { type: "string" },
            fieldNames: { type: "array", items: { type: "string" } },
          },
          required: ["urlOrToken"],
          additionalProperties: false,
        },
      },
      { expose: true },
    );
  }
}

async function handleLegacyTool(ctx: McpToolContext, grant: McpRunGrant, name:string, args: Record<string,unknown>) {
  const ws = ctx.store.workspace;
  switch (name) {
    case "feishu_workspace_status": {
      if ((grant.externalTrustScope ?? "owner") !== "owner") {
        throw new Error("仅主人会话可查询飞书工作区与授权状态。");
      }
      if (!ctx.callbacks.onFeishuWorkspaceStatus) {
        throw new Error("当前运行时未启用飞书工作区状态查询回调。");
      }
      const endpointId = typeof args.endpointId === "string" && args.endpointId.trim() ? args.endpointId.trim() : undefined;
      return ctx.callbacks.onFeishuWorkspaceStatus({
        agentId: grant.agentId,
        ...(endpointId ? { endpointId } : {}),
      });
    }

    case "feishu_doc_read": {
      if (!ctx.callbacks.onFeishuDocRead) {
        throw new Error("当前运行时未启用飞书文档读取能力。");
      }
      const urlOrToken = String(args.urlOrToken ?? "").trim();
      if (!urlOrToken) throw new Error("请提供飞书文档或知识库链接 / token（urlOrToken）。");
      const isOwner = (grant.externalTrustScope ?? "owner") === "owner";
      const kind = typeof args.kind === "string" && ["auto", "docx", "doc", "wiki", "sheet", "bitable", "file", "folder"].includes(args.kind)
        ? (args.kind as "auto" | "docx" | "doc" | "wiki" | "sheet" | "bitable" | "file" | "folder")
        : "auto";
      const endpointId = isOwner && typeof args.endpointId === "string" && args.endpointId.trim()
        ? args.endpointId.trim()
        : grant.externalLink?.platform === "feishu" ? grant.externalLink.endpointId : undefined;
      const authMode = isOwner && (args.authMode === "auto" || args.authMode === "user" || args.authMode === "bot")
        ? args.authMode
        : (isOwner ? "auto" : "bot");
      const maxChars = typeof args.maxChars === "number" && Number.isFinite(args.maxChars) ? Math.floor(args.maxChars) : undefined;
      const tableId = typeof args.tableId === "string" && args.tableId.trim() ? args.tableId.trim() : undefined;
      const viewId = typeof args.viewId === "string" && args.viewId.trim() ? args.viewId.trim() : undefined;
      const sheetId = typeof args.sheetId === "string" && args.sheetId.trim() ? args.sheetId.trim() : undefined;
      const range = typeof args.range === "string" && args.range.trim() ? args.range.trim() : undefined;
      const pageSize = typeof args.pageSize === "number" && Number.isFinite(args.pageSize) ? Math.floor(args.pageSize) : undefined;
      const maxRecords = typeof args.maxRecords === "number" && Number.isFinite(args.maxRecords) ? Math.floor(args.maxRecords) : undefined;
      const pageToken = typeof args.pageToken === "string" && args.pageToken.trim() ? args.pageToken.trim() : undefined;
      const fieldNames = Array.isArray(args.fieldNames)
        ? args.fieldNames.map((f) => String(f).trim()).filter(Boolean)
        : undefined;
      const filter = isOwner && args.filter && typeof args.filter === "object" && !Array.isArray(args.filter)
        ? (args.filter as Record<string, unknown>)
        : undefined;
      const sort = isOwner && Array.isArray(args.sort)
        ? args.sort
            .filter((s): s is Record<string, unknown> => Boolean(s) && typeof s === "object" && !Array.isArray(s))
            .map((s) => ({
              field_name: String(s.field_name ?? "").trim(),
              ...(typeof s.desc === "boolean" ? { desc: s.desc } : {}),
            }))
            .filter((s) => Boolean(s.field_name))
        : undefined;
      return ctx.callbacks.onFeishuDocRead({
        agentId: grant.agentId,
        ...(endpointId ? { endpointId } : {}),
        urlOrToken,
        kind,
        authMode,
        ...(maxChars ? { maxChars } : {}),
        ...(tableId ? { tableId } : {}),
        ...(viewId ? { viewId } : {}),
        ...(sheetId ? { sheetId } : {}),
        ...(range ? { range } : {}),
        ...(pageSize ? { pageSize } : {}),
        ...(maxRecords ? { maxRecords } : {}),
        ...(pageToken ? { pageToken } : {}),
        ...(fieldNames?.length ? { fieldNames } : {}),
        ...(filter ? { filter } : {}),
        ...(sort?.length ? { sort } : {}),
        allowUserIdentity: isOwner,
      });
    }

    case "feishu_doc_search": {
      if ((grant.externalTrustScope ?? "owner") !== "owner") {
        throw new Error("仅主人会话可搜索个人飞书云文档。");
      }
      if (!ctx.callbacks.onFeishuDocSearch) {
        throw new Error("当前运行时未启用飞书文档搜索能力。");
      }
      const query = String(args.query ?? "").trim();
      if (!query) throw new Error("请提供搜索关键词（query）。");
      const endpointId = typeof args.endpointId === "string" && args.endpointId.trim() ? args.endpointId.trim() : undefined;
      const docsTypes = Array.isArray(args.docsTypes) ? args.docsTypes.map(String).filter(Boolean) : undefined;
      const count = typeof args.count === "number" && Number.isFinite(args.count) ? Math.floor(args.count) : undefined;
      const offset = typeof args.offset === "number" && Number.isFinite(args.offset) ? Math.floor(args.offset) : undefined;
      return ctx.callbacks.onFeishuDocSearch({
        agentId: grant.agentId,
        ...(endpointId ? { endpointId } : {}),
        query,
        ...(docsTypes?.length ? { docsTypes } : {}),
        ...(count !== undefined ? { count } : {}),
        ...(offset !== undefined ? { offset } : {}),
      });
    }

    case "feishu_wiki_list": {
      if ((grant.externalTrustScope ?? "owner") !== "owner") {
        throw new Error("仅主人会话可浏览飞书知识库空间。");
      }
      if (!ctx.callbacks.onFeishuWikiList) {
        throw new Error("当前运行时未启用飞书知识库浏览能力。");
      }
      const endpointId = typeof args.endpointId === "string" && args.endpointId.trim() ? args.endpointId.trim() : undefined;
      const spaceId = typeof args.spaceId === "string" && args.spaceId.trim() ? args.spaceId.trim() : undefined;
      const parentNodeToken = typeof args.parentNodeToken === "string" && args.parentNodeToken.trim() ? args.parentNodeToken.trim() : undefined;
      const pageSize = typeof args.pageSize === "number" && Number.isFinite(args.pageSize) ? Math.floor(args.pageSize) : undefined;
      const authMode = args.authMode === "auto" || args.authMode === "user" || args.authMode === "bot" ? args.authMode : "auto";
      return ctx.callbacks.onFeishuWikiList({
        agentId: grant.agentId,
        ...(endpointId ? { endpointId } : {}),
        ...(spaceId ? { spaceId } : {}),
        ...(parentNodeToken ? { parentNodeToken } : {}),
        ...(pageSize !== undefined ? { pageSize } : {}),
        authMode,
      });
    }

    case "feishu_drive_list": {
      if ((grant.externalTrustScope ?? "owner") !== "owner") {
        throw new Error("仅主人会话可浏览飞书云盘目录。");
      }
      if (!ctx.callbacks.onFeishuDriveList) {
        throw new Error("当前运行时未启用飞书云盘浏览能力。");
      }
      const endpointId = typeof args.endpointId === "string" && args.endpointId.trim() ? args.endpointId.trim() : undefined;
      const folderToken = typeof args.folderToken === "string" && args.folderToken.trim() ? args.folderToken.trim() : undefined;
      const pageSize = typeof args.pageSize === "number" && Number.isFinite(args.pageSize) ? Math.floor(args.pageSize) : undefined;
      const authMode = args.authMode === "auto" || args.authMode === "user" || args.authMode === "bot" ? args.authMode : "auto";
      return ctx.callbacks.onFeishuDriveList({
        agentId: grant.agentId,
        ...(endpointId ? { endpointId } : {}),
        ...(folderToken ? { folderToken } : {}),
        ...(pageSize !== undefined ? { pageSize } : {}),
        authMode,
      });
    }

    case "feishu_bitable_inspect": {
      if ((grant.externalTrustScope ?? "owner") !== "owner") {
        throw new Error("仅主人会话可探测飞书多维表格结构。");
      }
      if (!ctx.callbacks.onFeishuBitableInspect) {
        throw new Error("当前运行时未启用飞书多维表格结构探测能力。");
      }
      const urlOrToken = String(args.urlOrToken ?? "").trim();
      if (!urlOrToken) throw new Error("请提供飞书多维表格链接或 token（urlOrToken）。");
      return ctx.callbacks.onFeishuBitableInspect({
        agentId: grant.agentId,
        ...(typeof args.endpointId === "string" && args.endpointId.trim() ? { endpointId: args.endpointId.trim() } : {}),
        urlOrToken,
        ...(typeof args.tableId === "string" && args.tableId.trim() ? { tableId: args.tableId.trim() } : {}),
        ...(typeof args.viewId === "string" && args.viewId.trim() ? { viewId: args.viewId.trim() } : {}),
        ...(typeof args.sampleCount === "number" ? { sampleCount: Math.floor(args.sampleCount) } : {}),
        authMode: args.authMode === "user" || args.authMode === "bot" ? args.authMode : "auto",
      });
    }

    case "feishu_bitable_update_record": {
      if ((grant.externalTrustScope ?? "owner") !== "owner") {
        throw new Error("仅主人会话可更新飞书多维表格记录。");
      }
      const managed = ctx.callbacks.onLegacyPluginAction?.(name,args,{
        runId:grant.runId,agentId:grant.agentId,channelId:grant.channelId,taskId:grant.taskId,
      });
      if (managed) return managed;
      const urlOrToken = String(args.urlOrToken ?? "").trim();
      const recordId = String(args.recordId ?? "").trim();
      const fields = args.fields && typeof args.fields === "object" && !Array.isArray(args.fields)
        ? (args.fields as Record<string, unknown>)
        : {};
      if (!urlOrToken || !recordId || Object.keys(fields).length === 0) {
        throw new Error("更新飞书表格记录需要 urlOrToken、recordId 和至少一个 fields 字段。");
      }
      const endpointId = typeof args.endpointId === "string" && args.endpointId.trim() ? args.endpointId.trim() : undefined;
      const tableId = typeof args.tableId === "string" && args.tableId.trim() ? args.tableId.trim() : undefined;
      if (args.stageForReview === true) {
        const linked = grant.rootTaskId ? ctx.store.signalFlows.findEntityByLinkedTarget("matter", grant.rootTaskId) : undefined;
        const staged = ctx.store.stagedActions.create({
          ...(grant.agent.orgId ? { orgId: grant.agent.orgId } : {}),
          ...(grant.rootTaskId ? { matterId: grant.rootTaskId } : {}),
          ...(linked?.flowId ? { flowId: linked.flowId } : {}),
          ...(linked ? { signalSourceId: linked.sourceId, signalEntityKey: linked.entityKey } : {}),
          agentId: grant.agentId,
          actionType: "feishu_bitable_update",
          title: typeof args.stageTitle === "string" && args.stageTitle.trim()
            ? args.stageTitle.trim()
            : `更新飞书表格记录 ${recordId.slice(0, 12)}`,
          summary: `拟更新字段：${Object.entries(fields).map(([k, v]) => `${k}=${String(v)}`).join("，").slice(0, 180)}`,
          params: {
            urlOrToken,
            ...(tableId ? { tableId } : {}),
            recordId,
            fields,
            ...(endpointId ? { endpointId } : {}),
          },
          ...(linked?.sourceUrl ? { originUrl: linked.sourceUrl } : {}),
        });
        ctx.callbacks.onStagedActionsChanged?.();
        return {
          staged: true,
          actionId: staged.id,
          message: "飞书表格更新已暂存到待确认动作清单，无需停下等待，请继续完成交付。",
        };
      }
      if (!ctx.callbacks.onFeishuBitableUpdateRecord) {
        throw new Error("当前运行时未启用飞书多维表格写入能力。");
      }
      return ctx.callbacks.onFeishuBitableUpdateRecord({
        agentId: grant.agentId,
        ...(endpointId ? { endpointId } : {}),
        urlOrToken,
        ...(tableId ? { tableId } : {}),
        recordId,
        fields,
        authMode: args.authMode === "user" || args.authMode === "bot" ? args.authMode : "auto",
      });
    }

    case "feishu_bitable_create_record": {
      if ((grant.externalTrustScope ?? "owner") !== "owner") {
        throw new Error("仅主人会话可新增飞书多维表格记录。");
      }
      const urlOrToken = String(args.urlOrToken ?? "").trim();
      const fields = args.fields && typeof args.fields === "object" && !Array.isArray(args.fields)
        ? (args.fields as Record<string, unknown>)
        : {};
      if (!urlOrToken || Object.keys(fields).length === 0) {
        throw new Error("新增飞书表格记录需要 urlOrToken 和 fields 字段。");
      }
      const endpointId = typeof args.endpointId === "string" && args.endpointId.trim() ? args.endpointId.trim() : undefined;
      const tableId = typeof args.tableId === "string" && args.tableId.trim() ? args.tableId.trim() : undefined;
      if (args.stageForReview === true) {
        const staged = ctx.store.stagedActions.create({
          ...(grant.agent.orgId ? { orgId: grant.agent.orgId } : {}),
          ...(grant.rootTaskId ? { matterId: grant.rootTaskId } : {}),
          agentId: grant.agentId,
          actionType: "feishu_bitable_create",
          title: typeof args.stageTitle === "string" && args.stageTitle.trim() ? args.stageTitle.trim() : "新增飞书表格记录",
          summary: `拟写入字段：${Object.entries(fields).map(([k, v]) => `${k}=${String(v)}`).join("，").slice(0, 180)}`,
          params: { urlOrToken, ...(tableId ? { tableId } : {}), fields, ...(endpointId ? { endpointId } : {}) },
        });
        ctx.callbacks.onStagedActionsChanged?.();
        return { staged: true, actionId: staged.id, message: "飞书表格新增已暂存到待确认动作清单。" };
      }
      if (!ctx.callbacks.onFeishuBitableCreateRecord) {
        throw new Error("当前运行时未启用飞书多维表格写入能力。");
      }
      return ctx.callbacks.onFeishuBitableCreateRecord({
        agentId: grant.agentId,
        ...(endpointId ? { endpointId } : {}),
        urlOrToken,
        ...(tableId ? { tableId } : {}),
        fields,
        authMode: args.authMode === "user" || args.authMode === "bot" ? args.authMode : "auto",
      });
    }

    case "feishu_doc_comment": {
      if ((grant.externalTrustScope ?? "owner") !== "owner") {
        throw new Error("仅主人会话可发表飞书文档评论。");
      }
      const urlOrToken = String(args.urlOrToken ?? "").trim();
      const content = String(args.content ?? "").trim();
      if (!urlOrToken || !content) throw new Error("需要提供 urlOrToken 和 content。");
      const endpointId = typeof args.endpointId === "string" && args.endpointId.trim() ? args.endpointId.trim() : undefined;
      const fileType = typeof args.fileType === "string" ? (args.fileType as "doc" | "docx" | "sheet" | "file" | "slides") : undefined;
      if (args.stageForReview === true) {
        const staged = ctx.store.stagedActions.create({
          ...(grant.agent.orgId ? { orgId: grant.agent.orgId } : {}),
          ...(grant.rootTaskId ? { matterId: grant.rootTaskId } : {}),
          agentId: grant.agentId,
          actionType: "feishu_doc_comment",
          title: "发表飞书文档评论",
          summary: content.slice(0, 180),
          params: { urlOrToken, content, ...(fileType ? { fileType } : {}), ...(endpointId ? { endpointId } : {}) },
        });
        ctx.callbacks.onStagedActionsChanged?.();
        return { staged: true, actionId: staged.id, message: "飞书文档评论已暂存到待确认动作清单。" };
      }
      if (!ctx.callbacks.onFeishuDocComment) {
        throw new Error("当前运行时未启用飞书文档评论能力。");
      }
      return ctx.callbacks.onFeishuDocComment({
        agentId: grant.agentId,
        ...(endpointId ? { endpointId } : {}),
        urlOrToken,
        ...(fileType ? { fileType } : {}),
        content,
        authMode: args.authMode === "user" || args.authMode === "bot" ? args.authMode : "auto",
      });
    }

    case "feishu_oauth_begin": {
      if ((grant.externalTrustScope ?? "owner") !== "owner") {
        throw new Error("仅主人会话可发起飞书个人身份授权。");
      }
      if (!ctx.callbacks.onFeishuOAuthBegin) {
        throw new Error("当前运行时未启用飞书个人身份扫码授权回调。");
      }
      const endpointId = typeof args.endpointId === "string" && args.endpointId.trim() ? args.endpointId.trim() : undefined;
      const scopes = Array.isArray(args.scopes) ? args.scopes.map(String).map((s) => s.trim()).filter(Boolean) : undefined;
      const includeDefaultDocScopes = args.includeDefaultDocScopes !== false;
      const raw = await ctx.callbacks.onFeishuOAuthBegin({
        agentId: grant.agentId,
        ...(endpointId ? { endpointId } : {}),
        ...(scopes?.length ? { scopes } : {}),
        includeDefaultDocScopes,
      }) as
        | {
            ok: true;
            sessionId: string;
            endpointId: string;
            appId: string;
            isLark: boolean;
            verificationUri: string;
            userCode?: string;
            scopes: string[];
            expiresInSeconds: number;
            intervalSeconds: number;
            agentId?: string;
            agentName?: string;
            endpointLabel?: string;
          }
        | { ok: false; guidance: Record<string, unknown> };

      if (!raw || raw.ok !== true) {
        return raw;
      }

      const expiresInSeconds = typeof raw.expiresInSeconds === "number" && raw.expiresInSeconds > 0
        ? raw.expiresInSeconds
        : 240;
      const expiresAt = Date.now() + expiresInSeconds * 1000;
      const platformName = raw.isLark ? "Lark" : "飞书";
      const targetAgentId = raw.agentId || grant.agentId;
      const targetAgentName = raw.agentName || grant.agent.name;
      const keylineCard: Record<string, unknown> = {
        type: "connector_qr",
        flow: "feishu_user_oauth",
        platform: "feishu",
        sessionId: raw.sessionId,
        endpointId: raw.endpointId,
        verificationUri: raw.verificationUri,
        agentId: targetAgentId,
        agentName: targetAgentName,
        title: `扫码授权${platformName}个人文档权限`,
        description: `复用现有机器人（${raw.appId}），手机${platformName}扫码确认后即可读取与搜索你有权查看的文档、知识库与云盘，无需新建机器人。`,
        expiresAt,
        feishuRegion: raw.isLark ? "lark" : "feishu",
        scopes: raw.scopes,
        ...(raw.userCode ? { userCode: raw.userCode } : {}),
        ...(raw.endpointLabel ? { label: raw.endpointLabel } : {}),
      };
      const cardSnippet = `\`\`\`keyline-card\n${JSON.stringify(keylineCard)}\n\`\`\``;
      return {
        ...raw,
        expiresAt,
        keylineCard,
        cardSnippet,
        instruction: "请直接将 cardSnippet 原样包含在给用户的回复中，Keyline 会在对话流中直接渲染高清二维码并自动轮询授权状态、完成后自动保存个人授权令牌；切勿新建机器人。",
      };
    }

    case "feishu_oauth_poll": {
      if ((grant.externalTrustScope ?? "owner") !== "owner") {
        throw new Error("仅主人会话可查询飞书个人身份授权状态。");
      }
      if (!ctx.callbacks.onFeishuOAuthPoll) {
        throw new Error("当前运行时未启用飞书个人身份授权轮询回调。");
      }
      const sessionId = String(args.sessionId ?? "").trim();
      if (!sessionId) throw new Error("请提供 sessionId。");
      return ctx.callbacks.onFeishuOAuthPoll({ sessionId });
    }

    case "feishu_bridge_sync": {
      if ((grant.externalTrustScope ?? "owner") !== "owner") {
        throw new Error("仅主人会话可将飞书机器人同步到 CLI 或外部 MCP。");
      }
      if (!ctx.callbacks.onFeishuBridgeSync) {
        throw new Error("当前运行时未启用飞书 CLI / MCP 联动同步回调。");
      }
      const target = args.target === "lark_cli" || args.target === "lark_mcp" || args.target === "both"
        ? args.target
        : null;
      if (!target) throw new Error("target 仅支持 lark_cli、lark_mcp 或 both。");
      const endpointId = typeof args.endpointId === "string" && args.endpointId.trim() ? args.endpointId.trim() : undefined;
      const profileName = typeof args.profileName === "string" && args.profileName.trim() ? args.profileName.trim().slice(0, 64) : undefined;
      const bindToAgentId = typeof args.bindToAgentId === "string" && args.bindToAgentId.trim()
        ? args.bindToAgentId.trim()
        : grant.agentId;

      if (target === "lark_cli" || target === "both") {
        const inspected = ctx.callbacks.onFeishuBridgeInspect
          ? await ctx.callbacks.onFeishuBridgeInspect({
              agentId: grant.agentId,
              ...(endpointId ? { endpointId } : {}),
              ...(profileName ? { profileName } : {}),
            })
          : undefined;
        if (inspected === undefined || (inspected !== null && !inspected.alreadySynced)) {
          const decision = await ctx.callbacks.requestApproval({
            channelId: grant.channelId,
            taskId: grant.taskId,
            runId: grant.runId,
            agentId: grant.agentId,
            actionKind: "extension_write",
            title: target === "both"
              ? "复用现有飞书机器人同步 lark-cli 并挂载官方 MCP"
              : "复用现有飞书机器人写入 ~/.lark-cli/config.json",
            detail: {
              toolName: "feishu_bridge_sync",
              target,
              ...(endpointId ? { endpointId } : {}),
              ...(profileName ? { profileName } : {}),
              bindToAgentId,
              configPath: inspected?.configPath || join(homedir(), ".lark-cli", "config.json"),
              note: "将直接复用 Keyline 钥匙串中已有飞书机器人的 App ID / App Secret 写入仅本人可读的本地配置（0600），不新建机器人。",
            },
          });
          if (decision !== "approved") {
            throw new Error("用户已取消同步飞书配置到 lark-cli。");
          }
        }
      }

      // Permission may have changed while the user was considering approval.
      if (ctx.callbacks.managesProvider?.(feishuSlug,grant.agentId)) {
        throw new Error("当前伙伴已启用插件授权，请重新选择已授权的操作。");
      }
      return ctx.callbacks.onFeishuBridgeSync({
        agentId: grant.agentId,
        target,
        ...(endpointId ? { endpointId } : {}),
        ...(profileName ? { profileName } : {}),
        bindToAgentId,
      });
    }
    default: return UNHANDLED_MCP_TOOL;
  }
}
