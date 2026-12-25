import {
  Children,
  Fragment,
  createElement,
  forwardRef,
  isValidElement,
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

function classNames(base, className) {
  return className ? `${base} ${className}` : base;
}

function readNodeText(node) {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(readNodeText).join("");
  if (isValidElement(node)) return readNodeText(node.props?.children);
  return "";
}

function parseOptionEntries(children) {
  const entries = [];
  const visit = (nodes, groupDisabled = false) => {
    Children.forEach(nodes, (child) => {
      if (!isValidElement(child)) return;
      if (child.type === Fragment) {
        visit(child.props?.children, groupDisabled);
        return;
      }
      if (child.type === "optgroup") {
        const label = typeof child.props?.label === "string" ? child.props.label : "";
        const disabled = groupDisabled || Boolean(child.props?.disabled);
        const items = [];
        Children.forEach(child.props?.children, (opt) => {
          if (!isValidElement(opt) || opt.type !== "option") return;
          const text = readNodeText(opt.props?.children).trim();
          const val = opt.props?.value !== undefined ? String(opt.props.value) : text;
          const desc = typeof opt.props?.["data-description"] === "string"
            ? opt.props["data-description"].trim()
            : "";
          items.push({
            value: val,
            label: text || val,
            description: desc || undefined,
            disabled: disabled || Boolean(opt.props?.disabled),
          });
        });
        if (items.length > 0) {
          entries.push({ kind: "group", label, items });
        }
        return;
      }
      if (child.type === "option") {
        const text = readNodeText(child.props?.children).trim();
        const val = child.props?.value !== undefined ? String(child.props.value) : text;
        const desc = typeof child.props?.["data-description"] === "string"
          ? child.props["data-description"].trim()
          : "";
        entries.push({
          kind: "option",
          value: val,
          label: text || val,
          description: desc || undefined,
          disabled: groupDisabled || Boolean(child.props?.disabled),
        });
      }
    });
  };
  visit(children, false);
  return entries;
}

function flattenOptions(entries) {
  const flat = [];
  for (const entry of entries) {
    if (entry.kind === "group") flat.push(...entry.items);
    else flat.push(entry);
  }
  return flat;
}

function CheckIcon() {
  return createElement("svg", {
    className: "keyline-capsule-select-check",
    width: 12,
    height: 12,
    viewBox: "0 0 16 16",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 2,
    strokeLinecap: "round",
    strokeLinejoin: "round",
    "aria-hidden": true,
  }, createElement("path", { d: "M3.2 8.4 6.5 11.6 12.8 4.8" }));
}

export const CapsuleSelect = forwardRef(function CapsuleSelect({
  className,
  selectedLabel,
  variant,
  value,
  defaultValue,
  onChange,
  disabled = false,
  id,
  name,
  dir,
  title,
  autoFocus,
  children,
  "aria-label": ariaLabel,
  "aria-labelledby": ariaLabelledby,
  "aria-describedby": ariaDescribedby,
  "aria-invalid": ariaInvalid,
  onClick,
  onKeyDown,
  onFocus,
  onBlur,
  tabIndex,
  ...rest
}, ref) {
  const rootRef = useRef(null);
  const triggerRef = useRef(null);
  const menuRef = useRef(null);
  const openingEdgeRef = useRef("selected");
  const listboxId = useId();
  const [open, setOpen] = useState(false);
  const [uncontrolledValue, setUncontrolledValue] = useState(() => (
    defaultValue !== undefined ? String(defaultValue) : ""
  ));
  const [menuStyle, setMenuStyle] = useState(null);
  const [placement, setPlacement] = useState("down");

  useImperativeHandle(ref, () => triggerRef.current, []);

  const entries = useMemo(() => parseOptionEntries(children), [children]);
  const flatOptions = useMemo(() => flattenOptions(entries), [entries]);
  const hasDescriptions = useMemo(() => flatOptions.some((opt) => Boolean(opt.description)), [flatOptions]);
  const isControlled = value !== undefined;
  const currentValue = isControlled
    ? String(value ?? "")
    : (uncontrolledValue || flatOptions[0]?.value || "");
  const activeOption = useMemo(
    () => flatOptions.find((opt) => opt.value === currentValue),
    [flatOptions, currentValue],
  );
  const displayLabel = selectedLabel !== undefined && selectedLabel !== ""
    ? selectedLabel
    : (activeOption?.label ?? "");

  const closeMenu = useCallback((restoreFocus = false) => {
    setOpen(false);
    if (restoreFocus) {
      requestAnimationFrame(() => triggerRef.current?.focus({ preventScroll: true }));
    }
  }, []);

  const updateMenuPosition = useCallback(() => {
    const trigger = triggerRef.current;
    const menu = menuRef.current;
    if (!trigger || typeof window === "undefined") return;
    const rect = trigger.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const edgePad = 12;
    const gap = 6;
    const minW = Math.max(Math.ceil(rect.width), hasDescriptions ? 228 : 148);
    const maxW = Math.min(hasDescriptions ? 336 : 300, Math.max(160, vw - edgePad * 2));
    const measuredW = menu ? Math.ceil(menu.getBoundingClientRect().width) : 0;
    const width = Math.min(maxW, Math.max(minW, measuredW || minW));

    // Right-align when trigger sits in the right half (standard settings rows & modal footers).
    const preferEnd = rect.left + rect.width / 2 > vw / 2;
    let left = preferEnd ? rect.right - width : rect.left;
    left = Math.max(edgePad, Math.min(vw - width - edgePad, left));

    const spaceBelow = Math.max(0, vh - rect.bottom - edgePad - gap);
    const spaceAbove = Math.max(0, rect.top - edgePad - gap);
    const estimatedRowH = hasDescriptions ? 46 : 31;
    const estimatedH = Math.min(320, Math.max(64, flatOptions.length * estimatedRowH + 14));
    const measuredH = menu ? Math.ceil(menu.scrollHeight + 2) : estimatedH;
    const desiredH = Math.min(320, Math.max(estimatedH, measuredH));

    const openUp = spaceBelow < Math.min(desiredH, 180) && spaceAbove > spaceBelow;
    const maxHeight = Math.max(96, Math.min(320, openUp ? spaceAbove : spaceBelow));

    setPlacement(openUp ? "up" : "down");
    setMenuStyle({
      left: `${Math.round(left)}px`,
      ...(openUp
        ? { bottom: `${Math.round(vh - rect.top + gap)}px`, top: "auto" }
        : { top: `${Math.round(rect.bottom + gap)}px`, bottom: "auto" }),
      minWidth: `${Math.round(minW)}px`,
      maxWidth: `${Math.round(maxW)}px`,
      maxHeight: `${Math.round(maxHeight)}px`,
    });
  }, [flatOptions.length, hasDescriptions]);

  // Promote menu into browser top-layer via Popover API when supported so it sits
  // cleanly above <dialog> modals and never gets clipped by overflow: hidden.
  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!menu) return;
    const supportsPopover = typeof menu.showPopover === "function" && typeof menu.hidePopover === "function";
    if (open) {
      if (supportsPopover) {
        try {
          if (!menu.matches(":popover-open")) menu.showPopover();
        } catch {
          // Fall back to fixed positioning if showPopover throws.
        }
      }
      updateMenuPosition();
      const raf = requestAnimationFrame(() => {
        updateMenuPosition();
        const items = Array.from(menu.querySelectorAll('[role="option"]:not(:disabled)'));
        if (items.length === 0) {
          menu.focus({ preventScroll: true });
          return;
        }
        let target;
        if (openingEdgeRef.current === "first") {
          target = items[0];
        } else if (openingEdgeRef.current === "last") {
          target = items[items.length - 1];
        } else {
          target = items.find((el) => el.getAttribute("aria-selected") === "true") ?? items[0];
        }
        openingEdgeRef.current = "selected";
        target?.focus({ preventScroll: true });
        target?.scrollIntoView?.({ block: "nearest" });
      });
      return () => cancelAnimationFrame(raf);
    }
    if (supportsPopover) {
      try {
        if (menu.matches(":popover-open")) menu.hidePopover();
      } catch {
        // Ignore if already hidden or detached.
      }
    }
  }, [open, updateMenuPosition]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event) => {
      const path = typeof event.composedPath === "function" ? event.composedPath() : [];
      if (
        (rootRef.current && (path.includes(rootRef.current) || rootRef.current.contains(event.target)))
        || (menuRef.current && (path.includes(menuRef.current) || menuRef.current.contains(event.target)))
      ) {
        return;
      }
      closeMenu(false);
    };
    const onDocKeyDown = (event) => {
      if (event.key !== "Escape") return;
      if (event.defaultPrevented || event.nativeEvent?.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      event.stopPropagation();
      closeMenu(true);
    };
    const onResize = () => updateMenuPosition();
    const onScroll = (event) => {
      const target = event.target;
      if (target && menuRef.current?.contains(target)) return;
      closeMenu(false);
    };
    const onWindowBlur = () => closeMenu(false);

    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onDocKeyDown, true);
    window.addEventListener("resize", onResize);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("blur", onWindowBlur);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onDocKeyDown, true);
      window.removeEventListener("resize", onResize);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("blur", onWindowBlur);
    };
  }, [open, closeMenu, updateMenuPosition]);

  const commitValue = useCallback((nextValue) => {
    if (!isControlled) setUncontrolledValue(nextValue);
    closeMenu(true);
    if (nextValue === currentValue) return;
    if (typeof onChange === "function") {
      const target = { value: nextValue, name: name ?? "", id: id ?? "" };
      onChange({
        target,
        currentTarget: target,
        type: "change",
        preventDefault() {},
        stopPropagation() {},
      });
    }
  }, [isControlled, closeMenu, currentValue, onChange, name, id]);

  const handleTriggerClick = (event) => {
    onClick?.(event);
    if (event.defaultPrevented || disabled || flatOptions.length === 0) return;
    openingEdgeRef.current = "selected";
    setOpen((prev) => !prev);
  };

  const handleTriggerKeyDown = (event) => {
    onKeyDown?.(event);
    if (event.defaultPrevented || disabled || flatOptions.length === 0) return;
    if (event.nativeEvent?.isComposing || event.keyCode === 229) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      openingEdgeRef.current = open ? (event.key === "ArrowUp" ? "last" : "first") : "selected";
      setOpen(true);
    }
  };

  const handleMenuKeyDown = (event) => {
    if (!open || event.defaultPrevented || event.nativeEvent?.isComposing || event.keyCode === 229) return;
    if (event.key === "Tab") {
      event.preventDefault();
      closeMenu(true);
      return;
    }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    const menu = menuRef.current;
    if (!menu) return;
    const items = Array.from(menu.querySelectorAll('[role="option"]:not(:disabled)'));
    if (items.length === 0) return;
    event.preventDefault();
    const activeIdx = items.indexOf(document.activeElement);
    if (event.key === "Home" || (event.key === "ArrowDown" && activeIdx === -1)) {
      items[0]?.focus();
      return;
    }
    if (event.key === "End" || (event.key === "ArrowUp" && activeIdx === -1)) {
      items[items.length - 1]?.focus();
      return;
    }
    const step = event.key === "ArrowUp" ? -1 : 1;
    items[(activeIdx + step + items.length) % items.length]?.focus();
  };

  const renderOption = (opt, key) => {
    const selected = opt.value === currentValue;
    return createElement("button", {
      key,
      type: "button",
      role: "option",
      tabIndex: -1,
      disabled: opt.disabled || disabled,
      "aria-selected": selected,
      className: "keyline-capsule-select-option",
      "data-has-desc": opt.description ? "true" : undefined,
      onClick: (event) => {
        event.stopPropagation();
        if (opt.disabled || disabled) return;
        commitValue(opt.value);
      },
    },
    createElement("span", { className: "keyline-capsule-select-option-body" },
      createElement("span", { className: "keyline-capsule-select-option-label" }, opt.label),
      opt.description
        ? createElement("span", { className: "keyline-capsule-select-option-desc" }, opt.description)
        : null,
    ),
    createElement("span", { className: "keyline-capsule-select-option-mark", "aria-hidden": true },
      selected ? createElement(CheckIcon) : null,
    ));
  };

  return createElement("span", {
    ref: rootRef,
    className: classNames("keyline-capsule-select", className),
    "data-variant": variant,
    "data-open": open ? "true" : undefined,
    dir,
  },
  createElement("span", { className: "keyline-capsule-select-measure", "aria-hidden": true },
    createElement("span", { className: "keyline-capsule-select-label" }, displayLabel),
  ),
  createElement("button", {
    ...rest,
    ref: triggerRef,
    id,
    type: "button",
    role: "combobox",
    disabled,
    autoFocus,
    title,
    tabIndex,
    "aria-label": ariaLabel,
    "aria-labelledby": ariaLabelledby,
    "aria-describedby": ariaDescribedby,
    "aria-invalid": ariaInvalid,
    "aria-haspopup": "listbox",
    "aria-expanded": open,
    "aria-controls": open ? listboxId : undefined,
    className: "keyline-select keyline-capsule-select-trigger",
    onClick: handleTriggerClick,
    onKeyDown: handleTriggerKeyDown,
    onFocus,
    onBlur,
  }, createElement("span", { className: "keyline-capsule-select-sr" }, displayLabel)),
  variant === "compact"
    ? createElement("span", { className: "keyline-capsule-select-indicator", "aria-hidden": true })
    : null,
  createElement("div", {
    ref: menuRef,
    id: listboxId,
    role: "listbox",
    popover: "manual",
    tabIndex: -1,
    dir,
    "aria-label": ariaLabel || title,
    "data-open": open ? "true" : "false",
    "data-placement": placement,
    className: "keyline-capsule-select-menu",
    style: menuStyle ?? undefined,
    onKeyDown: handleMenuKeyDown,
    onClick: (event) => event.stopPropagation(),
  }, entries.map((entry, idx) => (
    entry.kind === "group"
      ? createElement("div", {
          key: `g-${idx}`,
          className: "keyline-capsule-select-group",
          role: "group",
          "aria-label": entry.label,
        },
        entry.label
          ? createElement("div", { className: "keyline-capsule-select-group-label", "aria-hidden": true }, entry.label)
          : null,
        entry.items.map((opt, optIdx) => renderOption(opt, `g-${idx}-${optIdx}-${opt.value}`)),
      )
      : renderOption(entry, `o-${idx}-${entry.value}`)
  ))));
});
