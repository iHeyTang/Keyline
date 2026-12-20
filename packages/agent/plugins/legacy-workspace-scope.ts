import { realpathSync } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";

type Args = Record<string, unknown>;
type Scope = { cwd: string; projectRoot?: string; projectId?: string; taskId?: string; rootTaskId?: string };

function record(value: unknown): Args {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Args : {};
}

function mismatch(): never {
  throw new Error("该插件操作超出了当前任务或绑定项目的工作区。");
}

// Only the two previously published v1 protocols need translation. Other v1
// packages can use these same field names without inheriting these semantics.
export function scopeLegacyWorkspaceTool(slug: string, name: string, input: Args, scope: Scope) {
  if (slug === "keyline-terminal" && (name === "terminal_list_panes" || name === "terminal_read_screen")) {
    const key = scope.rootTaskId || scope.taskId || scope.cwd || scope.projectId;
    if (!key || (input.workspaceKey != null && input.workspaceKey !== key)) mismatch();
    if (name === "terminal_list_panes") {
      return {
        args: { ...input, workspaceKey: key },
        result(value: unknown) {
          const panes = record(value).panes;
          if (!Array.isArray(panes)) mismatch();
          return { panes: panes.filter(p => record(p).workspaceKey === key) };
        },
      };
    }
    // The published v1 read tool has no workspace parameter. Its daemon
    // returns pane metadata with the buffer, so check both before disclosure.
    return {
      args: input,
      result(value: unknown) {
        const pane = record(record(value).pane);
        if (!input.paneId || pane.paneId !== input.paneId || pane.workspaceKey !== key) mismatch();
        return value;
      },
    };
  }
  if (slug !== "keyline-worktree-env" || ![
    "worktree_env_status", "worktree_list_repos", "worktree_create_group", "worktree_remove_group",
  ].includes(name)) return { args: input, result: (value: unknown) => value };

  const canonical = (path: unknown) => {
    if (typeof path !== "string" || !isAbsolute(path)) return undefined;
    try { return realpathSync(path); } catch { return undefined; }
  };
  const roots = [canonical(scope.cwd), canonical(scope.projectRoot)];
  const inside = (path: string) => roots.some(root => {
    if (!root) return false;
    const rel = relative(root, path);
    return rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
  });
  const check = (path: unknown) => {
    const resolved = canonical(path);
    if (!resolved || !inside(resolved)) mismatch();
    return resolved;
  };
  const args: Args = { ...input };
  if (name === "worktree_env_status") args.cwd = check(input.cwd ?? scope.cwd);
  else {
    args.rootDir = check(input.rootDir ?? scope.cwd);
    args.activeCwd = check(input.activeCwd ?? scope.cwd);
    if (name === "worktree_remove_group") args.groupDir = check(input.groupDir);
  }
  const filterScan = (scan: Args) => {
    if (scan.rootDir) check(scan.rootDir);
    if (Array.isArray(scan.leases)) scan.leases = scan.leases.filter(lease => {
      const location = canonical(record(lease).cwd);
      return location && inside(location);
    });
  };
  return {
    args,
    result(value: unknown) {
      const result = record(value);
      filterScan(result);
      if (result.scan) filterScan(record(result.scan));
      return result;
    },
  };
}
