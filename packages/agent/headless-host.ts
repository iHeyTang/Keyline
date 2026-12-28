import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  randomUUID,
  scryptSync,
} from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { KEYLINE_APP_VERSION } from "./diagnostics-updater.ts";
import type { HostRuntimeInfo } from "./protocol.ts";

export const HEADLESS_SECRET_VAULT_FILENAME = "headless-secrets.enc.json";
export const HEADLESS_MASTER_KEY_FILENAME = ".headless-master.key";

const VAULT_VERSION = 1;
const VAULT_AAD = Buffer.from("keyline-headless-secrets-v1", "utf8");
const AES_KEY_BYTES = 32;
const GCM_IV_BYTES = 12;

interface EncryptedVaultFile {
  v: 1;
  alg: "aes-256-gcm";
  kdf: "raw" | "scrypt";
  salt?: string;
  iv: string;
  tag: string;
  ciphertext: string;
}

interface SecretVaultPayload {
  connectors: Record<string, string>;
  tools: Record<string, Record<string, string>>;
}

export interface EncryptedFileSecretStoreOptions {
  dataDir: string;
  vaultPath?: string;
  keyFilePath?: string;
  masterKey?: string | Buffer;
}

interface ResolvedKeyMaterial {
  rawKey?: Buffer;
  passphrase?: string;
}

function writePrivateAtomic(targetPath: string, content: string): void {
  mkdirSync(dirname(targetPath), { recursive: true, mode: 0o700 });
  const tmpPath = `${targetPath}.tmp.${process.pid}.${randomUUID().slice(0, 8)}`;
  try {
    writeFileSync(tmpPath, content, { encoding: "utf8", mode: 0o600 });
    try {
      chmodSync(tmpPath, 0o600);
    } catch { /* best-effort on non-POSIX */ }
    renameSync(tmpPath, targetPath);
  } catch (err) {
    try { rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
    throw err;
  }
}

function parseMasterKeyMaterial(input: string | Buffer): ResolvedKeyMaterial {
  if (Buffer.isBuffer(input)) {
    if (input.length === AES_KEY_BYTES) return { rawKey: Buffer.from(input) };
    return { passphrase: input.toString("utf8") };
  }
  const trimmed = input.trim();
  if (!trimmed) {
    throw new Error("Keyline 无头密钥不能为空。");
  }
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return { rawKey: Buffer.from(trimmed, "hex") };
  }
  if (trimmed.startsWith("base64:")) {
    const decoded = Buffer.from(trimmed.slice("base64:".length).trim(), "base64");
    if (decoded.length === AES_KEY_BYTES) return { rawKey: decoded };
  }
  return { passphrase: trimmed };
}

function toolScopeKey(slug: string, projectScope?: string): string {
  const cleanSlug = String(slug || "").trim();
  const cleanScope = typeof projectScope === "string" ? projectScope.trim() : "";
  return `${cleanSlug}\u0000${cleanScope}`;
}

function emptyPayload(): SecretVaultPayload {
  return { connectors: {}, tools: {} };
}

/**
 * Pure Node.js AES-256-GCM encrypted file-backed secret store for headless mode.
 * Replaces macOS Keychain / Windows Credential Manager host calls when Keyline
 * runs without a Tauri GUI shell (e.g. Linux server, Docker container, cloud sandbox).
 */
export class EncryptedFileSecretStore {
  readonly vaultPath: string;
  readonly keyFilePath: string;
  private readonly explicitMasterKey?: string | Buffer;
  private cached: SecretVaultPayload | null = null;
  private keyMaterial: ResolvedKeyMaterial | null = null;
  private derivedSalt: Buffer | null = null;
  private derivedKey: Buffer | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(options: EncryptedFileSecretStoreOptions) {
    this.vaultPath = options.vaultPath ?? join(options.dataDir, HEADLESS_SECRET_VAULT_FILENAME);
    this.keyFilePath = options.keyFilePath ?? join(options.dataDir, HEADLESS_MASTER_KEY_FILENAME);
    this.explicitMasterKey = options.masterKey;
  }

