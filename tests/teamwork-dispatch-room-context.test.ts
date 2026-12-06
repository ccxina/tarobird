import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { blocksText, type Message } from "../src/client-protocol/index.js";
import type { TeamworkTurn } from "../src/client-protocol/teamwork-turn.js";
import { unreadRoomContext } from "../src/hub/group-room-context.js";
import { readGroupWorkItems } from "../src/hub/group-work-items.js";
import { HubServer } from "../src/hub/server.js";
import { bootstrapTrusted, deviceFields, loginFor, testDevice } from "./helpers/pairing-invite.js";

// An App Team work dispatch waits for the selected Bot's background answer,
// but in a group it is otherwise an ordinary owner post: other members read it
// as room context and it can start an @ handoff. The Hub runner's own turns
// (auto_resolve) stay outside the room.

const MODES = ["mentions", "designated", "parallel", "sequential", "independent"] as const;
type Mode = typeof MODES[number];
type Place = "group" | "topic";

let root: string; let hub: HubServer; let token: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "teamwork-dispatch-room-"));
  hub = await HubServer.start({ stateDir: path.join(root, "hub") });
  await hub.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES('alpha','Alpha','fixture'),('beta','Beta','fixture')");
  const owner = testDevice("tw_room_owner");
  await bootstrapTrusted(hub.auth, deviceFields(owner));
  token = (await loginFor(hub.auth, owner)).token;
});
afterEach(async () => {
  await hub.close();
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
});

async function room(mode: Mode, place: Place, name: string) {
  const group = await hub.store.createConversation("owner", ["alpha", "beta"], name, `${name}_group`, { type: "group" });
  await hub.store.db.run("INSERT INTO group_discussion_settings(group_id,mode,order_json,max_rounds,updated_by,updated_at) VALUES(?,?,?,?,?,?)",
    [group.id, mode, JSON.stringify(["alpha", "beta"]), 2, "owner", 1]);
  if (mode === "designated") await hub.store.db.run("INSERT INTO group_designated_member(group_id,member_key) VALUES(?,?)", [group.id, "local:beta"]);
  const conversation = place === "topic"
    ? await hub.store.createConversation("owner", [], `${name} topic`, `${name}_topic`, { parentId: group.id })
    : group;
  return { group, conversation };
}

async function dispatch(conversationId: string, clientMsgId: string, text: string): Promise<Message> {
  const response = await fetch(`${hub.url}/api/teamworks/dispatch`, {
    method: "POST", headers: { Authorization: `Bearer ${token}` },
    body: JSON.stringify({ conversationId, clientMsgId, targetBot: "alpha", text, attachments: [] }),
  });
  expect(response.status).toBe(200);
  const { messageId } = await response.json() as { messageId: string };
  return (await hub.store.snapshot("owner", conversationId)).messages.find(message => message.id === messageId)!;
}
const post = async (conversationId: string, clientMsgId: string, text: string, mentions: string[], teamworkTurn?: TeamworkTurn) =>
  (await hub.store.sendMessage("owner", { conversationId, clientMsgId, text, attachments: [], mentions, ...(teamworkTurn ? { teamworkTurn } : {}) })).message;
const roomRows = async (id: string) => ({
  room: !!await hub.store.db.get("SELECT 1 FROM group_room_posts WHERE message_id=?", [id]),
  contextOnly: !!await hub.store.db.get("SELECT 1 FROM group_context_only_posts WHERE message_id=?", [id]),
});
const recipients = async (id: string) =>
  (await hub.store.db.all<{ bot_id: string }>("SELECT bot_id FROM deliveries WHERE message_id=? ORDER BY bot_id", [id])).map(row => row.bot_id);
const betaReads = async (conversationId: string, sourceId: string) =>
  (await unreadRoomContext(hub.store.db, conversationId, "owner", sourceId,
    { kind: "local", botId: "beta", memberKey: "local:beta", sessionId: conversationId } as never, 0)).map(line => line.text);
const workTitles = async (groupId: string) =>
  (await readGroupWorkItems(hub.store, "owner", groupId, {})).sections.flatMap(section => section.items.map(item => ("title" in item ? item.title : "") as string));

