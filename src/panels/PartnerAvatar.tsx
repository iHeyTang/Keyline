import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { PetConfig } from "@mofli/core";
import { createPet, createSvgRenderer } from "@mofli/core/browser";
import type { AgentMofliConfig } from "../../packages/agent/protocol.ts";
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

export type PartnerAvatarSize = "xs" | "sm" | "md" | "lg" | "hero" | "stage";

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
  className,
  title,
}: PartnerAvatarProps) {
  const hostRef = useRef<HTMLSpanElement>(null);
  const petRef = useRef<ReturnType<typeof createPet> | null>(null);
  const sceneRef = useRef<PartnerCompanionScene>(scene);
  const [sceneStep, setSceneStep] = useState(0);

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

  // Static mode: single synchronous cached SVG frame render (zero rAF, zero WebGL)
  useLayoutEffect(() => {
    if (live || !resolvedConfig) return;
    const host = hostRef.current;
    if (!host) return;
    host.textContent = "";
    const renderer = createSvgRenderer(host, { surfaceMode: "none" });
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
  }, [live, configSig, resolvedConfig]);

  // Live mode (animated or interactive): mount full Mofli pet instance
  useEffect(() => {
    if (!live || !resolvedConfig) return;
    const host = hostRef.current;
    if (!host) return;
    host.textContent = "";

    const registry = getMofliRegistry();
    const initialChoreo = resolveSceneChoreography(sceneRef.current, 0);
    const bootConfig = normalizeStaticMofliConfig(resolvedConfig);
    bootConfig.pose = { state: initialChoreo.stateIndex, expression: -1 };

    let pet: ReturnType<typeof createPet>;
    try {
      pet = createPet({
        container: host,
        registry,
        config: bootConfig,
      });
    } catch {
      return;
    }

    pet.setActivity(initialChoreo.activity);
    pet.setMood(initialChoreo.mood);

    const svgEl = host.querySelector("svg");
    if (svgEl) {
      if (!interactive) {
        svgEl.removeAttribute("tabindex");
        svgEl.removeAttribute("role");
        svgEl.setAttribute("aria-hidden", "true");
        svgEl.style.cursor = "inherit";
        svgEl.style.pointerEvents = "none";
      } else {
        const labelName = agent?.name?.trim() || resolvedConfig.skin.name || "伙伴";
        svgEl.setAttribute("aria-label", `${labelName}，可点击或拖拽互动`);
      }
    }

    petRef.current = pet;
    return () => {
      petRef.current = null;
      pet.destroy();
    };
  }, [live, interactive, configSig, resolvedConfig, agent?.name]);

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
