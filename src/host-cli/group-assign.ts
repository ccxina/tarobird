import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { idSchema } from "../client-protocol/index.js";
import { GROUP_ASSIGN_ROUTE, GROUP_ASSIGN_TEXT_LIMIT, groupAssignResultSchema, type GroupAssignResult } from "../client-protocol/group-assign.js";
import { instanceEndpoint } from "./bot-messages.js";
import { HostCliError } from "./client.js";

export type GroupAssignOptions = { to?: string; text?: string; "text-file"?: string; "request-id"?: string; "context-message"?: string };

const REFUSALS: Record<string, string> = {
  group_assign_context_not_active: "这个 --context-message 不是你此刻正在处理的群消息（回合已结束或不是你的）；请用本轮指引里的 ID。 / The context is not the group message you are answering now; use this turn's ID.",
  group_assign_not_group_turn: "当前回合不在群或话题里，不能派活。 / This turn is not in a group or topic.",
  group_assign_remote_member_unsupported: "你是跨主机成员，群在另一台主机上；本主机不能代为派活，请在回复里每行写一条 [task] @成员 任务。 / You are a cross-Host member and this Host cannot forward assignments; write one [task] @Name line per task in your reply.",
  group_assign_room_host_unsupported: "群所在主机版本较旧，不支持跨主机派活，这次没有派出任何任务；请在本轮回复里每行写一条 [task] @成员 任务。 / The room's Host is older and assigned nothing; write one [task] @Name line per task in your reply.",
  group_assign_room_host_unavailable: "群所在主机现在连不上，这次没有派出；稍后用同一 --request-id 重试，本轮结束前仍不通再改用回复里的 [task] @成员。 / The room's Host is unreachable and nothing was sent; retry with the same --request-id, or use [task] @Name in your reply.",
  group_assign_result_uncertain: "结果未确认，群主机可能已经派出；请用同一 --request-id 重试确认，不要换编号，也不要再写成 [task]，以免重复派活。 / Unconfirmed: the room's Host may have assigned it. Retry with the same --request-id; do not change it or also write [task].",
  group_assign_remote_peer_unauthorized: "本主机已不再授权群所在主机与你协作（授权撤销或不在同一网络），不能代为派活。 / This Host no longer authorizes the room's Host for you; nothing was sent.",
  group_assign_member_inactive: "你已不是这个群的有效成员（已离开或会话已更换）。 / You are no longer an active member of that room.",
  group_question_identity_mismatch: "群所在主机认不出这条群消息与你的成员身份。 / The room's Host does not recognize this turn as yours.",
  group_question_not_found: "群所在主机找不到这条群消息。 / The room's Host has no such group message.",
  group_assign_discussion_turn: "轮流讨论或独立评议中由主机安排发言，不能派活。 / A scheduled discussion picks its own speakers.",
  group_assign_request_withdrawn: "原消息已撤回。 / The original message was withdrawn.",
  group_assign_room_closed: "群已归档。 / The group is archived.",
  group_assign_context_mismatch: "CONVERSATION 与当前回合所在的群/话题不一致。 / CONVERSATION does not match this turn's room.",
  group_assign_target_not_found: "--to 不是这个群/话题的成员（可用成员键、Bot ID 或显示名）。 / --to is not a member of this room.",
  group_assign_target_ambiguous: "--to 对应多个成员，请改用成员键（如 local:BOT 或 remote:HOST:BOT）。 / --to matches several members; use a member key.",
  group_assign_self: "不能派给自己。 / You cannot assign to yourself.",
  group_turn_not_active: "这个 --context-message 不是你此刻正在处理的群消息（回合已结束或不是你的）；请用本轮指引里的 ID。 / The context is not the group message you are answering now; use this turn's ID.",
  group_assignment_target_unavailable: "这个成员此刻不能接活（已离开、已被停止或就是你自己）。 / That member cannot take work now (left, stopped, or yourself).",
  group_task_use_review_reply: "这一轮是任务的执行或评审步骤：请直接在回复里交付或评审，不要在这里再派活。 / This turn is a task step: deliver or review in your reply instead of assigning.",
  group_project_task_limit: "这条请求的项目任务数已达上限。 / This request reached its project task limit.",
  group_handoff_limit: "这条请求的自动交接已达上限；需要继续请让主人直接 @ 对应 Bot。 / This request reached its hand-off limit.",
  idempotency_conflict: "同一 --request-id 已用于不同的成员或内容；新任务请换一个 --request-id。 / That --request-id was used for a different member or text.",
  invalid_group_assignment: "任务内容为空、过长或请求编号无效。 / The task text or request ID is invalid.",
};

