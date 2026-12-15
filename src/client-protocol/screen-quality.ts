/** Remote-screen picture quality. Pure and import-free: shared by the Hub,
 * the target service (Electron main) and the viewers.
 *
 * A quality is chosen when a session opens and never changes inside it; a
 * different quality is a new session (new generation, tickets and stream, no
 * carried lease). Every profile changes the real capture constraints, encoder
 * size and quantizer/bitrate — never only presentation.
 *
 * `balanced` is the pre-quality behaviour (and what an open without `quality`
 * gets). `smooth` encodes fewer pixels at a coarser quantizer. `sharp` raises
 * the size cap towards the display's physical resolution (H.264 level 5.1),
 * where text keeps its pixel structure; only a viewer that asked for it, via a
 * Host and target that both advertised quality, can ever receive such a
 * stream. The Hub enforces each session's profile caps. */
export const SCREEN_QUALITIES = ["smooth", "balanced", "qhd", "sharp"] as const;
export type ScreenQuality = typeof SCREEN_QUALITIES[number];
export const SCREEN_DEFAULT_QUALITY: ScreenQuality = "balanced";
/** H.264 frame-size limits in 16×16 macroblocks: level 4.0 and level 5.1. */
export const SCREEN_H264_L40_MACROBLOCKS = 8192, SCREEN_H264_L51_MACROBLOCKS = 36864;
export type ScreenQualityProfile = {
  /** Encoded long-edge, area and macroblock caps; never upscaled. */
  longEdge: number; area: number; macroblocks: number;
  /** The most frames a second this profile captures and encodes. It is a
   * ceiling, not a target: the source delivers its display's own rate (60 on
   * most screens, 120 on some), `smooth` and `balanced` take up to 120 and
   * `sharp`, with several times the pixels, up to 60. The target steps down
   * (`screenRateLadder`) when its encoder cannot take a rate at the encoded
   * size; a slower viewer or a busy picture lowers the real rate through the
   * credit window and the byte budget. */
  fps: number;
  /** Per-frame quantizer at rest, and the ceiling congestion may raise it to. */
  qpBase: number; qpMax: number;
  /** Target bitrate when the encoder only offers variable-bitrate mode. */
  bitrate: number;
  /** The TCP stream requires H.264 at this quality; RTP has separate negotiation. */
  h264Only: boolean;
};
export const SCREEN_QUALITY_PROFILES: Readonly<Record<ScreenQuality, Readonly<ScreenQualityProfile>>> = Object.freeze({
  smooth: Object.freeze({ longEdge: 1280, area: 1280 * 800, macroblocks: SCREEN_H264_L40_MACROBLOCKS, fps: 120, qpBase: 32, qpMax: 42, bitrate: 1_200_000, h264Only: false }),
  balanced: Object.freeze({ longEdge: 1920, area: 1920 * 1080, macroblocks: SCREEN_H264_L40_MACROBLOCKS, fps: 120, qpBase: 28, qpMax: 40, bitrate: 2_500_000, h264Only: false }),
  qhd: Object.freeze({ longEdge: 2560, area: 2560 * 1440, macroblocks: SCREEN_H264_L51_MACROBLOCKS, fps: 60, qpBase: 28, qpMax: 40, bitrate: 3_000_000, h264Only: true }),
  sharp: Object.freeze({ longEdge: 3072, area: 3072 * 1920, macroblocks: SCREEN_H264_L51_MACROBLOCKS, fps: 60, qpBase: 28, qpMax: 40, bitrate: 3_200_000, h264Only: true }),
});
/** Largest stream any profile may produce (the shared stream schema bound). */
export const SCREEN_STREAM_MAX_EDGE = 3072, SCREEN_STREAM_MAX_AREA = 3072 * 1920;
/** Frames a target keeps unacknowledged at once. Three always; more only for a
 * viewer that said how many it can hold (`flight` on open), and then only the
 * frames really in transit on its path (see the capture core), never above
 * the maximum. */
