import { homedir } from "node:os";
import { isAbsolute } from "node:path";
import { extendedEnv, resolveExecutable, resolveManagedExecutable } from "../runtime-adapter.ts";
import { execRuntimeFile } from "../runtime-command.ts";
import { isRecord } from "./capability-manifest.ts";
import type { McpLocalOptions } from "./capability-types.ts";

type Options = McpLocalOptions & { command?: string };

// Codex list output may contain environment values or headers. Project only the
// selected registration names, and never retain the JSON or log a CLI error.
function candidates(stdout: string, url: string): McpLocalOptions {
  const rows: unknown = JSON.parse(stdout);
  if (!Array.isArray(rows)) return { sources: [], unavailable: true };
  const names = new Set<string>();
  const duplicates = new Set<string>();
  const sources: McpLocalOptions["sources"] = [];
  let uncertain = false;
  for (const row of rows) {
    if (!isRecord(row) || typeof row.name !== "string" || !/^[a-zA-Z0-9._:-]{1,128}$/.test(row.name)) continue;
    if (names.has(row.name)) duplicates.add(row.name);
    names.add(row.name);
    if (row.enabled !== true || row.disabled_reason != null) continue;
    if (!isRecord(row.transport) || row.transport.type !== "streamable_http" || row.transport.url !== url) continue;
    if (row.auth_status === "o_auth") sources.push({ provider: "codex", name: row.name });
    else if (row.auth_status === "unknown" || row.auth_status == null) uncertain = true;
  }
  const unique = sources.filter(source => !duplicates.has(source.name));
  if (!unique.length && (uncertain || sources.length)) return { sources: [], unavailable: true };
  return { sources: unique };
}

/** Always re-read when binding a source; the user can log out or change the endpoint in Codex. */
export async function detectCodexMcp(url: string, signal?: AbortSignal, source: "default" | "managed" = "default"): Promise<Options> {
  if (signal?.aborted || !/^https:\/\/[^\s/?#@\\]+(?:\/[^\s?#\\]*)?$/i.test(url) || !URL.canParse(url)) {
    return { sources: [] };
  }
  try {
    const command = source === "managed" ? resolveManagedExecutable("codex") : resolveExecutable("codex");
    if (!command || !isAbsolute(command)) return { sources: [] };
    const stdout = await new Promise<string | undefined>((resolve) => {
      execRuntimeFile(command, ["mcp", "list", "--json"], {
        cwd: homedir(), env: extendedEnv(), signal, timeout: 8_000, maxBuffer: 1024 * 1024,
      }, (error, data) => resolve(error ? undefined : data));
    });
    if (!stdout || signal?.aborted) return { sources: [], unavailable: true };
    const options = candidates(stdout, url);
    return options.sources.length ? { ...options, command } : options;
  } catch {
    // Even a JSON parsing error could contain a fragment of the response.
    return { sources: [], unavailable: true };
  }
}
