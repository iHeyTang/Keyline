import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const REPO = "iHeyTang/Keyline";
const REPO_URL = `https://github.com/${REPO}`;
const SHA = /^[a-f0-9]{40}$/;
const RELEASE_NAME = /^[a-z0-9][a-z0-9._-]*$/i;
const positiveInteger = (value) => Number.isSafeInteger(value) && value > 0;
const commitSha = (value) => typeof value === "string" && SHA.test(value);

function validateManifest(manifest) {
  if (manifest?.repo !== REPO || !commitSha(manifest.mainCommit) || !commitSha(manifest.verifiedDevCommit)
      || !Array.isArray(manifest.issues) || manifest.issues.length === 0) {
    throw new Error("Expected a Keyline delivery record with full commit SHAs and at least one Issue.");
  }
  const numbers = new Set();
  const ids = new Set();
  for (const issue of manifest.issues) {
    if (!positiveInteger(issue?.number) || !positiveInteger(issue.id) || numbers.has(issue.number) || ids.has(issue.id)
        || !Array.isArray(issue.devCommits) || issue.devCommits.length === 0 || !issue.devCommits.every(commitSha)
        || typeof issue.summary !== "string" || !issue.summary.trim()
        || !["pending", "passed", "failed"].includes(issue.acceptance?.status)
        || typeof issue.acceptance.detail !== "string" || !issue.acceptance.detail.trim()
        || !["source", "release"].includes(issue.delivery?.kind)
        || (issue.delivery.kind === "release" && [issue.delivery.tag, issue.delivery.asset]
          .some((value) => value != null && (typeof value !== "string" || !RELEASE_NAME.test(value))))
        || (issue.approvedAt != null && (typeof issue.approvedAt !== "string" || !Number.isFinite(Date.parse(issue.approvedAt))))) {
      throw new Error("Invalid or duplicate Issue record in the delivery manifest.");
    }
    numbers.add(issue.number);
    ids.add(issue.id);
  }
}

function command(program, args, alternateStatus) {
  const result = spawnSync(program, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 20_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.status === alternateStatus) return null;
  if (result.status !== 0) {
    throw new Error(`${program} ${args.join(" ")} failed`, { cause: result.error });
  }
  return result.stdout;
}

export function createReaders() {
  const git = (args, alternateStatus) => command("git", ["--no-replace-objects", "--literal-pathspecs", ...args], alternateStatus);
  return {
    getGitHub(path, paginated = false) {
      const pagination = paginated ? ["--paginate", "--slurp"] : [];
      const json = JSON.parse(command("gh", ["api", "--hostname", "github.com", "--method", "GET", ...pagination, `repos/${REPO}${path}`]));
      return paginated ? json.flat() : json;
    },
    isAncestor(ancestor, descendant) {
      return git(["merge-base", "--is-ancestor", ancestor, descendant], 1) !== null;
    },
    tree(sha) {
      return git(["rev-parse", "--verify", `${sha}^{tree}`]).trim();
    },
    changedPaths(sha) {
      return git(["diff", "--name-only", "--no-renames", "-z", `${sha}^1`, sha, "--"]).split("\0").filter(Boolean);
    },
    pathsMatch(left, right, paths) {
      return git(["diff", "--quiet", left, right, "--", ...paths], 1) !== null;
    },
  };
}

function releaseCommit(getGitHub, tag) {
  let { object } = getGitHub(`/git/ref/tags/${tag}`);
  for (let depth = 0; depth < 8 && commitSha(object?.sha); depth += 1) {
    if (object.type === "commit") return object.sha;
    if (object.type !== "tag") break;
    ({ object } = getGitHub(`/git/tags/${object.sha}`));
  }
  return null;
}

function releaseDelivery({ tag, asset }, releases, readers, mainCommit, mainHead, issuePaths) {
  if (!tag || !asset) return null;
  const release = releases.find((item) => item.tag_name === tag);
  const url = `${REPO_URL}/releases/download/${tag}/${asset}`;
  if (!release || release.draft !== false || release.prerelease !== false || !release.published_at
      || !release.assets?.some((item) => item.name === asset && item.state === "uploaded" && item.size > 0
        && item.browser_download_url === url)) return null;
  const commit = releaseCommit(readers.getGitHub, tag);
  if (!commit || !readers.isAncestor(mainCommit, commit) || !readers.isAncestor(commit, mainHead)
      || !readers.pathsMatch(mainCommit, commit, issuePaths)) return null;
  return { version: tag, url };
}

