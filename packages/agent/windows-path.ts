// Earlier Windows desktops persisted verbatim paths under the Agent data
// directory. Use the ordinary spelling at read time for Node and cmd.exe.
// Keep UNC, device, long and verbatim-only paths exactly as supplied.
export function localRuntimePath(path: string): string {
  if (process.platform !== "win32" || !/^\\\\\?\\[A-Za-z]:\\/.test(path)) return path;
  const local = path.slice(4);
  if (local.length >= 260 || /[\x00-\x1f<>:"/|?*]/.test(local.slice(3))) return path;
  const parts = local.slice(3).split("\\");
  if (parts.some(part => /[ .]$/.test(part)
    || /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³])(?:\.|$)/i.test(part))) return path;
  return local;
}
