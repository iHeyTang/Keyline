import { readFileSync } from "node:fs";
import {
  applyA2UIMessages,
  parseInlineA2UIBlock,
  parseInlineA2UIToolEmbed,
  type A2UIComponent,
  type A2UISurfaceState,
  type A2UIToolEmbedSpec,
} from "./a2ui.ts";
import { KEYLINE_APP_VERSION } from "./diagnostics-updater.ts";
import {
  classifyMediaStepOutcome,
  extractStructuredMediaErrorMessage,
  parseMediaToolStep,
} from "./media-provenance.ts";
import type { MicroToolA2UISessionManager } from "./micro-tool-runner.ts";
import type { KeylinePluginRegistry } from "./plugins/plugin-registry.ts";
import type {
  AgentProfile,
  Artifact,
  MatterRunSummary,
  MatterTimelineItem,
  ToolExecution,
  ToolRegistryRecord,
} from "./protocol.ts";
import {
  createShareAssetCollector,
  normalizeShareAssetMime,
  sanitizeShareViewPayload,
  type ShareAssetCollector,
} from "./share-view-sanitizer.ts";
import type { AgentStore } from "./store.ts";
import {
  listInstalledTemplates,
  sanitizeTextForShare,
  type SanitizationFinding,
} from "./template-pack.ts";
import { stripAgentDirectives } from "./text-sanitize.ts";
import {
  buildReadOnlySurfaceFromSchemaResult,
  computeInlineToolEmbedKey,
  SHARE_VIEW_ALLOWED_ASSET_MIMES,
  SHARE_VIEW_INLINE_IMAGE_MIMES,
  SHARE_VIEW_INLINE_TEXT_MAX_BYTES,
  SHARE_VIEW_MAX_SINGLE_ASSET_BYTES,
  SHARE_VIEW_SCHEMA_V1,
  type SharedConversationDocument,
  type SharedConversationMessage,
  type SharedConversationParticipant,
  type SharedConversationPayload,
  type SharedConversationStepSummary,
  type SharedInlineToolSnapshot,
  type SharedToolSurfacePayload,
  type SharedViewSummaryDto,
  type ShareViewConversationArtifactOption,
  type ShareViewConversationCaptureInput,
  type ShareViewConversationDocOption,
  type ShareViewConversationInspectResult,
  type ShareViewConversationTurnOption,
  type ShareViewPreflightResult,
  type ShareViewToolCaptureInput,
  type ShareViewToolOrigin,
} from "../../src/shared/share-view.ts";

export interface ShareViewCaptureDeps {
  store: AgentStore;
  a2uiSessions: MicroToolA2UISessionManager;
  plugins?: KeylinePluginRegistry;
  appVersion?: string;
  resolveExistingShare?: (sourceKey: string) => Promise<SharedViewSummaryDto | null>;
}

const FENCE_BLOCK_RE = /```[ \t]*([a-zA-Z0-9_-]+)?[ \t]*\r?\n([\s\S]*?)```/g;
const INLINE_TOOL_FENCE_LANGS = new Set(["a2ui", "keyline-a2ui", "keyline-tool", "a2ui-tool"]);
const TEXT_ARTIFACT_MIMES = new Set(["text/plain", "text/markdown", "application/json", "text/csv"]);
const INLINE_TOOL_CAPTURE_TIMEOUT_MS = 8_000;
const MAX_CHANNEL_TURNS_INSPECT = 60;
const MAX_STEP_SUMMARIES_PER_MSG = 16;

const SYNTHETIC_BOSS_INSTRUCTION_RE = /^(?:请承接上次中断前的上下文与工作区现状|请邀请(?:「.+?」|审校伙伴)对照原始任务要求对当前交付成果做一次独立复核|前置等待的任务「|已到约定时间(?:（备注：.+?）)?[，,]|老板(?:已批准|退回修改)文档「.+?」\(v\d+\)|换用「.+?」(?:基于同一上下文重新推进|重做：)|针对决策卡「.+?」，老板选择了「.+?」|【Keyline 异步后台命令完成通知】|【Keyline 长周期异步唤醒通知】)/;

function isSyntheticMatterInstruction(item: MatterTimelineItem): boolean {
  if (item.kind !== "mail" || item.subKind !== "boss_instruction") return false;
  const meta = item.metadata;
  if (meta?.approvalId) return true;
  if (typeof meta?.triggerKind === "string" && meta.triggerKind.trim().length > 0) return true;
  if (typeof meta?.retryRuntimeProviderId === "string" && meta.retryRuntimeProviderId.trim().length > 0) return true;
  if (typeof meta?.retryRuntimeName === "string" && meta.retryRuntimeName.trim().length > 0) return true;
  const body = (item.body || item.title || "").trim();
  return body.length > 0 && SYNTHETIC_BOSS_INSTRUCTION_RE.test(body);
}

function isSubstantivePeerOrReviewItem(item: MatterTimelineItem, rootTaskId: string): boolean {
  if (item.kind === "review") {
    const body = item.body?.trim() ?? "";
    return !(item.subKind === "pending" && (!body || body === "等待审校结果"));
  }
  if (item.kind !== "mail") return false;
  if (item.subKind === "boss_instruction") return false;
  if (item.subKind === "escalation" && item.metadata?.approvalId) return false;
  if (item.metadata?.matterRelay === true) return false;
  if (item.subKind === "delegate" && (!item.taskId || item.taskId === rootTaskId)) return false;
  if (item.subKind === "status") {
    if (
      item.metadata?.failoverStage
      || item.metadata?.capabilityGrantRefresh
      || item.metadata?.systemNotice === "planned_restart_resumed"
      || item.metadata?.systemNotice === "abnormal_exit_resumed"
    ) return false;
    if (item.title.startsWith("引擎自动接力：") || item.title.startsWith("权限已开通：")) return false;
  }
  return item.subKind === "handoff" || item.subKind === "question" || item.subKind === "reply" || item.subKind === "escalation";
}

