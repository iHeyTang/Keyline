import { isValidElement, memo, useMemo, type MouseEvent, type ReactNode } from "react";
import { Button, Tooltip } from "../../packages/ui/index.js";
import "../../packages/ui/button.css";
import "../../packages/ui/tooltip.css";
import { AgentFileGlyph, AgentTopicGlyph } from "./AgentGlyph";
import { agentInternalLink, type AgentInternalLink } from "./agent-links";
import { resolveAgentRef } from "./agent-snippets";
import {
  partnerMonogram,
  useKeylineMarkdownWorkspace,
  useMatterReplyInteraction,
} from "./AgentSnippetCard";
import {
  buildCanonicalPartnerHref,
  extractPartnerTaskFromMarkdownContext,
} from "./matter-partner-summon";
import { PartnerAvatar } from "./PartnerAvatar";
import { useI18n } from "../shared/i18n";
import "./agent-snippet.css";

function extractLinkLabelText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(extractLinkLabelText).join("");
  if (isValidElement<{ children?: ReactNode }>(node)) {
    return extractLinkLabelText(node.props?.children);
  }
  return "";
}

type ReferenceKind = AgentInternalLink["kind"];
const HINT_TEXTS: Record<ReferenceKind, { zh: string; en: string }> = {
  browser: { zh: "打开网页", en: "Open web page" },
  message: { zh: "跳到原消息", en: "Jump to original message" },
  artifact: { zh: "在侧边栏预览产物", en: "Preview artifact in sidebar" },
  record: { zh: "查看原记录", en: "View original record" },
  task: { zh: "查看任务或话题", en: "View task or topic" },
  task_new: { zh: "打开新建任务弹窗", en: "Open new task dialog" },
  doc: { zh: "查看任务文档", en: "View task document" },
  wiki: { zh: "在项目资料库中打开", en: "Open in project wiki" },
  agent: { zh: "跳转到伙伴对话", en: "Open chat with Partner" },
  inbox: { zh: "打开任务 · 待我处理", en: "Open Tasks · Needs Action" },
  tool: { zh: "在工具工作台打开", en: "Open in Tools workspace" },
  tool_new: { zh: "做成常驻小工具", en: "Save as Micro-Tool" },
  playbook_new: { zh: "存为常用流程", en: "Save as Quick Action" },
  schedule_new: { zh: "创建定时任务", en: "Create scheduled task" },
};

function ReferenceGlyph({ kind }: { kind: ReferenceKind }) {
  if (kind === "browser") return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" aria-hidden="true">
      <rect x="1.5" y="2.5" width="13" height="11" rx="2" /><path d="M2 6h12M9 6v7"/>
    </svg>
  );
  if (kind === "artifact" || kind === "doc" || kind === "wiki") return <AgentFileGlyph size={16} />;
  if (kind === "task") return <AgentTopicGlyph create={false} />;
  if (kind === "task_new") return <AgentTopicGlyph create />;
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
  onOpenLink,
  sourceMarkdown,
  sourceStartOffset,
  sourceEndOffset,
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
  onOpenLink(href: string): void;
  sourceMarkdown?: string;
  sourceStartOffset?: number;
  sourceEndOffset?: number;
  className?: string;
  children: ReactNode;
}) {
  const { tr } = useI18n();
  const { agents } = useKeylineMarkdownWorkspace();
  const matterReply = useMatterReplyInteraction();
  const labelFromChildren = extractLinkLabelText(children).trim();
  const resolved = resolveAgentRef(agents, {
    agentId: parsed.id,
    ...(labelFromChildren ? { name: labelFromChildren } : {}),
  });
  const displayLabel = resolved?.name || labelFromChildren || parsed.id;
  const canSummonInMatter = Boolean(
    matterReply.matterId
    && matterReply.onSummonPartner
    && parsed.view === "chat"
    && resolved
    && !resolved.archived,
  );
  const inferredPrefill = useMemo(() => {
    if (!canSummonInMatter || parsed.prefill || !sourceMarkdown) return undefined;
    return extractPartnerTaskFromMarkdownContext(sourceMarkdown, {
      href: linkProps.href,
      startOffset: sourceStartOffset,
      endOffset: sourceEndOffset,
      labelText: labelFromChildren || undefined,
    });
  }, [canSummonInMatter, parsed.prefill, sourceMarkdown, linkProps.href, sourceStartOffset, sourceEndOffset, labelFromChildren]);
  const effectivePrefill = parsed.prefill ?? inferredPrefill;
  const canonicalHref = resolved
    ? buildCanonicalPartnerHref(resolved.id, parsed.view, parsed.prefill)
    : linkProps.href;
  const tip = parsed.view === "config"
    ? tr("打开「{name}」伙伴配置", 'Open "{name}" Partner settings', { name: displayLabel })
    : canSummonInMatter
      ? (effectivePrefill
          ? tr("在当前任务中叫「{name}」介入并带入任务内容", 'Bring "{name}" into this task with task details', { name: displayLabel })
          : tr("在当前任务中叫「{name}」介入处理", 'Bring "{name}" into this task', { name: displayLabel }))
      : parsed.prefill
        ? tr("跳转到「{name}」对话并预填消息", 'Open chat with "{name}" with prefilled message', { name: displayLabel })
        : tr("跳转到「{name}」对话", 'Open chat with "{name}"', { name: displayLabel });
  const handleClick = (event: MouseEvent<HTMLAnchorElement>) => {
    event.preventDefault();
    if (canSummonInMatter && resolved && matterReply.onSummonPartner) {
      matterReply.onSummonPartner(resolved, effectivePrefill, {
        inferred: !parsed.prefill && Boolean(inferredPrefill),
      });
      return;
    }
    onOpenLink(canonicalHref);
  };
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
          href={canonicalHref}
          onClick={handleClick}
          data-partner-action={canSummonInMatter ? "summon" : parsed.view}
          className={["agent-partner-pill", className].filter(Boolean).join(" ")}
        >
          {resolved ? (
            <PartnerAvatar
              agent={resolved}
              size="xs"
              className="agent-partner-pill-avatar"
              fallbackLabel={partnerMonogram(displayLabel)}
            />
          ) : (
            <span className="agent-partner-pill-avatar is-fallback" aria-hidden="true">
              {partnerMonogram(displayLabel)}
            </span>
          )}
          <span className="agent-reference-label">{children}</span>
          {!canSummonInMatter && (
            <span className="agent-partner-pill-arrow" aria-hidden="true">↗</span>
          )}
        </a>
      )}
    />
  );
});

