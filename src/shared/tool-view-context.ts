export interface ToolViewContext {
  selection?: string;
  visibleText?: string;
}

export type ToolContextCapture = () => Promise<ToolViewContext>;

export function cleanToolViewContext(value: unknown): ToolViewContext {
  if (!value || typeof value !== "object") return {};
  const context = value as Partial<ToolViewContext>;
  const bounded = (text: unknown, limit: number) => typeof text === "string"
    ? text.slice(0, limit).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").trim()
    : "";
  const selection = bounded(context.selection, 1200);
  const visibleText = bounded(context.visibleText, 3600);
  return { ...(selection ? { selection } : {}), ...(visibleText ? { visibleText } : {}) };
}

/** This must stay self-contained for use inside a sandboxed HTML preview. */
export function captureToolViewContext(root: Element | null): ToolViewContext {
  const doc = root?.ownerDocument;
  const view = doc?.defaultView;
  if (!root || !doc || !view) return {};
  const selection = view.getSelection();
  const range = selection && !selection.isCollapsed && selection.rangeCount > 0
    && root.contains(selection.anchorNode) && root.contains(selection.focusNode)
    ? selection.getRangeAt(0)
    : null;
  const hasHighlightedPoint = !!root.querySelector("[data-tool-context-selection]");
  let selectionText = "";
  let visibleText = "";
  let highlightedText = "";
  let visited = 0;
  let paragraph = false;
  const pickText = (value: string, tight = false) => {
    const text = value.slice(0, 3600).replace(/\s+/g, " ").trim();
    if (!text || visibleText.length >= 3600) return;
    if (visibleText) visibleText += paragraph ? "\n" : tight ? " " : " · ";
    visibleText += text;
    paragraph = false;
  };
  const subtreeExcluded = ".agent-composer, .pp-ws-inline-bar, [contenteditable=true], [hidden], [inert], [aria-hidden='true'], [data-tool-context-ignore], script, style, template, textarea, option, iframe, object, defs, desc, head, title";
  const layoutBoundary = /^(article|section|details|summary|div|p|th|tr|li|h[1-6])$/i;
  const filterType = /^(search|date|datetime-local|month|week|time)$/;
  type Rect = Pick<DOMRect, "top" | "left" | "right" | "bottom">;
  const intersects = (rect: Rect, clip: Rect) => rect.right > Math.max(rect.left, clip.left)
    && rect.left < clip.right && rect.bottom > Math.max(rect.top, clip.top) && rect.top < clip.bottom;
  const textGeometry = doc.createRange();
  const scan = (node: Node, depth: number, clip: Rect, highlighted = false) => {
    if (depth > 100 || ++visited > 6000) return;
    if (visibleText.length >= 3600 && (!range || selectionText.length >= 1200)
      && (!hasHighlightedPoint || highlightedText.length >= 1200)) return;
    if (node.nodeType === 3) {
      const value = node.nodeValue ?? "";
      if (!value.trim()) return;
      textGeometry.selectNodeContents(node);
      if (!Array.from(textGeometry.getClientRects()).some(rect => intersects(rect, clip))) return;
      if (range && selectionText.length < 1200 && range.intersectsNode(node)) {
        const start = range.startContainer === node ? range.startOffset : 0;
        const end = range.endContainer === node ? range.endOffset : value.length;
        const selected = value.slice(start, Math.min(end, start + 1200));
        if (selected) selectionText += `${selectionText ? (paragraph ? "\n" : " ") : ""}${selected}`;
      }
      if (highlighted && highlightedText.length < 1200) {
        highlightedText += `${highlightedText ? " · " : ""}${value.trim().slice(0, 1200)}`;
      }
      pickText(value, true);
      return;
    }
    if (node.nodeType !== 1) return;
    const element = node as HTMLElement;
    if (element.matches(subtreeExcluded)) return;
    const style = view.getComputedStyle(element);
    if (style.display === "none" || style.visibility !== "visible" || style.opacity === "0" || style.contentVisibility === "hidden") return;
    const tag = element.localName;
    if (layoutBoundary.test(tag)) paragraph = true;
    const rect = element.getBoundingClientRect();
    const marked = highlighted || element.hasAttribute("data-tool-context-selection");
    if (element.hasAttribute("data-tool-context-selection") && intersects(rect, clip) && highlightedText.length < 1200) {
      const label = element.getAttribute("data-tool-context-selection")?.trim().slice(0, 140);
      if (label) highlightedText += `${highlightedText ? " · " : ""}${label}`;
    }
    if (tag === "input") {
      const control = element as HTMLInputElement;
      if (intersects(rect, clip) && (filterType.test(control.type) || (control.type === "text" && control.hasAttribute("data-tool-context-filter")))) {
        const label = control.getAttribute("aria-label") || control.placeholder;
        if (control.value) pickText(label ? `${label.slice(0, 140)}: ${control.value.slice(0, 200)}` : control.value.slice(0, 200));
      }
      return;
    }
    if (tag === "select") {
      const control = element as HTMLSelectElement;
      const text = Array.from(control.selectedOptions).slice(0, 6).map(option => option.label).join(", ");
      const label = control.getAttribute("aria-label");
      if (text && intersects(rect, clip)) pickText(label ? `${label.slice(0, 140)}: ${text.slice(0, 200)}` : text.slice(0, 200));
      return;
    }
    if (tag === "canvas") {
      const label = element.getAttribute("aria-label");
      if (label && intersects(rect, clip)) pickText(label.slice(0, 200));
      return;
    }
    if (tag === "details" && !(element as HTMLDetailsElement).open) {
      const summary = Array.from(element.children).find(child => child.localName === "summary");
      if (summary) scan(summary, depth + 1, clip, marked);
      return;
    }
    const scrollX = style.overflowX !== "visible";
    const scrollY = style.overflowY !== "visible";
    const innerClip = {
      top: scrollY ? Math.max(clip.top, rect.top) : clip.top,
      bottom: scrollY ? Math.min(clip.bottom, rect.bottom) : clip.bottom,
      left: scrollX ? Math.max(clip.left, rect.left) : clip.left,
      right: scrollX ? Math.min(clip.right, rect.right) : clip.right,
    };
    if (innerClip.top >= innerClip.bottom || innerClip.left >= innerClip.right) return;
    for (let child = node.firstChild; child && visited <= 6000; child = child.nextSibling) {
      scan(child, depth + 1, innerClip, marked);
    }
    if (layoutBoundary.test(tag)) paragraph = true;
  };
  scan(root, 0, { top: 0, left: 0, right: view.innerWidth, bottom: view.innerHeight });
  const selected = selectionText.trim() || highlightedText.trim();
  return {
    ...(selected ? { selection: selected.slice(0, 1200) } : {}),
    ...(visibleText.trim() ? { visibleText: visibleText.trim().slice(0, 3600) } : {}),
  };
}
