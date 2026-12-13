import assert from "node:assert/strict";
import test from "node:test";
import { fallbackPlatformCapabilities } from "./platform-capabilities.ts";

test("fallbackPlatformCapabilities enables native parity on both macOS and Windows", () => {
  const mac = fallbackPlatformCapabilities("MacIntel");
  assert.equal(mac.platform, "macos");
  assert.equal(mac.embeddedBrowser, true);
  assert.equal(mac.screenshotOverlay, true);
  assert.equal(mac.replaceSelection, true);
  assert.equal(mac.nativeNotifications, true);
  assert.equal(mac.voiceDictation, true);

  const win = fallbackPlatformCapabilities("Win32");
  assert.equal(win.platform, "windows");
  assert.equal(win.embeddedBrowser, true);
  assert.equal(win.screenshotOverlay, true);
  assert.equal(win.replaceSelection, true);
  assert.equal(win.nativeNotifications, true);
  assert.equal(win.voiceDictation, false);

  const other = fallbackPlatformCapabilities("Linux x86_64");
  assert.equal(other.platform, "unknown");
  assert.equal(other.embeddedBrowser, false);
  assert.equal(other.screenshotOverlay, false);
});
