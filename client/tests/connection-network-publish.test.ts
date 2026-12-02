import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { beforeEach, expect, it, vi } from "vitest";
import { PRIVATE_NETWORK_RECOVERY_CAPABILITY, networkGenesisText, networkManifestProof, type NetworkManifest } from "../../src/client-protocol/private-network.js";

const io = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock("../src/storage.js", () => ({ cache: {}, ClientCache: class {}, defaultPreferences: {} }));
vi.mock("../src/transport.js", () => ({ hubFetch: io.fetch }));
import { HubConnection } from "../src/connection.js";
import * as networkIdentity from "../src/network-identity.js";

const authority = generateKeyPairSync("ed25519");
const hubPublicKey = authority.publicKey.export({ type: "spki", format: "der" }).toString("base64");
const view = (lastSyncedAt: number) => ({ host: { publicKey: hubPublicKey, name: "example-host", routes: [], state: "active" as const, revoked: false }, sync: "standalone", lastSyncedAt });
let connection: HubConnection, served = view(0);

beforeEach(() => {
  vi.resetAllMocks(); served = view(0);
  const cache = { saveNetworkMembership: vi.fn(async () => {}) };
  connection = new HubConnection({ deviceId: "fixture", name: "device", publicKey: "fixture", hubPublicKey, routes: [] }, cache as never);
  Reflect.set(connection, "token", "fixture-only-session");
  connection.state = { ...connection.state, status: "online", networkAvailable: true, user: { id: "owner", name: "Owner", role: "owner" }, route: { name: "Direct", url: "https://hub.example" } };
  io.fetch.mockImplementation(async (_url: string, route: string) => route === "/api/network" ? Response.json(served) : Response.json({ name: "example-host", revision: 1 }));
});

it("publishes a network view once and skips identical periodic refreshes", async () => {
  const changes = vi.fn(); connection.subscribe(changes);
  await connection.refreshNetwork();
  expect(connection.state.network?.sync).toBe("standalone");
  const published = connection.state.network, afterFirst = changes.mock.calls.length;
  expect(afterFirst).toBeGreaterThan(0);
  // Discovery polls every few seconds; an unchanged view must not re-render subscribers.
  for (let i = 0; i < 3; i++) await connection.refreshNetwork();
  expect(connection.state.network).toBe(published);
  const profileUpdates = changes.mock.calls.length - afterFirst;
  // Only the (unchanged-revision) host profile read may notify; never the network view.
  expect(profileUpdates).toBe(0);
  // A real change (here the sync timestamp) is still published.
  served = view(42);
  await connection.refreshNetwork();
  expect(connection.state.network?.lastSyncedAt).toBe(42);
  expect(changes.mock.calls.length).toBeGreaterThan(afterFirst);
});

it("a confirmed network departure clears that network's diagnosis without hiding the host result", async () => {
  connection.pinNetwork("previous-network", "previous-authority");
  connection.recordRouteSyncResult("host", { ...connection.identity }, true);
  connection.recordRouteSyncResult("network", { ...connection.identity }, true);
  await connection.confirmNetworkChange(view(0) as Parameters<HubConnection["confirmNetworkChange"]>[0]);
  expect(connection.state.routeSync?.host?.limited).toBe(true);
  expect(connection.state.routeSync?.network).toBeUndefined();
});

it("negotiates ?capabilities=1 only when the Host advertises private-network.recovery.v1", async () => {
  const routes: string[] = [];
  const capView = { ...view(7), hostCapabilities: { [hubPublicKey]: [PRIVATE_NETWORK_RECOVERY_CAPABILITY] } };
  io.fetch.mockImplementation(async (_url: string, route: string) => {
    routes.push(route);
    if (route === "/api/network?capabilities=1") return Response.json(capView);
    if (route === "/api/network") return Response.json(view(5));
    return Response.json({ name: "example-host", revision: 1 });
  });
  await connection.refreshNetwork();
  expect(routes).toContain("/api/network");
  expect(routes).not.toContain("/api/network?capabilities=1");
  expect(connection.state.network?.hostCapabilities).toBeUndefined();

  routes.length = 0;
  connection.state = { ...connection.state, networkRecoveryAvailable: true };
  await connection.refreshNetwork();
  expect(routes).toContain("/api/network?capabilities=1");
  expect(connection.state.network?.hostCapabilities).toEqual({ [hubPublicKey]: [PRIVATE_NETWORK_RECOVERY_CAPABILITY] });
});

