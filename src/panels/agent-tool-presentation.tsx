import type { ComponentType } from "react";
import { WEB_SEARCH_TOOL_NAME } from "../../packages/agent/protocol";
import { useI18n, tr } from "../shared/i18n";
import { agentExternalUrl } from "./agent-links";
import { AgentReferenceLink } from "./AgentReferenceLink";
import "./agent-tool-presentation.css";

export interface AgentToolCall {
  id: string;
  name: string;
  label?: string;
  error?: string;
  input?: string;
  output?: string;
  outputDeferred?: boolean;
  status: "running" | "completed" | "failed";
  order?: number;
}

interface AgentToolDetailsProps {
  tool: AgentToolCall;
  onOpenLink(url: string): void;
}

interface AgentToolPresentation {
  Icon: ComponentType;
  labels: Record<AgentToolCall["status"], { zh: string; en: string }>;
  Details?: ComponentType<AgentToolDetailsProps>;
}

function ToolIcon() {
  return <svg aria-hidden="true" width="14" height="14" viewBox="0 0 20 20" fill="none"
    stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
    <path d="M12.1 3.1a4.1 4.1 0 0 0-5.3 5.4l-4 4a2 2 0 0 0 2.8 2.8l4-4a4.1 4.1 0 0 0 5.4-5.3l-2.5 2.5-2.9-.8-.8-2.9z"
      transform="translate(1 1)" />
  </svg>;
}

function SearchIcon() {
  return <svg aria-hidden="true" width="14" height="14" viewBox="0 0 20 20" fill="none"
    stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
    <circle cx="8.5" cy="8.5" r="4.75" />
    <path d="m12 12 4.25 4.25" />
  </svg>;
}

function parseJson(text?: string): unknown {
  if (!text?.trim()) return undefined;
  try { return JSON.parse(text); } catch { return undefined; }
}

function parseRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function textValue(value: unknown) {
  return typeof value === "string" ? value.trim() : "";
}

function ToolPreview({ label, text }: { label: string; text?: string }) {
  if (!text?.trim()) return null;
  const json = parseJson(text);
  const content = json && typeof json === "object" ? JSON.stringify(json, null, 2) : text;
  return <div className="agent-tool-field">
    <div className="agent-preview-label">{label}</div>
    <pre className="agent-tool-text" aria-label={label}>{content}</pre>
  </div>;
}

function RawToolDetails({ tool }: { tool: Pick<AgentToolCall, "input" | "output" | "error"> }) {
  const { tr } = useI18n();
  return <div className="agent-tool-data" role="region" aria-label={tr("工具调用数据", "Tool call data")} tabIndex={0}>
    <ToolPreview label={tr("输入", "Input")} text={tool.input} />
    <ToolPreview label={tr("输出", "Output")} text={tool.output} />
    <ToolPreview label={tr("错误", "Error")} text={tool.error} />
  </div>;
}

function searchResults(items: unknown[]) {
  return items.flatMap((item) => {
    const record = parseRecord(item);
    const url = textValue(record?.url);
    const title = textValue(record?.title);
    return url || title ? [{ url, title, snippet: textValue(record?.snippet), date: textValue(record?.date) }] : [];
  });
}

function searchResultItems(output: string) {
  const items = parseRecord(parseJson(output))?.results;
  if (Array.isArray(items)) return { items, status: "complete" };

  // Older previews were cut at a byte limit. Recover only complete result entries.
  const prefix = /^\{\s*"results"\s*:\s*\[/u.exec(output);
  if (prefix && output.endsWith("…")) {
    for (let end = output.lastIndexOf("}"); end >= prefix[0].length; end = output.lastIndexOf("}", end - 1)) {
      const complete = parseRecord(parseJson(`${output.slice(0, end + 1)}]}`))?.results;
      if (Array.isArray(complete)) return { items: complete, status: "clipped" };
    }
    return { items: [], status: "clipped" };
  }
  return { items: [], status: "invalid" };
}

function WebSearchDetails({ tool, onOpenLink }: AgentToolDetailsProps) {
  const { tr } = useI18n();
  const query = textValue(parseRecord(parseJson(tool.input))?.query);
  const output = tool.output?.trim() ?? "";
  const { items, status } = searchResultItems(output);
  const results = searchResults(items);
  let notice;
  if (status === "clipped") notice = tr("旧版保存时截断了这次搜索的输出", "Search output was truncated when saved by an older version");
  else if ((output && status === "invalid") || results.length !== items.length) notice = tr("此记录的搜索结果不完整", "Search results in this record are incomplete");
  else if (tool.status === "completed" && !results.length) notice = output ? tr("未找到相关网页", "No matching web pages found") : tr("此记录未保存搜索结果", "No search results were saved for this record");
  return <div className="agent-search-details">
    {query && <div className="agent-search-query">
      <span className="agent-preview-label">{tr("搜索词", "Query")}</span>
      <span>{query}</span>
    </div>}
    {results.length > 0 && <ol className="agent-search-results" role="list" aria-label={tr("搜索结果", "Search results")}
      data-scrollable={tool.outputDeferred || undefined} tabIndex={tool.outputDeferred ? 0 : undefined}>
      {results.map(({ url, title, snippet, date }, index) => {
        const link = agentExternalUrl(url);
        const source = link?.hostname || url;
        const label = title || source;
        const published = /^\d{4}-\d{2}-\d{2}(?=T|\s|$)/u.exec(date)?.[0] ?? date;
        return <li key={index}>
          {link
            ? <AgentReferenceLink href={link.href} onOpenLink={onOpenLink} className="agent-search-result-link">
              {label}
            </AgentReferenceLink>
            : <span className="agent-search-result-title">{label}</span>}
          {(source !== label || published) && <div className="agent-search-result-source">
            {source && source !== label && <span>{source}</span>}
            {published && <span>{published}</span>}
          </div>}
          {snippet && <p>{snippet}</p>}
        </li>;
      })}
    </ol>}
    {notice && <p className="agent-search-notice">{notice}</p>}
    {tool.error?.trim() && <p className="agent-search-error">{tool.error}</p>}
  </div>;
}

const toolPresentations = new Map<string, AgentToolPresentation>([
  [WEB_SEARCH_TOOL_NAME, {
    Icon: SearchIcon,
    labels: {
      running: { zh: "正在搜索网页", en: "Searching the web" },
      completed: { zh: "已搜索网页", en: "Searched the web" },
      failed: { zh: "网页搜索失败", en: "Web search failed" },
    },
    Details: WebSearchDetails,
  }],
]);

export function getAgentToolPresentation(tool: AgentToolCall) {
  const custom = toolPresentations.get(tool.name);
  const name = tool.label?.trim() || tool.name;
  const label = custom
    ? tr(custom.labels[tool.status].zh, custom.labels[tool.status].en)
    : tool.status === "running"
      ? tr("正在{name}", "Running {name}", { name })
      : tool.status === "completed"
        ? tr("{name}已完成", "{name} completed", { name })
        : tr("{name}失败", "{name} failed", { name });
  return {
    Icon: custom?.Icon ?? ToolIcon,
    label,
    Details: custom?.Details ?? RawToolDetails,
    hasDetails: Boolean(tool.input?.trim() || tool.output?.trim() || tool.error?.trim() || tool.outputDeferred),
  };
}
