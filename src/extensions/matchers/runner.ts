import type { JsonValue, MatchCommand, MatchRequest } from "../../../packages/sdk/index.js";

interface MatchHost {
  primaryLanguage: string;
  call(method: string, query: unknown): Promise<unknown>;
}

function jsonPayload(value: unknown): JsonValue | undefined {
  if (value === undefined) return undefined;
  try {
    const json = JSON.stringify(value);
    if (json && json.length <= 96 * 1024) return JSON.parse(json) as JsonValue;
  } catch {
    // An invalid payload does not prevent opening a view or copying text.
  }
}

function parseCommands(value: unknown): MatchCommand[] {
  if (!Array.isArray(value)) return [];
  const ids = new Set<string>();
  return value.slice(0, 20).flatMap<MatchCommand>((item: Partial<MatchCommand> | null) => {
    if (!item || typeof item.id !== "string" || !/^[a-z0-9_-]{1,64}$/i.test(item.id) || ids.has(item.id)
      || typeof item.title !== "string" || !item.title.trim() || item.title.length > 256) return [];
    const action = item.action;
    const detail = typeof item.detail === "string" ? item.detail.slice(0, 512) : undefined;
    const enterLabel = typeof item.enterLabel === "string" ? item.enterLabel.trim().slice(0, 48) || undefined : undefined;
    const swatch = typeof item.swatch === "string" && /^#[0-9a-f]{6}$/i.test(item.swatch) ? item.swatch : undefined;
    const command = { id: item.id, title: item.title, detail, enterLabel, swatch };
    ids.add(item.id);
    if (action?.kind === "requestContextAccess" && action.input === "pointerColor") {
      return [{ ...command, action: { kind: "requestContextAccess", input: action.input } }];
    }
    if (action?.kind === "copy" && typeof action.text === "string" && action.text.length <= 96 * 1024) {
      return [{ ...command, action: { kind: "copy", text: action.text, record: jsonPayload(action.record) } }];
    }
    if (action?.kind === "path" && typeof action.path === "string" && action.path.length <= 4096
      && [undefined, "open", "reveal", "editor", "terminal"].includes(action.mode)) {
      return [{ ...command, action }];
    }
    if (action?.kind === "open" && [undefined, "result", "comparison"].includes(action.layout)) {
      return [{ ...command, action: { kind: "open", layout: action.layout, state: jsonPayload(action.state) } }];
    }
    return [];
  });
}

interface Job {
  id: number;
  request: MatchRequest;
  host: MatchHost;
  signal: AbortSignal;
  resolve(commands: MatchCommand[]): void;
  cancel(): void;
  requests: Set<number>;
}

const LOAD_TIMEOUT = 4000;
const MATCH_BUDGET = 180;
const HOST_MATCH_BUDGET = 1100;
const IMAGE_MATCH_BUDGET = 800;
const IDLE_TIMEOUT = 45000;
const RETRY_DELAY = 15000;
const instances = new Map<string, MatcherRunner>();
const failures = new Map<string, { source: string; retryAfter: number }>();

function runnerUrl() {
  const origin = navigator.platform.startsWith("Win") ? "http://keyline-view.localhost" : "keyline-view://localhost";
  return `${origin}/__matcher__/runner.html`;
}

class MatcherRunner {
  private readonly frame = document.createElement("iframe");
  private readonly channel = new MessageChannel();
  private ready = false;
  private closed = false;
  private sequence = 0;
  private active?: Job;
  private queued?: Job;
  private timer?: number;

  constructor(readonly extensionId: string, readonly source: string) {
    const { frame, channel } = this;
    frame.hidden = true;
    frame.setAttribute("sandbox", "allow-scripts");
    frame.referrerPolicy = "no-referrer";
    frame.setAttribute("aria-hidden", "true");
    frame.src = runnerUrl();
    frame.addEventListener("load", () => {
      if (!this.closed) frame.contentWindow?.postMessage({ type: "init", source }, "*", [channel.port2]);
    }, { once: true });
    channel.port1.onmessage = (event) => this.receive(event.data);
    this.arm(LOAD_TIMEOUT, () => this.close(true));
    document.body.append(frame);
  }

