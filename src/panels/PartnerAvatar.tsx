import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { PetConfig } from "@mofli/core";
import { createSvgRenderer } from "@mofli/core/browser";
import type { AgentMofliConfig } from "../../packages/agent/protocol.ts";
import { mountMofliPet, type MountedMofliPet } from "./mofli-live";
import {
  getMofliRegistry,
  mofliConfigKey,
  normalizeStaticMofliConfig,
  resolvePartnerMofliConfig,
  resolveSceneChoreography,
  sampleMofliStaticFrame,
  type PartnerCompanionScene,
  type PartnerIdentityLike,
} from "./mofli-partner";
import "./partner-avatar.css";

export type PartnerAvatarSize = "xs" | "sm" | "md" | "lg" | "dot" | "hero" | "stage" | "pet";

export interface PartnerAvatarProps {
  agent?: Partial<PartnerIdentityLike> | null;
  mofliConfig?: AgentMofliConfig | PetConfig | null;
  size?: PartnerAvatarSize;
  /** Enables live animation loop + scene choreography without hijacking pointer events. */
  animated?: boolean;
  /** Enables full interactive Mofli pet (pointer gaze, tap, drag, keyboard greet, materials). */
  interactive?: boolean;
  /** Semantic AI companion scene controlling live choreography (when animated or interactive). */
  scene?: PartnerCompanionScene;
  /** Optional status indicator dot (ready is silent, busy/offline visible). */
  dotState?: "ready" | "busy" | "offline";
  /** Optional non-partner text fallback (only used when neither agent nor mofliConfig is given). */
  fallbackLabel?: string;
  /** Optional live status badge beneath hero/stage pets. */
  showSceneBadge?: boolean;
  /** Optional container ref for wide-area eye tracking (e.g. chat pane). */
  gazeContainerRef?: RefObject<HTMLElement | null>;
  /** Track pointer gaze across the whole window (useful for standalone desktop pet). */
  windowGaze?: boolean;
  /** Invoked when user clicks/pokes the interactive pet. */
  onPetTap?: () => void;
  /** Invoked on double-clicking the interactive pet. */
  onPetDoubleClick?: () => void;
  /** Optional drag handoff for native window dragging on desktop pet. */
  onWindowDragStart?: () => void;
  className?: string;
  title?: string;
}

const CYCLING_SCENES = new Set<PartnerCompanionScene>(["thinking", "tooling", "responding"]);

