// A one-shot probe. No event listeners, focus changes or synthetic page input.
((x, y) => {
  const w = window.innerWidth, h = window.innerHeight;
  const element = document.elementFromPoint(x * w, y * h);
  const result = { url: location.href, kind: "page" };
  const input = document.activeElement;
  const secret = input?.matches?.('input[type=password], [autocomplete="one-time-code"]');
  if (!secret) {
    const text = input?.matches?.('textarea, input[type=text], input[type=search], input:not([type])') &&
      typeof input.selectionStart === "number" ? input.value.slice(input.selectionStart, input.selectionEnd)
      : String(window.getSelection?.() || "");
    result.selection = text.trim().slice(0, 2400);
  }
  if (!element || element === document.documentElement || element === document.body) return result;
  const tag = element.localName;
  if (tag === "canvas" || tag === "iframe" || tag === "video") {
    result.kind = tag === "canvas" ? "canvas" : "surface";
    return result;
  }
  const rect = element.getBoundingClientRect();
  if (tag === "img" && rect.width > 2 && rect.height > 2) {
    const area = { left: Math.max(0, rect.left / w), top: Math.max(0, rect.top / h),
      right: Math.min(1, rect.right / w), bottom: Math.min(1, rect.bottom / h) };
    if (area.right > area.left && area.bottom > area.top) {
      result.kind = "image";
      result.image = area;
    }
  }
  // Preserve the element under the original press, not the cursor position
  // after the user moves into the menu. Never copy form values or markup.
  const path = [];
  for (let el = element; el && path.length < 40; el = el.parentElement) {
    if (el.id && el.id.length < 100 && window.CSS?.escape) {
      path.unshift("#" + CSS.escape(el.id));
      break;
    }
    let index = 1;
    for (let p = el.previousElementSibling; p; p = p.previousElementSibling) {
      if (p.localName === el.localName) index++;
    }
    path.unshift(el.localName + ":nth-of-type(" + index + ")");
  }
  const editable = element.closest("input, textarea, select, [contenteditable]");
  result.element = {
    tagName: tag, cssSelector: path.join(" > "),
    textPreview: editable ? "" : String(element.innerText || element.alt || element.getAttribute?.("aria-label") || "").trim().slice(0, 100),
    rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
  };
  return result;
})
