import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { withoutWorkbenchReference } from "../workbench-reference.ts";
import { findRuntimeCatalogEntry, runtimeEngineKey } from "../runtime-catalog.ts";
import { normalizeReasoningEffort, type RuntimeProviderRecord } from "../protocol.ts";
import { normalizeApprovalExternalUrl } from "../approval-links.ts";
import { computeScheduleStartsAt, resolveValidTimeZone } from "../automation-draft.ts";
import {
  inferDecisionQuestionKind,
  isDecisionQuestionKind,
  isDecisionReversibility,
  normalizeStructuredDecisionOptions,
} from "../autonomy-protocol.ts";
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
  readProjectWikiFile,
  resolveProjectWikiRoot,
  searchProjectWikiDirect,
  writeProjectWikiFile,
} from "../project-wiki.ts";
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
  DECLINE_PROPOSALS_OPTION_ID, DEFAULT_SECRETARY_AGENT_ID, MAX_TEXT_BYTES, MAX_UPLOAD_BYTES, boundText, errorMessage, isCustomDecisionOptionId,
  type AgentMcpPolicy, type AgentProfile, type AgentProfileInput, type ApprovalActionKind, type ApprovalDecisionResult,
  type BrowserTakeoverReason, type ChannelRole,
  type ConnectorReplyMode, type ConnectorTrustScope, type DecisionOption, type DecisionQuestionKind, type DecisionReversibility,
  type ExternalChannelLink, type HostToolResult,
  type KtoolImportPreview, type MatterDocumentFormat, type MatterDocumentKind, type MatterDocumentStatus,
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
import { normalizeMatterContextMode, normalizeMatterRelayIntent, resolveMatterRelayContextMode } from "../matter-relay.ts";
import { currentHandoffMail, handoffReceipt } from "../handoff-brief.ts";
import { capabilityToUnlockedToolsets } from "./toolset-registry.ts";
import { buildSkillMarkdown, discoverLocalFilesystemSkills } from "../skills.ts";
import type { AgentStore } from "../store.ts";
import { selectBestOwnerLocally } from "../task-router.ts";
import { discoverRuntimeModels } from "../runtime-adapter.ts";
import { GEMINI_CLI_FALLBACK_MODELS } from "../runtime-catalog.ts";
import type { PartnerCapabilityProfile } from "../partner-capabilities.ts";
import {
  resolveForgettableMemoryScopes,
  resolveReadableMemoryScopes,
  resolveWritableMemoryScope,
} from "../unified-memory.ts";
import {
  ensureMatterSharedDir, inferMimeType, listSharedWorkspaceFiles, materializeArtifactToDir,
  resolveAgentRuntimeSkillsDir, syncAgentRuntimeSkills,
} from "../workspace-isolation.ts";
import {
  MAX_KTOOL_ARCHIVE_BYTES,
  McpToolDenial,
  UNHANDLED_MCP_TOOL,
  assertTaskReadableByGrant,
  buildToolCardSnippet,
  formatToolImportApprovalReason,
  isPathInside,
  parseTimeOfDay,
  requiresToolImportApproval,
  resolveGrantPath,
  resolveToolPackageSource,
  type McpRunGrant,
  type McpToolContext,
} from "./types.ts";

function assertAttachmentGrant(store: AgentStore, grant: McpRunGrant, rootTaskId: string) {
  const grantedRoot = grant.rootTaskId ?? (grant.taskId
    ? store.background.findTask(grant.taskId)?.rootTaskId ?? grant.taskId
    : undefined);
  if (rootTaskId !== grantedRoot) throw new Error("仅可交接当前任务已授权的附件和产物。");
}

function mailAttachments(store: AgentStore, grant: McpRunGrant, input: {
  taskId?: string; rootTaskId?: string; toAgentId?: string; artifactIds: string[]; autoWake: boolean;
}) {
  if (!input.artifactIds.length) return [];
  const source = input.taskId ? store.background.findTask(input.taskId) : undefined;
  const rootId = input.rootTaskId ?? source?.rootTaskId;
  const root = rootId ? store.background.findTask(rootId) : source;
  if (root?.taskKind !== "matter") return input.artifactIds;
  assertAttachmentGrant(store, grant, root.id);
  return store.matterHandoffArtifacts(root, {
    channelId: grant.channelId, sourceTaskId: input.taskId, fromAgentId: grant.agentId, toAgentId: input.toAgentId,
    artifactIds: input.artifactIds, autoWake: input.autoWake && Boolean(input.toAgentId),
  });
}

/** Refresh capabilities without replacing the turn's selected mode. A new read-only restriction always wins. */
export function agentForCapabilityRefresh(current: AgentProfile, saved: AgentProfile): AgentProfile {
  const mode = saved.executionSafetyMode === "readonly"
    ? "readonly" : current.executionSafetyMode ?? saved.executionSafetyMode;
  return mode === saved.executionSafetyMode ? saved : { ...saved, executionSafetyMode: mode };
}

function resolveTargetRuntimeProvider(
  ws: import("../workspace-store.ts").WorkspaceStore,
  rawTarget?: string,
): RuntimeProviderRecord | undefined {
  const clean = rawTarget?.trim();
  if (!clean) return undefined;
  const direct = ws.findProvider(clean);
  if (direct) return direct;
  const needle = clean.toLowerCase();
  const aliasMap: Record<string, string> = {
    agy: "antigravity",
    "antigravity": "antigravity",
    claude: "claude-code",
    "claude-code": "claude-code",
    "claude code": "claude-code",
    codex: "codex",
    opencode: "opencode",
    gemini: "gemini",
    keyline: "keyline-ai",
    "keyline-ai": "keyline-ai",
    "keyline ai": "keyline-ai",
  };
  const canonicalNeedle = aliasMap[needle] ?? needle;
  const candidates = ws.listProviders().filter((p) => {
    const key = runtimeEngineKey(p).toLowerCase();
    const preset = (p.preset ?? "").toLowerCase();
    const cat = findRuntimeCatalogEntry(p);
    const catId = (cat?.id ?? "").toLowerCase();
    const shortName = (cat?.shortName ?? "").toLowerCase();
    const name = p.name.toLowerCase();
    return (
      key === canonicalNeedle
      || preset === canonicalNeedle
      || catId === canonicalNeedle
      || shortName === canonicalNeedle
      || name === canonicalNeedle
      || key === needle
      || preset === needle
      || shortName === needle
      || name.includes(needle)
    );
  });
  return candidates.find((p) => p.available) ?? candidates[0];
}

