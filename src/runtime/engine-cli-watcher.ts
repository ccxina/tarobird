import type { ChildProcess } from "node:child_process";
import { statSync, watch, type FSWatcher } from "node:fs";
import type { InstanceEngine } from "../state/instance-config.js";
import { inspectEngineCli, pickEngineLaunchEnv, type EngineCliSnapshot } from "./engine-cli-fingerprint.js";

export const DEFAULT_CLI_WATCH_POLL_MS = 5_000;
export const DEFAULT_CLI_WATCH_SETTLE_MS = 1_000;

export interface EngineCliWatcherOptions {
  enabled?: boolean;
  pollIntervalMs?: number;
  settleMs?: number;
  now?: () => number;
  inspect?: (engine: InstanceEngine, env: NodeJS.ProcessEnv) => EngineCliSnapshot;
  isPaused?: () => boolean;
  onUpdateDetected: (event: {
    botId: string;
    child: ChildProcess;
    engine: InstanceEngine;
    previous: EngineCliSnapshot;
    current: EngineCliSnapshot;
  }) => Promise<boolean>;
}

interface TrackedEntry {
  botId: string;
  child: ChildProcess;
  engine: InstanceEngine;
  launchEnv: NodeJS.ProcessEnv;
  envKey: string;
  baseline: EngineCliSnapshot;
  watchDirs: string[];
  pending?: { fingerprint: string; observedAt: number; snapshot: EngineCliSnapshot };
  restartRequested: boolean;
  restartInFlight: boolean;
}

/** Watches on-disk CLI installations for active managed Bots on this Host and
 * requests an idle restart only for Bots whose bound CLI installation changed
 * (including same-path, same-version reinstalls and in-place replacements). */
export class EngineCliWatcher {
  private readonly enabled: boolean;
  private readonly pollIntervalMs: number;
  private readonly settleMs: number;
  private readonly now: () => number;
  private readonly inspect: (engine: InstanceEngine, env: NodeJS.ProcessEnv) => EngineCliSnapshot;
  private readonly isPaused: () => boolean;
  private readonly onUpdateDetected: EngineCliWatcherOptions["onUpdateDetected"];

  private readonly tracked = new Map<string, TrackedEntry>();
  private readonly dirWatchers = new Map<string, { watcher: FSWatcher; devIno: string }>();
  private pollTimer?: ReturnType<typeof setInterval>;
  private fsDebounceTimer?: ReturnType<typeof setTimeout>;
  private settleTimer?: ReturnType<typeof setTimeout>;
  private closed = false;

  constructor(options: EngineCliWatcherOptions) {
    this.enabled = options.enabled !== false;
    this.pollIntervalMs = Math.max(25, options.pollIntervalMs ?? DEFAULT_CLI_WATCH_POLL_MS);
    this.settleMs = Math.max(0, options.settleMs ?? DEFAULT_CLI_WATCH_SETTLE_MS);
    this.now = options.now ?? (() => Date.now());
    this.inspect = options.inspect ?? ((engine, env) => inspectEngineCli(engine, env));
    this.isPaused = options.isPaused ?? (() => false);
    this.onUpdateDetected = options.onUpdateDetected;
  }

  track(
    botId: string,
    child: ChildProcess,
    engine: InstanceEngine,
    env: NodeJS.ProcessEnv,
    baseline?: EngineCliSnapshot,
  ): EngineCliSnapshot {
    const launchEnv = pickEngineLaunchEnv(env);
    const snapshot = baseline ?? this.inspect(engine, launchEnv);
    if (!this.enabled || this.closed) return snapshot;
    const envKey = JSON.stringify([engine, Object.entries(launchEnv).sort(([a], [b]) => a.localeCompare(b))]);
    this.tracked.set(botId, {
      botId,
      child,
      engine,
      launchEnv,
      envKey,
      baseline: snapshot,
      watchDirs: [...snapshot.watchDirs],
      restartRequested: false,
      restartInFlight: false,
    });
    this.syncWatchers();
    this.syncTimers();
    return snapshot;
  }

