import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const modalSrc = readFileSync(new URL("./AccountAuthModal.tsx", import.meta.url), "utf8");
const modalCss = readFileSync(new URL("./account-auth-modal.css", import.meta.url), "utf8");
const humanCss = readFileSync(new URL("./human-verification.css", import.meta.url), "utf8");
const webShellCss = readFileSync(new URL("../web/web-shell.css", import.meta.url), "utf8");
const accountSettingsSrc = readFileSync(new URL("../settings/AccountSettings.tsx", import.meta.url), "utf8");

test("AccountAuthModal enforces unified passwordless OTP login without upfront invite input", () => {
  // No password login, password registration, or password reset UI/RPCs
  assert.doesNotMatch(modalSrc, /密码登录/);
  assert.doesNotMatch(modalSrc, /忘记密码/);
  assert.doesNotMatch(modalSrc, /立即注册/);
  assert.doesNotMatch(modalSrc, /type="password"/);
  assert.doesNotMatch(modalSrc, /cloud_auth_login|cloud_auth_register|cloud_auth_reset_password/);

  // Invite input is gated strictly on dynamic server feedback for the current email, NOT registrationPolicy
  assert.doesNotMatch(modalSrc, /registrationPolicy\?\.inviteCodeRequired/);
  assert.match(modalSrc, /const showInviteInput = inviteRequiredForEmail !== null && inviteRequiredForEmail === normalizedEmail/);
  assert.match(modalSrc, /if \(!res\.sent && res\.inviteCodeRequired\)/);
  assert.match(modalSrc, /id="kl-auth-invite"/);
  assert.match(modalSrc, /id="kl-auth-email"/);
  assert.match(modalSrc, /id="kl-auth-code"/);
  assert.match(modalSrc, /未注册邮箱验证后将自动注册/);
});

test("AccountAuthModal and auth surfaces use monochrome primary tokens instead of accent blue", () => {
  assert.match(modalSrc, /kl-auth-mallow-body/);
  assert.doesNotMatch(modalSrc, /Mallow\.svg\?inline/);
  assert.doesNotMatch(modalCss, /--keyline-accent|#2563eb|#007aff/i);
  assert.match(modalCss, /\.kl-auth-submit\s*\{[^}]*background:\s*var\(--pp-primary-bg/);
  assert.match(modalCss, /\.kl-auth-submit\s*\{[^}]*color:\s*var\(--pp-accent-fg/);
  assert.doesNotMatch(humanCss, /--keyline-accent|#2563eb|#007aff/i);
  assert.doesNotMatch(webShellCss, /\.kl-web-install-(?:tip-btn|step-ico)\s*\{[^}]*(?:--keyline-accent|#007aff)/i);
});

test("AccountSettings exposes a single unified sign-in / auto-register entry", () => {
  assert.doesNotMatch(accountSettingsSrc, /initialView:\s*"register"/);
  assert.doesNotMatch(accountSettingsSrc, /创建新账号/);
  assert.match(accountSettingsSrc, /openKeylineAccountAuthModal/);
});

test("Auth modal and web auth gate highlight free remote access and cross-device approvals", () => {
  const webAuthGateSrc = readFileSync(new URL("../web/WebAuthGate.tsx", import.meta.url), "utf8");
  assert.match(modalSrc, /远程访问在线电脑/);
  assert.match(webAuthGateSrc, /登录后即可远程访问在线电脑/);
  assert.doesNotMatch(webAuthGateSrc, /开通个人云服务，即可远程访问电脑和处理审批/);
});
