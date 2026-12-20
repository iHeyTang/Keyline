import { listen } from "@tauri-apps/api/event";
import { useEffect, useReducer } from "react";
import type { ConnectorStatusUpdate } from "../../packages/agent/connectors/types.ts";

type StatusById = ReadonlyMap<string, ConnectorStatusUpdate>;

export function recordConnectorStatus(current: StatusById, update: ConnectorStatusUpdate): StatusById {
  const previous = current.get(update.id);
  if (previous && previous.updatedAt > update.updatedAt) return current;
  return new Map(current).set(update.id, update);
}

// A list request can finish after the stream connects, with a pre-connection snapshot.
export function latestConnectorStatus(updates: StatusById, snapshot: ConnectorStatusUpdate) {
  const update = updates.get(snapshot.id);
  return update && update.updatedAt >= snapshot.updatedAt ? update : snapshot;
}

export function useConnectorStatus() {
  const [updates, record] = useReducer(recordConnectorStatus, new Map());
  useEffect(() => {
    const subscription = listen<ConnectorStatusUpdate>("connector-status-changed", ({ payload }) => {
      record(payload);
    }).catch(() => undefined);
    return () => { void subscription.then(unlisten => unlisten?.()).catch(() => {}); };
  }, []);
  return (snapshot: ConnectorStatusUpdate) => latestConnectorStatus(updates, snapshot);
}
