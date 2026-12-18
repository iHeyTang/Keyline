import assert from "node:assert/strict";
import test from "node:test";
import { comparePluginVersions, resolvePluginVersionState } from "./plugin-version-state.ts";

test("comparePluginVersions orders major/minor/patch, v-prefix, and prereleases accurately", () => {
  assert.equal(comparePluginVersions("0.2.0", "0.2.4"), -1);
  assert.equal(comparePluginVersions("0.2.4", "0.2.0"), 1);
  assert.equal(comparePluginVersions("0.6.0", "0.6.0"), 0);
  assert.equal(comparePluginVersions("v0.6.0", "0.6.0"), 0);
  assert.equal(comparePluginVersions("0.10.0", "0.9.9"), 1);
  assert.equal(comparePluginVersions("1.0.0", "1.0.0-beta.1"), 1);
  assert.equal(comparePluginVersions("1.0.0-alpha.2", "1.0.0-alpha.10"), -1);
  assert.equal(comparePluginVersions("0.6.0+build.1", "0.6.0"), 0);
});

test("resolvePluginVersionState distinguishes not_installed, upgrade, up_to_date, and local_newer", () => {
  assert.equal(resolvePluginVersionState("0.2.0", undefined), "not_installed");
  assert.equal(resolvePluginVersionState("0.2.0", ""), "not_installed");
  assert.equal(resolvePluginVersionState("0.3.0", "0.2.4"), "upgrade");
  assert.equal(resolvePluginVersionState("0.6.0", "0.6.0"), "up_to_date");
  assert.equal(resolvePluginVersionState("0.2.0", "0.2.4"), "local_newer");
});
