import type { MouseEvent, ReactNode } from "react";
import { Button, Tooltip } from "../../packages/ui/index.js";
import "../../packages/ui/button.css";
import "../../packages/ui/tooltip.css";
import { AgentFileGlyph, AgentTopicGlyph } from "./AgentGlyph";
import { agentInternalLink } from "./agent-links";

type ReferenceKind = NonNullable<ReturnType<typeof agentInternalLink>>["kind"];
const hints: Record<ReferenceKind, string> = {
  message: "跳到原消息", artifact: "在工作台预览产物", record: "查看原记录", task: "查看任务或话题",
};

function ReferenceGlyph({ kind }: { kind: ReferenceKind }) {
  if (kind === "artifact") return <AgentFileGlyph size={16} />;
  if (kind === "task") return <AgentTopicGlyph create={false} />;
  return <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none"
    stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
    {kind === "message"
      ? <path d="M4.5 2.75h7A2.25 2.25 0 0 1 13.75 5v4.5a2.25 2.25 0 0 1-2.25 2.25H7L3.75 14v-2.4a2.25 2.25 0 0 1-1.5-2.1V5A2.25 2.25 0 0 1 4.5 2.75ZM5.25 7.25h5.5" />
      : <path d="M4.75 2.25h7.5v11.5H4.75a1.5 1.5 0 0 1-1.5-1.5v-8.5a1.5 1.5 0 0 1 1.5-1.5Zm-1.5 10a1.5 1.5 0 0 1 1.5-1.5h7.5M6 5.5h3.5" />}
  </svg>;
}

export function AgentReferenceLink({ href, onOpenLink, children, className }: {
  href: string; onOpenLink(href: string): void; children: ReactNode; className?: string;
}) {
  const kind = agentInternalLink(href)?.kind;
  const linkProps = {
    href, tabIndex: 0, className: ["agent-markdown-link", className].filter(Boolean).join(" "),
    "data-reference-kind": kind ?? "external",
    onClick(event: MouseEvent<HTMLAnchorElement>) { event.preventDefault(); onOpenLink(href); },
    onAuxClick(event: MouseEvent<HTMLAnchorElement>) { event.preventDefault(); },
  };
  if (!kind) return <a {...linkProps} title={href}>{children}</a>;
  return <Tooltip className="agent-reference-anchor" placement="up" content={hints[kind]} renderAnchor={(hint) =>
    <Button {...linkProps} {...hint} as="a" variant={kind === "artifact" ? "capsule" : "filled"}>
      <ReferenceGlyph kind={kind} /><span className="agent-reference-label">{children}</span>
    </Button>} />;
}