it.each(MODES.flatMap(mode => (["group", "topic"] as const).map(place => [mode, place] as const)))(
  "records an App dispatch like an ordinary post and keeps Hub runner turns out (%s %s)", async (mode, place) => {
    const { group, conversation } = await room(mode, place, "room");
    const plain = await post(conversation.id, "plain_alpha", "PLAIN ordinary post to alpha", ["alpha"]);
    const sent = await dispatch(conversation.id, "tw_dispatch_alpha", "TEAMWORK dispatch to alpha");
    const runner = await post(conversation.id, "runner_alpha", "RUNNER auto resolve turn", ["alpha"],
      { runId: "run_1", nodeId: "node_1", goal: "Fixture", policy: "auto_resolve" });
    const next = await post(conversation.id, "plain_beta", "NEXT ordinary post to beta", ["beta"]);

    // Visible to the owner as an ordinary message in this conversation only.
    expect(blocksText(sent.blocks)).toContain("TEAMWORK dispatch to alpha");
    expect(sent).not.toHaveProperty("teamworkBackground");
    expect(sent).not.toHaveProperty("teamworkTurn");
    if (place === "topic") expect((await hub.store.snapshot("owner", group.id)).messages.map(message => message.id)).not.toContain(sent.id);

    // Room bookkeeping matches the ordinary post; the runner turn stays out.
    expect(await roomRows(sent.id)).toEqual(await roomRows(plain.id));
    expect(await roomRows(runner.id)).toEqual({ room: false, contextOnly: false });

    // Only the selected Bot receives it, and only that delivery waits for background work.
    expect(await recipients(sent.id)).toEqual(["alpha"]);
    expect(await recipients(plain.id)).toEqual(["alpha"]);
    expect(await hub.store.workerDeliveryMessage("beta", sent)).not.toHaveProperty("teamworkBackground");
    await hub.store.db.run("UPDATE deliveries SET dispatched=1 WHERE message_id IN (?,?,?)", [sent.id, plain.id, runner.id]);
    expect(await hub.store.workerDeliveryMessage("alpha", sent)).toMatchObject({ id: sent.id, teamworkBackground: true });
    expect(await hub.store.workerDeliveryMessage("alpha", sent)).not.toHaveProperty("teamworkTurn");
    expect(await hub.store.workerDeliveryMessage("alpha", plain)).not.toHaveProperty("teamworkBackground");
    const runnerDelivery = await hub.store.workerDeliveryMessage("alpha", runner);
    expect(runnerDelivery).toMatchObject({ teamworkTurn: { policy: "auto_resolve" } });
    expect(runnerDelivery).not.toHaveProperty("teamworkBackground");

    // Another member reads the dispatch exactly where it reads the ordinary post.
    const reads = await betaReads(conversation.id, next.id);
    expect(reads.includes("TEAMWORK dispatch to alpha")).toBe(reads.includes("PLAIN ordinary post to alpha"));
    expect(reads).not.toContain("RUNNER auto resolve turn");
    const titles = await workTitles(group.id);
    expect(titles.includes("TEAMWORK dispatch to alpha")).toBe(titles.includes("PLAIN ordinary post to alpha"));
    expect(titles).not.toContain("RUNNER auto resolve turn");
    if (mode === "mentions" || mode === "parallel") {
      expect(reads).toContain("TEAMWORK dispatch to alpha");
      expect(titles).toContain("TEAMWORK dispatch to alpha");
    }

    // Unrelated rooms with the same members do not see it.
    const other = await room(mode, place, "other");
    const elsewhere = await post(other.conversation.id, "other_beta", "OTHER ordinary post to beta", ["beta"]);
    expect(await betaReads(other.conversation.id, elsewhere.id)).not.toContain("TEAMWORK dispatch to alpha");
  });

it.each(MODES.flatMap(mode => (["group", "topic"] as const).map(place => [mode, place] as const)))(
  "lets the dispatched Bot hand off with @ exactly like an ordinary post (%s %s)", async (mode, place) => {
    const handedOff = async (name: string, kind: "plain" | "dispatch") => {
      const { conversation } = await room(mode, place, name);
      const rootMessage = kind === "dispatch"
        ? await dispatch(conversation.id, `${name}_root`, "Draft the result")
        : await post(conversation.id, `${name}_root`, "Draft the result", ["alpha"]);
      await hub.store.publishBotMessage("alpha", { conversationId: conversation.id, replyTo: rootMessage.id,
        blocks: [{ type: "text", text: "@Beta Please review this result." }], status: "complete" });
      await hub.store.acknowledgeDelivery("alpha", rootMessage.id);
      await hub.groupHandoffs.localTurnSettled("alpha", rootMessage.id, { outcome: "completed" });
      return (await hub.store.pendingForBot("beta")).filter(message => message.conversationId === conversation.id && message.authorType === "system").length;
    };
    const ordinary = await handedOff("plainroom", "plain");
    expect(await handedOff("dispatchroom", "dispatch")).toBe(ordinary);
    if (mode === "mentions") expect(ordinary).toBe(1);
  });

it("keeps a direct-chat dispatch out of every room table", async () => {
  const direct = await hub.store.createConversation("owner", ["alpha"], "Direct", "direct_fixture");
  const sent = await dispatch(direct.id, "tw_direct", "Direct dispatch");
  expect(await roomRows(sent.id)).toEqual({ room: false, contextOnly: false });
  expect(await recipients(sent.id)).toEqual(["alpha"]);
});
