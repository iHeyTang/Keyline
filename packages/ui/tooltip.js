const DELAY_PRESETS = {
  instant: 0,
  default: 380,
  slow: 550,
};

const WARMUP_MAX_DELAY_MS = 450;
const WARMUP_WINDOW_MS = 320;
const HOVER_BRIDGE_MS = 200;

const docStates = new WeakMap();

function getDocState(doc) {
  let state = docStates.get(doc);
  if (!state) {
    state = { activeHide: null, activeWarmsPeer: false, lastClosedAt: 0 };
    docStates.set(doc, state);
  }
  return state;
}

export function resolveTooltipDelayMs(value) {
  if (value === undefined || value === null || value === "" || value === "default") {
    return DELAY_PRESETS.default;
  }
  if (value === "instant") return DELAY_PRESETS.instant;
  if (value === "slow") return DELAY_PRESETS.slow;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DELAY_PRESETS.default;
}

function isFocusVisible(target) {
  if (!target || typeof target.matches !== "function") return false;
  try {
    return target.matches(":focus-visible");
  } catch {
    return false;
  }
}

function hasExpandedPopup(anchor) {
  return Boolean(anchor.querySelector('[aria-haspopup][aria-expanded="true"]'));
}

function hasTooltipContent(tooltip) {
  return Boolean(tooltip.textContent?.trim() || tooltip.childElementCount > 0);
}