export const AgentReferenceLink = memo(function AgentReferenceLink({
  href,
  onOpenLink,
  sourceMarkdown,
  sourceStartOffset,
  sourceEndOffset,
  children,
  className,
}: {
  href: string;
  onOpenLink(href: string): void;
  sourceMarkdown?: string;
  sourceStartOffset?: number;
  sourceEndOffset?: number;
  children: ReactNode;
  className?: string;
}) {
  const { tr } = useI18n();
  const { readOnlySnapshot } = useKeylineMarkdownWorkspace();
  const parsed = agentInternalLink(href);
  const kind = parsed?.kind;
  const linkProps = {
    href, tabIndex: 0, className: ["agent-markdown-link", className].filter(Boolean).join(" "),
    "data-reference-kind": kind ?? "external",
    onClick(event: MouseEvent<HTMLAnchorElement>) { event.preventDefault(); onOpenLink(href); },
    onAuxClick(event: MouseEvent<HTMLAnchorElement>) { event.preventDefault(); },
  };
  if (!kind) {
    if (readOnlySnapshot) {
      return (
        <a
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          className={["agent-markdown-link", className].filter(Boolean).join(" ")}
          data-reference-kind="external"
          title={href}
        >
          {children}
        </a>
      );
    }
    return <a {...linkProps} title={href}>{children}</a>;
  }

  if (readOnlySnapshot) {
    const disabledTip = tr("只读快照中暂不支持打开桌面端内部链接", "Internal Keyline links are disabled in read-only snapshots");
    return (
      <Tooltip
        className="agent-reference-anchor"
        placement="up"
        delay="slow"
        content={disabledTip}
        renderAnchor={(hint) => (
          <span
            {...hint}
            className={["agent-markdown-link is-readonly-disabled", className].filter(Boolean).join(" ")}
            data-reference-kind={kind}
            aria-disabled="true"
          >
            <ReferenceGlyph kind={kind} />
            <span className="agent-reference-label">{children}</span>
          </span>
        )}
      />
    );
  }

  if (parsed?.kind === "agent") {
    return (
      <AgentPartnerReferenceLink
        parsed={parsed}
        linkProps={linkProps}
        onOpenLink={onOpenLink}
        sourceMarkdown={sourceMarkdown}
        sourceStartOffset={sourceStartOffset}
        sourceEndOffset={sourceEndOffset}
        className={className}
      >
        {children}
      </AgentPartnerReferenceLink>
    );
  }

  const hintEntry = HINT_TEXTS[kind];
  const tooltipText = parsed?.kind === "tool" && parsed.id
    ? tr("在侧边栏打开工具", "Open tool in sidebar")
    : tr(hintEntry.zh, hintEntry.en);

  return <Tooltip className="agent-reference-anchor" placement="up" delay="slow" content={tooltipText} renderAnchor={(hint) =>
    <Button {...linkProps} {...hint} as="a" variant={kind === "artifact" || kind === "wiki" ? "capsule" : "filled"}>
      <ReferenceGlyph kind={kind} /><span className="agent-reference-label">{children}</span>
    </Button>} />;
});
