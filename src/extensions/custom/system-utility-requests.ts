const moleTools = new Set([
  "analyze", "monitor", "history", "uninstall", "purge", "installer", "optimize", "slim",
  "cleanWhitelist", "optimizeWhitelist", "purgePaths", "touchId", "completion", "update", "remove",
]);
const moleTasks = new Set(["uninstall", "purge", "installer", "optimize"]);

export function systemUtilityRequest(method: string, args?: Record<string, unknown>) {
  switch (method) {
    case "mole.status":
    case "homebrew.status":
      return { operation: "status" };
    case "mole.cleanupState":
      return { operation: "cleanupState" };
    case "mole.optimize":
      return { operation: "optimize" };
    case "mole.slimScan":
      return { operation: "slimScan" };
    case "mole.slimApply": {
      const { token, paths } = args ?? {};
      if (typeof token === "string" && token.length === 36
        && Array.isArray(paths) && paths.length > 0 && paths.length <= 256
        && paths.every((path: unknown) => typeof path === "string" && path.startsWith("/") && path.length <= 4096)) {
        return { operation: "slimApply", token, paths };
      }
      return;
    }
    case "mole.taskInventory":
    case "mole.taskPreview": {
      const { task, target, refresh } = args ?? {};
      if (typeof task !== "string" || !moleTasks.has(task)) return;
      const usesTarget = task === "uninstall" || task === "installer";
      if (method === "mole.taskInventory") {
        if (task === "uninstall" && (refresh === undefined || typeof refresh === "boolean")) {
          return { operation: "taskInventory", task, refresh: refresh ?? false };
        }
        if (task === "installer" && refresh === undefined) return { operation: "taskInventory", task };
        return;
      }
      if (!usesTarget && target === undefined) return { operation: "taskPreview", task };
      if (usesTarget && typeof target === "string" && target.startsWith("/") && target.length <= 4096) {
        return { operation: "taskPreview", task, target };
      }
      return;
    }
    case "mole.taskApply": {
      const token = args?.token;
      if (typeof token === "string" && token.length === 36) return { operation: "taskApply", token };
      return;
    }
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
