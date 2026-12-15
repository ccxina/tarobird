import { describe, expect, it } from "vitest";
import { SCREEN_TRANSPORT_GATE, ScreenTransportGate } from "../src/screen-transport-gate.js";

/** Records `count` UDP samples spread evenly over `spanMs`, ending at `endMs`. */
function feedUdp(gate: ScreenTransportGate, latencies: number[] | ((index: number) => number), count: number, spanMs: number, endMs: number) {
  for (let i = 0; i < count; i++) {
    const at = endMs - spanMs + (count === 1 ? spanMs : (spanMs * i) / (count - 1));
    gate.recordUdp(at, typeof latencies === "function" ? latencies(i) : latencies[i % latencies.length]!);
  }
}

describe("ScreenTransportGate (#747 m1 Auto quality gate)", () => {
  it("exposes the agreed thresholds", () => {
    expect(SCREEN_TRANSPORT_GATE).toEqual({ windowMs: 5000, minSamples: 30, absoluteMs: 150, marginMs: 100, baselineSamples: 120, defaultBaselineMs: 50, retryMs: [60_000, 180_000, 600_000] });
    expect(Object.isFrozen(SCREEN_TRANSPORT_GATE)).toBe(true);
    expect(Object.isFrozen(SCREEN_TRANSPORT_GATE.retryMs)).toBe(true);
  });

  it("does not demote below minSamples", () => {
    const gate = new ScreenTransportGate();
    feedUdp(gate, [400], SCREEN_TRANSPORT_GATE.minSamples - 1, 4900, 10_000);
    expect(gate.shouldDemote(10_000)).toBeUndefined();
    const enough = new ScreenTransportGate();
    feedUdp(enough, [400], SCREEN_TRANSPORT_GATE.minSamples, 4900, 10_000);
    expect(enough.shouldDemote(10_000)).toBeDefined();
  });

  it("needs both halves of the window to be slow, each on enough frames", () => {
    // A still screen (1 fps) and then one bad second of motion: not sustained.
    const burst = new ScreenTransportGate();
    feedUdp(burst, [400], 4, 3000, 9_000);
    feedUdp(burst, [400], 40, 900, 10_000);
    expect(burst.shouldDemote(10_000)).toBeUndefined();
    // The same slow motion carried on for the whole window does demote.
    feedUdp(burst, [400], 120, 2900, 13_000);
    expect(burst.shouldDemote(13_000)).toMatchObject({ udpMedianMs: 400 });

    // Slow first, recovered since: the newer half is fine, so UDP stays.
    const recovered = new ScreenTransportGate();
    feedUdp(recovered, [400], 40, 2400, 7_400);
    feedUdp(recovered, [30], 30, 2400, 10_000);
    expect(recovered.shouldDemote(10_000)).toBeUndefined();
    // Fine first, slow only in the newer half: not yet.
    const justStarted = new ScreenTransportGate();
    feedUdp(justStarted, [30], 30, 2400, 7_400);
    feedUdp(justStarted, [400], 60, 2400, 10_000);
    expect(justStarted.shouldDemote(10_000)).toBeUndefined();
  });

  it("drops samples older than the window", () => {
    const gate = new ScreenTransportGate();
    feedUdp(gate, [400], 40, 4900, 10_000);
    expect(gate.shouldDemote(10_000)).toBeDefined();
    // 3 s later only the samples from the last 2 s remain in the window: too young and too few.
    expect(gate.shouldDemote(13_000)).toBeUndefined();
  });

  it("demotes without a TCP baseline when the median exceeds max(absolute, default + margin)", () => {
    const gate = new ScreenTransportGate();
    expect(gate.tcpBaseline()).toBeUndefined();
    feedUdp(gate, [150], 40, 4900, 10_000);
    // 150 is not greater than max(150, 50 + 100) = 150.
    expect(gate.shouldDemote(10_000)).toBeUndefined();
    gate.udpStopped();
    feedUdp(gate, [151], 40, 4900, 20_000);
    expect(gate.shouldDemote(20_000)).toEqual({ udpMedianMs: 151, thresholdMs: 150 });
  });

  it("demotes with a TCP baseline and a high baseline raises the threshold", () => {
    const low = new ScreenTransportGate();
    for (let i = 0; i < 20; i++) low.recordTcp(i * 16, 30);
    feedUdp(low, [200], 40, 4900, 10_000);
    expect(low.shouldDemote(10_000)).toEqual({ udpMedianMs: 200, tcpBaselineMs: 30, thresholdMs: 150 });

    const high = new ScreenTransportGate();
    for (let i = 0; i < 20; i++) high.recordTcp(i * 16, 180);
    feedUdp(high, [200], 40, 4900, 10_000);
    // Threshold is 180 + 100 = 280: a 200 ms UDP median is not "clearly slower".
    expect(high.shouldDemote(10_000)).toBeUndefined();
    high.udpStopped();
    feedUdp(high, [300], 40, 4900, 20_000);
    expect(high.shouldDemote(20_000)).toEqual({ udpMedianMs: 300, tcpBaselineMs: 180, thresholdMs: 280 });
  });

  it("keeps only the last baselineSamples TCP samples", () => {
    const gate = new ScreenTransportGate();
    for (let i = 0; i < SCREEN_TRANSPORT_GATE.baselineSamples; i++) gate.recordTcp(i, 500);
    expect(gate.tcpBaseline()).toBe(500);
    for (let i = 0; i < SCREEN_TRANSPORT_GATE.baselineSamples; i++) gate.recordTcp(1000 + i, 20);
    expect(gate.tcpBaseline()).toBe(20);
  });

  it("is not triggered by slow outliers when the median is low (p95 300 ms, median 30 ms)", () => {
    const gate = new ScreenTransportGate();
    // 100 samples: 90 at 30 ms, 10 at 300 ms -> p95 = 300 ms, median = 30 ms.
    feedUdp(gate, i => (i % 10 === 9 ? 300 : 30), 100, 4900, 10_000);
    expect(gate.shouldDemote(10_000)).toBeUndefined();
  });

  it("ignores non-finite and negative samples", () => {
    const gate = new ScreenTransportGate();
    gate.recordTcp(0, Number.NaN);
    gate.recordTcp(0, -5);
    gate.recordTcp(0, Number.POSITIVE_INFINITY);
    expect(gate.tcpBaseline()).toBeUndefined();
    feedUdp(gate, [Number.NaN, -1, Number.POSITIVE_INFINITY], 60, 4900, 10_000);
    expect(gate.shouldDemote(10_000)).toBeUndefined();
    gate.recordUdp(Number.NaN, 400);
    expect(gate.shouldDemote(10_000)).toBeUndefined();
  });

  it("follows the 60 s / 180 s / 600 s / 600 s retry schedule and clears the UDP window on demotion", () => {
    const gate = new ScreenTransportGate();
    expect(gate.udpAllowed(0)).toBe(true);
    const holds: number[] = [];
    let now = 10_000;
    for (let n = 0; n < 4; n++) {
      feedUdp(gate, [400], 40, 4900, now);
      expect(gate.shouldDemote(now)).toBeDefined();
      const { retryAtMs, demotions } = gate.demoted(now);
      expect(demotions).toBe(n + 1);
      holds.push(retryAtMs - now);
      expect(gate.shouldDemote(now)).toBeUndefined();
      expect(gate.udpAllowed(retryAtMs - 1)).toBe(false);
      expect(gate.udpAllowed(retryAtMs)).toBe(true);
      now = retryAtMs + 10_000;
    }
    expect(holds).toEqual([60_000, 180_000, 600_000, 600_000]);
  });

  it("reset() starts the count, hold and UDP window over but keeps the TCP baseline", () => {
    const gate = new ScreenTransportGate();
    gate.recordTcp(0, 40);
    feedUdp(gate, [400], 40, 4900, 10_000);
    gate.demoted(10_000);
    gate.demoted(80_000);
    expect(gate.udpAllowed(100_000)).toBe(false);
    feedUdp(gate, [400], 40, 4900, 100_000);
    gate.reset();
    expect(gate.udpAllowed(100_000)).toBe(true);
    expect(gate.shouldDemote(100_000)).toBeUndefined();
    expect(gate.tcpBaseline()).toBe(40);
    expect(gate.demoted(200_000).retryAtMs).toBe(260_000);
  });

  it("liftHold() ends the hold but keeps the demotion count", () => {
    const gate = new ScreenTransportGate();
    gate.demoted(0);
    expect(gate.udpAllowed(1000)).toBe(false);
    gate.liftHold();
    expect(gate.udpAllowed(1000)).toBe(true);
    expect(gate.demoted(2000).retryAtMs).toBe(182_000);
  });
});
