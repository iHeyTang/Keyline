import type { CSSProperties } from "react";
import type { TaskProject } from "../../packages/agent/protocol.ts";
import { normalizeProjectColor } from "./project-editor-model.ts";
import "./task-project-label.css";

type ProjectLabelProps = { project: Pick<TaskProject, "name" | "color"> };

function projectColorStyle(project: ProjectLabelProps["project"]) {
  return { "--task-project-color": normalizeProjectColor(project.color) } as CSSProperties;
}

export function TaskProjectLabel({ project }: ProjectLabelProps) {
  return (
    <span className="task-project-label" style={projectColorStyle(project)}>
      {project.name}
    </span>
  );
}

export function TaskProjectHeading({ project }: ProjectLabelProps) {
  return (
    <strong className="task-project-heading" style={projectColorStyle(project)}>
      <svg aria-hidden="true" width="18" height="18" viewBox="0 0 20 20" fill="currentColor">
        <path opacity=".18" d="M2 6h16v8.5a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2Z" />
        <path fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round"
          d="M2 5.5a2 2 0 0 1 2-2h3.4L9.8 6H16a2 2 0 0 1 2 2v6.5a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2ZM2 7h8" />
      </svg>
      {project.name}
    </strong>
  );
}
