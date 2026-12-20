import { indexWorkFiles } from "./work-history-schema.ts";
import { fileParts } from "./work-history-names.ts";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, rmSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { validation } from "./engine-helpers.ts";
import { MAX_TOOL_FILES, MAX_TOOL_INPUT_BYTES } from "./material-input.ts";
import { MAX_ARTIFACT_READ_BYTES, boundText, type Artifact } from "./protocol.ts";
import { decodeUpload, type AgentStore } from "./store.ts";
import type { WorkDetail, WorkMaterial, WorkSaveInput, WorkSearchInput, WorkSnapshot, WorkTask } from "./work-history-types.ts";

const digest = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const optional = (value: unknown, maxBytes = 180) => value == null || value === ""
  ? undefined : validation(value, "历史记录字段", maxBytes).trim();
const normalize = (value: string) => value.normalize("NFKC").trim().toLowerCase();
const invalidTask = () => new Error("原任务不属于当前工作区或已不可用，请重新选择。");

// Search only the visible root. A reference to an individual file is never authorization.
const scope = `FROM background_tasks t
  LEFT JOIN task_projects p ON p.id = t.project_id AND p.org_id = t.org_id
  LEFT JOIN agents a ON a.id = t.owner_agent_id AND a.org_id = t.org_id AND a.archived = 0
  LEFT JOIN work_history_snapshots s ON s.id = (SELECT id FROM work_history_snapshots
    WHERE task_id=t.id ORDER BY saved_at DESC LIMIT 1)
`;
const visibility = `WHERE t.org_id = ? AND t.task_kind='matter' AND t.partner_creation_json IS NULL
    AND (t.project_id IS NULL OR p.archived = 0)
    AND NOT (t.mode IS 'foreground' AND substr(t.request_id,1,6)='topic:')
    AND NOT EXISTS (SELECT 1 FROM channels c WHERE c.id = t.channel_id
      AND (c.archived=1 OR (c.org_id IS NOT NULL AND c.org_id<>t.org_id)))`;
const fields = `t.id, t.title, t.org_id orgId, p.id projectId, p.name project, a.id agentId, a.name owner,
    CASE WHEN t.matter_phase='cancelled' THEN 'cancelled' WHEN t.disposition='closed' THEN 'closed'
      WHEN t.disposition='waiting' THEN 'waiting' ELSE 'active' END status,
    t.updated_at updatedAt, coalesce(nullif(s.question,''),t.text) question,
    coalesce(s.summary,t.boss_summary) summary, s.tool_id toolId, s.tool_version toolVersion`;
const clean = <T extends object>(row: T) => Object.fromEntries(
  Object.entries(row).filter(([,v]) => v != null),
) as T;

const genericName = /^(?:合同|合同书|文件|文档|报价单?|报价表|报表|截图|日志|附件|未命名|draft|quote|report|contract|image|screenshot|\d+)$/;
const term = (s: string) => normalize(s).replace(/[-_.\s()]+/g, "");

function keys(value: unknown): string[] {
  if (value == null) return [];
  if (!Array.isArray(value) || value.length > 128) throw new Error("材料的业务标识过多。");
  return [...new Set(value.map(k => validation(k, "业务标识", 768).trim()))];
}

type InputRow = Artifact & {
  origin: string;
  addedAt: number;
  keysJson?: string;
  batch?: string;
  previousId?: string;
  hash?: string;
};
type Candidate = { task: WorkTask; score: number };

export class WorkHistory {
  private readonly db: DatabaseSync;
  private readonly store: AgentStore;
  private readonly atomic: <T>(operation: () => T) => T;

  constructor(db: DatabaseSync, store: AgentStore, atomic: <T>(operation: () => T) => T) {
    this.db = db;
    this.store = store;
    this.atomic = atomic;
  }

  private active(org: unknown): string {
    if (typeof org !== "string" || !org || this.store.workspace.getActiveOrganizationId() !== org) {
      throw new Error("工作区已切换，请返回原工作区。");
    }
    return org;
  }

  private task(org: unknown, id: unknown): WorkTask {
    const row = this.db.prepare(`SELECT ${fields} ${scope} ${visibility} AND t.id=?`)
      .get(this.active(org), validation(id, "历史任务", 128)) as WorkTask | undefined;
    if (!row) throw invalidTask();
    return clean(row);
  }

