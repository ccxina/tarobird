import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createCoreServiceRuntime } from "../src/core/runtime.js";
import type { GatewayChannel } from "../src/gateway/channel.js";
import { attachGateway } from "../src/gateway/service.js";
import { hashSecret } from "../src/hub/auth.js";
import { unreadRoomContext } from "../src/hub/group-room-context.js";
import { readGroupWorkItems } from "../src/hub/group-work-items.js";
import { HubServer } from "../src/hub/server.js";
import { bootstrapTrusted, deviceFields, loginFor, testDevice } from "./helpers/pairing-invite.js";

// Unreleased #619 builds kept the App background wait in teamwork_context_json
// as {"policy":"client_background"}, before teamwork_background existed. A Hub
// upgraded with such an undelivered dispatch must deliver it and read it like
// an ordinary post, and must leave every other row as it was.

const LEGACY = '{"policy":"client_background"}';
const secret = "teamwork-background-migration-secret-AAAAAAAAAAAAAAAA";
let root: string; let hub: HubServer | undefined; let gateway: GatewayChannel | undefined;
beforeEach(async () => { root = await mkdtemp(path.join(os.tmpdir(), "teamwork-background-migration-")); });
afterEach(async () => {
  await gateway?.disconnect(); gateway = undefined;
  await hub?.close(); hub = undefined;
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
});
const open = async () => { hub = await HubServer.start({ stateDir: path.join(root, "hub") }); return hub; };
const login = async (server: HubServer, id: string) => {
  const device = testDevice(id);
  await bootstrapTrusted(server.auth, deviceFields(device));
  return (await loginFor(server.auth, device)).token;
};
const dispatch = (server: HubServer, token: string, conversationId: string, clientMsgId: string, text: string) =>
  fetch(`${server.url}/api/teamworks/dispatch`, { method: "POST", headers: { Authorization: `Bearer ${token}` },
    body: JSON.stringify({ conversationId, clientMsgId, targetBot: "alpha", text, attachments: [] }) });

/** Writes the same rows an intermediate build would leave behind. */
async function legacyHub() {
  const server = await open();
  await server.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES('alpha','Alpha',?),('beta','Beta',?)", [hashSecret(secret), hashSecret(secret)]);
  const token = await login(server, "migration_owner");
  const group = await server.store.createConversation("owner", ["alpha", "beta"], "Room", "migration_group", { type: "group" });
  const direct = await server.store.createConversation("owner", ["alpha"], "Direct", "migration_direct");
  const post = async (conversationId: string, clientMsgId: string, text: string, mentions: string[], runner = false) =>
    (await server.store.sendMessage("owner", { conversationId, clientMsgId, text, attachments: [], mentions,
      ...(runner ? { teamworkTurn: { runId: "run_fixture", nodeId: "node_fixture", goal: "Fixture", policy: "auto_resolve" as const } } : {}) })).message.id;
  const sent = async (conversationId: string, clientMsgId: string, text: string) =>
    (await (await dispatch(server, token, conversationId, clientMsgId, text)).json() as { messageId: string }).messageId;
  const ids = {
    plain: await post(group.id, "plain_alpha", "PLAIN post to alpha", ["alpha"]),
    group: await sent(group.id, "tw_group", "DISPATCH in group"),
    direct: await sent(direct.id, "tw_direct", "DISPATCH in direct"),
    runner: await post(group.id, "runner_alpha", "RUNNER auto resolve", ["alpha"], true),
    next: await post(group.id, "plain_beta", "NEXT post to beta", ["beta"]),
  };
  await server.store.db.exec(`UPDATE messages SET teamwork_context_json='${LEGACY}' WHERE teamwork_background=1;
    ALTER TABLE messages DROP COLUMN teamwork_background;
    DELETE FROM meta WHERE key='teamwork_background_v1';`);
  const before = await server.store.db.all<Record<string, unknown>>("SELECT * FROM messages ORDER BY id");
  await server.close(); hub = undefined;
  return { group, direct, ids, before };
}
const rows = async (server: HubServer) => server.store.db.all<Record<string, unknown>>("SELECT * FROM messages ORDER BY id");

