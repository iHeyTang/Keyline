import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import {
  PASSKEY_REDIRECT_GRACE_MS,
  canOpenPasskeyUrlExternally,
  parseBrowserPasskeyEvent,
  reconcilePasskeyNotice,
} from "./browser-passkey.ts";

function extractPasskeyProbeScript(token = "test-token-123") {
  const source = readFileSync(
    new URL("../../src-tauri/src/platform/macos/webview_bridge.m", import.meta.url),
    "utf8",
  );
  const match = source.match(
    /static NSString \* const kPasskeyObserverJsTemplate =\s*([\s\S]*?");\s*\n/,
  );
  assert.ok(match, "kPasskeyObserverJsTemplate should exist in webview_bridge.m");
  const literals = [...match[1].matchAll(/@"((?:\\.|[^"\\])*)"/g)].map((m) =>
    JSON.parse(`"${m[1]}"`),
  );
  assert.ok(literals.length > 0, "kPasskeyObserverJsTemplate should contain JS lines");
  return literals.join("\n").replace("__TOKEN__", token);
}

function createWebAuthnSandbox({
  secure = true,
  token = "test-token-123",
  getImpl,
  createImpl,
}) {
  const posted = [];
  class CredentialsContainer {}
  CredentialsContainer.prototype.get = getImpl;
  CredentialsContainer.prototype.create = createImpl;
  const credentials = new CredentialsContainer();
  const window = {
    isSecureContext: secure,
    webkit: {
      messageHandlers: {
        keylinePasskey: {
          postMessage(msg) {
            posted.push(JSON.parse(JSON.stringify(msg)));
          },
        },
      },
    },
  };
  const navigator = { credentials };
  const context = vm.createContext({
    window,
    navigator,
    CredentialsContainer,
    Promise,
    Error,
    Object,
    String,
    Boolean,
  });
  vm.runInContext(extractPasskeyProbeScript(token), context);
  return { credentials, posted };
}

test("passkey notice parser accepts only active-tab http(s) get/create events", () => {
  const tab = { tabId: "t1", url: "https://github.com/login?return_to=%2F" };
  assert.deepEqual(
    parseBrowserPasskeyEvent({ tabId: "t1", action: "get" }, tab, 1000),
    {
      tabId: "t1",
      action: "get",
      origin: "https://github.com",
      pathname: "/login",
      shownAt: 1000,
    },
  );
  assert.deepEqual(
    parseBrowserPasskeyEvent({ tabId: "t1", action: "create" }, tab, 2000),
    {
      tabId: "t1",
      action: "create",
      origin: "https://github.com",
      pathname: "/login",
      shownAt: 2000,
    },
  );
  assert.equal(parseBrowserPasskeyEvent({ tabId: "t2", action: "get" }, tab, 1000), null);
  assert.equal(parseBrowserPasskeyEvent({ tabId: "t1", action: "evil" }, tab, 1000), null);
  assert.equal(parseBrowserPasskeyEvent({ tabId: "t1", action: "get" }, { tabId: "t1", url: "about:blank" }, 1000), null);
  assert.equal(canOpenPasskeyUrlExternally("https://github.com/login"), true);
  assert.equal(canOpenPasskeyUrlExternally("http://127.0.0.1:8080/auth"), true);
  assert.equal(canOpenPasskeyUrlExternally("about:blank"), false);
  assert.equal(canOpenPasskeyUrlExternally("file:///etc/passwd"), false);
});

test("passkey notice survives immediate same-origin error redirects and clears on later navigation or tab switch", () => {
  const initial = parseBrowserPasskeyEvent(
    { tabId: "t1", action: "get" },
    { tabId: "t1", url: "https://github.com/login" },
    1000,
  );
  assert.ok(initial);

  // Query or hash updates on the same path keep the exact same notice instance.
  const queryUpdate = reconcilePasskeyNotice(
    initial,
    { tabId: "t1", url: "https://github.com/login?error=passkey#retry" },
    5000,
  );
  assert.equal(queryUpdate, initial);

  // Immediate same-origin fallback redirect within grace window adopts the new pathname.
  const redirected = reconcilePasskeyNotice(
    initial,
    { tabId: "t1", url: "https://github.com/sessions/webauthn" },
    1000 + PASSKEY_REDIRECT_GRACE_MS - 100,
  );
  assert.deepEqual(redirected, { ...initial, pathname: "/sessions/webauthn" });

  // Later metadata ticks on that redirected path keep the notice visible.
  assert.equal(
    reconcilePasskeyNotice(
      redirected,
      { tabId: "t1", url: "https://github.com/sessions/webauthn?retry=1" },
      10_000,
    ),
    redirected,
  );

  // Navigating away after the grace window (e.g. post-login dashboard) clears it.
  assert.equal(
    reconcilePasskeyNotice(
      redirected,
      { tabId: "t1", url: "https://github.com/dashboard" },
      1000 + PASSKEY_REDIRECT_GRACE_MS,
    ),
    null,
  );

  // Cross-origin navigation clears immediately even inside the grace window.
  assert.equal(
    reconcilePasskeyNotice(
      initial,
      { tabId: "t1", url: "https://accounts.google.com/signin" },
      1100,
    ),
    null,
  );

  // Switching tabs clears immediately.
  assert.equal(
    reconcilePasskeyNotice(
      initial,
      { tabId: "t2", url: "https://github.com/login" },
      1100,
    ),
    null,
  );
});

