import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CROSS_HOST_FORWARD_CAPABILITY, SERVER_CAPABILITIES, type Block } from "../src/client-protocol/index.js";
import { HubAttachments } from "../src/hub/attachments.js";
import { HubServer } from "../src/hub/server.js";
import { HubStore } from "../src/hub/store.js";
import { bootstrapTrusted, deviceFields, loginFor, testDevice } from "./helpers/pairing-invite.js";
import {
  collectForwardAttachmentDescriptors,
  crossHostTargetUnavailableReason,
  normalizeUploadMime,
  safeForwardFilename,
} from "../client/src/cross-host-forward.js";

describe("cross-Host forwarding (Hub store, attachments, and HTTP API)", () => {
  let root: string, store: HubStore, files: HubAttachments, target: string, group: string, topic: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "hub-cross-forward-"));
    store = await HubStore.open(root);
    files = new HubAttachments(store, root);
    await files.initialize();
    await store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES('beta','Target Bot','test'),('gamma','Second Bot','test')");
    await store.db.run("INSERT INTO users VALUES('member','Reader','member')");
    target = (await store.createConversation("owner", ["beta"], "Target Chat", "target")).id;
    group = (await store.createConversation("owner", ["beta", "gamma"], "Project Group", "group", { type: "group" })).id;
    topic = (await store.createConversation("owner", [], "Design Topic", "topic", { parentId: group })).id;
    await store.db.run("INSERT INTO conversation_members VALUES(?,'user','member',0)", [target]);
  });

  afterEach(async () => {
    await store.db.close();
    await rm(root, { recursive: true, force: true });
  });

  async function upload(conversationId: string, name: string, mime: string, body = "bytes", userId = "owner", complete = true) {
    const data = Buffer.from(body);
    const { id } = await files.create(userId, {
      conversationId,
      name,
      mime,
      size: data.length,
      sha256: createHash("sha256").update(data).digest("hex"),
    });
    await files.putChunk(userId, id, 0, data);
    if (complete) await files.complete(userId, id);
    return id;
  }

  it("advertises CROSS_HOST_FORWARD_CAPABILITY in SERVER_CAPABILITIES", () => {
    expect(SERVER_CAPABILITIES).toContain(CROSS_HOST_FORWARD_CAPABILITY);
  });

  it("creates a user-authored cross-Host forwarded message, sanitizes cards, verifies attachments, and deduplicates", async () => {
    const fileId = await upload(topic, "brief.txt", "text/plain", "cross-host payload\nhello");
    const imageId = await upload(topic, "diagram.png", "image/png", "PNGDATA");
    const blocks: Block[] = [
      { type: "text", text: "Shared notes from Host A" },
      { type: "file", attachmentId: fileId, name: "forged-name.txt", mime: "application/evil", size: 999999 },
      {
        type: "card",
        title: "Approval Card",
        elements: [
          { type: "image", attachmentId: imageId },
          { type: "button", text: "Run", actionId: "exec_cmd", value: { cmd: "rm" } },
          { type: "input", name: "field" },
        ],
        extra: {
          nativeRunPlan: { version: 1, runId: "r1", revision: 1, seq: 1, items: [{ content: "hidden", status: "completed" }] },
          keepNote: "ok",
        },
      },
      { type: "steering", botId: "alpha", targetId: "t1", outcome: "accepted" },
    ];
    const input = {
      clientMsgId: "xfwd_1",
      blocks,
      forwardedFrom: {
        messageId: "msg_source_1",
        conversationId: "conv_source_1",
        conversationTitle: "Alpha Notes",
        authorName: "Alpha Bot",
        createdAt: 1_700_000_000_000,
        sourceHostName: "Host Alpha",
        sourceHostId: "hub_0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      },
      mentions: ["beta"],
    };

    const results = await Promise.all(Array.from({ length: 5 }, () => files.forwardCrossHost("owner", topic, input)));
    expect(results.filter((r) => !r.duplicate)).toHaveLength(1);
    const copied = results[0]!.message;

    expect(copied.authorType).toBe("user");
    expect(copied.authorId).toBe("owner");
    expect(copied.botSource).toBeUndefined();
    expect(copied.groupDiscussion).toBeUndefined();
    expect(copied.mentions).toEqual(["beta"]);
    expect(copied.groupRecipientKeys).toEqual(["local:beta"]);
    expect(copied.forwardedFrom).toEqual({
      ...input.forwardedFrom,
      crossHost: true,
    });

    // Server normalizes file block metadata from verified DB attachment row and strips card actions/steering/plan.
    const fileBlock = copied.blocks.find((b) => b.type === "file")!;
    expect(fileBlock).toMatchObject({ attachmentId: fileId, name: "brief.txt", mime: "text/plain", size: Buffer.byteLength("cross-host payload\nhello") });
    expect(copied.blocks.some((b) => b.type === "steering")).toBe(false);
    expect(JSON.stringify(copied.blocks)).not.toContain("exec_cmd");
    expect(JSON.stringify(copied.blocks)).not.toContain("nativeRunPlan");
    expect(JSON.stringify(copied.blocks)).toContain('"disabled":true');
    expect(JSON.stringify(copied.blocks)).toContain('"keepNote":"ok"');
    expect(await store.pendingForBot("beta")).toHaveLength(1);
    expect(await store.pendingForBot("gamma")).toHaveLength(0);

    // Deduplicates cleanly across Hub restart.
    await store.db.close();
    store = await HubStore.open(root);
    files = new HubAttachments(store, root);
    const replayed = await files.forwardCrossHost("owner", topic, input);
    expect(replayed).toEqual({ message: copied, duplicate: true });

    // Conflicting clientMsgId payload or mention list is rejected with 409.
    await expect(files.forwardCrossHost("owner", topic, { ...input, mentions: ["gamma"] })).rejects.toMatchObject({ code: "idempotency_conflict", status: 409 });
    await expect(files.forwardCrossHost("owner", target, input)).rejects.toMatchObject({ code: "idempotency_conflict", status: 409 });
    // Same-Host forwardMessage also refuses to collide with a cross-Host clientMsgId.
    const localMsg = await store.sendMessage("owner", { conversationId: target, clientMsgId: "local_src", text: "local", attachments: [] });
    await expect(files.forward("owner", { v: 1, type: "message.forward", conversationId: topic, sourceMessageId: localMsg.message.id, clientMsgId: "xfwd_1" })).rejects.toMatchObject({ code: "idempotency_conflict", status: 409 });
  });

  it("enforces attachment ownership, target conversation scope, blob integrity, archive state, and group discussion rules", async () => {
    const memberFile = await upload(target, "other.txt", "text/plain", "secret", "member");
    const otherConvFile = await upload(topic, "topic.txt", "text/plain", "topic bytes", "owner");
    const base = {
      clientMsgId: "xfwd_sec_1",
      forwardedFrom: { messageId: "m1", conversationId: "c1", conversationTitle: "Src", authorName: "User", createdAt: 1_700_000_000_000 },
    };

    // Cannot reference another user's attachment or an attachment uploaded to a different conversation.
    await expect(files.forwardCrossHost("owner", target, { ...base, blocks: [{ type: "file", attachmentId: memberFile, name: "other.txt", mime: "text/plain", size: 6 }] })).rejects.toMatchObject({ code: "attachment_not_found", status: 404 });
    await expect(files.forwardCrossHost("owner", target, { ...base, clientMsgId: "xfwd_sec_2", blocks: [{ type: "file", attachmentId: otherConvFile, name: "topic.txt", mime: "text/plain", size: 11 }] })).rejects.toMatchObject({ code: "attachment_not_found", status: 404 });

    // Truncated blob on disk fails closed with 410 attachment_unavailable.
    const damaged = await upload(target, "damaged.txt", "text/plain", "complete bytes");
    await writeFile(path.join(files.directory, `${damaged}.blob`), "short");
    await expect(files.forwardCrossHost("owner", target, { ...base, clientMsgId: "xfwd_sec_3", blocks: [{ type: "file", attachmentId: damaged, name: "damaged.txt", mime: "text/plain", size: 14 }] })).rejects.toMatchObject({ code: "attachment_unavailable", status: 410 });

    // Forbidden mention rejected.
    await expect(files.forwardCrossHost("owner", target, { ...base, clientMsgId: "xfwd_sec_4", blocks: [{ type: "text", text: "hi" }], mentions: ["gamma"] })).rejects.toMatchObject({ code: "mention_forbidden", status: 403 });

    // Sequential group discussion rejects multiple mentions.
    const settings = await store.groupSettings("owner", group);
    await store.updateGroup("owner", group, {
      title: "Project Group",
      expectedTitle: "Project Group",
      botIds: ["beta", "gamma"],
      expectedBotIds: ["beta", "gamma"],
      expectedRevision: settings.revision,
      policy: { mode: "sequential", botOrder: ["beta", "gamma"], maxRounds: 3 },
    });
    await expect(files.forwardCrossHost("owner", topic, { ...base, clientMsgId: "xfwd_sec_5", blocks: [{ type: "text", text: "hi" }], mentions: ["beta", "gamma"] })).rejects.toMatchObject({ code: "group_discussion_start_required", status: 409 });

    // Archived parent group rejects forward.
    await store.updateConversation("owner", group, { archived: true });
    await expect(files.forwardCrossHost("owner", topic, { ...base, clientMsgId: "xfwd_sec_6", blocks: [{ type: "text", text: "hi" }] })).rejects.toMatchObject({ code: "conversation_archived", status: 409 });
  });

  it("discards unreferenced complete or incomplete uploads while preserving committed message attachments", async () => {
    const incomplete = await upload(target, "partial.bin", "application/octet-stream", "partial", "owner", false);
    const orphan = await upload(target, "orphan.txt", "text/plain", "orphan bytes", "owner", true);
    const committed = await upload(target, "kept.txt", "text/plain", "kept bytes", "owner", true);

    await files.forwardCrossHost("owner", target, {
      clientMsgId: "xfwd_keep",
      blocks: [{ type: "file", attachmentId: committed, name: "kept.txt", mime: "text/plain", size: 10 }],
      forwardedFrom: { messageId: "m1", conversationId: "c1", conversationTitle: "Src", authorName: "A", createdAt: 1_700_000_000_000 },
    });

    // Non-owner cannot discard owner's upload.
    expect(await files.discardUnreferenced("member", orphan)).toEqual({ discarded: false });
    // Committed attachment is NEVER deleted.
    expect(await files.discardUnreferenced("owner", committed)).toEqual({ discarded: false });
    expect(await readFile((await files.download({ userId: "owner" }, committed)).path, "utf8")).toBe("kept bytes");

    // Unreferenced complete and incomplete uploads are cleanly deleted from DB and disk.
    expect(await files.discardUnreferenced("owner", orphan)).toEqual({ discarded: true });
    expect(await files.discardUnreferenced("owner", incomplete)).toEqual({ discarded: true });
    await expect(files.download({ userId: "owner" }, orphan)).rejects.toThrow("attachment_not_found");
    const diskFiles = await readdir(files.directory);
    expect(diskFiles.some((name) => name.startsWith(orphan) || name.startsWith(incomplete))).toBe(false);
    expect(diskFiles).toContain(`${committed}.blob`);
  });

  it("exposes cross-Host forward and upload cleanup over authenticated HubServer HTTP routes", async () => {
    const serverDir = await mkdtemp(path.join(os.tmpdir(), "hub-cross-http-"));
    const hub = await HubServer.start({ stateDir: serverDir });
    try {
      await hub.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES('beta','Beta','fixture')");
      const conv = await hub.store.createConversation("owner", ["beta"], "Inbox", "inbox");
      const device = testDevice("dev_cross_http", "Test client");
      await bootstrapTrusted(hub.auth, deviceFields(device));
      const { token } = await loginFor(hub.auth, device);
      const bytes = Buffer.from("hello over http");
      const sha = createHash("sha256").update(bytes).digest("hex");

      const initRes = await fetch(`${hub.url}/api/uploads`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId: conv.id, name: "note.txt", mime: "text/plain", size: bytes.length, sha256: sha }),
      });
      expect(initRes.status).toBe(201);
      const { id: attId } = (await initRes.json()) as { id: string };

      expect((await fetch(`${hub.url}/api/uploads/${attId}/0`, { method: "PUT", headers: { Authorization: `Bearer ${token}` }, body: bytes })).status).toBe(200);
      expect((await fetch(`${hub.url}/api/uploads/${attId}/complete`, { method: "POST", headers: { Authorization: `Bearer ${token}` } })).status).toBe(200);

      // Upload a second file that will be abandoned and discarded via DELETE /api/uploads/:id.
      const extraBytes = Buffer.from("abandoned");
      const extraRes = await fetch(`${hub.url}/api/uploads`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId: conv.id, name: "drop.txt", mime: "text/plain", size: extraBytes.length, sha256: createHash("sha256").update(extraBytes).digest("hex") }),
      });
      const { id: dropId } = (await extraRes.json()) as { id: string };
      const delRes = await fetch(`${hub.url}/api/uploads/${dropId}`, { method: "DELETE", headers: { Authorization: `Bearer ${token}` } });
      expect(delRes.status).toBe(200);
      expect(await delRes.json()).toEqual({ discarded: true });

      const body = JSON.stringify({
        clientMsgId: "http_xfwd_1",
        blocks: [{ type: "text", text: "From remote" }, { type: "file", attachmentId: attId, name: "note.txt", mime: "text/plain", size: bytes.length }],
        forwardedFrom: { messageId: "src_1", conversationId: "src_conv", conversationTitle: "Alpha", authorName: "Alice", createdAt: 1_700_000_000_000, sourceHostName: "Host Alpha" },
        mentions: ["beta"],
      });
      const first = await fetch(`${hub.url}/api/conversations/${conv.id}/forward-cross-host`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body,
      });
      expect(first.status).toBe(201);
      const firstJson = (await first.json()) as { message: { id: string }; duplicate: boolean };
      expect(firstJson.duplicate).toBe(false);

      const retry = await fetch(`${hub.url}/api/conversations/${conv.id}/forward-cross-host`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body,
      });
      expect(retry.status).toBe(200);
      const retryJson = (await retry.json()) as { message: { id: string }; duplicate: boolean };
      expect(retryJson.duplicate).toBe(true);
      expect(retryJson.message.id).toBe(firstJson.message.id);
    } finally {
      await hub.close();
      await rm(serverDir, { recursive: true, force: true });
    }
  });
});

