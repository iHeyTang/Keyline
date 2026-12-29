import { MAX_BROWSER_SELECTION } from "./references.ts";
import type {
  BrowserClickTarget,
  BrowserFormDraftInput,
  BrowserFormTargetProbe,
  BrowserReadNavigationTarget,
  BrowserScrollDirection,
  BrowserSnapshotOptions,
  BrowserTypeTarget,
  BrowserUploadFilesTarget,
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
  "[role='option']",
  "[role='treeitem']",
  "summary",
  "[tabindex]:not([tabindex='-1'])",
  "[role='switch']",
  "[contenteditable='']",
  "[contenteditable='true']",
].join(",");

// Keep node identity and a small action fingerprint in the webview. React can
// reuse a button for a different action, or replace it with a clone on rerender.
const TARGET_IDENTITY = String.raw`
    const fingerprint = el => JSON.stringify([
      el.tagName, el.getAttribute("role"), el.getAttribute("type"), el.getAttribute("name"),
      el.getAttribute("aria-label"), el.getAttribute("href"), el.form?.action,
      el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)
        ? "" : (el.innerText || el.textContent || "").trim().slice(0, 160)
    ]);
`;

const ASSERT_ACTIONABLE = String.raw`
    const assertActionable = (el, allowDisabled = false) => {
      if (!el || el.isConnected === false) throw new Error("目标不存在，请先调用 browser_snapshot。");
      if (el.closest?.("[inert],[hidden],[aria-hidden='true']") || (!allowDisabled &&
          (el.disabled || el.matches?.(":disabled") || el.closest?.("[aria-disabled='true']") ||
          el.getAttribute("aria-disabled") === "true"))) {
        throw new Error("目标目前不可操作，请先核对页面。");
      }
      const style = window.getComputedStyle?.(el);
      const bounds = el.getBoundingClientRect();
      if ((!bounds.width && !bounds.height) || style?.visibility === "hidden" || style?.opacity === "0") {
        throw new Error("目标不可见，请先核对页面。");
      }
    };
`;

const RESOLVE_ELEMENT = String.raw`
    ${TARGET_IDENTITY}
    let el;
    if (ref) {
      const saved = window.__keylineIndex?.get(ref);
      if (!saved || saved.node.isConnected === false || saved.url !== location.href ||
          saved.fingerprint !== fingerprint(saved.node)) {
        throw new Error("元素引用已过期，请调用 browser_snapshot 核对最新页面。");
      }
      el = saved.node;
    } else if (selector) {
      const matches = document.querySelectorAll(selector);
      if (matches.length > 1) throw new Error("匹配多个元素，请使用唯一 selector 或最新的 ref。");
      el = matches[0];
    }
`;

const RESOLVE_TARGET = String.raw`
    ${RESOLVE_ELEMENT}
    ${ASSERT_ACTIONABLE}
    assertActionable(el);
`;

const TARGET_LABEL = String.raw`
    const label = element => (
      element.getAttribute("aria-label")
      || element.getAttribute("placeholder")
      || element.getAttribute("title")
      || element.innerText
      || element.textContent
      || element.tagName
    ).replace(/\s+/g, " ").trim().slice(0, 100);
`;

const WRITE_TEXT_CONTROL = String.raw`
    const writeTextControl = (el, nextValue) => {
      const proto = el.tagName === "TEXTAREA"
        ? window.HTMLTextAreaElement?.prototype : window.HTMLInputElement?.prototype;
      const descriptor = proto && Object.getOwnPropertyDescriptor(proto, "value");
      if (typeof descriptor?.set === "function") descriptor.set.call(el, nextValue);
      else el.value = nextValue;
    };
    const dispatchTextInput = (el, text) => {
      if (typeof InputEvent !== "undefined") {
        el.dispatchEvent(new InputEvent("input", { bubbles: true, cancelable: true, data: text, inputType: "insertText" }));
      } else {
        el.dispatchEvent(new Event("input", { bubbles: true }));
      }
    };
`;

// Keep only node identities, structure and user-edit counters in the page.
// Draft text remains with the host until the approved operation is applied.
const FORM_TARGET_IDENTITY = String.raw`
    const html = (node, tag) => node?.namespaceURI === "http://www.w3.org/1999/xhtml" && node.localName === tag;
    const nativeSubmit = el => (html(el, "button") || html(el, "input")) && el.type === "submit";
    const override = el => el.matches("[formaction],[formmethod],[formtarget],[formenctype],[formnovalidate]");
    const secretControl = el => {
      if (!html(el, "input") && !html(el, "textarea")) return false;
      if (el.type === "hidden") return false;
      const hints = [el.type, el.name, el.id, el.autocomplete, el.getAttribute("aria-label"), el.placeholder,
        ...Array.from(el.labels ?? [], item => item.innerText || item.textContent)]
        .join(" ").replace(/([a-z])([A-Z])/g, "$1 $2");
      return /password|passwd|passcode|one[-_ ]?time|webauthn|(?:^|[ _-])(?:otp|pin|cvv|cvc|token|secret)(?:$|[ _-])|api[-_ ]?key|private[-_ ]?key|(?:^|[ _-])cc[-_]|密码|口令|验证码|密钥|令牌|安全码/i.test(hints)
        || el.type === "file";
    };
    const nativeField = el => !el.readOnly && !secretControl(el)
      && (html(el, "textarea") || (html(el, "input") && /^(?:text|search|email|tel|url|number)$/.test(el.type)));
    const safeLabel = (el, kind) => {
      const raw = el.getAttribute("aria-label") || (kind === "field"
        ? Array.from(el.labels ?? [], item => item.innerText || item.textContent).join(" ") || el.placeholder || el.name
        : (html(el, "button") ? (el.innerText || el.textContent) : el.getAttribute("value")));
      const text = String(raw || "").replace(/[\s\p{Cf}]+/gu, " ").trim();
      return text && !/[?#]|:\/\//.test(text) ? text.slice(0, 80) : (kind === "submit" ? "提交表单" : "表单字段");
    };
    const formTarget = form => {
      if (!html(form, "form") || !form.isConnected) return null;
      const target = form.getAttribute("target") || document.querySelector("base[target]")?.getAttribute("target") || "";
      if (target && target.toLowerCase() !== "_self") return null;
      const method = form.method.toLowerCase();
      if (method !== "get" && method !== "post") return null;
      const action = new URL(form.action, location.href);
      if (!/^https?:$/.test(action.protocol) || action.username || action.password) return null;
      const controls = Array.from(form.elements);
      if (controls.some(secretControl)) return null;
      return { controls, actionUrl: action.href, method };
    };
    const nextToken = state => String(++state.nextToken);
    const identity = (state, node) => {
      let id = state.ids.get(node);
      if (!id) {
        id = nextToken(state);
        state.ids.set(node, id);
      }
      return id;
    };
    const version = (state, node, signature) => {
      let record = state.versions.get(node);
      if (!record || record.signature !== signature) {
        record = { signature, token: nextToken(state) };
        state.versions.set(node, record);
      }
      return record.token;
    };
    const formState = create => {
      const stored = window.__keylineFormDraftTargets;
      if (stored?.document === document) return stored;
      if (!create) return null;
      const state = {
        document,
        documentId: Array.from(crypto.getRandomValues(new Uint32Array(4)), value => value.toString(16).padStart(8, "0")).join(""),
        ids: new WeakMap(),
        versions: new WeakMap(),
        userEdits: new WeakMap(),
        nextToken: 0,
      };
      const markEdit = event => {
        if (!event.isTrusted || !event.target) return;
        const control = event.target;
        state.userEdits.set(control, (state.userEdits.get(control) || 0) + 1);
        const form = control.form || control.closest?.("form");
        if (form) state.userEdits.set(form, (state.userEdits.get(form) || 0) + 1);
      };
      document.addEventListener("input", markEdit, true);
      document.addEventListener("change", markEdit, true);
      window.__keylineFormDraftTargets = state;
      return state;
    };
    const describeTarget = (state, form, control, kind) => {
      const target = formTarget(form);
      if (!target || control?.form !== form || !target.controls.includes(control)
        || (kind === "field" ? !nativeField(control) : !nativeSubmit(control) || override(control))) return null;
      assertActionable(control, kind === "submit");
      const label = safeLabel(control, kind);
      const { controls, actionUrl, method } = target;
      return {
        kind,
        documentId: state.documentId,
        sourceUrl: location.href,
        sourceTitle: document.title,
        formId: identity(state, form),
        formVersion: version(state, form, JSON.stringify([
          actionUrl, method, form.enctype, form.acceptCharset, form.noValidate, form.getAttribute("onsubmit"),
          controls.map(el => [identity(state, el), el.name, el.type, nativeSubmit(el) ? null : el.disabled, el.readOnly]),
        ])),
        formEditVersion: state.userEdits.get(form) || 0,
        controlId: identity(state, control),
        controlVersion: version(state, control, JSON.stringify([
          label, control.id, control.name, control.type, control.autocomplete, control.required,
          control.getAttribute("onclick"), control.getAttribute("data-action"), control.getAttribute("data-method"),
          control.getAttribute("min"), control.getAttribute("max"), control.getAttribute("pattern"),
          control.getAttribute("maxlength"), control.getAttribute("minlength"),
        ])),
        editVersion: state.userEdits.get(control) || 0,
        actionUrl,
        method,
        label,
      };
    };
`;

