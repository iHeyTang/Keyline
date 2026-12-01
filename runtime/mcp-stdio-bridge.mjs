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

let chain = Promise.resolve();
input.on("line", (line) => {
  chain = chain.then(() => forward(line));
});
input.on("close", () => {
  void chain.finally(() => process.exit(0));
});
