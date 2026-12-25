export interface ViewportRectLike {
  left: number;
  top: number;
  width: number;
  height: number;
}

const NON_GEOMETRY_TRANSITION_PROPS = new Set([
  "opacity",
  "color",
  "background",
  "background-color",
  "border-color",
  "border-top-color",
  "border-right-color",
  "border-bottom-color",
  "border-left-color",
  "box-shadow",
  "text-shadow",
  "outline-color",
  "fill",
  "stroke",
  "filter",
  "backdrop-filter",
  "-webkit-backdrop-filter",
  "caret-color",
  "visibility",
]);

interface AnimationTimingLike {
  iterations?: number;
}

interface AnimationLike {
  playState?: string;
  transitionProperty?: string;
  effect?: {
    getTiming?: () => AnimationTimingLike;
  } | null;
}

type ElementWithAnimations = {
  getAnimations?: () => readonly AnimationLike[];
};

interface ResizeObserverLike {
  observe(target: Element): void;
  disconnect(): void;
}

export interface BrowserViewportGeometryObserverHandle {
  /** Kick a short settle tracking burst (e.g., after tab visibility restore). */
  nudge: () => void;
  disconnect: () => void;
}

export interface ObserveBrowserViewportGeometryOptions {
  /** Max time (ms) an animation pump may keep ticking without rect movement. */
  maxBurstMs?: number;
  /** Consecutive unchanged frames (with no running geometry animation) before stopping. */
  minStableFrames?: number;
  now?: () => number;
  requestFrame?: (cb: () => void) => number;
  cancelFrame?: (id: number) => void;
  ResizeObserverCtor?: new (callback: () => void) => ResizeObserverLike;
}

export function isGeometryTransitionProperty(propertyName: string | null | undefined): boolean {
  if (!propertyName) return true;
  const normalized = propertyName.trim().toLowerCase();
  if (!normalized) return true;
  return !NON_GEOMETRY_TRANSITION_PROPS.has(normalized);
}

export function sameRoundedViewportRect(
  a: ViewportRectLike | null,
  b: ViewportRectLike | null,
): boolean {
  if (!a || !b) return false;
  return (
    Math.round(a.left) === Math.round(b.left)
    && Math.round(a.top) === Math.round(b.top)
    && Math.round(a.width) === Math.round(b.width)
    && Math.round(a.height) === Math.round(b.height)
  );
}

function readRect(el: Pick<Element, "getBoundingClientRect">): ViewportRectLike {
  const rect = el.getBoundingClientRect();
  return {
    left: rect.left,
    top: rect.top,
    width: rect.width,
    height: rect.height,
  };
}

function collectAncestors(el: Element): Element[] {
  const ancestors: Element[] = [];
  let current: Element | null = el;
  while (current) {
    ancestors.push(current);
    current = current.parentElement;
  }
  return ancestors;
}

function isAncestorOrSelf(target: EventTarget | null, el: Element): boolean {
  if (!target) return false;
  if (target === el) return true;
  const maybeNode = target as { contains?: (other: unknown) => boolean };
  if (typeof maybeNode.contains !== "function") return false;
  try {
    return maybeNode.contains(el);
  } catch {
    return false;
  }
}

export function hasRunningAncestorGeometryAnimation(el: Element): boolean {
  let current: Element | null = el;
  while (current) {
    const withAnims = current as unknown as ElementWithAnimations;
    if (typeof withAnims.getAnimations === "function") {
      let animations: readonly AnimationLike[] = [];
      try {
        animations = withAnims.getAnimations();
      } catch {
        animations = [];
      }
      for (let i = 0; i < animations.length; i += 1) {
        const anim = animations[i];
        if (!anim || anim.playState !== "running") continue;
        const timing = anim.effect?.getTiming?.();
        if (timing && timing.iterations === Number.POSITIVE_INFINITY) continue;
        if (typeof anim.transitionProperty === "string") {
          if (isGeometryTransitionProperty(anim.transitionProperty)) {
            return true;
          }
          continue;
        }
        // Keyframe CSS animations (e.g. pp-ws-fullscreen-in translateX) can shift layout/transform.
        return true;
      }
    }
    current = current.parentElement;
  }
  return false;
}

/**
 * Tracks all DOM size, position, ancestor transition/animation, scroll, and window
 * resize changes that can move or resize the native browser viewport rect.
 *
 * Observing only `ResizeObserver(viewport)` misses cases where an ancestor animates
 * its own box or transform while `.eb-viewport` keeps a fixed width (for example,
 * `.pp-ws-drawer` transitioning `width: 0 -> var(--pp-ws-sidebar-width)` while
 * `.pp-ws-sidebar` holds `min-width: var(--pp-ws-sidebar-width)`, or
 * `pp-ws-fullscreen-in` translating `translateX(12px) -> 0`).
 */
