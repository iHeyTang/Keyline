import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import vm from "node:vm";

import {
  buildClickScript,
  buildHistoryNavScript,
  buildOverlayBannerScript,
  buildPageMetaScript,
  buildScrollScript,
  buildSnapshotScript,
  buildTypeScript,
  KEYLINE_BANNER_ELEMENT_ID,
} from "./browser/page-scripts.ts";
import {
  CdpClient,
  ChromeCdpBrowserDriver,
  discoverLocalCdpBrowsers,
} from "./browser/cdp-driver.ts";
import { WebViewBrowserDriver } from "./browser/webview-driver.ts";
import { ControlledBrowserManager } from "./browser/browser-manager.ts";
import { assertSafeHttpUrl } from "./browser/types.ts";
import { formatRemoteApprovalPrompt, parseOwnerApprovalReply } from "./connectors/remote-approval.ts";
import { LocalMcpBridge } from "./mcp-bridge.ts";
import { TeamOrchestrator } from "./orchestrator.ts";
import { DEFAULT_CHANNEL_ID } from "./protocol.ts";
import { AgentStore } from "./store.ts";

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "keyline-browser-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * Minimal RFC 6455 WebSocket server over Node's built-in http.Server (zero dependencies)
 * so we can exercise real WebSocket CDP traffic end-to-end.
 */
