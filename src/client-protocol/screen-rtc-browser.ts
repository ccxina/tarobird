import { screenH264EncoderCodec } from "./screen-quality.js";
import { screenRtcCandidateAllowed, screenRtcHasRoute, screenRtcHostRoute, screenRtcSdpSchema, type ScreenRtcIce, type ScreenRtcMode } from "./screen-rtc.js";

type RtcCodec = NonNullable<ReturnType<typeof RTCRtpReceiver.getCapabilities>>["codecs"][number];
type CandidateStats = { protocol?: string; candidateType?: string; address?: string };

/** ICE can select peer-reflexive candidates absent from the signed SDP. */
export function screenRtcSelectedRoute(dtlsState?: string, local?: CandidateStats, remote?: CandidateStats) {
  if (dtlsState !== "connected" || local?.protocol !== "udp" || remote?.protocol !== "udp") return;
  if (local.candidateType === "relay" || remote.candidateType === "relay") {
    if (local.candidateType === "relay" && remote.candidateType === "relay") return "udp_vps_relay" as const;
    return;
  }
  if (local.candidateType === "host" && remote.candidateType === "host") {
    const route = screenRtcHostRoute(local.address);
    if (route && route === screenRtcHostRoute(remote.address)) return route;
  }
  const directTypes = ["host", "srflx", "prflx"];
  if (!directTypes.includes(local.candidateType ?? "") || !directTypes.includes(remote.candidateType ?? "")) return "udp_connected" as const;
  if (local.candidateType !== "host" || remote.candidateType !== "host") return "udp_p2p" as const;
  return "udp_direct" as const;
}

/** Rank WebRTC video codecs to prefer hardware-backed H.264 profiles first,
 * keeping VP8 right behind as a universal fallback and preserving repair codecs.
 *
 * On macOS Electron 45.x, `packetization-mode=1` with High/Main/Baseline
 * (`6400xx` / `4d00xx` / `4200xx`) engages hardware `VideoToolbox`
 * (`powerEfficientEncoder: true`), whereas placing Constrained Baseline
 * (`42e0xx`) ahead of them can route to software `OpenH264`. */
function h264PreferenceRank(codec: RtcCodec): number {
  const fmtp = (codec.sdpFmtpLine ?? "").toLowerCase();
  const mode1 = fmtp.includes("packetization-mode=1");
  const profile = /profile-level-id=([0-9a-f]{4})/.exec(fmtp)?.[1] ?? "";
  if (mode1 && (profile === "6400" || profile === "4d00" || profile === "4200")) return 0;
  if (mode1 && profile === "42e0") return 1;
  if (mode1) return 2;
  return 3;
}

const REPAIR_CODECS = new Set(["video/rtx", "video/red", "video/ulpfec", "video/flexfec-03"]);

export function screenRtcCodecs(codecs: RtcCodec[] | undefined): RtcCodec[] {
  if (!codecs?.length) return [];
  const h264: RtcCodec[] = [];
  const vp8: RtcCodec[] = [];
  const repair: RtcCodec[] = [];
  for (const codec of codecs) {
    const mime = codec.mimeType.toLowerCase();
    if (mime === "video/h264") h264.push(codec);
    else if (mime === "video/vp8") vp8.push(codec);
    else if (REPAIR_CODECS.has(mime)) repair.push(codec);
  }
  if (!h264.length && !vp8.length) return [];
  h264.sort((a, b) => h264PreferenceRank(a) - h264PreferenceRank(b));
  return [...h264, ...vp8, ...repair];
}

/** Prefer Opus for remote system audio over WebRTC UDP and keep SDP compact. */
export function screenRtcAudioCodecs(codecs: RtcCodec[] | undefined): RtcCodec[] {
  if (!codecs?.length) return [];
  const opus: RtcCodec[] = [];
  const repair: RtcCodec[] = [];
  for (const codec of codecs) {
    const mime = codec.mimeType.toLowerCase();
    if (mime === "audio/opus") opus.push(codec);
    else if (mime === "audio/red") repair.push(codec);
  }
  return opus.length ? [...opus, ...repair] : [];
}

/** Locally augment an in-memory remote offer SDP on the sender (after Hub
 * Ed25519 signature verification of the wire SDP) with route-aware initial/min/max
 * bitrate hints so hardware H.264 encoders ramp to full FPS immediately instead
 * of stalling on WebRTC's 300 kbps default start bitrate. Never modifies the
 * wire SDP or its signature. */
