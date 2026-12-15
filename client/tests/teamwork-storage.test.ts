import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Message } from "../../src/client-protocol/index.js";
import { teamworkEdgeSchema, teamworkUpdateSchema, type TeamworkRun, type TeamworkWorkflow } from "../../src/client-protocol/teamwork.js";
import type { AdhdHost } from "../src/AdhdBoard.js";
import { teamworkRuntime } from "../src/teamwork/runtime-manager.js";
import { TeamworkOrchestrator } from "../src/teamwork/orchestrator.js";
import type { HubConnection } from "../src/connection.js";
import { deferred } from "../../tests/helpers/deferred.js";
import { HubHttpError } from "../src/http-error.js";
import { computeMessageHostId } from "../src/teamwork/permissions.js";
import {
  createTeamworkWorkflow,
  deleteTeamworkWorkflow,
  updateTeamworkWorkflow,
  updateTeamworkDraft,
  listTeamworkWorkflows,
  primaryTeamworkHost,
  readTeamworkDetail,
  saveTeamworkRun,
  teamworkStorageTarget,
  workflowConfig as editableWorkflowConfig,
} from "../src/teamwork/storage.js";

const config = {
  name: "Workflow A",
  description: "",
  triggerMode: "manual",
  questionPolicy: "auto_resolve",
  layoutPreset: "free",
  nodes: [],
  edges: [],
} satisfies Omit<TeamworkWorkflow, "id" | "revision" | "createdAt" | "updatedAt">;
const workflow: TeamworkWorkflow = { ...config, nodes: [], edges: [], id: "tw_fixture", revision: "rev_fixture", createdAt: 1, updatedAt: 1 };
const run: TeamworkRun = {
  id: "run_fixture", workflowId: workflow.id, goal: "Private result", triggerMode: "manual",
  questionPolicy: "auto_resolve", status: "completed", startedAt: 1, finishedAt: 2,
  nodeStates: {}, edgeStates: {}, resolvedQuestions: [],
};

function makeConnection(hostKey: string, userId: string, role = "owner", teamworkAvailable = true) {
  const state = { status: "offline", user: { id: userId, role } };
  const http = vi.fn();
  return { state, http, connection: { identity: { hubPublicKey: hostKey }, state, isReadOnly: false, teamworkAvailable, http } as unknown as HubConnection };
}

function teamworkHost(publicKey: string, connection: HubConnection): AdhdHost {
  return {
    host: {
      id: "host_a", name: "Host A", publicKey, deviceId: "device_a",
      databaseName: "db_a", registrationId: "registration_a", createdAt: 1, state: "ready",
    },
    connection,
  };
}

function stubBrowserStorage(canWrite = () => true) {
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => {
      if (!canWrite()) throw new DOMException("Fixture storage is full", "QuotaExceededError");
      storage.set(key, value);
    },
  });
  vi.stubGlobal("window", new EventTarget());
}

