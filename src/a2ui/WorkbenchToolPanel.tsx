import {
  createContext, useContext, useLayoutEffect, useMemo, useRef, useState,
  type Dispatch, type ReactNode, type RefObject, type SetStateAction,
} from "react";
import { createPortal } from "react-dom";
import { WorkbenchSchemaTool } from "../panels/WorkbenchSchemaTool";
import { ToolPanelHost } from "./ToolPanelHost";
import { canTransferPanel, type WorkbenchPanelProps } from "./workbench-transfer";

interface PanelSession {
  slot: HTMLElement;
  panel: WorkbenchPanelProps;
  generation: number;
}

interface Workbench {
  orgId: string;
  transfer: RefObject<number | null>;
  host: HTMLDivElement;
  activeSlot?: HTMLElement;
  parking: RefObject<HTMLDivElement | null>;
  setSession: Dispatch<SetStateAction<PanelSession | null>>;
}

const WorkbenchContext = createContext<Workbench | null>(null);

function WorkbenchContent(props: WorkbenchPanelProps) {
  return props.form
    ? <WorkbenchSchemaTool {...props} form={props.form} />
    : <ToolPanelHost {...props} />;
}

/** React keeps the tool and its RPC session mounted while only its slot changes. */
export function ToolWorkbenchProvider({ orgId, transfer, children }: {
  orgId?: string | null;
  transfer: RefObject<number | null>;
  children: ReactNode;
}) {
  const parking = useRef<HTMLDivElement>(null);
  const [session, setSession] = useState<PanelSession | null>(null);
  const workbench = useMemo(() => orgId && typeof document !== "undefined"
    ? { orgId, transfer, host: document.createElement("div"), parking, setSession }
    : null, [orgId, transfer]);
  // A restored task can carry an old nonce. Only the explicit swap in this
  // commit may adopt the source panel, never an ordinary navigation click.
  useLayoutEffect(() => { transfer.current = null; });

  return (
    <WorkbenchContext.Provider value={workbench}>
      <div key={orgId} ref={parking} style={{ display: "contents" }} />
      {children}
      {workbench && session && session.panel.returnOrgId === orgId && createPortal(
        <WorkbenchContent key={session.generation} {...session.panel} />, workbench.host,
      )}
    </WorkbenchContext.Provider>
  );
}

// Older WebKit versions reset iframe state on any DOM reparent. Leave the
// portal in place and fit it to the slot, below the workspace's popovers.
function fitToSlot(host: HTMLElement, slot: HTMLElement) {
  const drawer = slot.closest(".pp-ws-drawer");
  const fit = () => {
    const { left, top, width, height } = slot.getBoundingClientRect();
    host.style.display = width && height && getComputedStyle(slot).visibility === "visible" ? "" : "none";
    // The drawer has its own stacking context in fullscreen.
    host.style.zIndex = String(1 + (drawer ? Number.parseInt(getComputedStyle(drawer).zIndex, 10) || 0 : 0));
    host.style.left = left + "px";
    host.style.top = top + "px";
    host.style.width = width + "px";
    host.style.height = height + "px";
  };
  host.style.position = "fixed";
  fit();
  const resize = new ResizeObserver(fit);
  resize.observe(slot);
  if (drawer) resize.observe(drawer);
  const followAncestor = (event: Event) => {
    if (event.target instanceof Node && event.target.contains(slot)) fit();
  };
  window.addEventListener("resize", fit);
  document.addEventListener("scroll", followAncestor, true);
  document.addEventListener("transitionend", followAncestor, true);
  return () => {
    resize.disconnect();
    window.removeEventListener("resize", fit);
    document.removeEventListener("scroll", followAncestor, true);
    document.removeEventListener("transitionend", followAncestor, true);
  };
}

function allowsMove(element: HTMLElement): element is HTMLElement & {
  moveBefore(node: Node, before: Node | null): void;
} {
  return "moveBefore" in element && typeof element.moveBefore === "function";
}

