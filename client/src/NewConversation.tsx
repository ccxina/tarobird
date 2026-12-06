import { Avatar } from "./Avatar.js";
import { useBotLabels } from "./BotReferences.js";
import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { Bot as BotIcon, Folder, FolderPlus, LoaderCircle, Plus } from "lucide-react";
import type { ClientFrame, Conversation } from "../../src/client-protocol/index.js";
import { groupMembersStateSchema, type GroupMemberSession } from "../../src/client-protocol/group-members.js";
import { workspaceDisplayName } from "../../src/client-protocol/saved-workspaces.js";
import { anySignal, timeoutSignal } from "./abort-signals.js";
import type { Bot, HubConnection } from "./connection.js";
import { groupRecipientOptions } from "./group-recipient-options.js";
import { HubHttpError } from "./http-error.js";
import { abandonPendingGroupRoom, createGroupRoom, pendingGroupRoom, roomRetryAvailable, type GroupRoomAttempt } from "./group-room-creation.js";
import { CreationDialog } from "./CreationDialog.js";
import { t, useLocale } from "./i18n.js";
import { useSavedWorkspaces, WorkspaceAddForm } from "./WorkspacePicker.js";
import "./conversation-creation.css";
import "./workspace-picker.css";

export type ConversationCreation = { kind: "direct" | "group"; botId?: string } | { kind: "topic"; group: Conversation };
type TopicMember = Pick<GroupMemberSession, "kind" | "memberKey" | "botId" | "hostName" | "nameSnapshot">;
export function NewConversation({ hostName, connection, bots, request, created, close, newBot }: { hostName?: string; connection: HubConnection; bots: Bot[]; request: ConversationCreation; created: (conversation: Conversation) => void; close: () => void; newBot: () => void }) {
  useLocale(); const labels = useBotLabels();
  const state = useSyncExternalStore(notify => connection.subscribe(notify), () => connection.state);
  const [title, setTitle] = useState("");
  const [isolated, setIsolated] = useState(false);
  const [roomReceipt, setRoomReceipt] = useState<"checking" | "unreadable" | GroupRoomAttempt | undefined>("checking");
  const abandonHintId = useId();
  const showRoomAttempt = useCallback((pending: GroupRoomAttempt | undefined) => {
    setRoomReceipt(pending);
    if (pending) { setIsolated(true); setTitle(pending.input.title ?? ""); }
  }, []);
  const topicGroup = request.kind === "topic" ? request.group : undefined;
  const topicGroupId = topicGroup?.id;
  const readerId = state.user?.id;
  const supportsTopicRoster = !!state.crossHostGroupsAvailable;
  const readTopicRoster = !!topicGroupId && supportsTopicRoster && state.status === "online" && !!readerId;
  const [topicRoster, setTopicRoster] = useState<{
    connection: HubConnection; groupId: string; readerId: string; members: TopicMember[] | null;
  }>();
  useEffect(() => {
    if (!readTopicRoster || !topicGroupId || !readerId) return;
    const controller = new AbortController();
    const scope = { connection, groupId: topicGroupId, readerId };
    setTopicRoster(undefined);
    // Both creation modes take their participants from the root group. The
    // current topic can have its own roster, and the avatar collage is capped.
    void connection.http(`/api/groups/${topicGroupId}/members?directory=0`, {
      signal: anySignal([controller.signal, timeoutSignal(8_000)]),
    }).then(raw => {
      const roster = groupMembersStateSchema.parse(raw);
      if (roster.groupId !== topicGroupId) throw new Error("group_roster_scope_mismatch");
      const members = roster.members.filter(member => member.active).map(({ kind, memberKey, botId, hostName, nameSnapshot }) =>
        ({ kind, memberKey, botId, hostName, nameSnapshot }));
      if (!controller.signal.aborted) setTopicRoster({ ...scope, members });
    }).catch(() => {
      if (!controller.signal.aborted) setTopicRoster({ ...scope, members: null });
    });
    return () => controller.abort();
  }, [connection, topicGroupId, readerId, readTopicRoster]);
  const currentRoster = readTopicRoster && topicRoster?.connection === connection
    && topicRoster.groupId === topicGroupId && topicRoster.readerId === readerId ? topicRoster.members : undefined;
  const localTopicMembers = currentRoster?.filter(member => member.kind === "local");
  const topicMembers = topicGroup && groupRecipientOptions(
    localTopicMembers?.map(member => member.botId) ?? bots.filter(bot => topicGroup.botIds.includes(bot.id)).map(bot => bot.id),
    bots, new Map([...(localTopicMembers?.map(member => [member.botId, member.nameSnapshot] as const) ?? []), ...labels]),
    localTopicMembers?.[0]?.hostName ?? hostName ?? t("我的主机"),
    currentRoster?.filter(member => member.kind === "remote").map(member => ({
      memberKey: member.memberKey, name: member.nameSnapshot, hostName: member.hostName,
    })),
  );
  const mayCreateIsolated = !!topicGroup && !topicGroup.archived && !!state.user
    && state.user.id === topicGroup.ownerId && !connection.isReadOnly;
  const offerIsolated = mayCreateIsolated && roomRetryAvailable(connection);
  useEffect(() => {
    if (!mayCreateIsolated || !topicGroup) return;
    let cancelled = false;
    void pendingGroupRoom(connection, topicGroup.id).then(pending => {
      if (!cancelled) showRoomAttempt(pending);
    }, () => { if (!cancelled) setRoomReceipt("unreadable"); });
    return () => { cancelled = true; };
  }, [connection, topicGroup?.id, mayCreateIsolated, showRoomAttempt]);
  const [chosen, setChosen] = useState(request.kind === "topic" ? request.group.botIds : request.botId ? [request.botId] : []);
  const [workspaceOverride, setWorkspaceOverride] = useState<string>("");
  const [addingWorkspace, setAddingWorkspace] = useState(false);
  const [operation, setOperation] = useState<"creating" | "abandoning">(), [error, setError] = useState("");
  const busy = operation !== undefined;
  const submitted = useRef<Extract<ClientFrame, { type: "conversation.create" | "topic.create" }>>(undefined);
  const showWorkspacePicker = request.kind !== "topic" && state.user?.role === "owner" && !!state.savedWorkspacesAvailable;
  const savedWorkspaces = useSavedWorkspaces(connection, showWorkspacePicker && state.status === "online");
  const primaryBot = chosen.length === 1 ? bots.find(b => b.id === chosen[0]) : undefined;
  const defaultWorkspacePath = primaryBot?.workspacePath;
  const defaultWorkspaceLabel = defaultWorkspacePath ? workspaceDisplayName(defaultWorkspacePath) : t("Bot 默认目录");
  const heading = request.kind === "topic" ? t("新建话题") : request.kind === "group" ? t("新建群组") : t("新建对话");
  const pendingRoom = typeof roomReceipt === "object" ? roomReceipt : undefined;
  const checkingRoom = mayCreateIsolated && roomReceipt === "checking";
  const canSubmit = !busy && !!chosen.length && state.status === "online" && !checkingRoom && (!isolated || (offerIsolated && roomReceipt !== "unreadable"));
  const submit = async () => {
    if (!canSubmit) return;
    setOperation("creating"); setError("");
    const name = title.trim();
    if (isolated && topicGroup) {
      const roomTitle = name || t("新话题");
      if (!pendingRoom) setTitle(roomTitle);
      try {
        created(await createGroupRoom(connection, topicGroup.id, { title: roomTitle }, pendingRoom?.requestId));
      } catch (failure) {
        try {
          const pending = await pendingGroupRoom(connection, topicGroup.id);
          showRoomAttempt(pending);
          if (failure instanceof HubHttpError && ["group_member_changed", "idempotency_conflict"].includes(failure.code)) {
            setError(t("群组成员或创建记录已经变化，请核对后重新创建。"));
          } else if ((failure instanceof Error && failure.message === "group_room_attempt_changed")
            || (pendingRoom && pendingRoom.requestId !== pending?.requestId)) {
            setError(t("本地话题创建记录已变化，请核对后继续。"));
          } else if (roomRetryAvailable(connection)) {
            setError(pending ? t("暂未收到创建结果，请重试。重试会继续同一次创建。")
              : t("无法保存独立话题的本地创建记录。"));
          }
        } catch {
          setRoomReceipt("unreadable");
          setIsolated(false);
        }
      } finally { setOperation(undefined); }
      return;
    }
    submitted.current ??= request.kind === "topic" ? { v: 1, type: "topic.create", groupId: request.group.id, title: name || t("新话题"), clientActionId: `create_${crypto.randomUUID()}` }
      : {
        v: 1, type: "conversation.create", conversationType: request.kind, botIds: chosen,
        title: name || (request.kind === "group" ? t("新群组") : t("与 {0} 的新对话", labels.get(chosen[0] ?? "") ?? primaryBot?.name ?? "Bot").slice(0, 256)),
        ...(!name && request.kind === "direct" ? { titleFromFirstPrompt: true } : {}),
        ...(workspaceOverride ? { workspacePath: workspaceOverride } : {}), clientActionId: `create_${crypto.randomUUID()}`,
      };
    try { created(await connection.createConversation(submitted.current)); }
    catch (error) {
      if (error instanceof HubHttpError && error.status >= 400 && error.status < 500) {
        submitted.current = undefined; setError(error.status === 403 ? t("当前账号没有创建此对话的权限。") : error.message === "conversation_archived" ? t("这个群组已归档，请先恢复群组。") : error.message === "dispatcher_single_conversation" ? t("此主机版本尚不支持为幕僚长新建对话，请更新主机后重试。") : error.message === "dispatcher_group_forbidden" ? t("此主机版本尚不支持将幕僚长加入群组，请更新主机后重试。") : error.message === "workspace_unavailable" ? t("所选工作区在主机上不存在，请选择其他目录。") : t("无法创建，请检查选择的 Bot 和名称。"));
      } else setError(t("暂未收到创建结果，请重试。重试会继续同一次创建。"));
    }
    finally { setOperation(undefined); }
  };
  const abandonRoom = async () => {
    if (busy || !topicGroup || !pendingRoom) return;
    setOperation("abandoning"); setError("");
    try {
      if (await abandonPendingGroupRoom(connection, topicGroup.id, pendingRoom.requestId)) {
        setRoomReceipt(undefined);
        setIsolated(false);
        setTitle("");
      } else {
        showRoomAttempt(await pendingGroupRoom(connection, topicGroup.id));
        setError(t("本地话题创建记录已变化，请核对后继续。"));
      }
    } catch {
      setError(t("无法清除本地重试记录，请重试。"));
    } finally { setOperation(undefined); }
  };
  return <CreationDialog className="conversation-creation" title={heading} close={close} busy={busy} movable><form onSubmit={(e) => { e.preventDefault(); void submit(); }}>
    <p className="creation-help">{request.kind === "topic" ? t("在「{0}」里开始独立话题，沿用群组的 Bot。", request.group.title) : request.kind === "group" ? t("选择已有 Bot 即可开群，一个 Bot 也可以。模型和 effort 沿用 Bot 设置。") : t("为已有 Bot 开一个新的独立对话。旧对话和记录仍然保留。")}</p>
    <label>{request.kind === "topic" ? t("话题名称（可选）") : request.kind === "group" ? t("群组名称（可选）") : t("对话名称（可选）")}<input autoFocus maxLength={256} placeholder={t("为这段对话起个名字")} disabled={busy || !!submitted.current || !!pendingRoom || checkingRoom} value={title} onChange={(e) => setTitle(e.target.value)}/></label>
    {(offerIsolated || !!pendingRoom) && <fieldset className="topic-session-options" disabled={busy || !!submitted.current || !!pendingRoom || checkingRoom || roomReceipt === "unreadable"}>
      <legend>{t("Bot 会话")}</legend>
      <label><input type="radio" name="topic-session" checked={!isolated} onChange={() => setIsolated(false)}/><span>{t("沿用群组会话")}</span></label>
      <label><input type="radio" name="topic-session" checked={isolated} onChange={() => setIsolated(true)}/><span>{t("为每位 Bot 新建会话")}</span></label>
    </fieldset>}
    {mayCreateIsolated && roomReceipt === "unreadable" && <p className="error-text" role="alert">{t("上次独立话题的创建记录无法读取。")}</p>}
    {isolated && !offerIsolated && <p className="error-text" role="alert">{t("此主机暂时无法确认独立话题的创建结果。")}</p>}
    {request.kind !== "topic" && <fieldset disabled={busy || !!submitted.current}><legend>{request.kind === "group" ? t("选择群组 Bot") : t("选择 Bot")}</legend>{bots.map((bot) => <label className="bot-option" key={bot.id}><input type="checkbox" checked={chosen.includes(bot.id)} onChange={(e) => setChosen((old) => e.target.checked ? request.kind === "direct" ? [bot.id] : [...old, bot.id] : old.filter((id) => id !== bot.id))}/><Avatar kind="bot" id={bot.id} name={labels.get(bot.id) ?? bot.name} size={32}/><span className="bot-option-copy"><strong>{labels.get(bot.id) ?? bot.name}</strong><small>{[bot.engine, bot.model, bot.effort].filter(Boolean).join(" · ")}</small></span><span className={`bot-option-status ${bot.online ? "online-label" : "muted"}`}>{bot.online ? t("在线") : t("离线")}</span></label>)}</fieldset>}
    {showWorkspacePicker && <div className="new-chat-workspace" role="group" aria-label={t("对话工作区")}>
      <div className="new-chat-workspace-head">
        <span>{t("本次对话工作区")}</span>
        <button type="button" className="workspace-add-trigger" disabled={busy || !!submitted.current || state.status !== "online"} onClick={() => setAddingWorkspace(value => !value)}>
          <FolderPlus size={14} aria-hidden="true"/>
          <span>{addingWorkspace ? t("收起") : t("添加文件夹")}</span>
        </button>
      </div>
      <div className="workspace-quick-chips">
        <button type="button" className={`workspace-chip${!workspaceOverride ? " is-selected" : ""}`} aria-pressed={!workspaceOverride} disabled={busy || !!submitted.current} title={defaultWorkspacePath || t("跟随 Bot 默认工作区")} onClick={() => setWorkspaceOverride("")}>
          <Folder size={13} aria-hidden="true"/>
          <span>{primaryBot ? t("跟随 Bot 默认（{0}）", defaultWorkspaceLabel) : t("跟随 Bot 默认")}</span>
        </button>
        {savedWorkspaces.items.filter(item => item.exists !== false).map(item => (
          <button key={item.id} type="button" className={`workspace-chip${workspaceOverride === item.path ? " is-selected" : ""}`} aria-pressed={workspaceOverride === item.path} disabled={busy || !!submitted.current} title={item.path} onClick={() => setWorkspaceOverride(item.path)}>
            <Folder size={13} aria-hidden="true"/>
            <span>{item.name || workspaceDisplayName(item.path)}</span>
          </button>
        ))}
      </div>
      {(workspaceOverride || defaultWorkspacePath) && <p className="workspace-chip-hint" title={workspaceOverride || defaultWorkspacePath}>{workspaceOverride || defaultWorkspacePath}</p>}
      {savedWorkspaces.error && <p role="alert" className="error-text">{savedWorkspaces.error}</p>}
      {addingWorkspace && <WorkspaceAddForm connection={connection} disabled={busy || !!submitted.current || state.status !== "online"} onAdded={async workspace => { setAddingWorkspace(false); await savedWorkspaces.reload(); setWorkspaceOverride(workspace.path); }} onCancel={() => setAddingWorkspace(false)}/>}
    </div>}
    {topicMembers && (supportsTopicRoster && !currentRoster
      ? <p className="muted" role="status">{readTopicRoster && currentRoster === undefined ? t("正在加载…") : t("暂时无法读取群组成员。")}</p>
      : <div className="inherited-bots" role="group" aria-label={t("群组成员")}>{topicMembers.map(member =>
        <span key={member.id}><BotIcon size={15} aria-hidden="true"/>{member.label}</span>)}</div>)}
    {!bots.length && <div className="creation-empty"><p>{t("先创建一个 Bot，之后就能快速开对话和群组。")}</p><button type="button" onClick={newBot}>{t("新建 Bot")}</button></div>}
    {chosen.some((id) => !bots.find((b) => b.id === id)?.online) && <p className="muted">{t("离线 Bot 会在上线后处理消息。")}</p>}
    {error && <p role="alert" className="error-text">{error}</p>}
    <button className="primary full" disabled={!canSubmit}>{operation === "creating" ? <LoaderCircle className="spin" size={17}/> : <Plus size={17}/>} {operation === "creating" ? t("正在创建…") : pendingRoom || (!isolated && error) ? t("重试创建") : request.kind === "group" ? t("创建群组") : request.kind === "topic" ? t("创建话题") : t("创建对话")}</button>
    {pendingRoom && <div className="quick-actions topic-retry-abandon">
      <p className="creation-help" id={abandonHintId}>{t("主机可能已创建此话题。放弃仅清除本设备的重试记录。")}</p>
      <button type="button" disabled={busy} aria-describedby={abandonHintId} onClick={() => void abandonRoom()}>{t("放弃本地重试")}</button>
    </div>}
  </form></CreationDialog>;
}
