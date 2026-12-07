import { forwardedBlocks } from "../../src/client-protocol/forwarding.js";
import { messageSchema, type Block, type CardElement, type Conversation, type Message } from "../../src/client-protocol/index.js";
import type { LinkPreview } from "../../src/client-protocol/links.js";
import type { Bot, ConnectionState, HubConnection } from "./connection.js";
import { uploadFile } from "./files.js";
import { HubHttpError } from "./http-error.js";
import { botMessageHostId } from "./bot-message-hosts.js";
import { forwardedAuthorName } from "./pending-messages.js";
import { markRecordedVoiceFile } from "./voice-recording-marker.js";
import { timeoutSignal } from "./abort-signals.js";
import { t } from "./i18n.js";

export type ForwardHostTarget = {
  id: string;
  name: string;
  connection: HubConnection;
  conversations: Conversation[];
  bots: Bot[];
  currentHost: boolean;
};

export type ForwardAttachmentDescriptor = {
  id: string;
  kind: "image" | "file" | "audio" | "preview";
  name?: string;
  mime?: string;
  recording?: boolean;
};

const VALID_MIME = /^[a-zA-Z0-9!#$&^_.+-]+\/[a-zA-Z0-9!#$&^_.+-]+$/;

const MIME_EXTENSIONS: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "image/svg+xml": ".svg",
  "audio/ogg": ".ogg",
  "audio/webm": ".webm",
  "audio/mpeg": ".mp3",
  "audio/mp4": ".m4a",
  "audio/wav": ".wav",
  "text/plain": ".txt",
  "text/markdown": ".md",
  "application/pdf": ".pdf",
  "application/json": ".json",
};

/** Returns a user-facing reason when a remote Host cannot receive a cross-Host forward,
 * or empty string when selectable. Same-Host targets always stay available via message.forward. */
export function crossHostTargetUnavailableReason(
  host: Pick<ForwardHostTarget, "currentHost" | "connection">,
  state: Pick<ConnectionState, "status" | "crossHostForwardAvailable">,
): string {
  if (host.currentHost) return "";
  if (host.connection.isClosed || host.connection.isReadOnly || state.status !== "online") {
    return t("主机未连接，连接后可跨主机转发");
  }
  if (!state.crossHostForwardAvailable) {
    return t("目标主机版本较旧，请更新主机后使用跨主机转发");
  }
  return "";
}

export function normalizeUploadMime(raw: string | undefined, fallback = "application/octet-stream"): string {
  const base = (raw ?? "").split(";")[0]?.trim() ?? "";
  if (VALID_MIME.test(base) && base.length <= 128) return base;
  return VALID_MIME.test(fallback) ? fallback : "application/octet-stream";
}

export function safeForwardFilename(rawName: string | undefined, fallbackStem: string, mime: string): string {
  const cleaned = (rawName ?? "")
    .replace(/[\\/\x00-\x1f]/g, "_")
    .trim()
    .slice(0, 255);
  if (cleaned && cleaned !== "." && cleaned !== "..") return cleaned;
  const ext = MIME_EXTENSIONS[mime.toLowerCase()] ?? "";
  return `${fallbackStem.replace(/[\\/\x00-\x1f]/g, "_")}${ext}`.slice(0, 255);
}

/** Collect every attachment that survives forwardedBlocks() plus any link preview image. */
export function collectForwardAttachmentDescriptors(
  blocks: readonly Block[],
  linkPreview?: LinkPreview,
): ForwardAttachmentDescriptor[] {
  const identity = new Map<string, string>();
  const collectIds = (elements: readonly CardElement[]) => {
    for (const el of elements) {
      if (el.attachmentId) identity.set(el.attachmentId, el.attachmentId);
      if (el.children) collectIds(el.children);
    }
  };
  for (const b of blocks) {
    if ("attachmentId" in b) identity.set(b.attachmentId, b.attachmentId);
    if (b.type === "card") collectIds(b.elements);
  }
  const sanitized = forwardedBlocks([...blocks], identity);
  const seen = new Map<string, ForwardAttachmentDescriptor>();
  const walk = (elements: readonly CardElement[]) => {
    for (const el of elements) {
      if (el.attachmentId && !seen.has(el.attachmentId)) {
        seen.set(el.attachmentId, { id: el.attachmentId, kind: "image" });
      }
      if (el.children) walk(el.children);
    }
  };
  for (const b of sanitized) {
    if (b.type === "file") {
      seen.set(b.attachmentId, { id: b.attachmentId, kind: "file", name: b.name, mime: b.mime });
    } else if (b.type === "image") {
      if (!seen.has(b.attachmentId)) {
        seen.set(b.attachmentId, { id: b.attachmentId, kind: "image", name: b.title });
      }
    } else if (b.type === "audio") {
      seen.set(b.attachmentId, { id: b.attachmentId, kind: "audio", name: b.name, recording: b.recording });
    } else if (b.type === "card") {
      walk(b.elements);
    }
  }
  if (linkPreview?.imageAttachmentId && !seen.has(linkPreview.imageAttachmentId)) {
    seen.set(linkPreview.imageAttachmentId, { id: linkPreview.imageAttachmentId, kind: "preview" });
  }
  return [...seen.values()];
}

