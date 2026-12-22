import { createRtcFactory } from "../../src/shared/workspace-rtc.ts";
import { agentStunRoutes } from "./agent-rtc-routes.ts";

export const agentRtc = createRtcFactory(async (servers, iceTcp) => {
  const [{ RTCPeerConnection }, iceServers] = await Promise.all([import("werift"), agentStunRoutes(servers)]);
  let tcpChecks = 0;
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
    // Standard ICE-TCP only after an unsuccessful trickle attempt. Only the
    // answering peer listens, on temporary ports owned by this connection.
    iceUseTcp: !!iceTcp,
    iceTcpPassive: iceTcp === "passive",
    iceFilterCandidatePair: pair => pair.remoteCandidate.transport.toLowerCase() !== "tcp" || ++tcpChecks <= 32,
    // Connect on the first successful check and allow a higher-priority
    // route to replace it as later candidates arrive.
    iceNomination: "semi-aggressive",
    iceRenomination: true,
    iceGatheringCompletion: "standard",
    iceStunGatherTimeout: 2,
  });
});