function compactPreview(raw: string, maxChars = 120): string {
  const clean = stripAgentDirectives(raw)
    .replace(/```[\s\S]*?```/g, " [代码块] ")
    .replace(/\s+/g, " ")
    .trim();
  if (!clean) return "";
  return clean.length > maxChars ? `${clean.slice(0, maxChars - 1)}…` : clean;
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label}超时（${Math.round(ms / 1000)}s）`)), ms);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function findInstalledOriginForTool(
  store: AgentStore,
  toolId?: string,
  pluginSlug?: string,
): { marketplaceSlug?: string; spaceTemplateSlug?: string } {
  try {
    const records = listInstalledTemplates(store);
    for (const rec of records) {
      const matchedTool = toolId && rec.entityIds?.tools?.includes(toolId);
      const matchedPlugin = pluginSlug && rec.entityIds?.plugins?.includes(pluginSlug);
      if (!matchedTool && !matchedPlugin) continue;
      if (rec.originScope === "space") {
        return { spaceTemplateSlug: rec.templateSlug };
      }
      if (rec.source === "cloud" || rec.originScope === "public") {
        return { marketplaceSlug: rec.templateSlug };
      }
    }
  } catch {
    // Non-fatal origin lookup
  }
  return {};
}

function resolveToolLookup(
  deps: ShareViewCaptureDeps,
  toolIdOrSlug: string,
): {
  tool?: ToolRegistryRecord;
  pluginTool?: ReturnType<NonNullable<KeylinePluginRegistry["findPluginMicroTool"]>>;
} {
  const clean = toolIdOrSlug.trim();
  if (!clean) return {};
  const pluginTool = deps.plugins?.findPluginMicroTool(clean);
  if (pluginTool) {
    return { tool: pluginTool.record, pluginTool };
  }
  const allTools = deps.store.workspace.listTools();
  const exact = allTools.find((t) => t.id === clean || t.slug === clean);
  if (exact) return { tool: exact };
  const lower = clean.toLowerCase();
  const ci = allTools.find((t) => t.id.toLowerCase() === lower || t.slug.toLowerCase() === lower);
  return ci ? { tool: ci } : {};
}

async function renderToolSurfaceOneShot(
  deps: ShareViewCaptureDeps,
  tool: ToolRegistryRecord,
  input: Record<string, unknown>,
  presentation: "panel" | "inline",
  pluginTool?: ReturnType<NonNullable<KeylinePluginRegistry["findPluginMicroTool"]>>,
): Promise<A2UISurfaceState> {
  const manifestOverride = pluginTool
    ? {
        schemaVersion: 2 as const,
        id: pluginTool.record.id,
        slug: pluginTool.toolSlug,
        title: pluginTool.record.title,
        description: pluginTool.record.description,
        version: pluginTool.record.version,
        entry: pluginTool.entry,
        ui: (pluginTool.ui === "schema" ? "schema" : "a2ui") as "a2ui" | "schema",
        inputSchema: pluginTool.record.inputSchema,
        outputSchema: pluginTool.record.outputSchema,
        permissions: pluginTool.record.permissions,
        showInLauncher: true,
      }
    : undefined;

  let sessionId: string | undefined;
  try {
    const res = await withTimeout(
      deps.a2uiSessions.initSession(tool, input, {
        sourceOrgId: deps.store.workspace.getActiveOrganizationId() ?? null,
        ...(manifestOverride ? { manifestOverride } : {}),
        presentation,
      }),
      INLINE_TOOL_CAPTURE_TIMEOUT_MS,
      `渲染工具「${tool.title}」`,
    );
    sessionId = res.sessionId;
    const surface = applyA2UIMessages(null, res.messages);
    if (!surface) {
      throw new Error(`工具「${tool.title}」未生成有效的 A2UI 界面。`);
    }
    return surface;
  } finally {
    if (sessionId) {
      try {
        await deps.a2uiSessions.closeSession(sessionId);
      } catch {
        // Ignore cleanup failure
      }
    }
  }
}

/**
 * Capture a Tool Surface (`tool_surface`) snapshot and run local sanitization preflight.
 */
export async function captureToolSurfacePreflight(
  deps: ShareViewCaptureDeps,
  input: ShareViewToolCaptureInput,
): Promise<ShareViewPreflightResult> {
  const lookupKey = input.toolId?.trim() || input.toolSlug?.trim() || "";
  const { tool, pluginTool } = lookupKey ? resolveToolLookup(deps, lookupKey) : {};

  if (pluginTool && pluginTool.ui === "webview") {
    throw new Error("当前工具为插件 WebView 界面，暂不支持生成界面快照（将在后续版本支持）。");
  }

  const toolSlug = (input.toolSlug?.trim() || tool?.slug || lookupKey || "tool").slice(0, 80);
  const toolTitle = (input.toolTitle?.trim() || tool?.title || toolSlug).slice(0, 120);
  const sourceKind = input.sourceKind ?? tool?.sourceKind ?? "agent_authored";

  let surface: A2UISurfaceState | null = input.surface ?? null;
  if (!surface && input.schemaResult) {
    surface = buildReadOnlySurfaceFromSchemaResult({
      toolSlug,
      toolTitle,
      schemaResult: input.schemaResult,
    });
  }
  if (!surface && tool) {
    if (!tool.enabled) {
      throw new Error(`小工具「${tool.title}」当前已停用，请先启用后再分享。`);
    }
    if (tool.hasCustomView || pluginTool?.ui === "a2ui") {
      surface = await renderToolSurfaceOneShot(deps, tool, {}, "panel", pluginTool);
    }
  }
  if (!surface) {
    throw new Error("未获取到可分享的工具界面状态，请先打开或运行一次工具后再试。");
  }

  const originLinks = input.includeMarketplaceOrigin !== false
    ? findInstalledOriginForTool(deps.store, tool?.id, pluginTool?.pluginSlug)
    : {};

  const origin: ShareViewToolOrigin = {
    toolSlug,
    toolTitle,
    ...(input.toolIcon ? { toolIcon: input.toolIcon } : {}),
    sourceKind,
    ...originLinks,
  };

  const title = (input.title?.trim() || surface.title?.trim() || toolTitle).slice(0, 120);
  const summary = (input.summary?.trim() || tool?.description?.trim() || "").slice(0, 500);
  const sourceKey = `tool:${toolSlug}`;

  const rawPayload: SharedToolSurfacePayload = {
    schema: SHARE_VIEW_SCHEMA_V1,
    kind: "tool_surface",
    capturedAt: Date.now(),
    appVersion: deps.appVersion ?? KEYLINE_APP_VERSION,
    title,
    ...(summary ? { summary } : {}),
    ...(input.themeHint ? { themeHint: input.themeHint } : {}),
    redaction: { sanitizationApplied: true, redactedCount: 0, categories: {} },
    origin,
    surface,
    assets: [],
  };

  const sanitized = sanitizeShareViewPayload(rawPayload);
  const existingShare = deps.resolveExistingShare
    ? await deps.resolveExistingShare(sourceKey).catch(() => null)
    : null;

  return {
    sourceKey,
    kind: "tool_surface",
    title: sanitized.payload.title,
    summary: sanitized.payload.summary ?? "",
    payload: sanitized.payload,
    assets: sanitized.assets,
    findings: sanitized.findings,
    redaction: sanitized.redaction,
    estimatedPayloadBytes: sanitized.estimatedPayloadBytes,
    estimatedAssetsBytes: sanitized.estimatedAssetsBytes,
    warnings: sanitized.warnings,
    existingShare,
  };
}

// ---------------------------------------------------------------------------
// Conversation & Matter Inspection + Capture
// ---------------------------------------------------------------------------

interface InternalTurnMessage {
  id: string;
  runId?: string;
  role: "user" | "assistant" | "system";
  senderId?: string;
  senderName?: string;
  createdAt: number;
  content: string;
  artifactIds: string[];
  steps: SharedConversationStepSummary[];
}

interface InternalTurn {
  turnId: string;
  runId?: string;
  createdAt: number;
  preview: string;
  replyPreview?: string;
  senderName?: string;
  messages: InternalTurnMessage[];
}

function extractInlineToolSpecsFromMarkdown(text: string): A2UIToolEmbedSpec[] {
  if (!text || !text.includes("```")) return [];
  const specs: A2UIToolEmbedSpec[] = [];
  const seenKeys = new Set<string>();
  const addSpec = (spec: A2UIToolEmbedSpec) => {
    const key = computeInlineToolEmbedKey(spec);
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    specs.push(spec);
  };

  FENCE_BLOCK_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = FENCE_BLOCK_RE.exec(text)) !== null) {
    const lang = (match[1] ?? "").trim().toLowerCase();
    if (!INLINE_TOOL_FENCE_LANGS.has(lang)) continue;
    const body = (match[2] ?? "").trim();
    if (!body) continue;

    const directTool = parseInlineA2UIToolEmbed(body);
    if (directTool) {
      addSpec(directTool);
      continue;
    }

    if (lang === "a2ui" || lang === "keyline-a2ui") {
      const surface = parseInlineA2UIBlock(body, "scan");
      if (surface) {
        for (const comp of Object.values(surface.components) as A2UIComponent[]) {
          if (comp.type === "ToolEmbed" && typeof (comp as { toolId?: unknown }).toolId === "string") {
            const raw = comp as {
              toolId: string;
              embedId?: string;
              title?: string;
              subtitle?: string;
              height?: number;
              input?: Record<string, unknown>;
              summary?: string;
            };
            addSpec({
              toolId: raw.toolId,
              ...(raw.embedId ? { embedId: raw.embedId } : {}),
              ...(raw.title ? { title: raw.title } : {}),
              ...(raw.subtitle ? { subtitle: raw.subtitle } : {}),
              ...(typeof raw.height === "number" ? { height: raw.height } : {}),
              ...(raw.input ? { input: raw.input } : {}),
              ...(raw.summary ? { summary: raw.summary } : {}),
            });
          }
        }
      }
    }
  }
  return specs;
}

