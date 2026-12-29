import { invoke, isTauri } from "@tauri-apps/api/core";
import { createContext, memo, useCallback, useContext, useEffect, useId, useMemo, useState, type ComponentProps, type ReactNode } from "react";
import Markdown, { type Components } from "react-markdown";
import type { Element, Root } from "hast";
import remarkGfm from "remark-gfm";
import remend from "remend";
import { AgentVisual, type AgentVisualSpec } from "./AgentVisual";
import { AgentSnippetBlock } from "./AgentSnippetCard";
import { parseAgentSnippetBlock } from "./agent-snippets";
import { A2UIErrorBoundary } from "../a2ui/A2UIErrorBoundary";
import { InlineA2UICard } from "../a2ui/InlineA2UICard";
import { InlineA2UIToolWindow } from "../a2ui/InlineA2UIToolWindow";
import {
  parseInlineA2UIBlock,
  parseInlineA2UIToolEmbed,
  parseStreamingA2UIBlock,
} from "../../packages/agent/a2ui.ts";
import {
  detectUnfencedCodeBlock,
  formatCode,
  getCodeLanguageLabel,
  normalizeCodeLanguage,
  shouldAutoFormatCode,
} from "../../packages/agent/code-syntax.ts";
import { agentInternalLink, agentExternalUrl } from "./agent-links";
import { isUnclosedFence, richFenceKind } from "./agent-markdown-fence";
import { pendingInlineBlockLabel } from "./agent-markdown-pending";
import { AgentReferenceLink } from "./AgentReferenceLink";
import { AgentMarkdownTable } from "./AgentMarkdownTable";
import { splitMarkdownDisclosures } from "./markdown-disclosure";
import { splitStreamingMarkdownBlocks } from "./streaming-markdown-blocks";
import { stripAgentDirectives } from "../../packages/agent/text-sanitize.ts";
import type { Artifact } from "../../packages/agent/protocol.ts";
import { renderHighlightedCode } from "../shared/code-highlight";
import { useI18n } from "../shared/i18n";
import { computeInlineToolEmbedKey, type SharedInlineToolSnapshot } from "../shared/share-view";
import { useKeylineMarkdownWorkspace } from "./AgentSnippetCard";

interface AgentMarkdownProps {
  text: string;
  incomplete: boolean;
  superseded?: boolean;
  turnAttachments?: readonly Artifact[];
  /** Optional map of frozen inline tool snapshots for read-only shared views. */
  sharedInlineTools?: ReadonlyMap<string, SharedInlineToolSnapshot>;
  sourceLineHighlights?: ReadonlyMap<number, "add" | "mod">;
  onOpenLink: (href: string) => void;
  onOpenVisual?: (visual: AgentVisualSpec) => void;
}

const NOOP_OPEN_LINK = () => {};
const REMARK_PLUGINS: NonNullable<ComponentProps<typeof Markdown>["remarkPlugins"]> = [
  [remarkGfm, { singleTilde: false }],
];

const SOURCE_HIGHLIGHT_BLOCKS = new Set([
  "h1", "h2", "h3", "h4", "h5", "h6", "p", "li", "tr", "pre", "hr",
]);

function rehypeSourceHighlights(lines: ReadonlyMap<number, "add" | "mod">) {
  return (tree: Root) => {
    const remaining = new Map(lines);
    const visit = (node: Root | Element) => {
      for (const child of node.children) {
        if (child.type === "element") visit(child);
      }
      if (node.type !== "element" || !SOURCE_HIGHLIGHT_BLOCKS.has(node.tagName) || !node.position) return;
      let kind: "add" | "mod" | undefined;
      for (let line = node.position.start.line; line <= node.position.end.line; line += 1) {
        const hit = remaining.get(line);
        if (!hit) continue;
        if (!kind || hit === "mod") kind = hit;
        remaining.delete(line);
      }
      if (kind) node.properties.dataSourceChange = kind;
    };
    visit(tree);
  };
}

const VisualContext = createContext<{
  lines?: string[];
  markdownText?: string;
  superseded?: boolean;
  turnAttachments?: readonly Artifact[];
  sharedInlineTools?: ReadonlyMap<string, SharedInlineToolSnapshot>;
  footnotePrefix: string;
  footnoteLabelId: string;
  onOpenLink?: (href: string) => void;
  onOpenVisual?: AgentMarkdownProps["onOpenVisual"];
}>({
  footnotePrefix: "",
  footnoteLabelId: "",
});

