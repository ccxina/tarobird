import { deferred } from "./helpers/deferred.js";
import "fake-indexeddb/auto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { HubConnection } from "../client/src/connection.js";
import { HubHttpError } from "../client/src/http-error.js";
import type { TeamworkRun } from "../src/client-protocol/teamwork.js";
import { HubStore } from "../src/hub/store.js";
import { HubTeamworkWorkflows } from "../src/hub/teamwork.js";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function memoryStorage() {
  const entries = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => { entries.set(key, value); },
  });
  vi.stubGlobal("window", new EventTarget());
}

function connectionFixture(hostKey: string, owner: string, receive: (body: string) => Promise<TeamworkRun>) {
  const state = { status: "online", user: { id: owner, role: "owner" } };
  const http = vi.fn(async (_path: string, init: RequestInit) => receive(String(init.body)));
  const connection = { identity: { hubPublicKey: hostKey }, state, teamworkAvailable: true, isReadOnly: false, http } as unknown as HubConnection;
  return { connection, state, http };
}

it.each([false, true])(
  "recovers a terminal write after App restart and unblocks the next Hub admission (write reached Hub: %s)",
  async applied => {
    memoryStorage();
    const dir = await mkdtemp(join(tmpdir(), "teamwork-run-recovery-"));
    const hub = await HubStore.open(dir);
    try {
      const workflows = new HubTeamworkWorkflows(hub);
      const workflow = await workflows.create("owner", { config: { name: "Run recovery", nodes: [], edges: [] } });
      const initial: TeamworkRun = {
        id: "run_a", workflowId: workflow.id, goal: "Work", triggerMode: "manual",
        questionPolicy: "auto_resolve", status: "running", snapshotSequence: 1, startedAt: 1,
        nodeStates: {}, edgeStates: {}, resolvedQuestions: [],
      };
      const terminal = { ...initial, snapshotSequence: 3, status: "completed", finishedAt: 3 } as const;
      const next = { ...initial, id: "run_b", startedAt: 4 };
      const hostKey = "fixture_" + crypto.randomUUID();
      const receive = (body: string) => workflows.saveRun("owner", workflow.id, JSON.parse(body));
      const original = connectionFixture(hostKey, "owner", receive);
      const storage = await import("../client/src/teamwork/storage.js");
      const target = storage.teamworkStorageTarget(original.connection);
      await storage.claimTeamworkRun(workflow.id, initial, target);
      original.http.mockImplementationOnce(async (_path, init) => {
        if (applied) await receive(String(init.body));
        throw new HubHttpError(503, "fixture_offline");
      });
      await storage.saveTeamworkRun(workflow.id, terminal, target);
      expect((await workflows.detail("owner", workflow.id)).runs[0]?.status).toBe(applied ? "completed" : "running");

      // New module instance, new connection, and the same browser storage.
      vi.resetModules();
      const restarted = await import("../client/src/teamwork/storage.js");
      const otherHost = connectionFixture(hostKey + "_other", "owner", receive);
      const otherOwner = connectionFixture(hostKey, "other_owner", receive);
      const resumed = connectionFixture(hostKey, "owner", receive);
      for (const foreign of [otherHost, otherOwner]) {
        // There is no terminal replay before this unrelated scope's own claim.
        foreign.http.mockResolvedValueOnce(next);
        await restarted.claimTeamworkRun(workflow.id, next, restarted.teamworkStorageTarget(foreign.connection));
        expect(foreign.http).toHaveBeenCalledTimes(1);
        expect(JSON.parse(String(foreign.http.mock.calls[0]![1].body)).run).toEqual(next);
      }
      await restarted.claimTeamworkRun(workflow.id, next, restarted.teamworkStorageTarget(resumed.connection));
      expect(resumed.http.mock.calls.map(([, init]) => JSON.parse(String(init.body)).run)).toEqual([terminal, next]);
      expect((await workflows.detail("owner", workflow.id)).runs).toEqual(expect.arrayContaining([terminal, next]));
    } finally {
      await hub.db.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
);

function pendingRun(overrides: Partial<TeamworkRun> = {}): TeamworkRun {
  return {
    id: "run_a", workflowId: "workflow_a", goal: "Work", triggerMode: "manual", questionPolicy: "auto_resolve",
    status: "completed", snapshotSequence: 3, startedAt: 1, finishedAt: 3,
    nodeStates: {}, edgeStates: {}, resolvedQuestions: [], ...overrides,
  };
}

it("replays only on a matching reconnected owner and preserves the retry claim", async () => {
  memoryStorage();
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const storage = await import("../client/src/teamwork/storage.js");
  const receive = async (body: string) => JSON.parse(body).run as TeamworkRun;
  const hostKey = "fixture_" + crypto.randomUUID();
  const original = connectionFixture(hostKey, "owner", receive);
  const wrongOwner = connectionFixture(hostKey, "other_owner", receive);
  const replacement = connectionFixture(hostKey, "owner", receive);
  original.state.status = "offline";
  replacement.state.status = "offline";
  const target = storage.teamworkStorageTarget(original.connection);
  const terminal = pendingRun();
  await storage.saveTeamworkRun(terminal.workflowId, terminal, target, true, "retry_claim_a");
  expect(await storage.hasPendingTeamworkRunWrite(target, terminal.workflowId)).toBe(true);

  const stop = storage.watchTeamworkRunWrites(() => [
    { host: { id: "original", publicKey: hostKey, state: "ready", name: "Original", deviceId: "device",
      databaseName: "fixture_original", registrationId: "fixture_original", createdAt: 1 }, connection: wrongOwner.connection },
    { host: { id: "replacement", publicKey: hostKey, state: "ready", name: "Replacement", deviceId: "device",
      databaseName: "fixture_replacement", registrationId: "fixture_replacement", createdAt: 1 }, connection: replacement.connection },
  ]);
  try {
    await vi.advanceTimersByTimeAsync(5_000);
    expect(original.http).not.toHaveBeenCalled();
    expect(wrongOwner.http).not.toHaveBeenCalled();
    expect(replacement.http).not.toHaveBeenCalled();
    replacement.state.status = "online";
    await vi.advanceTimersByTimeAsync(5_000);
    await expect.poll(() => storage.hasPendingTeamworkRunWrite(target, terminal.workflowId)).toBe(false);
    expect(replacement.http).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(replacement.http.mock.calls[0]![1].body))).toEqual({ run: terminal, retryClaimId: "retry_claim_a" });
  } finally {
    stop();
  }
});

