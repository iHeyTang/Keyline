import type { TaskProject } from "../../packages/agent/protocol.ts";
import { normalizeProjectColor } from "./project-editor-model.ts";
import "./task-project-label.css";

export function TaskProjectLabel({ project }: { project: Pick<TaskProject, "name" | "color"> }) {
  return (
    <span className="task-project-label" title={project.name}>
      <span className="task-project-swatch" aria-hidden="true" style={{ backgroundColor: normalizeProjectColor(project.color) }} />
      <span className="task-project-name">{project.name}</span>
    </span>
  );
}