function MarkdownCodeBlock({
  source,
  language,
  streaming,
  children,
  preProps,
}: {
  source: string;
  language?: string;
  streaming: boolean;
  children?: ReactNode;
  preProps: Record<string, unknown>;
}) {
  const { tr } = useI18n();
  const [copied, setCopied] = useState(false);
  const explicitLang = normalizeCodeLanguage(language);
  const inferredLang = useMemo(
    () => (explicitLang === "plain" && !streaming ? detectUnfencedCodeBlock(source)?.language : undefined),
    [explicitLang, streaming, source],
  );
  const effectiveRawLang = explicitLang !== "plain" ? language : inferredLang;
  const normalizedLang = normalizeCodeLanguage(effectiveRawLang);
  const langLabel = getCodeLanguageLabel(effectiveRawLang);

  const formattedCode = useMemo(
    () => (!streaming ? formatCode(source, effectiveRawLang) : null),
    [streaming, source, effectiveRawLang],
  );
  const defaultFormatted = useMemo(
    () => Boolean(!streaming && formattedCode && shouldAutoFormatCode(source, effectiveRawLang)),
    [streaming, formattedCode, source, effectiveRawLang],
  );
  const [formattedMode, setFormattedMode] = useState(defaultFormatted);

  useEffect(() => {
    setFormattedMode(defaultFormatted);
  }, [defaultFormatted, source, language]);

  const displayCode = formattedMode && formattedCode ? formattedCode : source;
  const shouldHighlight = normalizedLang !== "plain" || Boolean(formattedMode && formattedCode) || !children;
  const highlighted = useMemo(
    () => (shouldHighlight ? renderHighlightedCode(displayCode, normalizedLang) : null),
    [shouldHighlight, displayCode, normalizedLang],
  );

  const handleCopy = () => {
    const run = isTauri()
      ? invoke("copy_text", { text: displayCode }).catch(() => navigator.clipboard.writeText(displayCode))
      : navigator.clipboard.writeText(displayCode);
    void Promise.resolve(run).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1400);
    }).catch(() => {});
  };

  const canToggleFormat = Boolean(!streaming && formattedCode);
  const showHeader = Boolean(langLabel || canToggleFormat);

  return (
    <div
      className="agent-code-block"
      data-has-header={showHeader ? "true" : undefined}
      data-language={normalizedLang !== "plain" ? normalizedLang : undefined}
    >
      {showHeader ? (
        <div className="agent-code-header">
          <span className="agent-code-lang">{langLabel ?? ""}</span>
          {!streaming && displayCode.trim().length > 0 && (
            <div className="agent-code-header-actions" role="toolbar" aria-label={tr("代码块操作", "Code block actions")}>
              {canToggleFormat && (
                <button
                  type="button"
                  className="agent-code-action-btn"
                  onClick={() => setFormattedMode((prev) => !prev)}
                >
                  {formattedMode ? tr("原文", "Raw") : tr("格式化", "Format")}
                </button>
              )}
              <button
                type="button"
                className="agent-code-action-btn"
                onClick={handleCopy}
              >
                {copied ? tr("已复制", "Copied") : tr("复制", "Copy")}
              </button>
            </div>
          )}
        </div>
      ) : (
        !streaming && displayCode.trim().length > 0 && (
          <div className="agent-code-actions" role="toolbar" aria-label={tr("代码块操作", "Code block actions")}>
            <button
              type="button"
              className="agent-code-action-btn"
              onClick={handleCopy}
            >
              {copied ? tr("已复制", "Copied") : tr("复制", "Copy")}
            </button>
          </div>
        )
      )}
      <pre {...preProps}>
        {shouldHighlight ? (
          <code className={normalizedLang !== "plain" ? `language-${normalizedLang}` : undefined}>
            {highlighted}
          </code>
        ) : (
          children
        )}
      </pre>
    </div>
  );
}

