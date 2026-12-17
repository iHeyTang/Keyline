import {
  errorMessage,
  type StagedActionBatchResult,
  type StagedActionExecutionResult,
  type StagedActionRecord,
} from "./protocol.ts";
import { computeSignalFingerprint, interpolateSignalParams } from "./signal-flow-engine.ts";
import type { SignalFlowStore } from "./signal-flow-store.ts";
import type { StagedActionStore } from "./staged-action-store.ts";

export interface StagedActionExecutorDeps {
  store: StagedActionStore;
  signalStore?: SignalFlowStore;
  applyWorkspaceDraft: (params: { matterId: string; paths?: string[] }) => Promise<Record<string, unknown>>;
  createWorkspacePr: (params: {
    matterId: string;
    branchName?: string;
    title?: string;
    body?: string;
    baseBranch?: string;
  }) => Promise<{ branchName: string; prUrl: string; prNumber?: number; alreadyExisted?: boolean }>;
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
  sendConnectorReply: (params: {
    endpointId?: string;
    bindingId?: string;
    agentId?: string;
    externalChatId: string;
    text: string;
    replyToMessageId?: string;
    replyContext?: Record<string, unknown>;
  }) => Promise<{ ok: boolean; externalMessageId?: string; error?: string }>;
  commentGitHubIssue: (params: {
    endpointId?: string;
    repo: string;
    issueNumber: number;
    body: string;
  }) => Promise<{ ok: boolean; htmlUrl?: string; error?: string }>;
  writeProjectWiki: (params: {
    projectId: string;
    relativePath: string;
    content: string;
    reason?: string;
    matterId?: string;
  }) => Promise<{ ok: boolean; path?: string; error?: string }>;
  runMicroTool: (params: {
    toolId: string;
    input: Record<string, unknown>;
    projectId?: string;
  }) => Promise<{ output: unknown; outputText: string }>;
  closeMatter?: (matterId: string, note?: string) => Promise<void> | void;
  getMatterSummaryText?: (matterId: string) => string | undefined;
  onStateChanged?: () => void;
}

