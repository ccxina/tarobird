import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CHUNK_BYTES, CROSS_HOST_FORWARD_CAPABILITY, SERVER_CAPABILITIES, type Block } from "../src/client-protocol/index.js";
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

  it("replays after preview enrichment and source renames while rejecting changes to the request", async () => {
    const url = "https://example.com/project";
    const input = {
      clientMsgId: "xfwd_preview",
      blocks: [{ type: "text", text: `Read ${url}` }],
      forwardedFrom: { messageId: "m1", conversationId: "c1", conversationTitle: "Original", sourceHostName: "Remote", authorName: "Alice", createdAt: 1_700_000_000_000 },
      mentions: ["beta"],
      previewUrl: url,
    };
    const original = await files.forwardCrossHost("owner", target, input);
    await store.setLinkPreview(original.message.id, { url, status: "ready", title: "Project", siteName: "Example" });
    await store.db.close();
    store = await HubStore.open(root);
    files = new HubAttachments(store, root);
    const replay = { ...input, forwardedFrom: { ...input.forwardedFrom, conversationTitle: "Renamed", sourceHostName: "Other label", authorName: "New name" } };
    expect(await files.forwardCrossHost("owner", target, replay)).toMatchObject({
      duplicate: true, message: { id: original.message.id, linkPreview: { title: "Project" } },
    });
    for (const changed of [{ ...replay, mentions: [] }, { ...replay, blocks: [{ type: "text", text: `Changed ${url}` }] }, { ...replay, previewUrl: null }]) {
      await expect(files.forwardCrossHost("owner", target, changed)).rejects.toMatchObject({ code: "idempotency_conflict" });
    }
    await expect(files.forwardCrossHost("owner", topic, replay)).rejects.toMatchObject({ code: "idempotency_conflict" });
    expect((await store.snapshot("owner", target)).messages).toHaveLength(1);
    expect(await store.pendingForBot("beta")).toHaveLength(1);
  });

  it("binds forwarded previews to visible text or card links and honors a disabled preview", async () => {
    const url = "https://example.com/project";
    const input = {
      clientMsgId: "xfwd_preview_validation",
      forwardedFrom: { messageId: "m1", conversationId: "c1", conversationTitle: "Original", authorName: "Alice", createdAt: 1_700_000_000_000 },
      previewUrl: url,
    };
    const linkPreview = { url, status: "ready", title: "Project", siteName: "Example" };
    await expect(files.forwardCrossHost("owner", target, { ...input, blocks: [{ type: "text", text: "No link" }] }))
      .rejects.toMatchObject({ code: "preview_url_not_in_message" });
    const card = [{ type: "card", elements: [{ type: "markdown", text: `[Read](${url})` }] }];
    await expect(files.forwardCrossHost("owner", target, { ...input, blocks: card, linkPreview: { ...linkPreview, url: "https://example.com/other" } }))
      .rejects.toMatchObject({ code: "link_preview_url_mismatch" });
    expect((await files.forwardCrossHost("owner", target, { ...input, blocks: card, linkPreview })).message.linkPreview).toEqual(linkPreview);
    const disabled = await files.forwardCrossHost("owner", target, { ...input, clientMsgId: "xfwd_preview_disabled", blocks: card, previewUrl: null, linkPreview });
    expect(disabled.message.previewUrl).toBeNull();
    expect(disabled.message.linkPreview).toBeUndefined();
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

  it("cancels one scoped upload without disrupting an identical draft or a concurrent forward", async () => {
    const data = Buffer.alloc(CHUNK_BYTES + 3, 1);
    const input = { conversationId: target, name: "notes.txt", mime: "text/plain", size: data.length, sha256: createHash("sha256").update(data).digest("hex") };
    const create = (clientMsgId?: string) => files.create("owner", input, undefined, clientMsgId ? { conversationId: target, clientMsgId } : undefined);
    const firstChunk = data.subarray(0, CHUNK_BYTES);
    const lastChunk = data.subarray(CHUNK_BYTES);
    const finish = async (id: string) => {
      await files.putChunk("owner", id, 1, lastChunk);
      await files.complete("owner", id);
    };
    const draft = await create();
    await files.putChunk("owner", draft.id, 0, firstChunk);
    await finish(draft.id);
    const [a, b] = await Promise.all([create("xfwd_a"), create("xfwd_b")]);
    expect(new Set([draft.id, a.id, b.id]).size).toBe(3);
    expect(await create()).toEqual(draft);
    expect(await create("xfwd_b")).toEqual(b);

    await files.putChunk("owner", a.id, 0, firstChunk);
    await files.putChunk("owner", b.id, 0, firstChunk);
    expect(await files.cancelCrossHostUploads("member", target, "xfwd_a")).toEqual({ discarded: 0 });
    expect(await files.cancelCrossHostUploads("owner", group, "xfwd_a")).toEqual({ discarded: 0 });
    expect(await files.status("owner", a.id)).toMatchObject({ complete: false, chunks: [0] });

    const [cancelled] = await Promise.all([files.cancelCrossHostUploads("owner", target, "xfwd_a"), finish(b.id)]);
    expect(cancelled).toEqual({ discarded: 1 });
    expect(await files.cancelCrossHostUploads("owner", target, "xfwd_a")).toEqual({ discarded: 0 });
    await expect(files.putChunk("owner", a.id, 1, lastChunk)).rejects.toMatchObject({ code: "upload_not_found" });
    expect((await readdir(files.directory)).some((name) => name.startsWith(a.id))).toBe(false);

    // A restart retains both the resume key and the cancellation fence.
    await store.db.close();
    store = await HubStore.open(root);
    files = new HubAttachments(store, root);
    await expect(create("xfwd_a")).rejects.toMatchObject({ code: "forward_cancelled" });
    expect(await create("xfwd_b")).toEqual(b);
    const sent = await store.sendMessage("owner", { conversationId: target, clientMsgId: "draft", text: "Draft", attachments: [draft.id] });
    const forward = {
      clientMsgId: "xfwd_b",
      blocks: [{ type: "file", attachmentId: b.id, name: input.name, mime: input.mime, size: input.size }],
      forwardedFrom: { messageId: "m1", conversationId: "c1", conversationTitle: "Src", authorName: "A", createdAt: 1_700_000_000_000 },
    };
    expect(sent.message.blocks).toContainEqual(expect.objectContaining({ attachmentId: draft.id }));
    await expect(files.forwardCrossHost("owner", target, { ...forward, clientMsgId: "xfwd_c" })).rejects.toMatchObject({ code: "attachment_not_found" });
    const committed = await files.forwardCrossHost("owner", target, forward);
    expect(await files.cancelCrossHostUploads("owner", target, "xfwd_b")).toEqual({ discarded: 0 });
    expect(await files.forwardCrossHost("owner", target, forward)).toEqual({ ...committed, duplicate: true });
    expect(await readFile((await files.download({ userId: "owner" }, b.id)).path)).toEqual(data);
  });

  it("fences an upload init that arrives after cancellation without a known attachment ID", async () => {
    const input = { conversationId: target, name: "late.txt", mime: "text/plain", size: 1, sha256: createHash("sha256").update("x").digest("hex") };
    expect(await files.cancelCrossHostUploads("owner", target, "xfwd_late")).toEqual({ discarded: 0 });
    await expect(files.create("owner", input, undefined, { conversationId: target, clientMsgId: "xfwd_late" })).rejects.toMatchObject({ code: "forward_cancelled" });
    expect(await store.db.all("SELECT id FROM attachments")).toEqual([]);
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

      const forwardRoute = `${hub.url}/api/conversations/${conv.id}/forward-cross-host`;
      const initRes = await fetch(`${forwardRoute}/http_xfwd_1/uploads`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId: conv.id, name: "note.txt", mime: "text/plain", size: bytes.length, sha256: sha }),
      });
      expect(initRes.status).toBe(201);
      const { id: attId } = (await initRes.json()) as { id: string };

      expect((await fetch(`${hub.url}/api/uploads/${attId}/0`, { method: "PUT", headers: { Authorization: `Bearer ${token}` }, body: bytes })).status).toBe(200);
      expect((await fetch(`${hub.url}/api/uploads/${attId}/complete`, { method: "POST", headers: { Authorization: `Bearer ${token}` } })).status).toBe(200);

      // Abandon a different request before sending its first chunk.
      const abandonRoute = `${forwardRoute}/http_xfwd_abandoned/uploads`;
      const extraBytes = Buffer.from("abandoned");
      const extraRes = await fetch(abandonRoute, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId: conv.id, name: "drop.txt", mime: "text/plain", size: extraBytes.length, sha256: createHash("sha256").update(extraBytes).digest("hex") }),
      });
      const { id: dropId } = (await extraRes.json()) as { id: string };
      const oldDelete = await fetch(`${hub.url}/api/uploads/${dropId}`, { method: "DELETE", headers: { Authorization: `Bearer ${token}` } });
      expect(oldDelete.status).toBe(404);
      const delRes = await fetch(abandonRoute, { method: "DELETE", headers: { Authorization: `Bearer ${token}` } });
      expect(delRes.status).toBe(200);
      expect(await delRes.json()).toEqual({ discarded: 1 });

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
