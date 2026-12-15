import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  getDataAtPath,
  isCloseMatterA2UIAction,
  isReadOnlyInlineA2UIAction,
  isSafeA2UIHref,
  resolveActionContext,
  type A2UIActionSpec,
  type A2UISurfaceState,
  type A2UIUserAction,
} from "../../packages/agent/a2ui.ts";
import { useMatterReplyInteraction } from "../panels/AgentSnippetCard";
import { A2UIErrorBoundary } from "./A2UIErrorBoundary";
import { KeylineA2UIRenderer, type A2UIResolvedActionState } from "./KeylineA2UIRenderer";

export interface InlineA2UICardProps {
  surface: A2UISurfaceState;
  onOpenLink: (href: string) => void;
  /** True when subsequent conversation turns exist after this message, locking mutating actions while keeping links & copy usable. */
  superseded?: boolean;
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
  onOpenLink,
  superseded = false,
  fallback,
}: InlineA2UICardProps) {
  const interaction = useMatterReplyInteraction();
  const [dataModel, setDataModel] = useState<Record<string, unknown>>(() => ({ ...surface.dataModel }));
  const [sending, setSending] = useState(false);
  const [closedLocally, setClosedLocally] = useState(false);
  const [feedback, setFeedback] = useState<{ tone: "ok" | "info" | "warn"; text: string } | null>(null);
  const feedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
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

  useEffect(() => () => {
    if (feedbackTimerRef.current) clearTimeout(feedbackTimerRef.current);
  }, []);

  const flashFeedback = useCallback((text: string, tone: "ok" | "info" | "warn" = "ok") => {
    if (feedbackTimerRef.current) clearTimeout(feedbackTimerRef.current);
    setFeedback({ tone, text });
    feedbackTimerRef.current = setTimeout(() => {
      feedbackTimerRef.current = null;
      setFeedback(null);
    }, 2400);
  }, []);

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

  const resolveActionState = useCallback((
    spec: A2UIActionSpec,
    dm: Record<string, unknown>,
  ): A2UIResolvedActionState | undefined => {
    const name = spec.name.trim().toLowerCase();

    // Read-only actions (open links, copy, open overview, toast) stay usable forever, even in historical turns
    if (isReadOnlyInlineA2UIAction(name)) {
      if (name === "open_link" || name === "open_url" || name === "open") {
        const ctx = resolveActionContext(spec.context, dm);
        const href = isSafeA2UIHref(ctx.href ?? ctx.url);
        return href ? { title: href } : { disabled: true, title: "链接地址无效" };
      }
      return undefined;
    }

    // Close-matter action (only valid inside an open, latest Matter turn)
    if (isCloseMatterA2UIAction(name)) {
      if (!interaction.matterId) {
        return { disabled: true, title: "仅可在任务会话中标记完成" };
      }
      if (isMatterClosed) {
        return { disabled: true, labelOverride: "已完成", title: "该任务已标记完成" };
      }
      if (superseded) {
        return { disabled: true, title: "已有新对话，历史轮次操作已锁定" };
      }
      if (sending || interaction.busy || !interaction.onCloseMatter) {
        return { disabled: true };
      }
      return undefined;
    }

    // Prompt-sending / prefill / other mutating actions lock once superseded by a newer turn or after closing
    if (superseded) {
      return { disabled: true, title: "已有新对话，历史轮次操作已锁定" };
    }
    if (isMatterClosed) {
      return { disabled: true, title: "该任务已标记完成" };
    }
    if (sending || interaction.busy) {
      return { disabled: true };
    }
    if (!interaction.onSendPrompt && !interaction.onPrefillPrompt) {
      return { disabled: true };
    }
    return undefined;
  }, [interaction, isMatterClosed, sending, superseded]);

  const handleUserAction = useCallback((action: A2UIUserAction) => {
    const name = action.actionName.trim().toLowerCase();
    const ctx = action.context ?? {};

    if (name === "open_link" || name === "open_url" || name === "open") {
      const href = isSafeA2UIHref(ctx.href ?? ctx.url);
      if (href) {
        onOpenLink(href);
      } else {
        flashFeedback("链接地址无效或不被支持", "warn");
      }
      return;
    }

    if (name === "copy" || name === "copy_text") {
      const raw = ctx.text ?? ctx.value ?? ctx.code ?? "";
      const text = typeof raw === "string" ? raw : JSON.stringify(raw);
      if (text) {
        void navigator.clipboard.writeText(text).then(
          () => flashFeedback("已复制到剪贴板", "ok"),
          () => flashFeedback("复制失败", "warn"),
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
      if (text) flashFeedback(text, "info");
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
          flashFeedback("任务已标记完成", "ok");
        })
        .catch(() => {
          flashFeedback("操作失败，请稍后重试", "warn");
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
        interaction.onPrefillPrompt(prompt);
        flashFeedback("已填入输入框", "info");
      } else {
        void navigator.clipboard.writeText(prompt).then(
          () => flashFeedback("已复制指令", "ok"),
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
            flashFeedback("已发送继续指令", "ok");
          })
          .catch(() => {
            flashFeedback("发送失败，请稍后重试", "warn");
          })
          .finally(() => {
            setSending(false);
          });
      } else if (interaction.onPrefillPrompt) {
        interaction.onPrefillPrompt(prompt);
        flashFeedback("已填入输入框", "info");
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
        .then(() => flashFeedback("已发送", "ok"))
        .finally(() => setSending(false));
    }
  }, [flashFeedback, interaction, isMatterClosed, onOpenLink, sending, superseded]);

  return (
    <A2UIErrorBoundary resetKey={surfaceResetKey} contextLabel="InlineA2UICard" fallback={fallback}>
      <div className="a2ui-root a2ui-inline-host" data-superseded={superseded ? "true" : undefined}>
        <KeylineA2UIRenderer
          surface={liveSurface}
          onDataChange={setDataModel}
          onUserAction={handleUserAction}
          onOpenLink={onOpenLink}
          resolveActionState={resolveActionState}
          inline
        />
        {feedback && (
          <div className="a2ui-inline-feedback" data-tone={feedback.tone} role="status">
            {feedback.text}
          </div>
        )}
      </div>
    </A2UIErrorBoundary>
  );
});