describe("client cross-Host forwarding helpers", () => {
  it("reports availability accurately for current, online capable, offline, and legacy Hosts", () => {
    const conn = { isClosed: false, isReadOnly: false } as any;
    expect(crossHostTargetUnavailableReason({ currentHost: true, connection: conn }, { status: "offline", crossHostForwardAvailable: false })).toBe("");
    expect(crossHostTargetUnavailableReason({ currentHost: false, connection: conn }, { status: "online", crossHostForwardAvailable: true })).toBe("");
    expect(crossHostTargetUnavailableReason({ currentHost: false, connection: conn }, { status: "offline", crossHostForwardAvailable: true })).toContain("未连接");
    expect(crossHostTargetUnavailableReason({ currentHost: false, connection: conn }, { status: "online", crossHostForwardAvailable: false })).toContain("更新主机");
  });

  it("collects surviving attachment descriptors and normalizes filenames/MIME types", () => {
    const descriptors = collectForwardAttachmentDescriptors([
      { type: "text", text: "hi" },
      { type: "file", attachmentId: "att_file", name: "spec.pdf", mime: "application/pdf", size: 10 },
      { type: "image", attachmentId: "att_img", title: "chart.png" },
      { type: "audio", attachmentId: "att_aud", name: "voice.ogg", recording: true },
      { type: "card", elements: [{ type: "image", attachmentId: "att_card_img" }] },
    ], { url: "https://example.com", title: "Example", imageAttachmentId: "att_prev" });
    expect(descriptors.map((d) => `${d.kind}:${d.id}`)).toEqual([
      "file:att_file",
      "image:att_img",
      "audio:att_aud",
      "image:att_card_img",
      "preview:att_prev",
    ]);
    expect(descriptors[2]?.recording).toBe(true);
    expect(normalizeUploadMime("image/png; charset=utf-8")).toBe("image/png");
    expect(normalizeUploadMime("invalid mime", "text/plain")).toBe("text/plain");
    expect(safeForwardFilename("../bad/name.txt", "file_1", "text/plain")).toBe(".._bad_name.txt");
    expect(safeForwardFilename("..", "image_1", "image/png")).toBe("image_1.png");
  });
});
