import type { CapabilityReceipt } from "../../packages/agent/plugins/capability-types.ts";
import { panelFocusStyle } from "../../packages/agent/plugins/panel-focus.ts";

export interface PanelConfig {
  account: string;
  actions: string[];
  locale: "zh" | "en";
  canReference: boolean;
}
type PanelRequest =
  | { op:"run"; actionId:string; input:Record<string,unknown> }
  | { op:"reference"; id:string; partId?:string }
  | { op:"open"; id:string; linkId?:string };

export function parsePanelRequest(value: unknown, config: PanelConfig, issued: ReadonlySet<string>): PanelRequest | undefined {
  if (!value || typeof value !== "object") return;
  const { op, actionId, input, id, partId, linkId } = value as Record<string,unknown>;
  if (op === "run" && typeof actionId === "string" && config.actions.includes(actionId) &&
      input && typeof input === "object" && !Array.isArray(input)) {
    // Only JSON data crosses the bridge, never a plugin-supplied target, scope or request ID.
    const json = JSON.stringify(input);
    if (json.length <= 262144 && json.startsWith("{")) return { op, actionId, input:JSON.parse(json) };
  }
  if (typeof id !== "string" || !issued.has(id)) return;
  if (op === "open") {
    if (linkId === undefined) return { op, id };
    if (typeof linkId === "string" && linkId.trim() && linkId.length <= 512) return { op, id, linkId };
  }
  if (op === "reference" && config.canReference && (partId === undefined ||
      (typeof partId === "string" && !!partId.trim() && partId.length <= 1024))) return { op, id, partId };
}

export function panelReceipt({ id, actionId, status, risk, input, result, error }: CapabilityReceipt) {
  return { id, actionId, status, risk, input, result, error };
}

// Use an opaque-origin frame, with a private MessagePort for replies. The port dies with the
// document, so navigating even the same frame cannot give another page a pending response.
export function panelDocument(html: string, config: PanelConfig, theme: string) {
  const nonce = crypto.randomUUID();
  const options = JSON.stringify(config).replaceAll("<","\\u003c");
  const prefix = `<!doctype html><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; connect-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:">
${panelFocusStyle}
<script>(() => {
  "use strict";
  document.currentScript.remove();
  const config = ${options};
  const {port1:port,port2} = new MessageChannel();
  const pending = new Map();
  let seq = 0, gesture = false;
  const send = port.postMessage.bind(port);
  function appearance(theme) {
    document.documentElement.dataset.theme = theme;
    document.documentElement.style.colorScheme = theme;
  }
  appearance("${theme === "dark" ? "dark" : "light"}");
  port.onmessage = ({data}) => {
    if (data.theme) return appearance(data.theme);
    if (data.receipt) return window.dispatchEvent(new CustomEvent("keyline-receipt",{ detail:data.receipt }));
    const pair = pending.get(data.seq);
    if (!pair) return;
    pending.delete(data.seq);
    if (data.error) pair.reject(new Error(data.error));
    else pair.resolve(data.value);
  };
  // A broken entry script must not strand the user on an empty panel.
  window.addEventListener("error", () => {
    if (document.readyState === "loading") send({seq:0,request:{op:"failure"}});
  }, {once:true});
  const activate = ev => {
    if (!ev.isTrusted || ev.repeat) return;
    gesture = true;
    setTimeout(() => { gesture = false; }, 0);
  };
  window.addEventListener("click",activate,true);
  window.addEventListener("keydown",activate,true);
  window.addEventListener("submit",ev=>ev.preventDefault(),true);
  window.addEventListener("click",ev=>{if(ev.target.closest?.("a")) ev.preventDefault()},true);
  function call(request) {
    if (!gesture) return Promise.reject(new Error(config.locale === "zh" ? "请直接点击或按键操作" : "User interaction required"));
    gesture = false;
    return new Promise((resolve,reject) => {
      send({seq:++seq, request});
      pending.set(seq,{ resolve, reject });
    });
  }
  window.keyline = Object.freeze({
    ...config,
    run:(actionId,input={})=>call({op:"run",actionId,input}),
    reference:(id,partId)=>call({op:"reference",id,partId}),
    open:(id,linkId)=>call({op:"open",id,linkId})
  });
  parent.postMessage({type:"keyline-panel-init",nonce:"${nonce}"},"*",[port2]);
})();</script>`;
  return { nonce, html:prefix + html.replace(/^\s*<!doctype\s+html\s*>/i, "") };
}
