import { z } from "zod";
import { ticketStatusSchema } from "./dispatch.js";
import { idSchema } from "./index.js";

export const GROUP_WORK_ITEM_PAGE_SIZE = 20;
export const GROUP_WORK_ITEM_PHASES = ["running", "planned", "closed"] as const;
export type GroupWorkItemPhase = typeof GROUP_WORK_ITEM_PHASES[number];

const page = z.coerce.number().int().min(0).max(100_000).default(0);
export const groupWorkItemsQuerySchema = z.object({
  memberId: idSchema.optional(),
  running: page,
  planned: page,
  closed: page,
}).strict();

export const groupWorkItemSchema = z.object({
  id: idSchema,
  conversationId: idSchema,
  conversationTitle: z.string().max(256),
  dispatcherBotId: idSchema,
  dispatcherName: z.string().max(256),
  title: z.string().max(200),
  status: ticketStatusSchema,
  paused: z.boolean(),
  waitingFor: z.enum(["approval", "answer"]).optional(),
}).strict();
export type GroupWorkItem = z.infer<typeof groupWorkItemSchema>;

export const groupWorkItemsSchema = z.object({
  groupId: idSchema,
  memberId: idSchema.optional(),
  members: z.array(z.object({ id: idSchema, name: z.string().max(256) }).strict()),
  sections: z.array(z.object({
    phase: z.enum(GROUP_WORK_ITEM_PHASES),
    page: z.number().int().nonnegative(),
    total: z.number().int().nonnegative(),
    items: z.array(groupWorkItemSchema).max(GROUP_WORK_ITEM_PAGE_SIZE),
  }).strict()).length(GROUP_WORK_ITEM_PHASES.length),
}).strict();
export type GroupWorkItems = z.infer<typeof groupWorkItemsSchema>;
