import { nativeInputCapabilitySchema, nativeInputActionSchema } from "./native-input.js";
import { z } from "zod";
import { idSchema, textSchema } from "./index.js";
import { botSourceSchema } from "./bot-messages.js";
import { workbenchContextSchema } from "./workbench.js";

/** `control_forbidden`: a Bot steer whose text is a control command (issue #62); the Hub refuses those first. */
export const steerReasonSchema = z.enum(["unsupported", "idle", "stale", "binding_changed", "queued", "not_ready", "uncertain", "control_forbidden"]);
/** `background-review` is only an input target: Claude is reviewing a finished
 * background task and no foreground run exists. It carries no Stop authority. */
export const steerStatusSchema = z.object({ supported: z.boolean(), targetId: idSchema.optional(), targetKind: z.literal("background-review").optional(), reason: steerReasonSchema.optional(), sendBehavior: z.literal("steer").optional(), nativeInput: nativeInputCapabilitySchema.optional() });
/** Re-exported from steering-outcome.ts so client-protocol/index.ts stays acyclic. */
export { STEERING_WORKBENCH_CAPABILITY } from "./steering-outcome.js";
/** `workbench`: opener-only context for native inputs (`mode: "message"`), or
 * either opener-only or an open Workbench panel context (never `imageEdit`)
 * for explicit in-turn steering. Opener-only contexts never reach a Gateway. */
export const steerRequestSchema = z.object({ botId: idSchema, requestId: idSchema, targetId: idSchema, mode: z.literal("message").optional(), text: textSchema.refine((text) => !!text.trim(), "empty_message"), workbench: workbenchContextSchema.optional() }).strict();
/** Hub → Gateway. The Hub adds `backgroundReview` only for a client that asked
 * for review targets and a worker advertising NATIVE_REVIEW_INPUT_CAPABILITY. */
export const steerStatusCallSchema = z.object({ conversationId: idSchema, backgroundReview: z.literal(true).optional() }).strict();
/** Hub → Gateway. `messageId` (the Hub steering record) is sent only to a
 * worker advertising NATIVE_REVIEW_INPUT_CAPABILITY; `workbench` (non-opener
 * open panel context) is sent only to a worker advertising STEERING_WORKBENCH_CAPABILITY. */
export const steerCallSchema = steerRequestSchema.omit({ botId: true }).extend({ conversationId: idSchema, userId: idSchema, queueAttemptId: idSchema.optional(), messageId: idSchema.optional() }).strict();
/** `sourceMessageId`: the source of the live run that admitted (or may have
 * admitted) the input. `replyToMessageId`: display anchor for a card-triggered
 * turn that has no source input. Only the former can bind a Workbench input. */
export const steerResultSchema = z.object({ outcome: z.enum(["accepted", "rejected", "unknown"]), reason: steerReasonSchema.optional(), sourceMessageId: idSchema.optional(), replyToMessageId: idSchema.optional() });
export type SteerResult = z.infer<typeof steerResultSchema>;

export const nativeInputControlRequestSchema = z.object({ requestId: idSchema, action: nativeInputActionSchema }).strict();

/** Hub → Gateway, `bot-messages.steer.v1` workers only (issue #62). Read-only:
 * the live run of exactly this conversation, never a background-review target. */
export const botSteerStatusCallSchema = z.object({ conversationId: idSchema }).strict();
/** `sourceMessageId` is the Hub input message that started the live run; the
 * Hub accepts a Bot steer only into a run its own sender started. */
/** `receiptEpoch` identifies the Gateway receipt store; reconciliation trusts a
 * missing receipt only against the same store the steer was decided on. */
export const botSteerStatusSchema = z.object({ supported: z.boolean(), targetId: idSchema.optional(), sourceMessageId: idSchema.optional(), receiptEpoch: idSchema.optional(),
  reason: z.enum(["unsupported", "unsupported_engine", "no_active_turn", "background_review"]).optional() }).strict();
/** Hub → Gateway. Plain text append only: no native-input mode, attachments,
 * stop, card answer or approval. `requestId` is the Hub record's client ID. */
export const botSteerCallSchema = z.object({ conversationId: idSchema, userId: idSchema, requestId: idSchema, targetId: idSchema, sourceMessageId: idSchema,
  text: textSchema.refine((text) => !!text.trim(), "empty_message"), source: botSourceSchema }).strict();
export type BotSteerCall = z.infer<typeof botSteerCallSchema>;
/** Hub → Gateway reconciliation of an unknown Bot steer by its request ID.
 * It never steers: a recorded outcome is returned; a request that never
 * started is fenced with a recorded refusal, so a late original call cannot
 * run either; one still running (or interrupted) stays unknown. */
export const botSteerReconcileCallSchema = z.object({ conversationId: idSchema, requestId: idSchema, targetId: idSchema, sourceMessageId: idSchema, receiptEpoch: idSchema }).strict();
export type BotSteerReconcileCall = z.infer<typeof botSteerReconcileCallSchema>;