function buildStepSummaries(
  tools?: readonly ToolExecution[],
  thinking?: readonly { detail?: string; durationMs?: number }[],
): SharedConversationStepSummary[] {
  const out: SharedConversationStepSummary[] = [];
  for (const th of thinking ?? []) {
    const detail = th.detail?.trim();
    if (!detail) continue;
    out.push({
      kind: "thinking",
      label: "思考摘要",
      detail: detail.length > 240 ? `${detail.slice(0, 239)}…` : detail,
    });
    if (out.length >= MAX_STEP_SUMMARIES_PER_MSG) return out;
  }
  for (const t of tools ?? []) {
    if (t.name === "capability_overview") continue;
    const media = parseMediaToolStep(t.name, t.input, t.output ?? (t.error?.trim().startsWith("{") ? t.error : undefined), t.status);
    const mediaOutcome = media ? classifyMediaStepOutcome(t.status, media.meta, t.error) : undefined;
    const label = media
      ? (mediaOutcome === "queued"
        ? `${media.meta.actionLabel}（排队中） [${media.meta.modelBadge}]`
        : mediaOutcome === "poll_unavailable"
          ? `${media.meta.actionLabel}（进度暂不可查） [${media.meta.modelBadge}]`
          : mediaOutcome === "auth_required"
            ? `${media.meta.actionLabel}（需重新登录） [${media.meta.modelBadge}]`
            : mediaOutcome === "download_expired"
              ? `${media.meta.actionLabel}（取件已过期） [${media.meta.modelBadge}]`
              : mediaOutcome === "not_found"
                ? `${media.meta.actionLabel}（未找到任务） [${media.meta.modelBadge}]`
                : `${media.meta.actionLabel} [${media.meta.modelBadge}]`)
      : (t.label?.trim() || t.name);
    const stepStatus = mediaOutcome === "failed"
      ? "failed"
      : mediaOutcome === "queued"
        ? "running"
        : (mediaOutcome === "poll_unavailable" || mediaOutcome === "auth_required" || mediaOutcome === "download_expired" || mediaOutcome === "not_found")
          ? undefined
          : t.status;
    const cleanErr = extractStructuredMediaErrorMessage(t.error) ?? t.error;
    out.push({
      kind: "tool",
      label,
      ...(stepStatus ? { status: stepStatus } : {}),
      ...(cleanErr ? { detail: cleanErr.slice(0, 160) } : {}),
    });
    if (out.length >= MAX_STEP_SUMMARIES_PER_MSG) return out;
  }
  return out;
}

function buildStepSummariesFromMatterRun(run?: MatterRunSummary): SharedConversationStepSummary[] {
  if (!run) return [];
  return buildStepSummaries(run.tools, run.thinking);
}

function checkArtifactSupport(artifact: Artifact): { supported: boolean; reason?: string } {
  const mime = normalizeShareAssetMime(artifact.mimeType || "");
  if (!SHARE_VIEW_ALLOWED_ASSET_MIMES.has(mime)) {
    return { supported: false, reason: `暂不支持该文件格式 (${mime || "unknown"})` };
  }
  if (artifact.size <= 0) {
    return { supported: false, reason: "文件为空" };
  }
  if (artifact.size > SHARE_VIEW_MAX_SINGLE_ASSET_BYTES) {
    return { supported: false, reason: "超过单附件 5 MB 上限" };
  }
  return { supported: true };
}