export function attachTooltip(anchor, { hoverable = false, onOpenChange } = {}) {
  const tooltip = anchor.querySelector(":scope > .keyline-tooltip");
  if (!tooltip) return () => {};

  const document = anchor.ownerDocument;
  const viewport = document.defaultView;
  const docState = getDocState(document);
  const listeners = new AbortController();
  const { signal } = listeners;
  const viewportInset = 8;
  const clippingParents = [];
  const ResizeObserverCtor = viewport?.ResizeObserver ?? globalThis.ResizeObserver;
  let resize = null;
  let activeListeners = null;
  const supportsPopover = typeof tooltip.showPopover === "function" && typeof tooltip.hidePopover === "function";

  if (supportsPopover && !tooltip.hasAttribute("popover")) {
    tooltip.setAttribute("popover", "manual");
  }

  let hovered = false;
  let focused = isFocusVisible(document.activeElement) && anchor.contains(document.activeElement);
  let dismissed = false;
  let openTimer = null;
  let closeTimer = null;

  function cancelClose() {
    if (closeTimer !== null) {
      viewport.clearTimeout(closeTimer);
      closeTimer = null;
    }
  }

  function cancelTimer() {
    if (openTimer !== null) {
      viewport.clearTimeout(openTimer);
      openTimer = null;
    }
  }

  function isVisible() {
    return anchor.hasAttribute("data-tooltip-visible");
  }

  function isPopoverOpen() {
    if (!supportsPopover) return false;
    try {
      return tooltip.matches(":popover-open");
    } catch {
      return false;
    }
  }

  function hideNow({ recordWarmup = false } = {}) {
    cancelTimer();
    cancelClose();
    const wasVisible = isVisible();
    if (!wasVisible) return;

    const delayMs = resolveTooltipDelayMs(anchor.dataset.tooltipDelay);
    anchor.removeAttribute("data-tooltip-visible");
    onOpenChange?.(false);
    if (supportsPopover) {
      try {
        if (isPopoverOpen()) tooltip.hidePopover();
      } catch {
        // Ignore if element is already disconnected or closed.
      }
    }
    resize?.disconnect();
    activeListeners?.abort();
    activeListeners = null;
    clippingParents.length = 0;

    if (docState.activeHide === hideFromPeer) {
      docState.activeHide = null;
      docState.activeWarmsPeer = false;
    }
    if (recordWarmup && delayMs > 0 && delayMs <= WARMUP_MAX_DELAY_MS) {
      docState.lastClosedAt = Date.now();
    }
  }

  function hideFromPeer() {
    hovered = false;
    focused = false;
    hideNow({ recordWarmup: false });
  }

  function sideReference() {
    return anchor.closest?.("[data-tooltip-reference]") ?? null;
  }

  function placementReference() {
    return anchor.dataset.placement === "right" ? sideReference() : null;
  }

  function resolveHorizontalFallback(rect, hint, gap, minX, maxX) {
    const tryTarget = (candidate) => {
      if (!candidate) return null;
      const spaceLeft = candidate.left - gap - minX;
      const spaceRight = maxX - (candidate.right + gap);
      const canLeft = hint.width <= spaceLeft;
      const canRight = hint.width <= spaceRight;
      if (!canLeft && !canRight) return null;
      const side = canRight && (!canLeft || spaceRight >= spaceLeft) ? "right" : "left";
      return {
        side,
        x: side === "right" ? candidate.right + gap : candidate.left - gap - hint.width,
        y: rect.top + (rect.height - hint.height) / 2,
      };
    };
    return tryTarget(sideReference()?.getBoundingClientRect()) ?? tryTarget(rect);
  }

  function position() {
    if (anchor.hidden || !isVisible()) return;
    const rect = anchor.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) {
      hideNow({ recordWarmup: false });
      return;
    }

    const bounds = document.documentElement;
    const computedAnchor = viewport.getComputedStyle(anchor);
    const gap = Number.parseFloat(computedAnchor.getPropertyValue("--keyline-tooltip-gap")) || 5;
    const useTopLayer = supportsPopover && isPopoverOpen();

    if (useTopLayer) {
      if (
        rect.bottom <= 0 || rect.top >= bounds.clientHeight
        || rect.right <= 0 || rect.left >= bounds.clientWidth
      ) {
        hideNow({ recordWarmup: false });
        return;
      }
      for (const parent of clippingParents) {
        const pr = parent.getBoundingClientRect();
        if (
          rect.bottom <= pr.top || rect.top >= pr.bottom
          || rect.right <= pr.left || rect.left >= pr.right
        ) {
          hideNow({ recordWarmup: false });
          return;
        }
      }

      const minX = viewportInset;
      const maxX = Math.max(minX, bounds.clientWidth - viewportInset);
      tooltip.style.setProperty("--keyline-tooltip-available-width", `${Math.max(0, maxX - minX)}px`);
      const hint = tooltip.getBoundingClientRect();
      // A wider reference can keep the hint clear of the whole row. Only the trigger controls visibility.
      const target = placementReference()?.getBoundingClientRect() ?? rect;
      const fitsRight = target.right + gap + hint.width <= maxX;
      const fitsLeft = target.left - gap - hint.width >= minX;
      let x, y;
      if (anchor.dataset.placement === "right" && (fitsRight || fitsLeft)) {
        anchor.dataset.tooltipSide = fitsRight ? "right" : "left";
        x = fitsRight ? target.right + gap : target.left - gap - hint.width;
        // Keep controls under the pointer when switching between lists of different heights.
        y = hoverable && tooltip.matches(":hover, :focus-within")
          ? hint.top
          : target.top + (target.height - hint.height) / 2;
      } else {
        const fitsAbove = target.top >= hint.height + gap + viewportInset;
        const fitsBelow = bounds.clientHeight - target.bottom >= hint.height + gap + viewportInset;
        const horizontalFallback = !fitsAbove && !fitsBelow && anchor.dataset.placement !== "right"
          ? resolveHorizontalFallback(rect, hint, gap, minX, maxX)
          : null;
        if (horizontalFallback) {
          anchor.dataset.tooltipSide = horizontalFallback.side;
          x = horizontalFallback.x;
          y = horizontalFallback.y;
        } else {
          const above = anchor.dataset.placement === "up" ? fitsAbove || !fitsBelow : !fitsBelow && fitsAbove;
          anchor.dataset.tooltipSide = above ? "up" : "down";
          x = target.left + (target.width - hint.width) / 2;
          y = above ? target.top - hint.height - gap : target.bottom + gap;
        }
      }
      const clampedX = Math.max(minX, Math.min(x, maxX - hint.width));
      const verticalInset = Math.min(viewportInset, Math.max(0, (bounds.clientHeight - hint.height) / 2));
      const maxY = Math.max(verticalInset, bounds.clientHeight - hint.height - verticalInset);
      const clampedY = Math.max(verticalInset, Math.min(y, maxY));

      tooltip.style.setProperty("--keyline-tooltip-x", `${clampedX}px`);
      tooltip.style.setProperty("--keyline-tooltip-y", `${clampedY}px`);
      return;
    }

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
    const fitsAbove = rect.top >= hint.height + gap + viewportInset;
    const fitsBelow = bounds.clientHeight - rect.bottom >= hint.height + gap + viewportInset;
    const horizontalFallback = !fitsAbove && !fitsBelow
      ? resolveHorizontalFallback(rect, hint, gap, minX, maxX)
      : null;
    if (horizontalFallback) {
      const clampedX = Math.max(minX, Math.min(horizontalFallback.x, maxX - hint.width));
      const verticalInset = Math.min(viewportInset, Math.max(0, (bounds.clientHeight - hint.height) / 2));
      const maxY = Math.max(verticalInset, bounds.clientHeight - hint.height - verticalInset);
      const clampedY = Math.max(verticalInset, Math.min(horizontalFallback.y, maxY));
      anchor.dataset.tooltipSide = horizontalFallback.side;
      tooltip.style.setProperty("--keyline-tooltip-x", `${clampedX - rect.left}px`);
      tooltip.style.setProperty("--keyline-tooltip-y", `${clampedY - rect.top}px`);
      return;
    }
    const above = anchor.dataset.placement === "up" ? fitsAbove || !fitsBelow : !fitsBelow && fitsAbove;
    const center = rect.left + (rect.width - hint.width) / 2;
    const clamped = Math.max(minX, Math.min(center, maxX - hint.width));
    anchor.dataset.tooltipSide = above ? "up" : "down";
    tooltip.style.setProperty("--keyline-tooltip-x", `${clamped - rect.left}px`);
    tooltip.style.removeProperty("--keyline-tooltip-y");
  }

  function showNow() {
    cancelTimer();
    if (dismissed || anchor.hidden || !anchor.isConnected || !hasTooltipContent(tooltip) || hasExpandedPopup(anchor)) {
      return;
    }
    if (isVisible()) {
      position();
      return;
    }

    if (docState.activeHide && docState.activeHide !== hideFromPeer) {
      docState.activeHide();
    }
    const delayMs = resolveTooltipDelayMs(anchor.dataset.tooltipDelay);
    docState.activeHide = hideFromPeer;
    docState.activeWarmsPeer = delayMs > 0 && delayMs <= WARMUP_MAX_DELAY_MS;

    anchor.setAttribute("data-tooltip-visible", "");
    onOpenChange?.(true);
    if (supportsPopover) {
      try {
        if (!isPopoverOpen()) tooltip.showPopover();
      } catch {
        // Fall back to absolute positioning if showPopover fails.
      }
    }

    if (!resize && ResizeObserverCtor) {
      resize = new ResizeObserverCtor(position);
    }
    resize?.disconnect();
    clippingParents.length = 0;
    for (let parent = anchor.parentElement; parent; parent = parent.parentElement) {
      const style = viewport.getComputedStyle(parent);
      if (style.overflowX === "visible" && style.overflowY === "visible") continue;
      clippingParents.push(parent);
      resize?.observe(parent);
    }
    resize?.observe(anchor);
    resize?.observe(tooltip);
    const reference = sideReference();
    if (reference) resize?.observe(reference);

    activeListeners?.abort();
    activeListeners = new AbortController();
    const activeSignal = activeListeners.signal;
    document.addEventListener("keydown", (event) => {
      if (
        event.key !== "Escape" || event.defaultPrevented || event.isComposing || event.repeat
        || anchor.hidden || !isVisible()
      ) return;
      const dialog = event.target?.closest?.("dialog[open]");
      if (anchor.getClientRects().length === 0 || (dialog && !dialog.contains(anchor))) return;
      dismissed = true;
      hideNow({ recordWarmup: false });
      event.preventDefault();
      event.stopPropagation();
    }, { signal: activeSignal });
    viewport.addEventListener("resize", position, { signal: activeSignal, passive: true });
    viewport.addEventListener("scroll", position, { signal: activeSignal, capture: true, passive: true });
    viewport.addEventListener("blur", () => {
      hovered = false;
      focused = false;
      hideNow({ recordWarmup: false });
    }, { signal: activeSignal });

    position();
  }

  function scheduleShow() {
    if (dismissed || anchor.hidden || !hasTooltipContent(tooltip) || hasExpandedPopup(anchor)) return;
    if (isVisible()) {
      position();
      return;
    }

    const baseDelay = resolveTooltipDelayMs(anchor.dataset.tooltipDelay);
    const warmedUp = baseDelay > 0
      && baseDelay <= WARMUP_MAX_DELAY_MS
      && (docState.activeWarmsPeer || Date.now() - docState.lastClosedAt <= WARMUP_WINDOW_MS);
    // A diagonal move toward preview controls can briefly cross a neighboring row.
    const peerDelay = hoverable && docState.activeHide ? Math.min(baseDelay, HOVER_BRIDGE_MS) : 0;
    const effectiveDelay = warmedUp ? peerDelay : baseDelay;

    if (effectiveDelay <= 0) {
      showNow();
      return;
    }

    cancelTimer();
    openTimer = viewport.setTimeout(() => {
      openTimer = null;
      if ((hovered || focused) && !dismissed) {
        showNow();
      }
    }, effectiveDelay);
  }

  anchor.addEventListener("pointerenter", (event) => {
    if (event.pointerType === "touch") return;
    cancelClose();
    hovered = true;
    dismissed = false;
    scheduleShow();
  }, { signal });

  anchor.addEventListener("pointerleave", () => {
    hovered = false;
    cancelTimer();
    if (hoverable && isVisible() && !focused) {
      closeTimer = viewport.setTimeout(() => hideNow({ recordWarmup: true }), HOVER_BRIDGE_MS);
    } else if (!focused) {
      hideNow({ recordWarmup: true });
    }
  }, { signal });

  anchor.addEventListener("pointerdown", (event) => {
    if (hoverable && tooltip.contains(event.target)) return;
    cancelTimer();
    const opensPopup = Boolean(anchor.querySelector("[aria-haspopup]"));
    if (hoverable || opensPopup || event.button === 2 || !isVisible()) {
      dismissed = true;
      hideNow({ recordWarmup: false });
    }
  }, { signal });

  anchor.addEventListener("click", (event) => {
    if (hoverable && tooltip.contains(event.target)) return;
    const opensPopup = Boolean(anchor.querySelector("[aria-haspopup]"));
    if (!opensPopup) return;
    cancelTimer();
    dismissed = true;
    hideNow({ recordWarmup: false });
  }, { signal });

  anchor.addEventListener("contextmenu", () => {
    cancelTimer();
    dismissed = true;
    hideNow({ recordWarmup: false });
  }, { signal });

  anchor.addEventListener("focusin", (event) => {
    if (!isFocusVisible(event.target)) return;
    cancelClose();
    focused = true;
    dismissed = false;
    showNow();
  }, { signal });

  anchor.addEventListener("focusout", (event) => {
    focused = anchor.contains(event.relatedTarget) && isFocusVisible(event.relatedTarget);
    if (!focused && !hovered) {
      hideNow({ recordWarmup: false });
    }
  }, { signal });

  if (focused) showNow();

  return () => {
    listeners.abort();
    activeListeners?.abort();
    activeListeners = null;
    hideNow({ recordWarmup: false });
    delete anchor.dataset.tooltipSide;
    tooltip.style.removeProperty("--keyline-tooltip-available-width");
    tooltip.style.removeProperty("--keyline-tooltip-x");
    tooltip.style.removeProperty("--keyline-tooltip-y");
  };
}