  private cache(id: string, hash: string) {
    this.db.prepare("UPDATE work_history_files SET hash=? WHERE artifact_id=?").run(hash,id);
    return hash;
  }

  private hash(id: string) {
    return this.cache(id, digest(this.store.readArtifactBytes(id, MAX_TOOL_INPUT_BYTES)));
  }

  search(raw: Record<string, unknown>): WorkTask[] {
    const input = raw as unknown as WorkSearchInput;
    const orgId = this.active(input.orgId);
    const project = optional(input.projectId);
    const exclude = optional(input.excludeTaskId);
    const only = optional(input.onlyTaskId);
    const manual = input.manual === true;
    const query = normalize(optional(input.query, 1024) ?? "");
    const ask = normalize(optional(input.question, 128 * 1024) ?? "").slice(0, 4096);
    const english = typeof input.locale === "string" && input.locale.startsWith("en");
    const continuing = /上次|上回|上个|上一|上周|上月|上版|原任务|跟进|之前|原来|接着|继续|重新|重算|再算|修订|修改版|新版|更新|反馈|补充|改了|变了|又发|还有问题|\b(?:previous|last|again|resume|continue|updated|revision|revised|recalculate)\b/.test(ask);
    if (!manual && (/^[/@]|(?:^|\s)@\S/.test(ask) || /不要(?:引用|参考|继续)|作为新任务|全新任务|\bnew task\b/.test(ask))) return [];
    const materials = (Array.isArray(input.materials) ? input.materials.slice(0, MAX_TOOL_FILES) : []).map(file => ({
      ...fileParts(validation(file.name, "材料名称", 2048)),
      hash: typeof file.hash === "string" && /^[a-f0-9]{64}$/.test(file.hash) ? file.hash : undefined,
      size: typeof file.size === "number" ? file.size : undefined,
      keys: keys(file.keys),
    }));
    if (!manual && !continuing && !materials.length) return [];
    const filter = visibility + (project ? " AND t.project_id=?" : "") + (exclude ? " AND t.id<>?" : "")
      + (only ? " AND t.id=?" : "")
      + (manual ? "" : " AND t.matter_phase IS NOT 'cancelled'");
    const params = [orgId, ...(project ? [project] : []), ...(exclude ? [exclude] : []), ...(only ? [only] : [])];

    // Manual lookups include every accessible task, not just the first page of the workspace.
    if (manual) {
      const match = query ? `AND (
        instr(lower(t.title || ' ' || t.text || ' ' || coalesce(t.boss_summary,'') || ' ' ||
          coalesce(p.name,'') || ' ' || coalesce(a.name,'')), ?) OR
        EXISTS (SELECT 1 FROM work_history_inputs i JOIN artifacts f ON f.id=i.artifact_id
          WHERE i.task_id=t.id AND f.org_id=t.org_id AND instr(lower(f.name), ?)) OR
        EXISTS (SELECT 1 FROM matter_documents d WHERE d.root_task_id=t.id AND d.org_id=t.org_id
          AND instr(lower(d.title || ' ' || d.content), ?)) OR
        EXISTS (SELECT 1 FROM background_tasks b JOIN artifacts f ON f.run_id=b.run_id
          WHERE (b.id=t.id OR b.root_task_id=t.id) AND f.org_id=t.org_id AND instr(lower(f.name), ?))
      )` : "";
      const rows = this.db.prepare(`SELECT ${fields} ${scope} ${filter} ${match} ORDER BY t.updated_at DESC LIMIT 48`)
        .all(...params, ...(query ? [query,query,query,query] : [])) as unknown as WorkTask[];
      return rows.map(t => clean({ ...t, question: t.question?.slice(0, 400), summary: t.summary?.slice(0, 500) }));
    }

    const hits = new Map<string, Candidate>();
    const offer = (id: string, score: number, reason: string) => {
      if ((hits.get(id)?.score ?? -1) >= score) return;
      const task = hits.get(id)?.task ?? this.task(orgId, id);
      hits.set(id, { score, task: { ...task, reason, summary: task.summary?.slice(0, 500), question: task.question?.slice(0, 400) } });
    };
    // Title or project must be mentioned explicitly. Never recommend an arbitrary
    // recent task merely because someone says "again".
    if (continuing) {
      const matches = this.db.prepare(`SELECT t.id,
          (length(t.title)>=3 AND instr(?, lower(t.title))>0) titleMatch
        ${scope} ${filter} AND ((length(t.title)>=3 AND instr(?, lower(t.title))>0)
          OR (length(p.name)>=2 AND instr(?, lower(p.name))>0))
        ORDER BY titleMatch DESC,t.updated_at DESC LIMIT 8`).all(ask,...params,ask,ask);
      for (const row of matches) {
        if (row.titleMatch) offer(String(row.id),100,english ? "Task title mentioned" : "问题中提到了任务名称");
        else offer(String(row.id),50,english ? "Project mentioned" : "问题中提到了项目名称");
      }
    }

    if (materials.length) {
      const list = (values: (string|number|undefined)[]) => JSON.stringify([...new Set(values.filter(v => v != null && v !== ""))]);
      const sizes = materials.flatMap(m => m.hash && m.size != null ? [m.size] : []);
      // Only backfill a small number of same-size candidates in this scope. This
      // budget also bounds reads for unusually busy projects and repeated exports.
      if (sizes.length) {
        const pending = this.db.prepare(`SELECT DISTINCT f.id,f.size
          ${scope}
          JOIN work_history_inputs i ON i.task_id=t.id
          JOIN work_history_files h ON h.artifact_id=i.artifact_id
          JOIN artifacts f ON f.id=h.artifact_id AND f.org_id=t.org_id
          ${filter} AND h.hash IS NULL AND h.size IN (SELECT value FROM json_each(?))
          ORDER BY t.updated_at DESC LIMIT 16`).all(...params,list(sizes));
        let budget = MAX_TOOL_INPUT_BYTES;
        for (const row of pending) {
          if (budget < Number(row.size)) continue;
          budget -= Number(row.size);
          try {
            this.checkFile(this.store.artifact(String(row.id),orgId));
            this.hash(String(row.id));
          } catch { /* A missing blob is never evidence of a duplicate. */ }
        }
      }

      const hashes = list(materials.map(m=>m.hash));
      const bases = list(materials.map(m=>m.base));
      const series = list(materials.filter(m=>m.period).map(m=>m.series));
      const toolId = optional(input.toolId);
      const tokens = materials.flatMap(m=>[m.base,...m.keys.map(term)]);
      const prefixes = list(tokens.flatMap(k=>Array.from(k,(_,j)=>k.slice(j,j+2))));
      // Each arm uses an indexed lookup. Bound the rows entering JavaScript, and
      // keep exact file matches ahead of common names even in very large histories.
      const sources = this.db.prepare(`WITH candidates(artifact_id, score, origin) AS (
        SELECT artifact_id,120,NULL FROM work_history_files WHERE hash IN (SELECT value FROM json_each(?))
        UNION ALL
        SELECT artifact_id,90,origin FROM work_history_terms
          WHERE substr(term,1,2) IN (SELECT value FROM json_each(?))
            AND EXISTS (SELECT 1 FROM json_each(?) WHERE instr(value,term)>0)
        UNION ALL
        SELECT artifact_id,70,NULL FROM work_history_files WHERE base IN (SELECT value FROM json_each(?))
        UNION ALL
        SELECT artifact_id,60,NULL FROM work_history_files WHERE series IN (SELECT value FROM json_each(?))
      )
      SELECT t.id taskId, f.name, f.id, max(candidates.score) score
        ${scope}
        JOIN work_history_inputs i ON i.task_id=t.id
        JOIN candidates ON candidates.artifact_id=i.artifact_id AND (candidates.origin IS NULL OR candidates.origin=i.origin)
        JOIN artifacts f ON f.id=i.artifact_id AND (f.org_id=t.org_id OR f.org_id IS NULL)
        LEFT JOIN work_history_snapshots x ON x.id=i.origin
        ${filter} AND (candidates.origin IS NULL OR x.tool_id=? OR (? IS NULL AND ?))
        GROUP BY t.id,f.id ORDER BY score DESC,t.updated_at DESC,max(i.added_at) DESC LIMIT 80`)
        .all(hashes,prefixes,list(tokens),bases,series,...params,toolId??null,toolId??null,Number(continuing));
      for (const row of sources) {
        const id = String(row.taskId);
        const name = String(row.name);
        if (row.score===120) {
          try { this.checkFile(this.store.artifact(String(row.id),orgId)); } catch { continue; }
          offer(id,120,english ? "Identical file · "+name : "文件内容相同 · "+name);
          continue;
        }
        const prior = fileParts(name);
        if (row.score===90 && !materials.some(m=>m.base===prior.base && m.stem!==prior.stem)) {
          offer(id,90,english ? "Related business details · "+name : "业务信息相关 · "+name);
          continue;
        }
        const revision = materials.some(m => m.base && m.base===prior.base &&
          ((m.stem!==prior.stem && (m.revised || prior.revised)) || (continuing && !genericName.test(m.base))));
        const batch = materials.some(m => m.period && prior.period && m.period!==prior.period &&
          m.series && m.series===prior.series && !genericName.test(m.series));
        if (revision) offer(id,row.score===90 ? 95 : 70,english ? "Similar filename · "+name : "文件名相近 · "+name);
        else if (batch) offer(id,60,english ? "Different period · "+name : "同名不同期 · "+name);
      }
    }
    return [...hits.values()].sort((a,b) => b.score - a.score || b.task.updatedAt - a.task.updatedAt)
      .slice(0, 5).map(h => h.task);
  }

