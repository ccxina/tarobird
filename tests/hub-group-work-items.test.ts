import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { GROUP_WORK_ITEM_PAGE_SIZE } from "../src/client-protocol/group-work-items.js";
import { readGroupWorkItems } from "../src/hub/group-work-items.js";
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
    await item("unrelated", other.id, "a", "queued");
    await item("private", privateTopic.id, "a", "queued");
    await item("removed", topic.id, "a", "done");
    await store.db.run("INSERT INTO dispatch_ticket_removals VALUES('removed',1)");
    await item("closed", topic.id, "b", "cancelled");
    for (let i = 0; i < GROUP_WORK_ITEM_PAGE_SIZE + 1; i++) await item(`planned_${i}`, topic.id, "a", "queued");

    const read = (query: unknown = {}) => readGroupWorkItems(store, "owner", group.id, query);
    const view = await read();
    expect(view.members.map(member => member.id).sort()).toEqual(["a", "b"]);
    expect(view.sections.map(section => [section.phase, section.total])).toEqual([["running", 2], ["planned", 21], ["closed", 1]]);
    expect(view.sections[0]?.items).toEqual([
      expect.objectContaining({ id: "ready_for_review", conversationId: topic.id, dispatcherBotId: "b" }),
      expect.objectContaining({ id: "running", waitingFor: "approval", conversationId: group.id }),
    ]);
    expect(view.sections[2]?.items.map(row => row.id)).toEqual(["closed"]);
    const next = await read({ planned: "1", memberId: "a" });
    expect(next.sections[1]?.items.map(row => row.id)).toEqual(["planned_0"]);
    expect(view.sections[1]?.items.some(row => row.id === "planned_0")).toBe(false);
    expect(next.sections[2]?.total).toBe(0);
    expect(next.members).toEqual(view.members);
    await expect(readGroupWorkItems(store, "member", group.id, {})).rejects.toMatchObject({ status: 403 });
    await expect(readGroupWorkItems(store, "another_owner", group.id, {})).rejects.toMatchObject({ status: 403 });
    await expect(readGroupWorkItems(store, "owner", topic.id, {})).rejects.toMatchObject({ status: 400 });
  } finally {
    await store.db.close();
    await rm(root, { recursive: true, force: true });
  }
});
