import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { generateEd25519Keypair } from "./build-ota-bundles.mjs";
import { releaseOta } from "./release-ota.mjs";

test("releaseOta enforces mode, clean checkout, L1 gate, key match, strips private key from child envs, and invokes cloud direct publisher", async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "keyline-release-ota-test-"));
  const fakeCloud = join(tmp, "Keyline-Cloud");
  mkdirSync(join(fakeCloud, "deploy", "ota-release"), { recursive: true });
  writeFileSync(join(fakeCloud, "deploy", "ota-release", "direct.mjs"), "console.log('ok');\n");
  t.after(() => rmSync(tmp, { recursive: true, force: true }));

  const { privatePem, publicHex } = generateEd25519Keypair();
  const keyFile = join(tmp, "ota-private.pem");
  writeFileSync(keyFile, privatePem, { mode: 0o600 });

  const calls = [];
  const baseOpts = {
    env: {
      KEYLINE_OTA_PRIVATE_KEY_FILE: keyFile,
      KEYLINE_OTA_PUBLIC_KEY_HEX: publicHex,
      KEYLINE_RELEASE_HOST: "keyline-prod",
    },
    defaultKeyFile: null,
    resolveBaseTag: () => "v0.4.5",
    checkEmbeddedNodeChange: () => false,
    readGit: (args) => {
      if (args[0] === "status") return "";
      if (args[0] === "ls-files") return "package.json\nsrc/app/main.tsx\n";
      if (args[0] === "rev-parse" && args[1] === "--abbrev-ref") return "main";
      if (args[0] === "rev-parse") return "a".repeat(40);
      if (args[0] === "diff") return "src/app/main.tsx\npackages/agent/engine.ts\n";
      return "";
    },
    run: async (command, args, opts) => {
      calls.push({ command, args, env: opts.env });
    },
    buildFn: (opts) => ({
      manifest: {
        releaseId: opts.releaseId,
        channel: opts.channel,
        sequence: opts.sequence,
      },
      signature: "fake-sig",
    }),
    log: () => {},
  };

  // 1. Rejects missing mode or conflicting modes
  await assert.rejects(releaseOta([], baseOpts), /Choose exactly one mode/);
  await assert.rejects(releaseOta(["--rehearse", "--publish"], baseOpts), /Choose exactly one mode/);

  // 1b. Rejects releasing from non-main branch (e.g. dev) even with --rehearse or --publish
  await assert.rejects(
    releaseOta(["--publish"], {
      ...baseOpts,
      readGit: (a) => (a[0] === "rev-parse" && a[1] === "--abbrev-ref" ? "dev" : baseOpts.readGit(a)),
    }),
    /Only the "main" branch/,
  );

  // 1c. Rejects tracked secret/key files in git
  await assert.rejects(
    releaseOta(["--publish"], {
      ...baseOpts,
      readGit: (a) => (a[0] === "ls-files" ? "package.json\n.env\n" : baseOpts.readGit(a)),
    }),
    /forbidden secret\/key files/,
  );

  // 2. Rejects dirty tree on main (no bypass for publish)
  await assert.rejects(
    releaseOta(["--publish"], {
      ...baseOpts,
      readGit: (a) => (a[0] === "status" ? " M src/app/main.tsx" : baseOpts.readGit(a)),
    }),
    /clean git working tree/,
  );

  // 3. Auto-detects latest v* tag even without --base and rejects L1 native changes unless --allow-l1-changes
  await assert.rejects(
    releaseOta(["--publish"], {
      ...baseOpts,
      readGit: (a) => (a[0] === "diff" ? "src-tauri/src/ota.rs\n" : baseOpts.readGit(a)),
    }),
    /src-tauri\/src\/ota\.rs/,
  );

  // 3b. Embedded Node change in scripts/prepare-runtime.mjs also blocks OTA
  await assert.rejects(
    releaseOta(["--publish"], {
      ...baseOpts,
      checkEmbeddedNodeChange: () => true,
      readGit: (a) => (a[0] === "diff" ? "scripts/prepare-runtime.mjs\n" : baseOpts.readGit(a)),
    }),
    /scripts\/prepare-runtime\.mjs/,
  );

  // 3c. Rejects OTA version <= native baseline tag (would be ignored by installed desktop clients) and invalid non-3-part semver
  await assert.rejects(
    releaseOta(["--publish", "--base", "v0.4.6", "--version", "0.4.6"], baseOpts),
    /strictly greater than native baseline v0\.4\.6[\s\S]*--version 0\.4\.7/,
  );
  await assert.rejects(
    releaseOta(["--publish", "--base", "v0.4.6", "--version", "0.4.6.1"], baseOpts),
    /strict 3-part semver/,
  );

  // 4. Rejects mismatched public key hex
  await assert.rejects(
    releaseOta(["--rehearse"], {
      ...baseOpts,
      env: { ...baseOpts.env, KEYLINE_OTA_PUBLIC_KEY_HEX: "0".repeat(64) },
    }),
    /does not match/,
  );

  // 5. Happy path: builds, tests, signs, strips private key from child processes, and hands off to cloud direct.mjs
  const res = await releaseOta(
    ["--publish", "--channel", "stable", "--base", "v0.4.5", "--cloud-repo", fakeCloud, "--sequence", "999"],
    baseOpts,
  );
  assert.equal(res.mode, "publish");
  assert.equal(res.channel, "stable");
  assert.equal(res.sequence, 999);
  assert.equal(calls.length, 5);
  assert.deepEqual(calls[0].args, ["run", "build"]);
  assert.deepEqual(calls[1].args, ["run", "build:web"]);
  assert.deepEqual(calls[2].args, ["scripts/prepare-runtime.mjs", "--runner-only"]);
  assert.equal(calls[3].args[0], "scripts/run-tests.mjs");
  assert.ok(calls[4].args[0].replace(/\\/g, "/").endsWith("deploy/ota-release/direct.mjs"));
  assert.ok(calls[4].args.includes("--publish"));
  assert.ok(calls[4].args.includes(publicHex));
  for (const c of calls) {
    assert.equal(c.env.KEYLINE_OTA_PRIVATE_KEY_FILE, undefined);
    assert.equal(c.env.KEYLINE_OTA_PRIVATE_KEY_PEM, undefined);
  }
});
