import { createHash } from "node:crypto";
import { connect as tlsConnect } from "node:tls";
import { z } from "zod";
import { isLoopbackOrUnspecified } from "../client-protocol/loopback-address.js";
import {
  RELAY_CERT_IMMINENT_HOURS,
  RELAY_CERT_WARNING_HOURS,
  relayCertAlertSchema,
  type RelayCertAlert,
} from "../client-protocol/relay-cert-alerts.js";
import { isRelayRoute, routeUrlSchema, type Route } from "../client-protocol/routes.js";
import { probeManagedRelay } from "../host-cli/managed-relay-probe.js";
import { readHubConfig } from "./config.js";
import type { HubDatabase } from "./database.js";

export const RELAY_CERT_MONITOR_META_KEY = "relay_cert_monitor:v1";
const DEFAULT_INTERVAL_MS = 30 * 60_000;
const DEFAULT_INITIAL_DELAY_MS = 15_000;
const DEFAULT_UNREACHABLE_THRESHOLD = 2;

export type RelayCertTarget = {
  routeName: "VPS" | "Cloudflare";
  url: string;
  label?: string;
};

export type RelayCertProbeResult =
  | { kind: "verified"; fingerprint256: string; expiresAt: string }
  | { kind: "expired"; expiresAt?: string; fingerprint256?: string; errorCode: string }
  | { kind: "identity_mismatch"; errorCode: string }
  | { kind: "unreachable"; errorCode: string };

const storedEntrySchema = z.object({
  url: routeUrlSchema,
  routeName: z.enum(["VPS", "Cloudflare"]),
  label: z.string().max(40).optional(),
  status: z.enum(["healthy", "expiring", "imminent", "expired", "unreachable", "identity_mismatch"]),
  expiresAt: z.string().datetime().optional(),
  fingerprint256: z.string().max(128).optional(),
  checkedAt: z.number().int().nonnegative(),
  /** Last successful trusted check (any expiry) on this route. */
  lastVerifiedAt: z.number().int().nonnegative().optional(),
  incidentId: z.string().min(1).max(128).optional(),
  firstSeenAt: z.number().int().nonnegative().optional(),
  notifiedLevel: z.enum(["expiring", "imminent", "expired", "identity_mismatch"]).optional(),
  consecutiveUnreachable: z.number().int().nonnegative().optional(),
  errorCode: z.string().max(64).optional(),
}).strict();

const storedStateSchema = z.record(z.string(), storedEntrySchema);
type StoredEntry = z.infer<typeof storedEntrySchema>;

function isExpiredTlsError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = "code" in error && typeof error.code === "string" ? error.code : "";
  const message = error instanceof Error ? error.message : String(error);
  return code === "CERT_HAS_EXPIRED" || /certificate has expired/i.test(message);
}

function classifyErrorCode(error: unknown): string {
  if (error && typeof error === "object" && "code" in error && typeof error.code === "string" && error.code) {
    return error.code.slice(0, 64);
  }
  if (error instanceof Error && error.message) {
    return error.message.replace(/[^A-Za-z0-9_.-]+/g, "_").slice(0, 64) || "probe_failed";
  }
  return "probe_failed";
}

/** Read-only TLS handshake inspection used ONLY after trusted probeManagedRelay
 * failed with CERT_HAS_EXPIRED, to surface the expired certificate's actual
 * valid_to timestamp and fingerprint. Sends zero HTTP bytes or credentials. */