  // Show all saved versions in the matter's existing file browser without modifying
  // a queued/running task's actual inputs, sending mail or scheduling a new run.
  savedOriginals(taskId: string): string[] {
    return this.db.prepare(`SELECT DISTINCT i.artifact_id id FROM work_history_inputs i
      JOIN work_history_snapshots s ON s.id=i.origin AND s.task_id=i.task_id
      WHERE i.task_id=? ORDER BY i.added_at, i.ordinal`).all(taskId).map(r => String(r.id));
  }

  // Validate the selected previous versions before enqueuing any instruction.
  // The final artifact IDs are resolved by sendMail after upload staging.
  instructionRelations(taskId: string, value: unknown, count: number) {
    if (value == null || (Array.isArray(value) && !value.length)) return;
    if (!Array.isArray(value) || value.length > count) throw new Error("请重新选择要更新的材料。");
    const task = this.task(this.store.workspace.getActiveOrganizationId(),taskId);
    const available = new Set(this.inputs(task).map(m=>m.id));
    const indexes = new Set<number>();
    return value.map(item => {
      const index = item?.index;
      if (!Number.isSafeInteger(index) || index<0 || index>=count || indexes.has(index)) {
        throw new Error("待更新的材料无效。");
      }
      indexes.add(index);
      const previousId=optional(item.previousId);
      const batch=optional(item.batch,768);
      if (previousId && !available.delete(previousId)) throw new Error("上一版材料不属于当前任务。");
      if (!batch && !previousId) throw new Error("请选择材料关系。");
      return {index,previousId,batch};
    });
  }

