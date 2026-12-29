import http from "node:http";
import https from "node:https";
import { createInterface } from "node:readline";

const url = process.env.KEYLINE_MCP_URL;
const token = process.env.KEYLINE_MCP_TOKEN;
if (!url || !token) {
  process.stderr.write("KEYLINE_MCP_URL and KEYLINE_MCP_TOKEN are required.\n");
  process.exit(1);
}

const parsedUrl = new URL(url);
const requestTimeoutMs = (() => {
  const raw = Number(process.env.KEYLINE_MCP_TIMEOUT_MS);
  return Number.isFinite(raw) && raw >= 60_000 ? Math.floor(raw) : 960_000;
})();

const inFlightRequests = new Map();
const cancelledIds = new Set();

function cancelInFlightRequest(targetId) {
  if (targetId === undefined || targetId === null) return;
  const key = String(targetId);
  const existing = inFlightRequests.get(key);
  if (existing) {
    inFlightRequests.delete(key);
    cancelledIds.delete(key);
    existing.destroy(new Error("MCP request cancelled by client"));
    return;
  }
  // Request may still be queued behind initChain; remember the ID until postJsonRpc consumes it.
  if (cancelledIds.size > 256) cancelledIds.clear();
  cancelledIds.add(key);
}

function postJsonRpc(body, requestId) {
  return new Promise((resolve, reject) => {
    const client = parsedUrl.protocol === "https:" ? https : http;
    const payload = Buffer.from(body, "utf8");
    const key = requestId !== undefined && requestId !== null ? String(requestId) : null;
    if (key && cancelledIds.has(key)) {
      cancelledIds.delete(key);
      reject(new Error("MCP request cancelled by client"));
      return;
    }
    const req = client.request(
      {
        protocol: parsedUrl.protocol,
        hostname: parsedUrl.hostname,
        port: parsedUrl.port ? Number(parsedUrl.port) : undefined,
        path: `${parsedUrl.pathname}${parsedUrl.search}`,
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": String(payload.byteLength),
          authorization: `Bearer ${token}`,
        },
        timeout: requestTimeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          if (key && inFlightRequests.get(key) === req) inFlightRequests.delete(key);
          resolve({
            status: res.statusCode ?? 0,
            text: Buffer.concat(chunks).toString("utf8"),
          });
        });
        res.on("error", (err) => {
          if (key && inFlightRequests.get(key) === req) inFlightRequests.delete(key);
          reject(err);
        });
      },
    );
    if (key) inFlightRequests.set(key, req);
    req.on("timeout", () => {
      if (key && inFlightRequests.get(key) === req) inFlightRequests.delete(key);
      req.destroy(new Error(`Keyline MCP bridge request timed out after ${requestTimeoutMs}ms`));
    });
    req.on("error", (err) => {
      if (key && inFlightRequests.get(key) === req) inFlightRequests.delete(key);
      reject(err);
    });
    req.write(payload);
    req.end();
  });
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });

async function forward(line) {
  if (!line.trim()) return;
  let parsed;
  try {
    parsed = JSON.parse(line);
  } catch {
    return;
  }
  try {
    const response = await postJsonRpc(line, parsed?.id);
    if (response.status === 202 || response.status === 204) return;
    if (response.text.trim()) process.stdout.write(response.text.trim() + "\n");
  } catch (error) {
    if (parsed && parsed.id !== undefined) {
      const msg = error instanceof Error ? error.message : String(error);
      if (msg === "MCP request cancelled by client") return;
      const payload = {
        jsonrpc: "2.0",
        id: parsed.id,
        error: { code: -32000, message: msg },
      };
      process.stdout.write(JSON.stringify(payload) + "\n");
    }
  }
}

let initDone = false;
let initChain = Promise.resolve();
const inflight = new Set();

function track(promise) {
  inflight.add(promise);
  promise.finally(() => inflight.delete(promise));
}

input.on("line", (line) => {
  if (!line.trim()) return;
  let method = "";
  let parsed;
  try {
    parsed = JSON.parse(line);
    if (typeof parsed?.method === "string") method = parsed.method;
  } catch {
    return;
  }
  if (method === "notifications/cancelled") {
    cancelInFlightRequest(parsed?.params?.requestId);
    track(forward(line));
    return;
  }
  if (!initDone || method === "initialize" || method === "notifications/initialized") {
    initChain = initChain.then(async () => {
      await forward(line);
      if (method === "initialize" || method === "notifications/initialized") {
        initDone = true;
      }
    });
    track(initChain);
    return;
  }
  const run = initChain.then(() => forward(line));
  track(run);
});
function destroyAllInFlight(reason) {
  for (const [key, req] of inFlightRequests) {
    inFlightRequests.delete(key);
    req.destroy(new Error(reason));
  }
  cancelledIds.clear();
}

process.on("SIGTERM", () => {
  destroyAllInFlight("MCP bridge terminated");
  process.exit(0);
});
process.on("SIGINT", () => {
  destroyAllInFlight("MCP bridge interrupted");
  process.exit(0);
});

input.on("close", () => {
  void Promise.allSettled([initChain, ...inflight]).finally(() => process.exit(0));
});