async function startMockCdpServer(handler) {
  const sockets = new Set();

  function encodeTextFrame(text) {
    const payload = Buffer.from(text, "utf8");
    const len = payload.length;
    let header;
    if (len < 126) {
      header = Buffer.from([0x81, len]);
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x81;
      header[1] = 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x81;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    return Buffer.concat([header, payload]);
  }

  function decodeFrames(buf) {
    const messages = [];
    let offset = 0;
    while (offset + 2 <= buf.length) {
      const opcode = buf[offset] & 0x0f;
      const masked = (buf[offset + 1] & 0x80) !== 0;
      let len = buf[offset + 1] & 0x7f;
      let cursor = offset + 2;
      if (len === 126) {
        if (cursor + 2 > buf.length) break;
        len = buf.readUInt16BE(cursor);
        cursor += 2;
      } else if (len === 127) {
        if (cursor + 8 > buf.length) break;
        len = Number(buf.readBigUInt64BE(cursor));
        cursor += 8;
      }
      const maskLen = masked ? 4 : 0;
      if (cursor + maskLen + len > buf.length) break;
      const mask = masked ? buf.subarray(cursor, cursor + 4) : null;
      cursor += maskLen;
      const payload = Buffer.from(buf.subarray(cursor, cursor + len));
      if (mask) {
        for (let i = 0; i < payload.length; i++) {
          payload[i] ^= mask[i & 3];
        }
      }
      offset = cursor + len;
      messages.push({ opcode, payload });
    }
    return { messages, remaining: buf.subarray(offset) };
  }

  const server = createServer((req, res) => {
    res.writeHead(404);
    res.end();
  });

  server.on("upgrade", (req, socket) => {
    const key = req.headers["sec-websocket-key"];
    if (typeof key !== "string") {
      socket.destroy();
      return;
    }
    const accept = createHash("sha1")
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n"
      + "Upgrade: websocket\r\n"
      + "Connection: Upgrade\r\n"
      + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    sockets.add(socket);
    const sendJson = (obj) => {
      if (!socket.destroyed) socket.write(encodeTextFrame(JSON.stringify(obj)));
    };
    let carry = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      carry = Buffer.concat([carry, chunk]);
      const { messages, remaining } = decodeFrames(carry);
      carry = remaining;
      for (const frame of messages) {
        if (frame.opcode === 0x8) {
          socket.end();
          continue;
        }
        if (frame.opcode === 0x1) {
          let packet;
          try {
            packet = JSON.parse(frame.payload.toString("utf8"));
          } catch {
            continue;
          }
          void Promise.resolve(handler(packet, sendJson)).then((reply) => {
            if (reply !== undefined) sendJson(reply);
          });
        }
      }
    });
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => sockets.delete(socket));
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const wsUrl = `ws://127.0.0.1:${addr.port}/devtools/page/mock-1`;
  return {
    wsUrl,
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

async function mcpPost(url, token, body) {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}

test("page-scripts generate valid JS syntax, mask passwords, assign data-kl-ref, and toggle overlay banner", () => {
  const scripts = [
    buildSnapshotScript({ maxElements: 20, maxTextChars: 1000 }),
    buildClickScript({ ref: "e1" }),
    buildClickScript({ selector: "#submit-btn" }),
    buildTypeScript({ ref: "e2", text: "hello", clear: true, submit: true }),
    buildScrollScript("down", 500),
    buildScrollScript("top"),
    buildOverlayBannerScript({ mode: "agent", message: "Keyline 伙伴操作中…" }),
    buildOverlayBannerScript({ mode: "awaiting_human", message: "等待你接管" }),
    buildOverlayBannerScript(null),
    buildPageMetaScript(),
    buildHistoryNavScript("back"),
    buildHistoryNavScript("forward"),
    buildHistoryNavScript("reload"),
  ];
  for (const script of scripts) {
    assert.doesNotThrow(() => new vm.Script(script));
  }

  // Exercise snapshot + click + type + overlay banner against a minimal in-memory DOM stub
  let createdBanner = null;
  const elements = [
    {
      nodeType: 1,
      id: "login-user",
      tagName: "INPUT",
      type: "text",
      value: "",
      attrs: { placeholder: "用户名", type: "text" },
      events: [],
      focused: false,
      getAttribute(k) { return this.attrs[k] ?? null; },
      setAttribute(k, v) { this.attrs[k] = String(v); },
      removeAttribute(k) { delete this.attrs[k]; },
      hasAttribute(k) { return k in this.attrs; },
      getBoundingClientRect() { return { left: 10, top: 10, width: 200, height: 32 }; },
      scrollIntoView() {},
      focus() { this.focused = true; },
      dispatchEvent(ev) { this.events.push(ev.type); return true; },
      closest() { return null; },
    },
    {
      nodeType: 1,
      id: "login-pass",
      tagName: "INPUT",
      type: "password",
      value: "super-secret-123",
      attrs: { "aria-label": "密码", type: "password" },
      events: [],
      getAttribute(k) { return this.attrs[k] ?? null; },
      setAttribute(k, v) { this.attrs[k] = String(v); },
      removeAttribute(k) { delete this.attrs[k]; },
      hasAttribute(k) { return k in this.attrs; },
      getBoundingClientRect() { return { left: 10, top: 50, width: 200, height: 32 }; },
      closest() { return null; },
    },
    {
      nodeType: 1,
      id: "login-btn",
      tagName: "BUTTON",
      innerText: "立即登录",
      attrs: { type: "button" },
      clicked: false,
      events: [],
      getAttribute(k) { return this.attrs[k] ?? null; },
      setAttribute(k, v) { this.attrs[k] = String(v); },
      removeAttribute(k) { delete this.attrs[k]; },
      hasAttribute(k) { return k in this.attrs; },
      getBoundingClientRect() { return { left: 10, top: 90, width: 120, height: 36 }; },
      scrollIntoView() {},
      focus() {},
      click() { this.clicked = true; },
      dispatchEvent(ev) { this.events.push(ev.type); return true; },
      closest() { return null; },
    },
  ];

  const sandbox = {
    location: { href: "https://portal.example.com/login" },
    window: null,
    Event: class Event { constructor(type) { this.type = type; } },
    MouseEvent: class MouseEvent { constructor(type) { this.type = type; } },
    KeyboardEvent: class KeyboardEvent { constructor(type) { this.type = type; } },
    document: {
      title: "门户登录",
      body: { innerText: "欢迎使用门户系统\n请登录", scrollHeight: 1600 },
      documentElement: {
        scrollHeight: 1600,
        appendChild(node) {
          node.parentNode = this;
          createdBanner = node;
        },
        removeChild(node) {
          if (createdBanner === node) createdBanner = null;
        },
      },
      createElement(tag) {
        return {
          tagName: tag.toUpperCase(),
          id: "",
          style: { cssText: "" },
          textContent: "",
          children: [],
          attrs: {},
          setAttribute(k, v) { this.attrs[k] = v; },
          appendChild(child) { this.children.push(child); },
        };
      },
      getElementById(id) {
        if (id === KEYLINE_BANNER_ELEMENT_ID) return createdBanner;
        return elements.find((e) => e.id === id) ?? null;
      },
      querySelectorAll(sel) {
        if (sel === "[data-kl-ref]") return elements.filter((e) => "data-kl-ref" in e.attrs);
        return elements;
      },
      querySelector(sel) {
        const m = /^\[data-kl-ref="([^"]+)"\]$/.exec(sel);
        if (m) return elements.find((e) => e.attrs["data-kl-ref"] === m[1]) ?? null;
        return null;
      },
    },
  };
  sandbox.window = {
    location: sandbox.location,
    scrollY: 0,
    getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }),
    scrollTo({ top }) { this.scrollY = top; },
    scrollBy({ top }) { this.scrollY += top; },
  };
  vm.createContext(sandbox);

  const snap = JSON.parse(vm.runInContext(buildSnapshotScript({ maxElements: 10 }), sandbox));
  assert.equal(snap.url, "https://portal.example.com/login");
  assert.equal(snap.title, "门户登录");
  assert.equal(snap.elements.length, 3);
  assert.equal(snap.elements[0].ref, "e1");
  assert.equal(snap.elements[0].label, "用户名");
  assert.equal(snap.elements[1].ref, "e2");
  assert.equal(snap.elements[1].value, "••••"); // Password MUST be masked!
  assert.equal(snap.elements[2].ref, "e3");
  assert.equal(snap.elements[2].label, "立即登录");

  const typeRes = JSON.parse(vm.runInContext(buildTypeScript({ ref: "e1", text: "alice", clear: true }), sandbox));
  assert.equal(typeRes.ok, true);
  assert.equal(elements[0].value, "alice");
  assert.ok(elements[0].events.includes("input"));
  assert.ok(elements[0].events.includes("change"));

  const clickRes = JSON.parse(vm.runInContext(buildClickScript({ ref: "e3" }), sandbox));
  assert.equal(clickRes.ok, true);
  assert.equal(elements[2].clicked, true);
  assert.equal(clickRes.clickedLabel, "立即登录");

  const scrollRes = JSON.parse(vm.runInContext(buildScrollScript("down", 400), sandbox));
  assert.equal(scrollRes.scrollY, 400);

  const addBanner = JSON.parse(vm.runInContext(buildOverlayBannerScript({ mode: "awaiting_human", message: "等待你接管" }), sandbox));
  assert.equal(addBanner.ok, true);
  assert.ok(createdBanner);
  assert.equal(createdBanner.id, KEYLINE_BANNER_ELEMENT_ID);

  const rmBanner = JSON.parse(vm.runInContext(buildOverlayBannerScript(null), sandbox));
  assert.equal(rmBanner.removed, true);
  assert.equal(createdBanner, null);

  // Safe HTTP URL checks
  assert.equal(assertSafeHttpUrl("https://example.com/a"), "https://example.com/a");
  assert.equal(assertSafeHttpUrl("example.com/path"), "https://example.com/path");
  assert.throws(() => assertSafeHttpUrl("file:///etc/passwd"));
  assert.throws(() => assertSafeHttpUrl("javascript:alert(1)"));
});

