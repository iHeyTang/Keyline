import { createRtcFactory } from "../../src/shared/workspace-rtc.ts";

export const agentRtc = createRtcFactory(async iceServers => {
  const { RTCPeerConnection } = await import("werift");
  return new RTCPeerConnection({
    iceServers,
    // An empty list would otherwise still contact werift's built-in public STUN.
    iceUseDefaultStunServer: false,
    // Leave iceInterfaceAddresses unset. werift enumerates usable addresses,
    // ranks the OS route to configured STUN servers and retains tunnels
    // as fallback. A fixed bind would suppress the other NICs or IP family.
    iceUseIpv4: true,
    iceUseIpv6: true,
    iceUseLinkLocalAddress: false,
    // Connect on the first successful check and allow a higher-priority
    // route to replace it as later candidates arrive.
    iceNomination: "semi-aggressive",
    iceRenomination: true,
    iceGatheringCompletion: "standard",
    iceStunGatherTimeout: 2,
  });
});
