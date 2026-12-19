import type { ConnectorManager } from "../connector-manager.ts";
import type { MicroToolHostApiRuntimeDeps, MicroToolHostMethodSpec } from "../../micro-tool-host-api.ts";
import type { BundledToolHelpers } from "./bundled-micro-tools.ts";

export interface FeishuMicroToolServices {
  feishu?: {
    status: (params: Record<string, unknown>) => Promise<unknown>;
    docRead: (params: Record<string, unknown>) => Promise<unknown>;
    docSearch: (params: Record<string, unknown>) => Promise<unknown>;
    wikiList: (params: Record<string, unknown>) => Promise<unknown>;
    driveList: (params: Record<string, unknown>) => Promise<unknown>;
  };
}

export function feishuMicroToolServices(connectors:ConnectorManager):FeishuMicroToolServices {
  return {
    feishu: {
      status: (params) => connectors.getFeishuWorkspaceStatus(params as unknown as Parameters<ConnectorManager["getFeishuWorkspaceStatus"]>[0]),
      docRead: (params) => connectors.readFeishuDocument(params as unknown as Parameters<ConnectorManager["readFeishuDocument"]>[0]),
      docSearch: (params) => connectors.searchFeishuDocs(params as unknown as Parameters<ConnectorManager["searchFeishuDocs"]>[0]),
      wikiList: (params) => connectors.listFeishuWiki(params as unknown as Parameters<ConnectorManager["listFeishuWiki"]>[0]),
      driveList: (params) => connectors.listFeishuDrive(params as unknown as Parameters<ConnectorManager["listFeishuDrive"]>[0]),
    },
  };
}

const methods: readonly MicroToolHostMethodSpec[] = [
  {
    method: "keyline.feishu.status",
    permission: "keyline:connectors:read",
    kind: "read",
    description: "查询 Keyline 已绑定的飞书工作区与个人授权状态",
  },
  {
    method: "keyline.feishu.docRead",
    permission: "keyline:connectors:read",
    kind: "read",
    description: "复用 Keyline 飞书授权读取云文档/知识库/多维表格/电子表格",
  },
  {
    method: "keyline.feishu.docSearch",
    permission: "keyline:connectors:read",
    kind: "read",
    description: "复用 Keyline 飞书授权搜索云文档",
  },
  {
    method: "keyline.feishu.wikiList",
    permission: "keyline:connectors:read",
    kind: "read",
    description: "复用 Keyline 飞书授权列出知识库空间与节点",
  },
  {
    method: "keyline.feishu.driveList",
    permission: "keyline:connectors:read",
    kind: "read",
    description: "复用 Keyline 飞书授权列出云盘目录内容",
  },
  {
    method: "keyline.feishu.bitableInspect",
    permission: "keyline:connectors:read",
    kind: "read",
    description: "探测飞书多维表格的数据表、视图、字段结构与样本记录",
  },
  {
    method: "keyline.feishu.bitableRecords",
    permission: "keyline:connectors:read",
    kind: "read",
    description: "读取飞书多维表格的结构化记录（用于 0-Token 增量轮询与数据处理）",
  },
  {
    method: "keyline.feishu.bitableUpdate",
    permission: "keyline:connectors:write",
    kind: "write",
    auditCategory: "external_send",
    description: "更新飞书多维表格指定记录的字段",
  },
  {
    method: "keyline.feishu.bitableCreate",
    permission: "keyline:connectors:write",
    kind: "write",
    auditCategory: "external_send",
    description: "在飞书多维表格中新增记录",
  },
  {
    method: "keyline.feishu.docComment",
    permission: "keyline:connectors:write",
    kind: "write",
    auditCategory: "external_send",
    description: "在飞书云文档或知识库页面发表全文评论",
  },
];

async function dispatch(deps:MicroToolHostApiRuntimeDeps, method:string, params:Record<string,unknown>,
  {trimmedString,isPlainObject}:BundledToolHelpers) {
  switch (method) {
    case "keyline.feishu.status": {
      if (!deps.feishu) throw new Error("当前运行环境未挂载飞书工作区桥接。");
      return await deps.feishu.status({
        ...(trimmedString(params.agentId, 120) ? { agentId: trimmedString(params.agentId, 120) } : {}),
        ...(trimmedString(params.endpointId, 120) ? { endpointId: trimmedString(params.endpointId, 120) } : {}),
      });
    }

    case "keyline.feishu.docRead": {
      if (!deps.feishu) throw new Error("当前运行环境未挂载飞书工作区桥接。");
      const urlOrToken = trimmedString(params.urlOrToken ?? params.url ?? params.token, 1_024);
      if (!urlOrToken) throw new Error("请提供飞书文档链接或 token（urlOrToken）。");
      return await deps.feishu.docRead({
        ...params,
        urlOrToken,
        allowUserIdentity: true,
      });
    }

    case "keyline.feishu.docSearch": {
      if (!deps.feishu) throw new Error("当前运行环境未挂载飞书工作区桥接。");
      const query = trimmedString(params.query, 200);
      if (!query) throw new Error("请提供搜索关键词（query）。");
      return await deps.feishu.docSearch({ ...params, query });
    }

    case "keyline.feishu.wikiList": {
      if (!deps.feishu) throw new Error("当前运行环境未挂载飞书工作区桥接。");
      return await deps.feishu.wikiList(params);
    }

    case "keyline.feishu.driveList": {
      if (!deps.feishu) throw new Error("当前运行环境未挂载飞书工作区桥接。");
      return await deps.feishu.driveList(params);
    }

    case "keyline.feishu.bitableInspect": {
      const urlOrToken = trimmedString(params.urlOrToken, 2_048);
      if (!urlOrToken) throw new Error("请提供 urlOrToken。");
      return await deps.callEngine("feishu_bitable_inspect", { ...params, urlOrToken });
    }

    case "keyline.feishu.bitableRecords": {
      const urlOrToken = trimmedString(params.urlOrToken, 2_048);
      if (!urlOrToken) throw new Error("请提供 urlOrToken。");
      return await deps.callEngine("feishu_bitable_records", { ...params, urlOrToken });
    }

    case "keyline.feishu.bitableUpdate": {
      const urlOrToken = trimmedString(params.urlOrToken, 2_048);
      const recordId = trimmedString(params.recordId, 128);
      if (!urlOrToken || !recordId || !isPlainObject(params.fields)) {
        throw new Error("请提供 urlOrToken、recordId 和 fields 对象。");
      }
      return await deps.callEngine("feishu_bitable_update_record", { ...params, urlOrToken, recordId });
    }

    case "keyline.feishu.bitableCreate": {
      const urlOrToken = trimmedString(params.urlOrToken, 2_048);
      if (!urlOrToken || !isPlainObject(params.fields)) {
        throw new Error("请提供 urlOrToken 和 fields 对象。");
      }
      return await deps.callEngine("feishu_bitable_create_record", { ...params, urlOrToken });
    }

    case "keyline.feishu.docComment": {
      const urlOrToken = trimmedString(params.urlOrToken, 2_048);
      const content = trimmedString(params.content, 10_000);
      if (!urlOrToken || !content) throw new Error("请提供 urlOrToken 和 content。");
      return await deps.callEngine("feishu_doc_comment", { ...params, urlOrToken, content });
    }
    default: throw new Error("未知的飞书工作区方法");
  }
}

export const feishuMicroTools = { methods, dispatch };
