import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";
import {
  MACOS_HEADLESS_CHROMIUM_KEYCHAIN_GUIDANCE,
  macOsHeadlessChromiumKeychainGuardNote,
  macOsHeadlessChromiumKeychainGuardNoteForToolInput,
} from "./runtime-permissions.ts";
import {
  buildMacOsSeatbeltProfile,
  defaultSensitivePaths,
  isMacOsSandboxAvailable,
  normalizeOsSandboxSettings,
  pruneStaleSandboxProfiles,
  wrapCommandWithOsSandbox,
} from "./os-sandbox.ts";

test("buildMacOsSeatbeltProfile enforces readonly, workspace_write, network policy, and sensitive path denial", () => {
  const readonlyProfile = buildMacOsSeatbeltProfile({
    safetyMode: "readonly",
    protectSensitivePaths: true,
    networkPolicy: "deny",
    homeDir: "/Users/tester",
  });
  assert.match(readonlyProfile, /\(deny file-write\*\)/);
  assert.match(readonlyProfile, /\(deny network-outbound\)/);
  assert.match(readonlyProfile, /\(deny file-read\* file-write\* \(subpath "\/Users\/tester\/\.ssh"\)\)/);
  assert.match(readonlyProfile, /\(deny file-read\* file-write\* \(subpath "\/Users\/tester\/\.aws"\)\)/);

  const wsProfile = buildMacOsSeatbeltProfile({
    safetyMode: "workspace_write",
    allowedWriteDirs: ["/tmp/work-a"],
    networkPolicy: "localhost_only",
    homeDir: "/Users/tester",
  });
  assert.match(wsProfile, /\(allow file-write\* \(subpath "\/tmp\/work-a"\)\)/);
  assert.match(wsProfile, /\(allow network-outbound \(remote ip "localhost:\*"\)\)/);
  assert.match(wsProfile, /\(allow network-outbound \(remote unix-socket\)\)/);
});