  private inputs(task: WorkTask): InputRow[] {
    return this.db.prepare(`SELECT i.origin,i.keys_json keysJson,i.batch,i.previous_id previousId,
      i.added_at addedAt,f.id,f.name,f.mime_type mimeType,f.size,f.created_at createdAt,h.hash
      FROM work_history_inputs i JOIN artifacts f ON f.id=i.artifact_id
      LEFT JOIN work_history_files h ON h.artifact_id=f.id
      WHERE i.task_id=? AND (f.org_id=? OR f.org_id IS NULL)
      ORDER BY i.added_at,i.rowid`).all(task.id,task.orgId) as unknown as InputRow[];
  }

  private checkFile(artifact: Artifact) {
    const {path} = this.store.resolveArtifactBlobPath(artifact.id);
    const file = lstatSync(path);
    if (!file.isFile() || file.size !== artifact.size) throw new Error("文件已变化，请重新选择。");
  }

  get(org: unknown, id: unknown): WorkDetail {
    const task = this.task(org, id);
    const { artifacts, documents, matter } = this.store.getMatterXray(task.id);
    const stored = this.db.prepare(`SELECT id,summary,saved_at savedAt,tool_id toolId,tool_version toolVersion,data_json dataJson
      FROM work_history_snapshots WHERE task_id=? ORDER BY saved_at DESC`)
      .all(task.id) as unknown as (WorkSnapshot & {dataJson: string | null})[];
    const files = new Map<string, WorkMaterial>();
    let budget = MAX_TOOL_INPUT_BYTES * 2;
    const resolve = (a: Artifact & {hash?: string}) => {
      const prev = files.get(a.id);
      if (prev) return prev;
      const m: WorkMaterial = {id:a.id, name:a.name, size:a.size, mimeType:a.mimeType, createdAt:a.createdAt};
      try {
        this.checkFile(m);
        if (a.hash) m.hash = a.hash;
        else if (m.size <= Math.min(budget,MAX_TOOL_INPUT_BYTES)) {
          budget -= m.size;
          m.hash = this.hash(m.id);
        }
      } catch { m.missing = true; }
      files.set(m.id,m);
      return m;
    };
    const bySnapshot = new Map<string,WorkMaterial[]>();
    const extra = new Map<string,WorkMaterial>();
    const prior = new Map<string,WorkMaterial>();
    for (const row of this.inputs(task)) {
      const file = { ...resolve(row), ...(row.previousId ? {previousId:row.previousId} : {}),
        ...(row.batch ? {batch:row.batch} : {}), ...(row.keysJson ? {keys: JSON.parse(row.keysJson)} : {}) };
      if (row.origin.startsWith("task:") || row.origin.startsWith("mail:")) {
        const group = stored.length && row.addedAt <= stored[0].savedAt ? prior : extra;
        group.set(file.id, { ...group.get(file.id), ...file });
      } else {
        const list = bySnapshot.get(row.origin) ?? [];
        list.push(file);
        bySnapshot.set(row.origin,list);
      }
    }
    let remaining = 4 * 1024 * 1024;
    const snapshots = stored.map(({dataJson, ...s}) => {
      const includeData = dataJson && (remaining -= Buffer.byteLength(dataJson)) >= 0;
      return clean({...s, materials: bySnapshot.get(s.id) ?? [], ...(includeData ? {data:JSON.parse(dataJson)} : {})});
    });
    const current = new Map(snapshots[0]?.materials.map(m => [m.id,m]));
    for (const file of extra.values()) current.set(file.id,{...current.get(file.id),...file});
    let changed = false;
    for (const file of extra.values()) {
      if (!file.previousId || !current.has(file.previousId) || file.previousId===file.id) continue;
      prior.set(file.previousId,current.get(file.previousId)!);
      current.delete(file.previousId);
      changed = true;
    }
    const summary = stored.length ? task.summary : matter.task.result?.text || task.summary || matter.bossSummary;
    if (changed) snapshots.unshift({id:"latest:"+task.id, materials:[...current.values()],
      summary:summary || "", savedAt:task.updatedAt});
    // On first explicit save of a pre-existing task, preserve its original unsnapshotted set too.
    if (prior.size && [...prior.keys()].some(key => !snapshots.some(s => s.materials.some(a => a.id === key)))) {
      snapshots.push({id:"task:" + task.id, materials:[...prior.values()],
        summary:"", savedAt:matter.task.createdAt});
    }
    return {
      ...task,
      summary,
      materials:[...current.values()],
      outputs:artifacts.filter(a => this.owns(task.orgId, a.id)).map(resolve),
      documents:(documents ?? []).filter(d => d.orgId === task.orgId).map(d => ({id:d.id,title:d.title,docKey:d.docKey})),
      snapshots,
    };
  }