test("CdpClient and ChromeCdpBrowserDriver operate end-to-end against a real local WebSocket mock CDP server", async (t) => {
  const dir = tempDir(t);
  let currentUrl = "about:blank";
  let currentTitle = "Blank";
  const history = [{ id: 1, url: "about:blank" }];
  let historyIndex = 0;
  const cdpCalls = [];

  const mockServer = await startMockCdpServer((packet, sendJson) => {
    cdpCalls.push(packet.method);
    if (packet.method === "Page.enable" || packet.method === "Runtime.enable" || packet.method === "Page.bringToFront") {
      return { id: packet.id, result: {} };
    }
    if (packet.method === "Page.navigate") {
      currentUrl = String(packet.params?.url ?? "");
      currentTitle = currentUrl.includes("dashboard") ? "控制台" : "示例站点";
      history.push({ id: history.length + 1, url: currentUrl });
      historyIndex = history.length - 1;
      setTimeout(() => sendJson({ method: "Page.loadEventFired", params: { timestamp: Date.now() } }), 15);
      return { id: packet.id, result: { frameId: "frame-1" } };
    }
    if (packet.method === "Page.getNavigationHistory") {
      return { id: packet.id, result: { currentIndex: historyIndex, entries: history } };
    }
    if (packet.method === "Page.navigateToHistoryEntry") {
      const idx = history.findIndex((e) => e.id === packet.params?.entryId);
      if (idx >= 0) {
        historyIndex = idx;
        currentUrl = history[idx].url;
        currentTitle = currentUrl === "about:blank" ? "Blank" : "历史页面";
      }
      setTimeout(() => sendJson({ method: "Page.loadEventFired", params: { timestamp: Date.now() } }), 10);
      return { id: packet.id, result: {} };
    }
    if (packet.method === "Page.reload") {
      setTimeout(() => sendJson({ method: "Page.loadEventFired", params: { timestamp: Date.now() } }), 10);
      return { id: packet.id, result: {} };
    }
    if (packet.method === "Page.captureScreenshot") {
      const pngStub = Buffer.from("89504e470d0a1a0a", "hex").toString("base64");
      return { id: packet.id, result: { data: pngStub } };
    }
    if (packet.method === "Runtime.evaluate") {
      const expr = String(packet.params?.expression ?? "");
      if (expr.includes("data-kl-ref") && expr.includes("elements")) {
        return {
          id: packet.id,
          result: {
            result: {
              value: JSON.stringify({
                url: currentUrl,
                title: currentTitle,
                textExcerpt: "Mock page body",
                elements: [
                  { ref: "e1", tag: "input", label: "搜索框", type: "text" },
                  { ref: "e2", tag: "button", label: "查询" },
                ],
              }),
            },
          },
        };
      }
      if (expr.includes("clickedLabel")) {
        return {
          id: packet.id,
          result: {
            result: {
              value: JSON.stringify({ ok: true, url: currentUrl, title: currentTitle, clickedLabel: "查询" }),
            },
          },
        };
      }
      if (expr.includes("shouldSubmit")) {
        return {
          id: packet.id,
          result: { result: { value: JSON.stringify({ ok: true, url: currentUrl, title: currentTitle }) } },
        };
      }
      if (expr.includes("scrollHeight")) {
        return {
          id: packet.id,
          result: { result: { value: JSON.stringify({ scrollY: 640, scrollHeight: 2400 }) } },
        };
      }
      if (expr.includes(KEYLINE_BANNER_ELEMENT_ID)) {
        return {
          id: packet.id,
          result: { result: { value: JSON.stringify({ ok: true }) } },
        };
      }
      return {
        id: packet.id,
        result: { result: { value: JSON.stringify({ url: currentUrl, title: currentTitle }) } },
      };
    }
    return { id: packet.id, error: { code: -32601, message: `Unknown method ${packet.method}` } };
  });
  t.after(() => mockServer.close());

  // 1. Direct CdpClient check
  const direct = new CdpClient();
  await direct.connect(mockServer.wsUrl);
  assert.equal(direct.isConnected(), true);
  await assert.rejects(() => direct.send("NoSuch.Method"), /Unknown method/);
  await direct.close();
  assert.equal(direct.isConnected(), false);

  // 2. Full ChromeCdpBrowserDriver workflow
  const driver = new ChromeCdpBrowserDriver({
    dataDir: dir,
    wsEndpointOverride: mockServer.wsUrl,
  });
  t.after(() => driver.close());

  const opened = await driver.open("https://app.example.com/dashboard");
  assert.equal(driver.isAlive(), true);
  assert.equal(opened.url, "https://app.example.com/dashboard");
  assert.equal(opened.title, "控制台");

  const snap = await driver.snapshot({ maxElements: 40 });
  assert.equal(snap.elements.length, 2);
  assert.equal(snap.elements[1].ref, "e2");

  const typed = await driver.type({ ref: "e1", text: "季度报表" });
  assert.equal(typed.ok, true);

  const clicked = await driver.click({ ref: "e2" });
  assert.equal(clicked.ok, true);
  assert.equal(clicked.clickedLabel, "查询");

  const scrolled = await driver.scroll("down", 640);
  assert.equal(scrolled.scrollY, 640);

  const shot = await driver.screenshot();
  assert.equal(shot.mimeType, "image/png");
  assert.ok(shot.base64.length > 0);

  await driver.setOverlayBanner({ mode: "agent", message: "Keyline 伙伴操作中…" });
  await driver.bringToFront({ mode: "awaiting_human", message: "等待接管" });

  await driver.navigate("url", "https://app.example.com/settings");
  const backLoc = await driver.navigate("back");
  assert.equal(backLoc.url, "https://app.example.com/dashboard");
  const fwdLoc = await driver.navigate("forward");
  assert.equal(fwdLoc.url, "https://app.example.com/settings");
  await driver.navigate("reload");

  assert.ok(cdpCalls.includes("Page.bringToFront"));
  assert.ok(cdpCalls.includes("Page.captureScreenshot"));

  await driver.close();
  assert.equal(driver.isAlive(), false);

  // 3. Browser discovery helper respects env override and filters missing binaries
  const discovered = discoverLocalCdpBrowsers({
    platform: "darwin",
    envExecutable: "/custom/chromium",
    exists: (p) => p === "/custom/chromium" || p === "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  });
  assert.equal(discovered.length, 2);
  assert.equal(discovered[0].id, "custom");
  assert.equal(discovered[1].id, "chrome");
});

test("WebViewBrowserDriver executes full browser lifecycle over hostCall bridge", async () => {
  const calls = [];
  let pageUrl = "";
  let pageTitle = "内置测试页";

  const driver = new WebViewBrowserDriver(async (method, args) => {
    calls.push({ method, args });
    if (method === "browser_webview_open") {
      pageUrl = args.url;
      return { url: pageUrl, title: pageTitle };
    }
    if (method === "browser_webview_navigate") {
      if (args.action === "reload") return { url: pageUrl, title: pageTitle };
      return { url: pageUrl, title: pageTitle };
    }
    if (method === "browser_webview_eval") {
      const script = String(args.script ?? "");
      if (script.includes("elements") && script.includes("textExcerpt")) {
        return {
          result: JSON.stringify({
            url: pageUrl,
            title: pageTitle,
            textExcerpt: "WebView content",
            elements: [{ ref: "e1", tag: "button", label: "确认提交" }],
          }),
        };
      }
      if (script.includes("clickedLabel")) {
        return { result: JSON.stringify({ ok: true, url: pageUrl, title: pageTitle, clickedLabel: "确认提交" }) };
      }
      if (script.includes("shouldSubmit")) {
        return { result: JSON.stringify({ ok: true, url: pageUrl, title: pageTitle }) };
      }
      if (script.includes("scrollHeight")) {
        return { result: JSON.stringify({ scrollY: 320, scrollHeight: 1200 }) };
      }
      return { result: JSON.stringify({ url: pageUrl, title: pageTitle }) };
    }
    if (method === "browser_webview_screenshot") {
      return { base64: Buffer.from("fake-png").toString("base64"), mimeType: "image/png" };
    }
    if (method === "browser_webview_focus" || method === "browser_webview_close") {
      return { ok: true };
    }
    throw new Error(`Unexpected hostCall: ${method}`);
  });

  assert.equal(driver.isAlive(), false);
  const loc = await driver.open("https://docs.example.com/");
  assert.equal(driver.isAlive(), true);
  assert.equal(loc.url, "https://docs.example.com/");

  const snap = await driver.snapshot();
  assert.equal(snap.elements[0].label, "确认提交");

  const click = await driver.click({ ref: "e1" });
  assert.equal(click.ok, true);

  const typed = await driver.type({ ref: "e1", text: "Keyline" });
  assert.equal(typed.ok, true);

  const shot = await driver.screenshot();
  assert.equal(shot.mimeType, "image/png");
  assert.ok(shot.base64.length > 0);

  await driver.bringToFront({ mode: "human", message: "你正在手动接管" });
  await driver.close();
  assert.equal(driver.isAlive(), false);
  assert.ok(calls.some((c) => c.method === "browser_webview_focus"));
  assert.ok(calls.some((c) => c.method === "browser_webview_close"));
});

test("ControlledBrowserManager dual-backend auto selection, fallback, switching, and preference persistence", async (t) => {
  const dir = tempDir(t);
  let savedPref = null;
  let cdpShouldFailLaunch = false;
  let detected = [{ id: "chrome", name: "Google Chrome", executablePath: "/fake/chrome" }];

  function makeFakeDriver(backend, failOnOpen = false) {
    let alive = false;
    let url = "";
    return {
      backend,
      closed: false,
      isAlive: () => alive,
      async open(targetUrl) {
        if (failOnOpen) throw new Error("CDP launch failed");
        alive = true;
        url = targetUrl;
        return { url, title: `${backend} title` };
      },
      async navigate(action, targetUrl) {
        if (action === "url" && targetUrl) url = targetUrl;
        return { url, title: `${backend} title` };
      },
      async snapshot() {
        return { url, title: `${backend} title`, textExcerpt: "ok", elements: [] };
      },
      async click() { return { ok: true, url, title: `${backend} title` }; },
      async type() { return { ok: true, url, title: `${backend} title` }; },
      async scroll() { return { scrollY: 0, scrollHeight: 100 }; },
      async screenshot() { return { base64: Buffer.from("png").toString("base64"), mimeType: "image/png" }; },
      async bringToFront() {},
      async setOverlayBanner() {},
      async close() { alive = false; this.closed = true; },
    };
  }

  const createdDrivers = [];
  const manager = new ControlledBrowserManager({
    dataDir: dir,
    hostCall: async () => ({ ok: true }),
    loadPreference: () => savedPref,
    savePreference: (pref) => { savedPref = pref; },
    requestTakeoverApproval: async () => ({ status: "approved", chosenOptionId: "resume" }),
    discoverBrowsers: () => detected,
    createCdpDriver: () => {
      const d = makeFakeDriver("chrome_cdp", cdpShouldFailLaunch);
      createdDrivers.push(d);
      return d;
    },
    createWebViewDriver: () => {
      const d = makeFakeDriver("builtin_webview", false);
      createdDrivers.push(d);
      return d;
    },
  });
  t.after(() => manager.close());

  // 1. auto prefers chrome_cdp when Chrome is discovered
  const r1 = await manager.open({ url: "https://one.example.com" });
  assert.equal(r1.backend, "chrome_cdp");

  // 2. explicit switch to builtin_webview closes old CDP driver and opens WebView
  const r2 = await manager.open({ url: "https://two.example.com", backend: "builtin_webview" });
  assert.equal(r2.backend, "builtin_webview");
  assert.equal(createdDrivers[0].closed, true);

  // 3. auto gracefully falls back to builtin_webview when CDP launch fails
  await manager.close();
  cdpShouldFailLaunch = true;
  const r3 = await manager.open({ url: "https://three.example.com", backend: "auto" });
  assert.equal(r3.backend, "builtin_webview");

  // 4. preference persistence works
  const cfg = manager.setPreference("builtin_webview");
  assert.equal(savedPref, "builtin_webview");
  assert.equal(cfg.preference, "builtin_webview");

  // 5. when no CDP browsers exist, recommendedBackend switches to builtin_webview
  detected = [];
  assert.equal(manager.getConfig().recommendedBackend, "builtin_webview");
});

test("Human takeover approval, proactive manual pause gate, and LocalMcpBridge browser tools work end-to-end", async (t) => {
  const dir = tempDir(t);
  const store = new AgentStore(dir);
  t.after(() => store.close());

  const taskDir = join(dir, "task");
  const cwd = join(dir, "cwd");
  mkdirSync(taskDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });

  const stateEvents = [];
  const hostCalls = [];
  let pageUrl = "https://portal.example.com/login";
  let pageTitle = "请扫码登录";

  const orchestrator = new TeamOrchestrator(store, {
    onStateChange: () => {},
    scheduleTick: () => {},
  });
  t.after(() => orchestrator.close());

  const manager = new ControlledBrowserManager({
    dataDir: dir,
    hostCall: async (method, args) => {
      hostCalls.push({ method, args });
      return { ok: true };
    },
    loadPreference: () => "builtin_webview",
    savePreference: () => {},
    requestTakeoverApproval: (input, signal, onCreated) =>
      orchestrator.requestApprovalDecision(input, signal, onCreated),
    resolveApproval: (approvalId, status, note, chosenOptionId) =>
      orchestrator.resolveApproval(approvalId, status, note, chosenOptionId, "desktop"),
    onStateChange: (snap) => stateEvents.push(snap),
    createWebViewDriver: () => {
      let alive = false;
      return {
        backend: "builtin_webview",
        isAlive: () => alive,
        async open(url) {
          alive = true;
          pageUrl = url;
          return { url: pageUrl, title: pageTitle };
        },
        async navigate(action, url) {
          if (action === "url" && url) pageUrl = url;
          return { url: pageUrl, title: pageTitle };
        },
        async snapshot() {
          return {
            url: pageUrl,
            title: pageTitle,
            textExcerpt: "当前页面内容",
            elements: [{ ref: "e1", tag: "button", label: "继续" }],
          };
        },
        async click() { return { ok: true, url: pageUrl, title: pageTitle, clickedLabel: "继续" }; },
        async type() { return { ok: true, url: pageUrl, title: pageTitle }; },
        async scroll() { return { scrollY: 200, scrollHeight: 800 }; },
        async screenshot() {
          return {
            base64: Buffer.from("89504e470d0a1a0a0000000d", "hex").toString("base64"),
            mimeType: "image/png",
          };
        },
        async bringToFront() {},
        async setOverlayBanner() {},
        async close() { alive = false; },
      };
    },
  });
  t.after(() => manager.close());

  const bridge = new LocalMcpBridge(store, {
    hostCall: async () => ({}),
    onTaskCreated: () => {},
    onMailSent: () => {},
    onSubmitReview: (args) => ({ ok: true, ...args }),
    requestApproval: (input) => orchestrator.requestApproval(input),
    listRunningAgentCounts: () => ({}),
    browser: manager,
  });
  t.after(() => bridge.close());

  const agent = store.workspace.listAgents(false)[0];
  const run = store.begin({
    requestId: "browser-mcp-run-1",
    text: "打开后台并提交报销单",
    channelId: DEFAULT_CHANNEL_ID,
    agentId: agent.id,
    connection: { provider: "compatible", model: "x", apiKey: "k", baseUrl: "http://127.0.0.1:1/v1" },
  }, "打开后台并提交报销单");

  const issued = await bridge.issueToken({
    runId: run.id,
    channelId: DEFAULT_CHANNEL_ID,
    agentId: agent.id,
    role: "leader",
    agent,
    taskDir,
    cwd,
  });

  // 1. Verify MCP tool list & annotations
  const listRes = await mcpPost(issued.url, issued.token, { jsonrpc: "2.0", id: 1, method: "tools/list" });
  const toolsByName = new Map(listRes.json.result.tools.map((tool) => [tool.name, tool]));
  assert.ok(toolsByName.has("browser_open"));
  assert.ok(toolsByName.has("browser_snapshot"));
  assert.ok(toolsByName.has("browser_request_takeover"));
  assert.equal(toolsByName.get("browser_snapshot").annotations.readOnlyHint, true);
  assert.equal(toolsByName.get("browser_screenshot").annotations.readOnlyHint, true);
  assert.equal(toolsByName.get("browser_click").annotations.openWorldHint, true);

  // 2. browser_open + browser_snapshot + browser_screenshot (saves artifact!)
  const openRes = await mcpPost(issued.url, issued.token, {
    jsonrpc: "2.0", id: 2, method: "tools/call",
    params: { name: "browser_open", arguments: { url: "https://portal.example.com/login" } },
  });
  const openPayload = JSON.parse(openRes.json.result.content[0].text);
  assert.equal(openPayload.backend, "builtin_webview");

  const snapRes = await mcpPost(issued.url, issued.token, {
    jsonrpc: "2.0", id: 3, method: "tools/call",
    params: { name: "browser_snapshot", arguments: {} },
  });
  const snapPayload = JSON.parse(snapRes.json.result.content[0].text);
  assert.equal(snapPayload.elements[0].ref, "e1");

  const shotRes = await mcpPost(issued.url, issued.token, {
    jsonrpc: "2.0", id: 4, method: "tools/call",
    params: { name: "browser_screenshot", arguments: { saveAsArtifact: true, name: "login-screen.png" } },
  });
  const shotPayload = JSON.parse(shotRes.json.result.content[0].text);
  assert.equal(shotPayload.artifact.name, "login-screen.png");
  assert.equal(shotPayload.artifact.mimeType, "image/png");

  // 3. browser_request_takeover creates browser_takeover approval, surfaces HUD, formats for mobile IM, and resumes after user completes login!
  const takeoverPromise = mcpPost(issued.url, issued.token, {
    jsonrpc: "2.0", id: 5, method: "tools/call",
    params: {
      name: "browser_request_takeover",
      arguments: {
        reason: "login",
        summary: "请使用企业微信扫码完成登录后交还继续。",
      },
    },
  });

  // Wait briefly until pending approval is created
  await new Promise((resolve) => setTimeout(resolve, 40));
  const pending = store.workspace.listApprovals({ status: "pending" });
  assert.equal(pending.length, 1);
  assert.equal(pending[0].actionKind, "browser_takeover");
  assert.equal(manager.getSnapshot().controlState, "awaiting_human");
  assert.equal(manager.getSnapshot().pendingApprovalId, pending[0].id);
  assert.ok(hostCalls.some((c) => c.method === "browser_open_hud"));

  // Verify Mobile IM remote approval rendering & reply parsing for browser_takeover
  const mobilePrompt = formatRemoteApprovalPrompt({
    shortCode: "#A1",
    approval: pending[0],
    agentName: agent.name,
  });
  assert.ok(mobilePrompt.includes("扫码 / 账号登录"));
  assert.ok(mobilePrompt.includes("https://portal.example.com/login"));
  assert.ok(mobilePrompt.includes("已完成"));

  const parsedReply = parseOwnerApprovalReply("已完成 已登录成功", [
    { shortCode: "#A1", approval: pending[0] },
  ]);
  assert.ok(parsedReply);
  assert.equal(parsedReply.status, "approved");
  assert.equal(parsedReply.chosenOptionId, "resume");

  // Simulate user completing login in browser & resuming via HUD/manager
  pageUrl = "https://portal.example.com/dashboard";
  pageTitle = "工作台首页";
  await manager.resumeFromHuman("登录好了");

  const takeoverRes = await takeoverPromise;
  const takeoverPayload = JSON.parse(takeoverRes.json.result.content[0].text);
  assert.equal(takeoverPayload.resumed, true);
  assert.equal(takeoverPayload.cancelled, false);
  assert.equal(takeoverPayload.currentUrl, "https://portal.example.com/dashboard");
  assert.equal(takeoverPayload.currentTitle, "工作台首页");
  assert.equal(takeoverPayload.note, "登录好了");
  assert.equal(manager.getSnapshot().controlState, "agent");

  // 4. Proactive manual takeover pauses subsequent agent action until user hands control back
  await manager.beginManualTakeover();
  assert.equal(manager.getSnapshot().controlState, "human");
  let clickFinished = false;
  const pausedClick = mcpPost(issued.url, issued.token, {
    jsonrpc: "2.0", id: 6, method: "tools/call",
    params: { name: "browser_click", arguments: { ref: "e1" } },
  }).then((res) => {
    clickFinished = true;
    return res;
  });
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(clickFinished, false, "Agent click must remain paused while human has manual control");

  await manager.resumeFromHuman();
  const resumedClick = await pausedClick;
  assert.equal(clickFinished, true);
  assert.equal(JSON.parse(resumedClick.json.result.content[0].text).ok, true);

  // 5. Close cleanly
  const closeRes = await mcpPost(issued.url, issued.token, {
    jsonrpc: "2.0", id: 7, method: "tools/call",
    params: { name: "browser_close", arguments: {} },
  });
  assert.equal(JSON.parse(closeRes.json.result.content[0].text).ok, true);
  assert.equal(manager.getSnapshot().controlState, "idle");
  assert.ok(stateEvents.length > 0);
});
