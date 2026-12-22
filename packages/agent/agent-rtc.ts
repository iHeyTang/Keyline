import { createRtcFactory } from "../../src/shared/workspace-rtc.ts";

export const agentRtc = createRtcFactory(async iceServers => {
  const { RTCPeerConnection } = await import("werift");
  return new RTCPeerConnection({
    iceServers,
    // An empty list would otherwise still contact werift's built-in public STUN.
    iceUseDefaultStunServer: false,
    iceGatheringCompletion: "standard",
    iceStunGatherTimeout: 2,
  });
});
