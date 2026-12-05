import { botAvatarById } from "../../src/client-protocol/bot-avatar-catalog.js";
import type { BotSource } from "../../src/client-protocol/bot-messages.js";
import { makeGroupMemberKey, type GroupMemberSession, type RemoteGroupAvatarMember } from "../../src/client-protocol/group-members.js";
import { botMessageHostId } from "./bot-message-hosts.js";

/** A discussion speaker is a local Bot ID or a `remote:HOST:BOT` member key. */
export const isRemoteSpeaker = (speaker: string): boolean => speaker.startsWith("remote:");
export const speakerMemberKey = (speaker: string): string => isRemoteSpeaker(speaker) ? speaker : `local:${speaker}`;

/** A cross-Host member's portrait reference: its join-time catalog preset,
 * plus the member's own Host identity so a connection this device already
 * paired there (online, unblocked) may show its current picture or mascot.
 * Never bytes or a URL from the room's Host. */
export function remoteMemberPortrait(member: Pick<GroupMemberSession, "memberKey" | "botId" | "hostPublicKey" | "avatarSnapshot">): RemoteGroupAvatarMember {
  const preset = botAvatarById(member.avatarSnapshot)?.id;
  let hostId: string | undefined;
  if (member.hostPublicKey) {
    try { hostId = botMessageHostId(member.hostPublicKey); } catch { hostId = undefined; }
  }
  return { memberKey: member.memberKey, ...(preset ? { preset } : {}), ...(hostId ? { profile: { hostId, botId: member.botId } } : {}) };
}

/** Reuse the room portrait for the authenticated sender. Older room snapshots
 * can name a peer by its saved alias and carry the canonical Host in `profile`. */
export function groupReplyPortrait(source: BotSource, members: readonly RemoteGroupAvatarMember[] = []): RemoteGroupAvatarMember {
  const memberKey = makeGroupMemberKey("remote", source.hostId, source.botId);
  return members.find(member => member.memberKey === memberKey)
    ?? members.find(member => member.profile?.hostId === source.hostId && member.profile.botId === source.botId)
    ?? { memberKey };
}

/** The saved speaking order after local membership edits. Local Bots follow
 * the checked set; remote speakers are exactly the Host's current ones (they
 * join and leave only through the member endpoints, never through settings). */
export function groupSpeakerOrder(draft: readonly string[] | undefined, baseline: readonly string[], chosenLocal: readonly string[]): string[] {
  const remote = new Set(baseline.filter(isRemoteSpeaker));
  return [...new Set([...(draft ?? baseline), ...baseline, ...chosenLocal])]
    .filter(id => isRemoteSpeaker(id) ? remote.has(id) : chosenLocal.includes(id));
}

export type GroupSpeaker = { id: string; memberKey: string; name: string; hostName?: string; remote: boolean; member?: GroupMemberSession };

/** Display data for each speaker: the member roster first, then the room's
 * remote roster and local Bot labels; an unknown key still renders. */
export function groupSpeakers(order: readonly string[], members: readonly GroupMemberSession[] | undefined,
  localName: (botId: string) => string | undefined, remoteRoster: readonly { memberKey: string; name: string; hostName: string }[] = []): GroupSpeaker[] {
  return order.map(id => {
    const memberKey = speakerMemberKey(id), remote = isRemoteSpeaker(id);
    const member = members?.find(value => value.memberKey === memberKey);
    const roster = remote ? remoteRoster.find(value => value.memberKey === memberKey) : undefined;
    const name = member?.nameSnapshot ?? roster?.name ?? (remote ? undefined : localName(id)) ?? (remote ? memberKey.split(":")[2] ?? memberKey : id);
    const hostName = member?.hostName ?? roster?.hostName;
    return { id, memberKey, name, remote, ...(hostName ? { hostName } : {}), ...(member ? { member } : {}) };
  });
}

/** Remote members the Host does not schedule in automatic discussions (a Host
 * without `groups.remote-speakers.v1` keeps only local Bots in the order). */
export function unscheduledRemoteMembers(order: readonly string[], members: readonly GroupMemberSession[] | undefined): GroupMemberSession[] {
  return (members ?? []).filter(member => member.kind === "remote" && member.active !== false && !order.includes(member.memberKey));
}
