import type {
  BrowserClickTarget,
  BrowserOverlayBanner,
  BrowserScrollDirection,
  BrowserTypeTarget,
} from "./types.ts";

export const KEYLINE_BANNER_ELEMENT_ID = "__keyline_browser_banner__";

const INTERACTIVE_SELECTOR = [
  "a[href]",
  "button",
  "input",
  "textarea",
  "select",
  "[role='button']",
  "[role='link']",
  "[role='textbox']",
  "[role='searchbox']",
  "[role='combobox']",
  "[role='tab']",
  "[role='menuitem']",
  "[role='checkbox']",
  "[role='radio']",
  "[role='switch']",
  "[contenteditable='']",
  "[contenteditable='true']",
].join(",");

/**
 * Compact DOM snapshot + interactive element indexer shared by Chrome CDP and Keyline Built-in WebView.
 * Always returns a JSON string so both Runtime.evaluate and WKWebView evaluateJavaScript behave identically.
 */
export function buildSnapshotScript(opts?: { maxElements?: number; maxTextChars?: number }): string {
  const maxElements = Math.max(1, Math.min(200, Math.floor(opts?.maxElements ?? 80)));
  const maxTextChars = Math.max(200, Math.min(20_000, Math.floor(opts?.maxTextChars ?? 4_000)));
  const selectorJson = JSON.stringify(INTERACTIVE_SELECTOR);
  const bannerIdJson = JSON.stringify(KEYLINE_BANNER_ELEMENT_ID);

  return `(() => {
  try {
    const MAX_ELEMENTS = ${maxElements};
    const MAX_TEXT = ${maxTextChars};
    const BANNER_ID = ${bannerIdJson};
    const clean = (s, maxLen) => {
      if (!s) return "";
      const norm = String(s).replace(/\\s+/g, " ").trim();
      return norm.length > maxLen ? norm.slice(0, maxLen - 1) + "…" : norm;
    };
    const isVisible = (el) => {
      if (!el || el.nodeType !== 1) return false;
      if (el.id === BANNER_ID || (el.closest && el.closest("#" + BANNER_ID))) return false;
      if (el.hasAttribute("hidden")) return false;
      const style = window.getComputedStyle ? window.getComputedStyle(el) : null;
      if (style && (style.display === "none" || style.visibility === "hidden" || parseFloat(style.opacity || "1") === 0)) {
        return false;
      }
      if (el.tagName === "INPUT" && (el.type || "").toLowerCase() === "hidden") return false;
      const rect = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
      if (!rect || (rect.width < 1 && rect.height < 1)) return false;
      return true;
    };
    const computeLabel = (el) => {
      const ariaLabel = el.getAttribute("aria-label");
      if (ariaLabel && ariaLabel.trim()) return clean(ariaLabel, 120);
      const labelledBy = el.getAttribute("aria-labelledby");
      if (labelledBy) {
        const parts = labelledBy.split(/\\s+/).map((id) => {
          const target = document.getElementById(id);
          return target ? target.textContent || "" : "";
        }).filter(Boolean).join(" ");
        if (parts.trim()) return clean(parts, 120);
      }
      if (el.id && typeof CSS !== "undefined" && CSS.escape) {
        const lbl = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
        if (lbl && lbl.textContent && lbl.textContent.trim()) return clean(lbl.textContent, 120);
      }
      const parentLabel = el.closest ? el.closest("label") : null;
      if (parentLabel && parentLabel.textContent && parentLabel.textContent.trim()) {
        return clean(parentLabel.textContent, 120);
      }
      const placeholder = el.getAttribute("placeholder");
      if (placeholder && placeholder.trim()) return clean(placeholder, 120);
      const title = el.getAttribute("title");
      if (title && title.trim()) return clean(title, 120);
      const alt = el.getAttribute("alt");
      if (alt && alt.trim()) return clean(alt, 120);
      const text = (el.innerText || el.textContent || "").trim();
      if (text) return clean(text, 120);
      if (el.tagName === "INPUT") {
        const inputType = (el.type || "").toLowerCase();
        if ((inputType === "submit" || inputType === "button" || inputType === "reset") && el.value) {
          return clean(el.value, 120);
        }
      }
      const name = el.getAttribute("name");
      if (name && name.trim()) return clean(name, 80);
      return el.tagName.toLowerCase();
    };

    const prevMarked = document.querySelectorAll("[data-kl-ref]");
    for (let i = 0; i < prevMarked.length; i++) {
      prevMarked[i].removeAttribute("data-kl-ref");
    }

    const nodes = document.querySelectorAll(${selectorJson});
    const elements = [];
    let counter = 0;
    for (let i = 0; i < nodes.length && elements.length < MAX_ELEMENTS; i++) {
      const el = nodes[i];
      if (!isVisible(el)) continue;
      counter += 1;
      const ref = "e" + counter;
      el.setAttribute("data-kl-ref", ref);
      const tag = el.tagName.toLowerCase();
      const role = el.getAttribute("role") || undefined;
      const type = (tag === "input" || tag === "button") ? ((el.getAttribute("type") || "").toLowerCase() || undefined) : undefined;
      let value;
      if (tag === "input" || tag === "textarea" || tag === "select") {
        if (type === "password") {
          value = el.value ? "••••" : "";
        } else if (type === "checkbox" || type === "radio") {
          value = el.checked ? "checked" : "unchecked";
        } else if (typeof el.value === "string" && el.value.length > 0) {
          value = clean(el.value, 120);
        }
      } else if (el.isContentEditable) {
        const editableText = clean(el.innerText || el.textContent || "", 120);
        if (editableText) value = editableText;
      }
      const rawHref = tag === "a" ? el.getAttribute("href") : null;
      const href = rawHref ? clean(rawHref, 200) : undefined;
      const disabled = Boolean(el.disabled || el.getAttribute("aria-disabled") === "true");
      const entry = { ref, tag, label: computeLabel(el) };
      if (role) entry.role = role;
      if (type) entry.type = type;
      if (value !== undefined) entry.value = value;
      if (href) entry.href = href;
      if (disabled) entry.disabled = true;
      elements.push(entry);
    }

    let rawBody = "";
    if (document.body) {
      const bannerEl = document.getElementById(BANNER_ID);
      const prevDisplay = bannerEl ? bannerEl.style.display : null;
      if (bannerEl) bannerEl.style.display = "none";
      rawBody = document.body.innerText || document.body.textContent || "";
      if (bannerEl && prevDisplay !== null) bannerEl.style.display = prevDisplay;
    }
    const textExcerpt = rawBody
      .replace(/\\r\\n/g, "\\n")
      .replace(/[ \\t]+/g, " ")
      .replace(/\\n{3,}/g, "\\n\\n")
      .trim()
      .slice(0, MAX_TEXT);

    return JSON.stringify({
      url: String(window.location ? window.location.href : ""),
      title: String(document.title || ""),
      textExcerpt,
      elements,
    });
  } catch (err) {
    return JSON.stringify({
      url: String(window.location ? window.location.href : ""),
      title: String(document.title || ""),
      textExcerpt: "",
      elements: [],
      error: err && err.message ? String(err.message) : String(err),
    });
  }
})()`;
}