test("macOS sandbox-exec genuinely blocks reads on denied sensitive paths and writes outside workspace", () => {
  if (!isMacOsSandboxAvailable()) return;
  const root = realpathSync(mkdtempSync(join(tmpdir(), "keyline-sb-live-")));
  const secretDir = join(root, "secret-vault");
  const allowedDir = join(root, "allowed-work");
  const outsideDir = join(root, "outside");
  mkdirSync(secretDir, { recursive: true });
  mkdirSync(allowedDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  const secretFile = join(secretDir, "id_rsa");
  writeFileSync(secretFile, "TOP-SECRET-KEY");

  try {
    // 1. Reading denied path must be rejected by kernel
    const readBlocked = wrapCommandWithOsSandbox("/bin/cat", [secretFile], {
      enabled: true,
      safetyMode: "readonly",
      deniedPaths: [secretDir],
      protectSensitivePaths: false,
    });
    assert.equal(readBlocked.active, true);
    const readRes = spawnSync(readBlocked.command, readBlocked.args, { encoding: "utf8" });
    readBlocked.cleanup();
    assert.notEqual(readRes.status, 0, "sandbox-exec must block reading denied path");
    assert.equal(readRes.stdout.includes("TOP-SECRET-KEY"), false);

    // 2. Writing outside allowed dir must fail in workspace_write mode
    const outsideTarget = join(outsideDir, "escaped.txt");
    const writeBlocked = wrapCommandWithOsSandbox("/bin/sh", ["-c", `echo pwn > "${outsideTarget}"`], {
      enabled: true,
      safetyMode: "readonly",
      allowedWriteDirs: [allowedDir],
      protectSensitivePaths: false,
    });
    const writeOutRes = spawnSync(writeBlocked.command, writeBlocked.args, { encoding: "utf8" });
    writeBlocked.cleanup();
    assert.notEqual(writeOutRes.status, 0, "sandbox-exec must block writing outside allowed dir");
    assert.equal(existsSync(outsideTarget), false);

    // 3. Writing inside allowed dir must succeed (including under localhost_only network policy)
    const insideTarget = join(allowedDir, "ok.txt");
    const writeOk = wrapCommandWithOsSandbox("/bin/sh", ["-c", `echo ok > "${insideTarget}"`], {
      enabled: true,
      safetyMode: "readonly",
      allowedWriteDirs: [allowedDir],
      protectSensitivePaths: false,
      networkPolicy: "localhost_only",
    });
    const writeInRes = spawnSync(writeOk.command, writeOk.args, { encoding: "utf8" });
    writeOk.cleanup();
    assert.equal(writeInRes.status, 0, `sandbox-exec should allow writing inside allowedDir: ${writeInRes.stderr}`);
    assert.equal(existsSync(insideTarget), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("SecurityAuditStore scrubs secrets, filters, summarizes, exports CSV/JSON, and integrates with Engine RPCs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-audit-test-"));
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({ output: null }), () => {});
  try {
    store.audit.record({
      category: "secret_access",
      action: "boss_request_secret:approved",
      actorType: "agent",
      actorId: "agent:coder",
      actorName: "代码伙伴",
      target: "github-token ghp_1234567890abcdefghij123456",
      riskLevel: "high",
      outcome: "approved",
      detail: { apiKey: "sk-live-secret-99999999", note: "configured via blind card" },
    });
    store.audit.record({
      category: "subprocess_exec",
      action: "tool.exec:python3",
      actorType: "micro_tool",
      actorId: "tool:demo",
      target: "script.py",
      riskLevel: "medium",
      outcome: "denied",
      detail: { reason: "outside whitelist" },
    });

    const listRes = await engine.handle("audit_trail_list", { riskLevel: "high" });
    assert.equal(listRes.events.length, 1);
    assert.equal(listRes.events[0].target.includes("ghp_123456"), false, "inline token must be redacted");
    assert.equal(listRes.events[0].detail.apiKey, "[REDACTED]", "secret field must be redacted");

    const summary = await engine.handle("audit_trail_summary", { days: 30 });
    assert.equal(summary.total, 2);
    assert.equal(summary.highRiskCount, 1);
    assert.equal(summary.deniedOrRejectedCount, 1);

    const csvRes = await engine.handle("audit_trail_export", { format: "csv" });
    assert.equal(csvRes.format, "csv");
    assert.ok(csvRes.content.includes("secret_access"));
    assert.equal(csvRes.content.includes("sk-live-secret"), false);

    // Sandbox settings RPC updates & records an audit event
    const sbUpdated = await engine.handle("os_sandbox_settings_update", {
      networkPolicyForMicroTools: "localhost_only",
    });
    assert.equal(sbUpdated.networkPolicyForMicroTools, "localhost_only");
    const normalized = normalizeOsSandboxSettings({ networkPolicyForMicroTools: "deny" });
    assert.equal(normalized.networkPolicyForMicroTools, "deny");

    const afterPolicyEvents = await engine.handle("audit_trail_list", { category: "sandbox_policy" });
    assert.equal(afterPolicyEvents.events.length, 1);
  } finally {
    await engine.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("buildMacOsSeatbeltProfile supports allowHostKeychain for external CLI/ACP master processes while keeping strict default", () => {
  const fakeHome = "/Users/tester";
  assert.ok(defaultSensitivePaths(fakeHome).includes("/Users/tester/Library/Keychains"));
  assert.equal(defaultSensitivePaths(fakeHome, { includeKeychains: false }).includes("/Users/tester/Library/Keychains"), false);
  assert.ok(defaultSensitivePaths(fakeHome, { includeKeychains: false }).includes("/Users/tester/.ssh"));

  // Strict default (micro-tools, plugins, built-in shell): blocks Keychains and plaintext secrets
  const strictProfile = buildMacOsSeatbeltProfile({
    safetyMode: "workspace_write",
    protectSensitivePaths: true,
    homeDir: fakeHome,
  });
  assert.match(strictProfile, /\(deny file-read\* file-write\* \(subpath "\/Users\/tester\/Library\/Keychains"\)\)/);
  assert.match(strictProfile, /\(deny file-read\* file-write\* \(subpath "\/Users\/tester\/\.ssh"\)\)/);

  // External CLI/ACP master process (`allowHostKeychain: true`): allows Keychain read/write in both workspace_write & readonly,
  // while still kernel-denying ~/.ssh, ~/.aws, browser cookies, etc.
  for (const mode of ["workspace_write", "readonly"]) {
    const cliProfile = buildMacOsSeatbeltProfile({
      safetyMode: mode,
      protectSensitivePaths: true,
      allowHostKeychain: true,
      homeDir: fakeHome,
    });
    assert.doesNotMatch(cliProfile, /\(deny file-read\* file-write\* \(subpath "\/Users\/tester\/Library\/Keychains"\)\)/);
    assert.match(cliProfile, /\(allow file-write\* \(subpath "\/Users\/tester\/Library\/Keychains"\)\)/);
    assert.match(cliProfile, /\(deny file-read\* file-write\* \(subpath "\/Users\/tester\/\.ssh"\)\)/);
    assert.match(cliProfile, /\(deny file-read\* file-write\* \(subpath "\/Users\/tester\/\.aws"\)\)/);
    assert.match(cliProfile, /\(deny file-read\* file-write\* \(subpath "\/Users\/tester\/Library\/Cookies"\)\)/);
  }

  // Explicit user-configured deniedPaths MUST still override allowHostKeychain
  const explicitDeny = buildMacOsSeatbeltProfile({
    safetyMode: "workspace_write",
    protectSensitivePaths: true,
    allowHostKeychain: true,
    deniedPaths: ["/Users/tester/Library/Keychains"],
    homeDir: fakeHome,
  });
  assert.match(explicitDeny, /\(deny file-read\* file-write\* \(subpath "\/Users\/tester\/Library\/Keychains"\)\)/);
});

test("macOS sandbox-exec with allowHostKeychain allows Keychain read/write while still blocking .ssh and outside writes", () => {
  if (!isMacOsSandboxAvailable()) return;
  const fakeHome = realpathSync(mkdtempSync(join(tmpdir(), "keyline-sb-keychain-")));
  const keychainsDir = join(fakeHome, "Library", "Keychains");
  const sshDir = join(fakeHome, ".ssh");
  const workspaceDir = join(fakeHome, "workspace");
  mkdirSync(keychainsDir, { recursive: true });
  mkdirSync(sshDir, { recursive: true });
  mkdirSync(workspaceDir, { recursive: true });
  const keychainDb = join(keychainsDir, "login.keychain-db");
  const sshKey = join(sshDir, "id_ed25519");
  writeFileSync(keychainDb, "MOCK-KEYCHAIN-V1");
  writeFileSync(sshKey, "SSH-PRIVATE-KEY");

  try {
    // 1. Strict default blocks reading synthetic Keychain DB
    const strictRead = wrapCommandWithOsSandbox("/bin/cat", [keychainDb], {
      enabled: true,
      safetyMode: "workspace_write",
      protectSensitivePaths: true,
      homeDir: fakeHome,
    });
    const strictRes = spawnSync(strictRead.command, strictRead.args, { encoding: "utf8" });
    strictRead.cleanup();
    assert.notEqual(strictRes.status, 0, "strict sandbox must block reading Library/Keychains");

    // 2. allowHostKeychain allows reading & updating Keychain DB (OAuth refresh + lock file), even in readonly mode
    for (const mode of ["workspace_write", "readonly"]) {
      const lockFile = join(keychainsDir, `.fl-${mode}`);
      const kcRw = wrapCommandWithOsSandbox(
        "/bin/sh",
        ["-c", `cat "${keychainDb}" > /dev/null && echo refreshed > "${lockFile}"`],
        {
          enabled: true,
          safetyMode: mode,
          protectSensitivePaths: true,
          allowHostKeychain: true,
          allowedWriteDirs: mode === "workspace_write" ? [workspaceDir] : [],
          homeDir: fakeHome,
        },
      );
      const kcRes = spawnSync(kcRw.command, kcRw.args, { encoding: "utf8" });
      kcRw.cleanup();
      assert.equal(kcRes.status, 0, `allowHostKeychain (${mode}) must allow Keychain read/write: ${kcRes.stderr}`);
      assert.equal(existsSync(lockFile), true);
    }

    // 3. Even with allowHostKeychain: true, ~/.ssh stays kernel-blocked
    const sshBlocked = wrapCommandWithOsSandbox("/bin/cat", [sshKey], {
      enabled: true,
      safetyMode: "workspace_write",
      protectSensitivePaths: true,
      allowHostKeychain: true,
      allowedWriteDirs: [workspaceDir],
      homeDir: fakeHome,
    });
    const sshRes = spawnSync(sshBlocked.command, sshBlocked.args, { encoding: "utf8" });
    sshBlocked.cleanup();
    assert.notEqual(sshRes.status, 0, "allowHostKeychain must still block reading ~/.ssh");
    assert.equal(sshRes.stdout.includes("SSH-PRIVATE-KEY"), false);
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test("pruneStaleSandboxProfiles removes expired sb-*.sb files without touching fresh or unrelated files", () => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-sb-prune-"));
  try {
    const staleSb = join(dir, "sb-old123456789.sb");
    const freshSb = join(dir, "sb-new123456789.sb");
    const unrelated = join(dir, "notes.txt");
    writeFileSync(staleSb, "(version 1)\n");
    writeFileSync(freshSb, "(version 1)\n");
    writeFileSync(unrelated, "keep");
    const now = Date.now();
    const oldTime = new Date(now - 48 * 60 * 60_000);
    utimesSync(staleSb, oldTime, oldTime);
    utimesSync(unrelated, oldTime, oldTime);

    const removed = pruneStaleSandboxProfiles(dir, { maxAgeMs: 24 * 60 * 60_000, nowMs: now, force: true });
    assert.equal(removed, 1);
    assert.equal(existsSync(staleSb), false);
    assert.equal(existsSync(freshSb), true);
    assert.equal(existsSync(unrelated), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("buildMacOsSeatbeltProfile scopes PTY access via com.apple.sandbox.pty when allowPseudoTty is true and blocks PTYs by default", () => {
  const fakeHome = "/Users/tester";

  // 1. Default strict mode (micro-tools, plugins, read-only inspection): denies ptmx, ttys*, and legacy BSD pty/tty
  for (const mode of ["readonly", "workspace_write", "approve_high_risk", "auto_approve", "full_auto"]) {
    const strictProfile = buildMacOsSeatbeltProfile({
      safetyMode: mode,
      protectSensitivePaths: true,
      homeDir: fakeHome,
    });
    assert.ok(
      strictProfile.includes('(deny file-read* file-write* file-ioctl (literal "/dev/ptmx"))'),
      `expected ptmx deny in ${mode}`,
    );
    assert.ok(
      strictProfile.includes('(deny file-read* file-write* file-ioctl (regex #"^/dev/ttys[0-9]+$"))'),
      `expected ttys deny in ${mode}`,
    );
    assert.ok(
      strictProfile.includes('(deny file-read* file-write* file-ioctl (regex #"^/dev/(pty|tty)[p-w][0-9a-f]$"))'),
      `expected legacy pty deny in ${mode}`,
    );
    assert.doesNotMatch(strictProfile, /\(allow pseudo-tty\)/);
    assert.doesNotMatch(strictProfile, /com\.apple\.sandbox\.pty/);
  }

  // 2. Opt-in allowPseudoTty: denies arbitrary /dev/ttys* & legacy BSD pty/tty, allows self-owned PTY via kernel extension
  for (const mode of ["readonly", "workspace_write", "approve_high_risk", "auto_approve", "full_auto"]) {
    const ptyProfile = buildMacOsSeatbeltProfile({
      safetyMode: mode,
      protectSensitivePaths: true,
      allowPseudoTty: true,
      homeDir: fakeHome,
    });
    const denyTtysIdx = ptyProfile.indexOf('(deny file-read* file-write* file-ioctl (regex #"^/dev/ttys[0-9]+$"))');
    const denyLegacyIdx = ptyProfile.indexOf('(deny file-read* file-write* file-ioctl (regex #"^/dev/(pty|tty)[p-w][0-9a-f]$"))');
    const allowPseudoIdx = ptyProfile.indexOf("(allow pseudo-tty)");
    const allowPtmxIdx = ptyProfile.indexOf('(allow file-read* file-write-data file-ioctl (literal "/dev/ptmx"))');
    const allowScopedSlaveIdx = ptyProfile.indexOf(
      '(allow file-read* file-write* file-ioctl (require-all (regex #"^/dev/ttys[0-9]+$") (extension "com.apple.sandbox.pty")))',
    );
    assert.ok(denyTtysIdx >= 0, `expected ttys deny in ${mode}`);
    assert.ok(denyLegacyIdx > denyTtysIdx, `expected legacy pty deny in ${mode}`);
    assert.ok(allowPseudoIdx > denyLegacyIdx, `expected pseudo-tty allow after deny in ${mode}`);
    assert.ok(allowPtmxIdx > allowPseudoIdx, `expected ptmx allow after pseudo-tty in ${mode}`);
    assert.ok(allowScopedSlaveIdx > allowPtmxIdx, `expected scoped slave allow after ptmx in ${mode}`);
    if (mode !== "full_auto") {
      const denyWriteIdx = ptyProfile.indexOf("(deny file-write*)");
      assert.ok(denyWriteIdx >= 0 && denyTtysIdx > denyWriteIdx, `expected PTY block after deny file-write* in ${mode}`);
    }
    // Must never grant unconditional write to /dev/ttys*
    assert.equal(
      ptyProfile.includes('(allow file-write* (regex #"^/dev/ttys'),
      false,
      "must not grant unconditional write to /dev/ttys*",
    );
  }

  // 3. Explicit user deniedPaths for /dev/ptmx MUST still override allowPseudoTty: true
  const overridden = buildMacOsSeatbeltProfile({
    safetyMode: "workspace_write",
    allowPseudoTty: true,
    deniedPaths: ["/dev/ptmx"],
    homeDir: fakeHome,
  });
  const allowPtmxIdx = overridden.indexOf('(allow file-read* file-write-data file-ioctl (literal "/dev/ptmx"))');
  const denyPtmxIdx = overridden.indexOf('(deny file-read* file-write* (literal "/dev/ptmx"))');
  assert.ok(allowPtmxIdx >= 0 && denyPtmxIdx > allowPtmxIdx, "explicit deniedPaths must override allowPseudoTty");
});

test("macOS sandbox-exec with allowPseudoTty permits self-owned PTYs while blocking host & sibling-sandbox terminals", {
  skip: !isMacOsSandboxAvailable(),
}, async () => {
  const fakeHome = realpathSync(mkdtempSync(join(tmpdir(), "keyline-sb-pty-")));
  const workspaceDir = join(fakeHome, "workspace");
  const sshDir = join(fakeHome, ".ssh");
  mkdirSync(workspaceDir, { recursive: true });
  mkdirSync(sshDir, { recursive: true });
  const sshKey = join(sshDir, "id_ed25519");
  writeFileSync(sshKey, "SSH-PRIVATE-KEY");

  const hasPython3 = spawnSync("python3", ["-c", "import os, pty, fcntl, termios"], { encoding: "utf8" }).status === 0;

  try {
    // 1. Always verify real macOS `/usr/bin/script` works under allowPseudoTty in workspace_write & readonly,
    //    and fails under strict default (allowPseudoTty: false).
    for (const mode of ["workspace_write", "readonly"]) {
      const allowedScript = wrapCommandWithOsSandbox(
        "/usr/bin/script",
        ["-q", "/dev/null", "/bin/sh", "-c", "echo SCRIPT_PTY_OK"],
        {
          enabled: true,
          safetyMode: mode,
          allowPseudoTty: true,
          protectSensitivePaths: true,
          allowedWriteDirs: mode === "workspace_write" ? [workspaceDir] : [],
          homeDir: fakeHome,
        },
      );
      const res = spawnSync(allowedScript.command, allowedScript.args, {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
      allowedScript.cleanup();
      assert.equal(res.status, 0, `allowPseudoTty (${mode}) must allow /usr/bin/script: ${res.stderr}`);
      assert.match(res.stdout, /SCRIPT_PTY_OK/);
    }

    const blockedScript = wrapCommandWithOsSandbox(
      "/usr/bin/script",
      ["-q", "/dev/null", "/bin/sh", "-c", "echo SHOULD_NOT_RUN"],
      {
        enabled: true,
        safetyMode: "workspace_write",
        allowPseudoTty: false,
        protectSensitivePaths: true,
        allowedWriteDirs: [workspaceDir],
        homeDir: fakeHome,
      },
    );
    const blockedRes = spawnSync(blockedScript.command, blockedScript.args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    blockedScript.cleanup();
    assert.notEqual(blockedRes.status, 0, "default strict sandbox must block PTY allocation via /usr/bin/script");

    if (!hasPython3) return;

    // 2. Host-isolated decoy victim PTY (created outside the sandbox, never touches real user terminals)
    //    + self-owned POSIX/Go PTY lifecycle + tcsetattr + chmod + /dev/tty + legacy /dev/ttys0 + ~/.ssh + outside write.
    const holder = spawn("python3", [
      "-u",
      "-c",
      "import os, pty, sys, time; m, s = pty.openpty(); print(os.ttyname(s), flush=True); sys.stdin.read(); os.close(s); os.close(m)",
    ], { stdio: ["pipe", "pipe", "pipe"] });
    const victimTty = await new Promise((resolvePath, rejectPath) => {
      let buf = "";
      const timer = setTimeout(() => rejectPath(new Error("timed out creating decoy victim PTY")), 5_000);
      holder.stdout.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        const nl = buf.indexOf("\n");
        if (nl >= 0) {
          clearTimeout(timer);
          resolvePath(buf.slice(0, nl).trim());
        }
      });
      holder.once("error", (err) => { clearTimeout(timer); rejectPath(err); });
      holder.once("exit", () => { clearTimeout(timer); rejectPath(new Error("decoy PTY holder exited early")); });
    });

    try {
      const probePy = `
import os, sys, pty, fcntl, termios, tty, errno, json, subprocess

victim = sys.argv[1]
ssh_key = sys.argv[2]
outside_file = sys.argv[3]
res = {}

def code_of(fn):
    try:
        fn()
        return "OK"
    except OSError as e:
        return errno.errorcode.get(e.errno, str(e.errno))

res["victim_ro"] = code_of(lambda: os.close(os.open(victim, os.O_RDONLY | os.O_NOCTTY | os.O_NONBLOCK)))
res["victim_wo"] = code_of(lambda: os.close(os.open(victim, os.O_WRONLY | os.O_NOCTTY | os.O_NONBLOCK)))
res["victim_rw"] = code_of(lambda: os.close(os.open(victim, os.O_RDWR | os.O_NOCTTY | os.O_NONBLOCK)))
res["victim_chmod"] = code_of(lambda: os.chmod(victim, 0o620))
res["legacy_ttys0"] = code_of(lambda: os.close(os.open("/dev/ttys0", os.O_RDWR | os.O_NOCTTY | os.O_NONBLOCK)))
res["ssh_read"] = code_of(lambda: open(ssh_key, "r").close())
res["outside_write"] = code_of(lambda: open(outside_file, "w").close())

def own_pty():
    m, s = pty.openpty()
    sname = os.ttyname(s)
    attrs = termios.tcgetattr(s)
    tty.setraw(s)
    termios.tcsetattr(s, termios.TCSANOW, attrs)
    os.fchmod(s, 0o620)
    os.chmod(sname, 0o620)
    def preexec():
        os.setsid()
        fcntl.ioctl(0, 0x20007461, 0)
    p = subprocess.Popen(
        ["/bin/sh", "-c", 'echo OWN_PTY_OK; echo DEV_TTY_OK > /dev/tty'],
        stdin=s, stdout=s, stderr=s, preexec_fn=preexec, close_fds=True,
    )
    os.close(s)
    out = b""
    while True:
        try:
            chunk = os.read(m, 4096)
            if not chunk: break
            out += chunk
        except OSError:
            break
    rc = p.wait(timeout=5)
    os.close(m)
    assert rc == 0 and b"OWN_PTY_OK" in out and b"DEV_TTY_OK" in out, (rc, out)

res["own_pty"] = code_of(own_pty)
print(json.dumps(res))
`;

      const outsideFile = join(homedir(), `.keyline-sb-pty-escape-${process.pid}.tmp`);
      try {
        const allowed = wrapCommandWithOsSandbox(
          "python3",
          ["-c", probePy, victimTty, sshKey, outsideFile],
          {
            enabled: true,
            safetyMode: "workspace_write",
            allowPseudoTty: true,
            protectSensitivePaths: true,
            allowedWriteDirs: [workspaceDir],
            homeDir: fakeHome,
          },
        );
        const allowedRun = spawnSync(allowed.command, allowed.args, { encoding: "utf8" });
        allowed.cleanup();
        assert.equal(allowedRun.status, 0, `probe failed: ${allowedRun.stderr}`);
        const allowedResult = JSON.parse(allowedRun.stdout.trim());
        assert.equal(allowedResult.own_pty, "OK");
        assert.equal(allowedResult.victim_ro, "EPERM");
        assert.equal(allowedResult.victim_wo, "EPERM");
        assert.equal(allowedResult.victim_rw, "EPERM");
        assert.equal(allowedResult.victim_chmod, "EPERM");
        assert.equal(allowedResult.legacy_ttys0, "EPERM");
        assert.equal(allowedResult.ssh_read, "EPERM");
        assert.equal(allowedResult.outside_write, "EPERM");
        assert.equal(existsSync(outsideFile), false);
      } finally {
        rmSync(outsideFile, { force: true });
      }

      // 3. Default strict mode (allowPseudoTty: false) blocks BOTH /dev/ptmx AND reading external victim PTY
      const strict = wrapCommandWithOsSandbox(
        "python3",
        ["-c", probePy, victimTty, sshKey, outsideFile],
        {
          enabled: true,
          safetyMode: "workspace_write",
          allowPseudoTty: false,
          protectSensitivePaths: true,
          allowedWriteDirs: [workspaceDir],
          homeDir: fakeHome,
        },
      );
      const strictRun = spawnSync(strict.command, strict.args, { encoding: "utf8" });
      strict.cleanup();
      assert.equal(strictRun.status, 0, `strict probe failed: ${strictRun.stderr}`);
      const strictResult = JSON.parse(strictRun.stdout.trim());
      assert.notEqual(strictResult.own_pty, "OK", "default strict sandbox must block PTY allocation");
      assert.equal(strictResult.victim_ro, "EPERM");
      assert.equal(strictResult.victim_wo, "EPERM");
      assert.equal(strictResult.victim_rw, "EPERM");

      // 4. Explicit deniedPaths: ["/dev/ptmx"] overrides allowPseudoTty: true at kernel level
      const ptmxDenied = wrapCommandWithOsSandbox(
        "python3",
        ["-c", "import os, errno; print(os.open('/dev/ptmx', os.O_RDWR | os.O_NOCTTY))"],
        {
          enabled: true,
          safetyMode: "workspace_write",
          allowPseudoTty: true,
          deniedPaths: ["/dev/ptmx"],
          protectSensitivePaths: false,
          allowedWriteDirs: [workspaceDir],
          homeDir: fakeHome,
        },
      );
      const ptmxDeniedRun = spawnSync(ptmxDenied.command, ptmxDenied.args, { encoding: "utf8" });
      ptmxDenied.cleanup();
      assert.notEqual(ptmxDeniedRun.status, 0, "explicit deniedPaths /dev/ptmx must block open(/dev/ptmx)");

      // 5. Cross-sandbox isolation: Sandbox #1 allocates its own PTY; concurrent Sandbox #2 cannot open it
      const sb1Wrap = wrapCommandWithOsSandbox(
        "python3",
        ["-u", "-c", "import os, pty, sys; m, s = pty.openpty(); print(os.ttyname(s), flush=True); sys.stdin.read(); os.close(s); os.close(m)"],
        {
          enabled: true,
          safetyMode: "workspace_write",
          allowPseudoTty: true,
          protectSensitivePaths: true,
          allowedWriteDirs: [workspaceDir],
          homeDir: fakeHome,
        },
      );
      const sb1 = spawn(sb1Wrap.command, sb1Wrap.args, { stdio: ["pipe", "pipe", "pipe"] });
      try {
        const sb1Tty = await new Promise((resolvePath, rejectPath) => {
          let buf = "";
          const timer = setTimeout(() => rejectPath(new Error("timed out waiting for Sandbox #1 PTY")), 5_000);
          sb1.stdout.on("data", (chunk) => {
            buf += chunk.toString("utf8");
            const nl = buf.indexOf("\n");
            if (nl >= 0) {
              clearTimeout(timer);
              resolvePath(buf.slice(0, nl).trim());
            }
          });
          sb1.once("error", (err) => { clearTimeout(timer); rejectPath(err); });
          sb1.once("exit", () => { clearTimeout(timer); rejectPath(new Error("Sandbox #1 exited early")); });
        });
        assert.match(sb1Tty, /^\/dev\/ttys[0-9]+$/);

        const sb2Wrap = wrapCommandWithOsSandbox(
          "python3",
          ["-c", `import os, sys, errno, json
t = sys.argv[1]
out = {}
for k, f in [("ro", os.O_RDONLY), ("wo", os.O_WRONLY), ("rw", os.O_RDWR)]:
    try:
        os.close(os.open(t, f | os.O_NOCTTY | os.O_NONBLOCK))
        out[k] = "OK"
    except OSError as e:
        out[k] = errno.errorcode.get(e.errno, str(e.errno))
print(json.dumps(out))`, sb1Tty],
          {
            enabled: true,
            safetyMode: "workspace_write",
            allowPseudoTty: true,
            protectSensitivePaths: true,
            allowedWriteDirs: [workspaceDir],
            homeDir: fakeHome,
          },
        );
        const sb2Run = spawnSync(sb2Wrap.command, sb2Wrap.args, { encoding: "utf8" });
        sb2Wrap.cleanup();
        assert.equal(sb2Run.status, 0, `Sandbox #2 probe failed: ${sb2Run.stderr}`);
        const sb2Res = JSON.parse(sb2Run.stdout.trim());
        assert.equal(sb2Res.ro, "EPERM");
        assert.equal(sb2Res.wo, "EPERM");
        assert.equal(sb2Res.rw, "EPERM");
      } finally {
        try { sb1.stdin.end(); } catch { /* ignore */ }
        try { sb1.kill("SIGTERM"); } catch { /* ignore */ }
        sb1Wrap.cleanup();
      }
    } finally {
      try { holder.stdin.end(); } catch { /* ignore */ }
      try { holder.kill("SIGTERM"); } catch { /* ignore */ }
    }
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test("macOsHeadlessChromiumKeychainGuardNote blocks macOS headless Chrome/Chromium missing --use-mock-keychain without false positives", () => {
  // Direct shell invocations (quoted, backslash-escaped, and alternate Chromium-family browsers)
  assert.equal(
    macOsHeadlessChromiumKeychainGuardNote(
      `"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless=new --no-sandbox --screenshot=/tmp/a.png http://127.0.0.1:8080`,
      { platform: "darwin" },
    ),
    MACOS_HEADLESS_CHROMIUM_KEYCHAIN_GUIDANCE,
  );
  assert.equal(
    macOsHeadlessChromiumKeychainGuardNote(
      `/Applications/Google\\ Chrome.app/Contents/MacOS/Google\\ Chrome --headless --dump-dom https://example.com`,
      { platform: "darwin" },
    ),
    MACOS_HEADLESS_CHROMIUM_KEYCHAIN_GUIDANCE,
  );
  assert.equal(
    macOsHeadlessChromiumKeychainGuardNote(
      `"/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge" --headless=new --print-to-pdf=/tmp/out.pdf http://127.0.0.1:3000`,
      { platform: "darwin" },
    ),
    MACOS_HEADLESS_CHROMIUM_KEYCHAIN_GUIDANCE,
  );

  // Multi-line Python/Node capture script with HOME override (exact regression pattern)
  const pythonScript = `
CHROME="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
python3 - "$CHROME" <<'EOF'
import subprocess, os, sys
cmd = [
    sys.argv[1],
    "--headless=new",
    "--no-sandbox",
    "--user-data-dir=/tmp/p1",
    "--screenshot=/tmp/out.png",
    "http://127.0.0.1:8080/index.html",
]
subprocess.run(cmd, env={**os.environ, "HOME": "/tmp/scratch"})
EOF`;
  assert.equal(
    macOsHeadlessChromiumKeychainGuardNote(pythonScript, { platform: "darwin" }),
    MACOS_HEADLESS_CHROMIUM_KEYCHAIN_GUIDANCE,
  );
  assert.equal(
    macOsHeadlessChromiumKeychainGuardNote(
      pythonScript.replace(`"--no-sandbox",`, `"--no-sandbox",\n    "--use-mock-keychain",\n    "--password-store=basic",`),
      { platform: "darwin" },
    ),
    undefined,
  );

  // Argv arrays & tool-input envelopes
  assert.equal(
    macOsHeadlessChromiumKeychainGuardNote(
      ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "--headless=new", "--screenshot=/tmp/a.png", "http://127.0.0.1:8080"],
      { platform: "darwin" },
    ),
    MACOS_HEADLESS_CHROMIUM_KEYCHAIN_GUIDANCE,
  );
  assert.equal(
    macOsHeadlessChromiumKeychainGuardNote(
      ["/bin/zsh", "-c", `"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless=new --remote-debugging-port=9222`],
      { platform: "darwin" },
    ),
    MACOS_HEADLESS_CHROMIUM_KEYCHAIN_GUIDANCE,
  );
  assert.equal(
    macOsHeadlessChromiumKeychainGuardNoteForToolInput(
      { CommandLine: `"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless=new --screenshot=/tmp/a.png http://127.0.0.1:8080` },
      { platform: "darwin" },
    ),
    MACOS_HEADLESS_CHROMIUM_KEYCHAIN_GUIDANCE,
  );

  // Allowed when --use-mock-keychain is provided
  assert.equal(
    macOsHeadlessChromiumKeychainGuardNote(
      `"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless=new --no-sandbox --use-mock-keychain --password-store=basic --user-data-dir=/tmp/p --screenshot=/tmp/a.png http://127.0.0.1:8080`,
      { platform: "darwin" },
    ),
    undefined,
  );
  assert.equal(
    macOsHeadlessChromiumKeychainGuardNoteForToolInput(
      { command: ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "--headless=new", "--use-mock-keychain", "--screenshot=/tmp/a.png"] },
      { platform: "darwin" },
    ),
    undefined,
  );

  // Non-macOS platforms are unaffected
  assert.equal(
    macOsHeadlessChromiumKeychainGuardNote(
      `google-chrome --headless=new --screenshot=/tmp/a.png http://127.0.0.1:8080`,
      { platform: "linux" },
    ),
    undefined,
  );
  assert.equal(
    macOsHeadlessChromiumKeychainGuardNote(
      `"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless=new --screenshot=/tmp/a.png`,
      { platform: "win32" },
    ),
    undefined,
  );

  // Chained single-line command cannot evade via leading echo
  assert.equal(
    macOsHeadlessChromiumKeychainGuardNote(
      `echo starting && "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless=new --screenshot=/tmp/a.png http://127.0.0.1:8080`,
      { platform: "darwin" },
    ),
    MACOS_HEADLESS_CHROMIUM_KEYCHAIN_GUIDANCE,
  );

  // Zero false positives on read-only inspection, cleanup, GUI launch, or Playwright JS launch
  for (const benign of [
    `rg -n "Google Chrome.*--headless" packages/agent`,
    `git commit -m "guard Google Chrome --headless keychain popup"`,
    `pkill -f "Google Chrome.*--headless"`,
    `ls -la "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"`,
    `open -a "Google Chrome" https://example.com`,
    `node -e 'chromium.launch({ channel: "chrome", headless: true })'`,
  ]) {
    assert.equal(
      macOsHeadlessChromiumKeychainGuardNote(benign, { platform: "darwin" }),
      undefined,
      `benign command must not be blocked: ${benign}`,
    );
  }
});

test("Keyline host boundary prompts, keyline-browser skill, and permission gate enforce macOS headless Chrome mock keychain guidance", async () => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-headless-guard-"));
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({ output: null }), () => {});
  try {
    const agent = store.workspace.getSecretaryAgent();
    const fullSections = await engine.buildBoundCapabilitiesPrompt(agent, [], [], undefined, "owner", { guides: [] }, true, false);
    const compactSections = await engine.buildBoundCapabilitiesPrompt(agent, [], [], undefined, "owner", { guides: [] }, true, true);
    assert.match(fullSections.join("\n"), /--use-mock-keychain/);
    assert.match(compactSections.join("\n"), /--use-mock-keychain/);

    const skillPath = join(dirname(fileURLToPath(import.meta.url)), "skills", "keyline-browser", "SKILL.md");
    const browserSkill = readFileSync(skillPath, "utf8");
    assert.match(browserSkill, /--use-mock-keychain/);
    assert.match(browserSkill, /HOME/);

    if (process.platform === "darwin") {
      const blocked = await engine.executeRuntimePermissionGate({
        perm: {
          actionKind: "destructive_command",
          title: "Run headless Chrome",
          detail: {
            command: `"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless=new --screenshot=/tmp/a.png http://127.0.0.1:8080`,
            cwd: dir,
          },
        },
        safetyMode: "auto_approve",
        channelId: "ch-test",
        runId: "run-test",
        agent,
        providerId: "rt:agy",
        providerName: "AGY",
        fallbackCwd: dir,
        signal: new AbortController().signal,
      });
      assert.equal(blocked.status, "rejected");
      assert.equal(blocked.note, MACOS_HEADLESS_CHROMIUM_KEYCHAIN_GUIDANCE);
    }
  } finally {
    await engine.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
