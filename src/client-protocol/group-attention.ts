import { z } from "zod";
import { idSchema, messageSchema } from "./index.js";

export const GROUP_ATTENTION_PAGE_SIZE = 40;
export const groupAttentionCursorSchema = z.object({ afterAt: z.coerce.number().int().nonnegative(), afterId: idSchema }).strict();
export const groupAttentionQuerySchema = z.union([groupAttentionCursorSchema, z.object({}).strict()]);
export type GroupAttentionCursor = z.infer<typeof groupAttentionCursorSchema>;

const groupAttentionEntrySchema = z.object({
  messageId: idSchema,
  conversationId: idSchema,
  topicTitle: z.string().max(256),
  botId: idSchema,
  botName: z.string().max(256),
  at: z.number().int().nonnegative(),
  version: z.number().int().positive(),
  kind: z.enum(["question", "approval"]),
}).strict();
export type GroupAttentionEntry = z.infer<typeof groupAttentionEntrySchema>;

export const groupAttentionPageSchema = z.object({
  groupId: idSchema,
  items: z.array(groupAttentionEntrySchema).max(GROUP_ATTENTION_PAGE_SIZE),
  next: groupAttentionCursorSchema.optional(),
}).strict();
export type GroupAttentionPage = z.infer<typeof groupAttentionPageSchema>;

export const groupAttentionDetailSchema = z.object({ groupId: idSchema, entry: groupAttentionEntrySchema, message: messageSchema }).strict();
export type GroupAttentionDetail = z.infer<typeof groupAttentionDetailSchema>;