  /** Accepts the worker's own startup snapshot (taken right before adapter init)
   * and authoritative launch environment so parent watching always re-resolves
   * the exact CLI installation the running worker bound to. */
  updateBaseline(
    botId: string,
    child: ChildProcess,
    snapshot: EngineCliSnapshot,
    launchEnv?: NodeJS.ProcessEnv,
  ): void {
    const entry = this.tracked.get(botId);
    if (!entry || entry.child !== child || entry.restartRequested || entry.restartInFlight) return;
    let envChanged = false;
    if (launchEnv) {
      const nextLaunchEnv = pickEngineLaunchEnv(launchEnv);
      const nextEnvKey = JSON.stringify([snapshot.engine, Object.entries(nextLaunchEnv).sort(([a], [b]) => a.localeCompare(b))]);
      if (nextEnvKey !== entry.envKey) {
        entry.launchEnv = nextLaunchEnv;
        entry.envKey = nextEnvKey;
        envChanged = true;
      }
    }
    entry.engine = snapshot.engine;
    entry.watchDirs = [...snapshot.watchDirs];
    if (snapshot.fingerprint) {
      entry.baseline = snapshot;
      if (envChanged || entry.pending?.fingerprint === snapshot.fingerprint) entry.pending = undefined;
    } else if (envChanged) {
      entry.baseline = snapshot;
      entry.pending = undefined;
    }
    this.syncWatchers();
  }

  untrack(botId: string, child?: ChildProcess): void {
    const entry = this.tracked.get(botId);
    if (!entry || (child && entry.child !== child)) return;
    this.tracked.delete(botId);
    this.syncWatchers();
    this.syncTimers();
  }

  /** Inspects all tracked Bots' bound CLI installations once and triggers idle
   * restart for any installation whose replacement has settled. */
  checkNow(): void {
    if (!this.enabled || this.closed || this.tracked.size === 0 || this.isPaused()) return;
    const at = this.now();
    const cache = new Map<string, EngineCliSnapshot>();
    let watchDirsChanged = false;
    let earliestRemainingSettleMs: number | undefined;

    for (const entry of [...this.tracked.values()]) {
      if (entry.child.exitCode !== null || entry.child.signalCode !== null) {
        this.tracked.delete(entry.botId);
        watchDirsChanged = true;
        continue;
      }
      if (entry.restartInFlight) continue;

      let current = cache.get(entry.envKey);
      if (!current) {
        current = this.inspect(entry.engine, entry.launchEnv);
        cache.set(entry.envKey, current);
      }

      if (current.watchDirs.join("\0") !== entry.watchDirs.join("\0")) {
        entry.watchDirs = [...current.watchDirs];
        watchDirsChanged = true;
      }

      // Never restart while the binary is temporarily absent mid-reinstall or
      // when no initial on-disk fingerprint was available at worker launch.
      if (!current.fingerprint || !entry.baseline.fingerprint) {
        entry.pending = undefined;
        continue;
      }

      if (current.fingerprint === entry.baseline.fingerprint) {
        entry.pending = undefined;
        continue;
      }

      if (entry.restartRequested) {
        // Already queued idle restart on this child; when it exits, the
        // replacement worker will boot directly with whatever latest CLI is on disk.
        entry.pending = { fingerprint: current.fingerprint, observedAt: at, snapshot: current };
        continue;
      }

      if (!entry.pending || entry.pending.fingerprint !== current.fingerprint) {
        entry.pending = { fingerprint: current.fingerprint, observedAt: at, snapshot: current };
        if (this.settleMs > 0) {
          earliestRemainingSettleMs = earliestRemainingSettleMs === undefined
            ? this.settleMs
            : Math.min(earliestRemainingSettleMs, this.settleMs);
          continue;
        }
      }

      const elapsed = at - entry.pending.observedAt;
      if (elapsed < this.settleMs) {
        const remaining = Math.max(1, this.settleMs - elapsed);
        earliestRemainingSettleMs = earliestRemainingSettleMs === undefined
          ? remaining
          : Math.min(earliestRemainingSettleMs, remaining);
        continue;
      }

      const snapshot = current;
      entry.restartInFlight = true;
      void this.onUpdateDetected({
        botId: entry.botId,
        child: entry.child,
        engine: entry.engine,
        previous: entry.baseline,
        current: snapshot,
      }).then((confirmed) => {
        if (this.tracked.get(entry.botId)?.child !== entry.child) return;
        if (confirmed) entry.restartRequested = true;
      }, () => undefined).finally(() => {
        if (this.tracked.get(entry.botId)?.child === entry.child) {
          entry.restartInFlight = false;
        }
      });
    }

    if (watchDirsChanged || this.hasStaleDirWatchers()) {
      this.syncWatchers();
      this.syncTimers();
    }
    if (earliestRemainingSettleMs !== undefined && !this.closed && this.tracked.size > 0) {
      this.scheduleSettleCheck(earliestRemainingSettleMs);
    }
  }

