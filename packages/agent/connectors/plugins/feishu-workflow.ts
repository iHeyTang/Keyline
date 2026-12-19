import { randomUUID } from "node:crypto";
import type { ExternalSignal, SignalFlowRule, StagedActionRecord } from "../../protocol.ts";
import type { StagedActionExecutorDeps } from "../../staged-action-executor.ts";
import type { FeishuBitableListRecordsResponse } from "./feishu-workspace.ts";
import { feishuSlug } from "./feishu-capabilities.ts";
import { feishuStagedActions } from "./feishu-legacy-mcp.ts";

export interface FeishuSignalDeps {
  listFeishuBitableRecords: (params: {
    endpointId?: string;
    urlOrToken: string;
    tableId?: string;
    viewId?: string;
    fieldNames?: string[];
    filter?: Record<string, unknown>;
    sort?: Array<{ field_name: string; desc?: boolean }>;
    maxRecords?: number;
  }) => Promise<FeishuBitableListRecordsResponse>;
}

export interface FeishuStagedDeps {
  updateFeishuBitableRecord: (params: {
    endpointId?: string;
    agentId?: string;
    urlOrToken: string;
    tableId?: string;
    recordId: string;
    fields: Record<string, unknown>;
  }) => Promise<{ ok: boolean; fields?: Record<string, unknown>; recordUrl?: string; error?: string }>;
  createFeishuBitableRecord: (params: {
    endpointId?: string;
    agentId?: string;
    urlOrToken: string;
    tableId?: string;
    fields: Record<string, unknown>;
  }) => Promise<{ ok: boolean; recordId?: string; fields?: Record<string, unknown>; recordUrl?: string; error?: string }>;
  createFeishuDocComment: (params: {
    endpointId?: string;
    agentId?: string;
    urlOrToken: string;
    fileType?: "doc" | "docx" | "sheet" | "file" | "slides";
    content: string;
  }) => Promise<{ ok: boolean; commentId?: string; error?: string }>;
}

interface RecordHelpers {
  pickRecordTitle(fields: Record<string,unknown>, field?:string):string;
  pickRecordSummary(fields: Record<string,unknown>, field?:string):string;
  computeSignalFingerprint(payload:unknown):string;
  now: number;
}

export function feishuPollInterval(source: SignalFlowRule["source"]) {
  return source.kind === "feishu_bitable" ? source.pollIntervalSec ?? 180 : null;
}

export function pollFeishuSource(flow: SignalFlowRule, deps: FeishuSignalDeps, helpers: RecordHelpers) {
  const src = flow.source;
  if (src.kind !== "feishu_bitable") return;
  const { pickRecordTitle, pickRecordSummary, computeSignalFingerprint, now } = helpers;
  return (async () => {
    const res = await deps.listFeishuBitableRecords({
      ...(src.endpointId ? { endpointId: src.endpointId } : {}),
      urlOrToken: src.urlOrToken,
      ...(src.tableId ? { tableId: src.tableId } : {}),
      ...(src.viewId ? { viewId: src.viewId } : {}),
      ...(src.fieldNames?.length ? { fieldNames: src.fieldNames } : {}),
      ...(src.filter ? { filter: src.filter } : {}),
      ...(src.sort?.length ? { sort: src.sort } : {}),
      maxRecords: src.maxRecords ?? 200,
    });
    if (!res.ok) {
      return { signals: [], error: res.guidance.message || "读取飞书多维表格失败" };
    }
    const fieldSet = new Set<string>();
    const signals: ExternalSignal[] = res.records.map((rec) => {
      for (const k of Object.keys(rec.fields)) fieldSet.add(k);
      const entityKey = `feishu:bitable:${res.appToken}:${res.tableId}:${rec.recordId}`;
      const title = pickRecordTitle(rec.fields, src.titleField);
      const summary = pickRecordSummary(rec.fields, src.summaryField);
      return {
        id: `sig:${randomUUID()}`,
        sourceKind: "feishu_bitable",
        sourceId: flow.id,
        entityKey,
        fingerprint: computeSignalFingerprint(rec.fields),
        eventType: "triggered",
        title,
        summary,
        ...(rec.recordUrl || res.url ? { url: rec.recordUrl ?? res.url } : {}),
        payload: {
          recordId: rec.recordId,
          appToken: res.appToken,
          tableId: res.tableId,
          tableName: res.tableName ?? "",
          bitableTitle: res.title ?? "",
          fields: rec.fields,
          ...(rec.createdTime ? { createdTime: rec.createdTime } : {}),
          ...(rec.lastModifiedTime ? { lastModifiedTime: rec.lastModifiedTime } : {}),
        },
        originRef: {
          platform: "feishu",
          endpointId: res.endpointId,
          urlOrToken: src.urlOrToken,
          appToken: res.appToken,
          tableId: res.tableId,
          recordId: rec.recordId,
          ...(rec.recordUrl || res.url ? { url: rec.recordUrl ?? res.url } : {}),
        },
        occurredAt: rec.lastModifiedTime ?? rec.createdTime ?? now,
      };
    });
    return {
      signals,
      schemaHints: {
        fields: [...fieldSet],
        ...(res.title ? { title: res.title } : {}),
        tableId: res.tableId,
      },
    };
  })();
}