  private resolveKeyMaterial(): ResolvedKeyMaterial {
    if (this.keyMaterial) return this.keyMaterial;
    if (this.explicitMasterKey !== undefined) {
      this.keyMaterial = parseMasterKeyMaterial(this.explicitMasterKey);
      return this.keyMaterial;
    }
    const envKey = process.env.KEYLINE_SECRET_KEY?.trim();
    if (envKey) {
      this.keyMaterial = parseMasterKeyMaterial(envKey);
      return this.keyMaterial;
    }
    const envKeyFile = process.env.KEYLINE_SECRET_KEY_FILE?.trim();
    if (envKeyFile) {
      if (!existsSync(envKeyFile)) {
        throw new Error(`找不到 KEYLINE_SECRET_KEY_FILE 指定的密钥文件：${envKeyFile}`);
      }
      this.keyMaterial = parseMasterKeyMaterial(readFileSync(envKeyFile, "utf8"));
      return this.keyMaterial;
    }
    if (existsSync(this.keyFilePath)) {
      this.keyMaterial = parseMasterKeyMaterial(readFileSync(this.keyFilePath, "utf8"));
      return this.keyMaterial;
    }
    const generated = randomBytes(AES_KEY_BYTES).toString("hex");
    writePrivateAtomic(this.keyFilePath, `${generated}\n`);
    this.keyMaterial = { rawKey: Buffer.from(generated, "hex") };
    return this.keyMaterial;
  }

  private getAesKey(saltForScrypt?: Buffer): { key: Buffer; kdf: "raw" | "scrypt"; salt?: Buffer } {
    const material = this.resolveKeyMaterial();
    if (material.rawKey) {
      return { key: material.rawKey, kdf: "raw" };
    }
    const salt = saltForScrypt ?? this.derivedSalt ?? randomBytes(32);
    if (this.derivedKey && this.derivedSalt && this.derivedSalt.equals(salt)) {
      return { key: this.derivedKey, kdf: "scrypt", salt };
    }
    const key = scryptSync(material.passphrase!, salt, AES_KEY_BYTES, { N: 16384, r: 8, p: 1 });
    this.derivedSalt = salt;
    this.derivedKey = key;
    return { key, kdf: "scrypt", salt };
  }

