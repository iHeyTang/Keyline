import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, createWriteStream, existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { compareSemver } from "./diagnostics-updater.ts";
import {
  LATEST_LOCAL_SCHEMA_VERSION,
  PRE_MIGRATION_BACKUP_DIR_NAME,
} from "./migrations/index.ts";
import { errorMessage, type HostRuntimeInfo } from "./protocol.ts";

const DEFAULT_OFFICIAL_OTA_ORIGIN = "https://keyline.iheytang.com";
const MAX_UI_ARCHIVE_BYTES = 32 * 1024 * 1024;
const MAX_RUNTIME_ARCHIVE_BYTES = 64 * 1024 * 1024;

export interface OtaBundleItem {
  version: string;
  sha256: string;
  size: number;
  url: string;
  runtimeHash?: string;
  schemaVersion?: number;
}

export interface OtaRemoteManifest {
  manifestVersion: number;
  sequence: number;
  channel: "stable" | "canary";
  releaseId: string;
  commitSha: string;
  publishedAt?: string;
  minHostApiVersion: number;
  requiredHostCapabilities?: string[];
  minNativeVersion?: string;
  latestNativeVersion?: string;
  ui?: OtaBundleItem;
  runtime?: OtaBundleItem;
  web?: { version: string; commitSha?: string };
  notes?: string;
}

export interface OtaCheckResult {
  status:
    | "up_to_date"
    | "staged"
    | "available"
    | "native_upgrade_required"
    | "disabled"
    | "error";
  channel: "stable" | "canary";
  message: string;
  releaseId?: string;
  notes?: string;
  uiOnly?: boolean;
  stagedUiVersion?: string | null;
  stagedRuntimeVersion?: string | null;
  latestUiVersion?: string;
  latestRuntimeVersion?: string;
  latestNativeVersion?: string;
  downloadUrl?: string;
  checkedAt: number;
}

export interface OtaCheckAndStageOptions {
  hostInfo: HostRuntimeInfo;
  dataDir: string;
  dbPath?: string;
  createPreOtaBackup?: (targetSchemaVersion: number) => string | undefined;
  currentRuntimeHash?: string;
  origin?: string;
  autoStage?: boolean;
  fetchImpl?: typeof fetch;
  stageInHost: (payload: {
    manifestRaw: string;
    signature: string;
    keyId?: string;
    uiArchivePath?: string;
    runtimeArchivePath?: string;
    preOtaDbBackupPath?: string;
  }) => Promise<{
    ok: true;
    releaseId: string;
    sequence: number;
    uiOnly: boolean;
    stagedUiVersion?: string | null;
    stagedRuntimeVersion?: string | null;
  }>;
}

function normalizeOtaOrigin(raw?: string): string {
  const value = (raw || process.env.KEYLINE_OTA_ORIGIN || DEFAULT_OFFICIAL_OTA_ORIGIN).trim().replace(/\/+$/, "");
  const parsed = new URL(value);
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error("OTA 服务地址仅支持 http 或 https 协议。");
  }
  return parsed.origin;
}

async function downloadAndHashArchive(
  url: string,
  destPath: string,
  expectedSha256: string,
  expectedSize: number,
  maxBytes: number,
  fetchImpl: typeof fetch,
): Promise<void> {
  if (!/^https?:\/\/\S+$/i.test(url)) {
    throw new Error("热更包下载地址无效。");
  }
  if (!Number.isFinite(expectedSize) || expectedSize <= 0 || expectedSize > maxBytes) {
    throw new Error("热更包大小超出允许范围。");
  }
  const resp = await fetchImpl(url, {
    headers: { Accept: "application/gzip, application/octet-stream" },
    signal: AbortSignal.timeout(90_000),
  });
  if (!resp.ok || !resp.body) {
    throw new Error(`下载热更包失败（HTTP ${resp.status}）。`);
  }
  const hash = createHash("sha256");
  let bytesWritten = 0;
  const out = createWriteStream(destPath, { mode: 0o600 });
  try {
    const reader = Readable.fromWeb(resp.body as unknown as import("node:stream/web").ReadableStream);
    reader.on("data", (chunk: Buffer) => {
      bytesWritten += chunk.byteLength;
      if (bytesWritten > maxBytes) {
        reader.destroy(new Error("热更包下载体积超出安全上限。"));
        return;
      }
      hash.update(chunk);
    });
    await pipeline(reader, out);
    const actualSize = statSync(destPath).size;
    const actualSha = hash.digest("hex");
    if (actualSize !== expectedSize) {
      throw new Error("热更包下载长度与签名清单不匹配。");
    }
    if (actualSha.toLowerCase() !== expectedSha256.trim().toLowerCase()) {
      throw new Error("热更包下载 SHA-256 校验失败。");
    }
  } catch (err) {
    try { rmSync(destPath, { force: true }); } catch { /* ignore */ }
    throw err;
  }
}

