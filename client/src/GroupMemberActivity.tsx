import { useContext, useEffect, useMemo, useRef, useState } from "react";
import { ArrowUpRight, Bot, ListFilter, MessagesSquare, Users } from "lucide-react";
import type { Conversation, Message } from "../../src/client-protocol/index.js";
import type { GroupDiscussionRun } from "../../src/client-protocol/group-discussion.js";
import { GROUP_ROOM_ACTIVITY_CAPABILITY, groupMembersStateSchema, groupRoomActivitySchema, type GroupMembersState } from "../../src/client-protocol/group-members.js";
import { Avatar, RemoteGroupPortrait } from "./Avatar.js";
import { BotMessageHostsContext, botMessageHostId } from "./bot-message-hosts.js";
import { GroupWorkItems } from "./GroupWorkItems.js";
import { CreationDialog } from "./CreationDialog.js";
import { anySignal, timeoutSignal } from "./abort-signals.js";
import type { Bot as DirectoryBot, HubConnection } from "./connection.js";
import { groupRecipientOptions, type GroupRecipientOption } from "./group-recipient-options.js";
import { memberActivity, type MemberActivityState } from "./group-member-activity.js";
import type { z } from "zod";
import { t, useLocale } from "./i18n.js";
import "./group-member-activity.css";

const NO_MEMBERS: GroupMembersState["members"] = [];
type RoomActivity = z.infer<typeof groupRoomActivitySchema>;
const NO_BINDINGS: RoomActivity["bindings"] = [];
const NO_QUESTIONS: GroupMembersState["questions"] = [];

