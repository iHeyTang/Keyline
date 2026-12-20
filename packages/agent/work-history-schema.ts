import type { DatabaseSync } from "node:sqlite";
import { fileParts } from "./work-history-names.ts";

// Only index originals explicitly attached to a task, a user follow-up or a saved result.
// The index holds identifiers, never another copy of the bytes. File digests are lazy.
export const WORK_HISTORY_V21 = `
  CREATE TABLE IF NOT EXISTS work_history_snapshots (
    id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES background_tasks(id) ON DELETE CASCADE,
    request_id TEXT NOT NULL UNIQUE, request_hash TEXT NOT NULL, tool_id TEXT, tool_version TEXT,
    question TEXT, summary TEXT NOT NULL, data_json TEXT, saved_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS work_history_by_task ON work_history_snapshots(task_id, saved_at DESC);

  CREATE TABLE IF NOT EXISTS work_history_inputs (
    task_id TEXT NOT NULL REFERENCES background_tasks(id) ON DELETE CASCADE,
    origin TEXT NOT NULL, ordinal INTEGER NOT NULL, artifact_id TEXT NOT NULL,
    keys_json TEXT, batch TEXT, previous_id TEXT, added_at INTEGER NOT NULL,
    PRIMARY KEY(origin, ordinal)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS work_history_by_original ON work_history_inputs(artifact_id, task_id);
  CREATE INDEX IF NOT EXISTS work_history_by_date ON work_history_inputs(task_id, added_at, ordinal);

  CREATE TABLE IF NOT EXISTS work_history_terms (
    origin TEXT NOT NULL REFERENCES work_history_snapshots(id) ON DELETE CASCADE,
    artifact_id TEXT NOT NULL, term TEXT NOT NULL,
    PRIMARY KEY(origin,artifact_id,term)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS work_history_by_term ON work_history_terms(substr(term,1,2));

  CREATE TABLE IF NOT EXISTS work_history_files (
    artifact_id TEXT PRIMARY KEY REFERENCES artifacts(id) ON DELETE CASCADE,
    hash TEXT, base TEXT NOT NULL, series TEXT NOT NULL, size INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS work_history_by_hash ON work_history_files(hash);
  CREATE INDEX IF NOT EXISTS work_history_by_base ON work_history_files(base);
  CREATE INDEX IF NOT EXISTS work_history_by_series ON work_history_files(series);
  CREATE INDEX IF NOT EXISTS work_history_by_size ON work_history_files(size) WHERE hash IS NULL;
`;

const sources = [
  {table:"background_tasks", prefix:"task:", columns:"attachments, root_task_id, task_kind, request_id",
    task:"CASE WHEN x.task_kind='matter' THEN x.id ELSE x.root_task_id END", json:"x.attachments",
    condition:"(x.task_kind IN ('matter','followup') OR (x.task_kind='subtask' AND x.request_id NOT LIKE 'relay:%' AND x.request_id NOT LIKE 'mail:%'))"},
  {table:"agent_mailbox", prefix:"mail:", columns:"artifact_ids_json, root_task_id, kind, from_agent_id",
    task:"x.root_task_id", json:"x.artifact_ids_json", condition:"x.kind='boss_instruction' AND x.from_agent_id IS NULL"},
];

// A single definition for the upgrade backfill and subsequent inserts/edits. No files are opened at startup.
function indexSources(backfill: boolean) {
  return sources.map(({table, prefix, columns, task, json, condition}) => {
    const insert = `
      INSERT OR IGNORE INTO work_history_inputs(task_id,origin,ordinal,artifact_id,added_at)
      SELECT root.id,'${prefix}'||x.id,f.key,f.value,x.created_at
      FROM ${table} x JOIN background_tasks root ON root.id=${task}
      JOIN json_each(CASE WHEN json_valid(${json}) THEN ${json} END) f
      WHERE ${condition} AND root.task_kind='matter' AND f.type='text'
        ${backfill ? "" : "AND x.id=NEW.id"};`;
    if (backfill) return insert;
    const remove = `DELETE FROM work_history_inputs WHERE origin='${prefix}'||OLD.id;`;
    return `
      CREATE TRIGGER IF NOT EXISTS work_history_${table}_insert AFTER INSERT ON ${table}
      BEGIN ${insert} END;
      CREATE TRIGGER IF NOT EXISTS work_history_${table}_update AFTER UPDATE OF ${columns} ON ${table}
      BEGIN ${remove} ${insert} END;
      CREATE TRIGGER IF NOT EXISTS work_history_${table}_delete AFTER DELETE ON ${table}
      BEGIN ${remove} END;
    `;
  }).join("\n");
}

export const WORK_HISTORY_TRIGGERS = indexSources(false);
export const WORK_HISTORY_BACKFILL = indexSources(true);

export function indexWorkFiles(db: DatabaseSync, files: Iterable<{id:string;name:string;size:number}>) {
  const statement = db.prepare(`INSERT OR IGNORE INTO work_history_files(artifact_id,base,series,size)
    VALUES (?,?,?,?)`);
  for (const file of files) {
    const {base,series}=fileParts(file.name);
    statement.run(file.id,base,series,file.size);
  }
}
