import { describe, expect, it, vi } from "vitest";
import type { CrossHostMessageGrantsSnapshot, CrossHostPairGrantCommand } from "../../src/client-protocol/bot-message-grants.js";
import { botMessageHostId } from "../src/bot-message-hosts.js";
import { matchingPairScopes, saveHostPair, type PairReceiver } from "../src/cross-host-pair-grants.js";
import { HubHttpError } from "../src/http-error.js";

const publicKey = (byte: string) => btoa(byte.repeat(32));
const hostId = (byte: string) => botMessageHostId(publicKey(byte));
const networkId = `net_${"a".repeat(64)}`;
const otherNetwork = `net_${"b".repeat(64)}`;
const scope = "d".repeat(64);
const signal = () => new AbortController().signal;

function host(name: string, source: string, revision: string, enabled = false) {
  const snapshot: CrossHostMessageGrantsSnapshot = {
    host: { id: hostId(name), name },
    hosts: [{ id: hostId(source), name: source, available: true, pairScope: scope }],
    revision: revision.repeat(64),
    bots: [],
    grants: [{ sourceHost: hostId(source), sourceBot: "source", targetBot: "target" }],
    mutual: { networkId, sources: enabled ? [hostId(source)] : [] },
  };
  const http = vi.fn(async () => structuredClone(snapshot));
  const saveCrossHostPairGrant = vi.fn(async (command: CrossHostPairGrantCommand) => {
    expect(command.revision).toBe(snapshot.revision);
    expect(command.sourceHost).toBe(hostId(source));
    expect(command.networkId).toBe(networkId);
    snapshot.mutual!.sources = command.enabled ? [hostId(source)] : [];
    return structuredClone(snapshot);
  });
  const identity = { hubPublicKey: publicKey(name) };
  const state = { status: "online", user: { role: "owner" } };
  const receiver: PairReceiver = {
    connection: { identity, state, http, saveCrossHostPairGrant } as unknown as PairReceiver["connection"],
    receiverId: hostId(name), sourceId: hostId(source), networkId, online: true,
  };
  return { receiver, snapshot, http, state, identity, save: saveCrossHostPairGrant };
}

function pair(aOn = false, bOn = false) {
  const a = host("a", "b", "1", aOn), b = host("b", "a", "2", bOn);
  return { a, b, receivers: [a.receiver, b.receiver] as const };
}

