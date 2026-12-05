import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { ScheduleMutation } from "../src/client-protocol/schedules.js";
import { HubGroupSchedules } from "../src/hub/group-schedules.js";
import { HubServer } from "../src/hub/server.js";

let root: string, hub: HubServer, schedules: HubGroupSchedules, room: { id: string; type: "group" };
const bot = "writer", job = "1234abcd";
const settings = { title: "Review", prompt: "Review the latest draft", timezone: "UTC",
  timing: { kind: "cron" as const, expression: "0 9 * * 1-5" }, sessionMode: "new_per_run" as const };
const save = (mutation: ScheduleMutation) => schedules.recordMutation(bot, "owner", room, mutation, { ok: true, id: job });

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "group-schedule-registration-"));
  hub = await HubServer.start({ stateDir: root });
  await hub.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES(?,?,?)", [bot, "Writer", "fixture"]);
  const group = await hub.store.createConversation("owner", [bot], "Planning", "planning", { type: "group" });
  room = { id: group.id, type: "group" };
  schedules = new HubGroupSchedules(hub.store);
});
afterEach(async () => { await hub.close(); await rm(root, { recursive: true, force: true }); });

it("replaying a successful create or update cannot undo a later edit or removal", async () => {
  const create = { action: "create", requestId: "create", conversationId: room.id, settings } as const;
  const update = { action: "update", requestId: "edit", conversationId: room.id, id: job, expectedUpdatedAt: new Date().toISOString(),
    settings: { ...settings, prompt: "Review the revised draft" } } as const;
  const remove = { action: "remove", requestId: "remove", conversationId: room.id, id: job, expectedUpdatedAt: new Date().toISOString() } as const;
  const current = () => hub.store.db.get<{ content_hash: string }>("SELECT content_hash FROM group_schedule_registrations WHERE bot_id=? AND job_id=?", [bot, job]);
  await save(create);
  await save(update);
  const edited = await current();
  expect(edited).toBeDefined();
  await save(create);
  expect(await current()).toEqual(edited);
  await save(remove);
  await save(create);
  await save(update);
  expect(await current()).toBeUndefined();
});

it("settles one-time registration with its post and keeps the original delivery receipt", async () => {
  const once = { ...settings, timing: { kind: "once" as const, at: new Date(Date.now() + 60_000).toISOString() } };
  await save({ action: "create", requestId: "once", conversationId: room.id, settings: once });
  const input = { conversationId: room.id, jobId: job, fireId: "once:claim1", prompt: settings.prompt, title: settings.title };
  const sent = await schedules.fire(bot, input);
  expect(sent.duplicate).toBe(false);
  expect(await schedules.fire(bot, input)).toEqual({ messageId: sent.messageId, duplicate: true });
  const registration = await hub.store.db.get<{ enabled: number }>("SELECT enabled FROM group_schedule_registrations WHERE bot_id=? AND job_id=?", [bot, job]);
  expect(registration?.enabled).toBe(0);
});

it("an edit preserves a previously unregistered job's disabled state until the owner enables it", async () => {
  const update = { action: "update", requestId: "edit", conversationId: room.id, id: job, expectedUpdatedAt: new Date().toISOString(), settings } as const;
  await schedules.recordMutation(bot, "owner", room, update, { ok: true, enabled: false });
  const enabled = async () => (await hub.store.db.get<{ enabled: number }>("SELECT enabled FROM group_schedule_registrations WHERE bot_id=? AND job_id=?", [bot, job]))?.enabled;
  expect(await enabled()).toBe(0);
  await save({ action: "enabled", requestId: "enable", conversationId: room.id, id: job, expectedUpdatedAt: update.expectedUpdatedAt, enabled: true });
  expect(await enabled()).toBe(1);
});
