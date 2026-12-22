import { createRtcFactory } from "../shared/workspace-rtc.ts";

export const browserRtc = createRtcFactory(async iceServers => new RTCPeerConnection({ iceServers }));
