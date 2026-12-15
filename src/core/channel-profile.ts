import { AsyncLocalStorage } from "node:async_hooks";

export type ChannelProfile = "feishu" | "gateway";
const current = new AsyncLocalStorage<ChannelProfile>();
/** Per-dispatch context: simultaneous Feishu and Gateway turns cannot change
 * each other's rendering policy or require changes to shared engine state. */
export function channelProfile(): ChannelProfile { return current.getStore() ?? "feishu"; }
export function withChannelProfile<T>(profile: ChannelProfile, work: () => T): T { return current.run(profile, work); }
export function isGatewayChannel(channel: unknown): boolean { return typeof channel === "object" && channel !== null && "profile" in channel && channel.profile === "gateway"; }

// Final delivery can publish files as separate messages before the run card
// finishes. Scope their receipts to this delivery, never the whole conversation.
type Delivery = { conversationId: string; replyTo: string; files: string[] };
const delivery = new AsyncLocalStorage<Delivery>();
export function withFinalDelivery<T>(scope: Delivery | undefined, work: () => T): T {
  return scope ? delivery.run(scope, work) : work();
}
export function recordFinalArtifact(message: { id: string; conversationId: string; replyTo?: string }): void {
  const scope = delivery.getStore();
  if (scope && scope.conversationId === message.conversationId && scope.replyTo === message.replyTo) {
    scope.files.push(message.id);
  }
}