export const SCREEN_FLIGHT_MIN = 3, SCREEN_FLIGHT_MAX = 16;
/** The longest a viewer may say it held a frame (`heldMs`): frames are only fresh for this long. */
export const SCREEN_HELD_MAX_MS = 2000;
/** The rate every stream ran at before profiles named their own. */
export const SCREEN_LEGACY_FPS = 15;
/** The rates a target tries for a profile, highest first: its ceiling, then each lower standard rate. */
export function screenRateLadder(fps: number): number[] {
  return [fps, 60, 30, SCREEN_LEGACY_FPS].filter((rate, index, all) => rate <= fps && all.indexOf(rate) === index);
}
/** Smallest readable bounds for Phase 3 resolution-first TCP adaptation. */
export const SCREEN_ADAPTIVE_MIN_LONG_EDGE = 640, SCREEN_ADAPTIVE_MIN_SHORT_EDGE = 360;
/** Quantizer margin above `qpBase` absorbed before stepping resolution down,
 * keeping text edges crisp before resorting to coarse quantization. */
export const SCREEN_ADAPTIVE_QP_SOFT_MARGIN = 3;
const SCREEN_ADAPTIVE_SCALES = [0.75, 0.625, 0.5] as const;
/** Even, aspect-preserving resolution rungs for TCP adaptive fallback: rung 0
 * is the initial encoded size, followed by progressively smaller readable sizes
 * that stay within the Hub's aspect ratio contract (<= 0.01 drift). */
export function screenAdaptiveResolutionLadder(width: number, height: number): Array<{ width: number; height: number }> {
  const baseW = Math.max(2, Math.floor(width / 2) * 2), baseH = Math.max(2, Math.floor(height / 2) * 2);
  const ladder: Array<{ width: number; height: number }> = [{ width: baseW, height: baseH }];
  const aspect = baseW / baseH;
  for (const scale of SCREEN_ADAPTIVE_SCALES) {
    const h = Math.max(2, Math.round((baseH * scale) / 2) * 2);
    const w = Math.max(2, Math.round((h * aspect) / 2) * 2);
    const prev = ladder[ladder.length - 1]!;
    if (w >= prev.width || h >= prev.height || w > baseW || h > baseH) continue;
    if (Math.max(w, h) < SCREEN_ADAPTIVE_MIN_LONG_EDGE || Math.min(w, h) < SCREEN_ADAPTIVE_MIN_SHORT_EDGE) continue;
    if (Math.abs(w / h - aspect) > 0.01) continue;
    ladder.push({ width: w, height: h });
  }
  return ladder;
}
/** H.264 High profile codec string a stream DECLARES for an encoded size:
 * level 4.0 when the size fits (the pre-quality string), otherwise level 5.1;
 * undefined if neither. It depends on the size only and is what every viewer
 * has always been given to open its decoder with, whatever the frame rate.
 * The level the bitstream itself carries is `screenH264EncoderCodec`. */
export function screenH264Codec(width: number, height: number): string | undefined {
  const blocks = Math.ceil(width / 16) * Math.ceil(height / 16);
  return blocks <= SCREEN_H264_L40_MACROBLOCKS ? "avc1.640028" : blocks <= SCREEN_H264_L51_MACROBLOCKS ? "avc1.640033" : undefined;
}
/** H.264 levels as [codec string, largest frame in macroblocks, macroblocks per second]: 4.0, 4.2, 5.1, 5.2. */
const H264_LEVELS: readonly (readonly [string, number, number])[] = [["avc1.640028", 8192, 245_760], ["avc1.64002A", 8704, 522_240], ["avc1.640033", 36_864, 983_040], ["avc1.640034", 36_864, 2_073_600]];
/** H.264 High profile codec string an ENCODER is configured with for a size
 * and rate: the lowest level that carries both (1080p-class is 4.0 up to 30,
 * 4.2 at 60 and 5.1 at 120). Undefined when no level fits. */
