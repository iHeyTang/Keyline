import { useEffect, useLayoutEffect, useMemo, useRef } from "react";
import type { CapabilityReceipt } from "../../packages/agent/plugins/capability-types.ts";
import { useI18n } from "../shared/i18n";
import { panelDocument, panelReceipt, parsePanelRequest, type PanelConfig } from "./capability-frame";
import { SandboxedHtmlFrame } from "./SandboxedHtmlFrame";

interface Props {
  html: string;
  title: string;
  active: boolean;
  account: string;
  actions: string[];
  receipts: CapabilityReceipt[];
  run: (actionId:string, input:Record<string,unknown>) => Promise<CapabilityReceipt>;
  onReview: (id:string) => void;
  reference?: (id:string, partId?:string) => Promise<void>;
  open: (id:string,linkId?:string) => Promise<void>;
  onFailure: () => void;
}

function appearance() {
  return document.documentElement.getAttribute("data-keyline-appearance") ??
    (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
}

export function CapabilityFrame(props: Props) {
  const { isEn, tr } = useI18n();
  const latest = useRef(props);
  const frame = useRef<HTMLIFrameElement>(null);
  const port = useRef<MessagePort | null>(null);
  const issued = useRef(new Map<string,string>());
  const options = JSON.stringify({
    account:props.account, actions:props.actions, locale:isEn ? "en":"zh", canReference:!!props.reference,
  });
  // Snapshot refreshes must not destroy the plugin's unsaved draft or scroll position.
  const config: PanelConfig = useMemo(() => JSON.parse(options), [options]);
  const doc = useMemo(() => panelDocument(props.html, config, appearance()), [props.html,config]);

  useLayoutEffect(() => { latest.current = props; });
  useLayoutEffect(() => {
    const statuses = issued.current;
    const connected = () => !!port.current;
    let closed = false, busy = false;
    const timeout = window.setTimeout(() => {
      if (!connected()) latest.current.onFailure();
    }, 8000);
    const theme = () => port.current?.postMessage({theme:appearance()});
    const observer = new MutationObserver(theme);
    observer.observe(document.documentElement,{attributes:true,attributeFilter:["data-keyline-appearance"]});
    const media = matchMedia("(prefers-color-scheme: dark)");
    media.addEventListener("change",theme);
    const receive = (e: MessageEvent) => {
      if (closed || connected() || !frame.current || frame.current.contentWindow !== e.source ||
          e.origin !== "null" || e.data?.type !== "keyline-panel-init" || e.data.nonce !== doc.nonce ||
          e.ports.length !== 1) return;
      const channel = port.current = e.ports[0];
      window.clearTimeout(timeout);
      theme();
      channel.onmessage = async ({ data }) => {
        const { seq, request } = data ?? {};
        if (closed || !Number.isSafeInteger(seq)) return;
        const ctx = latest.current;
        if (busy || !ctx.active || document.hidden) {
          channel.postMessage({seq,error:tr("请返回面板后重试","Return to the panel and retry")});
          return;
        }
        if (request?.op === "failure") return ctx.onFailure();
        busy = true;
        try {
          if (!frame.current?.getClientRects().length) throw new Error(tr("请先打开面板","Open the panel first"));
          const req = parsePanelRequest(request,config,new Set(statuses.keys()));
          if (!req) throw new Error(tr("操作或来源无效","Invalid action or source"));
          let value;
          if (req.op === "run") {
            const receipt = await ctx.run(req.actionId,req.input);
            if (closed) return;
            if (receipt.status === "failed") throw new Error(receipt.error || tr("读取失败","Request failed"));
            value = panelReceipt(receipt);
            statuses.set(receipt.id,receipt.status);
            if (statuses.size > 200) statuses.delete(statuses.keys().next().value!);
            if (receipt.status === "pending" || receipt.status === "unknown") ctx.onReview(receipt.id);
          } else if (req.op === "reference") {
            await ctx.reference?.(req.id,req.partId);
          } else await ctx.open(req.id,req.linkId);
          if (!closed) channel.postMessage({seq,value});
        } catch (error) {
          if (!closed) channel.postMessage({seq,error:error instanceof Error ? error.message : String(error)});
        } finally { busy = false; }
      };
    };
    window.addEventListener("message",receive);
    return () => {
      closed = true;
      window.clearTimeout(timeout);
      window.removeEventListener("message",receive);
      observer.disconnect();
      media.removeEventListener("change",theme);
      port.current?.close();
      port.current = null;
      statuses.clear();
    };
  }, [doc,config,tr]);

  useEffect(() => {
    for (const row of props.receipts) {
      if (issued.current.has(row.id) && issued.current.get(row.id) !== row.status && port.current) {
        issued.current.set(row.id,row.status);
        port.current.postMessage({receipt:panelReceipt(row)});
      }
    }
  }, [props.receipts]);

  return <div className="kl-cap-frame" hidden={!props.active}>
    <SandboxedHtmlFrame mode="interactive" iframeRef={frame} title={props.title} html={doc.html} />
  </div>;
}