const MarkdownPre: Components["pre"] = ({ node, children, ...props }) => {
  useI18n();
  const { lines, superseded, turnAttachments, sharedInlineTools, onOpenLink, onOpenVisual } = useContext(VisualContext);
  const resolveFrozenTool = (spec: Parameters<typeof computeInlineToolEmbedKey>[0]) => {
    if (!sharedInlineTools || sharedInlineTools.size === 0) return undefined;
    const byKey = sharedInlineTools.get(computeInlineToolEmbedKey(spec));
    if (byKey) return byKey;
    if (spec.embedId) {
      for (const item of sharedInlineTools.values()) {
        if (item.embedId === spec.embedId) return item;
      }
    }
    return undefined;
  };
  const code = node?.children.length === 1 ? node.children[0] : undefined;
  if (code?.type !== "element" || code.tagName !== "code") return <pre {...props}>{children}</pre>;
  const classes = code.properties.className;
  const languages = Array.isArray(classes)
    ? classes.map((name) => String(name).replace(/^language-/, ""))
    : [];
  const source = code.children.map((part) => (part.type === "text" ? part.value : "")).join("").trimEnd();
  const unclosed = isUnclosedFence(lines, node?.position?.start.line, node?.position?.end.line);

  // 0. Native Inline A2UI Surfaces & Embedded A2UI Tool Mini-Windows (```a2ui / ```keyline-a2ui / ```keyline-tool)
  const kind = languages.map(richFenceKind).find(Boolean);
  if (kind === "a2ui" || kind === "tool") {
    if (unclosed) {
      const pendingEl = (
        <p className="agent-visual-pending" role="status">
          {pendingInlineBlockLabel(kind, source)}
        </p>
      );
      if (kind === "a2ui" && onOpenLink) {
        const streamingSurface = parseStreamingA2UIBlock(source, `inline-stream-${node?.position?.start.line ?? 0}`);
        if (streamingSurface) {
          return (
            <InlineA2UICard
              surface={streamingSurface}
              streaming
              renderToolEmbed={(spec) => <InlineA2UIToolWindow spec={spec} onOpenLink={onOpenLink} />}
              onOpenLink={onOpenLink}
              superseded={superseded}
              turnAttachments={turnAttachments}
              fallback={pendingEl}
            />
          );
        }
      }
      return pendingEl;
    }
    const toolEmbed = parseInlineA2UIToolEmbed(source);
    if (toolEmbed) {
      return (
        <InlineA2UIToolWindow
          spec={toolEmbed}
          frozenSnapshot={resolveFrozenTool(toolEmbed)}
          onOpenLink={onOpenLink}
          fallback={<pre {...props}>{children}</pre>}
        />
      );
    }
    if (kind === "a2ui") {
      const surface = parseInlineA2UIBlock(source, `inline-${node?.position?.start.line ?? 0}`);
      if (surface && onOpenLink) {
        return (
          <InlineA2UICard
            surface={surface}
            renderToolEmbed={(spec) => (
              <InlineA2UIToolWindow
                spec={spec}
                frozenSnapshot={resolveFrozenTool(spec)}
                onOpenLink={onOpenLink}
              />
            )}
            onOpenLink={onOpenLink}
            superseded={superseded}
            turnAttachments={turnAttachments}
            fallback={<pre {...props}>{children}</pre>}
          />
        );
      }
    }
    return <pre {...props}>{children}</pre>;
  }

  // 1. Keyline Custom Interactive Snippet Cards (```keyline-card / ```keyline-snippet / ```keyline)
  if (kind === "card") {
    if (unclosed) {
      return (
        <p className="agent-visual-pending" role="status">
          {pendingInlineBlockLabel("card", source)}
        </p>
      );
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
  if (kind) {
    if (unclosed) {
      return (
        <p className="agent-visual-pending" role="status">
          {pendingInlineBlockLabel("visual", source)}
        </p>
      );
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

  // 3. Regular code fence with syntax highlighting, optional SQL/JSON formatting, and Copy action
  const primaryLang = languages.find((lang) => lang.trim().length > 0);
  return (
    <MarkdownCodeBlock
      source={source}
      language={primaryLang}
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

const MarkdownImage: Components["img"] = ({ src, alt }) => {
  const { readOnlySnapshot } = useKeylineMarkdownWorkspace();
  if (
    readOnlySnapshot
    && typeof src === "string"
    && (/^(?:https?:\/\/|blob:|\/v1\/shares\/)/i.test(src))
  ) {
    return <img className="agent-markdown-inline-img" src={src} alt={alt || ""} loading="lazy" />;
  }
  return alt ? <span className="agent-markdown-image">{alt}</span> : null;
};

const MarkdownTable: Components["table"] = ({ children }) => (
  <AgentMarkdownTable>{children}</AgentMarkdownTable>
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
  turnAttachments,
  sharedInlineTools,
  footnotePrefix,
  footnoteLabelId,
  remarkRehypeOptions,
  sourceLineHighlights,
  urlTransform,
  onOpenLink,
  onOpenVisual,
}: {
  text: string;
  incomplete: boolean;
  superseded?: boolean;
  turnAttachments?: readonly Artifact[];
  sharedInlineTools?: ReadonlyMap<string, SharedInlineToolSnapshot>;
  footnotePrefix: string;
  footnoteLabelId: string;
  remarkRehypeOptions: {
    clobberPrefix: string;
    footnoteLabel: string;
    footnoteLabelProperties: Record<string, never>;
    footnoteBackLabel: string;
  };
  urlTransform: (url: string, key: string) => string | undefined;
  sourceLineHighlights?: AgentMarkdownProps["sourceLineHighlights"];
  onOpenLink: (href: string) => void;
  onOpenVisual?: AgentMarkdownProps["onOpenVisual"];
}) {
  const visuals = useMemo(
    () => ({
      lines: incomplete ? text.split("\n") : undefined,
      markdownText: text,
      superseded,
      turnAttachments,
      sharedInlineTools,
      footnotePrefix,
      footnoteLabelId,
      onOpenLink,
      onOpenVisual,
    }),
    [incomplete, text, superseded, turnAttachments, sharedInlineTools, footnotePrefix, footnoteLabelId, onOpenLink, onOpenVisual],
  );

  return (
    <VisualContext.Provider value={visuals}>
      <Markdown
        skipHtml
        remarkPlugins={REMARK_PLUGINS}
        rehypePlugins={sourceLineHighlights?.size ? [[rehypeSourceHighlights, sourceLineHighlights]] : undefined}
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
  turnAttachments,
  sharedInlineTools,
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
  turnAttachments?: readonly Artifact[];
  sharedInlineTools?: ReadonlyMap<string, SharedInlineToolSnapshot>;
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
  const detectedCode = useMemo(
    () => (!(incomplete && unclosed) ? detectUnfencedCodeBlock(body, summary) : null),
    [incomplete, unclosed, body, summary],
  );

  return (
    <div className="agent-disclosure">
      <button
        type="button"
        className="agent-disclosure-trigger"
        aria-expanded={isExpanded}
        onClick={() => setOpen((prev) => !prev)}
      >
        <span className="keyline-disclosure-chevron" aria-hidden="true" />
        <span className="agent-disclosure-title">{summary}</span>
      </button>
      {isExpanded && body && (
        <div className="agent-disclosure-body">
          {detectedCode ? (
            <MarkdownCodeBlock
              source={detectedCode.code}
              language={detectedCode.language}
              streaming={false}
              preProps={{}}
            />
          ) : (
            <MarkdownBlock
              text={body}
              incomplete={incomplete && unclosed}
              superseded={superseded}
              turnAttachments={turnAttachments}
              sharedInlineTools={sharedInlineTools}
              footnotePrefix={footnotePrefix}
              footnoteLabelId={footnoteLabelId}
              remarkRehypeOptions={remarkRehypeOptions}
              urlTransform={urlTransform}
              onOpenLink={onOpenLink}
              onOpenVisual={onOpenVisual}
            />
          )}
        </div>
      )}
    </div>
  );
});

export const AgentMarkdown = memo(function AgentMarkdown({
  text,
  incomplete,
  superseded,
  turnAttachments,
  sharedInlineTools,
  sourceLineHighlights,
  onOpenLink,
  onOpenVisual,
}: AgentMarkdownProps) {
  const { tr } = useI18n();
  const displayText = useMemo(() => stripAgentDirectives(text, incomplete), [text, incomplete]);
  const footnotePrefix = `agent-footnote-${useId()}-`;
  const footnoteLabelId = `${footnotePrefix}label`;
  const remarkRehypeOptions = useMemo(() => ({
    clobberPrefix: footnotePrefix,
    footnoteLabel: tr("脚注", "Footnotes"),
    footnoteLabelProperties: {},
    footnoteBackLabel: tr("返回引用处", "Back to reference"),
  }), [footnotePrefix, tr]);
  const urlTransform = useCallback((url: string, key: string) => {
    if (key === "src") {
      if (/^(?:https?:\/\/|blob:|\/v1\/shares\/)/i.test(url)) return url;
      return undefined;
    }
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
                turnAttachments={turnAttachments}
                sharedInlineTools={sharedInlineTools}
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
              turnAttachments={turnAttachments}
              sharedInlineTools={sharedInlineTools}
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
            turnAttachments={turnAttachments}
            sharedInlineTools={sharedInlineTools}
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
          sourceLineHighlights={!incomplete && displayText === text ? sourceLineHighlights : undefined}
          incomplete={incomplete}
          superseded={superseded}
          turnAttachments={turnAttachments}
          sharedInlineTools={sharedInlineTools}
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
