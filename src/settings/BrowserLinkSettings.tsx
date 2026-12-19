import { useEffect, useState, type FormEvent } from "react";
import { Button } from "../../packages/ui/index.js";
import {
  getLinkPreferences, linkHostname, setDefaultLinkBrowser, setSiteLinkBrowser,
  subscribeLinkPreferences, setSiteDispatchEnabled, type LinkBrowser,
} from "../shared/browser-link-preferences";
import { useI18n } from "../shared/i18n";
import { SettingsGroup, SettingsInput, SettingsRow, SettingsSelect } from "./controls";

export function BrowserLinkSettings() {
  const { tr } = useI18n();
  const [prefs, setPrefs] = useState(getLinkPreferences);
  const [adding, setAdding] = useState(false);
  const [site, setSite] = useState("");
  const [choice, setChoice] = useState<LinkBrowser>(prefs.defaultBrowser);
  const [error, setError] = useState("");
  useEffect(() => subscribeLinkPreferences(() => setPrefs(getLinkPreferences())), []);
  const names = {
    builtin: tr("内置浏览器", "Built-in browser"),
    system: tr("系统浏览器", "System browser"),
  };
  const select = (value: LinkBrowser, label: string, onSelect: (next: LinkBrowser) => void) => (
    <SettingsSelect value={value} selectedLabel={names[value]} aria-label={label}
      onChange={(e) => onSelect(e.target.value === "system" ? "system" : "builtin")}>
      <option value="builtin">{names.builtin}</option>
      <option value="system">{names.system}</option>
    </SettingsSelect>
  );
  const saved = (ok: boolean) => {
    setError(ok ? "" : tr("未能保存链接打开偏好，请重试。", "Could not save link preferences. Try again."));
    return ok;
  };
  const add = (event: FormEvent) => {
    event.preventDefault();
    const host = linkHostname(site);
    if (!host) {
      setError(tr("请输入有效域名或网页地址。", "Enter a valid domain or web address."));
      return;
    }
    if (saved(setSiteLinkBrowser(host, choice))) {
      setSite("");
      setAdding(false);
    }
  };
  const sites = Object.entries(prefs.sites).sort(([a], [b]) => a.localeCompare(b));
  return (
    <SettingsGroup title={tr("网页链接", "Web Links")} actions={
      <Button variant="capsule" size="small" onClick={() => {
        setAdding(!adding);
        setChoice(prefs.defaultBrowser);
        setSite("");
        setError("");
      }}>{adding ? tr("取消", "Cancel") : tr("+ 添加网站", "+ Add Site")}</Button>
    }>
      <SettingsRow label={tr("默认打开方式", "Default browser")}
        description={tr("适用于任务和伙伴对话中的网页链接。右键点击链接可为该域名单独设置。", "For web links in tasks and partner chats. Right-click a link to set a preference for that exact domain.")}>
        {select(prefs.defaultBrowser, tr("默认打开方式", "Default browser"), (next) => saved(setDefaultLinkBrowser(next)))}
      </SettingsRow>
      {adding && (
        <form className="browser-settings-add-form browser-settings-link-add" onSubmit={add}>
          <SettingsInput className="browser-settings-add-url" autoFocus value={site}
            aria-label={tr("网站域名", "Website domain")} placeholder={tr("输入域名或粘贴网址", "Domain or web address")}
            onChange={(e) => { setSite(e.target.value); setError(""); }} />
          {select(choice, tr("网站打开方式", "Browser for this site"), setChoice)}
          <Button variant="filled" size="small" type="submit" disabled={!site.trim()}>{tr("保存", "Save")}</Button>
        </form>
      )}
      {error && <p className="browser-settings-error browser-settings-link-add" role="alert">{error}</p>}
      {sites.map(([host, value]) => (
        <SettingsRow key={host} className="browser-settings-link-rule" label={host}>
          {select(value, host, (next) => saved(setSiteLinkBrowser(host, next)))}
          <button type="button" className="browser-settings-site-remove"
            title={tr("恢复默认打开方式", "Use default browser")}
            aria-label={tr("移除 {host} 的偏好", "Remove preference for {host}", { host })}
            onClick={() => saved(setSiteLinkBrowser(host, null))}>×</button>
        </SettingsRow>
      ))}
      {prefs.dispatchDisabled?.map((host) => (
        <SettingsRow key={"dispatch:" + host} label={host}
          description={tr("右键长按已交给网站处理", "This site handles right-click holds")}>
          <Button variant="capsule" size="small" onClick={() => saved(setSiteDispatchEnabled(host, true))}>
            {tr("恢复右键闪派", "Enable Quick Dispatch")}
          </Button>
        </SettingsRow>
      ))}
    </SettingsGroup>
  );
}
