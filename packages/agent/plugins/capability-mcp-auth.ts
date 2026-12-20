import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { isIP } from "node:net";

export type McpAccount = {
  pluginSlug: string;
  accountId: string;
  mcpUrl: string;
  mcpDiscovery?: boolean;
  mcpTimeoutSeconds?: number;
  mcpPlan?: import("./capability-mcp-plan.ts").McpPlan;
};

type Secrets = {
  hostSecretGet?: (key: string) => Promise<string | null | undefined>;
  hostSecretSet?: (key: string, value: string) => Promise<void>;
  hostSecretDelete?: (key: string) => Promise<void>;
  /** For isolated local protocol tests only. A manifest cannot enable this. */
  allowLoopback?: boolean;
};

type Token = {
  identity: string;
  client: string;
  tokenEndpoint: string;
  revocationEndpoint?: string;
  access: string;
  expires?: number;
  refresh?: string;
  subject?: string;
  accountLabel?: string;
};

// A reference to a local client is deliberately disjoint from a bearer token.
// It has no refresh or revocation endpoints and can never be used for HTTP.
export type CodexBinding = {
  provider: "codex";
  server: string;
  identity: string;
  subject: string;
  accountLabel?: string;
  probe: string;
};
type Authorization = Token | CodexBinding;
export function isCodexBinding(record?: Authorization): record is CodexBinding {
  return !!record && "provider" in record && record.provider === "codex";
}

const error = () => new Error("MCP 远程授权失败或已失效，请检查服务地址和授权后重试。");
const digest = (text: string) => createHash("sha256").update(text).digest("base64url");
const nonce = () => randomBytes(32).toString("base64url");

// Include the resource and permission set. An upgrade cannot redirect an existing
// grant or quietly opt the user into a different permission set.
export const keyOf = (a: McpAccount) => "mcp:capability:" + digest(JSON.stringify([
  a.pluginSlug, a.accountId, a.mcpUrl, a.mcpPlan?.scopes ?? [],
]));

const form = (values: Record<string, string>) => ({
  method: "POST",
  body: new URLSearchParams(values),
  headers: { "Content-Type": "application/x-www-form-urlencoded" },
});

async function json(url: string, init: RequestInit = {}): Promise<Record<string, unknown>> {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(12_000), redirect: "error" });
  if (!res.ok || !res.body) throw error();
  let size = 0;
  const chunks: Uint8Array[] = [];
  for await (const c of res.body) {
    size += c.length;
    if (size > 128 * 1024) throw error();
    chunks.push(c);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { throw error(); }
}

async function exchange(a: McpAccount, token: Token, grant: Record<string, string>) {
  const value = await json(token.tokenEndpoint, form({ client_id: token.client, resource: a.mcpUrl, ...grant }));
  if (!value || typeof value.access_token !== "string" || !value.access_token
    || String(value.token_type).toLowerCase() !== "bearer") throw error();
  return {
    ...token,
    access: value.access_token,
    refresh: typeof value.refresh_token === "string" ? value.refresh_token : token.refresh,
    expires: typeof value.expires_in === "number" ? Date.now() + value.expires_in * 1000 : undefined,
  };
}

// Native app authorization code + PKCE, public client, single-use loopback listener.
// Only same-origin metadata is supported until a separate issuer can be approved.
export class McpAuthorization {
  private readonly deps: Secrets;
  private readonly memory = new Map<string, Authorization>();
  private readonly starting = new Set<string>();
  private readonly pending = new Map<string, () => void>();
  private readonly errors = new Map<string, string>();
  private readonly renewing = new Map<string, Promise<Token>>();
  private readonly controllers = new Map<string, AbortController>();
  private readonly writes = new Map<string, Promise<void>>();

  constructor(deps: Secrets = {}) {
    this.deps = deps;
  }

  private resource(a: McpAccount) {
    const u = new URL(a.mcpUrl);
    if (u.username || u.password || u.hash || u.search) throw error();
    if (u.protocol === "http:" && this.deps.allowLoopback && u.hostname === "127.0.0.1") return u;
    if (u.protocol !== "https:" || isIP(u.hostname) || u.hostname.startsWith("[")
      || !u.hostname.includes(".") || /\.(local|internal|localhost)\.?$/i.test(u.hostname)) throw error();
    return u;
  }

  protected signal(a: McpAccount) {
    const key = keyOf(a);
    if (!this.controllers.has(key)) this.controllers.set(key, new AbortController());
    return this.controllers.get(key)!.signal;
  }

