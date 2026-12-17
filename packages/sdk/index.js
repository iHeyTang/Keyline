export const KEYLINE_CHANNEL = "keyline-extension-v1";

const CONNECTION_TIMEOUT_MS = 8_000;
const HANDSHAKE_RETRY_MS = 250;
const REQUEST_TIMEOUT_MS = 12_000;
const AI_TIMEOUT_MS = 120_000;
const MAX_IMAGE_BYTES = 64 * 1024 * 1024;
const MAX_EXPORT_BYTES = 96 * 1024 * 1024;
const MAX_EXPORT_NAME_LENGTH = 256;
const HOSTS_TIMEOUT_MS = 25_000;
const UTILITY_STATUS_TIMEOUT_MS = 15_000;
const UTILITY_INSTALL_TIMEOUT_MS = 90_000;
const UTILITY_READ_TIMEOUT_MS = 5 * 60_000;
const MOLE_PREVIEW_TIMEOUT_MS = 15 * 60_000;
const UTILITY_CHANGE_TIMEOUT_MS = 30 * 60_000;
const RECORD_TRANSFER_TIMEOUT_MS = 120_000;
const MAX_ATTACHMENT_BYTES = 96 * 1024 * 1024;
const RECORD_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const RECORD_KEY_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const isAppearance = (value) => value === "light" || value === "dark";
const normalizeLocale = (value) => {
  if (typeof value !== "string") return undefined;
  const lower = value.trim().toLowerCase();
  if (!lower) return undefined;
  if (lower === "en" || lower.startsWith("en-") || lower.startsWith("en_")) return "en-US";
  if (lower === "zh" || lower.startsWith("zh-") || lower.startsWith("zh_")) return "zh-CN";
  return undefined;
};
const isRecordId = (value) => typeof value === "string" && RECORD_ID_PATTERN.test(value);
const isAttachmentKey = (value) => typeof value === "string" && RECORD_KEY_PATTERN.test(value);

function isStoredRecord(value) {
  return isRecord(value) && isRecordId(value.id) && Number.isSafeInteger(value.createdAt) && value.createdAt >= 0
    && Object.hasOwn(value, "metadata");
}

function isSearchContext(value) {
  return isRecord(value)
    && typeof value.query === "string"
    && (value.image === undefined
      || (value.image instanceof File && value.image.size > 0 && value.image.type.startsWith("image/")));
}

function isLaunch(value) {
  return isRecord(value)
    && (value.layout === "comparison" || value.layout === "result")
    && (value.input === undefined || typeof value.input === "string")
    && (value.context === undefined || isRecord(value.context))
    && (value.searchContext === undefined || isSearchContext(value.searchContext))
    && (value.primaryLanguage === undefined || typeof value.primaryLanguage === "string")
    && (value.locale === undefined || typeof value.locale === "string")
    && isAppearance(value.appearance);
}

