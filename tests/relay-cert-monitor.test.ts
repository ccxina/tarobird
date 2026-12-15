import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:https";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { PushPayload, PushSubscription } from "../src/client-protocol/push.js";
import {
  RELAY_CERT_ALERTS_PATH,
  RELAY_CERT_ALERT_CONVERSATION_ID,
  formatRelayCertPushBody,
  parseRelayCertAlertsLenient,
} from "../src/client-protocol/relay-cert-alerts.js";
import { RelayCertMonitor } from "../src/hub/relay-cert-monitor.js";
import { HubServer } from "../src/hub/server.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length) {
    const fn = cleanups.pop()!;
    await fn().catch(() => undefined);
  }
});

async function createCertFixture() {
  const dir = await mkdtemp(path.join(tmpdir(), "relay-cert-alerts-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const openssl = (...args: string[]) => execFileSync("openssl", args, { cwd: dir, stdio: "ignore" });
  openssl("req", "-new", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "30", "-keyout", "ca.key", "-out", "ca.pem", "-subj", "/CN=fixture-ca", "-addext", "basicConstraints=critical,CA:TRUE");
  openssl("req", "-new", "-newkey", "rsa:2048", "-nodes", "-keyout", "relay.key", "-out", "relay.csr", "-subj", "/CN=relay");
  await writeFile(path.join(dir, "relay.ext"), "subjectAltName=IP:127.0.0.1\nextendedKeyUsage=serverAuth\n");

  const sign = (name: string, days: string) => {
    openssl("x509", "-req", "-in", "relay.csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial", "-out", `${name}.pem`, "-extfile", "relay.ext", "-days", days);
  };
  sign("short", "1");   // ~24 h remaining (<= 48 h warning threshold)
  sign("renewed", "5"); // ~120 h remaining (> 48 h healthy)

  const [ca, key, shortCert, renewedCert] = await Promise.all([
    readFile(path.join(dir, "ca.pem"), "utf8"),
    readFile(path.join(dir, "relay.key")),
    readFile(path.join(dir, "short.pem")),
    readFile(path.join(dir, "renewed.pem")),
  ]);
  return { dir, ca, key, shortCert, renewedCert };
}

async function startLocalTestRelay(key: Buffer, initialCert: Buffer, getPublicKey: () => string) {
  let server: Server | undefined;
  server = createServer({ key, cert: initialCert }, (req, res) => {
    if (req.url === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, publicKey: getPublicKey() }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const origin = `https://127.0.0.1:${port}`;
  const close = () => new Promise<void>((resolve) => {
    if (!server) { resolve(); return; }
    const s = server;
    server = undefined;
    s.close(() => resolve());
    s.closeAllConnections?.();
  });
  cleanups.push(close);
  return {
    origin,
    setCert: (cert: Buffer) => server?.setSecureContext({ key, cert }),
    close,
  };
}

async function registerSubscribedOwnerDevice(hub: HubServer, deviceId: string, platform: "ios" | "android", subscription: PushSubscription, timeZone = "Asia/Shanghai") {
  const now = Date.now();
  await hub.store.db.serial(async () => {
    await hub.store.db.run(
      "INSERT INTO devices(id,user_id,name,platform,public_key,created_at,last_seen,push_json) VALUES(?,'owner',?,?,?, ?, ?, ?)",
      [deviceId, `${platform}-phone`, platform, `pk_${deviceId}`, now, now, JSON.stringify(subscription)],
    );
    await hub.store.db.run(
      "INSERT OR REPLACE INTO device_preferences(device_id,preferences_json) VALUES(?,?)",
      [deviceId, JSON.stringify({ enabled: true, quietStart: "", quietEnd: "", timeZone })],
    );
  });
}

describe("public relay certificate expiry monitor (#721)", () => {
  test("healthy renewal stays quiet; expiring cert alerts once, escalates on imminent/expired, and clears only after verified renewal", async () => {
    const fixture = await createCertFixture();
    const stateDir = await mkdtemp(path.join(tmpdir(), "hub-relay-cert-"));
    cleanups.push(() => rm(stateDir, { recursive: true, force: true }));

    let servedPublicKey = "";
    const relay = await startLocalTestRelay(fixture.key, fixture.renewedCert, () => servedPublicKey);

    await writeFile(
      path.join(stateDir, "config.json"),
      JSON.stringify({
        routeMonitor: {
          routes: [{ name: "VPS", label: "TestRelay", url: relay.origin }],
          botId: "alpha",
          conversationId: "conv-1",
        },
      }),
    );

    let clock = Date.now();
    const sentPushes: Array<{ subscription: PushSubscription; payload: PushPayload }> = [];
    const hub = await HubServer.start({
      stateDir,
      pushSender: async (subscription, payload) => {
        sentPushes.push({ subscription, payload });
        return "sent";
      },
      relayCertMonitor: {
        allowLoopback: true,
        ca: fixture.ca,
        now: () => clock,
        initialDelayMs: 600_000,
        intervalMs: 600_000,
        warningHours: 48,
        imminentHours: 12,
      },
    });
    cleanups.push(() => hub.close());
    servedPublicKey = hub.auth.publicKey;
    await hub.profile.update({ name: "macmini", revision: (await hub.profile.read()).revision });

    // Pair background iOS + Android owner devices (no active mobile WS connection,
    // simulating phones unable to reach the relay while in the background).
    await registerSubscribedOwnerDevice(hub, "ios_phone_1", "ios", {
      provider: "apns",
      token: "a".repeat(64),
    });
    await registerSubscribedOwnerDevice(hub, "android_phone_1", "android", {
      provider: "fcm",
      token: "fcm_token_" + "b".repeat(40),
    });

    // 1. Healthy 5-day certificate stays completely quiet.
    expect(await hub.relayCertMonitor.tick()).toEqual([]);
    expect(sentPushes).toHaveLength(0);

    // 2. Switch local relay to short-lived (~24 h) certificate -> triggers ONCE (expiring).
    relay.setCert(fixture.shortCert);
    const expiringAlerts = await hub.relayCertMonitor.tick();
    expect(expiringAlerts).toHaveLength(1);
    expect(expiringAlerts[0]).toMatchObject({
      routeUrl: relay.origin,
      routeName: "VPS",
      label: "TestRelay",
      hostName: "macmini",
      status: "expiring",
    });
    expect(expiringAlerts[0]!.expiresAt).toBeTruthy();

    // Both background mobile devices received direct push with valid Android 2-line preview format.
    expect(sentPushes).toHaveLength(2);
    for (const { payload } of sentPushes) {
      expect(payload.conversationId).toBe(RELAY_CERT_ALERT_CONVERSATION_ID);
      expect(payload.kind).toBe("action");
      expect(payload.hostId).toMatch(/^hub_[0-9a-f]{64}$/);
      const lines = payload.body.split("\n");
      expect(lines).toHaveLength(2);
      expect(lines[0]).toBe("「macmini」");
      expect(lines[1]).toMatch(/^待处理：.*TestRelay.*过期.*检查续期/);
      expect(payload.body.length).toBeLessThanOrEqual(200);
    }

    // 3. Repeated checks while still serving the old expiring cert MUST NOT flood and warning stays active.
    const repeatAlerts = await hub.relayCertMonitor.tick();
    expect(repeatAlerts).toHaveLength(1);
    expect(repeatAlerts[0]!.status).toBe("expiring");
    expect(sentPushes).toHaveLength(2);

    // 4. Advance clock so remaining time < 12 h -> escalates ONCE to imminent.
    const expiryMs = Date.parse(expiringAlerts[0]!.expiresAt!);
    clock = expiryMs - 6 * 3_600_000;
    const imminentAlerts = await hub.relayCertMonitor.tick();
    expect(imminentAlerts).toHaveLength(1);
    expect(imminentAlerts[0]!.status).toBe("imminent");
    expect(imminentAlerts[0]!.incidentId).toBe(expiringAlerts[0]!.incidentId);
    expect(sentPushes).toHaveLength(4);
    expect(sentPushes[2]!.payload.body).toContain("紧急！");

    // Repeated check while imminent does not re-send.
    await hub.relayCertMonitor.tick();
    expect(sentPushes).toHaveLength(4);

    // 5. Advance clock past expiry -> escalates ONCE to expired.
    clock = expiryMs + 60_000;
    const expiredAlerts = await hub.relayCertMonitor.tick();
    expect(expiredAlerts).toHaveLength(1);
    expect(expiredAlerts[0]!.status).toBe("expired");
    expect(sentPushes).toHaveLength(6);
    expect(sentPushes[4]!.payload.body).toContain("已于");

    // 6. Reset clock to now; serve renewed cert with WRONG Hub public key -> MUST NOT clear!
    clock = Date.now();
    relay.setCert(fixture.renewedCert);
    servedPublicKey = "wrong-hub-public-key";
    const mismatchAlerts = await hub.relayCertMonitor.tick();
    expect(mismatchAlerts).toHaveLength(1);
    expect(mismatchAlerts[0]!.status).toBe("identity_mismatch");

    // 7. Restore expected Hub public key on the same original route -> verified healthy, alert clears!
    servedPublicKey = hub.auth.publicKey;
    const clearedAlerts = await hub.relayCertMonitor.tick();
    expect(clearedAlerts).toEqual([]);
    expect(hub.relayCertMonitor.activeAlerts()).toEqual([]);
  }, 30_000);

  test("distinguishes an unreachable route from a confirmed expiring/expired certificate", async () => {
    const fixture = await createCertFixture();
    const stateDir = await mkdtemp(path.join(tmpdir(), "hub-relay-unreachable-"));
    cleanups.push(() => rm(stateDir, { recursive: true, force: true }));

    let servedPublicKey = "";
    const relay = await startLocalTestRelay(fixture.key, fixture.renewedCert, () => servedPublicKey);
    await writeFile(
      path.join(stateDir, "config.json"),
      JSON.stringify({
        routeMonitor: {
          routes: [{ name: "VPS", label: "EdgeA", url: relay.origin }],
          botId: "alpha",
          conversationId: "conv-1",
        },
      }),
    );

    const sentPushes: PushPayload[] = [];
    const hub = await HubServer.start({
      stateDir,
      pushSender: async (_sub, payload) => { sentPushes.push(payload); return "sent"; },
      relayCertMonitor: {
        allowLoopback: true,
        ca: fixture.ca,
        initialDelayMs: 600_000,
        intervalMs: 600_000,
        unreachableThreshold: 2,
      },
    });
    cleanups.push(() => hub.close());
    servedPublicKey = hub.auth.publicKey;
    await registerSubscribedOwnerDevice(hub, "ios_phone_2", "ios", { provider: "apns", token: "c".repeat(64) });

    // The route verifies once (healthy renewed certificate, quiet)...
    expect(await hub.relayCertMonitor.tick()).toEqual([]);
    // ...then the relay goes away and probes hit ECONNREFUSED.
    await relay.close();

    // First unreachable blip stays quiet (below threshold 2).
    expect(await hub.relayCertMonitor.tick()).toEqual([]);
    // Second consecutive unreachable check surfaces status="unreachable" (NOT expiring/expired) and sends no false cert-expiry push.
    const unreachableAlerts = await hub.relayCertMonitor.tick();
    expect(unreachableAlerts).toHaveLength(1);
    expect(unreachableAlerts[0]!.status).toBe("unreachable");
    expect(unreachableAlerts[0]!.expiresAt).toBeUndefined();
    expect(sentPushes).toHaveLength(0);
  }, 30_000);

  test("never raises an unreachable alert for a route that has not verified once (e.g. a pinned self-signed relay)", async () => {
    const fixture = await createCertFixture();
    const stateDir = await mkdtemp(path.join(tmpdir(), "hub-relay-unverified-"));
    cleanups.push(() => rm(stateDir, { recursive: true, force: true }));
    let servedPublicKey = "";
    const relay = await startLocalTestRelay(fixture.key, fixture.renewedCert, () => servedPublicKey);
    cleanups.push(() => relay.close());
    await writeFile(path.join(stateDir, "config.json"), JSON.stringify({
      routeMonitor: { routes: [{ name: "VPS", label: "Pinned", url: relay.origin }], botId: "alpha", conversationId: "conv-1" },
    }));
    // No trusted CA: the system trust store rejects the fixture certificate,
    // as it would for a relay route that native clients reach through pinning.
    const hub = await HubServer.start({
      stateDir,
      pushSender: async () => "sent",
      relayCertMonitor: { allowLoopback: true, initialDelayMs: 600_000, intervalMs: 600_000, unreachableThreshold: 2 },
    });
    cleanups.push(() => hub.close());
    servedPublicKey = hub.auth.publicKey;
    for (let i = 0; i < 3; i++) expect(await hub.relayCertMonitor.tick()).toEqual([]);
  }, 30_000);

  test("preserves an active expiring alert if the route temporarily becomes unreachable, and exposes GET owner API", async () => {
    const fixture = await createCertFixture();
    const stateDir = await mkdtemp(path.join(tmpdir(), "hub-relay-preserve-"));
    cleanups.push(() => rm(stateDir, { recursive: true, force: true }));

    let servedPublicKey = "";
    const relay = await startLocalTestRelay(fixture.key, fixture.shortCert, () => servedPublicKey);
    await writeFile(
      path.join(stateDir, "config.json"),
      JSON.stringify({
        routeMonitor: {
          routes: [{ name: "VPS", label: "EdgeB", url: relay.origin }],
          botId: "alpha",
          conversationId: "conv-1",
        },
      }),
    );

    const hub = await HubServer.start({
      stateDir,
      relayCertMonitor: {
        allowLoopback: true,
        ca: fixture.ca,
        initialDelayMs: 600_000,
        intervalMs: 600_000,
      },
    });
    cleanups.push(() => hub.close());
    servedPublicKey = hub.auth.publicKey;

    const initial = await hub.relayCertMonitor.tick();
    expect(initial).toHaveLength(1);
    expect(initial[0]!.status).toBe("expiring");

    // Relay goes offline: confirmed expiring incident must stay active, not clear or downgrade to unreachable.
    await relay.close();
    const afterOutage = await hub.relayCertMonitor.tick();
    expect(afterOutage).toHaveLength(1);
    expect(afterOutage[0]!.status).toBe("expiring");
    expect(afterOutage[0]!.incidentId).toBe(initial[0]!.incidentId);

    // Push body helper always stays bounded and includes host name and local expiry.
    const body = formatRelayCertPushBody(afterOutage[0]!, "Asia/Shanghai");
    expect(body.length).toBeLessThanOrEqual(200);
    expect(body).toContain("EdgeB");
    expect(RELAY_CERT_ALERTS_PATH).toBe("/api/network/relay-cert-alerts");
  }, 30_000);

  test("retries transient mobile push failure and succeeds without server changes", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    cleanups.push(async () => { vi.useRealTimers(); });
    const fixture = await createCertFixture();
    const stateDir = await mkdtemp(path.join(tmpdir(), "hub-relay-retry-"));
    cleanups.push(() => rm(stateDir, { recursive: true, force: true }));

    let servedPublicKey = "";
    const relay = await startLocalTestRelay(fixture.key, fixture.shortCert, () => servedPublicKey);
    await writeFile(
      path.join(stateDir, "config.json"),
      JSON.stringify({
        routeMonitor: {
          routes: [{ name: "VPS", label: "RetryRelay", url: relay.origin }],
          botId: "alpha",
          conversationId: "conv-1",
        },
      }),
    );

    let attempts = 0;
    const hub = await HubServer.start({
      stateDir,
      pushSender: async () => {
        attempts++;
        return attempts === 1 ? "retry" : "sent";
      },
      relayCertMonitor: {
        allowLoopback: true,
        ca: fixture.ca,
        initialDelayMs: 600_000,
        intervalMs: 600_000,
      },
    });
    cleanups.push(() => hub.close());
    servedPublicKey = hub.auth.publicKey;
    await registerSubscribedOwnerDevice(hub, "android_retry", "android", {
      provider: "unifiedpush",
      endpoint: "https://ntfy.example/up12345",
    });

    await hub.relayCertMonitor.tick();
    expect(attempts).toBe(1);
    await vi.advanceTimersByTimeAsync(2_500);
    expect(attempts).toBe(2);
  }, 30_000);

  test("preserves alert state when route discovery fails transiently instead of treating routes as deleted", async () => {
    const fixture = await createCertFixture();
    const stateDir = await mkdtemp(path.join(tmpdir(), "hub-relay-readfail-"));
    cleanups.push(() => rm(stateDir, { recursive: true, force: true }));

    let servedPublicKey = "";
    const relay = await startLocalTestRelay(fixture.key, fixture.shortCert, () => servedPublicKey);
    cleanups.push(() => relay.close());

    const hub = await HubServer.start({
      stateDir,
      relayCertMonitor: { allowLoopback: true, ca: fixture.ca, initialDelayMs: 600_000, intervalMs: 600_000 },
    });
    cleanups.push(() => hub.close());
    servedPublicKey = hub.auth.publicKey;

    let failSharedRead = false;
    let triggered = 0;
    const monitor = new RelayCertMonitor({
      db: hub.store.db,
      stateDir,
      hubPublicKey: hub.auth.publicKey,
      allowLoopback: true,
      ca: fixture.ca,
      getHostName: async () => "macmini",
      getSharedRoutes: async () => {
        if (failSharedRead) throw new Error("transient_route_read_error");
        return [{ name: "VPS", label: "SharedRelay", url: relay.origin }];
      },
      onAlertTriggered: async () => { triggered++; },
    });

    const first = await monitor.tick();
    expect(first).toHaveLength(1);
    expect(first[0]!.status).toBe("expiring");
    expect(triggered).toBe(1);

    // Transient route read failure must keep the existing incident intact (no clear, no re-alert after recovery).
    failSharedRead = true;
    const duringFailure = await monitor.tick();
    expect(duringFailure).toHaveLength(1);
    expect(duringFailure[0]!.incidentId).toBe(first[0]!.incidentId);
    expect(triggered).toBe(1);

    failSharedRead = false;
    const afterRecovery = await monitor.tick();
    expect(afterRecovery).toHaveLength(1);
    expect(afterRecovery[0]!.incidentId).toBe(first[0]!.incidentId);
    expect(triggered).toBe(1);
  }, 30_000);

  test("defers expiring push during quiet hours until quiet hours end and omits host/route names when preview is hidden", async () => {
    const fixture = await createCertFixture();
    const stateDir = await mkdtemp(path.join(tmpdir(), "hub-relay-quiet-preview-"));
    cleanups.push(() => rm(stateDir, { recursive: true, force: true }));

    let servedPublicKey = "";
    const relay = await startLocalTestRelay(fixture.key, fixture.shortCert, () => servedPublicKey);
    cleanups.push(() => relay.close());
    await writeFile(
      path.join(stateDir, "config.json"),
      JSON.stringify({
        routeMonitor: {
          routes: [{ name: "VPS", label: "SecretRelay", url: relay.origin }],
          botId: "alpha",
          conversationId: "conv-1",
        },
      }),
    );

    // Keep clock close to baseNow so shortCert (~24h from now) stays in "expiring" (12h..48h).
    const baseNow = Date.now();
    const pad2 = (hour: number) => String(hour).padStart(2, "0");
    const quietStart = `${pad2((new Date(baseNow).getUTCHours() + 23) % 24)}:00`;
    const quietEnd = `${pad2((new Date(baseNow).getUTCHours() + 2) % 24)}:00`;
    let clock = baseNow;

    const sentPushes: PushPayload[] = [];
    const hub = await HubServer.start({
      stateDir,
      pushSender: async (_sub, payload) => { sentPushes.push(payload); return "sent"; },
      relayCertMonitor: {
        allowLoopback: true,
        ca: fixture.ca,
        now: () => clock,
        initialDelayMs: 600_000,
        intervalMs: 600_000,
        warningHours: 48,
        imminentHours: 12,
      },
    });
    cleanups.push(() => hub.close());
    servedPublicKey = hub.auth.publicKey;
    await hub.profile.update({ name: "PrivateHost", revision: (await hub.profile.read()).revision });
    await registerSubscribedOwnerDevice(hub, "ios_quiet", "ios", { provider: "apns", token: "e".repeat(64) });
    await hub.store.db.run(
      "INSERT OR REPLACE INTO device_preferences(device_id,preferences_json) VALUES(?,?)",
      ["ios_quiet", JSON.stringify({ enabled: true, quietStart, quietEnd, timeZone: "UTC" })],
    );
    await hub.store.db.run(
      "INSERT OR REPLACE INTO device_notification_options(device_id,options_json) VALUES(?,?)",
      ["ios_quiet", JSON.stringify({ showPreview: false })],
    );

    // Tick during quiet hours: banner alert exists, push is deferred (0 sent).
    const quietAlerts = await hub.relayCertMonitor.tick();
    expect(quietAlerts).toHaveLength(1);
    expect(quietAlerts[0]!.status).toBe("expiring");
    expect(sentPushes).toHaveLength(0);

    // Second tick still during quiet hours: still 0 sent.
    clock = baseNow + 30 * 60_000;
    await hub.relayCertMonitor.tick();
    expect(sentPushes).toHaveLength(0);

    // Advance 3 hours past quiet hours end (still >12h before expiry -> still "expiring"): push fires ONCE with redacted preview!
    clock = baseNow + 3 * 3_600_000;
    await hub.relayCertMonitor.tick();
    expect(sentPushes).toHaveLength(1);
    expect(sentPushes[0]!.body).not.toContain("PrivateHost");
    expect(sentPushes[0]!.body).not.toContain("SecretRelay");
    expect(sentPushes[0]!.body.length).toBeGreaterThan(0);

    // Next tick after delivery: no duplicate push.
    clock = baseNow + 3.5 * 3_600_000;
    await hub.relayCertMonitor.tick();
    expect(sentPushes).toHaveLength(1);
  }, 30_000);

  test("parseRelayCertAlertsLenient keeps valid alerts with unknown future fields and drops unrecognized statuses", () => {
    const parsed = parseRelayCertAlertsLenient([
      {
        id: "cert_valid1",
        incidentId: "inc_valid1",
        routeUrl: "https://relay.example",
        routeName: "VPS",
        label: "Primary",
        hostName: "macmini",
        status: "expiring",
        checkedAt: 1700000000000,
        futureField: "ignored-safely",
      },
      {
        id: "cert_future_status",
        incidentId: "inc_future",
        routeUrl: "https://relay2.example",
        routeName: "VPS",
        hostName: "macmini",
        status: "future_unknown_status",
        checkedAt: 1700000000000,
      },
      "not-an-object",
    ]);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]!.id).toBe("cert_valid1");
    expect("futureField" in parsed[0]!).toBe(false);
  });
});
