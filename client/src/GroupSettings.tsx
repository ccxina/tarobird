import { anySignal, timeoutSignal } from "./abort-signals.js";
import { BotName } from "./BotName.js";
import { useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import { Check, ChevronDown, CircleStop, ClipboardList, Cpu, MessagesSquare, Plus, RefreshCw, Trash2, Undo2, Zap } from "lucide-react";
import { AvatarEditor } from "./Avatar.js";
import { useBotLabels } from "./BotReferences.js";
import { CreationDialog } from "./CreationDialog.js";
import { HubHttpError } from "./http-error.js";
import { t, useLocale } from "./i18n.js";
import type { Bot, HubConnection } from "./connection.js";
import type { Conversation } from "../../src/client-protocol/index.js";
import { defaultGroupDiscussionPolicy, groupSettingsSnapshotSchema, GROUP_DISCUSSION_MAX_MEMBERS, automaticGroupDiscussion, type GroupDiscussionPolicy, type GroupSettingsSnapshot } from "../../src/client-protocol/group-discussion.js";
import { GROUP_REMOTE_SPEAKERS_CAPABILITY, GROUP_WORK_ITEMS_CAPABILITY, groupMembersStateSchema, type GroupHistoryVisibility, type GroupMemberSession, type GroupMembersState, type RemoteGroupQuestionStatus } from "../../src/client-protocol/group-members.js";
import { requestGroupRoom } from "./group-room-creation.js";
import { readAfterLocalGroupEdit, useGroupReplyMode } from "./group-reply-mode-cache.js";
import { GroupDiscussionOptions } from "./GroupDiscussionOptions.js";
import { GroupHostTag, GroupMemberFace } from "./GroupMemberAvatar.js";
import { groupSpeakerOrder, groupSpeakers, unscheduledRemoteMembers } from "./group-member-portrait.js";
import { ConversationEffortDialog, ConversationModelDialog, effectiveConversationEffort, effectiveConversationModel } from "./ConversationEffortDialog.js";
import { GroupSessionNavigationContext, useRemoteMemberSession } from "./group-session-navigation.js";
import "./group-settings.css";

function historyVisibilityLabel(v: GroupHistoryVisibility): string {
  if (v.kind === "none") return t("不看入群前消息");
  if (v.kind === "all") return t("可看全部历史");
  return t("最近 {0} 条消息", v.count);
}

function questionStatusLabel(status: RemoteGroupQuestionStatus): string {
  switch (status) {
    case "sending": return t("发送中");
    case "delivered": return t("已送达");
    case "failed": return t("发送失败");
    case "uncertain": return t("状态待确认");
  }
}

export function GroupSettings({ connection, group, room = group, rosterConversationId = room.id, bots, close, returnFocus, membersFirst = false }: {
  connection: HubConnection; group: Conversation; bots: Bot[]; close: () => void;
  /** The room or topic the user opened settings from; local model/effort overrides apply there. */
  room?: Conversation;
  /** The open discussion view may have a cached roster for this topic. */
  rosterConversationId?: string;
  returnFocus: RefObject<HTMLElement | null>; membersFirst?: boolean;
}) {
  useLocale(); const labels = useBotLabels();
  const state = useSyncExternalStore(notify => connection.subscribe(notify), () => connection.state);
  const [groupReplyMode] = useGroupReplyMode(connection, group.id);
  const [roomReplyMode] = useGroupReplyMode(connection, rosterConversationId === group.id ? "" : rosterConversationId);
  const { openItems } = useContext(GroupSessionNavigationContext);
  const canOpenItems = !!openItems && !!state.user && !connection.isReadOnly && state.hostCapabilities?.includes(GROUP_WORK_ITEMS_CAPABILITY);
  const [{ group: baseline, policy: baselinePolicy, revision: policyRevision, designatedMemberKey: baselineDesignated }, setBaseline] = useState<Omit<GroupSettingsSnapshot, "revision"> & { revision?: string }>(() => ({
    group, policy: defaultGroupDiscussionPolicy(group.botIds),
  }));
  const [titleDraft, setTitleDraft] = useState<string>();
  const [memberChoices, setMemberChoices] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  const [policyDraft, setPolicyDraft] = useState<Partial<GroupDiscussionPolicy>>({});
  // The snapshot owns the saved values. Each draft field overrides only what the user edited.
  const title = titleDraft ?? baseline.title;
  const chosen = [...new Set([...baseline.botIds, ...memberChoices.keys()])].filter(id => memberChoices.get(id) ?? true);
  // Remote speakers come only from the Host's saved order; settings never add or drop them.
  const botOrder = groupSpeakerOrder(policyDraft.botOrder, baselinePolicy.botOrder, chosen);
  const policy: GroupDiscussionPolicy = { ...baselinePolicy, ...policyDraft, botOrder };
  const [loadingPolicy, setLoadingPolicy] = useState(false);
  const [busy, setBusy] = useState(false), [error, setError] = useState(""), [confirmClose, setConfirmClose] = useState<"close" | "items">();
  const [memberState, setMemberState] = useState<GroupMembersState>();
  const [memberFeedback, setMemberFeedback] = useState("");
  const [addHostId, setAddHostId] = useState("local");
  const [addBotId, setAddBotId] = useState("");
  const [addSessionId, setAddSessionId] = useState("");
  const [addHistory, setAddHistory] = useState<"none" | "recent:20" | "all">("recent:20");
  const [memberBusy, setMemberBusy] = useState(false);
  // The default responder is part of the draft: Cancel discards it, Save writes it.
  const [designatedDraft, setDesignatedDraft] = useState<string>();
  const [botSetting, setBotSetting] = useState<{ kind: "model" | "effort"; bot: Bot }>();
  const botSettingTrigger = useRef<HTMLElement | null>(null);
  const [confirmRemove, setConfirmRemove] = useState<{ memberKey: string; name: string }>();
  const saving = useRef(false), alive = useRef(false), pickerInitialized = useRef(false), titleInput = useRef<HTMLInputElement>(null), members = useRef<HTMLElement>(null);
  const pendingRoom = useRef<{ key: string; id: string } | undefined>(undefined);
  const settingsRead = useRef(0), appliedSettingsRead = useRef(0);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const allowed = state.status === "online" && state.user?.id === group.ownerId && !group.archived;
  const settingsDirty = title.trim() !== baseline.title || chosen.length !== baseline.botIds.length || chosen.some(id => !baseline.botIds.includes(id)) || !!state.groupDiscussionAvailable && JSON.stringify(policy) !== JSON.stringify(baselinePolicy);
  // A Host that returns the responder with the settings snapshot saves it atomically with them.
  const atomicDesignated = baselineDesignated !== undefined;
  const savedDesignated = atomicDesignated ? baselineDesignated ?? ""
    : memberState?.designatedMemberKey && memberState.members.some(member => member.memberKey === memberState.designatedMemberKey) ? memberState.designatedMemberKey : "";
  // The responder can only be a member that is still in the group after Save.
  // A local Bot marked to leave drops out of the picker, and choosing it reads as
  // unset until it is put back; members on other computers are not drafted.
  const designatedMembers = (memberState?.members ?? []).filter(member => member.kind === "remote" || chosen.includes(member.botId));
  const staysAfterSave = (memberKey: string) => designatedMembers.some(member => member.memberKey === memberKey);
  // A drafted member that has since left the group falls back to the saved choice.
  const designated = designatedDraft !== undefined && (!designatedDraft || memberState?.members.some(member => member.memberKey === designatedDraft))
    ? (!designatedDraft || staysAfterSave(designatedDraft) ? designatedDraft : "")
    : staysAfterSave(savedDesignated) ? savedDesignated : "";
  const designatedDirty = !!memberState && policy.mode === "designated" && designated !== savedDesignated;
  const priorDefault = designatedDraft || savedDesignated;
  const fallsBackToMentions = policy.mode === "designated" && !designated
    && priorDefault.startsWith("local:") && !chosen.includes(priorDefault.slice("local:".length));
  const needsDesignated = policy.mode === "designated" && baselinePolicy.mode !== "designated" && !designated && !fallsBackToMentions;
  const dirty = settingsDirty || designatedDirty;
  const validMembers = chosen.length > 0 && chosen.length <= 32;
  // Automatic discussions count every scheduled speaker, local and cross-Host.
  const validPolicy = !state.groupDiscussionAvailable || (policyRevision && (policy.mode !== "parallel" || state.groupParallelAvailable) && (policy.mode !== "designated" || state.crossHostGroupsAvailable && !needsDesignated) && (!automaticGroupDiscussion(policy.mode) || botOrder.length >= 2 && botOrder.length <= GROUP_DISCUSSION_MAX_MEMBERS));

  const loadMemberState = useCallback(async () => {
    if (!state.crossHostGroupsAvailable) return;
    try {
      const raw = await connection.http(`/api/groups/${group.id}/members`, { signal: timeoutSignal(15_000) });
      const parsed = groupMembersStateSchema.parse(raw);
      if (alive.current) {
        setMemberState(parsed);
        if (!pickerInitialized.current) {
          const firstPeer = parsed.directory?.find((b) => b.hostId !== "local") ?? parsed.directory?.[0];
          if (firstPeer) {
            pickerInitialized.current = true;
            setAddHostId(firstPeer.hostId);
            setAddBotId(firstPeer.botId);
            setAddSessionId(firstPeer.sessions[0]?.sessionId ?? "");
          }
        }
      }
    } catch { /* older Host without cross-host group sessions */ }
  }, [connection, group.id, state.crossHostGroupsAvailable]);

  const readSettings = useCallback(async (signal: AbortSignal) => {
    const sequence = ++settingsRead.current;
    const latest = state.groupDiscussionAvailable
      ? groupSettingsSnapshotSchema.parse(await connection.http(`/api/groups/${group.id}/settings`, { signal }))
      : undefined;
    const savedGroup = latest?.group ?? (await connection.http<Conversation[]>("/api/conversations", { signal })).find(value => value.id === group.id);
    if (!savedGroup || savedGroup.archived) throw new Error("unavailable");
    if (signal.aborted || !alive.current || sequence < appliedSettingsRead.current) return;
    appliedSettingsRead.current = sequence;
    setBaseline(latest ?? { group: savedGroup, policy: defaultGroupDiscussionPolicy(savedGroup.botIds) });
  }, [connection, group.id, state.groupDiscussionAvailable]);

  const syncSettingsBaseline = async () => {
    if (!state.groupDiscussionAvailable) return;
    try { await readSettings(timeoutSignal(15_000)); }
    catch { /* ignore transient refresh errors; save will still guard by revision */ }
  };

  useEffect(() => {
    if (!state.groupDiscussionAvailable) return;
    let active = true;
    const abort = new AbortController();
    setLoadingPolicy(true);
    void readSettings(anySignal([abort.signal, timeoutSignal(20_000)]))
      .catch(() => { if (active) setError(t("未能读取最新群组设置，请稍后重试。")); })
      .finally(() => { if (active) setLoadingPolicy(false); });
    return () => { active = false; abort.abort(); };
  }, [readSettings, state.groupDiscussionAvailable]);

  useEffect(() => {
    pickerInitialized.current = false;
    void loadMemberState();
  }, [loadMemberState]);

  const hostsInDirectory = useMemo(() => {
    const map = new Map<string, string>();
    for (const bot of memberState?.directory ?? []) map.set(bot.hostId, bot.hostName);
    return [...map.entries()].map(([hostId, hostName]) => ({ hostId, hostName }));
  }, [memberState?.directory]);

  const botsForSelectedHost = useMemo(
    () => (memberState?.directory ?? []).filter((b) => b.hostId === addHostId),
    [memberState?.directory, addHostId],
  );
  const selectedCandidateBot = botsForSelectedHost.find((b) => b.botId === addBotId) ?? botsForSelectedHost[0];

  const handleAddSessionMember = async () => {
    if (!selectedCandidateBot || memberBusy || !allowed) return;
    setMemberBusy(true); setMemberFeedback(""); setError("");
    try {
      const historyVisibility: GroupHistoryVisibility = addHistory === "none"
        ? { kind: "none" }
        : addHistory === "all"
          ? { kind: "all" }
          : { kind: "recent", count: 20 };
      await connection.http(`/api/groups/${group.id}/members`, {
        method: "POST",
        signal: timeoutSignal(20_000),
        body: JSON.stringify({
          hostId: selectedCandidateBot.hostId,
          botId: selectedCandidateBot.botId,
          ...(addSessionId ? { sessionId: addSessionId } : {}),
          historyVisibility,
        }),
      });
      await loadMemberState();
      await syncSettingsBaseline();
      if (alive.current) setMemberFeedback(t("已按会话添加成员「{0}」", selectedCandidateBot.name));
    } catch {
      if (alive.current) setError(t("添加会话成员失败，请确认目标主机在线后重试。"));
    } finally {
      if (alive.current) setMemberBusy(false);
    }
  };

  const handleSwitchNewSession = async (memberKey: string) => {
    if (memberBusy || !allowed) return;
    setMemberBusy(true); setMemberFeedback(""); setError("");
    try {
      await connection.http(`/api/groups/${group.id}/members/${encodeURIComponent(memberKey)}/session`, {
        method: "PATCH",
        signal: timeoutSignal(20_000),
        body: JSON.stringify({ createNew: true }),
      });
      await loadMemberState();
      await syncSettingsBaseline();
      if (alive.current) setMemberFeedback(t("已为该成员切换到新会话，旧会话历史保留。"));
    } catch {
      if (alive.current) setError(t("切换会话失败，请稍后重试。"));
    } finally {
      if (alive.current) setMemberBusy(false);
    }
  };

  const handleRemoveSessionMember = async (memberKey: string) => {
    if (memberBusy || !allowed) return;
    setMemberBusy(true); setMemberFeedback(""); setError("");
    try {
      await connection.http(`/api/groups/${group.id}/members/${encodeURIComponent(memberKey)}`, {
        method: "DELETE",
        signal: timeoutSignal(20_000),
      });
      await loadMemberState();
      await syncSettingsBaseline();
      if (alive.current) setMemberFeedback(t("已移出成员并回收访问权限，原会话历史保留。"));
    } catch {
      if (alive.current) setError(t("移出成员失败，请稍后重试。"));
    } finally {
      if (alive.current) setMemberBusy(false);
    }
  };

  const handleRetryQuestion = async (questionId: string) => {
    if (memberBusy || !allowed) return;
    setMemberBusy(true); setMemberFeedback(""); setError("");
    try {
      await connection.http(`/api/groups/${group.id}/questions/${questionId}/retry`, {
        method: "POST",
        signal: timeoutSignal(20_000),
        body: "{}",
      });
      await loadMemberState();
    } catch {
      if (alive.current) setError(t("核对或重试提问失败，请稍后重试。"));
    } finally {
      if (alive.current) setMemberBusy(false);
    }
  };

  const handleNewRoom = async () => {
    if (memberBusy || !allowed) return;
    setMemberBusy(true); setMemberFeedback(""); setError("");
    const key = `group-room-request:${connection.identity.hubPublicKey}:${state.user?.id}:${group.id}`;
    let requestId = pendingRoom.current?.key === key ? pendingRoom.current.id : undefined;
    if (!requestId) {
      try { requestId = sessionStorage.getItem(key) ?? undefined; } catch { /* In-memory retry remains available. */ }
    }
    requestId ||= crypto.randomUUID();
    pendingRoom.current = { key, id: requestId };
    try { sessionStorage.setItem(key, requestId); } catch { /* In-memory retry remains available. */ }
    const clearRequest = () => {
      if (pendingRoom.current?.id === requestId) pendingRoom.current = undefined;
      try { if (sessionStorage.getItem(key) === requestId) sessionStorage.removeItem(key); } catch { /* Storage is optional. */ }
    };
    try {
      // Legacy Hosts support the room endpoint without durable retry.
      await requestGroupRoom(connection, group.id, requestId, {});
      clearRequest();
      await loadMemberState();
      await syncSettingsBaseline();
      if (alive.current) setMemberFeedback(t("已新建讨论房间，所有成员已切换到新会话。"));
    } catch (error) {
      if (error instanceof HubHttpError && ["group_member_changed", "idempotency_conflict"].includes(error.code)) clearRequest();
      if (alive.current) setError(t("新建讨论房间失败，请稍后重试。"));
    } finally {
      if (alive.current) setMemberBusy(false);
    }
  };

  const handleStopGroup = async () => {
    if (memberBusy || !allowed) return;
    setMemberBusy(true); setMemberFeedback(""); setError("");
    try {
      const res = await connection.http<{ stoppedUnansweredCount: number }>(`/api/groups/${group.id}/stop`, {
        method: "POST",
        signal: timeoutSignal(20_000),
        body: JSON.stringify({}),
      });
      await loadMemberState();
      if (alive.current) {
        setMemberFeedback(res.stoppedUnansweredCount > 0
          ? t("已停止整群任务，并标记 {0} 条未回复的跨主机提问。", res.stoppedUnansweredCount)
          : t("已停止整群进行中的任务。"));
      }
    } catch {
      if (alive.current) setError(t("停止群任务失败，请稍后重试。"));
    } finally {
      if (alive.current) setMemberBusy(false);
    }
  };

  const changePolicy = (next: GroupDiscussionPolicy) => {
    const orderChanged = next.botOrder.length !== policy.botOrder.length || next.botOrder.some((id, index) => id !== policy.botOrder[index]);
    setPolicyDraft(draft => ({
      ...draft,
      ...(next.mode !== policy.mode ? { mode: next.mode } : {}),
      ...(next.maxRounds !== policy.maxRounds ? { maxRounds: next.maxRounds } : {}),
      ...(orderChanged ? { botOrder: next.botOrder } : {}),
    }));
  };
  const directory = [...bots, ...chosen.filter(id => !bots.some(bot => bot.id === id)).map(id => ({ id, name: labels.get(id) ?? id }))];
  const leave = (destination: "close" | "items") => {
    if (destination === "items" && !canOpenItems) return;
    close();
    if (destination === "items") openItems?.(connection, group.id);
  };
  const requestLeave = (destination: "close" | "items") => { if (dirty) setConfirmClose(destination); else leave(destination); };
  const requestClose = () => requestLeave("close");
  const save = async () => {
    if (saving.current || loadingPolicy || !allowed || !title.trim() || !validMembers || !validPolicy) return;
    saving.current = true; setBusy(true); setError("");
    const savedPolicy = fallsBackToMentions ? { ...policy, mode: "mentions" as const } : policy;
    try {
      if (atomicDesignated && state.groupDiscussionAvailable && policyRevision) {
        // One revision-checked write: mode, order and responder change together or not at all.
        await connection.http(`/api/groups/${group.id}/settings`, { method: "PUT", signal: timeoutSignal(20_000), body: JSON.stringify({
          title: title.trim(), botIds: chosen, expectedTitle: baseline.title, expectedBotIds: baseline.botIds, policy: savedPolicy, expectedRevision: policyRevision,
          ...(designatedDirty ? { designatedMemberKey: designated || null, expectedDesignatedMemberKey: savedDesignated || null } : {}),
        }) });
        await readAfterLocalGroupEdit(connection, group.id);
        if (alive.current) close();
        return;
      }
      // Older Hosts: the responder row is inert outside designated mode, so write
      // it before the mode; the room never answers through a member the user did not pick.
      if (designatedDirty) {
        try {
          await connection.http(`/api/groups/${group.id}/designated`, { method: "PUT", signal: timeoutSignal(15_000), body: JSON.stringify({ memberKey: designated || null }) });
        } catch {
          if (alive.current) setError(t("设置默认回复成员失败，请稍后重试。"));
          return;
        }
        if (alive.current) { setMemberState(current => current && { ...current, designatedMemberKey: designated || null }); setDesignatedDraft(undefined); }
      }
      if (settingsDirty) await connection.http(`/api/groups/${group.id}/settings`, { method: "PUT", signal: timeoutSignal(20_000), body: JSON.stringify({ title: title.trim(), botIds: chosen, expectedTitle: baseline.title, expectedBotIds: baseline.botIds, ...(state.groupDiscussionAvailable ? { policy: savedPolicy, expectedRevision: policyRevision } : {}) }) });
      await readAfterLocalGroupEdit(connection, group.id);
      if (alive.current) close();
    } catch (e) {
      if (alive.current) setError(e instanceof HubHttpError && e.message === "group_settings_conflict" ? t("群组已在其他设备修改，请重新读取后再保存。")
        : e instanceof HubHttpError && e.message === "group_bot_busy" ? t("要移除的 Bot 仍有排队或进行中的任务，请完成或停止任务后再试。")
        : e instanceof HubHttpError && e.message === "group_discussion_active" ? t("讨论尚未结束，暂时不能移除参与成员。")
        : e instanceof HubHttpError && e.message === "group_parallel_discussion_active" ? t("请先结束群内讨论，再切换为并行回复。")
        : e instanceof HubHttpError && e.message === "group_designated_client_update_required" ? t("此群已开启指定 Bot 回复，请更新 App 后再修改群组设置。")
        : e instanceof HubHttpError && e.status === 403 ? t("当前账号无权修改此群组或添加所选 Bot。")
        : e instanceof HubHttpError && e.message === "group_member_not_found" ? t("所选默认回复成员已不在群内，请重新选择。")
        : e instanceof HubHttpError && e.status === 404 ? t("群组或 Bot 不可用，请检查主机已更新并重新读取。")
        : t("未能确认操作结果，请核对最新状态后再试。"));
    } finally { saving.current = false; if (alive.current) setBusy(false); }
  };
  const reload = async () => {
    if (saving.current) return;
    saving.current = true; setBusy(true);
    try {
      await readSettings(timeoutSignal(20_000));
      if (alive.current) setError("");
      await loadMemberState();
    } catch { if (alive.current) setError(t("未能读取最新群组设置，请稍后重试。")); }
    finally { saving.current = false; if (alive.current) setBusy(false); }
  };

  const remoteSpeakersAvailable = !!state.hostCapabilities?.includes(GROUP_REMOTE_SPEAKERS_CAPABILITY);
  const remoteRoster = [...(groupReplyMode?.remoteMembers ?? []), ...(roomReplyMode?.remoteMembers ?? [])];
  const speakers = groupSpeakers(policy.botOrder, memberState?.members, id => labels.get(id) ?? bots.find(bot => bot.id === id)?.name, remoteRoster);
  // A Host without cross-Host speakers schedules only local Bots; say so instead of hiding them.
  const unscheduled = remoteSpeakersAvailable ? [] : unscheduledRemoteMembers(policy.botOrder, memberState?.members);
  const roomTitle = room.parentId ? t("本话题") : t("本群");
  const botSettingAllowed = (kind: "model" | "effort", bot: Bot | undefined): bot is Bot => !!bot && state.user?.role === "owner" && !connection.isReadOnly && !room.archived && !bot.deletedAt && bot.engine !== "pi"
    && !!(kind === "model" ? state.conversationModelAvailable : state.conversationEffortAvailable);
  const openBotSetting = (kind: "model" | "effort", bot: Bot, trigger: HTMLElement) => { botSettingTrigger.current = trigger; setBotSetting({ kind, bot }); };

  // One member list: the saved members. This Host's Bots are drafted (taking
  // one out or adding one is written by Save; each control stays where it is
  // until then), while members on other computers change at once through their
  // own endpoints, as before. This Host's other Bots are offered beneath.
  const localName = (id: string) => labels.get(id) ?? bots.find(bot => bot.id === id)?.name ?? id;
  const sessionMembers = (memberState?.members ?? []).filter(member => member.kind === "remote" || baseline.botIds.includes(member.botId));
  const memberRows = [
    ...sessionMembers.map(member => ({ key: member.memberKey, member, botId: member.kind === "local" ? member.botId : undefined })),
    ...baseline.botIds.filter(id => !sessionMembers.some(member => member.kind === "local" && member.botId === id)).map(id => ({ key: `local:${id}`, member: undefined, botId: id })),
  ];
  const candidates = directory.filter(bot => !baseline.botIds.includes(bot.id));
  const memberCount = chosen.length + sessionMembers.filter(member => member.kind === "remote").length;
  const setLocalMember = (id: string, inGroup: boolean) => setMemberChoices(choices => new Map(choices).set(id, inGroup));
  const questionAttention = !!memberState?.questions.some(question => question.status === "failed" || question.status === "uncertain");

  return <CreationDialog mobilePage title={t("群组设置")} closeLabel={t("关闭群组设置")} className="group-settings" movable busy={busy} close={requestClose} returnFocus={returnFocus} initialFocus={membersFirst ? members : titleInput}>
    <AvatarEditor kind="group" id={group.id} name={group.title} ownerId={group.ownerId} label={t("群头像")}/>
    <form onSubmit={event => { event.preventDefault(); void save(); }}>
      {canOpenItems && <div className="group-quick-controls"><button type="button" className="secondary" aria-haspopup="dialog"
        aria-label={t("打开全群事项")} disabled={busy || memberBusy} onClick={() => requestLeave("items")}>
        <ClipboardList size={14} aria-hidden="true"/>{t("全群事项")}
      </button></div>}
      <label className="group-name-field">{t("群组名称")}<input ref={titleInput} value={title} maxLength={256} required disabled={busy || !allowed} onChange={event => setTitleDraft(event.target.value)} onKeyDown={event => { if (event.key === "Enter" && (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229)) event.preventDefault(); }}/></label>

      {state.groupDiscussionAvailable ? <GroupDiscussionOptions value={policy} change={changePolicy} bots={bots} parallelAvailable={!!state.groupParallelAvailable} crossHostAvailable={!!state.crossHostGroupsAvailable} disabled={busy || !allowed}
        speakers={speakers} unscheduled={unscheduled}
        designated={memberState && designatedMembers.length > 0 ? { members: designatedMembers, value: designated, change: setDesignatedDraft } : undefined}>
        {policy.mode === "designated" && memberState && !designated && !fallsBackToMentions && <p className="group-mode-footnote">{needsDesignated
          ? t("请选择默认回复成员。") : t("当前仅 @ 时回复。可指定成员，或选择普通群聊。")}</p>}
        {policy.mode !== baselinePolicy.mode && <p className="group-mode-footnote" role="status">{policy.mode === "parallel" ? t("如有进行中的讨论，请先结束，再切换为并行回复。") : t("如有进行中的讨论，新方式在其结束后生效；如需立即切换，请先结束讨论。")}</p>}
        {automaticGroupDiscussion(policy.mode) && botOrder.length < 2 && <p role="status" className="group-mode-warning">{t("自动讨论至少需要两个 Bot。")}</p>}
      </GroupDiscussionOptions> : <p className="creation-help">{t("更新主机后，可设置轮流讨论和独立评议。")}</p>}
      {loadingPolicy && <p className="muted" role="status">{t("正在读取群聊方式…")}</p>}

      <section ref={members} tabIndex={-1} className="group-members" aria-labelledby="group-members-heading">
        <div className="group-section-head">
          <h3 id="group-members-heading">{t("群组成员")}</h3>
          <span>{t("{0} 位成员", memberCount)}</span>
        </div>
        <ul className="group-member-list">
          {memberRows.map(row => {
            const name = row.member?.nameSnapshot ?? localName(row.botId!);
            const inGroup = row.botId ? chosen.includes(row.botId) : true;
            return <GroupMemberRow key={row.key} connection={connection} memberKey={row.key} member={row.member} name={name}
              bot={row.botId ? bots.find(bot => bot.id === row.botId) : undefined} inGroup={inGroup}
              room={room} roomTitle={roomTitle} disabled={!allowed || memberBusy} toggleDisabled={busy || !allowed || (!inGroup && chosen.length >= 32)} navigationBlocked={dirty}
              canEdit={botSettingAllowed} openSetting={openBotSetting} close={close}
              toggle={next => row.botId && setLocalMember(row.botId, next)}
              switchSession={() => void handleSwitchNewSession(row.key)}
              remove={() => { if (!row.member) return; if (baselinePolicy.mode === "designated" && savedDesignated === row.member.memberKey) setConfirmRemove({ memberKey: row.member.memberKey, name }); else void handleRemoveSessionMember(row.member.memberKey); }}/>;
          })}
        </ul>
        {fallsBackToMentions && <p className="group-mode-footnote" role="status">{t("保存后仅 @ 时回复。也可以在保存前选择新的默认回复成员。")}</p>}
        {!chosen.length && <p role="status" className="group-mode-warning">{t("群组至少保留一个 Bot。")}</p>}
        {memberState && memberState.formerSessionIds.length > 0 && (
          <p className="group-former-note">{t("已移出/切换的旧会话：{0} 个（历史保留，访问权限已回收）", memberState.formerSessionIds.length)}</p>
        )}

        {candidates.length > 0 && <div className="group-candidates" role="group" aria-labelledby="group-candidates-heading">
          <h4 id="group-candidates-heading">{t("添加本机 Bot")}</h4>
          <div className="group-candidate-list">{candidates.map(bot => {
            const name = localName(bot.id), checked = chosen.includes(bot.id);
            return <label className={`group-candidate${checked ? " is-checked" : ""}`} key={bot.id}>
              <input type="checkbox" aria-label={name} checked={checked} disabled={busy || !allowed || (!checked && chosen.length >= 32)} onChange={event => setLocalMember(bot.id, event.target.checked)}/>
              <GroupMemberFace memberKey={`local:${bot.id}`} name={name} size={22}/>
              <span className="group-candidate-name"><BotName id={bot.id} name={name} bot={bots.find(value => value.id === bot.id)}/></span>
              {checked ? <><span className="group-candidate-pending">{t("保存后加入")}</span><Check size={14} className="group-candidate-mark" aria-hidden="true"/></> : <Plus size={14} className="group-candidate-mark" aria-hidden="true"/>}
            </label>;
          })}</div>
        </div>}

        {memberState && hostsInDirectory.length > 0 && (
          <div className="group-add-member-box">
            <h4>{t("添加成员（按会话，支持其他电脑）")}</h4>
            <div className="group-add-member-grid">
              <label>{t("电脑")}
                <select value={addHostId} disabled={!allowed || memberBusy} onChange={(e) => {
                  const nextHost = e.target.value;
                  setAddHostId(nextHost);
                  const firstBot = (memberState.directory ?? []).find((b) => b.hostId === nextHost);
                  setAddBotId(firstBot?.botId ?? "");
                  setAddSessionId(firstBot?.sessions[0]?.sessionId ?? "");
                }}>
                  {hostsInDirectory.map((h) => <option key={h.hostId} value={h.hostId}>{h.hostName}</option>)}
                </select>
              </label>
              <label>Bot
                <select value={selectedCandidateBot?.botId ?? ""} disabled={!allowed || memberBusy} onChange={(e) => {
                  const nextBotId = e.target.value;
                  setAddBotId(nextBotId);
                  const bot = botsForSelectedHost.find((b) => b.botId === nextBotId);
                  setAddSessionId(bot?.sessions[0]?.sessionId ?? "");
                }}>
                  {botsForSelectedHost.map((b) => <option key={b.botId} value={b.botId}>{b.name} ({b.engine})</option>)}
                </select>
              </label>
              <label>{t("带入会话")}
                <select value={addSessionId} disabled={!allowed || memberBusy} onChange={(e) => setAddSessionId(e.target.value)}>
                  <option value="">{t("自动选择最近会话（无则新建）")}</option>
                  {(selectedCandidateBot?.sessions ?? []).map((s) => (
                    <option key={s.sessionId} value={s.sessionId}>{s.title}</option>
                  ))}
                </select>
              </label>
              <label>{t("入群可见历史")}
                <select value={addHistory} disabled={!allowed || memberBusy} onChange={(e) => setAddHistory(e.target.value as "none" | "recent:20" | "all")}>
                  <option value="none">{t("不看入群前消息")}</option>
                  <option value="recent:20">{t("最近 20 条消息")}</option>
                  <option value="all">{t("可看全部历史")}</option>
                </select>
              </label>
            </div>
            <button type="button" className="secondary group-add-member-submit" disabled={!allowed || memberBusy || !selectedCandidateBot} onClick={() => void handleAddSessionMember()}>
              <Plus size={14}/>{t("加入群组")}
            </button>
          </div>
        )}
        {memberFeedback && <p className="group-member-feedback" role="status">{memberFeedback}</p>}
      </section>

      {memberState && (
        <details className="group-advanced" open={questionAttention || undefined}>
          <summary><span>{t("房间与运行")}</span><ChevronDown size={15} aria-hidden="true"/></summary>
          <section className="group-room-controls" aria-label={t("房间与运行")}>
            <div className="group-quick-controls">
              <button type="button" className="secondary" disabled={!allowed || memberBusy} onClick={() => void handleNewRoom()}><Plus size={14}/>{t("新建房间")}</button>
              <button type="button" className="text-danger" disabled={!allowed || memberBusy} onClick={() => void handleStopGroup()}><CircleStop size={14}/>{t("停止整群")}</button>
            </div>
            <p className="muted">{t("新建房间：全员换到新会话开始，旧会话历史保留。停止整群：停止群内所有进行中的任务，其他电脑上未回复的提问会标为已停止。")}</p>
            {memberState.questions.length > 0 && (
              <div className="group-remote-questions">
                <h5>{t("跨主机提问状态")}</h5>
                <ul>
                  {memberState.questions.slice(0, 6).map((q) => (
                    <li key={q.id} className="group-question-row" data-status={q.status}>
                      <span><strong>{q.botNameSnapshot}</strong> · {q.hostName}</span>
                      <span className="group-question-status">{questionStatusLabel(q.status)}{q.stoppedUnanswered ? ` · ${t("停止时尚未回复")}` : ""}</span>
                      {(q.status === "failed" || q.status === "uncertain") && (
                        <button type="button" className="secondary" disabled={!allowed || memberBusy} onClick={() => void handleRetryQuestion(q.id)}>{t("核对 / 重试")}</button>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </section>
        </details>
      )}
      {!allowed && <p className="muted" role="status">{state.status !== "online" ? t("连接恢复后即可操作") : t("仅群组创建者可修改名称和 Bot。")}</p>}
      {error && <div role="alert" className="error-text"><p>{error}</p><button type="button" disabled={busy || state.status !== "online"} onClick={() => void reload()}>{t("重新读取群组设置")}</button></div>}
      <div className="rename-conversation-actions"><button type="button" disabled={busy} onClick={requestClose}>{t("取消")}</button><button type="submit" className="primary" disabled={busy || loadingPolicy || !validPolicy || !allowed || !dirty || !title.trim() || !validMembers}>{busy ? t("正在保存…") : t("保存")}</button></div>
    </form>
    {botSetting?.kind === "model" && <ConversationModelDialog connection={connection} conversation={room} bot={botSetting.bot} online={state.status === "online" && !!botSetting.bot.online && !connection.isReadOnly} returnFocus={botSettingTrigger} close={() => setBotSetting(undefined)}/>}
    {botSetting?.kind === "effort" && <ConversationEffortDialog connection={connection} conversation={room} bot={botSetting.bot} online={state.status === "online" && !!botSetting.bot.online && !connection.isReadOnly} returnFocus={botSettingTrigger} close={() => setBotSetting(undefined)}/>}
    {confirmRemove && <CreationDialog title={t("移出默认回复成员？")} closeLabel={t("关闭")} close={() => setConfirmRemove(undefined)}>
      <p>{t("{0} 是默认回复成员。移出后，群聊将切换为仅 @ 时回复。", confirmRemove.name)}</p>
      <div className="rename-conversation-actions"><button onClick={() => setConfirmRemove(undefined)}>{t("取消")}</button><button className="text-danger" onClick={() => {
        const { memberKey } = confirmRemove;
        setConfirmRemove(undefined);
        void handleRemoveSessionMember(memberKey);
      }}>{t("移出并改为普通群聊")}</button></div>
    </CreationDialog>}
    {confirmClose && <CreationDialog title={t("放弃尚未保存的群组设置？")} closeLabel={t("继续编辑")} close={() => setConfirmClose(undefined)}>
      <p>{t("放弃尚未保存的群组设置？")}</p><div className="rename-conversation-actions"><button onClick={() => setConfirmClose(undefined)}>{t("继续编辑")}</button><button onClick={() => leave(confirmClose)}>{t("放弃更改")}</button></div>
    </CreationDialog>}
  </CreationDialog>;
}

/** One group member: who (picture, where it runs, engine), its session here,
 * and the per-room model settings that apply. A local Bot's settings for this
 * room are edited in place, and its membership is part of the draft; a
 * cross-Host member's settings stay with its own Host, reachable through this
 * device's pairing there when it has one. */
function GroupMemberRow({ connection, memberKey, member, name, bot, inGroup, room, roomTitle, disabled, toggleDisabled, navigationBlocked, canEdit, openSetting, toggle, switchSession, remove, close }: {
  connection: HubConnection; memberKey: string; member: GroupMemberSession | undefined; name: string; bot: Bot | undefined;
  /** Local Bots: still in the drafted member set. Members on other computers are always in. */
  inGroup: boolean;
  room: Conversation; roomTitle: string;
  disabled: boolean; toggleDisabled: boolean; navigationBlocked: boolean;
  canEdit: (kind: "model" | "effort", bot: Bot | undefined) => bot is Bot;
  openSetting: (kind: "model" | "effort", bot: Bot, trigger: HTMLElement) => void;
  toggle: (inGroup: boolean) => void; switchSession: () => void; remove: () => void; close: () => void;
}) {
  const remote = member?.kind === "remote";
  const model = bot ? effectiveConversationModel(room, bot) : undefined;
  const effort = bot ? effectiveConversationEffort(room, bot) : undefined;
  const scope = t("只影响{0}中这个 Bot 的回复，不改 Bot 默认和其他对话。", roomTitle);
  const engine = member?.engineSnapshot ?? bot?.engine;
  const active = inGroup;
  return <li className={`group-member-row${member ? " group-session-row" : ""}${active ? "" : " is-leaving"}`} data-kind={remote ? "remote" : "local"} data-member={memberKey}>
    <GroupMemberFace memberKey={memberKey} name={name} member={member} size={36}/>
    <div className="group-member-main">
      <div className="group-member-line">
        <strong className="group-member-name">{remote || !bot ? name : <BotName id={bot.id} name={name} bot={bot}/>}</strong>
        <GroupHostTag remote={remote} hostName={member?.hostName}/>
        {engine && <span className="group-engine-tag">{engine}</span>}
        {!active && <span className="group-member-pending">{t("保存后移出")}</span>}
      </div>
      {member && <small className="group-member-meta">{t("会话：{0}", member.sessionTitle)} · {historyVisibilityLabel(member.historyVisibility)}</small>}
      {active && (remote
        ? <RemoteMemberSettings connection={connection} member={member!} navigationBlocked={navigationBlocked} close={close}/>
        : (canEdit("model", bot) || canEdit("effort", bot)) && <div className="group-member-settings" role="group" aria-label={t("{0}在{1}的模型设置", name, roomTitle)}>
          {canEdit("model", bot) && model && <button type="button" className="group-member-setting" title={scope} aria-label={t("{0}在{1}的模型：{2}", name, roomTitle, model.effective || t("跟随默认"))} onClick={event => openSetting("model", bot, event.currentTarget)}>
            <Cpu size={12} aria-hidden="true"/>{model.effective || t("跟随默认")}{model.override ? <em>{t("已覆盖")}</em> : null}</button>}
          {canEdit("effort", bot) && effort && <button type="button" className="group-member-setting" title={scope} aria-label={t("{0}在{1}的思考强度：{2}", name, roomTitle, effort.effective)} onClick={event => openSetting("effort", bot, event.currentTarget)}>
            <Zap size={12} aria-hidden="true"/>{effort.effective}{effort.override ? <em>{t("已覆盖")}</em> : null}</button>}
        </div>)}
    </div>
    <div className="group-member-actions">
      {member && active && <button type="button" className="group-member-action" disabled={disabled} onClick={switchSession}><RefreshCw size={13} aria-hidden="true"/>{t("换新会话")}</button>}
      {remote
        ? <button type="button" className="group-member-action is-danger" disabled={disabled} onClick={remove}><Trash2 size={13} aria-hidden="true"/>{t("移出")}</button>
        : <label className={`group-member-action group-member-toggle${active ? " is-danger" : ""}`}>
          <input type="checkbox" aria-label={name} checked={inGroup} disabled={toggleDisabled} onChange={event => toggle(event.target.checked)}/>
          {active ? <><Trash2 size={13} aria-hidden="true"/>{t("移出")}</> : <><Undo2 size={13} aria-hidden="true"/>{t("撤销")}</>}
        </label>}
    </div>
  </li>;
}

/** A member on another computer keeps its model settings there. Offer the way
 * to its own session when this device can reach that Host; otherwise say who manages it. */
function RemoteMemberSettings({ connection, member, navigationBlocked, close }: {
  connection: HubConnection; member: GroupMemberSession; navigationBlocked: boolean; close: () => void;
}) {
  const openRemote = useRemoteMemberSession(connection, member);
  return <div className="group-member-settings">
    {openRemote
      ? <button type="button" className="group-member-setting" disabled={navigationBlocked} title={navigationBlocked ? t("请先保存或取消当前修改") : undefined} onClick={() => { close(); openRemote(); }}>
        <MessagesSquare size={12} aria-hidden="true"/>{t("到 {0} 调整模型和思考强度", member.hostName)}</button>
      : <small className="group-member-managed">{t("模型和思考强度由 {0} 管理", member.hostName)}</small>}
  </div>;
}
