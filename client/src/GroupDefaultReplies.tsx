import { AtSign, Check, MessagesSquare, Users } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { groupSettingsSnapshotSchema, type GroupSettingsSnapshot } from "../../src/client-protocol/group-discussion.js";
import { groupMembersStateSchema, type GroupMemberSession } from "../../src/client-protocol/group-members.js";
import type { HubConnection } from "./connection.js";
import { timeoutSignal } from "./abort-signals.js";
import { readAfterLocalGroupEdit } from "./group-reply-mode-cache.js";
import { GroupHostTag, GroupMemberFace } from "./GroupMemberAvatar.js";
import { CreationDialog } from "./CreationDialog.js";
import { t } from "./i18n.js";

type Choices = { settings: GroupSettingsSnapshot; members: GroupMemberSession[] };
type Audience = { mode: "parallel" | "mentions" } | { mode: "designated"; key: string };

/** A room-wide default. The composer's recipient picker still addresses only the next message. */
export function GroupDefaultReplies({ groupId, connection, refresh }: {
  groupId: string; connection: HubConnection; refresh: () => Promise<unknown>;
}) {
  const [open, setOpen] = useState(false);
  const [choices, setChoices] = useState<Choices>();
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const trigger = useRef<HTMLButtonElement>(null);
  const inFlight = useRef(false);
  const route = `/api/groups/${groupId}`;
  useEffect(() => {
    if (!open) return;
    let live = true;
    setChoices(undefined);
    setError("");
    const options = { signal: timeoutSignal(10_000) };
    void Promise.all([connection.http(route + "/settings", options), connection.http(route + "/members?directory=0", options)])
      .then(([a, b]) => {
        const settings = groupSettingsSnapshotSchema.parse(a);
        const { members } = groupMembersStateSchema.parse(b);
        if (live) setChoices({ settings, members: members.filter(member => member.active) });
      }).catch(() => { if (live) setError(t("无法读取群组设置，请重试。")); });
    return () => { live = false; };
  }, [open, route, connection, attempt]);

  async function choose(audience: Audience) {
    if (!choices || inFlight.current) return;
    const { settings } = choices;
    inFlight.current = true;
    setSaving(true);
    setError("");
    try {
      await connection.http(route + "/settings", { method: "PUT", signal: timeoutSignal(15_000), body: JSON.stringify({
        title: settings.group.title, expectedTitle: settings.group.title, botIds: settings.group.botIds, expectedBotIds: settings.group.botIds,
        policy: { ...settings.policy, mode: audience.mode }, expectedRevision: settings.revision,
        designatedMemberKey: audience.mode === "designated" ? audience.key : settings.designatedMemberKey ?? null,
        expectedDesignatedMemberKey: settings.designatedMemberKey ?? null,
      }) });
      await readAfterLocalGroupEdit(connection, groupId);
      setOpen(false);
      await refresh().catch(() => undefined);
    } catch {
      setChoices(undefined);
      setError(t("未确认默认回复设置，请重新读取后再选择。"));
    } finally { inFlight.current = false; setSaving(false); }
  }
  return <>
    <button type="button" ref={trigger} className="group-discussion-action" aria-label={t("设置全群默认回复")} title={t("设置全群默认回复")} onClick={() => setOpen(true)}>
      <Users size={15} aria-hidden="true"/><span>{t("默认回复")}</span>
    </button>
    {open && <CreationDialog title={t("全群默认回复")} showHost={false} busy={saving} returnFocus={trigger} close={() => { if (!inFlight.current) setOpen(false); }}>
      <p className="creation-help">{t("决定群里没有 @ 成员时谁来回复。点名的消息仍发给你选的成员。")}</p>
      {error && <p role="alert">{error} <button type="button" onClick={() => setAttempt(value => value + 1)}>{t("重新读取")}</button></p>}
      {!choices && !error && <p role="status">{t("正在读取…")}</p>}
      {choices && <div className="group-default-choices">
        <div className="group-pick-list">
          {(["mentions", "parallel"] as const).map(mode => <button type="button" key={mode} className="group-pick-row" disabled={saving} aria-pressed={choices.settings.policy.mode === mode} onClick={() => void choose({ mode })}>
            <span className="group-pick-none" aria-hidden="true">{mode === "mentions" ? <AtSign size={15}/> : <MessagesSquare size={15}/>}</span>
            <span className="group-pick-copy"><strong>{mode === "mentions" ? t("仅在被 @ 时回复") : t("全员回复")}</strong></span>
            <Check size={15} className="group-pick-check" aria-hidden="true"/>
          </button>)}
        </div>
        {choices.members.length > 0 && <>
          <h3 className="group-default-heading">{t("指定默认回复成员")}</h3>
          <div className="group-pick-list">
            {choices.members.map(member => {
              const selected = choices.settings.policy.mode === "designated" && choices.settings.designatedMemberKey === member.memberKey;
              return <button key={member.memberKey} type="button" className="group-pick-row" disabled={saving} aria-pressed={selected} data-member={member.memberKey} onClick={() => void choose({ mode: "designated", key: member.memberKey })}>
                <GroupMemberFace memberKey={member.memberKey} member={member} name={member.nameSnapshot} size={28}/>
                <span className="group-pick-copy"><strong>{member.nameSnapshot}</strong><GroupHostTag remote={member.kind === "remote"} hostName={member.hostName}/></span>
                <Check size={15} className="group-pick-check" aria-hidden="true"/>
              </button>;
            })}
          </div>
        </>}
      </div>}
    </CreationDialog>}
  </>;
}
