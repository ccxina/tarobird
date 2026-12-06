import { bindEngineTask } from "../../src/runtime/task-input.js";
import type { EngineTask } from "../../src/client-protocol/engine-tasks.js";
import "fake-indexeddb/auto";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { connect, createServer, type Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { blocksText } from "../../src/client-protocol/index.js";
import { createCoreServiceRuntime } from "../../src/core/runtime.js";
import { buildCoreConversationKey } from "../../src/core/message-normalizer.js";
import type { CoreBridgeLike } from "../../src/core/types.js";
import { attachGateway } from "../../src/gateway/service.js";
import { hashSecret } from "../../src/hub/auth.js";
import { HubServer } from "../../src/hub/server.js";
import { deferred } from "../../tests/helpers/deferred.js";
import type { AdhdHost } from "../src/AdhdBoard.js";
import type { HubConnection } from "../src/connection.js";
import { createIdentity } from "../src/identity.js";
import { ClientCache } from "../src/storage.js";

function browserStorage() {
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("document", Object.assign(new EventTarget(), {
    hidden: false, visibilityState: "visible", hasFocus: () => true,
  }));
  const values = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  });
  if (typeof ErrorEvent === "undefined") vi.stubGlobal("ErrorEvent", class extends Event {});
}

async function clientRoute(hubUrl: string) {
  const target = new URL(hubUrl);
  const clients = new Set<Socket>();
  let online = true;
  const server = createServer(client => {
    if (!online) { client.destroy(); return; }
    clients.add(client);
    const upstream = connect(Number(target.port), target.hostname);
    client.pipe(upstream).pipe(client);
    client.on("error", () => upstream.destroy());
    upstream.on("error", () => client.destroy());
    upstream.once("close", () => client.destroy());
    client.once("close", () => { clients.delete(client); upstream.destroy(); });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("fixture_loopback_port_missing");
  const cut = () => { online = false; for (const client of clients) client.destroy(); };
  return {
    url: `http://127.0.0.1:${address.port}`,
    cut,
    restore: () => { online = true; },
    close: async () => { cut(); await new Promise<void>(resolve => server.close(() => resolve())); },
  };
}

afterEach(() => vi.unstubAllGlobals());

it.each(["uninterrupted", "short reconnect", "online stop", "explicit stop", "offline stop reconnect", "sustained outage"] as const)(
  "settles an already accepted Teamwork turn correctly after %s",
  async scenario => {
    browserStorage();
    const [{ HubConnection }, { teamworkRuntime }, { createTeamworkWorkflow, teamworkStorageTarget, workflowConfig, flushTeamworkRunWrites }] = await Promise.all([
      import("../src/connection.js"),
      import("../src/teamwork/runtime-manager.js"),
      import("../src/teamwork/storage.js"),
    ]);
    const state = await mkdtemp(path.join(os.tmpdir(), "teamwork-link-"));
    const hub = await HubServer.start({ stateDir: path.join(state, "hub") });
    const route = await clientRoute(hub.url);
    const finishAuthor = deferred<void>();
    let gateway: Awaited<ReturnType<typeof attachGateway>> | undefined;
    let connection: HubConnection | undefined;
    try {
      const botId = "fixture_worker";
      const secret = randomBytes(32).toString("base64url");
      await hub.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES(?,?,?)", [botId, "Worker", hashSecret(secret)]);
      const author = await hub.store.createConversation("owner", [botId], "Author", "fixture_author");
      const reader = await hub.store.createConversation("owner", [botId], "Reader", "fixture_reader");
      const stateDir = path.join(state, "worker");
      await mkdir(stateDir);
      await writeFile(path.join(stateDir, "config.json"), JSON.stringify({ engine: "codex", locale: "en" }));
      let ownedBy: string | undefined;
      let ownedTaskStatus: EngineTask["status"] = "running";
      const background: EngineTask = { id: "owned_job", label: "Owned job", kind: "subagent", mode: "background", status: "running", canStop: true, updatedAt: Date.now() };
      const stopTask = vi.fn<NonNullable<CoreBridgeLike["stopTask"]>>(async ({ taskId, sourceInputId }) => {
        expect(taskId).toBe(background.id);
        expect(sourceInputId).toBe(ownedBy);
        ownedTaskStatus = "stopped";
        return { outcome: "accepted" };
      });
      const work = vi.fn<CoreBridgeLike["handleAuthorizedMessage"]>(async ({ conversationKey, abortSignal, text }) => {
        if (text.includes("Unrelated user input")) return { text: "Independent result" };
        if (conversationKey === buildCoreConversationKey(author.id)) {
          await finishAuthor.promise;
          abortSignal?.throwIfAborted();
          return { text: "Original author result" };
        }
        return { text: "Reader result" };
      });
      gateway = await attachGateway({ botId, secret, stateDir, engine: "codex",
        url: hub.instanceUrl.replace("http", "ws") + "/instance",
        runtime: createCoreServiceRuntime(), bridge: { handleAuthorizedMessage: work,
          ...(scenario === "online stop" ? {
            listTasks: async () => ({ supported: true, tasks: [
              bindEngineTask({ ...background, status: ownedTaskStatus }, ownedBy),
              bindEngineTask({ ...background, id: "other_job" }, "independent_input"),
              { ...background, id: "unknown_job" },
            ] }),
            stopTask,
          } : {}),
        },
      });
      const identity = await createIdentity("Isolated controller", [{ name: "Direct", url: route.url }]);
      identity.hubPublicKey = hub.auth.publicKey;
      const pairing = await hub.auth.pair({ deviceId: identity.deviceId, name: identity.name, platform: "web",
        publicKey: identity.publicKey }, "test-loopback");
      await hub.auth.approve(pairing.code, "local-owner", "owner");
      const cache = new ClientCache(`qa-teamwork-${identity.deviceId}`);
      await cache.saveIdentity(identity);
      const conn = connection = new HubConnection(identity, cache);
      await conn.start();
      await vi.waitFor(() => expect(conn.state.status).toBe("online"), { timeout: 8_000 });
      const host = { host: { id: "fixture_host", publicKey: hub.auth.publicKey }, connection: conn } as AdhdHost;
      teamworkRuntime.setHostsProvider(() => [host]);
      const target = teamworkStorageTarget(conn);
      const workflow = await createTeamworkWorkflow({
        name: "Reconnect fixture", description: "", triggerMode: "manual", questionPolicy: "auto_resolve", layoutPreset: "free",
        nodes: [author, reader].map((chat, index) => ({
          id: index === 0 ? "author" : "reader", kind: "conversation", hostId: host.host.id,
          hostPublicKey: hub.auth.publicKey, hostName: "Fixture", botId, botName: "Worker",
          conversationId: chat.id, conversationTitle: chat.title, role: "", x: 100 * index, y: 0,
        })),
        edges: [{ id: "handoff", fromNodeId: "author", toNodeId: "reader", relation: "broadcast",
          mergePolicy: "all", maxRounds: 2, payloadMode: "full_reply", taskPrompt: "", curveStyle: "auto" }],
      }, target);
      const execution = teamworkRuntime.start(target, workflow.id, workflowConfig(workflow), "Finish the original turn");
      void execution.catch(() => undefined);
      const authorMessages = async () => (await hub.store.snapshot("owner", author.id)).messages;
      await vi.waitFor(() => expect(work).toHaveBeenCalledTimes(1), { timeout: 7_000 });
      const [accepted] = (await authorMessages()).filter(message => message.authorType === "user");
      expect(accepted?.clientMsgId).toBeTruthy();
      expect(teamworkRuntime.getRun(target, workflow.id)?.nodeStates.author?.lastInputClientMsgId).toBe(accepted!.clientMsgId);

      const onlineStop = scenario === "online stop";
      const disconnected = scenario !== "uninterrupted" && !onlineStop;
      const replayStop = scenario === "offline stop reconnect";
      const stopping = scenario === "explicit stop" || replayStop;
      const longOutage = scenario === "sustained outage";
      const beforeReconnect = Date.now();
      let outageTerminalMs: number | undefined;
      if (disconnected) {
        route.cut();
        await vi.waitFor(() => expect(conn.state.status).not.toBe("online"), { timeout: 3_000 });
        expect(teamworkRuntime.getRun(target, workflow.id)?.status).toBe("running");
      }
      if (stopping) {
        const active = teamworkRuntime.getRun(target, workflow.id)!;
        await expect(teamworkRuntime.stop(target, workflow.id, active)).rejects.toThrow("teamwork_host_offline");
        await expect(execution).resolves.toMatchObject({ status: "stopped" });
      }
      if (replayStop) {
        expect(work.mock.calls[0]![0].abortSignal?.aborted).toBe(false);
        route.restore();
        await vi.waitFor(() => expect(conn.state.status).toBe("online"), { timeout: 10_000 });
        await flushTeamworkRunWrites(target, workflow.id);
        await vi.waitFor(() => expect(work.mock.calls[0]![0].abortSignal?.aborted).toBe(true), { timeout: 5_000 });
        finishAuthor.resolve();
        await vi.waitFor(async () => expect(await hub.store.db.get("SELECT outcome_json FROM deliveries WHERE message_id=?", [accepted!.id]))
          .toEqual({ outcome_json: JSON.stringify({ outcome: "cancelled" }) }), { timeout: 5_000 });
        expect((await hub.store.snapshot("owner", reader.id)).messages).toEqual([]);
        return;
      }
      if (onlineStop) {
        const active = teamworkRuntime.getRun(target, workflow.id)!;
        ownedBy = accepted!.id;
        const queued = await hub.store.sendMessage("owner", {
          conversationId: author.id, clientMsgId: "queued_workflow_input", text: "Queued workflow input", attachments: [],
          mentions: [botId], teamworkWork: { sourceKey: hub.auth.publicKey, scopeId: active.id },
        });
        const unrelated = await hub.store.sendMessage("owner", {
          conversationId: author.id, clientMsgId: "ordinary_input", text: "Unrelated user input", attachments: [],
        });
        await expect(teamworkRuntime.stop(target, workflow.id, active)).resolves.toMatchObject({
          status: "stopped", cancellation: { cancelled: 2, pending: 1, unattributed: 1 },
        });
        expect(work.mock.calls[0]![0].abortSignal?.aborted).toBe(true);
        expect(stopTask).toHaveBeenCalledTimes(1);
        finishAuthor.resolve();
        await expect(execution).resolves.toMatchObject({ status: "stopped" });
        await vi.waitFor(async () => {
          const messages = await authorMessages();
          expect(messages.some(message => message.replyTo === unrelated.message.id && message.status === "complete")).toBe(true);
          expect(messages.some(message => message.replyTo === accepted!.id && blocksText(message.blocks).includes("Original author result"))).toBe(false);
        }, { timeout: 5_000 });
        await expect(teamworkRuntime.stop(target, workflow.id, active)).resolves.toMatchObject({
          cancellation: { cancelled: 3, pending: 0, unattributed: 1 },
        });
        expect(await hub.store.db.get("SELECT status FROM deliveries WHERE message_id=?", [queued.message.id])).toEqual({ status: "cancelled" });
        expect(stopTask).toHaveBeenCalledTimes(1);
        expect(work).toHaveBeenCalledTimes(2);
        expect((await hub.store.snapshot("owner", reader.id)).messages).toEqual([]);
        return;
      }
      if (longOutage) {
        await vi.waitFor(() => expect(teamworkRuntime.getRun(target, workflow.id)).toMatchObject({
          status: "failed", nodeStates: { author: { status: "disconnected", error: "node_host_disconnected" } },
        }), { timeout: 16_000 });
        outageTerminalMs = Date.now() - beforeReconnect;
        expect(outageTerminalMs).toBeGreaterThanOrEqual(12_000);
      }
      finishAuthor.resolve();
      await vi.waitFor(async () => expect((await authorMessages()).some(message =>
        message.authorId === botId && message.replyTo === accepted!.id && message.status === "complete")).toBe(true),
      { timeout: 6_000 });
      if (disconnected) {
        expect(conn.state.status).not.toBe("online");
        route.restore();
        await vi.waitFor(() => expect(conn.state).toMatchObject({ status: "online",
          routeSelection: { reason: "reconnected" } }), { timeout: 10_000 });
      }

      const reconnectMs = disconnected ? Date.now() - beforeReconnect : undefined;
      const result = await execution;
      const authorInputs = (await authorMessages()).filter(message => message.authorType === "user");
      const readerInputs = (await hub.store.snapshot("owner", reader.id)).messages.filter(message => message.authorType === "user");
      expect(authorInputs.map(message => message.id)).toEqual([accepted!.id]);
      const replyIds = (await authorMessages()).filter(message => message.authorId === botId && message.replyTo === accepted!.id
        && message.status === "complete").map(message => message.id);
      if (process.env.TEAMWORK_QA_EVIDENCE === "1") console.info(JSON.stringify({
        scenario, accepted: accepted!.id, input: accepted!.clientMsgId, replyIds, authorInputs: authorInputs.length,
        reconnectMs, outageTerminalMs, App: conn.state.status, route: conn.state.routeSelection?.reason, run: result.status,
        node: result.nodeStates.author?.status, error: result.nodeStates.author?.error, readerInputs: readerInputs.length,
      }));
      if (stopping || longOutage) {
        expect(result.status).toBe(stopping ? "stopped" : "failed");
        expect(teamworkRuntime.getRun(target, workflow.id)?.status).toBe(result.status);
        expect(replyIds).toHaveLength(1);
        expect(readerInputs).toEqual([]);
        expect(work).toHaveBeenCalledTimes(1);
        return;
      }
      expect(result).toMatchObject({ status: "completed", nodeStates: {
        author: { status: "completed", fullOutput: "Original author result" }, reader: { status: "completed" },
      } });
      expect(replyIds).toContain(result.nodeStates.author?.lastMessageId);
      expect(readerInputs).toHaveLength(1);
      expect(blocksText(readerInputs[0]!.blocks)).toContain("Original author result");
      expect(work.mock.calls.map(([entry]) => entry.conversationKey)).toEqual([
        buildCoreConversationKey(author.id), buildCoreConversationKey(reader.id),
      ]);
    } finally {
      finishAuthor.resolve();
      teamworkRuntime.setHostsProvider(() => []);
      connection?.close();
      await gateway?.disconnect();
      await route.close();
      await hub.close();
      await rm(state, { recursive: true, force: true, maxRetries: 3 });
    }
  }, 35_000,
);
