import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { resolveCliPackageInstallPlan, spawnCliInstallJob } from "./cli-package-installer.ts";
import {
  canFailOverManagedNpm, classifyManagedNpmFailure, findManagedNpmCli,
  queryManagedNpmVersion, readManagedNpmSource, redactManagedNpmUrls,
} from "./managed-npm-registry.ts";

test("public registry failover checks the failure host and error class", () => {
  const source = { registry: "https://registry.npmjs.org/", host: "registry.npmjs.org", allowPublicMirror: true, cacheKey: "public" };
  const classify = (code, summary, registry = source) =>
    classifyManagedNpmFailure(JSON.stringify({ error: { code, summary } }), registry);
  const timeout = "network timeout at https://registry.npmjs.org/@fixture%2fcli";
  assert.equal(canFailOverManagedNpm(classify("FETCH_ERROR", timeout)), true);
  assert.equal(canFailOverManagedNpm(classify("ETIMEDOUT", "request to https://cdn.example.com/binary failed")), false);
  assert.equal(canFailOverManagedNpm(classify("ETIMEDOUT", "lifecycle script timed out")), false);
  assert.equal(canFailOverManagedNpm(classify("FETCH_ERROR", "Bad response at https://registry.npmjs.org/")), false);
  assert.equal(classify("E401", timeout).kind, "authentication");
  assert.equal(classify("UNABLE_TO_VERIFY_LEAF_SIGNATURE", timeout).kind, "certificate");
  assert.equal(classify("E404", timeout).kind, "package");
  assert.equal(canFailOverManagedNpm(classify("E401", timeout)), false);
  assert.equal(canFailOverManagedNpm(classify("UNABLE_TO_VERIFY_LEAF_SIGNATURE", timeout)), false);
  assert.equal(redactManagedNpmUrls("request to https://user:password@company.example/private?key=abc"), "request to https://company.example");
});