function createClient() {
  const frame = typeof window !== "undefined" && window.parent !== window ? window : undefined;
  const params = new URLSearchParams(frame?.location.hash.slice(1));
  const token = params.get("token");
  const surface = params.get("surface");
  const available = Boolean(frame && token && surface === "body");
  const requests = new Map();
  const recordListeners = new Set();
  const localeListeners = new Set();
  const moleMonitorListeners = new Map();
  let connection;
  let acceptLaunch;
  let launch;
  let currentLocale = normalizeLocale(typeof document !== "undefined" ? document.documentElement.lang : undefined)
    || normalizeLocale(typeof navigator !== "undefined" ? navigator.language : undefined)
    || "zh-CN";
  let nextRequestId = 0;
  let captureHandler;

  function post(type, fields) {
    frame.parent.postMessage({ channel: KEYLINE_CHANNEL, token, type, ...fields }, "*");
  }

  function requireLaunch() {
    if (!launch) throw new Error("Await keyline.ready() before using the Keyline SDK.");
  }

  function applyAppearance(appearance) {
    frame.document.documentElement.dataset.keylineAppearance = appearance;
  }

  function applyLocale(rawLocale) {
    const next = normalizeLocale(rawLocale);
    if (!next) return;
    if (frame?.document?.documentElement) {
      frame.document.documentElement.lang = next;
      frame.document.documentElement.dataset.keylineLocale = next;
    }
    if (next !== currentLocale) {
      currentLocale = next;
      for (const listener of localeListeners) {
        try { listener(currentLocale); } catch { /* ignore listener errors */ }
      }
    }
  }

  function handleMessage(event) {
    const message = event.data;
    if (event.source !== frame.parent || !isRecord(message)
      || message.channel !== KEYLINE_CHANNEL || message.token !== token) return;

    if (message.type === "init" && acceptLaunch && isLaunch(message.launch)) {
      acceptLaunch(message.launch);
      return;
    }
    if (!launch) return;

    switch (message.type) {
      case "response": {
        const request = requests.get(message.id);
        if (!request || typeof message.ok !== "boolean") return;
        requests.delete(message.id);
        clearTimeout(request.timeout);
        if (message.ok) request.resolve(message.value);
        else request.reject(new Error(typeof message.error === "string" ? message.error : "Keyline rejected the request."));
        break;
      }
      case "mole-progress": {
        const request = requests.get(message.id);
        if (typeof message.line === "string") request?.onProgress?.(message.line);
        break;
      }
      case "records-changed":
        for (const listener of recordListeners) listener();
        break;
      case "mole-monitor": {
        const listener = moleMonitorListeners.get(message.id);
        if (listener && isRecord(message.update)) listener(message.update);
        break;
      }
      case "appearance":
        if (isAppearance(message.appearance)) applyAppearance(message.appearance);
        break;
      case "locale":
        if (typeof message.locale === "string") applyLocale(message.locale);
        break;
      case "capture": {
        if (!Number.isSafeInteger(message.id)) break;
        const id = message.id;
        Promise.resolve().then(() => captureHandler?.()).then(
          (value) => post("capture-response", { id, ok: true, value }),
        ).catch(() => post("capture-response", { id, ok: false }));
        break;
      }
    }
  }

  function ready() {
    if (!available) return Promise.reject(new Error("Open this extension view inside Keyline."));
    if (connection) return connection;

    connection = new Promise((resolve, reject) => {
      const announce = () => post("ready");
      const retry = setInterval(announce, HANDSHAKE_RETRY_MS);
      const timeout = setTimeout(() => {
        clearInterval(retry);
        acceptLaunch = undefined;
        connection = undefined;
        reject(new Error("The extension view did not connect to Keyline."));
      }, CONNECTION_TIMEOUT_MS);
      acceptLaunch = (data) => {
        clearInterval(retry);
        clearTimeout(timeout);
        acceptLaunch = undefined;
        launch = Object.freeze({ ...data, surface });
        applyAppearance(launch.appearance);
        applyLocale(launch.locale || launch.primaryLanguage);
        if (captureHandler) post("capture-handler", { available: true });
        resolve(launch);
      };
      announce();
    });
    return connection;
  }

  async function request(method, args, timeoutMs, onProgress) {
    await ready();
    const id = ++nextRequestId;
    return new Promise((resolve, reject) => {
      const timeout = timeoutMs === undefined ? undefined : setTimeout(() => {
        requests.delete(id);
        reject(new Error(`Keyline did not respond to ${method}.`));
      }, timeoutMs);
      requests.set(id, { resolve, reject, timeout, onProgress });
      try {
        post("request", { id, method, args, progress: typeof onProgress === "function" });
      } catch (error) {
        requests.delete(id);
        clearTimeout(timeout);
        reject(error);
      }
    });
  }

  function watchMoleStatus(listener) {
    requireLaunch();
    if (typeof listener !== "function") {
      throw new TypeError("Mole status needs a listener in the extension body.");
    }
    const id = ++nextRequestId;
    moleMonitorListeners.set(id, listener);
    post("mole-monitor-start", { id });
    return () => {
      if (moleMonitorListeners.delete(id)) post("mole-monitor-stop", { id });
    };
  }

  async function writeText(text, options) {
    if (typeof text !== "string") throw new TypeError("clipboard.writeText requires a string.");
    const preventCapture = options?.capture === false ? true : undefined;
    await request("clipboard.writeText", { text, preventCapture }, REQUEST_TIMEOUT_MS);
  }

  async function writeImage(image, options) {
    if (!(image instanceof Blob) || image.type !== "image/png" || !image.size || image.size > MAX_IMAGE_BYTES) {
      throw new TypeError("clipboard.writeImage requires a nonempty PNG Blob up to 64 MiB.");
    }
    const preventCapture = options?.capture === false ? true : undefined;
    await request("clipboard.writeImage", { image, preventCapture }, RECORD_TRANSFER_TIMEOUT_MS);
  }

  async function captureStatus() {
    const enabled = await request("clipboard.captureStatus", undefined, REQUEST_TIMEOUT_MS);
    if (typeof enabled !== "boolean") throw new Error("Keyline returned an invalid clipboard capture status.");
    return enabled;
  }

  async function setCaptureEnabled(enabled) {
    if (typeof enabled !== "boolean") throw new TypeError("clipboard.setCaptureEnabled requires a boolean.");
    await request("clipboard.setCaptureEnabled", { enabled }, REQUEST_TIMEOUT_MS);
  }

  async function generateText(input) {
    if (!isRecord(input) || typeof input.system !== "string" || typeof input.prompt !== "string"
      || (input.configurationKey !== undefined && typeof input.configurationKey !== "string")) {
      throw new TypeError("ai.generateText requires a system prompt and a text prompt.");
    }
    const { system, prompt, configurationKey } = input;
    const text = await request("ai.generateText", { system, prompt, configurationKey }, AI_TIMEOUT_MS);
    if (typeof text !== "string") throw new Error("Keyline returned an invalid AI result.");
    return text;
  }

  async function getConfigurationKey() {
    const value = await request("ai.getConfigurationKey", undefined, REQUEST_TIMEOUT_MS);
    if (typeof value !== "string") throw new Error("Keyline returned an invalid AI configuration key.");
    return value;
  }

  async function save(name, data) {
    if (typeof name !== "string" || name.length > MAX_EXPORT_NAME_LENGTH || !(data instanceof Blob)) {
      throw new TypeError("files.save requires a filename of up to 256 characters and a Blob.");
    }
    if (data.size > MAX_EXPORT_BYTES) throw new RangeError("The file exceeds the 96 MiB export limit.");
    const saved = await request("files.save", { name, data });
    if (typeof saved !== "boolean") throw new Error("Keyline returned an invalid files.save result.");
    return saved;
  }

  async function createRecord(metadata, files) {
    if (!Array.isArray(files)) throw new TypeError("records.create requires an array of attachments.");
    const keys = new Set();
    const attachments = Array.from(files, (file) => {
      if (!isRecord(file) || !isAttachmentKey(file.key) || !(file.data instanceof Blob)) {
        throw new TypeError("Each record attachment requires an ASCII key (A–Z, a–z, 0–9, _ or -), up to 64 characters, and a Blob.");
      }
      if (file.data.size > MAX_ATTACHMENT_BYTES) throw new RangeError("A record attachment exceeds 96 MiB.");
      if (keys.has(file.key)) throw new TypeError("Record attachment keys must be unique.");
      keys.add(file.key);
      return { key: file.key, data: file.data };
    });
    const recordId = await request("records.begin", { metadata }, REQUEST_TIMEOUT_MS);
    if (!isRecordId(recordId)) throw new Error("Keyline returned an invalid record ID.");

    try {
      for (const attachment of attachments) {
        await request("records.write", { recordId, ...attachment }, RECORD_TRANSFER_TIMEOUT_MS);
      }
      await request("records.commit", { recordId }, REQUEST_TIMEOUT_MS);
      return recordId;
    } catch (error) {
      try {
        await request("records.abort", { recordId }, REQUEST_TIMEOUT_MS);
      } catch {
        // Preserve the error that caused the transaction to fail.
      }
      throw error;
    }
  }

  async function listRecords() {
    const records = await request("records.list", undefined, REQUEST_TIMEOUT_MS);
    if (!Array.isArray(records) || !records.every(isStoredRecord)) {
      throw new Error("Keyline returned an invalid record list.");
    }
    return records;
  }

  async function readRecord(recordId, key) {
    if (!isRecordId(recordId) || !isAttachmentKey(key)) throw new TypeError("records.read requires a valid record ID and attachment key.");
    const bytes = await request("records.read", { recordId, key }, RECORD_TRANSFER_TIMEOUT_MS);
    if (!(bytes instanceof ArrayBuffer)) throw new Error("Keyline returned an invalid record attachment.");
    return bytes;
  }

  async function deleteRecord(recordId) {
    if (!isRecordId(recordId)) throw new TypeError("records.delete requires a valid record ID.");
    await request("records.delete", { recordId }, REQUEST_TIMEOUT_MS);
  }

  if (available) {
    frame.addEventListener("message", handleMessage);
    frame.addEventListener("keydown", (event) => {
      if (!launch || event.key !== "Escape" || event.repeat || event.isComposing || event.keyCode === 229) return;
      // Give the extension a chance to handle Escape in a local control first.
      setTimeout(() => { if (!event.defaultPrevented) post("back"); }, 0);
    });
  }

  return {
    ready,
    getLocale() {
      return currentLocale;
    },
    onLocaleChange(listener) {
      if (typeof listener !== "function") throw new TypeError("onLocaleChange requires a listener.");
      localeListeners.add(listener);
      return () => { localeListeners.delete(listener); };
    },
    commands: {
      async run(commandId, args = {}) {
        if (typeof commandId !== "string" || !/^[a-z][a-z0-9_]{0,31}$/.test(commandId) || !isRecord(args)) {
          throw new TypeError("commands.run requires a command ID and an arguments object.");
        }
        const result = await request("commands.run", { commandId, arguments: args }, AI_TIMEOUT_MS);
        if (!isRecord(result) || !Object.hasOwn(result, "output")) {
          throw new Error("Keyline returned an invalid command result.");
        }
        if (Array.isArray(result.artifacts)) {
          result.artifacts = result.artifacts.map(({ base64, ...artifact }) => typeof base64 === "string"
            ? { ...artifact, data: new Blob([Uint8Array.from(atob(base64), (character) => character.charCodeAt(0))], { type: artifact.mimeType }) }
            : artifact);
        }
        return result;
      },
    },
    clipboard: { writeText, writeImage, captureStatus, setCaptureEnabled },
    ai: { generateText, getConfigurationKey },
    screen: {
      async pickColor() {
        const value = await request("screen.pickColor");
        if (value !== null && (typeof value !== "string" || !/^#[a-f0-9]{6}$/i.test(value))) {
          throw new Error("Keyline returned an invalid screen color.");
        }
        return value;
      },
    },
    files: { save },
    hosts: {
      status: () => request("hosts.status", undefined, HOSTS_TIMEOUT_MS),
      requestAuthorization: () => request("hosts.requestAuthorization", undefined, HOSTS_TIMEOUT_MS),
      openSettings: () => request("hosts.openSettings", undefined, REQUEST_TIMEOUT_MS),
      apply: ({ expected, content }) => request("hosts.apply", { expected, content }),
      restore: ({ expected }) => request("hosts.restore", { expected }),
    },
    mole: {
      status: () => request("mole.status", undefined, UTILITY_STATUS_TIMEOUT_MS),
      cleanupState: () => request("mole.cleanupState", undefined, UTILITY_STATUS_TIMEOUT_MS),
      taskInventory: ({ task, refresh }, onProgress) => request("mole.taskInventory", { task, refresh }, MOLE_PREVIEW_TIMEOUT_MS, onProgress),
      taskPreview: ({ task, target }, onProgress) => request("mole.taskPreview", { task, target }, MOLE_PREVIEW_TIMEOUT_MS, onProgress),
      taskApply: ({ token }) => request("mole.taskApply", { token }, UTILITY_CHANGE_TIMEOUT_MS),
      install: () => request("mole.install", undefined, UTILITY_INSTALL_TIMEOUT_MS),
      preview: (onProgress) => request("mole.preview", undefined, MOLE_PREVIEW_TIMEOUT_MS, onProgress),
      clean: ({ token }) => request("mole.clean", { token }, UTILITY_CHANGE_TIMEOUT_MS),
      inspect: ({ view, path }, onProgress) => request("mole.inspect", { view, path }, UTILITY_READ_TIMEOUT_MS, onProgress),
      optimize: (onProgress) => request("mole.optimize", undefined, UTILITY_CHANGE_TIMEOUT_MS, onProgress),
      slimScan: (onProgress) => request("mole.slimScan", undefined, MOLE_PREVIEW_TIMEOUT_MS, onProgress),
      slimApply: ({ token, paths }, onProgress) => request("mole.slimApply", { token, paths }, UTILITY_CHANGE_TIMEOUT_MS, onProgress),
      watchStatus: watchMoleStatus,
      chooseFolder: () => request("mole.chooseFolder", undefined, UTILITY_INSTALL_TIMEOUT_MS),
      previewOptimization: () => request("mole.previewOptimization", undefined, MOLE_PREVIEW_TIMEOUT_MS),
      open: ({ tool, mode }) => request("mole.open", { tool, mode }, UTILITY_INSTALL_TIMEOUT_MS),
    },
    homebrew: {
      status: () => request("homebrew.status", undefined, UTILITY_STATUS_TIMEOUT_MS),
      install: () => request("homebrew.install", undefined, UTILITY_INSTALL_TIMEOUT_MS),
      inventory: ({ installationId }) => request("homebrew.inventory", { installationId }, UTILITY_READ_TIMEOUT_MS),
      change: ({ installationId, operation, kind, name }) =>
        request("homebrew.change", { installationId, operation, kind, name }, UTILITY_CHANGE_TIMEOUT_MS),
    },
    localFiles: {
      chooseFolder: () => request("localFiles.chooseFolder", undefined),
      listFolders: () => request("localFiles.listFolders", undefined, REQUEST_TIMEOUT_MS),
      removeFolder: (path) => request("localFiles.removeFolder", { path }, REQUEST_TIMEOUT_MS),
      search: (query) => request("localFiles.search", { query }, REQUEST_TIMEOUT_MS),
      open: (path, mode = "open") => request("localFiles.open", { path, mode }, REQUEST_TIMEOUT_MS),
    },
    records: {
      create: createRecord, list: listRecords, read: readRecord, delete: deleteRecord,
      subscribe(listener) {
        if (typeof listener !== "function") throw new TypeError("records.subscribe requires a listener.");
        recordListeners.add(listener);
        return () => { recordListeners.delete(listener); };
      },
    },
    agent: {
      open({ prompt, label, context }) {
        return request("agent.open", { prompt, label, context }, REQUEST_TIMEOUT_MS);
      },
    },
    navigation: {
      back() {
        requireLaunch();
        post("back");
      },
      onCapture(handler) {
        if (typeof handler !== "function") {
          throw new TypeError("navigation.onCapture requires a state handler in the body view.");
        }
        captureHandler = handler;
        if (launch) post("capture-handler", { available: true });
        return () => {
          if (captureHandler !== handler) return;
          captureHandler = undefined;
          if (launch) post("capture-handler", { available: false });
        };
      },
    },
  };
}

export const keyline = createClient();