export function inspectExpiredRelayLeaf(
  origin: URL,
  signal?: AbortSignal,
): Promise<{ expiresAt?: string; fingerprint256?: string }> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve({});
    const port = origin.port ? Number(origin.port) : 443;
    const host = origin.hostname.replace(/^\[|\]$/g, "");
    const isIp = /^[\d.]+$/.test(host) || host.includes(":");
    let settled = false;
    const finish = (value: { expiresAt?: string; fingerprint256?: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      socket.destroy();
      resolve(value);
    };
    const onAbort = () => finish({});
    const socket = tlsConnect({
      host,
      port,
      ...(isIp ? {} : { servername: host }),
      rejectUnauthorized: false,
    }, () => {
      try {
        const peer = socket.getPeerCertificate(false);
        const expiryMs = peer?.valid_to ? Date.parse(peer.valid_to) : NaN;
        finish({
          ...(Number.isFinite(expiryMs) ? { expiresAt: new Date(expiryMs).toISOString() } : {}),
          ...(typeof peer?.fingerprint256 === "string" && peer.fingerprint256 ? { fingerprint256: peer.fingerprint256 } : {}),
        });
      } catch {
        finish({});
      }
    });
    const timer = setTimeout(() => finish({}), 4_000);
    timer.unref();
    signal?.addEventListener("abort", onAbort, { once: true });
    socket.once("error", () => finish({}));
  });
}

/** Default live probe built directly on top of probeManagedRelay (#720):
 * verifies trusted TLS, hostname/SAN, served leaf expiry, and paired Hub key. */
export async function probeRelayCertificateLive(
  target: RelayCertTarget,
  hubPublicKey: string,
  options: { ca?: string; signal?: AbortSignal; now?: () => number } = {},
): Promise<RelayCertProbeResult> {
  const origin = new URL(target.url);
  try {
    const served = await probeManagedRelay(origin, hubPublicKey, undefined, options.ca, options.signal);
    const expiryMs = Date.parse(served.expiresAt);
    const now = (options.now ?? Date.now)();
    if (Number.isFinite(expiryMs) && expiryMs <= now) {
      return {
        kind: "expired",
        expiresAt: served.expiresAt,
        fingerprint256: served.fingerprint256,
        errorCode: "CERT_HAS_EXPIRED",
      };
    }
    return { kind: "verified", fingerprint256: served.fingerprint256, expiresAt: served.expiresAt };
  } catch (error) {
    if (error instanceof Error && error.message === "managed_relay_probe_identity_mismatch") {
      return { kind: "identity_mismatch", errorCode: "managed_relay_probe_identity_mismatch" };
    }
    if (isExpiredTlsError(error)) {
      const leaf = await inspectExpiredRelayLeaf(origin, options.signal).catch(() => ({}));
      return {
        kind: "expired",
        ...leaf,
        errorCode: "CERT_HAS_EXPIRED",
      };
    }
    return { kind: "unreachable", errorCode: classifyErrorCode(error) };
  }
}

export function extractPublicRelayTargets(
  routes: readonly Route[],
  allowLoopback = false,
): RelayCertTarget[] {
  const seen = new Set<string>();
  const targets: RelayCertTarget[] = [];
  for (const route of routes) {
    if (!isRelayRoute(route)) continue;
    let parsed: URL;
    try {
      parsed = new URL(route.url);
    } catch {
      continue;
    }
    if (parsed.protocol !== "https:") continue;
    if (!allowLoopback && isLoopbackOrUnspecified(parsed.hostname)) continue;
    if (seen.has(parsed.origin)) continue;
    seen.add(parsed.origin);
    targets.push({
      routeName: route.name as "VPS" | "Cloudflare",
      url: parsed.origin,
      ...(route.label ? { label: route.label } : {}),
    });
  }
  return targets;
}

export interface RelayCertMonitorOptions {
  db: HubDatabase;
  stateDir: string;
  hubPublicKey: string;
  getHostName: () => Promise<string>;
  getSharedRoutes: () => Promise<readonly Route[]>;
  onAlertsChanged?: (alerts: RelayCertAlert[]) => void;
  onAlertTriggered?: (alert: RelayCertAlert) => Promise<void | { deferred?: boolean }>;
  onAudit?: (kind: string, detail: Record<string, string | number | boolean>) => Promise<void>;
  onWarning?: (code: string) => void;
  probe?: (target: RelayCertTarget, signal: AbortSignal) => Promise<RelayCertProbeResult>;
  now?: () => number;
  intervalMs?: number;
  initialDelayMs?: number;
  warningHours?: number;
  imminentHours?: number;
  unreachableThreshold?: number;
  allowLoopback?: boolean;
  ca?: string;
}

