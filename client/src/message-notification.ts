import type { Conversation, Message } from "../../src/client-protocol/index.js";
import { botNotificationAllowed, notificationAllowed, notificationShowsPreview, type NotificationPreferences, type PushPayload } from "../../src/client-protocol/push.js";
import { classifyNotification, genericNotificationBody, notificationPreview, type NotificationLocale } from "../../src/client-protocol/notification-content.js";
import { normalizeLocale, type SupportedLocale } from "../../src/runtime/locale.js";

/** Resolve `<html lang>` (including BCP-47 tags like `ja-JP`) for desktop notifications. */
export function desktopNotificationLocale(lang: string | null | undefined, fallback: SupportedLocale = "en"): SupportedLocale {
  const trimmed = lang?.trim();
  return trimmed ? normalizeLocale(trimmed, "en") : fallback;
}

/** Decide before claiming the message ID: a queue notice and its eventual
 * reply share that ID, and only the reply may consume the notification claim.
 * Uses the same classifier as Hub push admission. */
export function shouldNotifyBotMessage(message: Message): boolean {
  return !!classifyNotification(message);
}

/** Resolve the owning local Dispatcher Bot ID for a hidden engine worker's message.
 * Cross-host remote ticket workers (`rtk_*`) and remote peer Bot messages (`botSource`)
 * belong to another Host, so they never inherit this Host's local Bot mute list. */
export function localDispatcherOwnerForWorker(
  message: Pick<Message, "authorType" | "authorId" | "botSource">,
  dispatchWorkers: readonly { id: string }[] | undefined,
  conversation: Pick<Conversation, "ticket"> | undefined,
): string | undefined {
  if (message.authorType !== "bot" || message.botSource) return undefined;
  if (!dispatchWorkers?.some(w => w.id === message.authorId)) return undefined;
  const ticket = conversation?.ticket;
  if (!ticket?.dispatcherBotId || ticket.id.startsWith("rtk_")) return undefined;
  return ticket.dispatcherBotId;
}

/** The local desktop notice, or undefined when this device's topic preferences
 * or per-Bot filter exclude it. Hidden previews never include the conversation,
 * Bot, file names or excerpt, so callers need not read the conversation title for them. */
export function desktopNotice(message: Message, preferences: NotificationPreferences, mutedBots?: readonly string[], ownerDispatcherId?: string): { kind: PushPayload["kind"]; preview: boolean; body: (context: { title?: string; botName?: string; locale: NotificationLocale }) => string } | undefined {
  const isRemote = !!message.botSource;
  if (!botNotificationAllowed(mutedBots, message.authorType, message.authorId, isRemote)) return;
  if (ownerDispatcherId && !botNotificationAllowed(mutedBots, message.authorType, ownerDispatcherId, isRemote)) return;
  const notice = classifyNotification(message);
  if (!notice || !notificationAllowed(preferences, notice.topics)) return;
  const preview = notificationShowsPreview(preferences);
  return { kind: notice.kind, preview, body: ({ title, botName, locale }) => preview
    ? notificationPreview(message, title ?? "", botName ?? "", notice.kind, notice.incomplete, notice.uncertainBackground, locale)
    : genericNotificationBody(notice.generic, locale) };
}