  close(): void {
    this.closed = true;
    this.tracked.clear();
    if (this.pollTimer) { clearInterval(this.pollTimer); this.pollTimer = undefined; }
    if (this.fsDebounceTimer) { clearTimeout(this.fsDebounceTimer); this.fsDebounceTimer = undefined; }
    if (this.settleTimer) { clearTimeout(this.settleTimer); this.settleTimer = undefined; }
    for (const { watcher } of this.dirWatchers.values()) {
      try { watcher.close(); } catch { /* ignore */ }
    }
    this.dirWatchers.clear();
  }

  private dirDevIno(dir: string): string | undefined {
    try {
      const info = statSync(dir, { bigint: true });
      return info.isDirectory() ? `${info.dev}:${info.ino}` : undefined;
    } catch {
      return undefined;
    }
  }

  private hasStaleDirWatchers(): boolean {
    for (const [dir, entry] of this.dirWatchers) {
      if (this.dirDevIno(dir) !== entry.devIno) return true;
    }
    return false;
  }

  private scheduleFsCheck(): void {
    if (this.closed || this.tracked.size === 0) return;
    if (this.fsDebounceTimer) clearTimeout(this.fsDebounceTimer);
    const delayMs = Math.min(100, Math.max(15, Math.floor(this.settleMs / 4)));
    this.fsDebounceTimer = setTimeout(() => {
      this.fsDebounceTimer = undefined;
      this.checkNow();
    }, delayMs);
    this.fsDebounceTimer.unref?.();
  }

  private scheduleSettleCheck(delayMs: number): void {
    if (this.closed || this.tracked.size === 0) return;
    if (this.settleTimer) clearTimeout(this.settleTimer);
    this.settleTimer = setTimeout(() => {
      this.settleTimer = undefined;
      this.checkNow();
    }, Math.max(10, delayMs + 5));
    this.settleTimer.unref?.();
  }

  private syncTimers(): void {
    if (this.closed || !this.enabled || this.tracked.size === 0) {
      if (this.pollTimer) { clearInterval(this.pollTimer); this.pollTimer = undefined; }
      if (this.fsDebounceTimer) { clearTimeout(this.fsDebounceTimer); this.fsDebounceTimer = undefined; }
      if (this.settleTimer) { clearTimeout(this.settleTimer); this.settleTimer = undefined; }
      return;
    }
    if (!this.pollTimer) {
      this.pollTimer = setInterval(() => this.checkNow(), this.pollIntervalMs);
      this.pollTimer.unref?.();
    }
  }

  private syncWatchers(): void {
    const desired = new Set<string>();
    if (!this.closed && this.enabled) {
      for (const entry of this.tracked.values()) {
        for (const dir of entry.watchDirs) desired.add(dir);
      }
    }
    for (const [dir, entry] of this.dirWatchers) {
      const currentDevIno = desired.has(dir) ? this.dirDevIno(dir) : undefined;
      if (!currentDevIno || currentDevIno !== entry.devIno) {
        this.dirWatchers.delete(dir);
        try { entry.watcher.close(); } catch { /* ignore */ }
      }
    }
    for (const dir of desired) {
      if (this.dirWatchers.has(dir)) continue;
      const devIno = this.dirDevIno(dir);
      if (!devIno) continue;
      try {
        const watcher = watch(dir, { persistent: false }, () => this.scheduleFsCheck());
        const record = { watcher, devIno };
        watcher.on("error", () => {
          if (this.dirWatchers.get(dir) === record) this.dirWatchers.delete(dir);
          try { watcher.close(); } catch { /* ignore */ }
        });
        this.dirWatchers.set(dir, record);
      } catch {
        // Non-watchable path or EMFILE: periodic poll remains active.
      }
    }
  }
}
