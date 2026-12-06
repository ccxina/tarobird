import { scheduledSpeakerName } from "./group-recipient-options.js";
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { GroupMemberSession } from "../../src/client-protocol/group-members.js";
import { groupSpeakerOrder, groupSpeakers, remoteMemberPortrait, speakerMemberKey, unscheduledRemoteMembers } from "./group-member-portrait.js";

const peerKey = Buffer.alloc(32, 7).toString("base64");
const peerHubId = `hub_${createHash("sha256").update(Buffer.from(peerKey, "base64")).digest("hex")}`;
const member = (overrides: Partial<GroupMemberSession>): GroupMemberSession => ({
  memberKey: "local:alpha", kind: "local", hostId: "local", hostName: "Example host", botId: "alpha", sessionId: "session_alpha",
  sessionTitle: "Alpha session", nameSnapshot: "Alpha", engineSnapshot: "codex", joinedAt: 1, joinedAfterSeq: 0,
  historyVisibility: { kind: "all" }, active: true, ...overrides,
});
const remote = member({
  memberKey: "remote:example_peer:shared", kind: "remote", hostId: "example_peer", hostName: "Example peer", botId: "shared",
  sessionId: "session_peer", nameSnapshot: "Shared", hostPublicKey: peerKey,
});

describe("group member portraits", () => {
  it("keeps a remote member's preset and lets only its own paired Host resolve a live picture", () => {
    expect(remoteMemberPortrait({ ...remote, avatarSnapshot: "gold-star" })).toEqual({
      memberKey: remote.memberKey, preset: "gold-star", profile: { hostId: peerHubId, botId: "shared" },
    });
    // Unknown snapshots are dropped; the profile still names the member's own Host, never a route.
    expect(remoteMemberPortrait({ ...remote, avatarSnapshot: "https://example.invalid/a.png" })).toEqual({
      memberKey: remote.memberKey, profile: { hostId: peerHubId, botId: "shared" },
    });
    // Without the peer's key there is nothing to pair with: snapshot or mascot only.
    expect(remoteMemberPortrait({ ...remote, hostPublicKey: undefined })).toEqual({ memberKey: remote.memberKey });
  });
});

describe("speaking order", () => {
  it("keeps the Host's remote speakers through local edits and never invents one", () => {
    const baseline = ["alpha", remote.memberKey, "beta"];
    expect(groupSpeakerOrder(undefined, baseline, ["alpha", "beta"])).toEqual(["alpha", remote.memberKey, "beta"]);
    // Unchecking a local Bot drops only it; a newly checked Bot is appended.
    expect(groupSpeakerOrder(undefined, baseline, ["beta", "gamma"])).toEqual([remote.memberKey, "beta", "gamma"]);
    // A reordered draft wins; a stale remote key the Host no longer lists is dropped.
    expect(groupSpeakerOrder(["beta", "remote:gone:x", remote.memberKey, "alpha"], baseline, ["alpha", "beta"]))
      .toEqual(["beta", remote.memberKey, "alpha"]);
  });

  it("names local and remote speakers and lists remote members an older Host leaves out", () => {
    const speakers = groupSpeakers(["alpha", remote.memberKey, "remote:other_peer:solo"], [member({}), remote],
      id => id === "alpha" ? "Alpha label" : undefined, [{ memberKey: "remote:other_peer:solo", name: "Solo", hostName: "Other peer" }]);
    expect(speakers.map(({ id, memberKey, name, hostName, remote }) => ({ id, memberKey, name, hostName, remote }))).toEqual([
      { id: "alpha", memberKey: "local:alpha", name: "Alpha", hostName: "Example host", remote: false },
      { id: remote.memberKey, memberKey: remote.memberKey, name: "Shared", hostName: "Example peer", remote: true },
      { id: "remote:other_peer:solo", memberKey: "remote:other_peer:solo", name: "Solo", hostName: "Other peer", remote: true },
    ]);
    expect(speakerMemberKey("beta")).toBe("local:beta");
    expect(unscheduledRemoteMembers(["alpha"], [member({}), remote]).map(value => value.memberKey)).toEqual([remote.memberKey]);
    expect(unscheduledRemoteMembers(["alpha", remote.memberKey], [member({}), remote])).toEqual([]);
  });

  it("keeps same-Bot IDs separate across Hosts and leaves a missing display name unresolved", () => {
    const second = "remote:second_peer:shared", unknown = "remote:third_peer:shared";
    const speakers = groupSpeakers([second, unknown, remote.memberKey], undefined, () => "Local namesake", [
      { memberKey: remote.memberKey, name: "Shared", hostName: "First peer" },
      { memberKey: second, name: "Shared", hostName: "Second peer" },
      { memberKey: unknown, name: " ", hostName: " " },
    ]);
    expect(speakers).toEqual([
      { id: second, memberKey: second, name: "Shared", hostName: "Second peer", remote: true },
      { id: unknown, memberKey: unknown, remote: true },
      { id: remote.memberKey, memberKey: remote.memberKey, name: "Shared", hostName: "First peer", remote: true },
    ]);
  });
});

it("shows the scheduled speaker from the correct host when two Bots share an ID", () => {
  const key = "remote:peer:writer";
  const members = [{ id: "writer", label: "Local editor" }, { id: key, label: "Peer reviewer" }];
  expect(scheduledSpeakerName("writer", [key], members)).toBe("Peer reviewer");
  expect(scheduledSpeakerName("writer", ["local:writer"], members)).toBe("Local editor");
  expect(scheduledSpeakerName("writer", [key], members.slice(0, 1), [{ botId: key, name: "Earlier peer" }])).toBe("Earlier peer");
  expect(scheduledSpeakerName("writer", [key], members.slice(0, 1))).toBe("writer");
});