export function isPermanentSourceAttachmentError(error: unknown): boolean {
  return error instanceof HubHttpError
    && (
      ((error.status === 404 || error.status === 410) && ["attachment_not_found", "attachment_deleted", "attachment_unavailable"].includes(error.code))
      || (error.status === 413 && error.code === "file_too_large")
      || (error.status === 409 && error.code === "conversation_archived")
    );
}

export function crossHostForwardErrorMessage(error: unknown): string {
  if (error instanceof HubHttpError) {
    switch (error.code) {
      case "conversation_archived":
        return t("目标对话已归档，恢复后可转发。");
      case "group_discussion_active":
        return t("群内已有进行中的讨论。请结束讨论后重试，或仅转发保存。");
      case "group_discussion_start_required":
        return t("此群按顺序讨论，转发时请选择一位 Bot 回复。");
      case "mention_forbidden":
        return t("所选 Bot 不再可用或提及不明确，请重新选择回复的 Bot。");
      case "attachment_deleted":
        return t("原消息中有附件已删除，无法跨主机转发。");
      case "attachment_unavailable":
      case "attachment_not_found":
        return t("原附件已丢失或损坏，无法完成跨主机转发。");
      case "file_too_large":
        return t("附件超过目标主机上限，无法跨主机转发。");
      case "idempotency_conflict":
        return t("转发记录与此次请求不一致，请前往目标对话查看。");
      case "not_found":
        return t("目标主机版本较旧，请更新主机后使用跨主机转发");
      default:
        return error.message || t("转发失败，请重试");
    }
  }
  if (error instanceof Error && error.message) return error.message;
  return t("转发失败，请重试");
}

function forwardUploadsPath(conversationId: string, clientMsgId: string): string {
  return `/api/conversations/${encodeURIComponent(conversationId)}/forward-cross-host/${encodeURIComponent(clientMsgId)}/uploads`;
}

export function cleanupCrossHostUploads(
  targetConnection: Pick<HubConnection, "http">,
  conversationId: string,
  clientMsgId: string,
): void {
  void targetConnection
    .http(forwardUploadsPath(conversationId, clientMsgId), { method: "DELETE", signal: timeoutSignal(5_000) })
    .catch(() => undefined);
}

export type CrossHostForwardTransferOptions = {
  sourceConnection: HubConnection;
  sourceHostName: string;
  sourceBots: readonly { id: string; name: string }[];
  sourceConversationTitle: string;
  sourceMessage: Message;
  targetConnection: HubConnection;
  targetConversationId: string;
  clientMsgId: string;
  mentions?: string[];
  /** Preserved across retries of the same clientMsgId + target so uploaded attachments are reused. */
  uploadedMap: Map<string, string>;
  signal?: AbortSignal;
  onProgress?: (statusText: string) => void;
  onPost: (body: string) => void;
};

function mergeSignals(primary?: AbortSignal, secondary?: AbortSignal): AbortSignal | undefined {
  if (!primary) return secondary;
  if (!secondary) return primary;
  if (typeof AbortSignal.any === "function") return AbortSignal.any([primary, secondary]);
  const controller = new AbortController();
  const forward = (reason: unknown) => controller.abort(reason);
  if (primary.aborted) { forward(primary.reason); return controller.signal; }
  if (secondary.aborted) { forward(secondary.reason); return controller.signal; }
  primary.addEventListener("abort", () => forward(primary.reason), { once: true });
  secondary.addEventListener("abort", () => forward(secondary.reason), { once: true });
  return controller.signal;
}