// Keep serialized replies small enough that a continuation cursor survives
// the harness's byte cap, even for CJK text and escape-heavy table values.
export function buildSnapshotScript(opts: BrowserSnapshotOptions = {}, readOnly = false, refBase?: number): string {
  const maxElements = Math.max(1, Math.min(200, Math.floor(opts.maxElements ?? 32)));
  const maxTextChars = Math.max(1, Math.min(20_000, Math.floor(opts.maxTextChars ?? (opts.mode === "text" ? 4000 : 1600))));
  const selectorJson = JSON.stringify(INTERACTIVE_SELECTOR);
  const bannerIdJson = JSON.stringify(KEYLINE_BANNER_ELEMENT_ID);

  return `(() => {
  try {
    const MAX_ELEMENTS = ${maxElements};
    const MAX_TEXT = ${maxTextChars};
    const BANNER_ID = ${bannerIdJson};
    const mode = ${JSON.stringify(opts.mode ?? "overview")};
    const selector = ${JSON.stringify(opts.selector ?? "")};
    const offset = ${JSON.stringify(Math.max(0, Math.floor(opts.offset ?? 0)))};
    const readOnly = ${readOnly};
    if (!readOnly) window.__keylineIndex = new Map();
    const encoder = typeof TextEncoder !== "undefined" && new TextEncoder();
    const size = input => {
      const json = JSON.stringify(input);
      return encoder ? encoder.encode(json).length : json.length * 3;
    };
    ${TARGET_IDENTITY}
    const clean = (s, maxLen) => {
      if (!s) return "";
      const norm = String(s).replace(/\\s+/g, " ").trim();
      return norm.length > maxLen ? norm.slice(0, maxLen - 1) + "…" : norm;
    };
    const isVisible = (el) => {
      if (!el || el.nodeType !== 1) return false;
      if (el.id === BANNER_ID || (el.closest && el.closest("#" + BANNER_ID))) return false;
      if (el.hasAttribute("hidden") || el.closest?.("[aria-hidden='true'],[hidden]")) return false;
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
      if (readOnly) return clean(el.getAttribute("aria-label") || el.getAttribute("alt") || el.title ||
        (!el.closest("input,textarea,select,[contenteditable]") && el.innerText) || el.localName, 120);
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

    let root = document.body;
    if (selector) {
      const scopes = document.querySelectorAll(selector);
      if (scopes.length !== 1 || !isVisible(scopes[0])) {
        throw new Error("请选择唯一、可见的页面区域。");
      }
      root = scopes[0];
      if (readOnly && root.closest("input,textarea,select,[contenteditable]")) {
        throw new Error("引用不允许读取表单值。");
      }
    }
    if (!root) throw new Error("页面尚未就绪，请稍后重试。");
    const result = {
      url: String(window.location ? window.location.href : ""),
      title: clean(document.title, 240),
      textExcerpt: "",
      elements: [],
    };
    if (readOnly && selector) {
      const { x, y, width, height } = root.getBoundingClientRect();
      result.target = { cssSelector: selector, tagName: root.localName, rect: { x, y, width, height }, label: computeLabel(root) };
    }
    let budget = Math.max(2000, 8300 - size(result));
    if (mode === "text" || mode === "overview") {
      // Never fall back to textContent, which includes hidden and script text.
      const text = String(root.innerText || "")
        .replace(/\\r\\n/g, "\\n").replace(/[ \\t]+/g, " ").replace(/\\n{3,}/g, "\\n\\n").trim();
      let end = Math.min(text.length, offset + MAX_TEXT);
      const allowed = mode === "text" ? budget : Math.min(4100, Math.floor(budget / 2));
      while (end > offset && size(text.slice(offset, end)) > allowed) {
        end = offset + Math.floor((end - offset) * 0.85);
      }
      // Keep surrogate pairs together, including when the requested window is one character.
      if (end < text.length && /[\\uDC00-\\uDFFF]/.test(text[end])) end += end - offset > 1 ? -1 : 1;
      result.textExcerpt = text.slice(offset, end);
      if (end < text.length) result.nextOffset = end;
      if (mode === "text") return JSON.stringify(result);
      budget -= size(result.textExcerpt);
    }
    if (mode === "table") {
      const table = root.tagName === "TABLE" ? root :
        Array.from(root.querySelectorAll("table")).find(isVisible);
      if (!table) throw new Error("范围内没有可见的 HTML 表格，请使用 text 模式或指定表格的 selector。");
      result.rows = [];
      let index = 0;
      for (const tr of table.rows) {
        if (!isVisible(tr) || index++ < offset) continue;
        const cells = Array.from(tr.cells).filter(isVisible);
        const raw = cells.slice(0, 64).map(cell => String(cell.innerText || "").trim());
        let maxChars = 500;
        let row = raw.map(value => clean(value, maxChars));
        if (!result.rows.length) {
          while (maxChars > 2 && size(row) > budget) {
            maxChars = Math.floor(maxChars / 2);
            row = raw.map(value => clean(value, maxChars));
          }
        }
        if (result.rows.length >= MAX_ELEMENTS || size(row) > budget) {
          result.nextOffset = offset + result.rows.length;
          break;
        }
        if (cells.length > 64 || raw.some(value => value.length > maxChars)) result.truncatedCells = true;
        budget -= size(row) + 1;
        result.rows.push(row);
      }
      return JSON.stringify(result);
    }

    const query = mode === "links" ? "a[href]" : ${selectorJson};
    const nodes = selector ? root.querySelectorAll(query) : document.querySelectorAll(query);
    const elements = result.elements;
    const index = new Map();
    let counter = readOnly ? 0 : (${refBase ?? "null"} ?? Number(window.__keylineNextRef || 0));
    let seen = 0;
    const skip = mode === "overview" ? 0 : offset;
    const cursor = mode === "overview" ? "nextElementOffset" : "nextOffset";
    const includeRoot = selector && root.matches(query);
    for (let i = includeRoot ? -1 : 0; i < nodes.length; i++) {
      const el = i < 0 ? root : nodes[i];
      if (!isVisible(el)) continue;
      let href;
      if (el.tagName === "A" && el.href && /^https?:/i.test(el.href)) {
        try {
          const url = new URL(el.href);
          if (!url.username && !url.password && url.href.length <= 1024) href = url.href;
        } catch {}
      }
      if (mode === "links" && !href) continue;
      if (seen++ < skip) continue;
      if (elements.length >= MAX_ELEMENTS) {
        result[cursor] = skip + elements.length;
        break;
      }
      const ref = readOnly ? "" : "e" + (++counter);
      const tag = el.tagName.toLowerCase();
      const role = el.getAttribute("role") || undefined;
      const type = (tag === "input" || tag === "button") ? ((el.getAttribute("type") || "").toLowerCase() || undefined) : undefined;
      let value;
      if (!readOnly && (tag === "input" || tag === "textarea" || tag === "select")) {
        if (type === "password" || type === "file" || /password|one-time-code|cc-/i.test(el.autocomplete || "")) {
          value = el.value ? "••••" : "";
        } else if (type === "checkbox" || type === "radio") {
          value = el.checked ? "checked" : "unchecked";
        } else if (typeof el.value === "string" && el.value.length > 0) {
          value = clean(el.value, 120);
        }
      } else if (!readOnly && el.isContentEditable) {
        const editableText = clean(el.innerText || el.textContent || "", 120);
        if (editableText) value = editableText;
      }
      const disabled = Boolean(el.disabled || el.matches?.(":disabled") || el.closest?.("[inert],[aria-disabled='true']"));
      const entry = { ref, tag, label: computeLabel(el) };
      if (role) entry.role = role;
      if (type) entry.type = type;
      if (value !== undefined) entry.value = value;
      if (href) entry.href = href;
      if (disabled) entry.disabled = true;
      if (size(entry) > budget && elements.length) {
        result[cursor] = skip + elements.length;
        break;
      }
      if (!readOnly) index.set(ref, { node: el, url: location.href, fingerprint: fingerprint(el) });
      budget -= size(entry) + 1;
      elements.push(entry);
    }
    if (!readOnly) {
      window.__keylineIndex = index;
      window.__keylineNextRef = counter;
    }
    return JSON.stringify(result);
  } catch (err) {
    return JSON.stringify({
      url: String(window.location ? window.location.href : ""),
      title: String(document.title || ""),
      textExcerpt: "",
      elements: [],
      error: String(err?.message || err).slice(0, 220),
    });
  }
})()`;
}