describe("Teamwork storage identity", () => {
  beforeEach(() => stubBrowserStorage());

  afterEach(() => vi.unstubAllGlobals());

  it.each(["local", "legacy Hub"])("rejects writes at quota and preserves %s data on reopen", async (mode) => {
    let writable = true;
    stubBrowserStorage(() => writable);
    const legacy = makeConnection("legacy_host", "owner_a", "owner", false);
    const target = mode === "local" ? teamworkStorageTarget() : teamworkStorageTarget(legacy.connection);
    const original = await createTeamworkWorkflow(config, target);
    const originalRun = { ...run, workflowId: original.id };
    await saveTeamworkRun(original.id, originalRun, target);
    writable = false;
    const changed = { ...config, name: "Unsaved edit" };
    const writes = [
      () => createTeamworkWorkflow(changed, target),
      () => updateTeamworkWorkflow(original.id, original.revision, changed, target),
      () => saveTeamworkRun(original.id, { ...originalRun, id: "new_run" }, target),
      () => deleteTeamworkWorkflow(original.id, original.revision, target),
    ];
    const results = [];
    for (const write of writes) results.push((await Promise.allSettled([write()]))[0]);
    expect(results).toEqual(writes.map(() => ({
      status: "rejected", reason: expect.objectContaining({ message: "teamwork_local_storage_failed" }),
    })));

    expect(await listTeamworkWorkflows(target)).toEqual([expect.objectContaining({
      id: original.id, name: original.name, revision: original.revision, latestRun: originalRun,
    })]);
    expect((await readTeamworkDetail(original.id, target))?.runs).toEqual([originalRun]);
  });

  it("rejects an offline Hub run cache write while retaining the last saved snapshot", async () => {
    let writable = true;
    stubBrowserStorage(() => writable);
    const host = makeConnection("host_a", "owner_a");
    host.state.status = "online";
    host.http.mockResolvedValueOnce({ items: [workflow] }).mockResolvedValueOnce(run);
    const target = teamworkStorageTarget(host.connection);
    await listTeamworkWorkflows(target);
    await saveTeamworkRun(workflow.id, run, target);

    host.state.status = "offline";
    writable = false;
    await expect(saveTeamworkRun(workflow.id, { ...run, id: "offline_run" }, target))
      .rejects.toThrow("teamwork_local_storage_failed");
    await expect(updateTeamworkWorkflow(workflow.id, workflow.revision, config, target))
      .rejects.toThrow("teamwork_host_offline");
    expect(await readTeamworkDetail(workflow.id, target)).toMatchObject({
      workflow: { latestRun: run }, runs: [run],
    });
    expect(host.http).toHaveBeenCalledTimes(2);
  });

  it("continues authoritative Hub reads and writes when the cache is full", async () => {
    stubBrowserStorage(() => false);
    const host = makeConnection("host_a", "owner_a");
    host.state.status = "online";
    const target = teamworkStorageTarget(host.connection);
    host.http.mockResolvedValueOnce({ items: [workflow] }).mockResolvedValueOnce(workflow)
      .mockResolvedValueOnce(workflow).mockResolvedValueOnce(run).mockResolvedValueOnce({ ok: true });

    await expect(listTeamworkWorkflows(target)).resolves.toEqual([workflow]);
    await expect(createTeamworkWorkflow(config, target)).resolves.toEqual(workflow);
    await expect(updateTeamworkWorkflow(workflow.id, workflow.revision, config, target)).resolves.toEqual(workflow);
    await expect(saveTeamworkRun(workflow.id, run, target)).resolves.toBeUndefined();
    await expect(deleteTeamworkWorkflow(workflow.id, workflow.revision, target)).resolves.toBeUndefined();
    expect(host.http.mock.calls.map(([, init]) => init?.method ?? "GET")).toEqual(["GET", "POST", "PUT", "POST", "DELETE"]);
  });

  it.each([
    { action: "switching to watch mode", edit: { triggerMode: "watch" as const } },
    { action: "renaming", edit: { name: "Renamed workflow" } },
  ])("sends only workflow config when $action from the sidebar", async ({ edit }) => {
    const host = makeConnection("host_a", "owner_a");
    host.state.status = "online";
    const target = teamworkStorageTarget(host.connection);
    const node = {
      id: "node_a", kind: "bot" as const, hostId: "host_a", hostPublicKey: "host_a", hostName: "Host A",
      botId: "bot_a", botName: "Bot A", conversationId: "conv_a", conversationTitle: "Fixture chat",
      role: "Review the draft", x: 15, y: 20,
    };
    const savedConfig = {
      ...config,
      description: "Fixture description",
      draftGoal: "Preserve the draft goal",
      questionPolicy: "pause_branch" as const,
      layoutPreset: "vertical" as const,
      nodes: [node, { ...node, id: "node_b", botId: "bot_b" }],
      edges: [
        teamworkEdgeSchema.parse({ id: "edge_ab", fromNodeId: "node_a", toNodeId: "node_b", taskPrompt: "Review this" }),
        teamworkEdgeSchema.parse({ id: "edge_ba", fromNodeId: "node_b", toNodeId: "node_a" }),
      ],
    };
    const row = {
      ...workflow,
      ...savedConfig,
      latestRun: run,
      rowKey: JSON.stringify([target.key, workflow.id]),
      source: { target },
    };
    host.http.mockImplementationOnce((_path: string, init: RequestInit) => {
      const { config: accepted } = teamworkUpdateSchema.parse(JSON.parse(String(init.body)));
      return Promise.resolve({ ...workflow, ...accepted, revision: "rev_updated" });
    });

    const expected = { ...savedConfig, ...edit };
    await expect(updateTeamworkDraft(row, { ...editableWorkflowConfig(row), ...edit }, row.source.target))
      .resolves.toMatchObject({ ...expected, revision: "rev_updated" });
    expect(host.http).toHaveBeenCalledTimes(1);
    const [path, init] = host.http.mock.calls[0]!;
    expect(path).toBe(`/api/teamworks/${workflow.id}`);
    expect(init.method).toBe("PUT");
    expect(JSON.parse(init.body)).toEqual({ revision: workflow.revision, config: expected });
  });

  it("chooses the explicit host for both lists and canvases even when another host is online", () => {
    const first = makeConnection("host_a", "owner_a");
    const second = makeConnection("host_b", "owner_b");
    first.state.status = "online";
    const hosts = [
      { connection: first.connection, host: { id: "host_a", state: "ready" } } as AdhdHost,
      { connection: second.connection, host: { id: "host_b", state: "ready" } } as AdhdHost,
    ];
    expect(primaryTeamworkHost(hosts, "host_b")).toBe(hosts[1]);
    expect(primaryTeamworkHost([{ ...hosts[1]!, blocked: true }, hosts[0]!], "host_b")).toBeUndefined();
  });

  it("isolates workflow and run fallback by host and owner even for identical workflow IDs", async () => {
    const first = makeConnection("host_a", "owner_a");
    const second = makeConnection("host_b", "owner_a");
    const otherOwner = makeConnection("host_a", "owner_b");
    const member = makeConnection("host_a", "owner_a", "member");
    first.state.status = "online";
    first.http.mockResolvedValue({ items: [workflow] });
    await listTeamworkWorkflows(teamworkStorageTarget(first.connection));
    first.state.status = "offline";
    await saveTeamworkRun(workflow.id, run, teamworkStorageTarget(first.connection));

    expect((await readTeamworkDetail(workflow.id, teamworkStorageTarget(first.connection)))?.runs).toEqual([run]);
    for (const connection of [second.connection, otherOwner.connection, member.connection]) {
      expect(await listTeamworkWorkflows(teamworkStorageTarget(connection))).toEqual([]);
      expect(await readTeamworkDetail(workflow.id, teamworkStorageTarget(connection))).toBeUndefined();
    }
  });

  it("keeps unmarked legacy data available only to the local-only mode", async () => {
    localStorage.setItem("tarobird:teamwork:workflows:v1", JSON.stringify([workflow]));
    localStorage.setItem("tarobird:teamwork:runs:v1", JSON.stringify({ [workflow.id]: [run] }));
    expect((await readTeamworkDetail(workflow.id))?.runs).toEqual([run]);
    const owner = makeConnection("host_a", "owner_a", "owner", false);
    expect(await readTeamworkDetail(workflow.id, teamworkStorageTarget(owner.connection))).toBeUndefined();
    const created = await createTeamworkWorkflow({ ...workflowConfig(), name: "Host-only workflow" }, teamworkStorageTarget(owner.connection));
    expect(await listTeamworkWorkflows(teamworkStorageTarget(owner.connection))).toEqual([created]);
    expect(await listTeamworkWorkflows()).toEqual([{ ...workflow, latestRun: run, updatedAt: run.finishedAt }]);
    expect(JSON.parse(localStorage.getItem("tarobird:teamwork:workflows:v1")!)).toEqual([workflow]);
  });
});

