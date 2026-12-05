import { z } from "zod";
import { GROUP_ASSIGN_TEXT_LIMIT } from "./group-assign.js";
import { ticketStatusSchema } from "./dispatch.js";
import { groupRecipientKeySchema } from "./group-recipients.js";
import { idSchema } from "./index.js";

export const GROUP_WORK_ITEM_PAGE_SIZE = 20;
export const GROUP_WORK_ITEM_PHASES = ["running", "planned", "closed"] as const;
export type GroupWorkItemPhase = typeof GROUP_WORK_ITEM_PHASES[number];

const page = z.coerce.number().int().min(0).max(100_000).default(0);
export const groupWorkItemsQuerySchema = z.object({
  memberId: groupRecipientKeySchema.optional(),
  projectTasks: z.literal("1").optional(),
  needsYou: z.literal("1").optional(),
  attention: z.literal("1").optional(),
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
const projectMember = z.object({ key: groupRecipientKeySchema, name: z.string().max(256), hostName: z.string().max(256).optional() }).strict();
export const groupProjectItemStatusSchema = z.enum([
  "queued", "working", "ready_for_review", "reviewing", "revision_requested", "revising",
  "progress", "done", "failed", "delivery_failed", "delivery_uncertain", "stopped", "revision_limit",
]);
export const groupWorkItemSchema = z.discriminatedUnion("kind", [
  z.object({
    ...common, kind: z.literal("attention"), sourceMessageId: idSchema, status: z.enum(["approval", "question"]),
  }).strict(),
  z.object({
    ...common, kind: z.literal("ticket"), id: idSchema, dispatcherBotId: idSchema,
    status: ticketStatusSchema, paused: z.boolean(), waitingFor: z.enum(["approval", "answer"]).optional(),
  }).strict(),
  z.object({
    ...common, kind: z.literal("room"), sourceMessageId: idSchema,
    handoffFrom: z.string().max(256).optional(), handoffKind: z.enum(["asked", "question", "answer"]).optional(), status: groupRoomWorkStatusSchema,
  }).strict(),
  z.object({
    ...common, kind: z.literal("project"), id: idSchema,
    assignmentMessageId: idSchema, latestMessageId: idSchema, rootMessageId: idSchema,
    replyMessageId: idSchema.optional(), retryQuestionId: idSchema.optional(),
    lead: projectMember, worker: projectMember,
    stage: z.enum(["work", "review", "revision"]),
    revision: z.number().int().nonnegative(),
    brief: z.string().max(GROUP_ASSIGN_TEXT_LIMIT),
    deliveryStatus: groupRoomWorkStatusSchema,
    status: groupProjectItemStatusSchema,
  }).strict(),
]);
export type GroupWorkItem = z.infer<typeof groupWorkItemSchema>;

export const groupWorkItemsSchema = z.object({
  groupId: idSchema,
  memberId: groupRecipientKeySchema.optional(),
  needsYou: z.literal("1").optional(),
  attention: z.literal("1").optional(),
  members: z.array(z.object({ id: groupRecipientKeySchema, name: z.string().max(256), hostName: z.string().max(256).optional() }).strict()),
  sections: z.array(z.object({
    phase: z.enum(GROUP_WORK_ITEM_PHASES),
    page: z.number().int().nonnegative(),
    total: z.number().int().nonnegative(),
    items: z.array(groupWorkItemSchema).max(GROUP_WORK_ITEM_PAGE_SIZE),
  }).strict()).length(GROUP_WORK_ITEM_PHASES.length),
}).strict();
export type GroupWorkItems = z.infer<typeof groupWorkItemsSchema>;
