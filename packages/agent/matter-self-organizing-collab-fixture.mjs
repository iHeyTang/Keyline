import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "keyline-self-org-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export function startRunForTask(store, task, agentId, channelId) {
  return store.begin({
    requestId: `test-run:${task.id}:${Date.now()}:${Math.random()}`,
    text: task.text,
    channelId,
    agentId,
    connection: { provider: "openai", model: "test", baseUrl: "", apiKey: null },
  }, task.text, task.id);
}

export function finishTaskWithReply(store, orchestrator, task, agentId, channelId, replyText) {
  const run = startRunForTask(store, task, agentId, channelId);
  store.saveAssistant(run.id, run.assistantId, replyText);
  store.finish(run.id, "completed");
  orchestrator.onTaskRunFinished(task.id, "completed", replyText);
  return run;
}
