import { CapsuleSelect } from "../../../packages/ui/index.js";
import { tr, useI18n } from "../../shared/i18n";
import { feishuConnection } from "./connection";
import logo from "../../panels/assets/connectors/feishu.svg";

type Scope = "settings" | "partner";
interface Fields {
  fields: Record<string, string>;
  onChange(patch: Record<string, string>): void;
}

function RegionPicker({scope, value, onChange}: {scope: Scope; value: string; onChange(value: string): void}) {
  const { tr } = useI18n();
  const region = feishuConnection.regionArgs(value).feishuRegion;
  const settings = scope === "settings";
  const option = (id: string, label: string) => (
    <button type="button" className={settings ? "pp-set-pill" : "pp-set-inline-btn"}
      aria-pressed={region === id} data-active={!settings && region === id || undefined}
      onClick={() => onChange(id)}>{label}</button>
  );
  return <div className={settings ? "pp-set-pills" : "pp-set-inline-actions"} style={settings ? {marginBottom:12} : undefined}>
    {option("feishu", settings ? tr("飞书（中国版）", "Feishu (China)") : tr("飞书国内版", "Feishu (China)"))}
    {!settings && <span className="pp-set-hint">·</span>}
    {option("lark", settings ? tr("Lark（国际版）", "Lark (International)") : tr("Lark 国际版", "Lark (International)"))}
  </div>;
}

function Credentials({fields, scope, hasExistingSecret, onChange}: Fields & {scope: Scope; hasExistingSecret: boolean}) {
  const { tr } = useI18n();
  const settings = scope === "settings";
  const field = (key: string, id: string, label: string, placeholder: string, secret = false) => (
    <div className={settings ? "pp-onboard-field" : "pp-set-row"}>
      <label className={settings ? "pp-onboard-label" : "pp-set-label"} htmlFor={id}>{label}
        {secret && settings && hasExistingSecret &&
          <span className="pp-onboard-optional">{tr("留空保留现有密钥", "Leave blank to keep existing secret")}</span>}
      </label>
      <input id={id} type={secret ? "password" : "text"} placeholder={placeholder}
        className={settings ? "pp-onboard-input" : "pp-set-input pp-set-input-mono"}
        value={fields[key] ?? ""} onChange={e => onChange({ [key]: e.target.value })} />
    </div>
  );
  return <>
    {field("appId", "conn-fs-appid", "App ID", "cli_xxxxxxxxxxxx")}
    {field("appSecret", "conn-fs-secret", "App Secret", hasExistingSecret
      ? tr("已保存在系统钥匙串（留空不变）", "Saved in system keychain (leave blank to keep)")
      : tr("填写飞书应用 App Secret", "Enter Feishu App Secret"), true)}
    {settings && <div className="pp-onboard-field">
      <label className="pp-onboard-label">{tr("服务域名", "Service Domain")}</label>
      <CapsuleSelect className="pp-onboard-select" value={fields.domain}
        selectedLabel={fields.domain?.includes("larksuite") ? tr("Lark 国际版", "Lark International") : tr("飞书中国版", "Feishu China")}
        onChange={e => onChange({domain: e.target.value})}>
        <option value="https://open.feishu.cn">{tr("飞书中国版 (open.feishu.cn)", "Feishu China (open.feishu.cn)")}</option>
        <option value="https://open.larksuite.com">{tr("Lark 国际版 (open.larksuite.com)", "Lark International (open.larksuite.com)")}</option>
      </CapsuleSelect>
    </div>}
  </>;
}

function AdvancedFields({fields, onChange, ownerIds, onOwnerIds}: Fields & {ownerIds: string; onOwnerIds(value: string): void}) {
  const { tr } = useI18n();
  return (
    <>
      <div className="pp-set-row">
        <label className="pp-set-label" htmlFor="conn-fs-domain">{tr("服务域名", "Service Domain")}</label>
        <input
          id="conn-fs-domain"
          type="text"
          className="pp-set-input pp-set-input-mono"
          value={fields.domain}
          onChange={(e) => onChange({domain: e.target.value})}
        />
      </div>
      <div className="pp-set-row">
        <div className="pp-set-copy">
          <label className="pp-set-label" htmlFor="conn-owner-ids">{tr("本人标识（open_id / union_id）", "Owner ID (open_id / union_id)")}</label>
          <span className="pp-set-desc">{tr("用于识别本人私聊与跨渠道查历史", "Used to recognize owner DMs and look up cross-channel history")}</span>
        </div>
        <input
          id="conn-owner-ids"
          type="text"
          className="pp-set-input pp-set-input-mono"
          placeholder={tr("可选，如 ou_xxx", "Optional, e.g. ou_xxx")}
          value={ownerIds}
          onChange={(e) => onOwnerIds(e.target.value)}
        />
      </div>
    </>
  );
}

export const feishuPlugin = {
  ...feishuConnection, logo, RegionPicker, Credentials, AdvancedFields,
  partnerCatalog: (t: typeof tr) => ({
    platform: "feishu" as const,
    name: t("飞书 / Lark", "Feishu / Lark"),
    category: t("办公协作", "Team Collaboration"),
    tagline: t(
      "长连接免公网接入私聊与群聊，支持 @ 触发、旁听汇总与多伙伴同群接力",
      "Connect DMs and group chats via persistent connection with no public server — supports @mentions, digests, and multi-Partner group relay.",
    ),
    capabilities: [t("私聊 / 群聊", "DM & Groups"), t("观察汇总", "Observe & Digest"), t("同群接力", "Group Relay")],
  }),
  settingsCatalog: (t: typeof tr) => ({
    platform: "feishu" as const,
    name: t("飞书 / Lark", "Feishu / Lark"),
    category: t("办公协作", "Workplace Collaboration"),
    tagline: t(
      "软件层接入飞书机器人，支持同时接入多个；独立用于手机远程拍板、飞书文档/知识库桥接，也可一键绑定给指定伙伴聊天",
      "Connect one or more Feishu bots at the app level. Use standalone for mobile remote approvals and Feishu Docs/Wiki bridging, or bind to a specific Partner for chat.",
    ),
    capabilities: [
      t("扫码即用", "QR Setup"),
      t("通知 / 文档桥接", "Alerts / Docs Bridge"),
      t("可绑伙伴聊天", "Bind to Partner"),
    ],
  }),
};
