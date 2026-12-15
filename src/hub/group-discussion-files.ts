import { open } from "node:fs/promises";
import { CHUNK_BYTES, type Block } from "../client-protocol/index.js";
import { GROUP_DISCUSSION_PEER_PROTOCOL, groupDiscussionPeerFileSchema, groupDiscussionPeerFilesSchema,
  type GroupDiscussionPeerFile, type GroupDiscussionPeerFileRequest } from "../client-protocol/group-discussion-peer.js";
import type { HubAttachments } from "./attachments.js";
import { HubError, type HubStore, type TransactionGuard } from "./store.js";

/** These descriptors come from already-authorized message blocks, while the
 * caller owns the database queue. Each file is scoped to this conversation. */
export async function discussionFileDescriptors(store: HubStore, conversationId: string, ids: string[]): Promise<GroupDiscussionPeerFile[]> {
  const files: GroupDiscussionPeerFile[] = [];
  for (const id of new Set(ids)) {
    const row = await store.db.get<{ id: string; size: number; sha256: string; mime: string; name: string; recording: number | null }>(
      `SELECT a.id,a.size,a.sha256,a.mime,a.name,r.recording FROM attachments a
      LEFT JOIN attachment_recording r ON r.attachment_id=a.id
      WHERE a.id=? AND a.complete=1 AND a.conversation_id=? AND NOT EXISTS(SELECT 1 FROM retired_attachments d WHERE d.attachment_id=a.id)`, [id, conversationId]);
    if (!row) throw new HubError("group_discussion_remote_attachment_failed", 409);
    const { recording, ...file } = row;
    files.push(groupDiscussionPeerFileSchema.parse({ ...file, ...(recording !== null ? { recording: !!recording } : {}) }));
  }
  return groupDiscussionPeerFilesSchema.parse(files);
}

/** The caller has checked the registered peer and its exact turn manifest. */
export async function readDiscussionFile(attachments: HubAttachments, userId: string, file: GroupDiscussionPeerFile, request: Pick<GroupDiscussionPeerFileRequest, "fileId" | "index">) {
  const position = request.index * CHUNK_BYTES;
  if (file.id !== request.fileId || position >= file.size) throw new HubError("invalid_chunk", 400);
  const source = await attachments.download({ userId }, file.id);
  if (source.row.sha256 !== file.sha256 || source.row.size !== file.size) throw new HubError("group_discussion_remote_attachment_failed", 409);
  const handle = await open(source.path, "r");
  try {
    const size = Math.min(CHUNK_BYTES, file.size - position);
    const chunk = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
      const { bytesRead } = await handle.read(chunk, offset, size - offset, position + offset);
      if (!bytesRead) throw new HubError("group_discussion_remote_attachment_failed", 409);
      offset += bytesRead;
    }
    return { protocol: GROUP_DISCUSSION_PEER_PROTOCOL, bytes: chunk.toString("base64") };
  } finally { await handle.close(); }
}

/** Reuse the ordinary immutable upload store, its configured limits, resumable
 * chunk receipts and final independent size + SHA-256 verification. */
export async function receiveDiscussionFiles(attachments: HubAttachments, ownerId: string, conversationId: string, files: GroupDiscussionPeerFile[],
  validate: TransactionGuard, read: (fileId: string, index: number) => Promise<Buffer>): Promise<Block[]> {
  const guard = async () => { await validate(); };
  const guardQueued = () => attachments.store.db.serial(guard);
  const blocks: Block[] = [];
  for (const { id: fileId, ...fields } of files) {
    const upload = await attachments.create(ownerId, { ...fields, conversationId }, guard);
    const status = await attachments.status(ownerId, upload.id);
    if (!status.complete) {
      const seen = new Set(status.chunks);
      for (let index = 0; index * CHUNK_BYTES < fields.size; index++) {
        if (seen.has(index)) continue;
        await guardQueued();
        await attachments.putChunk(ownerId, upload.id, index, await read(fileId, index), guardQueued);
      }
      await attachments.complete(ownerId, upload.id, guardQueued);
    }
    const block: Block = /^image\//i.test(fields.mime) ? { type: "image", attachmentId: upload.id, title: fields.name }
      : fields.recording && /^audio\//i.test(fields.mime) ? { type: "audio", attachmentId: upload.id, name: fields.name, recording: true }
      : { type: "file", attachmentId: upload.id, name: fields.name, size: fields.size, mime: fields.mime };
    blocks.push(block);
  }
  return blocks;
}
