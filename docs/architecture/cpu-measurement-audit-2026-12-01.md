# CPU Measurement Accuracy & Attribution Audit (#333)

Date: 2026-12-01 · Base audited: `main@516fea92dcda2930f8271ab8b03a65c98b900728`

## 1. Metric Inventory, Normalization, and Cache Semantics

| Metric / Endpoint | Source | Sampling Window | Normalization Basis | Cache / Staleness | Attribution Rules |
| --- | --- | --- | --- | --- | --- |
| **Resource Manager per-process CPU** (`GET /api/host-resources`, `src/hub/host-resources.ts`) — macOS | `ps -eo pid=,ppid=,%cpu=,rss=,comm=` with `LC_ALL=C` | BSD kernel decaying recent CPU average (~1 min decay constant; tracks Activity Monitor / `top` over sustained load) | **Single-core equivalent** (`100% = 1 logical core`; totals can reach `cpuCores × 100%`, matching Activity Monitor & `top` Irix mode). Whole-machine equivalent (`totalCpuPercent / cpuCores`) is surfaced alongside when `> 100%`. | Shared 2.5 s TTL process-table cache + single-flight coalescing. `sampleCached` and `sampledAt` are returned; cached replays do not duplicate sparkline points. | Host PID, desktop App tree, per-Bot gateway + descendant trees. Overlapping/reused PIDs are claimed at most once via `ownedPids`. Shared multi-turn workers without `turnPids` stay honestly grouped at Bot level (`共享进程`) instead of arbitrary splitting. |
| **Resource Manager per-process CPU** — Linux | Two-snapshot `/proc/<pid>/stat` (`utime + stime`, keyed by `(pid, startTimeTicks)`); falls back to `ps` (`sampleMethod: "ps_lifetime_avg"`, tagged Estimated) if `/proc` is unavailable | Elapsed interval between consecutive snapshots (200 ms on cold first sample; up to 30 s between live polls) | **Single-core equivalent** (`100% = 1 logical core`), matching `top` Irix mode. `(pid, startTimeTicks)` prevents PID-reuse spikes. | Same 2.5 s TTL cache + single-flight coalescing. | Same tree attribution & deduplication rules. |
| **Resource Manager per-process CPU** — Windows | PowerShell 5.1 CIM join of `Win32_Process` and `Win32_PerfFormattedData_PerfProc_Process.PercentProcessorTime` (filtering out `IDProcess <= 0`, `_Total`, and `Idle`) | Windows cooked PerfProc counter interval | **Single-core equivalent** (`0 .. cpuCores × 100%`). | Same 2.5 s TTL cache + single-flight coalescing. | Same tree attribution & deduplication rules. |
| **Host load-balancing system CPU** (`GET /api/host-balance-resources`, `src/hub/host-balance-resources.ts`) — macOS / Linux / Windows | `os.cpus()` kernel busy/total tick deltas (`cpuSource: "cpu_ticks"`); falls back to `loadavg[0] / cores` (`cpuSource: "loadavg_estimate"`) **only** when `os.cpus()` ticks fail to advance | Bounded live tick window: 200 ms default cold/stale sample, reused across calls within 5 s when `totalDelta >= 100` ticks or elapsed `>= sampleWindowMs`; rapid `< 2 s` calls reuse `lastDeltaSample` | **Whole-system normalized** (`0–100%` across all logical cores). `loadAvg1m` is kept as its own separate field. | 2 s delta cache for rapid sub-window calls; `previousTotals` older than 5 s is discarded so idle-to-busy bursts never average over multi-minute gaps. | Whole-host metric (not per-process). |

## 2. Discrepancies Found in Baseline Audit & Fixes Applied

1. **POSIX `loadavg[0] / cores` distorted whole-system CPU utilization (`src/hub/host-balance-resources.ts`)**:
   - Baseline preferred `loadavg[0] / cores` whenever `loadAvg1m > 0`, silently switching to `os.cpus()` tick deltas only when `loadAvg1m === 0`.
   - On a 10-core macOS host (see Section 3), `loadavg[0] / cores` over-reported idle CPU by **+20.1 pp** (41.7% vs `top` 21.6%) and under-reported a 10-core all-core saturation burst by **-59.4 pp** (40.6% vs `top` 100.0%). On Linux, `loadavg` also counts `TASK_UNINTERRUPTIBLE` disk I/O wait as CPU load.
   - **Fix**: Unified macOS, Linux, and Windows onto bounded `os.cpus()` kernel tick deltas (`cpuSource: "cpu_ticks"`), reserving `loadavg[0] / cores` strictly as an explicitly labeled fallback (`cpuSource: "loadavg_estimate"`) if `os.cpus()` ticks fail to advance.
