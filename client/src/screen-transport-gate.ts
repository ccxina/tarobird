/** Auto-mode quality gate for the remote-screen transport (#747 m1).
 *
 * Pure bookkeeping: no DOM, no timers; every call takes the caller's clock
 * (`performance.now()` in the viewer). In Auto, the viewer feeds it the TCP and
 * UDP frame latencies and asks after each UDP sample whether UDP has been
 * clearly slower than TCP for a sustained window. On a demotion the gate holds
 * UDP off for a back-off period (60 s, 180 s, then 600 s) before Auto may try
 * UDP again. Explicit "UDP" never consults the gate. */
export const SCREEN_TRANSPORT_GATE = Object.freeze({
  /** UDP samples older than this are dropped from the decision window. */
  windowMs: 5000,
  /** At least this many UDP samples must be in the window, half of them in each half of it. */
  minSamples: 30,
  /** UDP is never called slower below this median latency. */
  absoluteMs: 150,
  /** UDP must be this much slower than the TCP baseline. */
  marginMs: 100,
  /** The TCP baseline is the median of this many most recent TCP samples. */
  baselineSamples: 120,
  /** Stand-in TCP baseline when no TCP sample was seen in this viewer session. */
  defaultBaselineMs: 50,
  /** Hold after the 1st, 2nd, and 3rd-or-later demotion. */
  retryMs: Object.freeze([60_000, 180_000, 600_000] as const),
});

/** Why Auto went back to TCP; carried in viewer state for the panel. Times use the viewer's monotonic clock. */
export type ScreenTransportGateNotice = { reason: "udp_slower"; udpMs: number; tcpMs?: number; retryAtMs: number };

export type ScreenTransportGateVerdict = { udpMedianMs: number; tcpBaselineMs?: number; thresholdMs: number };

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

const validLatency = (value: number) => Number.isFinite(value) && value >= 0;

export class ScreenTransportGate {
  private tcp: number[] = [];
  private udp: { at: number; ms: number }[] = [];
  private demotions = 0;
  private holdUntil = -Infinity;

  /** A TCP frame painted with this end-to-end latency. */
  recordTcp(_nowMs: number, latencyMs: number): void {
    if (!validLatency(latencyMs)) return;
    this.tcp.push(latencyMs);
    if (this.tcp.length > SCREEN_TRANSPORT_GATE.baselineSamples) this.tcp.splice(0, this.tcp.length - SCREEN_TRANSPORT_GATE.baselineSamples);
  }

  /** A UDP frame presented with this end-to-end latency. */
  recordUdp(nowMs: number, latencyMs: number): void {
    if (!Number.isFinite(nowMs) || !validLatency(latencyMs)) return;
    this.udp.push({ at: nowMs, ms: latencyMs });
    this.prune(nowMs);
  }

  /** Median of the recent TCP samples, or undefined before the first one. */
  tcpBaseline(): number | undefined {
    return this.tcp.length ? median(this.tcp) : undefined;
  }

  /** The verdict when UDP has been clearly slower for the whole window; otherwise undefined. */
  shouldDemote(nowMs: number): ScreenTransportGateVerdict | undefined {
    this.prune(nowMs);
    const { minSamples, windowMs, absoluteMs, marginMs, defaultBaselineMs } = SCREEN_TRANSPORT_GATE;
    if (this.udp.length < minSamples) return undefined;
    // Both halves of the window must be slow, each on enough frames. One bad
    // second after a still screen (a few old frames, then a burst of late
    // ones) is not "sustained": measured on real runs, that alone tripped it.
    const split = nowMs - windowMs / 2;
    const older = this.udp.filter(sample => sample.at < split).map(sample => sample.ms);
    const newer = this.udp.filter(sample => sample.at >= split).map(sample => sample.ms);
    if (older.length < minSamples / 2 || newer.length < minSamples / 2) return undefined;
    const tcpBaselineMs = this.tcpBaseline();
    const thresholdMs = Math.max(absoluteMs, (tcpBaselineMs ?? defaultBaselineMs) + marginMs);
    if (median(older) <= thresholdMs || median(newer) <= thresholdMs) return undefined;
    const udpMedianMs = median(this.udp.map(sample => sample.ms));
    return { udpMedianMs, ...(tcpBaselineMs !== undefined ? { tcpBaselineMs } : {}), thresholdMs };
  }

  /** Records a demotion and starts the hold; returns when Auto may try UDP again. */
  demoted(nowMs: number): { retryAtMs: number; demotions: number } {
    const { retryMs } = SCREEN_TRANSPORT_GATE;
    this.demotions += 1;
    this.holdUntil = nowMs + retryMs[Math.min(this.demotions - 1, retryMs.length - 1)]!;
    this.udp = [];
    return { retryAtMs: this.holdUntil, demotions: this.demotions };
  }

  /** Whether Auto may start or upgrade to UDP by itself now. */
  udpAllowed(nowMs: number): boolean {
    return nowMs >= this.holdUntil;
  }

  /** UDP stopped or (re)started: its window starts over. */
  udpStopped(): void {
    this.udp = [];
  }

  /** A user-initiated UDP retry ends the current hold; the demotion count stays. */
  liftHold(): void {
    this.holdUntil = -Infinity;
  }

  /** The user changed the preference: demotion count, hold and UDP window start over. The TCP baseline is kept. */
  reset(): void {
    this.demotions = 0;
    this.holdUntil = -Infinity;
    this.udp = [];
  }

  private prune(nowMs: number): void {
    const cutoff = nowMs - SCREEN_TRANSPORT_GATE.windowMs;
    let drop = 0;
    while (drop < this.udp.length && this.udp[drop]!.at < cutoff) drop++;
    if (drop) this.udp.splice(0, drop);
  }
}
