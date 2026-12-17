import { memo, useEffect, useRef, useState } from "react";
import { Button, Tooltip } from "../../packages/ui/index.js";
import { useI18n } from "../shared/i18n";
import { AgentChartTooltip, type ChartHover } from "./AgentChartTooltip";
import { VisualFormatError, type AgentVisualSpec } from "./agent-visual-source";
import "../../packages/ui/card.css";
import "../../packages/ui/tooltip.css";
import "./agent-visual.css";

export type { AgentVisualSpec } from "./agent-visual-source";

interface Props { visual: AgentVisualSpec; onOpenVisual?(visual: AgentVisualSpec): void }
type Result = { url?: string; label: string; caption?: string } | { error: string };

export const AgentVisual = memo(function AgentVisual({ visual, onOpenVisual }: Props) {
  const { tr, locale } = useI18n();
  const viewport = useRef<HTMLDivElement>(null);
  const chart = useRef<HTMLDivElement>(null);
  const lastPaletteSigRef = useRef("");
  const [hover, setHover] = useState<ChartHover>();
  const [width, setWidth] = useState(0);
  const [theme, setTheme] = useState(0);
  const [result, setResult] = useState<Result>();
  const { kind, source } = visual;

  useEffect(() => {
    const target = viewport.current;
    if (!target) return;
    let timer: ReturnType<typeof setTimeout>;
    const measure = () => {
      const next = Math.floor(target.clientWidth);
      setWidth(next > 0 ? (kind === "mermaid" ? 1 : next) : 0);
    };
    const readPaletteSig = () => {
      const style = getComputedStyle(target);
      const token = (name: string) => style.getPropertyValue(name).trim();
      return `${token("--keyline-text-primary")}|${token("--keyline-text-secondary")}|${token("--keyline-accent")}|${token("--keyline-surface-canvas")}|${style.fontFamily}`;
    };
    lastPaletteSigRef.current = readPaletteSig();
    measure();
    const observer = new ResizeObserver(() => {
      clearTimeout(timer);
      timer = setTimeout(measure, 100);
    });
    observer.observe(target);
    const mode = matchMedia("(prefers-color-scheme: dark)");
    const refresh = () => {
      const nextSig = readPaletteSig();
      if (nextSig === lastPaletteSigRef.current) return;
      lastPaletteSigRef.current = nextSig;
      setTheme((n) => n + 1);
    };
    mode.addEventListener("change", refresh);
    const appearance = new MutationObserver(refresh);
    appearance.observe(document.documentElement, { attributes: true, attributeFilter: ["data-keyline-appearance", "style"] });
    return () => {
      observer.disconnect(); appearance.disconnect(); clearTimeout(timer); mode.removeEventListener("change", refresh);
    };
  }, [kind]);

  useEffect(() => {
    const element = viewport.current;
    if (!element || width === 0) return;
    const style = getComputedStyle(element);
    const token = (name: string) => style.getPropertyValue(name).trim();
    const palette = { ink: token("--keyline-text-primary"), muted: token("--keyline-text-secondary"),
      accent: token("--keyline-accent"), canvas: token("--keyline-surface-canvas"), font: style.fontFamily };
    let active = true;
    let dispose: (() => void) | undefined;
    let stage: HTMLDivElement | undefined;
    setResult(undefined);
    setHover(undefined);
    async function draw() {
      try {
        if (kind === "vega-lite") {
          const { renderChart } = await import("./agent-chart-renderer");
          if (!active || !chart.current) return;
          stage = document.createElement("div");
          chart.current.append(stage);
          const drawing = await renderChart(source, width, palette, stage, (event, value) => {
            if (active) setHover(event && value != null ? { x: event.clientX, y: event.clientY, value } : undefined);
          });
          if (!active) { drawing.dispose(); return; }
          dispose = drawing.dispose;
          setResult({ label: drawing.label, caption: drawing.caption });
        } else {
          const { renderDiagram } = await import("./agent-diagram-renderer");
          if (!active) return;
          const { svg, label } = await renderDiagram(source, palette);
          if (!active) return;
          const url = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
          dispose = () => URL.revokeObjectURL(url);
          setResult({ url, label });
        }
      } catch (error) {
        stage?.remove();
        if (active) {
          setResult({
            error: error instanceof VisualFormatError
              ? error.message
              : tr("这段图表暂时无法显示。", "This chart cannot be displayed right now."),
          });
        }
      }
    }
    void draw();
    return () => { active = false; dispose?.(); stage?.remove(); };
  }, [kind, source, width, theme, locale, tr]);

  const hovering = hover !== undefined;
  useEffect(() => {
    if (!hovering) return;
    const hide = () => setHover(undefined);
    const dismiss = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.isComposing) {
        event.preventDefault();
        event.stopPropagation();
        hide();
      }
    };
    window.addEventListener("scroll", hide, true);
    window.addEventListener("blur", hide);
    window.addEventListener("keydown", dismiss, true);
    return () => {
      window.removeEventListener("scroll", hide, true);
      window.removeEventListener("blur", hide);
      window.removeEventListener("keydown", dismiss, true);
    };
  }, [hovering]);

  const state = !result ? "loading" : "error" in result ? "error" : "ready";
  const fullDiagram = kind === "mermaid" && !onOpenVisual;
  return <figure className="agent-visual keyline-card" data-kind={kind} data-state={state} data-full-diagram={fullDiagram || undefined}>
    {result && "caption" in result && result.caption && <figcaption>{result.caption}</figcaption>}
    <div ref={viewport} className="agent-visual-viewport" tabIndex={fullDiagram ? 0 : undefined}
      data-hovering={hovering || undefined} onPointerLeave={hovering ? () => setHover(undefined) : undefined}
      role={fullDiagram ? "region" : undefined} aria-label={fullDiagram ? tr("图解内容", "Diagram content") : undefined}>
      {kind === "vega-lite" && <div ref={chart} className="agent-visual-chart" />}
      {!result ? <span role="status">{tr("正在绘制…", "Rendering…")}</span> : "error" in result
        ? <details><summary>{result.error} {tr("查看源码", "View source")}</summary><pre><code>{source}</code></pre></details>
        : result.url && <img src={result.url} alt={result.label} onError={() => setResult({ error: tr("图表预览无法读取。", "Unable to load chart preview.") })} />}
      {hover && state === "ready" && <AgentChartTooltip hover={hover} />}
    </div>
    {state === "ready" && onOpenVisual && <Tooltip className="agent-visual-action" content={tr("在工作台打开", "Open in Workspace")} renderAnchor={(props) =>
      <Button {...props} className="agent-visual-expand" variant="text" iconOnly aria-label={tr("在工作台打开", "Open in Workspace")} onClick={() => onOpenVisual(visual)}>
        <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
          <rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/><path d="M14 5v14"/>
        </svg>
      </Button>} />}
  </figure>;
});
