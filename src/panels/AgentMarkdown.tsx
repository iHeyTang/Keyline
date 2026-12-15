import { invoke, isTauri } from "@tauri-apps/api/core";
import { createContext, memo, useCallback, useContext, useId, useMemo, useState, type ComponentProps, type ReactNode } from "react";
import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import remend from "remend";
import { AgentVisual, type AgentVisualSpec } from "./AgentVisual";
import { AgentSnippetBlock } from "./AgentSnippetCard";
import { isSnippetFenceLanguage, parseAgentSnippetBlock } from "./agent-snippets";
import { A2UIErrorBoundary } from "../a2ui/A2UIErrorBoundary";
import { InlineA2UICard } from "../a2ui/InlineA2UICard";
import { isA2UIFenceLanguage, parseInlineA2UIBlock } from "../../packages/agent/a2ui.ts";
import { agentInternalLink, agentExternalUrl } from "./agent-links";
import { AgentReferenceLink } from "./AgentReferenceLink";
import { visualKind } from "./agent-visual-source";
import { splitMarkdownDisclosures } from "./markdown-disclosure";
import { splitStreamingMarkdownBlocks } from "./streaming-markdown-blocks";
import { stripAgentDirectives } from "../../packages/agent/text-sanitize.ts";
import { openPinnedToolWindow } from "../shared/tool-launcher";
import { looksLikeJsonText, parseDiffFenceToSides } from "../shared/tool-triggers";

interface AgentMarkdownProps {
  text: string;
  incomplete: boolean;
  superseded?: boolean;
  onOpenLink: (href: string) => void;
  onOpenVisual?: (visual: AgentVisualSpec) => void;
}

const NOOP_OPEN_LINK = () => {};
const REMARK_PLUGINS: NonNullable<ComponentProps<typeof Markdown>["remarkPlugins"]> = [
  [remarkGfm, { singleTilde: false }],
];

const VisualContext = createContext<{
  lines?: string[];
  markdownText?: string;
  superseded?: boolean;
  footnotePrefix: string;
  footnoteLabelId: string;
  onOpenLink?: (href: string) => void;
  onOpenVisual?: AgentMarkdownProps["onOpenVisual"];
}>({
  footnotePrefix: "",
  footnoteLabelId: "",
});

function isUnclosedFence(lines: string[] | undefined, startLine?: number, endLine?: number): boolean {
  if (!lines || !startLine || !endLine) return false;
  const opening = lines[startLine - 1]?.match(/(`{3,}|~{3,})/)?.[1];
  const closing = lines[endLine - 1]?.match(/^[\s>]*(`{3,}|~{3,})\s*$/)?.[1];
  return !opening || !closing || closing[0] !== opening[0] || closing.length < opening.length;
}

function MarkdownCodeBlock({
  source,
  languages,
  streaming,
  children,
  preProps,
}: {
  source: string;
  languages: string[];
  streaming: boolean;
  children: ReactNode;
  preProps: Record<string, unknown>;
}) {
  const [copied, setCopied] = useState(false);

  const normalizedLangs = languages.map((l) => l.toLowerCase());
  const isDiffFence = normalizedLangs.some((l) => l === "diff" || l === "patch");
  const isJsonFence = !isDiffFence && (
    normalizedLangs.some((l) => l === "json" || l === "jsonc" || l === "json5")
    || (normalizedLangs.length === 0 && looksLikeJsonText(source))
  );

  const handleCopy = () => {
    const run = isTauri()
      ? invoke("copy_text", { text: source }).catch(() => navigator.clipboard.writeText(source))
      : navigator.clipboard.writeText(source);
    void Promise.resolve(run).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1400);
    }).catch(() => {});
  };

  const handleOpenTool = () => {
    if (isJsonFence) {
      void openPinnedToolWindow({
        toolId: "keyline.json-viewer",
        initialInput: { text: source },
      }).catch(() => {});
    } else if (isDiffFence) {
      const sides = parseDiffFenceToSides(source);
      void openPinnedToolWindow({
        toolId: "keyline.diff",
        initialInput: sides,
      }).catch(() => {});
    }
  };

  return (
    <div className="agent-code-block" data-has-tool={(isJsonFence || isDiffFence) || undefined}>
      {!streaming && source.trim().length > 0 && (
        <div className="agent-code-actions" role="toolbar" aria-label="代码块操作">
          {isJsonFence && (
            <button
              type="button"
              className="agent-code-action-btn is-tool"
              title="在 0-Token JSON 工具中格式化、校验与树形查看"
              onClick={handleOpenTool}
            >
              JSON 工具 ↗
            </button>
          )}
          {isDiffFence && (
            <button
              type="button"
              className="agent-code-action-btn is-tool"
              title="在 0-Token 文本对比中并排查看差异"
              onClick={handleOpenTool}
            >
              并排对比 ↗
            </button>
          )}
          <button
            type="button"
            className="agent-code-action-btn"
            onClick={handleCopy}
          >
            {copied ? "已复制" : "复制"}
          </button>
        </div>
      )}
      <pre {...preProps}>{children}</pre>
    </div>
  );
}

