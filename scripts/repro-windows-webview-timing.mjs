import { createWriteStream } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

const outputPath = process.argv[2];
const port = Number(process.argv[3] ?? 9222);
if (!outputPath || !Number.isInteger(port) || port < 1024 || port > 65535) {
  throw new Error("Usage: node keyline-v044-webview-timing.mjs <new-output-file> [loopback-port]");
}
const output = createWriteStream(outputPath, { flags: "wx" });
record("started", { port });
const source = 'http://127.0.0.1:' + port;
const program = (() => {
  const label = document.documentElement?.dataset.window;
  if (label !== "agent-workspace") return { label: label ?? null };
  const markId = "__keylineReproMonitor";
  if (!window[markId]) {
    const trace = { longTasks: [], gaps: [], lastFrame: null, frames: 0 };
    window[markId] = trace;
    try {
      const observer = new PerformanceObserver(list => {
        for (const entry of list.getEntries()) trace.longTasks.push([entry.startTime, entry.duration, entry.name]);
      });
      observer.observe({ type: "longtask", buffered: true });
    } catch { /* A WebView without longtask support may still report frame gaps. */ }
    const frame = time => {
      if (trace.lastFrame !== null && time - trace.lastFrame >= 42) trace.gaps.push([trace.lastFrame, time]);
      trace.lastFrame = time;
      trace.frames++;
      requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  }
  const trace = window[markId];
  const loaders = Array.from(document.querySelectorAll(".kl-workspace-loading")).filter(node => {
    const bounds = node.getBoundingClientRect();
    return bounds.height > 0 && bounds.width > 0;
  });
  const state = loaders.map(node => {
    const track = node.querySelector(".kl-workspace-loading-track");
    const bounds = track?.getBoundingClientRect();
    const fill = track ? getComputedStyle(track, "::before") : null;
    const animation = node.getAnimations({ subtree: true }).find(anim => anim.animationName === "kl-workspace-sweep");
    return {
      location: node.parentElement?.id === "root" ? "lazy-module" : "workspace-data",
      track: bounds ? [bounds.x, bounds.y, bounds.width, bounds.height] : null,
      transform: fill?.transform ?? null,
      trackDisplay: track ? getComputedStyle(track).display : null,
      animationName: fill?.animationName ?? null,
      animation: animation ? { start: animation.startTime, current: animation.currentTime, state: animation.playState,
        pending: animation.pending, rate: animation.playbackRate } : null,
    };
  });
  const now = performance.now();
  return {
    label, epochMs: performance.timeOrigin + now, pageOpenedEpochMs: performance.timeOrigin,
    now, timelineMs: document.timeline.currentTime, visibility: document.visibilityState,
    focus: document.hasFocus(), scale: devicePixelRatio, width: innerWidth, height: innerHeight,
    reducedMotion: matchMedia("(prefers-reduced-motion: reduce)").matches,
    loaders: state, frameCount: trace.frames, lastFrame: trace.lastFrame,
    longTasks: trace.longTasks.splice(0), longFrameGaps: trace.gaps.splice(0),
  };
}).toString();

function record(kind, fields = {}) {
  output.write(JSON.stringify({ kind, hostEpochMs: Date.now(), ...fields }) + "\n");
}
async function fetchTargets() {
  const response = await fetch(source + "/json/list", { signal: AbortSignal.timeout(700) });
  if (!response.ok) return [];
  const items = await response.json();
  const pages = items.filter(item => item.type === "page");
  record("endpoint-ready", { pages: pages.length, schemes: [...new Set(pages.map(item => {
    try { return new URL(item.url).protocol; } catch { return "unknown"; }
  }))] });
  return items.filter(item => {
    if (item.type !== "page" || !item.webSocketDebuggerUrl || !item.url) return false;
    let url; try { url = new URL(item.url); } catch { return false; }
    return url.hostname === "tauri.localhost" || (url.protocol === "tauri:" && url.hostname === "localhost");
  });
}
function dial(target) {
  const address = new URL(target.webSocketDebuggerUrl);
  if (address.protocol !== "ws:" || !["127.0.0.1", "localhost"].includes(address.hostname) || Number(address.port) !== port) {
    throw new Error("Only the specified loopback DevTools endpoint is permitted.");
  }
  const ws = new WebSocket(address);
  let nextId = 0;
  const requests = new Map();
  const opened = new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("open-timeout")), 800);
    ws.addEventListener("open", () => { clearTimeout(timeout); resolve(); }, { once: true });
    ws.addEventListener("error", () => { clearTimeout(timeout); reject(new Error("open-failed")); }, { once: true });
  });
  ws.addEventListener("message", event => {
    const reply = JSON.parse(event.data);
    if (!requests.has(reply.id)) return;
    const { resolve, reject, timer } = requests.get(reply.id);
    requests.delete(reply.id);
    clearTimeout(timer);
    if (reply.error) reject(new Error("cdp-command-failed")); else resolve(reply.result);
  });
  return {
    async call(method, params, timeoutMs = 1400) {
      await opened;
      const id = ++nextId;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { requests.delete(id); reject(new Error("response-timeout")); }, timeoutMs);
        requests.set(id, { resolve, reject, timer });
        try { ws.send(JSON.stringify({ id, method, params })); }
        catch (error) { clearTimeout(timer); requests.delete(id); reject(error); }
      });
    },
    close() { ws.close(); },
  };
}
async function sample(handle, timeoutMs) {
  const result = await handle.call("Runtime.evaluate", {
    expression: "(" + program + ")()", returnByValue: true, silent: true,
  }, timeoutMs);
  return result?.result?.value;
}

const handles = new Map();
let active, sampled = 0, sampledWhileLoading = 0;
const hardEnd = Date.now() + 280_000;
let end = hardEnd, observedLoad = false;
try {
  while (Date.now() < end) {
    const pollStart = Date.now();
    if (!active) {
      let targets = [];
      try { targets = await fetchTargets(); } catch { /* Wait for creation of installed app. */ }
      const probes = await Promise.allSettled(targets.map(async target => {
        let handle = handles.get(target.id);
        if (!handle) { handle = dial(target); handles.set(target.id, handle); }
        try {
          const value = await sample(handle, 700);
          return { handle, value };
        } catch (error) {
          handle.close();
          handles.delete(target.id);
          throw error;
        }
      }));
      const candidate = probes.find(x => x.status === "fulfilled" && x.value.value?.label === "agent-workspace");
      if (candidate) {
        active = candidate.value.handle;
        record("workspace-cdp-attached", { first: candidate.value.value });
        end = Math.min(hardEnd, Date.now() + 40_000);
      }
    }
    if (active) {
      const requested = Date.now();
      try {
        const value = await sample(active, 2500);
        if (value?.label === "agent-workspace") {
          sampled += 1;
          sampledWhileLoading += value.loaders.length ? 1 : 0;
          if (value.loaders.length) observedLoad = true;
          record("render-sample", { requested, responseMs: Date.now() - requested, ...value });
        }
      } catch (error) {
        record("render-response-delayed", { requested, responseMs: Date.now() - requested, error: error.message });
      }
    }
    await delay(Math.max(5, 180 - (Date.now() - pollStart)));
  }
  record("finish", { sampled, sampledWhileLoading, observedLoad });
  if (!sampled) process.exitCode = 1;
} finally {
  for (const handle of handles.values()) handle.close();
  output.end();
}
