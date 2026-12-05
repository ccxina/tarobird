import { useMemo, useRef, useState } from "react";
import { ArrowUpRight, Bell } from "lucide-react";
import type { Message } from "../../src/client-protocol/index.js";
import { messageAttention } from "./attention.js";
import type { HubConnection } from "./connection.js";
import { MessageContent } from "./Content.js";
import { CreationDialog } from "./CreationDialog.js";
import { localeBcp47, t, useLocale } from "./i18n.js";

export function GroupApprovalDock({ connection, conversationId, messages, labels, locate }: {
  connection: HubConnection;
  conversationId: string;
  messages: readonly Message[];
  labels: ReadonlyMap<string, string>;
  locate: (conversationId: string, messageId: string) => void;
}) {
  const locale = useLocale();
  const [open, setOpen] = useState(false);
  const [picked, setPicked] = useState("");
  const trigger = useRef<HTMLButtonElement>(null);
  const requests = useMemo(() => messages.flatMap(message => {
    if (message.conversationId !== conversationId || message.historyContext) return [];
    const attention = messageAttention(message);
    if (!attention) return [];
    const blocks = message.blocks.filter(block => block.type === "card" && messageAttention({ ...message, blocks: [block] }));
    return [{ message: { ...message, blocks }, attention }];
  }).sort((a, b) => a.attention.at - b.attention.at || a.message.id.localeCompare(b.message.id)), [conversationId, messages]);
  const current = requests.find(request => request.message.id === picked) ?? requests[0];
  const name = (message: Message) => message.botSource?.botName ?? labels.get(message.authorId) ?? message.authorId;
  const label = (kind: "question" | "approval") => kind === "question" ? t("待你回答") : t("等待审批");
  if (!requests.length && !open) return null;
  return <div className="group-approval-dock">
    {requests.length > 0 && <button ref={trigger} className="group-approval-trigger" type="button" aria-haspopup="dialog"
      onClick={() => { setPicked(""); setOpen(true); }}>
      <Bell size={15} aria-hidden="true"/><span>{t("{0} 项待处理请求", requests.length)}</span>
    </button>}
    {open && <CreationDialog title={t("群组待处理请求")} closeLabel={t("关闭待处理请求")}
      showHost={false} className="group-activity-dialog" returnFocus={trigger} close={() => setOpen(false)}>
      {current ? <>
        {requests.length > 1 && <label className="group-approval-select">{t("选择请求")}
          <select value={current.message.id} onChange={event => setPicked(event.target.value)}>
            {requests.map(({ message, attention }) => <option key={message.id} value={message.id}>
              {name(message)} · {label(attention.kind)} · {new Date(attention.at).toLocaleTimeString(localeBcp47(locale), { hour: "2-digit", minute: "2-digit" })}
            </option>)}
          </select>
        </label>}
        <div className="group-approval-heading"><strong>{name(current.message)}</strong><span>{label(current.attention.kind)}</span>
          <button type="button" className="icon-button" aria-label={t("打开事项来源")} onClick={() => { setOpen(false); locate(conversationId, current.message.id); }}><ArrowUpRight size={16}/></button>
        </div>
        <MessageContent key={current.message.id} message={current.message} connection={connection}/>
      </> : <p role="status">{t("当前没有待处理的群组请求")}</p>}
    </CreationDialog>}
  </div>;
}