export async function transferCrossHostForward(
  options: CrossHostForwardTransferOptions,
): Promise<{ message: Message; duplicate: boolean }> {
  const {
    sourceConnection,
    sourceHostName,
    sourceBots,
    sourceConversationTitle,
    sourceMessage,
    targetConnection,
    targetConversationId,
    clientMsgId,
    mentions,
    uploadedMap,
    signal,
    onProgress,
    onPost,
  } = options;

  if (signal?.aborted) throw new Error(t("已取消跨主机转发"));
  if (targetConnection.isClosed || targetConnection.isReadOnly || targetConnection.state.status !== "online") {
    throw new Error(t("主机未连接，连接后可跨主机转发"));
  }
  if (!targetConnection.state.crossHostForwardAvailable) {
    throw new Error(t("目标主机版本较旧，请更新主机后使用跨主机转发"));
  }
  await targetConnection.assertHistorySettled(targetConversationId);

  const sourcePreview = sourceMessage.previewUrl === null ? undefined : sourceMessage.linkPreview;
  const descriptors = collectForwardAttachmentDescriptors(sourceMessage.blocks, sourcePreview);
  const total = descriptors.length;

  for (let index = 0; index < descriptors.length; index++) {
    const item = descriptors[index]!;
    if (signal?.aborted) throw new Error(t("已取消跨主机转发"));
    if (uploadedMap.has(item.id)) continue;

    onProgress?.(t("正在传输附件（{0}/{1}）…", index + 1, total));
    const blob = await sourceConnection.blob(item.id, { signal });
    if (signal?.aborted) throw new Error(t("已取消跨主机转发"));

    const fallbackMime = item.kind === "image" || item.kind === "preview"
      ? "image/png"
      : item.kind === "audio"
        ? "audio/ogg"
        : "application/octet-stream";
    const mime = normalizeUploadMime(blob.type || item.mime, fallbackMime);
    const stem = item.kind === "preview" ? `preview_${item.id}` : item.kind === "image" ? `image_${item.id}` : item.kind === "audio" ? `audio_${item.id}` : `file_${item.id}`;
    const filename = safeForwardFilename(item.name, stem, mime);
    const file = new File([blob], filename, { type: mime });
    if (item.recording && /^audio\//i.test(mime)) {
      markRecordedVoiceFile(file);
    }

    const targetAttachmentId = await uploadFile(
      targetConnection,
      targetConversationId,
      file,
      (fraction) => {
        onProgress?.(t("正在传输附件（{0}/{1}）{2}%…", index + 1, total, Math.round(fraction * 100)));
      },
      { signal, initPath: forwardUploadsPath(targetConversationId, clientMsgId) },
    );
    uploadedMap.set(item.id, targetAttachmentId);
  }

  if (signal?.aborted) throw new Error(t("已取消跨主机转发"));
  onProgress?.(t("正在发送转发…"));

  const remappedBlocks = forwardedBlocks(sourceMessage.blocks, uploadedMap);
  const remappedLinkPreview = sourcePreview
    ? {
        ...sourcePreview,
        ...(sourcePreview.imageAttachmentId
          ? { imageAttachmentId: uploadedMap.get(sourcePreview.imageAttachmentId)! }
          : {}),
      }
    : undefined;
  const authorName = forwardedAuthorName(sourceMessage, sourceConnection.state, sourceBots).slice(0, 256);
  const sourceHostId = sourceConnection.identity.hubPublicKey
    ? botMessageHostId(sourceConnection.identity.hubPublicKey)
    : undefined;

  const payload = {
    clientMsgId,
    blocks: remappedBlocks,
    forwardedFrom: {
      messageId: sourceMessage.id,
      conversationId: sourceMessage.conversationId,
      conversationTitle: sourceConversationTitle.slice(0, 515),
      authorName,
      createdAt: sourceMessage.createdAt,
      ...(sourceHostName ? { sourceHostName: sourceHostName.slice(0, 128) } : {}),
      ...(sourceHostId ? { sourceHostId } : {}),
    },
    ...(mentions?.length ? { mentions } : {}),
    ...(sourceMessage.previewUrl !== undefined ? { previewUrl: sourceMessage.previewUrl } : {}),
    ...(sourceMessage.previewStyle ? { previewStyle: sourceMessage.previewStyle } : {}),
    ...(remappedLinkPreview ? { linkPreview: remappedLinkPreview } : {}),
  };

  const body = JSON.stringify(payload);
  onPost(body);
  return postCrossHostForward(targetConnection, targetConversationId, body, signal);
}

export async function postCrossHostForward(
  targetConnection: HubConnection,
  targetConversationId: string,
  body: string,
  signal?: AbortSignal,
): Promise<{ message: Message; duplicate: boolean }> {
  const raw = await targetConnection.http<{ message: unknown; duplicate?: boolean }>(
    `/api/conversations/${encodeURIComponent(targetConversationId)}/forward-cross-host`,
    {
      method: "POST",
      body,
      signal: mergeSignals(signal, timeoutSignal(30_000)),
    },
  );
  const parsed = messageSchema.parse(raw.message);
  targetConnection.refreshConversation(targetConversationId);
  return { message: parsed, duplicate: !!raw.duplicate };
}