  private loadSync(): SecretVaultPayload {
    if (this.cached) return this.cached;
    if (!existsSync(this.vaultPath)) {
      this.cached = emptyPayload();
      return this.cached;
    }
    let parsed: EncryptedVaultFile;
    try {
      parsed = JSON.parse(readFileSync(this.vaultPath, "utf8")) as EncryptedVaultFile;
    } catch (err) {
      throw new Error(`无头密钥库文件格式损坏（${this.vaultPath}）：${err instanceof Error ? err.message : String(err)}`);
    }
    if (
      !parsed
      || parsed.v !== VAULT_VERSION
      || parsed.alg !== "aes-256-gcm"
      || typeof parsed.iv !== "string"
      || typeof parsed.tag !== "string"
      || typeof parsed.ciphertext !== "string"
    ) {
      throw new Error(`不支持的无头密钥库格式：${this.vaultPath}`);
    }
    const salt = parsed.kdf === "scrypt" && typeof parsed.salt === "string"
      ? Buffer.from(parsed.salt, "base64")
      : undefined;
    const { key } = this.getAesKey(salt);
    try {
      const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(parsed.iv, "base64"));
      decipher.setAAD(VAULT_AAD);
      decipher.setAuthTag(Buffer.from(parsed.tag, "base64"));
      const plain = Buffer.concat([
        decipher.update(Buffer.from(parsed.ciphertext, "base64")),
        decipher.final(),
      ]).toString("utf8");
      const data = JSON.parse(plain) as Partial<SecretVaultPayload>;
      this.cached = {
        connectors: data?.connectors && typeof data.connectors === "object" ? { ...data.connectors } : {},
        tools: data?.tools && typeof data.tools === "object"
          ? Object.fromEntries(
            Object.entries(data.tools).map(([bucket, entries]) => [
              bucket,
              entries && typeof entries === "object" ? { ...entries } : {},
            ]),
          )
          : {},
      };
      return this.cached;
    } catch {
      throw new Error("无法解密无头密钥库，请检查 KEYLINE_SECRET_KEY / KEYLINE_SECRET_KEY_FILE 是否与创建密钥库时一致。");
    }
  }

  private saveSync(data: SecretVaultPayload): void {
    const { key, kdf, salt } = this.getAesKey();
    const iv = randomBytes(GCM_IV_BYTES);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(VAULT_AAD);
    const ciphertext = Buffer.concat([
      cipher.update(Buffer.from(JSON.stringify(data), "utf8")),
      cipher.final(),
    ]);
    const tag = cipher.getAuthTag();
    const envelope: EncryptedVaultFile = {
      v: VAULT_VERSION,
      alg: "aes-256-gcm",
      kdf,
      ...(salt ? { salt: salt.toString("base64") } : {}),
      iv: iv.toString("base64"),
      tag: tag.toString("base64"),
      ciphertext: ciphertext.toString("base64"),
    };
    writePrivateAtomic(this.vaultPath, `${JSON.stringify(envelope, null, 2)}\n`);
    this.cached = data;
  }

  private runSerialized<T>(fn: () => T): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.catch(() => {});
    return next;
  }

  getConnectorSecret(key: string): Promise<string | null> {
    const cleanKey = String(key || "").trim();
    if (!cleanKey) return Promise.resolve(null);
    return this.runSerialized(() => {
      const data = this.loadSync();
      return Object.hasOwn(data.connectors, cleanKey) ? data.connectors[cleanKey] : null;
    });
  }

  setConnectorSecret(key: string, value: string): Promise<void> {
    const cleanKey = String(key || "").trim();
    if (!cleanKey) return Promise.reject(new Error("凭据键名不能为空。"));
    return this.runSerialized(() => {
      const data = this.loadSync();
      data.connectors[cleanKey] = String(value ?? "");
      this.saveSync(data);
    });
  }

  deleteConnectorSecret(key: string): Promise<void> {
    const cleanKey = String(key || "").trim();
    if (!cleanKey) return Promise.resolve();
    return this.runSerialized(() => {
      const data = this.loadSync();
      if (Object.hasOwn(data.connectors, cleanKey)) {
        delete data.connectors[cleanKey];
        this.saveSync(data);
      }
    });
  }

  getToolSecret(slug: string, projectScope: string | undefined, key: string): Promise<string | null> {
    const cleanKey = String(key || "").trim();
    if (!slug.trim() || !cleanKey) return Promise.resolve(null);
    return this.runSerialized(() => {
      const data = this.loadSync();
      const bucket = data.tools[toolScopeKey(slug, projectScope)];
      return bucket && Object.hasOwn(bucket, cleanKey) ? bucket[cleanKey] : null;
    });
  }

  setToolSecret(slug: string, projectScope: string | undefined, key: string, value: string): Promise<void> {
    const cleanSlug = String(slug || "").trim();
    const cleanKey = String(key || "").trim();
    if (!cleanSlug || !cleanKey) return Promise.reject(new Error("小工具凭据参数无效。"));
    return this.runSerialized(() => {
      const data = this.loadSync();
      const scope = toolScopeKey(cleanSlug, projectScope);
      data.tools[scope] = { ...(data.tools[scope] ?? {}), [cleanKey]: String(value ?? "") };
      this.saveSync(data);
    });
  }

  hasToolSecret(slug: string, projectScope: string | undefined, key: string): Promise<boolean> {
    const cleanKey = String(key || "").trim();
    if (!slug.trim() || !cleanKey) return Promise.resolve(false);
    return this.runSerialized(() => {
      const data = this.loadSync();
      const bucket = data.tools[toolScopeKey(slug, projectScope)];
      return Boolean(bucket && Object.hasOwn(bucket, cleanKey));
    });
  }

  listToolSecretKeys(slug: string, projectScope: string | undefined): Promise<string[]> {
    if (!slug.trim()) return Promise.resolve([]);
    return this.runSerialized(() => {
      const data = this.loadSync();
      const bucket = data.tools[toolScopeKey(slug, projectScope)];
      return bucket ? Object.keys(bucket).sort() : [];
    });
  }

  deleteToolSecret(slug: string, projectScope: string | undefined, key: string): Promise<boolean> {
    const cleanKey = String(key || "").trim();
    if (!slug.trim() || !cleanKey) return Promise.resolve(false);
    return this.runSerialized(() => {
      const data = this.loadSync();
      const scope = toolScopeKey(slug, projectScope);
      const bucket = data.tools[scope];
      if (!bucket || !Object.hasOwn(bucket, cleanKey)) return false;
      delete bucket[cleanKey];
      if (Object.keys(bucket).length === 0) delete data.tools[scope];
      this.saveSync(data);
      return true;
    });
  }

  purgeToolSecrets(slug: string, projectScope?: string): Promise<number> {
    const cleanSlug = String(slug || "").trim();
    if (!cleanSlug) return Promise.resolve(0);
    return this.runSerialized(() => {
      const data = this.loadSync();
      let removed = 0;
      if (projectScope !== undefined) {
        const scope = toolScopeKey(cleanSlug, projectScope);
        const bucket = data.tools[scope];
        if (bucket) {
          removed = Object.keys(bucket).length;
          delete data.tools[scope];
        }
      } else {
        const prefix = `${cleanSlug}\u0000`;
        for (const scope of Object.keys(data.tools)) {
          if (!scope.startsWith(prefix)) continue;
          removed += Object.keys(data.tools[scope] ?? {}).length;
          delete data.tools[scope];
        }
      }
      if (removed > 0) this.saveSync(data);
      return removed;
    });
  }
}

