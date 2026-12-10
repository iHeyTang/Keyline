import type { SkillPackageFile } from "../../packages/agent/protocol";

export interface SkillFileTreeDirNode {
  type: "dir";
  name: string;
  path: string;
  fileCount: number;
  children: SkillFileTreeNode[];
}

export interface SkillFileTreeFileNode {
  type: "file";
  name: string;
  path: string;
  file: SkillPackageFile;
}

export type SkillFileTreeNode = SkillFileTreeDirNode | SkillFileTreeFileNode;

interface MutableDirNode {
  name: string;
  path: string;
  dirs: Map<string, MutableDirNode>;
  files: SkillFileTreeFileNode[];
}

function compareNames(a: string, b: string): number {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
}

function normalizeSegments(relativePath: string): string[] {
  return relativePath
    .replaceAll("\\", "/")
    .split("/")
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0 && segment !== ".");
}

function finalizeChildren(dir: MutableDirNode, isRoot: boolean): { children: SkillFileTreeNode[]; fileCount: number } {
  const dirNodes: SkillFileTreeDirNode[] = [];
  let totalFiles = dir.files.length;

  for (const sub of dir.dirs.values()) {
    const finalized = finalizeChildren(sub, false);
    totalFiles += finalized.fileCount;
    dirNodes.push({
      type: "dir",
      name: sub.name,
      path: sub.path,
      fileCount: finalized.fileCount,
      children: finalized.children,
    });
  }

  dirNodes.sort((a, b) => compareNames(a.name, b.name));

  const primaryDocs: SkillFileTreeFileNode[] = [];
  const otherFiles: SkillFileTreeFileNode[] = [];
  for (const fileNode of dir.files) {
    if (isRoot && fileNode.file.kind === "skill_doc") {
      primaryDocs.push(fileNode);
    } else {
      otherFiles.push(fileNode);
    }
  }

  primaryDocs.sort((a, b) => compareNames(a.name, b.name));
  otherFiles.sort((a, b) => compareNames(a.name, b.name));

  return {
    children: [...primaryDocs, ...dirNodes, ...otherFiles],
    fileCount: totalFiles,
  };
}

export function buildSkillFileTree(files: readonly SkillPackageFile[]): SkillFileTreeNode[] {
  const root: MutableDirNode = {
    name: "",
    path: "",
    dirs: new Map(),
    files: [],
  };

  for (const file of files) {
    const segments = normalizeSegments(file.relativePath);
    if (segments.length === 0) continue;

    let current = root;
    for (let i = 0; i < segments.length - 1; i += 1) {
      const segment = segments[i]!;
      const nextPath = current.path ? `${current.path}/${segment}` : segment;
      let sub = current.dirs.get(segment);
      if (!sub) {
        sub = {
          name: segment,
          path: nextPath,
          dirs: new Map(),
          files: [],
        };
        current.dirs.set(segment, sub);
      }
      current = sub;
    }

    const fileName = segments[segments.length - 1]!;
    current.files.push({
      type: "file",
      name: fileName,
      path: file.relativePath,
      file,
    });
  }

  return finalizeChildren(root, true).children;
}

export function collectAncestorDirPaths(relativePath: string): string[] {
  const segments = normalizeSegments(relativePath);
  const ancestors: string[] = [];
  for (let i = 0; i < segments.length - 1; i += 1) {
    ancestors.push(segments.slice(0, i + 1).join("/"));
  }
  return ancestors;
}
