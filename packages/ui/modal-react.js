import { createElement, forwardRef, useId, useImperativeHandle, useLayoutEffect, useRef } from "react";

export const Modal = forwardRef(function Modal({
  open, title, description, children, actions, size = "regular", className, onCancel, onKeyDown, ...props
}, ref) {
  const dialog = useRef(null);
  const titleId = useId();
  const descriptionId = useId();
  useImperativeHandle(ref, () => dialog.current, []);
  useLayoutEffect(() => {
    const element = dialog.current;
    if (open && !element.open) {
      element.showModal();
      // Prevent native showModal() from painting an unwanted focus ring on the top-right close button
      // when no explicit [autofocus] target is present; keyboard Esc/Tab navigation stays intact.
      if (!element.querySelector("[autofocus]")) {
        element.focus({ preventScroll: true });
      }
    }
    if (!open && element.open) element.close();
  }, [open]);

  return createElement("dialog", {
    ...props,
    ref: dialog,
    tabIndex: props.tabIndex ?? -1,
    className: className ? `keyline-modal ${className}` : "keyline-modal",
    "data-size": size,
    "aria-labelledby": props["aria-labelledby"] ?? titleId,
    "aria-describedby": props["aria-describedby"] ?? (description == null ? undefined : descriptionId),
    onKeyDown: (event) => {
      onKeyDown?.(event);
      if (event.defaultPrevented || event.key !== "Escape" || event.repeat
        || event.nativeEvent.isComposing || event.keyCode === 229) return;
      if (document.fullscreenElement || document.webkitFullscreenElement) return;
      event.preventDefault();
      onCancel();
    },
    onCancel: (event) => {
      if (event.target !== event.currentTarget) return;
      if (document.fullscreenElement || document.webkitFullscreenElement) {
        event.preventDefault();
        return;
      }
      event.preventDefault();
      onCancel();
    },
  },
  createElement("header", { className: "keyline-modal-heading" },
    createElement("h2", { id: titleId, className: "keyline-modal-title" }, title),
    description == null ? null
      : createElement("div", { id: descriptionId, className: "keyline-modal-description" }, description),
  ),
  children == null ? null : createElement("div", { className: "keyline-modal-body" }, children),
  actions == null ? null : createElement("footer", { className: "keyline-modal-actions" }, actions),
  );
});
