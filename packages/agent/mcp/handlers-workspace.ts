import { isValidConnectorPlatformId } from "../connectors/types.ts";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { defaultSensitivePaths, normalizeOsSandboxSettings, OS_SANDBOX_SETTING_KEY, type OsSandboxSettings } from "../os-sandbox.ts";
import { inspectWorkspaceCommand } from "../workspace-inspection.ts";
import { cleanupWorkspaceTemporaryFile, createWorkspaceTemporaryFile } from "../workspace-temporary-files.ts";
import { computeScheduleStartsAt, resolveValidTimeZone } from "../automation-draft.ts";
import { isWakeupWatchKind, type CreateWakeupTriggerInput } from "../async-wakeup-manager.ts";
import { expandHomePath } from "../triggers/adapters.ts";
import { isSideChatChannelRef } from "../task-side-chat.ts";
import {
  inferDecisionQuestionKind,
  isDecisionQuestionKind,
  isDecisionReversibility,
  normalizeStructuredDecisionOptions,
} from "../autonomy-protocol.ts";
import { normalizeMatterLedgerPatch } from "../matter-ledger.ts";
import {
  normalizeExecutionPlanStepExecution,
  resolveActivePlanStepRouting,
  summarizeExecutionPlanProgress,
} from "../execution-plan.ts";
import {
  normalizeSubagentTaskKindArg,
  normalizeSubagentTierArg,
  type SubagentModelTier,
  type SubagentTaskKind,
} from "../subagent-tiers.ts";
import { formatWorkingRoutinesPlainLanguage } from "../working-routines.ts";
import {
  auditMemoryHealth,
  buildMatterTraceForDistill,
  executeMemoryConsolidation,
  extractMatterWikiAdr,
  type MemoryConsolidationOp,
} from "../memory-governance.ts";
import { CREDENTIAL_IN_MEMORY } from "../memory.ts";
import {
  compilePartnerAppearance,
  describePartnerAppearance,
  designDistinctPartnerAppearance,
  extractMofliPaletteUsage,
  MOFLI_VALID_EYES,
  MOFLI_VALID_MATERIALS,
  MOFLI_VALID_SHAPE_IDS,
  MOFLI_VALID_SKIN_IDS,
  MOFLI_VALID_TEMPERAMENTS,
  normalizePartnerAppearanceSpec,
  type PartnerAppearanceSpec,
  type PartnerPaletteUsage,
} from "../mofli-appearance.ts";
import { normalizeOrgNameMentionsToVariable } from "../org-prompt.ts";
import { runBuiltinToolHeadless } from "../builtin-tools.ts";
import {
  buildProjectWikiTree,
  ensureProjectWikiScaffold,
  extractMarkdownTitle,
  inspectProjectWikiFileEntry,
  readProjectWikiFile,
  resolveProjectWikiRoot,
  saveProjectWikiFileFromSource,
  searchProjectWikiDirect,
  writeProjectWikiFile,
} from "../project-wiki.ts";
import {
  appendUniqueMarkdownBullets,
  upsertMarkdownSection,
} from "../project-wiki-curator.ts";
import {
  clearToolDataDir,
  ensureToolSourcesRoot,
  exportMicroToolPackage,
  importMicroToolArchive,
  importMicroToolPackage,
  inspectMicroToolImport,
  MICRO_TOOL_DATA_DIR_NAME,
  MICRO_TOOL_PACKAGES_DIR_NAME,
  removeToolPackageDir,
  resolveToolDataDir,
  runMicroToolSandbox,
  testMicroToolDraft,
  testMicroToolPackageDir,
  validateToolSecretKeyName,
  type MicroToolSecretStore,
} from "../micro-tool-runner.ts";
import {
  isBuiltinAdminOnlySkill,
  renderSkillTemplateVars,
  resolveEffectiveAgentSkills,
} from "../skills.ts";
import { publishVibeMicroTool } from "../vibe-tool-builder.ts";
import {
  DEFAULT_SECRETARY_AGENT_ID, MAX_UPLOAD_BYTES, boundText, errorMessage,
  type AgentMcpPolicy, type AgentProfile, type AgentProfileInput, type ApprovalActionKind, type ApprovalDecisionResult,
  type BrowserTakeoverReason, type ChannelRole,
  type ConnectorReplyMode, type ConnectorTrustScope, type DecisionOption, type DecisionQuestionKind, type DecisionReversibility,
  type ExternalChannelLink, type HostToolResult,
  type KtoolImportPreview, type MatterDocument, type MatterDocumentFormat, type MatterDocumentKind, type MatterDocumentStatus,
  type McpServerTransport, type PartnerCapabilityKey, type QuickActionAcceptsInput, type QuickActionKind, type QuickActionRunMode,
  type QuickActionTransform, type RelayRuntimeContext, type ReviewVerdict, type ScheduleWorkflowMode,
  type SecretInputFieldSpec, type SecretInputTarget,
  type TaskScheduleCadence, type ToolDefinition, type ToolRegistryRecord, type ToolScopeMode,
} from "../protocol.ts";
import type { ControlledBrowserManager } from "../browser/browser-manager.ts";
import type { BrowserNavigateAction, BrowserScrollDirection } from "../browser/types.ts";
import type { SameGroupPeerInfo } from "../connectors/connector-manager.ts";
import { platformDisplayName } from "../connectors/outbound-renderer.ts";
import type {
  ConnectorPlatform,
  ConnectorSecretPayload,
  ConnectorVerifyResult,
  PartnerConnectorRecord,
  PartnerConnectorUpsertInput,
} from "../connectors/types.ts";
import {
  boundCommandPreservingEnds,
  expandAuthorizedDirsForWorktrees,
  hasUnsafeShellRemovalForAutoApprove,
  isExternalSendShellCommand,
  isHighRiskDestructiveCommand,
  isPublicPublishOrBroadcastShellCommand,
  macOsHeadlessChromiumKeychainGuardNote,
  splitNativeQaRemovalRetryNote,
} from "../runtime-permissions.ts";
import {
  buildInspectedPermissionOptions,
  buildInspectionDetailFields,
  inspectRuntimePermissionRequest,
} from "../approval-command-inspector.ts";
import { buildSkillMarkdown, discoverLocalFilesystemSkills } from "../skills.ts";
import type { AgentStore } from "../store.ts";
import { selectBestOwnerLocally } from "../task-router.ts";
import type { PartnerCapabilityProfile } from "../partner-capabilities.ts";
import {
  resolveForgettableMemoryScopes,
  resolveReadableMemoryScopes,
  resolveWritableMemoryScope,
} from "../unified-memory.ts";
import { normalizePiSubagentInput, normalizeRunEngineSubagentInput } from "../subagent-runner.ts";
import {
  evaluateMemoryWriteForMachineLocalLeak,
  evaluateMemoryWriteInProjectContext,
} from "../memory-write-guard.ts";
import {
  ensureMatterSharedDir, inferMimeType, listSharedWorkspaceFiles, materializeArtifactToDir,
  resolveAgentRuntimeSkillsDir, syncAgentRuntimeSkills,
} from "../workspace-isolation.ts";
import {
  normalizeIndependentVerifyInput,
} from "../independent-verify.ts";
import {
  MAX_KTOOL_ARCHIVE_BYTES,
  UNHANDLED_MCP_TOOL,
  buildToolCardSnippet,
  assertScheduleAccessibleByGrant,
  assertTaskReadableByGrant,
  formatToolImportApprovalReason,
  isGrantReadonly,
  McpToolDenial,
  isPathInside,
  parseTimeOfDay,
  requiresToolImportApproval,
  resolveGrantPath,
  resolveToolPackageSource,
  type McpRunGrant,
  type McpToolContext,
} from "./types.ts";

import {
  checkCrossSpaceWriteGuard,
  resolvePeerContextScope,
} from "../space-context.ts";
import { handlePiWorkspace, workspaceTools } from "../pi-workspace.ts";

