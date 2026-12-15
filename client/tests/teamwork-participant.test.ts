import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TEAMWORK_PARTICIPANT_CAPABILITY } from "../../src/client-protocol/teamwork-participant.js";
import { TEAMWORK_STOP_CAPABILITY } from "../../src/client-protocol/teamwork-stop.js";
import { teamworkEdgeSchema, type TeamworkRun, type TeamworkWorkflow } from "../../src/client-protocol/teamwork.js";
import { deferred } from "../../tests/helpers/deferred.js";
import type { AdhdHost } from "../src/AdhdBoard.js";
import type { HubConnection } from "../src/connection.js";
import { HubHttpError } from "../src/http-error.js";
import { TeamworkParticipants } from "../src/teamwork/participant-runtime.js";
import { listTeamworkWorkflows, teamworkStorageTarget, workflowConfig } from "../src/teamwork/storage.js";

const route = "/api/teamworks/participant";
const originApi = "/api/teamworks/tw_saved";

function owner(hostKey: string, status = "online", supports = true) {
  const state = { status, user: { id: `owner_${hostKey}`, role: "owner" },
    hostCapabilities: supports ? [TEAMWORK_PARTICIPANT_CAPABILITY, TEAMWORK_STOP_CAPABILITY] : [] };
  const http = vi.fn<(path: string, init?: RequestInit) => Promise<unknown>>();
  const connection = { identity: { hubPublicKey: hostKey }, state, isReadOnly: false, teamworkAvailable: true, http } as unknown as HubConnection;
  const entry: AdhdHost = {
    connection,
    host: { id: hostKey, name: hostKey, publicKey: hostKey, deviceId: hostKey, databaseName: hostKey, registrationId: hostKey, createdAt: 0, state: "ready" },
  };
  return { state, http, connection, entry };
}

function node(id: string, host: string) {
  return { id, kind: "bot" as const, hostId: host, hostPublicKey: host, hostName: host, botId: `bot_${host}`, botName: host, conversationTitle: "", role: "", x: 0, y: 0 };
}

const workflow: TeamworkWorkflow = {
  id: "tw_saved", revision: "rev_saved", createdAt: 1, updatedAt: 1, name: "Saved workflow", description: "",
  draftGoal: "Preserve the saved draft", triggerMode: "manual", questionPolicy: "pause_branch", layoutPreset: "free",
  nodes: [node("review", "peer"), node("draft", "coordinator")],
  edges: [teamworkEdgeSchema.parse({ id: "edge", fromNodeId: "draft", toNodeId: "review" })],
};

function snapshot(overrides: Partial<TeamworkRun> = {}): TeamworkRun {
  return {
    id: `twp_${"2".repeat(32)}`, workflowId: workflow.id, goal: "Fixture goal", triggerMode: "manual", questionPolicy: "pause_branch",
    status: "running", snapshotSequence: 2, startedAt: 10, nodeStates: {}, edgeStates: {}, resolvedQuestions: [], ...overrides,
  };
}

function rig(originOnline = false, peerSupports = true) {
  const source = owner("origin", originOnline ? "online" : "offline");
  const coordinator = owner("coordinator");
  const peer = owner("peer", "online", peerSupports);
  const hosts = [source.entry, coordinator.entry, peer.entry];
  const publish = vi.fn();
  return { source, coordinator, peer, hosts, publish, target: teamworkStorageTarget(source.connection), runtime: new TeamworkParticipants(() => hosts, publish) };
}

function body(init?: RequestInit) {
  return JSON.parse(String(init?.body));
}

async function previouslySaved(source: ReturnType<typeof owner>, saved = workflow) {
  const status = source.state.status;
  source.state.status = "online";
  source.http.mockResolvedValueOnce({ items: [saved] });
  await listTeamworkWorkflows(teamworkStorageTarget(source.connection));
  source.http.mockClear();
  source.state.status = status;
}