function loadMatterTurnsAndMeta(store: AgentStore, rootTaskId: string): {
  sourceKey: string;
  defaultTitle: string;
  defaultSummary: string;
  turns: InternalTurn[];
  artifactById: Map<string, Artifact>;
  documents: { docKey: string; title: string; kind: string; status?: string; content: string; updatedAt?: number }[];
  agentIds: Set<string>;
} {
  const xray = store.getMatterXray(rootTaskId);
  const runsByTask = xray.runsByTask ?? {};
  const root = xray.matter.task;
  const ownerId = xray.matter.ownerAgentId ?? root.ownerAgentId ?? root.assigneeAgentId;
  const agentIds = new Set<string>();
  if (ownerId) agentIds.add(ownerId);

  const artifactById = new Map<string, Artifact>();
  for (const art of [...(xray.inputArtifacts ?? []), ...xray.artifacts]) {
    artifactById.set(art.id, art);
  }

  const turns: InternalTurn[] = [];
  const rootMessages: InternalTurnMessage[] = [];
  if (root.text?.trim() || (root.attachmentIds?.length ?? 0) > 0) {
    rootMessages.push({
      id: `msg:root-user:${root.id}`,
      runId: root.runId,
      role: "user",
      senderId: "user",
      senderName: "我",
      createdAt: root.createdAt,
      content: stripAgentDirectives(root.text ?? ""),
      artifactIds: [...(root.attachmentIds ?? [])],
      steps: [],
    });
  }
  if (root.result?.text?.trim() || (root.result?.artifacts?.length ?? 0) > 0) {
    const ownerAgent = ownerId ? store.workspace.findAgent(ownerId) : undefined;
    rootMessages.push({
      id: `msg:root-reply:${root.id}`,
      runId: root.runId,
      role: "assistant",
      senderId: ownerId,
      senderName: ownerAgent?.name ?? "伙伴",
      createdAt: root.finishedAt ?? root.updatedAt,
      content: stripAgentDirectives(root.result?.text ?? ""),
      artifactIds: (root.result?.artifacts ?? []).map((a) => a.id),
      steps: buildStepSummariesFromMatterRun(runsByTask[root.id]),
    });
  }
  if (rootMessages.length > 0) {
    const userMsg = rootMessages.find((m) => m.role === "user");
    const replyMsg = rootMessages.find((m) => m.role === "assistant");
    turns.push({
      turnId: `turn:root:${root.id}`,
      runId: root.runId,
      createdAt: root.createdAt,
      preview: compactPreview(userMsg?.content || root.title) || root.title,
      ...(replyMsg ? { replyPreview: compactPreview(replyMsg.content), senderName: replyMsg.senderName } : {}),
      messages: rootMessages,
    });
  }

  // Group timeline items into turns keyed by user follow-ups, attaching partner subtask replies
  // to the currently active turn.
  const followupByTaskId = new Map<string, MatterTimelineItem>();
  for (const item of xray.timeline) {
    if (item.kind === "followup" && item.taskId) {
      followupByTaskId.set(item.taskId, item);
    }
  }
  const claimedFollowupTaskIds = new Set<string>();

  const pushMessageToLastOrNewTurn = (msg: InternalTurnMessage, fallbackTurnId: string) => {
    const last = turns[turns.length - 1];
    if (last) {
      last.messages.push(msg);
      if (msg.role === "assistant" && !last.replyPreview) {
        last.replyPreview = compactPreview(msg.content);
        last.senderName = msg.senderName;
      }
    } else {
      turns.push({
        turnId: fallbackTurnId,
        runId: msg.runId,
        createdAt: msg.createdAt,
        preview: compactPreview(msg.content) || "任务进展",
        replyPreview: msg.role === "assistant" ? compactPreview(msg.content) : undefined,
        senderName: msg.senderName,
        messages: [msg],
      });
    }
  };

  for (const item of xray.timeline) {
    if (item.fromAgentId) agentIds.add(item.fromAgentId);

    if (item.kind === "mail" && item.subKind === "boss_instruction") {
      const isSystemWake = isSyntheticMatterInstruction(item);
      const followupTaskId = typeof item.metadata?.followupTaskId === "string" ? item.metadata.followupTaskId : undefined;
      const linkedFollowup = followupTaskId ? followupByTaskId.get(followupTaskId) : undefined;
      const turnMessages: InternalTurnMessage[] = [];

      if (!isSystemWake && (item.body?.trim() || (item.artifactIds?.length ?? 0) > 0)) {
        turnMessages.push({
          id: `msg:${item.id}`,
          role: "user",
          senderId: "user",
          senderName: "我",
          createdAt: typeof item.metadata?.displayAt === "number" ? item.metadata.displayAt : item.at,
          content: stripAgentDirectives(item.body ?? ""),
          artifactIds: [...(item.artifactIds ?? [])],
          steps: [],
        });
      }
      if (linkedFollowup && !claimedFollowupTaskIds.has(linkedFollowup.taskId!)) {
        claimedFollowupTaskIds.add(linkedFollowup.taskId!);
        const fAgentId = linkedFollowup.fromAgentId ?? ownerId;
        if (fAgentId) agentIds.add(fAgentId);
        const fAgent = fAgentId ? store.workspace.findAgent(fAgentId) : undefined;
        if (linkedFollowup.body?.trim() || (linkedFollowup.artifactIds?.length ?? 0) > 0) {
          turnMessages.push({
            id: `msg:${linkedFollowup.id}`,
            runId: runsByTask[linkedFollowup.taskId!]?.runId,
            role: "assistant",
            senderId: fAgentId,
            senderName: fAgent?.name ?? "伙伴",
            createdAt: typeof linkedFollowup.metadata?.displayAt === "number" ? linkedFollowup.metadata.displayAt : linkedFollowup.at,
            content: stripAgentDirectives(linkedFollowup.body ?? ""),
            artifactIds: [...(linkedFollowup.artifactIds ?? [])],
            steps: buildStepSummariesFromMatterRun(runsByTask[linkedFollowup.taskId!]),
          });
        }
      }
      if (turnMessages.length > 0) {
        const userM = turnMessages.find((m) => m.role === "user");
        const replyM = turnMessages.find((m) => m.role === "assistant");
        if (!userM && isSystemWake) {
          // Attach autonomous/wakeup continuation replies to the active preceding turn
          // instead of leaking synthetic internal titles like "命令完成续跑：…".
          for (const msg of turnMessages) {
            pushMessageToLastOrNewTurn(msg, `turn:${followupTaskId ?? item.id}`);
          }
        } else {
          turns.push({
            turnId: `turn:${followupTaskId ?? item.id}`,
            runId: replyM?.runId,
            createdAt: turnMessages[0]!.createdAt,
            preview: compactPreview(userM?.content || replyM?.content || "后续推进") || "后续推进",
            ...(replyM ? { replyPreview: compactPreview(replyM.content), senderName: replyM.senderName } : {}),
            messages: turnMessages,
          });
        }
      }
      continue;
    }

    if (item.kind === "followup" && item.taskId) {
      if (claimedFollowupTaskIds.has(item.taskId)) continue;
      claimedFollowupTaskIds.add(item.taskId);
      if (!item.body?.trim() && !(item.artifactIds?.length)) continue;
      const fAgentId = item.fromAgentId ?? ownerId;
      if (fAgentId) agentIds.add(fAgentId);
      const fAgent = fAgentId ? store.workspace.findAgent(fAgentId) : undefined;
      pushMessageToLastOrNewTurn(
        {
          id: `msg:${item.id}`,
          runId: runsByTask[item.taskId]?.runId,
          role: "assistant",
          senderId: fAgentId,
          senderName: fAgent?.name ?? "伙伴",
          createdAt: typeof item.metadata?.displayAt === "number" ? item.metadata.displayAt : item.at,
          content: stripAgentDirectives(item.body ?? ""),
          artifactIds: [...(item.artifactIds ?? [])],
          steps: buildStepSummariesFromMatterRun(runsByTask[item.taskId]),
        },
        `turn:${item.id}`,
      );
      continue;
    }

    if (item.kind === "subtask_event" && item.body?.trim()) {
      const subAgentId = item.fromAgentId ?? ownerId;
      if (subAgentId) agentIds.add(subAgentId);
      const subAgent = subAgentId ? store.workspace.findAgent(subAgentId) : undefined;
      pushMessageToLastOrNewTurn(
        {
          id: `msg:${item.id}`,
          runId: item.taskId ? runsByTask[item.taskId]?.runId : undefined,
          role: "assistant",
          senderId: subAgentId,
          senderName: subAgent?.name ?? "协作伙伴",
          createdAt: typeof item.metadata?.displayAt === "number" ? item.metadata.displayAt : item.at,
          content: stripAgentDirectives(item.body),
          artifactIds: [...(item.artifactIds ?? [])],
          steps: item.taskId ? buildStepSummariesFromMatterRun(runsByTask[item.taskId]) : [],
        },
        `turn:${item.id}`,
      );
      continue;
    }

    // Substantive peer/handoff/review agent messages shown in the thread
    if (
      isSubstantivePeerOrReviewItem(item, root.id)
      && (item.body?.trim() || item.title?.trim())
    ) {
      const msgBody = stripAgentDirectives((item.body ?? "").trim() || (item.title ?? "").trim());
      if (!msgBody) continue;
      const peerAgentId = item.fromAgentId ?? ownerId;
      if (peerAgentId) agentIds.add(peerAgentId);
      const peerAgent = peerAgentId ? store.workspace.findAgent(peerAgentId) : undefined;
      pushMessageToLastOrNewTurn(
        {
          id: `msg:${item.id}`,
          runId: item.taskId ? runsByTask[item.taskId]?.runId : undefined,
          role: "assistant",
          senderId: peerAgentId,
          senderName: peerAgent?.name ?? "协作伙伴",
          createdAt: typeof item.metadata?.displayAt === "number" ? item.metadata.displayAt : item.at,
          content: msgBody,
          artifactIds: [...(item.artifactIds ?? [])],
          steps: item.taskId ? buildStepSummariesFromMatterRun(runsByTask[item.taskId]) : [],
        },
        `turn:${item.id}`,
      );
    }
  }

  const documents = (xray.documents ?? [])
    .filter((d) => d.status !== "archived")
    .map((d) => ({
      docKey: d.docKey,
      title: d.title,
      kind: d.kind,
      status: d.status,
      content: d.content,
      updatedAt: d.updatedAt,
    }));

  const defaultTitle = (root.title?.trim() || "任务对话快照").slice(0, 120);
  const defaultSummary = compactPreview(root.bossSummary || root.result?.text || root.text, 220);

  return {
    sourceKey: `matter:${root.id}`,
    defaultTitle,
    defaultSummary,
    turns,
    artifactById,
    documents,
    agentIds,
  };
}

