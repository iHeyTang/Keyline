import type { ConnectorPlatformMeta, ConnectorPlatform } from "../types.ts";

type Fields = Pick<ConnectorPlatformMeta, "configFields"|"secretFields"|"identityField"|"defaultPolicies"|"verifySendsMessage"|"typingIndicator"|"shortQrPoll">;
const chat = { allowDm:true, dmPolicy:"owner_only", groupPolicy:"mention_only", modes:["interactive","observe_and_digest"], outboundPolicy:"require_approval" } as const;
const conversation = (): Fields["defaultPolicies"] => ({ ...chat, modes:[...chat.modes] });

// Built-in providers participate in the same field renderer as installed connectors.
// Identity fields are public IDs, copied to the provider's credential payload at save time.
export const bundledFields: Partial<Record<ConnectorPlatform,Fields>> = {
  dingtalk:{
    identityField:"clientId",
    configFields:[{key:"clientId", type:"text", label:"Client ID", required:true},
      {key:"robotCode",type:"text",label:"Robot Code"},
      {key:"approvalCardTemplateId",type:"text",label:"审批卡片模板 ID（可选）",
        help:"留空使用文字审批。模板需展示 prompt，设置 approve 和 reject 回传按钮，并在 status 非 pending 时隐藏按钮。"}],
    secretFields:[{key:"clientSecret",label:"Client Secret",required:true}],
    defaultPolicies:conversation(),
  },
  wechat:{
    identityField:"botId", typingIndicator:true, shortQrPoll:true,
    configFields:[{key:"botId",type:"text",label:"Bot ID"},
      {key:"domain",type:"url",label:"iLink URL",defaultValue:"https://ilinkai.weixin.qq.com"}],
    secretFields:[{key:"botToken",label:"Bot Token",required:true}],
    defaultPolicies:{...conversation(),dmPolicy:"owner_only",groupPolicy:"disabled"},
  },
  wecom:{
    identityField:"botId",typingIndicator:true,
    configFields:[{key:"botId",type:"text",label:"Bot ID",required:true},
      {key:"domain",type:"url",label:"WebSocket URL",defaultValue:"wss://openws.work.weixin.qq.com"}],
    secretFields:[{key:"botSecret",label:"Bot Secret",required:true}],
    defaultPolicies:conversation(),
  },
  webhook:{
    verifySendsMessage:true,
    configFields:[
      {key:"webhookFormat",label:"Payload",type:"select",defaultValue:"generic",options:[
        {value:"generic",label:"JSON"},{value:"slack",label:"Slack"},{value:"discord",label:"Discord"},{value:"wecom",label:"WeCom"}]},
      {key:"pollUrl",label:"Polling URL",type:"url",
        help:"只接收订阅时填写此项即可。可在插件账号与订阅设置中启用签名回调。"},
    ],
    secretFields:[{key:"webhookUrl",label:"Webhook URL（出站）"},{key:"webhookSecret",label:"Signing Secret（出站）"}],
    defaultPolicies:{allowDm:false,groupPolicy:"disabled",modes:["observe_and_digest"],outboundPolicy:"auto_in_allowlist"},
  },
};