export async function handleTeamMcpTool(
  ctx: McpToolContext,
  grant: McpRunGrant,
  name: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  const ws = ctx.store.workspace;
  switch (name) {
      case "runtime_list_providers": {
        const queryRaw = typeof args.providerId === "string" ? args.providerId.trim() : "";
        const queryLower = queryRaw.toLowerCase();
        const includeModels = args.includeModels !== false;
        const refreshModels = args.refreshModels === true;
        const includeUnavailable = args.includeUnavailable === true;

        const allProviders = ws.listProviders();
        let matched = allProviders;
        if (queryRaw) {
          const exact = allProviders.filter((p) => (
            p.id === queryRaw
            || p.id.toLowerCase() === queryLower
            || p.preset?.toLowerCase() === queryLower
          ));
          matched = exact.length > 0
            ? exact
            : allProviders.filter((p) => (
              p.name.toLowerCase().includes(queryLower)
              || (p.command?.toLowerCase().includes(queryLower) ?? false)
            ));
        } else if (!includeUnavailable) {
          const availableOnly = allProviders.filter((p) => p.available);
          matched = availableOnly.length > 0 ? availableOnly : allProviders;
        }

        const sorted = [...matched].sort((a, b) => Number(b.available) - Number(a.available));
        const providers = await Promise.all(sorted.map(async (provider) => {
          const health = ctx.callbacks.getRuntimeQuickHealth
            ? ctx.callbacks.getRuntimeQuickHealth(provider)
            : {
              providerId: provider.id,
              providerName: provider.name,
              preset: provider.preset,
              status: provider.available ? "ok" : "unavailable",
            };

          let modelCatalog: {
            source: string;
            configuredDefault?: string;
            models: { id: string; displayName: string; description?: string; isDefault?: boolean }[];
            note?: string;
          } | undefined;
          if (includeModels && (provider.available || Boolean(queryRaw))) {
            try {
              const catalog = ctx.callbacks.listRuntimeModels
                ? await ctx.callbacks.listRuntimeModels(provider.id, refreshModels)
                : await discoverRuntimeModels(provider, [...GEMINI_CLI_FALLBACK_MODELS]);
              modelCatalog = {
                source: catalog.source,
                ...(catalog.configuredDefault ? { configuredDefault: catalog.configuredDefault } : {}),
                models: catalog.models.map((m) => ({
                  id: m.id,
                  displayName: m.displayName,
                  ...(m.description ? { description: m.description } : {}),
                  ...(m.isDefault ? { isDefault: true } : {}),
                })),
                ...(catalog.note ? { note: catalog.note } : {}),
              };
            } catch (err) {
              modelCatalog = {
                source: "error",
                models: [],
                note: errorMessage(err),
              };
            }
          }

          return {
            id: provider.id,
            engineKey: runtimeEngineKey(provider),
            name: provider.name,
            ...(provider.preset ? { preset: provider.preset } : {}),
            kind: provider.kind,
            ...(provider.command ? { command: provider.command } : {}),
            available: provider.available,
            ...(provider.detectedVersion ? { detectedVersion: provider.detectedVersion } : {}),
            health,
            ...(modelCatalog ? {
              modelSource: modelCatalog.source,
              ...(modelCatalog.configuredDefault ? { configuredDefaultModel: modelCatalog.configuredDefault } : {}),
              models: modelCatalog.models,
              ...(modelCatalog.note ? { modelNote: modelCatalog.note } : {}),
            } : {}),
          };
        }));

        return {
          providers,
          totalConfigured: allProviders.length,
          availableCount: allProviders.filter((p) => p.available).length,
          usageHint: "Use provider.id as runtimeProviderId and models[].id as model in team_upsert_agent (pass model: '' to use the CLI default).",
        };
      }

      case "runtime_failover_get": {
        if (!ctx.callbacks.getRuntimeFailover) return UNHANDLED_MCP_TOOL;
        return ctx.callbacks.getRuntimeFailover(args);
      }

      case "runtime_failover_update": {
        if (!ctx.callbacks.configureRuntimeFailover) return UNHANDLED_MCP_TOOL;
        ctx.assertActiveGrant(grant);
        return ctx.callbacks.configureRuntimeFailover(args, async ({ engineName, targets, reservePercent }) => {
          const result = await ctx.callbacks.requestApproval({
            channelId: grant.channelId,
            taskId: grant.taskId,
            runId: grant.runId,
            agentId: grant.agentId,
            actionKind: "budget_override",
            title: "确认可能计费的备用模型",
            summary: `「${engineName}」的备用规则包括 ${targets.join("、")}，接力执行可能从余额扣费或产生 API 费用。`,
            detail: { engineName, targets, reservePercent, toolName: name },
          });
          if (result !== "approved") throw new McpToolDenial("user_denied", "用户未批准可能计费的备用模型，规则保持原值。");
          ctx.assertActiveGrant(grant);
        });
      }

      case "team_list_agents": {
        const channel = ws.getChannel(grant.channelId);
        const loads = ctx.callbacks.listRunningAgentCounts();
        const rawEntries = ws.listAgents(false, grant.agent.orgId).map((profile) => ({ profile, role: "partner" }));
        const capabilities = ctx.callbacks.getPartnerCapabilities?.(rawEntries.map((item) => item.profile)) ?? {};
        const formatAgentRow = (profile: AgentProfile, role: string) => {
          const effectiveMofli = profile.avatar?.mofli ?? designDistinctPartnerAppearance({
            id: profile.id,
            name: profile.name,
            description: profile.description,
          }).mofli;
          const appearance = describePartnerAppearance(effectiveMofli);
          const cap = capabilities[profile.id];
          return {
            id: profile.id, slug: profile.slug, name: profile.name,
            description: profile.description, role,
            canManagePartners: Boolean(profile.mcpPolicy?.partnerAdmin),
            ...(cap?.skills.length ? { skills: cap.skills } : {}),
            ...(cap?.mcpServers.length ? { mcpServers: cap.mcpServers } : {}),
            ...(cap?.connectors.length ? { connectors: cap.connectors } : {}),
            ...(cap?.defaultCwd ? { defaultCwd: cap.defaultCwd } : {}),
            workspacePolicy: profile.workspacePolicy,
            runtimeProviderId: profile.runtimeProviderId,
            ...(typeof profile.runtimeOverride?.model === "string" && profile.runtimeOverride.model.trim()
              ? { model: profile.runtimeOverride.model.trim() }
              : {}),
            ...(cap?.runtimeHealth ? { runtime: cap.runtimeHealth } : {}),
            ...(appearance ? { appearance: appearance.summary, color: appearance.colorId ?? appearance.colorHex, material: appearance.material } : {}),
            activeRuns: loads[profile.id] ?? 0, maxConcurrency: profile.maxConcurrency,
            chatLink: `keyline://agent/${profile.id}`,
            configLink: `keyline://agent/${profile.id}/config`,
          };
        };
        return rawEntries.map(({ profile, role }) => formatAgentRow(profile, role));
      }

      case "team_list_active_runs": {
        const trustScope = grant.externalTrustScope ?? "owner";
        const orgId = grant.agent.orgId;
        const requestedAgentRaw = typeof args.agentId === "string" ? args.agentId.trim() : "";
        let filterAgentId: string | undefined;
        if (requestedAgentRaw) {
          const resolved = ws.findAgent(requestedAgentRaw)
            ?? ws.listAgents(true, orgId).find((a) => a.slug === requestedAgentRaw || a.name === requestedAgentRaw);
          filterAgentId = resolved?.id ?? requestedAgentRaw;
        }

        const rawDetails = ctx.callbacks.listActiveRunDetails?.(orgId) ?? [];
        const scoped = trustScope === "owner"
          ? rawDetails
          : rawDetails.filter((item) => item.channelId === grant.channelId);
        const filtered = filterAgentId
          ? scoped.filter((item) => item.agentId === filterAgentId)
          : scoped;

        const byAgent: Record<string, number> = {};
        const runs = filtered.map((item) => {
          byAgent[item.agentId] = (byAgent[item.agentId] ?? 0) + 1;
          return {
            ...item,
            isCurrentRun: item.runId === grant.runId,
          };
        });

        return {
          trustScope,
          total: runs.length,
          byAgent,
          runs,
          ...(trustScope !== "owner"
            ? {
                note: "当前为外部渠道，仅返回当前会话内的活跃运行记录；完整组织级运行清单请在 Keyline 主对话（owner 作用域）中查询。",
              }
            : {}),
        };
      }

      case "team_create_task": {
        const title = String(args.title ?? "").trim();
        const text = String(args.text ?? "").trim();
        if (!title || !text) throw new Error("任务标题和内容不能为空。");
        const channel = ws.getChannel(grant.channelId);
        const assigneeAgentId = ws.resolveAgent(
          typeof args.assigneeAgentId === "string" && args.assigneeAgentId.trim() ? args.assigneeAgentId.trim() : grant.agentId,
          channel.orgId ?? grant.agent.orgId,
        ).id;
        const rawReviewerAgentId = typeof args.reviewerAgentId === "string" && args.reviewerAgentId.trim()
          ? args.reviewerAgentId.trim() : undefined;
        const reviewerAgentId = rawReviewerAgentId && ws.findAgent(rawReviewerAgentId) ? rawReviewerAgentId : undefined;
        const task = ctx.store.createBackgroundTask({
          requestId: `mcp:${grant.runId}:${randomBytes(6).toString("hex")}`,
          title, text,
          channelId: grant.channelId,
          assigneeAgentId,
          parentTaskId: grant.taskId,
          workspaceMode: typeof args.workspaceMode === "string"
            ? args.workspaceMode as "shared" | "isolated_dir" | "git_worktree" : undefined,
          maxReviewRounds: channel.guardrails.maxReviewRounds,
          priority: typeof args.priority === "number" ? args.priority : 0,
        });
        const deps = Array.isArray(args.dependsOnTaskIds) ? args.dependsOnTaskIds : [];
        for (const dep of deps) {
          if (typeof dep === "string" && dep.trim()) ws.addDependency(task.id, dep.trim());
        }
        ctx.callbacks.onTaskCreated(task.id, grant.channelId);
        return { taskId: task.id, status: task.status, assigneeAgentId, reviewerAgentId, dependsOn: ws.listDependencies(task.id) };
      }

      case "team_get_task": {
        const taskId = String(args.taskId ?? "").trim();
        const detail = ctx.store.backgroundDetail(taskId, false);
        assertTaskReadableByGrant(ctx, grant, detail.task, "不能跨频道访问该任务。");
        return {
          task: detail.task,
          reviews: ws.listReviews(taskId),
          dependenciesMet: ws.areDependenciesMet(taskId),
        };
      }

      case "team_send_mail": {
        const taskId = typeof args.taskId === "string" ? args.taskId : grant.taskId;
        const toAgentId = typeof args.toAgentId === "string" ? args.toAgentId : undefined;
        const artifactIds = Array.isArray(args.artifactIds) ? args.artifactIds.map(String) : [];
        const mail = ws.sendMail({
          channelId: grant.channelId,
          taskId,
          fromAgentId: grant.agentId,
          toAgentId,
          kind: args.kind as "delegate" | "question" | "answer" | "handoff" | "review_request" | "status",
          subject: String(args.subject ?? ""),
          body: String(args.body ?? ""),
          artifactIds: mailAttachments(ctx.store, grant, { taskId, toAgentId, artifactIds, autoWake: args.autoWake === true }),
          hopCount: typeof args.hopCount === "number" ? args.hopCount : 1,
        });
        ctx.callbacks.onMailSent(mail.id, grant.channelId, mail.toAgentId, args.autoWake === true);
        return mail;
      }

      case "team_read_mail": {
        if (args.currentHandoff !== undefined && typeof args.currentHandoff !== "boolean") {
          throw new Error("currentHandoff 必须为布尔值。");
        }
        if (args.currentHandoff === true) {
          const mail = currentHandoffMail(ws, grant);
          if (!mail) throw new Error("当前步骤没有可读取的交接原文。");
          // Limit a page even with escaped control characters in a 10 KiB tool result.
          const pages = mail.body.match(/[\s\S]{1,1400}/gu) ?? [];
          const page = args.page ?? 1;
          if (typeof page !== "number" || !Number.isInteger(page) || page < 1 || page > pages.length) {
            throw new Error("交接原文页码无效。");
          }
          return {
            messages: [{ id: mail.id, body: pages[page - 1] }], page, pages: pages.length,
            ...(page < pages.length ? { nextPage: page + 1 } : {}),
          };
        }
        if (args.page !== undefined) throw new Error("仅支持按页读取当前交接原文，请传 currentHandoff: true。");
        const messages = ws.listMail({
          channelId: grant.channelId,
          toAgentId: grant.agentId,
          unreadOnly: args.unreadOnly === true,
          limit: typeof args.limit === "number" ? args.limit : 20,
        });
        if (args.markRead !== false && messages.length) {
          ws.markMailRead(messages.map(({ id }) => id));
        }
        return { messages };
      }

      case "team_submit_review": {
        return ctx.callbacks.onSubmitReview({
          taskId: String(args.taskId ?? ""),
          reviewerAgentId: grant.agentId,
          verdict: args.verdict as Exclude<ReviewVerdict, "pending">,
          summary: String(args.summary ?? ""),
          issues: Array.isArray(args.issues) ? args.issues.map(String) : [],
        });
      }

      case "matter_create":
      case "secretary_create_matter": {
        const routing = grant.privateChatTaskRouting;
        const channel = routing ? ws.getChannel(grant.channelId) : undefined;
        const source = routing ? ctx.store.getRunSubmissionMeta(grant.runId) : undefined;
        if (routing && (!channel || channel.archived || channel.kind !== "direct" || !source
          || source.channelId !== channel.id || source.agentId !== grant.agentId || source.backgroundTaskId)) {
          throw new Error("当前伙伴私聊已无法发起任务，请回到原对话重试。");
        }
        const requestId = routing ? `chat-matter:${grant.runId}` : `matter:${grant.runId}:${randomBytes(6).toString("hex")}`;
        const receipt = (matter: ReturnType<AgentStore["createBackgroundTask"]>, reused = false) => {
          const owner = ws.resolveAgent(matter.assigneeAgentId ?? grant.agentId, matter.orgId ?? grant.agent.orgId);
          return {
            matterId: matter.id,
            title: matter.title,
            ownerAgentId: owner.id,
            ownerName: owner.name,
            collaboratorIds: [] as string[],
            matterPhase: matter.matterPhase,
            taskLink: `keyline://task/${matter.id}`,
            ownerChatLink: `keyline://agent/${owner.id}`,
            ...(reused ? { reused: true } : {}),
          };
        };
        if (routing) {
          const existing = ctx.store.findBackgroundRequest(requestId);
          if (existing) return receipt(existing, true);
        }
        // A private chat reference is scoped to that turn. Do not copy it into a new task,
        // even when the model repeats the original message in its brief.
        const title = withoutWorkbenchReference(String(args.title ?? "").trim());
        const brief = withoutWorkbenchReference(String(args.brief ?? "").trim());
        if (!title || !brief) throw new Error("事项标题和任务说明不能为空。");
        const canDelegateTeam = grant.agent.mcpPolicy.team !== false;
        const orgId = channel?.orgId ?? grant.agent.orgId;
        const agents = ws.listAgents(false, orgId);
        const ownerAgent: AgentProfile = ws.findPrimaryPartner(orgId) ?? grant.agent;
        const collaboratorIds: string[] = [];
        if (routing && [ownerAgent.id, ...collaboratorIds].some(id => !agents.some(agent =>
          agent.id === id && agent.orgId === orgId && !agent.archived))) {
          throw new Error("任务负责人和协作者必须属于当前工作区且未归档。");
        }
        const bossSummary = typeof args.bossSummary === "string" && args.bossSummary.trim()
          ? boundText(args.bossSummary.trim(), 180)
          : (ownerAgent.id === grant.agentId ? `已由 ${ownerAgent.name} 开启后台推进` : `已交由 ${ownerAgent.name} 牵头推进`);
        let resolvedProjectId: string | undefined;
        if (typeof args.projectId === "string" && args.projectId.trim()) {
          const foundProject = ws.findProject(args.projectId.trim());
          if (foundProject && (routing ? !foundProject.archived && foundProject.orgId === orgId
            : !orgId || foundProject.orgId === orgId)) {
            resolvedProjectId = foundProject.id;
          }
        }
        const sourceText = source && withoutWorkbenchReference(source.text.trim());
        const briefBudget = MAX_TEXT_BYTES - Buffer.byteLength(sourceText ?? "");
        const text = sourceText
          ? sourceText + (sourceText !== brief && briefBudget > 4 ? boundText(`\n\n【任务补充说明】\n${brief}`, briefBudget) : "")
          : brief;
        const matter = ctx.store.createBackgroundTask({
          ...(orgId ? { orgId } : {}),
          ...(resolvedProjectId ? { projectId: resolvedProjectId } : {}),
          requestId,
          title: boundText(title, 240),
          titleSource: "explicit",
          text,
          sourceRunId: grant.runId,
          ...(source ? { sourceMessageId: source.userId, attachments: source.artifacts.map(({ id }) => ({ artifactId: id })) } : {}),
          ...(routing?.executionSafetyMode ? { executionSafetyMode: routing.executionSafetyMode } : {}),
          ...(routing?.runtimeProviderId && ownerAgent.id === grant.agentId ? { runtimeProviderId: routing.runtimeProviderId } : {}),
          channelId: grant.channelId,
          assigneeAgentId: ownerAgent.id,
          taskKind: "matter",
          matterPhase: "running",
          bossSummary,
        });
        ws.sendMail({
          channelId: grant.channelId,
          taskId: matter.id,
          rootTaskId: matter.id,
          fromAgentId: grant.agentId,
          toAgentId: ownerAgent.id,
          kind: "delegate",
          subject: ownerAgent.id === grant.agentId ? `开启任务：${matter.title}` : `任务指派：${matter.title}`,
          body: brief,
          metadata: { collaboratorIds },
        });
        ctx.callbacks.onTaskCreated(matter.id, grant.channelId);
        return receipt(matter);
      }

      case "task_plan_steps":
      case "team_plan_subtasks": {
        const currentTask = grant.taskId ? ctx.store.background.findTask(grant.taskId) : undefined;
        const rootTaskId = typeof args.rootTaskId === "string" && args.rootTaskId.trim()
          ? args.rootTaskId.trim()
          : (currentTask?.rootTaskId ?? currentTask?.id);
        if (!rootTaskId) throw new Error("请指定需要拆解的顶层事项标识（rootTaskId）。");
        const matter = ctx.store.background.task(rootTaskId);
        const steps = Array.isArray(args.steps) ? args.steps as Record<string, unknown>[] : [];
        if (!steps.length) throw new Error("至少需要拆解 1 个子步骤。");
        const channel = ws.getChannel(grant.channelId);
        const sourceTaskId = currentTask && (currentTask.rootTaskId ?? currentTask.id) === matter.id
          ? currentTask.id
          : undefined;
        const keyToTaskId = new Map<string, string>();
        const created: {
          key: string;
          taskId: string;
          title: string;
          assigneeAgentId: string;
          runtimeProviderId?: string;
          runtimeModel?: string;
          targetNode?: import("../protocol.ts").TaskTargetNodeSpec;
          dependsOn: string[];
        }[] = [];

        const dispatchSteps = steps.map((step) => {
          const key = String(step.key ?? "").trim();
          const title = String(step.title ?? "").trim();
          const text = String(step.text ?? "").trim();
          if (!key || !title || !text) throw new Error("每个子步骤必须包含 key、title 和 text。");
          const assigneeAgentId = ws.resolveAgent(
            typeof step.assigneeAgentId === "string" && step.assigneeAgentId.trim() ? step.assigneeAgentId.trim() : grant.agentId,
            matter.orgId ?? grant.agent?.orgId,
          ).id;
          const rawReviewerAgentId = typeof step.reviewerAgentId === "string" && step.reviewerAgentId.trim()
            ? step.reviewerAgentId.trim() : undefined;
          const reviewerAgentId = rawReviewerAgentId && ws.findAgent(rawReviewerAgentId) ? rawReviewerAgentId : undefined;
          const rawTargetNode = step.targetNode && typeof step.targetNode === "object" && !Array.isArray(step.targetNode)
            ? (step.targetNode as Record<string, unknown>)
            : undefined;
          const targetNode: import("../protocol.ts").TaskTargetNodeSpec | undefined = rawTargetNode
            ? (() => {
                const spec: import("../protocol.ts").TaskTargetNodeSpec = {};
                if (typeof rawTargetNode.nodeId === "string" && rawTargetNode.nodeId.trim()) spec.nodeId = rawTargetNode.nodeId.trim();
                if (rawTargetNode.os === "darwin" || rawTargetNode.os === "win32" || rawTargetNode.os === "linux") spec.os = rawTargetNode.os;
                if (typeof rawTargetNode.arch === "string" && rawTargetNode.arch.trim()) spec.arch = rawTargetNode.arch.trim();
                if (Array.isArray(rawTargetNode.toolchains)) {
                  const tc = rawTargetNode.toolchains.filter((t): t is string => typeof t === "string" && t.trim().length > 0).map((t) => t.trim());
                  if (tc.length) spec.toolchains = tc;
                }
                if (typeof rawTargetNode.requireRemoteExec === "boolean") spec.requireRemoteExec = rawTargetNode.requireRemoteExec;
                if (typeof rawTargetNode.queueIfOffline === "boolean") spec.queueIfOffline = rawTargetNode.queueIfOffline;
                return Object.keys(spec).length > 0 ? spec : undefined;
              })()
            : undefined;
          const targetsDevice = Boolean(targetNode?.nodeId || targetNode?.os || targetNode?.arch
            || targetNode?.toolchains?.length || targetNode?.requireRemoteExec);
          if (assigneeAgentId === grant.agentId && !targetsDevice && args.scheduleSelf !== true) {
            throw new Error(`子步骤「${title}」将由当前伙伴在后台独立执行。确需排期请设置 scheduleSelf=true；本轮自行推进或记录进度请用 update_plan（若引擎提供）或直接执行。`);
          }
          return { key, title, text, assigneeAgentId, reviewerAgentId, targetNode, priority: step.priority };
        });

        for (const { key, title, text, assigneeAgentId, reviewerAgentId, targetNode, priority } of dispatchSteps) {
          // Locked primary model: task_plan_steps no longer switches main-line execution engines.
          // Steps inherit the Matter's locked primary model; cross-engine help uses run_engine_subagent.
          const sub = ctx.store.createBackgroundTask({
            ...(matter.orgId ? { orgId: matter.orgId } : {}),
            ...(matter.projectId ? { projectId: matter.projectId } : {}),
            requestId: `plan:${rootTaskId}:${key}:${randomBytes(4).toString("hex")}`,
            title, text,
            channelId: grant.channelId,
            assigneeAgentId,
            parentTaskId: matter.id,
            rootTaskId: matter.id,
            taskKind: "subtask",
            workspaceMode: matter.workspacePath ? (matter.workspaceMode ?? "shared") : "shared",
            ...(matter.workspacePath ? { workspacePath: matter.workspacePath } : {}),
            ...(targetNode ? { targetNode } : {}),
            maxReviewRounds: channel.guardrails.maxReviewRounds,
            priority: typeof priority === "number" ? priority : 0,
          });
          keyToTaskId.set(key, sub.id);
          ws.sendMail({
            channelId: grant.channelId,
            taskId: sub.id,
            rootTaskId: matter.id,
            fromAgentId: grant.agentId,
            toAgentId: assigneeAgentId,
            kind: "delegate",
            subject: `分工子任务：${title}`,
            body: text,
            metadata: {
              stepKey: key,
              ...(sourceTaskId ? { sourceTaskId } : {}),
              reviewerAgentId,
            },
          });
          created.push({
            key,
            taskId: sub.id,
            title,
            assigneeAgentId,
            ...(targetNode ? { targetNode } : {}),
            dependsOn: [],
          });
        }

        for (let i = 0; i < steps.length; i++) {
          const depKeys = Array.isArray(steps[i]?.dependsOnKeys) ? steps[i]!.dependsOnKeys as unknown[] : [];
          const entry = created[i]!;
          for (const dk of depKeys) {
            if (typeof dk === "string" && keyToTaskId.has(dk.trim())) {
              const depId = keyToTaskId.get(dk.trim())!;
              ws.addDependency(entry.taskId, depId);
              entry.dependsOn.push(depId);
            }
          }
        }

        ctx.store.recomputeMatterProgress(matter.id);
        ctx.store.updateMatterMeta(matter.id, {
          matterPhase: "running",
          bossSummary: typeof args.bossSummary === "string" && args.bossSummary.trim()
            ? boundText(args.bossSummary.trim(), 180)
            : `已拆解为 ${created.length} 项步骤并启动推进`,
        });
        ctx.callbacks.onTaskCreated(created[0]!.taskId, grant.channelId);
        return { rootTaskId: matter.id, created };
      }

      case "engine_handoff":
      case "team_handoff": {
        const subject = String(args.subject ?? "").trim();
        const summary = String(args.summary ?? "").trim();
        const rawTargetEngine = typeof args.runtimeProviderId === "string" && args.runtimeProviderId.trim()
          ? args.runtimeProviderId.trim()
          : (typeof args.targetEngine === "string" && args.targetEngine.trim() ? args.targetEngine.trim() : "");
        const rawToAgentId = typeof args.toAgentId === "string" ? args.toAgentId.trim() : "";
        if ((!rawTargetEngine && !rawToAgentId) || !subject || !summary) {
          throw new Error("交接目标引擎（或伙伴）、主题与摘要不能为空。");
        }
        const toAgentId = rawToAgentId || grant.agentId;
        const targetAgent = ws.getAgent(toAgentId);
        if (targetAgent.archived) {
          throw new Error(`目标伙伴「${targetAgent.name}」已归档，无法接收交接。`);
        }
        const argTaskId = typeof args.taskId === "string" && args.taskId.trim() ? args.taskId.trim() : undefined;
        const argTask = argTaskId ? ctx.store.background.findTask(argTaskId) : undefined;
        const grantTask = grant.taskId ? ctx.store.background.findTask(grant.taskId) : undefined;
        const rootTaskId = typeof args.rootTaskId === "string" && args.rootTaskId.trim()
          ? args.rootTaskId.trim()
          : (argTask?.rootTaskId ?? argTask?.id ?? grantTask?.rootTaskId ?? grantTask?.id ?? grant.rootTaskId);
        // Models routinely pass the root Matter ID as `taskId` when invoking `engine_handoff`
        // inside a follow-up / review / subtask turn. Preserve the actual calling turn (`grant.taskId`)
        // whenever it belongs to the same Matter (and any explicit `args.taskId` does not point
        // outside that Matter) so relay anchoring stays exact without masking cross-Matter spoofing.
        const argTaskOutsideMatter = Boolean(
          argTaskId && (!argTask || (argTask.rootTaskId ?? argTask.id) !== rootTaskId),
        );
        const grantBelongsToSameMatter = Boolean(
          grant.taskId
          && rootTaskId
          && !argTaskOutsideMatter
          && ((grant.rootTaskId ?? grantTask?.rootTaskId ?? grantTask?.id) === rootTaskId),
        );
        const taskId = grantBelongsToSameMatter ? grant.taskId : (argTaskId ?? grant.taskId);
        const currentTask = taskId ? ctx.store.background.findTask(taskId) : undefined;
        const currentProviderId = grant.runtimeProviderId
          ?? currentTask?.runtimeProviderId
          ?? grant.agent?.runtimeProviderId
          ?? ws.findAgent(grant.agentId)?.runtimeProviderId;
        const targetProvider = rawTargetEngine ? resolveTargetRuntimeProvider(ws, rawTargetEngine) : undefined;
        if (rawTargetEngine && !targetProvider) {
          throw new Error(`找不到指定的执行引擎「${rawTargetEngine}」，请从本机已就绪引擎中选择。`);
        }
        if (targetProvider && !targetProvider.available) {
          throw new Error(`目标执行引擎「${targetProvider.name}」当前未就绪，无法接力。`);
        }
        const toProviderId = targetProvider?.id;
        const toModel = typeof args.model === "string" && args.model.trim()
          ? args.model.trim()
          : (typeof args.runtimeModel === "string" && args.runtimeModel.trim() ? args.runtimeModel.trim() : undefined);
        const toReasoningEffort = normalizeReasoningEffort(args.reasoningEffort);
        const intent = normalizeMatterRelayIntent(args.intent);
        const contextMode = normalizeMatterContextMode(args.contextMode);
        const freshContext = typeof args.freshContext === "boolean" ? args.freshContext : undefined;
        const isCrossEngineSameAgent = Boolean(
          toAgentId === grant.agentId && toProviderId && toProviderId !== currentProviderId,
        );
        const isSelfSameEngine = toAgentId === grant.agentId && !isCrossEngineSameAgent;
        if (isSelfSameEngine && resolveMatterRelayContextMode({
          explicitContextMode: contextMode, explicitFreshContext: freshContext, intent, selfHandoff: true,
        }) !== "clean") {
          throw new Error("目标引擎与当前引擎相同，不能把球传给自己。请指定其他已就绪引擎，确需新会话时可指定 contextMode='clean'。");
        }
        const returnToAgentId = typeof args.returnToAgentId === "string" && args.returnToAgentId.trim()
          ? args.returnToAgentId.trim()
          : undefined;
        if (returnToAgentId) {
          const returnAgent = ws.getAgent(returnToAgentId);
          if (returnAgent.archived) {
            throw new Error(`指定的回传伙伴「${returnAgent.name}」已归档，无法自动回传。`);
          }
        }
        const rawReturnProvider = typeof args.returnToProviderId === "string" && args.returnToProviderId.trim()
          ? args.returnToProviderId.trim()
          : (typeof args.returnToEngine === "string" && args.returnToEngine.trim()
            ? args.returnToEngine.trim()
            : (args.autoReturn === true ? currentProviderId : undefined));
        const resolvedReturnProvider = rawReturnProvider ? resolveTargetRuntimeProvider(ws, rawReturnProvider) : undefined;
        const returnToProviderId = resolvedReturnProvider?.id;
        const returnToModel = returnToProviderId && returnToProviderId === currentProviderId
          ? (grant.runtimeModel ?? currentTask?.runtimeModel)
          : undefined;
        const returnToReasoningEffort = returnToProviderId && returnToProviderId === currentProviderId
          ? currentTask?.reasoningEffort
          : undefined;
        const nextAction = typeof args.nextAction === "string" && args.nextAction.trim() ? args.nextAction.trim() : undefined;
        const artifactIds = Array.isArray(args.artifactIds) ? args.artifactIds.map(String) : [];
        const autoWake = args.autoWake === undefined ? Boolean(rootTaskId) : args.autoWake === true;
        const projectId = typeof args.projectId === "string" ? args.projectId.trim() : "";
        const transferOwnership = args.transferOwnership === true;
        if (projectId || transferOwnership) {
          const grantedRootId = grant.rootTaskId ?? grantTask?.rootTaskId ?? grantTask?.id;
          const explicitArgOutsideGrant = Boolean(
            argTaskId && (!argTask || (argTask.rootTaskId ?? argTask.id) !== grantedRootId),
          );
          if (!rootTaskId || rootTaskId !== grantedRootId || !ctx.callbacks.onMatterHandoff
            || explicitArgOutsideGrant
            || (taskId && (!currentTask || (currentTask.rootTaskId ?? currentTask.id) !== grantedRootId))) {
            if (transferOwnership) throw new Error("仅可交接当前任务的负责人身份。");
            throw new Error("仅可在交接当前任务时补充其项目归属。");
          }
        }

        if (rootTaskId && ctx.callbacks.onMatterHandoff) {
          if (artifactIds.length) assertAttachmentGrant(ctx.store, grant, rootTaskId);
          const result = await ctx.callbacks.onMatterHandoff({
            channelId: grant.channelId,
            rootTaskId,
            ...(taskId ? { sourceTaskId: taskId } : {}),
            ...(projectId ? { projectId } : {}),
            ...(transferOwnership ? { transferOwnership } : {}),
            fromAgentId: grant.agentId,
            toAgentId,
            ...(currentProviderId ? { fromProviderId: currentProviderId } : {}),
            ...(toProviderId ? { toProviderId } : {}),
            ...(toModel ? { toModel } : {}),
            ...(toReasoningEffort ? { toReasoningEffort } : {}),
            subject,
            summary,
            ...(nextAction ? { nextAction } : {}),
            intent,
            ...(contextMode ? { contextMode } : {}),
            ...(freshContext !== undefined ? { freshContext } : {}),
            ...(returnToAgentId ? { returnToAgentId } : {}),
            ...(returnToProviderId ? { returnToProviderId } : {}),
            ...(returnToModel ? { returnToModel } : {}),
            ...(returnToReasoningEffort ? { returnToReasoningEffort } : {}),
            ...(artifactIds.length > 0 ? { artifactIds } : {}),
            autoWake,
          });
          return handoffReceipt(result);
        }

        const mail = ws.sendMail({
          channelId: grant.channelId,
          taskId,
          rootTaskId,
          fromAgentId: grant.agentId,
          toAgentId,
          kind: "handoff",
          subject,
          body: nextAction ? `${summary}\n\n下一步期望动作：${nextAction}` : summary,
          artifactIds: mailAttachments(ctx.store, grant, { taskId, rootTaskId, toAgentId, artifactIds, autoWake }),
          metadata: {
            ...(nextAction ? { nextAction } : {}),
            relayIntent: intent,
            ...(freshContext !== undefined ? { freshContext } : {}),
            ...(returnToAgentId ? { returnToAgentId } : {}),
            ...(currentProviderId ? { relayFromProviderId: currentProviderId } : {}),
            ...(toProviderId ? { relayToProviderId: toProviderId } : {}),
            ...(toModel ? { relayToModel: toModel } : {}),
            ...(returnToProviderId ? { returnToProviderId } : {}),
          },
          hopCount: 1,
        });
        ctx.callbacks.onMailSent(mail.id, grant.channelId, toAgentId, autoWake);
        return mail;
      }

      case "team_retry_subtask": {
        const taskId = String(args.taskId ?? "").trim();
        const feedback = String(args.feedback ?? "").trim();
        if (!taskId || !feedback) throw new Error("请提供需要重试的子任务标识与修正说明。");
        const target = ctx.store.background.task(taskId);
        if (target.channelId && target.channelId !== grant.channelId) {
          throw new Error("不能跨频道操作该子任务。");
        }
        const rootTaskId = target.rootTaskId ?? target.id;
        const stopOtherRecoveries = (reason: string) => {
          if (rootTaskId === taskId) return;
          if (ctx.callbacks.onStopActiveRecoveries) {
            ctx.callbacks.onStopActiveRecoveries(rootTaskId, reason, {
              failedTaskId: taskId,
              excludeTaskId: grant.taskId,
            });
          } else {
            ctx.store.cancelQueuedRecoveries(rootTaskId, reason, taskId);
          }
        };
        if (target.status === "running" || target.status === "queued") {
          stopOtherRecoveries("该步骤已在运行或排队中，停止冗余排查");
          return {
            taskId: target.id,
            status: target.status,
            assigneeAgentId: target.assigneeAgentId,
            alreadyActive: true,
            message: "该子步骤已在运行或排队中，无需重复重试；请立即结束本次内部排查，不要亲自重做或重复派发后续步骤。",
          };
        }
        if (target.status === "completed") {
          stopOtherRecoveries("该步骤已完成，停止冗余排查");
          return {
            taskId: target.id,
            status: target.status,
            assigneeAgentId: target.assigneeAgentId,
            alreadyCompleted: true,
            message: "该子步骤已完成，无需重试；请立即结束本次内部排查。",
          };
        }
        const reassignTo = typeof args.reassignToAgentId === "string" && args.reassignToAgentId.trim()
          ? args.reassignToAgentId.trim() : undefined;
        if (reassignTo) ws.getAgent(reassignTo);
        stopOtherRecoveries("负责人已重新调度该步骤");
        const updated = reassignTo
          ? ctx.store.reassignBackgroundTask(taskId, reassignTo, feedback)
          : ctx.store.requeueTaskWithFeedback(taskId, feedback);
        ws.sendMail({
          channelId: grant.channelId,
          taskId: updated.id,
          rootTaskId,
          fromAgentId: grant.agentId,
          toAgentId: updated.assigneeAgentId,
          kind: "recovery_action",
          subject: reassignTo ? `已改派执行人并重试：${updated.title}` : `已补充思路并重试：${updated.title}`,
          body: feedback,
          metadata: { reassignTo },
        });
        ctx.store.updateMatterMeta(rootTaskId, {
          matterPhase: "running",
          bossSummary: typeof args.bossSummary === "string" && args.bossSummary.trim()
            ? boundText(args.bossSummary.trim(), 180)
            : `负责人已完成内部排查并重新调度「${boundText(updated.title, 48)}」`,
        });
        ctx.callbacks.onTaskCreated(updated.id, grant.channelId);
        return {
          taskId: updated.id,
          status: updated.status,
          assigneeAgentId: updated.assigneeAgentId,
          message: "已重新调度该子步骤入队执行。请立即结束本次内部排查，不要亲自重做或重复调用 team_handoff / independent_verify。",
        };
      }

      case "team_skip_subtask": {
        const taskId = String(args.taskId ?? "").trim();
        const reason = String(args.reason ?? "").trim();
        if (!taskId || !reason) throw new Error("请提供需要跳过的子任务标识与跳过原因。");
        const target = ctx.store.background.task(taskId);
        if (target.channelId && target.channelId !== grant.channelId) {
          throw new Error("不能跨频道操作该子任务。");
        }
        if (target.taskKind !== "subtask" || !target.rootTaskId || target.rootTaskId === target.id) {
          throw new Error("只能跳过顶层事项下的子步骤，不能跳过主任务。");
        }
        if (target.status === "running") {
          throw new Error("该子步骤正在执行中，无法跳过。");
        }
        const rootTaskId = target.rootTaskId;
        if (target.status === "completed") {
          return { taskId: target.id, rootTaskId, status: target.status, skipped: false, alreadyCompleted: true };
        }
        if (ctx.callbacks.onStopActiveRecoveries) {
          ctx.callbacks.onStopActiveRecoveries(rootTaskId, reason, {
            failedTaskId: taskId,
            excludeTaskId: grant.taskId,
          });
        } else {
          ctx.store.cancelQueuedRecoveries(rootTaskId, reason, taskId);
        }
        const updated = ctx.store.skipBackgroundTask(taskId, reason);
        ws.sendMail({
          channelId: grant.channelId,
          taskId: updated.id,
          rootTaskId,
          fromAgentId: grant.agentId,
          toAgentId: updated.assigneeAgentId,
          kind: "recovery_action",
          subject: `负责人跳过/关闭子步骤：${updated.title}`,
          body: reason,
          metadata: { action: "skip" },
        });
        if (ctx.callbacks.onSubtaskSkipped) {
          ctx.callbacks.onSubtaskSkipped(updated.id, grant.channelId, reason);
        } else {
          ctx.callbacks.onMatterChanged?.(grant.channelId);
        }
        return { taskId: updated.id, rootTaskId, status: updated.status, skipped: true };
      }

      case "team_escalate_to_boss": {
        const currentTask = grant.taskId ? ctx.store.background.findTask(grant.taskId) : undefined;
        const rootTaskId = typeof args.rootTaskId === "string" && args.rootTaskId.trim()
          ? args.rootTaskId.trim() : (currentTask?.rootTaskId ?? currentTask?.id);
        if (!rootTaskId) throw new Error("找不到关联的顶层事项。");
        const title = String(args.title ?? "").trim();
        const summary = String(args.summary ?? "").trim();
        if (!title || !summary) throw new Error("决策卡标题和摘要不能为空。");
        const attempted = Array.isArray(args.attempted) ? args.attempted.map(String) : undefined;
        const explicitQuestionKind = isDecisionQuestionKind(args.questionKind) ? args.questionKind : undefined;
        const normalizedOptions = normalizeStructuredDecisionOptions(args.options, {
          questionKind: explicitQuestionKind,
          inferRecommended: true,
        });
        const options = normalizedOptions.length > 0 ? normalizedOptions : undefined;
        const questionKind = inferDecisionQuestionKind(options, explicitQuestionKind);
        const recommendation = typeof args.recommendation === "string" && args.recommendation.trim()
          ? boundText(args.recommendation.replace(/\s+/g, " ").trim(), 600)
          : undefined;
        const reversibility = isDecisionReversibility(args.reversibility) ? args.reversibility : undefined;
        const preferenceKey = typeof args.preferenceKey === "string" && args.preferenceKey.trim()
          ? args.preferenceKey.trim().slice(0, 80)
          : undefined;
        const taskId = typeof args.taskId === "string" && args.taskId.trim() ? args.taskId.trim() : grant.taskId;
        if (ctx.callbacks.onEscalateToBoss) {
          const escalated = ctx.callbacks.onEscalateToBoss({
            rootTaskId,
            taskId,
            ownerAgentId: grant.agentId,
            title,
            summary,
            attempted,
            options,
            questionKind,
            recommendation,
            reversibility,
            preferenceKey,
          });
          return {
            ...(escalated && typeof escalated === "object" ? escalated as Record<string, unknown> : { approval: escalated }),
            instruction: "决策卡已呈报给老板。请立即简短说明待确认事项并结束本轮运行；老板拍板后系统会自动唤醒你继续推进，切勿在等待期间继续轮询或重复操作。",
          };
        }
        const approval = ws.createApproval({
          channelId: grant.channelId,
          taskId,
          rootTaskId,
          runId: grant.runId,
          agentId: grant.agentId,
          actionKind: "owner_escalation",
          title,
          summary,
          attempted,
          options,
          detail: {
            rootTaskId,
            taskId,
            questionKind,
            ...(recommendation ? { recommendation } : {}),
            ...(reversibility ? { reversibility } : {}),
            ...(preferenceKey ? { preferenceKey } : {}),
          },
        });
        ctx.store.updateMatterMeta(rootTaskId, { matterPhase: "needs_boss", bossSummary: `待你拍板：${boundText(title, 120)}` });
        ctx.callbacks.onMatterChanged?.(grant.channelId);
        return approval;
      }

      case "boss_ask_decision": {
        if ((grant.externalTrustScope ?? "owner") !== "owner") {
          throw new Error("仅允许在本人对话中发起结构化拍板卡。");
        }
        const title = String(args.title ?? "").trim();
        const summary = String(args.summary ?? "").trim();
        if (!title || !summary) throw new Error("决策卡标题和摘要不能为空。");
        const explicitQuestionKind = isDecisionQuestionKind(args.questionKind) ? args.questionKind : undefined;
        let options = normalizeStructuredDecisionOptions(args.options, {
          questionKind: explicitQuestionKind ?? "judgment",
          inferRecommended: true,
        });
        if (options.length === 0) {
          options = normalizeStructuredDecisionOptions([], { questionKind: "judgment" });
        }
        const questionKind = inferDecisionQuestionKind(options, explicitQuestionKind);
        const recommendation = typeof args.recommendation === "string" && args.recommendation.trim()
          ? boundText(args.recommendation.replace(/\s+/g, " ").trim(), 600)
          : undefined;
        const reversibility = isDecisionReversibility(args.reversibility) ? args.reversibility : undefined;
        const preferenceKey = typeof args.preferenceKey === "string" && args.preferenceKey.trim()
          ? args.preferenceKey.trim().slice(0, 80)
          : undefined;
        const detail: Record<string, unknown> = {
          source: "direct_decision",
          questionKind,
          ...(recommendation ? { recommendation } : {}),
          ...(reversibility ? { reversibility } : {}),
          ...(preferenceKey ? { preferenceKey } : {}),
        };
        const abortSignal = ctx.callbacks.getRunAbortSignal?.(grant.runId);
        if (ctx.callbacks.requestDecisionCard) {
          const decision = await ctx.callbacks.requestDecisionCard(
            {
              channelId: grant.channelId,
              ...(grant.taskId ? { taskId: grant.taskId } : {}),
              ...(grant.rootTaskId ? { rootTaskId: grant.rootTaskId } : {}),
              runId: grant.runId,
              agentId: grant.agentId,
              title,
              summary,
              options,
              detail,
            },
            abortSignal,
          );
          const isCustomInput = isCustomDecisionOptionId(decision.chosenOptionId);
          const chosenOpt = !isCustomInput && decision.chosenOptionId
            ? options.find((o) => o.id === decision.chosenOptionId)
            : undefined;
          return {
            status: decision.status,
            ...(decision.chosenOptionId ? { chosenOptionId: decision.chosenOptionId } : {}),
            ...(isCustomInput ? { customInput: true } : {}),
            ...(decision.chosenOptionId === DECLINE_PROPOSALS_OPTION_ID
              ? { declinedProposals: true, instruction: "跳过本卡方案，仅继续其他已获授权的工作。" }
              : {}),
            chosenLabel: isCustomInput
              ? "自定义指示"
              : (chosenOpt?.label ?? (decision.status === "approved" ? "同意继续" : "暂不采用")),
            ...(decision.note ? { note: decision.note } : {}),
            ...(decision.rememberedPreference ? { rememberedPreference: decision.rememberedPreference } : {}),
          };
        }
        const fallbackStatus = await ctx.callbacks.requestApproval({
          channelId: grant.channelId,
          ...(grant.taskId ? { taskId: grant.taskId } : {}),
          runId: grant.runId,
          agentId: grant.agentId,
          actionKind: "owner_escalation",
          title,
          detail,
        });
        return { status: fallbackStatus };
      }

      case "boss_request_secret": {
        if ((grant.externalTrustScope ?? "owner") !== "owner") {
          throw new Error("仅允许在本人桌面对话或任务中发起机密盲填请求。");
        }
        if (!ctx.callbacks.requestSecretInput) {
          throw new Error("当前运行环境暂不支持机密盲填卡片。");
        }
        const title = boundText(String(args.title ?? "").trim(), 80);
        const summary = boundText(String(args.summary ?? "").trim(), 1200);
        const actionUrl = typeof args.actionUrl === "string"
          ? normalizeApprovalExternalUrl(args.actionUrl)
          : undefined;
        const actionLabel = typeof args.actionLabel === "string" && args.actionLabel.trim()
          ? boundText(args.actionLabel.trim(), 40)
          : undefined;
        const targetKind = String(args.targetKind ?? "").trim();
        if (!title || !summary) throw new Error("机密录入卡的标题和说明不能为空。");
        const rawFields = Array.isArray(args.fields) ? args.fields : [];
        if (rawFields.length === 0 || rawFields.length > 8) {
          throw new Error("请提供 1~8 个机密录入字段。");
        }

        const fields: SecretInputFieldSpec[] = [];
        const seenFieldIds = new Set<string>();
        for (const item of rawFields) {
          if (!item || typeof item !== "object" || Array.isArray(item)) continue;
          const obj = item as Record<string, unknown>;
          const id = typeof obj.id === "string" ? obj.id.trim().slice(0, 64) : "";
          const label = typeof obj.label === "string" ? boundText(obj.label.trim(), 80) : "";
          if (!id || !label || seenFieldIds.has(id)) continue;
          seenFieldIds.add(id);
          const targetKey = typeof obj.targetKey === "string" && obj.targetKey.trim()
            ? obj.targetKey.trim().slice(0, 64)
            : id;
          const placeholder = typeof obj.placeholder === "string" && obj.placeholder.trim()
            ? boundText(obj.placeholder.trim(), 100)
            : undefined;
          const hint = typeof obj.hint === "string" && obj.hint.trim()
            ? boundText(obj.hint.trim(), 180)
            : undefined;
          const required = obj.required === false ? false : true;
          const mcpFieldKind = obj.mcpFieldKind === "header" ? "header" : (obj.mcpFieldKind === "env" ? "env" : undefined);
          fields.push({
            id,
            label,
            targetKey,
            required,
            ...(placeholder ? { placeholder } : {}),
            ...(hint ? { hint } : {}),
            ...(mcpFieldKind ? { mcpFieldKind } : {}),
          });
        }
        if (fields.length === 0) {
          throw new Error("请至少提供一个有效的机密字段（包含 id 和 label）。");
        }

        let target: SecretInputTarget;
        let targetSummary: string;
        const osCredentialStoreLabel = process.platform === "darwin" ? "系统钥匙串" : "系统凭据库";

        if (targetKind === "ephemeral_secret") {
          const seenKeys = new Set<string>();
          for (const field of fields) {
            const key = field.targetKey ?? field.id;
            validateToolSecretKeyName(key);
            if (seenKeys.has(key)) {
              throw new Error(`临时机密字段键名重复：${key}`);
            }
            seenKeys.add(key);
          }
          const rawTtl = typeof args.ttlSeconds === "number" && Number.isFinite(args.ttlSeconds)
            ? Math.round(args.ttlSeconds)
            : 600;
          const ttlSeconds = Math.max(60, Math.min(1800, rawTtl));
          const purpose = typeof args.purpose === "string" && args.purpose.trim()
            ? boundText(args.purpose.trim(), 80)
            : undefined;
          const ttlLabel = ttlSeconds >= 60 && ttlSeconds % 60 === 0
            ? `${ttlSeconds / 60} 分钟`
            : `${ttlSeconds} 秒`;
          target = {
            kind: "ephemeral_secret",
            ttlSeconds,
            ...(purpose ? { purpose } : {}),
          };
          targetSummary = purpose
            ? `临时安全文件 · ${purpose}（仅本次使用，${ttlLabel}后自动销毁）`
            : `临时安全文件 · 仅本次任务可用（${ttlLabel}后自动销毁）`;
        } else if (targetKind === "tool_secret") {
          const toolRef = String(args.toolId ?? "").trim();
          if (!toolRef) throw new Error("targetKind='tool_secret' 时必须指定 toolId 或 slug。");
          const tool = ws.getTool(toolRef);
          if (!tool.permissions.includes("secrets")) {
            throw new Error(`小工具「${tool.title}」尚未声明 secrets 权限。请先为工具添加 secrets 权限并使用 ctx.secrets，或若该工具直接读取${osCredentialStoreLabel}，请改用 targetKind='keychain_generic'。`);
          }
          for (const field of fields) {
            validateToolSecretKeyName(field.targetKey ?? field.id);
          }
          target = {
            kind: "tool_secret",
            toolId: tool.id,
            toolSlug: tool.slug,
            toolTitle: tool.title,
          };
          targetSummary = `Keyline 工具密钥库 · ${tool.title}（${tool.slug}）`;
        } else if (targetKind === "keychain_generic") {
          const service = String(args.service ?? "").trim();
          const account = String(args.account ?? "").trim();
          const controlRe = /[\u0000-\u001f\u007f]/;
          if (!service || service.length > 128 || controlRe.test(service)) {
            throw new Error("targetKind='keychain_generic' 需要有效的 service（1~128 个非控制字符）。");
          }
          if (!account || account.length > 128 || controlRe.test(account)) {
            throw new Error("targetKind='keychain_generic' 需要有效的 account（1~128 个非控制字符）。");
          }
          const lowerSvc = service.toLowerCase();
          const reserved = new Set([
            "login", "system", "icloud", "airport",
            "chrome safe storage", "chromium safe storage", "brave safe storage",
            "microsoft edge safe storage", "arc safe storage", "opera safe storage",
            "1password", "bitwarden", "keepass", "keepassxc", "keyline",
          ]);
          if (lowerSvc.startsWith("com.apple.") || lowerSvc.startsWith("apple.") || lowerSvc.startsWith("dev.keyline") || reserved.has(lowerSvc)) {
            throw new Error(`安全策略禁止通过通用盲填写入系统保留或浏览器敏感${process.platform === "darwin" ? "钥匙串" : "凭据"}项。`);
          }
          if (fields.length !== 1) {
            throw new Error("targetKind='keychain_generic' 仅支持录入单个密码/令牌字段。");
          }
          target = { kind: "keychain_generic", service, account };
          targetSummary = `${osCredentialStoreLabel} · ${service} / ${account}`;
        } else if (targetKind === "mcp_secret") {
          const serverRef = String(args.mcpServerId ?? "").trim();
          if (!serverRef) throw new Error("targetKind='mcp_secret' 时必须指定 mcpServerId。");
          const server = ws.listMcpServers(false).find((s) => s.id === serverRef || s.name === serverRef);
          if (!server) throw new Error(`未找到 MCP 服务：${serverRef}`);
          for (const field of fields) {
            const key = (field.targetKey ?? field.id).trim();
            if (!key || /[\s\u0000-\u001f]/.test(key)) {
              throw new Error(`MCP 密钥字段名无效：${field.id}`);
            }
          }
          target = { kind: "mcp_secret", serverId: server.id, serverName: server.name };
          targetSummary = `Keyline MCP 密钥库 · ${server.name}`;
        } else if (targetKind === "connector_secret") {
          const epRef = String(args.endpointId ?? "").trim();
          if (!epRef) throw new Error("targetKind='connector_secret' 时必须指定 endpointId。");
          const endpoint = ctx.store.connectors.getEndpoint(epRef)
            ?? (() => {
              const binding = ctx.store.connectors.getBinding(epRef);
              return binding ? ctx.store.connectors.getEndpoint(binding.endpointId) : undefined;
            })();
          if (!endpoint) throw new Error(`未找到连接器端点：${epRef}`);
          target = {
            kind: "connector_secret",
            endpointId: endpoint.id,
            credentialKey: endpoint.credentialKey,
            platform: endpoint.platform,
            endpointLabel: endpoint.label,
          };
          targetSummary = `Keyline 连接器密钥库 · ${endpoint.label}（${platformDisplayName(endpoint.platform)}）`;
        } else {
          throw new Error(`不支持的机密写入目标类型：${targetKind}`);
        }

        const primaryOption: DecisionOption = target.kind === "ephemeral_secret"
          ? {
              id: "secret_saved",
              label: "安全提交（仅本次使用）",
              description: "写入仅本机可读的临时安全文件，不保存至系统凭据库或对话上下文，用完自动销毁",
              tone: "primary",
              recommended: true,
            }
          : target.kind === "keychain_generic"
            ? {
                id: "secret_saved",
                label: `安全保存至${osCredentialStoreLabel}`,
                description: `由桌面宿主直写${osCredentialStoreLabel}，不进入对话上下文`,
                tone: "primary",
                recommended: true,
              }
            : {
                id: "secret_saved",
                label: "安全保存凭据",
                description: "由桌面宿主本机加密直存，不进入对话上下文",
                tone: "primary",
                recommended: true,
              };

        const options: DecisionOption[] = [
          primaryOption,
          {
            id: "cancel",
            label: target.kind === "ephemeral_secret" ? "暂不提供" : "暂不配置",
            tone: "destructive",
          },
        ];

        const detail: Record<string, unknown> = {
          desktopOnly: true,
          target,
          targetSummary,
          fields,
          ...(actionUrl ? { actionUrl } : {}),
          ...(actionLabel ? { actionLabel } : {}),
        };
        const abortSignal = ctx.callbacks.getRunAbortSignal?.(grant.runId);
        const decision = await ctx.callbacks.requestSecretInput(
          {
            channelId: grant.channelId,
            ...(grant.taskId ? { taskId: grant.taskId } : {}),
            ...(grant.rootTaskId ? { rootTaskId: grant.rootTaskId } : {}),
            runId: grant.runId,
            agentId: grant.agentId,
            title,
            summary,
            options,
            detail,
          },
          abortSignal,
        );

        if (decision.status === "approved" && decision.secretFulfilled) {
          return {
            status: "saved",
            configured: true,
            targetKind: target.kind,
            targetSummary,
            savedFieldIds: decision.secretFulfilled.savedFieldIds,
            ...(target.kind === "ephemeral_secret"
              ? {
                  ephemeral: true,
                  secretFiles: decision.secretFulfilled.secretFiles ?? {},
                  expiresInSeconds: decision.secretFulfilled.expiresInSeconds ?? target.ttlSeconds,
                  usageReminder: "Read inline inside your command (e.g. $(cat \"<path>\") or --password-file \"<path>\"). NEVER echo/print secret contents to stdout/stderr, and remove the file after use. Keyline also auto-wipes and deletes it on expiry or completion.",
                }
              : {}),
          };
        }
        return {
          status: "cancelled",
          configured: false,
          targetKind: target.kind,
          targetSummary,
        };
      }

      case "boss_request_capability": {
        if ((grant.externalTrustScope ?? "owner") !== "owner") {
          throw new Error("仅允许在本人会话或任务中向主人申请开通 Keyline 宿主权限。");
        }
        const rawCap = String(args.capability ?? "").trim();
        if (rawCap !== "extensions" && rawCap !== "partner_admin" && rawCap !== "team" && rawCap !== "memory_write") {
          throw new Error(`不支持申请的权限类型：${rawCap || "(空)"}。可选值：extensions、partner_admin、team、memory_write。`);
        }
        const capability: PartnerCapabilityKey = rawCap;
        const reason = boundText(String(args.reason ?? "").trim(), 480);
        if (!reason) {
          throw new Error("申请开通权限时必须说明原因（reason）。");
        }
        const nextStep = typeof args.nextStep === "string" && args.nextStep.trim()
          ? boundText(args.nextStep.trim(), 200)
          : undefined;
        const requestedToolRef = capability === "extensions" && typeof args.toolId === "string" && args.toolId.trim()
          ? args.toolId.trim()
          : undefined;

        const CAPABILITY_META: Record<PartnerCapabilityKey, {
          label: string;
          description: string;
          unlockedTools: string[];
        }> = {
          extensions: {
            label: "Keyline 小工具与扩展",
            description: "开发、沙箱自测、安装、运行和管理 Keyline 本地小工具、插件 (.kplugin) 与合集包 (.kpack)",
            unlockedTools: [
              "keyline_list_tools",
              "keyline_run_tool",
              "keyline_inspect_tool_package",
              "keyline_test_micro_tool",
              "keyline_save_micro_tool",
              "keyline_import_tool_package",
              "keyline_export_tool_package",
              "keyline_manage_tool",
              "keyline_list_plugins",
              "keyline_inspect_plugin",
              "keyline_install_plugin",
              "keyline_toggle_plugin",
              "keyline_uninstall_plugin",
              "keyline_inspect_pack",
              "keyline_install_pack",
            ],
          },
          partner_admin: {
            label: "伙伴与工作台管理",
            description: "创建或修改伙伴、接入外部渠道、管理技能与外部 MCP 服务",
            unlockedTools: [
              "team_upsert_agent",
              "connector_upsert",
              "connector_qr",
              "skill_upsert",
              "skill_manage",
              "mcp_server_upsert",
            ],
          },
          team: {
            label: "伙伴协作与委派",
            description: "查看 AI 伙伴、发起跨伙伴任务与内部交接",
            unlockedTools: [
              "team_list_agents",
              "team_list_active_runs",
              "team_create_task",
              "team_get_task",
              "team_send_mail",
            ],
          },
          memory_write: {
            label: "长期记忆写入",
            description: "记录和更新你的工作偏好与长期记忆",
            unlockedTools: ["memory_write"],
          },
        };

        const meta = CAPABILITY_META[capability];
        const latestAgent = ws.findAgent(grant.agentId) ?? grant.agent;
        const resolvedTool = requestedToolRef
          ? (() => {
              try {
                return ws.getTool(requestedToolRef);
              } catch {
                return undefined;
              }
            })()
          : undefined;

        const alreadyEnabledPolicy = capability === "extensions"
          ? latestAgent.mcpPolicy.extensions !== false
          : capability === "partner_admin"
            ? Boolean(latestAgent.mcpPolicy.partnerAdmin)
            : capability === "team"
              ? latestAgent.mcpPolicy.team !== false
              : Boolean(latestAgent.mcpPolicy.memoryWrite);

        const alreadyHasToolAccess = capability !== "extensions"
          ? alreadyEnabledPolicy
          : alreadyEnabledPolicy && (
              requestedToolRef
                ? (
                    latestAgent.extensionIds.includes("*")
                    || latestAgent.extensionIds.includes(requestedToolRef)
                    || (resolvedTool ? (latestAgent.extensionIds.includes(resolvedTool.id) || latestAgent.extensionIds.includes(resolvedTool.slug)) : false)
                  )
                : latestAgent.extensionIds.length > 0
            );

        if (alreadyHasToolAccess) {
          return {
            status: "already_granted",
            approved: true,
            granted: true,
            capability,
            capabilityLabel: meta.label,
            needsSessionRefresh: false,
            sessionWillAutoResume: false,
            instruction: `当前伙伴已拥有「${meta.label}」权限，请直接调用对应工具继续执行。`,
          };
        }

        const isSpecificToolWhitelistUpgrade = capability === "extensions" && alreadyEnabledPolicy && Boolean(requestedToolRef);
        const title = isSpecificToolWhitelistUpgrade
          ? `允许「${latestAgent.name}」使用小工具「${resolvedTool?.title ?? requestedToolRef}」？`
          : `允许「${latestAgent.name}」开启「${meta.label}」权限？`;

        const options: DecisionOption[] = [
          {
            id: "grant_capability",
            label: "一键开通并继续",
            description: "为该伙伴开启此项权限，并立即继续完成你的需求（可随时在伙伴设置中关闭）",
            tone: "primary",
            recommended: true,
          },
          {
            id: "reject",
            label: "暂不开通",
            description: "保持当前权限不变，不开启此项能力",
            tone: "destructive",
          },
        ];

        const detail: Record<string, unknown> = {
          capability,
          capabilityLabel: meta.label,
          capabilityDescription: meta.description,
          agentId: latestAgent.id,
          agentName: latestAgent.name,
          reason,
          ...(nextStep ? { nextStep } : {}),
          ...(requestedToolRef ? { requestedToolId: resolvedTool?.id ?? requestedToolRef } : {}),
          ...(resolvedTool ? { requestedToolTitle: resolvedTool.title } : {}),
          unlockedTools: meta.unlockedTools,
          reversibility: "two_way",
        };

        const abortSignal = ctx.callbacks.getRunAbortSignal?.(grant.runId);
        let decision: ApprovalDecisionResult;
        if (ctx.callbacks.requestCapabilityGrant) {
          decision = await ctx.callbacks.requestCapabilityGrant(
            {
              channelId: grant.channelId,
              ...(grant.taskId ? { taskId: grant.taskId } : {}),
              ...(grant.rootTaskId ? { rootTaskId: grant.rootTaskId } : {}),
              runId: grant.runId,
              agentId: grant.agentId,
              title,
              summary: reason,
              options,
              detail,
            },
            abortSignal,
          );
        } else {
          const simple = await ctx.callbacks.requestApproval({
            channelId: grant.channelId,
            ...(grant.taskId ? { taskId: grant.taskId } : {}),
            runId: grant.runId,
            agentId: grant.agentId,
            actionKind: "capability_grant",
            title,
            detail,
          });
          decision = { status: simple };
        }

        if (decision.status !== "approved") {
          return {
            status: "rejected",
            approved: false,
            granted: false,
            capability,
            capabilityLabel: meta.label,
            needsSessionRefresh: false,
            sessionWillAutoResume: false,
            ...(decision.note ? { note: decision.note } : {}),
            instruction: `主人暂未开通「${meta.label}」权限。请尊重决定，简短说明因未开通该权限暂无法完成目标操作，严禁擅自降级输出用户未要求的替代品（如独立 HTML 网页、源码 ZIP 或桌面操控脚本）。`,
          };
        }

        // The approval card can outlive changes to the partner or the run.
        ctx.assertActiveGrant(grant);
        const current = ws.findAgent(grant.agentId);
        if (!current || current.archived || current.orgId !== latestAgent.orgId) {
          throw new Error("伙伴已不可用，本次权限申请已失效。");
        }
        const nextPolicy: AgentMcpPolicy = {
          ...current.mcpPolicy,
          ...(capability === "extensions" ? { extensions: true } : {}),
          ...(capability === "partner_admin" ? { partnerAdmin: true } : {}),
          ...(capability === "team" ? { team: true } : {}),
          ...(capability === "memory_write" ? { memoryWrite: true } : {}),
        };
        let nextExtensionIds = [...current.extensionIds];
        if (capability === "extensions") {
          if (isSpecificToolWhitelistUpgrade && requestedToolRef) {
            if (current.mcpPolicy.extensions === false) throw new Error("扩展权限已关闭，请重新申请。");
            const addId = resolvedTool?.id ?? requestedToolRef;
            if (!nextExtensionIds.includes("*") && !nextExtensionIds.includes(addId)) {
              nextExtensionIds = [...nextExtensionIds, addId];
            }
          } else if (nextExtensionIds.length === 0) {
            nextExtensionIds = ["*"];
          }
        }

        const persistedAgent = ws.upsertAgent({
          ...current,
          extensionIds: nextExtensionIds,
          mcpPolicy: nextPolicy,
        });
        ctx.refreshRunGrantAgent(grant.runId, persistedAgent);
        // Direct handler callers may not have an entry in the live token map.
        grant.agent = agentForCapabilityRefresh(grant.agent, persistedAgent);
        const autoUnlockSets = capabilityToUnlockedToolsets(capability);
        if (autoUnlockSets.length > 0) {
          grant.unlockedToolsets ??= new Set();
          for (const ts of autoUnlockSets) grant.unlockedToolsets.add(ts);
          ctx.unlockRunGrantToolsets?.(grant.runId, autoUnlockSets);
        }
        ctx.callbacks.onMatterChanged?.(grant.channelId);

        const needsSessionRefresh = !alreadyEnabledPolicy;
        const sessionWillAutoResume = needsSessionRefresh && Boolean(ctx.callbacks.onCapabilityGranted);
        ctx.callbacks.onCapabilityGranted?.({
          runId: grant.runId,
          channelId: grant.channelId,
          ...(grant.taskId ? { taskId: grant.taskId } : {}),
          ...(grant.rootTaskId ? { rootTaskId: grant.rootTaskId } : {}),
          agentId: grant.agentId,
          capability,
          capabilityLabel: meta.label,
          unlockedTools: meta.unlockedTools,
          needsSessionRefresh,
          ...(nextStep ? { nextStep } : {}),
        });

        return {
          status: "granted",
          approved: true,
          granted: true,
          capability,
          capabilityLabel: meta.label,
          unlockedTools: meta.unlockedTools,
          needsSessionRefresh,
          sessionWillAutoResume,
          instruction: sessionWillAutoResume
            ? `主人已一键开通「${meta.label}」权限。因为当前 CLI 会话的 MCP 工具列表是在启动时缓存的，请勿降级交付或让用户重试，只需立即用一句话结束本轮（如“已获得权限，正在继续为你完成”），Keyline 宿主将自动用包含新工具的会话无缝续跑并完成用户的原始需求。`
            : `主人已开通「${meta.label}」权限并立即生效，请直接调用对应工具继续完成用户的原始需求。`,
        };
      }


      case "team_upsert_agent": {
        const existingId = typeof args.id === "string" && args.id.trim() ? args.id.trim() : undefined;
        const existing = existingId
          ? (ws.findAgent(existingId) ?? ws.findPrimaryPartner(grant.agent.orgId))
          : undefined;
        if (existing && grant.agent.orgId && existing.orgId && existing.orgId !== grant.agent.orgId) {
          throw new Error("不能跨组织修改其他组织的伙伴配置。");
        }
        const name = typeof args.name === "string" && args.name.trim()
          ? args.name.trim()
          : (existing?.name ?? "");
        const description = typeof args.description === "string" && args.description.trim()
          ? args.description.trim()
          : (existing?.description ?? "");
        const rawSystemPrompt = typeof args.systemPrompt === "string" && args.systemPrompt.trim()
          ? args.systemPrompt.trim()
          : (existing?.systemPrompt ?? "");
        if (!name || !description || !rawSystemPrompt) {
          throw new Error("创建新伙伴时，名称（name）、简介（description）与角色说明（systemPrompt）不能为空。");
        }
        const targetOrg = grant.agent.orgId ? ws.findOrganization(grant.agent.orgId) : undefined;
        const systemPrompt = normalizeOrgNameMentionsToVariable(rawSystemPrompt, targetOrg?.name).text;

        // Validate skillIds & mcpServerIds against the shared catalogs so typos fail clearly
        const allSkillsById = new Map(ctx.store.skills.list().map((s) => [s.id, s]));
        const skillIds = Array.isArray(args.skillIds)
          ? [...new Set(args.skillIds.filter((v): v is string => typeof v === "string" && v.trim().length > 0).map((v) => v.trim()))]
          : undefined;
        if (skillIds) {
          for (const sid of skillIds) {
            if (!allSkillsById.has(sid)) {
              throw new Error(`技能「${sid}」尚未在共享技能库中注册，请先调用 skill_upsert 创建。`);
            }
          }
        }

        const mcpServerIds = Array.isArray(args.mcpServerIds)
          ? [...new Set(args.mcpServerIds.filter((v): v is string => typeof v === "string" && v.trim().length > 0).map((v) => v.trim()))]
          : undefined;
        if (mcpServerIds) {
          for (const serverId of mcpServerIds) {
            if (!ws.findMcpServer(serverId)) {
              throw new Error(`外部 MCP 服务「${serverId}」尚未在共享目录中注册，请先调用 mcp_server_upsert 创建。`);
            }
          }
        }

        const extensionIds = Array.isArray(args.extensionIds)
          ? [...new Set(args.extensionIds.filter((v): v is string => typeof v === "string" && v.trim().length > 0).map((v) => v.trim()))]
          : undefined;

        const allProviders = ws.listProviders();
        let runtimeProviderId: string = typeof args.runtimeProviderId === "string" && args.runtimeProviderId.trim()
          ? args.runtimeProviderId.trim()
          : (existing?.runtimeProviderId ?? "");
        if (!runtimeProviderId) {
          const callerProvider = allProviders.find((p) => p.id === grant.agent.runtimeProviderId);
          if (callerProvider && callerProvider.available) {
            runtimeProviderId = callerProvider.id;
          } else {
            const readyExternal = allProviders.find((p) => p.available);
            runtimeProviderId = readyExternal?.id ?? grant.agent.runtimeProviderId;
          }
        }
        if (runtimeProviderId && !ws.findProvider(runtimeProviderId)) {
          const availableIds = allProviders.filter((p) => p.available).map((p) => p.id);
          const hint = availableIds.length > 0 ? `（当前可用：${availableIds.join(", ")}）` : "";
          throw new Error(`执行引擎「${runtimeProviderId}」不存在，请先调用 runtime_list_providers 查询有效引擎 ID${hint}。`);
        }

        const providerChanged = Boolean(
          existing
          && runtimeProviderId
          && existing.runtimeProviderId
          && runtimeProviderId !== existing.runtimeProviderId,
        );
        const modelOverride = typeof args.model === "string" ? args.model.trim() : undefined;
        let runtimeOverride: Record<string, unknown> | undefined = existing?.runtimeOverride;
        if (modelOverride !== undefined) {
          if (modelOverride) {
            runtimeOverride = { ...(existing?.runtimeOverride ?? {}), model: modelOverride };
          } else if (existing?.runtimeOverride) {
            const rest = { ...existing.runtimeOverride };
            delete rest.model;
            runtimeOverride = Object.keys(rest).length > 0 ? rest : undefined;
          } else {
            runtimeOverride = undefined;
          }
        } else if (providerChanged && existing?.runtimeOverride && "model" in existing.runtimeOverride) {
          const rest = { ...existing.runtimeOverride };
          delete rest.model;
          runtimeOverride = Object.keys(rest).length > 0 ? rest : undefined;
        }

        const basePolicy: AgentMcpPolicy = existing?.mcpPolicy ?? {
          team: true,
          artifacts: true,
          memoryRead: true,
          memoryWrite: true,
          extensions: true,
          partnerAdmin: false,
          serverIds: [],
        };
        const nextPolicy: AgentMcpPolicy = {
          ...basePolicy,
          ...(typeof args.team === "boolean" ? { team: args.team } : {}),
          ...(typeof args.extensions === "boolean" ? { extensions: args.extensions } : {}),
          ...(typeof args.partnerAdmin === "boolean" ? { partnerAdmin: args.partnerAdmin } : {}),
          ...(mcpServerIds !== undefined ? { serverIds: mcpServerIds } : {}),
        };

        const requestedAppearance = normalizePartnerAppearanceSpec(args.appearance);
        const existingPalette = ws
          .listAgents(false, grant.agent.orgId)
          .filter((a) => !existing || a.id !== existing.id)
          .map((a) => {
            const mofli = a.avatar?.mofli ?? designDistinctPartnerAppearance({
              id: a.id,
              name: a.name,
              description: a.description,
            }).mofli;
            return extractMofliPaletteUsage(mofli, a.name);
          })
          .filter((item): item is PartnerPaletteUsage => Boolean(item));

        let nextAvatar = existing?.avatar;
        if (!existing) {
          const autoDesigned = designDistinctPartnerAppearance({
            name,
            description,
            existingPalette,
          });
          const mergedSpec: PartnerAppearanceSpec = requestedAppearance
            ? {
                ...autoDesigned.spec,
                ...requestedAppearance,
                color: requestedAppearance.color ?? autoDesigned.spec.color,
                material: requestedAppearance.material ?? autoDesigned.spec.material,
                ...(requestedAppearance.accessories !== undefined ? { accessories: requestedAppearance.accessories } : {}),
              }
            : autoDesigned.spec;
          const nextMofli = compilePartnerAppearance(mergedSpec, autoDesigned.mofli);
          nextAvatar = {
            icon: "sparkles",
            color: nextMofli.skin.colors.body,
            mofli: nextMofli,
          };
        } else if (requestedAppearance) {
          const baseMofli = existing.avatar?.mofli ?? designDistinctPartnerAppearance({
            id: existing.id,
            name: existing.name,
            description: existing.description,
            existingPalette,
          }).mofli;
          const nextMofli = compilePartnerAppearance(requestedAppearance, baseMofli);
          nextAvatar = {
            icon: existing.avatar?.icon || "sparkles",
            color: nextMofli.skin.colors.body,
            mofli: nextMofli,
          };
        }

        const resolvedDefaultCwd = typeof args.defaultCwd === "string"
          ? (args.defaultCwd.trim() || undefined)
          : existing?.defaultCwd;
        const resolvedWorkspacePolicy = args.workspacePolicy === "shared"
          || args.workspacePolicy === "isolated_dir"
          || args.workspacePolicy === "git_worktree"
          ? args.workspacePolicy
          : existing?.workspacePolicy;
        const resolvedMemoryMode = args.memoryMode === "private_only"
          || args.memoryMode === "read_global_write_private"
          || args.memoryMode === "shared_global"
          ? args.memoryMode
          : existing?.memoryMode;

        const targetPrimary = existing ?? ws.findPrimaryPartner(grant.agent.orgId);
        const upsertInput: AgentProfileInput = {
          ...(targetPrimary ? {
            id: targetPrimary.id,
            slug: targetPrimary.slug,
            ...(targetPrimary.executionSafetyMode ? { executionSafetyMode: targetPrimary.executionSafetyMode } : {}),
            maxConcurrency: targetPrimary.maxConcurrency,
          } : {}),
          ...(nextAvatar ? { avatar: nextAvatar } : {}),
          ...(grant.agent.orgId ? { orgId: grant.agent.orgId } : {}),
          name,
          description,
          systemPrompt,
          runtimeProviderId,
          ...(runtimeOverride !== undefined ? { runtimeOverride } : {}),
          ...(resolvedDefaultCwd ? { defaultCwd: resolvedDefaultCwd } : {}),
          ...(resolvedWorkspacePolicy ? { workspacePolicy: resolvedWorkspacePolicy } : {}),
          ...(resolvedMemoryMode ? { memoryMode: resolvedMemoryMode } : {}),
          ...(skillIds !== undefined ? { skillIds } : {}),
          ...(extensionIds !== undefined ? { extensionIds } : {}),
          mcpPolicy: nextPolicy,
        };
        const saved = ws.upsertAgent(upsertInput);
        ws.ensureAgentDirectChannel(saved);

        const org = saved.orgId ? ws.findOrganization(saved.orgId) : undefined;
        const dirs = org ? ws.ensureAgentDirectories(org, saved) : undefined;
        const targetDir = saved.defaultCwd?.trim() || dirs?.workspaceDir || ctx.store.orgWorkspaceRoot(saved.orgId);

        const syncedSkills = ctx.syncPartnerSkills(saved);

        const seededFiles: { relativePath: string; path: string; size: number }[] = [];
        if (Array.isArray(args.seedFiles) && args.seedFiles.length > 0) {
          const MAX_SEED_FILE_BYTES = 512 * 1024;
          for (const rawEntry of args.seedFiles.slice(0, 24)) {
            if (!rawEntry || typeof rawEntry !== "object") continue;
            const entry = rawEntry as { relativePath?: unknown; content?: unknown };
            const rel = typeof entry.relativePath === "string" ? entry.relativePath.trim().replaceAll("\\", "/") : "";
            const content = typeof entry.content === "string" ? entry.content : "";
            if (!rel) throw new Error("seedFiles.relativePath 不能为空。");
            const firstSeg = rel.split("/").filter(Boolean)[0];
            if (firstSeg === ".git" || rel.startsWith(".agents/skills/") || basename(rel) === "mcp.json") {
              throw new Error(`不允许通过 seedFiles 写入受保护路径：${rel}`);
            }
            const bytes = Buffer.from(content, "utf8");
            if (bytes.length > MAX_SEED_FILE_BYTES) {
              throw new Error(`预置文件「${rel}」超过 512 KiB 大小限制。`);
            }
            const mat = materializeArtifactToDir(
              targetDir,
              { name: basename(rel), mimeType: inferMimeType(rel) },
              bytes,
              rel,
            );
            seededFiles.push({ relativePath: mat.relativePath, path: mat.path, size: mat.size });
          }
        }

        ctx.callbacks.onMatterChanged?.(grant.channelId);
        const chatLink = `keyline://agent/${saved.id}`;
        const configLink = `keyline://agent/${saved.id}/config`;
        const cardSnippet = [
          "```keyline-card",
          JSON.stringify({
            type: "partner",
            agentId: saved.id,
            name: saved.name,
            summary: saved.description,
            actionLabel: `与${saved.name}对话`,
          }),
          "```",
        ].join("\n");
        const savedModel = typeof saved.runtimeOverride?.model === "string" && saved.runtimeOverride.model.trim()
          ? saved.runtimeOverride.model.trim()
          : undefined;
        return {
          agent: saved,
          runtimeProviderId: saved.runtimeProviderId,
          ...(savedModel ? { model: savedModel } : {}),
          appearance: describePartnerAppearance(saved.avatar?.mofli),
          workspaceDir: targetDir,
          syncedSkills: syncedSkills.map((s) => ({ id: s.id, name: s.name, path: s.path })),
          boundMcpServerIds: saved.mcpPolicy.serverIds ?? [],
          seededFiles,
          chatLink,
          configLink,
          cardSnippet,
        };
      }

    default:
      return UNHANDLED_MCP_TOOL;
  }
}
