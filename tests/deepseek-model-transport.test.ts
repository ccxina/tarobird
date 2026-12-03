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
