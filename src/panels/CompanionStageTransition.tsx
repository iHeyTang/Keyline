import {
  memo,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type RefObject,
} from "react";
import { PartnerAvatar } from "./PartnerAvatar";
import type { PartnerCompanionScene, PartnerIdentityLike } from "./mofli-partner";

export type CompanionStageMode = "dot" | "hero";

interface RelativeBox {
  left: number;
  top: number;
  width: number;
  height: number;
}

interface InlineGhost {
  id: number;
  partner: Partial<PartnerIdentityLike>;
  size: CompanionStageMode;
  dir: 1 | -1;
}

interface PendingCrossGhost {
  id: number;
  partner: Partial<PartnerIdentityLike>;
  size: CompanionStageMode;
  dir: 1 | -1;
}

interface FloatingGhost extends PendingCrossGhost {
  rect: RelativeBox;
}

type EnterPhase = "initial" | "swap" | "cross" | "flip" | "idle";

interface TransitionMachineState {
  partnerId: string;
  partner: Partial<PartnerIdentityLike> | null | undefined;
  channelId: string;
  mode: CompanionStageMode;
  orderIndex: number;
  nonce: number;
  enterKey: string;
  enterPhase: EnterPhase;
  dir: 1 | -1;
  veilEnter: boolean;
  inlineGhost: InlineGhost | null;
  pendingCrossGhost: PendingCrossGhost | null;
  flipNonce: number;
  hopNonce: number;
}

const GHOST_CLEANUP_MS = 260;
const ENTER_PHASE_CLEANUP_MS = 460;

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined"
    && typeof window.matchMedia === "function"
    && window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

function resolvePartnerId(partner?: Partial<PartnerIdentityLike> | null): string {
  return partner?.id?.trim() || partner?.name?.trim() || "";
}

function measureRelativeBox(
  target: HTMLElement | null,
  container: HTMLElement | null,
): RelativeBox | null {
  if (!target || !container) return null;
  const targetRect = target.getBoundingClientRect();
  const containerRect = container.getBoundingClientRect();
  if (targetRect.width <= 0 || targetRect.height <= 0) return null;
  return {
    left: targetRect.left - containerRect.left,
    top: targetRect.top - containerRect.top,
    width: targetRect.width,
    height: targetRect.height,
  };
}

export interface ChatConversationStageProps {
  partner?: Partial<PartnerIdentityLike> | null;
  channelId: string;
  /** True when the displayed channel snapshot has runs (floating top `dot`); false renders centered `hero`. */
  hasRuns: boolean;
  /** Vertical order index of this conversation in the left rail (controls natural up/down switch direction). */
  railOrderIndex: number;
  scene: PartnerCompanionScene;
  whisper?: string | null;
  gazeContainerRef?: RefObject<HTMLElement | null>;
  onPetTap?: () => void;
  onPetDoubleClick?: () => void;
  title?: string;
  children: (ctx: { renderHeroCompanion: () => ReactNode }) => ReactNode;
}

/**
 * Coordinates silky transitions for the chat companion avatar across every switch case:
 * - Different partner in same layout (`dot -> dot` / `hero -> hero`): directional outgoing static ghost
 *   overlapping with a soft spring-cushion incoming live Mofli pet (zero blank frames, single RAF loop).
 * - Same partner moving between empty `hero` and active `dot`: WAAPI FLIP glide across the conversation stage.
 * - Different partner moving between `dot` and `hero`: anchored outgoing ghost dissolves in place while
 *   the new partner springs gracefully into its destination slot.
 * - Same partner switching channels in the same layout: light tactile micro-hop without remounting WebGL2.
 */