beforeEach(() => {
  const cache = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (key: string) => cache.get(key) ?? null, setItem: (key: string, value: string) => cache.set(key, value) });
  vi.stubGlobal("window", new EventTarget());
});

afterEach(() => vi.unstubAllGlobals());

it("prepares the peer before coordinating a saved workflow whose storage host is offline", async () => {
  const { source, coordinator, peer, runtime, target } = rig();
  await previouslySaved(source);
  const ready = deferred<void>();
  peer.http.mockImplementation(async (path) => {
    if (path === `${route}/prepare`) await ready.promise;
    return { ok: true };
  });
  let run: TeamworkRun | undefined;
  coordinator.http.mockImplementation(async (path, init) => {
    if (path === `${route}/start`) return run = snapshot({ id: body(init).runId });
    if (path === `${route}/stop`) return run = { ...run!, status: "stopped", snapshotSequence: 3 };
    return run ? { detail: { workflow, runs: [run] } } : {};
  });
  const admission = runtime.start(target, workflow, "Fixture goal");
  await vi.waitFor(() => expect(peer.http).toHaveBeenCalledWith(`${route}/prepare`, expect.anything()));
  expect(coordinator.http.mock.calls.some(([path]) => path === `${route}/start`)).toBe(false);
  ready.resolve();
  const accepted = await admission;
  expect(accepted?.id).toMatch(/^twp_[a-f0-9]{32}$/);
  const request = { originKey: "origin", workflowId: workflow.id, revision: workflow.revision,
    config: workflowConfig(workflow), goal: "Fixture goal", runId: accepted?.id };
  expect(body(peer.http.mock.calls[0]?.[1])).toEqual(request);
  expect(body(coordinator.http.mock.calls.find(([path]) => path === `${route}/start`)?.[1])).toEqual(request);
  expect(accepted?.status).toBe("running");
  await runtime.reply(target, workflow, accepted!, "peer", { nodeId: "review", messageId: "msg_question", text: "Continue" });
  expect(body(peer.http.mock.calls.find(([path]) => path === `${route}/reply`)?.[1])).toEqual({
    originKey: "origin", workflowId: workflow.id, runId: accepted?.id,
    input: { nodeId: "review", messageId: "msg_question", text: "Continue" },
  });
  await expect(runtime.stop(target, workflow, accepted!)).resolves.toMatchObject({ status: "stopped" });
  expect(source.http).not.toHaveBeenCalled();
});

it("keeps watch, upstream-resolve and older participant owners on the existing execution path", async () => {
  const { coordinator, peer, runtime, target } = rig();
  await expect(runtime.start(target, { ...workflow, triggerMode: "watch" }, "Fixture goal")).resolves.toBeUndefined();
  await expect(runtime.start(target, { ...workflow, questionPolicy: "upstream_resolve" }, "Fixture goal")).resolves.toBeUndefined();
  peer.state.hostCapabilities = [];
  await expect(runtime.start(target, workflow, "Fixture goal")).resolves.toBeUndefined();
  peer.state.hostCapabilities = [TEAMWORK_PARTICIPANT_CAPABILITY];
  peer.state.user.role = "member";
  await expect(runtime.start(target, workflow, "Fixture goal")).resolves.toBeUndefined();
  expect(coordinator.http).not.toHaveBeenCalled();
  expect(peer.http).not.toHaveBeenCalled();
});