test("macOS WKWebView passkey probe reports only interactive passkey failures without mutating results", async () => {
  const domErr = (name) => Object.assign(new Error(name), { name });
  let nextGet = () => Promise.reject(domErr("NotAllowedError"));
  let nextCreate = () => Promise.reject(domErr("NotSupportedError"));

  const { credentials, posted } = createWebAuthnSandbox({
    token: "tok-abc",
    getImpl(...args) {
      return nextGet(...args);
    },
    createImpl(...args) {
      return nextCreate(...args);
    },
  });

  // 1. Interactive get() failure notifies and preserves exact rejection.
  const getRejection = domErr("NotAllowedError");
  nextGet = () => Promise.reject(getRejection);
  await assert.rejects(() => credentials.get({ publicKey: { challenge: new Uint8Array(8) } }), (err) => err === getRejection);
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(posted, [{ token: "tok-abc", action: "get" }]);

  // 2. Interactive create() failure notifies with action="create".
  const createRejection = domErr("NotSupportedError");
  nextCreate = () => Promise.reject(createRejection);
  await assert.rejects(() => credentials.create({ publicKey: { challenge: new Uint8Array(8) } }), (err) => err === createRejection);
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(posted, [
    { token: "tok-abc", action: "get" },
    { token: "tok-abc", action: "create" },
  ]);

  // 3. Background conditional/silent autofill rejections are ignored.
  nextGet = () => Promise.reject(domErr("NotAllowedError"));
  await assert.rejects(() => credentials.get({ mediation: "conditional", publicKey: {} }));
  await assert.rejects(() => credentials.get({ mediation: "silent", publicKey: {} }));

  // 4. Non-passkey credential requests are ignored.
  await assert.rejects(() => credentials.get({ password: true }));

  // 5. AbortError, aborted AbortSignal, InvalidStateError, and unfocused document errors are ignored.
  nextGet = () => Promise.reject(domErr("AbortError"));
  await assert.rejects(() => credentials.get({ publicKey: {} }));
  nextGet = () => Promise.reject(domErr("NotAllowedError"));
  await assert.rejects(() => credentials.get({ publicKey: {}, signal: { aborted: true } }));
  nextGet = () => Promise.reject(Object.assign(new Error("The document is not focused."), { name: "NotAllowedError" }));
  await assert.rejects(() => credentials.get({ publicKey: {} }));
  nextCreate = () => Promise.reject(domErr("InvalidStateError"));
  await assert.rejects(() => credentials.create({ publicKey: {} }));
  nextGet = () => Promise.reject(new TypeError("invalid options"));
  await assert.rejects(() => credentials.get({ publicKey: {} }));

  // 6. Successful passkey resolution never notifies.
  const okCred = { id: "cred-1" };
  nextGet = () => Promise.resolve(okCred);
  assert.equal(await credentials.get({ publicKey: {} }), okCred);

  await new Promise((r) => setTimeout(r, 0));
  assert.equal(posted.length, 2);

  // 7. Synchronous throws still notify and rethrow verbatim.
  const syncErr = domErr("SecurityError");
  nextGet = () => { throw syncErr; };
  assert.throws(() => credentials.get({ publicKey: {} }), (err) => err === syncErr);
  assert.deepEqual(posted.at(-1), { token: "tok-abc", action: "get" });

  // 8. Insecure contexts skip wrapping.
  const insecure = createWebAuthnSandbox({
    secure: false,
    token: "tok-insecure",
    getImpl: () => Promise.reject(domErr("NotAllowedError")),
    createImpl: () => Promise.reject(domErr("NotAllowedError")),
  });
  await assert.rejects(() => insecure.credentials.get({ publicKey: {} }));
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(insecure.posted, []);
});
