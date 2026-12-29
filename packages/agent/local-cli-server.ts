import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { KEYLINE_APP_VERSION } from "./diagnostics-updater.ts";

export interface CliBridgeManifest {
  port: number;
  host: "127.0.0.1";
  token: string;
  pid: number;
  version: string;
  startedAt: number;
}

export interface LocalCliServerOptions {
  dataDir: string;
  version?: string;
  handleRpc: (method: string, args: Record<string, unknown>) => Promise<unknown> | unknown;
  onStatusSummary?: () => Record<string, unknown>;
  onWakeSignal?: (
    token: string,
    payload: unknown,
    meta: { source: string },
  ) => { ok: boolean; watch?: unknown; error?: string };
  onSignalWebhook?: (
    slug: string,
    payload: Record<string, unknown>,
    meta: { secretToken?: string; authenticatedByBearer: boolean; source: string },
  ) => Promise<{ ok: boolean; status?: number; [key: string]: unknown }> | { ok: boolean; status?: number; [key: string]: unknown };
}

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_WAKE_BODY_BYTES = 256 * 1024;
export const CLI_BRIDGE_FILENAME = "cli-bridge.json";

function verifyBearerToken(headerValue: string | undefined, expectedToken: string): boolean {
  if (!headerValue) return false;
  const prefix = "Bearer ";
  if (!headerValue.startsWith(prefix)) return false;
  const candidate = headerValue.slice(prefix.length).trim();
  const a = Buffer.from(candidate, "utf8");
  const b = Buffer.from(expectedToken, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * Authenticated loopback-only HTTP JSON-RPC bridge enabling synchronous bidirectional
 * `keyline` CLI commands (`status`, `task`, `tool run`, `backup`, `audit`, `diagnostics`, `rpc`).
 */
export class LocalCliServer {
  private readonly options: LocalCliServerOptions;
  private readonly token: string;
  private readonly manifestPath: string;
  private server: http.Server | null = null;
  private port = 0;
  private startedAt = 0;

  constructor(options: LocalCliServerOptions) {
    this.options = options;
    this.token = randomBytes(32).toString("hex");
    this.manifestPath = path.join(options.dataDir, CLI_BRIDGE_FILENAME);
  }

  getInfo(): { running: boolean; port: number; manifestPath: string; startedAt: number } {
    return {
      running: Boolean(this.server && this.port > 0),
      port: this.port,
      manifestPath: this.manifestPath,
      startedAt: this.startedAt,
    };
  }

  start(): Promise<CliBridgeManifest> {
    if (this.server && this.port > 0) {
      return Promise.resolve({
        port: this.port,
        host: "127.0.0.1",
        token: this.token,
        pid: process.pid,
        version: this.options.version || KEYLINE_APP_VERSION,
        startedAt: this.startedAt,
      });
    }

    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => {
        void this.handleRequest(req, res);
      });
      server.on("error", reject);
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        if (!addr || typeof addr === "string") {
          server.close();
          reject(new Error("LocalCliServer failed to bind an ephemeral loopback port."));
          return;
        }
        this.server = server;
        this.server.unref();
        this.port = addr.port;
        this.startedAt = Date.now();
        const manifest: CliBridgeManifest = {
          port: this.port,
          host: "127.0.0.1",
          token: this.token,
          pid: process.pid,
          version: this.options.version || KEYLINE_APP_VERSION,
          startedAt: this.startedAt,
        };
        try {
          fs.mkdirSync(this.options.dataDir, { recursive: true });
          fs.writeFileSync(this.manifestPath, JSON.stringify(manifest, null, 2), { mode: 0o600 });
          try {
            fs.chmodSync(this.manifestPath, 0o600);
          } catch {
            // chmod is a best-effort hardening step on Windows
          }
        } catch {
          // Non-fatal if dataDir is temporarily unavailable
        }
        resolve(manifest);
      });
    });
  }

  async stop(): Promise<void> {
    const srv = this.server;
    this.server = null;
    this.port = 0;
    if (srv) {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
    try {
      if (fs.existsSync(this.manifestPath)) {
        const parsed = JSON.parse(fs.readFileSync(this.manifestPath, "utf8")) as { pid?: number };
        if (parsed.pid === process.pid) {
          fs.rmSync(this.manifestPath, { force: true });
        }
      }
    } catch {
      // Ignore cleanup errors during shutdown
    }
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const writeJson = (status: number, payload: unknown) => {
      res.writeHead(status, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
      });
      res.end(JSON.stringify(payload));
    };

    const rawUrl = req.url || "/";
    const [urlPath, queryString] = rawUrl.split("?");

    // Dedicated per-watch token-authenticated local callback route: POST/GET /wake/<token>
    if (
      this.options.onWakeSignal
      && (req.method === "POST" || req.method === "GET")
      && urlPath.startsWith("/wake/")
    ) {
      let token = "";
      try {
        token = decodeURIComponent(urlPath.slice("/wake/".length)).trim();
      } catch {
        writeJson(400, { ok: false, error: "Invalid wake signal token encoding." });
        return;
      }
      if (!token || token.includes("/")) {
        writeJson(400, { ok: false, error: "Invalid wake signal token." });
        return;
      }
      try {
        let payload: unknown = undefined;
        if (req.method === "POST") {
          const chunks: Buffer[] = [];
          let total = 0;
          for await (const chunk of req) {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            total += buf.length;
            if (total > MAX_WAKE_BODY_BYTES) {
              writeJson(413, { ok: false, error: "Wake payload exceeds 256KB limit." });
              return;
            }
            chunks.push(buf);
          }
          const rawText = Buffer.concat(chunks).toString("utf8").trim();
          if (rawText) {
            try {
              payload = JSON.parse(rawText);
            } catch {
              payload = rawText;
            }
          }
        } else if (queryString) {
          const params = Object.fromEntries(new URLSearchParams(queryString).entries());
          if (Object.keys(params).length > 0) payload = params;
        }
        const result = this.options.onWakeSignal(token, payload, {
          source: `http:${req.method} /wake`,
        });
        writeJson(result.ok ? 200 : 404, result);
      } catch (err) {
        writeJson(500, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    // Dedicated SignalFlow webhook route: POST /api/webhooks/signal/<slug> or POST /webhook/<slug>
    const webhookPrefix = urlPath.startsWith("/api/webhooks/signal/")
      ? "/api/webhooks/signal/"
      : urlPath.startsWith("/webhook/")
        ? "/webhook/"
        : null;
    if (this.options.onSignalWebhook && req.method === "POST" && webhookPrefix) {
      let slug = "";
      try {
        slug = decodeURIComponent(urlPath.slice(webhookPrefix.length)).trim();
      } catch {
        writeJson(400, { ok: false, error: "Invalid webhook slug encoding." });
        return;
      }
      if (!slug || slug.includes("/")) {
        writeJson(400, { ok: false, error: "Invalid webhook slug." });
        return;
      }
      const authenticatedByBearer = verifyBearerToken(req.headers.authorization, this.token);
      const rawSecretHeader = req.headers["x-keyline-secret"];
      const secretToken = typeof rawSecretHeader === "string" && rawSecretHeader.trim()
        ? rawSecretHeader.trim()
        : undefined;
      if (!authenticatedByBearer && !secretToken) {
        writeJson(401, { ok: false, error: "Unauthorized: provide Authorization Bearer token or X-Keyline-Secret header." });
        return;
      }
      try {
        const chunks: Buffer[] = [];
        let total = 0;
        for await (const chunk of req) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          total += buf.length;
          if (total > MAX_WAKE_BODY_BYTES) {
            writeJson(413, { ok: false, error: "Webhook payload exceeds 256KB limit." });
            return;
          }
          chunks.push(buf);
        }
        const rawText = Buffer.concat(chunks).toString("utf8").trim();
        let payload: Record<string, unknown> = {};
        if (rawText) {
          const parsed = JSON.parse(rawText) as unknown;
          payload = parsed && typeof parsed === "object" && !Array.isArray(parsed)
            ? (parsed as Record<string, unknown>)
            : { value: parsed };
        }
        const result = await this.options.onSignalWebhook(slug, payload, {
          ...(secretToken ? { secretToken } : {}),
          authenticatedByBearer,
          source: `http:POST ${webhookPrefix}`,
        });
        const status = typeof result.status === "number" ? result.status : (result.ok ? 200 : 400);
        writeJson(status, result);
      } catch (err) {
        writeJson(400, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    if (!verifyBearerToken(req.headers.authorization, this.token)) {
      writeJson(401, { ok: false, error: "Unauthorized: invalid or missing Keyline CLI bearer token." });
      return;
    }

    const url = urlPath;
    if (req.method === "GET" && url === "/health") {
      writeJson(200, {
        ok: true,
        pid: process.pid,
        version: this.options.version || KEYLINE_APP_VERSION,
        startedAt: this.startedAt,
        uptimeMs: Date.now() - this.startedAt,
        ...(this.options.onStatusSummary ? { summary: this.options.onStatusSummary() } : {}),
      });
      return;
    }

    if (req.method === "POST" && url === "/rpc") {
      try {
        const chunks: Buffer[] = [];
        let total = 0;
        for await (const chunk of req) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          total += buf.length;
          if (total > MAX_BODY_BYTES) {
            writeJson(413, { ok: false, error: "Request body exceeds 2MB limit." });
            return;
          }
          chunks.push(buf);
        }
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as {
          method?: unknown;
          args?: unknown;
        };
        const method = typeof parsed.method === "string" ? parsed.method.trim() : "";
        if (!method) {
          writeJson(400, { ok: false, error: "Missing RPC method." });
          return;
        }
        const args = parsed.args && typeof parsed.args === "object" && !Array.isArray(parsed.args)
          ? (parsed.args as Record<string, unknown>)
          : {};
        const result = await this.options.handleRpc(method, args);
        writeJson(200, { ok: true, result });
      } catch (err) {
        writeJson(500, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    writeJson(404, { ok: false, error: `Unknown CLI endpoint: ${req.method} ${url}` });
  }
}
