import { createElement, forwardRef, useImperativeHandle, useLayoutEffect, useRef } from "react";
import { Modal } from "./modal-react.js";
import { attachSegmentedCapsule } from "./segmented-capsule.js";
import { attachSelectionList } from "./selection-list.js";
export { Modal };
export { Popover } from "./popover.js";
export { Menu } from "./menu.js";
export { Tooltip } from "./tooltip-react.js";

function classNames(base, className) {
  return className ? `${base} ${className}` : base;
}

export const TextField = forwardRef(function TextField({ className, ...props }, ref) {
  return createElement("input", { ...props, ref, className: classNames("keyline-input", className) });
});

export const Switch = forwardRef(function Switch({ className, ...props }, ref) {
  return createElement("input", {
    ...props, ref, type: "checkbox", role: "switch", className: classNames("keyline-switch", className),
  });
});

export const Button = forwardRef(function Button({
  as = "button", className, type, variant = "capsule", iconOnly, size, ...props
}, ref) {
  return createElement(as, {
    ...props,
    ref,
    type: type ?? (as === "button" ? "button" : undefined),
    className: classNames("keyline-button", className),
    "data-variant": variant,
    "data-icon-only": iconOnly || undefined,
    "data-size": size,
  });
});

function setCancelAutofocus(button) {
  // Set the native attribute so showModal() can find it even while the dialog is closed.
  if (button) button.autofocus = true;
}

function defaultCancelLabel() {
  return typeof document !== "undefined" && document.documentElement?.lang?.toLowerCase().startsWith("en")
    ? "Cancel"
    : "取消";
}

export const ConfirmModal = forwardRef(function ConfirmModal({
  onCancel, onConfirm, cancelLabel, confirmLabel, busy = false, destructive = false, ...props
}, ref) {
  const resolvedCancelLabel = cancelLabel ?? defaultCancelLabel();
  function cancel() {
    if (!busy) onCancel();
  }

  return createElement(Modal, {
    ...props,
    ref,
    size: "compact",
    onCancel: cancel,
    "aria-busy": busy || undefined,
    actions: [
      createElement(Button, {
        key: "cancel", ref: setCancelAutofocus, variant: "text", disabled: busy, onClick: cancel,
      }, resolvedCancelLabel),
      createElement(Button, {
        key: "confirm",
        variant: "filled",
        "data-destructive": destructive ? "" : undefined,
        disabled: busy,
        onClick: onConfirm,
      }, confirmLabel),
    ],
  });
});

export const Toolbar = forwardRef(function Toolbar({ className, role = "group", ...props }, ref) {
  return createElement("div", {
    ...props,
    ref,
    role,
    className: classNames("keyline-ui-toolbar", className),
  });
});

export const Card = forwardRef(function Card({ className, layer, ...props }, ref) {
  return createElement("div", {
    ...props,
    ref,
    className: classNames("keyline-card", className),
    "data-card-layer": layer,
  });
});

export const ActionCapsule = forwardRef(function ActionCapsule({ className, ...props }, ref) {
  return createElement("div", {
    ...props,
    ref,
    className: classNames("keyline-action-capsule", className),
  });
});

export const SegmentedCapsule = forwardRef(function SegmentedCapsule({ className, role = "group", ...props }, ref) {
  const group = useRef(null);
  useImperativeHandle(ref, () => group.current, []);
  useLayoutEffect(() => attachSegmentedCapsule(group.current), []);
  return createElement(ActionCapsule, {
    ...props,
    ref: group,
    role,
    className: classNames("keyline-segmented-capsule", className),
  });
});

export const SelectionList = forwardRef(function SelectionList({ className, role = "group", ...props }, ref) {
  const list = useRef(null);
  useImperativeHandle(ref, () => list.current, []);
  useLayoutEffect(() => attachSelectionList(list.current), []);
  return createElement("div", { ...props, role, ref: list, className: classNames("keyline-selection-list", className) });
});

export const SelectionListGroup = forwardRef(function SelectionListGroup({ className, role = "group", ...props }, ref) {
  return createElement("div", { ...props, role, ref, className: classNames("keyline-selection-list-group", className) });
});

export const SelectionListItem = forwardRef(function SelectionListItem({ className, type = "button", ...props }, ref) {
  return createElement("button", { ...props, type, ref, className: classNames("keyline-selection-list-item", className) });
});

export const CapsuleSelect = forwardRef(function CapsuleSelect({ className, selectedLabel, variant, ...props }, ref) {
  return createElement("span", { className: classNames("keyline-capsule-select", className), "data-variant": variant, dir: props.dir },
    createElement("span", { className: "keyline-capsule-select-measure", "aria-hidden": true },
      createElement("span", { className: "keyline-capsule-select-label" }, selectedLabel),
    ),
    createElement("select", { ...props, ref, className: "keyline-select" }),
    variant === "compact"
      ? createElement("span", { className: "keyline-capsule-select-indicator", "aria-hidden": true })
      : null,
  );
});

export function ShortcutKeys({ className, keys, ...props }) {
  return createElement("span", {
    ...props,
    className: classNames("keyline-ui-shortcut-keys", className),
  }, keys.map((key, index) => {
    const isReturn = /^(?:enter|return|↵|⏎)$/i.test(key);
    return createElement("kbd", {
      key: `${index}-${key}`,
      className: "keyline-keycap",
      "data-key": isReturn ? "return" : undefined,
    }, isReturn ? "Enter" : key);
  }));
}