function stableAlertId(url: string, incidentId: string, status: string): string {
  return `cert_${createHash("sha256").update(`${url}\0${incidentId}\0${status}`).digest("hex").slice(0, 28)}`;
}

function stableIncidentId(url: string, discriminator: string): string {
  return `inc_${createHash("sha256").update(`${url}\0${discriminator}`).digest("hex").slice(0, 24)}`;
}

function severityRank(level: StoredEntry["notifiedLevel"] | undefined): number {
  switch (level) {
    case "expiring": return 1;
    case "imminent": return 2;
    case "expired": return 3;
    case "identity_mismatch": return 3;
    default: return 0;
  }
}

export class RelayCertMonitor {
  private initialTimer?: ReturnType<typeof setTimeout>;
  private timer?: ReturnType<typeof setInterval>;
  private pending?: Promise<RelayCertAlert[]>;
  private abort = new AbortController();
  private stopped = false;
  private cachedAlerts: RelayCertAlert[] = [];
  private lastSignature = "[]";

  constructor(private readonly options: RelayCertMonitorOptions) {}

  activeAlerts(): RelayCertAlert[] {
    return this.cachedAlerts.map(alert => ({ ...alert }));
  }

  /** Hydrate persisted active alerts from SQLite on startup without waiting for a probe. */
  async hydrate(): Promise<RelayCertAlert[]> {
    const [state, hostName] = await Promise.all([this.loadState(), this.safeHostName()]);
    const alerts = this.buildAlerts(state, hostName);
    this.cachedAlerts = alerts;
    this.lastSignature = JSON.stringify(alerts);
    return this.activeAlerts();
  }

  start(): void {
    if (this.timer || this.initialTimer) return;
    this.stopped = false;
    this.abort = new AbortController();
    const initialDelay = this.options.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS;
    const interval = this.options.intervalMs ?? DEFAULT_INTERVAL_MS;
    this.initialTimer = setTimeout(() => {
      this.initialTimer = undefined;
      if (this.stopped) return;
      void this.tick().catch(() => this.options.onWarning?.("relay_cert_monitor_failed"));
      this.timer = setInterval(() => {
        void this.tick().catch(() => this.options.onWarning?.("relay_cert_monitor_failed"));
      }, interval);
      this.timer.unref();
    }, initialDelay);
    this.initialTimer.unref();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.abort.abort();
    if (this.initialTimer) clearTimeout(this.initialTimer);
    if (this.timer) clearInterval(this.timer);
    this.initialTimer = undefined;
    this.timer = undefined;
    await this.pending?.catch(() => undefined);
  }

  tick(): Promise<RelayCertAlert[]> {
    if (this.pending) return this.pending;
    this.pending = this.runCheck().finally(() => { this.pending = undefined; });
    return this.pending;
  }

  private async safeHostName(): Promise<string> {
    try {
      const name = (await this.options.getHostName()).trim();
      return name ? name.slice(0, 64) : "TaroBird host";
    } catch {
      return "TaroBird host";
    }
  }

  private async loadState(): Promise<Record<string, StoredEntry>> {
    const row = await this.options.db.serial(() =>
      this.options.db.get<{ value: string }>("SELECT value FROM meta WHERE key=?", [RELAY_CERT_MONITOR_META_KEY]),
    );
    if (!row) return {};
    try {
      return storedStateSchema.parse(JSON.parse(row.value));
    } catch {
      return {};
    }
  }

  private async saveState(state: Record<string, StoredEntry>): Promise<void> {
    const serialized = JSON.stringify(state);
    await this.options.db.serial(() =>
      this.options.db.run("INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)", [RELAY_CERT_MONITOR_META_KEY, serialized]),
    );
  }

  private async discoverTargets(): Promise<{ targets: RelayCertTarget[]; complete: boolean }> {
    let configOk = true;
    let sharedOk = true;
    const [config, shared] = await Promise.all([
      readHubConfig(this.options.stateDir).catch(() => { configOk = false; return undefined; }),
      this.options.getSharedRoutes().catch(() => { sharedOk = false; return [] as readonly Route[]; }),
    ]);
    const combined: Route[] = [
      ...(config?.managedRelayPublicRoutes ?? []),
      ...shared,
      ...(config?.routeMonitor?.routes ?? []),
    ];
    return {
      targets: extractPublicRelayTargets(combined, this.options.allowLoopback ?? false),
      complete: configOk && sharedOk,
    };
  }

