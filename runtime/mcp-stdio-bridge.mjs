import { createInterface } from "node:readline";

const url = process.env.KEYLINE_MCP_URL;
const token = process.env.KEYLINE_MCP_TOKEN;
if (!url || !token) {
  process.stderr.write("KEYLINE_MCP_URL and KEYLINE_MCP_TOKEN are required.\n");
  process.exit(1);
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
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: line,
    });
    if (response.status === 202 || response.status === 204) return;
    const text = await response.text();
    if (text.trim()) process.stdout.write(text.trim() + "\n");
  } catch (error) {
    if (parsed && parsed.id !== undefined) {
      const payload = {
        jsonrpc: "2.0",
        id: parsed.id,
        error: { code: -32000, message: error instanceof Error ? error.message : String(error) },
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
  try {
    const parsed = JSON.parse(line);
    if (typeof parsed?.method === "string") method = parsed.method;
  } catch {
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
input.on("close", () => {
  void Promise.allSettled([initChain, ...inflight]).finally(() => process.exit(0));
});
