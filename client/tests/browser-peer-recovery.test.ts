import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Route } from "../../src/client-protocol/routes.js";
import type { SignedNetworkManifest } from "../../src/client-protocol/private-network.js";
import type { ClientCache, Identity } from "../src/storage.js";
import type { HostConnections } from "../src/host-connections.js";
import type { HostRegistry } from "../src/host-registry.js";

const io = vi.hoisted(() => ({ fetch: vi.fn(), socket: vi.fn(), pinned: false }));
vi.mock("../src/transport.js", () => ({ hubFetch: io.fetch, hubSocket: io.socket, usesPinnedTransport: () => io.pinned }));
vi.mock("../src/storage.js", () => ({ cache: {}, ClientCache: class {}, defaultPreferences: {} }));
vi.mock("../src/network-identity.js", () => ({ verifyNetworkMembership: (value: unknown) => value }));
import { HubConnection } from "../src/connection.js";
import { NetworkSync } from "../src/network-sync.js";
import { browserPeerRouteUnavailable } from "../src/host-connections.js";

const route: Route = { name: "VPS", url: "https://peer.example" };
const hostKey = "peer-key";

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers();
  io.pinned = false;
  vi.stubGlobal("location", new URL("http://localhost:8788"));
  vi.stubGlobal("window", new EventTarget());
});
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllGlobals(); });

function peerConnection(routes = [route]) {
  const identity: Identity = { deviceId: "device", name: "Web", publicKey: "device-key", hubPublicKey: hostKey, routes };
  const cache = { saveIdentityRoutes: vi.fn() };
  const connection = new HubConnection(identity, cache as unknown as ClientCache);
  connection.pinNetwork("network", "owner-key");
  const connect = () => (Reflect.get(connection, "connect") as () => Promise<void>).call(connection);
  return { connection, connect };
}

it.each([new TypeError("Failed to fetch"), new Error("ERR_CERT_AUTHORITY_INVALID")])("backs off a browser route failure (%s) and retries a new trusted route immediately", async error => {
  const { connection, connect } = peerConnection();
  io.fetch.mockRejectedValue(error);
  await connect();
  connection.resume();
  await vi.advanceTimersByTimeAsync(8000);
  expect(io.fetch).toHaveBeenCalledTimes(1);
  expect(connection.state.routeDiagnosis?.code).toBe("browser-peer-route-unavailable");
  expect(io.socket).not.toHaveBeenCalled();

  const recovered: Route = { name: "VPS", url: "https://trusted.example" };
  io.fetch.mockImplementation(async (url: string) => {
    if (url !== recovered.url) throw new TypeError("Failed to fetch");
    return Response.json({ ok: true, publicKey: hostKey });
  });
  io.socket.mockReturnValue({ close: vi.fn() });
  await connection.updateRoutes([route, recovered]);
  await vi.advanceTimersByTimeAsync(0);
  expect(io.socket).toHaveBeenCalledExactlyOnceWith(recovered.url, hostKey);
  expect(connection.state.routeDiagnosis).toBeUndefined();
});

it("keeps ordinary reconnects for a browser opened from the unavailable host itself", async () => {
  const { connection, connect } = peerConnection([{ name: "Direct", url: "http://localhost:8788" }, route]);
  io.fetch.mockRejectedValue(new TypeError("Failed to fetch"));
  await connect();
  expect(connection.state.routeDiagnosis?.code).not.toBe("browser-peer-route-unavailable");
  await vi.advanceTimersByTimeAsync(1000);
  expect(io.fetch.mock.calls.length).toBeGreaterThan(2);
});

it.each([false, true])("keeps explicit listener refusal on the ordinary retry path (pinned=%s)", async pinned => {
  io.pinned = pinned;
  const { connection, connect } = peerConnection();
  io.fetch.mockRejectedValue(new Error("native_connection_refused"));
  await connect();
  expect(connection.state.routeDiagnosis?.code).toBe("vps-refused");
  await vi.advanceTimersByTimeAsync(1000);
  expect(io.fetch.mock.calls.length).toBeGreaterThan(1);
  expect(io.socket).not.toHaveBeenCalled();
});

function discoveryFixture() {
  const owner = { publicKey: "owner-key", name: "Origin", state: "active", revoked: false, routes: [] };
  const peer = { publicKey: hostKey, name: "Peer", state: "active", revoked: false, routes: [route] };
  const membership = { manifest: {
    id: "network", authorityKey: owner.publicKey, revision: 1, hosts: [owner, peer],
    devices: [
      { host: owner.publicKey, id: "owner-device", publicKey: "owner-device-key", revoked: false },
      { host: hostKey, id: "peer-device", publicKey: "peer-device-key", revoked: false },
    ],
  } } as unknown as SignedNetworkManifest;
  const view = { host: owner, membership };
  const source = {
    identity: { hubPublicKey: owner.publicKey, deviceId: "owner-device", publicKey: "owner-device-key", name: "Browser" },
    state: { status: "online", networkAvailable: true, user: { role: "owner" }, network: view },
    refreshNetwork: vi.fn().mockResolvedValue(view), networkCommand: vi.fn(),
  };
  const pool = {
    state: { hosts: [{ host: { publicKey: owner.publicKey, state: "ready", registrationId: "owner-registration" }, connection: source }] },
    connection: vi.fn(),
    setBrowserUnavailablePeers: vi.fn(),
  };
  const candidate = { id: "peer", identity: { deviceId: "peer-device", publicKey: "peer-device-key" } };
  const registry = {
    networkMetadata: vi.fn(), networkCandidate: vi.fn().mockResolvedValue(candidate),
    list: vi.fn().mockResolvedValue([]), add: vi.fn(), finishNetworkCandidate: vi.fn(),
  };
  const sync = new NetworkSync(pool as unknown as HostConnections, registry as unknown as HostRegistry);
  return { sync, pool, registry, source, membership, peer };
}

it("backs off discovery enrollment, reports the unavailable browser route, and recovers the same route", async () => {
  const { sync, pool, registry, source, membership } = discoveryFixture();
  io.fetch.mockRejectedValue(new TypeError("Load failed"));
  await sync.refresh();
  expect(pool.setBrowserUnavailablePeers).toHaveBeenLastCalledWith(new Set([hostKey]));
  expect(browserPeerRouteUnavailable(hostKey, undefined, pool.setBrowserUnavailablePeers.mock.lastCall?.[0])).toBe(true);
  for (let step = 0; step < 3; step++) {
    await vi.advanceTimersByTimeAsync(8000);
    await sync.refresh();
  }
  expect(io.fetch).toHaveBeenCalledOnce();
  expect(registry.add).not.toHaveBeenCalled();
  expect(source.networkCommand).not.toHaveBeenCalled();

  io.fetch.mockResolvedValue(new Response("{}", { status: 200 }));
  await vi.advanceTimersByTimeAsync(8000);
  await sync.refresh();
  expect(io.fetch).toHaveBeenCalledTimes(2);
  expect(io.fetch).toHaveBeenLastCalledWith(route.url, "/api/network/enroll", hostKey,
    expect.objectContaining({ method: "POST", body: JSON.stringify(membership) }));
  expect(registry.add).toHaveBeenCalledOnce();
  expect(pool.setBrowserUnavailablePeers).toHaveBeenLastCalledWith(new Set());
  expect(browserPeerRouteUnavailable(hostKey, undefined, pool.setBrowserUnavailablePeers.mock.lastCall?.[0])).toBe(false);
});