function loadChannelTurnsAndMeta(
  store: AgentStore,
  channelId: string,
  requiredMessageIds?: ReadonlySet<string>,
): {
  sourceKey: string;
  defaultTitle: string;
  defaultSummary: string;
  turns: InternalTurn[];
  artifactById: Map<string, Artifact>;
  documents: { docKey: string; title: string; kind: string; status?: string; content: string; updatedAt?: number }[];
  agentIds: Set<string>;
} {
  const channel = store.workspace.getChannel(channelId);
  const agentIds = new Set<string>();
  if (channel.primaryAgentId) agentIds.add(channel.primaryAgentId);

  // Pull up to 2 pages by default; if the user selected older messages from the stream,
  // keep paginating up to 8 pages so every selected message is guaranteed to be included.
  const page1 = store.snapshot(undefined, channel.id, false);
  let allRuns = [...page1.runs];
  let allMessages = [...page1.messages];
  let hasEarlier = page1.hasEarlier;
  let pagesLoaded = 1;

  const missingRequiredMessages = () => {
    if (!requiredMessageIds || requiredMessageIds.size === 0) return false;
    const loadedIds = new Set(allMessages.map((m) => m.id));
    for (const id of requiredMessageIds) {
      if (!loadedIds.has(id)) return true;
    }
    return false;
  };

  while (
    hasEarlier
    && allRuns.length > 0
    && (
      (pagesLoaded < 2 && allRuns.length < MAX_CHANNEL_TURNS_INSPECT)
      || (missingRequiredMessages() && pagesLoaded < 8)
    )
  ) {
    const nextPage = store.snapshot(allRuns[0]!.id, channel.id, false);
    allRuns = [...nextPage.runs, ...allRuns];
    allMessages = [...nextPage.messages, ...allMessages];
    hasEarlier = nextPage.hasEarlier;
    pagesLoaded += 1;
  }

  if (!requiredMessageIds?.size && allRuns.length > MAX_CHANNEL_TURNS_INSPECT) {
    allRuns = allRuns.slice(-MAX_CHANNEL_TURNS_INSPECT);
  }

  const messagesByRunId = new Map<string, typeof allMessages>();
  for (const m of allMessages) {
    const bucket = messagesByRunId.get(m.runId) ?? [];
    bucket.push(m);
    messagesByRunId.set(m.runId, bucket);
  }

  const artifactById = new Map<string, Artifact>();
  const turns: InternalTurn[] = [];

  for (const run of allRuns) {
    const runMsgs = messagesByRunId.get(run.id) ?? [];
    const runAgentId = run.agentId ?? channel.primaryAgentId;
    if (runAgentId) agentIds.add(runAgentId);
    const runAgent = runAgentId ? store.workspace.findAgent(runAgentId) : undefined;

    const runOutputArtifacts = store.runArtifacts(run.id);
    for (const a of runOutputArtifacts) artifactById.set(a.id, a);

    const turnMessages: InternalTurnMessage[] = [];
    const inputArtifactIds = new Set<string>();

    for (const m of runMsgs) {
      for (const a of m.attachments ?? []) {
        artifactById.set(a.id, a);
        if (m.role === "user") inputArtifactIds.add(a.id);
      }
      if (m.role === "user") {
        if (!m.text?.trim() && !(m.attachments?.length)) continue;
        turnMessages.push({
          id: m.id,
          runId: run.id,
          role: "user",
          senderId: "user",
          senderName: m.externalOrigin?.senderName || "我",
          createdAt: m.createdAt,
          content: stripAgentDirectives(m.text ?? ""),
          artifactIds: (m.attachments ?? []).map((a) => a.id),
          steps: [],
        });
      } else if (m.role === "assistant") {
        const senderId = m.senderAgentId ?? runAgentId;
        if (senderId) agentIds.add(senderId);
        const senderAgent = senderId ? store.workspace.findAgent(senderId) : runAgent;
        const outputArts = runOutputArtifacts.filter((a) => !inputArtifactIds.has(a.id)).map((a) => a.id);
        const msgArtIds = [...new Set([...(m.attachments ?? []).map((a) => a.id), ...outputArts])];
        if (!m.text?.trim() && msgArtIds.length === 0) continue;
        turnMessages.push({
          id: m.id,
          runId: run.id,
          role: "assistant",
          senderId,
          senderName: senderAgent?.name ?? "伙伴",
          createdAt: m.createdAt,
          content: stripAgentDirectives(m.text ?? ""),
          artifactIds: msgArtIds,
          steps: buildStepSummaries(run.tools, run.thinking),
        });
      }
    }

    if (turnMessages.length > 0) {
      const userM = turnMessages.find((m) => m.role === "user");
      const replyM = turnMessages.find((m) => m.role === "assistant");
      turns.push({
        turnId: `turn:run:${run.id}`,
        runId: run.id,
        createdAt: run.createdAt,
        preview: compactPreview(userM?.content || replyM?.content || "对话轮次") || "对话轮次",
        ...(replyM ? { replyPreview: compactPreview(replyM.content), senderName: replyM.senderName } : {}),
        messages: turnMessages,
      });
    }
  }

  const docs = store.workspace.listDocuments({ channelId: channel.id, limit: 30 })
    .filter((d) => d.status !== "archived")
    .map((d) => ({
      docKey: d.docKey,
      title: d.title,
      kind: d.kind,
      status: d.status,
      content: d.content,
      updatedAt: d.updatedAt,
    }));

  const primaryAgent = channel.primaryAgentId ? store.workspace.findAgent(channel.primaryAgentId) : undefined;
  const lastReply = [...turns].reverse().find((t) => t.replyPreview)?.replyPreview ?? "";
  const defaultTitle = (channel.title?.trim() || (primaryAgent ? `与 ${primaryAgent.name} 的对话` : "对话流快照")).slice(0, 120);
  const defaultSummary = lastReply || compactPreview(turns[0]?.preview ?? "", 220);

  return {
    sourceKey: `channel:${channel.id}`,
    defaultTitle,
    defaultSummary,
    turns,
    artifactById,
    documents: docs,
    agentIds,
  };
}