  private buildAlerts(state: Record<string, StoredEntry>, hostName: string): RelayCertAlert[] {
    const threshold = this.options.unreachableThreshold ?? DEFAULT_UNREACHABLE_THRESHOLD;
    const alerts: RelayCertAlert[] = [];
    for (const entry of Object.values(state)) {
      if (entry.status === "healthy") continue;
      // A route that never verified under public trust may be one that native
      // clients reach through certificate pinning, or a misconfigured route.
      // Only a route that verified before and then stopped answering is news.
      if (entry.status === "unreachable" && ((entry.consecutiveUnreachable ?? 0) < threshold || entry.lastVerifiedAt === undefined)) continue;
      const incidentId = entry.incidentId ?? stableIncidentId(entry.url, String(entry.firstSeenAt ?? entry.checkedAt));
      const parsed = relayCertAlertSchema.safeParse({
        id: stableAlertId(entry.url, incidentId, entry.status),
        incidentId,
        routeUrl: entry.url,
        routeName: entry.routeName,
        ...(entry.label ? { label: entry.label } : {}),
        hostName,
        status: entry.status,
        ...(entry.expiresAt ? { expiresAt: entry.expiresAt } : {}),
        ...(entry.fingerprint256 ? { fingerprint256: entry.fingerprint256 } : {}),
        checkedAt: entry.checkedAt,
        ...(entry.errorCode ? { errorCode: entry.errorCode } : {}),
      });
      if (parsed.success) alerts.push(parsed.data);
    }
    return alerts.sort((a, b) => a.routeUrl.localeCompare(b.routeUrl));
  }