export function PartnerAvatar({
  agent,
  mofliConfig,
  size = "sm",
  animated = false,
  interactive = false,
  scene = "idle",
  dotState,
  fallbackLabel,
  showSceneBadge = false,
  gazeContainerRef,
  windowGaze = false,
  onPetTap,
  onPetDoubleClick,
  onWindowDragStart,
  className,
  title,
}: PartnerAvatarProps) {
  const hostRef = useRef<HTMLSpanElement>(null);
  const petRef = useRef<MountedMofliPet | null>(null);
  const sceneRef = useRef<PartnerCompanionScene>(scene);
  const onTapRef = useRef(onPetTap);
  const onDblClickRef = useRef(onPetDoubleClick);
  const onDragStartRef = useRef(onWindowDragStart);
  const [sceneStep, setSceneStep] = useState(0);

  onTapRef.current = onPetTap;
  onDblClickRef.current = onPetDoubleClick;
  onDragStartRef.current = onWindowDragStart;

  const hasPartnerIdentity = Boolean(agent || mofliConfig);
  const resolvedConfig = useMemo<PetConfig | null>(
    () => (hasPartnerIdentity ? resolvePartnerMofliConfig(agent, mofliConfig) : null),
    [agent, mofliConfig, hasPartnerIdentity],
  );
  const configSig = useMemo(
    () => (resolvedConfig ? mofliConfigKey(resolvedConfig) : ""),
    [resolvedConfig],
  );

  const live = interactive || animated;
  sceneRef.current = scene;

  // Reset action variant when scene changes and gently cycle during long active phases
  useEffect(() => {
    setSceneStep(0);
    if (!live || !CYCLING_SCENES.has(scene)) return;
    const timer = window.setInterval(() => {
      setSceneStep((n) => n + 1);
    }, 6500);
    return () => window.clearInterval(timer);
  }, [live, scene]);

  // Static mode: single synchronous cached SVG frame render (uses SVG <image> for tactile materials on non-xs sizes)
  useLayoutEffect(() => {
    if (live || !resolvedConfig) return;
    const host = hostRef.current;
    if (!host) return;
    host.textContent = "";
    const surfaceMode = size === "xs" ? "none" : "image";
    const renderer = createSvgRenderer(host, { surfaceMode });
    renderer.svg.setAttribute("aria-hidden", "true");
    renderer.svg.style.width = "100%";
    renderer.svg.style.height = "100%";
    renderer.svg.style.display = "block";
    renderer.svg.style.overflow = "visible";
    try {
      const frame = sampleMofliStaticFrame(resolvedConfig);
      renderer.render(frame);
    } catch {
      // Ignore unexpected frame issues cleanly
    }
    return () => {
      renderer.destroy();
    };
  }, [live, size, configSig, resolvedConfig]);

  const hasWindowDrag = Boolean(onWindowDragStart);
  const hasDoubleClick = Boolean(onPetDoubleClick);

  // Live mode (animated or interactive): mount synchronously before paint so transitions never flash blank
  useLayoutEffect(() => {
    if (!live || !resolvedConfig) return;
    const host = hostRef.current;
    if (!host) return;
    host.textContent = "";

    const registry = getMofliRegistry();
    const initialChoreo = resolveSceneChoreography(sceneRef.current, 0);
    const bootConfig = normalizeStaticMofliConfig(resolvedConfig);
    bootConfig.pose = { state: initialChoreo.stateIndex, expression: -1 };

    const gazeTarget = windowGaze
      ? window
      : (gazeContainerRef?.current ?? null);
    const surfaceMode = size === "xs" ? "none" : "image";
    const labelName = agent?.name?.trim() || resolvedConfig.skin.name || "伙伴";

    let pet: MountedMofliPet;
    try {
      pet = mountMofliPet({
        container: host,
        registry,
        config: bootConfig,
        interactive,
        surfaceMode,
        ariaLabel: `${labelName}，可点击互动`,
        gazeTarget,
        gazeRadius: size === "pet" ? 180 : 300,
        onTap: () => onTapRef.current?.(),
        onDoubleClick: hasDoubleClick ? () => onDblClickRef.current?.() : undefined,
        onWindowDragStart: hasWindowDrag ? () => onDragStartRef.current?.() : undefined,
      });
    } catch {
      return;
    }

    pet.setActivity(initialChoreo.activity);
    pet.setMood(initialChoreo.mood);

    petRef.current = pet;
    return () => {
      petRef.current = null;
      pet.destroy();
    };
  }, [live, interactive, size, configSig, resolvedConfig, agent?.name, windowGaze, gazeContainerRef, hasWindowDrag, hasDoubleClick]);

  // Attach gaze target once ancestor refs have committed (handles first mount when parent ref attaches after child layout effect)
  useEffect(() => {
    if (!live) return;
    const target = windowGaze ? window : (gazeContainerRef?.current ?? null);
    petRef.current?.setGazeTarget(target);
  }, [live, windowGaze, gazeContainerRef, configSig, resolvedConfig]);

  // Smoothly update choreography pose/activity/mood when scene or variant step changes
  useEffect(() => {
    if (!live) return;
    const pet = petRef.current;
    if (!pet) return;
    const choreo = resolveSceneChoreography(scene, sceneStep);
    pet.setActivity(choreo.activity);
    pet.setMood(choreo.mood);
    pet.setPose({ state: choreo.stateIndex, expression: -1 });
  }, [live, scene, sceneStep]);

  if (!hasPartnerIdentity) {
    return (
      <span
        className={`pp-conv-avatar ${className ?? ""}`.trim()}
        data-size={size}
        aria-hidden="true"
        title={title}
      >
        <span>{fallbackLabel || "AI"}</span>
        {dotState && <span className="pp-conv-dot" data-state={dotState} />}
      </span>
    );
  }

  const choreoInfo = resolveSceneChoreography(scene, sceneStep);

  return (
    <span
      className={`pp-mofli-avatar ${className ?? ""}`.trim()}
      data-size={size}
      data-live={live || undefined}
      data-interactive={interactive || undefined}
      data-scene={live ? scene : undefined}
      aria-hidden={interactive ? undefined : true}
      title={title}
    >
      <span className="pp-mofli-canvas" ref={hostRef} />
      {dotState && <span className="pp-conv-dot" data-state={dotState} />}
      {showSceneBadge && live && (
        <span className="pp-mofli-scene-badge" data-scene={scene}>
          {choreoInfo.label}
        </span>
      )}
    </span>
  );
}
