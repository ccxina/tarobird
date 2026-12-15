import { z } from "zod";
import { WebSocket } from "ws";
import * as catalog from "../src/runtime/model-catalog.js";
import { enrollTrusted, loginFor, testDevice } from "./helpers/pairing-invite.js";
import { randomBytes } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { attachGateway } from "../src/gateway/service.js";
import { createCoreServiceRuntime } from "../src/core/runtime.js";
import { runHostCli } from "../src/host-cli/cli.js";
import { HostManagement } from "../src/host-cli/management.js";
import { initializeHost } from "../src/host-cli/setup.js";
import { LocalHostClient } from "../src/host-cli/client.js";
import { startHubControl } from "../src/hub/service.js";
import { BOT_MODEL_SETTINGS_RPC_TIMEOUT_MS, HubServer } from "../src/hub/server.js";
import { DEEPSEEK_CATALOG_CLIENT_TIMEOUT_MS, DEEPSEEK_CATALOG_PREPARATION_MS, DEEPSEEK_CATALOG_QUERY_MS } from "../src/client-protocol/deepseek-catalog-timing.js";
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
  const read = vi.spyOn(catalog, "readModelCatalog").mockImplementation(async (...args) => {
    args[4]?.onDeepSeekRead?.(async () => true);
    return { choices: [{ id: "", efforts: [""] }], status: "ready" };
  });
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
    // attachGateway starts the socket. Wait for its handshake so the Hub
    // cannot inspect the previous, strictly legacy connection on this read.
    await expect.poll(() => gateway?.transport.capabilities.length ?? 0).toBeGreaterThan(0);
    expect((await reload(false)).status).toBe(200);
    expect(read.mock.calls.at(-1)?.[3]).toBe(false);
    expect(read.mock.calls.at(-1)?.[4]?.interactiveDeepSeek).toBe(true);
    expect((await reload()).status).toBe(200);
    expect(read.mock.calls.at(-1)?.[3]).toBe(true);
    expect(read.mock.calls.at(-1)?.[4]?.interactiveDeepSeek).toBe(true);
    read.mockResolvedValueOnce({ choices: [{ id: "", efforts: [""] }], status: "unavailable" });
    const failed = await reload();
    expect(failed.status).toBe(200);
    expect(await failed.json()).toMatchObject({ catalogStatus: "unavailable" });
    expect(read).toHaveBeenCalledTimes(3);

    // Disconnect after the prepare read starts but before it returns. Never
    // forward the mutation to the Gateway once the HTTP caller has left.
    const before = await (await reload(false)).json() as { revision: string };
    const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<void>();
    const listeners = (hub as unknown as { listeners: { server: import("node:http").Server }[] }).listeners;
    for (const { server } of listeners) server.once("request", (_req, res) => res.once("close", closed.resolve));
    read.mockImplementationOnce(async (...args) => {
      args[4]?.onDeepSeekRead?.(async () => true);
      started.resolve(); await release.promise;
      return { status: "ready", choices: [{ id: "a/first", provider: "a", modelId: "first", efforts: [""] }] };
    });
    const abort = new AbortController();
    const pending = fetch(hub.url + "/api/bots/bot/model", {
      method: "PUT", signal: abort.signal, body: JSON.stringify({ revision: before.revision, model: "a/first" }),
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    }).catch(() => undefined);
    await started.promise;
    abort.abort();
    await Promise.all([pending, closed.promise]);
    release.resolve();
    await expect.poll(async () => (hub as unknown as { pendingRpc: Map<string, unknown> }).pendingRpc.size).toBe(0);
    expect(await readFile(path.join(stateDir, "config.json"), "utf8")).toBe(JSON.stringify({ engine: "deepseek" }));
    await gateway.disconnect(); gateway = undefined;
    const offline = await reload();
    expect(offline.status).toBe(503);
    expect(await offline.json()).toMatchObject({ error: "bot_offline" });
  } finally {
    read.mockRestore(); legacy?.terminate(); await gateway?.disconnect(); await hub.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

it("uses the owner-authorized CLI and Gateway settings route for a separately run DeepSeek Bot", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dsh-source-cli-"));
  const stateDir = path.join(root, "bot"), config = path.join(stateDir, "config.json");
  const desktop = path.join(root, "desktop"), profile = path.join(desktop, "profiles", "desktop");
  const web = path.join(root, "web");
  await mkdir(stateDir);
  await mkdir(profile, { recursive: true });
  await mkdir(path.join(web, "profiles", "web"), { recursive: true });
  await writeFile(path.join(profile, "package.json"), JSON.stringify({ dsh: { profile: { bundles: ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app"] } } }));
  await writeFile(config, JSON.stringify({ engine: "deepseek", model, effort: "off" }));
  vi.stubEnv("DSH_HOME", web);
  vi.stubEnv("TAROBOT_DSH_DESKTOP_HOME", desktop);
  await initializeHost(root, "DeepSeek fixture");
  const hub = await HubServer.start({ stateDir: root });
  const secret = randomBytes(32).toString("base64url");
  await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,engine) VALUES('bot','Fixture',?,'deepseek')", [hashSecret(secret)]);
  const gateway = await attachGateway({ stateDir, url: hub.instanceUrl.replace("http", "ws") + "/instance", secret, botId: "bot", engine: "deepseek", runtime: createCoreServiceRuntime(), bridge: { handleAuthorizedMessage: vi.fn() } });
  const control = await startHubControl(root, { running: true, pid: process.pid, url: hub.url, instanceUrl: hub.instanceUrl, publicKey: hub.auth.publicKey }, () => {}, { enrollController: value => hub.enrollLocalController(value) });
  const local = await LocalHostClient.connect(root, { enroll: true }), management = new HostManagement(local);
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const cli = (...args: string[]) => runHostCli(["bots", "deepseek-source", "bot", ...args, "--state-dir", root, "--json"]);
  try {
    expect((await fetch(`${hub.url}/api/bots/bot/deepseek-source`)).status).toBe(401);
    await cli();
    const current = JSON.parse(log.mock.calls.at(-1)![0] as string);
    expect(current).toMatchObject({ source: "web", available: true });
    await cli("--deepseek-source", "desktop", "--revision", current.revision);
    expect(await management.deepseekSource("bot")).toMatchObject({ source: "desktop", available: true });
    await expect(management.deepseekSource("bot", { source: "web", revision: current.revision })).rejects.toThrow("deepseek_source_conflict");
    expect(JSON.parse(await readFile(config, "utf8"))).toMatchObject({ engine: "deepseek", deepseekConfigSource: "desktop" });
    expect(JSON.parse(await readFile(config, "utf8"))).not.toHaveProperty("model");
    await hub.store.db.run("UPDATE users SET role='member' WHERE id='owner'");
    await expect(management.deepseekSource("bot")).rejects.toThrow();
  } finally {
    log.mockRestore(); local.close(); await gateway.disconnect(); await control(); await hub.close();
    vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true });
  }
});

it("budgets existing DeepSeek model and effort requests through the CLI, Hub and Gateway", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "catalog-interactive-"));
  const stateDir = path.join(root, "worker");
  await mkdir(stateDir);
  await writeFile(path.join(stateDir, "config.json"), JSON.stringify({ engine: "deepseek", model: "a/first" }));
  await initializeHost(root, "Model settings fixture");
  const hub = await HubServer.start({ stateDir: root });
  const secret = randomBytes(32).toString("base64url");
  await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,engine) VALUES('bot','Fixture',?,'deepseek')", [hashSecret(secret)]);
  const gateway = await attachGateway({ stateDir, url: hub.instanceUrl.replace("http", "ws") + "/instance", secret, botId: "bot", engine: "deepseek",
    runtime: createCoreServiceRuntime(), bridge: { handleAuthorizedMessage: async () => { throw new Error("unexpected_prompt"); } } });
  const control = await startHubControl(root, { running: true, pid: process.pid, url: hub.url, instanceUrl: hub.instanceUrl, publicKey: hub.auth.publicKey },
    () => {}, { enrollController: value => hub.enrollLocalController(value) });
  const local = await LocalHostClient.connect(root, { enroll: true }), management = new HostManagement(local);
  const exchange = vi.spyOn(local as unknown as { exchange: (...args: unknown[]) => Promise<unknown> }, "exchange");
  const send = vi.spyOn(hub as unknown as { send: (ws: unknown, frame: { method?: string; timeoutMs?: number }) => void }, "send");
  const read = vi.spyOn(catalog, "readModelCatalog").mockImplementation(async (...args) => {
    args[4]?.onDeepSeekRead?.(async () => true);
    return { status: "ready", choices: ["first", "second"].map(modelId =>
      ({ id: "a/" + modelId, provider: "a", modelId, efforts: ["", "medium"] })) };
  });
  try {
    const entered = Promise.withResolvers<void>(), gate = Promise.withResolvers<void>();
    read.mockImplementationOnce(async (...args) => {
      args[4]?.onDeepSeekRead?.(async () => true);
      entered.resolve(); await gate.promise;
      return { status: "ready", choices: [{ id: "a/first", provider: "a", modelId: "first", efforts: [""] }] };
    });
    const pending = management.botModel("bot");
    await entered.promise;
    try {
      const release = await (hub as unknown as { acquireBotDispatch(id: string): Promise<() => void> }).acquireBotDispatch("bot");
      release();
    } finally { gate.resolve(); }
    const first = await pending;
    const second = await management.botModel("bot", { revision: first.revision, model: "a/second" });
    expect(second.model).toBe("a/second");
    const levels = await local.request<{revision: string}>("/api/bots/bot/effort");
    expect(await local.request("/api/bots/bot/effort", "PUT", { revision: levels.revision, effort: "medium" })).toMatchObject({ effort: "medium" });
    const conv = await hub.store.createConversation("owner", ["bot"], "Model settings", "one");
    await local.request("/api/conversations/" + conv.id + "/model", "PUT", { botId: "bot", model: "a/first" });
    await local.request("/api/conversations/" + conv.id + "/effort", "PUT", { botId: "bot", effort: "medium" });
    const calls = send.mock.calls.map(([, frame]) => frame).filter(frame => /^(model|effort)\.(get|set)$/.test(frame.method ?? ""));
    expect(calls.map(frame => frame.method)).toEqual(["model.get", "model.set", "effort.get", "effort.set", "model.get", "model.get"]);
    const budget = DEEPSEEK_CATALOG_QUERY_MS + (process.platform === "win32" ? DEEPSEEK_CATALOG_PREPARATION_MS : 0);
    for (const frame of calls) expect(frame.timeoutMs).toBe(BOT_MODEL_SETTINGS_RPC_TIMEOUT_MS);
    const prepares = send.mock.calls.map(([, frame]) => frame).filter(frame => frame.method === "model.deepseek.prepare");
    expect(prepares).toHaveLength(6);
    for (const frame of prepares) {
      expect(frame.timeoutMs).toBeGreaterThanOrEqual(budget + 4_000);
      expect(frame.timeoutMs).toBeLessThan(DEEPSEEK_CATALOG_CLIENT_TIMEOUT_MS);
    }
    expect(BOT_MODEL_SETTINGS_RPC_TIMEOUT_MS).toBe(18_000);
    expect(read.mock.calls.map(call => call[3])).toEqual([false, true, false, true, false, false]);
    expect(read.mock.calls.every(call => call[4]?.interactiveDeepSeek)).toBe(true);
    expect(exchange.mock.calls.slice(0, 2).map(call => call[4])).toEqual([DEEPSEEK_CATALOG_CLIENT_TIMEOUT_MS, DEEPSEEK_CATALOG_CLIENT_TIMEOUT_MS]);
  } finally {
    exchange.mockRestore(); send.mockRestore(); read.mockRestore();
    local.close(); await gateway.disconnect(); await control(); await hub.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
}, 20_000);
