import {
  clamp,
  composeAttachments,
  type Activity,
  type Mood,
  type PetConfig,
  type PetRegistry,
} from "@mofli/core";
import { createSvgRenderer } from "@mofli/core/browser";

export interface MountMofliPetOptions {
  container: HTMLElement;
  registry: PetRegistry;
  config: PetConfig;
  interactive: boolean;
  /**
   * macOS WKWebView has a compositor bug where <canvas> inside SVG <foreignObject>
   * ignores the SVG viewBox scale and overflows at raw pixel dimensions.
   * Using native SVG <image> ("image") renders WebGL2 tactile materials at exact bounds.
   */
  surfaceMode?: "image" | "none";
  ariaLabel?: string;
  /** Optional wider container (or window) to track cursor gaze from outside the SVG bounds. */
  gazeTarget?: HTMLElement | Window | null;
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
    surfaceMode = "image",
    ariaLabel,
    gazeTarget,
    gazeRadius = 280,
    onTap,
    onDoubleClick,
    onWindowDragStart,
  } = options;

  const resolved = registry.resolve(config);
  const engine = resolved.engine;
  const instances = resolved.instances;
  const renderer = createSvgRenderer(container, { surfaceMode });
  const svg = renderer.svg;
  const tactile = surfaceMode !== "none" && hasTactileMaterial(config);
  // Tactile materials encode PNG snapshots via WebGL2; 30fps stays fluid while keeping CPU cool.
  const minFrameMs = tactile ? 33 : 0;

  if (interactive) {
    svg.setAttribute("role", "button");
    svg.setAttribute("tabindex", "0");
    svg.setAttribute("aria-label", ariaLabel || `${engine.getSkin().name}，点击可互动`);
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
  let raf = 0;
  let pointer: number | null = null;
  let start = { x: 0, y: 0 };
  let moved = false;
  let handedOffDrag = false;
  let dragTarget = { x: 0, y: 0 };
  let dragCurrent = { x: 0, y: 0 };

  const media = matchMedia("(prefers-reduced-motion: reduce)");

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

  const tick = (ms: number) => {
    if (dead) return;
    const dt = lastTickMs ? Math.min((ms - lastTickMs) / 1000, 0.05) : 0;
    lastTickMs = ms;
    if (!document.hidden) {
      time += dt;
      const reduced = media.matches;
      const k = reduced ? 1 : 1 - Math.exp(-18 * dt);
      dragCurrent = {
        x: dragCurrent.x + (dragTarget.x - dragCurrent.x) * k,
        y: dragCurrent.y + (dragTarget.y - dragCurrent.y) * k,
      };
      engine.handle({ type: "drag", value: dragCurrent }, time);
      if (minFrameMs === 0 || ms - lastDrawMs >= minFrameMs) {
        drawNow(ms);
      }
    }
    raf = requestAnimationFrame(tick);
  };

  const abort = new AbortController();
  const signal = abort.signal;

  const updateLookFromClient = (clientX: number, clientY: number, radius: number | null) => {
    const box = svg.getBoundingClientRect();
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
      if (pointer !== null) return;
      if (pe.target instanceof Node && svg.contains(pe.target)) return;
      updateLookFromClient(pe.clientX, pe.clientY, gazeRadius);
    };
    const onGlobalLeave = () => {
      if (pointer === null) {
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
        updateLookFromClient(e.clientX, e.clientY, null);
        if (pointer === e.pointerId) {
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
            const box = svg.getBoundingClientRect();
            if (box.width > 0 && box.height > 0) {
              dragTarget = {
                x: clamp(((e.clientX - start.x) / box.width) * 3),
                y: clamp(((e.clientY - start.y) / box.height) * 3),
              };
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
      },
      { signal },
    );

    const release = (e: PointerEvent) => {
      if (pointer !== e.pointerId) return;
      pointer = null;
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
  raf = requestAnimationFrame(tick);

  return {
    setActivity(value: Activity) {
      engine.handle({ type: "activity", value }, time);
    },
    setMood(value: Mood) {
      engine.handle({ type: "mood", value }, time);
    },
    setPose(pose: Record<string, number>) {
      if (typeof pose.state === "number") lastStateIndex = pose.state;
      engine.setPose(pose, time);
    },
    setChoreography(activity: Activity, mood: Mood, stateIndex: number) {
      engine.handle({ type: "activity", value: activity }, time);
      engine.handle({ type: "mood", value: mood }, time);
      if (stateIndex !== lastStateIndex) {
        lastStateIndex = stateIndex;
        engine.setPose({ state: stateIndex, expression: -1 }, time);
      }
    },
    setGazeTarget(target: HTMLElement | Window | null) {
      bindGazeTarget(target);
    },
    nudgeTap() {
      engine.handle(
        { type: "tap", at: performance.now() / 1000, choice: Math.random() },
        time,
      );
      drawNow();
    },
    destroy() {
      if (dead) return;
      dead = true;
      gazeAbort?.abort();
      gazeAbort = null;
      activeGazeTarget = null;
      abort.abort();
      cancelAnimationFrame(raf);
      renderer.destroy();
    },
  };
}