export function screenH264EncoderCodec(width: number, height: number, fps: number): string | undefined {
  const blocks = Math.ceil(width / 16) * Math.ceil(height / 16);
  return H264_LEVELS.find(([, frame, rate]) => blocks <= frame && blocks * fps <= rate)?.[0];
}
export function isScreenQuality(value: unknown): value is ScreenQuality {
  return typeof value === "string" && (SCREEN_QUALITIES as readonly string[]).includes(value);
}
/** Route-aware WebRTC bitrate budget for a quality profile and ICE route mode.
 * Direct paths (LAN / Tailscale / P2P) get higher ceilings than VPS relay so
 * hardware H.264 keeps crisp text and 60 fps motion without stalling BWE. */
export type ScreenRtcBitrateBudget = {
  maxBitrate: number;
  startKbps: number;
  minKbps: number;
  maxKbps: number;
};
const RTC_BITRATE_DIRECT: Readonly<Record<ScreenQuality, Readonly<ScreenRtcBitrateBudget>>> = Object.freeze({
  smooth: Object.freeze({ maxBitrate: 4_000_000, startKbps: 2000, minKbps: 500, maxKbps: 4000 }),
  balanced: Object.freeze({ maxBitrate: 10_000_000, startKbps: 4000, minKbps: 1000, maxKbps: 10_000 }),
  qhd: Object.freeze({ maxBitrate: 16_000_000, startKbps: 6000, minKbps: 1500, maxKbps: 16_000 }),
  sharp: Object.freeze({ maxBitrate: 20_000_000, startKbps: 8000, minKbps: 2000, maxKbps: 20_000 }),
});
const RTC_BITRATE_RELAY: Readonly<Record<ScreenQuality, Readonly<ScreenRtcBitrateBudget>>> = Object.freeze({
  smooth: Object.freeze({ maxBitrate: 3_000_000, startKbps: 1500, minKbps: 400, maxKbps: 3000 }),
  balanced: Object.freeze({ maxBitrate: 6_000_000, startKbps: 2500, minKbps: 800, maxKbps: 6000 }),
  qhd: Object.freeze({ maxBitrate: 8_000_000, startKbps: 4000, minKbps: 1000, maxKbps: 8000 }),
  sharp: Object.freeze({ maxBitrate: 9_000_000, startKbps: 4500, minKbps: 1200, maxKbps: 9000 }),
});
export function screenRtcBitrateBudget(quality: ScreenQuality | undefined, mode: "lan" | "tailscale" | "p2p" | "relay"): Readonly<ScreenRtcBitrateBudget> {
  const key = quality && isScreenQuality(quality) ? quality : SCREEN_DEFAULT_QUALITY;
  return mode === "relay" ? RTC_BITRATE_RELAY[key] : RTC_BITRATE_DIRECT[key];
}
/** On a LAN route the sender's bandwidth estimate is pinned at this multiple
 * of the encoder ceiling (#747). The estimate sets the pacing rate as well as
 * the encoder target. Capped at the encoder ceiling, it left no room for a
 * hardware encoder that sends two to five times its target for the first
 * seconds after a still screen starts moving, and about 1.5 s of video queued
 * in the pacer. Pinned, the pacer sends an overshoot at once; the encoder
 * stays limited by `budget.maxBitrate`. */
export const SCREEN_RTC_LAN_ESTIMATE_MULTIPLE = 5;
/** The start/min/max bandwidth-estimate hints the sender applies to its local
 * copy of the offer. Routes other than LAN keep the adaptive estimate.
 *
 * The LAN floor is pinned as well as the start and ceiling. With the floor
 * left at the budget's, the estimate sat at 10-35 Mbps on a Wi-Fi link with
 * delay spikes and six of eight starts measured queued 0.36-1.5 s again. A
 * pinned floor means the estimate no longer lowers the encoder on a slow
 * link, so the sender watches for one and then gives the pin up: see
 * `screenRtcLanGuardStep`. */
