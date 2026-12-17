import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const modalSrc = readFileSync(new URL("./AccountAuthModal.tsx", import.meta.url), "utf8");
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

test("AccountSettings exposes a single unified sign-in / auto-register entry", () => {
  assert.doesNotMatch(accountSettingsSrc, /initialView:\s*"register"/);
  assert.doesNotMatch(accountSettingsSrc, /创建新账号/);
  assert.match(accountSettingsSrc, /openKeylineAccountAuthModal/);
});