function workflowConfig() {
  return { ...config, nodes: [], edges: [] };
}

describe("Teamwork Hub storage", () => {
  beforeEach(() => stubBrowserStorage());

  afterEach(() => vi.unstubAllGlobals());

  it("surfaces advertised Hub mutation failures without creating local progress", async () => {
    const host = makeConnection("host_a", "owner_a");
    host.state.status = "online";
    const target = teamworkStorageTarget(host.connection);
    host.http.mockResolvedValueOnce({ items: [workflow] });
    await listTeamworkWorkflows(target);
    host.http.mockRejectedValueOnce(new HubHttpError(404, "teamwork_not_found"));
    await expect(updateTeamworkWorkflow(workflow.id, workflow.revision, workflowConfig(), target)).rejects.toMatchObject({ status: 404 });
    host.http.mockRejectedValueOnce(new HubHttpError(500, "server_error"));
    await expect(deleteTeamworkWorkflow(workflow.id, workflow.revision, target)).rejects.toMatchObject({ status: 500 });
    host.state.status = "offline";
    expect(await listTeamworkWorkflows(target)).toEqual([workflow]);
    await expect(createTeamworkWorkflow(workflowConfig(), target)).rejects.toMatchObject({ status: 0 });
  });

  it("serializes snapshots on the starting host and leaves a newly authenticated owner untouched", async () => {
    const first = makeConnection("host_a", "owner_a");
    first.state.status = "online";
    const target = teamworkStorageTarget(first.connection);
    const remote = deferred<unknown>();
    first.http.mockReturnValueOnce(remote.promise);
    const initial = saveTeamworkRun(workflow.id, { ...run, snapshotSequence: 1, status: "running" }, target);
    await vi.waitFor(() => expect(first.http).toHaveBeenCalledTimes(1));
    const final = saveTeamworkRun(workflow.id, { ...run, snapshotSequence: 2 }, target);
    first.state.user.id = "owner_b";
    remote.resolve(run);
    await Promise.all([initial, final]);
    expect(first.http).toHaveBeenCalledTimes(1);
    expect(JSON.parse(first.http.mock.calls[0]![1].body).run.snapshotSequence).toBe(1);
    expect(await listTeamworkWorkflows(target)).toEqual([]);
  });

  it("sends the newest waiting snapshot after the in-flight write settles", async () => {
    const host = makeConnection("host_a", "owner_a");
    host.state.status = "online";
    const target = teamworkStorageTarget(host.connection);
    const pending = deferred<unknown>();
    host.http.mockReturnValueOnce(pending.promise);
    const first = saveTeamworkRun(workflow.id, { ...run, snapshotSequence: 1, status: "running" }, target);
    await vi.waitFor(() => expect(host.http).toHaveBeenCalledTimes(1));
    const second = saveTeamworkRun(workflow.id, { ...run, snapshotSequence: 2, status: "running" }, target);
    const final = saveTeamworkRun(workflow.id, { ...run, snapshotSequence: 3 }, target);
    expect(host.http).toHaveBeenCalledTimes(1);
    pending.resolve(run);
    await Promise.all([first, second, final]);
    expect(host.http.mock.calls.map(([, init]) => JSON.parse(init.body).run.snapshotSequence)).toEqual([1, 3]);
  });

  it("keeps pending requests from publishing a prior owner's workflow list", async () => {
    const host = makeConnection("host_a", "owner_a");
    host.state.status = "online";
    const remote = deferred<unknown>();
    host.http.mockReturnValue(remote.promise);
    const pending = listTeamworkWorkflows(teamworkStorageTarget(host.connection));
    host.state.user.id = "owner_b";
    remote.resolve({ items: [workflow] });
    expect(await pending).toEqual([]);
  });

  it("retries a revision conflict caused only by background bindings while preserving canvas edits", async () => {
    const host = makeConnection("host_a", "owner_a");
    host.state.status = "online";
    const target = teamworkStorageTarget(host.connection);
    const fixtureNode = {
      id: "node_a", kind: "bot", hostId: "host_a", hostPublicKey: "pk_a", hostName: "Host A", botId: "bot_a",
      botName: "Bot A", conversationTitle: "", role: "", x: 0, y: 0,
    } as const;
    const base = { ...workflow, nodes: [fixtureNode, { ...fixtureNode, id: "node_b", botId: "bot_b" }] };
    const remote = {
      ...base,
      revision: "rev_remote",
      nodes: base.nodes.map(node => ({ ...node, conversationId: "conv_remote", conversationTitle: "Started at Hub" })),
    };
    const draft = {
      ...workflowConfig(),
      name: "Edited name",
      nodes: [
        { ...fixtureNode, x: 15 },
        { ...base.nodes[1]!, conversationId: "conv_manual", conversationTitle: "Manual binding" },
      ],
    };
    host.http.mockRejectedValueOnce(new HubHttpError(409, "teamwork_conflict"));
    host.http.mockResolvedValueOnce({ workflow: remote, runs: [] });
    host.http.mockResolvedValueOnce(remote);
    await updateTeamworkDraft(base, draft, target);
    const submitted = JSON.parse(host.http.mock.calls[2]![1].body);
    expect(submitted).toMatchObject({ revision: remote.revision, config: {
      name: "Edited name",
      nodes: [
        { x: 15, conversationId: "conv_remote" },
        { conversationId: "conv_manual" },
      ],
    } });
    host.http.mockRejectedValueOnce(new HubHttpError(409, "teamwork_conflict"));
    host.http.mockResolvedValueOnce({ workflow: { ...remote, name: "Concurrent edit" }, runs: [] });
    await expect(updateTeamworkDraft(base, draft, target)).rejects.toMatchObject({ status: 409 });
    expect(host.http).toHaveBeenCalledTimes(5);
  });
});

