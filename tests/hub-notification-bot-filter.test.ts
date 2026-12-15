import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { WebSocket } from "ws";
import { afterEach, expect, test, vi } from "vitest";
import {
  botNotificationAllowed,
  legacyNotificationPreferencesSchema,
  notificationOptionsSchema,
  notificationPreferencesSchema,
  type PushPayload,
} from "../src/client-protocol/push.js";
import { HubServer } from "../src/hub/server.js";
import { HubStore } from "../src/hub/store.js";
import { deviceProof, hashSecret } from "../src/hub/auth.js";
import { PushWorker } from "../src/hub/push/worker.js";

const roots: string[] = [];
const temp = async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "notification-bot-filter-"));
  roots.push(root);
  return root;
};
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function pairDevice(hub: HubServer, deviceId: string, name: string, platform: "android" | "macos" = "android") {
  const keys = generateKeyPairSync("ed25519");
  const nonce = randomBytes(32).toString("base64url");
  const publicKey = keys.publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const pair = await hub.auth.pair({ deviceId, name, platform, publicKey }, "local");
  await hub.auth.approve(pair.code, "local-owner");
  const challenge = await hub.auth.challenge(deviceId, deviceId, nonce, "local");
  const token = (
    await hub.auth.authenticate(
      deviceId,
      sign(null, deviceProof(deviceId, challenge.nonce, nonce), keys.privateKey).toString("base64"),
    )
  ).token;
  const api = (route: string, method = "GET", body?: unknown) =>
    fetch(hub.url + route, {
      method,
      headers: { Authorization: `Bearer ${token}` },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  return { deviceId, keys, token, api };
}

async function openDeviceSocket(hub: HubServer, device: Awaited<ReturnType<typeof pairDevice>>) {
  const ws = new WebSocket(hub.url.replace(/^http/, "ws") + "/ws");
  closers.push(async () => {
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close();
  });
  const frames: Array<Record<string, unknown>> = [];
  const clientNonce = randomBytes(32).toString("base64url");
  await new Promise<void>((resolve, reject) => {
    ws.once("error", reject);
    ws.once("open", () => {
      ws.send(JSON.stringify({
        v: 1,
        type: "hello",
        deviceId: device.deviceId,
        protocolVersions: [1],
        capabilities: [],
        cursors: {},
        nonce: clientNonce,
      }));
    });
    ws.on("message", (raw) => {
      const frame = JSON.parse(String(raw)) as Record<string, unknown>;
      frames.push(frame);
      if (frame.type === "challenge") {
        const signature = sign(
          null,
          deviceProof(device.deviceId, String(frame.nonce), clientNonce),
          device.keys.privateKey,
        ).toString("base64");
        ws.send(JSON.stringify({ v: 1, type: "auth", signature }));
      } else if (frame.type === "ready") {
        resolve();
      }
    });
  });
  return { ws, frames };
}

test("GET /api/notifications advertises botFilter and PUT /api/notifications/bots persists, deduplicates, isolates per device, and broadcasts only to the device", async () => {
  const hub = await HubServer.start({ stateDir: await temp() });
  closers.push(() => hub.close());
  const phone = await pairDevice(hub, "phone_1", "Phone 1", "android");
  const laptop = await pairDevice(hub, "laptop_1", "Laptop 1", "macos");
  const phoneSocket = await openDeviceSocket(hub, phone);
  const laptopSocket = await openDeviceSocket(hub, laptop);

  const schemaVersion = await hub.store.db.get<{ value: string }>("SELECT value FROM meta WHERE key='schema_version'");
  expect(schemaVersion?.value).toBe("29");

  const initial = await (await phone.api("/api/notifications")).json() as {
    customization: boolean;
    botFilter: boolean;
    mutedBots: string[];
  };
  expect(initial.customization).toBe(true);
  expect(initial.botFilter).toBe(true);
  expect(initial.mutedBots).toEqual([]);

  // Seed legacy preferences and options to verify PUT /api/notifications/bots leaves them untouched.
  expect((await phone.api("/api/notifications", "PUT", { enabled: true, filesReceived: false, showPreview: false })).status).toBe(200);
  phoneSocket.frames.length = 0;
  laptopSocket.frames.length = 0;

  const put = await phone.api("/api/notifications/bots", "PUT", { mutedBotIds: ["bot_b", "bot_a", "bot_b"] });
  expect(put.status).toBe(200);
  expect(await put.json()).toEqual({ ok: true, mutedBots: ["bot_a", "bot_b"] });

  // Broadcast notifications.changed only to the device that updated its filter.
  await vi.waitFor(() => {
    expect(phoneSocket.frames.some((frame) => frame.type === "notifications.changed")).toBe(true);
  });
  await new Promise((resolve) => setTimeout(resolve, 40));
  expect(laptopSocket.frames.some((frame) => frame.type === "notifications.changed")).toBe(false);

  // Per-device persistence & isolation.
  const phoneState = await (await phone.api("/api/notifications")).json() as { botFilter: boolean; mutedBots: string[] };
  const laptopState = await (await laptop.api("/api/notifications")).json() as { botFilter: boolean; mutedBots: string[] };
  expect(phoneState.mutedBots).toEqual(["bot_a", "bot_b"]);
  expect(laptopState.mutedBots).toEqual([]);

  // Legacy JSON columns stay strictly parseable by older Hubs.
  const legacyPrefs = await hub.store.db.get<{ preferences_json: string }>("SELECT preferences_json FROM device_preferences WHERE device_id='phone_1'");
  const legacyOpts = await hub.store.db.get<{ options_json: string }>("SELECT options_json FROM device_notification_options WHERE device_id='phone_1'");
  expect(legacyNotificationPreferencesSchema.parse(JSON.parse(legacyPrefs!.preferences_json))).toMatchObject({ enabled: true });
  expect(notificationOptionsSchema.parse(JSON.parse(legacyOpts!.options_json))).toEqual({ filesReceived: false, showPreview: false });

  // Clear muted Bots.
  expect((await phone.api("/api/notifications/bots", "PUT", { mutedBotIds: [] })).status).toBe(200);
  expect((await (await phone.api("/api/notifications")).json() as { mutedBots: string[] }).mutedBots).toEqual([]);

  // Strict validation rejects unknown keys, invalid IDs, and oversized lists.
  expect((await phone.api("/api/notifications/bots", "PUT", { mutedBotIds: ["bot_a"], extra: true })).status).toBe(400);
  expect((await phone.api("/api/notifications/bots", "PUT", { mutedBotIds: ["../bad"] })).status).toBe(400);
  expect((await phone.api("/api/notifications/bots", "PUT", { mutedBotIds: Array.from({ length: 501 }, (_, i) => `bot_${i}`) })).status).toBe(400);

  // Revoking a device removes its device_muted_bots rows cleanly.
  expect((await phone.api("/api/notifications/bots", "PUT", { mutedBotIds: ["bot_a"] })).status).toBe(200);
  await hub.auth.revoke("phone_1", "local-owner");
  expect(await hub.store.db.all("SELECT * FROM device_muted_bots WHERE device_id='phone_1'")).toEqual([]);
});

async function multiBotPushStore() {
  const store = await HubStore.open(await temp());
  closers.push(() => store.db.close());
  for (const [id, name] of [["alpha", "Alpha"], ["beta", "Beta"], ["gamma", "Gamma"]] as const) {
    await store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES(?,?,?)", [id, name, hashSecret(`secret-${id}`)]);
  }
  const directAlpha = (await store.createConversation("owner", ["alpha"], "Direct Alpha", "create-alpha")).id;
  const directBeta = (await store.createConversation("owner", ["beta"], "Direct Beta", "create-beta")).id;
  const group = (await store.createConversation("owner", ["alpha", "beta", "gamma"], "Team Room", "create-group", { type: "group" })).id;
  const now = Date.now() + 2000;
  for (const deviceId of ["device_1", "device_2"] as const) {
    await store.db.run(
      "INSERT INTO devices VALUES(?,'owner',?,'android','unused-public-key',0,?,?,?)",
      [deviceId, deviceId, now, now, JSON.stringify({ provider: "fcm", token: `token_${deviceId}_` + "x".repeat(40) })],
    );
    await store.db.run("INSERT INTO device_preferences VALUES(?,?)", [
      deviceId,
      JSON.stringify(notificationPreferencesSchema.parse({ enabled: true })),
    ]);
  }
  const muteBot = (deviceId: string, botId: string) =>
    store.db.run("INSERT OR IGNORE INTO device_muted_bots(device_id,bot_id) VALUES(?,?)", [deviceId, botId]);
  const outbox = async () =>
    (await store.db.all<{ device_id: string; status: string; payload_json: string }>("SELECT device_id,status,payload_json FROM push_outbox ORDER BY rowid")).map((row) => ({
      deviceId: row.device_id,
      status: row.status,
      payload: JSON.parse(row.payload_json) as PushPayload,
    }));
  return { store, directAlpha, directBeta, group, now, muteBot, outbox };
}

test("enqueueEventPush skips muted Bots in direct and group chats while notifying non-muted Bots and other devices", async () => {
  const { store, directAlpha, directBeta, group, muteBot, outbox } = await multiBotPushStore();
  // Mute alpha only on device_1; device_2 keeps all Bots enabled.
  await muteBot("device_1", "alpha");

  const directAlphaMsg = await store.publishBotMessage("alpha", { conversationId: directAlpha, blocks: [{ type: "text", text: "Alpha direct" }] });
  const directBetaMsg = await store.publishBotMessage("beta", { conversationId: directBeta, blocks: [{ type: "text", text: "Beta direct" }] });
  const groupAlphaMsg = await store.publishBotMessage("alpha", { conversationId: group, blocks: [{ type: "text", text: "Alpha in group" }] });
  const groupBetaMsg = await store.publishBotMessage("beta", { conversationId: group, blocks: [{ type: "text", text: "Beta in group" }] });
  const groupGammaMsg = await store.publishBotMessage("gamma", { conversationId: group, blocks: [{ type: "text", text: "Gamma in group" }] });

  const rows = await outbox();
  const byDevice = (deviceId: string) => rows.filter((r) => r.deviceId === deviceId).map((r) => r.payload.messageId);

  // device_1 skips alpha in BOTH direct and group chats, receives beta and newly created gamma.
  expect(byDevice("device_1")).toEqual([directBetaMsg.id, groupBetaMsg.id, groupGammaMsg.id]);
  // device_2 receives all five messages (per-device isolation).
  expect(byDevice("device_2")).toEqual([directAlphaMsg.id, directBetaMsg.id, groupAlphaMsg.id, groupBetaMsg.id, groupGammaMsg.id]);
});

test("PushWorker.deliver re-checks device_muted_bots and cancels queued rows muted before delivery", async () => {
  const { store, group, now, muteBot, outbox } = await multiBotPushStore();
  const alphaMsg = await store.publishBotMessage("alpha", { conversationId: group, blocks: [{ type: "text", text: "Queued before mute" }] });
  const betaMsg = await store.publishBotMessage("beta", { conversationId: group, blocks: [{ type: "text", text: "Still allowed" }] });

  // Both messages were admitted for both devices before muting.
  expect(await outbox()).toHaveLength(4);

  // User mutes alpha on device_1 after enqueue and before PushWorker ticks.
  await muteBot("device_1", "alpha");

  const sender = vi.fn().mockResolvedValue("sent");
  const worker = new PushWorker(store, sender, () => false, () => now + 5000);
  await worker.tick();
  await worker.stop();

  const rows = await outbox();
  expect(rows.find((r) => r.deviceId === "device_1" && r.payload.messageId === alphaMsg.id)?.status).toBe("cancelled");
  expect(rows.find((r) => r.deviceId === "device_1" && r.payload.messageId === betaMsg.id)?.status).toBe("sent");
  expect(rows.find((r) => r.deviceId === "device_2" && r.payload.messageId === alphaMsg.id)?.status).toBe("sent");
  expect(rows.find((r) => r.deviceId === "device_2" && r.payload.messageId === betaMsg.id)?.status).toBe("sent");
  expect(sender).toHaveBeenCalledTimes(3);
});

test("enqueueEventPush and PushWorker.deliver mute a Dispatcher Bot's hidden engine workers without muting remote dispatch workers", async () => {
  const { store, now, muteBot, outbox } = await multiBotPushStore();
  await store.db.run("INSERT INTO bots(id,name,secret_hash,role) VALUES('disp_1','Dispatcher 1',?,'dispatcher')", [hashSecret("secret-d1")]);
  await store.db.run("INSERT INTO bots(id,name,secret_hash,role) VALUES('worker_1','Dispatcher 1 · Codex',?,'worker')", [hashSecret("secret-w1")]);
  await store.db.run("INSERT INTO bots(id,name,secret_hash,role) VALUES('disp_2','Dispatcher 2',?,'dispatcher')", [hashSecret("secret-d2")]);
  await store.db.run("INSERT INTO bots(id,name,secret_hash,role) VALUES('worker_2','Dispatcher 2 · Codex',?,'worker')", [hashSecret("secret-w2")]);
  await store.db.run("INSERT INTO bots(id,name,secret_hash,role) VALUES('rworker_1','Remote Worker',?,'worker')", [hashSecret("secret-rw1")]);
  await store.db.run("INSERT INTO dispatch_workers(dispatcher_bot_id,engine,bot_id) VALUES('disp_1','codex','worker_1')");
  await store.db.run("INSERT INTO dispatch_workers(dispatcher_bot_id,engine,bot_id) VALUES('disp_2','codex','worker_2')");

  const conv1 = (await store.createConversation("owner", ["worker_1"], "Ticket 1", "create-t1", { dispatchWorker: true })).id;
  await store.db.run("UPDATE conversations SET hidden=1,ticket_json=? WHERE id=?", [JSON.stringify({ id: "tk_1", dispatcherBotId: "disp_1" }), conv1]);
  const conv2 = (await store.createConversation("owner", ["worker_2"], "Ticket 2", "create-t2", { dispatchWorker: true })).id;
  await store.db.run("UPDATE conversations SET hidden=1,ticket_json=? WHERE id=?", [JSON.stringify({ id: "tk_2", dispatcherBotId: "disp_2" }), conv2]);
  const convRemote = (await store.createConversation("owner", ["rworker_1"], "Remote Ticket", "create-rt1", { dispatchWorker: true })).id;
  await store.db.run("UPDATE conversations SET hidden=1,ticket_json=? WHERE id=?", [JSON.stringify({ id: "rtk_1", dispatcherBotId: "disp_1" }), convRemote]);

  const approvalCard = (requestId: string) => [{
    type: "card" as const,
    elements: [{ type: "button" as const, text: "Approve", actionId: "allow", value: { requestId, cctb_lark: "approval", decision: "allow_once" } }],
  }];

  // Mute disp_1 on device_1 before enqueue: worker_1's approval card is skipped on device_1,
  // while worker_2 (unmuted dispatcher) and rworker_1 (receiving Host's remote worker, not in dispatch_workers) still notify.
  await muteBot("device_1", "disp_1");

  const worker1Msg = await store.publishBotMessage("worker_1", { conversationId: conv1, blocks: approvalCard("req_w1") });
  const worker2Msg = await store.publishBotMessage("worker_2", { conversationId: conv2, blocks: approvalCard("req_w2") });
  const remoteWorkerMsg = await store.publishBotMessage("rworker_1", { conversationId: convRemote, blocks: approvalCard("req_rw1") });

  const queued = await outbox();
  const byDevice = (deviceId: string) => queued.filter((r) => r.deviceId === deviceId).map((r) => r.payload.messageId);
  expect(byDevice("device_1")).toEqual([worker2Msg.id, remoteWorkerMsg.id]);
  expect(byDevice("device_2")).toEqual([worker1Msg.id, worker2Msg.id, remoteWorkerMsg.id]);

  // Now mute disp_1 on device_2 AFTER enqueue and before PushWorker delivers:
  // device_2's already-queued row for worker_1 must be cancelled, while worker_2 and rworker_1 deliver.
  await muteBot("device_2", "disp_1");
  const sender = vi.fn().mockResolvedValue("sent");
  const worker = new PushWorker(store, sender, () => false, () => now + 5000);
  await worker.tick();
  await worker.stop();

  const delivered = await outbox();
  expect(delivered.find((r) => r.deviceId === "device_2" && r.payload.messageId === worker1Msg.id)?.status).toBe("cancelled");
  expect(delivered.find((r) => r.deviceId === "device_2" && r.payload.messageId === worker2Msg.id)?.status).toBe("sent");
  expect(delivered.find((r) => r.deviceId === "device_2" && r.payload.messageId === remoteWorkerMsg.id)?.status).toBe("sent");
  expect(delivered.find((r) => r.deviceId === "device_1" && r.payload.messageId === worker2Msg.id)?.status).toBe("sent");
  expect(delivered.find((r) => r.deviceId === "device_1" && r.payload.messageId === remoteWorkerMsg.id)?.status).toBe("sent");
  expect(sender).toHaveBeenCalledTimes(4);
});

test("enqueueEventPush and PushWorker.deliver do not mute cross-host remote peer Bot replies sharing a muted local Bot ID", async () => {
  const { store, group, now, muteBot, outbox } = await multiBotPushStore();
  // Mute local Bot alpha on device_1 before enqueue.
  await muteBot("device_1", "alpha");

  const localAlpha = await store.publishBotMessage("alpha", { conversationId: group, blocks: [{ type: "text", text: "Local alpha reply" }] });
  const remoteAlpha = await store.db.transaction(() => store.publishRemoteBotMessageInTransaction({
    conversationId: group,
    botId: "alpha",
    clientMsgId: "remote_alpha_1",
    blocks: [{ type: "text", text: "Remote alpha reply" }],
    botSource: {
      hostId: `hub_${"b".repeat(64)}`,
      hostName: "Remote Host",
      botId: "alpha",
      botName: "Remote Alpha",
      hops: 1,
      requestId: "req_remote_1",
    },
  }));
  if (remoteAlpha.event) store.emitCommitted([remoteAlpha.event]);

  const queued = await outbox();
  const byDevice = (deviceId: string) => queued.filter((r) => r.deviceId === deviceId).map((r) => r.payload.messageId);
  // device_1 suppresses local alpha but still enqueues remote peer alpha.
  expect(byDevice("device_1")).toEqual([remoteAlpha.message.id]);
  // device_2 enqueues both.
  expect(byDevice("device_2")).toEqual([localAlpha.id, remoteAlpha.message.id]);

  // Mute local alpha on device_2 AFTER enqueue and before delivery:
  // local alpha is cancelled on device_2, while remote peer alpha is still delivered to both devices.
  await muteBot("device_2", "alpha");
  const sender = vi.fn().mockResolvedValue("sent");
  const worker = new PushWorker(store, sender, () => false, () => now + 5000);
  await worker.tick();
  await worker.stop();

  const delivered = await outbox();
  expect(delivered.find((r) => r.deviceId === "device_2" && r.payload.messageId === localAlpha.id)?.status).toBe("cancelled");
  expect(delivered.find((r) => r.deviceId === "device_2" && r.payload.messageId === remoteAlpha.message.id)?.status).toBe("sent");
  expect(delivered.find((r) => r.deviceId === "device_1" && r.payload.messageId === remoteAlpha.message.id)?.status).toBe("sent");
  expect(sender).toHaveBeenCalledTimes(2);
});

test("botNotificationAllowed permits non-bot messages, remote peer Bots, and unmuted local Bots while blocking muted local Bots", () => {
  expect(botNotificationAllowed(undefined, "bot", "alpha")).toBe(true);
  expect(botNotificationAllowed([], "bot", "alpha")).toBe(true);
  expect(botNotificationAllowed(["alpha"], "bot", "alpha")).toBe(false);
  expect(botNotificationAllowed(["alpha"], "bot", "alpha", false)).toBe(false);
  expect(botNotificationAllowed(["alpha"], "bot", "alpha", true)).toBe(true);
  expect(botNotificationAllowed(["alpha"], "bot", "beta")).toBe(true);
  expect(botNotificationAllowed(["alpha"], "user", "alpha")).toBe(true);
  expect(botNotificationAllowed(["alpha"], "system", "alpha")).toBe(true);
});
