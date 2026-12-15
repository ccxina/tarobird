import * as childProcess from "node:child_process";
import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { botRestartStatusSchema } from "../src/client-protocol/bot-restart.js";
import { deviceProof } from "../src/hub/auth.js";
import type { BotManager } from "../src/hub/bot-manager.js";
import { HubServer } from "../src/hub/server.js";
import { deferred as promiseGate } from "./helpers/deferred.js";

vi.mock("node:child_process", async (original) => {
  const module = await original<typeof import("node:child_process")>();
  return { ...module, fork: vi.fn(module.fork) };
});

type Worker = { botId: string; child: childProcess.ChildProcess; frames: Array<{ type: string; messageId?: string }>; log: string };
let root: string, hub: HubServer, workers: Worker[], token: string;
const wait = { timeout: 15_000, interval: 25 };

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "manual-restart-"));
  const home = path.join(root, "home");
  await mkdir(home);
  workers = [];
  const { fork } = await vi.importActual<typeof childProcess>("node:child_process");
  vi.mocked(childProcess.fork).mockImplementation((entry, args, options) => {
    const child = fork(entry, args, options);
    const worker: Worker = { child, botId: args![args!.indexOf("--bot-id") + 1]!, frames: [], log: "" };
    child.on("message", value => worker.frames.push(value as Worker["frames"][number]));
    child.stderr?.on("data", chunk => { worker.log = (worker.log + chunk.toString()).slice(-3000); });
    workers.push(worker);
    return child;
  });
  hub = await HubServer.start({ stateDir: root, managedBots: {
    entrypoint: path.resolve("tests/fixtures/manual-restart-worker.mjs"), cliWatch: { enabled: false },
    env: { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, HOME: home, USERPROFILE: home, TAROBOT_MODEL_DISCOVERY: "0" },
  } });
  const deviceId = "restart_owner", key = generateKeyPairSync("ed25519");
  const pairing = await hub.auth.pair({ deviceId, name: "Restart owner", platform: "web", publicKey: key.publicKey.export({ type: "spki", format: "der" }).toString("base64") }, "fixture");
  await hub.auth.approve(pairing.code, "local-owner");
  const nonce = randomBytes(32).toString("base64url");
  const challenge = await hub.auth.challenge("restart_connection", deviceId, nonce, "fixture");
  token = (await hub.auth.authenticate("restart_connection", sign(null, deviceProof(deviceId, challenge.nonce, nonce), key.privateKey).toString("base64"))).token;
});