  protected async load(key: string) {
    if (!this.deps.hostSecretGet) return this.memory.get(key);
    const raw = await this.deps.hostSecretGet(key);
    try { return raw ? JSON.parse(raw) as Authorization : undefined; } catch { throw error(); }
  }

  protected async save(key: string, signal: AbortSignal, token?: Authorization, pin?: string, label?: string) {
    const write = (this.writes.get(key) ?? Promise.resolve()).catch(() => {}).then(async () => {
      signal.throwIfAborted();
      if (token) {
        // Concurrent first reads cannot overwrite an earlier subject pin, nor
        // can a late identity probe overwrite a newly refreshed credential.
        const current = await this.load(key);
        signal.throwIfAborted();
        if (pin || label) {
          if (!current || current.identity !== token.identity) throw error();
          if (pin && current.subject && current.subject !== pin) throw new Error("MCP 账号发生变化，请断开后重新授权。");
          token = { ...current, ...(pin ? {subject:pin} : {}), ...(label ? {accountLabel:label} : {}) };
        } else if (current?.identity === token.identity && !isCodexBinding(token)) {
          token = { ...token, subject:current.subject, accountLabel:current.accountLabel };
        }
      }
      if (!token) {
        this.memory.delete(key);
        await this.deps.hostSecretDelete?.(key);
      } else if (this.deps.hostSecretSet) await this.deps.hostSecretSet(key, JSON.stringify(token));
      else this.memory.set(key, token);
    });
    this.writes.set(key, write);
    try { await write; } finally { if (this.writes.get(key) === write) this.writes.delete(key); }
  }

  async status(a: McpAccount) {
    const key = keyOf(a);
    const token = await this.load(key);
    const connected = isCodexBinding(token) ? !!a.mcpDiscovery && !!token.server && !!token.identity && !!token.probe && !!token.subject
      : !!token?.access && (!token.expires || token.expires > Date.now() || !!token.refresh);
    return { connected, pending: this.pending.has(key), error: this.errors.get(key), identity: connected ? token?.identity : undefined,
      source: isCodexBinding(token) ? "codex" as const : "keyline" as const,
      sourceName: isCodexBinding(token) ? token.server : undefined,
      accountLabel: connected ? token?.accountLabel : undefined,
      subject: connected ? token?.subject : undefined };
  }

  protected async startConnection<T>(a: McpAccount, run: (signal:AbortSignal) => Promise<T>) {
    this.resource(a);
    const key = keyOf(a);
    const busy = () => new Error("已连接或正在授权，请先断开再切换账号。");
    if (this.starting.has(key) || this.pending.has(key)) throw busy();
    this.starting.add(key);
    try {
      const prior = this.signal(a);
      const state = await this.status(a);
      prior.throwIfAborted();
      if (state.connected || state.source === "codex") throw busy();
      // An expired account's session must not carry over into a fresh link.
      if (a.mcpDiscovery) this.suspend(a);
      return await run(this.signal(a));
    } finally { this.starting.delete(key); }
  }

  async authorize(a: McpAccount): Promise<{ url: string }> {
    if (a.mcpPlan && a.mcpPlan.version !== 1) throw new Error("请更新能力插件后重新授权。");
    return this.startConnection(a, signal => this.beginOAuth(a,signal));
  }