it("halts after a failed prepare and reuses the same run ID after an unconfirmed start", async () => {
  const { source, coordinator, peer, runtime, target } = rig();
  await previouslySaved(source);
  coordinator.http.mockResolvedValue({});
  peer.http.mockRejectedValueOnce(new HubHttpError(409, "fixture_prepare_rejected"));
  await expect(runtime.start(target, workflow, "Fixture goal")).rejects.toThrow("fixture_prepare_rejected");
  expect(coordinator.http.mock.calls.some(([path]) => path === `${route}/start`)).toBe(false);
  peer.http.mockResolvedValue({ ok: true });
  const requests: string[] = [];
  coordinator.http.mockImplementation(async (path, init) => {
    if (path !== `${route}/start`) return {};
    requests.push(body(init).runId);
    if (requests.length === 1) throw new TypeError("Connection lost");
    return snapshot({ id: requests[0] });
  });
  await expect(runtime.start(target, workflow, "Fixture goal")).rejects.toThrow("teamwork_participant_start_unconfirmed");
  await expect(runtime.start(target, workflow, "Another goal")).rejects.toThrow("teamwork_participant_start_unconfirmed");
  await expect(runtime.start(target, workflow, "Fixture goal")).resolves.toMatchObject({ id: requests[0] });
  expect(requests).toEqual([requests[0], requests[0]]);
});

it("retains progress from the coordinator and mirrors only the compatible binding on origin reconnect", async () => {
  const { source, coordinator, runtime, target, publish } = rig();
  const run = snapshot({ status: "completed", finishedAt: 20 });
  const copy = { ...workflow, revision: "rev_hidden", nodes: [
    { ...workflow.nodes[0]!, conversationId: "review_chat" },
    { ...workflow.nodes[1]!, conversationId: "copy_draft_chat" },
  ] };
  const origin = { ...workflow, revision: "rev_new", nodes: [workflow.nodes[0]!, { ...workflow.nodes[1]!, conversationId: "owner_draft_chat" }] };
  await previouslySaved(source, origin);
  coordinator.http.mockResolvedValue({ detail: { workflow: copy, runs: [run] } });
  await expect(runtime.read(target, origin)).resolves.toMatchObject({ workflow: { revision: "rev_new" }, runs: [run] });
  expect(source.http).not.toHaveBeenCalled();
  source.state.status = "online";
  source.http.mockImplementation(async (path, init) => {
    if (path === `${originApi}/runs`) return body(init).run;
    if (init?.method === "PUT") return { ...origin, ...body(init).config, revision: "rev_bound" };
    return { workflow: origin, runs: [] };
  });
  await expect(runtime.read(target, origin)).resolves.toMatchObject({
    workflow: { revision: "rev_bound", draftGoal: workflow.draftGoal,
      nodes: [{ conversationId: "review_chat" }, { conversationId: "owner_draft_chat" }] },
    runs: [run],
  });
  expect(body(source.http.mock.calls.find(([path]) => path === `${originApi}/runs`)?.[1])).toEqual({ run });
  expect(body(source.http.mock.calls.find(([, init]) => init?.method === "PUT")?.[1]).revision).toBe("rev_new");
  expect(publish).toHaveBeenCalledTimes(1);
});

it("syncs matching origin stops and leaves a newer App retry attempt in control", async () => {
  const { source, coordinator, runtime, target } = rig(true);
  const run = snapshot();
  const stopped = { ...run, status: "stopped", snapshotSequence: 3, finishedAt: 20 } satisfies TeamworkRun;
  let originRun: TeamworkRun = stopped;
  source.http.mockImplementation(async () => ({ workflow, runs: [originRun] }));
  coordinator.http.mockImplementation(async (path) => path === `${route}/stop` ? stopped : { detail: { workflow, runs: [run] } });
  await expect(runtime.read(target, workflow)).resolves.toMatchObject({ runs: [stopped] });
  expect(coordinator.http.mock.calls.filter(([path]) => path === `${route}/stop`)).toHaveLength(1);
  originRun = { ...run, cancellationAttempt: "twretry_fixture", snapshotSequence: 5 };
  await expect(runtime.read(target, workflow)).resolves.toMatchObject({ runs: [originRun] });
  expect(coordinator.http.mock.calls.filter(([path]) => path === `${route}/stop`)).toHaveLength(1);
  expect(source.http.mock.calls.every(([path]) => path === originApi)).toBe(true);
});

