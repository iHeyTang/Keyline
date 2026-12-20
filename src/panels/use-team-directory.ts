import { useCallback, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { CloudSpaceSummary } from "../../packages/agent/space-client.ts";

export function useTeamDirectory(identity?: string) {
  const [revision, bump] = useState(0);
  const refresh = useCallback(() => bump((v) => v + 1), []);
  const [state, set] = useState<{ identity?: string; teams: CloudSpaceSummary[]; loading: boolean; error: string }>({
    teams: [],
    loading: false,
    error: "",
  });
  useEffect(() => {
    let ignore = false;
    if (!identity) {
      set({ teams: [], loading: false, error: "" });
      return;
    }
    set((prev) => {
      // Keep the invite input mounted when returning from another app with a copied code.
      if (prev.identity === identity && !prev.loading && !prev.error && !prev.teams.length) return prev;
      return { identity, teams: prev.identity === identity ? prev.teams : [], loading: true, error: "" };
    });
    invoke<{ spaces: CloudSpaceSummary[] }>("agent_workspace_rpc", { method: "team_list", args: {} })
      .then((res) => {
        if (!ignore) set({ identity, teams: res.spaces, loading: false, error: "" });
      })
      .catch((e) => {
        if (!ignore) set({ identity, teams: [], loading: false, error: String(e) });
      });
    return () => {
      ignore = true;
    };
  }, [identity, revision]);
  // A team may have been joined or left on another device while this view was in the background.
  useEffect(() => {
    if (!identity) return;
    const resume = () => { if (document.visibilityState === "visible") refresh(); };
    document.addEventListener("visibilitychange", resume);
    return () => document.removeEventListener("visibilitychange", resume);
  }, [identity, refresh]);

  return {
    ...(identity && state.identity === identity ? state : { teams: [], loading: !!identity, error: "" }),
    identity,
    refresh,
    add: (team: CloudSpaceSummary) => {
      set((prev) => ({
        identity,
        teams: [team, ...(prev.identity === identity ? prev.teams : []).filter((t) => t.id !== team.id)],
        loading: false,
        error: "",
      }));
      bump((v) => v + 1);
    },
  };
}