  private async beginOAuth(a: McpAccount, signal: AbortSignal) {
    const resource = this.resource(a);
    const key = keyOf(a);
    const endpoint = (value: unknown) => {
      if (typeof value !== "string") throw error();
      const u = new URL(value);
      if (u.origin !== resource.origin || u.username || u.password || u.hash) throw error();
      return u.href;
    };
    const meta = await json(resource.origin + "/.well-known/oauth-protected-resource" + resource.pathname);
    if (meta.resource !== a.mcpUrl || !Array.isArray(meta.authorization_servers)) throw error();
    const issuer = endpoint(meta.authorization_servers[0]);
    const suffix = new URL(issuer).pathname.replace(/\/$/, "");
    const auth = await json(resource.origin + "/.well-known/oauth-authorization-server" + suffix);
    if (endpoint(auth.issuer) !== issuer || !Array.isArray(auth.code_challenge_methods_supported)
      || !auth.code_challenge_methods_supported.includes("S256")) throw error();
    const authorize = new URL(endpoint(auth.authorization_endpoint));
    const register = endpoint(auth.registration_endpoint);
    const tokenEndpoint = endpoint(auth.token_endpoint);
    const revocationEndpoint = auth.revocation_endpoint ? endpoint(auth.revocation_endpoint) : undefined;
    const state = nonce();
    const verifier = nonce();
    let redirect = "", client = "", claimed = false;
    signal.throwIfAborted();
    if (this.pending.has(key)) throw error();
    this.errors.delete(key);
    const server = createServer(async (req, res) => {
      res.setHeader("Content-Type", "text/plain;charset=utf-8");
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Referrer-Policy", "no-referrer");
      const target = new URL(redirect);
      const params = new URLSearchParams(req.url?.split("?")[1] || "");
      if (req.method !== "GET" || req.headers.host !== target.host || req.url?.split("?")[0] !== target.pathname
        || claimed || !client || params.get("state") !== state) {
        res.writeHead(400).end("此授权链接无效。");
        return;
      }
      claimed = true;
      try {
        const code = params.get("code");
        if (!code || params.has("error") || (params.has("iss") && params.get("iss") !== issuer)) throw error();
        const token = await exchange(a, {
          identity: randomUUID(), client, tokenEndpoint, revocationEndpoint, access: "",
        }, { grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: redirect });
        if (this.pending.get(key) !== finish) throw error();
        await this.save(key, signal, token);
        res.end("授权完成，可以返回 Keyline。");
      } catch {
        if (this.pending.get(key) === finish) this.errors.set(key, error().message);
        res.writeHead(400).end("授权未完成，请回到 Keyline 重试。");
      } finally { finish(); }
    });
    const finish = () => {
      if (this.pending.get(key) === finish) this.pending.delete(key);
      clearTimeout(timer);
      server.close();
    };
    const timer = setTimeout(() => {
      this.errors.set(key, "授权超时，请重试。");
      finish();
    }, 180_000).unref();
    this.pending.set(key, finish);
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject).listen(0, "127.0.0.1", resolve);
      });
      const bound = server.address();
      if (!bound || typeof bound === "string") throw error();
      redirect = "http://127.0.0.1:" + bound.port + "/oauth/callback";
      const scopes = a.mcpPlan?.scopes?.join(" ");
      const registration = await json(register, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          client_name: "Keyline", redirect_uris: [redirect], token_endpoint_auth_method: "none",
          response_types: ["code"], grant_types: ["authorization_code", "refresh_token"], scope: scopes,
        }),
      });
      if (typeof registration.client_id !== "string" || !registration.client_id || registration.client_secret) throw error();
      client = registration.client_id;
      const query = new URLSearchParams({
        response_type: "code", client_id: client, redirect_uri: redirect, state, resource: a.mcpUrl,
        code_challenge_method: "S256", code_challenge: digest(verifier),
      });
      if (scopes) query.set("scope", scopes);
      authorize.search = query.toString();
      signal.throwIfAborted();
      return { url: authorize.href };
    } catch {
      finish();
      throw error();
    }
  }

  protected async credential(a: McpAccount, saved?: Authorization) {
    this.resource(a);
    const key = keyOf(a);
    const signal = this.signal(a);
    const token = saved ?? await this.load(key);
    signal.throwIfAborted();
    if (isCodexBinding(token) || !token?.access) throw error();
    if (!token.expires || token.expires > Date.now() + 30_000) return token;
    if (!token.refresh) throw error();
    const current = this.renewing.get(key);
    if (current) return current;
    const update = exchange(a, token, { grant_type: "refresh_token", refresh_token: token.refresh })
      .then(async (next) => { await this.save(key, signal, next); return next; });
    this.renewing.set(key, update);
    try { return await update; } finally { if (this.renewing.get(key) === update) this.renewing.delete(key); }
  }

  protected async assertSubject(a: McpAccount, token: Token, subject: string, signal: AbortSignal) {
    if (token.subject && token.subject !== subject) throw new Error("MCP 账号发生变化，请断开后重新授权。");
    if (!token.subject) await this.save(keyOf(a), signal, token, subject);
  }

  suspend(a: McpAccount) {
    const key = keyOf(a);
    this.pending.get(key)?.();
    this.controllers.get(key)?.abort();
    this.controllers.delete(key);
    this.renewing.delete(key);
    this.errors.delete(key);
  }

  async disconnect(a: McpAccount) {
    this.suspend(a);
    const key = keyOf(a);
    const token = await this.load(key);
    await this.save(key, this.signal(a));
    if (!isCodexBinding(token) && token?.revocationEndpoint) {
      for (const value of [token.refresh, token.access]) {
        if (!value) continue;
        await fetch(token.revocationEndpoint, {
          ...form({ token: value, client_id: token.client }), signal: AbortSignal.timeout(4_000), redirect: "error",
        }).then((r) => r.body?.cancel()).catch(() => {});
      }
    }
  }

  close() {
    for (const stop of this.pending.values()) stop();
    for (const ctrl of this.controllers.values()) ctrl.abort();
    this.controllers.clear();
  }
}
