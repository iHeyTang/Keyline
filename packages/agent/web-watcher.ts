import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

export type WebWatcherExtractMode = "text" | "html" | "links" | "json";

export interface WebWatcher {
  id: string;
  orgId?: string;
  projectId?: string;
  title: string;
  url: string;
  selector?: string;
  extractMode: WebWatcherExtractMode;
  intervalMinutes: number;
  promptTemplate: string;
  targetAgentId?: string;
  channelId?: string;
  notifyConnectorBindingId?: string;
  notifyExternalChatId?: string;
  enabled: boolean;
  lastHash?: string;
  lastExcerpt?: string;
  lastCheckedAt?: number;
  lastChangedAt?: number;
  lastError?: string;
  triggerCount: number;
  createdAt: number;
  updatedAt: number;
}

export interface WebWatcherInput {
  id?: string;
  orgId?: string;
  projectId?: string | null;
  title: string;
  url: string;
  selector?: string;
  extractMode?: WebWatcherExtractMode;
  intervalMinutes?: number;
  promptTemplate?: string;
  targetAgentId?: string;
  channelId?: string;
  notifyConnectorBindingId?: string;
  notifyExternalChatId?: string;
  enabled?: boolean;
}

export interface WebWatcherPollResult {
  watcher: WebWatcher;
  changed: boolean;
  skippedUnchanged: boolean;
  seeded: boolean;
  hash: string;
  excerpt: string;
  diffSummary?: string;
}

function stripTagsToReadableText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<(?:br|p|div|li|tr|h[1-6]|section|article)\b[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function selectHtmlRegion(html: string, selector?: string): string {
  const sel = (selector || "").trim();
  if (!sel) return html;
  // Support simple #id, .class, or tag selectors purely locally (0-Token, no DOM parser dependency)
  if (sel.startsWith("#")) {
    const id = sel.slice(1).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`<([a-z0-9-]+)[^>]*\\bid\\s*=\\s*["']${id}["'][^>]*>([\\s\\S]*?)<\\/\\1>`, "i");
    const m = re.exec(html);
    if (m) return m[0];
  } else if (sel.startsWith(".")) {
    const cls = sel.slice(1).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`<([a-z0-9-]+)[^>]*\\bclass\\s*=\\s*["'][^"']*\\b${cls}\\b[^"']*["'][^>]*>([\\s\\S]*?)<\\/\\1>`, "gi");
    const matches: string[] = [];
    let m: RegExpExecArray | null;
    while ((m = re.exec(html)) !== null && matches.length < 40) {
      matches.push(m[0]);
    }
    if (matches.length > 0) return matches.join("\n");
  } else if (/^[a-z][a-z0-9-]*$/i.test(sel)) {
    const tag = sel.toLowerCase();
    const re = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, "gi");
    const matches: string[] = [];
    let m: RegExpExecArray | null;
    while ((m = re.exec(html)) !== null && matches.length < 40) {
      matches.push(m[0]);
    }
    if (matches.length > 0) return matches.join("\n");
  }
  return html;
}

/**
 * Pure 0-Token content extractor and SHA-1 fingerprint generator for WebWatcher.
 */
export function extractWebWatcherContent(
  rawBody: string,
  options: { selector?: string; extractMode?: WebWatcherExtractMode } = {},
): { extracted: string; hash: string } {
  const mode = options.extractMode ?? "text";
  let extracted = "";
  if (mode === "json") {
    try {
      const parsed = JSON.parse(rawBody);
      if (options.selector?.trim()) {
        let cursor: unknown = parsed;
        for (const seg of options.selector.trim().replace(/^\$\.?/, "").split(".").filter(Boolean)) {
          if (cursor && typeof cursor === "object" && !Array.isArray(cursor)) {
            cursor = (cursor as Record<string, unknown>)[seg];
          } else {
            cursor = undefined;
            break;
          }
        }
        extracted = JSON.stringify(cursor ?? null, null, 2);
      } else {
        extracted = JSON.stringify(parsed, null, 2);
      }
    } catch {
      extracted = rawBody.trim();
    }
  } else if (mode === "links") {
    const region = selectHtmlRegion(rawBody, options.selector);
    const links: string[] = [];
    const re = /<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
    let m: RegExpExecArray | null;
    while ((m = re.exec(region)) !== null && links.length < 80) {
      const href = m[1]!.trim();
      const label = stripTagsToReadableText(m[2]!).replace(/\s+/g, " ").slice(0, 120);
      links.push(label ? `${label} -> ${href}` : href);
    }
    extracted = links.join("\n");
  } else if (mode === "html") {
    extracted = selectHtmlRegion(rawBody, options.selector).trim();
  } else {
    extracted = stripTagsToReadableText(selectHtmlRegion(rawBody, options.selector));
  }

  const normalized = extracted.replace(/\r\n/g, "\n").trim();
  const hash = createHash("sha1").update(normalized).digest("hex");
  return { extracted: normalized.slice(0, 12_000), hash };
}