it("uses the ordinary workflow history and stop APIs when the origin is the coordinator", async () => {
  const { coordinator, peer, runtime } = rig();
  const target = teamworkStorageTarget(coordinator.connection);
  let current: TeamworkRun | undefined;
  peer.http.mockResolvedValue({ ok: true });
  coordinator.http.mockImplementation(async (path, init) => {
    if (path === `${route}/start`) return current = snapshot({ id: body(init).runId });
    if (path.endsWith("/stop")) return current = { ...current!, status: "stopped", snapshotSequence: 3 };
    return { workflow, runs: current ? [current] : [] };
  });
  const run = (await runtime.start(target, workflow, "Fixture goal"))!;
  await expect(runtime.read(target, workflow)).resolves.toMatchObject({ runs: [run] });
  await expect(runtime.stop(target, workflow, run)).resolves.toMatchObject({ status: "stopped" });
  expect(coordinator.http.mock.calls.map(([path]) => path)).toEqual([
    originApi, `${route}/start`, originApi, `${originApi}/runs/${run.id}/stop`,
  ]);
});

it("requires the original owner cache and rejects a peer owner change during preparation", async () => {
  const { source, coordinator, peer, runtime, target } = rig();
  await expect(runtime.start(target, workflow, "Fixture goal")).rejects.toThrow("teamwork_host_offline");
  expect(peer.http).not.toHaveBeenCalled();
  await previouslySaved(source);
  const preparing = deferred<void>();
  peer.http.mockImplementation(async () => { await preparing.promise; return { ok: true }; });
  const launch = runtime.start(target, workflow, "Fixture goal");
  await vi.waitFor(() => expect(peer.http).toHaveBeenCalledTimes(1));
  peer.state.user.id = "different_owner";
  preparing.resolve();
  await expect(launch).rejects.toThrow("teamwork_owner_required");
  expect(coordinator.http).not.toHaveBeenCalled();
});

it("mirrors a terminal snapshot after reconnect while the canvas is closed", async () => {
  vi.useFakeTimers();
  try {
    const { source, coordinator, runtime, target } = rig();
    await previouslySaved(source);
    const run = snapshot({ status: "completed", finishedAt: 20 });
    coordinator.http.mockResolvedValue({ detail: { workflow, runs: [run] } });
    await runtime.read(target, workflow);
    const stopWatching = runtime.watch();
    try {
      source.state.status = "online";
      source.http.mockImplementation(async (path, init) => path.endsWith("/runs") ? body(init).run : { workflow, runs: [] });
      await vi.advanceTimersByTimeAsync(2_500);
      expect(body(source.http.mock.calls.find(([path]) => path === `${originApi}/runs`)?.[1])).toEqual({ run });
    } finally {
      stopWatching();
    }
  } finally {
    vi.useRealTimers();
  }
});

it("observes a coordinator on a phone without mirroring its bindings, snapshots or stop signals", async () => {
  const { source, coordinator, runtime, target, publish } = rig(true);
  const run = snapshot();
  const copy = { ...workflow, revision: "rev_hidden", nodes: [
    { ...workflow.nodes[0]!, conversationId: "new_binding" }, workflow.nodes[1]!,
  ] };
  source.http.mockResolvedValue({ workflow, runs: [] });
  coordinator.http.mockResolvedValue({ detail: { workflow: copy, runs: [run] } });
  const observed = await runtime.observe(target, workflow);
  expect(observed?.runs).toEqual([run]);
  expect(observed?.workflow.nodes[0]?.conversationId).toBeUndefined();
  const stopped = snapshot({ status: "stopped", finishedAt: 20 });
  source.http.mockResolvedValue({ workflow, runs: [stopped] });
  expect((await runtime.observe(target, workflow))?.runs).toEqual([stopped]);
  expect(source.http).toHaveBeenCalledTimes(2);
  expect(coordinator.http).toHaveBeenCalledTimes(2);
  for (const [, init] of [...source.http.mock.calls, ...coordinator.http.mock.calls]) {
    expect(init?.method ?? "GET").toBe("GET");
  }
  expect(publish).not.toHaveBeenCalled();
});