export async function checkAndStageOtaUpdate(
  options: OtaCheckAndStageOptions,
): Promise<OtaCheckResult> {
  const checkedAt = Date.now();
  const { hostInfo } = options;
  const channel: "stable" | "canary" = hostInfo.channel === "canary" ? "canary" : "stable";

  if (!hostInfo.otaEnabled) {
    return {
      status: "disabled",
      channel,
      message: "开发版默认关闭线上热更新，使用本地开发预览流程。",
      checkedAt,
    };
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const origin = normalizeOtaOrigin(options.origin);
  const qs = new URLSearchParams({
    channel,
    hostApiVersion: String(hostInfo.hostApiVersion),
    uiVersion: hostInfo.activeUiVersion,
    runtimeVersion: hostInfo.activeRuntimeVersion,
    hostVersion: hostInfo.hostVersion,
    platform: hostInfo.platform,
    arch: hostInfo.arch,
  });

  let resp: Response;
  try {
    resp = await fetchImpl(`${origin}/v1/meta/ota?${qs.toString()}`, {
      headers: {
        Accept: "application/json",
        "User-Agent": `Keyline/${hostInfo.hostVersion}`,
      },
      signal: AbortSignal.timeout(12_000),
    });
  } catch (err) {
    return {
      status: "error",
      channel,
      message: `无法连接热更新服务：${errorMessage(err)}`,
      checkedAt,
    };
  }

  if (resp.status === 404 || resp.status === 204) {
    return {
      status: "up_to_date",
      channel,
      message: "当前已是最新版本。",
      checkedAt,
    };
  }
  if (!resp.ok) {
    return {
      status: "error",
      channel,
      message: `检查热更新失败（HTTP ${resp.status}）。`,
      checkedAt,
    };
  }

  let envelope: {
    ok?: boolean;
    available?: boolean;
    manifestRaw?: string;
    signature?: string;
    keyId?: string;
    manifest?: OtaRemoteManifest;
    nativeUpgradeRequired?: boolean;
    downloadMacUrl?: string;
    downloadWinUrl?: string;
  };
  try {
    envelope = (await resp.json()) as typeof envelope;
  } catch {
    return {
      status: "error",
      channel,
      message: "热更新服务端返回了无效清单格式。",
      checkedAt,
    };
  }

  if (!envelope.manifest || !envelope.manifestRaw) {
    return {
      status: "up_to_date",
      channel,
      message: "当前已是最新版本。",
      checkedAt,
    };
  }

  const manifest = envelope.manifest;
  const signature = (
    resp.headers.get("x-keyline-ota-signature")
    || envelope.signature
    || ""
  ).trim();
  const keyId = (
    resp.headers.get("x-keyline-ota-key-id")
    || envelope.keyId
    || ""
  ).trim() || undefined;

  const missingCap = (manifest.requiredHostCapabilities ?? []).find(
    (cap) => !hostInfo.hostCapabilities.includes(cap),
  );
  const hostTooOld =
    envelope.nativeUpgradeRequired === true
    || manifest.minHostApiVersion > hostInfo.hostApiVersion
    || Boolean(missingCap);

  if (hostTooOld) {
    const downloadUrl = hostInfo.platform === "windows"
      ? (envelope.downloadWinUrl || `${origin}/#download`)
      : (envelope.downloadMacUrl || `${origin}/#download`);
    return {
      status: "native_upgrade_required",
      channel,
      releaseId: manifest.releaseId,
      notes: manifest.notes,
      latestNativeVersion: manifest.latestNativeVersion || manifest.minNativeVersion,
      downloadUrl,
      message: missingCap
        ? `新版本依赖桌面底层能力 ${missingCap}，请下载最新安装包升级。`
        : "新版本需要升级桌面安装包后继续接收热更新。",
      checkedAt,
    };
  }

  if (manifest.sequence <= hostInfo.lastAppliedSequence) {
    return {
      status: "up_to_date",
      channel,
      releaseId: manifest.releaseId,
      message: "当前已是最新版本。",
      checkedAt,
    };
  }

  const needsUi = Boolean(
    manifest.ui
    && compareSemver(manifest.ui.version, hostInfo.activeUiVersion) > 0
    && manifest.ui.version !== hostInfo.pendingUiVersion,
  );
  const needsRuntime = Boolean(
    manifest.runtime
    && compareSemver(manifest.runtime.version, hostInfo.activeRuntimeVersion) > 0
    && manifest.runtime.version !== hostInfo.pendingRuntimeVersion
    && (!manifest.runtime.runtimeHash || manifest.runtime.runtimeHash !== options.currentRuntimeHash),
  );

  if (!needsUi && !needsRuntime) {
    if (hostInfo.pendingUiVersion || hostInfo.pendingRuntimeVersion) {
      return {
        status: "staged",
        channel,
        releaseId: manifest.releaseId,
        notes: manifest.notes,
        uiOnly: Boolean(hostInfo.pendingUiVersion && !hostInfo.pendingRuntimeVersion),
        stagedUiVersion: hostInfo.pendingUiVersion ?? null,
        stagedRuntimeVersion: hostInfo.pendingRuntimeVersion ?? null,
        message: hostInfo.pendingRuntimeVersion
          ? `新版本 v${hostInfo.pendingRuntimeVersion} 已就绪，可立即更新。`
          : `界面新版本 v${hostInfo.pendingUiVersion} 已就绪，点击刷新立即生效。`,
        checkedAt,
      };
    }
    return {
      status: "up_to_date",
      channel,
      releaseId: manifest.releaseId,
      message: "当前已是最新版本。",
      checkedAt,
    };
  }

  if (options.autoStage === false) {
    return {
      status: "available",
      channel,
      releaseId: manifest.releaseId,
      notes: manifest.notes,
      uiOnly: needsUi && !needsRuntime,
      latestUiVersion: manifest.ui?.version,
      latestRuntimeVersion: manifest.runtime?.version,
      message: needsRuntime
        ? `发现热更新版本 v${manifest.runtime!.version}。`
        : `发现界面热更新 v${manifest.ui!.version}。`,
      checkedAt,
    };
  }

  if (!signature) {
    return {
      status: "error",
      channel,
      message: "热更新清单缺少 Ed25519 签名，已拦截。",
      checkedAt,
    };
  }

  const downloadDir = join(options.dataDir, "ota-downloads", manifest.releaseId.replace(/[^a-zA-Z0-9._-]/g, "_"));
  mkdirSync(downloadDir, { recursive: true, mode: 0o700 });
  const tempFiles: string[] = [];

  try {
    let uiArchivePath: string | undefined;
    let runtimeArchivePath: string | undefined;
    let preOtaDbBackupPath: string | undefined;

    if (needsUi && manifest.ui) {
      uiArchivePath = join(downloadDir, "desktop-ui-bundle.tar.gz");
      tempFiles.push(uiArchivePath);
      const assetUrl = manifest.ui.url.startsWith("/") ? `${origin}${manifest.ui.url}` : manifest.ui.url;
      await downloadAndHashArchive(
        assetUrl,
        uiArchivePath,
        manifest.ui.sha256,
        manifest.ui.size,
        MAX_UI_ARCHIVE_BYTES,
        fetchImpl,
      );
    }

    if (needsRuntime && manifest.runtime) {
      runtimeArchivePath = join(downloadDir, "agent-runtime-bundle.tar.gz");
      tempFiles.push(runtimeArchivePath);
      const assetUrl = manifest.runtime.url.startsWith("/")
        ? `${origin}${manifest.runtime.url}`
        : manifest.runtime.url;
      await downloadAndHashArchive(
        assetUrl,
        runtimeArchivePath,
        manifest.runtime.sha256,
        manifest.runtime.size,
        MAX_RUNTIME_ARCHIVE_BYTES,
        fetchImpl,
      );

      const targetSchema = manifest.runtime.schemaVersion ?? LATEST_LOCAL_SCHEMA_VERSION;
      if (targetSchema > LATEST_LOCAL_SCHEMA_VERSION) {
        if (options.createPreOtaBackup) {
          preOtaDbBackupPath = options.createPreOtaBackup(targetSchema);
        } else if (options.dbPath && existsSync(options.dbPath)) {
          const backupDir = join(options.dataDir, PRE_MIGRATION_BACKUP_DIR_NAME);
          mkdirSync(backupDir, { recursive: true, mode: 0o700 });
          const backupPath = join(
            backupDir,
            `agent-pre-v${targetSchema}-from-v${LATEST_LOCAL_SCHEMA_VERSION}-${Date.now()}.sqlite`,
          );
          copyFileSync(options.dbPath, backupPath);
          try { chmodSync(backupPath, 0o600); } catch { /* ignore */ }
          preOtaDbBackupPath = backupPath;
        }
      }
    }

    const staged = await options.stageInHost({
      manifestRaw: envelope.manifestRaw,
      signature,
      ...(keyId ? { keyId } : {}),
      ...(uiArchivePath ? { uiArchivePath } : {}),
      ...(runtimeArchivePath ? { runtimeArchivePath } : {}),
      ...(preOtaDbBackupPath ? { preOtaDbBackupPath } : {}),
    });

    return {
      status: "staged",
      channel,
      releaseId: staged.releaseId,
      notes: manifest.notes,
      uiOnly: staged.uiOnly,
      stagedUiVersion: staged.stagedUiVersion ?? null,
      stagedRuntimeVersion: staged.stagedRuntimeVersion ?? null,
      latestUiVersion: manifest.ui?.version,
      latestRuntimeVersion: manifest.runtime?.version,
      message: staged.uiOnly
        ? `界面热更新 v${staged.stagedUiVersion} 已校验就绪，点击刷新立即生效。`
        : `新版本 v${staged.stagedRuntimeVersion ?? staged.stagedUiVersion} 已校验就绪，点击立即更新。`,
      checkedAt,
    };
  } catch (err) {
    return {
      status: "error",
      channel,
      releaseId: manifest.releaseId,
      message: errorMessage(err),
      checkedAt,
    };
  } finally {
    for (const f of tempFiles) {
      try { rmSync(f, { force: true }); } catch { /* ignore */ }
    }
  }
}