function asString(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

export class StagedActionExecutor {
  private readonly deps: StagedActionExecutorDeps;

  constructor(deps: StagedActionExecutorDeps) {
    this.deps = deps;
  }

  async executeSingle(
    actionId: string,
    extraContext: Record<string, unknown> = {},
  ): Promise<StagedActionExecutionResult> {
    const action = this.deps.store.get(actionId);
    if (!action) {
      throw new Error(`未找到暂存动作：${actionId}`);
    }
    if (action.status === "executed") {
      return { action, ok: true, output: action.result ?? {} };
    }
    if (action.status === "cancelled") {
      return { action, ok: false, error: "该动作已取消。" };
    }

    const baseCtx: Record<string, unknown> = {
      ...(action.matterId && this.deps.getMatterSummaryText
        ? { summary: this.deps.getMatterSummaryText(action.matterId) ?? "" }
        : {}),
      ...extraContext,
    };
    const resolvedParams = interpolateSignalParams(action.params, baseCtx);
    const startedAt = Date.now();
    this.deps.store.setStatus(action.id, "executing", { error: null }, startedAt);
    this.deps.onStateChanged?.();

    try {
      const output = await this.dispatchAction(action, resolvedParams);
      const finishedAt = Date.now();
      const updated = this.deps.store.setStatus(
        action.id,
        "executed",
        { result: output, error: null, executedAt: finishedAt },
        finishedAt,
      )!;
      this.deps.onStateChanged?.();
      return { action: updated, ok: true, output };
    } catch (err) {
      const msg = errorMessage(err);
      const updated = this.deps.store.setStatus(
        action.id,
        "failed",
        { error: msg },
        Date.now(),
      )!;
      this.deps.onStateChanged?.();
      return { action: updated, ok: false, error: msg };
    }
  }

  async executeBatch(params: {
    actionIds?: string[];
    matterId?: string;
    closeMatterOnSuccess?: boolean;
    closeNote?: string;
    extraContext?: Record<string, unknown>;
  }): Promise<StagedActionBatchResult> {
    let targets: StagedActionRecord[] = [];
    if (Array.isArray(params.actionIds) && params.actionIds.length > 0) {
      for (const id of params.actionIds) {
        const rec = this.deps.store.get(id);
        if (rec && (rec.status === "staged" || rec.status === "failed")) {
          targets.push(rec);
        }
      }
      targets.sort((a, b) => a.orderIndex - b.orderIndex || a.createdAt - b.createdAt);
    } else if (params.matterId) {
      targets = this.deps.store.list({
        matterId: params.matterId,
        status: ["staged", "failed"],
      });
    }

    const accumulatedCtx: Record<string, unknown> = {
      ...(params.matterId && this.deps.getMatterSummaryText
        ? { summary: this.deps.getMatterSummaryText(params.matterId) ?? "" }
        : {}),
      ...(params.extraContext ?? {}),
    };

    const results: StagedActionExecutionResult[] = [];
    let executedCount = 0;
    let failedCount = 0;
    let skippedCount = 0;

    for (const item of targets) {
      if (!params.actionIds && !item.selected) {
        skippedCount += 1;
        continue;
      }
      const res = await this.executeSingle(item.id, accumulatedCtx);
      results.push(res);
      if (res.ok) {
        executedCount += 1;
        if (res.output) {
          if (typeof res.output.prUrl === "string" && res.output.prUrl) {
            accumulatedCtx.prUrl = res.output.prUrl;
          }
          if (typeof res.output.branchName === "string" && res.output.branchName) {
            accumulatedCtx.branchName = res.output.branchName;
          }
          if (typeof res.output.prNumber === "number") {
            accumulatedCtx.prNumber = res.output.prNumber;
          }
          if (typeof res.output.recordUrl === "string" && res.output.recordUrl) {
            accumulatedCtx.recordUrl = res.output.recordUrl;
          }
        }
      } else {
        failedCount += 1;
      }
    }

    let matterClosed = false;
    if (params.closeMatterOnSuccess && failedCount === 0 && params.matterId) {
      if (this.deps.closeMatter) {
        await Promise.resolve(this.deps.closeMatter(params.matterId, params.closeNote));
        matterClosed = true;
      }
      // Mark linked external signal entity as completed
      if (this.deps.signalStore) {
        const linked = this.deps.signalStore.findEntityByLinkedTarget("matter", params.matterId);
        if (linked && linked.status !== "ignored") {
          this.deps.signalStore.setEntityStatus(linked.sourceId, linked.entityKey, "completed");
        }
      }
    }

    this.deps.onStateChanged?.();
    return {
      executedCount,
      failedCount,
      skippedCount,
      results,
      ...(matterClosed ? { matterClosed: true } : {}),
    };
  }

  private async dispatchAction(
    action: StagedActionRecord,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    switch (action.actionType) {
      case "workspace_apply": {
        const matterId = asString(params.matterId) || action.matterId || "";
        if (!matterId) throw new Error("缺少 matterId，无法应用草稿改动。");
        const paths = Array.isArray(params.paths)
          ? params.paths.filter((p): p is string => typeof p === "string" && p.trim().length > 0)
          : undefined;
        return this.deps.applyWorkspaceDraft({ matterId, ...(paths?.length ? { paths } : {}) });
      }

      case "git_create_pr": {
        const matterId = asString(params.matterId) || action.matterId || "";
        if (!matterId) throw new Error("缺少 matterId，无法创建 Pull Request。");
        const pr = await this.deps.createWorkspacePr({
          matterId,
          ...(asString(params.branchName) ? { branchName: asString(params.branchName) } : {}),
          ...(asString(params.title) ? { title: asString(params.title) } : {}),
          ...(asString(params.body) ? { body: asString(params.body) } : {}),
          ...(asString(params.baseBranch) ? { baseBranch: asString(params.baseBranch) } : {}),
        });
        return { ...pr };
      }

      case "feishu_bitable_update": {
        const urlOrToken = asString(params.urlOrToken) || asString(params.appToken);
        const recordId = asString(params.recordId);
        const fields = asRecord(params.fields);
        if (!urlOrToken || !recordId || Object.keys(fields).length === 0) {
          throw new Error("更新飞书表格需要 urlOrToken/appToken、recordId 和至少一个 fields 字段。");
        }
        const res = await this.deps.updateFeishuBitableRecord({
          ...(asString(params.endpointId) ? { endpointId: asString(params.endpointId) } : {}),
          ...(action.agentId ? { agentId: action.agentId } : {}),
          urlOrToken,
          ...(asString(params.tableId) ? { tableId: asString(params.tableId) } : {}),
          recordId,
          fields,
        });
        if (!res.ok) throw new Error(res.error || "更新飞书多维表格记录失败。");
        // Self-echo suppression: record updated fields fingerprint in Entity State Ledger!
        if (this.deps.signalStore && action.signalSourceId && action.signalEntityKey && res.fields) {
          this.deps.signalStore.recordSelfWrite(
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
        const res = await this.deps.createFeishuBitableRecord({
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
        const res = await this.deps.createFeishuDocComment({
          ...(asString(params.endpointId) ? { endpointId: asString(params.endpointId) } : {}),
          ...(action.agentId ? { agentId: action.agentId } : {}),
          urlOrToken,
          ...(fileType ? { fileType } : {}),
          content,
        });
        if (!res.ok) throw new Error(res.error || "发表飞书文档评论失败。");
        return { ok: true, ...(res.commentId ? { commentId: res.commentId } : {}) };
      }

      case "connector_reply": {
        const externalChatId = asString(params.externalChatId) || asString(params.chatId);
        const text = asString(params.text) || asString(params.content);
        if (!externalChatId || !text) {
          throw new Error("发送外部消息需要 externalChatId 和 text。");
        }
        const res = await this.deps.sendConnectorReply({
          ...(asString(params.endpointId) ? { endpointId: asString(params.endpointId) } : {}),
          ...(asString(params.bindingId) ? { bindingId: asString(params.bindingId) } : {}),
          ...(action.agentId ? { agentId: action.agentId } : {}),
          externalChatId,
          text,
          ...(asString(params.replyToMessageId) ? { replyToMessageId: asString(params.replyToMessageId) } : {}),
          ...(params.replyContext && typeof params.replyContext === "object"
            ? { replyContext: params.replyContext as Record<string, unknown> }
            : {}),
        });
        if (!res.ok) throw new Error(res.error || "发送外部消息失败。");
        return { ok: true, ...(res.externalMessageId ? { externalMessageId: res.externalMessageId } : {}) };
      }

      case "github_issue_comment": {
        const repo = asString(params.repo);
        const issueNumber = Number(params.issueNumber);
        const body = asString(params.body);
        if (!repo || !Number.isFinite(issueNumber) || !body) {
          throw new Error("GitHub 评论需要 repo、issueNumber 和 body。");
        }
        const res = await this.deps.commentGitHubIssue({
          ...(asString(params.endpointId) ? { endpointId: asString(params.endpointId) } : {}),
          repo,
          issueNumber: Math.floor(issueNumber),
          body,
        });
        if (!res.ok) throw new Error(res.error || "发表 GitHub 评论失败。");
        return { ok: true, ...(res.htmlUrl ? { htmlUrl: res.htmlUrl } : {}) };
      }

      case "project_wiki_write": {
        const projectId = asString(params.projectId);
        const relativePath = asString(params.relativePath) || asString(params.path);
        const content = typeof params.content === "string" ? params.content : "";
        const reason = asString(params.reason) || action.summary || action.title;
        const matterId = asString(params.matterId) || action.matterId;
        if (!projectId || !relativePath) {
          throw new Error("写入项目 Wiki 需要 projectId 和 relativePath。");
        }
        const res = await this.deps.writeProjectWiki({
          projectId,
          relativePath,
          content,
          ...(reason ? { reason } : {}),
          ...(matterId ? { matterId } : {}),
        });
        if (!res.ok) throw new Error(res.error || "写入项目 Wiki 失败。");
        return { ok: true, ...(res.path ? { path: res.path } : {}) };
      }

      case "micro_tool_run": {
        const toolId = asString(params.toolId);
        if (!toolId) throw new Error("小工具动作缺少 toolId。");
        const input = asRecord(params.input);
        const ran = await this.deps.runMicroTool({
          toolId,
          input,
          ...(asString(params.projectId) ? { projectId: asString(params.projectId) } : {}),
        });
        return { ok: true, output: ran.output, outputText: ran.outputText };
      }
    }
  }
}
