import { cloudBridge } from "./cloud-bridge";

export interface Event<T> {
  event: string;
  id: number;
  payload: T;
}

export type EventCallback<T> = (event: Event<T>) => void;
export type UnlistenFn = () => void;

let nextEventId = 1;

export async function listen<T = unknown>(
  event: string,
  handler: EventCallback<T>,
  _options?: unknown,
): Promise<UnlistenFn> {
  return cloudBridge.addEventListener(event, (payload) => {
    handler({
      event,
      id: nextEventId++,
      payload: payload as T,
    });
  });
}

export async function once<T = unknown>(
  event: string,
  handler: EventCallback<T>,
  _options?: unknown,
): Promise<UnlistenFn> {
  let unlisten: UnlistenFn = () => {};
  unlisten = await listen<T>(event, (ev) => {
    unlisten();
    handler(ev);
  });
  return unlisten;
}

export async function emit(event: string, payload?: unknown): Promise<void> {
  cloudBridge.emitEvent(event, payload);
}