  match(request: MatchRequest, host: MatchHost, signal: AbortSignal) {
    return new Promise<MatchCommand[]>((resolve) => {
      if (signal.aborted) { resolve([]); return; }
      this.settle(this.queued, []);
      const id = ++this.sequence;
      const cancel = () => {
        if (this.queued?.id === id) {
          this.settle(this.queued, []);
          this.queued = undefined;
        } else if (this.active?.id === id) {
          this.channel.port1.postMessage({ type: "cancel", id });
          this.complete([]);
        }
      };
      this.queued = { id, request, host, signal, resolve, cancel, requests: new Set() };
      signal.addEventListener("abort", cancel, { once: true });
      this.dispatch();
    });
  }

  close(failed = false) {
    if (this.closed) return;
    this.closed = true;
    window.clearTimeout(this.timer);
    this.channel.port1.postMessage({ type: "close" });
    this.channel.port1.close();
    this.frame.remove();
    this.settle(this.active, []);
    this.settle(this.queued, []);
    this.active = this.queued = undefined;
    if (instances.get(this.extensionId) === this) instances.delete(this.extensionId);
    if (failed) {
      const failure = { source: this.source, retryAfter: performance.now() + RETRY_DELAY };
      const id = this.extensionId;
      failures.set(id, failure);
      window.setTimeout(() => { if (failures.get(id) === failure) failures.delete(id); }, RETRY_DELAY);
    }
  }

  private settle(job: Job | undefined, commands: MatchCommand[]) {
    job?.signal.removeEventListener("abort", job.cancel);
    job?.resolve(commands);
  }

  private complete(commands: MatchCommand[]) {
    this.settle(this.active, commands);
    this.active = undefined;
    this.dispatch();
  }

  private arm(duration: number, callback: () => void) {
    window.clearTimeout(this.timer);
    this.timer = window.setTimeout(callback, duration);
  }

  private dispatch() {
    if (!this.ready || this.active) return;
    const job = this.queued;
    if (!job) {
      this.arm(IDLE_TIMEOUT, () => this.close());
      return;
    }
    this.queued = undefined;
    this.active = job;
    const { id, request, host } = job;
    const hasImage = request.kind === "context" ? request.input.selectedImage : request.input.image;
    const timeout = hasImage ? IMAGE_MATCH_BUDGET : MATCH_BUDGET;
    this.arm(timeout + 120, () => this.close(true));
    try {
      this.channel.port1.postMessage({ type: "match", id, request, primaryLanguage: host.primaryLanguage, timeout });
    } catch {
      this.complete([]);
    }
  }

  private async fulfill(job: Job, requestId: number, method: string, query: unknown) {
    if (job.requests.has(requestId) || job.requests.size >= 4 || job.signal.aborted) return;
    if (!job.requests.size) this.arm(HOST_MATCH_BUDGET + 120, () => this.close(true));
    job.requests.add(requestId);
    let response: { ok: boolean; value?: unknown };
    try {
      response = { ok: true, value: await job.host.call(method, query) };
    } catch {
      response = { ok: false };
    }
    if (this.active === job && !job.signal.aborted) {
      this.channel.port1.postMessage({ type: "answer", id: job.id, requestId, ...response });
    }
  }

  private receive(data: { type?: string; id?: number; commands?: unknown; requestId?: number; method?: string; query?: unknown }) {
    if (this.closed || !data) return;
    if (data.type === "failed") {
      this.close(true);
    } else if (data.type === "ready" && !this.ready) {
      this.ready = true;
      this.dispatch();
    } else if (this.active && data.id === this.active.id) {
      if (data.type === "result") {
        this.complete(parseCommands(data.commands));
      } else if (data.type === "request" && typeof data.method === "string" && typeof data.requestId === "number"
        && Number.isSafeInteger(data.requestId) && data.requestId > 0) {
        void this.fulfill(this.active, data.requestId, data.method, data.query);
      }
    }
  }
}

export function runExtensionMatcher(
  extensionId: string, source: string, request: MatchRequest, host: MatchHost, signal: AbortSignal,
): Promise<MatchCommand[]> {
  if (signal.aborted) return Promise.resolve([]);
  const failure = failures.get(extensionId);
  if (failure?.source === source && performance.now() < failure.retryAfter) return Promise.resolve([]);
  let runner = instances.get(extensionId);
  if (runner && runner.source !== source) {
    runner.close();
    runner = undefined;
  }
  if (!runner) {
    runner = new MatcherRunner(extensionId, source);
    instances.set(extensionId, runner);
  }
  return runner.match(request, host, signal);
}