  private owns(orgId: string, artifactId: string) {
    return !!this.db.prepare("SELECT 1 FROM artifacts WHERE id=? AND (org_id=? OR org_id IS NULL)").get(artifactId,orgId);
  }

  document(org: unknown, taskId: unknown, id: unknown) {
    const task = this.task(org, taskId);
    const d = this.store.workspace.getDocument(validation(id,"文档标识",120));
    if (d.rootTaskId !== task.id || d.orgId !== task.orgId) throw invalidTask();
    return d;
  }

  read(org: unknown, taskId: unknown, id: unknown, offset: unknown, length: unknown) {
    const task = this.task(org, taskId);
    const fileId = validation(id,"附件标识",64);
    const input = this.db.prepare("SELECT 1 FROM work_history_inputs WHERE artifact_id=? AND task_id=?").get(fileId, task.id);
    if (!this.owns(task.orgId,fileId) || (!input && !this.store.listMatterArtifacts(task.id).some(a => a.id === fileId))) {
      throw new Error("未找到本任务的附件。");
    }
    this.checkFile(this.store.artifact(fileId,task.orgId));
    const { buffer, ...range } = this.store.readArtifact(fileId,(offset ?? 0) as number,(length ?? MAX_ARTIFACT_READ_BYTES) as number);
    return { ...range, base64:buffer.toString("base64") };
  }

