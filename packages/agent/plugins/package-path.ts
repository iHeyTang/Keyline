import path from "node:path";

/** Both paths must already be canonical (realpath), including the asset itself. */
export function isPackageFile(root: string, file: string, paths = path): boolean {
  const rel = paths.relative(root, file);
  return rel !== "" && rel !== ".." && !rel.startsWith(".." + paths.sep) && !paths.isAbsolute(rel);
}
