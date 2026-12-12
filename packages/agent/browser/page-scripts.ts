import type {
  BrowserClickTarget,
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

/**
 * Idempotent diagnostics hook that captures console.error, console.warn, window.onerror,
 * unhandledrejection, and failed fetch/XHR requests into a bounded ring buffer on window.
 */
export function buildDiagnosticsHookScript(): string {
  return `(() => {
  try {
    if (window.__keylineDiag && window.__keylineDiag.installed) {
      return JSON.stringify({ ok: true, installed: true });
    }
    const MAX = 60;
    const entries = [];
    const push = (entry) => {
      try {
        entries.push(entry);
        if (entries.length > MAX) entries.splice(0, entries.length - MAX);
      } catch (_) {}
    };
    const fmtArgs = (args) => {
      return Array.from(args).map((a) => {
        if (typeof a === "string") return a;
        if (a instanceof Error) return a.stack || a.message || String(a);
        try { return JSON.stringify(a); } catch (_) { return String(a); }
      }).join(" ").slice(0, 600);
    };
    const origError = console.error;
    console.error = function(...args) {
      push({ kind: "console_error", message: fmtArgs(args), at: Date.now() });
      return origError.apply(this, args);
    };
    const origWarn = console.warn;
    console.warn = function(...args) {
      push({ kind: "console_warn", message: fmtArgs(args), at: Date.now() });
      return origWarn.apply(this, args);
    };
    window.addEventListener("error", (ev) => {
      const msg = ev && ev.message ? ev.message : "Uncaught page error";
      const src = ev && ev.filename ? " (" + ev.filename + ":" + (ev.lineno || 0) + ")" : "";
      push({ kind: "page_error", message: (msg + src).slice(0, 600), at: Date.now() });
    });
    window.addEventListener("unhandledrejection", (ev) => {
      const r = ev && ev.reason;
      const msg = r instanceof Error ? (r.stack || r.message) : String(r || "Unhandled rejection");
      push({ kind: "page_error", message: ("UnhandledPromiseRejection: " + msg).slice(0, 600), at: Date.now() });
    });
    if (typeof window.fetch === "function") {
      const origFetch = window.fetch.bind(window);
      window.fetch = function(input, init) {
        const url = typeof input === "string" ? input : (input && input.url ? input.url : "");
        const method = (init && init.method) || (input && input.method) || "GET";
        return origFetch(input, init).then((res) => {
          if (res && !res.ok && res.status >= 400) {
            push({ kind: "network_error", method: String(method).toUpperCase(), url: String(url).slice(0, 300), status: res.status, message: String(method).toUpperCase() + " " + url + " -> HTTP " + res.status, at: Date.now() });
          }
          return res;
        }).catch((err) => {
          push({ kind: "network_error", method: String(method).toUpperCase(), url: String(url).slice(0, 300), message: String(method).toUpperCase() + " " + url + " -> " + (err && err.message ? err.message : String(err)), at: Date.now() });
          throw err;
        });
      };
    }
    if (typeof XMLHttpRequest !== "undefined" && XMLHttpRequest.prototype) {
      const origOpen = XMLHttpRequest.prototype.open;
      const origSend = XMLHttpRequest.prototype.send;
      XMLHttpRequest.prototype.open = function(method, url) {
        this.__klMethod = String(method || "GET").toUpperCase();
        this.__klUrl = String(url || "").slice(0, 300);
        return origOpen.apply(this, arguments);
      };
      XMLHttpRequest.prototype.send = function() {
        this.addEventListener("loadend", () => {
          if (this.status === 0 || this.status >= 400) {
            push({ kind: "network_error", method: this.__klMethod || "GET", url: this.__klUrl || "", status: this.status, message: (this.__klMethod || "GET") + " " + (this.__klUrl || "") + " -> HTTP " + this.status, at: Date.now() });
          }
        });
        return origSend.apply(this, arguments);
      };
    }
    window.__keylineDiag = { installed: true, entries };
    return JSON.stringify({ ok: true, installed: true });
  } catch (_) {
    return JSON.stringify({ ok: false, installed: false });
  }
})()`;
}

export function buildReadDiagnosticsScript(opts?: { includeWarnings?: boolean; limit?: number }): string {
  const includeWarnings = opts?.includeWarnings === true;
  const limit = Math.max(1, Math.min(60, Math.floor(opts?.limit ?? 30)));
  return `(() => {
  try {
    const diag = window.__keylineDiag;
    const raw = diag && Array.isArray(diag.entries) ? diag.entries : [];
    const errorCount = raw.filter((e) => e.kind !== "console_warn").length;
    const warnCount = raw.filter((e) => e.kind === "console_warn").length;
    const filtered = ${includeWarnings ? "true" : "false"} ? raw : raw.filter((e) => e.kind !== "console_warn");
    return JSON.stringify({
      url: String(window.location ? window.location.href : ""),
      title: String(document.title || ""),
      hookInstalled: Boolean(diag && diag.installed),
      entries: filtered.slice(-${limit}),
      errorCount,
      warnCount,
    });
  } catch (_) {
    return JSON.stringify({ url: "", title: "", hookInstalled: false, entries: [], errorCount: 0, warnCount: 0 });
  }
})()`;
}

export function buildExtractPageContextScript(opts?: { maxTextChars?: number }): string {
  const maxText = Math.max(400, Math.min(12_000, Math.floor(opts?.maxTextChars ?? 3_200)));
  return `(() => {
  try {
    const sel = window.getSelection ? String(window.getSelection() || "").trim().slice(0, 2400) : "";
    const headings = Array.from(document.querySelectorAll("h1, h2, h3"))
      .map((h) => String(h.textContent || "").replace(/\\s+/g, " ").trim())
      .filter(Boolean)
      .slice(0, 12);
    const root = document.querySelector("main, article, [role='main']") || document.body;
    const mainText = root
      ? String(root.innerText || root.textContent || "").replace(/[ \\t]+/g, " ").replace(/\\n{3,}/g, "\\n\\n").trim().slice(0, ${maxText})
      : "";
    const diag = window.__keylineDiag;
    const errorCount = diag && Array.isArray(diag.entries)
      ? diag.entries.filter((e) => e.kind !== "console_warn").length
      : 0;
    return JSON.stringify({
      url: String(window.location ? window.location.href : ""),
      title: String(document.title || ""),
      selection: sel,
      headings,
      mainText,
      errorCount,
    });
  } catch (_) {
    return JSON.stringify({ url: "", title: "", selection: "", headings: [], mainText: "", errorCount: 0 });
  }
})()`;
}
