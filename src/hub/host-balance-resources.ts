import os from "node:os";
import {
  hostBalanceResourcesSchema,
  type HostBalanceCpuSource,
  type HostBalanceResources,
} from "../client-protocol/host-balance-resources.js";
import type { HubStore } from "./store.js";

export interface CpuTotals {
  busy: number;
  total: number;
}

export interface CpuSamplerState {
  previousTotals?: CpuTotals;
  previousAt?: number;
  lastDeltaSample?: { percent: number; at: number; windowMs: number };
}

export interface HostBalanceSamplerOptions {
  cpus?: () => os.CpuInfo[];
  loadavg?: () => number[];
  totalmem?: () => number;
  availableMemory?: () => number | undefined;
  freemem?: () => number;
  delay?: (ms: number) => Promise<void>;
  sampleWindowMs?: number;
  now?: () => number;
  state?: CpuSamplerState;
  /** Emit extended CPU telemetry metadata (`cpuSource`, `cpuWindowMs`, `cpuCapturedAt`, `cpuReused`). Kept opt-in so older strict clients parsing v1 keep working. */
  includeMeta?: boolean;
}

const DEFAULT_CPU_SAMPLE_WINDOW_MS = 200;
const DELTA_CACHE_TTL_MS = 2_000;
/** Never compute a "current" utilization delta across a stale multi-minute gap. */
const MAX_DELTA_AGE_MS = 5_000;
/** Minimum total CPU tick delta (ms across all cores) to trust a rapid reuse without re-sleeping. */
const MIN_REUSE_TOTAL_DELTA = 100;
const defaultSamplerState: CpuSamplerState = {};

export function sumCpuTimes(cpus: readonly Pick<os.CpuInfo, "times">[]): CpuTotals {
  let busy = 0;
  let total = 0;
  for (const cpu of cpus) {
    const t = cpu.times;
    const sum = t.user + t.nice + t.sys + t.irq + t.idle;
    busy += sum - t.idle;
    total += sum;
  }
  return { busy, total };
}

export function computeCpuDeltaPercent(previous: CpuTotals, next: CpuTotals): number | undefined {
  const totalDelta = next.total - previous.total;
  const busyDelta = next.busy - previous.busy;
  if (totalDelta <= 0 || busyDelta < 0) return undefined;
  return Math.min(100, Math.max(0, Math.round((busyDelta / totalDelta) * 100)));
}

function defaultAvailableMemory(): number | undefined {
  const proc = process as NodeJS.Process & { availableMemory?: () => number };
  if (typeof proc.availableMemory !== "function") return undefined;
  try {
    const value = proc.availableMemory();
    return Number.isFinite(value) && value >= 0 ? value : undefined;
  } catch {
    return undefined;
  }
}

