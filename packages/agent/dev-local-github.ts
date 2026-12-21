// Offline GitHub server for a developer rehearsal. The production provider
// receives these transports only for this profile. No process-wide overrides.
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";

const site = "https://github.invalid";
const api = site + "/api/v3";
const repo = "acme/demo";
const account = { login: "alice", id: 101 };
const feedback =
  "/keyline fix 请补充两个边界情况：cancelled 为 true 的商品行完全不计价，负数量按零处理。保留之前的功能与接口。";
const initial = [
  "module.exports = function totalCents(items) {",
  "  return items.reduce((sum, row) => sum + row.unitCents, 0);",
  "};",
  "",
].join("\n");
const checks = [
  'const assert = require("node:assert/strict");',
  'const totalCents = require("./cart.cjs");',
  "assert.equal(totalCents([]), 0);",
  "assert.equal(totalCents([{unitCents:399, quantity:3},{unitCents:250, quantity:1}]), 1447);",
  "assert.equal(totalCents([{unitCents:250}]),250);",
  "assert.equal(totalCents([{unitCents:500,quantity:0}]),0);",
  'console.log("unit checks passed");',
  "",
].join("\n");

interface LocalState {
  labels: string[];
  opened?: string;
  pr?: { number: number; state: string; headRefName: string };
  comments: object[];
  pushes: number;
  created: number;
}

function requireLocal(ok: unknown): asserts ok {
  if (!ok) throw new Error("本地演练仓库、分支或提交不匹配。");
}

// This file is materialized inside the private bin directory. A relative import
// or import.meta.url would resolve to the agent bundle in the signed desktop app.
// The child runs with a clean environment, an absolute Git and file-only transport.
const cli = String.raw`
const {execFileSync} = require("node:child_process");
const {readFileSync,writeFileSync,renameSync,realpathSync} = require("node:fs");
const {dirname,join} = require("node:path");
const [cmd,...args] = process.argv.slice(2);
const [verb,action,ref] = args;
const root = dirname(__dirname);
const origin = join(root,"bare.git");
const file = join(root,"github.json");
const state = JSON.parse(readFileSync(file,"utf8"));
const {repo,site,account} = state;
const host = new URL(site).hostname;
const url = site+"/"+repo;
const opt = flag => args.includes(flag) ? args[args.indexOf(flag)+1] : undefined;
const git = (...argv) => execFileSync("/usr/bin/git",["-c","core.hooksPath=/dev/null",...argv],{encoding:"utf8"});
const check = yes => { if(!yes) throw Error("Unsupported offline GitHub operation"); };
const save = () => {
  writeFileSync(file+".next",JSON.stringify(state),{mode:0o600});
  renameSync(file+".next",file);
};
const emit = v => process.stdout.write(typeof v==="string" ? v : JSON.stringify(v));
const branchOK = name => /^keyline\/issue-42-[0-9a-f]{12}$/.test(name);
const head = branch => {
  check(branchOK(branch));
  return git("--git-dir="+origin,"rev-parse","refs/heads/"+branch).trim();
};
const pull = () => ({...state.pr,headRefOid:head(state.pr.headRefName)});
check(realpathSync(git("rev-parse","--path-format=absolute","--git-common-dir").trim())===join(root,"project",".git"));
if(cmd==="git"){
  if(verb==="remote" && action==="get-url"){
    check(args.at(-1)==="origin" && git(...args).trimEnd()===origin);
    emit(url+".git");
  }else if(verb==="-c" && action==="remote.origin.mirror=false" && ref==="push"){
    check(args.length===7 && args[3]==="--no-follow-tags" && args[4]==="--recurse-submodules=no" && args[5]==="origin");
    check(git("remote","get-url","--push","--all","origin").trimEnd()===origin);
    const match=/^([a-f0-9]{40}):refs\/heads\/(keyline\/issue-42-[a-f0-9]{12})$/.exec(args[6]);
    check(match && (!state.pr || match[2]===state.pr.headRefName) && match[1]===git("rev-parse","HEAD").trim());
    git(...args);
    check(head(match[2])===match[1]);
    state.head = match[1];
    state.pushes++;
    save();
  }else{
    check(["check-ref-format","symbolic-ref","rev-parse","status","ls-remote","merge-base"].includes(verb));
    if(verb==="ls-remote") check(args[2]==="origin" && git("remote","get-url","--all","origin").trimEnd()===origin);
    emit(git(...args));
  }
}else{
  check(cmd==="gh" && state.opened);
  check(verb==="api" ? opt("--hostname")===host :
    (verb==="repo" ? ref===host+"/"+repo : opt("--repo")===host+"/"+repo));
  if(verb==="api" && action==="user") emit(account);
  else if(verb==="repo" && action==="view") emit({nameWithOwner:repo,url});
  else if(verb==="issue" && ref==="42" && action==="view")
    emit({number:42,url:url+"/issues/42",state:"OPEN",labels:state.labels.map(name=>({name}))});
  else if(verb==="issue" && ref==="42" && action==="edit"){
    const add=opt("--add-label").split(",");
    check(add.every(label=>["bug","question"].includes(label)));
    state.labels=[...new Set([...state.labels,...add])];
    save();
    emit(url+"/issues/42");
  }else if(verb==="pr" && action==="list"){
    emit(state.pr && state.pr.headRefName===opt("--head") ? [pull()] : []);
  }else if(verb==="pr" && action==="create" && !state.pr){
    const branch=opt("--head");
    check(head(branch) && opt("--base")==="main" && opt("--body").includes("Fixes #42"));
    state.pr={number:81,url:url+"/pull/81",headRefName:branch,baseRefName:"main",
      author:account,isCrossRepository:false,state:"OPEN",body:opt("--body"),title:opt("--title")};
    state.created++;
    save();
    emit(state.pr.url);
  }else if(verb==="pr" && action==="view" && ref==="81" && state.pr) emit(pull());
  else if(verb==="pr" && action==="checks" && ref==="81" && state.pr) emit([]);
  else if(verb==="api" && action==="repos/"+repo+"/pulls/81/comments" && state.pr) emit([state.comments]);
  else if(verb==="api" && action==="repos/"+repo+"/pulls/81/reviews" && state.pr) emit([[]]);
  else check(false);
}
`;

