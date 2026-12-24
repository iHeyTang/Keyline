import {
  PettingDetector,
  SecondaryMotionSolver,
  clamp,
  composeAttachments,
  type Activity,
  type Mood,
  type MountDynamicsMap,
  type PetConfig,
  type PetRegistry,
  type PropStateSpec,
} from "@mofli/core";
import type { AgentMofliConfig } from "../../packages/agent/protocol.ts";
import { resolveMofliConfigWithRegistry } from "../../packages/agent/mofli-appearance.ts";
import { tr } from "../shared/i18n.ts";
import { createMofliRenderer } from "./mofli-renderer.ts";

export interface MountMofliPetOptions {
  container: HTMLElement;
  registry: PetRegistry;
  config: PetConfig | AgentMofliConfig;
  interactive: boolean;
  /**
   * "canvas" renders WebGL2 tactile materials via @mofli/core 0.6's native 8-layer
   * synchronous sibling <canvas> + split <svg> compositor.
   * "none" renders pure vector SVG with zero WebGL2 layers.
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
  setChoreography(activity: Activity, mood: Mood, stateIndex: number, scene?: string): void;
  setGazeTarget(target: HTMLElement | Window | null): void;
  setAriaLabel(label: string): void;
  nudgeTap(): void;
  destroy(): void;
}

export function hasTactileMaterial(config: PetConfig | AgentMofliConfig): boolean {
  const material = config.skin.variants?.material;
  return Boolean(material && material !== "matte");
}

const ENERGETIC_PROP_STATE_RE = /^(rapid|solo|combo|arpeggio|talking|frenzy|burst|cast|detail|shake|skim|sip)$/i;
const STEADY_PROP_STATE_RE = /^(slow|gentle|casual|melody|read|warm|standby|calm|aim|swish|sketch|browse)$/i;

/**
 * Maps Keyline's semantic companion scene to a compatible declarative interactive prop state
 * (e.g. steady typing while thinking, rapid burst while tooling/responding, idle when resting).
 */
export function resolvePropStateForScene(
  states: readonly PropStateSpec[],
  scene?: string,
): string | null {
  if (!states.length || !scene) return null;
  if (scene === "tooling" || scene === "responding" || scene === "typing" || scene === "completed") {
    const preferred = states.find((s) => ENERGETIC_PROP_STATE_RE.test(s.id));
    return preferred?.id ?? states[states.length - 1]!.id;
  }
  if (scene === "thinking" || scene === "loading") {
    const preferred = states.find((s) => STEADY_PROP_STATE_RE.test(s.id));
    return preferred?.id ?? states[0]!.id;
  }
  return null;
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

  const resolved = resolveMofliConfigWithRegistry(registry, config);
  const engine = resolved.engine;
  const instances = resolved.instances;
  const renderer = createMofliRenderer(container, { surfaceMode });
  const svg = renderer.svg;
  const springs = new SecondaryMotionSolver();
  const petting = new PettingDetector();
  let lastDynamics: MountDynamicsMap = {};

  // Adaptive frame pacing (smooth active motion, cool ambient idle, never uncapped 120Hz):
  // - Direct user interaction (pointer/tap/gaze boost): ~60fps (16ms)
  // - Ambient busy activity (background task running, no user pointer): ~30fps (33ms)
  // - Calm ambient breathing: ~20fps (50ms)
  // - Unfocused in-window interactive companion: ~10fps (100ms)
  const activeFrameMs = 16;
  const ambientBusyFrameMs = 33;
  const idleFrameMs = 50;
  const unfocusedFrameMs = 100;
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
  let lastDrawTime = 0;
  let lastInteractionMs = 0;
  let lastPetCheckMs = 0;
  let currentActivity: Activity = "idle";
  let lastScene: string | undefined;
  let propTapCycle = 0;
  let raf = 0;
  let pointer: number | null = null;
  let start = { x: 0, y: 0 };
  let prevPointer = { x: 0, y: 0, at: 0 };
  let lastDragVel = { x: 0, y: 0 };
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
    const drawDt = Math.min(Math.max(0, time - lastDrawTime), 0.08);
    lastDrawTime = time;
    const base = engine.sample(time, reduced);
    if (drawDt > 0 || reduced) {
      lastDynamics = springs.step(base, drawDt, reduced);
    }
    renderer.render(
      composeAttachments(
        base,
        instances,
        reduced ? 0 : time,
        lastDynamics,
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
    if (interacting) return activeFrameMs;
    if (currentActivity !== "idle") return ambientBusyFrameMs;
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
        petting.reset();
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
            petting.reset();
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
              const nowSec = nowMs / 1000;
              const stepDt = Math.max(0.008, nowSec - prevPointer.at);
              const vx = clamp(((e.clientX - prevPointer.x) / Math.max(24, box.width)) / stepDt * 0.45, -3.5, 3.5);
              const vy = clamp(((e.clientY - prevPointer.y) / Math.max(24, box.height)) / stepDt * 0.45, -3.5, 3.5);
              prevPointer = { x: e.clientX, y: e.clientY, at: nowSec };
              lastDragVel = { x: vx, y: vy };
              if (moved && !media.matches) {
                engine.feedMotion({ vx: vx * 0.65, vy: vy * 0.65 }, time);
              }
            }
          }
        } else {
          scheduleGazeFromClient(e.clientX, e.clientY, null);
          // Throttled affectionate petting detection when stroking gently across the pet
          if (!media.matches && nowMs - lastPetCheckMs >= 24) {
            lastPetCheckMs = nowMs;
            const hit = renderer.hitTest(e.clientX, e.clientY);
            const stroke = petting.feed(
              e.clientX,
              e.clientY,
              nowMs / 1000,
              hit.region !== "outside" ? hit.point : undefined,
            );
            if (stroke) {
              engine.handle({ type: "pet", intensity: stroke.intensity, point: stroke.point }, time);
              springs.impulse(stroke.point.x * 0.45, 0.55 * stroke.intensity, stroke.point.x * 0.3);
              ensureLoop();
            }
          }
        }
      },
      { signal },
    );

    svg.addEventListener(
      "pointerdown",
      (e) => {
        if (pointer !== null || e.button !== 0) return;
        pointer = e.pointerId;
        const nowMs = performance.now();
        lastInteractionMs = nowMs;
        petting.reset();
        invalidateGazeRect();
        start = { x: e.clientX, y: e.clientY };
        prevPointer = { x: e.clientX, y: e.clientY, at: nowMs / 1000 };
        lastDragVel = { x: 0, y: 0 };
        moved = false;
        handedOffDrag = false;
        try {
          svg.setPointerCapture(pointer);
        } catch {
          // ignore
        }
        engine.handle({ type: "press", value: true }, time);
        drawNow(nowMs);
        ensureLoop();
      },
      { signal },
    );

    const release = (e: PointerEvent) => {
      if (pointer !== e.pointerId) return;
      pointer = null;
      const nowMs = performance.now();
      lastInteractionMs = nowMs;
      engine.handle({ type: "press", value: false }, time);
      if (moved && !handedOffDrag && !onWindowDragStart && !media.matches && Math.hypot(lastDragVel.x, lastDragVel.y) > 0.6) {
        engine.impulse(
          {
            x: clamp(lastDragVel.x * 0.45, -2, 2),
            y: clamp(lastDragVel.y * 0.45, -2, 2),
            spin: clamp(lastDragVel.x * 0.35, -2, 2),
            squash: 0.45,
          },
          time,
        );
      }
      dragTarget = { x: 0, y: 0 };
      if (e.type === "pointerup" && !moved && !handedOffDrag) {
        const attHit = renderer.hitTestAttachment(e.clientX, e.clientY);
        const hit = renderer.hitTest(e.clientX, e.clientY);
        if (attHit && !media.matches) {
          springs.impulse(attHit.point.x * -1.4, 2.1, attHit.point.x * 0.9, attHit.mount);
          if (attHit.mount === "character.prop") {
            const propStates = engine.getPropStates();
            if (propStates.length > 0) {
              const picked = propStates[propTapCycle % propStates.length]!;
              propTapCycle += 1;
              engine.setPropState({ state: picked.id, duration: 2.2 }, time);
            }
          }
        }
        engine.handle(
          {
            type: "tap",
            hit,
            at: nowMs / 1000,
            choice: Math.random(),
          },
          time,
        );
        if (!media.matches) {
          springs.impulse((hit?.point.x ?? 0) * -1.4, 2.3, (hit?.point.x ?? 0) * 0.9);
        }
        onTap?.();
      }
      drawNow(nowMs);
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
        petting.reset();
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
          const nowMs = performance.now();
          lastInteractionMs = nowMs;
          engine.handle(
            { type: "tap", at: nowMs / 1000, choice: Math.random() },
            time,
          );
          if (!media.matches) {
            springs.impulse(0, 2.2, 0.5);
          }
          onTap?.();
          drawNow(nowMs);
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
    setChoreography(activity: Activity, mood: Mood, stateIndex: number, scene?: string) {
      currentActivity = activity;
      engine.handle({ type: "activity", value: activity }, time);
      engine.handle({ type: "mood", value: mood }, time);
      if (stateIndex !== lastStateIndex) {
        lastStateIndex = stateIndex;
        engine.setPose({ state: stateIndex, expression: -1 }, time);
      }
      if (scene !== lastScene) {
        const prevScene = lastScene;
        lastScene = scene;
        const propStates = engine.getPropStates();
        if (propStates.length > 0) {
          const nextPropState = resolvePropStateForScene(propStates, scene);
          if (nextPropState) {
            engine.setPropState(nextPropState, time);
          } else {
            engine.clearPropState(time);
          }
        }
        if (prevScene !== undefined && !media.matches) {
          if (scene === "completed") {
            springs.impulse(0, 2.2, 0.5);
            engine.impulse({ y: -0.45, squash: 0.25 }, time);
          } else if (scene === "failed") {
            springs.impulse(0, -1.8, 0.8);
          }
        }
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
      const nowMs = performance.now();
      lastInteractionMs = nowMs;
      engine.handle(
        { type: "tap", at: nowMs / 1000, choice: Math.random() },
        time,
      );
      if (!media.matches) {
        springs.impulse(0, 2.2, 0.45);
      }
      drawNow(nowMs);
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
      petting.reset();
      springs.reset();
      abort.abort();
      stopLoop();
      renderer.destroy();
    },
  };
}