export function readAvailableMemoryBytes(
  totalBytes: number,
  availableMemory: () => number | undefined = defaultAvailableMemory,
  freemem: () => number = os.freemem,
): number {
  const rawAvailable = availableMemory();
  const raw = rawAvailable !== undefined && Number.isFinite(rawAvailable) && rawAvailable >= 0
    ? rawAvailable
    : freemem();
  if (!Number.isFinite(raw)) return 0;
  return Math.max(0, Math.min(totalBytes, Math.floor(raw)));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface SampledCpuReading {
  percent: number;
  source: HostBalanceCpuSource;
  windowMs?: number;
  capturedAt: number;
  reused: boolean;
}

/**
 * Measure whole-system CPU utilization (0..100%) consistently across macOS, Linux,
 * and Windows using `os.cpus()` kernel tick deltas rather than mixing POSIX 1-minute
 * load averages (`loadavg[0] / cores`, which lag bursts and count Linux I/O wait)
 * with tick deltas (#333). Falls back to `loadavg[0] / cores` ONLY if `os.cpus()`
 * ticks fail to advance, explicitly tagging `source: "loadavg_estimate"`.
 */
async function sampleCpuPercent(
  cores: number,
  loadAvg1m: number,
  initialCpus: readonly os.CpuInfo[],
  options: Required<Pick<HostBalanceSamplerOptions, "cpus" | "delay" | "sampleWindowMs" | "now" | "state">>,
): Promise<SampledCpuReading> {
  const now = options.now();
  if (cores <= 0) return { percent: 0, source: "unavailable", capturedAt: now, reused: false };
  const currentTotals = sumCpuTimes(initialCpus);

  if (options.state.previousTotals) {
    const prevAt = options.state.previousAt;
    const elapsedMs = prevAt !== undefined ? Math.max(0, now - prevAt) : undefined;
    const freshEnough = elapsedMs === undefined || elapsedMs <= MAX_DELTA_AGE_MS;
    const totalDelta = currentTotals.total - options.state.previousTotals.total;
    if (freshEnough && totalDelta > 0) {
      const sufficientWindow = elapsedMs === undefined
        || elapsedMs >= options.sampleWindowMs
        || totalDelta >= MIN_REUSE_TOTAL_DELTA;
      if (sufficientWindow) {
        const delta = computeCpuDeltaPercent(options.state.previousTotals, currentTotals);
        options.state.previousTotals = currentTotals;
        options.state.previousAt = now;
        if (delta !== undefined) {
          const windowMs = elapsedMs ?? options.sampleWindowMs;
          options.state.lastDeltaSample = { percent: delta, at: now, windowMs };
          return { percent: delta, source: "cpu_ticks", windowMs, capturedAt: now, reused: false };
        }
      } else if (options.state.lastDeltaSample && now - options.state.lastDeltaSample.at < DELTA_CACHE_TTL_MS) {
        return {
          percent: options.state.lastDeltaSample.percent,
          source: "cpu_ticks",
          windowMs: options.state.lastDeltaSample.windowMs,
          capturedAt: options.state.lastDeltaSample.at,
          reused: true,
        };
      }
    } else if (
      freshEnough
      && totalDelta === 0
      && options.state.lastDeltaSample
      && now - options.state.lastDeltaSample.at < DELTA_CACHE_TTL_MS
    ) {
      return {
        percent: options.state.lastDeltaSample.percent,
        source: "cpu_ticks",
        windowMs: options.state.lastDeltaSample.windowMs,
        capturedAt: options.state.lastDeltaSample.at,
        reused: true,
      };
    }
  }

  const startedAt = now;
  await options.delay(options.sampleWindowMs);
  const afterAt = options.now();
  const nextTotals = sumCpuTimes(options.cpus());
  options.state.previousTotals = nextTotals;
  options.state.previousAt = afterAt;
  const delta = computeCpuDeltaPercent(currentTotals, nextTotals);
  if (delta !== undefined) {
    const windowMs = Math.max(0, Math.min(60_000, Math.round(afterAt - startedAt) || options.sampleWindowMs));
    options.state.lastDeltaSample = { percent: delta, at: afterAt, windowMs };
    return { percent: delta, source: "cpu_ticks", windowMs, capturedAt: afterAt, reused: false };
  }
  if (loadAvg1m > 0) {
    return {
      percent: Math.min(100, Math.max(0, Math.round((loadAvg1m / cores) * 100))),
      source: "loadavg_estimate",
      capturedAt: afterAt,
      reused: false,
    };
  }
  return { percent: 0, source: "unavailable", capturedAt: afterAt, reused: false };
}

export async function readHostBalanceResources(
  store: HubStore,
  options: HostBalanceSamplerOptions = {},
): Promise<HostBalanceResources> {
  const readCpus = options.cpus ?? os.cpus;
  const readLoadAvg = options.loadavg ?? os.loadavg;
  const readTotalMem = options.totalmem ?? os.totalmem;
  const readAvailMem = options.availableMemory ?? defaultAvailableMemory;
  const readFreeMem = options.freemem ?? os.freemem;
  const delay = options.delay ?? sleep;
  const sampleWindowMs = options.sampleWindowMs ?? DEFAULT_CPU_SAMPLE_WINDOW_MS;
  const now = options.now ?? Date.now;
  const state = options.state ?? defaultSamplerState;

  const cpus = readCpus();
  const cpuCores = Math.max(1, cpus.length || 1);
  const loadAvg1m = Math.max(0, Math.round((readLoadAvg()[0] ?? 0) * 100) / 100);
  const cpuReading = await sampleCpuPercent(cpuCores, loadAvg1m, cpus, {
    cpus: readCpus,
    delay,
    sampleWindowMs,
    now,
    state,
  });

  const memoryTotalBytes = Math.max(1, Math.floor(readTotalMem()));
  const memoryFreeBytes = readAvailableMemoryBytes(memoryTotalBytes, readAvailMem, readFreeMem);
  const memoryUsedPercent = Math.min(
    100,
    Math.max(0, Math.round(((memoryTotalBytes - memoryFreeBytes) / memoryTotalBytes) * 100)),
  );

  const [turnsRow, ticketsRow] = await store.db.serial(async () => {
    const turns = await store.db.get<{ count: number }>(
      "SELECT COUNT(*) AS count FROM messages WHERE author_type='bot' AND status IN ('pending','streaming')",
    );
    const tickets = await store.db.get<{ count: number }>(
      "SELECT COUNT(*) AS count FROM dispatch_tickets WHERE status='working' AND paused=0",
    ).catch(() => ({ count: 0 }));
    return [turns, tickets] as const;
  });

  const includeMeta = options.includeMeta === true;
  return hostBalanceResourcesSchema.parse({
    cpuPercent: cpuReading.percent,
    cpuCores,
    loadAvg1m,
    ...(includeMeta
      ? {
          cpuSource: cpuReading.source,
          ...(cpuReading.windowMs !== undefined ? { cpuWindowMs: cpuReading.windowMs } : {}),
          cpuCapturedAt: Math.max(0, Math.floor(cpuReading.capturedAt)),
          cpuReused: cpuReading.reused,
        }
      : {}),
    memoryUsedPercent,
    memoryFreeBytes,
    memoryTotalBytes,
    activeTurns: Math.max(0, Number(turnsRow?.count ?? 0)),
    activeTickets: Math.max(0, Number(ticketsRow?.count ?? 0)),
    capturedAt: now(),
  });
}
