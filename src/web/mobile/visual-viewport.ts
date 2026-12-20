// The browser may reveal a field before the keyboard finishes resizing. Move
// just its own form or message stream, never the list or tab behind it.
function revealFocusedField() {
  const field = document.activeElement;
  if (!field?.matches("input, textarea, select")) return;
  let scroller = field.closest(".kl-web-auth-page, .m-sheet-body, .m-scroll, .m-chat-stream, .keyline-modal-body");
  if (scroller?.matches(".keyline-modal-body") && scroller.clientHeight >= scroller.scrollHeight) {
    scroller = scroller.closest(".keyline-modal");
  }
  if (!scroller || scroller.clientHeight >= scroller.scrollHeight) return;
  const bounds = scroller.getBoundingClientRect();
  const rect = field.getBoundingClientRect();
  const gap = Math.min(12, Math.max(0, (bounds.height - rect.height) / 2));
  if (rect.top < bounds.top + gap) scroller.scrollTop += rect.top - bounds.top - gap;
  else if (rect.bottom > bounds.bottom - gap) scroller.scrollTop += rect.bottom - bounds.bottom + gap;
}

export function bindMobileViewport() {
  const root = document.documentElement;
  const viewport = window.visualViewport;
  let frame = 0;

  function reset() {
    root.style.removeProperty("--m-vvh");
    root.style.removeProperty("--m-vv-top");
  }

  function measure() {
    // Leave pinch zoom to the browser. Never collapse a backgrounded page.
    const height = viewport?.height ?? window.innerHeight;
    if (height <= 0) return false;
    if (viewport && viewport.scale !== 1) {
      reset();
      return false;
    }
    // iOS can pan by a full keyboard even when innerHeight already equals vv.height.
    const top = Math.max(0, viewport?.offsetTop ?? 0);
    root.style.setProperty("--m-vvh", `${height}px`);
    root.style.setProperty("--m-vv-top", `${top}px`);
    return true;
  }

  function sync() {
    if (frame) window.cancelAnimationFrame(frame);
    if (!measure()) return;
    // WebKit can report the new height before the pan. Re-read both together,
    // then allow the conversation's ResizeObserver to pin before revealing a field.
    frame = window.requestAnimationFrame(() => {
      if (measure() && document.activeElement?.matches("input, textarea, select")) {
        frame = window.requestAnimationFrame(revealFocusedField);
      }
    });
  }

  sync();
  viewport?.addEventListener("resize", sync);
  viewport?.addEventListener("scroll", sync);
  window.addEventListener("resize", sync);
  window.addEventListener("pageshow", sync);
  document.addEventListener("focusin", sync);
  return () => {
    window.cancelAnimationFrame(frame);
    viewport?.removeEventListener("resize", sync);
    viewport?.removeEventListener("scroll", sync);
    window.removeEventListener("resize", sync);
    window.removeEventListener("pageshow", sync);
    document.removeEventListener("focusin", sync);
    reset();
  };
}