  private async runCheck(): Promise<RelayCertAlert[]> {
    const { targets, complete } = await this.discoverTargets();
    const state = await this.loadState();
    const now = (this.options.now ?? Date.now)();
    const warningMs = (this.options.warningHours ?? RELAY_CERT_WARNING_HOURS) * 3_600_000;
    const imminentMs = (this.options.imminentHours ?? RELAY_CERT_IMMINENT_HOURS) * 3_600_000;
    const hostName = await this.safeHostName();

    // Only prune routes when both config and shared-route reads succeeded; a
    // transient read error must never erase active alert state.
    if (complete) {
      const activeUrls = new Set(targets.map(target => target.url));
      for (const existingUrl of Object.keys(state)) {
        if (!activeUrls.has(existingUrl)) delete state[existingUrl];
      }
    }

    const probeFn = this.options.probe
      ?? ((target: RelayCertTarget, signal: AbortSignal) =>
        probeRelayCertificateLive(target, this.options.hubPublicKey, {
          ca: this.options.ca,
          signal,
          now: this.options.now,
        }));

    const newlyTriggered: Array<{ url: string; priorNotified: StoredEntry["notifiedLevel"]; alert: RelayCertAlert }> = [];

    for (const target of targets) {
      if (this.stopped || this.abort.signal.aborted) break;
      const previous = state[target.url];
      const result = await probeFn(target, this.abort.signal);
      if (this.stopped || this.abort.signal.aborted) break;

      if (result.kind === "verified") {
        const remainingMs = Date.parse(result.expiresAt) - now;
        if (remainingMs > warningMs) {
          // Confirmed healthy certificate served on the original route with
          // verified Hub public key: clear any previous alert cleanly.
          const hadAlert = previous && previous.status !== "healthy";
          state[target.url] = {
            url: target.url,
            routeName: target.routeName,
            ...(target.label ? { label: target.label } : {}),
            status: "healthy",
            expiresAt: result.expiresAt,
            fingerprint256: result.fingerprint256,
            checkedAt: now,
            lastVerifiedAt: now,
          };
          if (hadAlert) {
            await this.options.onAudit?.("relay_cert.cleared", {
              url: target.url,
              expiresAt: result.expiresAt,
              fingerprint256: result.fingerprint256,
            }).catch(() => undefined);
          }
          continue;
        }

        const nextStatus: "expiring" | "imminent" | "expired" =
          remainingMs <= 0 ? "expired" : remainingMs <= imminentMs ? "imminent" : "expiring";
        const sameIncident = previous
          && previous.incidentId
          && (previous.status === "expiring" || previous.status === "imminent" || previous.status === "expired")
          && (!previous.fingerprint256 || previous.fingerprint256 === result.fingerprint256);
        const incidentId = sameIncident
          ? previous.incidentId!
          : stableIncidentId(target.url, result.fingerprint256 || result.expiresAt);
        const priorNotified = sameIncident ? previous.notifiedLevel : undefined;
        const shouldNotify = severityRank(nextStatus) > severityRank(priorNotified);

        const nextEntry: StoredEntry = {
          url: target.url,
          routeName: target.routeName,
          ...(target.label ? { label: target.label } : {}),
          status: nextStatus,
          expiresAt: result.expiresAt,
          fingerprint256: result.fingerprint256,
          checkedAt: now,
          lastVerifiedAt: now,
          incidentId,
          firstSeenAt: sameIncident ? (previous.firstSeenAt ?? now) : now,
          notifiedLevel: shouldNotify ? nextStatus : priorNotified,
        };
        state[target.url] = nextEntry;

        if (shouldNotify) {
          const alert = relayCertAlertSchema.parse({
            id: stableAlertId(target.url, incidentId, nextStatus),
            incidentId,
            routeUrl: target.url,
            routeName: target.routeName,
            ...(target.label ? { label: target.label } : {}),
            hostName,
            status: nextStatus,
            expiresAt: result.expiresAt,
            fingerprint256: result.fingerprint256,
            checkedAt: now,
          });
          newlyTriggered.push({ url: target.url, priorNotified, alert });
          await this.options.onAudit?.(`relay_cert.${nextStatus}`, {
            url: target.url,
            expiresAt: result.expiresAt,
            fingerprint256: result.fingerprint256,
            incidentId,
          }).catch(() => undefined);
        }
        continue;
      }

      if (result.kind === "expired") {
        const expiresAt = result.expiresAt ?? previous?.expiresAt;
        const fingerprint256 = result.fingerprint256 ?? previous?.fingerprint256;
        const sameIncident = previous
          && previous.incidentId
          && (previous.status === "expiring" || previous.status === "imminent" || previous.status === "expired")
          && (!previous.fingerprint256 || !fingerprint256 || previous.fingerprint256 === fingerprint256);
        const incidentId = sameIncident
          ? previous.incidentId!
          : stableIncidentId(target.url, fingerprint256 || expiresAt || String(now));
        const priorNotified = sameIncident ? previous.notifiedLevel : undefined;
        const shouldNotify = severityRank("expired") > severityRank(priorNotified);

        state[target.url] = {
          url: target.url,
          routeName: target.routeName,
          ...(target.label ? { label: target.label } : {}),
          status: "expired",
          ...(expiresAt ? { expiresAt } : {}),
          ...(fingerprint256 ? { fingerprint256 } : {}),
          checkedAt: now,
          ...(previous?.lastVerifiedAt !== undefined ? { lastVerifiedAt: previous.lastVerifiedAt } : {}),
          incidentId,
          firstSeenAt: sameIncident ? (previous.firstSeenAt ?? now) : now,
          notifiedLevel: shouldNotify ? "expired" : priorNotified,
          errorCode: result.errorCode,
        };
        if (shouldNotify) {
          const alert = relayCertAlertSchema.parse({
            id: stableAlertId(target.url, incidentId, "expired"),
            incidentId,
            routeUrl: target.url,
            routeName: target.routeName,
            ...(target.label ? { label: target.label } : {}),
            hostName,
            status: "expired",
            ...(expiresAt ? { expiresAt } : {}),
            ...(fingerprint256 ? { fingerprint256 } : {}),
            checkedAt: now,
            errorCode: result.errorCode,
          });
          newlyTriggered.push({ url: target.url, priorNotified, alert });
          await this.options.onAudit?.("relay_cert.expired", {
            url: target.url,
            ...(expiresAt ? { expiresAt } : {}),
            ...(fingerprint256 ? { fingerprint256 } : {}),
            incidentId,
          }).catch(() => undefined);
        }
        continue;
      }

      if (result.kind === "identity_mismatch") {
        const sameIncident = previous && previous.status === "identity_mismatch" && previous.incidentId;
        const incidentId = sameIncident
          ? previous.incidentId!
          : stableIncidentId(target.url, `identity_mismatch:${now}`);
        const priorNotified = sameIncident ? previous.notifiedLevel : undefined;
        const shouldNotify = !sameIncident || priorNotified !== "identity_mismatch";
        state[target.url] = {
          url: target.url,
          routeName: target.routeName,
          ...(target.label ? { label: target.label } : {}),
          status: "identity_mismatch",
          checkedAt: now,
          ...(previous?.lastVerifiedAt !== undefined ? { lastVerifiedAt: previous.lastVerifiedAt } : {}),
          incidentId,
          firstSeenAt: sameIncident ? (previous.firstSeenAt ?? now) : now,
          notifiedLevel: "identity_mismatch",
          errorCode: result.errorCode,
        };
        if (shouldNotify) {
          const alert = relayCertAlertSchema.parse({
            id: stableAlertId(target.url, incidentId, "identity_mismatch"),
            incidentId,
            routeUrl: target.url,
            routeName: target.routeName,
            ...(target.label ? { label: target.label } : {}),
            hostName,
            status: "identity_mismatch",
            checkedAt: now,
            errorCode: result.errorCode,
          });
          newlyTriggered.push({ url: target.url, priorNotified, alert });
        }
        continue;
      }

      // Unreachable route: never conflate with a confirmed expiring/expired
      // certificate, and never clear an already-active expiry incident.
      if (previous && (previous.status === "expiring" || previous.status === "imminent" || previous.status === "expired")) {
        state[target.url] = {
          ...previous,
          ...(target.label ? { label: target.label } : {}),
          checkedAt: now,
          consecutiveUnreachable: (previous.consecutiveUnreachable ?? 0) + 1,
          errorCode: result.errorCode,
        };
      } else {
        const consecutive = (previous?.status === "unreachable" ? (previous.consecutiveUnreachable ?? 0) : 0) + 1;
        const incidentId = previous?.status === "unreachable" && previous.incidentId
          ? previous.incidentId
          : stableIncidentId(target.url, `unreachable:${now}`);
        state[target.url] = {
          url: target.url,
          routeName: target.routeName,
          ...(target.label ? { label: target.label } : {}),
          status: "unreachable",
          checkedAt: now,
          ...(previous?.lastVerifiedAt !== undefined ? { lastVerifiedAt: previous.lastVerifiedAt } : {}),
          incidentId,
          firstSeenAt: previous?.status === "unreachable" ? (previous.firstSeenAt ?? now) : now,
          consecutiveUnreachable: consecutive,
          errorCode: result.errorCode,
        };
      }
    }

    await this.saveState(state);
    const alerts = this.buildAlerts(state, hostName);
    this.cachedAlerts = alerts;
    const nextSignature = JSON.stringify(alerts);
    if (nextSignature !== this.lastSignature) {
      this.lastSignature = nextSignature;
      this.options.onAlertsChanged?.(this.activeAlerts());
    }
    let stateUpdated = false;
    for (const item of newlyTriggered) {
      const outcome = this.stopped || this.abort.signal.aborted ? { deferred: true } : await Promise.resolve().then(() => this.options.onAlertTriggered?.(item.alert)).catch(() => {
        this.options.onWarning?.("relay_cert_push_failed");
        return { deferred: true };
      });
      if (outcome && outcome.deferred && state[item.url]) {
        if (item.priorNotified === undefined) delete state[item.url]!.notifiedLevel;
        else state[item.url]!.notifiedLevel = item.priorNotified;
        stateUpdated = true;
      }
    }
    if (stateUpdated) await this.saveState(state);
    return this.activeAlerts();
  }
}