describe("Teamwork runtime storage target", () => {
  beforeEach(() => stubBrowserStorage());

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("waits for Hub admission before creating any conversations and propagates a conflict", async () => {
    const host = makeConnection("admission_host", "owner_a");
    host.state.status = "online";
    const createConversation = vi.fn();
    const connection = Object.assign(host.connection, { createConversation });
    teamworkRuntime.setHostsProvider(() => [teamworkHost("admission_host", connection)]);
    const admit = deferred<unknown>();
    host.http.mockReturnValueOnce(admit.promise);
    const target = teamworkStorageTarget(connection);
    const candidate = teamworkRuntime.start(target, workflow.id, {
      ...workflowConfig(), triggerMode: "watch",
      nodes: [{
        id: "node_a", kind: "bot", hostId: "host_a", hostPublicKey: "admission_host", hostName: "Host A",
        botId: "bot_a", botName: "Bot A", conversationTitle: "", role: "", x: 0, y: 0,
      }],
    }, "Fixture Goal");
    const rejected = expect(candidate).rejects.toMatchObject({ status: 409 });
    await vi.waitFor(() => expect(host.http).toHaveBeenCalledTimes(1));
    expect(createConversation).not.toHaveBeenCalled();
    admit.reject(new HubHttpError(409, "teamwork_active_run"));
    await rejected;
    expect(createConversation).not.toHaveBeenCalled();
    expect(teamworkRuntime.getRun(target, workflow.id)).toBeUndefined();
  });

  it.each(["no edit", "unrelated edit", "manual binding"] as const)(
    "persists the first join conversation from retry and reuses the saved binding after reopen (%s)",
    async edit => {
      const owner = makeConnection("binding_host", "owner_a");
      const worker = makeConnection("binding_worker", "owner_a");
      owner.state.status = worker.state.status = "online";
      const target = teamworkStorageTarget(owner.connection);
      const sourceHost = await computeMessageHostId("binding_worker");
      const targetHost = await computeMessageHostId("binding_host");
      const nodes = ["a", "b", "j"].map(id => ({
        id, kind: "bot" as const, hostId: id === "b" ? "host_b" : "host_a",
        hostPublicKey: id === "b" ? "binding_worker" : "binding_host", hostName: "Fixture host",
        botId: `bot_${id}`, botName: id, conversationTitle: "", role: "", x: 0, y: 0,
      }));
      const edges = ["a", "b"].map(id => teamworkEdgeSchema.parse({
        id: `${id}j`, fromNodeId: id, toNodeId: "j", relation: "merge", mergePolicy: "all",
      }));
      let stored: TeamworkWorkflow = { ...workflow, id: `binding_${edit.replaceAll(" ", "_")}`, nodes, edges };
      let savedRun: TeamworkRun | undefined;
      let revision = 0;
      let firstWorkerTurn = true;
      let races = 0;
      let retryClaims = 0;
      const messages = new Map<string, Message[]>();
      const createConversation = vi.fn(async (frame: { botIds: string[]; title: string }) => ({
        id: `chat_${frame.botIds[0]}`,
        title: frame.title,
      }));
      const send = vi.fn(async (frame: { conversationId: string; clientMsgId: string; mentions: string[]; text: string }) => {
        const bot = frame.mentions[0]!;
        const failed = bot === "bot_b" && firstWorkerTurn;
        if (bot === "bot_b") firstWorkerTurn = false;
        const request: Message = {
          id: `input_${frame.clientMsgId}`, conversationId: frame.conversationId, clientMsgId: frame.clientMsgId,
          authorType: "user", authorId: "owner_a", status: "complete", version: 1,
          createdAt: Date.now(), blocks: [{ type: "text", text: frame.text }],
        };
        const reply: Message = {
          ...request, id: `reply_${frame.clientMsgId}`, clientMsgId: undefined, replyTo: request.id,
          authorType: "bot", authorId: bot, status: failed ? "error" : "complete",
          blocks: [{ type: "text", text: failed ? "Worker failed" : `Output from ${bot}` }],
        };
        messages.set(frame.conversationId, [...(messages.get(frame.conversationId) ?? []), request, reply]);
      });
      const transport = {
        createConversation, send, subscribe: () => () => undefined,
        cache: { messages: async (id: string) => messages.get(id) ?? [] },
      };
      Object.assign(owner.connection, transport);
      Object.assign(worker.connection, transport);
      const workerHost = teamworkHost("binding_worker", worker.connection);
      teamworkRuntime.setHostsProvider(() => [
        teamworkHost("binding_host", owner.connection),
        { ...workerHost, host: { ...workerHost.host, id: "host_b" } },
      ]);
      worker.http.mockImplementation(async (path: string) => {
        expect(path).toBe("/api/teamworks/attest");
        return { botId: "bot_b" };
      });
      owner.http.mockImplementation(async (path: string, init?: RequestInit) => {
        if (path === "/api/bot-messages/cross-host-grants") return {
          revision: "0".repeat(64), host: { id: targetHost, name: "Fixture owner" },
          hosts: [{ id: sourceHost, name: "Fixture worker", available: true }],
          bots: [{ id: "bot_j", name: "Join", online: true }],
          grants: [{ sourceHost, sourceBot: "bot_b", targetBot: "bot_j" }],
        };
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        if (path === "/api/teamworks/handoff") {
          await send({ ...body.intent, mentions: [body.intent.targetBot] });
          return { messageId: body.intent.clientMsgId };
        }
        if (path.endsWith("/runs")) return savedRun = body.run as TeamworkRun;
        if (path.endsWith("/retry")) {
          expect(body).toMatchObject({ revision: stored.revision, nodeId: "b", expectedSequence: savedRun?.snapshotSequence });
          retryClaims++;
          return savedRun = { ...savedRun!, status: "running", finishedAt: undefined, snapshotSequence: body.expectedSequence + 1 };
        }
        expect(path).toBe(`/api/teamworks/${stored.id}`);
        if (init?.method === "PUT") {
          const bindsJoin = body.config.nodes.some((node: TeamworkWorkflow["nodes"][number]) => node.id === "j" && node.conversationId);
          if (bindsJoin && edit !== "no edit" && races === 0) {
            races++;
            stored = {
              ...stored,
              revision: `binding_rev_${++revision}`,
              name: "Concurrently edited workflow",
              nodes: stored.nodes.map(node => edit === "manual binding" && node.id === "j" ? {
                ...node, kind: "conversation", conversationId: "chat_manual", conversationTitle: "Owner's choice",
              } : node),
            };
          }
          if (body.revision !== stored.revision) throw new HubHttpError(409, "teamwork_conflict");
          return stored = { ...stored, ...body.config, revision: `binding_rev_${++revision}` };
        }
        return { workflow: stored, runs: savedRun ? [savedRun] : [] };
      });

      const initial = await teamworkRuntime.start(target, stored.id, editableWorkflowConfig(stored), "First run");
      expect(initial).toMatchObject({ status: "failed", nodeStates: { a: { status: "completed" }, b: { status: "failed" }, j: { status: "idle" } } });
      const beforeRetry = (await readTeamworkDetail(stored.id, target))!.workflow;
      expect(beforeRetry.nodes.map(node => node.conversationId)).toEqual(["chat_bot_a", "chat_bot_b", undefined]);
      expect(createConversation).toHaveBeenCalledTimes(2);

      await teamworkRuntime.retryNode(target, beforeRetry, initial, "b");
      expect(retryClaims).toBe(1);
      expect(teamworkRuntime.getRun(target, stored.id)).toMatchObject({ status: "completed", nodeStates: {
        a: initial.nodeStates.a, b: { status: "completed" }, j: { status: "completed" },
      } });
      expect(send.mock.calls.map(([frame]) => frame.mentions[0]).sort()).toEqual(["bot_a", "bot_b", "bot_b", "bot_j"]);
      expect(createConversation).toHaveBeenCalledTimes(3);

      const reopened = (await readTeamworkDetail(stored.id, target))!.workflow;
      const expectedJoin = edit === "manual binding" ? "chat_manual" : "chat_bot_j";
      expect(reopened.nodes.map(node => node.conversationId)).toEqual(["chat_bot_a", "chat_bot_b", expectedJoin]);
      expect(reopened.nodes.find(node => node.id === "j")?.conversationTitle)
        .toBe(edit === "manual binding" ? "Owner's choice" : "Workflow A · j");
      if (edit !== "no edit") {
        expect(races).toBe(1);
        expect(reopened.name).toBe("Concurrently edited workflow");
      }

      const rerun = await teamworkRuntime.start(target, reopened.id, editableWorkflowConfig(reopened), "Reopened run");
      expect(rerun.status).toBe("completed");
      expect(send.mock.calls.filter(([frame]) => frame.mentions[0] === "bot_j").map(([frame]) => frame.conversationId))
        .toEqual(["chat_bot_j", expectedJoin]);
      expect(createConversation).toHaveBeenCalledTimes(3);
    },
  );

  it("keeps active IDs and snapshots separate and accepts a stop from another device", async () => {
    // The watcher uses a fake clock while IndexedDB must advance its own tasks.
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
    const first = makeConnection("watch_host_a", "owner_a");
    const second = makeConnection("watch_host_b", "owner_a");
    first.state.status = "online";
    second.state.status = "online";
    const from = teamworkStorageTarget(first.connection);
    const other = teamworkStorageTarget(second.connection);
    let hubRun: TeamworkRun | undefined;
    first.http.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path.endsWith("/runs") && init?.method === "POST") {
        hubRun = JSON.parse(String(init.body)).run;
        return hubRun;
      }
      return { workflow, runs: hubRun ? [hubRun] : [] };
    });
    const watching = await teamworkRuntime.start(from, workflow.id, { ...workflowConfig(), triggerMode: "watch" }, "Watch");
    expect(watching.snapshotSequence).toBe(2);
    expect(teamworkRuntime.getRun(other, workflow.id)).toBeUndefined();
    await vi.advanceTimersByTimeAsync(0);
    expect(first.http.mock.calls.map(([, init]) => JSON.parse(init.body).run.snapshotSequence)).toEqual([1, 2]);
    expect(second.http).not.toHaveBeenCalled();
    hubRun = { ...watching, status: "stopped", finishedAt: 3 };
    await vi.advanceTimersByTimeAsync(2_500);
    expect(teamworkRuntime.getRun(from, workflow.id)?.status).toBe("stopped");
    expect(teamworkRuntime.isRunning(from, workflow.id)).toBe(false);
    expect(second.http).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("uses the Hub retry receipt before sending and persists the failure under the private claim", async () => {
    const host = makeConnection("retry_host", "owner_a");
    host.state.status = "online";
    const send = vi.fn(async () => { throw new Error("retry_send_failed"); });
    const connection = Object.assign(host.connection, { send });
    teamworkRuntime.setHostsProvider(() => [teamworkHost("retry_host", connection)]);
    const stored = { ...workflow, nodes: [{
      id: "node_a", kind: "bot" as const, hostId: "host_a", hostPublicKey: "retry_host", hostName: "Host A",
      botId: "bot_a", botName: "Bot A", conversationId: "conv_a", conversationTitle: "Conversation", role: "", x: 0, y: 0,
    }] };
    const target = teamworkStorageTarget(connection);
    const failed: TeamworkRun = {
      ...run, status: "failed", snapshotSequence: 7,
      nodeStates: { node_a: { status: "failed", roundsCompleted: 0 } },
    };
    const admission = deferred<unknown>();
    host.http.mockReturnValueOnce(admission.promise);
    const retry = teamworkRuntime.retryNode(target, stored, failed, "node_a");
    const rejected = expect(retry).rejects.toThrow("retry_send_failed");
    await vi.waitFor(() => expect(host.http).toHaveBeenCalledTimes(1));
    expect(send).not.toHaveBeenCalled();
    await expect(teamworkRuntime.retryNode(target, stored, failed, "node_a")).rejects.toThrow("teamwork_active_run");
    const [route, request] = host.http.mock.calls[0]!;
    const claim = JSON.parse(request.body);
    expect(route).toBe(`/api/teamworks/${workflow.id}/runs/${failed.id}/retry`);
    expect(claim).toMatchObject({ nodeId: "node_a", revision: workflow.revision, expectedSequence: 7 });
    admission.resolve({ ...failed, status: "running", snapshotSequence: 8, finishedAt: undefined });
    await rejected;
    await vi.waitFor(() => {
      const terminal = host.http.mock.calls.find(([, init]) => JSON.parse(init.body).run?.status === "failed");
      expect(terminal).toBeDefined();
      expect(JSON.parse(terminal![1].body)).toMatchObject({
        retryClaimId: claim.claimId,
        run: { snapshotSequence: 11, nodeStates: { node_a: { status: "failed", error: "retry_send_failed" } } },
      });
    });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("persists the App's completed branch when it stops ahead of a pending Hub progress write", async () => {
    const host = makeConnection("app_stop_host", "owner_a");
    host.state.status = "online";
    const target = teamworkStorageTarget(host.connection);
    const connection = Object.assign(host.connection, { cache: { messages: vi.fn(async () => []) } });
    teamworkRuntime.setHostsProvider(() => [teamworkHost("app_stop_host", connection)]);
    const config = {
      ...workflowConfig(),
      nodes: ["done", "pending"].map(id => ({
        id, kind: "conversation" as const, hostId: "host_a", hostPublicKey: "app_stop_host", hostName: "Host A",
        botId: `bot_${id}`, botName: id, conversationId: `conv_${id}`, conversationTitle: id, role: "", x: 0, y: 0,
      })),
    };
    const pendingProgress = deferred<void>();
    const lateResult = deferred<{ output: string; artifacts: [] }>();
    let hubRun: TeamworkRun | undefined;
    let progressHeld = false;
    const execute = vi.spyOn(TeamworkOrchestrator.prototype as unknown as {
      executeNodeTurn(input: { node: { id: string } }): Promise<{ output: string; artifacts: [] }>;
    }, "executeNodeTurn").mockImplementation(({ node }) => node.id === "pending"
      ? lateResult.promise
      : Promise.resolve({ output: "Completed in App", artifacts: [] }));
    host.http.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path.endsWith("/runs")) {
        const snapshot = JSON.parse(String(init?.body)).run as TeamworkRun;
        if (snapshot.status === "running" && (snapshot.snapshotSequence ?? 0) > 1 && !progressHeld) {
          progressHeld = true;
          await pendingProgress.promise;
        }
        hubRun = snapshot;
        return hubRun;
      }
      if (path.endsWith("/stop")) return hubRun?.status === "stopped" ? hubRun : { ...hubRun, status: "stopped", finishedAt: Date.now() };
      return { workflow, runs: hubRun ? [hubRun] : [] };
    });
    const started = teamworkRuntime.start(target, workflow.id, config, "Fixture");
    try {
      await vi.waitFor(() => {
        expect(progressHeld).toBe(true);
        expect(teamworkRuntime.getRun(target, workflow.id)?.nodeStates.done?.fullOutput).toBe("Completed in App");
      });
      const active = teamworkRuntime.getRun(target, workflow.id)!;
      const stopping = teamworkRuntime.stop(target, workflow.id, active);
      expect((await readTeamworkDetail(workflow.id, target))?.runs[0]).toMatchObject({
        status: "stopped", nodeStates: { done: { status: "completed", fullOutput: "Completed in App" } },
      });
      pendingProgress.resolve();
      const stopped = await stopping;
      expect(stopped).toMatchObject({
        status: "stopped",
        nodeStates: {
          done: { status: "completed", fullOutput: "Completed in App" },
          pending: { status: "idle", error: "teamwork_stopped" },
        },
      });
      expect(hubRun).toEqual(stopped);
      expect(host.http.mock.calls.at(-1)?.[0]).toBe(`/api/teamworks/${workflow.id}/runs/${active.id}/stop`);
    } finally {
      lateResult.resolve({ output: "Late result", artifacts: [] });
      pendingProgress.resolve();
      await started;
      execute.mockRestore();
    }
  });

  it("keeps a newer completed run selected when the older stop receipt arrives", async () => {
    const host = makeConnection("delayed_stop_host", "owner_a");
    host.state.status = "online";
    const target = teamworkStorageTarget(host.connection);
    const receipt = deferred<TeamworkRun>();
    const older: TeamworkRun = { ...run, status: "running", finishedAt: undefined };
    host.http.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path.endsWith("/stop")) return receipt.promise;
      if (path.endsWith("/runs")) return JSON.parse(String(init?.body)).run;
      if (path === "/api/teamworks") return { items: [workflow] };
      return { workflow, runs: [] };
    });
    await listTeamworkWorkflows(target);

    const stopping = teamworkRuntime.stop(target, workflow.id, older);
    const next = await teamworkRuntime.start(target, workflow.id, workflowConfig(), "New run");
    expect(next.status).toBe("completed");
    receipt.resolve({ ...older, status: "stopped", finishedAt: next.finishedAt });
    expect((await stopping).status).toBe("stopped");
    expect(teamworkRuntime.getRun(target, workflow.id)?.id).toBe(next.id);
    host.state.status = "offline";
    await saveTeamworkRun(workflow.id, older, target, false);
    expect((await readTeamworkDetail(workflow.id, target))?.runs.map(item => [item.id, item.status]))
      .toEqual([[next.id, "completed"], [older.id, "stopped"]]);
  });

  it("sends stop and deletion to the owning Hub for a run created elsewhere", async () => {
    const host = makeConnection("external_host", "owner_a");
    host.state.status = "online";
    const target = teamworkStorageTarget(host.connection);
    const external = { ...run, status: "running" as const, finishedAt: undefined };
    const stopped = { ...external, status: "stopped", finishedAt: 3 };
    host.http.mockResolvedValueOnce(stopped);
    await expect(teamworkRuntime.stop(target, workflow.id, external)).resolves.toEqual(stopped);
    expect(host.http).toHaveBeenNthCalledWith(1, `/api/teamworks/${workflow.id}/runs/${external.id}/stop`, expect.objectContaining({ method: "POST" }));
    await deleteTeamworkWorkflow(workflow.id, workflow.revision, target);
    expect(host.http).toHaveBeenNthCalledWith(2, `/api/teamworks/${workflow.id}`, expect.objectContaining({ method: "DELETE" }));
  });
});