function planIssue(record, context) {
  const { readers, mainCommit, verifiedDevCommit, mainHead, releases, mainPaths } = context;
  const { number, id, acceptance, delivery, approvedAt } = record;
  const issue = readers.getGitHub(`/issues/${number}`);
  const issueUrl = `${REPO_URL}/issues/${number}`;
  const result = { number, id, issueUrl, state: issue.state, comments: issue.comments, included: false, blockers: [] };
  if (issue.pull_request || issue.number !== number || issue.id !== id || issue.html_url !== issueUrl) {
    return { ...result, status: "blocked", blockers: ["issue_identity_mismatch"] };
  }
  const includedInSnapshot = record.devCommits.every((commit) => readers.isAncestor(commit, verifiedDevCommit));
  const issuePaths = includedInSnapshot ? [...new Set(record.devCommits.flatMap((commit) => readers.changedPaths(commit)))] : [];
  result.included = issuePaths.length > 0 && issuePaths.every((path) => mainPaths.has(path));
  result.matchesCurrentMain = result.included ? readers.pathsMatch(mainCommit, mainHead, issuePaths) : null;
  if (!result.included) result.blockers.push("public_fix_unverified");
  if (result.matchesCurrentMain === false) result.blockers.push("public_fix_paths_changed");
  if (issue.state !== "open") result.blockers.push("issue_not_open");
  if (acceptance.status !== "passed") result.blockers.push(`acceptance_${acceptance.status}`);

  const commitUrl = `${REPO_URL}/commit/${mainCommit}`;
  const artifact = delivery.kind === "source" ? { version: "公开源码", url: commitUrl }
    : result.included && releaseDelivery(delivery, releases, readers, mainCommit, mainHead, issuePaths);
  if (!artifact) result.blockers.push("release_unverified");
  if (!approvedAt) result.blockers.push("approval_missing");
  if (result.blockers.length === 0) {
    const timeline = readers.getGitHub(`/issues/${number}/timeline?per_page=100`, true);
    if (timeline.some((event) => ["commented", "reopened"].includes(event.event)
        && Date.parse(event.updated_at ?? event.created_at) >= Date.parse(approvedAt))) {
      result.blockers.push("issue_changed_since_approval");
    }
  }

  const marker = `<!-- keyline-closeout:${REPO}:${id}:${mainCommit} -->`;
  const reply = result.matchesCurrentMain && artifact && acceptance.status === "passed"
    ? `已修复：${record.summary}\n\n验证：${acceptance.detail}\n\n[${artifact.version}](${artifact.url})`
      + (artifact.url === commitUrl ? "" : ` · [修复提交](${commitUrl})`)
      + `\n\n如果在该版本仍能复现，请补充版本、平台和操作步骤。\n\n${marker}`
    : null;
  return { ...result, acceptance, delivery: artifact || null, status: result.blockers.length ? "blocked" : "ready",
    approvedAt: approvedAt ?? null, marker, reply };
}

export function planIssueCloseout(manifest, readers = createReaders()) {
  validateManifest(manifest);
  const repository = readers.getGitHub("");
  const { object } = readers.getGitHub("/git/ref/heads/main");
  const mainHead = object?.sha;
  const { mainCommit, verifiedDevCommit } = manifest;
  if (repository.full_name !== REPO || repository.private !== false || repository.default_branch !== "main"
      || object?.type !== "commit" || !commitSha(mainHead)) {
    throw new Error("Could not verify the public Keyline main branch.");
  }
  if (!readers.isAncestor(mainCommit, mainHead) || readers.tree(mainCommit) !== readers.tree(verifiedDevCommit)) {
    throw new Error("The delivery commit is not on public main or its source tree differs from the verified dev snapshot.");
  }
  const releases = manifest.issues.some((issue) => issue.delivery.kind === "release")
    ? readers.getGitHub("/releases?per_page=100", true) : null;
  const mainPaths = new Set(readers.changedPaths(mainCommit));
  const context = { readers, mainCommit, verifiedDevCommit, mainHead, releases, mainPaths };
  return {
    mode: "read-only",
    repo: REPO,
    mainHead,
    mainCommit,
    publishedReleases: releases?.filter((release) => release.draft === false && release.published_at).length ?? null,
    issues: manifest.issues.map((issue) => {
      try {
        return planIssue(issue, context);
      } catch (error) {
        return { number: issue.number, id: issue.id, status: "error", error: error.message };
      }
    }),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const usage = "Usage: node scripts/issue-closeout.mjs <delivery-manifest.json> (read-only)";
  if (args.length === 1 && args[0] === "--help") {
    console.log(usage);
  } else if (args.length !== 1 || args[0].startsWith("-")) {
    console.error(usage);
    process.exitCode = 1;
  } else {
    try {
      const report = planIssueCloseout(JSON.parse(readFileSync(args[0], "utf8")));
      console.log(JSON.stringify(report, null, 2));
      if (report.issues.some((issue) => issue.status === "error")) process.exitCode = 1;
    } catch (error) {
      console.error(error.message);
      process.exitCode = 1;
    }
  }
}