it("combines current background directory and profile reads, keeping the legacy fallback", async () => {
  const routes: string[] = [];
  let legacy = false;
  let profile = { name: "Example host", revision: 2 };
  io.fetch.mockImplementation(async (_url: string, route: string) => {
    routes.push(route);
    if (route === "/api/host-profile") return Response.json(profile);
    return Response.json({ ...view(10), ...(!legacy && route.includes("profile=1") ? { hostProfile: profile } : {}) });
  });
  for (let tick = 0; tick < 15; tick++) await connection.refreshNetwork({ combineHostProfile: true });
  expect(routes).toHaveLength(15);
  expect(routes).toEqual(Array(15).fill("/api/network?profile=1"));
  expect(connection.state.hostProfile).toEqual(profile);
  expect(connection.state.network).not.toHaveProperty("hostProfile");

  profile = { name: "Renamed host", revision: 3 };
  await connection.refreshNetwork({ combineHostProfile: true });
  expect(connection.state.hostProfile).toEqual(profile);
  expect(routes.at(-1)).toBe("/api/network?profile=1");

  legacy = true;
  await connection.refreshNetwork({ combineHostProfile: true });
  expect(routes.slice(-2)).toEqual(["/api/network?profile=1", "/api/host-profile"]);
});

it("still reads an independent profile when combined directory data is unavailable", async () => {
  io.fetch.mockImplementation(async (_url: string, route: string) => route.startsWith("/api/network")
    ? Response.json({ error: "unavailable" }, { status: 503 })
    : Response.json({ name: "Available profile", revision: 4 }));
  await expect(connection.refreshNetwork({ combineHostProfile: true })).rejects.toThrow();
  await vi.waitFor(() => expect(connection.state.hostProfile).toEqual({ name: "Available profile", revision: 4 }));
});

it("verifies each signed background directory once before guarded persistence", async () => {
  const genesisNonce = Buffer.alloc(32, 1).toString("base64url");
  const id = "net_" + createHash("sha256").update(networkGenesisText(hubPublicKey, genesisNonce)).digest("hex");
  const manifest: NetworkManifest = { v: 1, id, name: "Example network", authorityKey: hubPublicKey, genesisNonce, revision: 1,
    hosts: [view(0).host], devices: [], revokedMembers: [], blockedBindings: [] };
  const signature = sign(null, Buffer.from(networkManifestProof(manifest)), authority.privateKey).toString("base64");
  const current = { ...view(1), sync: "current", membership: { manifest, signature }, hostProfile: { name: "Example host", revision: 2 } };
  const persist = vi.mocked(connection.cache.saveNetworkMembership);
  const verify = vi.spyOn(networkIdentity, "verifyNetworkMembership");
  try {
    io.fetch.mockResolvedValueOnce(Response.json(current));
    await connection.refreshNetwork({ combineHostProfile: true });
    const published = connection.state.network;
    expect(published?.membership).toEqual(current.membership);
    verify.mockClear();
    persist.mockClear();
    io.fetch.mockImplementation(async () => Response.json(current));
    for (let tick = 0; tick < 15; tick++) await connection.refreshNetwork({ combineHostProfile: true });
    expect(verify).toHaveBeenCalledTimes(15);
    expect(persist).toHaveBeenCalledTimes(15);
    expect(connection.state.network).toBe(published);
  } finally { verify.mockRestore(); }
});