// moveBefore preserves an iframe's document but the outer document can
// collapse its selection and reset scroll offsets on the moved elements.
function preserveViewport(host: HTMLElement) {
  const root = host.firstElementChild;
  const selection = window.getSelection();
  const highlighted = selection && !selection.isCollapsed && selection.anchorNode && selection.focusNode
    && host.contains(selection.anchorNode) && host.contains(selection.focusNode)
    ? [selection.anchorNode, selection.anchorOffset, selection.focusNode, selection.focusOffset] as const : null;
  const scrollers = [host, ...host.querySelectorAll("div, pre, textarea")]
    .filter(node => node.scrollTop || node.scrollLeft)
    .map(node => ({ node, top: node.scrollTop, left: node.scrollLeft }));
  return () => {
    if (!root || host.firstElementChild !== root) return;
    for (const { node, top, left } of scrollers) node.scrollTo(left, top);
    if (highlighted && selection?.isCollapsed
      && host.contains(highlighted[0]) && host.contains(highlighted[2])) {
      try { selection.setBaseAndExtent(...highlighted); }
      catch { /* A live surface update may already have replaced the selected text. */ }
    }
  };
}

function connect(workbench: Workbench, slot: HTMLElement, placement: "tool" | "task", form: boolean) {
  const { host, parking, setSession } = workbench;
  const shelf = parking.current!;
  workbench.activeSlot = slot;
  // Reuse the existing direct-child scroll rules inside the padded outer frame.
  host.className = form ? (placement === "tool" ? "tools-ws-schema-inner" : "")
    : placement === "tool" ? "tools-ws-a2ui-frame" : "pp-ws-tools-a2ui";
  host.style.cssText = "";
  host.style.padding = "0";
  host.style.display = "";
  let detach: () => void;
  if (allowsMove(slot) && allowsMove(shelf)) {
    if (host.isConnected) slot.moveBefore(host, null);
    else slot.append(host);
    detach = () => {
      if (shelf.isConnected && host.isConnected) shelf.moveBefore(host, null);
    };
  } else if (form) {
    slot.append(host);
    detach = () => host.remove();
  } else {
    if (!host.isConnected) shelf.append(host);
    detach = fitToSlot(host, slot);
  }
  return () => {
    if (workbench.activeSlot !== slot) return;
    workbench.activeSlot = undefined;
    // Park before React removes the old subtree. The destination may register
    // during the next layout effect when the task sidebar opens.
    const restore = preserveViewport(host);
    host.style.display = "none";
    detach();
    queueMicrotask(() => {
      if (!workbench.activeSlot) setSession(prev => prev?.slot === slot ? null : prev);
      else restore();
    });
  };
}

export function WorkbenchToolPanel(panel: WorkbenchPanelProps) {
  const provider = useContext(WorkbenchContext);
  const slot = useRef<HTMLDivElement>(null);
  const { placement, version } = panel;
  const form = Boolean(panel.form);
  const eligible = placement === "tool" || panel.returnScope?.startsWith("task:");
  const workbench = eligible && provider?.orgId === panel.returnOrgId ? provider : null;

  useLayoutEffect(() => {
    if (workbench && slot.current) return connect(workbench, slot.current, placement, form);
  }, [workbench, placement, form]);
  useLayoutEffect(() => {
    const target = slot.current;
    if (!workbench || !target) return;
    const requestedTransfer = workbench.transfer.current;
    workbench.setSession(prev => {
      // A new slot on the same side is a keyed refresh. A changed task beside
      // the same main tool only updates routing and the capture callback.
      const keep = prev && (prev.slot === target
        ? prev.panel.toolId === panel.toolId && prev.panel.version === version
        : canTransferPanel(prev.panel, panel, requestedTransfer));
      return { slot: target, panel, generation: (prev?.generation ?? 0) + (keep ? 0 : 1) };
    });
  });

  if (eligible && provider && panel.returnOrgId && !workbench) return null;
  return workbench
    ? <div ref={slot} style={{ display: "flex", flexDirection: "column", flex: 1, minHeight: 0, minWidth: 0 }} />
    : <WorkbenchContent {...panel} />;
}