const MarkdownPre: Components["pre"] = ({ node, children, ...props }) => {
  const { lines, superseded, onOpenLink, onOpenVisual } = useContext(VisualContext);
  const code = node?.children.length === 1 ? node.children[0] : undefined;
  if (code?.type !== "element" || code.tagName !== "code") return <pre {...props}>{children}</pre>;
  const classes = code.properties.className;
  const languages = Array.isArray(classes)
    ? classes.map((name) => String(name).replace(/^language-/, ""))
    : [];
  const source = code.children.map((part) => (part.type === "text" ? part.value : "")).join("").trimEnd();
  const unclosed = isUnclosedFence(lines, node?.position?.start.line, node?.position?.end.line);

  // 0. Native Inline A2UI Surfaces (```a2ui / ```keyline-a2ui)
  if (languages.some(isA2UIFenceLanguage)) {
    if (unclosed) {
      return <p className="agent-visual-pending" role="status">正在渲染交互回执…</p>;
    }
    const surface = parseInlineA2UIBlock(source, `inline-${node?.position?.start.line ?? 0}`);
    if (surface && onOpenLink) {
      return (
        <InlineA2UICard
          surface={surface}
          onOpenLink={onOpenLink}
          superseded={superseded}
          fallback={<pre {...props}>{children}</pre>}
        />
      );
    }
    return <pre {...props}>{children}</pre>;
  }

  // 1. Keyline Custom Interactive Snippet Cards (```keyline-card / ```keyline-snippet / ```keyline)
  if (languages.some(isSnippetFenceLanguage)) {
    if (unclosed) {
      return <p className="agent-visual-pending" role="status">正在渲染交互卡片…</p>;
    }
    const cards = parseAgentSnippetBlock(source);
    if (cards && onOpenLink) {
      return (
        <A2UIErrorBoundary
          resetKey={source}
          contextLabel="AgentSnippetBlock"
          fallback={<pre {...props}>{children}</pre>}
        >
          <AgentSnippetBlock cards={cards} onOpenLink={onOpenLink} />
        </A2UIErrorBoundary>
      );
    }
    return <pre {...props}>{children}</pre>;
  }

  // 2. Mermaid / Vega-Lite visual blocks
  const kind = languages.map((lang) => visualKind(lang)).find(Boolean);
  if (kind) {
    if (unclosed) {
      return <p className="agent-visual-pending" role="status">正在生成图表…</p>;
    }
    return (
      <A2UIErrorBoundary
        resetKey={source}
        contextLabel={`AgentVisual:${kind}`}
        fallback={<pre {...props}>{children}</pre>}
      >
        <AgentVisual visual={{ kind, source }} onOpenVisual={onOpenVisual} />
      </A2UIErrorBoundary>
    );
  }

  // 3. Regular code fence with unobtrusive Copy + in-place JSON / Diff 0-Token tool buttons
  return (
    <MarkdownCodeBlock
      source={source}
      languages={languages}
      streaming={unclosed}
      preProps={props as Record<string, unknown>}
    >
      {children}
    </MarkdownCodeBlock>
  );
};

