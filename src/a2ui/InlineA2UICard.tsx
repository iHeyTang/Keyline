import { memo, useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import {
  classifyInlineA2UIAction,
  formatA2UIActionPreview,
  getDataAtPath,
  isCloseMatterA2UIAction,
  isNewTaskA2UIAction,
  isReadOnlyInlineA2UIAction,
  isSafeA2UIHref,
  isWaitMatterA2UIAction,
  resolveActionContext,
  type A2UIActionSpec,
  type A2UISurfaceState,
  type A2UIToolEmbedSpec,
  type A2UIUserAction,
} from "../../packages/agent/a2ui.ts";
import type { Artifact } from "../../packages/agent/protocol.ts";
import { useKeylineMarkdownWorkspace, useMatterReplyInteraction } from "../panels/AgentSnippetCard";
import { browserLinkDisplayUrl, browserLinkHref, isBrowserTabRefHref } from "../panels/browser-links";
import { useNotice } from "../shared/FloatingNotice";
import { useI18n } from "../shared/i18n";
import { A2UIErrorBoundary } from "./A2UIErrorBoundary";
import { KeylineA2UIRenderer, type A2UIResolvedActionState } from "./KeylineA2UIRenderer";

export interface InlineA2UICardProps {
  surface: A2UISurfaceState;
  renderToolEmbed: (spec: A2UIToolEmbedSpec) => ReactNode;
  onOpenLink: (href: string) => void;
  /** True while the enclosing ```a2ui block is still streaming incrementally. */
  streaming?: boolean;
  /** True when subsequent conversation turns exist after this message, locking mutating actions while keeping links & copy usable. */
  superseded?: boolean;
  /** Optional input attachments from the user message that triggered this turn, carried over on `split_matter`. */
  turnAttachments?: readonly Artifact[];
  /** Optional fallback rendered if this card throws during React rendering. */
  fallback?: ReactNode;
}

function interpolateTemplate(
  template: string,
  dataModel: Record<string, unknown>,
  context: Record<string, unknown>,
): { text: string; usedInterpolation: boolean } {
  let usedInterpolation = false;
  const text = template.replace(/\{\{\s*([^{}\s]+)\s*\}\}/g, (_match, rawKey: string) => {
    usedInterpolation = true;
    const key = rawKey.trim();
    const fromCtx = context[key];
    if (fromCtx !== undefined && fromCtx !== null) return String(fromCtx);
    const fromDm = getDataAtPath(dataModel, key);
    if (fromDm !== undefined && fromDm !== null) {
      return typeof fromDm === "object" ? JSON.stringify(fromDm) : String(fromDm);
    }
    return "";
  });
  return { text, usedInterpolation };
}

function formatDataModelEntries(dataModel: Record<string, unknown>): string {
  const entries = Object.entries(dataModel).filter(([, value]) => (
    value !== undefined && value !== null && value !== ""
  ));
  if (entries.length === 0) return "";
  return entries
    .map(([key, value]) => `- ${key}: ${typeof value === "object" ? JSON.stringify(value) : String(value)}`)
    .join("\n");
}

function resolvePromptPayload(action: A2UIUserAction): string {
  const ctx = action.context ?? {};
  const rawTemplate = typeof ctx.prompt === "string"
    ? ctx.prompt
    : typeof ctx.text === "string"
      ? ctx.text
      : typeof ctx.message === "string"
        ? ctx.message
        : "";

  const dmSummary = formatDataModelEntries(action.dataModel);
  const normalizedTemplate = rawTemplate.replace(/\r\n?/g, "\n").trim();
  if (normalizedTemplate) {
    const { text, usedInterpolation } = interpolateTemplate(normalizedTemplate, action.dataModel, ctx);
    const includeDm = ctx.includeDataModel === true
      || (ctx.includeDataModel !== false && !usedInterpolation && Boolean(dmSummary));
    return includeDm && dmSummary ? `${text}\n\n${dmSummary}` : text;
  }

  const extraEntries = Object.entries(ctx).filter(([key, value]) => (
    key !== "includeDataModel" && value !== undefined && value !== null && value !== ""
  ));
  if (extraEntries.length > 0) {
    const ctxText = extraEntries
      .map(([k, v]) => `- ${k}: ${typeof v === "object" ? JSON.stringify(v) : String(v)}`)
      .join("\n");
    return dmSummary ? `${ctxText}\n${dmSummary}` : ctxText;
  }
  return dmSummary;
}

export const InlineA2UICard = memo(function InlineA2UICard({
  surface,
  renderToolEmbed,
  onOpenLink,
  streaming = false,
  superseded = false,
  turnAttachments,
  fallback,
}: InlineA2UICardProps) {
  const { tr } = useI18n();
  const { readOnlySnapshot, resolveBrowserLinkUrl } = useKeylineMarkdownWorkspace();
  const interaction = useMatterReplyInteraction();
  const [dataModel, setDataModel] = useState<Record<string, unknown>>(() => ({ ...surface.dataModel }));
  const [sending, setSending] = useState(false);
  const [closedLocally, setClosedLocally] = useState(false);
  const [shelvedLocally, setShelvedLocally] = useState(false);
  const initialDmKey = useMemo(() => {
    try {
      return JSON.stringify(surface.dataModel);
    } catch {
      return "";
    }
  }, [surface.dataModel]);

  useEffect(() => {
    setDataModel({ ...surface.dataModel });
  }, [surface.surfaceId, surface.rootId, initialDmKey]);

  useEffect(() => {
    if (!interaction.matterClosed) {
      setClosedLocally(false);
    }
  }, [interaction.matterClosed]);

  useEffect(() => {
    if (!interaction.matterWaiting) {
      setShelvedLocally(false);
    }
  }, [interaction.matterWaiting]);

  const showNotice = useNotice();
  const flashFeedback = useCallback((text: string, tone: "ok" | "info" | "warn" = "ok") => {
    showNotice(text, { tone: tone === "ok" ? "success" : tone });
  }, [showNotice]);

  const liveSurface = useMemo<A2UISurfaceState>(
    () => ({ ...surface, dataModel }),
    [surface, dataModel],
  );
  const surfaceResetKey = useMemo(() => {
    try {
      return JSON.stringify(liveSurface);
    } catch {
      return `${liveSurface.surfaceId}:${liveSurface.rootId}`;
    }
  }, [liveSurface]);

  const isMatterClosed = Boolean(interaction.matterClosed || closedLocally);
  const isMatterWaiting = Boolean(interaction.matterWaiting || shelvedLocally);

  const resolveActionState = useCallback((
    spec: A2UIActionSpec,
    dm: Record<string, unknown>,
    scopePath?: string,
  ): A2UIResolvedActionState | undefined => {
    const name = spec.name.trim().toLowerCase();
    const kind = classifyInlineA2UIAction(name);
    const resolvePayloadPreview = (ctx: Record<string, unknown>) => {
      const payload = resolvePromptPayload({
        surfaceId: surface.surfaceId,
        actionName: spec.name,
        sourceComponentId: "",
        context: ctx,
        dataModel: dm,
      });
      return formatA2UIActionPreview(payload, { maxLines: 4, maxChars: 180 });
    };

    const buildLinkActionState = (href: string): A2UIResolvedActionState => {
      const isWebLink = Boolean(browserLinkHref(href));
      const isTabRef = isBrowserTabRefHref(href);
      const displayUrl = browserLinkDisplayUrl(href, isTabRef ? resolveBrowserLinkUrl?.(href) : undefined);
      if (readOnlySnapshot && (!isWebLink || (isTabRef && !displayUrl))) {
        return {
          disabled: true,
          title: tr("只读快照中暂不支持打开桌面端内部链接", "Internal Keyline links are disabled in read-only snapshots"),
          actionKind: "link",
        };
      }
      if (isTabRef && !displayUrl) {
        return {
          actionKind: "link",
          href,
          tooltip: {
            heading: tr("在内置浏览器中打开（已关闭将自动重新打开）", "Open in built-in browser (reopens if closed)"),
            tone: "link",
          },
        };
      }
      return {
        actionKind: "link",
        href,
        tooltip: {
          heading: isWebLink
            ? tr("打开网页链接（右键可选择浏览器）", "Open web link (right-click to choose browser)")
            : tr("在 Keyline 内打开", "Open in Keyline"),
          preview: formatA2UIActionPreview(displayUrl ?? href, { maxLines: 2, maxChars: 140 }),
          tone: "link",
        },
      };
    };

    // Read-only actions (open links, copy, open overview, toast) stay usable forever, even in historical turns
    if (isReadOnlyInlineA2UIAction(name)) {
      if (kind === "link") {
        const ctx = resolveActionContext(spec.context, dm, scopePath);
        const href = isSafeA2UIHref(ctx.href ?? ctx.url);
        if (!href) {
          return { disabled: true, title: tr("链接地址无效", "Invalid link URL"), actionKind: "link" };
        }
        return buildLinkActionState(href);
      }
      if (kind === "copy") {
        const ctx = resolveActionContext(spec.context, dm, scopePath);
        const raw = ctx.text ?? ctx.value ?? ctx.code ?? "";
        const text = typeof raw === "string" ? raw : JSON.stringify(raw);
        return {
          actionKind: "copy",
          tooltip: {
            heading: tr("复制到剪贴板", "Copy to clipboard"),
            preview: formatA2UIActionPreview(text, { maxLines: 3, maxChars: 140 }) || undefined,
            tone: "copy",
          },
        };
      }
      if (kind === "overview") {
        return {
          actionKind: "overview",
          disabled: readOnlySnapshot || !interaction.onOpenLedger,
          title: readOnlySnapshot ? tr("只读快照暂不支持此操作", "Disabled in read-only snapshots") : undefined,
          tooltip: readOnlySnapshot ? undefined : {
            heading: tr("打开任务概览面板", "Open task overview panel"),
            tone: "link",
          },
        };
      }
      return undefined;
    }

    if (readOnlySnapshot) {
      return {
        disabled: true,
        title: tr("只读快照暂不支持触发此操作", "Actions are disabled in read-only snapshots"),
      };
    }

    // Split / open-new-task action: opens Keyline's native New Task modal prefilled with context (and turn attachments).
    // Remains usable even when the original task is closed or historical turns exist.
    if (isNewTaskA2UIAction(name)) {
      if (sending) {
        return { disabled: true, actionKind: "new_task" };
      }
      const ctx = resolveActionContext(spec.context, dm, scopePath);
      const rawText = typeof ctx.text === "string"
        ? ctx.text.trim()
        : (typeof ctx.brief === "string"
          ? ctx.brief.trim()
          : (typeof ctx.prompt === "string" ? ctx.prompt.trim() : ""));
      const rawTitle = typeof ctx.title === "string" ? ctx.title.trim() : "";
      const closeCurrent = ctx.closeCurrent === true && !isMatterClosed && !superseded && Boolean(interaction.onCloseMatter);
      const waitCurrent = Boolean(ctx.waitCurrent) && !isMatterClosed && !isMatterWaiting && !superseded && Boolean(interaction.onWaitMatter);
      const carryCount = ctx.carryAttachments === false ? 0 : (turnAttachments?.length ?? 0);
      const heading = closeCurrent
        ? tr("收口当前任务并打开「新建任务」弹窗", "Complete current task and open \"New Task\" dialog")
        : waitCurrent
          ? tr("搁置当前任务并打开「新建任务」弹窗", "Shelve current task and open \"New Task\" dialog")
          : (carryCount > 0
            ? tr(
                "打开「新建任务」弹窗（已预填并带入 {count} 个附件）",
                carryCount === 1
                  ? "Open \"New Task\" dialog (prefilled with {count} attachment)"
                  : "Open \"New Task\" dialog (prefilled with {count} attachments)",
                { count: carryCount },
              )
            : tr("打开「新建任务」弹窗（已预填内容）", "Open \"New Task\" dialog (prefilled)"));
      const previewSource = rawText || rawTitle;
      return {
        actionKind: "new_task",
        tooltip: {
          heading,
          preview: previewSource ? formatA2UIActionPreview(previewSource, { maxLines: 4, maxChars: 180 }) : undefined,
          tone: "new_task",
        },
      };
    }

    // Close-matter action (only valid inside an open, latest Matter turn)
    if (isCloseMatterA2UIAction(name)) {
      if (!interaction.matterId) {
        return { disabled: true, title: tr("仅可在任务会话中标记完成", "Can only mark complete inside a task thread"), actionKind: "close" };
      }
      if (isMatterClosed) {
        return {
          disabled: true,
          labelOverride: tr("已完成", "Completed"),
          title: tr("该任务已标记完成", "This task is already marked complete"),
          actionKind: "close",
        };
      }
      if (superseded) {
        return { disabled: true, title: tr("已有新对话，历史轮次操作已锁定", "Newer turns exist; actions from earlier turns are locked"), actionKind: "close" };
      }
      if (sending || interaction.busy || !interaction.onCloseMatter) {
        return { disabled: true, actionKind: "close" };
      }
      return {
        actionKind: "close",
        tooltip: {
          heading: tr("标记当前任务为已完成", "Mark current task as completed"),
          preview: tr("不会发送新消息，仅收口当前任务状态", "Updates task status only without sending a new message"),
          tone: "close",
        },
      };
    }

    // Wait/shelve-matter action (only valid inside an open, non-shelved latest Matter turn)
    if (isWaitMatterA2UIAction(name)) {
      if (!interaction.matterId) {
        return { disabled: true, title: tr("仅可在任务会话中搁置任务", "Can only shelve inside a task thread"), actionKind: "wait" };
      }
      if (isMatterClosed) {
        return { disabled: true, title: tr("该任务已标记完成", "This task is already marked complete"), actionKind: "wait" };
      }
      if (isMatterWaiting) {
        return {
          disabled: true,
          labelOverride: tr("已搁置", "Shelved"),
          title: tr("该任务已搁置", "This task is already shelved"),
          actionKind: "wait",
        };
      }
      if (superseded) {
        return { disabled: true, title: tr("已有新对话，历史轮次操作已锁定", "Newer turns exist; actions from earlier turns are locked"), actionKind: "wait" };
      }
      if (sending || interaction.busy || !interaction.onWaitMatter) {
        return { disabled: true, actionKind: "wait" };
      }
      const ctx = resolveActionContext(spec.context, dm, scopePath);
      const rawReason = typeof ctx.reason === "string"
        ? ctx.reason.trim()
        : (typeof ctx.note === "string" ? ctx.note.trim() : "");
      return {
        actionKind: "wait",
        tooltip: {
          heading: tr("移入「已搁置」", "Move to Shelved"),
          preview: rawReason
            ? tr("直接搁置并备注：{reason}", "Shelve directly with note: {reason}", {
                reason: formatA2UIActionPreview(rawReason, { maxLines: 2, maxChars: 120 }),
              })
            : tr("直接移入「已搁置」，不占眼前待办", "Move directly to Shelved to keep your active list clear"),
          tone: "wait",
        },
      };
    }

    // Prompt-sending / prefill / other mutating actions lock once superseded by a newer turn or after closing
    if (superseded) {
      return { disabled: true, title: tr("已有新对话，历史轮次操作已锁定", "Newer turns exist; actions from earlier turns are locked") };
    }
    if (isMatterClosed) {
      return { disabled: true, title: tr("该任务已标记完成", "This task is already marked complete") };
    }
    if (sending || interaction.busy) {
      return { disabled: true };
    }
    if (!interaction.onSendPrompt && !interaction.onPrefillPrompt) {
      return { disabled: true };
    }

    const ctx = resolveActionContext(spec.context, dm, scopePath);

    if (kind === "prefill") {
      const preview = resolvePayloadPreview(ctx);
      return {
        actionKind: "prefill",
        tooltip: {
          heading: interaction.onPrefillPrompt
            ? tr("填入输入框（不会立即发送）", "Fill input box (won't send immediately)")
            : tr("复制模板到剪贴板", "Copy template to clipboard"),
          preview: preview || undefined,
          tone: interaction.onPrefillPrompt ? "prefill" : "copy",
        },
      };
    }

    if (kind === "send") {
      const preview = resolvePayloadPreview(ctx);
      if (!interaction.onSendPrompt && interaction.onPrefillPrompt) {
        return {
          actionKind: "prefill",
          tooltip: {
            heading: tr("填入输入框（不会立即发送）", "Fill input box (won't send immediately)"),
            preview: preview || undefined,
            tone: "prefill",
          },
        };
      }
      return {
        actionKind: "send",
        tooltip: {
          heading: tr("点击后将直接发送给伙伴", "Click to send directly to Partner"),
          preview: preview || undefined,
          tone: "send",
        },
      };
    }

    // Fallback custom action name carrying a safe href or prompt payload
    const fallbackHref = isSafeA2UIHref(ctx.href ?? ctx.url);
    if (fallbackHref) {
      return buildLinkActionState(fallbackHref);
    }
    const fallbackPreview = resolvePayloadPreview(ctx);
    if (fallbackPreview && interaction.onSendPrompt) {
      return {
        actionKind: "send",
        tooltip: {
          heading: tr("点击后将直接发送给伙伴", "Click to send directly to Partner"),
          preview: fallbackPreview,
          tone: "send",
        },
      };
    }
    return undefined;
  }, [interaction, isMatterClosed, isMatterWaiting, readOnlySnapshot, resolveBrowserLinkUrl, sending, superseded, surface.surfaceId, tr, turnAttachments]);

  const handleUserAction = useCallback((action: A2UIUserAction) => {
    const name = action.actionName.trim().toLowerCase();
    const ctx = action.context ?? {};

    if (isNewTaskA2UIAction(name)) {
      if (sending) return;
      const rawText = typeof ctx.text === "string"
        ? ctx.text.replace(/\r\n?/g, "\n").trim()
        : (typeof ctx.brief === "string"
          ? ctx.brief.replace(/\r\n?/g, "\n").trim()
          : (typeof ctx.prompt === "string" ? ctx.prompt.replace(/\r\n?/g, "\n").trim() : ""));
      const rawTitle = typeof ctx.title === "string" ? ctx.title.trim() : "";
      const text = rawText || rawTitle;
      const projectId = typeof ctx.projectId === "string" && ctx.projectId.trim() ? ctx.projectId.trim() : undefined;
      const agentId = typeof ctx.agentId === "string" && ctx.agentId.trim()
        ? ctx.agentId.trim()
        : (typeof ctx.ownerAgentId === "string" && ctx.ownerAgentId.trim() ? ctx.ownerAgentId.trim() : undefined);
      const carriedAttachments = ctx.carryAttachments === false ? [] : (turnAttachments ? [...turnAttachments] : []);
      const shouldCloseCurrent = ctx.closeCurrent === true && !isMatterClosed && !superseded && Boolean(interaction.onCloseMatter);
      const rawWaitCurrent = ctx.waitCurrent;
      const shouldWaitCurrent = Boolean(rawWaitCurrent) && !isMatterClosed && !isMatterWaiting && !superseded && Boolean(interaction.onWaitMatter);

      const triggerModal = (updateFailed = false) => {
        if (interaction.onOpenNewTask) {
          interaction.onOpenNewTask({
            ...(text ? { text } : {}),
            ...(rawTitle ? { title: rawTitle } : {}),
            ...(projectId ? { projectId } : {}),
            ...(agentId ? { agentId } : {}),
            ...(carriedAttachments.length > 0 ? { attachments: carriedAttachments } : {}),
            ...(interaction.matterId ? { sourceMatterId: interaction.matterId } : {}),
          });
        } else {
          const params = new URLSearchParams();
          if (text) params.set("text", text);
          if (projectId) params.set("projectId", projectId);
          if (agentId) params.set("agentId", agentId);
          const qs = params.toString();
          onOpenLink(qs ? `keyline://task/new?${qs}` : "keyline://task/new");
        }
        if (updateFailed) {
          flashFeedback(tr("已打开「新建任务」，原任务状态更新失败", "New Task opened, but the original task status could not be updated"), "warn");
          return;
        }
        flashFeedback(
          carriedAttachments.length > 0
            ? tr(
                "已带入 {count} 个附件并打开「新建任务」",
                carriedAttachments.length === 1
                  ? "Opened \"New Task\" with {count} attachment"
                  : "Opened \"New Task\" with {count} attachments",
                { count: carriedAttachments.length },
              )
            : tr("已打开「新建任务」并预填内容", "Opened \"New Task\" with prefilled content"),
          "ok",
        );
      };

      if (shouldCloseCurrent && interaction.onCloseMatter) {
        setSending(true);
        void Promise.resolve(interaction.onCloseMatter())
          .then(() => {
            setClosedLocally(true);
            triggerModal();
          })
          .catch(() => {
            triggerModal(true);
          })
          .finally(() => setSending(false));
        return;
      }

      if (shouldWaitCurrent && interaction.onWaitMatter) {
        const waitReason = typeof rawWaitCurrent === "string" && rawWaitCurrent.trim() ? rawWaitCurrent.trim() : undefined;
        setSending(true);
        void Promise.resolve(interaction.onWaitMatter(waitReason ? { reason: waitReason } : undefined))
          .then(() => {
            setShelvedLocally(true);
            triggerModal();
          })
          .catch(() => {
            triggerModal(true);
          })
          .finally(() => setSending(false));
        return;
      }

      triggerModal();
      return;
    }

    if (name === "open_link" || name === "open_url" || name === "open") {
      const href = isSafeA2UIHref(ctx.href ?? ctx.url);
      if (href) {
        onOpenLink(href);
      } else {
        flashFeedback(tr("链接地址无效或不被支持", "Invalid or unsupported link URL"), "warn");
      }
      return;
    }

    if (name === "copy" || name === "copy_text") {
      const raw = ctx.text ?? ctx.value ?? ctx.code ?? "";
      const text = typeof raw === "string" ? raw : JSON.stringify(raw);
      if (text) {
        if (!navigator.clipboard?.writeText) {
          flashFeedback(tr("复制失败", "Copy failed"), "warn");
          return;
        }
        void navigator.clipboard.writeText(text).then(
          () => flashFeedback(tr("已复制到剪贴板", "Copied to clipboard"), "ok"),
          () => flashFeedback(tr("复制失败", "Copy failed"), "warn"),
        );
      }
      return;
    }

    if (name === "open_overview" || name === "open_ledger") {
      interaction.onOpenLedger?.();
      return;
    }

    if (name === "toast") {
      const text = typeof ctx.text === "string" ? ctx.text.trim() : "";
      if (text) flashFeedback(tr("卡片 · {text}", "Card · {text}", { text }), "info");
      return;
    }

    // Mutating actions are blocked when superseded or after Matter closure
    if (superseded || isMatterClosed || sending || interaction.busy) {
      return;
    }

    if (isCloseMatterA2UIAction(name)) {
      if (!interaction.onCloseMatter) return;
      setSending(true);
      void Promise.resolve(interaction.onCloseMatter())
        .then(() => {
          setClosedLocally(true);
          flashFeedback(tr("任务已标记完成", "Task marked as completed"), "ok");
        })
        .catch(() => {
          flashFeedback(tr("操作失败，请稍后重试", "Action failed, please try again later"), "warn");
        })
        .finally(() => {
          setSending(false);
        });
      return;
    }

    if (isWaitMatterA2UIAction(name)) {
      if (isMatterWaiting || !interaction.onWaitMatter) return;
      const rawReason = typeof ctx.reason === "string"
        ? ctx.reason.trim()
        : (typeof ctx.note === "string" ? ctx.note.trim() : "");
      setSending(true);
      void Promise.resolve(interaction.onWaitMatter(rawReason ? { reason: rawReason } : undefined))
        .then(() => {
          setShelvedLocally(true);
          flashFeedback(tr("任务已移入「已搁置」", "Task moved to Shelved"), "ok");
        })
        .catch(() => {
          flashFeedback(tr("操作失败，请稍后重试", "Action failed, please try again later"), "warn");
        })
        .finally(() => {
          setSending(false);
        });
      return;
    }

    if (name === "prefill_prompt" || name === "prefill") {
      const prompt = resolvePromptPayload(action);
      if (!prompt) return;
      if (interaction.onPrefillPrompt) {
        const outcome = interaction.onPrefillPrompt(prompt);
        if (outcome === "appended") {
          flashFeedback(tr("已保留原草稿，并在末尾追加模板", "Kept your draft and appended the template at the end"), "info");
        }
      } else {
        void navigator.clipboard.writeText(prompt).then(
          () => flashFeedback(tr("已复制指令", "Prompt copied"), "ok"),
          () => {},
        );
      }
      return;
    }

    if (name === "send_prompt" || name === "followup" || name === "submit" || name === "reply" || name === "send") {
      const prompt = resolvePromptPayload(action);
      if (!prompt) return;
      if (interaction.onSendPrompt) {
        setSending(true);
        void Promise.resolve(interaction.onSendPrompt(prompt))
          .then(() => {
            flashFeedback(tr("已发送继续指令", "Follow-up sent"), "ok");
          })
          .catch(() => {
            flashFeedback(tr("发送失败，请稍后重试", "Failed to send, please try again later"), "warn");
          })
          .finally(() => {
            setSending(false);
          });
      } else if (interaction.onPrefillPrompt) {
        const outcome = interaction.onPrefillPrompt(prompt);
        if (outcome === "appended") {
          flashFeedback(tr("已保留原草稿，并在末尾追加模板", "Kept your draft and appended the template at the end"), "info");
        }
      }
      return;
    }

    // Fallback: if context carries a safe href or prompt even with a custom action name
    const fallbackHref = isSafeA2UIHref(ctx.href ?? ctx.url);
    if (fallbackHref) {
      onOpenLink(fallbackHref);
      return;
    }
    const fallbackPrompt = resolvePromptPayload(action);
    if (fallbackPrompt && interaction.onSendPrompt) {
      setSending(true);
      void Promise.resolve(interaction.onSendPrompt(fallbackPrompt))
        .then(() => flashFeedback(tr("已发送", "Sent"), "ok"))
        .finally(() => setSending(false));
    }
  }, [flashFeedback, interaction, isMatterClosed, isMatterWaiting, onOpenLink, sending, superseded, tr, turnAttachments]);

  return (
    <A2UIErrorBoundary resetKey={surfaceResetKey} contextLabel="InlineA2UICard" fallback={fallback}>
      <div
        className="a2ui-root a2ui-inline-host"
        data-superseded={superseded ? "true" : undefined}
        data-streaming={streaming ? "true" : undefined}
      >
        <KeylineA2UIRenderer
          surface={liveSurface}
          onDataChange={setDataModel}
          onUserAction={handleUserAction}
          onOpenLink={onOpenLink}
          resolveActionState={resolveActionState}
          renderToolEmbed={renderToolEmbed}
          busy={streaming}
          inline
          readOnly={readOnlySnapshot}
        />
        {streaming && (
          <div className="a2ui-stream-badge" role="status">
            <span className="a2ui-stream-dot" aria-hidden="true" />
            <span>{tr("正在生成…", "Streaming…")}</span>
          </div>
        )}
      </div>
    </A2UIErrorBoundary>
  );
});