test("managed lookup and install use enterprise npm config and leave project settings and lockfiles usable", async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "keyline-npm-source-")));
  const npm = findManagedNpmCli();
  assert(npm);
  const events = [];
  const scopedName = "@keyline-fixture/managed-cli";
  const leafName = "keyline-fixture-dependency";
  const version = "1.2.3";
  const pack = (key, name, dependencies) => {
    const path = join(root, key, "package");
    mkdirSync(path, { recursive: true });
    const manifest = { name, version, ...(dependencies ? { dependencies } : {}) };
    writeFileSync(join(path, "package.json"), JSON.stringify(manifest));
    const archivePath = join(root, key + ".tgz");
    execFileSync("tar", ["-czf", archivePath, "-C", join(root, key), "package"]);
    const archive = readFileSync(archivePath);
    return { manifest, archive, integrity: "sha512-" + createHash("sha512").update(archive).digest("base64") };
  };
  const leaf = pack("leaf", leafName);
  const cli = pack("cli", scopedName, { [leafName]: version });
  const server = createServer((request, response) => {
    const [, source, ...parts] = new URL(request.url, "http://test").pathname.split("/");
    const item = decodeURIComponent(parts.join("/"));
    events.push([source, item]);
    if (source === "blocked") return;
    if (item.endsWith(".tgz")) {
      response.end((item === "cli.tgz" ? cli : leaf).archive);
      return;
    }
    const [name, pkg, id] = item === scopedName ? [scopedName, cli, "cli"] : [leafName, leaf, "leaf"];
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify({
      name, "dist-tags": { latest: version },
      versions: { [version]: { ...pkg.manifest, dist: { tarball: `${origin}${source}/${id}.tgz`, integrity: pkg.integrity } } },
    }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}/`;
  const userConfig = join(root, "user.npmrc");
  const globalConfig = join(root, "global.npmrc");
  writeFileSync(userConfig, `registry=${origin}company/\n@keyline-fixture:registry=${origin}scope/\n`);
  writeFileSync(globalConfig, "");
  const settings = {
    NPM_CONFIG_USERCONFIG: userConfig, NPM_CONFIG_GLOBALCONFIG: globalConfig,
    NPM_CONFIG_CACHE: join(root, "agent-cache"), NPM_CONFIG_FETCH_RETRIES: "0", NPM_CONFIG_FETCH_TIMEOUT: "350",
    NO_PROXY: "127.0.0.1",
  };
  const old = Object.fromEntries(Object.keys(settings).map(key => [key, process.env[key]]));
  Object.assign(process.env, settings);
  t.after(() => {
    for (const [key, value] of Object.entries(old)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    server.closeAllConnections();
    server.close();
    rmSync(root, { recursive: true, force: true });
  });
  const directory = join(root, "managed");
  const plan = await resolveCliPackageInstallPlan({
    manager: "npm", packageName: scopedName, npmMode: "isolated_prefix", managedPrefixDir: directory,
  });
  const source = await readManagedNpmSource(directory, scopedName);
  assert.equal(source.registry, origin + "scope/");
  assert.equal(source.allowPublicMirror, false);
  assert.deepEqual(await queryManagedNpmVersion(directory, scopedName), { version });
  const makeJob = jobId => ({ jobId, commandLine: plan.commandLine, status: "running", logs: [], startedAt: Date.now() });
  const waitUntil = async check => {
    const deadline = Date.now() + 10_000;
    while (!check() && Date.now() < deadline) await delay(40);
    assert(check(), "expected npm job to reach the requested state");
  };
  const lockPath = join(directory, "package-lock.json");
  const verification = Promise.withResolvers();
  t.after(() => verification.resolve());
  let verifying = false;
  const handle = spawnCliInstallJob({
    record: makeJob("install"), plan,
    onVerifyAfterExit: async () => {
      verifying = true;
      await verification.promise;
      return { ok: true };
    },
  });
  await waitUntil(() => verifying || handle.record.status !== "running");
  assert(verifying, [handle.record.error, ...handle.record.logs].join("\n"));
  const enterpriseLock = readFileSync(lockPath, "utf8");
  assert.match(enterpriseLock, /scope\/cli\.tgz/);

  let queuedVerification = false;
  const queued = spawnCliInstallJob({
    record: makeJob("queued"), plan,
    onVerifyAfterExit: async () => {
      queuedVerification = true;
      return { ok: true };
    },
  });
  assert.match(queued.snapshot().logs.join("\n"), /等待同一目录/);
  assert.equal(queued.cancel().status, "cancelled");
  verification.resolve();
  await waitUntil(() => handle.record.status !== "running");
  const result = handle.snapshot();
  assert.equal(result.status, "succeeded", [result.error, ...result.logs].join("\n"));
  for (const event of [["scope", scopedName], ["scope", "cli.tgz"], ["company", leafName], ["company", "leaf.tgz"]]) {
    assert(events.some(actual => actual.join("/") === event.join("/")), JSON.stringify(events));
  }

  assert.equal(readFileSync(lockPath, "utf8"), enterpriseLock);
  assert.equal(queuedVerification, false);

  const retryFixture = join(root, "retry-fixture");
  mkdirSync(retryFixture);
  writeFileSync(join(retryFixture, "package.json"), '{"name":"retry-fixture","private":true}');
  writeFileSync(join(retryFixture, ".npmrc"), `registry=${origin}blocked/\n`);
  const params = ["--prefix", retryFixture, "install", leafName, "--no-audit", "--no-fund", "--json"];
  const run = async (args, cache) => {
    const step = spawn(process.execPath, [npm, ...args], {
      cwd: retryFixture, env: { ...process.env, NPM_CONFIG_CACHE: join(root, cache) },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    step.stdout.on("data", chunk => stdout += chunk);
    step.stderr.resume();
    const [exit] = await once(step, "close");
    return { exit, stdout };
  };
  const blocked = await run(params, "blocked-cache");
  assert.notEqual(blocked.exit, 0);
  assert.equal(classifyManagedNpmFailure(blocked.stdout).kind, "network");
  const mirror = await run([...params, `--registry=${origin}mirror/`, "--omit-lockfile-registry-resolved"], "mirror-cache");
  assert.equal(mirror.exit, 0, mirror.stdout);
  const lock = JSON.parse(readFileSync(join(retryFixture, "package-lock.json"), "utf8"));
  assert.equal(lock.packages[`node_modules/${leafName}`].version, version);
  assert.equal(lock.packages[`node_modules/${leafName}`].integrity, leaf.integrity);
  assert.equal(lock.packages[`node_modules/${leafName}`].resolved, undefined);
  rmSync(join(retryFixture, "node_modules"), { recursive: true, force: true });
  writeFileSync(join(retryFixture, ".npmrc"), `registry=${origin}restored/\n`);
  assert.equal((await run(params, "restored-cache")).exit, 0);
  assert(events.some(([source, item]) => source === "restored" && item === "leaf.tgz"));
  const project = join(root, "project");
  mkdirSync(project);
  writeFileSync(join(project, ".npmrc"), `registry=${origin}project/\n`);
  const projectConfig = await run(["--prefix", project, "config", "get", "registry"], "project-cache");
  assert.equal(projectConfig.exit, 0);
  assert.equal(projectConfig.stdout.trim(), origin + "project/");
});

test("managed install probes public registries and completes failover in one job", async t => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "keyline-npm-failover-")));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const requested = join(directory, "requests.jsonl");
  const modeFile = join(directory, "mode");
  const npm = join(directory, "npm.mjs");
  const publicRegistry = "https://registry.npmjs.org/";
  const mirror = "https://registry.npmmirror.com/";
  const backup = "https://mirrors.huaweicloud.com/repository/npm/";
  writeFileSync(npm, `
    import { appendFileSync, readFileSync } from 'node:fs';
    import { setTimeout as delay } from 'node:timers/promises';
    const mode = readFileSync(${JSON.stringify(modeFile)}, 'utf8');
    const args = process.argv.slice(2);
    const configured = mode === 'enterprise' ? 'https://packages.company.test/npm/' : ${JSON.stringify(publicRegistry)};
    const registry = args.find(arg => arg.startsWith('--registry='))?.slice(11) ?? configured;
    if (args.includes('config')) {
      if (args.includes('get')) console.log(configured);
      else if (mode === 'authenticated') console.log('//registry.npmjs.org/:_authToken = (protected)');
    } else if (args.includes('view')) {
      appendFileSync(${JSON.stringify(requested)}, JSON.stringify({ action: 'view', registry }) + '\\n');
      if (mode === 'offline' && registry === ${JSON.stringify(publicRegistry)}) process.exit(1);
      if (registry === ${JSON.stringify(backup)}) await delay(150);
      console.log(JSON.stringify({ version: '1.2.3', 'dist.integrity': 'sha512-fixture' }));
    } else {
      appendFileSync(${JSON.stringify(requested)}, JSON.stringify({ action: 'install', registry, args }) + '\\n');
      if (mode === 'failover' && registry !== ${JSON.stringify(backup)}) {
        console.log(JSON.stringify({ error: { code: 'ETIMEDOUT', summary: 'request to ' + registry + 'fixture failed' } }));
        process.exit(1);
      }
    }
  `);
  const plan = {
    executable: process.execPath, args: [npm, "install", "fixture@latest"], manager: "npm",
    installScope: "managed", commandLine: "npm install fixture@latest",
    managedNpm: { cli: npm, prefix: directory, packageName: "fixture" },
  };

  const run = async mode => {
    writeFileSync(modeFile, mode);
    writeFileSync(requested, "");
    const record = { jobId: mode, commandLine: plan.commandLine, status: "running", logs: [], startedAt: Date.now() };
    let verifications = 0;
    const handle = spawnCliInstallJob({
      record, plan, onVerifyAfterExit: async () => {
        verifications++;
        return { ok: true };
      },
    });
    const deadline = Date.now() + 10_000;
    while (handle.record.status === "running" && Date.now() < deadline) await delay(40);
    assert.equal(handle.record.status, "succeeded", [handle.record.error, ...handle.record.logs].join("\n"));
    assert.equal(handle.record.jobId, mode);
    assert.equal(handle.record.npmFailure, undefined);
    assert.equal(verifications, 1);
    return readFileSync(requested, "utf8").trim().split("\n").map(line => JSON.parse(line));
  };
  const failover = await run("failover");
  assert.deepEqual(new Set(failover.slice(0, 3).map(event => event.registry)), new Set([publicRegistry, mirror, backup]));
  assert(failover.slice(0, 3).every(event => event.action === "view"));
  const attempts = failover.slice(3);
  assert.deepEqual(attempts.map(event => event.registry), [publicRegistry, mirror, backup]);
  assert(attempts.every(event => event.args.includes("fixture@1.2.3")));
  assert.equal(attempts[0].args.includes("--omit-lockfile-registry-resolved"), false);
  assert(attempts.slice(1).every(event => event.args.includes("--omit-lockfile-registry-resolved")));
  assert.deepEqual((await run("offline")).filter(event => event.action === "install").map(event => event.registry), [mirror]);
  assert.deepEqual((await run("restored")).filter(event => event.action === "install").map(event => event.registry), [publicRegistry]);
  for (const [mode, registry] of [["enterprise", "https://packages.company.test/npm/"], ["authenticated", publicRegistry]]) {
    const events = await run(mode);
    assert.deepEqual(events.map(event => [event.action, event.registry]), [["install", registry]]);
  }
});
