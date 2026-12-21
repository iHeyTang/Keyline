import childProcess from "node:child_process";
import { realpathSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { isAbsolute, relative, sep } from "node:path";

// Register before runtime disposers so cleanup waits for their asynchronous
// process exits before removing directories that Windows keeps locked.
export function trackChildProcesses(t, dir, onCleanup) {
  const root = realpathSync.native(dir);
  const pending = new Map();
  const originalSpawn = childProcess.spawn;
  const mock = t.mock.method(childProcess, "spawn", (command, args, options) => {
    const child = originalSpawn(command, args, options);
    const cwd = options?.cwd;
    if (typeof cwd !== "string") return child;
    let inside;
    try {
      const path = relative(root, realpathSync.native(cwd));
      inside = !isAbsolute(path) && path !== ".." && !path.startsWith(".." + sep);
    } catch {
      return child;
    }
    if (!inside) return child;
    pending.set(child, new Promise((resolve) => {
      child.once("close", () => {
        pending.delete(child);
        resolve();
      });
    }));
    return child;
  });
  syncBuiltinESMExports();
  onCleanup(async () => {
    mock.mock.restore();
    syncBuiltinESMExports();
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        for (const child of pending.keys()) {
          try { child.kill("SIGKILL"); } catch { /* Process already ended. */ }
        }
        reject(new Error("Test child processes did not close after runtime disposal."));
      }, 10_000);
    });
    try {
      await Promise.race([Promise.all(pending.values()), timeout]);
    } finally {
      clearTimeout(timer);
    }
  });
  return () => [...pending.keys()];
}