it("retains the newest queued terminal snapshot through an older receipt and an unconfirmed response", async () => {
  memoryStorage();
  const storage = await import("../client/src/teamwork/storage.js");
  const { readTeamworkRunWrites } = await import("../client/src/teamwork/run-outbox.js");
  const older = pendingRun({ status: "failed" });
  const latest = pendingRun({ snapshotSequence: 4 });
  const host = connectionFixture("fixture_" + crypto.randomUUID(), "owner", async body => JSON.parse(body).run);
  const target = storage.teamworkStorageTarget(host.connection);

  const early = deferred<TeamworkRun>();
  const later = deferred<TeamworkRun>();
  host.http.mockReturnValueOnce(early.promise).mockReturnValueOnce(later.promise);
  const firstWrite = storage.saveTeamworkRun(older.workflowId, older, target);
  await expect.poll(() => host.http.mock.calls.length).toBe(1);
  const latestWrite = storage.saveTeamworkRun(latest.workflowId, latest, target);
  await expect.poll(async () => (await readTeamworkRunWrites(target.key!, latest.workflowId))[0]?.sequence).toBe(4);
  expect(host.http).toHaveBeenCalledTimes(1);
  early.resolve(older);
  await firstWrite;
  await expect.poll(() => host.http.mock.calls.length).toBe(2);
  expect(await storage.hasPendingTeamworkRunWrite(target, latest.workflowId)).toBe(true);

  later.resolve(pendingRun({ status: "running", snapshotSequence: 2, finishedAt: undefined }));
  await latestWrite;
  expect(await storage.hasPendingTeamworkRunWrite(target, latest.workflowId)).toBe(true);
  await storage.flushTeamworkRunWrites(target, latest.workflowId);
  expect(await storage.hasPendingTeamworkRunWrite(target, latest.workflowId)).toBe(false);
  await storage.flushTeamworkRunWrites(target, latest.workflowId);
  expect(host.http.mock.calls.map(([, init]) => JSON.parse(String(init.body)).run)).toEqual([older, latest, latest]);
});

it("retires an obsolete write when the Hub confirms the run was stopped", async () => {
  memoryStorage();
  const storage = await import("../client/src/teamwork/storage.js");
  const terminal = pendingRun();
  const host = connectionFixture("fixture_" + crypto.randomUUID(), "owner", async () =>
    pendingRun({ status: "stopped", snapshotSequence: 1 }));
  const target = storage.teamworkStorageTarget(host.connection);
  await storage.saveTeamworkRun(terminal.workflowId, terminal, target);
  expect(await storage.hasPendingTeamworkRunWrite(target, terminal.workflowId)).toBe(false);
  await storage.flushTeamworkRunWrites(target, terminal.workflowId);
  expect(host.http).toHaveBeenCalledTimes(1);
});
