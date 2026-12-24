// Shared by the MCP catalog, dispatch and CLI permission adapters. Keep browser
// names exact: an unrelated MCP server or a similarly named plugin is not us.
export function browserToolAccess(
  name: string,
  args: Record<string, unknown> = {},
): "read" | "change" | "input" | "takeover" | undefined {
  switch (name) {
    case "browser_tabs":
      return String(args.action ?? "list").trim().toLowerCase() === "list" ? "read" : "change";
    case "browser_list_tabs":
    case "browser_snapshot":
    case "browser_diagnostics":
      return "read";
    case "browser_screenshot":
      return args.saveAsArtifact === true ? "change" : "read";
    case "browser_click":
    case "browser_type":
    case "browser_upload_files":
      return "input";
    case "browser_request_takeover":
      return "takeover";
    case "browser_open":
    case "browser_switch_tab":
    case "browser_close":
    case "browser_navigate":
    case "browser_scroll":
      return "change";
  }
}
