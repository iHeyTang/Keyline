import mermaid from "mermaid";
import { readDiagram, visualSourceLimit } from "./agent-visual-source";
import type { VisualPalette } from "./agent-chart-renderer";
import { tr } from "../shared/i18n.ts";

let serial = 0;

export async function renderDiagram(source: string, palette: VisualPalette) {
  const diagram = readDiagram(source);
  mermaid.initialize({ startOnLoad: false, securityLevel: "strict", theme: "base",
    suppressErrorRendering: true, maxEdges: 220, maxTextSize: visualSourceLimit.mermaid, htmlLabels: false,
    flowchart: { htmlLabels: false }, sequence: { useMaxWidth: true },
    themeVariables: { primaryColor: palette.canvas, primaryTextColor: palette.ink,
      primaryBorderColor: palette.accent, lineColor: palette.muted, edgeLabelBackground: palette.canvas,
      actorBkg: palette.canvas, actorTextColor: palette.ink, actorBorder: palette.accent,
      actorLineColor: palette.muted, signalTextColor: palette.ink, signalColor: palette.muted,
      fontFamily: palette.font, fontSize: "14px" },
  });
  const stage = document.createElement("div");
  stage.className = "agent-diagram-stage";
  document.body.append(stage);
  try {
    const { svg } = await mermaid.render("agentDiagram" + ++serial, diagram, stage);
    // Mermaid gives its SVG a percentage width. Keep the layout's real dimensions so
    // the workbench can show long diagrams at reading size inside its own scroll area.
    const root = new DOMParser().parseFromString(svg, "image/svg+xml").documentElement;
    const box = root.getAttribute("viewBox")?.split(/\s+/).map(Number);
    if (box?.length === 4 && box[2] > 0 && box[3] > 0) {
      root.setAttribute("width", String(box[2]));
      root.setAttribute("height", String(box[3]));
    }
    return { svg: new XMLSerializer().serializeToString(root),
      label: root.querySelector("title")?.textContent || (diagram.includes("sequenceDiagram") ? tr("时序图", "Sequence diagram") : tr("流程图", "Flowchart")) };
  } finally {
    stage.remove();
  }
}