export function buildClickScript(target: BrowserClickTarget): string {
  const refJson = JSON.stringify(target.ref ?? "");
  const selectorJson = JSON.stringify(target.selector ?? "");

  return `(() => {
  try {
    const ref = ${refJson};
    const selector = ${selectorJson};
    const el = ref
      ? document.querySelector('[data-kl-ref="' + ref.replace(/"/g, '\\\\"') + '"]')
      : (selector ? document.querySelector(selector) : null);
    if (!el) {
      return JSON.stringify({
        ok: false,
        url: String(location.href || ""),
        title: String(document.title || ""),
        error: ref ? ("找不到编号为 " + ref + " 的页面元素，请先调用 browser_snapshot 刷新页面索引。") : ("找不到匹配的页面元素：" + selector),
      });
    }
    if (el.scrollIntoView) {
      el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    }
    if (el.focus) {
      try { el.focus({ preventScroll: true }); } catch (_) { el.focus(); }
    }
    const rect = el.getBoundingClientRect ? el.getBoundingClientRect() : { left: 0, top: 0, width: 0, height: 0 };
    const clientX = Math.round(rect.left + rect.width / 2);
    const clientY = Math.round(rect.top + rect.height / 2);
    const mouseOpts = { bubbles: true, cancelable: true, view: window, clientX, clientY, button: 0 };
    if (typeof PointerEvent !== "undefined") {
      el.dispatchEvent(new PointerEvent("pointerdown", mouseOpts));
    }
    el.dispatchEvent(new MouseEvent("mousedown", mouseOpts));
    if (typeof PointerEvent !== "undefined") {
      el.dispatchEvent(new PointerEvent("pointerup", mouseOpts));
    }
    el.dispatchEvent(new MouseEvent("mouseup", mouseOpts));
    if (typeof el.click === "function") {
      el.click();
    } else {
      el.dispatchEvent(new MouseEvent("click", mouseOpts));
    }
    const label = (
      el.getAttribute("aria-label")
      || el.getAttribute("placeholder")
      || el.getAttribute("title")
      || el.innerText
      || el.textContent
      || el.tagName
    ).replace(/\\s+/g, " ").trim().slice(0, 100);
    return JSON.stringify({
      ok: true,
      url: String(location.href || ""),
      title: String(document.title || ""),
      clickedLabel: label,
    });
  } catch (err) {
    return JSON.stringify({
      ok: false,
      url: String(location.href || ""),
      title: String(document.title || ""),
      error: err && err.message ? String(err.message) : String(err),
    });
  }
})()`;
}