const MarkdownAnchor: Components["a"] = ({
  node,
  href,
  children,
  "aria-describedby": description,
  ...attributes
}) => {
  const { markdownText, footnotePrefix, footnoteLabelId, onOpenLink } = useContext(VisualContext);
  if (!href) return <span>{children}</span>;
  if (footnotePrefix && href.startsWith(`#${footnotePrefix}`)) {
    return (
      <a
        {...attributes}
        href={href}
        aria-describedby={description === "footnote-label" ? footnoteLabelId : description}
      >
        {children}
      </a>
    );
  }
  const isPartnerHref = href.startsWith("keyline://agent/") || href.startsWith("keyline://partner/");
  return (
    <AgentReferenceLink
      href={href}
      onOpenLink={onOpenLink ?? NOOP_OPEN_LINK}
      sourceMarkdown={isPartnerHref ? markdownText : undefined}
      sourceStartOffset={isPartnerHref ? node?.position?.start?.offset : undefined}
      sourceEndOffset={isPartnerHref ? node?.position?.end?.offset : undefined}
    >
      {children}
    </AgentReferenceLink>
  );
};

const MarkdownHeading2: Components["h2"] = ({ node: _, id, ...attributes }) => {
  const { footnoteLabelId } = useContext(VisualContext);
  return <h2 {...attributes} id={id === "footnote-label" ? footnoteLabelId : id} />;
};

const MarkdownImage: Components["img"] = ({ alt }) => (
  alt ? <span className="agent-markdown-image">{alt}</span> : null
);

const MarkdownTable: Components["table"] = ({ children }) => (
  <div className="agent-markdown-table" role="region" aria-label="表格" tabIndex={0}>
    <table>{children}</table>
  </div>
);

// Keep component identities module-stable so React never unmounts/remounts <a> DOM nodes
// mid-click if parent callbacks or streaming text update.
const MARKDOWN_COMPONENTS: Components = {
  pre: MarkdownPre,
  a: MarkdownAnchor,
  h2: MarkdownHeading2,
  img: MarkdownImage,
  table: MarkdownTable,
};

const MarkdownBlock = memo(function MarkdownBlock({
  text,
  incomplete,
  superseded,
  footnotePrefix,
  footnoteLabelId,
  remarkRehypeOptions,
  urlTransform,
  onOpenLink,
  onOpenVisual,
}: {
  text: string;
  incomplete: boolean;
  superseded?: boolean;
  footnotePrefix: string;
  footnoteLabelId: string;
  remarkRehypeOptions: {
    clobberPrefix: string;
    footnoteLabel: string;
    footnoteLabelProperties: Record<string, never>;
    footnoteBackLabel: string;
  };
  urlTransform: (url: string, key: string) => string | undefined;
  onOpenLink: (href: string) => void;
  onOpenVisual?: AgentMarkdownProps["onOpenVisual"];
}) {
  const visuals = useMemo(
    () => ({
      lines: incomplete ? text.split("\n") : undefined,
      markdownText: text,
      superseded,
      footnotePrefix,
      footnoteLabelId,
      onOpenLink,
      onOpenVisual,
    }),
    [incomplete, text, superseded, footnotePrefix, footnoteLabelId, onOpenLink, onOpenVisual],
  );

  return (
    <VisualContext.Provider value={visuals}>
      <Markdown
        skipHtml
        remarkPlugins={REMARK_PLUGINS}
        remarkRehypeOptions={remarkRehypeOptions}
        urlTransform={urlTransform}
        components={MARKDOWN_COMPONENTS}
      >
        {incomplete ? remend(text, { katex: false, linkMode: "text-only", singleTilde: false }) : text}
      </Markdown>
    </VisualContext.Provider>
  );
});

const MarkdownDisclosure = memo(function MarkdownDisclosure({
  summary,
  body,
  defaultOpen,
  unclosed,
  incomplete,
  superseded,
  footnotePrefix,
  footnoteLabelId,
  remarkRehypeOptions,
  urlTransform,
  onOpenLink,
  onOpenVisual,
}: {
  summary: string;
  body: string;
  defaultOpen: boolean;
  unclosed: boolean;
  incomplete: boolean;
  superseded?: boolean;
  footnotePrefix: string;
  footnoteLabelId: string;
  remarkRehypeOptions: {
    clobberPrefix: string;
    footnoteLabel: string;
    footnoteLabelProperties: Record<string, never>;
    footnoteBackLabel: string;
  };
  urlTransform: (url: string, key: string) => string | undefined;
  onOpenLink: (href: string) => void;
  onOpenVisual?: AgentMarkdownProps["onOpenVisual"];
}) {
  const [open, setOpen] = useState(defaultOpen);
  const isExpanded = open || (unclosed && incomplete);

  return (
    <div className="agent-disclosure" data-open={isExpanded ? "true" : undefined}>
      <button
        type="button"
        className="agent-disclosure-trigger"
        aria-expanded={isExpanded}
        onClick={() => setOpen((prev) => !prev)}
      >
        <svg
          className="agent-disclosure-chevron"
          width="12"
          height="12"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M6 3.5 10.5 8 6 12.5" />
        </svg>
        <span className="agent-disclosure-title">{summary}</span>
      </button>
      {isExpanded && body && (
        <div className="agent-disclosure-body">
          <MarkdownBlock
            text={body}
            incomplete={incomplete && unclosed}
            superseded={superseded}
            footnotePrefix={footnotePrefix}
            footnoteLabelId={footnoteLabelId}
            remarkRehypeOptions={remarkRehypeOptions}
            urlTransform={urlTransform}
            onOpenLink={onOpenLink}
            onOpenVisual={onOpenVisual}
          />
        </div>
      )}
    </div>
  );
});

