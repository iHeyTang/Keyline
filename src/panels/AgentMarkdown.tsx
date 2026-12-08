import { createContext, memo, useContext, useId, useMemo } from "react";
import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import remend from "remend";
import { AgentVisual, type AgentVisualSpec } from "./AgentVisual";
import { agentInternalLink, agentExternalUrl } from "./agent-links";
import { AgentReferenceLink } from "./AgentReferenceLink";
import { visualKind } from "./agent-visual-source";
import { stripAgentDirectives } from "../../packages/agent/text-sanitize.ts";

interface AgentMarkdownProps {
  text: string;
  incomplete: boolean;
  onOpenLink: (href: string) => void;
  onOpenVisual?: (visual: AgentVisualSpec) => void;
}

const VisualContext = createContext<{ lines?: string[]; onOpenVisual?: AgentMarkdownProps["onOpenVisual"] }>({});

const MarkdownPre: Components["pre"] = ({ node, children, ...props }) => {
  const { lines, onOpenVisual } = useContext(VisualContext);
  const code = node?.children.length === 1 ? node.children[0] : undefined;
  if (code?.type !== "element" || code.tagName !== "code") return <pre {...props}>{children}</pre>;
  const classes = code.properties.className;
  const kind = Array.isArray(classes) ? classes.map((name) => visualKind(String(name).replace(/^language-/, ""))).find(Boolean) : undefined;
  if (!kind) return <pre {...props}>{children}</pre>;
  if (lines && node?.position) {
    const opening = lines[node.position.start.line - 1]?.match(/(`{3,}|~{3,})/)?.[1];
    const closing = lines[node.position.end.line - 1]?.match(/^[\s>]*(`{3,}|~{3,})\s*$/)?.[1];
    if (!opening || !closing || closing[0] !== opening[0] || closing.length < opening.length) {
      return <p className="agent-visual-pending" role="status">正在生成图表…</p>;
    }
  }
  const source = code.children.map((part) => part.type === "text" ? part.value : "").join("").trimEnd();
  return <AgentVisual visual={{ kind, source }} onOpenVisual={onOpenVisual} />;
};

export const AgentMarkdown = memo(function AgentMarkdown({ text, incomplete, onOpenLink, onOpenVisual }: AgentMarkdownProps) {
  const displayText = useMemo(() => stripAgentDirectives(text), [text]);
  const footnotePrefix = `agent-footnote-${useId()}-`;
  const footnoteLabelId = `${footnotePrefix}label`;
  const visuals = useMemo(() => ({ lines: incomplete ? displayText.split("\n") : undefined, onOpenVisual }), [incomplete, displayText, onOpenVisual]);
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