// A separate read-only stdio service, bound to the private partner only. Its
// result comes from the verified local push, never from the chat prompt.
const reviewServer = String.raw`
const {readFileSync} = require("node:fs");
const tool = {
  name:"pull_status",description:"Read the local pull request and the latest verified push.",
  inputSchema:{type:"object",properties:{},additionalProperties:false},
  annotations:{readOnlyHint:true,destructiveHint:false,openWorldHint:false}
};
require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
  const {id,method,params} = JSON.parse(line);
  if(id===undefined) return;
  const send = obj => console.log(JSON.stringify({jsonrpc:"2.0",id,...obj}));
  if(method==="initialize") return send({result:{
    protocolVersion:params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:"local-review",version:"1"}
  }});
  if(method==="tools/list") return send({result:{tools:[tool]}});
  if(method!=="tools/call" || params?.name!==tool.name || Object.keys(params.arguments??{}).length)
    return send({error:{code:-32602,message:"Only pull_status with empty arguments is available."}});
  const {pr,head} = JSON.parse(readFileSync(process.argv[2],"utf8"));
  const text = JSON.stringify(pr ? {number:pr.number,state:pr.state,head} : null);
  send({result:{content:[{type:"text",text}]}});
});
`;

export function createLocalGitHub(root: string) {
  requireLocal(process.platform !== "win32");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  root = realpathSync(root);
  const cwd = join(root, "project");
  const origin = join(root, "bare.git");
  const searchPath = join(root, "bin");
  requireLocal(!searchPath.includes(delimiter));
  mkdirSync(cwd, { mode: 0o700 });
  mkdirSync(searchPath, { mode: 0o700 });
  const env = {
    HOME: root,
    PATH: "/usr/bin:/bin",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_ALLOW_PROTOCOL: "file",
    GIT_TERMINAL_PROMPT: "0",
  };
  const git = (...args: string[]) =>
    execFileSync("/usr/bin/git", ["-c", "core.hooksPath=/dev/null", ...args], {
      cwd,
      env,
      timeout: 15_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
  git("init", "-b", "main");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.invalid");
  git("config", "commit.gpgSign", "false");
  git("config", "protocol.allow", "never");
  git("config", "protocol.file.allow", "always");
  writeFileSync(join(cwd, "cart.cjs"), initial);
  writeFileSync(join(cwd, "check.cjs"), checks);
  git("add", "cart.cjs", "check.cjs");
  git("commit", "-m", "initial");
  const main = git("rev-parse", "HEAD").toString().trim();
  git("clone", "--bare", "--no-hardlinks", cwd, origin);
  git("remote", "add", "origin", origin);
  const remote = (...args: string[]) => git("--git-dir=" + origin, ...args);

  const file = join(root, "github.json");
  const save = (state: LocalState) => {
    writeFileSync(file + ".next", JSON.stringify({ ...state, repo, site, account }), { mode: 0o600 });
    renameSync(file + ".next", file);
  };
  const read = (): LocalState => JSON.parse(readFileSync(file, "utf8"));
  save({ labels: ["urgent"], comments: [], pushes: 0, created: 0 });
  const service = join(searchPath, "review.cjs");
  writeFileSync(service, reviewServer, { mode: 0o600 });
  const mcp = {
    id: "local-review",
    name: "本地 PR 状态",
    transport: "stdio" as const,
    command: process.execPath,
    args: ["--permission", "--allow-fs-read=" + service, "--allow-fs-read=" + file, service, file],
    enabled: true,
  };
  const script = join(searchPath, "github.cjs");
  writeFileSync(script, cli, { mode: 0o600 });
  const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
  // A direct Node shebang breaks on paths such as "Keyline Dev.app".
  for (const name of ["git", "gh", "node"]) {
    const argv = ["/usr/bin/env", "-i", ...Object.entries(env).map(([k, v]) => k + "=" + v), process.execPath];
    if (name !== "node") argv.push(script, name);
    writeFileSync(join(searchPath, name), "#!/bin/sh\nexec " + argv.map(quote).join(" ") + ' "$@"\n', { mode: 0o700 });
  }

  const baseline = new Date(Date.now() - 86400000).toISOString();
  function issue(number: number, created: string, labels: string[]) {
    return {
      id: 1000 + number,
      number,
      state: "open",
      title: "购物车多件商品合计金额错误",
      body: "cart.cjs 在购物车中有多件同款商品时只加一次单价。单价均为整数分，399 分买 3 件再加 1 件 250 分的商品，预期 1447 分，实际 649 分。数量为零时不收费，未提供数量时按 1 件。请保持现有接口。",
      user: account,
      html_url: site + "/" + repo + "/issues/" + number,
      repository_url: api + "/repos/" + repo,
      url: api + "/repos/" + repo + "/issues/" + number,
      labels: labels.map((name) => ({ name })),
      created_at: created,
      updated_at: created,
    };
  }
  const fetchImpl: typeof fetch = async (input, init) => {
    const req = new Request(input, init);
    const u = new URL(req.url);
    requireLocal(u.origin === site && req.method === "GET");
    req.signal.throwIfAborted();
    if (u.pathname === "/api/v3/user") return Response.json(account);
    requireLocal(u.pathname === "/api/v3/repos/" + repo + "/issues");
    const state = read();
    const items = [issue(41, baseline, ["urgent"])];
    if (state.opened) items.unshift(issue(42, state.opened, state.labels));
    const since = u.searchParams.get("since");
    return Response.json(
      Number(u.searchParams.get("page")) > 1
        ? []
        : items.filter((item) => !since || Date.parse(item.updated_at) >= Date.parse(since)),
    );
  };
  function verifyHead(branch: string, sha: string) {
    requireLocal(/^keyline\/issue-42-[a-f0-9]{12}$/.test(branch) && /^[a-f0-9]{40}$/.test(sha));
    requireLocal(
      remote("rev-parse", "refs/heads/main").toString().trim() === main &&
        git("rev-parse", "refs/heads/main").toString().trim() === main &&
        remote("rev-parse", "refs/heads/" + branch)
          .toString()
          .trim() === sha,
    );
    remote("merge-base", "--is-ancestor", main, sha);
    const range = main + ".." + sha;
    const history = remote("log", "--format=", "--no-renames", "--name-only", "-z", range)
      .toString()
      .split("\0")
      .filter(Boolean);
    requireLocal(
      history.length &&
        history.every((path) => path === "cart.cjs") &&
        !remote("rev-list", "--merges", range).length &&
        remote("diff", "--name-only", main, sha).toString() === "cart.cjs\n" &&
        remote("ls-tree", sha, "cart.cjs").toString().startsWith("100644 blob "),
    );
    return remote("show", sha + ":cart.cjs").toString();
  }
  return {
    cwd,
    origin,
    searchPath,
    fetchImpl,
    mcp,
    read,
    verifyHead,
    endpointConfig: { githubAuthKind: "pat", githubApiBaseUrl: api, githubWebBaseUrl: site },
    addIssue() {
      const state = read();
      requireLocal(!state.opened);
      save({ ...state, opened: new Date().toISOString() });
    },
    requestChanges(head: string) {
      const state = read();
      requireLocal(state.pr?.state === "OPEN");
      verifyHead(state.pr.headRefName, head);
      save({
        ...state,
        comments: [
          {
            id: 82,
            user: account,
            commit_id: head,
            original_commit_id: head,
            path: "cart.cjs",
            line: 1,
            body: feedback,
          },
        ],
      });
    },
    bundle(branch: string) {
      requireLocal(read().pr?.headRefName === branch);
      const ref = "refs/heads/" + branch;
      verifyHead(branch, remote("rev-parse", ref).toString().trim());
      return remote("bundle", "create", "-", "refs/heads/main", ref).toString("base64");
    },
  };
}
