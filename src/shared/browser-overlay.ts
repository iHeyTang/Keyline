export interface RectLike {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export interface OverlayNodeLike {
  tagName: string;
  offsetParent?: unknown;
  getAttribute(name: string): string | null;
  getBoundingClientRect(): RectLike;
}

export const BROWSER_OVERLAY_SELECTOR =
  'dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"], .pp-org-popover, .pp-ws-collapse-hint';

export const BROWSER_OVERLAY_WATCH_SELECTOR =
  'dialog, [role="dialog"], [role="alertdialog"], [aria-modal="true"], .pp-org-popover, .pp-ws-collapse-hint';

export function rectsIntersect(a: RectLike, b: RectLike): boolean {
  if (a.width <= 0 || a.height <= 0 || b.width <= 0 || b.height <= 0) {
    return false;
  }
  return a.right > b.left && a.left < b.right && a.bottom > b.top && a.top < b.bottom;
}

export function isTrueModalOverlay(node: Pick<OverlayNodeLike, "tagName" | "getAttribute">): boolean {
  if (node.tagName === "DIALOG") return true;
  const role = node.getAttribute("role");
  if (role === "alertdialog") return true;
  return node.getAttribute("aria-modal") === "true";
}

export function isOverlayNodeVisible(
  node: OverlayNodeLike,
  getPosition: (el: OverlayNodeLike) => string,
): boolean {
  if (node.tagName !== "DIALOG" && node.offsetParent === null && getPosition(node) !== "fixed") {
    return false;
  }
  const rect = node.getBoundingClientRect();
  return rect.width > 10 && rect.height > 10;
}

/**
 * Returns true only when a visible modal/dialog/popover genuinely blocks the
 * native browser viewport:
 * - True window modals (`<dialog open>`, `role="alertdialog"`, `aria-modal="true"`)
 *   always occlude because their backdrop covers the full window and blocks interaction.
 * - Non-modal floating popovers (`role="dialog"` without `aria-modal="true"`,
 *   `.pp-org-popover`) only occlude when their bounding box actually intersects
 *   the browser viewport rect, so popovers on the far side of the window never
 *   blank out the built-in browser.
 */
export function hasOverlappingBrowserOverlayFromNodes(
  nodes: Iterable<OverlayNodeLike>,
  viewportRect: RectLike | null,
  getPosition: (el: OverlayNodeLike) => string,
): boolean {
  const hasViewport = Boolean(viewportRect && viewportRect.width >= 4 && viewportRect.height >= 4);
  for (const node of nodes) {
    if (!isOverlayNodeVisible(node, getPosition)) continue;
    if (isTrueModalOverlay(node)) return true;
    if (hasViewport && viewportRect && rectsIntersect(node.getBoundingClientRect(), viewportRect)) {
      return true;
    }
  }
  return false;
}

export function hasOverlappingBrowserOverlay(
  viewportEl: HTMLElement | null,
  doc: Document = document,
): boolean {
  const nodes = doc.querySelectorAll(BROWSER_OVERLAY_SELECTOR);
  if (nodes.length === 0) return false;
  const viewportRect = viewportEl ? viewportEl.getBoundingClientRect() : null;
  return hasOverlappingBrowserOverlayFromNodes(
    Array.from(nodes) as unknown as OverlayNodeLike[],
    viewportRect,
    (el) => getComputedStyle(el as unknown as Element).position,
  );
}