export interface HeadlessHostAdapterOptions {
  dataDir: string;
  secretStore?: EncryptedFileSecretStore;
  masterKey?: string | Buffer;
  version?: string;
  onNotify?: (args: Record<string, unknown>) => void;
  onRequestExit?: (opts: { preserveDaemon: boolean; preserveAsyncCommands: boolean }) => void;
}

export interface HeadlessHostAdapter {
  secretStore: EncryptedFileSecretStore;
  hostRuntimeInfo: HostRuntimeInfo;
  hostCall: (method: string, args: object) => Promise<unknown>;
}

export function buildHeadlessHostRuntimeInfo(version = KEYLINE_APP_VERSION): HostRuntimeInfo {
  return {
    hostVersion: version,
    hostApiVersion: 0,
    hostCapabilities: ["headless", "encrypted_file_secrets.v1"],
    embeddedVersion: version,
    activeUiVersion: "headless",
    activeUiSource: "embedded",
    activeUiTrial: false,
    pendingUiVersion: null,
    activeRuntimeVersion: version,
    activeRuntimeSource: "embedded",
    activeRuntimeTrial: false,
    pendingRuntimeVersion: null,
    channel: "stable",
    otaEnabled: false,
    platform: process.platform,
    arch: process.arch,
    bundleId: "dev.keyline.headless",
    lastAppliedSequence: 0,
  };
}

/**
 * Drop-in `hostCall` adapter that completely decouples `AgentEngine` from the
 * Tauri native shell so the L2 runtime can run standalone on any Linux/macOS/Windows server.
 */
