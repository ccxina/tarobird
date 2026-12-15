import { teamworkWorkBindingSchema } from "./teamwork-stop.js";
import { z } from "zod";
import { idSchema, MESSAGE_ATTACHMENT_LIMIT, textSchema } from "./index.js";
import { signedBotPassportSchema } from "./bot-messages.js";

// Files can span several upstream replies. A batch is a transfer boundary,
// never a separate Bot input. The final manifest fits one ordinary message.
export const TEAMWORK_HANDOFF_ATTACHMENT_LIMIT = MESSAGE_ATTACHMENT_LIMIT;
export const TEAMWORK_TRANSFER_BATCH_SIZE = 16;

export function* teamworkTransferBatches<T>(files: readonly T[]): Generator<T[]> {
  for (let start = 0; start < files.length; start += TEAMWORK_TRANSFER_BATCH_SIZE) {
    yield files.slice(start, start + TEAMWORK_TRANSFER_BATCH_SIZE);
  }
}

export const TEAMWORK_HANDOFF_PATH = "/api/bot-messages/teamwork-handoff";
const key = z.string().min(1).max(128);
const origin = z.object({ hostPublicKey: key, botId: idSchema }).strict();
const destination = z.object({ targetKey: key, targetBot: idSchema, conversationId: idSchema, clientMsgId: idSchema }).strict();
export const teamworkHandoffIntentSchema = destination.extend({
  sources: z.array(origin).min(1).max(32),
  text: textSchema,
  attachments: z.array(idSchema).max(TEAMWORK_HANDOFF_ATTACHMENT_LIMIT),
  waitForBackground: z.literal(true).optional(),
  teamworkWork: teamworkWorkBindingSchema.optional(),
}).strict();
export const teamworkDispatchSchema = destination.omit({ targetKey: true }).extend({
  text: textSchema,
  attachments: z.array(idSchema).max(MESSAGE_ATTACHMENT_LIMIT),
  teamworkWork: teamworkWorkBindingSchema.optional(),
}).strict();
export const teamworkAttestSchema = destination.extend({ sourceBot: idSchema, digest: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
export const teamworkHandoffSchema = z.object({
  intent: teamworkHandoffIntentSchema, proofs: z.array(signedBotPassportSchema).min(1).max(32),
}).strict();
export type TeamworkHandoffIntent = z.infer<typeof teamworkHandoffIntentSchema>;