export function GroupMemberActivity({ connection, group, conversation, members, rosterLoaded, bots, labels, hostName, messages, discussion, live, locate, localConversations, openLocalSession, openRemoteSession, openWorkQueue, openWorkMessage }: {
  connection: HubConnection;
  group: Conversation;
  conversation: Conversation;
  members: readonly GroupRecipientOption[];
  rosterLoaded: boolean;
  bots: readonly DirectoryBot[];
  labels: ReadonlyMap<string, string>;
  hostName: string;
  messages: readonly Message[];
  discussion?: GroupDiscussionRun;
  live: boolean;
  locate: (conversationId: string, messageId: string) => void;
  localConversations: readonly Conversation[];
  openLocalSession: (conversationId: string) => void;
  openWorkMessage: (conversationId: string, messageId: string) => void;
  openWorkQueue: (conversationId: string, botId: string) => void;
  openRemoteSession?: (hostId: string, conversationId: string) => void;
}) {
  const locale = useLocale();
  const hosts = useContext(BotMessageHostsContext);
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<"members" | "items">("members");
  const [status, setStatus] = useState<MemberActivityState | "all">("all");
  const [memberId, setMemberId] = useState("");
  const [roomActivity, setRoomActivity] = useState<RoomActivity>();
  const [verifiedRemoteSessions, setVerifiedRemoteSessions] = useState<ReadonlyMap<string, HubConnection>>(() => new Map());
  const [snapshot, setSnapshot] = useState<GroupMembersState>();
  const [readError, setReadError] = useState(false);
  const workItemsAllowed = !!connection.state.user && !connection.isReadOnly;
  const membersView = view === "members" || !workItemsAllowed;
  const roomActivityAvailable = !!connection.state.hostCapabilities?.includes(GROUP_ROOM_ACTIVITY_CAPABILITY);
  const canReadRemote = live && (roomActivityAvailable || !!connection.state.crossHostGroupsAvailable);
  useEffect(() => {
    if (!open || !membersView || !canReadRemote) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const read = async () => {
      try {
        const path = roomActivityAvailable ? `/api/groups/${group.id}/rooms/${conversation.id}/activity` : `/api/groups/${group.id}/members?directory=0`;
        const raw = await connection.http(path, { signal: anySignal([controller.signal, timeoutSignal(10_000)]) });
        if (controller.signal.aborted) return;
        if (roomActivityAvailable) {
          const current = groupRoomActivitySchema.parse(raw);
          if (current.groupId !== group.id || current.conversationId !== conversation.id) throw new Error("group_room_activity_scope_mismatch");
          setRoomActivity(current);
        } else {
          const current = groupMembersStateSchema.parse(raw);
          if (current.groupId !== group.id) throw new Error("group_member_activity_scope_mismatch");
          setSnapshot(current);
        }
        setReadError(false);
      } catch {
        if (!controller.signal.aborted) setReadError(true);
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(() => void read(), 4_000);
      }
    };
    void read();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [connection, group.id, conversation.id, open, membersView, canReadRemote, roomActivityAvailable]);

  const bindings = roomActivityAvailable ? roomActivity?.bindings ?? NO_BINDINGS : NO_BINDINGS;
  const sessionMembers = roomActivityAvailable ? bindings : snapshot?.members ?? NO_MEMBERS;
  const questions = (roomActivityAvailable ? roomActivity?.questions : snapshot?.questions) ?? NO_QUESTIONS;
  const remoteCandidates = useMemo(() => openRemoteSession ? bindings.flatMap(binding => {
    if (!binding.memberKey.startsWith("remote:")) return [];
    const entry = hosts.find(host => host.host.state === "ready" && host.host.publicKey
      && (binding.hostPublicKey ? host.host.publicKey === binding.hostPublicKey : botMessageHostId(host.host.publicKey) === binding.hostId));
    const peer = entry?.connection;
    if (!entry || !peer || peer === connection || entry.host.networkBlocked || peer.isNetworkBlocked || peer.isReadOnly || peer.state.status !== "online") return [];
    return [{ binding, hostId: entry.host.id, peer }];
  }) : [], [bindings, hosts, openRemoteSession, connection]);
  useEffect(() => {
    if (!open || !canReadRemote || readError || !remoteCandidates.length) return;
    let cancelled = false;
    void Promise.all(remoteCandidates.map(async ({ binding, peer }) => {
      const [, , botId] = binding.memberKey.split(":");
      const bound = await peer.cache.conversation(binding.sessionId).catch(() => undefined);
      return bound?.type === "direct" && !bound.archived && !!botId && bound.botIds.includes(botId)
        ? [`${binding.hostId}:${binding.sessionId}`, peer] as const : undefined;
    })).then(checked => { if (!cancelled) setVerifiedRemoteSessions(new Map(checked.filter(entry => entry !== undefined))); });
    return () => { cancelled = true; };
  }, [open, canReadRemote, readError, remoteCandidates]);
  const roster = useMemo(() => {
    // The members endpoint describes the root room; topics already carry their
    // own membership. Use the live session information for the root's roster.
    if (rosterLoaded || conversation.id !== group.id || !snapshot || readError || !canReadRemote || !open) return members;
    return groupRecipientOptions(conversation.botIds, bots, labels, hostName, snapshot.members.flatMap(member =>
      member.kind === "remote" ? [{ memberKey: member.memberKey, name: member.nameSnapshot, hostName: member.hostName }] : []));
  }, [members, rosterLoaded, conversation.id, conversation.botIds, group.id, snapshot, readError, canReadRemote, open, bots, labels, hostName]);
  const activity = useMemo(() => memberActivity(roster, conversation.id, messages, discussion, sessionMembers, questions, live, canReadRemote && !readError, !roomActivityAvailable && conversation.id === group.id),
    [roster, conversation.id, group.id, messages, discussion, sessionMembers, questions, live, canReadRemote, readError, roomActivityAvailable, locale]);
  const totals = roster.reduce((counts, member) => {
    const state = activity.get(member.id)?.state;
    if (state === "working" || state === "waiting") counts[state]++;
    return counts;
  }, { working: 0, waiting: 0 });
  const overview = live ? t("{0} 个工作中", totals.working) : t("活动状态待确认");
  const portraits = conversation.remoteAvatarMembers ?? group.remoteAvatarMembers;
  const selectedMember = roster.some(member => member.id === memberId) ? memberId : "";
  const fallbackState = (member: GroupRecipientOption) => live && !(readError && member.id.startsWith("remote:")) ? "idle" : "unknown";
  const shown = roster.filter(member => (!selectedMember || member.id === selectedMember)
    && (status === "all" || (activity.get(member.id)?.state ?? fallbackState(member)) === status));
  const filters = [
    ["all", t("全部")], ["working", t("工作中")], ["waiting", t("等待中")],
    ["failed", t("失败")], ["finished", t("已结束")], ["idle", t("无近期活动")], ["unknown", t("活动状态待确认")],
  ] as const;
  return <>
    <button ref={trigger} type="button" className="group-activity-trigger" aria-haspopup="dialog"
      aria-label={t("群组活动 · {0} 位成员 · {1}", roster.length, overview)} title={t("群组活动")}
      onClick={() => { setStatus("all"); setMemberId(""); setView("members"); setOpen(true); }}>
      <Users size={16} aria-hidden="true"/>
      <span>{overview}</span>
    </button>
    {open && <CreationDialog title={t("群组活动")} showHost={false} closeLabel={t("关闭群组活动")}
      className="group-activity-dialog" returnFocus={trigger} close={() => setOpen(false)}>
      <div className="group-activity-content">
        <div className="group-activity-summary">
          <strong>{membersView ? conversation.title : group.title}</strong>
          {membersView && <span>{t("{0} 位成员", roster.length)} · {overview}{live && totals.waiting > 0 ? ` · ${t("{0} 个等待中", totals.waiting)}` : ""}</span>}
        </div>
        {workItemsAllowed && <div className="group-activity-views" role="group" aria-label={t("群组活动视图")}>
          <button type="button" aria-pressed={membersView} onClick={() => setView("members")}>{t("群组成员")}</button>
          <button type="button" aria-pressed={!membersView} onClick={() => setView("items")}>{t("全群事项")}</button>
        </div>}
        {!membersView ? <GroupWorkItems connection={connection} group={group} conversations={localConversations}
          openSource={id => { setOpen(false); openLocalSession(id); }}
          openMessage={(id, messageId) => { setOpen(false); openWorkMessage(id, messageId); }}
          openQueue={(id, botId) => { setOpen(false); openWorkQueue(id, botId); }}/> : <>
        <div className="group-activity-filters" role="group" aria-label={t("筛选群组活动")}>
          <ListFilter size={17} aria-hidden="true"/>
          <select aria-label={t("按成员筛选")} value={selectedMember} onChange={event => setMemberId(event.target.value)}>
            <option value="">{t("全部成员")}</option>
            {roster.map(member => <option key={member.id} value={member.id}>{member.label}</option>)}
          </select>
          <select aria-label={t("按活动状态筛选")} value={status} onChange={event => setStatus(event.target.value as typeof status)}>
            {filters.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </div>
        {readError && canReadRemote && <p className="group-activity-empty" role="status">{t("远端活动暂时无法刷新")}</p>}
        {!shown.length && <p className="group-activity-empty" role="status">{t("没有符合筛选条件的成员")}</p>}
        <ul className="group-activity-list" aria-label={t("群组成员")}>
          {shown.map(member => {
            const value = activity.get(member.id);
            const state = value?.state ?? fallbackState(member);
            const label = value?.label ?? (state === "idle" ? t("无近期活动") : t("活动状态待确认"));
            const remote = portraits?.find(portrait => portrait.memberKey === member.id);
            const row = <>{remote ? <RemoteGroupPortrait member={remote} size={32}/> : <Avatar kind="bot" id={member.id} name={member.name} size={32}
              fallback={member.id.startsWith("remote:") ? <Bot size={18} aria-hidden="true"/> : undefined}/>}
              <span className="group-activity-member">
                <strong title={member.label}>{member.name}</strong>
                {member.source && <small title={member.source}>{member.source}</small>}
                <span className="group-activity-state" data-state={state}>{label}</span>
                {value?.preview && <small className="group-activity-preview">{value.preview}</small>}
              </span></>;
            const messageId = value?.messageId;
            const binding = canReadRemote && !readError ? bindings.find(item => item.memberKey === (member.id.startsWith("remote:") ? member.id : `local:${member.id}`)) : undefined;
            const remoteHost = binding && remoteCandidates.find(item => item.binding === binding);
            const session = binding && (remoteHost && verifiedRemoteSessions.get(`${binding.hostId}:${binding.sessionId}`) === remoteHost.peer
              ? () => openRemoteSession?.(remoteHost.hostId, binding.sessionId)
              : binding.memberKey.startsWith("local:") && localConversations.some(item => item.id === binding.sessionId && item.type === "direct" && !item.archived && item.botIds.includes(member.botId))
                ? () => openLocalSession(binding.sessionId) : undefined);
            return <li key={member.id}>{messageId
              ? <button type="button" className="group-activity-row" onClick={() => { setOpen(false); locate(conversation.id, messageId); }}>{row}
                <ArrowUpRight size={16} aria-hidden="true"/><span className="group-activity-link-label">{t("跳转到活动消息")}</span></button>
              : <div className="group-activity-row">{row}</div>}
              {session && <button type="button" className="icon-button group-activity-session" aria-label={t("打开 {0} 的成员会话", member.label)} title={t("打开成员会话")} onClick={() => { setOpen(false); session(); }}><MessagesSquare size={18} aria-hidden="true"/></button>}
            </li>;
          })}
        </ul>
        </>}
      </div>
    </CreationDialog>}
  </>;
}
