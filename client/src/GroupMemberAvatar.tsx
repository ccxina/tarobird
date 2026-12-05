import { Laptop } from "lucide-react";
import type { CSSProperties } from "react";
import type { GroupMemberSession, RemoteGroupAvatarMember } from "../../src/client-protocol/group-members.js";
import { Avatar, RemoteGroupPortrait } from "./Avatar.js";
import { isRemoteSpeaker, remoteMemberPortrait } from "./group-member-portrait.js";
import { t } from "./i18n.js";
import "./group-member-face.css";

/** One group member's picture. A local Bot uses this Host's profile; a
 * cross-Host member uses its own paired Host when this device has one, else
 * its catalog preset, else a stable mascot derived from the member key. */
export function GroupMemberAvatar({ memberKey, name, size = 28, member, portrait }: {
  memberKey: string; name: string; size?: number; member?: GroupMemberSession; portrait?: RemoteGroupAvatarMember;
}) {
  if (!isRemoteSpeaker(memberKey)) return <Avatar kind="bot" id={memberKey.replace(/^local:/, "")} name={name} size={size}/>;
  return <RemoteGroupPortrait member={member ? remoteMemberPortrait(member) : portrait ?? { memberKey }} size={size}/>;
}

/** A member picture that also says where the member runs: a Bot on another
 * computer carries a small computer badge, so it reads apart from this Host's
 * Bots before the name is read. The badge is decorative; the host tag beside
 * the name carries the same fact as text. */
export function GroupMemberFace({ memberKey, name, size = 32, member, portrait }: {
  memberKey: string; name: string; size?: number; member?: GroupMemberSession; portrait?: RemoteGroupAvatarMember;
}) {
  const remote = isRemoteSpeaker(memberKey);
  return <span className={`group-member-face${remote ? " is-remote" : ""}`} style={{ width: size, height: size, "--face-size": `${size}px` } as CSSProperties}>
    <GroupMemberAvatar memberKey={memberKey} name={name} size={size} member={member} portrait={portrait}/>
    {remote && <span className="group-member-face-badge" aria-hidden="true"><Laptop size={Math.max(8, Math.round(size * 0.26))} strokeWidth={2.4}/></span>}
  </span>;
}

/** Where a member runs. This Host's Bots show the Host name quietly; a Bot on
 * another computer gets a tinted tag with a computer icon. */
export function GroupHostTag({ remote, hostName }: { remote: boolean; hostName?: string }) {
  if (!hostName) return remote ? <span className="group-host-tag is-remote"><Laptop size={11} aria-hidden="true"/>{t("其他电脑")}</span> : null;
  return remote
    ? <span className="group-host-tag is-remote" title={t("其他电脑")}><Laptop size={11} aria-hidden="true"/>{hostName}</span>
    : <span className="group-host-tag">{hostName}</span>;
}