describe("cross-host pair updates", () => {
  it("reads both hosts, writes only stale consents against exact revisions, and reads both sides again", async () => {
    const { a, b, receivers } = pair(true);
    const after = await saveHostPair(receivers, true, signal());

    expect(after.map(side => side.status)).toEqual(["enabled", "enabled"]);
    expect(a.save).not.toHaveBeenCalled();
    expect(b.save).toHaveBeenCalledExactlyOnceWith({
      operation: "cross-host-pair-grant", sourceHost: a.snapshot.host.id, revision: b.snapshot.revision, networkId, enabled: true,
    }, expect.any(AbortSignal));
    expect(Math.max(a.http.mock.invocationCallOrder[0]!, b.http.mock.invocationCallOrder[0]!)).toBeLessThan(b.save.mock.invocationCallOrder[0]!);
    expect(Math.min(a.http.mock.invocationCallOrder[1]!, b.http.mock.invocationCallOrder[1]!)).toBeGreaterThan(b.save.mock.invocationCallOrder[0]!);
    expect(a.snapshot.grants).toHaveLength(1);
    expect(b.snapshot.grants).toHaveLength(1);
  });

  it("reads back after a lost POST receipt without repeating the write", async () => {
    const { a, b, receivers } = pair();
    a.save.mockImplementationOnce(async () => {
      a.snapshot.mutual!.sources = [b.receiver.receiverId];
      throw new TypeError("lost response");
    });

    expect((await saveHostPair(receivers, true, signal())).map(side => side.status)).toEqual(["enabled", "enabled"]);
    expect(a.save).toHaveBeenCalledTimes(1);
    expect(b.save).toHaveBeenCalledTimes(1);
  });

  it("leaves a rejected revision as partial and retries only on explicit input", async () => {
    const { a, b, receivers } = pair();
    b.save.mockRejectedValueOnce(new HubHttpError(409, "bot_message_grants_changed"));

    expect((await saveHostPair(receivers, true, signal())).map(side => side.status)).toEqual(["enabled", "disabled"]);
    expect(b.save).toHaveBeenCalledTimes(1);
    b.snapshot.revision = "3".repeat(64);
    expect((await saveHostPair(receivers, true, signal())).map(side => side.status)).toEqual(["enabled", "enabled"]);
    expect(a.save).toHaveBeenCalledTimes(1);
    expect(b.save).toHaveBeenCalledTimes(2);
    expect(b.save.mock.calls[1]![0].revision).toBe(b.snapshot.revision);
  });

  it("revokes consent on the reachable receiver when the other host is offline", async () => {
    const { a, b, receivers } = pair(true, true);
    a.receiver.online = false;

    expect((await saveHostPair(receivers, false, signal())).map(side => side.status)).toEqual(["unreachable", "disabled"]);
    expect(a.http).not.toHaveBeenCalled();
    expect(a.save).not.toHaveBeenCalled();
    expect(b.save).toHaveBeenCalledTimes(1);
    expect(b.snapshot.grants).toHaveLength(1);
  });

  it.each([
    ["owner-required", (b: ReturnType<typeof host>) => { b.state.user.role = "member"; }],
    ["unreachable", (b: ReturnType<typeof host>) => { b.receiver.online = false; }],
    ["unsupported", (b: ReturnType<typeof host>) => { delete b.snapshot.mutual; }],
    ["unconfirmed", (b: ReturnType<typeof host>) => { b.snapshot.host.id = hostId("c"); }],
    ["unconfirmed", (b: ReturnType<typeof host>) => { b.identity.hubPublicKey = publicKey("c"); }],
    ["network-changed", (b: ReturnType<typeof host>) => { b.snapshot.mutual!.networkId = otherNetwork; }],
    ["network-changed", (b: ReturnType<typeof host>) => { b.snapshot.hosts[0]!.available = false; }],
  ])("blocks enable if the second receiver is %s", async (status, change) => {
    const { a, b, receivers } = pair();
    change(b);

    expect((await saveHostPair(receivers, true, signal())).map(side => side.status)).toEqual(["disabled", status]);
    expect(a.save).not.toHaveBeenCalled();
    expect(b.save).not.toHaveBeenCalled();
  });

  it("blocks enable across mismatched membership scopes while allowing revocation", async () => {
    const { a, b, receivers } = pair(true);
    b.snapshot.hosts[0]!.pairScope = "e".repeat(64);

    const before = await saveHostPair(receivers, true, signal());
    expect(matchingPairScopes(...before)).toBe(false);
    expect(a.save).not.toHaveBeenCalled();
    expect(b.save).not.toHaveBeenCalled();

    expect((await saveHostPair(receivers, false, signal())).map(side => side.status)).toEqual(["disabled", "disabled"]);
    expect(a.save).toHaveBeenCalledTimes(1);
    expect(b.save).not.toHaveBeenCalled();
  });
});

it("recognizes mutual consent in Team work without creating or revoking a manual grant", async () => {
  const { checkTeamworkCrossHostPermissions } = await import("../src/teamwork/permissions.js");
  const { teamworkNodeSchema, teamworkEdgeSchema } = await import("../../src/client-protocol/teamwork.js");
  const first = host("a", "b", "a", true), second = host("b", "a", "b", true);
  const nodes = [first, second].map(({ snapshot }, n) => {
    snapshot.grants = [];
    snapshot.bots = [{ id: "regular", name: "Bot", online: true }];
    return teamworkNodeSchema.parse({ id: snapshot.host.name, hostId: snapshot.host.id, kind: "bot", hostName: snapshot.host.name,
      hostPublicKey: publicKey(snapshot.host.name), botId: "regular", botName: "Bot", x: n, y: 0 });
  });
  const hosts = [first, second].map(({ snapshot, receiver }) => ({
    host: { publicKey: publicKey(snapshot.host.name) }, connection: receiver.connection,
  })) as unknown as Parameters<typeof checkTeamworkCrossHostPermissions>[2];
  const edges = [teamworkEdgeSchema.parse({ id: "edge", fromNodeId: "a", toNodeId: "b" })];
  const check = async () => (await checkTeamworkCrossHostPermissions(nodes, edges, hosts))[0];
  expect(await check()).toMatchObject({ status: "allowed", canToggle: false });
  first.snapshot.bots[0]!.pairExcluded = true;
  expect(await check()).toMatchObject({ status: "missing" });
  delete first.snapshot.bots[0]!.pairExcluded;
  first.snapshot.hosts[0]!.pairScope = "f".repeat(64);
  expect(await check()).toMatchObject({ status: "missing" });
  first.snapshot.hosts[0]!.pairScope = scope;
  first.snapshot.mutual!.sources = [];
  expect(await check()).toMatchObject({ status: "missing" });
  expect(first.save).not.toHaveBeenCalled();
  expect(second.save).not.toHaveBeenCalled();
});
