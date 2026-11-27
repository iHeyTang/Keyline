import { invoke } from "@tauri-apps/api/core";
import { useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { MultiDirectedGraph } from "graphology";
import Sigma from "sigma";
import { Button, CapsuleSelect, TextField, Tooltip } from "../../packages/ui/index.js";
import { describeMemoryScope, normalizeMemoryName } from "../../packages/agent/memory-scope";
import type { MemoryGraph, MemoryGraphLink, MemoryGraphNode, MemoryGraphVersion } from "../../packages/agent/protocol";
import { AgentLoading } from "./AgentLoading";
import { TaskArrow } from "./AgentTasks";
import { WorkbenchBackButton, WorkbenchPanel } from "./AgentWorkbench";
import "./agent-memory-graph.css";

const scopes = [
  { name: "global", label: "全局" },
  { name: "topic", label: "主题" },
  { name: "project", label: "项目" },
  { name: "task", label: "任务" },
] as const;
type ScopeKind = typeof scopes[number]["name"];
const relationLabels = { caused_by: "原因", depends_on: "依赖" };
type Selection = { type: "node"; id: string; version?: number } | { type: "link"; id: string };
type DrawingNode = { x: number; y: number; label: string; scope: ScopeKind; size: number };
type DrawingLink = { source: string; target: string; color: string; label: string };
type Renderer = Sigma<DrawingNode, DrawingLink>;
const listPageSize = 50;
const detailLinkLimit = 24;

function scopeInfo(scope: string) {
  const { name, priority } = describeMemoryScope(scope);
  return { ...scopes[priority], title: name || scopes[priority].label };
}

function linkKey(link: MemoryGraphLink) {
  return `${link.sourceVersion}:${link.targetVersion}:${link.kind}`;
}

function errorText(error: unknown) {
  return typeof error === "string" ? error : error instanceof Error ? error.message : "读取失败，请重试。";
}

function formatMemoryTime(at: number) {
  return new Date(at).toLocaleString("zh-CN", { hour12: false });
}

const kindLabels = { preference: "偏好", rule: "约定", constraint: "限制", fact: "事实", goal: "目标", situation: "情况" };
const monthDay = new Intl.DateTimeFormat("zh-CN", { month: "long", day: "numeric" });
const fullDate = new Intl.DateTimeFormat("zh-CN", { year: "numeric", month: "long", day: "numeric" });

function memoryType({ kind, temporality }: Pick<MemoryGraphNode, "kind" | "temporality">) {
  if (kind === "situation" && temporality === "recent") return "近期变动";
  const period = temporality === "ongoing" ? "长期" : temporality === "recent" ? "近期" : "";
  return kindLabels[kind] ? period + kindLabels[kind] : "";
}

function memoryCaption(node: MemoryGraphNode) {
  const scope = scopeInfo(node.scope);
  const type = memoryType(node);
  let when = "";
  if (node.reportedAt != null) {
    const date = new Date(node.reportedAt);
    const format = date.getFullYear() === new Date().getFullYear() ? monthDay : fullDate;
    when = format.format(date) + (node.messageId ? "提到" : "记录");
  }
  return [type, when, (scope.name !== "global" || !type) && scope.title, !node.active && "历史"].filter(Boolean).join(" · ");
}

function MemoryMap({ data, visible, selection, onSelect }: {
  data: MemoryGraph;
  visible: ReadonlySet<string>;
  selection?: Selection;
  onSelect(selection: Selection | undefined): void;
}) {
  const surface = useRef<HTMLDivElement>(null);
  const renderer = useRef<Renderer | null>(null);
  const emphasized = useMemo(() => {
    if (!selection) return;
    if (selection.type === "link") {
      const link = data.links.find((entry) => linkKey(entry) === selection.id);
      return link && new Set([link.source, link.target]);
    }
    const ids = new Set([selection.id]);
    for (const { source, target } of data.links) {
      if (source === selection.id) ids.add(target);
      if (target === selection.id) ids.add(source);
    }
    return ids;
  }, [data, selection]);
  const appearance = useRef({ visible, selection, emphasized });
  const [renderError, setRenderError] = useState(false);
  const [layingOut, setLayingOut] = useState(false);

  useEffect(() => {
    const element = surface.current;
    if (!element || !data.nodes.length) return;
    const graph = new MultiDirectedGraph<DrawingNode, DrawingLink>();
    const indices = new Map(data.nodes.map(({ id }, index) => [id, index]));
    const positions = new Float32Array(data.nodes.length * 2);
    const css = getComputedStyle(element);
    let nodeColors = readNodeColors(css);
    let labelColor = css.getPropertyValue("--memory-graph-label").trim();
    let edgeColor = css.getPropertyValue("--memory-graph-edge").trim();
    let highlightColor = css.getPropertyValue("--memory-graph-highlight").trim();
    const angle = Math.PI * (3 - Math.sqrt(5));
    data.nodes.forEach((node, index) => {
      const radius = 4 * Math.sqrt(index + 1);
      const x = radius * Math.cos(index * angle);
      const y = radius * Math.sin(index * angle);
      positions[index * 2] = x;
      positions[index * 2 + 1] = y;
      graph.addNode(node.id, { x, y, label: node.title, scope: scopeInfo(node.scope).name, size: node.active ? 3.5 : 2.6 });
    });
    const pairs: number[] = [];
    for (const link of data.links) {
      const source = indices.get(link.source);
      const target = indices.get(link.target);
      if (source === undefined || target === undefined) continue;
      pairs.push(source, target);
      graph.addDirectedEdgeWithKey(linkKey(link), link.source, link.target, {
        source: link.source, target: link.target, label: relationLabels[link.kind], color: edgeColor,
      });
    }

    let instance: Renderer;
    const dense = graph.size > 12_000;
    try {
      instance = new Sigma(graph, element, {
        settings: {
          enableNodeDrag: true,
          enableEdgeEvents: true,
          nodePickingPadding: 3,
          enableCameraRotation: false,
          hideLabelsOnMove: true,
          hideEdgesOnMove: dense,
          itemSizesReference: "screen",
          zoomToSizeRatioFunction: (ratio) => Math.max(0.6, Math.sqrt(ratio)),
          stagePadding: 28,
        },
        nodeReducer: (id, _display, { scope, size }, { isHovered }) => {
          const { visible, selection, emphasized } = appearance.current;
          if (!visible.has(id)) return { visibility: "hidden" };
          const selected = selection?.type === "node" && selection.id === id;
          const dimmed = emphasized && !emphasized.has(id) && !isHovered;
          return {
            color: selected || isHovered ? highlightColor : nodeColors[scope],
            size: selected || isHovered ? size + 1 : size,
            opacity: dimmed ? 0.22 : 1,
            labelColor,
            labelPosition: "below",
            labelSize: 12,
            backdropVisibility: "hidden",
            labelVisibility: isHovered ? "visible" : "hidden",
          };
        },
        edgeReducer: (id, _display, { source, target }) => {
          const { visible, selection, emphasized } = appearance.current;
          if (!visible.has(source) || !visible.has(target)) return { visibility: "hidden" };
          const selected = selection?.type === "link" && selection.id === id;
          const related = !emphasized || emphasized.has(source) && emphasized.has(target);
          return { color: selected ? highlightColor : edgeColor, opacity: selected ? 1 : related ? (dense ? 0.40 : 0.72) : 0.12,
            size: selected ? 1.6 : 0.55 };
        },
      });
    } catch {
      element.replaceChildren();
      setRenderError(true);
      return;
    }
    renderer.current = instance;
    setRenderError(false);
    instance.on("clickNode", ({ node }) => onSelect({ type: "node", id: node }));
    instance.on("clickEdge", ({ edge }) => onSelect({ type: "link", id: edge }));
    instance.on("clickStage", () => onSelect(undefined));

    const theme = matchMedia("(prefers-color-scheme: dark)");
    const updateTheme = () => {
      const palette = getComputedStyle(element);
      nodeColors = readNodeColors(palette);
      labelColor = palette.getPropertyValue("--memory-graph-label").trim();
      edgeColor = palette.getPropertyValue("--memory-graph-edge").trim();
      highlightColor = palette.getPropertyValue("--memory-graph-highlight").trim();
      instance.refresh();
    };
    theme.addEventListener("change", updateTheme);
    let worker: Worker | undefined;
    if (pairs.length && graph.order > 1) {
      try {
        worker = new Worker(new URL("./agent-memory-layout.worker.ts", import.meta.url), { type: "module" });
        setLayingOut(true);
        worker.onmessage = ({ data: coordinates }: MessageEvent<Float32Array>) => {
          graph.updateEachNodeAttributes((id, attributes) => {
            const offset = indices.get(id)! * 2;
            return { ...attributes, x: coordinates[offset], y: coordinates[offset + 1] };
          }, { attributes: ["x", "y"] });
          setLayingOut(false);
          worker?.terminate();
        };
        worker.onerror = () => { setLayingOut(false); worker?.terminate(); };
        const links = Uint32Array.from(pairs);
        worker.postMessage({ positions, links }, [positions.buffer, links.buffer]);
      } catch {
        setLayingOut(false);
        worker?.terminate();
      }
    } else setLayingOut(false);
    return () => {
      worker?.terminate();
      theme.removeEventListener("change", updateTheme);
      instance.kill();
      renderer.current = null;
    };
  }, [data, onSelect]);

  useEffect(() => {
    appearance.current = { visible, selection, emphasized };
    renderer.current?.refresh();
  }, [visible, selection, emphasized]);

  return <div className="memory-graph-plot">
    <div ref={surface} className="memory-graph-canvas" role="img" aria-label="记忆关系图" />
    {renderError && <p role="status" className="memory-graph-notice">图形渲染不可用，可以在列表中查看记忆。</p>}
    {!renderError && layingOut && <span className="memory-graph-notice" role="status">正在排列关系图…</span>}
    {!renderError && visible.size > 0 && <div className="memory-graph-zoom" role="group" aria-label="图谱视图">
      <Button variant="text" aria-label="放大" title="放大" onClick={() => void renderer.current?.getCamera().zoomIn()}>＋</Button>
      <Button variant="text" aria-label="缩小" title="缩小" onClick={() => void renderer.current?.getCamera().zoomOut()}>－</Button>
      <Button variant="text" onClick={() => void renderer.current?.getCamera().reset()}>全图</Button>
    </div>}
  </div>;
}

function readNodeColors(style: CSSStyleDeclaration): Record<ScopeKind, string> {
  return {
    global: style.getPropertyValue("--memory-graph-global").trim(),
    project: style.getPropertyValue("--memory-graph-project").trim(),
    topic: style.getPropertyValue("--memory-graph-topic").trim(),
    task: style.getPropertyValue("--memory-graph-task").trim(),
  };
}

function NodeDetails({ node, version, onOpenMessage }: {
  node: MemoryGraphNode;
  version?: number;
  onOpenMessage(id: string): void;
}) {
  const requested = version ?? node.version;
  const [currentVersion, setCurrentVersion] = useState(requested);
  const [state, setState] = useState<{ versions?: MemoryGraphVersion[]; error?: string }>();
  useEffect(() => {
    let mounted = true;
    void invoke<MemoryGraphVersion[]>("agent_memory_graph_versions", { id: node.id, version: requested }).then(
      (versions) => { if (mounted) setState({ versions }); },
      (error) => { if (mounted) setState({ error: errorText(error) }); },
    );
    return () => { mounted = false; };
  }, [node.id, requested]);
  const current = state?.versions?.find(({ version }) => version === currentVersion);
  const scope = scopeInfo(node.scope);
  const originalMessageId = current?.messageId;
  const hasVersions = (state?.versions?.length ?? 0) > 1;
  const memoryStatus = !current ? undefined : current.corrected !== 0 ? "已更正"
    : current.validFrom !== null && current.validFrom > Date.now() ? "尚未生效"
    : current.version !== node.version || !node.active ? "历史版本" : undefined;
  return <>
    <div className="memory-graph-detail-context">
      <span className="memory-graph-detail-scope" data-scope={scope.name}>
        {scope.label}{scope.title !== scope.label && ` · ${scope.title}`}
      </span>
      {current && <span>{memoryType(current)}</span>}
      {memoryStatus && <span>{memoryStatus}</span>}
    </div>
    {state?.error && <p role="alert">{state.error}</p>}
    {!state && <AgentLoading label="正在读取记忆…" />}
    {state?.versions && !current && <p>找不到这个版本。</p>}
    {current && <>
      <p className="memory-graph-value">{current.value}</p>
      <dl className="memory-graph-version-meta">
        {originalMessageId && current.reportedAt != null && <>
          <dt>提到于</dt><dd><time dateTime={new Date(current.reportedAt).toISOString()}>{formatMemoryTime(current.reportedAt)}</time></dd>
        </>}
        {current.timeExpression && <>
          <dt>原话中的时间</dt><dd>{current.timeExpression}</dd>
        </>}
        <dt>{current.source === "agent" ? "Agent 保存" : current.source === "user" ? "手动保存" : "保存于"}</dt>
        <dd>{hasVersions
          ? <CapsuleSelect variant="compact" aria-label="切换记忆版本" selectedLabel={formatMemoryTime(current.updatedAt)}
              value={currentVersion} onChange={(event) => setCurrentVersion(Number(event.target.value))}>
              {state?.versions?.map((entry) => <option key={entry.version} value={entry.version}>{formatMemoryTime(entry.updatedAt)}</option>)}
            </CapsuleSelect>
          : <time dateTime={new Date(current.updatedAt).toISOString()}>{formatMemoryTime(current.updatedAt)}</time>}
        </dd>
        {current.validFrom !== null && current.validFrom !== current.updatedAt && <>
          <dt>生效于</dt><dd><time dateTime={new Date(current.validFrom).toISOString()}>{formatMemoryTime(current.validFrom)}</time></dd>
        </>}
        {current.validUntil !== null && <>
          <dt>结束于</dt><dd><time dateTime={new Date(current.validUntil).toISOString()}>{formatMemoryTime(current.validUntil)}</time></dd>
        </>}
      </dl>
      {(current.quote || originalMessageId) && <section className="memory-graph-detail-group">
        <header>
          <h3>原消息</h3>
          {originalMessageId && <Button variant="text" size="small" aria-label="查看原消息"
            onClick={() => onOpenMessage(originalMessageId)}>查看<TaskArrow /></Button>}
        </header>
        {current.quote && <blockquote>{current.quote}</blockquote>}
      </section>}
    </>}
  </>;
}

export default function AgentMemoryGraph({ revision, active, onRefresh, onOpenMessage }: {
  revision: string;
  active: boolean;
  onRefresh(): Promise<void>;
  onOpenMessage(id: string): void;
}) {
  const [data, setData] = useState<MemoryGraph>();
  const [failure, setFailure] = useState("");
  const [retry, setRetry] = useState(0);
  const [query, setQuery] = useState("");
  const [scope, setScope] = useState<"all" | ScopeKind>("all");
  const [onlyCurrent, setOnlyCurrent] = useState(false);
  const [selection, setSelection] = useState<Selection>();
  const [listLimit, setListLimit] = useState(listPageSize);
  const [forgetting, setForgetting] = useState(false);
  const [actionError, setActionError] = useState("");
  const list = useRef<HTMLDivElement>(null);
  const details = useRef<HTMLElement>(null);
  const detailHeading = useRef<HTMLHeadingElement>(null);
  const term = normalizeMemoryName(useDeferredValue(query));
  const single = data?.nodes.length === 1 ? data.nodes[0] : undefined;
  const { nodes, visible, matches, linkCount, shownScopes } = useMemo(() => {
    const nodes = new Map(data?.nodes.map((node) => [node.id, node]));
    const eligible = (data?.nodes ?? []).filter((node) => single || (!onlyCurrent || node.active)
      && (scope === "all" || scopeInfo(node.scope).name === scope));
    const matches = (single || !term ? eligible : eligible.filter((node) =>
      normalizeMemoryName([node.title, node.key, memoryType(node), node.timeExpression, scopeInfo(node.scope).title].join(" ")).includes(term)))
      .sort((left, right) => right.version - left.version);
    const visible = new Set(matches.map(({ id }) => id));
    if (!single && term && visible.size) {
      const matchIds = new Set(visible);
      const eligibleIds = new Set(eligible.map(({ id }) => id));
      for (const { source, target } of data?.links ?? []) {
        if (matchIds.has(source) && eligibleIds.has(target)) visible.add(target);
        if (matchIds.has(target) && eligibleIds.has(source)) visible.add(source);
      }
    }
    const linkCount = data?.links.filter(({ source, target }) => visible.has(source) && visible.has(target)).length ?? 0;
    const shownScopes = new Set([...visible].map((id) => scopeInfo(nodes.get(id)!.scope).name));
    return { nodes, visible, matches, linkCount, shownScopes };
  }, [data, onlyCurrent, scope, single, term]);
  const pickedNode = selection?.type === "node" ? nodes.get(selection.id) : undefined;
  const pickedLink = selection?.type === "link" ? data?.links.find((link) => linkKey(link) === selection.id) : undefined;
  const selectedVersion = selection?.type === "node" ? selection.version : undefined;
  const relatedLinks = useMemo(() => pickedNode && data
    ? data.links.filter(({ source, target }) => source === pickedNode.id || target === pickedNode.id) : [],
  [data, pickedNode]);
  const showingDetails = Boolean(pickedNode || pickedLink);
  const sidebarTitle = pickedNode ? "记忆详情" : pickedLink ? relationLabels[pickedLink.kind] : "记忆";

  useLayoutEffect(() => {
    if (!showingDetails) return;
    if (details.current) details.current.scrollTop = 0;
    detailHeading.current?.focus({ preventScroll: true });
  }, [selection, showingDetails]);

  function changeFilter() {
    setSelection(undefined);
    setListLimit(listPageSize);
    if (list.current) list.current.scrollTop = 0;
  }

  async function forget(node: MemoryGraphNode) {
    if (active || forgetting) return;
    setForgetting(true);
    setActionError("");
    try {
      await invoke("agent_memory_delete", { scope: node.scope, key: node.key });
      setSelection((current) => current?.type === "node" && current.id === node.id ? undefined : current);
      setRetry((current) => current + 1);
      await onRefresh();
    } catch (error) {
      setActionError(errorText(error));
    } finally {
      setForgetting(false);
    }
  }

  useEffect(() => {
    let mounted = true;
    setFailure("");
    void invoke<MemoryGraph>("agent_memory_graph").then((graph) => {
      if (mounted) setData(graph);
    }, (error) => { if (mounted) setFailure(errorText(error)); });
    return () => { mounted = false; };
  }, [revision, retry]);

  if (failure) return <div className="memory-graph-empty"><p role="alert">{failure}</p>
    <Button variant="text" onClick={() => setRetry((current) => current + 1)}>重试</Button></div>;
  if (!data) return <div className="memory-graph-empty"><AgentLoading label="正在读取关系图…" /></div>;

  return <div className="memory-graph">
    <div className="memory-graph-body" data-sparse={single ? "" : undefined}>
      {single ? <div className="memory-graph-single">
        <Tooltip content={single.title} renderAnchor={(props) =>
          <button {...props} type="button" className="memory-graph-lone-node" data-scope={scopeInfo(single.scope).name}
            aria-label="查看记忆详情" aria-pressed={pickedNode?.id === single.id}
            onClick={() => setSelection({ type: "node", id: single.id })}>
            <span className="memory-graph-lone-dot" aria-hidden="true" />
          </button>} />
      </div> : data.nodes.length > 0 && <MemoryMap data={data} visible={visible} selection={selection} onSelect={setSelection} />}
      {!single && data.nodes.length > 0 && <footer className="memory-graph-footer">
        <span>{visible.size} 条记忆 · {linkCount ? `${linkCount} 条关系` : "暂无关系"}</span>
        {shownScopes.size > 1 && <ul aria-label="记忆范围图例">
          {scopes.filter(({ name }) => shownScopes.has(name)).map(({ name, label }) => <li key={name} data-scope={name}>{label}</li>)}
        </ul>}
      </footer>}
    </div>
    <aside className="memory-graph-sidebar" aria-label="记忆侧栏">
      <WorkbenchPanel>
        <header className="agent-workbench-bar memory-graph-sidebar-heading">
          {showingDetails && <WorkbenchBackButton label="返回列表"
            onClick={() => { setSelection(undefined); setActionError(""); }} />}
          <h2 ref={detailHeading} tabIndex={-1}>{sidebarTitle}</h2>
        </header>
        {actionError && <p className="memory-graph-sidebar-error" role="alert">{actionError}</p>}
        <div className="memory-graph-browse" hidden={showingDetails}>
          {data.nodes.length > 1 && <div className="memory-graph-controls">
            <TextField type="search" aria-label="搜索记忆" placeholder="搜索记忆…" value={query}
              onChange={(event) => { setQuery(event.target.value); changeFilter(); }} />
            <CapsuleSelect variant="compact" aria-label="记忆范围" value={scope}
              selectedLabel={scopes.find(({ name }) => name === scope)?.label ?? "全部范围"} onChange={(event) => {
              setScope(event.target.value as "all" | ScopeKind);
              changeFilter();
            }}>
              <option value="all">全部范围</option>
              {scopes.map(({ name, label }) => <option key={name} value={name}>{label}</option>)}
            </CapsuleSelect>
            <label className="memory-graph-current"><input type="checkbox" checked={onlyCurrent}
              onChange={(event) => { setOnlyCurrent(event.target.checked); changeFilter(); }} />仅当前有效</label>
          </div>}
          <div className="memory-graph-list" ref={list}>
            {matches.length ? <ul className="memory-graph-results" aria-label="记忆列表">
              {matches.slice(0, listLimit).map((node) => {
                const scope = scopeInfo(node.scope);
                return <li key={node.id}>
                  <button className="agent-task-row memory-graph-item" type="button" data-scope={scope.name}
                    onClick={() => { setActionError(""); setSelection({ type: "node", id: node.id }); }}>
                    <span className="memory-graph-item-dot" aria-hidden="true" />
                    <span className="memory-graph-item-text">
                      <strong>{node.title}</strong>
                      <small>{memoryCaption(node)}</small>
                    </span>
                    <TaskArrow />
                  </button>
                </li>;
              })}
            </ul> : <p className="memory-graph-list-empty">
              {data.nodes.length ? "没有匹配的记忆。" : "还没有保存的记忆。"}
            </p>}
            {matches.length > listLimit && <Button className="memory-graph-list-more" variant="text"
              onClick={() => setListLimit((current) => current + listPageSize)}>显示更多</Button>}
          </div>
        </div>
        {showingDetails && <section ref={details} className="memory-graph-details" aria-label={sidebarTitle}>
          {pickedNode ? <>
            <NodeDetails key={`${pickedNode.id}:${selectedVersion ?? pickedNode.version}`} node={pickedNode}
              version={selectedVersion} onOpenMessage={onOpenMessage} />
            {relatedLinks.length > 0 && <section className="memory-graph-detail-group">
              <h3>关联记忆</h3>
              <ul className="memory-graph-results" aria-label="关联的记忆">
                {relatedLinks.slice(0, detailLinkLimit).map((link) => {
                  const fromNode = link.source === pickedNode.id;
                  const neighbor = nodes.get(fromNode ? link.target : link.source);
                  const label = fromNode ? relationLabels[link.kind] : link.kind === "caused_by" ? "导致" : "被依赖";
                  const id = linkKey(link);
                  return <li key={id}><button type="button" className="agent-task-row memory-graph-relation"
                    onClick={() => setSelection({ type: "link", id })}>
                    <span><strong>{neighbor?.title}</strong><small>{label}</small></span>
                    <TaskArrow />
                  </button></li>;
                })}
                {relatedLinks.length > detailLinkLimit && <li><small>显示前 {detailLinkLimit} 条，共 {relatedLinks.length} 条关系</small></li>}
              </ul>
            </section>}
          </>
            : pickedLink ? <div className="memory-graph-endpoints">
                <Button variant="text" onClick={() => setSelection({
                  type: "node", id: pickedLink.source, version: pickedLink.sourceVersion,
                })}>{nodes.get(pickedLink.source)?.title}</Button>
                <span>{pickedLink.kind === "caused_by" ? "由下列记忆导致" : "依赖下列记忆"}</span>
                <Button variant="text" onClick={() => setSelection({
                  type: "node", id: pickedLink.target, version: pickedLink.targetVersion,
                })}>{nodes.get(pickedLink.target)?.title}</Button>
              </div> : null}
        </section>}
        {pickedNode && <footer className="memory-graph-detail-actions">
          <Button variant="text" size="small" data-destructive className="memory-graph-forget" disabled={active || forgetting}
            onClick={() => void forget(pickedNode)}>忘记这条记忆</Button>
        </footer>}
      </WorkbenchPanel>
    </aside>
  </div>;
}
