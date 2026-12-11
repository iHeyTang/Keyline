import { invoke, isTauri } from "@tauri-apps/api/core";
import { createContext, memo, useContext, useId, useMemo, useState, type ReactNode } from "react";
import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import remend from "remend";
import { AgentVisual, type AgentVisualSpec } from "./AgentVisual";
import { AgentSnippetBlock } from "./AgentSnippetCard";
import { isSnippetFenceLanguage, parseAgentSnippetBlock } from "./agent-snippets";
import { agentInternalLink, agentExternalUrl } from "./agent-links";
import { AgentReferenceLink } from "./AgentReferenceLink";
import { visualKind } from "./agent-visual-source";
import { stripAgentDirectives } from "../../packages/agent/text-sanitize.ts";
import { openPinnedToolWindow } from "../shared/tool-launcher";
import { looksLikeJsonText, parseDiffFenceToSides } from "../shared/tool-triggers";

interface AgentMarkdownProps {
  text: string;
  incomplete: boolean;
  onOpenLink: (href: string) => void;
  onOpenVisual?: (visual: AgentVisualSpec) => void;
}

const VisualContext = createContext<{
  lines?: string[];
  onOpenLink?: (href: string) => void;
  onOpenVisual?: AgentMarkdownProps["onOpenVisual"];
}>({});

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
  const { lines, onOpenLink, onOpenVisual } = useContext(VisualContext);
  const code = node?.children.length === 1 ? node.children[0] : undefined;
  if (code?.type !== "element" || code.tagName !== "code") return <pre {...props}>{children}</pre>;
  const classes = code.properties.className;
  const languages = Array.isArray(classes)
    ? classes.map((name) => String(name).replace(/^language-/, ""))
    : [];
  const source = code.children.map((part) => (part.type === "text" ? part.value : "")).join("").trimEnd();
  const unclosed = isUnclosedFence(lines, node?.position?.start.line, node?.position?.end.line);

  // 1. Keyline Custom Interactive Snippet Cards (```keyline-card / ```keyline-snippet / ```keyline)
  if (languages.some(isSnippetFenceLanguage)) {
    if (unclosed) {
      return <p className="agent-visual-pending" role="status">正在渲染交互卡片…</p>;
    }
    const cards = parseAgentSnippetBlock(source);
    if (cards && onOpenLink) {
      return <AgentSnippetBlock cards={cards} onOpenLink={onOpenLink} />;
    }
    return <pre {...props}>{children}</pre>;
  }

  // 2. Mermaid / Vega-Lite visual blocks
  const kind = languages.map((lang) => visualKind(lang)).find(Boolean);
  if (kind) {
    if (unclosed) {
      return <p className="agent-visual-pending" role="status">正在生成图表…</p>;
    }
    return <AgentVisual visual={{ kind, source }} onOpenVisual={onOpenVisual} />;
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

export const AgentMarkdown = memo(function AgentMarkdown({ text, incomplete, onOpenLink, onOpenVisual }: AgentMarkdownProps) {
  const displayText = useMemo(() => stripAgentDirectives(text), [text]);
  const footnotePrefix = `agent-footnote-${useId()}-`;
  const footnoteLabelId = `${footnotePrefix}label`;
  const visuals = useMemo(
    () => ({ lines: incomplete ? displayText.split("\n") : undefined, onOpenLink, onOpenVisual }),
    [incomplete, displayText, onOpenLink, onOpenVisual],
  );
  const components = useMemo<Components>(() => ({
    pre: MarkdownPre,
    a: ({ node: _, href, children, "aria-describedby": description, ...attributes }) => {
      if (!href) return <span>{children}</span>;
      if (href.startsWith(`#${footnotePrefix}`)) {
        return <a {...attributes} href={href}
          aria-describedby={description === "footnote-label" ? footnoteLabelId : description}>{children}</a>;
      }
      return <AgentReferenceLink href={href} onOpenLink={onOpenLink}>{children}</AgentReferenceLink>;
    },
    h2: ({ node: _, id, ...attributes }) =>
      <h2 {...attributes} id={id === "footnote-label" ? footnoteLabelId : id} />,
    img: ({ alt }) => alt ? <span className="agent-markdown-image">{alt}</span> : null,
    table: ({ children }) => <div className="agent-markdown-table" role="region" aria-label="表格" tabIndex={0}>
      <table>{children}</table>
    </div>,
  }), [footnoteLabelId, footnotePrefix, onOpenLink]);

  return <div className="agent-answer agent-markdown">
    <VisualContext.Provider value={visuals}><Markdown
      skipHtml
      remarkPlugins={[[remarkGfm, { singleTilde: false }]]}
      remarkRehypeOptions={{
        clobberPrefix: footnotePrefix,
        footnoteLabel: "脚注",
        footnoteLabelProperties: {},
        footnoteBackLabel: "返回引用处",
      }}
      urlTransform={(url, key) => {
        if (key !== "href") return;
        if (url.startsWith(`#${footnotePrefix}`) || agentInternalLink(url)) return url;
        return agentExternalUrl(url)?.href;
      }}
      components={components}
    >
      {incomplete ? remend(displayText, { katex: false, linkMode: "text-only", singleTilde: false }) : displayText}
    </Markdown></VisualContext.Provider>
  </div>;
});
