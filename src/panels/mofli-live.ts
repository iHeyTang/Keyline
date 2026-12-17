import {
  clamp,
  composeAttachments,
  type Activity,
  type Mood,
  type PetConfig,
  type PetRegistry,
} from "@mofli/core";
import { tr } from "../shared/i18n.ts";
import { createMofliRenderer } from "./mofli-renderer";

export interface MountMofliPetOptions {
  container: HTMLElement;
  registry: PetRegistry;
  config: PetConfig;
  interactive: boolean;
  /**
   * "canvas" renders WebGL2 tactile materials synchronously onto hoisted HTML <canvas>
   * layers (immune to macOS WKWebView's <foreignObject><canvas> bug and free of
   * SVG <image> async PNG decode flickering).
   */
  surfaceMode?: "canvas" | "none";
  ariaLabel?: string;
  /** Optional wider container (or window) to track cursor gaze from outside the SVG bounds. */
  gazeTarget?: HTMLElement | Window | null;
  /** True when mounted in the always-on-top standalone Desktop Pet window (stays alive when unfocused). */
  alwaysOnTopWindow?: boolean;
  gazeRadius?: number;
  /** Invoked when user taps/pokes the pet without dragging. */
  onTap?: () => void;
  /** Invoked on double click (e.g. desktop pet opens quick mini chat). */
  onDoubleClick?: () => void;
  /**
   * Optional custom drag handoff (used by Desktop Pet to invoke native window dragging
   * when pointer movement exceeds drag threshold instead of elastic body stretching).
   */
  onWindowDragStart?: () => void;
}

export interface MountedMofliPet {
  setActivity(value: Activity): void;
  setMood(value: Mood): void;
  setPose(pose: Record<string, number>): void;
  setChoreography(activity: Activity, mood: Mood, stateIndex: number): void;
  setGazeTarget(target: HTMLElement | Window | null): void;
  setAriaLabel(label: string): void;
  nudgeTap(): void;
  destroy(): void;
}

export function hasTactileMaterial(config: PetConfig): boolean {
  const material = config.skin.variants?.material;
  return Boolean(material && material !== "matte");
}

