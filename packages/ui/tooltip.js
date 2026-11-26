export function attachTooltip(anchor) {
  const tooltip = anchor.querySelector(":scope > .keyline-tooltip");
  if (!tooltip) return () => {};

  const document = anchor.ownerDocument;
  const viewport = document.defaultView;
  const listeners = new AbortController();
  const { signal } = listeners;
  const viewportInset = 8;
  const clippingParents = [];
  const resize = new ResizeObserver(position);
  let hovered = false;
  let focused = anchor.matches(":focus-within");
  let dismissed = false;

  function position() {
    if (anchor.hidden || !anchor.hasAttribute("data-tooltip-visible")) return;
    const { top, bottom, left, width } = anchor.getBoundingClientRect();
    const bounds = document.documentElement;
    let minX = 0;
    let maxX = bounds.clientWidth;
    for (const parent of clippingParents) {
      const start = parent.getBoundingClientRect().left + parent.clientLeft;
      minX = Math.max(minX, start);
      maxX = Math.min(maxX, start + parent.clientWidth);
    }
    minX += viewportInset;
    maxX -= viewportInset;
    tooltip.style.setProperty("--keyline-tooltip-available-width", `${Math.max(0, maxX - minX)}px`);
    const hint = tooltip.getBoundingClientRect();
    const fitsAbove = top >= hint.height + viewportInset;
    const fitsBelow = bounds.clientHeight - bottom >= hint.height + viewportInset;
    const above = anchor.dataset.placement === "up" ? fitsAbove || !fitsBelow : !fitsBelow && fitsAbove;
    const center = left + (width - hint.width) / 2;
    const clamped = Math.max(minX, Math.min(center, maxX - hint.width));
    anchor.dataset.tooltipSide = above ? "up" : "down";
    tooltip.style.setProperty("--keyline-tooltip-x", `${clamped - left}px`);
  }

  function update() {
    const visible = (hovered || focused) && !dismissed;
    if (visible === anchor.hasAttribute("data-tooltip-visible")) return;
    anchor.toggleAttribute("data-tooltip-visible", visible);
    resize.disconnect();
    clippingParents.length = 0;
    if (!visible) return;

    for (let parent = anchor.parentElement; parent; parent = parent.parentElement) {
      if (viewport.getComputedStyle(parent).overflowX === "visible") continue;
      clippingParents.push(parent);
      resize.observe(parent);
    }
    resize.observe(anchor);
    resize.observe(tooltip);
    position();
  }

  anchor.addEventListener("pointerenter", (event) => {
    if (event.pointerType === "touch") return;
    hovered = true;
    dismissed = false;
    update();
  }, { signal });
  anchor.addEventListener("pointerleave", () => {
    hovered = false;
    update();
  }, { signal });
  anchor.addEventListener("focusin", () => {
    focused = true;
    dismissed = false;
    update();
  }, { signal });
  anchor.addEventListener("focusout", (event) => {
    focused = anchor.contains(event.relatedTarget);
    update();
  }, { signal });
  document.addEventListener("keydown", (event) => {
    const dialog = event.target?.closest?.("dialog[open]");
    if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || event.repeat
        || anchor.hidden || !anchor.hasAttribute("data-tooltip-visible")
        || anchor.getClientRects().length === 0 || (dialog && !dialog.contains(anchor))) return;
    dismissed = true;
    update();
    event.preventDefault();
    event.stopPropagation();
  }, { signal });
  viewport.addEventListener("resize", position, { signal });
  viewport.addEventListener("scroll", position, { signal, capture: true });
  update();

  return () => {
    listeners.abort();
    resize.disconnect();
    delete anchor.dataset.tooltipVisible;
    delete anchor.dataset.tooltipSide;
    tooltip.style.removeProperty("--keyline-tooltip-available-width");
    tooltip.style.removeProperty("--keyline-tooltip-x");
  };
}