export function screenRtcApplyStartBitrate(
  sdp: string,
  budget: { startKbps: number; minKbps: number; maxKbps: number },
): string {
  const lines = sdp.split("\n");
  const targetPts = new Set<string>();
  for (const raw of lines) {
    const line = raw.replace(/\r$/, "");
    const match = /^a=rtpmap:(\d+)\s+(H264|VP8)\//i.exec(line);
    if (match) targetPts.add(match[1]!);
  }
  if (!targetPts.size) return sdp;
  const suffix = `x-google-start-bitrate=${Math.round(budget.startKbps)};x-google-min-bitrate=${Math.round(budget.minKbps)};x-google-max-bitrate=${Math.round(budget.maxKbps)}`;
  const seenFmtp = new Set<string>();
  const out: string[] = [];
  for (const raw of lines) {
    const cr = raw.endsWith("\r") ? "\r" : "";
    const line = cr ? raw.slice(0, -1) : raw;
    const fmtp = /^a=fmtp:(\d+)\s+(.+)$/.exec(line);
    if (fmtp && targetPts.has(fmtp[1]!)) {
      seenFmtp.add(fmtp[1]!);
      const cleaned = fmtp[2]!
        .split(";")
        .map(part => part.trim())
        .filter(part => part && !/^x-google-(start|min|max)-bitrate=/i.test(part));
      cleaned.push(suffix);
      out.push(`a=fmtp:${fmtp[1]} ${cleaned.join(";")}${cr}`);
      continue;
    }
    out.push(raw);
  }
  // If a VP8 payload type had no existing a=fmtp line, insert one right after its a=rtpmap line.
  const missing = [...targetPts].filter(pt => !seenFmtp.has(pt));
  if (!missing.length) return out.join("\n");
  const finalLines: string[] = [];
  for (const raw of out) {
    finalLines.push(raw);
    const cr = raw.endsWith("\r") ? "\r" : "";
    const line = cr ? raw.slice(0, -1) : raw;
    const rtpmap = /^a=rtpmap:(\d+)\s+(H264|VP8)\//i.exec(line);
    if (rtpmap && missing.includes(rtpmap[1]!)) {
      finalLines.push(`a=fmtp:${rtpmap[1]} ${suffix}${cr}`);
    }
  }
  return finalLines.join("\n");
}

export const SCREEN_RTC_HD_PROBE_MS = 1000;

async function probeMediaCapability(
  direction: "encoding" | "decoding",
  contentType: string,
  width: number,
  height: number,
  bitrate: number,
  framerate: number,
  signal: AbortSignal,
): Promise<"supported" | "unsupported" | "timeout"> {
  const config = { type: "webrtc" as const, video: { contentType, width, height, bitrate, framerate } };
  let last: "supported" | "unsupported" | "timeout" = "unsupported";
  for (let attempt = 0; attempt < 2 && !signal.aborted; attempt++) {
    try {
      const capabilities = navigator.mediaCapabilities;
      const probe = direction === "encoding" ? capabilities.encodingInfo(config) : capabilities.decodingInfo(config);
      const result = await new Promise<boolean | "timeout">(resolve => {
        let settled = false;
        const finish = (supported: boolean | "timeout") => {
          if (settled) return;
          settled = true;
          clearTimeout(timer); signal.removeEventListener("abort", cancel); resolve(supported);
        };
        const cancel = () => finish(false);
        const timer = setTimeout(() => finish("timeout"), SCREEN_RTC_HD_PROBE_MS);
        signal.addEventListener("abort", cancel, { once: true });
        void probe.then(info => finish(info?.supported === true), cancel);
        if (signal.aborted) cancel();
      });
      if (result === "timeout") { last = "timeout"; continue; }
      return result && !signal.aborted ? "supported" : "unsupported";
    } catch { return "unsupported"; }
  }
  return signal.aborted ? "unsupported" : last;
}

/** WebCodecs and WebRTC have independent encoder limits. Try the capture
 * rate first. A slower, previously supported TCP rate is still a candidate
 * if the high-rate H.264 probe is explicitly refused. Never retry a timeout
 * at another rate or let a VP8-only capability authorize H.264 at 60. */