export function buildTypeScript(target: BrowserTypeTarget): string {
  const refJson = JSON.stringify(target.ref ?? "");
  const selectorJson = JSON.stringify(target.selector ?? "");
  const textJson = JSON.stringify(target.text ?? "");
  const clearFlag = target.clear !== false;
  const submitFlag = target.submit === true;

  return `(() => {
  try {
    const ref = ${refJson};
    const selector = ${selectorJson};
    const text = ${textJson};
    const shouldClear = ${clearFlag ? "true" : "false"};
    const shouldSubmit = ${submitFlag ? "true" : "false"};

    const el = ref
      ? document.querySelector('[data-kl-ref="' + ref.replace(/"/g, '\\\\"') + '"]')
      : (selector ? document.querySelector(selector) : null);
    if (!el) {
      return JSON.stringify({
        ok: false,
        url: String(location.href || ""),
        title: String(document.title || ""),
        error: ref ? ("找不到编号为 " + ref + " 的输入元素，请先调用 browser_snapshot 刷新页面索引。") : ("找不到匹配的输入元素：" + selector),
      });
    }
    if (el.scrollIntoView) {
      el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    }
    if (el.focus) {
      try { el.focus({ preventScroll: true }); } catch (_) { el.focus(); }
    }

    const tag = el.tagName.toLowerCase();
    if (tag === "select") {
      el.value = text;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
    } else if (tag === "input" || tag === "textarea") {
      const proto = tag === "textarea"
        ? window.HTMLTextAreaElement && window.HTMLTextAreaElement.prototype
        : window.HTMLInputElement && window.HTMLInputElement.prototype;
      const descriptor = proto ? Object.getOwnPropertyDescriptor(proto, "value") : null;
      const nextValue = shouldClear ? text : (String(el.value || "") + text);
      if (descriptor && typeof descriptor.set === "function") {
        descriptor.set.call(el, nextValue);
      } else {
        el.value = nextValue;
      }
      if (typeof InputEvent !== "undefined") {
        el.dispatchEvent(new InputEvent("input", { bubbles: true, cancelable: true, data: text, inputType: "insertText" }));
      } else {
        el.dispatchEvent(new Event("input", { bubbles: true }));
      }
      el.dispatchEvent(new Event("change", { bubbles: true }));
    } else if (el.isContentEditable) {
      el.textContent = shouldClear ? text : (String(el.textContent || "") + text);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    } else {
      return JSON.stringify({
        ok: false,
        url: String(location.href || ""),
        title: String(document.title || ""),
        error: "目标元素不可输入文本（<" + tag + ">）。",
      });
    }

    if (shouldSubmit) {
      const keyOpts = { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true };
      el.dispatchEvent(new KeyboardEvent("keydown", keyOpts));
      el.dispatchEvent(new KeyboardEvent("keypress", keyOpts));
      el.dispatchEvent(new KeyboardEvent("keyup", keyOpts));
      const form = el.form || (el.closest ? el.closest("form") : null);
      if (form) {
        if (typeof form.requestSubmit === "function") {
          try { form.requestSubmit(); } catch (_) { form.submit(); }
        } else if (typeof form.submit === "function") {
          form.submit();
        }
      }
    }

    return JSON.stringify({
      ok: true,
      url: String(location.href || ""),
      title: String(document.title || ""),
    });
  } catch (err) {
    return JSON.stringify({
      ok: false,
      url: String(location.href || ""),
      title: String(document.title || ""),
      error: err && err.message ? String(err.message) : String(err),
    });
  }
})()`;
}

