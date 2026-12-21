import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function createTemporaryDirectory(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const cleanups = new Set();

  // A failing Node test hook skips subsequent hooks. Keep resource disposal
  // and directory removal together so every cleanup is attempted.
  t.after(async () => {
    const errors = [];
    for (const cleanup of [...cleanups].reverse()) {
      try {
        await cleanup();
      } catch (error) {
        errors.push(error);
      }
    }
    try {
      await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
    } catch (error) {
      errors.push(error);
    }
    if (errors.length > 0) throw new AggregateError(errors, "Failed to clean up " + prefix + " fixture");
  });

  return {
    dir,
    onCleanup(cleanup) {
      cleanups.add(cleanup);
      return () => { cleanups.delete(cleanup); };
    },
  };
}
