export function extractFolderBaseName(rawPath: string): string {
  const trimmed = rawPath.trim().replace(/[\\/]+$/, "");
  if (!trimmed || trimmed === "~" || /^[a-zA-Z]:$/.test(trimmed)) return "";
  const parts = trimmed.split(/[\\/]+/).filter(Boolean);
  const last = parts[parts.length - 1]?.trim() ?? "";
  if (!last || last === "~" || last === "." || last === ".." || /^[a-zA-Z]:$/.test(last)) {
    return "";
  }
  return last.slice(0, 80);
}

export function resolveAutoProjectName(params: {
  currentName: string;
  lastAutoName: string | null;
  nextPath: string;
  isEditing: boolean;
  requireSeparator?: boolean;
}): {
  nextName: string;
  nextAutoName: string | null;
  didAutoFill: boolean;
} {
  const { currentName, lastAutoName, nextPath, isEditing, requireSeparator = false } = params;
  if (isEditing) {
    return { nextName: currentName, nextAutoName: lastAutoName, didAutoFill: false };
  }
  const canReplace = !currentName.trim() || (lastAutoName !== null && currentName === lastAutoName);
  if (!canReplace) {
    return { nextName: currentName, nextAutoName: lastAutoName, didAutoFill: false };
  }
  if (!nextPath.trim()) {
    return {
      nextName: lastAutoName !== null && currentName === lastAutoName ? "" : currentName,
      nextAutoName: null,
      didAutoFill: false,
    };
  }
  if (requireSeparator && !/[\\/]/.test(nextPath)) {
    return { nextName: currentName, nextAutoName: lastAutoName, didAutoFill: false };
  }
  const derived = extractFolderBaseName(nextPath);
  if (!derived) {
    return { nextName: currentName, nextAutoName: lastAutoName, didAutoFill: false };
  }
  return {
    nextName: derived,
    nextAutoName: derived,
    didAutoFill: derived !== currentName,
  };
}
