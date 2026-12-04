import { z } from "zod";
import { idSchema } from "./index.js";

/** Host route a Bot's own CLI uses, with its instance key, to assign work
 * from the group turn it is running now (`tarobot groups assign`). */
export const GROUP_ASSIGN_ROUTE = "/api/instance/groups/assign";
/** Characters of one assignment's instructions. */
export const GROUP_ASSIGN_TEXT_LIMIT = 8_000;

export const groupAssignRequestSchema = z.object({
  /** The message this Bot's live turn is answering; it binds room and request. */
  contextMessage: idSchema,
  /** Optional cross-check: the room the caller believes it is in. */
  conversationId: idSchema.optional(),
  /** A member key (`local:BOT`, `remote:HOST:BOT`), a Bot ID or a display name. */
  to: z.string().trim().min(1).max(300),
  text: z.string().trim().min(1).max(GROUP_ASSIGN_TEXT_LIMIT),
  requestId: idSchema,
}).strict();
export type GroupAssignRequest = z.infer<typeof groupAssignRequestSchema>;

const assignedMember = z.object({ key: z.string().min(1).max(300), name: z.string().max(256) });

export const groupAssignResultSchema = z.object({
  taskId: z.string().min(1).max(128),
  conversationId: idSchema,
  sourceMessageId: idSchema,
  to: assignedMember,
  requestId: idSchema,
});
export type GroupAssignResult = z.infer<typeof groupAssignResultSchema>;

/** Signed peer route on the room-owning Hub. A cross-Host member's own Host
 * forwards `groups assign` from that member's live turn; it never carries a
 * caller-chosen speaker: the room Hub derives it from its own question. */
export const GROUP_MAIL_ASSIGN_ROUTE = "/api/group-mail/assign";

export const groupMailAssignSchema = z.object({
  /** The room Hub's group-mail question this member is answering now. */
  requestId: idSchema,
  groupId: idSchema,
  conversationId: idSchema,
  botId: idSchema,
  sessionId: idSchema,
  to: z.string().trim().min(1).max(300),
  text: z.string().trim().min(1).max(GROUP_ASSIGN_TEXT_LIMIT),
  /** The CLI's `--request-id`: retries with it never create a second task. */
  assignmentId: idSchema,
}).strict();
export type GroupMailAssign = z.infer<typeof groupMailAssignSchema>;

export const groupMailAssignResultSchema = z.object({ taskId: z.string().min(1).max(128), to: assignedMember });
export type GroupMailAssignResult = z.infer<typeof groupMailAssignResultSchema>;
