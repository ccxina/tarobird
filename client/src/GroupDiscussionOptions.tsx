import { ArrowDown, ArrowUp, AtSign, Check, ListOrdered, MessageSquare, MessagesSquare, PanelsTopLeft, UserCheck } from "lucide-react";
import { useRef, type ReactNode } from "react";
import type { GroupDiscussionPolicy } from "../../src/client-protocol/group-discussion.js";
import { GROUP_DISCUSSION_MAX_MEMBERS, automaticGroupDiscussion } from "../../src/client-protocol/group-discussion.js";
import type { GroupMemberSession } from "../../src/client-protocol/group-members.js";
import { BotName } from "./BotName.js";
import { GroupHostTag, GroupMemberFace } from "./GroupMemberAvatar.js";
import { groupSpeakers, type GroupSpeaker } from "./group-member-portrait.js";
import { t } from "./i18n.js";
import type { Bot } from "./connection.js";
import "./group-discussion.css";

/** Only edits a draft. Saving or selecting a mode never starts a discussion.
 * The five modes are one compact choice; whatever the chosen mode needs (its
 * default responder, or its speaking order and rounds) sits directly beneath. */
export function GroupDiscussionOptions({ value, change, bots, disabled, parallelAvailable, crossHostAvailable = false, speakers, unscheduled = [], designated, children }: {
  value: GroupDiscussionPolicy; change: (value: GroupDiscussionPolicy) => void;
  bots: Bot[]; disabled: boolean; parallelAvailable: boolean; crossHostAvailable?: boolean;
  /** Display data for `value.botOrder` (local Bot IDs and `remote:` member keys). */
  speakers?: GroupSpeaker[];
  /** Cross-Host members this Host does not schedule in automatic discussions. */
  unscheduled?: GroupMemberSession[];
  /** The member that answers un-@ messages in designated mode (draft). */
  designated?: { members: GroupMemberSession[]; value: string; change: (memberKey: string) => void };
  /** Notes about the chosen mode from the dialog (pending switch, too few speakers). */
  children?: ReactNode;
}) {
  const orderList = useRef<HTMLOListElement>(null);
  const modes = [
    { id: "mentions" as const, title: t("普通群聊"), description: t("@ 谁，谁回应；不 @ 时只记录发言。"), icon: MessageSquare },
    { id: "designated" as const, title: t("指定 Bot 回复"), short: t("指定回复"), description: t("不 @ 时由指定成员回复，可以是其他电脑上的 Bot；@ 其他成员时由对方回应。"), icon: UserCheck },
    { id: "parallel" as const, title: t("并行回复"), description: t("不 @ 时全员各自回复你，包括其他电脑上的成员；@ 谁就只让谁回复，不互相讨论。"), icon: MessagesSquare },
    { id: "sequential" as const, title: t("轮流讨论"), description: t("按发言顺序逐个回应，后发言的能看到前面的观点，到轮数上限停止。"), icon: ListOrdered },
    { id: "independent" as const, title: t("独立评议"), description: t("第一轮各自独立作答、互相看不到，收齐后再按顺序讨论。"), icon: PanelsTopLeft },
  ] as { id: GroupDiscussionPolicy["mode"]; title: string; short?: string; description: string; icon: typeof MessageSquare }[];
  const current = modes.find(mode => mode.id === value.mode) ?? modes[0]!;
  const order = speakers ?? groupSpeakers(value.botOrder, undefined, id => bots.find(bot => bot.id === id)?.name);
  const move = (index: number, delta: number) => {
    const next = index + delta, botOrder = [...value.botOrder];
    if (next < 0 || next >= botOrder.length) return;
    [botOrder[index], botOrder[next]] = [botOrder[next]!, botOrder[index]!];
    change({ ...value, botOrder });
    // The clicked control may become disabled after moving to an edge.
    requestAnimationFrame(() => {
      orderList.current?.children[next]?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();
    });
  };
  return <section className="group-discussion-options">
    <fieldset className="group-mode-fieldset" disabled={disabled}>
      <legend>{t("群聊方式")}</legend>
      <div className="group-mode-choices">{modes.map(({ id, title, short, description, icon: Icon }) =>
        <label key={id} className={`group-mode-choice${value.mode === id ? " is-selected" : ""}`} title={description}>
          <input type="radio" name="group-discussion-mode" value={id} disabled={(id === "parallel" && !parallelAvailable) || (id === "designated" && !crossHostAvailable)} checked={value.mode === id} onChange={() => change({ ...value, mode: id })}/>
          <Icon size={16} aria-hidden="true"/>
          {/* A phone tile shows the short title; the full title stays the radio's name. */}
          <span className="group-mode-title">{short ? <><span className="group-mode-title-full">{title}</span><span className="group-mode-title-short" aria-hidden="true">{short}</span></> : title}</span>
          {/* Screen readers hear each mode's description with its name; sighted users see the chosen one below. */}
          <span className="group-sr-only">{description}</span>
          <Check size={14} className="group-mode-check" aria-hidden="true"/>
        </label>)}</div>
      {!parallelAvailable && <p className="group-mode-footnote">{t("更新主机后可使用并行回复。")}</p>}
      {!crossHostAvailable && <p className="group-mode-footnote">{t("更新主机后可使用指定 Bot 回复。")}</p>}
    </fieldset>

    <div className="group-mode-detail" data-mode={value.mode}>
      <p className="group-mode-description" aria-hidden="true">{current.description}</p>

      {value.mode === "designated" && designated && <fieldset className="group-designated-picker" disabled={disabled}>
        <legend>{t("指定默认回复成员")}</legend>
        <div className="group-pick-list">
          <label className={`group-pick-row${designated.value ? "" : " is-selected"}`}>
            <input type="radio" name="group-designated-member" value="" checked={!designated.value} onChange={() => designated.change("")}/>
            <span className="group-pick-none" aria-hidden="true"><AtSign size={15}/></span>
            <span className="group-pick-copy"><strong>{t("未指定")}</strong><small>{t("不 @ 时只记录，与普通群聊相同")}</small></span>
            <Check size={15} className="group-pick-check" aria-hidden="true"/>
          </label>
          {designated.members.map(member => <label key={member.memberKey} className={`group-pick-row${designated.value === member.memberKey ? " is-selected" : ""}`} data-member={member.memberKey}>
            <input type="radio" name="group-designated-member" value={member.memberKey} checked={designated.value === member.memberKey} aria-label={`${member.nameSnapshot} · ${member.hostName}`} onChange={() => designated.change(member.memberKey)}/>
            <GroupMemberFace memberKey={member.memberKey} name={member.nameSnapshot} member={member} size={28}/>
            <span className="group-pick-copy"><strong>{member.nameSnapshot}</strong><GroupHostTag remote={member.kind === "remote"} hostName={member.hostName}/></span>
            <Check size={15} className="group-pick-check" aria-hidden="true"/>
          </label>)}
        </div>
      </fieldset>}

      {value.mode === "parallel" && <p className="group-mode-footnote">{t("保存后，直接在群里发消息即可。各 Bot 保留自己的对话上下文，回复不会自动触发其他 Bot。")}</p>}

      {automaticGroupDiscussion(value.mode) && <div className="group-discussion-properties">
        <div className="group-order-heading"><strong>{t("发言顺序")}</strong><span>{t("{0} 位参与者", value.botOrder.length)}</span></div>
        <ol ref={orderList} className="group-discussion-order">{order.map((speaker, index) => {
          const bot = speaker.remote ? undefined : bots.find(item => item.id === speaker.id);
          const name = speaker.name ?? t("第 {0} 位成员 · 名称待确认", index + 1);
          const label = speaker.remote && speaker.hostName ? `${name} · ${speaker.hostName}` : name;
          const moveUp = t("上移 {0}", label), moveDown = t("下移 {0}", label);
          return <li key={speaker.id} data-member={speaker.memberKey} data-kind={speaker.remote ? "remote" : "local"}>
            <span className="group-order-number" aria-hidden="true">{index + 1}</span>
            <GroupMemberFace memberKey={speaker.memberKey} name={name} member={speaker.member} size={28}/>
            <span className="group-order-copy">
              <span className="group-order-name">{speaker.remote ? name : <BotName id={speaker.id} name={name} bot={bot}/>}</span>
              {speaker.remote && <GroupHostTag remote hostName={speaker.hostName}/>}
            </span>
            <div className="group-order-controls"><button type="button" disabled={disabled || index === 0} onClick={() => move(index, -1)} aria-label={moveUp} title={moveUp}><ArrowUp size={16}/></button>
              <button type="button" disabled={disabled || index === order.length - 1} onClick={() => move(index, 1)} aria-label={moveDown} title={moveDown}><ArrowDown size={16}/></button></div>
          </li>;
        })}</ol>
        {unscheduled.length > 0 && <div className="group-order-unscheduled" role="note">
          <ul aria-label={t("不参与发言的成员")}>{unscheduled.map(member => <li key={member.memberKey} data-member={member.memberKey}>
            <GroupMemberFace memberKey={member.memberKey} name={member.nameSnapshot} member={member} size={22}/>
            <span>{member.nameSnapshot}</span><GroupHostTag remote hostName={member.hostName}/>
          </li>)}</ul>
          <p className="group-mode-footnote">{t("其他电脑上的成员暂不参与轮流讨论和独立评议；更新群所在主机后即可加入发言顺序。")}</p>
        </div>}
        {value.botOrder.length > GROUP_DISCUSSION_MAX_MEMBERS && <p role="alert" className="error-text">{t("自动讨论最多支持 {0} 个 Bot，请调整群成员。", GROUP_DISCUSSION_MAX_MEMBERS)}</p>}
        <label className="group-round-limit"><span><strong>{t("最多讨论轮数")}</strong><small>{t("每位 Bot 发言一次算一轮，到达上限后保留各方意见。")}</small></span>
          <select aria-label={t("最多讨论轮数")} disabled={disabled} value={value.maxRounds} onChange={event => change({ ...value, maxRounds: Number(event.target.value) })}>
            {[1, 2, 3, 4, 5].map(rounds => <option key={rounds} value={rounds}>{rounds === 1 ? t("1 轮") : t("{0} 轮", rounds)}</option>)}
          </select>
        </label>
        <p className="group-mode-footnote">{t("保存后，在输入框发送问题即可开始讨论；保存设置本身不会启动任务。")}</p>
      </div>}
      {children}
    </div>
  </section>;
}
