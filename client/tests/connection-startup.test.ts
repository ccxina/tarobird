import { generateKeyPairSync } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { REMOTE_SCREEN_UDP_BOOST_CAPABILITY } from "../../src/client-protocol/remote-screen.js";
import type { ClientCache, Identity } from "../src/storage.js";

const io = vi.hoisted(() => ({ socket: vi.fn(), fetch: vi.fn(), sign: vi.fn(), verify: vi.fn(), notify: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../src/storage.js", () => ({ cache: {}, ClientCache: class {}, defaultPreferences: {} }));
vi.mock("../src/identity.js", () => ({ randomNonce: () => "fixture-nonce", signChallenge: io.sign, verifyHub: io.verify }));
vi.mock("../src/transport.js", () => ({ hubSocket: io.socket, hubFetch: io.fetch, usesPinnedTransport: () => false }));
vi.mock("../src/notifications.js", () => ({ desktopNotification: io.notify }));
import { HubConnection } from "../src/connection.js";

beforeEach(() => { vi.resetAllMocks(); vi.useFakeTimers(); vi.stubGlobal("window", new EventTarget()); vi.stubGlobal("document", new EventTarget()); });
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllGlobals(); });
const socket = () => ({ readyState: 1, onopen: undefined as undefined | (() => void), onclose: undefined as undefined | ((event: { code: number }) => void), onmessage: undefined as undefined | ((event: { data: string }) => void), send: vi.fn(), close: vi.fn() });
it("allows remote browser authentication the same jitter budget as native connections", async () => {
  const ws = socket(); io.socket.mockReturnValue(ws);
  const { connect } = fixture(async () => {});
  await connect(); ws.onopen!(); await vi.advanceTimersByTimeAsync(3000);
  expect(ws.close).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(4000);
  expect(ws.close).toHaveBeenCalled();
});
function fixture(discardSnapshot: () => Promise<void>, routes?: Identity["routes"]) {
  const identity: Identity = { deviceId: "fixture", name: "Fixture", publicKey: "fixture", hubPublicKey: "key", routes: routes ?? [] };
  const cache = { discardSnapshot, syncResume: vi.fn().mockResolvedValue({ cursors: {}, syncLineages: {} }), selectedConversation: vi.fn().mockResolvedValue("") };
  const connection = new HubConnection(identity, cache as unknown as ClientCache);
  vi.spyOn(Reflect.get(connection, "routePerformance"), "failed");
  if (routes) io.fetch.mockImplementation(async () => Response.json({ ok: true, publicKey: identity.hubPublicKey }));
  else Reflect.set(connection, "selectRoute", async () => ({ route: { name: "Direct", url: "https://hub.example" }, latency: 1 }));
  const connect = () => (Reflect.get(connection, "connect") as () => Promise<void>).call(connection);
  return { connection, identity, cache, connect };
}

const loopback = { name: "Direct", url: "http://localhost:8788" } as const;
const relay = { name: "VPS", url: "https://relay.example" } as const;
async function authenticate(ws: ReturnType<typeof socket>) {
  ws.onopen!();
  await vi.advanceTimersByTimeAsync(0);
  ws.onmessage!({ data: JSON.stringify({ v: 1, type: "challenge", nonce: "nonce", signature: "signed", publicKey: "key" }) });
  await vi.advanceTimersByTimeAsync(0);
  expect(ws.send).toHaveBeenCalledWith(JSON.stringify({ v: 1, type: "auth", signature: "device-proof" }));
}

async function receiveReady(ws: ReturnType<typeof socket>) {
  ws.onmessage!({ data: JSON.stringify({
    v: 1, type: "ready", serverCapabilities: [], sessionToken: "token", expiresAt: Date.now() + 60_000,
    user: { id: "owner", name: "Owner", role: "owner" }, bots: [], conversations: [],
  }) });
  await vi.advanceTimersByTimeAsync(0);
}

it("completes approved loopback-only pairing with a cold ready and then reconnects warm", async () => {
  const cold = socket(), warm = socket();
  io.socket.mockReturnValueOnce(cold).mockReturnValueOnce(warm);
  io.sign.mockResolvedValue("device-proof");
  const { connection, identity, cache, connect } = fixture(async () => {}, [loopback]);
  identity.pendingPairing = { code: "12345678", expiresAt: Date.now() + 60_000 };
  Object.assign(cache, { saveConversations: vi.fn(), saveProfiles: vi.fn(), outbox: async () => [] });
  await connect();
  await authenticate(cold);
  await vi.advanceTimersByTimeAsync(6000);
  expect(cold.close).not.toHaveBeenCalled();
  expect(connection.state.status).toBe("connecting");
  await receiveReady(cold);
  expect(connection.state).toMatchObject({ status: "online", route: loopback, routeSelection: { reason: "initial" } });

  identity.pendingPairing = undefined;
  cold.readyState = WebSocket.CLOSED;
  cold.onclose!({ code: 1000 });
  await vi.advanceTimersByTimeAsync(0);
  expect(io.socket).toHaveBeenNthCalledWith(2, loopback.url, "key");
  await authenticate(warm);
  await vi.advanceTimersByTimeAsync(1000);
  await receiveReady(warm);
  expect(connection.state).toMatchObject({ status: "online", route: loopback, routeSelection: { reason: "reconnected" } });
});

it("fails over promptly if the loopback WebSocket never opens", async () => {
  const stalled = socket(), backup = socket();
  stalled.readyState = WebSocket.CONNECTING;
  io.socket.mockReturnValueOnce(stalled).mockReturnValueOnce(backup);
  const { connect } = fixture(async () => {}, [loopback, relay]);
  await connect();
  expect(io.socket).toHaveBeenCalledExactlyOnceWith(loopback.url, "key");
  await vi.advanceTimersByTimeAsync(1799);
  expect(stalled.close).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(2);
  expect(stalled.close).toHaveBeenCalled();
  expect(io.socket).toHaveBeenNthCalledWith(2, relay.url, "key");
});

it("bounds the wait for loopback ready even when the socket keeps sending frames", async () => {
  const stalled = socket();
  io.socket.mockReturnValue(stalled);
  io.sign.mockResolvedValue("device-proof");
  const { connect } = fixture(async () => {}, [loopback]);
  await connect();
  await authenticate(stalled);
  await vi.advanceTimersByTimeAsync(6000);
  stalled.onmessage!({ data: '{"v":1,"type":"pong"}' });
  await vi.advanceTimersByTimeAsync(999);
  expect(stalled.close).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(stalled.close).toHaveBeenCalledOnce();
});

it("exposes an archived Teamwork creation receipt ahead of the directory update", async () => {
  const { connection } = fixture(async () => {});
  const active = { id: "chat_fixture", type: "direct" as const, ownerId: "owner", botIds: ["bot_fixture"], title: "Cached title", archived: false, createdAt: 1 };
  const receipt = { ...active, title: "Original title", archived: true };
  vi.spyOn(connection, "http").mockResolvedValue(receipt);
  vi.spyOn(connection, "cacheCreatedConversation").mockResolvedValue(active);
  const frame = { v: 1, type: "conversation.create", clientActionId: "create_fixture", botIds: active.botIds, title: receipt.title } as const;
  await expect(connection.createConversation(frame)).resolves.toBe(active);
  await expect(connection.createConversation(frame, { observeArchiveReceipt: true })).resolves.toEqual({ ...active, archived: true });
  expect(active.archived).toBe(false);
});

it("explains failed local cache preparation without sending an unauthenticated hello", async () => {
  const ws = socket(); io.socket.mockReturnValue(ws);
  const { connection, cache, connect } = fixture(async () => { throw new Error("Local cache unavailable"); });
  const errors: string[] = [];
  connection.subscribe(() => { if (connection.state.error) errors.push(connection.state.error); });
  await connect(); ws.onopen!();
  await vi.advanceTimersByTimeAsync(0);
  expect(errors).toContain("Local cache unavailable");
  expect(ws.close).toHaveBeenCalled();
  expect(cache.syncResume).not.toHaveBeenCalled(); expect(ws.send).not.toHaveBeenCalled();
});

it("ignores a late cache failure from a superseded connection", async () => {
  let reject!: (error: Error) => void;
  const pending = new Promise<void>((_resolve, fail) => { reject = fail; });
  const first = socket(), second = socket(); io.socket.mockReturnValueOnce(first).mockReturnValue(second);
  const { connection, connect } = fixture(() => pending);
  await connect(); first.onopen!(); await connect();
  reject(new Error("Stale cache error")); await vi.advanceTimersByTimeAsync(0);
  expect(connection.state.error).toBeUndefined();
  expect(connection.state.status).toBe("connecting"); expect(second.close).not.toHaveBeenCalled();
});
it("pauses reconnect attempts on storage quota failure until an explicit resume", async () => {
  const ws = socket(); io.socket.mockReturnValue(ws);
  const { connection, connect } = fixture(async () => { throw new DOMException("Sensitive storage implementation details", "QuotaExceededError"); });
  await connect(); ws.onopen!(); await vi.advanceTimersByTimeAsync(60_000);
  expect(io.socket).toHaveBeenCalledTimes(1);
  expect(connection.state.error).toContain("本机存储空间不足");
  expect(connection.state.error).not.toContain("Sensitive");
  connection.resume(); await vi.advanceTimersByTimeAsync(0);
  expect(io.socket).toHaveBeenCalledTimes(2);
});

it("does not retry a permanently closed cache or penalize a healthy route", async () => {
  const ws = socket(); io.socket.mockReturnValue(ws);
  const { connection, cache, connect } = fixture(async () => { Reflect.set(cache, "isClosed", true); throw new Error("local_cache_closed"); });
  await connect(); ws.onopen!(); await vi.advanceTimersByTimeAsync(60_000);
  expect(io.socket).toHaveBeenCalledTimes(1);
  expect(connection.state.error).toContain("本地消息缓存已关闭");
  expect(connection.state.error).not.toContain("检查主机和网络");
  expect(Reflect.get(connection, "failedRoutes").size).toBe(0);
  expect(Reflect.get(connection, "routePerformance").failed).not.toHaveBeenCalled();
  connection.resume(); connection.resume(true); await connect(); await vi.advanceTimersByTimeAsync(60_000);
  expect(io.socket).toHaveBeenCalledTimes(1);
});

it("keeps transient local cache errors out of route health while allowing a retry", async () => {
  const ws = socket(); io.socket.mockReturnValue(ws);
  const { connection, connect } = fixture(async () => { throw new Error("Temporary local failure"); });
  await connect(); ws.onopen!(); await vi.advanceTimersByTimeAsync(0);
  expect(Reflect.get(connection, "failedRoutes").size).toBe(0);
  expect(Reflect.get(connection, "routePerformance").failed).not.toHaveBeenCalled();
  expect(io.socket).toHaveBeenCalledTimes(2);
});

it("does not blame the route when handshake time is spent preparing local cache", async () => {
  const ws = socket(); io.socket.mockReturnValue(ws);
  const { connection, connect } = fixture(() => new Promise(() => {}));
  await connect(); ws.onopen!(); await vi.advanceTimersByTimeAsync(7000);
  expect(connection.state.error).toContain("本地消息缓存准备超时");
  expect(Reflect.get(connection, "failedRoutes").size).toBe(0);
  expect(Reflect.get(connection, "routePerformance").failed).not.toHaveBeenCalled();
});

for (const code of ["system_keychain_busy", "device_key_unavailable", "device_key_invalid", "system_keychain_unavailable", "device_signature_pending"]) it(`does not penalize a route for local signing failure ${code}`, async () => {
  const ws = socket(); io.socket.mockReturnValue(ws); io.sign.mockRejectedValue(new Error(code));
  const { connection, connect } = fixture(async () => {});
  ws.close.mockImplementation(() => ws.onclose?.({ code: 1006 }));
  await connect(); ws.onopen!(); await vi.advanceTimersByTimeAsync(0);
  ws.onmessage!({ data: JSON.stringify({ v: 1, type: "challenge", nonce: "nonce", signature: "signature", publicKey: "key" }) });
  await vi.advanceTimersByTimeAsync(0);
  expect(io.sign).toHaveBeenCalledOnce(); expect(ws.close).toHaveBeenCalled();
  expect(Reflect.get(connection, "failedRoutes").size).toBe(0);
  expect(Reflect.get(connection, "routePerformance").failed).not.toHaveBeenCalled();
});

it("still penalizes forged Hub challenges before signing", async () => {
  const ws = socket(); io.socket.mockReturnValue(ws); io.verify.mockRejectedValue(new Error("hub_identity_mismatch"));
  const { connection, connect } = fixture(async () => {});
  ws.close.mockImplementation(() => ws.onclose?.({ code: 1006 }));
  await connect(); ws.onopen!(); await vi.advanceTimersByTimeAsync(0);
  ws.onmessage!({ data: JSON.stringify({ v: 1, type: "challenge", nonce: "nonce", signature: "signature", publicKey: "key" }) });
  await vi.advanceTimersByTimeAsync(0);
  expect(io.sign).not.toHaveBeenCalled(); expect(Reflect.get(connection, "failedRoutes").size).toBe(1);
});

it("keeps startup and send errors actionable when a cache retires", async () => {
  const { connection, cache } = fixture(async () => {});
  for (const method of ["activeMessages", "profiles", "identityRevoked", "identity", "outbox", "conversationFolders", "networkMembership"]) Reflect.set(cache, method, async () => undefined);
  Reflect.set(cache, "activeMessages", async () => { Reflect.set(cache, "isClosed", true); throw new Error("local_cache_closed"); });
  await expect(connection.start()).rejects.toThrow("本地消息缓存已关闭");
  await expect(connection.send({ v: 1, type: "message.send", conversationId: "chat", clientMsgId: "pending", text: "keep", attachments: [] })).rejects.toThrow("本地消息缓存已关闭");
  expect(io.socket).not.toHaveBeenCalled(); expect(connection.isClosed).toBe(true);
});

it("allows an immediate stop on a live socket after cache retirement but never queues a new message", async () => {
  const { connection, cache } = fixture(async () => {}), ws = socket(), enqueue = vi.fn();
  Reflect.set(cache, "isClosed", true); Reflect.set(cache, "enqueue", enqueue);
  Reflect.set(connection, "ws", ws); Reflect.set(connection, "state", { ...connection.state, status: "online" });
  await connection.send({ v: 1, type: "turn.stop", conversationId: "chat" });
  expect(ws.send).toHaveBeenCalledExactlyOnceWith(JSON.stringify({ v: 1, type: "turn.stop", conversationId: "chat" }));
  expect(connection.isClosed).toBe(false);
  await expect(connection.send({ v: 1, type: "message.send", conversationId: "chat", clientMsgId: "new", text: "never enqueue", attachments: [] })).rejects.toThrow("本地消息缓存已关闭");
  expect(enqueue).not.toHaveBeenCalled(); expect(connection.isClosed).toBe(true);
  expect(ws.send).toHaveBeenCalledOnce();
});

it.each([true, false])("requests UDP status and relay selection only when advertised (supported=%s)", async supported => {
  const ws = socket();
  io.socket.mockReturnValue(ws);
  const { connection, cache, connect } = fixture(async () => {});
  Object.assign(cache, { saveConversations: vi.fn(), saveProfiles: vi.fn(), outbox: async () => [] });
  const receive = async (frame: object) => {
    ws.onmessage!({ data: JSON.stringify({ v: 1, ...frame }) });
    await vi.advanceTimersByTimeAsync(0);
  };
  await connect();
  ws.onopen!();
  await vi.advanceTimersByTimeAsync(0);
  await receive({ type: "challenge", nonce: "nonce", signature: "signed", publicKey: "key" });
  await receive({
    type: "ready", serverCapabilities: supported ? [REMOTE_SCREEN_UDP_BOOST_CAPABILITY] : [],
    sessionToken: "token", expiresAt: Date.now() + 60_000,
    user: { id: "owner", name: "Owner", role: "owner" }, bots: [], conversations: [],
  });
  expect(connection.state.screenUdpBoostAvailable).toBe(supported);
  const request = vi.fn().mockResolvedValue({
    supported: true, enabled: false, canManage: false, permission: "none", desktop: null, sessions: [], serverTime: 0,
  });
  Reflect.set(connection, "screenRequest", request);
  await connection.screenStatus();
  expect(request).toHaveBeenCalledWith(supported
    ? "/api/screens/status?includeWindows=1&includeLinux=1&includeUdpStatus=1&screenRtc=1&includeScreenUdpRoute=1"
    : "/api/screens/status?includeWindows=1&includeLinux=1");
});

it("accepts ready handshake with future extra alert fields and unrecognized alert statuses without failing connect", async () => {
  const ws = socket();
  io.socket.mockReturnValue(ws);
  const { connection, cache, connect } = fixture(async () => {});
  Object.assign(cache, { saveConversations: vi.fn(), saveProfiles: vi.fn(), outbox: async () => [] });
  const receive = async (frame: object) => {
    ws.onmessage!({ data: JSON.stringify({ v: 1, ...frame }) });
    await vi.advanceTimersByTimeAsync(0);
  };
  await connect();
  ws.onopen!();
  await vi.advanceTimersByTimeAsync(0);
  await receive({ type: "challenge", nonce: "nonce", signature: "signed", publicKey: "key" });
  await receive({
    type: "ready",
    serverCapabilities: ["relay.cert-alerts.v1"],
    relayCertAlerts: [
      {
        id: "cert_ok",
        incidentId: "inc_ok",
        routeUrl: "https://relay.example",
        routeName: "VPS",
        hostName: "macmini",
        status: "expiring",
        checkedAt: 1700000000000,
        futureSeverity: "warn",
      },
      {
        id: "cert_unknown",
        incidentId: "inc_unknown",
        routeUrl: "https://relay2.example",
        routeName: "VPS",
        hostName: "macmini",
        status: "brand_new_future_status",
        checkedAt: 1700000000000,
      },
    ],
    sessionToken: "token",
    expiresAt: Date.now() + 60_000,
    user: { id: "owner", name: "Owner", role: "owner" },
    bots: [],
    conversations: [],
  });
  expect(connection.state.status).toBe("online");
  expect(connection.state.relayCertAlerts).toHaveLength(1);
  expect(connection.state.relayCertAlerts![0]!.id).toBe("cert_ok");
});

it("persists desktop relay-cert notification dedup across HubConnection restarts and redacts hidden previews", async () => {
  const store = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, value); },
    removeItem: (key: string) => { store.delete(key); },
  });
  vi.stubGlobal("window", {
    tarobotDesktop: { version: 1, engine: "electron", platform: "darwin", invoke: vi.fn(), openSocket: vi.fn(), on: () => () => {} },
  });
  io.notify.mockResolvedValue(undefined);
  const validHubKey = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const { connection: first, identity: firstId } = fixture(async () => {});
  const { connection: second, identity: secondId } = fixture(async () => {});
  firstId.hubPublicKey = validHubKey;
  secondId.hubPublicKey = validHubKey;
  const alert = {
    id: "cert_persist",
    incidentId: "inc_persist",
    routeUrl: "https://relay.example",
    routeName: "VPS" as const,
    label: "SecretRelay",
    hostName: "PrivateHost",
    status: "expiring" as const,
    checkedAt: 1700000000000,
  };
  const accept = (conn: HubConnection, alerts: unknown[]) =>
    (conn as unknown as { acceptRelayCertAlerts: (a: unknown[]) => void }).acceptRelayCertAlerts(alerts);
  const loadedPrefs = {
    preferences: { enabled: true, quietStart: "", quietEnd: "", timeZone: "UTC", showPreview: false },
    providers: { apns: false, fcm: false, webpush: false, unifiedpush: false },
  };
  // Before preferences load, banner updates but desktop notification waits (no preview leak).
  accept(first, [alert]);
  expect(io.notify).not.toHaveBeenCalled();

  // Once notification preferences load with showPreview: false, desktop notification fires once with redacted body.
  first.state = { ...first.state, notifications: loadedPrefs };
  first.acceptNotificationPreferences(loadedPrefs.preferences);
  expect(io.notify).toHaveBeenCalledTimes(1);
  const sentPayload = io.notify.mock.calls[0]![0] as { body: string; conversationId: string };
  expect(sentPayload.conversationId).toBe("host_relay_cert");
  expect(sentPayload.body).not.toContain("PrivateHost");
  expect(sentPayload.body).not.toContain("SecretRelay");
  expect([...store.values()].some(v => v.includes("inc_persist:expiring"))).toBe(true);

  // Second fresh connection instance (simulating App restart) loads the persisted dedup entry and does not re-notify.
  second.state = { ...second.state, notifications: loadedPrefs };
  accept(second, [alert]);
  expect(io.notify).toHaveBeenCalledTimes(1);

  // Clearing active alerts prunes the stored dedup entry cleanly.
  accept(second, []);
  expect(store.size).toBe(0);
});