/** A Bot hands a group member a tracked task from the turn it is running
 * now, without waiting for the turn to end. Bot-only: it authenticates with
 * this Bot's instance key and the current turn's message, never with the
 * owner's controller, and the Hub derives the source Bot from the key. */
export async function runGroupAssignCommand(directory: string, conversationId: string | undefined, options: GroupAssignOptions,
  receipt: (requestId: string) => void = () => {}): Promise<GroupAssignResult> {
  const botId = process.env.TAROBOT_ACTIVE_INSTANCE ?? process.env.TAROBOT_INSTANCE;
  if (!botId) throw new Error("groups assign 只能由 Bot 在群或话题的当前回合里执行；主人请直接在群里 @ 成员。 / groups assign runs only inside a Bot's current group turn.");
  const contextMessage = idSchema.parse(required(options["context-message"] ?? process.env.TAROBOT_MESSAGE_ID,
    "缺少 --context-message：请用本轮指引给出的消息 ID。 / Missing --context-message: use this turn's message ID."));
  const room = conversationId === undefined ? undefined : idSchema.parse(conversationId);
  const to = required(options.to, "缺少 --to 成员（成员键、Bot ID 或显示名）。 / Missing --to MEMBER.");
  if ((options.text === undefined) === (options["text-file"] === undefined)) throw new Error("请只给 --text 或 --text-file 其中一个。 / Give exactly one of --text or --text-file.");
  const text = (options.text ?? await readText(options["text-file"]!)).trim();
  if (!text) throw new Error("任务内容为空。 / The task text is empty.");
  if (text.length > GROUP_ASSIGN_TEXT_LIMIT) throw new Error(`任务内容超过 ${GROUP_ASSIGN_TEXT_LIMIT} 字。 / The task text exceeds ${GROUP_ASSIGN_TEXT_LIMIT} characters.`);
  const requestId = idSchema.parse(options["request-id"] ?? randomUUID());
  receipt(requestId);
  const endpoint = await instanceEndpoint(directory, botId);
  try {
    return groupAssignResultSchema.parse(await endpoint.post(GROUP_ASSIGN_ROUTE, { contextMessage, ...(room ? { conversationId: room } : {}), to, text, requestId }));
  } catch (error) {
    if (error instanceof HostCliError) {
      const reason = REFUSALS[error.code];
      if (reason) throw explained(error.code, reason, error.status);
      if (error.code.startsWith("group_assignment_")) throw explained(error.code, "主机拒绝了这次派活：原消息不是可派活的群请求、群已关闭、讨论进行中或已被停止。 / The Host refused: this turn's request cannot start assignments (not an ordinary room request, closed, in a discussion, or stopped).", error.status);
      if (error.status === 404 && error.code === "not_found") throw explained("group_assign_host_update_required", "主机尚不支持群内派活，请先更新主机。 / Update the Host to use groups assign.", 404);
    }
    throw error;
  }
}

/** The code stays first and unchanged: callers and scripts match on it. */
function explained(code: string, reason: string, status?: number): HostCliError {
  const error = new HostCliError(code, status);
  error.message = `${code}: ${reason}`;
  return error;
}

function required(value: string | undefined, message: string): string {
  if (value === undefined || value === "") throw new Error(message);
  return value;
}

async function readText(file: string): Promise<string> {
  const info = await lstat(file);
  if (!info.isFile() || info.isSymbolicLink()) throw new Error("--text-file 必须是普通文件。 / --text-file must be a regular file.");
  if (info.size > GROUP_ASSIGN_TEXT_LIMIT * 4) throw new Error(`--text-file 超过 ${GROUP_ASSIGN_TEXT_LIMIT * 4} 字节。 / --text-file is too large.`);
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try { return await handle.readFile("utf8"); } finally { await handle.close(); }
}
