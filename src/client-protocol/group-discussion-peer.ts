import { z } from "zod";
import { CHUNK_BYTES, idSchema, uploadFieldsSchema } from "./index.js";
import { groupDiscussionDispatchSchema, groupDiscussionLateTextSchema, groupDiscussionReportSchema, groupDiscussionStepResultSchema } from "./group-discussion.js";

export const GROUP_DISCUSSION_PEER_ROUTE = "/api/group-mail/discussion";
export const GROUP_DISCUSSION_PEER_FILE_ROUTE = "/api/group-mail/discussion-file";
export const GROUP_DISCUSSION_PEER_LATE_REPLY_ROUTE = "/api/group-mail/discussion-late-reply";
export const GROUP_DISCUSSION_PEER_FILE_RESPONSE_LIMIT = Math.ceil(CHUNK_BYTES / 3) * 4 + 2048;
export const GROUP_DISCUSSION_PEER_PROTOCOL = "groups.discussion.peer.v1";
export const GROUP_DISCUSSION_PEER_ADMISSION_CAPABILITY = "groups.discussion.peer-admission.v1";
export const GROUP_DISCUSSION_PEER_LEASE_MS = 45_000;

export const groupDiscussionPeerBindingSchema = z.object({
  groupId: idSchema,
  conversationId: idSchema,
  runId: idSchema,
  turnId: idSchema,
  botId: idSchema,
  sessionId: idSchema,
}).strict();
export type GroupDiscussionPeerBinding = z.infer<typeof groupDiscussionPeerBindingSchema>;
export const groupDiscussionPeerLateReplySchema = groupDiscussionLateTextSchema.extend({ binding: groupDiscussionPeerBindingSchema });
export type GroupDiscussionPeerLateReply = z.infer<typeof groupDiscussionPeerLateReplySchema>;
export const groupDiscussionPeerFileSchema = uploadFieldsSchema.omit({ conversationId: true }).extend({ id: idSchema });
// A turn can bring 16 topic files, the 64 files of a quoted App message,
// and 16 resources from the supplemental notes.
export const GROUP_DISCUSSION_PEER_MAX_FILES = 96;
export const groupDiscussionPeerFilesSchema = z.array(groupDiscussionPeerFileSchema).max(GROUP_DISCUSSION_PEER_MAX_FILES)
  .refine(files => new Set(files.map(file => file.id)).size === files.length);
export type GroupDiscussionPeerFile = z.infer<typeof groupDiscussionPeerFileSchema>;
export const groupDiscussionPeerFileRequestSchema = z.object({
  binding: groupDiscussionPeerBindingSchema, direction: z.enum(["input", "reply"]),
  fileId: idSchema, index: z.number().int().nonnegative().max(Math.floor(Number.MAX_SAFE_INTEGER / CHUNK_BYTES)),
}).strict();
export type GroupDiscussionPeerFileRequest = z.infer<typeof groupDiscussionPeerFileRequestSchema>;
export const groupDiscussionPeerFileResponseSchema = z.object({
  protocol: z.literal(GROUP_DISCUSSION_PEER_PROTOCOL), bytes: z.string().max(GROUP_DISCUSSION_PEER_FILE_RESPONSE_LIMIT - 2048),
}).strict();
export const groupDiscussionPeerRequestSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("deliver"), binding: groupDiscussionPeerBindingSchema, groupTitle: z.string().max(256), context: groupDiscussionDispatchSchema, files: groupDiscussionPeerFilesSchema.optional() }).strict(),
  z.object({ action: z.literal("status"), binding: groupDiscussionPeerBindingSchema }).strict(),
  z.object({ action: z.literal("recover"), binding: groupDiscussionPeerBindingSchema }).strict(),
  z.object({ action: z.literal("stop"), binding: groupDiscussionPeerBindingSchema }).strict(),
]);
export type GroupDiscussionPeerRequest = z.infer<typeof groupDiscussionPeerRequestSchema>;
const peerReport = groupDiscussionReportSchema.omit({ messageId: true, turnId: true });
export const groupDiscussionPeerReceiptSchema = z.discriminatedUnion("status", [
  z.object({ protocol: z.literal(GROUP_DISCUSSION_PEER_PROTOCOL), binding: groupDiscussionPeerBindingSchema, status: z.literal("missing") }).strict(),
  z.object({ protocol: z.literal(GROUP_DISCUSSION_PEER_PROTOCOL), binding: groupDiscussionPeerBindingSchema, status: z.literal("active"),
    running: z.boolean(), attention: z.enum(["approval", "answer"]).optional() }).strict(),
  z.object({ protocol: z.literal(GROUP_DISCUSSION_PEER_PROTOCOL), binding: groupDiscussionPeerBindingSchema, status: z.literal("settled"),
    result: groupDiscussionStepResultSchema, report: peerReport.optional(), files: groupDiscussionPeerFilesSchema.optional() }).strict(),
]);
export type GroupDiscussionPeerReceipt = z.infer<typeof groupDiscussionPeerReceiptSchema>;