export function observeBrowserViewportGeometry(
  el: HTMLElement,
  onSync: () => void,
  options: ObserveBrowserViewportGeometryOptions = {},
): BrowserViewportGeometryObserverHandle {
  const doc = el.ownerDocument ?? (typeof document !== "undefined" ? document : null);
  const win = doc?.defaultView ?? (typeof window !== "undefined" ? window : null);
  const maxBurstMs = options.maxBurstMs ?? 1000;
  const defaultMinStableFrames = options.minStableFrames ?? 2;
  const now = options.now ?? (() => (typeof performance !== "undefined" ? performance.now() : Date.now()));
  const requestFrame = options.requestFrame
    ?? (win && typeof win.requestAnimationFrame === "function"
      ? (cb: () => void) => win.requestAnimationFrame(cb)
      : (cb: () => void) => globalThis.requestAnimationFrame(cb));
  const cancelFrame = options.cancelFrame
    ?? (win && typeof win.cancelAnimationFrame === "function"
      ? (id: number) => win.cancelAnimationFrame(id)
      : (id: number) => globalThis.cancelAnimationFrame(id));
  const ResizeObserverCtor = options.ResizeObserverCtor
    ?? (typeof ResizeObserver !== "undefined" ? ResizeObserver : undefined);

  let disposed = false;
  let pumpRafId = 0;
  let stableFrames = 0;
  let requiredStableFrames = defaultMinStableFrames;
  let burstStartedAt = 0;
  let lastRect: ViewportRectLike | null = readRect(el);

  const syncNow = () => {
    if (disposed) return;
    lastRect = readRect(el);
    onSync();
  };

  const tick = () => {
    pumpRafId = 0;
    if (disposed) return;

    const currentRect = readRect(el);
    const moved = !sameRoundedViewportRect(lastRect, currentRect);
    lastRect = currentRect;
    onSync();

    const animating = hasRunningAncestorGeometryAnimation(el);
    if (moved) {
      stableFrames = 0;
      burstStartedAt = now();
    } else if (animating && now() - burstStartedAt < maxBurstMs) {
      stableFrames = 0;
    } else {
      stableFrames += 1;
    }

    if (moved || (animating && now() - burstStartedAt < maxBurstMs) || stableFrames < requiredStableFrames) {
      pumpRafId = requestFrame(tick);
    }
  };

  const startPump = (minFrames = defaultMinStableFrames) => {
    if (disposed) return;
    burstStartedAt = now();
    stableFrames = 0;
    requiredStableFrames = Math.max(1, minFrames);
    if (pumpRafId === 0) {
      pumpRafId = requestFrame(tick);
    }
  };

  // The divider already batches changes per animation frame. Send the measured
  // viewport immediately so a shrinking native page cannot cover the divider,
  // and observe ancestors so drawer width transitions are tracked frame-by-frame.
  let ro: ResizeObserverLike | null = null;
  if (ResizeObserverCtor) {
    ro = new ResizeObserverCtor(() => {
      if (disposed) return;
      syncNow();
      if (hasRunningAncestorGeometryAnimation(el)) {
        startPump(defaultMinStableFrames);
      }
    });
    const ancestors = collectAncestors(el);
    for (let i = 0; i < ancestors.length; i += 1) {
      ro.observe(ancestors[i]!);
    }
  }

  const onTransitionStart = (event: Event) => {
    if (!isAncestorOrSelf(event.target, el)) return;
    const prop = (event as { propertyName?: string }).propertyName;
    if (!isGeometryTransitionProperty(prop)) return;
    syncNow();
    startPump(defaultMinStableFrames);
  };

  const onTransitionEnd = (event: Event) => {
    if (!isAncestorOrSelf(event.target, el)) return;
    const prop = (event as { propertyName?: string }).propertyName;
    if (!isGeometryTransitionProperty(prop)) return;
    syncNow();
    startPump(1);
  };

  const onAnimationStart = (event: Event) => {
    if (!isAncestorOrSelf(event.target, el)) return;
    syncNow();
    startPump(defaultMinStableFrames);
  };

  const onAnimationEnd = (event: Event) => {
    if (!isAncestorOrSelf(event.target, el)) return;
    syncNow();
    startPump(1);
  };

  const onScroll = (event: Event) => {
    if (!isAncestorOrSelf(event.target, el)) return;
    startPump(1);
  };

  const onWindowResize = () => {
    startPump(1);
  };

  if (doc && typeof doc.addEventListener === "function") {
    doc.addEventListener("transitionrun", onTransitionStart, true);
    doc.addEventListener("transitionstart", onTransitionStart, true);
    doc.addEventListener("transitionend", onTransitionEnd, true);
    doc.addEventListener("transitioncancel", onTransitionEnd, true);
    doc.addEventListener("animationstart", onAnimationStart, true);
    doc.addEventListener("animationend", onAnimationEnd, true);
    doc.addEventListener("animationcancel", onAnimationEnd, true);
    doc.addEventListener("scroll", onScroll, { capture: true, passive: true });
  }

  if (win && typeof win.addEventListener === "function") {
    win.addEventListener("resize", onWindowResize, { passive: true });
  }
  const visualViewport = win?.visualViewport;
  if (visualViewport && typeof visualViewport.addEventListener === "function") {
    visualViewport.addEventListener("resize", onWindowResize, { passive: true });
  }

  // Always run an initial settle burst on attach so transitions/animations that
  // started in the same commit (before listeners attached) are tracked to rest.
  startPump(defaultMinStableFrames);

  return {
    nudge: () => startPump(defaultMinStableFrames),
    disconnect: () => {
      if (disposed) return;
      disposed = true;
      if (pumpRafId !== 0) {
        cancelFrame(pumpRafId);
        pumpRafId = 0;
      }
      ro?.disconnect();
      if (doc && typeof doc.removeEventListener === "function") {
        doc.removeEventListener("transitionrun", onTransitionStart, true);
        doc.removeEventListener("transitionstart", onTransitionStart, true);
        doc.removeEventListener("transitionend", onTransitionEnd, true);
        doc.removeEventListener("transitioncancel", onTransitionEnd, true);
        doc.removeEventListener("animationstart", onAnimationStart, true);
        doc.removeEventListener("animationend", onAnimationEnd, true);
        doc.removeEventListener("animationcancel", onAnimationEnd, true);
        doc.removeEventListener("scroll", onScroll, true);
      }
      if (win && typeof win.removeEventListener === "function") {
        win.removeEventListener("resize", onWindowResize);
      }
      if (visualViewport && typeof visualViewport.removeEventListener === "function") {
        visualViewport.removeEventListener("resize", onWindowResize);
      }
    },
  };
}
