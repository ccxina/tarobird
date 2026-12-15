import { z } from "zod";
import { blockSchema, idSchema, jsonSchema } from "./index.js";

export const EXTERNAL_ROUTE_ALERT_UNCONFIGURED = "route-alert.external-unconfigured.v1";

export const botPublishSchema = z.object({ id: idSchema.optional(), conversationId: idSchema, blocks: z.array(blockSchema), runPlanRefresh: z.literal(true).optional(), status: z.enum(["pending", "streaming", "complete", "error", "deleted"]).optional(), replyTo: idSchema.optional(), version: z.number().int().positive().optional() });
export const botRuntimeStatusSchema = z.object({ engine: z.string().max(64), model: z.string().max(512), effort: z.string().max(32), workspacePath: z.string().max(4096).optional() }).refine(value => value.engine === "pi" || value.engine === "omp" || value.engine === "opencode" || value.engine === "deepseek" || value.model.length <= 128, { path: ["model"] });
// Live acknowledgement that one dispatched input never crossed Gateway admission.
export const DEFERRED_DELIVERY_CAPABILITY = "deliveries.defer.v1";
export const deferredDeliverySchema = z.union([
  z.object({ messageId: idSchema, conversationId: idSchema, admissionPaused: z.boolean() }).strict(),
  z.object({ wake: z.literal(true) }).strict(),
]);

export const instanceFrameSchema = z.discriminatedUnion("type", [
  z.object({ v: z.literal(1), type: z.literal("instance.hello"), capabilities: z.array(z.string().max(64)).max(64).optional(), botId: idSchema, secret: z.string().min(32).max(256), engine: z.string().max(64), model: z.string().max(512), effort: z.string().max(32), workspacePath: z.string().max(4096).optional() }).refine(value => value.engine === "pi" || value.engine === "omp" || value.engine === "opencode" || value.engine === "deepseek" || value.model.length <= 128, { path: ["model"] }),
  z.object({ v: z.literal(1), type: z.literal("instance.request"), id: idSchema, method: z.enum(["workbench.command", "workbench.cancel", "workbench.targets", "workbench.context", "workbench.turn.begin", "workbench.turn.end", "canvas.agent.status", "canvas.agent.tools", "canvas.agent.call", "plugin.agent.sessions", "plugin.agent.tools", "plugin.agent.call", "pi.session.authorize", "model.codexCatalogChanged", "history.authorize", "history.anchor", "history.result", "publish", "fetch", "conversation", "reaction", "turn.state", "ack", "queue.take", "delivery.fail", "delivery.defer", "run.write", "run.scope.write", "run.recover", "steer.outcome", "input.progress", "agentBus.event", "groupDiscussion.report", "groupDiscussion.lateReply", "groupDiscussion.peer.admit", "groupSchedule.fire", "teamwork.admitInput"]), params: jsonSchema }),
  z.object({ v: z.literal(1), type: z.literal("instance.result"), id: idSchema, result: jsonSchema.optional(), error: z.string().optional() }),
  // Older Hubs ignore the optional fields and still answer this heartbeat.
  z.object({ v: z.literal(1), type: z.literal("ping"), status: botRuntimeStatusSchema.optional() }),
]);
export type InstanceFrame = z.infer<typeof instanceFrameSchema>;