export function buildScrollScript(direction: BrowserScrollDirection, amountPx = 640): string {
  const dirJson = JSON.stringify(direction);
  const delta = Math.max(80, Math.min(4_000, Math.round(amountPx)));

  return `(() => {
  try {
    const dir = ${dirJson};
    const delta = ${delta};
    const doc = document.documentElement || document.body;
    const maxH = Math.max(
      doc ? doc.scrollHeight : 0,
      document.body ? document.body.scrollHeight : 0
    );
    if (dir === "top") {
      window.scrollTo({ top: 0, behavior: "instant" });
    } else if (dir === "bottom") {
      window.scrollTo({ top: maxH, behavior: "instant" });
    } else if (dir === "up") {
      window.scrollBy({ top: -delta, behavior: "instant" });
    } else {
      window.scrollBy({ top: delta, behavior: "instant" });
    }
    return JSON.stringify({
      scrollY: Math.round(window.scrollY || window.pageYOffset || 0),
      scrollHeight: Math.round(maxH),
    });
  } catch (_) {
    return JSON.stringify({ scrollY: 0, scrollHeight: 0 });
  }
})()`;
}

export function buildOverlayBannerScript(banner: BrowserOverlayBanner | null): string {
  const bannerIdJson = JSON.stringify(KEYLINE_BANNER_ELEMENT_ID);
  if (banner === null) {
    return `(() => {
  const existing = document.getElementById(${bannerIdJson});
  if (existing && existing.parentNode) existing.parentNode.removeChild(existing);
  return JSON.stringify({ ok: true, removed: true });
})()`;
  }

  const modeJson = JSON.stringify(banner.mode);
  const messageJson = JSON.stringify(banner.message);

  return `(() => {
  try {
    const ID = ${bannerIdJson};
    const mode = ${modeJson};
    const message = ${messageJson};
    let pill = document.getElementById(ID);
    if (!pill) {
      pill = document.createElement("div");
      pill.id = ID;
      pill.setAttribute("data-keyline-overlay", "true");
      (document.documentElement || document.body).appendChild(pill);
    }
    const palette = mode === "awaiting_human"
      ? { bg: "rgba(217, 119, 6, 0.92)", border: "rgba(254, 243, 199, 0.45)", dot: "#fef3c7", text: "#ffffff" }
      : mode === "human"
        ? { bg: "rgba(37, 99, 235, 0.92)", border: "rgba(219, 234, 254, 0.45)", dot: "#dbeafe", text: "#ffffff" }
        : { bg: "rgba(22, 24, 30, 0.86)", border: "rgba(255, 255, 255, 0.18)", dot: "#60a5fa", text: "#f8fafc" };

    pill.style.cssText = [
      "position:fixed",
      "top:12px",
      "right:12px",
      "z-index:2147483647",
      "pointer-events:none",
      "display:inline-flex",
      "align-items:center",
      "gap:8px",
      "max-width:340px",
      "padding:7px 12px",
      "border-radius:999px",
      "background:" + palette.bg,
      "border:1px solid " + palette.border,
      "color:" + palette.text,
      "font:500 12px/1.3 -apple-system,BlinkMacSystemFont,'SF Pro Text','PingFang SC',sans-serif",
      "box-shadow:0 8px 24px rgba(0,0,0,0.22)",
      "backdrop-filter:blur(12px)",
      "-webkit-backdrop-filter:blur(12px)",
    ].join(";");

    pill.textContent = "";
    const dot = document.createElement("span");
    dot.style.cssText = "width:7px;height:7px;border-radius:999px;flex:none;background:" + palette.dot;
    const label = document.createElement("span");
    label.style.cssText = "overflow:hidden;text-overflow:ellipsis;white-space:nowrap;";
    label.textContent = message;
    pill.appendChild(dot);
    pill.appendChild(label);
    return JSON.stringify({ ok: true, mode });
  } catch (err) {
    return JSON.stringify({ ok: false, error: err && err.message ? String(err.message) : String(err) });
  }
})()`;
}

export function buildPageMetaScript(): string {
  return `(() => JSON.stringify({ url: String(window.location ? window.location.href : ""), title: String(document.title || "") }))()`;
}

export function buildHistoryNavScript(action: "back" | "forward" | "reload"): string {
  if (action === "back") {
    return `(() => { window.history.back(); return JSON.stringify({ ok: true }); })()`;
  }
  if (action === "forward") {
    return `(() => { window.history.forward(); return JSON.stringify({ ok: true }); })()`;
  }
  return `(() => { window.location.reload(); return JSON.stringify({ ok: true }); })()`;
}
