// The Verify job only needs actions:read. Never request logs or inspect cache contents.
const elapsed = (start, end) => end >= start ? end - start : NaN;
const duration = ms => Number.isFinite(ms) ? `${Math.floor(ms / 60000)}m ${Math.floor(ms / 1000 % 60)}s` : "—";
const timestamp = value => Number.isFinite(Date.parse(value)) ? value : "—";
const cell = name => String(name ?? "—").slice(0, 140)
  .replace(/[\r\n]/g, " ").replace(/[&<>|\x60*_[\]\\]/g, c => "&#" + c.charCodeAt(0) + ";");

function describe(job) {
  const created = Date.parse(job.created_at);
  const started = Date.parse(job.started_at);
  const end = Date.parse(job.completed_at);
  const skipped = job.conclusion === "skipped";
  const steps = skipped ? [] : (job.steps ?? []).filter(step => step.conclusion && step.conclusion !== "skipped");
  const longest = steps.map(step => ({
    name: step.name, time: elapsed(Date.parse(step.started_at), Date.parse(step.completed_at)),
  })).filter(step => step.time > 0).sort((a, b) => b.time - a.time)[0];

  // A cancelled job may have timestamps despite never receiving a runner.
  const waiting = !job.runner_id && job.steps?.length === 0 && ["cancelled", "timed_out"].includes(job.conclusion);
  const queue = skipped ? NaN : elapsed(created, waiting ? end : started);
  const execution = skipped || waiting ? NaN : elapsed(started, end);
  const marker = steps.find(step => step.conclusion === "success" && step.name?.includes("Cache npm="));
  const cache = marker?.name.trim().match(/Cache npm=(\S+) cargo=(\S+) ts=(\S+)(?: node=(\S+))?$/)?.slice(1) ?? [];
  return { name: cell(job.name), status: job.conclusion || job.status || "—", queue, execution, end, longest, cache };
}

function rate(rows, index) {
  const samples = rows.map(row => row.cache[index]).filter(value => ["true", "false", "partial"].includes(value));
  if (!samples.length) return "—";
  const hits = samples.filter(value => value === "true").length;
  const partial = samples.filter(value => value === "partial").length;
  const exact = `${hits}/${samples.length} (${Math.round(hits / samples.length * 100)}%)`;
  return exact + (partial ? ` + ${partial} fallback` : "");
}

export function renderTiming({ run = {}, jobs = [], platform, attempt = run.run_attempt || 1 }) {
  const start = Date.parse(attempt === 1 ? run.created_at : run.run_started_at);
  const lines = [
    `## ${platform === "macos" ? "macOS" : "Windows"} CI · attempt ${attempt}`,
    "Triggered " + timestamp(run.created_at) + (attempt > 1 ? " · Rerun started " + timestamp(run.run_started_at) : ""),
  ];
  if (attempt > 1 && !Number.isFinite(start)) {
    return lines.concat("Rerun timestamps are unavailable.").join("\n\n");
  }
  const rows = jobs.filter(job => {
    if (!job.name?.startsWith(platform + " (") || (job.run_attempt && job.run_attempt !== attempt)) return false;
    // A partial rerun can also return successful jobs carried over from an earlier attempt.
    return !(attempt > 1 && (Date.parse(job.started_at) < start || Date.parse(job.completed_at) < start));
  }).map(describe).sort((a, b) => (b.end || 0) - (a.end || 0));
  const slowest = rows.filter(row => Number.isFinite(row.execution)).sort((a, b) => b.execution - a.execution)[0];
  const last = rows.find(row => row.status !== "skipped");
  if (!rows.length) return lines.concat("No matrix job data available for this attempt.").join("\n\n");
  if (last && last.end >= start && rows.every(row => row.status === "skipped" || Number.isFinite(row.end))) {
    lines.push(`**${duration(last.end - start)}** through ${last.name} (includes dependencies, excludes Verify).`);
  }
  if (slowest) lines.push(`Longest execution **${slowest.name}** · ${duration(slowest.execution)}`);
  lines.push("Exact cache hits · " + ["npm", "Cargo", "TS", "Node compile"].map((cache, i) => cache + " " + rate(rows, i)).join(" · "));
  lines.push([
    "| Job | Result | Queue | Execution | Longest step |",
    "| --- | --- | ---: | ---: | --- |",
    ...rows.map(({ name, status, queue, execution, longest }) => {
      const detail = longest ? cell(longest.name) + " · " + duration(longest.time) : "—";
      return `| ${name} | ${status} | ${duration(queue)} | ${duration(execution)} | ${detail} |`;
    }),
  ].join("\n"));
  return lines.join("\n\n");
}

export async function reportTiming({ github, context, core, platform }) {
  try {
    const attempt = Number(context.runAttempt ?? process.env.GITHUB_RUN_ATTEMPT ?? 1);
    const params = { ...context.repo, run_id: context.runId, attempt_number: attempt, request: { signal: AbortSignal.timeout(5000) } };
    const route = "GET /repos/{owner}/{repo}/actions/runs/{run_id}/attempts/{attempt_number}";
    const [{ data: run }, { data: { jobs } }] = await Promise.all([
      github.request(route, params), github.request(route + "/jobs", { ...params, per_page: 100 }),
    ]);
    await core.summary.addRaw(renderTiming({ run, jobs, platform, attempt })).write();
  } catch {
    core.warning("CI timing is unavailable for this attempt.");
  }
}