export function mountMofliPet(options: MountMofliPetOptions): MountedMofliPet {
  const {
    container,
    registry,
    config,
    interactive,
    surfaceMode = "canvas",
    ariaLabel,
    gazeTarget,
    alwaysOnTopWindow = false,
    gazeRadius = 280,
    onTap,
    onDoubleClick,
    onWindowDragStart,
  } = options;

  const resolved = registry.resolve(config);
  const engine = resolved.engine;
  const instances = resolved.instances;
  const renderer = createMofliRenderer(container, { surfaceMode });
  const svg = renderer.svg;
  // Adaptive frame pacing (100% silky active motion, cool ambient idle, never uncapped 120Hz):
  // - Active interaction / busy scene: ~60fps (16ms)
  // - Calm ambient breathing: ~30fps (33ms)
  // - Unfocused in-window interactive companion: ~12fps (84ms)
  const activeFrameMs = 16;
  const idleFrameMs = 33;
  const unfocusedFrameMs = 84;
  const INTERACTION_BOOST_MS = 1600;

  if (interactive) {
    svg.setAttribute("role", "button");
    svg.setAttribute("tabindex", "0");
    svg.setAttribute(
      "aria-label",
      ariaLabel || tr("{name}，点击可互动", "{name}, click to interact", { name: engine.getSkin().name }),
    );
    svg.style.width = "100%";
    svg.style.height = "100%";
    svg.style.touchAction = "none";
    svg.style.display = "block";
    svg.style.cursor = onWindowDragStart ? "grab" : "pointer";
    svg.style.overflow = "visible";
  } else {
    svg.removeAttribute("tabindex");
    svg.removeAttribute("role");
    svg.setAttribute("aria-hidden", "true");
    svg.style.width = "100%";
    svg.style.height = "100%";
    svg.style.display = "block";
    svg.style.overflow = "visible";
    svg.style.pointerEvents = "none";
  }

  let dead = false;
  let time = 0;
  let lastTickMs = 0;
  let lastDrawMs = -Infinity;
  let lastInteractionMs = 0;
  let currentActivity: Activity = "idle";
  let raf = 0;
  let pointer: number | null = null;
  let start = { x: 0, y: 0 };
  let moved = false;
  let handedOffDrag = false;
  let dragTarget = { x: 0, y: 0 };
  let dragCurrent = { x: 0, y: 0 };

  let isDocVisible = typeof document === "undefined" ? true : !document.hidden;
  let isIntersecting = true;
  let isWindowFocused = typeof document === "undefined" || typeof document.hasFocus !== "function"
    ? true
    : document.hasFocus();

  const media = matchMedia("(prefers-reduced-motion: reduce)");

  // Cached SVG screen rect for gaze calculations (avoids forced getBoundingClientRect on every pointermove)
  let cachedGazeRect: DOMRect | null = null;
  let cachedGazeRectAt = 0;
  let pendingGaze: { clientX: number; clientY: number; radius: number | null } | null = null;

  const invalidateGazeRect = () => {
    cachedGazeRect = null;
    cachedGazeRectAt = 0;
  };

  const readGazeRect = (nowMs: number): DOMRect => {
    if (cachedGazeRect && nowMs - cachedGazeRectAt < 250) {
      return cachedGazeRect;
    }
    const next = svg.getBoundingClientRect();
    cachedGazeRect = next;
    cachedGazeRectAt = nowMs;
    return next;
  };

  const applyLook = (clientX: number, clientY: number, radius: number | null, nowMs: number) => {
    const box = readGazeRect(nowMs);
    if (!box.width || !box.height) return;
    let lx: number;
    let ly: number;
    if (radius && radius > 0) {
      const cx = box.left + box.width / 2;
      const cy = box.top + box.height / 2;
      lx = clamp((clientX - cx) / radius);
      ly = clamp((clientY - cy) / radius);
    } else {
      lx = clamp(((clientX - box.left) / box.width) * 2 - 1);
      ly = clamp(((clientY - box.top) / box.height) * 2 - 1);
    }
    engine.handle({ type: "look", value: { x: lx, y: ly } }, time);
  };

  const drawNow = (nowMs = performance.now()) => {
    if (dead) return;
    lastDrawMs = nowMs;
    const reduced = media.matches;
    renderer.render(
      composeAttachments(
        engine.sample(time, reduced),
        instances,
        reduced ? 0 : time,
      ),
    );
  };

  const shouldAnimate = (): boolean => {
    if (dead || media.matches || !isDocVisible || !isIntersecting) return false;
    if (!alwaysOnTopWindow && !interactive && !isWindowFocused) return false;
    return true;
  };

  const resolveMinFrameMs = (nowMs: number): number => {
    if (!alwaysOnTopWindow && !isWindowFocused) return unfocusedFrameMs;
    const interacting = pointer !== null || nowMs - lastInteractionMs < INTERACTION_BOOST_MS;
    if (interacting || currentActivity !== "idle") return activeFrameMs;
    return idleFrameMs;
  };

  const stopLoop = () => {
    if (raf !== 0) {
      cancelAnimationFrame(raf);
      raf = 0;
    }
    lastTickMs = 0;
  };

  const ensureLoop = () => {
    if (dead || raf !== 0 || !shouldAnimate()) return;
    lastTickMs = 0;
    raf = requestAnimationFrame(tick);
  };

  const syncLoopState = (drawOnPause = false) => {
    if (shouldAnimate()) {
      ensureLoop();
    } else {
      stopLoop();
      if (drawOnPause && !dead && isDocVisible && isIntersecting) {
        drawNow();
      }
    }
  };

  const tick = (ms: number) => {
    raf = 0;
    if (!shouldAnimate()) {
      lastTickMs = 0;
      return;
    }
    const dt = lastTickMs ? Math.min((ms - lastTickMs) / 1000, 0.05) : 0;
    lastTickMs = ms;
    time += dt;
    if (pendingGaze) {
      const gaze = pendingGaze;
      pendingGaze = null;
      applyLook(gaze.clientX, gaze.clientY, gaze.radius, ms);
    }
    const k = 1 - Math.exp(-18 * dt);
    dragCurrent = {
      x: dragCurrent.x + (dragTarget.x - dragCurrent.x) * k,
      y: dragCurrent.y + (dragTarget.y - dragCurrent.y) * k,
    };
    engine.handle({ type: "drag", value: dragCurrent }, time);
    if (ms - lastDrawMs >= resolveMinFrameMs(ms)) {
      drawNow(ms);
    }
    raf = requestAnimationFrame(tick);
  };

  const abort = new AbortController();
  const signal = abort.signal;

  if (typeof document !== "undefined") {
    document.addEventListener(
      "visibilitychange",
      () => {
        isDocVisible = !document.hidden;
        if (isDocVisible) invalidateGazeRect();
        syncLoopState(false);
      },
      { signal },
    );
  }
  window.addEventListener(
    "focus",
    () => {
      isWindowFocused = true;
      invalidateGazeRect();
      syncLoopState(false);
    },
    { signal },
  );
  window.addEventListener(
    "blur",
    () => {
      isWindowFocused = false;
      syncLoopState(false);
    },
    { signal },
  );
  window.addEventListener("resize", invalidateGazeRect, { signal, passive: true });
  media.addEventListener?.("change", () => syncLoopState(true), { signal });

  let intersectionObserver: IntersectionObserver | null = null;
  if (typeof IntersectionObserver !== "undefined") {
    intersectionObserver = new IntersectionObserver(
      (entries) => {
        const entry = entries[entries.length - 1];
        if (!entry) return;
        const nextVisible = entry.isIntersecting;
        if (nextVisible === isIntersecting) return;
        isIntersecting = nextVisible;
        if (nextVisible) invalidateGazeRect();
        syncLoopState(false);
      },
      { rootMargin: "48px" },
    );
    intersectionObserver.observe(container);
  }

  const scheduleGazeFromClient = (clientX: number, clientY: number, radius: number | null) => {
    const nowMs = performance.now();
    lastInteractionMs = nowMs;
    pendingGaze = { clientX, clientY, radius };
    if (media.matches) {
      applyLook(clientX, clientY, radius, nowMs);
      pendingGaze = null;
      drawNow(nowMs);
    } else {
      ensureLoop();
    }
  };

  let activeGazeTarget: HTMLElement | Window | null = null;
  let gazeAbort: AbortController | null = null;

  const bindGazeTarget = (nextTarget: HTMLElement | Window | null) => {
    if (dead || activeGazeTarget === nextTarget) return;
    gazeAbort?.abort();
    gazeAbort = null;
    activeGazeTarget = nextTarget;
    if (!nextTarget) return;
    gazeAbort = new AbortController();
    const gazeSignal = gazeAbort.signal;
    const onGlobalMove = (e: Event) => {
      const pe = e as PointerEvent;
      if (pointer !== null || !isIntersecting || !isDocVisible) return;
      if (pe.target instanceof Node && svg.contains(pe.target)) return;
      scheduleGazeFromClient(pe.clientX, pe.clientY, gazeRadius);
    };
    const onGlobalLeave = () => {
      if (pointer === null) {
        pendingGaze = null;
        engine.handle({ type: "hover", value: false }, time);
      }
    };
    nextTarget.addEventListener("pointermove", onGlobalMove, { signal: gazeSignal, passive: true });
    nextTarget.addEventListener("pointerleave", onGlobalLeave, { signal: gazeSignal });
  };

  if (interactive) {
    svg.addEventListener(
      "pointermove",
      (e) => {
        const nowMs = performance.now();
        lastInteractionMs = nowMs;
        if (pointer === e.pointerId) {
          applyLook(e.clientX, e.clientY, null, nowMs);
          const dist = Math.hypot(e.clientX - start.x, e.clientY - start.y);
          if (dist > 6) moved = true;
          if (onWindowDragStart && moved && !handedOffDrag) {
            handedOffDrag = true;
            pointer = null;
            engine.handle({ type: "press", value: false }, time);
            dragTarget = { x: 0, y: 0 };
            try {
              if (svg.hasPointerCapture(e.pointerId)) {
                svg.releasePointerCapture(e.pointerId);
              }
            } catch {
              // ignore
            }
            onWindowDragStart();
            return;
          }
          if (!onWindowDragStart) {
            const box = readGazeRect(nowMs);
            if (box.width > 0 && box.height > 0) {
              dragTarget = {
                x: clamp(((e.clientX - start.x) / box.width) * 3),
                y: clamp(((e.clientY - start.y) / box.height) * 3),
              };
            }
          }
        } else {
          scheduleGazeFromClient(e.clientX, e.clientY, null);
        }
      },
      { signal },
    );

    svg.addEventListener(
      "pointerdown",
      (e) => {
        if (pointer !== null || e.button !== 0) return;
        pointer = e.pointerId;
        lastInteractionMs = performance.now();
        invalidateGazeRect();
        start = { x: e.clientX, y: e.clientY };
        moved = false;
        handedOffDrag = false;
        try {
          svg.setPointerCapture(pointer);
        } catch {
          // ignore
        }
        engine.handle({ type: "press", value: true }, time);
        drawNow();
        ensureLoop();
      },
      { signal },
    );

    const release = (e: PointerEvent) => {
      if (pointer !== e.pointerId) return;
      pointer = null;
      lastInteractionMs = performance.now();
      engine.handle({ type: "press", value: false }, time);
      dragTarget = { x: 0, y: 0 };
      if (e.type === "pointerup" && !moved && !handedOffDrag) {
        engine.handle(
          {
            type: "tap",
            hit: renderer.hitTest(e.clientX, e.clientY),
            at: performance.now() / 1000,
            choice: Math.random(),
          },
          time,
        );
        onTap?.();
      }
      drawNow();
    };

    svg.addEventListener("pointerup", release, { signal });
    svg.addEventListener("pointercancel", release, { signal });
    svg.addEventListener("lostpointercapture", release, { signal });

    if (onDoubleClick) {
      svg.addEventListener(
        "dblclick",
        (e) => {
          e.stopPropagation();
          onDoubleClick();
        },
        { signal },
      );
    }

    svg.addEventListener(
      "pointerleave",
      () => {
        if (pointer === null && !activeGazeTarget) {
          pendingGaze = null;
          engine.handle({ type: "hover", value: false }, time);
        }
      },
      { signal },
    );

    svg.addEventListener(
      "keydown",
      (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          lastInteractionMs = performance.now();
          engine.handle(
            { type: "tap", at: performance.now() / 1000, choice: Math.random() },
            time,
          );
          onTap?.();
          drawNow();
        }
      },
      { signal },
    );
  }

  let lastStateIndex = typeof config.pose?.state === "number" ? config.pose.state : 0;

  // Wide-area cursor gaze tracking across parent chat area or entire desktop pet window
  bindGazeTarget(gazeTarget ?? null);

  drawNow();
  ensureLoop();

  return {
    setActivity(value: Activity) {
      currentActivity = value;
      engine.handle({ type: "activity", value }, time);
      if (media.matches) drawNow();
    },
    setMood(value: Mood) {
      engine.handle({ type: "mood", value }, time);
      if (media.matches) drawNow();
    },
    setPose(pose: Record<string, number>) {
      if (typeof pose.state === "number") lastStateIndex = pose.state;
      engine.setPose(pose, time);
      if (media.matches) drawNow();
    },
    setChoreography(activity: Activity, mood: Mood, stateIndex: number) {
      currentActivity = activity;
      engine.handle({ type: "activity", value: activity }, time);
      engine.handle({ type: "mood", value: mood }, time);
      if (stateIndex !== lastStateIndex) {
        lastStateIndex = stateIndex;
        engine.setPose({ state: stateIndex, expression: -1 }, time);
      }
      if (media.matches) drawNow();
    },
    setGazeTarget(target: HTMLElement | Window | null) {
      bindGazeTarget(target);
    },
    setAriaLabel(label: string) {
      if (interactive) {
        svg.setAttribute("aria-label", label);
      }
    },
    nudgeTap() {
      lastInteractionMs = performance.now();
      engine.handle(
        { type: "tap", at: performance.now() / 1000, choice: Math.random() },
        time,
      );
      drawNow();
      ensureLoop();
    },
    destroy() {
      if (dead) return;
      dead = true;
      intersectionObserver?.disconnect();
      intersectionObserver = null;
      gazeAbort?.abort();
      gazeAbort = null;
      activeGazeTarget = null;
      pendingGaze = null;
      cachedGazeRect = null;
      abort.abort();
      stopLoop();
      renderer.destroy();
    },
  };
}
