import "fake-indexeddb/auto";
import { generateKeyPairSync } from "node:crypto";
import { expect, it, vi } from "vitest";
import { HostRegistry, type RuntimeHost } from "../src/host-registry.js";
import { ClientCache, type Identity } from "../src/storage.js";

const fixtureHostKey = () => generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "der" }).toString("base64");
const identity = (hubPublicKey: string, deviceId: string, keyRef: string): Identity => ({
  deviceId, publicKey: "fixture_public_" + deviceId, hubPublicKey, keyRef, name: "Fixture device", routes: [],
});

/** Removes a Host whose cache may have been re-paired (as a legacy UI can) and
 * reports which Host ids had their Wake on Send settings cleared. */
async function removeAfterRepair(repairedTo?: (removedHubKey: string) => Identity) {
  const registry = new HostRegistry("wake_removal_registry_" + crypto.randomUUID());
  const hubKey = fixtureHostKey();
  const host = await registry.add(identity(hubKey, "fixture_device", "fixture_key"), "Fixture Host");
  const record = await registry.open(host.id);
  record.cache.close();
  if (repairedTo) {
    const cache = new ClientCache(host.databaseName);
    try { await cache.saveIdentity(repairedTo(hubKey)); } finally { cache.close(); }
  }
  const wake = vi.fn(async (_host: RuntimeHost) => {});
  const key = vi.fn(async (_keyRef: string) => {});
  const noop = async () => {};
  const plan = await registry.beginRemoval(host.id);
  await registry.finishRemoval(plan.id, plan.registrationId, { shared: noop, push: noop, browser: noop, wake, key });
  return { hostId: host.id, wakeCleared: wake.mock.calls.map(([removed]) => removed.id), keysDeleted: key.mock.calls.map(([keyRef]) => keyRef) };
}

it("clears the removed Host's wake settings on ordinary removal", async () => {
  const { hostId, wakeCleared, keysDeleted } = await removeAfterRepair();
  expect(wakeCleared).toEqual([hostId]);
  expect(keysDeleted).toEqual(["fixture_key"]);
});

it("still clears the removed Host's wake settings when its cache was re-paired to a different Host", async () => {
  const { hostId, wakeCleared, keysDeleted } = await removeAfterRepair(() => identity(fixtureHostKey(), "other_device", "other_key"));
  expect(wakeCleared).toEqual([hostId]);
  expect(keysDeleted).toEqual(["fixture_key"]);
});

it("keeps wake settings when the cache was re-paired to the same Hub, which shares the Host id", async () => {
  const { wakeCleared, keysDeleted } = await removeAfterRepair(hubKey => identity(hubKey, "repaired_device", "repaired_key"));
  expect(wakeCleared).toEqual([]);
  expect(keysDeleted).toEqual(["fixture_key"]);
});
