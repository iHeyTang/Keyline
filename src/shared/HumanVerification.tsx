import { useEffect, useState } from "react";
import type { HumanAnswer, HumanChallenge } from "../../packages/agent/human-verification.ts";
import { useI18n } from "./i18n";
import "./human-verification.css";

interface Props {
  challenge: HumanChallenge;
  busy: boolean;
  error: string;
  onVerify: (human?: HumanAnswer) => void;
  onBack: () => void;
  oauth?: boolean;
  desktop?: boolean;
}

export function HumanVerification({ challenge, busy, error, onVerify, onBack, oauth, desktop }: Props) {
  const { tr } = useI18n();
  const [answer, setAnswer] = useState("");
  const [expired, setExpired] = useState(() => Date.now() >= challenge.expiresAt);
  const [unavailable, setUnavailable] = useState(false);

  useEffect(() => {
    const timer = window.setTimeout(() => setExpired(true), Math.max(0, challenge.expiresAt - Date.now()));
    return () => window.clearTimeout(timer);
  }, [challenge.expiresAt]);

  const refresh = expired || unavailable;
  return (
    <form className={desktop ? "kl-auth-form" : "kl-web-auth-form"} onSubmit={(event) => {
      event.preventDefault();
      if (busy) return;
      if (refresh) onVerify();
      else if (answer.length === 5) onVerify({ id: challenge.id, answer });
    }}>
      <div className={desktop ? "kl-auth-field" : "kl-web-field"}>
        <label className={desktop ? "kl-auth-label" : undefined} htmlFor="kl-human-code">
          {tr("人机验证", "Human verification")}
        </label>
        <div className="kl-human-image-row">
          <img alt={tr("图形验证码", "Verification image")} src={challenge.image}
            width="180" height="60" onError={() => setUnavailable(true)} />
          {!refresh && <button type="button" disabled={busy} onClick={() => onVerify()}>{tr("换一张", "New image")}</button>}
        </div>
        <input id="kl-human-code" className={desktop ? "kl-auth-input" : undefined}
          autoFocus type="text" inputMode="numeric" autoComplete="off" maxLength={5}
          placeholder={tr("输入图中的 5 位数字", "Enter the 5 digits in the image")}
          value={answer} onChange={e => setAnswer(e.target.value.replace(/\D/g, ""))}
          disabled={busy || refresh} />
      </div>
      {(refresh || error) && (
        <div className={desktop ? "kl-auth-feedback is-error" : "kl-web-feedback is-error"} role="alert">
          {refresh ? tr("图片失效了，请换一张。", "Please load a new image.") : error}
        </div>
      )}
      <button type="submit" className={desktop ? "kl-auth-submit" : "kl-web-btn-primary"}
        disabled={busy || (!refresh && answer.length !== 5)}>
        {busy ? tr("请稍候…", "Please wait…") : refresh ? tr("刷新图片", "Refresh image")
          : oauth ? tr("验证并登录", "Verify and sign in") : tr("验证并获取邮箱验证码", "Verify and send code")}
      </button>
      <button type="button" className="kl-human-back" disabled={busy} onClick={onBack}>
        {tr("返回登录", "Back to sign in")}
      </button>
    </form>
  );
}