export const AgentMarkdown = memo(function AgentMarkdown({ text, incomplete, superseded, onOpenLink, onOpenVisual }: AgentMarkdownProps) {
  const displayText = useMemo(() => stripAgentDirectives(text), [text]);
  const footnotePrefix = `agent-footnote-${useId()}-`;
  const footnoteLabelId = `${footnotePrefix}label`;
  const remarkRehypeOptions = useMemo(() => ({
    clobberPrefix: footnotePrefix,
    footnoteLabel: "脚注",
    footnoteLabelProperties: {},
    footnoteBackLabel: "返回引用处",
  }), [footnotePrefix]);
  const urlTransform = useCallback((url: string, key: string) => {
    if (key !== "href") return;
    if (url.startsWith(`#${footnotePrefix}`) || agentInternalLink(url)) return url;
    return agentExternalUrl(url)?.href;
  }, [footnotePrefix]);

  const disclosureSegments = useMemo(
    () => splitMarkdownDisclosures(displayText),
    [displayText],
  );

  const streamingBlocks = useMemo(
    () => (!disclosureSegments && incomplete ? splitStreamingMarkdownBlocks(displayText) : null),
    [disclosureSegments, incomplete, displayText],
  );

  return (
    <div className="agent-answer agent-markdown">
      {disclosureSegments ? (
        disclosureSegments.map((seg, index) => {
          const isLast = index === disclosureSegments.length - 1;
          if (seg.kind === "disclosure") {
            return (
              <MarkdownDisclosure
                key={`disc-${index}-${seg.summary}`}
                summary={seg.summary}
                body={seg.body}
                defaultOpen={seg.defaultOpen}
                unclosed={seg.unclosed}
                incomplete={incomplete && isLast}
                superseded={superseded}
                footnotePrefix={footnotePrefix}
                footnoteLabelId={footnoteLabelId}
                remarkRehypeOptions={remarkRehypeOptions}
                urlTransform={urlTransform}
                onOpenLink={onOpenLink}
                onOpenVisual={onOpenVisual}
              />
            );
          }
          return (
            <MarkdownBlock
              key={`md-${index}`}
              text={seg.text}
              incomplete={incomplete && isLast}
              superseded={superseded}
              footnotePrefix={footnotePrefix}
              footnoteLabelId={footnoteLabelId}
              remarkRehypeOptions={remarkRehypeOptions}
              urlTransform={urlTransform}
              onOpenLink={onOpenLink}
              onOpenVisual={onOpenVisual}
            />
          );
        })
      ) : streamingBlocks ? (
        streamingBlocks.map((block, index) => (
          <MarkdownBlock
            key={index}
            text={block}
            incomplete={index === streamingBlocks.length - 1}
            superseded={superseded}
            footnotePrefix={footnotePrefix}
            footnoteLabelId={footnoteLabelId}
            remarkRehypeOptions={remarkRehypeOptions}
            urlTransform={urlTransform}
            onOpenLink={onOpenLink}
            onOpenVisual={onOpenVisual}
          />
        ))
      ) : (
        <MarkdownBlock
          text={displayText}
          incomplete={incomplete}
          superseded={superseded}
          footnotePrefix={footnotePrefix}
          footnoteLabelId={footnoteLabelId}
          remarkRehypeOptions={remarkRehypeOptions}
          urlTransform={urlTransform}
          onOpenLink={onOpenLink}
          onOpenVisual={onOpenVisual}
        />
      )}
    </div>
  );
});