export const ChatConversationStage = memo(function ChatConversationStage({
  partner,
  channelId,
  hasRuns,
  railOrderIndex,
  scene,
  whisper,
  gazeContainerRef,
  onPetTap,
  onPetDoubleClick,
  title,
  children,
}: ChatConversationStageProps) {
  const mode: CompanionStageMode = hasRuns && Boolean(partner) ? "dot" : "hero";
  const partnerId = resolvePartnerId(partner);

  const conversationRef = useRef<HTMLDivElement>(null);
  const activeSlotRef = useRef<HTMLDivElement>(null);
  const lastMeasuredBoxRef = useRef<RelativeBox | null>(null);
  const activeAnimationRef = useRef<Animation | null>(null);
  const handledFlipNonceRef = useRef(0);
  const handledHopNonceRef = useRef(0);
  const handledCrossGhostIdRef = useRef(0);

  const [machine, setMachine] = useState<TransitionMachineState>(() => ({
    partnerId,
    partner,
    channelId,
    mode,
    orderIndex: railOrderIndex,
    nonce: 0,
    enterKey: "initial",
    enterPhase: "initial",
    dir: 1,
    veilEnter: false,
    inlineGhost: null,
    pendingCrossGhost: null,
    flipNonce: 0,
    hopNonce: 0,
  }));

  const [floatingGhost, setFloatingGhost] = useState<FloatingGhost | null>(null);

  // Synchronously derive transition state during render so the incoming live <PartnerAvatar>
  // mounts ONCE with the final enterKey (no double-mount or 1-frame flash).
  if (
    machine.partnerId !== partnerId
    || machine.channelId !== channelId
    || machine.mode !== mode
  ) {
    const nextNonce = machine.nonce + 1;
    const hadPreviousPartner = Boolean(machine.partnerId && machine.partner);
    const samePartner = Boolean(partnerId) && machine.partnerId === partnerId;
    const sameMode = machine.mode === mode;

    let nextState: TransitionMachineState;

    if (!hadPreviousPartner) {
      // First partner resolving after initial load: clean initial entrance, no outgoing ghost.
      nextState = {
        ...machine,
        partnerId,
        partner,
        channelId,
        mode,
        orderIndex: railOrderIndex,
        nonce: nextNonce,
        enterKey: `initial-${nextNonce}`,
        enterPhase: "initial",
        dir: 1,
        veilEnter: mode === "dot",
        inlineGhost: null,
        pendingCrossGhost: null,
      };
    } else if (sameMode && !samePartner) {
      // Case A: Partner A -> Partner B in the same slot (`dot -> dot` or `hero -> hero`).
      const dir: 1 | -1 =
        railOrderIndex > machine.orderIndex
          ? 1
          : railOrderIndex < machine.orderIndex
            ? -1
            : 1;
      nextState = {
        ...machine,
        partnerId,
        partner,
        channelId,
        mode,
        orderIndex: railOrderIndex,
        nonce: nextNonce,
        enterKey: `swap-${nextNonce}`,
        enterPhase: "swap",
        dir,
        veilEnter: false,
        inlineGhost: machine.partner
          ? { id: nextNonce, partner: machine.partner, size: mode, dir }
          : null,
        pendingCrossGhost: null,
      };
    } else if (!sameMode && samePartner) {
      // Case B: Same partner gliding between center `hero` and floating top `dot` (WAAPI FLIP).
      nextState = {
        ...machine,
        partnerId,
        partner,
        channelId,
        mode,
        orderIndex: railOrderIndex,
        nonce: nextNonce,
        enterPhase: "flip",
        dir: mode === "hero" ? -1 : 1,
        veilEnter: mode === "dot",
        inlineGhost: null,
        pendingCrossGhost: null,
        flipNonce: machine.flipNonce + 1,
      };
    } else if (!sameMode && !samePartner) {
      // Case C: Different partner AND layout change (`dot <-> hero`).
      const dir: 1 | -1 = mode === "hero" ? -1 : 1;
      nextState = {
        ...machine,
        partnerId,
        partner,
        channelId,
        mode,
        orderIndex: railOrderIndex,
        nonce: nextNonce,
        enterKey: `cross-${nextNonce}`,
        enterPhase: "cross",
        dir,
        veilEnter: mode === "dot",
        inlineGhost: null,
        pendingCrossGhost: machine.partner
          ? { id: nextNonce, partner: machine.partner, size: machine.mode, dir }
          : null,
      };
    } else {
      // Case D: Same partner, same layout, switched to a different channel -> gentle micro-hop.
      nextState = {
        ...machine,
        partnerId,
        partner,
        channelId,
        mode,
        orderIndex: railOrderIndex,
        nonce: nextNonce,
        veilEnter: false,
        pendingCrossGhost: null,
        hopNonce: machine.hopNonce + 1,
      };
    }

    setMachine(nextState);
  } else if (machine.orderIndex !== railOrderIndex) {
    setMachine((prev) => ({
      ...prev,
      orderIndex: railOrderIndex,
    }));
  }

  // Run WAAPI FLIP / micro-hop, spawn cross-mode floating ghost at exact old coords, and record latest slot box.
  useLayoutEffect(() => {
    const slotEl = activeSlotRef.current;
    const convEl = conversationRef.current;
    const prevBox = lastMeasuredBoxRef.current;

    if (activeAnimationRef.current) {
      activeAnimationRef.current.cancel();
      activeAnimationRef.current = null;
    }

    const nextBox = measureRelativeBox(slotEl, convEl);
    if (nextBox) {
      lastMeasuredBoxRef.current = nextBox;
    }

    const reduced = prefersReducedMotion();

    if (
      machine.pendingCrossGhost
      && handledCrossGhostIdRef.current !== machine.pendingCrossGhost.id
    ) {
      handledCrossGhostIdRef.current = machine.pendingCrossGhost.id;
      if (prevBox) {
        setFloatingGhost({
          ...machine.pendingCrossGhost,
          rect: prevBox,
        });
      }
    }

    if (machine.flipNonce !== handledFlipNonceRef.current) {
      handledFlipNonceRef.current = machine.flipNonce;
      if (!reduced && slotEl && prevBox && nextBox && typeof slotEl.animate === "function") {
        const prevCenterX = prevBox.left + prevBox.width / 2;
        const prevCenterY = prevBox.top + prevBox.height / 2;
        const nextCenterX = nextBox.left + nextBox.width / 2;
        const nextCenterY = nextBox.top + nextBox.height / 2;
        const dx = prevCenterX - nextCenterX;
        const dy = prevCenterY - nextCenterY;
        const scale = Math.max(0.45, Math.min(2.2, prevBox.width / nextBox.width));
        const overshootY = dy > 0 ? -3 : 3;
        const overshootScale = scale > 1 ? 0.968 : 1.032;

        const anim = slotEl.animate(
          [
            {
              transform: `translate3d(${dx.toFixed(1)}px, ${dy.toFixed(1)}px, 0) scale(${scale.toFixed(3)})`,
            },
            {
              transform: `translate3d(0, ${overshootY}px, 0) scale(${overshootScale})`,
              offset: 0.72,
            },
            {
              transform: "translate3d(0, 0, 0) scale(1)",
            },
          ],
          {
            duration: 430,
            easing: "cubic-bezier(0.22, 1, 0.36, 1)",
          },
        );
        activeAnimationRef.current = anim;
        anim.onfinish = () => {
          if (activeAnimationRef.current === anim) activeAnimationRef.current = null;
        };
      }
      return;
    }

    if (machine.hopNonce !== handledHopNonceRef.current) {
      handledHopNonceRef.current = machine.hopNonce;
      if (!reduced && slotEl && typeof slotEl.animate === "function") {
        const anim = slotEl.animate(
          [
            { transform: "translate3d(0, 0, 0) scale(1, 1)" },
            { transform: "translate3d(0, -5px, 0) scale(0.965, 1.04)", offset: 0.3 },
            { transform: "translate3d(0, 1.5px, 0) scale(1.028, 0.976)", offset: 0.66 },
            { transform: "translate3d(0, 0, 0) scale(1, 1)" },
          ],
          {
            duration: 320,
            easing: "cubic-bezier(0.22, 1, 0.36, 1)",
          },
        );
        activeAnimationRef.current = anim;
        anim.onfinish = () => {
          if (activeAnimationRef.current === anim) activeAnimationRef.current = null;
        };
      }
    }
  }, [
    machine.enterKey,
    machine.flipNonce,
    machine.hopNonce,
    machine.mode,
    machine.pendingCrossGhost,
  ]);

  // Keep cached slot box accurate when the workspace window or sidebars resize.
  useEffect(() => {
    const convEl = conversationRef.current;
    if (!convEl || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (activeAnimationRef.current) return;
      const measured = measureRelativeBox(activeSlotRef.current, convEl);
      if (measured) lastMeasuredBoxRef.current = measured;
    });
    observer.observe(convEl);
    return () => observer.disconnect();
  }, [mode]);

  // Clean up inline outgoing ghost once its exit transition finishes.
  useEffect(() => {
    const ghostId = machine.inlineGhost?.id;
    if (ghostId === undefined) return;
    const timer = window.setTimeout(() => {
      setMachine((prev) =>
        prev.inlineGhost?.id === ghostId ? { ...prev, inlineGhost: null } : prev,
      );
    }, GHOST_CLEANUP_MS);
    return () => window.clearTimeout(timer);
  }, [machine.inlineGhost?.id]);

  // Clean up floating cross-mode ghost once its exit transition finishes.
  useEffect(() => {
    const ghostId = floatingGhost?.id;
    if (ghostId === undefined) return;
    const timer = window.setTimeout(() => {
      setFloatingGhost((prev) => (prev?.id === ghostId ? null : prev));
    }, GHOST_CLEANUP_MS);
    return () => window.clearTimeout(timer);
  }, [floatingGhost?.id]);

  // Release entrance animation classes (and will-change compositor layer) once animation finishes.
  useEffect(() => {
    if (machine.enterPhase === "idle" || machine.enterPhase === "flip") return;
    const key = machine.enterKey;
    const timer = window.setTimeout(() => {
      setMachine((prev) =>
        prev.enterKey === key && prev.enterPhase !== "idle"
          ? { ...prev, enterPhase: "idle" }
          : prev,
      );
    }, ENTER_PHASE_CLEANUP_MS);
    return () => window.clearTimeout(timer);
  }, [machine.enterKey, machine.enterPhase]);

  // Ensure any running WAAPI animation cancels cleanly on unmount.
  useEffect(() => () => {
    activeAnimationRef.current?.cancel();
    activeAnimationRef.current = null;
  }, []);

  const enterLayerClass =
    machine.enterPhase === "swap" || machine.enterPhase === "cross"
      ? "pp-companion-layer pp-companion-layer-in"
      : machine.enterPhase === "initial"
        ? "pp-companion-layer pp-companion-layer-initial"
        : "pp-companion-layer";

  const renderSlotContent = (slotSize: CompanionStageMode) => {
    const activeGhost =
      machine.inlineGhost && machine.inlineGhost.size === slotSize
        ? machine.inlineGhost
        : null;
    const boxStyle = {
      "--pp-switch-dir": String(machine.dir),
    } as CSSProperties;

    return (
      <div
        ref={activeSlotRef}
        className="pp-companion-switch-box"
        data-size={slotSize}
        style={boxStyle}
      >
        {activeGhost && (
          <span
            key={`out-${activeGhost.id}`}
            className="pp-companion-layer pp-companion-layer-out"
            style={{ "--pp-switch-dir": String(activeGhost.dir) } as CSSProperties}
            aria-hidden="true"
          >
            <PartnerAvatar agent={activeGhost.partner} size={slotSize} />
          </span>
        )}
        <span key={machine.enterKey} className={enterLayerClass}>
          <PartnerAvatar
            agent={partner}
            size={slotSize}
            interactive
            scene={scene}
            gazeContainerRef={gazeContainerRef}
            onPetTap={onPetTap}
            onPetDoubleClick={onPetDoubleClick}
            title={title}
          />
        </span>
      </div>
    );
  };

  const renderHeroCompanion = () => (
    <div className="pp-empty-companion-wrap">
      {whisper && (
        <div className="pp-dot-companion-bubble" role="status" data-scene={scene}>
          {whisper}
        </div>
      )}
      {renderSlotContent("hero")}
    </div>
  );

  return (
    <div
      ref={conversationRef}
      className="agent-conversation"
      data-floating-companion={(mode === "dot" && Boolean(partner)) || undefined}
    >
      {floatingGhost && (
        <div
          key={`float-out-${floatingGhost.id}`}
          className="pp-companion-floating-ghost"
          data-size={floatingGhost.size}
          aria-hidden="true"
          style={
            {
              left: `${floatingGhost.rect.left}px`,
              top: `${floatingGhost.rect.top}px`,
              width: `${floatingGhost.rect.width}px`,
              height: `${floatingGhost.rect.height}px`,
              "--pp-switch-dir": String(floatingGhost.dir),
            } as CSSProperties
          }
        >
          {floatingGhost.size === "dot" && (
            <div
              className="pp-dot-companion-veil pp-companion-veil-out"
              aria-hidden="true"
            />
          )}
          <span className="pp-companion-layer pp-companion-layer-out">
            <PartnerAvatar agent={floatingGhost.partner} size={floatingGhost.size} />
          </span>
        </div>
      )}

      {mode === "dot" && partner && (
        <div className="pp-dot-companion-stage" data-scene={scene}>
          <div className="pp-dot-companion-core">
            <div
              className={`pp-dot-companion-veil${machine.veilEnter ? " pp-companion-veil-in" : ""}`}
              aria-hidden="true"
            />
            {whisper && (
              <div className="pp-dot-companion-bubble" role="status" data-scene={scene}>
                {whisper}
              </div>
            )}
            <div className="pp-dot-companion-hit">
              {renderSlotContent("dot")}
            </div>
          </div>
        </div>
      )}

      {children({ renderHeroCompanion })}
    </div>
  );
});