export async function handleWorkspaceMcpTool(
  ctx: McpToolContext,
  grant: McpRunGrant,
  name: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  const ws = ctx.store.workspace;
  if (workspaceTools.some(tool => tool.name === name)) return handlePiWorkspace(ctx, grant, name, args);
  switch (name) {
      case "workbench_context_read": {
        ctx.assertActiveGrant(grant);
        if (!ctx.callbacks.readWorkbenchContext || typeof args.id !== "string") throw new Error("工作台引用不可用。");
        return ctx.callbacks.readWorkbenchContext(grant, args.id);
      }
      case "artifact_list": {
        if (typeof args.taskId === "string" && args.taskId.trim()) {
          const detail = ctx.store.backgroundDetail(args.taskId.trim(), false);
          assertTaskReadableByGrant(ctx, grant, detail.task, "不能跨频道读取产物。");
          return { artifacts: detail.task.result?.artifacts ?? [] };
        }
        const rootId = typeof args.rootTaskId === "string" && args.rootTaskId.trim()
          ? args.rootTaskId.trim() : grant.rootTaskId;
        const artifactMap = new Map<string, ReturnType<AgentStore["artifact"]>>();
        if (rootId) {
          for (const art of ctx.store.listMatterArtifacts(rootId)) artifactMap.set(art.id, art);
        }
        const snap = ctx.store.snapshot(undefined, grant.channelId);
        for (const run of snap.runs) {
          for (const art of run.artifacts) artifactMap.set(art.id, art);
        }
        for (const msg of snap.messages) {
          for (const art of msg.attachments) artifactMap.set(art.id, art);
        }
        return { artifacts: [...artifactMap.values()] };
      }

      case "artifact_read": {
        const id = String(args.artifactId ?? "").trim();
        const offset = typeof args.offset === "number" ? args.offset : 0;
        const length = typeof args.length === "number" ? Math.min(args.length, 32_768) : 16_384;
        const chunk = ctx.store.readArtifact(id, offset, length);
        return {
          artifact: chunk.artifact,
          offset: chunk.offset,
          nextOffset: chunk.nextOffset,
          text: chunk.buffer.toString("utf8"),
        };
      }

      case "artifact_materialize": {
        const id = String(args.artifactId ?? "").trim();
        if (!id) throw new Error("请提供要落盘的附件标识（artifactId）。");
        const { artifact, path: blobPath } = ctx.store.resolveArtifactBlobPath(id);
        const readonlyTurn = isGrantReadonly(grant);
        const rawScope = typeof args.scope === "string" ? args.scope.trim() : "";
        if (readonlyTurn && rawScope && rawScope !== "inputs") {
          throw new McpToolDenial("policy_denied", "当前伙伴或任务处于只读安全模式（readonly），artifact_materialize 不能写入工作区（cwd/shared）；请传入 scope: \"inputs\" 落盘到只读检查目录。");
        }
        const scope = rawScope === "inputs" || rawScope === "shared"
          ? rawScope
          : (readonlyTurn ? "inputs" : "cwd");
        const orgWorkspaceDir = ctx.store.orgWorkspaceRoot(grant.agent.orgId);
        const targetRoot = scope === "inputs"
          ? (grant.inputsDir ?? join(grant.taskDir, "inputs"))
          : scope === "shared"
            ? (grant.sharedDir ?? (grant.rootTaskId ? ensureMatterSharedDir(orgWorkspaceDir, grant.rootTaskId) : grant.cwd))
            : grant.cwd;
        const destPath = typeof args.destPath === "string" ? args.destPath : undefined;
        return materializeArtifactToDir(targetRoot, artifact, { sourcePath: blobPath }, destPath);
      }

      case "shared_workspace_list": {
        const orgWorkspaceDir = ctx.store.orgWorkspaceRoot(grant.agent.orgId);
        const sharedDir = grant.sharedDir
          ?? (grant.rootTaskId ? ensureMatterSharedDir(orgWorkspaceDir, grant.rootTaskId) : undefined);
        if (!sharedDir) {
          return { sharedDir: null, files: [] };
        }
        return {
          sharedDir,
          files: listSharedWorkspaceFiles(sharedDir),
        };
      }

      case "artifact_publish": {
        const rawPath = String(args.path ?? "").trim();
        if (!rawPath) throw new Error("请提供要发布的文件路径。");
        const candidate = isAbsolute(rawPath) ? rawPath : join(grant.cwd, rawPath);
        if (!existsSync(candidate)) throw new Error("待发布的文件不存在。");
        if (basename(candidate) === "mcp.json") {
          throw new Error("不允许发布内部运行时配置文件。");
        }
        const inShared = Boolean(grant.sharedDir && isPathInside(grant.sharedDir, candidate));
        const orgSharedDir = grant.agent.orgId ? join(ctx.store.orgWorkspaceRoot(grant.agent.orgId), "shared") : undefined;
        const inOrgShared = Boolean(orgSharedDir && existsSync(orgSharedDir) && isPathInside(orgSharedDir, candidate));
        const isOwnerScope = (grant.externalTrustScope ?? "owner") === "owner";
        const toolSourcesRoot = isOwnerScope ? ensureToolSourcesRoot(ctx.store.dataDir) : undefined;
        const inOutputs = Boolean(grant.outputsDir && isPathInside(grant.outputsDir, candidate));
        const inInputs = Boolean(grant.inputsDir && isPathInside(grant.inputsDir, candidate));
        const inToolSources = Boolean(toolSourcesRoot && isPathInside(toolSourcesRoot, candidate));
        if (!isPathInside(grant.taskDir, candidate) && !inOutputs && !inInputs && !isPathInside(grant.cwd, candidate) && !inShared && !inOrgShared && !inToolSources) {
          throw new Error("只能发布当前任务目录、工作目录、事项共享目录或小工具源码目录内的文件。");
        }
        const stat = statSync(candidate);
        if (!stat.isFile() || stat.size === 0) {
          throw new Error("待发布的文件为空或不是普通文件。");
        }
        const name = typeof args.name === "string" && args.name.trim()
          ? args.name.trim() : candidate.split(/[\\/]/).pop() ?? "artifact";
        const mimeType = typeof args.mimeType === "string" && args.mimeType.trim()
          ? args.mimeType.trim() : inferMimeType(name);
        const existing = ctx.store.findMatchingRunOutputArtifactByFile(grant.runId, name, candidate, stat.size);
        const artifact = existing ?? ctx.store.putArtifactFromFile(grant.runId, name, mimeType, candidate);
        return {
          artifact,
          previewLink: `keyline://artifact/${artifact.id}`,
          autoRenderedAsCard: true,
          ...(existing ? { reusedExisting: true } : {}),
          displayHint: "该文件已自动作为原生卡片（视频/图片/音频可直接流式预览播放）附在回复下方，无需再单独罗列一排 keyline://artifact/ 链接；仅在正文句子里顺手引用某份文件时才需要放行内链接。",
        };
      }

      case "matter_doc_list": {
        const rootTaskId = typeof args.rootTaskId === "string" && args.rootTaskId.trim()
          ? args.rootTaskId.trim() : grant.rootTaskId;
        const rawKind = typeof args.kind === "string" ? args.kind : undefined;
        const kind = rawKind === "review" || rawKind === "spec" || rawKind === "doc"
          ? rawKind as MatterDocumentKind : undefined;
        const documents = ws.listDocuments({
          channelId: grant.channelId,
          ...(rootTaskId ? { rootTaskId } : {}),
          ...(kind ? { kind } : {}),
        });
        return {
          documents: documents.map((d) => ({
            id: d.id,
            docKey: d.docKey,
            title: d.title,
            kind: d.kind,
            status: d.status,
            currentRevision: d.currentRevision,
            updatedAt: d.updatedAt,
          })),
        };
      }

      case "matter_doc_read": {
        const docId = typeof args.documentId === "string" && args.documentId.trim() ? args.documentId.trim() : undefined;
        const docKey = typeof args.docKey === "string" && args.docKey.trim() ? args.docKey.trim() : undefined;
        const rootTaskId = typeof args.rootTaskId === "string" && args.rootTaskId.trim()
          ? args.rootTaskId.trim() : grant.rootTaskId;
        const doc = docId
          ? ws.getDocument(docId)
          : docKey
            ? ws.findDocumentByScopeKey({ channelId: grant.channelId, rootTaskId }, docKey)
            : undefined;
        if (!doc) throw new Error("找不到指定文档，请先调用 matter_doc_list 查看可用文档。");
        return doc;
      }

      case "matter_doc_write": {
        const rootTaskId = typeof args.rootTaskId === "string" && args.rootTaskId.trim()
          ? args.rootTaskId.trim() : grant.rootTaskId;
        const saved = ws.upsertDocument({
          channelId: grant.channelId,
          ...(rootTaskId ? { rootTaskId } : {}),
          docKey: String(args.docKey ?? "").trim(),
          title: String(args.title ?? "").trim(),
          ...(typeof args.kind === "string" ? { kind: args.kind as MatterDocumentKind } : {}),
          ...(typeof args.format === "string" ? { format: args.format as MatterDocumentFormat } : {}),
          content: String(args.content ?? ""),
          ...(typeof args.status === "string" ? { status: args.status as MatterDocumentStatus } : {}),
          ...(typeof args.summary === "string" ? { summary: args.summary } : {}),
          ...(typeof args.baseRevision === "number" ? { baseRevision: args.baseRevision } : {}),
          authorType: "agent",
          authorAgentId: grant.agentId,
          sourceRunId: grant.runId,
        });
        ctx.callbacks.onMatterChanged?.(grant.channelId);
        ctx.callbacks.onMatterDocumentWritten?.(saved, {
          agentId: grant.agentId,
          runId: grant.runId,
          taskId: grant.taskId,
        });
        return saved;
      }

      case "matter_plan_update": {
        if ((grant.externalTrustScope ?? "owner") !== "owner") {
          throw new McpToolDenial("policy_denied", "当前信任域不允许更新任务执行计划。");
        }
        const grantTask = grant.taskId ? ctx.store.background.findTask(grant.taskId) : undefined;
        const authorizedRootId = grant.rootTaskId?.trim()
          || (grantTask ? (grantTask.taskKind === "matter" ? grantTask.id : (grantTask.rootTaskId ?? grantTask.id)) : undefined);
        if (!authorizedRootId) {
          throw new Error("当前会话未关联任务，无法更新执行计划。");
        }
        const requestedRootId = typeof args.rootTaskId === "string" && args.rootTaskId.trim()
          ? args.rootTaskId.trim()
          : undefined;
        if (requestedRootId && requestedRootId !== authorizedRootId) {
          throw new McpToolDenial("policy_denied", "无权修改其他任务的执行计划。");
        }
        const authorizedRootTask = ctx.store.background.findTask(authorizedRootId);
        if (!authorizedRootTask || authorizedRootTask.taskKind !== "matter") {
          throw new Error("当前授权的顶层任务不存在，无法更新执行计划。");
        }
        if (authorizedRootTask.channelId && authorizedRootTask.channelId !== grant.channelId) {
          throw new McpToolDenial("policy_denied", "目标任务不属于当前频道，无权更新执行计划。");
        }
        if (authorizedRootTask.orgId && grant.agent?.orgId && authorizedRootTask.orgId !== grant.agent.orgId) {
          throw new McpToolDenial("policy_denied", "目标任务不属于当前组织，无权更新执行计划。");
        }
        if (grantTask) {
          const grantTaskRoot = grantTask.taskKind === "matter" ? grantTask.id : (grantTask.rootTaskId ?? grantTask.id);
          if (grantTaskRoot !== authorizedRootId) {
            throw new McpToolDenial("policy_denied", "当前执行轮次不属于目标任务，无权更新执行计划。");
          }
        }
        const rawSteps = Array.isArray(args.steps)
          ? args.steps
          : (Array.isArray(args.items) ? args.items : []);
        if (rawSteps.length === 0 || rawSteps.length > 24) {
          throw new Error("steps 必须为包含 1–24 个步骤的数组。");
        }
        const allowedStatuses = new Set(["pending", "in_progress", "completed", "blocked", "skipped"]);
        const normalizedSteps: Array<{
          title: string;
          status: "pending" | "in_progress" | "completed" | "blocked" | "skipped";
          note?: string;
          execution?: "main" | "subagent";
          taskKind?: SubagentTaskKind;
          tier?: SubagentModelTier;
        }> = [];
        for (const raw of rawSteps) {
          if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
            throw new Error("每个步骤必须为对象，包含 title 与 status。");
          }
          const rec = raw as Record<string, unknown>;
          const stepTitle = typeof rec.title === "string" && rec.title.trim()
            ? rec.title.trim()
            : (typeof rec.step === "string" ? rec.step.trim() : "");
          const status = typeof rec.status === "string" ? rec.status.trim() : "";
          if (!stepTitle || !allowedStatuses.has(status)) {
            throw new Error("每个步骤需提供有效 title 与 status（pending | in_progress | completed | blocked | skipped）。");
          }
          const note = typeof rec.note === "string" && rec.note.trim() ? rec.note.trim() : undefined;
          let execution: "main" | "subagent" | undefined;
          if (rec.execution !== undefined && rec.execution !== null && String(rec.execution).trim() !== "") {
            execution = normalizeExecutionPlanStepExecution(rec.execution);
            if (!execution) {
              throw new Error('步骤字段 execution 仅支持 "main" 或 "subagent"。');
            }
          }
          const taskKind = rec.taskKind !== undefined && rec.taskKind !== null && String(rec.taskKind).trim() !== ""
            ? normalizeSubagentTaskKindArg(rec.taskKind)
            : undefined;
          const tier = rec.tier !== undefined && rec.tier !== null && String(rec.tier).trim() !== ""
            ? normalizeSubagentTierArg(rec.tier)
            : undefined;
          normalizedSteps.push({
            title: stepTitle,
            status: status as "pending" | "in_progress" | "completed" | "blocked" | "skipped",
            ...(note ? { note } : {}),
            ...(execution ? { execution } : {}),
            ...(taskKind ? { taskKind } : {}),
            ...(tier && execution !== "main" ? { tier } : {}),
          });
        }
        const payload = {
          ...(typeof args.title === "string" && args.title.trim() ? { title: args.title.trim() } : {}),
          ...(typeof args.explanation === "string" && args.explanation.trim() ? { explanation: args.explanation.trim() } : {}),
          steps: normalizedSteps,
        };
        const savedPlan = ctx.store.recordMatterExecutionPlanFromTool(authorizedRootId, {
          toolName: "matter_plan_update",
          input: JSON.stringify(payload),
          taskId: grant.taskId ?? authorizedRootId,
          agentId: grant.agentId,
          channelId: grant.channelId,
          orgId: grant.agent?.orgId,
        });
        if (!savedPlan) {
          throw new Error("无法保存步骤进度，请确认任务存在且步骤非空。");
        }
        ctx.callbacks.onMatterChanged?.(grant.channelId);
        const stats = summarizeExecutionPlanProgress(savedPlan);
        const activeStepRouting = resolveActivePlanStepRouting(savedPlan);
        const summaryParts = [`已完成 ${stats.completed}/${stats.total}`];
        if (stats.activeStep) summaryParts.push(`当前：${stats.activeStep.title}`);
        if (stats.pending + stats.blocked > 0) summaryParts.push(`剩余 ${stats.pending + stats.blocked} 步`);
        return {
          ok: true,
          revision: savedPlan.revision,
          ...(savedPlan.title ? { title: savedPlan.title } : {}),
          ...(savedPlan.explanation ? { explanation: savedPlan.explanation } : {}),
          steps: savedPlan.steps.map((s) => ({
            id: s.id,
            title: s.title,
            status: s.status,
            ...(s.note ? { note: s.note } : {}),
            ...(s.execution ? { execution: s.execution } : {}),
            ...(s.taskKind ? { taskKind: s.taskKind } : {}),
            ...(s.tier ? { tier: s.tier } : {}),
          })),
          ...(activeStepRouting ? { activeStepRouting } : {}),
          summary: summaryParts.join("｜"),
        };
      }

      case "run_engine_subagent": {
        if ((grant.externalTrustScope ?? "owner") !== "owner") {
          throw new Error("当前信任域不允许拉起跨引擎子任务。");
        }
        if (grant.piSubagentDepth && grant.piSubagentDepth > 0) {
          throw new Error("子任务执行过程中禁止嵌套拉起新的子任务。");
        }
        if (!ctx.callbacks.onRunEngineSubagent) {
          throw new Error("当前运行环境暂不支持跨引擎子任务。");
        }
        const input = normalizeRunEngineSubagentInput(args);
        if (isGrantReadonly(grant) && input.readOnly === false) {
          throw new McpToolDenial("policy_denied", "当前伙伴或任务处于只读安全模式（readonly），子任务不能启用写权限（readOnly: false）；请改用只读子任务（readOnly: true）。");
        }
        return await ctx.callbacks.onRunEngineSubagent(grant, input, {
          requestSignal: ctx.requestSignal,
        });
      }

      case "engine_subagent_review": {
        if ((grant.externalTrustScope ?? "owner") !== "owner" || grant.piSubagentDepth || isGrantReadonly(grant) || !ctx.callbacks.onSubagentReview)
          throw new McpToolDenial("policy_denied","当前任务不可写入验收结论");
        if(typeof args.attemptId!=="string" || typeof args.decision!=="string" || typeof args.evidence!=="string") throw Error("缺少验收依据");
        return ctx.callbacks.onSubagentReview(grant,{attemptId:args.attemptId,decision:args.decision,evidence:args.evidence});
      }
      case "engine_subagent_status": {
        if ((grant.externalTrustScope ?? "owner") !== "owner") {
          throw new Error("当前信任域不允许查询跨引擎子任务状态。");
        }
        if (!ctx.callbacks.onEngineSubagentStatus) {
          throw new Error("当前运行环境暂不支持查询跨引擎子任务状态。");
        }
        const jobId = typeof args.jobId === "string" && args.jobId.trim() ? args.jobId.trim() : undefined;
        return ctx.callbacks.onEngineSubagentStatus(grant, { ...(jobId ? { jobId } : {}) });
      }

      case "engine_subagent_cancel": {
        if ((grant.externalTrustScope ?? "owner") !== "owner") {
          throw new Error("当前信任域不允许取消跨引擎子任务。");
        }
        if (!ctx.callbacks.onEngineSubagentCancel) {
          throw new Error("当前运行环境暂不支持取消跨引擎子任务。");
        }
        const jobId = typeof args.jobId === "string" ? args.jobId.trim() : "";
        if (!jobId) {
          throw new Error("请提供要取消的异步子代理 jobId。");
        }
        const reason = typeof args.reason === "string" && args.reason.trim() ? args.reason.trim() : undefined;
        return ctx.callbacks.onEngineSubagentCancel(grant, {
          jobId,
          ...(reason ? { reason } : {}),
        });
      }

      case "usage_analytics_summary": {
        if ((grant.externalTrustScope ?? "owner") !== "owner") {
          throw new Error("当前信任域不允许查询全局用量与路由统计。");
        }
        if (!ctx.callbacks.onUsageAnalyticsSummary) {
          throw new Error("当前运行环境暂不支持查询全局用量与路由统计。");
        }
        let days = 7;
        if (args.days !== undefined) {
          if (typeof args.days !== "number" || !Number.isFinite(args.days) || args.days < 1 || args.days > 365) {
            throw new Error("参数 days 必须为 1 到 365 之间的有限数字。");
          }
          days = Math.round(args.days);
        }
        if (args.todayOnly !== undefined && typeof args.todayOnly !== "boolean") {
          throw new Error("参数 todayOnly 必须为布尔值。");
        }
        if (args.includeSubagentRouting !== undefined && typeof args.includeSubagentRouting !== "boolean") {
          throw new Error("参数 includeSubagentRouting 必须为布尔值。");
        }
        return ctx.callbacks.onUsageAnalyticsSummary({
          days,
          todayOnly: args.todayOnly === true,
          includeSubagentRouting: args.includeSubagentRouting !== false,
        });
      }

      case "subagent": {
        if ((grant.externalTrustScope ?? "owner") !== "owner") {
          throw new Error("当前信任域不允许拉起内部子任务。");
        }
        if (grant.piHostMode !== "local" && grant.piHostMode !== "automation") {
          throw new Error("subagent 仅对 Keyline AI 内部运行开放；外部 CLI 请使用自身原生子代理，跨引擎请调用 run_engine_subagent。");
        }
        if (grant.piSubagentDepth && grant.piSubagentDepth > 0) {
          throw new Error("子任务执行过程中禁止嵌套拉起新的子任务。");
        }
        if (!ctx.callbacks.onRunPiSubagent) {
          throw new Error("当前运行环境暂不支持 Keyline AI 内部子任务。");
        }
        const input = normalizePiSubagentInput(args);
        if (isGrantReadonly(grant) && input.readOnly === false) {
          throw new McpToolDenial("policy_denied", "当前伙伴或任务处于只读安全模式（readonly），子任务不能启用写权限（readOnly: false）；请改用只读子任务（readOnly: true）。");
        }
        return await ctx.callbacks.onRunPiSubagent(grant, input);
      }

      case "independent_verify": {
        if ((grant.externalTrustScope ?? "owner") !== "owner") {
          throw new Error("当前信任域不允许发起独立复核。");
        }
        if (!ctx.callbacks.onIndependentVerify) {
          throw new Error("当前运行环境暂不支持独立复核。");
        }
        const input = normalizeIndependentVerifyInput(args);
        return await ctx.callbacks.onIndependentVerify(grant, input);
      }

      case "matter_overview_curate": {
        const targetId = typeof args.rootTaskId === "string" && args.rootTaskId.trim()
          ? args.rootTaskId.trim()
          : grant.rootTaskId;
        if (!targetId) throw new Error("当前不在顶层任务上下文中，无法整理任务概览。");
        const target = ctx.store.background.findTask(targetId);
        if (!target) throw new Error("找不到对应的任务。");
        const rootId = target.taskKind === "matter" ? target.id : (target.rootTaskId ?? target.id);
        if (!ctx.callbacks.onCurateMatterOverview) {
          throw new Error("当前运行环境暂不支持系统概览整理器。");
        }
        const instruction = typeof args.instruction === "string" && args.instruction.trim()
          ? args.instruction.trim().slice(0, 1_400)
          : undefined;
        const fullHistory = args.fullHistory === false ? false : true;
        const curated = await ctx.callbacks.onCurateMatterOverview({
          rootTaskId: rootId,
          sourceTaskId: grant.taskId ?? rootId,
          ...(instruction ? { instruction } : {}),
          fullHistory,
          allowModifyUserLocked: true,
        });
        return {
          ok: true,
          rootTaskId: rootId,
          itemCount: curated?.items.length ?? 0,
          deliverableCount: curated?.deliverables.length ?? 0,
          ...(curated ? { workingLedger: curated } : {}),
        };
      }

      case "matter_ledger_update": {
        const targetId = typeof args.rootTaskId === "string" && args.rootTaskId.trim()
          ? args.rootTaskId.trim()
          : grant.rootTaskId;
        if (!targetId) throw new Error("当前不在顶层任务上下文中，无法更新任务活账本。");
        const target = ctx.store.background.findTask(targetId);
        if (!target) throw new Error("找不到对应的任务。");
        const rootId = target.taskKind === "matter" ? target.id : (target.rootTaskId ?? target.id);
        const patch = normalizeMatterLedgerPatch(args);
        if (!patch) throw new Error("请至少提供一项账本增量更新（工作项、外部产出、决策或焦点）。");
        const updated = ctx.store.patchMatterWorkingLedger(rootId, patch, {
          source: "agent",
          sourceTaskId: grant.taskId ?? rootId,
          now: Date.now(),
        });
        ctx.callbacks.onMatterChanged?.(grant.channelId);
        return { ok: true, rootTaskId: rootId, workingLedger: updated.ledger };
      }

      case "memory_search": {
        const query = String(args.query ?? "").trim().toLowerCase();
        const localDeviceId = ws.getOrCreateLocalDeviceId();
        const allowedScopes = resolveReadableMemoryScopes(
          grant.agent,
          grant.channelId,
          grant.externalTrustScope ?? "owner",
          localDeviceId,
        );
        const items = ctx.store.listMemory().filter((item) => {
          if (!allowedScopes.has(item.scope)) return false;
          if (!query) return true;
          return item.key.toLowerCase().includes(query) || item.value.toLowerCase().includes(query);
        });
        return { items: items.slice(0, 24) };
      }

      case "memory_propose": {
        const key = String(args.key ?? "").trim();
        const value = String(args.value ?? "").trim();
        if (!key || !value) throw new Error("记忆名称和内容不能为空。");
        if (CREDENTIAL_IN_MEMORY.test(`${key}\n${value}`)) throw new Error("凭据不能保存到长期记忆。");
        const localDeviceId = ws.getOrCreateLocalDeviceId();
        const target = resolveWritableMemoryScope(
          grant.agent,
          grant.channelId,
          args.scope,
          grant.externalTrustScope ?? "owner",
          localDeviceId,
        );
        if (!target.allowed) throw new Error(target.reason);
        const taskProjectId = grant.rootTaskId
          ? ctx.store.background.findTask(grant.rootTaskId)?.projectId
          : undefined;
        const taskProject = taskProjectId ? ws.findProject(taskProjectId) : undefined;
        if (taskProject) {
          const guard = evaluateMemoryWriteInProjectContext({
            project: taskProject,
            orgWorkspaceDir: ctx.store.orgWorkspaceRoot(taskProject.orgId),
            scope: target.scope,
            key,
            value,
            scopeIntent: typeof args.scopeIntent === "string" ? args.scopeIntent : undefined,
          });
          if (guard.blocked) {
            return {
              saved: false,
              blocked: true,
              reason: guard.reason,
              matchedSignal: guard.matchedSignal,
              redirectTool: guard.redirectTool,
              suggestedParams: {
                projectId: guard.suggestedProjectId,
                relativePath: guard.suggestedPath,
              },
            };
          }
        }
        const machineLocalGuard = evaluateMemoryWriteForMachineLocalLeak({
          scope: target.scope,
          key,
          value,
          scopeIntent: typeof args.scopeIntent === "string" ? args.scopeIntent : undefined,
        });
        if (machineLocalGuard.blocked) {
          return {
            saved: false,
            blocked: true,
            reason: machineLocalGuard.reason,
            matchedSignal: machineLocalGuard.matchedSignal,
            redirectTool: "memory_write",
            redirectScope: machineLocalGuard.redirectScope,
            suggestedParams: {
              action: "save",
              scope: "device",
              key,
              value,
            },
          };
        }
        const saved = ctx.store.memoryUpdate(target.scope, key, boundText(value, 900), `agent:${grant.agentId}`);
        return {
          ...saved.record,
          ...(target.downgradedFromGlobal
            ? { note: "当前伙伴为读全局写私有模式，已自动保存到该伙伴的统一私有记忆。" }
            : {}),
        };
      }

      case "memory_forget": {
        const key = String(args.key ?? "").trim();
        if (!key) throw new Error("请提供要遗忘的记忆名称（key）。");
        const localDeviceId = ws.getOrCreateLocalDeviceId();
        const target = resolveForgettableMemoryScopes(
          grant.agent,
          grant.channelId,
          args.scope,
          grant.externalTrustScope ?? "owner",
          localDeviceId,
        );
        if (!target.allowed) throw new Error(target.reason);
        for (const scope of target.scopes) {
          if (ctx.store.memoryDelete(scope, key)) {
            return { forgotten: true, scope, key };
          }
        }
        return { forgotten: false, scopesChecked: target.scopes, key };
      }

      case "memory_audit_conflicts": {
        const localDeviceId = ws.getOrCreateLocalDeviceId();
        const allowedScopes = resolveReadableMemoryScopes(
          grant.agent,
          grant.channelId,
          grant.externalTrustScope ?? "owner",
          localDeviceId,
        );
        const staleDays = typeof args.staleDays === "number" && args.staleDays > 0 ? args.staleDays : 30;
        const orgId = grant.agent.orgId ?? ws.getActiveOrganizationId() ?? undefined;
        const projects = ws.listProjects(true, orgId);
        return auditMemoryHealth(ctx.store.listMemory(), { staleDays, allowedScopes, projects });
      }

      case "memory_consolidate": {
        if ((grant.externalTrustScope ?? "owner") !== "owner") {
          throw new Error("外部渠道会话不允许执行批量记忆整合。");
        }
        const localDeviceId = ws.getOrCreateLocalDeviceId();
        const allowedScopes = resolveReadableMemoryScopes(grant.agent, grant.channelId, "owner", localDeviceId);
        if (grant.agent.memoryMode === "private_only") {
          allowedScopes.delete("global");
        }
        const action = String(args.action ?? "");
        let op: MemoryConsolidationOp;
        if (action === "merge") {
          op = {
            action: "merge",
            targetScope: String(args.targetScope ?? `agent:${grant.agentId}`),
            targetKey: String(args.targetKey ?? ""),
            mergedValue: String(args.mergedValue ?? ""),
            removeEntries: Array.isArray(args.removeEntries)
              ? (args.removeEntries as { scope: string; key: string }[])
              : [],
            reason: typeof args.reason === "string" ? args.reason : undefined,
          };
        } else if (action === "supersede") {
          op = {
            action: "supersede",
            scope: String(args.scope ?? `agent:${grant.agentId}`),
            key: String(args.key ?? ""),
            newValue: String(args.newValue ?? ""),
            reason: typeof args.reason === "string" ? args.reason : undefined,
          };
        } else if (action === "archive_stale") {
          op = {
            action: "archive_stale",
            entries: Array.isArray(args.entries) ? (args.entries as { scope: string; key: string }[]) : [],
            reason: typeof args.reason === "string" ? args.reason : undefined,
          };
        } else {
          throw new Error("不支持的记忆整合动作（必须为 merge / supersede / archive_stale）。");
        }
        return executeMemoryConsolidation(ctx.store, `agent:${grant.agentId}`, op, allowedScopes);
      }

      case "matter_extract_wiki_adr": {
        const rootTaskId = typeof args.rootTaskId === "string" && args.rootTaskId.trim()
          ? args.rootTaskId.trim()
          : (grant.rootTaskId ?? grant.taskId ?? "");
        if (!rootTaskId) throw new Error("请提供要沉淀为 Wiki ADR 的事项标识（rootTaskId）。");
        const result = extractMatterWikiAdr(ctx.store, {
          rootTaskId,
          projectId: typeof args.projectId === "string" && args.projectId.trim() ? args.projectId.trim() : undefined,
          kind: args.kind === "postmortem" ? "postmortem" : "adr",
          relativePath: typeof args.relativePath === "string" ? args.relativePath : undefined,
          customMarkdown: typeof args.customMarkdown === "string" ? args.customMarkdown : undefined,
          writeToWiki: args.writeToWiki === true,
          actorAgentId: grant.agentId,
          runId: grant.runId,
        });
        if (result.writtenPath && result.projectId) {
          ctx.callbacks.onProjectWikiWritten?.({
            projectId: result.projectId,
            relativePath: result.writtenPath,
            rootTaskId: grant.rootTaskId ?? rootTaskId,
            taskId: grant.taskId,
            runId: grant.runId,
          });
          ctx.callbacks.onMatterChanged?.(grant.channelId);
        }
        return result;
      }

      case "matter_get_trace_for_distill": {
        const rootTaskId = typeof args.rootTaskId === "string" && args.rootTaskId.trim()
          ? args.rootTaskId.trim()
          : (grant.rootTaskId ?? grant.taskId ?? "");
        if (!rootTaskId) throw new Error("请提供要蒸馏执行轨迹的事项标识（rootTaskId）。");
        return buildMatterTraceForDistill(ctx.store, rootTaskId);
      }

      case "partner_list_channel_threads": {
        const trustScope = grant.externalTrustScope ?? "owner";
        const rawPlatform = typeof args.platform === "string" ? args.platform.trim() : "";
        const platform: ConnectorPlatform | "desktop" | undefined =
          rawPlatform === "desktop" || isValidConnectorPlatformId(rawPlatform)
            ? (rawPlatform as ConnectorPlatform | "desktop")
            : undefined;
        const allThreads = ctx.store.listPartnerChannelThreads(grant.agentId, platform);
        if (trustScope === "owner") {
          return { trustScope, threads: allThreads };
        }
        return {
          trustScope,
          threads: allThreads.filter((t) => t.channelId === grant.channelId),
          note: trustScope === "trusted_external"
            ? "当前为外部群聊，默认仅显示当前会话；如需跨渠道查阅其他对话历史，请调用 partner_search_channel_history 发起老板审批。"
            : "当前为外部非受信任渠道，仅允许访问当前会话。",
        };
      }

      case "partner_search_channel_history": {
        const trustScope = grant.externalTrustScope ?? "owner";
        const query = typeof args.query === "string" ? args.query.trim() : "";
        const rawPlatform = typeof args.platform === "string" ? args.platform.trim() : "";
        const platform: ConnectorPlatform | "desktop" | undefined =
          rawPlatform === "desktop" || isValidConnectorPlatformId(rawPlatform)
            ? (rawPlatform as ConnectorPlatform | "desktop")
            : undefined;
        const requestedChannelId = typeof args.channelId === "string" && args.channelId.trim()
          ? args.channelId.trim()
          : undefined;
        const includeOther = args.includeOtherChannels === true
          || Boolean(platform)
          || Boolean(requestedChannelId && requestedChannelId !== grant.channelId);
        const limit = typeof args.limit === "number" ? args.limit : 10;

        let allowedChannelIds: string[];
        if (trustScope === "owner") {
          const threads = ctx.store.listPartnerChannelThreads(grant.agentId, platform);
          allowedChannelIds = requestedChannelId
            ? threads.filter((t) => t.channelId === requestedChannelId).map((t) => t.channelId)
            : threads.map((t) => t.channelId);
        } else if (!includeOther) {
          allowedChannelIds = [grant.channelId];
        } else if (trustScope === "untrusted_external") {
          throw new Error("隐私保护策略：外部公开或未认证渠道禁止跨渠道查询其他对话记录。");
        } else {
          // trusted_external (e.g. multi-user Feishu group): require explicit Boss approval!
          const decision = await ctx.callbacks.requestApproval({
            channelId: grant.channelId,
            taskId: grant.taskId,
            runId: grant.runId,
            agentId: grant.agentId,
            actionKind: "cross_channel_history",
            title: `允许「${grant.agent.name}」在外部群聊中跨渠道查阅历史记录？`,
            detail: {
              requestedPlatform: platform ?? "all",
              requestedChannelId: requestedChannelId ?? null,
              query: query || "(最近记录)",
              sourceChannelId: grant.channelId,
              sourceExternalTitle: grant.externalLink?.externalTitle ?? grant.channelId,
            },
          });
          if (decision !== "approved") {
            return { approved: false, turns: [], message: "老板未批准在当前外部群聊中跨渠道检索历史记录。" };
          }
          const threads = ctx.store.listPartnerChannelThreads(grant.agentId, platform);
          allowedChannelIds = requestedChannelId
            ? threads.filter((t) => t.channelId === requestedChannelId).map((t) => t.channelId)
            : threads.map((t) => t.channelId);
        }

        const turns = ctx.store.searchPartnerChannelHistory({
          agentId: grant.agentId,
          allowedChannelIds,
          query,
          limit,
        });
        const observedMessages = ctx.store.searchObservedChannelEvents({
          allowedChannelIds,
          query,
          limit,
        });
        const hasTurnAttachments = turns.some((t) => Boolean(t.attachments?.length || t.replyAttachments?.length));
        return {
          approved: true,
          trustScope,
          total: turns.length,
          turns,
          ...(observedMessages.length > 0 ? { observedMessages } : {}),
          ...(hasTurnAttachments
            ? {
                attachmentHint:
                  "部分命中记录包含图片或文件附件（见 turns[].attachments[].artifactId / replyAttachments[].artifactId）；如需核查原图或附件内容，请直接调用 artifact_materialize(artifactId) 落盘查看，勿仅凭「[图片]」占位符跳过或向用户重复索要截图。",
              }
            : {}),
        };
      }

      case "external_group_set_reply_mode": {
        if (!ctx.callbacks.onSetExternalReplyMode || grant.externalLink?.sourceKind !== "group" || !grant.externalInboundMessageId) {
          throw new Error("当前对话不是可切换回复方式的外部群聊回合。");
        }
        const rawMode = String(args.mode ?? "").trim();
        if (rawMode !== "reply_message" && rawMode !== "reply_in_thread" && rawMode !== "new_topic") {
          throw new Error("mode 必须是 reply_message、reply_in_thread 或 new_topic 之一。");
        }
        const effectiveMode: ConnectorReplyMode = rawMode === "reply_in_thread" && !grant.externalSupportsThreads
          ? "reply_message"
          : rawMode;
        const reason = typeof args.reason === "string" && args.reason.trim()
          ? args.reason.trim().slice(0, 200)
          : undefined;
        ctx.callbacks.onSetExternalReplyMode({
          runId: grant.runId,
          channelId: grant.channelId,
          mode: effectiveMode,
          reason,
        });
        const modeDesc = effectiveMode === "reply_in_thread"
          ? "在原消息下以话题形式回复（reply_in_thread）"
          : effectiveMode === "new_topic"
            ? "在群内直接发送独立新消息 / 开新话题（new_topic）"
            : "在群主消息流中直接引用回复原消息（reply_message）";
        return {
          ok: true,
          mode: effectiveMode,
          supportsThreads: Boolean(grant.externalSupportsThreads),
          ...(reason ? { reason } : {}),
          note: `本轮最终回复将采用：${modeDesc}。现在直接输出最终回复内容即可，无需重复发送。`,
        };
      }

      case "external_group_relay": {
        if (!ctx.callbacks.onExecuteGroupRelay) {
          throw new Error("当前运行时未启用群内接力能力。");
        }
        const toAgentId = String(args.toAgentId ?? "").trim();
        const message = String(args.message ?? "").trim();
        const handoffSummary = typeof args.handoffSummary === "string" && args.handoffSummary.trim()
          ? args.handoffSummary.trim()
          : undefined;
        if (!toAgentId || !message) {
          throw new Error("external_group_relay 需要目标伙伴 ID (toAgentId) 和群内消息内容 (message)。");
        }
        return ctx.callbacks.onExecuteGroupRelay({
          fromAgentId: grant.agentId,
          fromChannelId: grant.channelId,
          toAgentId,
          message,
          handoffSummary,
          activeRelay: grant.relayContext,
          rootHumanMessageId: grant.rootHumanMessageId,
        });
      }


      case "schedule_list": {
        const orgId = grant.agent.orgId ?? ws.getActiveOrganizationId() ?? undefined;
        let items = ctx.store.background.schedules(undefined, orgId);
        if (args.enabledOnly === true) {
          items = items.filter((s) => s.enabled);
        }
        if (typeof args.toolId === "string" && args.toolId.trim()) {
          const rawTool = args.toolId.trim();
          const resolved = ws.findTool(rawTool);
          items = items.filter((s) => s.toolId === rawTool || (resolved && s.toolId === resolved.id));
        }
        if (typeof args.projectId === "string" && args.projectId.trim()) {
          const pid = args.projectId.trim();
          items = items.filter((s) => s.projectId === pid);
        }
        return { schedules: items };
      }

      case "schedule_upsert": {
        const title = String(args.title ?? "").trim();
        if (!title) throw new Error("定时任务名称（title）不能为空。");
        const rawCadence = String(args.cadence ?? "").trim();
        if (
          rawCadence !== "once"
          && rawCadence !== "hourly"
          && rawCadence !== "daily"
          && rawCadence !== "weekdays"
          && rawCadence !== "weekly"
        ) {
          throw new Error("重复频率（cadence）必须是 once、hourly、daily、weekdays 或 weekly。");
        }
        const cadence = rawCadence as TaskScheduleCadence;
        const timeZone = resolveValidTimeZone(typeof args.timeZone === "string" ? args.timeZone : undefined);
        const nowMs = Date.now();
        let startsAt = typeof args.startsAt === "number" && Number.isSafeInteger(args.startsAt) && args.startsAt > 0
          ? args.startsAt
          : 0;
        if (!startsAt) {
          const parsedTime = parseTimeOfDay(typeof args.timeOfDay === "string" ? args.timeOfDay : undefined) ?? { hour: 9, minute: 0 };
          const weekdays = Array.isArray(args.weekdays)
            ? args.weekdays.filter((w): w is number => typeof w === "number" && Number.isInteger(w) && w >= 0 && w <= 6)
            : undefined;
          startsAt = computeScheduleStartsAt({
            cadence,
            hour: parsedTime.hour,
            minute: parsedTime.minute,
            ...(weekdays?.length ? { weekdays } : {}),
            timeZone,
            nowMs,
          }).startsAt;
        }

        let resolvedToolId: string | undefined;
        if (typeof args.toolId === "string" && args.toolId.trim()) {
          const tool = ws.findTool(args.toolId.trim());
          if (!tool) throw new Error(`未找到小工具「${args.toolId.trim()}」，请先安装或核对标识。`);
          resolvedToolId = tool.id;
        }
        const toolInputJson = args.toolInput !== undefined && args.toolInput !== null
          ? boundText(typeof args.toolInput === "string" ? args.toolInput.trim() : JSON.stringify(args.toolInput), 32_000)
          : undefined;

        const playbookId = typeof args.playbookId === "string" && args.playbookId.trim() ? args.playbookId.trim() : undefined;
        const playbook = playbookId ? ws.listQuickActions().find((q) => q.id === playbookId) : undefined;
        if (playbookId && !playbook) {
          throw new Error(`未找到快捷指令（Playbook）：${playbookId}`);
        }

        const rawText = typeof args.text === "string" ? args.text.trim() : "";
        const text = rawText || playbook?.promptTemplate?.trim() || (resolvedToolId ? "" : title);
        if (!text && !resolvedToolId) {
          throw new Error("请提供定时任务的执行内容（text）、绑定小工具（toolId）或快捷指令（playbookId）。");
        }

        const targetAgentId = ws.resolveAgent(
          typeof args.targetAgentId === "string" && args.targetAgentId.trim() ? args.targetAgentId.trim() : grant.agentId,
          grant.agent.orgId,
        ).id;

        const orgId = grant.agent.orgId ?? ws.getActiveOrganizationId() ?? undefined;
        const projectId = typeof args.projectId === "string" && args.projectId.trim()
          ? args.projectId.trim()
          : undefined;
        if (projectId) {
          const found = ws.findProject(projectId);
          if (!found) throw new Error(`未找到项目：${projectId}`);
        }

        const workflowMode: ScheduleWorkflowMode = args.workflowMode === "team_pipeline" ? "team_pipeline" : "single";
        const schedulePayload = {
          ...(orgId ? { orgId } : {}),
          ...(projectId ? { projectId } : {}),
          title,
          text,
          startsAt,
          timeZone,
          cadence,
          channelId: grant.channelId,
          workflowMode,
          requireApprovalOnWrite: args.requireApprovalOnWrite !== false,
          ...(playbookId ? { playbookId } : {}),
          ...(resolvedToolId ? { toolId: resolvedToolId } : {}),
          ...(toolInputJson ? { toolInputJson } : {}),
          ...(typeof args.notifyConnectorBindingId === "string" && args.notifyConnectorBindingId.trim()
            ? { notifyConnectorBindingId: args.notifyConnectorBindingId.trim() }
            : {}),
          ...(typeof args.notifyExternalChatId === "string" && args.notifyExternalChatId.trim()
            ? { notifyExternalChatId: args.notifyExternalChatId.trim() }
            : {}),
          ...(typeof args.onlyNotifyOnChange === "boolean" ? { onlyNotifyOnChange: args.onlyNotifyOnChange } : {}),
        };

        const existingId = typeof args.scheduleId === "string" && args.scheduleId.trim() ? args.scheduleId.trim() : undefined;
        if (existingId) {
          assertScheduleAccessibleByGrant(ctx, grant, ctx.store.background.schedule(existingId));
        }
        const saved = existingId
          ? (ctx.callbacks.updateSchedule?.(existingId, schedulePayload) ?? ctx.store.updateSchedule(existingId, schedulePayload))
          : ctx.store.createSchedule({ requestId: randomUUID(), ...schedulePayload });
        ctx.callbacks.onMatterChanged?.(grant.channelId);
        return { saved: true, updated: Boolean(existingId), schedule: saved };
      }

      case "schedule_manage": {
        const scheduleId = String(args.scheduleId ?? "").trim();
        const action = String(args.action ?? "").trim();
        if (!scheduleId) throw new Error("请提供定时任务标识（scheduleId）。");
        const existing = ctx.store.background.schedule(scheduleId);
        assertScheduleAccessibleByGrant(ctx, grant, existing);
        if (action === "enable" || action === "disable") {
          ctx.store.setScheduleEnabled(existing.id, action === "enable");
          ctx.callbacks.onMatterChanged?.(grant.channelId);
          return { updated: true, schedule: ctx.store.background.schedule(existing.id) };
        }
        if (action === "run_now") {
          const task = ctx.store.runScheduleNow(existing.id);
          ctx.callbacks.onMatterChanged?.(task.channelId ?? grant.channelId);
          ctx.callbacks.onScheduleTriggered?.();
          return { triggered: true, scheduleId: existing.id, taskId: task.id };
        }
        if (action === "history") {
          const limit = typeof args.limit === "number" && Number.isFinite(args.limit)
            ? Math.max(1, Math.min(50, Math.floor(args.limit)))
            : 16;
          return { scheduleId: existing.id, history: ctx.store.scheduleHistory(existing.id, limit) };
        }
        if (action === "delete") {
          const decision = await ctx.callbacks.requestApproval({
            channelId: grant.channelId,
            taskId: grant.taskId,
            runId: grant.runId,
            agentId: grant.agentId,
            actionKind: "schedule_write",
            title: `允许「${grant.agent.name}」删除定时任务「${existing.title}」？`,
            detail: {
              toolName: "schedule_manage",
              scheduleId: existing.id,
              reason: `将删除定时任务「${existing.title}」（${existing.cadence}）`,
            },
          });
          if (decision !== "approved") {
            return { deleted: false, approved: false, message: "用户未批准删除该定时任务。" };
          }
          ctx.store.deleteSchedule(existing.id);
          ctx.callbacks.onMatterChanged?.(grant.channelId);
          return { deleted: true, approved: true, scheduleId: existing.id };
        }
        throw new Error(`不支持的定时任务操作：${action}`);
      }

      case "watcher_list": {
        const orgId = grant.agent.orgId ?? ws.getActiveOrganizationId() ?? undefined;
        const watchers = ctx.store.background.listWatchers(orgId, args.enabledOnly === true);
        return { watchers };
      }

      case "watcher_upsert": {
        const title = String(args.title ?? "").trim();
        const rawFolder = String(args.folderPath ?? "").trim();
        if (!title || !rawFolder) throw new Error("监听规则名称（title）与监听目录（folderPath）不能为空。");
        const folderPath = resolveGrantPath(grant, rawFolder);
        let resolvedToolId: string | undefined;
        if (typeof args.toolId === "string" && args.toolId.trim()) {
          const tool = ws.findTool(args.toolId.trim());
          if (!tool) throw new Error(`未找到小工具「${args.toolId.trim()}」，请先安装或核对标识。`);
          resolvedToolId = tool.id;
        }
        const extensions = Array.isArray(args.extensions)
          ? args.extensions
              .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
              .map((v) => v.trim().toLowerCase())
              .slice(0, 24)
          : [];
        const targetAgentId = ws.resolveAgent(
          typeof args.targetAgentId === "string" && args.targetAgentId.trim() ? args.targetAgentId.trim() : grant.agentId,
          grant.agent.orgId,
        ).id;
        const orgId = grant.agent.orgId ?? ws.getActiveOrganizationId() ?? undefined;
        const projectId = typeof args.projectId === "string" && args.projectId.trim() ? args.projectId.trim() : undefined;
        if (projectId && !ws.findProject(projectId)) {
          throw new Error(`未找到项目：${projectId}`);
        }
        const watcherPayload = {
          ...(orgId ? { orgId } : {}),
          ...(projectId ? { projectId } : {}),
          title,
          folderPath,
          extensions,
          recursive: args.recursive === true,
          ...(typeof args.globPattern === "string" && args.globPattern.trim() ? { globPattern: args.globPattern.trim() } : {}),
          promptTemplate: typeof args.promptTemplate === "string" ? args.promptTemplate.trim() : "",
          ...(typeof args.playbookId === "string" && args.playbookId.trim() ? { playbookId: args.playbookId.trim() } : {}),
          ...(resolvedToolId ? { toolId: resolvedToolId } : {}),
          channelId: grant.channelId,
          ...(typeof args.notifyConnectorBindingId === "string" && args.notifyConnectorBindingId.trim()
            ? { notifyConnectorBindingId: args.notifyConnectorBindingId.trim() }
            : {}),
          ...(typeof args.notifyExternalChatId === "string" && args.notifyExternalChatId.trim()
            ? { notifyExternalChatId: args.notifyExternalChatId.trim() }
            : {}),
        };
        const existingId = typeof args.watcherId === "string" && args.watcherId.trim() ? args.watcherId.trim() : undefined;
        const save = () => existingId
          ? ctx.store.background.updateWatcher(existingId, watcherPayload, Date.now())
          : ctx.store.background.createWatcher(watcherPayload, Date.now());
        const saved = ctx.callbacks.editTrigger?.("watcher",existingId,save) ?? save();
        ctx.callbacks.onWatchersChanged?.();
        ctx.callbacks.onMatterChanged?.(grant.channelId);
        return { saved: true, updated: Boolean(existingId), watcher: saved };
      }

      case "watcher_manage": {
        const watcherId = String(args.watcherId ?? "").trim();
        const action = String(args.action ?? "").trim();
        if (!watcherId) throw new Error("请提供监听规则标识（watcherId）。");
        const existing = ctx.store.background.watcher(watcherId);
        if (action === "enable" || action === "disable") {
          const updated = ctx.store.background.setWatcherEnabled(existing.id, action === "enable", Date.now());
          ctx.callbacks.onWatchersChanged?.();
          ctx.callbacks.onMatterChanged?.(grant.channelId);
          return { updated: true, watcher: updated };
        }
        if (action === "scan_now") {
          const triggered = ctx.callbacks.onWatcherScanNow ? ctx.callbacks.onWatcherScanNow(existing.id) : 0;
          ctx.callbacks.onMatterChanged?.(grant.channelId);
          return { scanned: true, watcherId: existing.id, triggered };
        }
        if (action === "delete") {
          const decision = await ctx.callbacks.requestApproval({
            channelId: grant.channelId,
            taskId: grant.taskId,
            runId: grant.runId,
            agentId: grant.agentId,
            actionKind: "schedule_write",
            title: `允许「${grant.agent.name}」删除文件夹监听「${existing.title}」？`,
            detail: {
              toolName: "watcher_manage",
              watcherId: existing.id,
              paths: [existing.folderPath],
              reason: `将删除对目录 ${existing.folderPath} 的监听规则「${existing.title}」`,
            },
          });
          if (decision !== "approved") {
            return { deleted: false, approved: false, message: "用户未批准删除该监听规则。" };
          }
          ctx.store.background.deleteWatcher(existing.id);
          ctx.callbacks.onWatchersChanged?.();
          ctx.callbacks.onMatterChanged?.(grant.channelId);
          return { deleted: true, approved: true, watcherId: existing.id };
        }
        throw new Error(`不支持的文件夹监听操作：${action}`);
      }

      case "quick_action_list": {
        const surface = args.surface === "launcher" || args.surface === "context" ? args.surface : undefined;
        const rawProjectId = typeof args.projectId === "string" ? args.projectId.trim() : "";
        let items = ws.listQuickActions({
          ...(surface ? { surface } : {}),
          ...(rawProjectId === "global" ? { projectId: null } : (rawProjectId ? { projectId: rawProjectId } : {})),
        });
        if (args.kind === "agent_prompt" || args.kind === "extension" || args.kind === "transform_copy") {
          items = items.filter((item) => item.kind === args.kind);
        }
        return { quickActions: items };
      }

      case "quick_action_upsert": {
        const title = String(args.title ?? "").trim();
        const kind = args.kind === "agent_prompt" || args.kind === "extension" || args.kind === "transform_copy"
          ? args.kind as QuickActionKind
          : null;
        if (!title || !kind) {
          throw new Error("快捷指令名称（title）与类型（kind: agent_prompt | extension | transform_copy）不能为空。");
        }
        let extensionId = typeof args.extensionId === "string" && args.extensionId.trim() ? args.extensionId.trim() : undefined;
        if (kind === "extension" && extensionId) {
          const matchedTool = ws.findTool(extensionId);
          if (matchedTool) extensionId = matchedTool.id;
        }
        const agentId = typeof args.agentId === "string" && args.agentId.trim()
          ? ws.resolveAgent(args.agentId.trim(), grant.agent.orgId).id
          : (kind === "agent_prompt" ? ws.resolveAgent(grant.agentId, grant.agent.orgId).id : undefined);

        const defaultMode = args.defaultMode === "chat" || args.defaultMode === "task"
          ? args.defaultMode as QuickActionRunMode
          : undefined;
        const acceptsInput = args.acceptsInput === "any" || args.acceptsInput === "text" || args.acceptsInput === "image" || args.acceptsInput === "file" || args.acceptsInput === "folder" || args.acceptsInput === "none"
          ? args.acceptsInput as QuickActionAcceptsInput
          : undefined;
        const transform = args.transform === "strip_formatting" || args.transform === "json_format"
          || args.transform === "json_minify" || args.transform === "url_decode" || args.transform === "url_encode"
          ? args.transform as QuickActionTransform
          : undefined;
        const matchApps = Array.isArray(args.matchApps)
          ? args.matchApps.filter((v): v is string => typeof v === "string")
          : undefined;
        const matchUrlPatterns = Array.isArray(args.matchUrlPatterns)
          ? args.matchUrlPatterns.filter((v): v is string => typeof v === "string")
          : undefined;

        const saved = ws.upsertQuickAction({
          ...(typeof args.id === "string" && args.id.trim() ? { id: args.id.trim() } : {}),
          ...(args.projectId !== undefined
            ? { projectId: typeof args.projectId === "string" && args.projectId.trim() ? args.projectId.trim() : null }
            : {}),
          title,
          ...(typeof args.description === "string" ? { description: args.description.trim() } : {}),
          kind,
          ...(typeof args.slashSlug === "string" && args.slashSlug.trim() ? { slashSlug: args.slashSlug.trim().replace(/^\/+/, "") } : {}),
          ...(defaultMode ? { defaultMode } : {}),
          ...(typeof args.promptTemplate === "string" ? { promptTemplate: args.promptTemplate } : {}),
          ...(typeof args.autoSend === "boolean" ? { autoSend: args.autoSend } : {}),
          ...(extensionId ? { extensionId } : {}),
          ...(typeof args.openInWindow === "boolean" ? { openInWindow: args.openInWindow } : {}),
          ...(transform ? { transform } : {}),
          ...(typeof args.showInLauncher === "boolean" ? { showInLauncher: args.showInLauncher } : {}),
          ...(typeof args.showInContext === "boolean" ? { showInContext: args.showInContext } : {}),
          ...(acceptsInput ? { acceptsInput } : {}),
          ...(matchApps !== undefined ? { matchApps } : {}),
          ...(matchUrlPatterns !== undefined ? { matchUrlPatterns } : {}),
          ...(typeof args.pinned === "boolean" ? { pinned: args.pinned } : {}),
        });
        ctx.callbacks.onMatterChanged?.(grant.channelId);
        return { saved: true, quickAction: saved };
      }

      case "quick_action_delete": {
        const id = String(args.id ?? "").trim();
        if (!id) throw new Error("请提供快捷指令标识（id）。");
        const existing = ws.listQuickActions().find((item) => item.id === id);
        if (!existing) throw new Error(`未找到快捷指令：${id}`);
        if (existing.isBuiltin) throw new Error(`「${existing.title}」为内置快捷指令，不支持删除。`);
        const decision = await ctx.callbacks.requestApproval({
          channelId: grant.channelId,
          taskId: grant.taskId,
          runId: grant.runId,
          agentId: grant.agentId,
          actionKind: "extension_write",
          title: `允许「${grant.agent.name}」删除快捷指令「${existing.title}」？`,
          detail: {
            toolName: "quick_action_delete",
            quickActionId: existing.id,
            reason: `将删除自定义快捷指令「${existing.title}」`,
          },
        });
        if (decision !== "approved") {
          return { deleted: false, approved: false, message: "用户未批准删除该快捷指令。" };
        }
        const res = ws.deleteQuickAction(existing.id);
        ctx.callbacks.onMatterChanged?.(grant.channelId);
        return { deleted: res.deleted, approved: true, id: existing.id };
      }

      case "project_list": {
        const orgId = grant.agent.orgId ?? ws.getActiveOrganizationId() ?? undefined;
        const projects = ws.listProjects(args.includeArchived === true, orgId);
        return { projects };
      }

      case "project_upsert": {
        const existingId = typeof args.id === "string" && args.id.trim() ? args.id.trim() : undefined;
        const existingProj = existingId ? ws.findProject(existingId) : undefined;
        const name = String(args.name ?? "").trim() || existingProj?.name || "";
        if (!name) throw new Error("项目名称（name）不能为空。");
        const orgId = grant.agent.orgId ?? ws.getActiveOrganizationId() ?? undefined;
        const defaultCwd = typeof args.defaultCwd === "string" && args.defaultCwd.trim()
          ? resolveGrantPath(grant, args.defaultCwd)
          : undefined;
        const wikiDir = typeof args.wikiDir === "string" && args.wikiDir.trim()
          ? resolveGrantPath(grant, args.wikiDir)
          : undefined;
        const defaultAgentId = typeof args.defaultAgentId === "string" && args.defaultAgentId.trim()
          ? ws.findResolvedAgent(args.defaultAgentId.trim(), grant.agent.orgId)?.id
          : undefined;
        const contextUrls = Array.isArray(args.contextUrls)
          ? args.contextUrls.filter((v): v is string => typeof v === "string")
          : undefined;
        const skillIds = Array.isArray(args.skillIds)
          ? [...new Set(args.skillIds.filter((v): v is string => typeof v === "string" && v.trim().length > 0).map((v) => v.trim()))]
          : undefined;
        if (skillIds) {
          const allSkillsById = new Map(ctx.store.skills.list().map((s) => [s.id, s]));
          for (const sid of skillIds) {
            if (!allSkillsById.has(sid)) {
              throw new Error(`技能「${sid}」尚未在共享技能库中注册，请先调用 skill_upsert 创建。`);
            }
          }
        }
        const saved = ws.upsertProject({
          ...(typeof args.id === "string" && args.id.trim() ? { id: args.id.trim() } : {}),
          ...(orgId ? { orgId } : {}),
          name,
          ...(typeof args.description === "string" ? { description: args.description.trim() } : {}),
          ...(typeof args.color === "string" && args.color.trim() ? { color: args.color.trim() } : {}),
          ...(defaultCwd !== undefined ? { defaultCwd } : {}),
          ...(wikiDir !== undefined ? { wikiDir } : {}),
          ...(contextUrls !== undefined ? { contextUrls } : {}),
          ...(skillIds !== undefined ? { skillIds } : {}),
          ...(typeof args.icon === "string" && args.icon.trim() ? { icon: args.icon.trim() } : {}),
          ...(args.contextScopeMode === "self" || args.contextScopeMode === "linked" ? { contextScopeMode: args.contextScopeMode } : {}),
          ...(Array.isArray(args.linkedProjectIds) ? { linkedProjectIds: args.linkedProjectIds.filter((v): v is string => typeof v === "string") } : {}),
          ...(Array.isArray(args.linkedChannelIds) ? { linkedChannelIds: args.linkedChannelIds.filter((v): v is string => typeof v === "string") } : {}),
          ...(typeof args.runtimeProviderId === "string" ? { runtimeProviderId: args.runtimeProviderId.trim() || undefined } : {}),
          ...(typeof args.archived === "boolean" ? { archived: args.archived } : {}),
        });
        try {
          const orgWsDir = ctx.store.orgWorkspaceRoot(saved.orgId);
          const scaffold = ensureProjectWikiScaffold(orgWsDir, saved);
          if (scaffold.createdAgents) {
            ctx.store.wikiVersions.recordInitialScaffold(orgWsDir, saved);
          }
          ctx.store.syncProjectWikiFts(saved);
        } catch {
          // Best-effort
        }
        ctx.callbacks.onMatterChanged?.(grant.channelId);
        return { saved: true, project: saved };
      }

      case "working_routine_inspect": {
        if (grant.externalTrustScope && grant.externalTrustScope !== "owner") {
          throw new Error("仅主人会话可查看已记住的工作习惯。");
        }
        const orgId = ctx.store.workspace.findAgent(grant.agentId)?.orgId ?? ws.getActiveOrganizationId() ?? "org:default";
        const requestedProjectId = typeof args.projectId === "string" && args.projectId.trim()
          ? args.projectId.trim()
          : (grant.rootTaskId ? ctx.store.background.findTask(grant.rootTaskId)?.projectId : undefined);
        const includePaused = args.includePaused === true;
        const all = ws.listWorkingRoutines({ orgId, includePaused });
        const filtered = requestedProjectId
          ? all.filter((r) => r.projectId === requestedProjectId || !r.projectId)
          : all;
        const projectNameById = new Map(ws.listProjects(true).map((p) => [p.id, p.name]));
        return {
          count: filtered.length,
          summary: formatWorkingRoutinesPlainLanguage(filtered, projectNameById),
          routines: filtered,
        };
      }

      case "working_routine_update": {
        if (grant.externalTrustScope && grant.externalTrustScope !== "owner") {
          throw new Error("仅主人会话可调整工作习惯。");
        }
        if (isGrantReadonly(grant)) {
          throw new Error("只读模式下不能修改工作习惯。");
        }
        const action = typeof args.action === "string" ? args.action.trim() : "";
        const orgId = ctx.store.workspace.findAgent(grant.agentId)?.orgId ?? ws.getActiveOrganizationId() ?? "org:default";
        const id = typeof args.id === "string" && args.id.trim() ? args.id.trim() : undefined;

        if (action === "delete") {
          if (!id) throw new Error("请指定要删除的习惯 ID（可先调用 working_routine_inspect 查看）。");
          const existing = ws.getWorkingRoutine(id);
          if (!existing || existing.orgId !== orgId) throw new Error("未找到对应的工作习惯。");
          const deleted = ws.deleteWorkingRoutine(id);
          ctx.callbacks.onMatterChanged?.(grant.channelId);
          return { deleted, id };
        }

        if (action === "pause" || action === "activate") {
          if (!id) throw new Error("请指定要调整的习惯 ID。");
          const existing = ws.getWorkingRoutine(id);
          if (!existing || existing.orgId !== orgId) throw new Error("未找到对应的工作习惯。");
          const saved = ws.upsertWorkingRoutine(
            { ...existing, status: action === "pause" ? "paused" : "active" },
            { explicitUserAuthorized: true },
          );
          ctx.callbacks.onMatterChanged?.(grant.channelId);
          return { saved: Boolean(saved), routine: saved };
        }

        if (action === "upsert") {
          const scope = args.scope === "org" ? "org" : "project";
          const inferredProjectId = scope === "project"
            ? (typeof args.projectId === "string" && args.projectId.trim()
              ? args.projectId.trim()
              : (grant.rootTaskId ? ctx.store.background.findTask(grant.rootTaskId)?.projectId : undefined))
            : undefined;
          const existing = id ? ws.getWorkingRoutine(id) : undefined;
          const title = typeof args.title === "string" && args.title.trim()
            ? args.title.trim()
            : existing?.title;
          const steps = Array.isArray(args.steps) && args.steps.length > 0
            ? args.steps
            : existing?.steps;
          if (!title || !steps?.length) {
            throw new Error("请提供习惯标题（title）及至少一个步骤（steps）。");
          }
          const saved = ws.upsertWorkingRoutine(
            {
              ...(id ? { id } : {}),
              orgId,
              ...(inferredProjectId ? { projectId: inferredProjectId } : {}),
              title,
              ...(typeof args.triggerSummary === "string" ? { triggerSummary: args.triggerSummary } : {}),
              ...(Array.isArray(args.intentKinds) ? { intentKinds: args.intentKinds as never } : {}),
              ...(args.projectFacts && typeof args.projectFacts === "object" && !Array.isArray(args.projectFacts)
                ? { projectFacts: args.projectFacts as Record<string, string> }
                : {}),
              steps,
              source: existing ? "hybrid" : "user_stated",
              status: "active",
            },
            { explicitUserAuthorized: true },
          );
          if (!saved) throw new Error("工作习惯包含不允许保存的机密或无效内容。");
          ctx.callbacks.onMatterChanged?.(grant.channelId);
          return { saved: true, routine: saved };
        }

        throw new Error(`不支持的操作：${action}`);
      }

      case "project_wiki_list": {
        const requestedId = typeof args.projectId === "string" ? args.projectId.trim() : "";
        const inferredId = !requestedId && grant.rootTaskId
          ? ctx.store.background.findTask(grant.rootTaskId)?.projectId
          : undefined;
        const projectId = requestedId || inferredId;
        if (!projectId) {
          throw new Error("请提供 projectId（可先调用 project_list 查看项目列表）。");
        }
        const project = ws.getProject(projectId);
        const tree = buildProjectWikiTree({
          orgWorkspaceDir: ctx.store.orgWorkspaceRoot(project.orgId),
          project,
        });
        return tree;
      }

      case "project_wiki_read": {
        const requestedId = typeof args.projectId === "string" ? args.projectId.trim() : "";
        const inferredId = !requestedId && grant.rootTaskId
          ? ctx.store.background.findTask(grant.rootTaskId)?.projectId
          : undefined;
        const projectId = requestedId || inferredId;
        if (!projectId) {
          throw new Error("请提供 projectId（可先调用 project_list 查看项目列表）。");
        }
        const relativePath = typeof args.relativePath === "string" ? args.relativePath.trim() : "";
        if (!relativePath) throw new Error("请提供 relativePath。");
        const rootKey = typeof args.rootKey === "string" && args.rootKey.trim() ? args.rootKey.trim() : "wiki";
        const project = ws.getProject(projectId);
        const orgWorkspaceDir = ctx.store.orgWorkspaceRoot(project.orgId);
        const requestedRevision = typeof args.revision === "number" && Number.isInteger(args.revision) && args.revision > 0
          ? args.revision
          : undefined;
        if (requestedRevision !== undefined && rootKey === "wiki") {
          return ctx.store.wikiVersions.readFileAtRevision(project.id, relativePath, requestedRevision);
        }
        const meta = inspectProjectWikiFileEntry(orgWorkspaceDir, project, rootKey, relativePath);
        if (rootKey === "wiki") {
          ctx.store.wikiVersions.ensureExternalBaseline(orgWorkspaceDir, project, [meta.relativePath]);
        }
        const head = rootKey === "wiki" ? ctx.store.wikiVersions.getFileHead(project.id, meta.relativePath) : undefined;
        if (rootKey === "wiki" && grant.rootTaskId && head) {
          ctx.store.wikiVersions.recordTaskWikiRead(grant.rootTaskId, project.id, meta.relativePath, head.latestSeq);
        }
        if (meta.fileKind === "asset") {
          return {
            ...meta,
            ...(head ? { currentRevision: head.latestSeq, trustLevel: head.trustLevel } : {}),
            isAsset: true,
            note: "该文件为项目资料库中的非文本附件，可直接通过 absolutePath 读取或在项目资料库中预览/下载。",
          };
        }
        const doc = readProjectWikiFile(orgWorkspaceDir, project, rootKey, relativePath);
        return {
          ...doc,
          ...(head ? { currentRevision: head.latestSeq, trustLevel: head.trustLevel, lockedHeadings: head.lockedHeadings } : {}),
        };
      }

      case "project_wiki_history": {
        const requestedId = typeof args.projectId === "string" ? args.projectId.trim() : "";
        const inferredId = !requestedId && grant.rootTaskId
          ? ctx.store.background.findTask(grant.rootTaskId)?.projectId
          : undefined;
        const projectId = requestedId || inferredId;
        if (!projectId) {
          throw new Error("请提供 projectId（可先调用 project_list 查看项目列表）。");
        }
        const project = ws.getProject(projectId);
        const orgWorkspaceDir = ctx.store.orgWorkspaceRoot(project.orgId);
        const rawAction = typeof args.action === "string" ? args.action.trim().toLowerCase() : "log";
        const relativePath = typeof args.relativePath === "string" && args.relativePath.trim()
          ? args.relativePath.trim()
          : undefined;

        if (rawAction === "diff") {
          if (!relativePath) throw new Error("对比版本差异（action='diff'）时必须提供 relativePath。");
          const fromRevision = typeof args.fromRevision === "number" && Number.isInteger(args.fromRevision) && args.fromRevision >= 0
            ? args.fromRevision
            : undefined;
          const toRevision = typeof args.toRevision === "number" && Number.isInteger(args.toRevision) && args.toRevision > 0
            ? args.toRevision
            : undefined;
          const diff = ctx.store.wikiVersions.diffRevisions({
            orgWorkspaceDir,
            project,
            relativePath,
            ...(fromRevision !== undefined ? { fromRevision } : {}),
            ...(toRevision !== undefined ? { toRevision } : {}),
          });
          if (grant.rootTaskId && diff.toSeq > 0) {
            ctx.store.wikiVersions.recordTaskWikiRead(grant.rootTaskId, project.id, diff.relativePath, diff.toSeq);
          }
          return {
            action: "diff",
            projectId: diff.projectId,
            relativePath: diff.relativePath,
            fromSeq: diff.fromSeq,
            toSeq: diff.toSeq,
            isMetaOnly: diff.isMetaOnly,
            stats: diff.stats,
            unified: boundText(diff.unified, 16_000),
            ...(diff.fromRevision ? { fromRevision: diff.fromRevision } : {}),
            ...(diff.toRevision ? { toRevision: diff.toRevision } : {}),
          };
        }

        if (rawAction === "trace") {
          const query = typeof args.query === "string" ? args.query.trim() : "";
          if (!query) throw new Error("溯源追踪（action='trace'）时必须提供 query 关键词或小节标题。");
          if (relativePath) {
            ctx.store.wikiVersions.ensureExternalBaseline(orgWorkspaceDir, project, [relativePath]);
          }
          const limit = typeof args.limit === "number" && Number.isFinite(args.limit) ? args.limit : 15;
          const hits = ctx.store.wikiVersions.traceRule({
            projectId: project.id,
            query,
            ...(relativePath ? { relativePath } : {}),
            limit,
          });
          return { action: "trace", projectId: project.id, query, total: hits.length, hits };
        }

        if (relativePath) {
          ctx.store.wikiVersions.ensureExternalBaseline(orgWorkspaceDir, project, [relativePath]);
        }
        const matterId = typeof args.matterId === "string" && args.matterId.trim() ? args.matterId.trim() : undefined;
        const limit = typeof args.limit === "number" && Number.isFinite(args.limit) ? Math.max(1, Math.min(30, Math.floor(args.limit))) : 15;
        const revisions = ctx.store.wikiVersions.listRevisions({
          projectId: project.id,
          ...(relativePath ? { relativePath } : {}),
          ...(matterId ? { matterId } : {}),
          limit,
        });
        return {
          action: "log",
          projectId: project.id,
          latestSeq: ctx.store.wikiVersions.getLatestProjectSeq(project.id),
          total: revisions.length,
          revisions,
        };
      }

      case "project_wiki_write": {
        if ((grant.externalTrustScope ?? "owner") !== "owner") {
          throw new Error("当前外部会话权限不允许直接写入项目 Wiki。");
        }
        const requestedId = typeof args.projectId === "string" ? args.projectId.trim() : "";
        const inferredId = !requestedId && grant.rootTaskId
          ? ctx.store.background.findTask(grant.rootTaskId)?.projectId
          : undefined;
        const projectId = requestedId || inferredId;
        if (!projectId) {
          throw new Error("请提供 projectId（可先调用 project_list 查看项目列表）。");
        }
        const relativePath = typeof args.relativePath === "string" ? args.relativePath.trim() : "";
        if (!relativePath) throw new Error("请提供 relativePath。");
        const mode = args.mode === "upsert_section" || args.mode === "append_bullets" ? args.mode : "replace";
        const project = ws.getProject(projectId);
        const currentTaskProjectId = grant.rootTaskId
          ? ctx.store.background.findTask(grant.rootTaskId)?.projectId
          : undefined;
        if (currentTaskProjectId && currentTaskProjectId !== project.id) {
          const writeGuard = checkCrossSpaceWriteGuard({
            currentProjectId: currentTaskProjectId,
            isExternalNonOwner: (grant.externalTrustScope ?? "owner") !== "owner",
            allSpaces: ws.listProjects(false, grant.agent.orgId ?? ws.getActiveOrganizationId() ?? undefined),
            targetProjectId: project.id,
          });
          if (!writeGuard.allowed) {
            throw new Error(writeGuard.reason ?? "跨空间参考默认只读，禁止直接写入其他空间的 Wiki。");
          }
        }
        const orgWorkspaceDir = ctx.store.orgWorkspaceRoot(project.orgId);

        let finalContent: string;
        if (mode === "replace") {
          if (typeof args.content !== "string") throw new Error("content 必须是字符串。");
          finalContent = args.content;
        } else {
          let existingRaw: string | null = null;
          try {
            existingRaw = readProjectWikiFile(orgWorkspaceDir, project, "wiki", relativePath).content;
          } catch {
            existingRaw = null;
          }
          const pageTitle = existingRaw
            ? extractMarkdownTitle(existingRaw, basename(relativePath))
            : basename(relativePath).replace(/\.(?:md|markdown)$/i, "");
          const dateStamp = new Date().toISOString().slice(0, 10);
          if (mode === "upsert_section") {
            const sectionHeading = typeof args.sectionHeading === "string" ? args.sectionHeading.trim() : "";
            const body = typeof args.content === "string" ? args.content : "";
            if (!sectionHeading || !body.trim()) {
              throw new Error("mode='upsert_section' 必须提供 sectionHeading 与 content。");
            }
            const patched = upsertMarkdownSection(existingRaw, {
              pageTitle,
              sectionHeading,
              content: body,
              dateStamp,
            });
            finalContent = patched.content;
          } else {
            const bullets = Array.isArray(args.bullets)
              ? args.bullets.filter((b): b is string => typeof b === "string" && b.trim().length > 0)
              : (typeof args.content === "string"
                  ? args.content.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
                  : []);
            if (bullets.length === 0) {
              throw new Error("mode='append_bullets' 必须提供非空的 bullets 数组或 content。");
            }
            const sectionHeading = typeof args.sectionHeading === "string" && args.sectionHeading.trim()
              ? args.sectionHeading.trim()
              : undefined;
            const patched = appendUniqueMarkdownBullets(existingRaw, {
              pageTitle,
              ...(sectionHeading ? { sectionHeading } : {}),
              bullets,
              dateStamp,
            });
            finalContent = patched.content;
          }
        }

        const baseRevision = typeof args.baseRevision === "number" && Number.isInteger(args.baseRevision) && args.baseRevision >= 0
          ? args.baseRevision
          : undefined;
        const reason = typeof args.reason === "string" && args.reason.trim()
          ? args.reason.trim()
          : `${grant.agent.name} 更新 ${relativePath}`;
        const committed = ctx.store.wikiVersions.applyChangeset({
          orgWorkspaceDir,
          project,
          mutations: [{
            op: "write_text",
            relativePath,
            content: finalContent,
            ...(baseRevision !== undefined ? { baseRevision } : {}),
          }],
          provenance: {
            actorType: "agent",
            actorId: grant.agentId,
            trustLevel: 2,
            ...(grant.rootTaskId ? { matterId: grant.rootTaskId } : {}),
            ...(grant.taskId ? { taskId: grant.taskId } : {}),
            runId: grant.runId,
            reason,
          },
        });
        if (committed.conflict) {
          return {
            saved: false,
            conflict: true,
            conflicts: committed.conflicts,
            message: "写入冲突：该文档在你读取之后已被其他任务或用户更新。请先查看 diffSinceBase，融合最新内容并携带最新 currentSeq 作为 baseRevision 后重新提交。",
          };
        }
        const savedDoc = committed.writtenDocs[0] ?? readProjectWikiFile(orgWorkspaceDir, project, "wiki", relativePath);
        if (grant.rootTaskId && committed.revision) {
          ctx.store.wikiVersions.recordTaskWikiRead(grant.rootTaskId, project.id, savedDoc.relativePath, committed.revision.seq);
        }
        ctx.store.syncProjectWikiFts(project);
        ctx.callbacks.onProjectWikiWritten?.({
          projectId: project.id,
          relativePath: savedDoc.relativePath,
          rootTaskId: grant.rootTaskId,
          taskId: grant.taskId,
          runId: grant.runId,
        });
        ctx.callbacks.onMatterChanged?.(grant.channelId);
        return {
          saved: true,
          changed: committed.changed,
          document: savedDoc,
          ...(committed.revision ? { revision: committed.revision.seq } : {}),
        };
      }

      case "project_wiki_save_file": {
        if ((grant.externalTrustScope ?? "owner") !== "owner") {
          throw new Error("当前外部会话权限不允许直接归档文件到项目资料库。");
        }
        const requestedId = typeof args.projectId === "string" ? args.projectId.trim() : "";
        const inferredId = !requestedId && grant.rootTaskId
          ? ctx.store.background.findTask(grant.rootTaskId)?.projectId
          : undefined;
        const projectId = requestedId || inferredId;
        if (!projectId) {
          throw new Error("请提供 projectId（可先调用 project_list 查看项目列表）。");
        }
        const artifactId = typeof args.artifactId === "string" ? args.artifactId.trim() : "";
        const rawSourcePath = typeof args.sourcePath === "string" ? args.sourcePath.trim() : "";
        if (artifactId && rawSourcePath) {
          throw new Error("请仅提供 sourcePath 或 artifactId 中的一项。");
        }
        if (!artifactId && !rawSourcePath) {
          throw new Error("请提供要归档到项目资料库的 sourcePath 或 artifactId。");
        }

        let sourceAbsolutePath: string;
        let fallbackFileName: string | undefined;
        if (artifactId) {
          const resolved = ctx.store.resolveArtifactBlobPath(artifactId);
          sourceAbsolutePath = resolved.path;
          fallbackFileName = resolved.artifact.name;
        } else {
          const candidate = resolveGrantPath(grant, rawSourcePath);
          if (!candidate || !existsSync(candidate)) {
            throw new Error("找不到要归档的源文件。");
          }
          if (basename(candidate) === "mcp.json") {
            throw new Error("不允许归档内部运行时配置文件。");
          }
          sourceAbsolutePath = candidate;
        }

        const relativePath = typeof args.relativePath === "string" ? args.relativePath.trim() : undefined;
        const overwrite = typeof args.overwrite === "boolean" ? args.overwrite : true;
        const reason = typeof args.reason === "string" && args.reason.trim()
          ? args.reason.trim()
          : `${grant.agent.name} 归档项目文件 ${relativePath || fallbackFileName || basename(sourceAbsolutePath)}`;
        const project = ws.getProject(projectId);
        const currentTaskProjectId = grant.rootTaskId
          ? ctx.store.background.findTask(grant.rootTaskId)?.projectId
          : undefined;
        if (currentTaskProjectId && currentTaskProjectId !== project.id) {
          const writeGuard = checkCrossSpaceWriteGuard({
            currentProjectId: currentTaskProjectId,
            isExternalNonOwner: (grant.externalTrustScope ?? "owner") !== "owner",
            allSpaces: ws.listProjects(false, grant.agent.orgId ?? ws.getActiveOrganizationId() ?? undefined),
            targetProjectId: project.id,
          });
          if (!writeGuard.allowed) {
            throw new Error(writeGuard.reason ?? "跨空间参考默认只读，禁止直接向其他空间归档文件。");
          }
        }
        const committed = ctx.store.wikiVersions.applyChangeset({
          orgWorkspaceDir: ctx.store.orgWorkspaceRoot(project.orgId),
          project,
          mutations: [{
            op: "save_asset",
            sourceAbsolutePath,
            ...(relativePath ? { relativePath } : {}),
            ...(fallbackFileName ? { fallbackFileName } : {}),
            overwrite,
          }],
          provenance: {
            actorType: "agent",
            actorId: grant.agentId,
            trustLevel: 2,
            ...(grant.rootTaskId ? { matterId: grant.rootTaskId } : {}),
            ...(grant.taskId ? { taskId: grant.taskId } : {}),
            runId: grant.runId,
            reason,
          },
        });
        const savedFile = committed.savedFiles[0]!;
        ctx.store.syncProjectWikiFts(project);
        ctx.callbacks.onProjectWikiWritten?.({
          projectId: project.id,
          relativePath: savedFile.relativePath,
          rootTaskId: grant.rootTaskId,
          taskId: grant.taskId,
          runId: grant.runId,
        });
        ctx.callbacks.onMatterChanged?.(grant.channelId);
        return {
          saved: true,
          file: savedFile,
          wikiLink: savedFile.wikiLink,
          ...(committed.revision ? { revision: committed.revision.seq } : {}),
          hint: "该文件已直接落盘至项目资料库并出现在目录树中，后续任务也会自动感知；在项目 Wiki 文档中可用相对路径或 [[relativePath|文件名]] 引用，在回复中可用 wikiLink 直达项目资料库。",
        };
      }

      case "project_wiki_search": {
        const query = typeof args.query === "string" ? args.query.trim() : "";
        if (!query) throw new Error("请提供搜索关键词（query）。");
        const limit = typeof args.limit === "number" && Number.isFinite(args.limit) ? Math.max(1, Math.min(20, args.limit)) : 8;
        const requestedId = typeof args.projectId === "string" ? args.projectId.trim() : "";
        const orgId = grant.agent.orgId ?? ws.getActiveOrganizationId() ?? undefined;
        const targetProjects = requestedId
          ? [ws.getProject(requestedId)]
          : ws.listProjects(false, orgId);
        const hits = searchProjectWikiDirect({
          orgWorkspaceDir: ctx.store.orgWorkspaceRoot(orgId),
          projects: targetProjects,
          query,
          limit,
        });
        return { query, hits };
      }

      case "space_list_linked": {
        const orgId = grant.agent.orgId ?? ws.getActiveOrganizationId() ?? undefined;
        const currentProjectId = grant.rootTaskId
          ? ctx.store.background.findTask(grant.rootTaskId)?.projectId
          : undefined;
        const currentProject = currentProjectId ? ws.findProject(currentProjectId) : undefined;
        const allSpaces = ws.listProjects(false, orgId);
        const allExternalLinks = ctx.store.connectors.listChannelLinksForAgent(grant.agentId);
        const currentChannelLink = grant.externalLink
          ? (allExternalLinks.find((l) => l.channelId === grant.channelId) ?? grant.externalLink)
          : undefined;
        const binding = currentChannelLink
          ? ctx.store.connectors.listPartnerConnectors(grant.agentId)
              .find((c) => c.endpoint.id === currentChannelLink.endpointId)?.binding
          : undefined;
        const scope = resolvePeerContextScope({
          currentProject,
          allSpaces,
          currentExternalLink: currentChannelLink,
          allExternalLinks,
          trustScope: grant.externalTrustScope ?? "owner",
          bindingLinkedProjectIds: binding?.scope?.linkedProjectIds,
        });
        const spaceById = new Map(allSpaces.map((s) => [s.id, s]));
        const channelById = new Map(allExternalLinks.map((c) => [c.channelId, c]));
        const mentionedSpaceIds = new Set(scope.explicitMentions.filter((m) => m.kind === "space").map((m) => m.id));
        const mentionedChannelIds = new Set(scope.explicitMentions.filter((m) => m.kind === "channel").map((m) => m.id));
        return {
          currentSpace: currentProject
            ? { id: currentProject.id, name: currentProject.name, contextScopeMode: currentProject.contextScopeMode ?? "self" }
            : null,
          unrestricted: scope.unrestricted,
          allowedSpaces: scope.readableSpaceIds
            .map((id) => spaceById.get(id))
            .filter((p): p is NonNullable<typeof p> => Boolean(p))
            .map((p) => ({
              id: p.id,
              name: p.name,
              description: p.description,
              icon: p.icon,
              color: p.color,
              via: mentionedSpaceIds.has(p.id) ? "mention" : "linked",
            })),
          allowedChannels: scope.readableChannelIds
            .map((id) => channelById.get(id))
            .filter((c): c is NonNullable<typeof c> => Boolean(c))
            .map((c) => ({
              channelId: c.channelId,
              platform: c.platform,
              title: c.externalTitle ?? c.externalChatId,
              sourceKind: c.sourceKind,
              via: mentionedChannelIds.has(c.channelId) ? "mention" : "linked",
            })),
          note: "跨空间 / 跨外部频道引用默认严格只读；请使用 space_read_digest、space_read_wiki 或 channel_read_digest 按需拉取结构化摘要。",
        };
      }

      case "space_read_digest": {
        const spaceId = typeof args.spaceId === "string" ? args.spaceId.trim() : "";
        if (!spaceId) throw new Error("请提供要读取摘要的目标空间标识（spaceId）。");
        const orgId = grant.agent.orgId ?? ws.getActiveOrganizationId() ?? undefined;
        const currentProjectId = grant.rootTaskId
          ? ctx.store.background.findTask(grant.rootTaskId)?.projectId
          : undefined;
        const allSpaces = ws.listProjects(false, orgId);
        const allExternalLinks = ctx.store.connectors.listChannelLinksForAgent(grant.agentId);
        const currentChannelLink = grant.externalLink
          ? (allExternalLinks.find((l) => l.channelId === grant.channelId) ?? grant.externalLink)
          : undefined;
        const binding = currentChannelLink
          ? ctx.store.connectors.listPartnerConnectors(grant.agentId)
              .find((c) => c.endpoint.id === currentChannelLink.endpointId)?.binding
          : undefined;
        const scope = resolvePeerContextScope({
          currentProject: currentProjectId ? ws.findProject(currentProjectId) : undefined,
          allSpaces,
          currentExternalLink: currentChannelLink,
          allExternalLinks,
          trustScope: grant.externalTrustScope ?? "owner",
          bindingLinkedProjectIds: binding?.scope?.linkedProjectIds,
        });
        const isCurrent = currentProjectId === spaceId;
        const targetSpace = isCurrent
          ? ws.findProject(spaceId)
          : (scope.readableSpaceIds.includes(spaceId) ? allSpaces.find((p) => p.id === spaceId) : undefined);
        if (!targetSpace) {
          throw new Error("当前会话未授权读取该空间。请先在空间或外部频道的「关联来源」中勾选该空间。");
        }
        const limit = typeof args.limit === "number" && Number.isFinite(args.limit)
          ? Math.max(1, Math.min(12, Math.floor(args.limit)))
          : 6;
        const matters = ctx.store.background
          .listMatters({ orgId: targetSpace.orgId, projectId: targetSpace.id, limit })
          .map((m) => ({
            id: m.id,
            title: m.title,
            status: m.status,
            disposition: m.disposition,
            summary: boundText(m.bossSummary || m.result?.text || "", 240),
            updatedAt: m.updatedAt,
          }));
        const wikiTree = buildProjectWikiTree({
          orgWorkspaceDir: ctx.store.orgWorkspaceRoot(targetSpace.orgId),
          project: targetSpace,
        });
        const flattenWiki = (nodes: typeof wikiTree.wikiNodes): { relativePath: string; title: string; updatedAt?: number }[] => {
          const out: { relativePath: string; title: string; updatedAt?: number }[] = [];
          const walk = (list: typeof wikiTree.wikiNodes) => {
            for (const n of list) {
              if (n.kind === "file") {
                out.push({ relativePath: n.relativePath, title: n.name, updatedAt: n.updatedAt });
              } else if (n.children?.length) {
                walk(n.children);
              }
              if (out.length >= 20) break;
            }
          };
          walk(nodes);
          return out;
        };
        const wikiFiles = flattenWiki(wikiTree.wikiNodes);
        return {
          readOnly: true,
          space: {
            id: targetSpace.id,
            name: targetSpace.name,
            description: targetSpace.description,
            icon: targetSpace.icon,
            color: targetSpace.color,
          },
          recentMatters: matters,
          wikiFiles,
        };
      }

      case "space_read_wiki": {
        const spaceId = typeof args.spaceId === "string" ? args.spaceId.trim() : "";
        const relativePath = typeof args.relativePath === "string" ? args.relativePath.trim() : "";
        if (!spaceId || !relativePath) {
          throw new Error("请提供目标空间标识（spaceId）和 Wiki 文件路径（relativePath）。");
        }
        const orgId = grant.agent.orgId ?? ws.getActiveOrganizationId() ?? undefined;
        const currentProjectId = grant.rootTaskId
          ? ctx.store.background.findTask(grant.rootTaskId)?.projectId
          : undefined;
        const allSpaces = ws.listProjects(false, orgId);
        const allExternalLinks = ctx.store.connectors.listChannelLinksForAgent(grant.agentId);
        const currentChannelLink = grant.externalLink
          ? (allExternalLinks.find((l) => l.channelId === grant.channelId) ?? grant.externalLink)
          : undefined;
        const binding = currentChannelLink
          ? ctx.store.connectors.listPartnerConnectors(grant.agentId)
              .find((c) => c.endpoint.id === currentChannelLink.endpointId)?.binding
          : undefined;
        const scope = resolvePeerContextScope({
          currentProject: currentProjectId ? ws.findProject(currentProjectId) : undefined,
          allSpaces,
          currentExternalLink: currentChannelLink,
          allExternalLinks,
          trustScope: grant.externalTrustScope ?? "owner",
          bindingLinkedProjectIds: binding?.scope?.linkedProjectIds,
        });
        const isCurrent = currentProjectId === spaceId;
        const targetSpace = isCurrent
          ? ws.findProject(spaceId)
          : (scope.readableSpaceIds.includes(spaceId) ? allSpaces.find((p) => p.id === spaceId) : undefined);
        if (!targetSpace) {
          throw new Error("当前会话未授权读取该空间的 Wiki。请先在「关联来源」中勾选该空间。");
        }
        const rootKey = typeof args.rootKey === "string" && args.rootKey.trim() ? args.rootKey.trim() : "wiki";
        const doc = readProjectWikiFile(ctx.store.orgWorkspaceRoot(targetSpace.orgId), targetSpace, rootKey, relativePath);
        return {
          readOnly: true,
          spaceId: targetSpace.id,
          spaceName: targetSpace.name,
          ...doc,
        };
      }

      case "channel_read_digest": {
        const targetChannelId = typeof args.channelId === "string" ? args.channelId.trim() : "";
        if (!targetChannelId) throw new Error("请提供目标外部频道标识（channelId）。");
        const orgId = grant.agent.orgId ?? ws.getActiveOrganizationId() ?? undefined;
        const currentProjectId = grant.rootTaskId
          ? ctx.store.background.findTask(grant.rootTaskId)?.projectId
          : undefined;
        const allSpaces = ws.listProjects(false, orgId);
        const allExternalLinks = ctx.store.connectors.listChannelLinksForAgent(grant.agentId);
        const currentChannelLink = grant.externalLink
          ? (allExternalLinks.find((l) => l.channelId === grant.channelId) ?? grant.externalLink)
          : undefined;
        const binding = currentChannelLink
          ? ctx.store.connectors.listPartnerConnectors(grant.agentId)
              .find((c) => c.endpoint.id === currentChannelLink.endpointId)?.binding
          : undefined;
        const scope = resolvePeerContextScope({
          currentProject: currentProjectId ? ws.findProject(currentProjectId) : undefined,
          allSpaces,
          currentExternalLink: currentChannelLink,
          allExternalLinks,
          trustScope: grant.externalTrustScope ?? "owner",
          bindingLinkedProjectIds: binding?.scope?.linkedProjectIds,
        });
        const allowedChannel = targetChannelId === grant.channelId
          ? currentChannelLink
          : (scope.readableChannelIds.includes(targetChannelId)
              ? allExternalLinks.find((c) => c.channelId === targetChannelId)
              : undefined);
        if (!allowedChannel) {
          throw new Error("当前会话未授权读取该外部频道。请先在空间的「关联来源」中勾选该外部频道。");
        }
        const query = typeof args.query === "string" ? args.query.trim() : "";
        const limit = typeof args.limit === "number" && Number.isFinite(args.limit)
          ? Math.max(1, Math.min(20, Math.floor(args.limit)))
          : 10;
        const turns = ctx.store.searchPartnerChannelHistory({
          agentId: grant.agentId,
          allowedChannelIds: [allowedChannel.channelId],
          query,
          limit,
        });
        const observedMessages = ctx.store.searchObservedChannelEvents({
          allowedChannelIds: [allowedChannel.channelId],
          query,
          limit,
        });
        return {
          readOnly: true,
          channel: {
            channelId: allowedChannel.channelId,
            platform: allowedChannel.platform,
            title: allowedChannel.externalTitle ?? allowedChannel.externalChatId,
            sourceKind: allowedChannel.sourceKind,
          },
          recentTurns: turns,
          ...(observedMessages.length > 0 ? { observedMessages } : {}),
        };
      }

      case "workspace_read_command": {
        ctx.assertActiveGrant(grant);
        if (!grant.workspaceInspection || (grant.externalTrustScope ?? "owner") !== "owner" || grant.externalLink) {
          throw new Error("当前运行的工作区未启用只读命令检查。");
        }
        const settings = normalizeOsSandboxSettings(ws.getWorkspaceSettingJson<Partial<OsSandboxSettings>>(OS_SANDBOX_SETTING_KEY));
        const result = await inspectWorkspaceCommand({
          command: typeof args.command === "string" ? args.command : "",
          workspace: grant.cwd,
          cwd: typeof args.cwd === "string" ? args.cwd : undefined,
          extraDeniedPaths: settings.extraDeniedPaths,
          signal: ctx.callbacks.getRunAbortSignal?.(grant.runId),
        });
        ctx.assertActiveGrant(grant);
        return result;
      }

      case "workspace_create_temp_file":
      case "workspace_cleanup_temp_file": {
        ctx.assertActiveGrant(grant);
        if (!grant.workspaceTemporaryFiles || (grant.externalTrustScope ?? "owner") !== "owner"
          || grant.externalLink || grant.externalInboundMessageId || isGrantReadonly(grant)) {
          throw new Error("当前运行未获得工作区临时文件权限。");
        }
        const settings = normalizeOsSandboxSettings(ws.getWorkspaceSettingJson<Partial<OsSandboxSettings>>(OS_SANDBOX_SETTING_KEY));
        const deniedPaths = [...defaultSensitivePaths(), ...settings.extraDeniedPaths];
        if (name === "workspace_create_temp_file") {
          if ((args.directory !== undefined && typeof args.directory !== "string")
            || (args.content !== undefined && typeof args.content !== "string")) {
            throw new Error("临时文件的目录和文本内容必须为字符串。");
          }
          return createWorkspaceTemporaryFile(grant, {
            workspace: grant.cwd,
            directory: args.directory,
            filename: typeof args.filename === "string" ? args.filename : "",
            content: args.content,
            deniedPaths,
          });
        }
        return cleanupWorkspaceTemporaryFile(grant, typeof args.id === "string" ? args.id : "", { deniedPaths });
      }

      case "async_command_start": {
        if ((grant.externalTrustScope ?? "owner") !== "owner") {
          throw new Error("当前外部会话权限不允许启动宿主异步后台命令。");
        }
        if (isGrantReadonly(grant)) {
          throw new McpToolDenial("policy_denied", "当前伙伴处于只读安全模式（readonly），禁止启动宿主后台命令。");
        }
        const manager = ctx.callbacks.asyncCommands;
        if (!manager) {
          throw new Error("当前运行时未启用宿主异步命令服务。");
        }
        const command = typeof args.command === "string" ? args.command.trim() : "";
        if (!command) {
          throw new Error("请提供要执行的 shell 命令（command）。");
        }
        const label = typeof args.label === "string" && args.label.trim() ? args.label.trim() : undefined;
        const rawCwd = typeof args.cwd === "string" && args.cwd.trim() ? args.cwd.trim() : "";
        const resolvedCwd = rawCwd ? (isAbsolute(rawCwd) ? rawCwd : resolve(grant.cwd, rawCwd)) : grant.cwd;
        const timeoutSec = typeof args.timeoutSec === "number" && Number.isFinite(args.timeoutSec)
          ? Math.round(args.timeoutSec)
          : undefined;
        const wakeNote = typeof args.wakeNote === "string" && args.wakeNote.trim() ? args.wakeNote.trim() : undefined;
        const wakeOnComplete = typeof args.wakeOnComplete === "boolean" ? args.wakeOnComplete : true;

        const sideChatParentTask = !grant.taskId && isSideChatChannelRef({ id: grant.channelId })
          ? (() => {
              const ch = ws.findChannel(grant.channelId);
              return ch?.parentTaskId ? ctx.store.background.findTask(ch.parentTaskId) : undefined;
            })()
          : undefined;
        const liveTaskSafety = grant.taskId
          ? (ctx.store.background.findTask(grant.taskId)?.executionSafetyMode
            ?? (grant.rootTaskId && grant.rootTaskId !== grant.taskId
              ? ctx.store.background.findTask(grant.rootTaskId)?.executionSafetyMode
              : undefined))
          : sideChatParentTask?.executionSafetyMode;
        const safetyMode = liveTaskSafety ?? (grant.taskId ? "auto_approve" : grant.agent.executionSafetyMode) ?? "auto_approve";
        const expandedDirs = expandAuthorizedDirsForWorktrees(resolvedCwd, [
          grant.cwd,
          ...(grant.outputsDir ? [grant.outputsDir] : []),
          ...(grant.sharedDir ? [grant.sharedDir] : []),
        ]);
        const splitNote = splitNativeQaRemovalRetryNote(command, safetyMode, { cwd: resolvedCwd, authorizedDirs: expandedDirs });
        if (splitNote) throw new Error(splitNote);
        const headlessChromiumGuardNote = macOsHeadlessChromiumKeychainGuardNote(command);
        if (headlessChromiumGuardNote) throw new Error(headlessChromiumGuardNote);
        const unsafeRemoval = safetyMode === "auto_approve" && hasUnsafeShellRemovalForAutoApprove(command, { cwd: resolvedCwd, authorizedDirs: expandedDirs });
        const isExternalSend = safetyMode === "auto_approve"
          ? isPublicPublishOrBroadcastShellCommand(command)
          : isExternalSendShellCommand(command);
        const isDestructive = !isExternalSend && safetyMode !== "full_auto"
          && (unsafeRemoval || isHighRiskDestructiveCommand(command, { cwd: resolvedCwd, authorizedDirs: expandedDirs }));
        const usesUnifiedGate = safetyMode !== "full_auto"
          && Boolean(ctx.callbacks.hasUnifiedRuntimePermissionGate?.(grant.runId));
        if (isDestructive || isExternalSend || usesUnifiedGate) {
          const actionKind = isExternalSend ? "external_send" : "destructive_command";
          const inspection = inspectRuntimePermissionRequest({
            actionKind,
            engineLabel: "后台命令",
            rawTitle: label,
            command,
            toolName: "async_command_start",
            cwd: resolvedCwd,
          });
          const verdict = await ctx.callbacks.requestApproval({
            channelId: grant.channelId,
            taskId: grant.taskId,
            runId: grant.runId,
            agentId: grant.agentId,
            actionKind,
            title: isExternalSend
              ? `允许后台执行对外发送命令：${label ?? boundText(command, 80)}`
              : isDestructive
                ? `允许后台执行高风险命令：${label ?? boundText(command, 80)}`
                : `允许后台执行命令：${label ?? boundText(command, 80)}`,
            summary: inspection.instantSummary,
            options: buildInspectedPermissionOptions(inspection, actionKind, {
              allowSession: Boolean(inspection.grantRule?.canSession),
              allowProject: Boolean(inspection.grantRule?.canProject),
            }),
            detail: {
              source: "runtime_permission",
              requestType: "command_execution",
              toolName: "async_command_start",
              command: boundCommandPreservingEnds(command, 12_000),
              cwd: resolvedCwd,
              ...(label ? { label } : {}),
              ...(!isDestructive && !isExternalSend ? { staticAutoApproveDecision: "allow" } : { staticAutoApproveDecision: "ask" }),
              ...buildInspectionDetailFields(inspection),
              ...(unsafeRemoval ? { interceptionReason: "删除目标超出已授权工作区或涉及核心目录递归删除，请核对将删除的文件。" } : {}),
            },
          });
          if (verdict !== "approved") {
            throw new McpToolDenial("user_denied", "用户拒绝了该后台命令的执行请求。");
          }
        }

        ctx.assertActiveGrant(grant);
        const rootId = grant.rootTaskId ?? grant.taskId;
        const workspaceEnv = ctx.callbacks.resolveWorkspaceEnv?.(grant.runId);
        const job = manager.start({
          command,
          ...(label ? { label } : {}),
          cwd: resolvedCwd,
          ...(workspaceEnv && Object.keys(workspaceEnv).length > 0 ? { extraEnv: workspaceEnv } : {}),
          ...(timeoutSec !== undefined ? { timeoutSec } : {}),
          wakeOnComplete,
          ...(wakeNote ? { wakeNote } : {}),
          runId: grant.runId,
          channelId: grant.channelId,
          agentId: grant.agentId,
          ...(grant.taskId ? { taskId: grant.taskId } : {}),
          ...(rootId ? { rootTaskId: rootId } : {}),
        });
        ctx.callbacks.onAsyncCommandChanged?.(grant.channelId);
        return {
          ok: true,
          job,
          instruction: wakeOnComplete
            ? "后台命令已由 Keyline 宿主启动。请向用户简述正在后台执行的命令并立刻结束本轮回复，切勿轮询等待；命令退出或超时后 Keyline 会自动唤醒你并附带退出码与输出尾部日志。"
            : "后台命令已由 Keyline 宿主启动（wakeOnComplete=false，不会自动唤醒）。",
        };
      }

      case "async_command_status": {
        if ((grant.externalTrustScope ?? "owner") !== "owner") {
          throw new Error("当前外部会话权限不允许查询宿主异步后台命令。");
        }
        const manager = ctx.callbacks.asyncCommands;
        if (!manager) {
          throw new Error("当前运行时未启用宿主异步命令服务。");
        }
        const tailChars = typeof args.tailChars === "number" && Number.isFinite(args.tailChars)
          ? Math.max(0, Math.min(12_000, Math.round(args.tailChars)))
          : 3_000;
        const jobId = typeof args.jobId === "string" && args.jobId.trim() ? args.jobId.trim() : "";
        const scopeRootId = grant.rootTaskId ?? grant.taskId;
        const acknowledgeScope = scopeRootId
          ? { rootTaskId: scopeRootId, agentId: grant.agentId }
          : undefined;
        if (jobId) {
          const job = manager.getStatus(jobId, {
            tailChars,
            acknowledgeByRunId: grant.runId,
            ...(acknowledgeScope ? { acknowledgeScope } : {}),
          });
          if (!job) throw new Error(`找不到后台命令：${jobId}`);
          const sameScope = scopeRootId
            ? (job.rootTaskId === scopeRootId || job.taskId === scopeRootId || job.channelId === grant.channelId)
            : job.channelId === grant.channelId;
          if (!sameScope) {
            throw new Error("无权访问其他会话或任务的后台命令。");
          }
          return {
            job,
            ...(job.status === "running"
              ? { note: "命令仍在宿主后台运行中。请勿循环轮询，结束本轮后 Keyline 会在命令退出时自动唤醒你。" }
              : {}),
          };
        }
        const jobs = manager.listJobs({
          ...(scopeRootId ? { rootTaskId: scopeRootId } : { channelId: grant.channelId }),
          tailChars,
          acknowledgeByRunId: grant.runId,
          ...(acknowledgeScope ? { acknowledgeScope } : {}),
        });
        return { jobs, runningCount: jobs.filter((j) => j.status === "running").length };
      }

      case "async_command_cancel": {
        if ((grant.externalTrustScope ?? "owner") !== "owner") {
          throw new Error("当前外部会话权限不允许取消宿主异步后台命令。");
        }
        if (isGrantReadonly(grant)) {
          throw new McpToolDenial("policy_denied", "当前伙伴处于只读安全模式（readonly），禁止取消宿主后台命令。");
        }
        const manager = ctx.callbacks.asyncCommands;
        if (!manager) {
          throw new Error("当前运行时未启用宿主异步命令服务。");
        }
        const jobId = typeof args.jobId === "string" && args.jobId.trim() ? args.jobId.trim() : "";
        if (!jobId) throw new Error("请提供要取消的后台命令 jobId。");
        const existing = manager.getStatus(jobId, { tailChars: 0 });
        if (!existing) throw new Error(`找不到后台命令：${jobId}`);
        const scopeRootId = grant.rootTaskId ?? grant.taskId;
        const sameScope = scopeRootId
          ? (existing.rootTaskId === scopeRootId || existing.taskId === scopeRootId || existing.channelId === grant.channelId)
          : existing.channelId === grant.channelId;
        if (!sameScope) {
          throw new Error("无权取消其他会话或任务的后台命令。");
        }
        const reason = typeof args.reason === "string" && args.reason.trim() ? args.reason.trim() : "由伙伴主动取消";
        const result = manager.cancel(jobId, { reason, suppressWakeup: true });
        ctx.callbacks.onAsyncCommandChanged?.(grant.channelId);
        return result;
      }

      case "wakeup_watch_create": {
        if ((grant.externalTrustScope ?? "owner") !== "owner") {
          throw new Error("当前外部会话权限不允许创建长周期异步唤醒监听。");
        }
        const manager = ctx.callbacks.asyncWakeups;
        if (!manager) {
          throw new Error("当前运行时未启用长周期异步唤醒服务。");
        }

        const isWatchInGrantScope = (watch: { rootTaskId?: string; taskId?: string; channelId: string }): boolean => {
          const scopeRootId = grant.rootTaskId ?? grant.taskId;
          if (scopeRootId) {
            return watch.rootTaskId === scopeRootId || watch.taskId === scopeRootId;
          }
          return !watch.rootTaskId && !watch.taskId && watch.channelId === grant.channelId;
        };

        const waitId = typeof args.waitId === "string" && args.waitId.trim() ? args.waitId.trim() : undefined;
        const label = typeof args.label === "string" ? args.label.trim() : "";
        const wakePrompt = typeof args.wakePrompt === "string" ? args.wakePrompt.trim() : "";
        if (!waitId) {
          if (!label) throw new Error("请提供简短清晰的监听名称（label）。");
          if (!wakePrompt) throw new Error("请提供触发唤醒后的续跑指令（wakePrompt）。");
        } else {
          const existing = manager.getSummary(waitId);
          if (!existing) throw new Error(`找不到异步唤醒等待单：${waitId}`);
          if (!isWatchInGrantScope(existing)) {
            throw new Error("无权向其他会话或任务的异步唤醒等待单追加触发器。");
          }
        }

        const sideChatParentTask = !grant.taskId && isSideChatChannelRef({ id: grant.channelId })
          ? (() => {
              const ch = ws.findChannel(grant.channelId);
              return ch?.parentTaskId ? ctx.store.background.findTask(ch.parentTaskId) : undefined;
            })()
          : undefined;
        const liveWatchSafety = grant.taskId
          ? (ctx.store.background.findTask(grant.taskId)?.executionSafetyMode
            ?? (grant.rootTaskId && grant.rootTaskId !== grant.taskId
              ? ctx.store.background.findTask(grant.rootTaskId)?.executionSafetyMode
              : undefined))
          : sideChatParentTask?.executionSafetyMode;
        const safetyMode = isGrantReadonly(grant)
          ? "readonly"
          : (liveWatchSafety ?? (grant.taskId ? "auto_approve" : grant.agent.executionSafetyMode) ?? "auto_approve");
        const isReadOnlyAgent = safetyMode === "readonly";

        const rawTriggerSpecs: Array<Record<string, unknown>> = Array.isArray(args.triggers) && args.triggers.length > 0
          ? args.triggers.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object" && !Array.isArray(item)))
          : [args];

        if (rawTriggerSpecs.length === 0) {
          throw new Error("请提供有效的 triggers 触发源数组或单触发 kind 参数。");
        }

        const builtTriggers: CreateWakeupTriggerInput[] = [];
        for (const spec of rawTriggerSpecs) {
          const rawKind = typeof spec.kind === "string" ? spec.kind.trim() : "";
          if (!isWakeupWatchKind(rawKind)) {
            throw new Error(`不支持的异步唤醒方式（kind）：${rawKind || "(空)"}。可选：command_poll / http_poll / tool_poll / connector_event / file_event / webhook_signal / timer / matter_event。`);
          }
          const trigLabel = typeof spec.label === "string" && spec.label.trim()
            ? spec.label.trim()
            : label;

          let canonicalCommandCwd: string | undefined;
          // Enforce safety policy consistent with async_command_start for every trigger channel
          if (rawKind === "command_poll") {
            if (grant.piHostMode && grant.piHostMode !== "local") {
              throw new Error("外部消息或自动触发任务不能注册命令轮询。");
            }
            if (isReadOnlyAgent) {
              throw new Error("当前伙伴处于只读安全模式（readonly），禁止创建 command_poll 命令行轮询；请改用 http_poll（GET）、connector_event、file_event、webhook_signal 或 timer。");
            }
            const command = typeof spec.command === "string" ? spec.command.trim() : "";
            if (!command) throw new Error("command_poll 必须提供探测命令（command）。");
            const rawCwd = typeof spec.cwd === "string" && spec.cwd.trim() ? spec.cwd.trim() : "";
            const resolvedCwd = rawCwd ? expandHomePath(rawCwd, grant.cwd) : grant.cwd;
            canonicalCommandCwd = resolvedCwd;
            const isExternalSend = isExternalSendShellCommand(command);
            const isDestructive = !isExternalSend && safetyMode !== "full_auto" && isHighRiskDestructiveCommand(command, { cwd: resolvedCwd });
            if (isDestructive || isExternalSend) {
              const actionKind = isExternalSend ? "external_send" : "destructive_command";
              const inspection = inspectRuntimePermissionRequest({
                actionKind,
                engineLabel: "定时轮询探测",
                rawTitle: trigLabel || "命令轮询",
                command,
                toolName: "wakeup_watch_create",
                cwd: resolvedCwd,
              });
              const verdict = await ctx.callbacks.requestApproval({
                channelId: grant.channelId,
                taskId: grant.taskId,
                runId: grant.runId,
                agentId: grant.agentId,
                actionKind,
                title: isExternalSend
                  ? `允许挂载含对外发送的定时探测：${trigLabel || "命令轮询"}`
                  : `允许挂载高风险定时探测命令：${trigLabel || "命令轮询"}`,
                summary: inspection.instantSummary,
                options: buildInspectedPermissionOptions(inspection, actionKind, {
                  allowSession: Boolean(inspection.grantRule?.canSession),
                  allowProject: Boolean(inspection.grantRule?.canProject),
                }),
                detail: {
                  source: "runtime_permission",
                  requestType: "command_execution",
                  toolName: "wakeup_watch_create",
                  command: boundText(command, 1_600),
                  cwd: resolvedCwd,
                  label: trigLabel || "命令轮询",
                  ...buildInspectionDetailFields(inspection),
                },
              });
              if (verdict !== "approved") {
                throw new McpToolDenial("user_denied", "用户拒绝了该定时探测命令的挂载请求。");
              }
            }
          } else if (rawKind === "http_poll") {
            const method = typeof spec.method === "string" ? spec.method.trim().toUpperCase() : "GET";
            if (isReadOnlyAgent && method === "POST") {
              throw new Error("当前伙伴处于只读安全模式（readonly），http_poll 仅允许使用 GET 或 HEAD 请求。");
            }
          }

          let resolvedToolId: string | undefined;
          if (rawKind === "tool_poll") {
            const rawTool = typeof spec.toolId === "string" ? spec.toolId.trim() : "";
            if (!rawTool) throw new Error("tool_poll 必须提供小工具标识（toolId）。");
            const tool = ws.findTool(rawTool);
            if (!tool) throw new Error(`未找到小工具「${rawTool}」，请先核对标识或改用其他监听方式。`);
            resolvedToolId = tool.id;
          }

          const rawHeaders = spec.headers && typeof spec.headers === "object" && !Array.isArray(spec.headers)
            ? Object.fromEntries(
              Object.entries(spec.headers as Record<string, unknown>)
                .filter(([k, v]) => k.trim().length > 0 && typeof v === "string")
                .map(([k, v]) => [k.trim(), String(v)]),
            )
            : undefined;
          const rawToolInput = spec.toolInput && typeof spec.toolInput === "object" && !Array.isArray(spec.toolInput)
            ? (spec.toolInput as Record<string, unknown>)
            : undefined;

          builtTriggers.push({
            kind: rawKind,
            ...(spec.role === "primary" || spec.role === "fallback" || spec.role === "progress" || spec.role === "prerequisite"
              ? { role: spec.role as "primary" | "fallback" | "progress" | "prerequisite" }
              : {}),
            ...(trigLabel ? { label: trigLabel } : {}),
            ...(typeof spec.branchHint === "string" && spec.branchHint.trim() ? { branchHint: spec.branchHint.trim() } : {}),
            ...(typeof spec.intervalSec === "number" ? { intervalSec: spec.intervalSec } : {}),
            ...(typeof spec.maxTriggers === "number" ? { maxTriggers: spec.maxTriggers } : {}),
            ...(typeof spec.maxConsecutiveErrors === "number" ? { maxConsecutiveErrors: spec.maxConsecutiveErrors } : {}),
            ...(typeof spec.baselineText === "string" ? { baselineText: spec.baselineText } : {}),
            defaultCwd: grant.cwd,
            config: {
              ...(typeof spec.command === "string" ? { command: spec.command } : {}),
              ...(canonicalCommandCwd ? { cwd: canonicalCommandCwd } : (typeof spec.cwd === "string" ? { cwd: spec.cwd } : {})),
              ...(typeof spec.probeTimeoutSec === "number" ? { probeTimeoutSec: spec.probeTimeoutSec } : {}),
              ...(typeof spec.url === "string" ? { url: spec.url } : {}),
              ...(spec.method === "GET" || spec.method === "POST" || spec.method === "HEAD" ? { method: spec.method as "GET" | "POST" | "HEAD" } : {}),
              ...(rawHeaders && Object.keys(rawHeaders).length > 0 ? { headers: rawHeaders } : {}),
              ...(typeof spec.body === "string" ? { body: spec.body } : {}),
              ...(typeof spec.selector === "string" ? { selector: spec.selector } : {}),
              ...(spec.extractMode === "text" || spec.extractMode === "html" || spec.extractMode === "links" || spec.extractMode === "json"
                ? { extractMode: spec.extractMode as "text" | "html" | "links" | "json" }
                : {}),
              ...(resolvedToolId ? { toolId: resolvedToolId } : {}),
              ...(rawToolInput ? { toolInput: rawToolInput } : {}),
              ...(typeof spec.matchMode === "string" ? { matchMode: spec.matchMode as never } : {}),
              ...(typeof spec.matchPattern === "string" ? { matchPattern: spec.matchPattern } : {}),
              ...(typeof spec.matchFlags === "string" ? { matchFlags: spec.matchFlags } : {}),
              ...(typeof spec.platform === "string" ? { platform: spec.platform } : {}),
              ...(typeof spec.endpointId === "string" ? { endpointId: spec.endpointId } : {}),
              ...(typeof spec.externalChatId === "string" ? { externalChatId: spec.externalChatId } : {}),
              ...(typeof spec.chatTitleContains === "string" ? { chatTitleContains: spec.chatTitleContains } : {}),
              ...(typeof spec.senderMatch === "string" ? { senderMatch: spec.senderMatch } : {}),
              ...(typeof spec.textPattern === "string" ? { textPattern: spec.textPattern } : {}),
              ...(typeof spec.includeLocalBots === "boolean" ? { includeLocalBots: spec.includeLocalBots } : {}),
              ...(typeof spec.targetPath === "string" ? { targetPath: spec.targetPath } : {}),
              ...(spec.fileEventMode === "exists" || spec.fileEventMode === "modified" || spec.fileEventMode === "new_file"
                ? { fileEventMode: spec.fileEventMode as "exists" | "modified" | "new_file" }
                : {}),
              ...(Array.isArray(spec.extensions) ? { extensions: spec.extensions.map(String) } : {}),
              ...(typeof spec.globPattern === "string" ? { globPattern: spec.globPattern } : {}),
              ...(typeof spec.delaySec === "number" ? { delaySec: spec.delaySec } : {}),
              ...(typeof spec.wakeAt === "number" ? { wakeAt: spec.wakeAt } : {}),
              ...(Array.isArray(spec.waitForMatterIds) ? { waitForMatterIds: spec.waitForMatterIds.map(String) } : {}),
              ...(spec.waitMode === "any" || spec.waitMode === "all" ? { waitMode: spec.waitMode as "any" | "all" } : {}),
            },
          });
        }

        const targetAgentId = ws.resolveAgent(
          typeof args.targetAgentId === "string" && args.targetAgentId.trim() ? args.targetAgentId.trim() : grant.agentId,
          grant.agent.orgId,
        ).id;

        const rootId = grant.rootTaskId ?? grant.taskId;
        const watch = manager.create({
          ...(waitId ? { waitId } : {}),
          triggers: builtTriggers,
          label,
          wakePrompt,
          ...(typeof args.reason === "string" && args.reason.trim() ? { reason: args.reason.trim() } : {}),
          ...(typeof args.groupId === "string" && args.groupId.trim() ? { groupId: args.groupId.trim() } : {}),
          ...(typeof args.cancelGroupOnTrigger === "boolean" ? { cancelGroupOnTrigger: args.cancelGroupOnTrigger } : {}),
          ...(args.convergenceMode === "any" || args.convergenceMode === "all" || args.convergenceMode === "recurring"
            ? { convergenceMode: args.convergenceMode }
            : {}),
          ...(typeof args.maxWakeups === "number" ? { maxWakeups: args.maxWakeups } : {}),
          ...(typeof args.maxProgressWakeups === "number" ? { maxProgressWakeups: args.maxProgressWakeups } : {}),
          channelId: grant.channelId,
          agentId: grant.agentId,
          targetAgentId,
          ...(grant.taskId ? { taskId: grant.taskId } : {}),
          ...(rootId ? { rootTaskId: rootId } : {}),
          createdByRunId: grant.runId,
          ...(typeof args.intervalSec === "number" ? { intervalSec: args.intervalSec } : {}),
          ...(typeof args.maxDurationSec === "number" ? { maxDurationSec: args.maxDurationSec } : {}),
          ...(typeof args.expiresAt === "number" ? { expiresAt: args.expiresAt } : {}),
          ...(args.onTimeout === "expire" || args.onTimeout === "wake" ? { onTimeout: args.onTimeout } : {}),
          ...(typeof args.maxTriggers === "number" ? { maxTriggers: args.maxTriggers } : {}),
          ...(typeof args.maxConsecutiveErrors === "number" ? { maxConsecutiveErrors: args.maxConsecutiveErrors } : {}),
          defaultCwd: grant.cwd,
        });
        ctx.callbacks.onWakeupWatchChanged?.(grant.channelId, rootId);
        const hasWebhook = watch.kind === "webhook_signal" || Boolean(watch.triggers?.some((t) => t.kind === "webhook_signal"));
        return {
          ok: true,
          watch,
          ...(watch.signalUrl ? { signalUrl: watch.signalUrl } : {}),
          ...(hasWebhook
            ? { cliHint: `keyline wake ${watch.watchId} --payload '{"ok":true}'` }
            : {}),
          instruction: "长周期异步唤醒等待已由 Keyline 宿主持久化托管（0-Token 值守，跨重启生效）。请向用户简明同步当前状态与已挂起的监测/唤醒条件，并立即结束本轮等待唤醒（切勿循环空等，也不要发让用户手动搁置的 waitMatter 卡片）。",
        };
      }

      case "wakeup_watch_list": {
        if ((grant.externalTrustScope ?? "owner") !== "owner") {
          throw new Error("当前外部会话权限不允许查询异步唤醒监听。");
        }
        const manager = ctx.callbacks.asyncWakeups;
        if (!manager) {
          throw new Error("当前运行时未启用长周期异步唤醒服务。");
        }
        const scopeRootId = grant.rootTaskId ?? grant.taskId;
        const watches = manager.listSummaries({
          onlyActive: args.includeInactive !== true,
          ...(scopeRootId ? { rootTaskId: scopeRootId } : { channelId: grant.channelId, excludeMatters: true }),
        });
        return {
          watches,
          activeCount: watches.filter((w) => w.status === "active").length,
        };
      }

      case "wakeup_watch_cancel": {
        if ((grant.externalTrustScope ?? "owner") !== "owner") {
          throw new Error("当前外部会话权限不允许取消异步唤醒监听。");
        }
        const manager = ctx.callbacks.asyncWakeups;
        if (!manager) {
          throw new Error("当前运行时未启用长周期异步唤醒服务。");
        }
        const scopeRootId = grant.rootTaskId ?? grant.taskId;
        const reason = typeof args.reason === "string" && args.reason.trim() ? args.reason.trim() : "由伙伴主动取消";

        if (args.cancelAll === true) {
          const count = scopeRootId
            ? manager.cancelForMatter(scopeRootId, reason)
            : manager.cancelForChannel(grant.channelId, reason);
          ctx.callbacks.onWakeupWatchChanged?.(grant.channelId, scopeRootId);
          return { cancelledCount: count };
        }

        const groupId = typeof args.groupId === "string" && args.groupId.trim() ? args.groupId.trim() : "";
        if (groupId) {
          const count = manager.cancelGroup(groupId, { rootTaskId: scopeRootId, channelId: grant.channelId }, reason);
          ctx.callbacks.onWakeupWatchChanged?.(grant.channelId, scopeRootId);
          return { groupId, cancelledCount: count };
        }

        const triggerId = typeof args.triggerId === "string" && args.triggerId.trim() ? args.triggerId.trim() : "";
        const explicitWaitId = (typeof args.watchId === "string" && args.watchId.trim() ? args.watchId.trim() : "")
          || (typeof args.waitId === "string" && args.waitId.trim() ? args.waitId.trim() : "");
        const rawTargetId = explicitWaitId || triggerId;
        if (!rawTargetId) {
          throw new Error("请提供 watchId/waitId、triggerId、groupId 或设置 cancelAll: true。");
        }
        const isInScope = (watch: { rootTaskId?: string; taskId?: string; channelId: string }): boolean => {
          if (scopeRootId) {
            return watch.rootTaskId === scopeRootId || watch.taskId === scopeRootId;
          }
          return !watch.rootTaskId && !watch.taskId && watch.channelId === grant.channelId;
        };
        const existing = manager.getSummary(rawTargetId);
        if (!existing) throw new Error(`找不到异步唤醒监听：${rawTargetId}`);
        if (!isInScope(existing)) {
          throw new Error("无权取消其他会话或任务的异步唤醒监听。");
        }
        if (triggerId) {
          const triggerOwner = manager.getSummary(triggerId);
          if (!triggerOwner || !isInScope(triggerOwner)) {
            throw new Error("无权取消其他会话或任务的异步唤醒监听。");
          }
          if (explicitWaitId && triggerOwner.watchId !== existing.watchId) {
            throw new Error("指定的触发通道不属于该异步唤醒等待单。");
          }
        }
        const cancelled = manager.cancel(
          rawTargetId,
          reason,
          triggerId ? { triggerId } : undefined,
        );
        ctx.callbacks.onWakeupWatchChanged?.(grant.channelId, scopeRootId);
        return { cancelled: Boolean(cancelled), watch: cancelled ?? null };
      }

    default:
      return UNHANDLED_MCP_TOOL;
  }
}
