import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { GROUP_WORK_ITEM_PAGE_SIZE } from "../src/client-protocol/group-work-items.js";
import { readGroupWorkItems } from "../src/hub/group-work-items.js";
import { HubServer } from "../src/hub/server.js";
import { HubStore } from "../src/hub/store.js";

test("group work items use ticket origins, enforce conversation membership and page without duplicate tickets", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-group-work-items-"));
  const store = await HubStore.open(root);
  try {
    await store.db.run("INSERT INTO bots(id,name,secret_hash,role) VALUES('a','编辑','fixture','dispatcher'),('b','统筹','fixture','dispatcher')");
    const group = await store.createConversation("owner", ["a", "b"], "协作组", "group", { type: "group" });
    const topic = await store.createConversation("owner", [], "评审", "topic", { parentId: group.id });
    const privateTopic = await store.createConversation("owner", [], "私密话题", "private_topic", { parentId: group.id });
    const other = await store.createConversation("owner", ["a"], "独立对话", "other", { type: "direct" });
    await store.db.run("INSERT INTO users(id,name,role) VALUES('member','访客','member'),('another_owner','其他所有者','owner')");
    await store.db.run("INSERT INTO conversation_members VALUES(?,'user','member',0)", [group.id]);
    await store.db.run("DELETE FROM conversation_members WHERE conversation_id=? AND member_type='user' AND member_id='owner'", [privateTopic.id]);
    let at = 1;
    const item = async (id: string, conversationId: string, botId: string, status: string, attempts = "[]") => {
      const timestamp = at++;
      await store.db.run(
        "INSERT INTO dispatch_tickets(id,dispatcher_bot_id,conversation_id,request_id,title,request,status,attempts_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
        [id, botId, conversationId, id, id, "original", status, attempts, timestamp, timestamp],
      );
    };
    await item("running", group.id, "a", "working", JSON.stringify([{ waitingFor: { kind: "approval" } }]));
    await item("ready_for_review", topic.id, "b", "needs_review");
    await item("unrelated", other.id, "a", "needs_review");
    await item("private", privateTopic.id, "a", "needs_review");
    await item("removed", topic.id, "a", "done");
    await store.db.run("INSERT INTO dispatch_ticket_removals VALUES('removed',1)");
    await item("closed", topic.id, "b", "cancelled");
    for (let i = 0; i < GROUP_WORK_ITEM_PAGE_SIZE + 1; i++) await item(`planned_${i}`, topic.id, "a", "queued");

    const read = (query: unknown = {}) => readGroupWorkItems(store, "owner", group.id, query);
    const view = await read();
    expect(view.members.map(member => member.id).sort()).toEqual(["local:a", "local:b"]);
    expect(view.sections.map(section => [section.phase, section.total])).toEqual([["running", 2], ["planned", 21], ["closed", 1]]);
    expect(view.sections[0]?.items).toEqual([
      expect.objectContaining({ id: "ready_for_review", conversationId: topic.id, memberKey: "local:b" }),
      expect.objectContaining({ id: "running", waitingFor: "approval", conversationId: group.id }),
    ]);
    expect(view.sections[2]?.items.flatMap(row => row.kind === "ticket" ? [row.id] : [])).toEqual(["closed"]);
    const next = await read({ planned: "1", memberId: "local:a" });
    expect(next.sections[1]?.items.flatMap(row => row.kind === "ticket" ? [row.id] : [])).toEqual(["planned_0"]);
    expect(view.sections[1]?.items.some(row => row.kind === "ticket" && row.id === "planned_0")).toBe(false);
    expect(next.sections[2]?.total).toBe(0);
    expect(next.members).toEqual(view.members);
    const attention = await read({ needsYou: "1", memberId: "local:a" });
    expect(attention.needsYou).toBe("1");
    expect(attention.sections.flatMap(lane => lane.items)).toEqual([
      expect.objectContaining({ id: "running", waitingFor: "approval", conversationId: group.id }),
    ]);
    expect((await read({ needsYou: "1" })).sections.flatMap(lane => lane.items).map(item => "id" in item && item.id))
      .toEqual(["ready_for_review", "running"]);
    const member = await readGroupWorkItems(store, "member", group.id, {});
    expect(member.sections.every(section => section.total === 0)).toBe(true);
    const memberAttention = await readGroupWorkItems(store, "member", group.id, { needsYou: "1" });
    expect(memberAttention.sections.every(section => section.total === 0)).toBe(true);
    await expect(readGroupWorkItems(store, "another_owner", group.id, {})).rejects.toMatchObject({ status: 403 });
    await expect(readGroupWorkItems(store, "owner", topic.id, {})).rejects.toMatchObject({ status: 400 });
  } finally {
    await store.db.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("ordinary room work uses frozen recipients and hand-offs with per-reader history visibility", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-ordinary-group-work-items-"));
  const hub = await HubServer.start({ stateDir: path.join(root, "origin") });
  const peer = await HubServer.start({ stateDir: path.join(root, "peer") });
  try {
    const { store } = hub;
    await store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES('a','写作','fixture'),('b','复核','fixture')");
    await peer.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES('a','远端写作','fixture')");
    hub.crossHostGroups.registerPeer({ hostId: "peer", hostName: "制作主机", publicKey: peer.auth.publicKey, url: peer.url });
    peer.crossHostGroups.registerPeer({ hostId: "origin", hostName: "创作主机", publicKey: hub.auth.publicKey, url: hub.url });
    await peer.crossHostGroups.grantPeerBot(hub.auth.publicKey, "a");
    const group = await store.createConversation("owner", ["a", "b"], "协作组", "group", { type: "group" });
    const topic = await store.createConversation("owner", [], "分镜专题", "topic", { parentId: group.id });
    const remote = await hub.crossHostGroups.addMember("owner", group.id, { hostId: "peer", botId: "a" });
    await store.db.run("INSERT INTO users(id,name,role) VALUES('reader','读者','member')");
    await store.db.run("INSERT INTO conversation_members VALUES(?,'user','reader',0)", [group.id]);
    const post = async (conversationId: string, id: string, text: string, mentions: string[] = []) =>
      (await store.sendMessage("owner", { conversationId, clientMsgId: id, text, mentions, attachments: [] })).message;
    const rootRequest = await post(group.id, "root_request", "写发布说明", ["local:a", remote.memberKey]);
    const secretTopic = await post(topic.id, "topic_request", "技术工作区路径", ["local:b"]);
    const chatter = await post(group.id, "chatter", "同意这个讨论方向");
    await store.db.run("UPDATE group_remote_questions SET status='delivered' WHERE source_message_id=? AND member_key=?", [rootRequest.id, remote.memberKey]);
    await store.publishBotMessage("a", {
      conversationId: group.id, replyTo: rootRequest.id, status: "complete",
      blocks: [{ type: "text", text: "初稿已写好。@复核 请核对开场。" }],
    });
    await store.acknowledgeDelivery("a", rootRequest.id, { outcome: "completed" });
    await hub.groupHandoffs.localTurnSettled("a", rootRequest.id, { outcome: "completed" });
    const handoff = (await hub.groupHandoffs.list("owner", group.id)).find(row => row.kind === "asked");
    expect(handoff?.to_key).toBe("local:b");
    const needsAnswer = await post(group.id, "question_request", "核对发布形式", ["local:a"]);
    await store.publishBotMessage("a", { conversationId: group.id, replyTo: needsAnswer.id, status: "complete", blocks: [
      { type: "text", text: "[ask] @复核 有哪些发布形式？\n[FYI] @远端写作 目前在准备发布。" },
    ] });
    await store.acknowledgeDelivery("a", needsAnswer.id, { outcome: "completed" });
    await hub.groupHandoffs.localTurnSettled("a", needsAnswer.id, { outcome: "completed" });
    const question = (await hub.groupHandoffs.list("owner", group.id)).find(row => row.kind === "question");
    expect(question?.to_key).toBe("local:b");
    await store.publishBotMessage("b", { conversationId: group.id, replyTo: question!.line_message_id, status: "complete", blocks: [
      { type: "text", text: "发布形式选图文。" },
    ] });
    await store.acknowledgeDelivery("b", question!.line_message_id, { outcome: "completed" });
    await hub.groupHandoffs.localTurnSettled("b", question!.line_message_id, { outcome: "completed" });
    const history = await hub.groupHandoffs.list("owner", group.id);
    const answer = history.find(row => row.kind === "answer");
    const told = history.find(row => row.kind === "told");
    expect(answer?.to_key).toBe("local:a");
    expect(told?.to_key).toBe(remote.memberKey);

    const roomRows = async (userId: string) => (await readGroupWorkItems(store, userId, group.id, {})).sections
      .flatMap(section => section.items.flatMap(row => row.kind === "room" ? [{ ...row, phase: section.phase }] : []));
    const rows = await roomRows("owner");
    expect(rows.filter(row => row.sourceMessageId === rootRequest.id).map(row => [row.memberKey, row.phase, row.status]).sort()).toEqual([
      ["local:a", "closed", "answered"], [remote.memberKey, "planned", "delivered"],
    ]);
    expect(rows.find(row => row.sourceMessageId === handoff?.line_message_id)).toMatchObject({ memberKey: "local:b", handoffFrom: "写作", phase: "planned" });
    expect(rows.find(row => row.sourceMessageId === question?.line_message_id)).toMatchObject({ handoffKind: "question", status: "answered" });
    expect(rows.find(row => row.sourceMessageId === answer?.line_message_id)).toMatchObject({ handoffKind: "answer", status: "queued" });
    expect(rows.some(row => row.sourceMessageId === told?.line_message_id)).toBe(false);
    expect(rows.some(row => row.sourceMessageId === secretTopic.id)).toBe(true);
    expect(rows.some(row => row.sourceMessageId === chatter.id)).toBe(false);
    expect((await roomRows("reader")).some(row => row.sourceMessageId === secretTopic.id)).toBe(false);

    await store.db.run("UPDATE group_remote_questions SET stopped_unanswered=1 WHERE source_message_id=? AND member_key=?", [rootRequest.id, remote.memberKey]);
    expect((await roomRows("owner")).find(row => row.memberKey === remote.memberKey)).toMatchObject({ phase: "closed", status: "stopped_waiting" });
    await store.db.run("INSERT INTO message_deletions VALUES('reader',?,1)", [rootRequest.id]);
    const hidden = await roomRows("reader");
    expect(hidden.some(row => row.sourceMessageId === rootRequest.id || row.sourceMessageId === handoff?.line_message_id)).toBe(false);
    expect((await roomRows("owner")).some(row => row.sourceMessageId === rootRequest.id)).toBe(true);
  } finally {
    await hub.close();
    await peer.close();
    await rm(root, { recursive: true, force: true });
  }
});