2. **Stale/jittery delta windows in `host-balance-resources.ts`**:
   - Baseline reused `previousTotals` regardless of elapsed age (averaging across minutes-long gaps) and did not guard against sub-window jitter.
   - **Fix**: Bounded delta reuse (`MAX_DELTA_AGE_MS = 5_000`, `MIN_REUSE_TOTAL_DELTA = 100`, default `sampleWindowMs = 200`) and recorded `cpuWindowMs`.
3. **Linux `ps -eo %cpu` measures process lifetime average instead of recent CPU (`src/hub/host-resources.ts`)**:
   - On Linux (`procps`), `ps %cpu` equals `total_cputime / process_uptime`, hiding sudden spikes on long-lived persistent engine workers (`codex app-server`, `claude`, `pi`).
   - **Fix**: Added `/proc/<pid>/stat` two-snapshot tick delta sampling keyed by `(pid, startTimeTicks)` (immune to PID reuse and process names with spaces/parentheses), with fallback to `ps` explicitly tagged `sampleMethod: "ps_lifetime_avg"`.
4. **Windows `_Total` / `Idle` counter rows and POSIX locale hygiene (`src/hub/host-resources.ts`)**:
   - Filtered `IDProcess > 0`, `Name -ne '_Total'`, `Name -ne 'Idle'` in the PowerShell 5.1 script and JSON parser, and enforced `LC_ALL=C` for POSIX `ps`.
5. **PID reuse / overlap double-counting and cached sparkline duplication (`src/hub/host-resources.ts`)**:
   - Checked `ownedPids` before claiming Bot gateways and descendants so overlapping/reused PIDs cannot be counted twice in aggregate totals.
   - Stopped appending duplicate sparkline points when returning the same cached `sampledAt` snapshot.
6. **UI clarity (`client/src/ResourcesPanel.tsx`)**:
   - Displays per-core scale & logical core count (`100% = 1 core · N cores`), whole-machine equivalent when aggregate CPU `> 100%`, sample timestamp, `Cached sample` / `Previous reading` (stale) badges, `Estimated` badge for fallback modes, and existing shared-worker attribution notes.

## 3. Empirical Comparison on macOS (10-Core Apple Silicon)

Measured on this macOS host (`10` logical cores) using aligned ~1 s observation windows comparing `top -l 2 -n 0 -s 1` (whole-system `100 - idle%`), `os.cpus()` tick delta, legacy `loadavg[0] / cores`, and `ps -o pid=,%cpu=`.

| Scenario | `top` Whole-System % | `os.cpus()` Delta % | Delta Error vs `top` | Legacy `loadavg[0]/cores` % | Legacy Error vs `top` | `ps %cpu` Worker Sum (Single-Core Scale) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Idle (background desktop) | 21.6% | 22.8% | +1.2 pp | 41.7% | +20.1 pp | — |
| Sustained single-core burn (1 worker) | 20.2% | 23.4% | +3.2 pp | 40.0% | +19.8 pp | 99.9% (1 worker) |
| Sustained 4-core burn (4 workers) | 73.0% | 69.4% | -3.6 pp | 43.2% | -29.8 pp | 386.4% (96.4–96.7% each) |
| Sustained all-core burn (10 workers) | 100.0% | 100.0% | 0.0 pp | 40.6% | -59.4 pp | 865.7% (10 workers; 100% saturated) |
| Bursty 50% duty cycle (150 ms on / 150 ms off) | 23.2% | 25.9% | +2.7 pp | 43.2% | +20.0 pp | 45.9% (1 worker) |

### Defined Tolerances
- **Whole-system `os.cpus()` delta vs `top` (aligned 1 s window)**: within **±5 percentage points** (observed range across all 5 macOS scenarios: `-3.6` to `+3.2` pp).
- **Sustained per-process `ps %cpu` on macOS vs ideal thread saturation**: within **±10% relative** under steady load (observed: 96.4–99.9% per saturated core; 45.9% vs 50% nominal duty burst).

## 4. Platform Verification Boundaries

- **Verified live on macOS**: `top` vs `os.cpus()` delta vs legacy `loadavg[0]/cores` vs `ps %cpu` across idle, single-core, 4-core, all-core, and 50%-duty burst workloads.
- **Verified by code audit + deterministic unit tests (NOT live OS machines)**:
  - **Windows** (`Win32_PerfFormattedData_PerfProc_Process` vs Task Manager / `typeperf`) was not run on a physical Windows host in this macOS environment.
  - **Linux** (`/proc/<pid>/stat` two-snapshot tick deltas vs `top`) was verified with deterministic parser, multi-core, and PID-reuse unit tests rather than a live Linux kernel.