export function computeWebDiffSummary(previousExcerpt: string | undefined, nextExcerpt: string): string {
  if (!previousExcerpt) return "首次捕获基线内容。";
  const prevLines = new Set(previousExcerpt.split("\n").map((l) => l.trim()).filter(Boolean));
  const nextLines = nextExcerpt.split("\n").map((l) => l.trim()).filter(Boolean);
  const added = nextLines.filter((l) => !prevLines.has(l)).slice(0, 8);
  const nextSet = new Set(nextLines);
  const removed = [...prevLines].filter((l) => !nextSet.has(l)).slice(0, 5);
  const parts: string[] = [];
  if (added.length > 0) parts.push(`新增内容：\n+ ${added.join("\n+ ")}`);
  if (removed.length > 0) parts.push(`移除内容：\n- ${removed.join("\n- ")}`);
  return parts.join("\n\n") || "页面内容指纹已发生变化。";
}

interface WebWatcherRow {
  id: string;
  org_id: string | null;
  project_id: string | null;
  title: string;
  url: string;
  selector: string | null;
  extract_mode: string;
  interval_minutes: number;
  prompt_template: string;
  target_agent_id: string | null;
  channel_id: string | null;
  notify_connector_binding_id: string | null;
  notify_external_chat_id: string | null;
  enabled: number;
  last_hash: string | null;
  last_excerpt: string | null;
  last_checked_at: number | null;
  last_changed_at: number | null;
  last_error: string | null;
  trigger_count: number;
  created_at: number;
  updated_at: number;
}