export function buildVerifyTextScript(text: string) {
  return String.raw`(() => {
    if (!document.body) return JSON.stringify({found:null});
    const normalize = value => String(value || "").replace(/\s+/g, " ").trim();
    const expected = normalize(${JSON.stringify(text)});
    return JSON.stringify({found: !!expected && normalize(document.body.innerText).includes(expected)});
  })()`;
}

// Discover a native navigation without dispatching a click, input or submit
// event. Only the host's existing URL navigation path executes the result.
export function buildReadNavigationScript(target: BrowserReadNavigationTarget): string {
  return String.raw`(() => {
    try {
      const ref = ${JSON.stringify(target.ref ?? "")};
      const selector = ${JSON.stringify(target.selector ?? "")};
      const query = ${JSON.stringify(target.query ?? null)};
      ${RESOLVE_TARGET}
      ${TARGET_LABEL}
      const source = new URL(location.href);
      const html = (node, tag) => node?.namespaceURI === "http://www.w3.org/1999/xhtml" && node.localName === tag;
      const targetsSelf = node => {
        const target = node.getAttribute("target") || document.querySelector("base[target]")?.getAttribute("target") || "";
        return !target || target.toLowerCase() === "_self";
      };
      const customAction = node => node.matches("[data-action],[data-method],[data-turbo-method],[data-remote],[data-confirm],[data-turbo-confirm],[onclick],[onsubmit]")
        || node.onclick || node.onsubmit;
      const methodIntent = /^(?:submit|save|merge|delete|destroy|remove|publish|approve|reject|send|deploy|pay|logout|sign.out|update|confirm|revert)(?:$|\b)|^(?:提交|保存|合并|删除|移除|发布|批准|拒绝|发送|部署|支付|退出登录|确认|撤销)/i;
      let destination;
      let kind;
      if (!query && html(el, "a") && el.hasAttribute("href")) {
        const role = el.getAttribute("role");
        if ((role && role !== "link") || !targetsSelf(el) || customAction(el) || el.matches("[download],[ping]")
          || methodIntent.test(label(el))) return "null";
        destination = new URL(el.href);
        kind = "link";
      } else {
        const form = el.form;
        if (!html(form, "form") || form.getAttribute("method")?.toLowerCase() !== "get"
          || !targetsSelf(form) || customAction(form)) return "null";
        const fields = Array.from(form.elements);
        const input = fields.find(field => html(field, "input") && field.type === "search");
        const submitter = fields.find(field => (html(field, "button") || html(field, "input")) && field.type === "submit");
        if (!input || !input.name || input.disabled || input.readOnly || input.matches(":disabled")
          || input.matches("[dirname],[pattern]") || input.closest("[hidden],[inert],[aria-hidden='true'],[aria-disabled='true']")
          || !form.contains(input) || customAction(input)
          || fields.length !== (submitter ? 2 : 1)) return "null";
        const bounds = input.getBoundingClientRect();
        const style = window.getComputedStyle?.(input);
        if (!bounds.width || !bounds.height || style?.visibility === "hidden" || style?.opacity === "0") return "null";
        if (submitter && (submitter.name || submitter.disabled || submitter.matches(":disabled")
          || !form.contains(submitter) || customAction(submitter)
          || submitter.matches("[formmethod],[formaction],[formtarget],[formenctype],[formnovalidate]")
          || methodIntent.test(label(submitter))
          || (html(submitter, "input") && methodIntent.test(submitter.value.trim())))) return "null";
        if (el !== (query ? input : submitter)) return "null";
        const value = query ? ((query.append ? input.value : "") + query.text).replace(/[\r\n]/g, "") : input.value;
        if (input.required && !value) return "null";
        destination = new URL(form.action);
        destination.search = new URLSearchParams([[input.name, value]]).toString();
        kind = "query";
      }
      if ((destination.protocol !== "https:" && destination.protocol !== "http:") || destination.origin !== source.origin
        || destination.username || destination.password || destination.href === source.href || destination.hash
        || destination.pathname.split("/").some(segment => methodIntent.test(decodeURIComponent(segment)))
        || destination.searchParams.has("_method")) return "null";
      for (const key of ["action", "method"]) {
        if (destination.searchParams.getAll(key).some(value => methodIntent.test(value))) return "null";
      }
      return JSON.stringify({ kind, sourceUrl: source.href, url: destination.href, label: label(el) });
    } catch {
      return "null";
    }
  })()`;
}