export function createHeadlessHostAdapter(options: HeadlessHostAdapterOptions): HeadlessHostAdapter {
  const secretStore = options.secretStore ?? new EncryptedFileSecretStore({
    dataDir: options.dataDir,
    ...(options.masterKey !== undefined ? { masterKey: options.masterKey } : {}),
  });
  const hostRuntimeInfo = buildHeadlessHostRuntimeInfo(options.version);

  const hostCall = async (method: string, rawArgs: object): Promise<unknown> => {
    const args = rawArgs && typeof rawArgs === "object"
      ? (rawArgs as Record<string, unknown>)
      : {};

    switch (method) {
      case "connector.secret_get": {
        const value = await secretStore.getConnectorSecret(String(args.key ?? ""));
        return { value };
      }
      case "connector.secret_set": {
        await secretStore.setConnectorSecret(String(args.key ?? ""), String(args.value ?? ""));
        return { ok: true };
      }
      case "connector.secret_delete": {
        await secretStore.deleteConnectorSecret(String(args.key ?? ""));
        return { ok: true };
      }
      case "tool.secret_get": {
        const value = await secretStore.getToolSecret(
          String(args.slug ?? ""),
          typeof args.projectScope === "string" ? args.projectScope : undefined,
          String(args.key ?? ""),
        );
        return { value };
      }
      case "tool.secret_set": {
        await secretStore.setToolSecret(
          String(args.slug ?? ""),
          typeof args.projectScope === "string" ? args.projectScope : undefined,
          String(args.key ?? ""),
          String(args.value ?? ""),
        );
        return { ok: true };
      }
      case "tool.secret_has": {
        const exists = await secretStore.hasToolSecret(
          String(args.slug ?? ""),
          typeof args.projectScope === "string" ? args.projectScope : undefined,
          String(args.key ?? ""),
        );
        return { exists };
      }
      case "tool.secret_keys": {
        const keys = await secretStore.listToolSecretKeys(
          String(args.slug ?? ""),
          typeof args.projectScope === "string" ? args.projectScope : undefined,
        );
        return { keys };
      }
      case "tool.secret_delete": {
        const deleted = await secretStore.deleteToolSecret(
          String(args.slug ?? ""),
          typeof args.projectScope === "string" ? args.projectScope : undefined,
          String(args.key ?? ""),
        );
        return { deleted };
      }
      case "tool.secret_purge": {
        const removed = await secretStore.purgeToolSecrets(
          String(args.slug ?? ""),
          typeof args.projectScope === "string" ? args.projectScope : undefined,
        );
        return { removed };
      }
      case "ephemeral.secret_purge":
        return { removed: 0 };
      case "connector.ai_connection":
        return null;
      case "connector.notify":
        options.onNotify?.(args);
        return { ok: true, headless: true };
      case "ota.host_info":
        return hostRuntimeInfo;
      case "ota.stage_bundle":
      case "ota.apply_update":
      case "ota.set_channel":
      case "ota.rollback_to_embedded":
        throw new Error("当前运行在无头模式，不支持桌面端热更新，请通过容器镜像或无头运行包升级。");
      case "app.request_exit": {
        const preserveDaemon = args.preserveDaemon === true;
        const preserveAsyncCommands = typeof args.preserveAsyncCommands === "boolean"
          ? args.preserveAsyncCommands
          : !preserveDaemon;
        if (options.onRequestExit) {
          setTimeout(() => {
            options.onRequestExit?.({ preserveDaemon, preserveAsyncCommands });
          }, 25);
        }
        return { ok: true, headless: true, preserveDaemon, preserveAsyncCommands };
      }
      case "app.apply_staged_update":
        throw new Error("当前运行在无头模式，不支持桌面安装包更新，请通过容器镜像或无头运行包升级。");
      default:
        if (method.startsWith("browser_")) {
          throw new Error("当前为无头运行模式，未启用内置桌面 WebView 浏览器。");
        }
        throw new Error(`无头模式不支持宿主调用「${method}」。`);
    }
  };

  return { secretStore, hostRuntimeInfo, hostCall };
}
