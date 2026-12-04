import { vi } from "vitest";
import { z } from "zod";
import { WebSocket } from "ws";
import { attachGateway } from "../src/gateway/service.js";
import { createCoreServiceRuntime } from "../src/core/runtime.js";
import * as catalog from "../src/runtime/model-catalog.js";
import { enrollTrusted, loginFor, testDevice } from "./helpers/pairing-invite.js";
import { randomBytes } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { HubServer } from "../src/hub/server.js";
import { GatewayTransport } from "../src/gateway/transport.js";
import { hashSecret } from "../src/hub/auth.js";
import { instanceFrameSchema, botRuntimeStatusSchema } from "../src/client-protocol/instance.js";
import { dispatchTicketRequestSchema, ticketAttemptSchema, conversationTicketSchema } from "../src/client-protocol/dispatch.js";
import { encodeDeepSeekModel } from "../src/codex/deepseek-models.js";

const model = encodeDeepSeekModel("provider/route", "family/" + "x".repeat(140) + "%");
it("keeps complete DeepSeek model identity through hello and heartbeat without widening other engines", () => {
  const status = { engine: "deepseek", model, effort: "off" };
  expect(botRuntimeStatusSchema.parse(status)).toEqual(status);
  expect(instanceFrameSchema.parse({ v: 1, type: "instance.hello", botId: "bot", secret: "s".repeat(43), ...status })).toMatchObject(status);
  expect(instanceFrameSchema.parse({ v: 1, type: "ping", status })).toMatchObject({ status });
  for (const engine of ["codex", "claude", "kimi", "antigravity"]) expect(botRuntimeStatusSchema.safeParse({ ...status, engine }).success).toBe(false);
  expect(botRuntimeStatusSchema.safeParse({ ...status, model: "x".repeat(513) }).success).toBe(false);
});

it("preserves an explicit DeepSeek model and off through ticket request, ledger and conversation metadata", () => {
  const request = { requestId: "request", ticketId: "ticket", engine: "deepseek", model, effort: "off" };
  expect(dispatchTicketRequestSchema.parse(request)).toEqual(request);
  expect(ticketAttemptSchema.parse({ id: "attempt", conversationId: "chat", inputMessageId: "input", startedAt: 1, botId: "bot", engine: "deepseek", model, effort: "off" })).toMatchObject({ model, effort: "off" });
  expect(conversationTicketSchema.parse({ id: "ticket", dispatcherBotId: "chief", model, effort: "off" })).toMatchObject({ model, effort: "off" });
  for (const engine of ["codex", "claude", "kimi", "antigravity"]) {
    expect(dispatchTicketRequestSchema.safeParse({ ...request, engine }).success).toBe(false);
    expect(dispatchTicketRequestSchema.safeParse({ ...request, model: "plain", engine }).success).toBe(false);
  }
  for (const value of ["-option", "provider/model;command", "provider/model\ncommand", "x".repeat(513)]) expect(dispatchTicketRequestSchema.safeParse({ ...request, model: value }).success).toBe(false);
});

it("loads and refreshes a long DeepSeek model on the actual authenticated Gateway connection", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dsh-model-status-"));
  const hub = await HubServer.start({ stateDir: path.join(root, "hub") });
  const stateDir = path.join(root, "bot"), secret = randomBytes(32).toString("base64url");
  await mkdir(stateDir);
  await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,engine) VALUES('bot','Example',?,'deepseek')", [hashSecret(secret)]);
  const config = path.join(stateDir, "config.json");
  const transport = new GatewayTransport({ stateDir, url: hub.instanceUrl.replace("http", "ws") + "/instance", botId: "bot", secret, engine: "deepseek" });
  try {
    await writeFile(config, JSON.stringify({ engine: "deepseek", model, effort: "off" }));
    await transport.connect();
    await expect.poll(async () => (await hub.store.bots("owner"))[0]?.model).toBe(model);
    const next = encodeDeepSeekModel("next/provider", "y".repeat(150));
    await writeFile(config, JSON.stringify({ engine: "deepseek", model: next, effort: "medium" }));
    await transport.refreshStatus();
    await expect.poll(async () => (await hub.store.bots("owner"))[0]?.model).toBe(next);
  } finally { await transport.disconnect(); await hub.close(); await rm(root, { recursive: true, force: true }); }
});

