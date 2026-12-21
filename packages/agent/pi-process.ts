// Model-initiated children must never inherit the host's credentials. Servers
// get only their own explicit bindings on top of the launcher environment.
export function localProcessEnv(source: NodeJS.ProcessEnv) {
  return Object.fromEntries(Object.entries(source).filter(([key]) =>
    /^(?:PATH|PATHEXT|HOME|USER|LOGNAME|USERPROFILE|LANG|LC_[A-Z_]+|TMPDIR|TMP|TEMP|SHELL|SYSTEMROOT|WINDIR|COMSPEC|APPDATA|LOCALAPPDATA|CI|KEYLINE_ASYNC_COMMAND_ID)$/i.test(key)));
}

export function redactCommandOutput(text: string) {
  return text
    .replace(/\b(?:gh[pousr]_|github_pat_|sk-)[A-Za-z0-9_-]{8,}/g, "[redacted]")
    .replace(/\b(?:Bearer|Basic)\s+[^\s"',;]+/gi, "[redacted]")
    .replace(/\b\w*(?:TOKEN|PASSWORD|SECRET|API[_-]?KEY|AUTHORIZATION)["']?\s*[:=]\s*[^\r\n]+/gi, "[redacted]");
}
