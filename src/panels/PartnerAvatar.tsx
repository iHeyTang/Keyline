import { memo, useEffect, useLayoutEffect, useMemo, useRef, type RefObject } from "react";
import type { PetConfig } from "@mofli/core";
import type { AgentMofliConfig } from "../../packages/agent/protocol.ts";
import { useI18n } from "../shared/i18n";
import { mountMofliPet, type MountedMofliPet } from "./mofli-live";
import { createMofliRenderer, type MofliRendererOptions } from "./mofli-renderer";
import {
  getCachedStaticMofliUrl,
  scheduleStaticMofliBitmapCapture,
} from "./mofli-static-cache";
import {
  getMofliRegistry,
  isInkBody,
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
  liveSurfaceMode?: MofliRendererOptions["surfaceMode"];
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

export const PartnerAvatar = memo(function PartnerAvatar({
  agent,
  mofliConfig,
  size = "sm",
  animated = false,
  interactive = false,
  liveSurfaceMode,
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
  const { tr } = useI18n();
  const hostRef = useRef<HTMLSpanElement>(null);
  const petRef = useRef<MountedMofliPet | null>(null);
  const sceneRef = useRef<PartnerCompanionScene>(scene);
  const onTapRef = useRef(onPetTap);
  const onDblClickRef = useRef(onPetDoubleClick);
  const onDragStartRef = useRef(onWindowDragStart);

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
  const resolvedConfigRef = useRef<PetConfig | null>(resolvedConfig);
  resolvedConfigRef.current = resolvedConfig;

  const ariaLabel = useMemo(() => {
    const labelName = agent?.name?.trim() || resolvedConfig?.skin.name || tr("伙伴", "Partner");
    return tr("{name}，可点击互动", "{name}, click to interact", { name: labelName });
  }, [agent?.name, resolvedConfig?.skin.name, tr]);
  const ariaLabelRef = useRef(ariaLabel);
  ariaLabelRef.current = ariaLabel;

  const live = interactive || animated;
  sceneRef.current = scene;

  // Static bitmap cache hit: single <img> with 100% full tactile WebGL2 look and zero SVG/canvas/GPU cost!
  const staticBitmapUrl = !live && configSig ? getCachedStaticMofliUrl(configSig, size) : null;

  // Static mode cache miss: single synchronous frame render (zero flicker), then composite into
  // the shared Retina PNG cache so every subsequent mount is an instant <img>.
  useLayoutEffect(() => {
    const cfg = resolvedConfigRef.current;
    if (live || staticBitmapUrl || !cfg || !configSig) return;
    const host = hostRef.current;
    if (!host) return;
    host.textContent = "";
    const surfaceMode = size === "xs" ? "none" : "canvas";
    const renderer = createMofliRenderer(host, { surfaceMode });
    renderer.svg.setAttribute("aria-hidden", "true");
    renderer.svg.style.width = "100%";
    renderer.svg.style.height = "100%";
    renderer.svg.style.display = "block";
    renderer.svg.style.overflow = "visible";
    try {
      const frame = sampleMofliStaticFrame(cfg);
      renderer.render(frame);
      scheduleStaticMofliBitmapCapture(host, configSig, size);
    } catch {
      // Ignore unexpected frame issues cleanly
    }
    return () => {
      renderer.destroy();
    };
  }, [live, staticBitmapUrl, size, configSig]);

  const hasWindowDrag = Boolean(onWindowDragStart);
  const hasDoubleClick = Boolean(onPetDoubleClick);

  // Live mode (animated or interactive): mount synchronously keyed strictly by configSig so ticks never remount the pet
  useLayoutEffect(() => {
    const cfg = resolvedConfigRef.current;
    if (!live || !cfg || !configSig) return;
    const host = hostRef.current;
    if (!host) return;
    host.textContent = "";

    const registry = getMofliRegistry();
    const initialChoreo = resolveSceneChoreography(sceneRef.current, 0);
    const bootConfig = normalizeStaticMofliConfig(cfg);
    bootConfig.pose = { state: initialChoreo.stateIndex, expression: -1 };

    const gazeTarget = windowGaze
      ? window
      : (gazeContainerRef?.current ?? null);
    const surfaceMode = liveSurfaceMode ?? (size === "xs" || size === "sm" ? "none" : "canvas");

    let pet: MountedMofliPet;
    try {
      pet = mountMofliPet({
        container: host,
        registry,
        config: bootConfig,
        interactive,
        surfaceMode,
        ariaLabel: ariaLabelRef.current,
        gazeTarget,
        alwaysOnTopWindow: windowGaze,
        gazeRadius: size === "pet" ? 180 : 300,
        onTap: () => onTapRef.current?.(),
        onDoubleClick: hasDoubleClick ? () => onDblClickRef.current?.() : undefined,
        onWindowDragStart: hasWindowDrag ? () => onDragStartRef.current?.() : undefined,
      });
    } catch {
      return;
    }

    pet.setChoreography(initialChoreo.activity, initialChoreo.mood, initialChoreo.stateIndex, sceneRef.current);

    petRef.current = pet;
    return () => {
      petRef.current = null;
      pet.destroy();
    };
  }, [live, interactive, liveSurfaceMode, size, configSig, windowGaze, gazeContainerRef, hasWindowDrag, hasDoubleClick]);

  // Attach gaze target once ancestor refs have committed (handles first mount when parent ref attaches after child layout effect)
  useEffect(() => {
    if (!live) return;
    const target = windowGaze ? window : (gazeContainerRef?.current ?? null);
    petRef.current?.setGazeTarget(target);
  }, [live, windowGaze, gazeContainerRef, configSig]);

  // Keep interactive aria-label synced when partner name or language changes without remounting the pet
  useEffect(() => {
    if (!live || !interactive) return;
    petRef.current?.setAriaLabel(ariaLabel);
  }, [live, interactive, ariaLabel, configSig]);

  // Smoothly update choreography pose/activity/mood when semantic scene changes (no periodic hard restarts)
  useEffect(() => {
    if (!live) return;
    const pet = petRef.current;
    if (!pet) return;
    const choreo = resolveSceneChoreography(scene, 0);
    pet.setChoreography(choreo.activity, choreo.mood, choreo.stateIndex, scene);
  }, [live, scene]);

  if (!resolvedConfig) {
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

  const choreoInfo = resolveSceneChoreography(scene, 0);

  return (
    <span
      className={`pp-mofli-avatar ${className ?? ""}`.trim()}
      data-size={size}
      data-ink={isInkBody(resolvedConfig.skin.colors.body) || undefined}
      data-live={live || undefined}
      data-interactive={interactive || undefined}
      data-scene={live ? scene : undefined}
      aria-hidden={interactive ? undefined : true}
      title={title}
    >
      <span className="pp-mofli-canvas" ref={hostRef}>
        {staticBitmapUrl && (
          <img
            className="pp-mofli-static-img"
            src={staticBitmapUrl}
            alt=""
            draggable={false}
            decoding="async"
          />
        )}
      </span>
      {dotState && <span className="pp-conv-dot" data-state={dotState} />}
      {showSceneBadge && live && (
        <span className="pp-mofli-scene-badge" data-scene={scene}>
          {choreoInfo.label}
        </span>
      )}
    </span>
  );
});
