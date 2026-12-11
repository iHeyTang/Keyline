import { Fragment, useMemo } from "react";
import type { MentionableAgent } from "../../packages/agent/agent-mention.ts";
import type {
  ComposerSkillItem,
  ComposerSlashCommand,
  PlaybookLike,
} from "../../packages/agent/composer-commands.ts";
import {
  parseUserBubbleContent,
  tokenizeComposerSyntax,
} from "../shared/composer-syntax";

export interface UserMessageTextProps {
  text: string;
  agents?: readonly MentionableAgent[];
  commands?: readonly Pick<ComposerSlashCommand, "id" | "name" | "label" | "title" | "aliases">[];
  playbooks?: readonly Pick<PlaybookLike, "id" | "title" | "slashSlug">[];
  skills?: readonly Pick<ComposerSkillItem, "id" | "name">[];
  onOpenAgent?: (agentId: string) => void;
}

export function UserMessageText({
  text,
  agents,
  commands,
  playbooks,
  skills,
  onOpenAgent,
}: UserMessageTextProps) {
  const { directives, body } = useMemo(() => parseUserBubbleContent(text), [text]);
  const segments = useMemo(
    () =>
      tokenizeComposerSyntax(body, {
        agents,
        commands,
        playbooks,
        skills,
      }),
    [body, agents, commands, playbooks, skills],
  );

  if (!text) return null;

  return (
    <>
      {directives.length > 0 && (
        <div className="pp-user-bubble-directives">
          {directives.map((dir, index) => (
            <span
              key={`${dir.kind}:${dir.token ?? dir.label}:${index}`}
              className="pp-user-directive-chip"
              data-kind={dir.kind}
              title={dir.raw}
            >
              {dir.token && (
                <span className="pp-user-directive-token">{dir.token}</span>
              )}
              {dir.kind === "skill" && (
                <span className="pp-user-directive-glyph" aria-hidden="true">✦</span>
              )}
              {(dir.kind === "file" || dir.kind === "dir" || dir.kind === "doc") && (
                <span className="pp-user-directive-glyph" aria-hidden="true">@</span>
              )}
              <span className="pp-user-directive-label">{dir.label}</span>
            </span>
          ))}
        </div>
      )}
      {body && (
        <p className="pp-user-bubble-text">
          {segments.map((seg) => {
            if (seg.kind === "text") {
              return <Fragment key={seg.start}>{seg.text}</Fragment>;
            }
            const canOpenPartner = seg.kind === "partner" && Boolean(onOpenAgent && seg.agentId);
            const title = seg.kind === "partner"
              ? (canOpenPartner ? `点击前往与「${seg.agentName ?? seg.text.slice(1)}」的对话` : `提及伙伴：${seg.agentName ?? seg.text.slice(1)}`)
              : seg.kind === "command"
                ? (seg.commandTitle ? `指令：${seg.commandTitle}` : `指令：${seg.text}`)
                : seg.kind === "skill"
                  ? `技能：${seg.skillName ?? seg.text.slice(1)}`
                  : `引用路径：${seg.filePath ?? seg.text.slice(1)}`;
            return (
              <span
                key={seg.start}
                className="pp-user-syntax-pill"
                data-kind={seg.kind}
                data-clickable={canOpenPartner || undefined}
                role={canOpenPartner ? "button" : undefined}
                tabIndex={canOpenPartner ? 0 : undefined}
                title={title}
                onClick={canOpenPartner ? () => {
                  const sel = window.getSelection();
                  if (sel && !sel.isCollapsed && sel.toString().length > 0) return;
                  if (seg.agentId) onOpenAgent?.(seg.agentId);
                } : undefined}
                onKeyDown={canOpenPartner ? (event) => {
                  if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    if (seg.agentId) onOpenAgent?.(seg.agentId);
                  }
                } : undefined}
              >
                {seg.text}
              </span>
            );
          })}
        </p>
      )}
    </>
  );
}
