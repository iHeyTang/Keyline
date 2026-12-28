import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const settingsSrc = readFileSync(new URL("./AgentRuntimeSettings.tsx", import.meta.url), "utf8");
const modalsSrc = readFileSync(new URL("./RuntimeSlotModals.tsx", import.meta.url), "utf8");

test("AgentRuntimeSettings exposes logout, reauth, reset, remove/uninstall, and reconnect actions for runtimes", () => {
  assert.match(settingsSrc, /"runtime_logout"/);
  assert.match(settingsSrc, /reauth:\s*true/);
  assert.match(settingsSrc, /"runtime_engine_reset"/);
  assert.match(settingsSrc, /"runtime_engine_remove"/);
  assert.match(settingsSrc, /"runtime_engine_restore"/);
  assert.match(settingsSrc, /重新授权 \/ 切换账号/);
  assert.match(settingsSrc, /退出登录/);
  assert.match(settingsSrc, /重置引擎配置…/);
  assert.match(settingsSrc, /移除引擎…/);
  assert.match(settingsSrc, /重新接入/);
});

test("RuntimeSlotEditorModal supports editing, switching, and clearing API keys on primary and api_key slots", () => {
  assert.match(modalsSrc, /supportsApiKeyEdit/);
  assert.match(modalsSrc, /handlePresetSwitch/);
  assert.match(modalsSrc, /清除密钥/);
  assert.doesNotMatch(modalsSrc, /apiKeyPresets\.length > 1 && !isEdit/);
});

test("AgentRuntimeSettings omits per-card external Keyline Media badge while keeping KeylineRuntimePanel mediaCatalog", () => {
  assert.doesNotMatch(settingsSrc, /可点名 Keyline 媒体/);
  assert.doesNotMatch(settingsSrc, /externalMediaBadge/);
  assert.doesNotMatch(settingsSrc, /formatExternalMediaBadgeTooltip/);
  assert.match(settingsSrc, /<KeylineRuntimePanel\b(?:(?!\/>)[\s\S])*\bmediaCatalog=\{mediaCatalog\}/);
});