it("moves only the intermediate value, once, and delivers every queued input in order", async () => {
  const { group, ids, before } = await legacyHub();
  expect(before.filter(row => row.teamwork_context_json === LEGACY).map(row => row.id).sort()).toEqual([ids.group, ids.direct].sort());
  const server = await open();
  const after = await rows(server);
  for (const row of after) {
    const old = before.find(entry => entry.id === row.id)!;
    if (row.id === ids.group || row.id === ids.direct) {
      expect(row).toEqual({ ...old, teamwork_context_json: null, teamwork_background: 1 });
    } else {
      // Ordinary posts and Hub runner turns are byte-for-byte unchanged.
      expect(row).toEqual({ ...old, teamwork_background: null });
    }
  }
  expect(JSON.parse(String(after.find(row => row.id === ids.runner)!.teamwork_context_json))).toMatchObject({ policy: "auto_resolve" });
  await server.close(); hub = undefined;
  const reopened = await open();
  expect(await rows(reopened)).toEqual(after);

  const reads: Array<{ id: string; background?: true; policy?: string }> = [];
  const read = reopened.store.workerDeliveryMessage.bind(reopened.store);
  vi.spyOn(reopened.store, "workerDeliveryMessage").mockImplementation(async (botId, message) => {
    const out = await read(botId, message);
    reads.push({ id: message.id, ...(out.teamworkBackground ? { background: true as const } : {}), ...(out.teamworkTurn ? { policy: out.teamworkTurn.policy } : {}) });
    return out;
  });
  const delivered: string[] = [];
  const stateDir = path.join(root, "instance");
  await mkdir(stateDir, { recursive: true });
  await writeFile(path.join(stateDir, "config.json"), JSON.stringify({ engine: "codex", locale: "en" }));
  gateway = await attachGateway({ stateDir, botId: "alpha", secret, engine: "codex", url: reopened.instanceUrl.replace("http", "ws") + "/instance",
    runtime: createCoreServiceRuntime(), bridge: { handleAuthorizedMessage: async input => { delivered.push(input.text); return { text: "Done." }; } } });
  await vi.waitFor(async () => expect(await reopened.store.pendingForBot("alpha")).toEqual([]), { timeout: 10_000, interval: 50 });
  // Each input is read once; the room keeps its own order.
  expect(reads).toHaveLength(4);
  expect(reads).toEqual(expect.arrayContaining([{ id: ids.plain }, { id: ids.group, background: true }, { id: ids.direct, background: true }, { id: ids.runner, policy: "auto_resolve" }]));
  expect(reads.filter(entry => entry.id !== ids.direct).map(entry => entry.id)).toEqual([ids.plain, ids.group, ids.runner]);
  // A group input may quote earlier room posts before its own text.
  for (const text of ["PLAIN post to alpha", "DISPATCH in group", "DISPATCH in direct", "RUNNER auto resolve"]) {
    expect(delivered.filter(input => input === text || input.endsWith(`\n\n${text}`))).toHaveLength(1);
  }
  expect(delivered).toHaveLength(4);

  const context = (await unreadRoomContext(reopened.store.db, group.id, "owner", ids.next,
    { kind: "local", botId: "beta", memberKey: "local:beta", sessionId: group.id } as never, 0)).map(line => line.text);
  expect(context).toContain("DISPATCH in group");
  expect(context).not.toContain("RUNNER auto resolve");
  const titles = (await readGroupWorkItems(reopened.store, "owner", group.id, {})).sections.flatMap(section => section.items.map(item => ("title" in item ? item.title : "") as string));
  expect(titles).toContain("DISPATCH in group");
  expect(titles).not.toContain("RUNNER auto resolve");
});

it("keeps the App receipt and the @ handoff of an upgraded dispatch", async () => {
  const { group, ids } = await legacyHub();
  const server = await open();
  const token = await login(server, "migration_owner_again");
  const replay = await dispatch(server, token, group.id, "tw_group", "DISPATCH in group");
  expect(replay.status).toBe(200);
  expect(await replay.json()).toEqual({ messageId: ids.group });
  await server.store.publishBotMessage("alpha", { conversationId: group.id, replyTo: ids.group,
    blocks: [{ type: "text", text: "@Beta Please review this result." }], status: "complete" });
  await server.store.acknowledgeDelivery("alpha", ids.group);
  await server.groupHandoffs.localTurnSettled("alpha", ids.group, { outcome: "completed" });
  expect((await server.store.pendingForBot("beta")).filter(message => message.authorType === "system")).toMatchObject([{ mentions: ["beta"] }]);
});