function fromRow(row: WebWatcherRow): WebWatcher {
  const extractMode: WebWatcherExtractMode =
    row.extract_mode === "html" || row.extract_mode === "links" || row.extract_mode === "json"
      ? row.extract_mode
      : "text";
  return {
    id: row.id,
    ...(row.org_id ? { orgId: row.org_id } : {}),
    ...(row.project_id ? { projectId: row.project_id } : {}),
    title: row.title,
    url: row.url,
    ...(row.selector ? { selector: row.selector } : {}),
    extractMode,
    intervalMinutes: row.interval_minutes,
    promptTemplate: row.prompt_template,
    ...(row.target_agent_id ? { targetAgentId: row.target_agent_id } : {}),
    ...(row.channel_id ? { channelId: row.channel_id } : {}),
    ...(row.notify_connector_binding_id ? { notifyConnectorBindingId: row.notify_connector_binding_id } : {}),
    ...(row.notify_external_chat_id ? { notifyExternalChatId: row.notify_external_chat_id } : {}),
    enabled: Boolean(row.enabled),
    ...(row.last_hash ? { lastHash: row.last_hash } : {}),
    ...(row.last_excerpt ? { lastExcerpt: row.last_excerpt } : {}),
    ...(row.last_checked_at ? { lastCheckedAt: row.last_checked_at } : {}),
    ...(row.last_changed_at ? { lastChangedAt: row.last_changed_at } : {}),
    ...(row.last_error ? { lastError: row.last_error } : {}),
    triggerCount: row.trigger_count,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class WebWatcherStore {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  initialize(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS web_watchers (
        id TEXT PRIMARY KEY,
        org_id TEXT,
        project_id TEXT,
        title TEXT NOT NULL,
        url TEXT NOT NULL,
        selector TEXT,
        extract_mode TEXT NOT NULL DEFAULT 'text',
        interval_minutes INTEGER NOT NULL DEFAULT 60,
        prompt_template TEXT NOT NULL DEFAULT '',
        target_agent_id TEXT,
        channel_id TEXT,
        notify_connector_binding_id TEXT,
        notify_external_chat_id TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        last_hash TEXT,
        last_excerpt TEXT,
        last_checked_at INTEGER,
        last_changed_at INTEGER,
        last_error TEXT,
        trigger_count INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;
    `);
  }

  list(orgId?: string): WebWatcher[] {
    const rows = (orgId
      ? this.db.prepare("SELECT * FROM web_watchers WHERE org_id = ? ORDER BY updated_at DESC").all(orgId)
      : this.db.prepare("SELECT * FROM web_watchers ORDER BY updated_at DESC").all()) as unknown as WebWatcherRow[];
    return rows.map(fromRow);
  }

  get(id: string): WebWatcher {
    const row = this.db.prepare("SELECT * FROM web_watchers WHERE id = ?").get(id) as unknown as WebWatcherRow | undefined;
    if (!row) throw new Error(`找不到网页监控器：${id}`);
    return fromRow(row);
  }

  upsert(input: WebWatcherInput, now = Date.now()): WebWatcher {
    const url = input.url.trim();
    if (!/^https?:\/\/\S+$/i.test(url)) {
      throw new Error("网页监控 URL 必须以 http:// 或 https:// 开头。");
    }
    const title = input.title.trim() || url;
    const intervalMinutes = Math.max(5, Math.min(10_080, Math.round(Number(input.intervalMinutes) || 60)));
    const extractMode: WebWatcherExtractMode =
      input.extractMode === "html" || input.extractMode === "links" || input.extractMode === "json"
        ? input.extractMode
        : "text";
    const promptTemplate = (input.promptTemplate ?? "").trim()
      || "监控网页「{{title}}」（{{url}}）发生内容变更，请总结核心变化并告知是否需要采取行动：\n\n{{diff}}";
    const id = input.id?.trim() || `ww:${randomUUID().slice(0, 12)}`;
    const existing = this.db.prepare("SELECT id, created_at FROM web_watchers WHERE id = ?").get(id) as { id: string; created_at: number } | undefined;

    if (existing) {
      this.db.prepare(`UPDATE web_watchers SET
        org_id = COALESCE(?, org_id),
        project_id = ?,
        title = ?,
        url = ?,
        selector = ?,
        extract_mode = ?,
        interval_minutes = ?,
        prompt_template = ?,
        target_agent_id = ?,
        channel_id = ?,
        notify_connector_binding_id = ?,
        notify_external_chat_id = ?,
        enabled = ?,
        updated_at = ?
        WHERE id = ?`).run(
        input.orgId ?? null,
        input.projectId === undefined ? null : (input.projectId || null),
        title,
        url,
        input.selector?.trim() || null,
        extractMode,
        intervalMinutes,
        promptTemplate,
        input.targetAgentId?.trim() || null,
        input.channelId?.trim() || null,
        input.notifyConnectorBindingId?.trim() || null,
        input.notifyExternalChatId?.trim() || null,
        input.enabled === false ? 0 : 1,
        now,
        id,
      );
    } else {
      this.db.prepare(`INSERT INTO web_watchers (
        id, org_id, project_id, title, url, selector, extract_mode, interval_minutes,
        prompt_template, target_agent_id, channel_id, notify_connector_binding_id, notify_external_chat_id,
        enabled, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        id,
        input.orgId ?? null,
        input.projectId || null,
        title,
        url,
        input.selector?.trim() || null,
        extractMode,
        intervalMinutes,
        promptTemplate,
        input.targetAgentId?.trim() || null,
        input.channelId?.trim() || null,
        input.notifyConnectorBindingId?.trim() || null,
        input.notifyExternalChatId?.trim() || null,
        input.enabled === false ? 0 : 1,
        now,
        now,
      );
    }
    return this.get(id);
  }

  setEnabled(id: string, enabled: boolean, now = Date.now()): WebWatcher {
    const res = this.db.prepare("UPDATE web_watchers SET enabled = ?, updated_at = ? WHERE id = ?")
      .run(enabled ? 1 : 0, now, id);
    if (res.changes !== 1) throw new Error(`找不到网页监控器：${id}`);
    return this.get(id);
  }

  delete(id: string): { deleted: boolean } {
    const res = this.db.prepare("DELETE FROM web_watchers WHERE id = ?").run(id);
    return { deleted: res.changes > 0 };
  }

  recordCheck(
    id: string,
    update: {
      checkedAt: number;
      hash?: string;
      excerpt?: string;
      changed?: boolean;
      error?: string | null;
    },
  ): WebWatcher {
    this.db.prepare(`UPDATE web_watchers SET
      last_checked_at = ?,
      last_hash = COALESCE(?, last_hash),
      last_excerpt = COALESCE(?, last_excerpt),
      last_changed_at = CASE WHEN ? = 1 THEN ? ELSE last_changed_at END,
      trigger_count = CASE WHEN ? = 1 THEN trigger_count + 1 ELSE trigger_count END,
      last_error = ?,
      updated_at = ?
      WHERE id = ?`).run(
      update.checkedAt,
      update.hash ?? null,
      update.excerpt ?? null,
      update.changed ? 1 : 0,
      update.checkedAt,
      update.changed ? 1 : 0,
      update.error ?? null,
      update.checkedAt,
      id,
    );
    return this.get(id);
  }
}

export class WebWatcherService {
  private readonly store: WebWatcherStore;
  private readonly onChanged: (watcher: WebWatcher, diffSummary: string, excerpt: string) => void;
  private readonly fetcher: (url: string) => Promise<string>;
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly inflight = new Set<string>();

  constructor(options: {
    store: WebWatcherStore;
    onChanged: (watcher: WebWatcher, diffSummary: string, excerpt: string) => void;
    fetcher?: (url: string) => Promise<string>;
  }) {
    this.store = options.store;
    this.onChanged = options.onChanged;
    this.fetcher = options.fetcher ?? (async (url: string) => {
      const resp = await fetch(url, {
        signal: AbortSignal.timeout(15_000),
        headers: {
          "User-Agent": "Keyline-WebWatcher/1.0",
          Accept: "text/html,application/json,text/plain,*/*",
        },
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      return resp.text();
    });
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tickDue();
    }, 60_000);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async tickDue(now = Date.now()): Promise<number> {
    const list = this.store.list().filter((w) => w.enabled);
    let polled = 0;
    for (const watcher of list) {
      const dueAt = (watcher.lastCheckedAt ?? 0) + watcher.intervalMinutes * 60_000;
      if (now >= dueAt && !this.inflight.has(watcher.id)) {
        polled += 1;
        void this.pollNow(watcher.id).catch(() => {});
      }
    }
    return polled;
  }

  async pollNow(id: string): Promise<WebWatcherPollResult> {
    const watcher = this.store.get(id);
    if (this.inflight.has(id)) {
      return {
        watcher,
        changed: false,
        skippedUnchanged: true,
        seeded: false,
        hash: watcher.lastHash ?? "",
        excerpt: watcher.lastExcerpt ?? "",
      };
    }
    this.inflight.add(id);
    const now = Date.now();
    try {
      const raw = await this.fetcher(watcher.url);
      const { extracted, hash } = extractWebWatcherContent(raw, {
        selector: watcher.selector,
        extractMode: watcher.extractMode,
      });
      const excerpt = extracted.slice(0, 4_000);

      // First baseline capture: seed without triggering a noisy alert
      if (!watcher.lastHash) {
        const updated = this.store.recordCheck(id, {
          checkedAt: now,
          hash,
          excerpt,
          changed: false,
          error: null,
        });
        return { watcher: updated, changed: false, skippedUnchanged: false, seeded: true, hash, excerpt };
      }

      if (watcher.lastHash === hash) {
        const updated = this.store.recordCheck(id, {
          checkedAt: now,
          changed: false,
          error: null,
        });
        return { watcher: updated, changed: false, skippedUnchanged: true, seeded: false, hash, excerpt };
      }

      const diffSummary = computeWebDiffSummary(watcher.lastExcerpt, excerpt);
      const updated = this.store.recordCheck(id, {
        checkedAt: now,
        hash,
        excerpt,
        changed: true,
        error: null,
      });
      this.onChanged(updated, diffSummary, excerpt);
      return { watcher: updated, changed: true, skippedUnchanged: false, seeded: false, hash, excerpt, diffSummary };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.store.recordCheck(id, { checkedAt: now, changed: false, error: msg });
      throw err;
    } finally {
      this.inflight.delete(id);
    }
  }
}