export function buildProbeFormTargetScript(target: BrowserFormTargetProbe): string {
  const getSearch = target.kind === "field"
    ? buildReadNavigationScript({ ref: target.ref, selector: target.selector, query: { text: "search", append: false } })
    : '"null"';
  return String.raw`(() => {
    try {
      const ref = ${JSON.stringify(target.ref ?? "")};
      const selector = ${JSON.stringify(target.selector ?? "")};
      const requested = ${JSON.stringify(target.kind)};
      ${RESOLVE_ELEMENT}
      ${ASSERT_ACTIONABLE}
      ${FORM_TARGET_IDENTITY}
      const form = el?.form;
      const target = formTarget(form);
      if (!target) return "null";
      let control = el;
      if (requested === "implicit_submit") {
        if (!nativeField(el)) return "null";
        assertActionable(el);
        const submitters = target.controls.filter(nativeSubmit);
        if (submitters.length !== 1) return "null";
        [control] = submitters;
      }
      if (requested === "field" && el.type === "search" && target.method === "get"
        && JSON.parse(${getSearch})) return "null";
      const kind = requested === "field" ? "field" : "submit";
      return JSON.stringify(describeTarget(formState(true), form, control, kind));
    } catch {
      return "null";
    }
  })()`;
}

export function buildApplyFormDraftScript(draft: BrowserFormDraftInput): string {
  return String.raw`(() => {
    const reply = (ok, detail) => JSON.stringify({
      ok, url: String(location.href || ""), title: String(document.title || ""), ...detail,
    });
    const changed = () => reply(false, { error: "表单、字段或提交目标已变化。已停止提交，请重新读取网页。" });
    try {
      const draft = ${JSON.stringify(draft)};
      ${ASSERT_ACTIONABLE}
      ${FORM_TARGET_IDENTITY}
      ${WRITE_TEXT_CONTROL}
      const state = formState(false);
      if (!state || !draft.fields.length || state.documentId !== draft.submit.documentId) return changed();
      const form = Array.from(document.forms).find(node => state.ids.get(node) === draft.submit.formId);
      const target = formTarget(form);
      if (!target) return changed();
      const sameTarget = (current, expected) => current && [
        "kind", "documentId", "sourceUrl", "formId", "formVersion", "formEditVersion", "controlId", "controlVersion",
        "editVersion", "actionUrl", "method",
      ].every(key => current[key] === expected[key]);
      const find = expected => target.controls.find(node => state.ids.get(node) === expected.controlId);
      const submit = find(draft.submit);
      const canSubmit = () => sameTarget(describeTarget(state, form, submit, "submit"), draft.submit);
      if (!canSubmit()) return changed();
      const fields = draft.fields.map(({ target, text, clear }) => {
        const node = find(target);
        return { node, target, text, value: (clear === false ? node?.value ?? "" : "") + text };
      });
      const fieldMatches = field => sameTarget(describeTarget(state, form, field.node, "field"), field.target);
      if (new Set(fields.map(field => field.node)).size !== fields.length || !fields.every(fieldMatches)) return changed();

      // A page may request submission while handling input. Suppress its
      // default action and stop here rather than clicking a second time.
      let prematureSubmit = false;
      const onSubmit = event => {
        if (event.target !== form) return;
        prematureSubmit = true;
        event.preventDefault();
        event.stopImmediatePropagation();
      };
      document.addEventListener("submit", onSubmit, true);
      try {
        for (const field of fields) {
          if (!canSubmit() || !fieldMatches(field)) return changed();
          writeTextControl(field.node, field.value);
          if (field.node.value !== field.value) return changed();
          dispatchTextInput(field.node, field.text);
          if (prematureSubmit || !canSubmit() || !fieldMatches(field) || field.node.value !== field.value) return changed();
          field.node.dispatchEvent(new Event("change", { bubbles: true }));
          if (prematureSubmit) return changed();
        }
      } finally {
        document.removeEventListener("submit", onSubmit, true);
      }
      if (!canSubmit() || !fields.every(field => fieldMatches(field) && field.node.value === field.value)) return changed();
      assertActionable(submit);
      // Once the approved click is attempted, require a fresh submitter probe.
      state.versions.delete(submit);
      const click = window.HTMLElement?.prototype.click;
      if (typeof click === "function") click.call(submit);
      else submit.click();
      return reply(true, { clickedLabel: draft.submit.label });
    } catch {
      return changed();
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
    ${RESOLVE_TARGET}
    ${TARGET_LABEL}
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
    return JSON.stringify({
      ok: true,
      url: String(location.href || ""),
      title: String(document.title || ""),
      clickedLabel: label(el),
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

    ${RESOLVE_TARGET}
    ${WRITE_TEXT_CONTROL}
    if (el.readOnly) throw new Error("目标为只读输入框。");
    if (el.scrollIntoView) {
      el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    }
    if (el.focus) {
      try { el.focus({ preventScroll: true }); } catch (_) { el.focus(); }
    }

    const tag = el.tagName.toLowerCase();
    const current = () => String((el.isContentEditable ? el.textContent : el.value) || "");
    const nextValue = shouldClear || tag === "select" ? text : current() + text;
    if (tag === "select") {
      if (!Array.from(el.options).some(opt => !opt.disabled && opt.value === text)) {
        throw new Error("选项不存在或已禁用。");
      }
      el.value = text;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
    } else if (tag === "input" || tag === "textarea") {
      if (tag === "input" && /^(checkbox|radio|file|button|submit|reset|image|hidden)$/.test(el.type)) {
        throw new Error("该类控件不支持文本输入。");
      }
      writeTextControl(el, nextValue);
      dispatchTextInput(el, text);
      el.dispatchEvent(new Event("change", { bubbles: true }));
    } else if (el.isContentEditable) {
      el.textContent = nextValue;
      el.dispatchEvent(new Event("input", { bubbles: true }));
    } else {
      return JSON.stringify({
        ok: false,
        url: String(location.href || ""),
        title: String(document.title || ""),
        error: "目标元素不可输入文本（<" + tag + ">）。",
      });
    }

    if (el.isConnected === false || current() !== nextValue) {
      return JSON.stringify({
        ok: false,
        valueMatched: false,
        url: String(location.href || ""),
        title: String(document.title || ""),
        error: "未能确认输入内容，已停止自动提交，请核对页面。",
      });
    }
    if (shouldSubmit) {
      const keyOpts = { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true };
      const form = el.form || el.closest?.("form");
      // Framework handlers may consume Enter or synchronously submit. Never
      // bypass validation via form.submit() or intentionally submit twice.
      let submitted = false;
      const onSubmit = () => { submitted = true; };
      form?.addEventListener("submit", onSubmit, true);
      try {
        const proceed = el.dispatchEvent(new KeyboardEvent("keydown", keyOpts)) &&
          el.dispatchEvent(new KeyboardEvent("keypress", keyOpts));
        el.dispatchEvent(new KeyboardEvent("keyup", keyOpts));
        if (proceed && !submitted && el.isConnected && form) form.requestSubmit();
      } finally {
        form?.removeEventListener("submit", onSubmit, true);
      }
    }

    return JSON.stringify({
      ok: true,
      valueMatched: true,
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

const UPLOAD_TARGET_HELPERS = String.raw`
    const HTTP_ORIGIN_RE = /^(https?):\/\/([^/?#@]+)(?:[/?#]|$)/i;
    const parseOriginPure = (raw) => {
      if (typeof raw !== "string") return "";
      const m = HTTP_ORIGIN_RE.exec(raw);
      if (!m) return "";
      const scheme = m[1].toLowerCase();
      let hostPort = m[2].toLowerCase();
      if ((scheme === "http" && hostPort.endsWith(":80")) || (scheme === "https" && hostPort.endsWith(":443"))) {
        hostPort = hostPort.slice(0, hostPort.lastIndexOf(":"));
      }
      if (!hostPort || hostPort.includes("@")) return "";
      return scheme + "://" + hostPort;
    };
    const normalizeHttpHrefPure = (raw) => {
      if (typeof raw !== "string" || !raw) return null;
      const origin = parseOriginPure(raw);
      if (!origin) return null;
      const afterScheme = raw.indexOf("://");
      if (afterScheme < 0) return null;
      const rest = raw.slice(afterScheme + 3);
      let cut = rest.length;
      for (const ch of ["/", "?", "#"]) {
        const idx = rest.indexOf(ch);
        if (idx >= 0 && idx < cut) cut = idx;
      }
      const authority = rest.slice(0, cut);
      if (!authority || authority.includes("@")) return null;
      const tail = rest.slice(cut);
      const pathAndMore = !tail ? "/" : (tail.startsWith("/") ? tail : "/" + tail);
      return { origin, href: origin + pathAndMore };
    };
    const parseHttpUrl = (raw, base) => {
      if (typeof raw !== "string") return null;
      const pure = !base ? normalizeHttpHrefPure(raw) : null;
      if (pure) return { protocol: pure.origin.startsWith("https://") ? "https:" : "http:", origin: pure.origin, href: pure.href, hasCredentials: false };
      try {
        const parsed = base ? new URL(raw, base) : new URL(raw);
        if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.username || parsed.password) {
          return null;
        }
        return { protocol: parsed.protocol, origin: parsed.origin, href: parsed.href, hasCredentials: false };
      } catch {
        return null;
      }
    };
    const decodeBase64Pure = (b64) => {
      const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
      const clean = String(b64 || "").replace(/[^A-Za-z0-9+/=]/g, "");
      const pad = clean.endsWith("==") ? 2 : (clean.endsWith("=") ? 1 : 0);
      const outLen = Math.max(0, ((clean.length * 3) >> 2) - pad);
      const bytes = new Uint8Array(outLen);
      let o = 0;
      for (let i = 0; i < clean.length; i += 4) {
        const c0 = alphabet.indexOf(clean[i]);
        const c1 = alphabet.indexOf(clean[i + 1]);
        const c2 = clean[i + 2] === "=" ? 0 : alphabet.indexOf(clean[i + 2]);
        const c3 = clean[i + 3] === "=" ? 0 : alphabet.indexOf(clean[i + 3]);
        if (c0 < 0 || c1 < 0 || c2 < 0 || c3 < 0) throw new Error("待上传文件内容编码无效。");
        const n = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
        if (o < outLen) bytes[o++] = (n >> 16) & 255;
        if (o < outLen) bytes[o++] = (n >> 8) & 255;
        if (o < outLen) bytes[o++] = n & 255;
      }
      return bytes;
    };
    const isFileInput = (node) => Boolean(
      node && node.tagName && String(node.tagName).toLowerCase() === "input"
      && String(node.type || "").toLowerCase() === "file"
    );
    const sameDocument = (node) => !node?.ownerDocument || node.ownerDocument === document;
    const findFileInput = (node) => {
      if (!node || node.isConnected === false) return { input: null, ambiguous: false };
      if (isFileInput(node) && sameDocument(node)) return { input: node, ambiguous: false };
      if (String(node.tagName || "").toLowerCase() === "label" && node.htmlFor) {
        const linked = document.getElementById(node.htmlFor);
        if (isFileInput(linked) && sameDocument(linked)) return { input: linked, ambiguous: false };
      }
      if (typeof node.querySelectorAll === "function") {
        const nested = Array.from(node.querySelectorAll('input[type="file"]')).filter(sameDocument);
        if (nested.length === 1) return { input: nested[0], ambiguous: false };
        if (nested.length > 1) return { input: null, ambiguous: true };
      }
      return { input: null, ambiguous: false };
    };
    const resolveUploadFormAction = (inputNode, currentHref) => {
      const form = inputNode.form || inputNode.closest?.("form");
      if (!form) return null;
      const baseUri = typeof document.baseURI === "string" && document.baseURI.trim()
        ? document.baseURI.trim()
        : currentHref;
      const baseParsed = parseHttpUrl(baseUri);
      if (!baseParsed) {
        return { invalid: true, error: "上传表单所在页面的 baseURI 无效或不安全，已阻止文件上传。" };
      }
      // Read ONLY the attribute (never DOM-clobberable form.action) and resolve against document.baseURI.
      const rawAttr = typeof form.getAttribute === "function" ? form.getAttribute("action") : null;
      const trimmedAttr = typeof rawAttr === "string" ? rawAttr.trim() : "";
      const primary = trimmedAttr ? parseHttpUrl(trimmedAttr, baseParsed.href) : baseParsed;
      if (!primary) {
        return { invalid: true, error: "上传表单的提交目标协议不受支持或包含凭据，已阻止文件上传。" };
      }
      const origins = new Set([primary.origin]);
      if (typeof form.querySelectorAll === "function") {
        const overrides = form.querySelectorAll("[formaction]");
        for (const node of Array.from(overrides)) {
          const ovAttr = typeof node?.getAttribute === "function" ? node.getAttribute("formaction") : null;
          const ovTrim = typeof ovAttr === "string" ? ovAttr.trim() : "";
          if (!ovTrim) continue;
          const ovParsed = parseHttpUrl(ovTrim, baseParsed.href);
          if (!ovParsed) {
            return { invalid: true, error: "上传表单包含无效或不安全的 formaction 提交目标，已阻止文件上传。" };
          }
          origins.add(ovParsed.origin);
        }
      }
      if (origins.size > 1) {
        return { invalid: true, error: "上传表单包含多个不同域名的提交目标（formaction），已阻止文件上传。" };
      }
      return {
        invalid: false,
        protocol: primary.protocol,
        href: primary.href,
        origin: primary.origin,
      };
    };
`;

export function buildProbeUploadTargetScript(target: BrowserClickTarget): string {
  const refJson = JSON.stringify(target.ref ?? "");
  const selectorJson = JSON.stringify(target.selector ?? "");

  return `(() => {
  const url = String(location.href || "");
  const title = String(document.title || "");
  try {
    const ref = ${refJson};
    const selector = ${selectorJson};
    ${RESOLVE_ELEMENT}
    ${TARGET_LABEL}
    ${UPLOAD_TARGET_HELPERS}
    const found = findFileInput(el);
    if (!found.input) {
      return JSON.stringify({ url, title });
    }
    const fileInput = found.input;
    const formAction = resolveUploadFormAction(fileInput, url);
    if (formAction?.invalid) {
      return JSON.stringify({
        url,
        title,
        targetLabel: label(fileInput),
        multiple: Boolean(fileInput.multiple),
        invalidFormAction: true,
        formActionError: formAction.error,
      });
    }
    return JSON.stringify({
      url,
      title,
      targetLabel: label(fileInput),
      multiple: Boolean(fileInput.multiple),
      ...(formAction ? { formActionUrl: formAction.href, formActionOrigin: formAction.origin } : {}),
    });
  } catch (_) {
    return JSON.stringify({ url, title });
  }
})()`;
}

export function buildUploadFilesScript(target: BrowserUploadFilesTarget): string {
  const refJson = JSON.stringify(target.ref ?? "");
  const selectorJson = JSON.stringify(target.selector ?? "");
  const filesJson = JSON.stringify(target.files);
  const expectedUrlJson = JSON.stringify(target.expectedUrl ?? "");
  const expectedOriginJson = JSON.stringify(target.expectedOrigin ?? "");
  const expectedFormActionOriginJson = JSON.stringify(target.expectedFormActionOrigin ?? "");

  return `(() => {
  const mismatch = (error) => JSON.stringify({
    ok: false,
    destinationMismatch: true,
    url: String(location.href || ""),
    title: String(document.title || ""),
    error,
  });
  try {
    const ref = ${refJson};
    const selector = ${selectorJson};
    const files = ${filesJson};
    const expectedUrl = ${expectedUrlJson};
    const expectedOrigin = ${expectedOriginJson};
    const expectedFormActionOrigin = ${expectedFormActionOriginJson};

    ${UPLOAD_TARGET_HELPERS}

    // Validate live location with pure string/regex normalization BEFORE touching window.URL,
    // base64 decoding, DataTransfer, File, or any DOM node.
    const expectedNorm = normalizeHttpHrefPure(expectedUrl);
    if (!expectedNorm || !expectedOrigin || expectedNorm.origin !== expectedOrigin) {
      return mismatch("缺少有效的已批准目标网站校验信息，已阻止文件上传。");
    }
    const currentHref = String(location.href || "");
    const currentOriginProp = typeof location.origin === "string" && location.origin && location.origin !== "null"
      ? location.origin.toLowerCase()
      : "";
    const currentNorm = normalizeHttpHrefPure(currentHref);
    if (!currentNorm
        || (currentOriginProp && currentOriginProp !== expectedOrigin)
        || currentNorm.origin !== expectedOrigin
        || currentNorm.href !== expectedNorm.href) {
      return mismatch("目标网页已变化，已阻止文件上传，请重新确认。");
    }

    if (!Array.isArray(files) || files.length === 0) {
      throw new Error("请至少提供一个待上传文件。");
    }

    ${RESOLVE_ELEMENT}
    ${TARGET_LABEL}
    if (!el || el.isConnected === false) {
      throw new Error("目标不存在，请先调用 browser_snapshot 或提供有效的 selector。");
    }

    const found = findFileInput(el);
    if (found.ambiguous) {
      throw new Error("目标区域内包含多个文件上传控件，请提供唯一 selector。");
    }
    const fileInput = found.input;
    if (!fileInput) {
      throw new Error('目标元素不是文件上传控件（<input type="file">），请传入文件输入框或其外层容器的 ref / selector。');
    }
    if (fileInput.isConnected === false || !sameDocument(fileInput)) {
      throw new Error("目标文件上传控件已从页面移除，请先调用 browser_snapshot。");
    }
    if (fileInput.disabled || fileInput.matches?.(":disabled")) {
      throw new Error("目标文件上传控件当前已禁用。");
    }
    if (files.length > 1 && !fileInput.multiple) {
      throw new Error("目标文件上传控件不支持多文件上传（缺少 multiple 属性）。");
    }

    const expectedCrossOriginForm = expectedFormActionOrigin && expectedFormActionOrigin !== expectedOrigin
      ? expectedFormActionOrigin
      : "";
    const formAction = resolveUploadFormAction(fileInput, currentNorm.href);
    if (formAction) {
      const allowedFormOrigin = expectedCrossOriginForm || expectedOrigin;
      if (formAction.invalid || formAction.origin !== allowedFormOrigin) {
        return mismatch(formAction.error || "表单提交目标网站与已批准目标不一致，已阻止文件上传，请重新确认。");
      }
    } else if (expectedCrossOriginForm) {
      return mismatch("上传表单提交目标已变化，已阻止文件上传，请重新确认。");
    }

    if (typeof DataTransfer === "undefined" || typeof File === "undefined") {
      throw new Error("当前页面环境不支持 DataTransfer 文件注入。");
    }

    const dt = new DataTransfer();
    for (const item of files) {
      const bytes = decodeBase64Pure(item.base64);
      const file = new File([bytes], item.name, {
        type: item.mimeType || "application/octet-stream",
        lastModified: Number(item.lastModified) || Date.now(),
      });
      dt.items.add(file);
    }

    const latestNorm = normalizeHttpHrefPure(String(location.href || ""));
    if (!latestNorm || latestNorm.origin !== expectedOrigin || latestNorm.href !== expectedNorm.href
        || fileInput.isConnected === false || !sameDocument(fileInput)) {
      return mismatch("目标网页或上传控件已变化，已阻止文件上传，请重新确认。");
    }

    const desc = window.HTMLInputElement?.prototype
      && Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "files");
    if (typeof desc?.set === "function") {
      desc.set.call(fileInput, dt.files);
    } else {
      fileInput.files = dt.files;
    }

    fileInput.dispatchEvent(new Event("input", { bubbles: true }));
    fileInput.dispatchEvent(new Event("change", { bubbles: true }));

    return JSON.stringify({
      ok: true,
      url: String(location.href || ""),
      title: String(document.title || ""),
      targetLabel: label(fileInput),
      fileCount: fileInput.files ? fileInput.files.length : files.length,
      fileNames: files.map((f) => f.name),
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

// One shot, on explicit user action. Never turn an unreadable selection into page access.
export function buildSelectionScript(): string {
  return `(() => {
    const result = selection => JSON.stringify({ url: window.location.href, selection });
    const protectedField = 'input, textarea, select, iframe, frame, [autocomplete*="password" i], [autocomplete*="one-time-code" i], [autocomplete*="cc-" i]';
    let active = document.activeElement;
    while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
    if (active?.closest(protectedField)) return result(null);
    const selected = window.getSelection();
    if (!selected) return result(null);
    if (selected.isCollapsed) return result("");
    for (const node of [selected.anchorNode, selected.focusNode]) {
      const el = node?.nodeType === 1 ? node : node?.parentElement;
      if (el?.closest(protectedField)) return result(null);
    }
    return result(selected.toString().trim().slice(0, ${MAX_BROWSER_SELECTION + 1}) || null);
  })()`;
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

/**
 * Interactive DOM Element Picker ("Design Mode / 指哪改哪") injected into the embedded browser.
 * Highlights hovered elements with a non-intrusive blue frame + dimension badge; clicking captures
 * a locator and short label for a browser mention without navigating away.
 */
export function buildStartElementPickerScript(): string {
  return `(() => {
  try {
    if (window.__keylineElementPicker && typeof window.__keylineElementPicker.cleanup === "function") {
      window.__keylineElementPicker.cleanup(false);
    }
    window.__keylineElementPickerResult = null;

    const OVERLAY_ID = "__keyline_dom_picker_overlay__";
    const BOX_ID = "__keyline_dom_picker_box__";
    const LABEL_ID = "__keyline_dom_picker_label__";

    const box = document.createElement("div");
    box.id = BOX_ID;
    box.setAttribute("data-kl-picker", "1");
    box.style.cssText = [
      "position:fixed",
      "pointer-events:none",
      "z-index:2147483646",
      "border:2px solid #2563eb",
      "background:rgba(37,99,235,0.11)",
      "border-radius:4px",
      "box-sizing:border-box",
      "transition:all 50ms ease-out",
      "display:none",
    ].join(";");

    const label = document.createElement("div");
    label.id = LABEL_ID;
    label.setAttribute("data-kl-picker", "1");
    label.style.cssText = [
      "position:fixed",
      "pointer-events:none",
      "z-index:2147483647",
      "padding:3px 7px",
      "border-radius:6px",
      "background:#1e293b",
      "color:#f8fafc",
      "font:600 11px/1.3 -apple-system,BlinkMacSystemFont,ui-monospace,SFMono-Regular,monospace",
      "box-shadow:0 4px 12px rgba(15,23,42,0.28)",
      "white-space:nowrap",
      "max-width:320px",
      "overflow:hidden",
      "text-overflow:ellipsis",
      "display:none",
    ].join(";");

    const root = document.documentElement || document.body;
    root.appendChild(box);
    root.appendChild(label);

    const prevCursor = root.style.cursor;
    root.style.cursor = "crosshair";

    const isPickerEl = (el) => {
      if (!el || el.nodeType !== 1) return true;
      if (el.id === BOX_ID || el.id === LABEL_ID || el.id === OVERLAY_ID) return true;
      if (el.getAttribute && el.getAttribute("data-kl-picker") === "1") return true;
      return false;
    };

    const escapeIdent = (s) => {
      if (typeof CSS !== "undefined" && CSS.escape) return CSS.escape(s);
      return String(s).replace(/[^a-zA-Z0-9_-]/g, "\\\\$&");
    };

    const buildCssSelector = (el) => {
      if (!el || el.nodeType !== 1) return "";
      if (el.id) return "#" + escapeIdent(el.id);
      const parts = [];
      let cur = el;
      for (let depth = 0; cur && cur.nodeType === 1 && depth < 40; depth += 1) {
        const tag = cur.tagName.toLowerCase();
        if (cur.id) {
          parts.unshift("#" + escapeIdent(cur.id));
          break;
        }
        const clsList = typeof cur.className === "string"
          ? cur.className.trim().split(/\\s+/).filter((c) => c && !c.startsWith("hover:") && c.length <= 36).slice(0, 2)
          : [];
        let seg = tag + (clsList.length ? "." + clsList.map(escapeIdent).join(".") : "");
        const parent = cur.parentElement;
        if (parent) {
          const same = Array.from(parent.children).filter((c) => c.tagName === cur.tagName);
          if (same.length > 1) {
            const idx = same.indexOf(cur) + 1;
            seg += ":nth-of-type(" + idx + ")";
          }
        }
        parts.unshift(seg);
        if (tag === "body") break;
        cur = parent;
      }
      return parts.join(" > ");
    };

    const highlightTarget = (el) => {
      if (!el || isPickerEl(el)) return;
      const rect = el.getBoundingClientRect();
      if (rect.width < 1 && rect.height < 1) return;
      box.style.display = "block";
      box.style.left = rect.left + "px";
      box.style.top = rect.top + "px";
      box.style.width = rect.width + "px";
      box.style.height = rect.height + "px";

      const tag = el.tagName.toLowerCase();
      const idPart = el.id ? "#" + el.id : "";
      const cls = typeof el.className === "string"
        ? el.className.trim().split(/\\s+/).filter(Boolean).slice(0, 2).map((c) => "." + c).join("")
        : "";
      label.textContent = tag + idPart + cls + " · " + Math.round(rect.width) + "×" + Math.round(rect.height);
      label.style.display = "block";
      const lblTop = rect.top >= 28 ? rect.top - 26 : Math.min(window.innerHeight - 28, rect.bottom + 6);
      const lblLeft = Math.max(6, Math.min(window.innerWidth - 220, rect.left));
      label.style.top = lblTop + "px";
      label.style.left = lblLeft + "px";
    };

    const onMove = (ev) => {
      const target = document.elementFromPoint(ev.clientX, ev.clientY);
      if (target && !isPickerEl(target)) {
        highlightTarget(target);
      }
    };

    const cleanup = (markCancelled) => {
      window.removeEventListener("mousemove", onMove, true);
      window.removeEventListener("click", onClick, true);
      window.removeEventListener("mousedown", onBlockMouse, true);
      window.removeEventListener("keydown", onKeyDown, true);
      if (box.parentNode) box.parentNode.removeChild(box);
      if (label.parentNode) label.parentNode.removeChild(label);
      root.style.cursor = prevCursor;
      if (window.__keylineElementPicker) {
        window.__keylineElementPicker.active = false;
      }
      if (markCancelled) {
        window.__keylineElementPickerResult = { cancelled: true };
      }
    };

    const onBlockMouse = (ev) => {
      if (ev.button !== 0) return;
      ev.preventDefault();
      ev.stopPropagation();
    };

    const onClick = (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      ev.stopImmediatePropagation();
      const target = document.elementFromPoint(ev.clientX, ev.clientY) || ev.target;
      if (!target || isPickerEl(target)) {
        cleanup(true);
        return;
      }
      const rect = target.getBoundingClientRect();
      const rawText = target.closest("input, textarea, select, [contenteditable]") ? "" :
        String(target.innerText || target.alt || target.getAttribute("aria-label") || "").trim().slice(0, 100);
      const picked = {
        url: String(window.location ? window.location.href : ""),
        pageTitle: String(document.title || ""),
        cssSelector: buildCssSelector(target),
        tagName: target.tagName.toLowerCase(),
        id: target.id ? String(target.id) : undefined,
        className: typeof target.className === "string" && target.className.trim() ? target.className.trim().slice(0, 140) : undefined,
        textPreview: rawText,
        outerHtmlSnippet: "",
        computedStyles: {},
        rect: {
          x: Math.round(rect.left),
          y: Math.round(rect.top),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        },
      };
      cleanup(false);
      window.__keylineElementPickerResult = { picked };
    };

    const onKeyDown = (ev) => {
      if (ev.key === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
        cleanup(true);
      }
    };

    window.addEventListener("mousemove", onMove, true);
    window.addEventListener("mousedown", onBlockMouse, true);
    window.addEventListener("click", onClick, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.__keylineElementPicker = { active: true, cleanup };
    return JSON.stringify({ ok: true });
  } catch (err) {
    return JSON.stringify({ ok: false, error: err && err.message ? String(err.message) : String(err) });
  }
})()`;
}

export function buildPollElementPickerScript(): string {
  return `(() => {
  try {
    const active = Boolean(window.__keylineElementPicker && window.__keylineElementPicker.active);
    const result = window.__keylineElementPickerResult || null;
    if (result) {
      window.__keylineElementPickerResult = null;
      return JSON.stringify({
        active: false,
        cancelled: Boolean(result.cancelled),
        picked: result.picked || undefined,
      });
    }
    return JSON.stringify({ active });
  } catch (_) {
    return JSON.stringify({ active: false });
  }
})()`;
}

export function buildStopElementPickerScript(): string {
  return `(() => {
  try {
    if (window.__keylineElementPicker && typeof window.__keylineElementPicker.cleanup === "function") {
      window.__keylineElementPicker.cleanup(false);
    }
    window.__keylineElementPickerResult = null;
    return JSON.stringify({ ok: true });
  } catch (_) {
    return JSON.stringify({ ok: false });
  }
})()`;
}

// Mentions must not mark nodes, read form values or take control of a live tab.
export function buildReferenceSnapshotScript(selector = "", maxElements = 60): string {
  const limit = Number.isFinite(maxElements) ? Math.min(200, Math.max(1, Math.floor(maxElements))) : 60;
  return `(() => {
    const selector = ${JSON.stringify(selector)};
    const matches = selector ? document.querySelectorAll(selector) : [];
    if (selector && matches.length !== 1) return null;
    const node = selector ? matches[0] : document.body;
    if (!node) return null;
    const editable = el => el.closest("input, textarea, select, [contenteditable]");
    const text = el => editable(el) ? "" : String(el.innerText || "").trim().slice(0, 4000);
    const label = el => String(el.getAttribute("aria-label") || el.getAttribute("alt") ||
      el.title || text(el) || el.localName).trim().slice(0, 120);
    const result = { url: location.href, title: document.title, textExcerpt: text(node), elements: [] };
    if (selector) {
      const { x, y, width, height } = node.getBoundingClientRect();
      result.target = { tagName: node.localName, cssSelector: selector, label: label(node), rect: { x, y, width, height } };
      const resource = node.currentSrc || node.href || node.src;
      if (typeof resource === "string" && resource.length <= 4096 && /^https?:/i.test(resource)) {
        const url = new URL(resource);
        if (!url.username && !url.password) result.target.resourceUrl = url.href;
      }
    }
    for (const el of node.querySelectorAll(${JSON.stringify(INTERACTIVE_SELECTOR)})) {
      if (!el.getClientRects().length || el.closest("[hidden], [aria-hidden='true']")) continue;
      result.elements.push({ tag: el.localName, label: label(el), ref: "" });
      if (result.elements.length >= ${limit}) break;
    }
    return JSON.stringify(result);
  })()`;
}
