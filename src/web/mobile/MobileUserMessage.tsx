import { Fragment, memo, useMemo, type ReactNode } from "react";
import { BUILTIN_SLASH_COMMANDS } from "../../../packages/agent/composer-commands.ts";
import type {
  AgentProfile,
  ExternalChannelLink,
  MessageExternalOrigin,
} from "../../../packages/agent/protocol.ts";
import {
  parseUserBubbleContent,
  tokenizeComposerSyntax,
  type UserBubbleDirective,
} from "../../shared/composer-syntax.ts";
import {
  resolveExternalMessageDisplay,
  type ExternalOriginBadge,
} from "../../shared/external-message-origin.ts";
import { useI18n } from "../../shared/i18n.ts";
import { stripLegacyAttachmentDisplayText } from "../../shared/matter-queue-dock.ts";

export interface ResolvedMobileUserMessage {
  originBadge?: ExternalOriginBadge;
  directives: UserBubbleDirective[];
  body: string;
  hasVisibleText: boolean;
}

export function resolveMobileUserMessage(params: {
  text: string;
  externalOrigin?: MessageExternalOrigin;
  channelLink?: ExternalChannelLink;
  hasAttachments?: boolean;
  emptyTextFlag?: boolean;
}): ResolvedMobileUserMessage {
  const { text, externalOrigin, channelLink, hasAttachments = false, emptyTextFlag = false } = params;
  const external = resolveExternalMessageDisplay({ text: text || "", externalOrigin }, channelLink);
  const stripped = stripLegacyAttachmentDisplayText(external.bodyText, hasAttachments, emptyTextFlag);
  const parsed = parseUserBubbleContent(stripped);
  const body = parsed.body.trim() ? parsed.body : "";
  return {
    ...(external.badge ? { originBadge: external.badge } : {}),
    directives: parsed.directives,
    body,
    hasVisibleText: Boolean(parsed.directives.length > 0 || body),
  };
}

export function MobileExternalOriginHeader({ badge }: { badge: ExternalOriginBadge }) {
  const { tr } = useI18n();
  return (
    <div className="m-origin-wrap">
      <div className="m-origin-row" title={badge.tooltip}>
        <span
          className="m-origin-pill"
          data-platform={badge.platformKey}
          data-scope={badge.scopeKind}
        >
          <span>{badge.scopeLabel}</span>
          {badge.chatName && (
            <>
              <span className="m-origin-sep" aria-hidden="true">·</span>
              <span className="m-origin-chat">{badge.chatName}</span>
            </>
          )}
        </span>
        {badge.senderLabel && (
          <span className="m-origin-sender">{badge.senderLabel}</span>
        )}
      </div>
      {badge.handoffSummary && (
        <div className="m-origin-handoff">
          {tr("交接摘要：{summary}", "Handoff summary: {summary}", { summary: badge.handoffSummary })}
        </div>
      )}
    </div>
  );
}

export const MobileUserMessageBody = memo(function MobileUserMessageBody({
  directives,
  body,
  agents,
  onOpenAgent,
}: {
  directives: readonly UserBubbleDirective[];
  body: string;
  agents?: readonly AgentProfile[];
  onOpenAgent?: (agentId: string) => void;
}) {
  const { tr } = useI18n();
  const segments = useMemo(
    () => (body
      ? tokenizeComposerSyntax(body, {
          agents,
          commands: BUILTIN_SLASH_COMMANDS,
        })
      : []),
    [body, agents],
  );

  if (directives.length === 0 && !body) return null;

  return (
    <div className="m-user-content">
      {directives.length > 0 && (
        <div className="m-user-directives" aria-label={tr("指令与引用", "Commands and references")}>
          {directives.map((dir, index) => (
            <span
              key={`${dir.kind}:${dir.token ?? dir.label}:${index}`}
              className="m-user-directive-chip"
              data-kind={dir.kind}
              title={dir.raw}
            >
              {dir.token && <span className="m-user-directive-token">{dir.token}</span>}
              {dir.kind === "skill" && <span className="m-user-directive-glyph" aria-hidden="true">✦</span>}
              {(dir.kind === "file" || dir.kind === "dir" || dir.kind === "doc" || dir.kind === "browser") && (
                <span className="m-user-directive-glyph" aria-hidden="true">@</span>
              )}
              <span className="m-user-directive-label">{dir.label}</span>
            </span>
          ))}
        </div>
      )}
      {body && (
        <div className="m-user-text">
          {segments.map((seg, idx) => {
            if (seg.kind === "text") {
              return <Fragment key={idx}>{seg.text}</Fragment>;
            }
            const canOpenPartner = seg.kind === "partner" && Boolean(onOpenAgent && seg.agentId);
            if (canOpenPartner && seg.agentId) {
              return (
                <button
                  key={idx}
                  type="button"
                  className="m-user-syntax-pill is-clickable"
                  data-kind={seg.kind}
                  onClick={() => onOpenAgent?.(seg.agentId!)}
                >
                  {seg.text}
                </button>
              );
            }
            return (
              <span
                key={idx}
                className="m-user-syntax-pill"
                data-kind={seg.kind}
              >
                {seg.text}
              </span>
            );
          })}
        </div>
      )}
    </div>
  );
});

export function MobileUserBubbleRow({
  text,
  externalOrigin,
  channelLink,
  hasAttachments = false,
  emptyTextFlag = false,
  meta,
  footer,
  agents,
  onOpenAgent,
  attachments,
}: {
  text: string;
  externalOrigin?: MessageExternalOrigin;
  channelLink?: ExternalChannelLink;
  hasAttachments?: boolean;
  emptyTextFlag?: boolean;
  meta?: ReactNode;
  footer?: ReactNode;
  agents?: readonly AgentProfile[];
  onOpenAgent?: (agentId: string) => void;
  attachments?: ReactNode;
}) {
  const resolved = useMemo(
    () => resolveMobileUserMessage({ text, externalOrigin, channelLink, hasAttachments, emptyTextFlag }),
    [text, externalOrigin, channelLink, hasAttachments, emptyTextFlag],
  );
  if (!resolved.hasVisibleText && !hasAttachments && !resolved.originBadge) return null;

  return (
    <div className="m-msg-row is-user" data-stream-role="user">
      {resolved.originBadge && <MobileExternalOriginHeader badge={resolved.originBadge} />}
      {!footer && meta && <div className="m-msg-meta">{meta}</div>}
      <div className="m-bubble-user">
        {resolved.hasVisibleText && (
          <MobileUserMessageBody
            directives={resolved.directives}
            body={resolved.body}
            agents={agents}
            onOpenAgent={onOpenAgent}
          />
        )}
        {attachments}
      </div>
      {footer && <div className="m-user-foot">{footer}</div>}
    </div>
  );
}
