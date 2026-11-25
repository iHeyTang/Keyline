import { Channel, invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { KEYLINE_CHANNEL, type MoleMonitorUpdate } from "../../../packages/sdk/index.js";

const SAMPLE_TIMEOUT = 10_000;

export function createMoleMonitorBridge(
  token: string,
  bodyWindow: () => Window | null | undefined,
  keepRunningWhenUnfocused = false,
) {
  type Stream = { id: number; subscription: string; timeout?: number };
  let requested: number | undefined;
  let running: Stream | undefined;
  let focused = true;
  let pending = Promise.resolve();

  const send = (id: number, update: MoleMonitorUpdate) => {
    bodyWindow()?.postMessage({ channel: KEYLINE_CHANNEL, token, type: "mole-monitor", id, update }, "*");
  };
  const invokeMonitor = (subscription: string, updates?: Channel<MoleMonitorUpdate>) =>
    invoke<void>(updates ? "extension_mole_monitor_start" : "extension_mole_monitor_stop",
      { extensionId: "keyline.mole", subscription, updates });

  function disconnect() {
    const stream = running;
    running = undefined;
    if (!stream) return;
    window.clearTimeout(stream.timeout);
    pending = pending.then(() => invokeMonitor(stream.subscription)).catch(() => {});
  }

  function fail(stream: Stream, error: string) {
    if (running !== stream) return;
    requested = undefined;
    disconnect();
    send(stream.id, { kind: "failed", error });
  }

  function armTimeout(stream: Stream) {
    window.clearTimeout(stream.timeout);
    stream.timeout = window.setTimeout(() => fail(stream, "等待系统状态超时。"), SAMPLE_TIMEOUT);
  }

  function sync() {
    if (requested === undefined || (!keepRunningWhenUnfocused && !focused) || document.hidden) {
      disconnect();
      return;
    }
    if (running?.id === requested) return;
    disconnect();
    const stream: Stream = {
      id: requested,
      subscription: Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
        byte.toString(16).padStart(2, "0")).join(""),
    };
    running = stream;
    pending = pending.then(async () => {
      if (running !== stream) return;
      const updates = new Channel<MoleMonitorUpdate>();
      updates.onmessage = (update) => {
        if (running !== stream) return;
        if (update.kind === "failed") fail(stream, update.error);
        else {
          armTimeout(stream);
          send(stream.id, update);
        }
      };
      armTimeout(stream);
      await invokeMonitor(stream.subscription, updates);
    }).catch((error: unknown) => fail(
      stream, typeof error === "string" ? error : "无法连接 Mole 的实时采样。",
    ));
  }

  return {
    start(id: number) {
      requested = id;
      sync();
    },
    stop(id: number) {
      if (requested !== id) return;
      requested = undefined;
      disconnect();
    },
    observeVisibility() {
      let observing = true;
      focused = true;
      const unlisten = getCurrentWindow().onFocusChanged(({ payload }) => {
        if (!observing) return;
        focused = payload;
        sync();
      }).catch(() => undefined);
      document.addEventListener("visibilitychange", sync);
      return () => {
        observing = false;
        requested = undefined;
        disconnect();
        document.removeEventListener("visibilitychange", sync);
        void unlisten.then((stop) => stop?.());
      };
    },
  };
}
