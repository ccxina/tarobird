import type { GroupMemberSession, RemoteGroupAvatarMember } from "../../src/client-protocol/group-members.js";
import { Avatar, RemoteGroupPortrait } from "./Avatar.js";
import { isRemoteSpeaker, remoteMemberPortrait } from "./group-member-portrait.js";

/** One group member's picture. A local Bot uses this Host's profile; a
 * cross-Host member uses its own paired Host when this device has one, else
 * its catalog preset, else a stable mascot derived from the member key. */
export function GroupMemberAvatar({ memberKey, name, size = 28, member, portrait }: {
  memberKey: string; name: string; size?: number; member?: GroupMemberSession; portrait?: RemoteGroupAvatarMember;
}) {
  if (!isRemoteSpeaker(memberKey)) return <Avatar kind="bot" id={memberKey.replace(/^local:/, "")} name={name} size={size}/>;
  return <RemoteGroupPortrait member={member ? remoteMemberPortrait(member) : portrait ?? { memberKey }} size={size}/>;
}