afterEach(async () => {
  for (const { child } of workers) if (child.connected) {
    child.send({ type: "fixture.release-cancel" }, () => {});
    child.send({ type: "fixture.release-exit" }, () => {});
    child.send({ type: "fixture.release-inputs" }, () => {});
  }
  await hub?.close();
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

const seen = (worker: Worker, type: string) => vi.waitFor(() => expect(worker.frames.some(frame => frame.type === type), worker.log).toBe(true), wait);
const executes = (worker: Worker) => worker.frames.filter(frame => frame.type === "fixture.executed").map(frame => frame.messageId);
async function command(worker: Worker, type: string) {
  const count = worker.frames.filter(frame => frame.type === type).length;
  worker.child.send({ type });
  await vi.waitFor(() => expect(worker.frames.filter(frame => frame.type === type)).toHaveLength(count + 1), wait);
}
async function request(route: string, method = "GET", body?: object) {
  const response = await fetch(hub.url + route, { method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: body && JSON.stringify(body) });
  return { status: response.status, body: await response.json() };
}
const restartPath = (id: string) => `/api/bots/${id}/restart`;
async function status(id: string) {
  const reply = await request(restartPath(id));
  expect(reply.status).toBe(200);
  return botRestartStatusSchema.parse(reply.body);
}
async function restart(id: string, receiptId: string) {
  expect(await request(restartPath(id), "POST", { receiptId })).toMatchObject({ status: 200, body: { ok: true } });
  return status(id);
}
const cancel = (id: string, generation: string) => request(restartPath(id), "DELETE", { generation });
async function create(name: string) {
  const reply = await request("/api/bots", "POST", { requestId: name, name, engine: "codex", model: "", effort: "", workspace: "" });
  expect(reply.status).toBe(201);
  const worker = workers.find(item => item.botId === reply.body.id)!;
  await seen(worker, "fixture.ready");
  return worker;
}
async function conversation(botId: string, title: string, group = false) {
  return (await hub.store.createConversation("owner", [botId], title, title, group ? { type: "group" } : {})).id;
}
async function send(botId: string, conversationId: string, index: number) {
  const label = `sample_input_${index}`;
  const { message } = await hub.store.sendMessage("owner", { conversationId, clientMsgId: label, text: label, mentions: [botId], attachments: [] });
  return message.id;
}

async function holdRepeatDuringOwnership(id: string) {
  const manager = hub.dispatch.workers as BotManager;
  const originalOwns = manager.owns.bind(manager);
  let releaseRepeat: (() => void) | undefined;
  const owns = vi.spyOn(manager, "owns").mockImplementationOnce(originalOwns).mockImplementationOnce(async botId => {
    await new Promise<void>(resolve => { releaseRepeat = resolve; });
    return originalOwns(botId);
  });
  const repeated = manager.restart(id, "late_repeat");
  await vi.waitFor(() => expect(releaseRepeat).toBeTypeOf("function"), wait);
  return { repeated, release: () => { releaseRepeat?.(); owns.mockRestore(); } };
}

it("holds real private and group queues through repeated requests and resumes each in order on the same Gateway", async () => {
  const worker = await create("fixture_primary"), peer = await create("fixture_peer");
  const id = worker.botId, primary = await conversation(id, "private_one");
  const chats = [primary, await conversation(id, "private_two"), await conversation(id, "group_one", true), await conversation(id, "group_two", true)];
  const first = await send(id, primary, 100);
  await vi.waitFor(async () => {
    expect(executes(worker)).toEqual([first]);
    expect(await hub.store.db.get("SELECT json_extract(outcome_json, '$.outcome') AS outcome FROM deliveries WHERE message_id=?", [first]))
      .toEqual({ outcome: "completed" });
  }, wait);
  await command(worker, "fixture.block");
  const sendIPC = vi.spyOn(worker.child, "send");
  await restart(id, "initial_wait");
  const initial = await vi.waitFor(async () => {
    const current = await status(id);
    expect(current).toMatchObject({ phase: "waiting", canCancel: true, blockers: expect.arrayContaining([{ type: "native_work", count: 1 }]) });
    return current;
  }, wait);
  const generation = initial.generation!;
  await vi.waitFor(async () => expect((await status(id)).waitedSeconds).toBeGreaterThan(initial.waitedSeconds!), wait);
  const held: string[] = [];
  for (let i = 0; i < 9; i++) held.push(await send(id, chats[i % chats.length]!, i));
  for (let i = 0; i < 6; i++) expect((await restart(id, `repeat_${i}`)).generation).toBe(generation);
  expect(sendIPC.mock.calls.filter(args => (args[0] as { type?: string }).type === "restart.manual.start")).toHaveLength(1);
  expect(await hub.store.db.all("SELECT status,dispatched FROM deliveries WHERE bot_id=? AND message_id<>?", [id, first]))
    .toEqual(Array.from({ length: 9 }, () => ({ status: "pending", dispatched: 0 })));
  expect(executes(worker)).toEqual([first]);
  const readOps = await request("/api/ops");
  expect(readOps.body.instances.find((bot: { id: string }) => bot.id === id).restart).toMatchObject({
    phase: "waiting", generation, blockers: expect.arrayContaining([{ type: "native_work", count: 1 }]), waitedSeconds: expect.any(Number),
  });

  const peerChat = await conversation(peer.botId, "peer");
  const peerInput = await send(peer.botId, peerChat, 200);
  await vi.waitFor(() => expect(executes(peer)).toEqual([peerInput]), wait);
  expect(await cancel(id, "stale_generation")).toMatchObject({ status: 409, body: { error: "restart_cancel_stale" } });
  const { repeated, release } = await holdRepeatDuringOwnership(id);
  try {
    const cancels = await Promise.all([cancel(id, generation), cancel(id, generation)]);
    for (const reply of cancels) expect(reply).toMatchObject({ status: 200, body: { phase: "cancelled", canCancel: false } });
  } finally { release(); }
  expect(await repeated).toMatchObject({ ok: true, result: { text: "已取消本次重启等待。" } });
  expect(sendIPC.mock.calls.filter(args => (args[0] as { type?: string }).type === "restart.manual.start")).toHaveLength(1);
  expect(sendIPC.mock.calls.filter(args => (args[0] as { type?: string }).type === "restart.manual.cancel")).toHaveLength(1);
  await vi.waitFor(async () => {
    expect(executes(worker)).toHaveLength(10);
    expect(await hub.store.db.get("SELECT count(*) AS count FROM deliveries WHERE bot_id=? AND status='accepted' AND dispatched=1", [id])).toEqual({ count: 10 });
  }, wait);
  for (let i = 0; i < chats.length; i++) {
    const wanted = held.filter((_, index) => index % chats.length === i);
    expect(executes(worker).filter(messageId => wanted.includes(messageId!))).toEqual(wanted);
  }
  expect(workers).toEqual([worker, peer]);
  expect(worker.child.exitCode).toBeNull();
  expect(peer.child.exitCode).toBeNull();
}, 35_000);

it("restores delivery automatically after a failed start when the worker confirms it never started waiting", async () => {
  const worker = await create("fixture_start"), id = worker.botId;
  const chat = await conversation(id, "start_private");
  const manager = hub.dispatch.workers as BotManager;
  const ipc = vi.spyOn(worker.child, "send").mockImplementationOnce((...args) => {
    const callback = args.at(-1);
    if (typeof callback === "function") callback(new Error("synthetic failure before delivery"));
    return false;
  });
  expect(await manager.restart(id, "failed_start")).toMatchObject({ ok: false, error: "restart_send_failed" });
  ipc.mockRestore();
  const queued = await send(id, chat, 400);
  await vi.waitFor(() => expect(executes(worker)).toEqual([queued]), { timeout: 4000, interval: 50 });
  expect(manager.isRestartPending(id)).toBe(false);
  expect(worker.child.exitCode).toBeNull();
}, 20_000);

it("holds the queue when a failed acknowledgement masks a delivered restart", async () => {
  const worker = await create("fixture_lost_ack"), id = worker.botId;
  const chat = await conversation(id, "ack_private");
  await command(worker, "fixture.block");
  const manager = hub.dispatch.workers as BotManager;
  const originalSend = worker.child.send.bind(worker.child);
  const ipc = vi.spyOn(worker.child, "send").mockImplementationOnce((...args) => {
    originalSend(args[0]);
    const callback = args.at(-1);
    if (typeof callback === "function") callback(new Error("synthetic lost acknowledgement"));
    return false;
  });
  expect(await manager.restart(id, "uncertain_start")).toMatchObject({ ok: true });
  expect(ipc.mock.calls.map(args => (args[0] as { type?: string }).type).filter(type => type?.startsWith("restart.")))
    .toEqual(["restart.manual.start", "restart.manual.status"]);
  ipc.mockRestore();
  const queued = await send(id, chat, 401);
  expect(manager.isRestartPending(id)).toBe(true);
  expect(executes(worker)).toEqual([]);
  const current = await status(id);
  expect(current.phase).toBe("waiting");
  expect(await cancel(id, current.generation!)).toMatchObject({ status: 200 });
  await vi.waitFor(() => expect(executes(worker)).toEqual([queued]), wait);
}, 25_000);

it.each(["cancel first", "defer first", "notice in flight"] as const)("replays only the unstarted input after receipt rollback (%s)", async order => {
  const worker = await create("fixture_cancel_in_flight"), id = worker.botId;
  const privateChat = await conversation(id, "deferred_private");
  const otherChat = await conversation(id, "already_running");
  const group = await conversation(id, "deferred_group", true);
  await command(worker, "fixture.gate-running");
  const running = await send(id, otherChat, 601);
  await vi.waitFor(() => expect(executes(worker)).toEqual([running]), wait);
  await command(worker, "fixture.gate-input");
  const deferred = await send(id, privateChat, 602);
  await seen(worker, "fixture.before-input");
  const { generation } = await restart(id, "before_engine_commit");
  expect((await restart(id, "repeat_before_commit")).generation).toBe(generation);
  expect((await restart(id, "repeat_before_commit_again")).generation).toBe(generation);
  worker.child.send({ type: "fixture.check-input", messageId: deferred });
  await seen(worker, "fixture.pre-input-deferred");

  const followup = await send(id, privateChat, 603), groupInput = await send(id, group, 604);
  const delivery = (messageId: string) => hub.store.db.get("SELECT status,dispatched FROM deliveries WHERE bot_id=? AND message_id=?", [id, messageId]);
  expect(await delivery(deferred)).toEqual({ status: "pending", dispatched: 1 });
  expect(await delivery(followup)).toEqual({ status: "pending", dispatched: 0 });
  const push = vi.spyOn(hub as unknown as { send: (socket: unknown, frame: unknown) => Promise<void> }, "send");
  const releaseDeferred = () => worker.child.send({ type: "fixture.release-input", messageId: deferred });
  const noticeGate = promiseGate<void>();
  let noticeArrived = false;
  const originalRequest = hub["instanceRequest"].bind(hub);
  const requests = vi.spyOn(hub as unknown as { instanceRequest: HubServer["instanceRequest"] }, "instanceRequest");
  if (order === "notice in flight") {
    requests.mockImplementation(async (...args) => {
      const params = args[2] as { messageId?: string; admissionPaused?: boolean };
      if (args[1] === "delivery.defer" && params.messageId === deferred && params.admissionPaused) {
        noticeArrived = true;
        await noticeGate.promise;
      }
      return originalRequest(...args);
    });
  }
  if (order === "defer first") {
    releaseDeferred();
    await vi.waitFor(() => expect(hub["bots"].get(id)?.deferredDeliveries?.has(deferred)).toBe(true), wait);
    expect(executes(worker)).toEqual([running]);
  }
  try {
    if (order === "notice in flight") {
      releaseDeferred();
      await vi.waitFor(() => expect(noticeArrived).toBe(true), wait);
    }
    expect(await cancel(id, generation!)).toMatchObject({ status: 200, body: { phase: "cancelled" } });
    if (order === "notice in flight") await hub["dispatchBot"](id);
  } finally { noticeGate.resolve(); }
  if (order === "cancel first") {
    await hub["dispatchBot"](id);
    await vi.waitFor(() => expect(executes(worker)).toEqual([running, groupInput]), wait);
    expect(await delivery(deferred)).toEqual({ status: "pending", dispatched: 1 });
    releaseDeferred();
  }
  await vi.waitFor(async () => {
    expect(executes(worker)).toHaveLength(4);
    expect(executes(worker).filter(messageId => messageId !== groupInput)).toEqual([running, deferred, followup]);
    for (const messageId of [deferred, followup, groupInput]) expect(await delivery(messageId)).toEqual({ status: "accepted", dispatched: 1 });
  }, wait);
  const replayed = push.mock.calls.flatMap(([, raw]) => {
    const frame = raw as { type?: string; message?: { id: string } };
    return frame.type === "instance.message" && frame.message ? [frame.message.id] : [];
  });
  expect(replayed.filter(messageId => messageId === deferred || messageId === running)).toEqual([deferred]);
  if (order === "notice in flight") expect(requests.mock.calls.some(([, method, params]) =>
    method === "delivery.defer" && (params as { wake?: boolean }).wake === true)).toBe(true);
  expect(await delivery(running)).toEqual({ status: "pending", dispatched: 1 });
  worker.child.send({ type: "fixture.release-input", messageId: running });
  await vi.waitFor(async () => expect(await delivery(running)).toEqual({ status: "accepted", dispatched: 1 }), wait);
  expect(executes(worker)).toHaveLength(4);
  expect(workers).toEqual([worker]);
  expect(worker.child.exitCode).toBeNull();
}, 40_000);

it("recovers a lost cancellation acknowledgement only after a matching worker readback", async () => {
  const worker = await create("fixture_ipc"), id = worker.botId;
  await command(worker, "fixture.block");
  const { generation } = await restart(id, "ipc_wait");
  const sendIPC = vi.spyOn(worker.child, "send").mockImplementationOnce((...args) => {
    const callback = args.at(-1);
    if (typeof callback === "function") callback(new Error("synthetic IPC failure"));
    return false;
  });
  expect(await cancel(id, generation!)).toMatchObject({ status: 503, body: { error: "restart_cancel_unconfirmed" } });
  sendIPC.mockRestore();
  expect(await status(id)).toMatchObject({ phase: "waiting", generation, canCancel: true });
  await command(worker, "fixture.drop-cancel");
  const chat = await conversation(id, "ipc_private");
  const queued = await send(id, chat, 300);
  expect(await cancel(id, generation!)).toMatchObject({ status: 503, body: { error: "restart_cancel_unconfirmed" } });
  expect(executes(worker)).toEqual([]);
  expect(await status(id)).toMatchObject({ phase: "cancelled" });
  await vi.waitFor(() => expect(executes(worker)).toEqual([queued]), wait);
  expect(worker.child.exitCode).toBeNull();
}, 30_000);

it("only reports replacement after exit and spawn, and rejects cancellation after the idle boundary", async () => {
  const worker = await create("fixture_replace"), id = worker.botId;
  await command(worker, "fixture.block");
  await command(worker, "fixture.hold-exit");
  const { generation } = await restart(id, "natural_wait");
  const chat = await conversation(id, "natural_private");
  const queued = await send(id, chat, 400);
  await command(worker, "fixture.unblock");
  await seen(worker, "fixture.retiring");
  expect(await status(id)).toMatchObject({ phase: "retiring", canCancel: false });
  expect(await cancel(id, generation!)).toMatchObject({ status: 409 });
  expect(worker.child.exitCode).toBeNull();
  expect(executes(worker)).toEqual([]);
  await command(worker, "fixture.release-exit");
  await vi.waitFor(async () => expect(await status(id)).toMatchObject({ phase: "replaced", canCancel: false }), wait);
  const next = workers.at(-1)!;
  expect(next.child.pid).not.toBe(worker.child.pid);
  expect(worker.child.exitCode).toBe(75);
  await vi.waitFor(() => expect(executes(next)).toEqual([queued]), wait);
  await command(next, "fixture.block");
  const newer = await restart(id, "another_wait");
  expect(newer.generation).not.toBe(generation);
  expect(await cancel(id, generation!)).toMatchObject({ status: 409, body: { error: "restart_cancel_stale" } });
  expect(await status(id)).toMatchObject({ phase: "waiting", generation: newer.generation });
}, 30_000);

it.each(["drain", "CLI update", "shutdown"] as const)("fences a cancellation racing %s", async mode => {
  const worker = await create("fixture_maintenance"), id = worker.botId;
  await command(worker, "fixture.block");
  await command(worker, "fixture.hold-cancel");
  const { generation } = await restart(id, "manual_wait");
  const chat = await conversation(id, "maintenance_private");
  const held = await send(id, chat, 500);
  const cancelling = cancel(id, generation!);
  await seen(worker, "fixture.resuming");
  expect((await restart(id, "repeat_during_cancel")).generation).toBe(generation);
  if (mode === "drain") await hub.drainHost("fixture_drain");
  else if (mode === "CLI update") {
    const { repeated, release } = await holdRepeatDuringOwnership(id);
    try {
      expect(await (hub.dispatch.workers as BotManager)["requestCliUpdateRestart"](id, worker.child, "codex", null)).toBe(true);
    } finally { release(); }
    expect(await repeated).toMatchObject({ ok: true });
  } else {
    await command(worker, "fixture.hold-exit");
    hub.beginShutdown();
    worker.child.send({ type: "shutdown.now" });
    await seen(worker, "fixture.retiring");
  }
  await command(worker, "fixture.release-cancel");
  expect(await cancelling).toMatchObject({ status: 409, body: { error: "restart_cancel_unavailable" } });
  expect(executes(worker)).toEqual([]);
  if (mode === "drain") {
    await hub.cancelHostDrain("fixture_drain");
    expect(await status(id)).toMatchObject({ phase: "waiting", canCancel: true });
    expect(await cancel(id, generation!)).toMatchObject({ status: 200, body: { phase: "cancelled" } });
    await vi.waitFor(() => expect(executes(worker)).toEqual([held]), wait);
  } else if (mode === "CLI update") {
    expect(await status(id)).toMatchObject({ phase: "waiting", canCancel: false, maintenance: "cli_update" });
    expect(await cancel(id, generation!)).toMatchObject({ status: 409 });
    await command(worker, "fixture.unblock");
    await vi.waitFor(() => expect(worker.child.exitCode).toBe(75), wait);
    await vi.waitFor(async () => expect(await status(id)).toMatchObject({ phase: "replaced" }), wait);
    expect((await status(id)).maintenance).toBeUndefined();
    const replacement = workers.at(-1)!;
    await seen(replacement, "fixture.ready");
    await command(replacement, "fixture.block");
    const nextWait = await restart(id, "manual_after_update");
    expect(nextWait).toMatchObject({ phase: "waiting", canCancel: true });
    expect(nextWait.maintenance).toBeUndefined();
    expect(await cancel(id, nextWait.generation!)).toMatchObject({ status: 200, body: { phase: "cancelled" } });
  } else {
    expect(await (hub.dispatch.workers as BotManager).restartStatus(id)).toMatchObject({ phase: "retiring", canCancel: false });
    expect(await request(restartPath(id))).toMatchObject({ status: 503, body: { error: "hub_stopping" } });
    expect(await hub.store.db.get("SELECT status,dispatched FROM deliveries WHERE message_id=?", [held])).toEqual({ status: "pending", dispatched: 0 });
    await command(worker, "fixture.release-exit");
  }
}, 30_000);