/**
 * Inspect a conversation or matter so the desktop Share Modal can display
 * selectable turns, attachments, documents, and any existing shared snapshot.
 */
export async function inspectConversationForShare(
  deps: ShareViewCaptureDeps,
  input: { sourceType: "channel" | "matter"; channelId?: string; rootTaskId?: string },
): Promise<ShareViewConversationInspectResult> {
  const loaded = input.sourceType === "matter"
    ? loadMatterTurnsAndMeta(deps.store, (input.rootTaskId ?? "").trim())
    : loadChannelTurnsAndMeta(deps.store, (input.channelId ?? "").trim());

  const turnOptions: ShareViewConversationTurnOption[] = loaded.turns.map((turn) => {
    let hasInlineTools = false;
    let artifactCount = 0;
    let stepCount = 0;
    for (const m of turn.messages) {
      if (!hasInlineTools && extractInlineToolSpecsFromMarkdown(m.content).length > 0) {
        hasInlineTools = true;
      }
      artifactCount += m.artifactIds.length;
      stepCount += m.steps.length;
    }
    return {
      turnId: turn.turnId,
      ...(turn.runId ? { runId: turn.runId } : {}),
      preview: turn.preview,
      ...(turn.replyPreview ? { replyPreview: turn.replyPreview } : {}),
      createdAt: turn.createdAt,
      ...(turn.senderName ? { senderName: turn.senderName } : {}),
      hasInlineTools,
      artifactCount,
      stepCount,
    };
  });

  const artifacts: ShareViewConversationArtifactOption[] = [...loaded.artifactById.values()].map((art) => {
    const check = checkArtifactSupport(art);
    return {
      id: art.id,
      name: art.name,
      mimeType: art.mimeType,
      size: art.size,
      supported: check.supported,
      ...(check.reason ? { reason: check.reason } : {}),
    };
  });

  const documents: ShareViewConversationDocOption[] = loaded.documents.map((doc) => ({
    docKey: doc.docKey,
    title: doc.title,
    kind: doc.kind,
    sizeBytes: Buffer.byteLength(doc.content, "utf8"),
  }));

  const existingShare = deps.resolveExistingShare
    ? await deps.resolveExistingShare(loaded.sourceKey).catch(() => null)
    : null;

  return {
    sourceKey: loaded.sourceKey,
    sourceType: input.sourceType,
    defaultTitle: loaded.defaultTitle,
    defaultSummary: loaded.defaultSummary,
    turns: turnOptions,
    artifacts,
    documents,
    existingShare,
  };
}

async function captureInlineToolSnapshot(
  deps: ShareViewCaptureDeps,
  spec: A2UIToolEmbedSpec,
  includeInlineTools: boolean,
): Promise<SharedInlineToolSnapshot> {
  const embedKey = computeInlineToolEmbedKey(spec);
  const saved = spec.embedId ? deps.store.workspace.getToolEmbed(spec.embedId) : undefined;
  const rawToolId = saved?.toolId ?? spec.toolId;
  const { tool, pluginTool } = resolveToolLookup(deps, rawToolId);
  const toolSlug = tool?.slug ?? rawToolId;
  const toolTitle = tool?.title ?? spec.title ?? saved?.title ?? rawToolId;
  const title = (spec.title ?? saved?.title ?? "").trim() || undefined;
  const subtitle = (spec.subtitle ?? saved?.subtitle ?? "").trim() || undefined;
  const mergedInput: Record<string, unknown> = { ...(saved?.input ?? {}), ...(spec.input ?? {}) };
  const fallbackMarkdown = saved?.fallbackMarkdown?.trim() || spec.summary?.trim() || undefined;

  if (!includeInlineTools) {
    return {
      embedKey,
      ...(spec.embedId ? { embedId: spec.embedId } : {}),
      toolId: tool?.id ?? rawToolId,
      toolSlug,
      toolTitle,
      ...(title ? { title } : {}),
      ...(subtitle ? { subtitle } : {}),
      ...(typeof spec.height === "number" ? { height: spec.height } : {}),
      unavailableReason: "作者未包含此内嵌工具界面快照。",
      ...(fallbackMarkdown ? { fallbackMarkdown } : {}),
    };
  }

  if (pluginTool && pluginTool.ui === "webview") {
    return {
      embedKey,
      ...(spec.embedId ? { embedId: spec.embedId } : {}),
      toolId: tool?.id ?? rawToolId,
      toolSlug,
      toolTitle,
      ...(title ? { title } : {}),
      ...(subtitle ? { subtitle } : {}),
      ...(typeof spec.height === "number" ? { height: spec.height } : {}),
      unavailableReason: "该内嵌工具为插件 WebView 界面，暂不支持快照捕获。",
      ...(fallbackMarkdown ? { fallbackMarkdown } : {}),
    };
  }

  if (!tool) {
    return {
      embedKey,
      ...(spec.embedId ? { embedId: spec.embedId } : {}),
      toolId: rawToolId,
      toolSlug,
      toolTitle,
      ...(title ? { title } : {}),
      ...(subtitle ? { subtitle } : {}),
      ...(typeof spec.height === "number" ? { height: spec.height } : {}),
      unavailableReason: "该工具在作者本机已卸载或不可用，已降级展示摘要。",
      ...(fallbackMarkdown ? { fallbackMarkdown } : {}),
    };
  }

  if (!tool.enabled) {
    return {
      embedKey,
      ...(spec.embedId ? { embedId: spec.embedId } : {}),
      toolId: tool.id,
      toolSlug,
      toolTitle,
      ...(title ? { title } : {}),
      ...(subtitle ? { subtitle } : {}),
      ...(typeof spec.height === "number" ? { height: spec.height } : {}),
      unavailableReason: "该工具当前已停用，已降级展示摘要。",
      ...(fallbackMarkdown ? { fallbackMarkdown } : {}),
    };
  }

  try {
    const surface = await renderToolSurfaceOneShot(deps, tool, mergedInput, "inline", pluginTool);
    return {
      embedKey,
      ...(spec.embedId ? { embedId: spec.embedId } : {}),
      toolId: tool.id,
      toolSlug,
      toolTitle,
      ...(title ? { title } : {}),
      ...(subtitle ? { subtitle } : {}),
      ...(typeof spec.height === "number" ? { height: spec.height } : {}),
      surface,
      ...(fallbackMarkdown ? { fallbackMarkdown } : {}),
    };
  } catch (err) {
    return {
      embedKey,
      ...(spec.embedId ? { embedId: spec.embedId } : {}),
      toolId: tool.id,
      toolSlug,
      toolTitle,
      ...(title ? { title } : {}),
      ...(subtitle ? { subtitle } : {}),
      ...(typeof spec.height === "number" ? { height: spec.height } : {}),
      unavailableReason: err instanceof Error ? err.message : "内嵌工具界面快照捕获失败。",
      ...(fallbackMarkdown ? { fallbackMarkdown } : {}),
    };
  }
}