export function screenRtcEstimateHints(
  budget: Readonly<ScreenRtcBitrateBudget>,
  mode: "lan" | "tailscale" | "p2p" | "relay",
): { startKbps: number; minKbps: number; maxKbps: number } {
  if (mode !== "lan") return { startKbps: budget.startKbps, minKbps: budget.minKbps, maxKbps: budget.maxKbps };
  const pinned = budget.maxKbps * SCREEN_RTC_LAN_ESTIMATE_MULTIPLE;
  return { startKbps: pinned, minKbps: pinned, maxKbps: pinned };
}
/** When the sender gives the LAN pin up. A route is called LAN by its
 * addresses, and some links with LAN addresses carry less than the encoder
 * sends (weak Wi-Fi, powerline, a site-to-site VPN). Pinned, the sender keeps
 * flooding such a link, so it watches for the signs and then hands the
 * bitrate back to libwebrtc's congestion control for the rest of the session.
 * Counted in receiver reports (about one a second). */
export const SCREEN_RTC_LAN_GUARD = Object.freeze({
  /** A report with at least this loss fraction is a bad one. */
  badFraction: 0.1,
  /** So is one where this share of the bytes sent since the previous report
   * were retransmissions: on a link with a shallow buffer the loss is
   * repaired before the receiver counts it. */
  badResendShare: 0.05,
  /** Retransmission share is only read when at least this share of the
   * encoder ceiling was sent; a still screen sends too little to judge. */
  resendMinShare: 0.1,
  /** So is one whose round-trip time is this far above the lowest one seen
   * while at least `busyShare` of the encoder ceiling is being sent. Wi-Fi
   * delay spikes of 100-170 ms stay below it. */
  badRttRiseMs: 200,
  busyShare: 0.6,
  /** This many bad reports in a row give the pin up. */
  badReports: 3,
});
export interface ScreenRtcLanGuardState { bad: number; tripped: boolean; rttBaseMs?: number }
/** What one receiver report says, and what the sender sent since the previous
 * one; any figure may be missing. */
export interface ScreenRtcLanGuardReport { fractionLost?: number; roundTripTimeMs?: number; sentBps?: number; resentBps?: number }
export function screenRtcLanGuardStart(): ScreenRtcLanGuardState {
  return { bad: 0, tripped: false };
}
/** One receiver report in; `tripped` turns true once and stays true. */
export function screenRtcLanGuardStep(
  state: Readonly<ScreenRtcLanGuardState>,
  report: Readonly<ScreenRtcLanGuardReport>,
  budget: Readonly<ScreenRtcBitrateBudget>,
): ScreenRtcLanGuardState {
  if (state.tripped) return { ...state };
  const guard = SCREEN_RTC_LAN_GUARD;
  const figure = (value: number | undefined) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
  const loss = figure(report.fractionLost), rtt = figure(report.roundTripTimeMs);
  const sent = figure(report.sentBps), resent = figure(report.resentBps);
  if (loss === undefined && rtt === undefined && resent === undefined) return { ...state };
  const rttBaseMs = rtt === undefined ? state.rttBaseMs : Math.min(state.rttBaseMs ?? rtt, rtt);
  const base = rttBaseMs === undefined ? {} : { rttBaseMs };
  const lossBad = (loss ?? 0) >= guard.badFraction;
  const resendBad = sent !== undefined && resent !== undefined
    && sent >= budget.maxBitrate * guard.resendMinShare && resent >= sent * guard.badResendShare;
  const delayBad = sent !== undefined && rtt !== undefined && rttBaseMs !== undefined
    && sent >= budget.maxBitrate * guard.busyShare && rtt - rttBaseMs >= guard.badRttRiseMs;
  if (!lossBad && !resendBad && !delayBad) return { bad: 0, tripped: false, ...base };
  const bad = state.bad + 1;
  return { bad, tripped: bad >= guard.badReports, ...base };
}
/** The profile for `quality`; an omitted quality is the legacy default. */
export function screenQualityProfile(quality: ScreenQuality | undefined): Readonly<ScreenQualityProfile> {
  if (quality === undefined) return SCREEN_QUALITY_PROFILES[SCREEN_DEFAULT_QUALITY];
  if (!isScreenQuality(quality)) throw new Error("screen_quality_invalid");
  return SCREEN_QUALITY_PROFILES[quality];
}
