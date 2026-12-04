import { z } from "zod";
import { ticketStatusSchema } from "./dispatch.js";
import { groupRecipientKeySchema } from "./group-recipients.js";
import { idSchema } from "./index.js";

export const GROUP_WORK_ITEM_PAGE_SIZE = 20;
export const GROUP_WORK_ITEM_PHASES = ["running", "planned", "closed"] as const;
export type GroupWorkItemPhase = typeof GROUP_WORK_ITEM_PHASES[number];

const page = z.coerce.number().int().min(0).max(100_000).default(0);
export const groupWorkItemsQuerySchema = z.object({
  memberId: groupRecipientKeySchema.optional(),
  running: page,
  planned: page,
  closed: page,
}).strict();

const common = {
  conversationId: idSchema,
  conversationTitle: z.string().max(256),
  memberKey: groupRecipientKeySchema,
  memberName: z.string().max(256),
  hostName: z.string().max(256).optional(),
  title: z.string().max(200),
};
export const groupRoomWorkStatusSchema = z.enum([
  "queued", "paused", "sending", "delivered", "running", "progress", "answered",
  "failed", "delivery_failed", "stopped", "stopped_waiting", "unknown", "incomplete",
]);
export const groupWorkItemSchema = z.discriminatedUnion("kind", [
  z.object({
    ...common, kind: z.literal("ticket"), id: idSchema, dispatcherBotId: idSchema,
    status: ticketStatusSchema, paused: z.boolean(), waitingFor: z.enum(["approval", "answer"]).optional(),
  }).strict(),
  z.object({
    ...common, kind: z.literal("room"), sourceMessageId: idSchema,
    handoffFrom: z.string().max(256).optional(), handoffKind: z.enum(["asked", "question", "answer"]).optional(), status: groupRoomWorkStatusSchema,
  }).strict(),
]);
export type GroupWorkItem = z.infer<typeof groupWorkItemSchema>;

export const groupWorkItemsSchema = z.object({
  groupId: idSchema,
  memberId: groupRecipientKeySchema.optional(),
  members: z.array(z.object({ id: groupRecipientKeySchema, name: z.string().max(256), hostName: z.string().max(256).optional() }).strict()),
  sections: z.array(z.object({
    phase: z.enum(GROUP_WORK_ITEM_PHASES),
    page: z.number().int().nonnegative(),
    total: z.number().int().nonnegative(),
    items: z.array(groupWorkItemSchema).max(GROUP_WORK_ITEM_PAGE_SIZE),
  }).strict()).length(GROUP_WORK_ITEM_PHASES.length),
}).strict();
export type GroupWorkItems = z.infer<typeof groupWorkItemsSchema>;