it("negotiates explicit model reloads with the connected Gateway", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dsh-model-reload-"));
  const hub = await HubServer.start({ stateDir: path.join(root, "hub") });
  const stateDir = path.join(root, "bot"), secret = randomBytes(32).toString("base64url");
  const device = testDevice("model_reload_owner");
  const read = vi.spyOn(catalog, "readModelCatalog").mockResolvedValue({ choices: [{ id: "", efforts: [""] }], status: "ready" });
  let legacy: WebSocket | undefined;
  let gateway: Awaited<ReturnType<typeof attachGateway>> | undefined;
  try {
    await mkdir(stateDir);
    await writeFile(path.join(stateDir, "config.json"), JSON.stringify({ engine: "deepseek" }));
    await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,engine) VALUES('bot','Example',?,'deepseek')", [hashSecret(secret)]);
    await enrollTrusted(hub.auth, device);
    const { token } = await loginFor(hub.auth, device);
    const url = hub.instanceUrl.replace("http", "ws") + "/instance";
    const reload = (fresh = true) => fetch(hub.url + "/api/bots/bot/model" + (fresh ? "?refresh=1" : ""), {
      headers: { Authorization: "Bearer " + token },
    });

    const socket = legacy = new WebSocket(url);
    const inputs: unknown[] = [];
    const settings = { scope: "bot", revision: "a".repeat(64), engine: "deepseek", model: "", effort: "", choices: [], customEfforts: [""], activeTurns: 0 };
    await new Promise<void>((resolve, reject) => {
      socket.on("error", reject);
      socket.on("open", () => socket.send(JSON.stringify({ v: 1, type: "instance.hello", botId: "bot", secret, engine: "deepseek", model: "", effort: "" })));
      socket.on("message", raw => {
        const frame = JSON.parse(raw.toString());
        if (frame.type === "instance.ready") resolve();
        if (frame.type !== "instance.call" || frame.method !== "model.get") return;
        inputs.push(frame.params);
        const accepted = z.object({}).strict().safeParse(frame.params).success;
        socket.send(JSON.stringify({ v: 1, type: "instance.result", id: frame.id, ...(accepted ? { result: { ok: true, settings } } : { error: "gateway_call_failed" }) }));
      });
    });
    expect((await reload()).status).toBe(200);
    expect(inputs).toEqual([{}]);

    gateway = await attachGateway({ stateDir, url, secret, botId: "bot", engine: "deepseek", runtime: createCoreServiceRuntime(),
      bridge: { handleAuthorizedMessage: async () => { throw new Error("unexpected_prompt"); } } });
    expect((await reload(false)).status).toBe(200);
    expect(read.mock.calls.at(-1)?.[3]).toBe(false);
    expect((await reload()).status).toBe(200);
    expect(read.mock.calls.at(-1)?.[3]).toBe(true);
    read.mockResolvedValueOnce({ choices: [{ id: "", efforts: [""] }], status: "unavailable" });
    const failed = await reload();
    expect(failed.status).toBe(200);
    expect(await failed.json()).toMatchObject({ catalogStatus: "unavailable" });
    expect(read).toHaveBeenCalledTimes(3);
    await gateway.disconnect(); gateway = undefined;
    const offline = await reload();
    expect(offline.status).toBe(503);
    expect(await offline.json()).toMatchObject({ error: "bot_offline" });
  } finally {
    read.mockRestore(); legacy?.terminate(); await gateway?.disconnect(); await hub.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
