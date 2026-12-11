import { createElement, useId, useLayoutEffect, useRef } from "react";
import { attachTooltip } from "./tooltip.js";

export function Tooltip({ content, renderAnchor, placement = "down", delay = "default", className }) {
  const root = useRef(null);
  const id = useId();
  const hasContent = content != null && content !== false && content !== "";

  useLayoutEffect(() => {
    if (!hasContent || !root.current) return undefined;
    return attachTooltip(root.current);
  }, [hasContent]);

  if (!hasContent) {
    return renderAnchor({});
  }

  return createElement(
    "span",
    {
      ref: root,
      className: className ? `keyline-tooltip-anchor ${className}` : "keyline-tooltip-anchor",
      "data-placement": placement,
      "data-tooltip-delay": typeof delay === "number" ? String(delay) : delay,
    },
    renderAnchor({ "aria-describedby": id }),
    createElement("span", { id, className: "keyline-tooltip", role: "tooltip", popover: "manual" }, content),
  );
}