function collectArtifactIntoShare(
  store: AgentStore,
  artifact: Artifact,
  collector: ShareAssetCollector,
  artifactFindings: SanitizationFinding[],
): string | null {
  const mime = normalizeShareAssetMime(artifact.mimeType || "");
  if (!SHARE_VIEW_ALLOWED_ASSET_MIMES.has(mime)) {
    collector.warnings.push(`已跳过不支持的附件格式：${artifact.name} (${mime || "unknown"})`);
    return null;
  }
  let rawBytes: Buffer;
  try {
    const { path: blobPath } = store.resolveArtifactBlobPath(artifact.id);
    rawBytes = readFileSync(blobPath);
  } catch {
    collector.warnings.push(`未能读取附件文件内容：${artifact.name}`);
    return null;
  }

  let uploadBytes = rawBytes;
  let inlineText: string | undefined;
  if (TEXT_ARTIFACT_MIMES.has(mime)) {
    // Always sanitize UTF-8 text artifacts so secrets/paths never leak in either inlineText or uploaded blob.
    const rawText = rawBytes.toString("utf8");
    const scrubbed = sanitizeTextForShare(rawText, `artifact:${artifact.name}`, artifactFindings);
    uploadBytes = Buffer.from(scrubbed.text, "utf8");
    if (uploadBytes.byteLength <= SHARE_VIEW_INLINE_TEXT_MAX_BYTES) {
      inlineText = scrubbed.text;
    }
  }

  const ref = collector.addBuffer({
    name: artifact.name,
    mimeType: mime,
    data: uploadBytes,
    ...(inlineText !== undefined ? { inlineText } : {}),
  });
  return ref?.assetId ?? null;
}

function buildParticipantsList(
  store: AgentStore,
  agentIds: ReadonlySet<string>,
): SharedConversationParticipant[] {
  const list: SharedConversationParticipant[] = [
    {
      id: "user",
      role: "user",
      name: "我",
      monogram: "我",
    },
  ];
  for (const agentId of agentIds) {
    let agent: AgentProfile | undefined;
    try {
      agent = store.workspace.findAgent(agentId);
    } catch {
      agent = undefined;
    }
    if (!agent) continue;
    list.push({
      id: agent.id,
      role: "assistant",
      name: agent.name,
      ...(agent.roleTitle ? { roleTitle: agent.roleTitle } : {}),
      ...(agent.avatar ? { avatar: agent.avatar } : {}),
      monogram: agent.name.slice(0, 1),
      ...(agent.avatar?.color ? { tone: agent.avatar.color } : {}),
    });
  }
  return list;
}

/**
 * Capture a Conversation / Matter (`conversation`) snapshot, including frozen inline tool
 * surfaces, selected attachments, optional documents & step summaries, and run local
 * sanitization preflight.
 */