export async function screenRtcHdRate(direction: "encoding" | "decoding", width: number, height: number,
  bitrate: number, framerate: number, signal: AbortSignal, compatibilityFps = framerate): Promise<number> {
  const fallback = Math.min(compatibilityFps, framerate);
  for (const fps of fallback < framerate ? [framerate, fallback] : [framerate]) {
    // 3072x1920 at 60 needs level 5.2. At 30 the same picture fits 5.1.
    const level = screenH264EncoderCodec(width, height, fps) === "avc1.640034" ? "640034" : "640033";
    const profile = width * height > 1920 * 1080 ? level : "42001f";
    const h264 = await probeMediaCapability(direction, "video/H264; profile-level-id=" + profile, width, height, bitrate, fps, signal);
    if (h264 === "supported") return fps;
    if (h264 === "timeout" || signal.aborted) return 0;
  }
  const vp8 = Math.min(fallback, 30);
  return (await probeMediaCapability(direction, "video/VP8", width, height, bitrate, vp8, signal)) === "supported" ? vp8 : 0;
}

export async function screenRtcHdSupported(direction: "encoding" | "decoding", width: number, height: number, bitrate: number, framerate: number, signal: AbortSignal) {
  return (await screenRtcHdRate(direction, width, height, bitrate, framerate, signal)) > 0;
}

export function screenRtcConfiguration(mode: ScreenRtcMode, ice?: ScreenRtcIce): RTCConfiguration {
  if (!ice) return { bundlePolicy: "max-bundle", iceServers: [] };
  if (mode === "p2p") return { bundlePolicy: "max-bundle", iceServers: [{ urls: `stun:${ice.address}:${ice.port}` }] };
  return { bundlePolicy: "max-bundle", iceTransportPolicy: "relay", iceServers: [{ urls: `turn:${ice.address}:${ice.port}?transport=udp`, username: ice.username, credential: ice.credential }] };
}

/** Gather ICE candidates for `mode` and stop early once a route-matching
 * candidate arrives (with a brief settle window for sibling interfaces on
 * multi-NIC hosts) instead of waiting up to 5 s for unrelated interfaces to
 * time out. Preserves full signed-SDP candidate filtering and Ed25519 binding. */
export async function screenRtcGather(peer: RTCPeerConnection, description: RTCSessionDescriptionInit, mode: ScreenRtcMode, signal: AbortSignal) {
  await peer.setLocalDescription(description);
  if (peer.iceGatheringState !== "complete") await new Promise<void>((resolve, reject) => {
    const maxWaitMs = mode === "lan" || mode === "tailscale" ? 1500 : 2500;
    const settleMs = mode === "relay" ? 150 : 300;
    let settleTimer: ReturnType<typeof setTimeout> | undefined;
    const done = () => {
      clearTimeout(timer);
      if (settleTimer !== undefined) clearTimeout(settleTimer);
      signal.removeEventListener("abort", abort);
      peer.removeEventListener?.("icegatheringstatechange", changed);
      peer.removeEventListener?.("icecandidate", onCandidate);
    };
    const changed = () => { if (peer.iceGatheringState === "complete") { done(); resolve(); } };
    const onCandidate = (event: RTCPeerConnectionIceEvent) => {
      if (!event.candidate) { done(); resolve(); return; }
      const raw = event.candidate.candidate;
      const line = raw.startsWith("a=candidate:") ? raw : `a=${raw}`;
      if (settleTimer === undefined && screenRtcCandidateAllowed(line, mode)) {
        settleTimer = setTimeout(() => { done(); resolve(); }, settleMs);
      }
    };
    const abort = () => { done(); reject(signal.reason); };
    const timer = setTimeout(() => { done(); resolve(); }, maxWaitMs);
    peer.addEventListener?.("icegatheringstatechange", changed);
    peer.addEventListener?.("icecandidate", onCandidate);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
  });
  if (signal.aborted) throw signal.reason;
  const sdp = screenRtcSdpSchema.parse(peer.localDescription?.sdp.split("\n")
    .filter(line => !line.startsWith("a=candidate:") || screenRtcCandidateAllowed(line, mode)).join("\n"));
  if (!screenRtcHasRoute(sdp, mode)) throw new Error("screen_rtc_candidate_unavailable");
  return sdp;
}
