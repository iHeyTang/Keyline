const moleTools = new Set([
  "analyze", "monitor", "history", "uninstall", "purge", "installer", "optimize", "slim",
  "cleanWhitelist", "optimizeWhitelist", "purgePaths", "touchId", "completion", "update", "remove",
]);

export function systemUtilityRequest(method: string, args?: Record<string, unknown>) {
  switch (method) {
    case "mole.status":
    case "homebrew.status":
      return { operation: "status" };
    case "mole.install":
    case "homebrew.install":
      return { operation: "install" };
    case "mole.preview":
      return { operation: "preview" };
    case "mole.previewOptimization":
      return { operation: "previewOptimization" };
    case "mole.chooseFolder":
      return { operation: "chooseFolder" };
    case "mole.inspect": {
      const { view, path } = args ?? {};
      if (view === "analyze" && typeof path === "string" && path.length <= 4096 && path.startsWith("/")) {
        return { operation: "inspect", view, path };
      }
      if ((view === "analyze" || view === "monitor" || view === "history") && path === undefined) {
        return { operation: "inspect", view };
      }
      return;
    }
    case "mole.open": {
      const { tool, mode } = args ?? {};
      if (typeof tool === "string" && moleTools.has(tool) && (mode === "preview" || mode === "run")) {
        return { operation: "open", tool, mode };
      }
      return;
    }
    case "mole.clean": {
      const token = args?.token;
      if (typeof token === "string" && token.length > 0 && token.length <= 128) {
        return { operation: "clean", token };
      }
      return;
    }
    case "homebrew.inventory":
    case "homebrew.change": {
      if (!args) return;
      const { installationId } = args;
      if (installationId !== "apple-silicon" && installationId !== "intel") return;
      if (method === "homebrew.inventory") return { operation: "inventory", installationId };
      const { kind, name, operation: action } = args;
      if ((action === "install" || action === "upgrade" || action === "uninstall")
        && (kind === "formula" || kind === "cask")
        && typeof name === "string" && name.length > 0 && name.length <= 256) {
        return { operation: "change", installationId, action, kind, name };
      }
    }
  }
}
