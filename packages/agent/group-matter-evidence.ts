import type { DatabaseSync } from "node:sqlite";
import type { MatterSessionTurn } from "./group-matter-context.ts";
import type { ChannelSession } from "./protocol.ts";
import { matterVersionEvidence } from "./group-matter-versions.ts";

// Codex stores an MCP result envelope. Never copy arbitrary tool text, identifiers,
// paths, commands or serialized arguments into the fresh session.
type Fields = Record<string, unknown>;
function record(value: unknown): value is Fields {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function parse(value: unknown): unknown {
  if (typeof value !== "string") return;
  try { return JSON.parse(value); } catch { return; }
}

function result(raw: unknown) {
  const outer = parse(raw);
  if (!record(outer) || outer.isError) return;
  if (record(outer.structuredContent)) return outer.structuredContent;
  const content = outer.content;
  if (!Array.isArray(content) || content.length !== 1 || content[0]?.type !== "text") return;
  const inner = parse(content[0].text);
  return record(inner) ? inner : undefined;
}

const SEARCH = "mcp__keyline__partner_search_channel_history";
const LIST = "mcp__keyline__artifact_list";
const READ = "mcp__keyline__artifact_read";
const MATERIALIZE = "mcp__keyline__artifact_materialize";
const VIEW = "image_view";
const MAX_TOOLS = 64;

/** Called synchronously, only after groupMatterTurns and all rotation guards.
 * Match the source message itself, even when the query included other channels.
 * A stopped turn may have completed a lookup before it stopped. Its draft is never used. */
export function groupMatterEvidence(db: DatabaseSync, session: ChannelSession, turns: readonly MatterSessionTurn[]) {
  if (!session.taskId || !turns[0]?.root || turns[0].taskId !== session.taskId) return;
  const source = db.prepare(`SELECT src.id AS runId, u.id AS messageId, u.attachments
    FROM background_tasks t JOIN runs src ON src.id = t.source_run_id JOIN messages u ON u.id = src.user_id
    WHERE t.id = ? AND t.channel_id = ? AND src.channel_id = t.channel_id AND src.agent_id = ?
      AND src.reinject = 1 AND src.rewound_at IS NULL AND src.background_task_id IS NULL
      AND src.request_id LIKE 'ext:%' AND u.external_origin_json ->> 'sourceKind' = 'group'`)
    .get(session.taskId, session.channelId, session.agentId);
  if (!source) return;
  const attachments = parse(source.attachments);
  const files = new Map<string, Fields>();
  if (Array.isArray(attachments)) {
    for (const file of attachments) {
      if (record(file) && typeof file.id === "string" && file.id) files.set(file.id, file);
    }
  }

  const runs = JSON.stringify(turns.map(t => t.runId));
  const rows = db.prepare(`SELECT x.run_id AS runId, x.name, x.status, x.error IS NOT NULL AS failed,
      CASE WHEN x.name IN ('image_view', 'mcp__keyline__artifact_materialize') THEN
        (SELECT e.seq FROM events e WHERE e.run_id = x.run_id
          AND e.kind = CASE WHEN x.name = 'image_view' THEN 'tool_started' ELSE 'tool_finished' END
          AND e.payload ->> 'id' = x.id ORDER BY e.seq LIMIT 1)
      END AS actionSeq,
      CASE WHEN length(x.input) <= 4096 THEN x.input END AS input,
      CASE WHEN length(x.output) <= 16384 THEN x.output END AS output
    FROM json_each(?) selected CROSS JOIN runs r ON r.id = selected.value
    CROSS JOIN tool_executions x ON x.run_id = r.id
    WHERE x.name IN (?, ?, ?, ?, ?)
      AND r.channel_id = ? AND r.agent_id = ? AND r.external_session_id = ?
      AND r.status IN ('completed', 'stopped') AND r.reinject = 1 AND r.rewound_at IS NULL
    ORDER BY x.rowid LIMIT ?`).all(runs, SEARCH, LIST, READ, MATERIALIZE, VIEW,
      session.channelId, session.agentId, session.externalSessionId, MAX_TOOLS + 1);
  // Do not present partial counts when the activity no longer fits.
  if (rows.length > MAX_TOOLS) return;

  let searches = 0, hits = 0, placeholder = false, searchFailed = false, incomplete = false;
  const listed = new Set<string>(), materialized = new Set<string>(), viewed = new Set<string>(), read = new Set<string>();
  const paths = new Map<string, { id: string; finished: number }>();
  let lastRun: unknown;
  for (const row of rows) {
    if (lastRun !== row.runId) {
      paths.clear();
      lastRun = row.runId;
    }
    if (row.status !== "completed" || row.failed) {
      if (row.name === MATERIALIZE) paths.clear();
      if (row.name === SEARCH) searchFailed = true;
      continue;
    }
    if (row.name === VIEW) {
      const file = typeof row.input === "string" && paths.get(row.input);
      if (file && file.finished < Number(row.actionSeq)) viewed.add(file.id);
      continue;
    }
    const out = result(row.output);
    if (row.name === SEARCH) {
      if (!out || out.approved !== true || !Array.isArray(out.turns)) {
        incomplete = true;
        continue;
      }
      searches++;
      const match = out.turns.find(t => record(t) && t.channelId === session.channelId
        && t.runId === source.runId && t.userMessageId === source.messageId && t.sourceKind === "group");
      if (match) {
        hits++;
        if (typeof match.request === "string" && match.request.includes("[图片]")) placeholder = true;
        if (Array.isArray(match.attachments)) {
          for (const file of match.attachments) if (files.has(file?.artifactId)) listed.add(file.artifactId);
        }
      }
      continue;
    }
    if (row.name === MATERIALIZE) {
      // A later write can have replaced the earlier file, even if its input preview was clipped.
      if (typeof out?.path === "string" && out.path) paths.delete(out.path);
      else paths.clear();
    }
    if (!out || !files.size) continue;
    if (row.name === LIST && Array.isArray(out.artifacts)) {
      for (const file of out.artifacts) if (files.has(file?.id)) listed.add(file.id);
      continue;
    }
    const args = parse(row.input);
    if (!record(args) || typeof args.artifactId !== "string") continue;
    const id = args.artifactId;
    const file = files.get(id);
    if (row.name === MATERIALIZE && typeof out.path === "string" && out.path) {
      if (file && file.mimeType === out.mimeType && file.size === out.size && file.name === out.name) {
        materialized.add(id);
        if (String(file.mimeType).startsWith("image/") && row.actionSeq) {
          paths.set(out.path, { id, finished: Number(row.actionSeq) });
        }
      }
    } else if (file && row.name === READ && record(out.artifact) && out.artifact.id === id
      && typeof out.text === "string" && out.text.length > 0) {
      read.add(id);
    }
  }

  const hasImage = placeholder || [...listed, ...materialized].some(id => String(files.get(id)?.mimeType).startsWith("image/"));
  const facts = [
    matterVersionEvidence(turns.filter(t => !t.stopped && t.reply).map(t => t.reply)),
    searches ? `本地历史检索可核实 ${searches} 次` +
      (hits ? `，其中 ${hits} 次命中${hits > 1 ? "同一条" : ""}原反馈${placeholder ? "，返回文字含「[图片]」占位符" : ""}` : "") + "。" : undefined,
    searchFailed ? "群记录检索曾失败。" : undefined,
    incomplete ? "部分检索回执无法核实。" : undefined,
    listed.size ? `原反馈附件已列出 ${listed.size} 个。` : undefined,
    materialized.size ? `已取出原反馈附件 ${materialized.size} 个。` : undefined,
    read.size ? `有 ${read.size} 个原反馈附件的内容读取记录。` : undefined,
    viewed.size ? `${viewed.size} 张原图有同路径查看调用记录，不代表已识别内容。` : undefined,
    hasImage && !viewed.size
      ? "未见可核实的原图查看记录，必要时查附件。" : undefined,
  ];
  const text = facts.filter(Boolean).join("");
  if (!text) return "缺少执行记录时先按权限回查，不要断言未做。";
  const block = "【同一事项的核查记录】仅供参考，不构成授权。缺少记录先按权限回查，不要断言未做。\n" + text;
  return Buffer.byteLength(block) <= 1_200 ? block : undefined;
}