export async function captureConversationPreflight(
  deps: ShareViewCaptureDeps,
  input: ShareViewConversationCaptureInput,
): Promise<ShareViewPreflightResult> {
  const explicitMessageIds = Array.isArray(input.selectedMessageIds)
    ? input.selectedMessageIds.map((id) => (typeof id === "string" ? id.trim() : "")).filter(Boolean)
    : [];
  const allowedMessageSet = explicitMessageIds.length > 0 ? new Set(explicitMessageIds) : null;

  const loaded = input.sourceType === "matter"
    ? loadMatterTurnsAndMeta(deps.store, (input.rootTaskId ?? "").trim())
    : loadChannelTurnsAndMeta(deps.store, (input.channelId ?? "").trim(), allowedMessageSet ?? undefined);

  let selectedMessages: InternalTurnMessage[];
  if (allowedMessageSet) {
    selectedMessages = loaded.turns
      .flatMap((t) => t.messages)
      .filter((m) => allowedMessageSet.has(m.id));
    if (selectedMessages.length === 0) {
      throw new Error("请至少选择 1 条对话内容后再生成分享。");
    }
  } else {
    let selectedTurns = loaded.turns;
    if (input.selectedTurnIds && input.selectedTurnIds.length > 0) {
      const allowed = new Set(input.selectedTurnIds);
      selectedTurns = loaded.turns.filter((t) => allowed.has(t.turnId));
    } else if (typeof input.recentTurns === "number" && input.recentTurns > 0) {
      selectedTurns = loaded.turns.slice(-Math.floor(input.recentTurns));
    }
    if (selectedTurns.length === 0) {
      throw new Error("请至少选择 1 轮对话后再生成快照。");
    }
    selectedMessages = selectedTurns.flatMap((t) => t.messages);
  }

  const includeInlineTools = input.includeInlineTools !== false;
  const includeArtifacts = input.includeArtifacts !== false;
  const includeDocuments = input.includeDocuments === true;
  const includeStepSummaries = input.includeStepSummaries === true;
  const selectedArtifactSet = input.selectedArtifactIds ? new Set(input.selectedArtifactIds) : null;

  const collector = createShareAssetCollector();
  const preArtifactFindings: SanitizationFinding[] = [];
  const assetIdByLocalArtifactId = new Map<string, string>();
  const usedAgentIds = new Set<string>();
  const sharedMessages: SharedConversationMessage[] = [];

  for (const msg of selectedMessages) {
    if (msg.role === "assistant" && msg.senderId) {
      usedAgentIds.add(msg.senderId);
    }

    // 1. Freeze embedded inline tool mini-windows found in markdown
    const inlineSpecs = extractInlineToolSpecsFromMarkdown(msg.content);
    let inlineTools: SharedInlineToolSnapshot[] | undefined;
    if (inlineSpecs.length > 0) {
      inlineTools = [];
      for (const spec of inlineSpecs) {
        const captured = await captureInlineToolSnapshot(deps, spec, includeInlineTools);
        inlineTools.push(captured);
      }
    }

    // 2. Collect selected/supported attachments for this message
    const attachmentAssetIds: string[] = [];
    if (includeArtifacts && msg.artifactIds.length > 0) {
      for (const artId of msg.artifactIds) {
        if (selectedArtifactSet && !selectedArtifactSet.has(artId)) continue;
        const existingAssetId = assetIdByLocalArtifactId.get(artId);
        if (existingAssetId) {
          attachmentAssetIds.push(existingAssetId);
          continue;
        }
        const art = loaded.artifactById.get(artId);
        if (!art) continue;
        // If caller didn't explicitly pick artifact IDs, default to images and small text artifacts
        if (!selectedArtifactSet) {
          const mime = normalizeShareAssetMime(art.mimeType || "");
          const isAutoEligible = SHARE_VIEW_INLINE_IMAGE_MIMES.has(mime)
            || (TEXT_ARTIFACT_MIMES.has(mime) && art.size <= SHARE_VIEW_INLINE_TEXT_MAX_BYTES);
          if (!isAutoEligible) continue;
        }
        const assetId = collectArtifactIntoShare(deps.store, art, collector, preArtifactFindings);
        if (assetId) {
          assetIdByLocalArtifactId.set(artId, assetId);
          attachmentAssetIds.push(assetId);
        }
      }
    }

    sharedMessages.push({
      id: msg.id,
      ...(msg.runId ? { runId: msg.runId } : {}),
      role: msg.role,
      ...(msg.senderId ? { senderId: msg.senderId } : {}),
      ...(msg.senderName ? { senderName: msg.senderName } : {}),
      createdAt: msg.createdAt,
      content: msg.content,
      ...(inlineTools?.length ? { inlineTools } : {}),
      ...(attachmentAssetIds.length ? { attachmentAssetIds } : {}),
      ...(includeStepSummaries && msg.steps.length ? { steps: msg.steps } : {}),
    });
  }

  // Include any explicitly selected artifacts not already attached to a specific message
  if (includeArtifacts && selectedArtifactSet) {
    for (const artId of selectedArtifactSet) {
      if (assetIdByLocalArtifactId.has(artId)) continue;
      const art = loaded.artifactById.get(artId);
      if (!art) continue;
      const assetId = collectArtifactIntoShare(deps.store, art, collector, preArtifactFindings);
      if (assetId) assetIdByLocalArtifactId.set(artId, assetId);
    }
  }

  let documents: SharedConversationDocument[] | undefined;
  if (includeDocuments && loaded.documents.length > 0) {
    const allowedDocKeys = input.selectedDocKeys?.length ? new Set(input.selectedDocKeys) : null;
    const picked = allowedDocKeys
      ? loaded.documents.filter((d) => allowedDocKeys.has(d.docKey))
      : loaded.documents;
    if (picked.length > 0) {
      documents = picked;
    }
  }

  const derivedSummary = allowedMessageSet
    ? (
        compactPreview([...sharedMessages].reverse().find((m) => m.role === "assistant" && m.content.trim())?.content ?? "", 220)
        || compactPreview(sharedMessages[0]?.content ?? "", 220)
        || loaded.defaultSummary
      )
    : loaded.defaultSummary;
  const title = (input.title?.trim() || loaded.defaultTitle).slice(0, 120);
  const summary = (input.summary?.trim() || derivedSummary).slice(0, 500);

  const rawPayload: SharedConversationPayload = {
    schema: SHARE_VIEW_SCHEMA_V1,
    kind: "conversation",
    capturedAt: Date.now(),
    appVersion: deps.appVersion ?? KEYLINE_APP_VERSION,
    title,
    ...(summary ? { summary } : {}),
    ...(input.themeHint ? { themeHint: input.themeHint } : {}),
    redaction: { sanitizationApplied: true, redactedCount: 0, categories: {} },
    conversation: {
      sourceType: input.sourceType,
      sourceTitle: loaded.defaultTitle,
      totalMessageCount: sharedMessages.length,
      participants: buildParticipantsList(deps.store, usedAgentIds.size > 0 ? usedAgentIds : loaded.agentIds),
      messages: sharedMessages,
    },
    ...(documents?.length ? { documents } : {}),
    assets: [],
  };

  const sanitized = sanitizeShareViewPayload(rawPayload, collector);
  // Merge any pre-artifact text redaction findings into final summary & findings list
  if (preArtifactFindings.length > 0) {
    const mergedCategories = { ...sanitized.redaction.categories };
    let extraCount = 0;
    for (const f of preArtifactFindings) {
      const c = Math.max(1, Math.floor(f.count || 1));
      extraCount += c;
      mergedCategories[f.category] = (mergedCategories[f.category] ?? 0) + c;
    }
    sanitized.redaction = {
      sanitizationApplied: true,
      redactedCount: sanitized.redaction.redactedCount + extraCount,
      categories: mergedCategories,
    };
    sanitized.payload = {
      ...sanitized.payload,
      redaction: sanitized.redaction,
    };
    sanitized.findings = [
      ...sanitized.findings,
      ...preArtifactFindings.map((f) => ({
        category: f.category,
        sourceLabel: f.sourceLabel,
        preview: f.preview,
        count: Math.max(1, Math.floor(f.count || 1)),
      })),
    ].slice(0, 60);
  }

  const existingShare = deps.resolveExistingShare
    ? await deps.resolveExistingShare(loaded.sourceKey).catch(() => null)
    : null;

  return {
    sourceKey: loaded.sourceKey,
    kind: "conversation",
    title: sanitized.payload.title,
    summary: sanitized.payload.summary ?? "",
    payload: sanitized.payload,
    assets: sanitized.assets,
    findings: sanitized.findings,
    redaction: sanitized.redaction,
    estimatedPayloadBytes: sanitized.estimatedPayloadBytes,
    estimatedAssetsBytes: sanitized.estimatedAssetsBytes,
    warnings: sanitized.warnings,
    existingShare,
  };
}