  private original(orgId: string, artifactId: string) {
    // Reuse is explicit, only from a still-accessible earlier task.
    const sources = this.db.prepare(`SELECT DISTINCT i.task_id id FROM work_history_inputs i
      WHERE i.artifact_id=? UNION
      SELECT coalesce(t.root_task_id,t.id) id FROM artifacts f
      JOIN runs r ON r.id=f.run_id JOIN background_tasks t ON t.id=r.background_task_id
      WHERE f.id=? AND t.org_id=?`).all(artifactId, artifactId, orgId);
    if (!this.owns(orgId, artifactId) || !sources.some(({id}) => {
      try { this.task(orgId, id); return true; } catch { return false; }
    })) throw new Error("历史原件不可用，请重新选择。");
    const artifact = this.store.artifact(artifactId,orgId);
    this.checkFile(artifact);
    return artifact;
  }

  save(raw: Record<string, unknown>): WorkDetail {
    const input = raw as unknown as WorkSaveInput;
    const orgId = this.active(input.orgId);
    const requestId = validation(input.requestId,"保存标识",160);
    const title = validation(input.title,"任务名称",768).trim();
    const summary = validation(input.summary,"处理结果",65536).trim();
    const question = optional(input.question, 128*1024);
    const taskId = optional(input.taskId);
    const projectId = optional(input.projectId);
    const agentId = optional(input.agentId);
    const toolId = optional(input.toolId);
    if (!Array.isArray(input.materials) || input.materials.length > MAX_TOOL_FILES) throw new Error("保存材料数量无效。");
    const data = input.data == null ? null : JSON.stringify(input.data);
    if (data && (typeof input.data !== "object" || Array.isArray(input.data) || Buffer.byteLength(data) > 512 * 1024)) {
      throw new Error("工具结果格式无效或超过 512 KiB。");
    }
    const requestHash = digest(JSON.stringify(input));
    const written: string[] = [];
    let id: string;
    try {
      id = this.atomic(() => {
        this.active(orgId);
        const receipt = this.db.prepare("SELECT task_id,request_hash FROM work_history_snapshots WHERE request_id=?").get(requestId);
        if (receipt) {
          if (receipt.request_hash !== requestHash) throw new Error("本次保存的内容已变化，请重新确认。");
          return this.task(orgId,receipt.task_id).id;
        }
        const previous = taskId ? this.task(orgId,taskId) : undefined;
        if (previous && (previous.status === "cancelled" || (projectId && previous.projectId !== projectId))) throw invalidTask();
        if (previous && input.expectedUpdatedAt !== undefined && input.expectedUpdatedAt !== previous.updatedAt) {
          throw new Error("任务已更新，请重新核对材料后再保存。");
        }
        const tool = toolId ? this.store.workspace.getTool(toolId) : undefined;
        if (tool && (!tool.enabled || (input.toolVersion && tool.version !== input.toolVersion))) {
          throw new Error("工具版本已变化或已停用，请重新打开。");
        }
        const project = projectId ? this.store.workspace.getProject(projectId) : undefined;
        if (project && (project.orgId !== orgId || project.archived)) throw invalidTask();
        const at = Math.max(Date.now(),(previous?.updatedAt ?? 0)+1);
        const existing = previous ? this.inputs(previous) : [];
        const seen = new Set(existing.map(m => m.id));
        const snapshot = randomUUID();
        let available = MAX_TOOL_INPUT_BYTES;
        const saved = input.materials.map(item => {
          const name = validation(item.name,"材料名称",2048);
          const mime = validation(item.mimeType,"材料类型",256);
          const previousId = optional(item.previousId);
          if (previousId && !seen.has(previousId)) throw new Error("上一版材料不属于当前任务。");
          const original = optional(item.artifactId);
          if (original && item.base64 != null) throw new Error("请选择一种原件来源。");
          const source = original ? this.original(orgId,original) : undefined;
          if (source && source.size > available) throw new Error("材料总大小超过 12 MiB。");
          const bytes = source ? this.store.readArtifactBytes(source.id,available)
            : decodeUpload(item.base64!,available);
          available -= bytes.length;
          const hash = digest(bytes);
          // Equal bytes in a different role (or under a different filename) keep their provenance.
          let same = existing.find(row => row.name===name && row.hash===hash && !source);
          if (same) {
            try { this.checkFile(same); } catch { same = undefined; }
          }
          const artifact = source ?? same ?? this.store.putArtifact(null,name,mime,bytes,written,orgId);
          indexWorkFiles(this.db,[artifact]);
          this.cache(artifact.id,hash);
          return { id:artifact.id, keys:keys(item.keys), batch:optional(item.batch,768),
            previousId:artifact.id !== previousId ? previousId : undefined };
        });
        let target = previous?.id;
        if (!target) {
          const agents = this.store.workspace.listAgents(false,orgId);
          const owner = agentId ? agents.find(a=>a.id===agentId)
            : agents.find(a=>a.id===project?.defaultAgentId) ?? agents[0];
          if (agentId && !owner) throw new Error("请选择一位可用伙伴。");
          const channelId = owner ? this.store.workspace.ensureAgentDirectChannel(owner,at).id : undefined;
          const parent = this.store.background.createTask({
            orgId, projectId, requestId:"saved-work:"+snapshot, title, titleSource:"explicit",
            text:question || title, attachments:saved.map(s=>s.id), taskKind:"matter", channelId,
            ownerAgentId:owner?.id, assigneeAgentId:owner?.id, matterPhase:"completed",
            disposition:"closed", bossSummary:boundText(summary,180),
          }, at);
          target = parent.id;
          if (!owner) {
            // Never inherit another organization's fallback agent or channel for an unassigned archive.
            this.db.prepare("UPDATE background_tasks SET owner_agent_id=NULL,channel_id=NULL WHERE id=?").run(target);
          }
          // The insert and terminal status are in the same transaction. No runnable
          // row, synthetic agent reply or external effect can escape this operation.
          this.db.prepare(`UPDATE background_tasks SET status='completed',progress_done=1,
            last_delivered_at=?,finished_at=? WHERE id=?`).run(at, at, target);
        } else {
          this.db.prepare("UPDATE background_tasks SET updated_at=? WHERE id=?").run(at,target);
        }
        this.db.prepare(`INSERT INTO work_history_snapshots
          (id,task_id,request_id,request_hash,tool_id,tool_version,question,summary,data_json,saved_at)
          VALUES (?,?,?,?,?,?,?,?,?,?)`)
          .run(snapshot,target,requestId,requestHash,tool?.id ?? null,tool?.version ?? null,question ?? null,summary,data,at);
        const insert = this.db.prepare(`INSERT INTO work_history_inputs
          (task_id,origin,ordinal,artifact_id,keys_json,batch,previous_id,added_at) VALUES (?,?,?,?,?,?,?,?)`);
        saved.forEach((file,i) => insert.run(target!,snapshot,i,file.id,
          file.keys.length ? JSON.stringify(file.keys) : null,file.batch ?? null,file.previousId ?? null,at));

        const insertTerm = this.db.prepare("INSERT OR IGNORE INTO work_history_terms(origin,artifact_id,term) VALUES (?,?,?)");
        for (const item of saved) for (const key of item.keys) {
          const token = term(key);
          if (token.length >= 2 && !genericName.test(token)) insertTerm.run(snapshot,item.id,token);
        }

        // An ordinary task document keeps the result accessible in existing task and search views.
        const doc = this.store.workspace.upsertDocument({
          orgId, rootTaskId:target, docKey:"history-"+snapshot, title:boundText(title+" · "+(tool?.title || "处理结果"),160),
          kind:"doc", format:"text", authorType:"user", content:summary,
        },at);
        this.store.fts.upsert({kind:"document",entityId:doc.id,orgId,title:doc.title,body:summary,updatedAt:at});
        return target;
      });
    } catch (error) {
      for (const path of written) rmSync(path, {force:true});
      throw error;
    }
    return this.get(orgId, id);
  }
}
