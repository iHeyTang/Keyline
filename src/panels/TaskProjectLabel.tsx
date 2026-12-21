import type { CSSProperties } from "react";
import type { TaskProject } from "../../packages/agent/protocol.ts";
import { normalizeProjectColor } from "./project-editor-model.ts";
import "./task-project-label.css";

export function TaskProjectLabel({ project }: { project: Pick<TaskProject, "name" | "color"> }) {
  return (
    <span
      className="task-project-label"
      style={{ "--task-project-color": normalizeProjectColor(project.color) } as CSSProperties}
    >
      {project.name}
    </span>
  );
}
