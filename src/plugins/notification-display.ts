import type { tr } from "../shared/i18n";
import { onProviderChange, providers, provider, message } from "./provider-ui.ts";

export let REMOTE_APPROVAL_PLATFORM_ZH:Record<string,string> = {};
onProviderChange(()=>{
  REMOTE_APPROVAL_PLATFORM_ZH=Object.fromEntries(providers().map(p=>[p.platform,p.ui.name[0]]));
});
export function getRemoteApprovalPlatformLabel(platform:string,t:typeof tr) {
  const name=provider(platform)?.ui.name;
  return name ? message(name,t) : platform;
}
export function approvalHint(platform:string,t:typeof tr) {
  const hint=provider(platform)?.ui.approvalHint;
  return hint ? message(hint,t) : t(
    "超时转发后，可在手机端直接回复「批准」「驳回」或选项序号完成远程拍板。",
    "Once forwarded after timeout, reply Approve, Reject, or an option number on mobile to decide remotely.",
  );
}
