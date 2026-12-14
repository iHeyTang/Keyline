import { memo, type MouseEvent, type ReactNode } from "react";
import { Button, Tooltip } from "../../packages/ui/index.js";
import "../../packages/ui/button.css";
import "../../packages/ui/tooltip.css";
import { AgentFileGlyph, AgentTopicGlyph } from "./AgentGlyph";
import { agentInternalLink, type AgentInternalLink } from "./agent-links";
import { resolveAgentRef } from "./agent-snippets";
import { partnerMonogram, useKeylineMarkdownWorkspace } from "./AgentSnippetCard";
import "./agent-snippet.css";

type ReferenceKind = AgentInternalLink["kind"];
const hints: Record<ReferenceKind, string> = {
  message: "跳到原消息",
  artifact: "在工作台预览产物",
  record: "查看原记录",
  task: "查看任务或话题",
  agent: "跳转到伙伴对话",
  inbox: "打开任务 · 待我处理",
  tool: "在工具工作台打开",
  tool_new: "做成常驻小工具",
  playbook_new: "存为常用流程",
  schedule_new: "创建定时任务",
};

function ReferenceGlyph({ kind }: { kind: ReferenceKind }) {
  if (kind === "artifact") return <AgentFileGlyph size={16} />;
  if (kind === "task") return <AgentTopicGlyph create={false} />;
  if (kind === "inbox") {
    return (
      <svg aria-hidden="true" width="15" height="15" viewBox="0 0 16 16" fill="none"
        stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round">
        <path d="M2.5 9.2 4.1 3.6a1 1 0 0 1 .96-.72h5.88a1 1 0 0 1 .96.72l1.6 5.6v3.1a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1V9.2Z" />
        <path d="M2.6 9.2h3.1l1 1.6h2.6l1-1.6h3.1" />
      </svg>
    );
  }
  return <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none"
    stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
    {kind === "message"
      ? <path d="M4.5 2.75h7A2.25 2.25 0 0 1 13.75 5v4.5a2.25 2.25 0 0 1-2.25 2.25H7L3.75 14v-2.4a2.25 2.25 0 0 1-1.5-2.1V5A2.25 2.25 0 0 1 4.5 2.75ZM5.25 7.25h5.5" />
      : <path d="M4.75 2.25h7.5v11.5H4.75a1.5 1.5 0 0 1-1.5-1.5v-8.5a1.5 1.5 0 0 1 1.5-1.5Zm-1.5 10a1.5 1.5 0 0 1 1.5-1.5h7.5M6 5.5h3.5" />}
  </svg>;
}

const AgentPartnerReferenceLink = memo(function AgentPartnerReferenceLink({
  parsed,
  linkProps,
  className,
  children,
}: {
  parsed: Extract<AgentInternalLink, { kind: "agent" }>;
  linkProps: {
    href: string;
    tabIndex: number;
    className: string;
    "data-reference-kind": string;
    onClick: (event: MouseEvent<HTMLAnchorElement>) => void;
    onAuxClick: (event: MouseEvent<HTMLAnchorElement>) => void;
  };
  className?: string;
  children: ReactNode;
}) {
  const { agents } = useKeylineMarkdownWorkspace();
  const resolved = resolveAgentRef(agents, parsed.id);
  const labelText = resolved?.name || parsed.id;
  const tip = parsed.view === "config"
    ? `打开「${labelText}」伙伴配置`
    : parsed.prefill
      ? `跳转到「${labelText}」对话并预填消息`
      : `跳转到「${labelText}」对话`;
  return (
    <Tooltip
      className="agent-reference-anchor"
      placement="up"
      delay="slow"
      content={tip}
      renderAnchor={(hint) => (
        <a
          {...linkProps}
          {...hint}
          className={["agent-partner-pill", className].filter(Boolean).join(" ")}
        >
          <span className="agent-partner-pill-avatar" aria-hidden="true">
            {partnerMonogram(labelText)}
          </span>
          <span className="agent-reference-label">{children}</span>
          <span className="agent-partner-pill-arrow" aria-hidden="true">↗</span>
        </a>
      )}
    />
  );
});

export const AgentReferenceLink = memo(function AgentReferenceLink({ href, onOpenLink, children, className }: {
  href: string; onOpenLink(href: string): void; children: ReactNode; className?: string;
}) {
  const parsed = agentInternalLink(href);
  const kind = parsed?.kind;
  const linkProps = {
    href, tabIndex: 0, className: ["agent-markdown-link", className].filter(Boolean).join(" "),
    "data-reference-kind": kind ?? "external",
    onClick(event: MouseEvent<HTMLAnchorElement>) { event.preventDefault(); onOpenLink(href); },
    onAuxClick(event: MouseEvent<HTMLAnchorElement>) { event.preventDefault(); },
  };
  if (!kind) return <a {...linkProps} title={href}>{children}</a>;

  if (parsed?.kind === "agent") {
    return (
      <AgentPartnerReferenceLink parsed={parsed} linkProps={linkProps} className={className}>
        {children}
      </AgentPartnerReferenceLink>
    );
  }

  const tooltipText = parsed?.kind === "tool" && parsed.id
    ? "在侧边栏打开工具"
    : hints[kind];

  return <Tooltip className="agent-reference-anchor" placement="up" delay="slow" content={tooltipText} renderAnchor={(hint) =>
    <Button {...linkProps} {...hint} as="a" variant={kind === "artifact" ? "capsule" : "filled"}>
      <ReferenceGlyph kind={kind} /><span className="agent-reference-label">{children}</span>
    </Button>} />;
});