interface StagedHelpers {
  asString(value:unknown):string;
  asRecord(value:unknown):Record<string,unknown>;
  computeSignalFingerprint(payload:unknown):string;
}

export function dispatchFeishuAction(
  action: StagedActionRecord, params: Record<string, unknown>, deps: StagedActionExecutorDeps, helpers: StagedHelpers,
) {
  if (!feishuStagedActions.includes(action.actionType)) return;
  if (action.agentId && deps.managesProvider?.(feishuSlug,action.agentId)) {
    throw new Error("此伙伴已使用插件授权，请通过对应的已授权操作重新提交。");
  }
  const { asString, asRecord, computeSignalFingerprint } = helpers;
  return (async () => {
    switch (action.actionType) {
      case "feishu_bitable_update": {
        const urlOrToken = asString(params.urlOrToken) || asString(params.appToken);
        const recordId = asString(params.recordId);
        const fields = asRecord(params.fields);
        if (!urlOrToken || !recordId || Object.keys(fields).length === 0) {
          throw new Error("更新飞书表格需要 urlOrToken/appToken、recordId 和至少一个 fields 字段。");
        }
        const res = await deps.updateFeishuBitableRecord({
          ...(asString(params.endpointId) ? { endpointId: asString(params.endpointId) } : {}),
          ...(action.agentId ? { agentId: action.agentId } : {}),
          urlOrToken,
          ...(asString(params.tableId) ? { tableId: asString(params.tableId) } : {}),
          recordId,
          fields,
        });
        if (!res.ok) throw new Error(res.error || "更新飞书多维表格记录失败。");
        // Self-echo suppression: record updated fields fingerprint in Entity State Ledger!
        if (deps.signalStore && action.signalSourceId && action.signalEntityKey && res.fields) {
          deps.signalStore.recordSelfWrite(
            action.signalSourceId,
            action.signalEntityKey,
            computeSignalFingerprint(res.fields),
          );
        }
        return {
          ok: true,
          recordId,
          ...(res.fields ? { fields: res.fields } : {}),
          ...(res.recordUrl ? { recordUrl: res.recordUrl } : {}),
        };
      }

      case "feishu_bitable_create": {
        const urlOrToken = asString(params.urlOrToken) || asString(params.appToken);
        const fields = asRecord(params.fields);
        if (!urlOrToken || Object.keys(fields).length === 0) {
          throw new Error("新增飞书表格记录需要 urlOrToken/appToken 和 fields 字段。");
        }
        const res = await deps.createFeishuBitableRecord({
          ...(asString(params.endpointId) ? { endpointId: asString(params.endpointId) } : {}),
          ...(action.agentId ? { agentId: action.agentId } : {}),
          urlOrToken,
          ...(asString(params.tableId) ? { tableId: asString(params.tableId) } : {}),
          fields,
        });
        if (!res.ok) throw new Error(res.error || "新增飞书多维表格记录失败。");
        return {
          ok: true,
          ...(res.recordId ? { recordId: res.recordId } : {}),
          ...(res.fields ? { fields: res.fields } : {}),
          ...(res.recordUrl ? { recordUrl: res.recordUrl } : {}),
        };
      }

      case "feishu_doc_comment": {
        const urlOrToken = asString(params.urlOrToken);
        const content = asString(params.content);
        if (!urlOrToken || !content) {
          throw new Error("飞书文档评论需要 urlOrToken 和 content。");
        }
        const rawFt = asString(params.fileType);
        const fileType = (["doc", "docx", "sheet", "file", "slides"] as const).includes(rawFt as never)
          ? (rawFt as "doc" | "docx" | "sheet" | "file" | "slides")
          : undefined;
        const res = await deps.createFeishuDocComment({
          ...(asString(params.endpointId) ? { endpointId: asString(params.endpointId) } : {}),
          ...(action.agentId ? { agentId: action.agentId } : {}),
          urlOrToken,
          ...(fileType ? { fileType } : {}),
          content,
        });
        if (!res.ok) throw new Error(res.error || "发表飞书文档评论失败。");
        return { ok: true, ...(res.commentId ? { commentId: res.commentId } : {}) };
      }
      default: throw new Error("飞书操作不可用。");
    }
  })();
}
