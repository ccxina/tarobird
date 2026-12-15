import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import type { TeamworkRun } from "../src/client-protocol/teamwork.js";
import { HubServer } from "../src/hub/server.js";
import { HubStore } from "../src/hub/store.js";
import { HubTeamworkWorkflows } from "../src/hub/teamwork.js";
import { HubTeamworkRunner } from "../src/hub/teamwork-runner.js";
import { bootstrapTrusted, deviceFields, loginFor, testDevice } from "./helpers/pairing-invite.js";

function runningSnapshot(workflowId: string): TeamworkRun {
  return {
    id: "run",
    workflowId,
    goal: "",
    triggerMode: "manual",
    questionPolicy: "auto_resolve",
    status: "running",
    startedAt: 100,
    nodeStates: { worker: { status: "running", roundsCompleted: 0 } },
    edgeStates: {},
    resolvedQuestions: [],
  };
}

async function withWorkflows(check: (workflows: HubTeamworkWorkflows, store: HubStore) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(path.join(tmpdir(), "tarobird-tw-snapshots-"));
  const store = await HubStore.open(dir);
  try {
    await check(new HubTeamworkWorkflows(store), store);
  } finally {
    await store.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

it.each(["completed", "failed"] as const)("keeps a %s run when an older legacy running snapshot arrives", async status => {
  await withWorkflows(async workflows => {
    const workflow = await workflows.create("owner", { config: { name: "Snapshot order", nodes: [], edges: [] } });
    const running = runningSnapshot(workflow.id);
    const terminal = { ...running, status, finishedAt: 101 };
    await workflows.saveRun("owner", workflow.id, { run: terminal });
    await expect(workflows.saveRun("owner", workflow.id, { run: running })).resolves.toEqual(terminal);
    expect((await workflows.detail("owner", workflow.id)).runs).toEqual([terminal]);
  });
});

it("orders same-status snapshots and preserves failed-node retry and durable stop", async () => {
  await withWorkflows(async workflows => {
    const workflow = await workflows.create("owner", { config: { name: "Retry ordering", nodes: [], edges: [] } });
    const running = runningSnapshot(workflow.id);
    const later: TeamworkRun = {
      ...running,
      snapshotSequence: 2,
      nodeStates: { worker: { status: "completed", roundsCompleted: 1, outputExcerpt: "first completed round" } },
    };
    await workflows.saveRun("owner", workflow.id, { run: later });
    await expect(workflows.saveRun("owner", workflow.id, { run: { ...running, snapshotSequence: 1 } })).resolves.toEqual(later);
    await expect(workflows.saveRun("owner", workflow.id, { run: running })).resolves.toEqual(later);
    await expect(workflows.saveRun("owner", workflow.id, { run: { ...running, snapshotSequence: 2 } })).resolves.toEqual(later);

    const failed: TeamworkRun = { ...later, status: "failed", snapshotSequence: 3, finishedAt: 101 };
    const retry: TeamworkRun = { ...failed, nodeStates: running.nodeStates, snapshotSequence: 4 };
    const repaired: TeamworkRun = { ...later, status: "completed", snapshotSequence: 5, finishedAt: 102 };
    for (const run of [failed, retry, repaired]) {
      await expect(workflows.saveRun("owner", workflow.id, { run })).resolves.toEqual(run);
    }
    await expect(workflows.saveRun("owner", workflow.id, { run: retry })).resolves.toEqual(repaired);

    const second = { ...later, id: "second_run" };
    await workflows.saveRun("owner", workflow.id, { run: second });
    const stopped = await workflows.stopRun("owner", workflow.id, second.id);
    expect(stopped.status).toBe("stopped");
    await expect(workflows.saveRun("owner", workflow.id, {
      run: { ...repaired, id: second.id },
    })).resolves.toEqual(stopped);
  });
});

it("stops a headless parallel run without interrupting accepted conversation work", async () => {
  await withWorkflows(async (workflows, store) => {
    const nodes = [];
    for (const [x, id] of ["plan", "left", "right", "join"].entries()) {
      const botId = `bot_${id}`;
      await store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES(?,?,?)", [botId, id, "fixture"]);
      const conversation = await store.createConversation("owner", [botId], id, `create_${id}`, { type: "direct" });
      nodes.push({ id, kind: "conversation", hostId: "host", hostPublicKey: "key", hostName: "Host",
        botId, botName: id, conversationId: conversation.id, x, y: 0 });
    }
    const edges = [["plan", "left"], ["plan", "right"], ["left", "join"], ["right", "join"]].map(
      ([fromNodeId, toNodeId]) => ({ id: `${fromNodeId}_${toNodeId}`, fromNodeId, toNodeId }),
    );
    const workflow = await workflows.create("owner", { config: { name: "Parallel stop", nodes, edges } });
    const runner = new HubTeamworkRunner(store, workflows, {
      localPublicKey: "key", pollMs: 10, onConversationsCreated: () => {}, onBotDispatchNeeded: () => {},
    });
    const latest = (id: string) => store.db.get<{ id: string }>(
      "SELECT id FROM messages WHERE conversation_id=? AND author_type='user' AND client_msg_id LIKE 'twmsg%' ORDER BY created_at DESC LIMIT 1",
      [nodes.find(node => node.id === id)!.conversationId],
    );
    const reply = async (id: string, parent: string, body: string) => {
      const node = nodes.find(node => node.id === id)!;
      await store.acknowledgeDelivery(node.botId, parent);
      await store.db.run(
        "INSERT INTO messages(id,conversation_id,author_id,author_type,blocks_json,status,version,reply_to,created_at) VALUES(?,?,?,'bot',?,'complete',1,?,?)",
        [`reply_${parent}`, node.conversationId, node.botId, JSON.stringify([{ type: "text", text: body }]), parent, Date.now()],
      );
    };
    const snapshot = async (runId: string) => (await workflows.detail("owner", workflow.id)).runs.find(run => run.id === runId);
    const complete = async (id: string, body: string, previous?: string) => {
      await expect.poll(async () => {
        const value = await latest(id);
        return !!value && value.id !== previous;
      }).toBe(true);
      const input = (await latest(id))!.id;
      await reply(id, input, body);
      return input;
    };
    try {
      const first = await runner.start("owner", workflow.id, { requestId: "first" });
      const plan = await complete("plan", "First plan");
      const left = await complete("left", "Completed left output");
      await expect.poll(async () => (await latest("right"))?.id).toBeDefined();
      const right = (await latest("right"))!.id;
      const bot = nodes.find(node => node.id === "right")!;
      await store.acknowledgeDelivery(bot.botId, right);
      const independent = await store.sendMessage("owner", {
        conversationId: bot.conversationId, clientMsgId: "independent_turn", text: "Owner chat", attachments: [],
      });
      await store.acknowledgeDelivery(bot.botId, independent.message.id);
      await expect.poll(async () => (await snapshot(first.id))?.nodeStates.left?.status).toBe("completed");
      const stopped = await runner.stop("owner", workflow.id, first.id, {});
      expect(stopped).toMatchObject({
        status: "stopped",
        nodeStates: {
          left: { status: "completed", fullOutput: "Completed left output" },
          right: { status: "idle", error: "teamwork_stopped", finishedAt: stopped.finishedAt, lastInputMessageId: right },
          join: { status: "idle" },
        },
        edgeStates: {
          plan_left: { status: "completed", transfers: 1 },
          plan_right: { status: "idle", error: "teamwork_stopped", transfers: 0 },
        },
      });
      expect((await snapshot(first.id))).toEqual(stopped);
      expect(await latest("join")).toBeUndefined();
      for (const messageId of [right, independent.message.id]) {
        expect(await store.db.get("SELECT status FROM deliveries WHERE message_id=? AND bot_id=?", [messageId, bot.botId]))
          .toMatchObject({ status: "accepted" });
      }

      const next = await runner.start("owner", workflow.id, { requestId: "next" });
      await complete("plan", "Second plan", plan);
      await complete("left", "Second left", left);
      await expect.poll(async () => (await latest("right"))?.id).not.toBe(right);
      await reply("right", right, "Late workflow answer");
      await reply("right", independent.message.id, "Independent answer");
      await expect.poll(async () => (await snapshot(next.id))?.nodeStates.left?.status).toBe("completed");
      expect((await snapshot(next.id))?.nodeStates.right?.status).toBe("running");
      expect(await latest("join")).toBeUndefined();
      await complete("right", "Second right", right);
      await complete("join", "Second joined output");
      await expect.poll(async () => (await snapshot(next.id))?.status).toBe("completed");
      expect(await snapshot(first.id)).toEqual(stopped);
      expect(await runner.stop("owner", workflow.id, first.id, {})).toEqual(stopped);
    } finally {
      runner.close();
    }
  });
});

it("reads a saved legacy stopped snapshot without exposing stale running badges", async () => {
  await withWorkflows(async (workflows, store) => {
    const workflow = await workflows.create("owner", { config: { name: "Legacy stop", nodes: [], edges: [] } });
    const old: TeamworkRun = {
      ...runningSnapshot(workflow.id), status: "stopped", finishedAt: 105, snapshotSequence: 4,
      nodeStates: {
        worker: { status: "blocked", pendingApproval: { messageId: "approval" }, roundsCompleted: 0 },
        failed: { status: "failed", pendingApproval: { messageId: "earlier_prompt" }, roundsCompleted: 1, fullOutput: "Prior output" },
      },
      edgeStates: { handoff: { status: "running", transfers: 1, preview: "First round" } },
    };
    await store.db.run(
      "INSERT INTO teamwork_runs(id,workflow_id,owner_id,status,run_json,started_at,finished_at) VALUES(?,?,?,?,?,?,?)",
      [old.id, workflow.id, "owner", old.status, JSON.stringify(old), old.startedAt, old.finishedAt],
    );
    const detail = await workflows.detail("owner", workflow.id);
    const stopped = detail.runs[0]!;
    expect(stopped).toMatchObject({
      status: "stopped", finishedAt: 105, snapshotSequence: 4,
      nodeStates: {
        worker: { status: "idle", finishedAt: 105, error: "teamwork_stopped", roundsCompleted: 0 },
        failed: { status: "failed", roundsCompleted: 1, fullOutput: "Prior output" },
      },
      edgeStates: { handoff: { status: "idle", error: "teamwork_stopped", transfers: 1, preview: "First round" } },
    });
    expect(stopped.nodeStates.worker?.pendingApproval).toBeUndefined();
    expect(stopped.nodeStates.failed?.pendingApproval).toBeUndefined();
    expect(detail.workflow.latestRun).toEqual(stopped);
    expect((await workflows.list("owner"))[0]?.latestRun).toEqual(stopped);
    const late = { ...old, status: "completed", snapshotSequence: 5, finishedAt: 106 };
    expect(await workflows.saveRun("owner", workflow.id, { run: late })).toEqual(stopped);
  });
});

it("settles headless runs at Hub startup and shutdown while preserving App execution", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "tarobird-tw-restart-"));
  let hub: HubServer | undefined;
  try {
    const store = await HubStore.open(dir);
    const workflows = new HubTeamworkWorkflows(store);
    let workflowId: string;
    let interrupted: TeamworkRun;
    let legacyHeadless: TeamworkRun;
    let watching: TeamworkRun;
    let appRun: TeamworkRun;
    try {
      const workflow = await workflows.create("owner", {
        config: {
          name: "Restart",
          nodes: [{ id: "worker", kind: "bot", hostId: "host", hostPublicKey: "key", hostName: "Host", botId: "bot", botName: "Bot", x: 0, y: 0 }],
          edges: [],
        },
      });
      workflowId = workflow.id;
      ({ run: interrupted } = await workflows.admitRun("owner", workflowId, { requestId: "before_restart" }));
      interrupted = { ...interrupted, nodeStates: runningSnapshot(workflowId).nodeStates, snapshotSequence: 3 };
      await workflows.saveRun("owner", workflowId, { run: interrupted });
      legacyHeadless = { ...runningSnapshot(workflowId), id: `twr_${"a".repeat(32)}` };
      const legacyApp = { ...runningSnapshot(workflowId), id: `twr_${"a".repeat(20)}` };
      for (const run of [legacyHeadless, legacyApp]) {
        await store.db.run(
          "INSERT INTO teamwork_runs(id,workflow_id,owner_id,status,run_json,started_at) VALUES(?,?,?,?,?,?)",
          [run.id, workflowId, "owner", run.status, JSON.stringify(run), run.startedAt],
        );
      }
      const app = await workflows.create("owner", { config: { name: "App", nodes: [], edges: [] } });
      const watch = await workflows.create("owner", { config: { name: "Watch", triggerMode: "watch", nodes: [], edges: [] } });
      appRun = { ...runningSnapshot(app.id), id: `twr_${"b".repeat(32)}` };
      watching = { ...runningSnapshot(watch.id), id: "app_watch", status: "watching", triggerMode: "watch" };
      for (const run of [appRun, watching]) await workflows.saveRun("owner", run.workflowId, { run });
    } finally {
      await store.db.close();
    }

    hub = await HubServer.start({ stateDir: dir, port: 0, instancePort: 0, edgePort: 0 });
    const read = () => hub!.teamworks.detail("owner", workflowId);
    const recovered = await read();
    expect(recovered.runs.find(run => run.id === interrupted.id)).toMatchObject({
      status: "failed",
      finishedAt: expect.any(Number),
      error: "teamwork_hub_interrupted",
      nodeStates: { worker: { status: "failed", error: "teamwork_hub_interrupted" } },
    });
    expect(recovered.runs.find(run => run.id === legacyHeadless.id)).toMatchObject({ status: "failed" });
    expect(recovered.runs.find(run => run.id === `twr_${"a".repeat(20)}`)).toMatchObject({ status: "running" });
    for (const run of [appRun, watching]) {
      expect((await hub.teamworks.detail("owner", run.workflowId)).runs).toEqual([run]);
    }
    await hub.teamworks.stopRun("owner", workflowId, `twr_${"a".repeat(20)}`);
    const { workflow } = recovered;
    await hub.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES('bot','Bot','fixture')");
    await hub.teamworks.update("owner", workflowId, {
      revision: workflow.revision,
      config: {
        name: workflow.name,
        nodes: workflow.nodes.map(node => ({ ...node, hostPublicKey: hub!.auth.publicKey })),
        edges: [],
      },
    });
    const active = await hub.teamworkRunner.start("owner", workflowId, { requestId: "before_shutdown" });
    await expect.poll(async () => (await hub!.store.db.all("SELECT message_id FROM deliveries")).length).toBe(1);
    await expect.poll(async () => (await read()).runs.find(run => run.id === active.id)?.nodeStates.worker?.status).toBe("running");
    await hub.close();
    hub = undefined;

    const closedStore = await HubStore.open(dir);
    try {
      const settled = await new HubTeamworkWorkflows(closedStore).detail("owner", workflowId);
      expect(settled.runs.find(run => run.id === active.id)).toMatchObject({ status: "failed", error: "teamwork_hub_interrupted" });
      for (const run of [appRun, watching]) {
        expect((await new HubTeamworkWorkflows(closedStore).detail("owner", run.workflowId)).runs).toEqual([run]);
      }
    } finally {
      await closedStore.db.close();
    }
  } finally {
    await hub?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});


it("admits only one App or CLI run and releases its slot after stop", async () => {
  await withWorkflows(async workflows => {
    const workflow = await workflows.create("owner", {
      config: {
        name: "Single active run",
        nodes: [{ id: "worker", kind: "bot", hostId: "host", hostPublicKey: "key", hostName: "Host", botId: "bot", botName: "Bot", x: 0, y: 0 }],
        edges: [],
      },
    });
    const app = { ...runningSnapshot(workflow.id), snapshotSequence: 1 };
    const first = workflows.saveRun("owner", workflow.id, { run: app });
    const second = workflows.admitRun("owner", workflow.id, { requestId: "cli" });
    await expect(second).rejects.toMatchObject({ code: "teamwork_active_run", status: 409 });
    await expect(first).resolves.toEqual(app);
    await expect(workflows.saveRun("owner", workflow.id, { run: { ...app, id: "different_app" } }))
      .rejects.toMatchObject({ code: "teamwork_active_run", status: 409 });
    await workflows.stopRun("owner", workflow.id, app.id);
    const cli = await workflows.admitRun("owner", workflow.id, { requestId: "cli" });
    await expect(workflows.admitRun("owner", workflow.id, { requestId: "cli" })).resolves.toEqual({ run: cli.run });
    await expect(workflows.saveRun("owner", workflow.id, { run: { ...app, id: "different_app" } }))
      .rejects.toMatchObject({ code: "teamwork_active_run", status: 409 });
  });
});

it.each(["before-send", "after-send", "retargeted"] as const)("admits only one safe disconnected continuation (%s)", async phase => {
  await withWorkflows(async workflows => {
    const workflow = await workflows.create("owner", { config: {
      name: "Reconnect",
      nodes: [{ id: "worker", kind: "bot", hostId: "host", hostPublicKey: "key", hostName: "Host", botId: "bot", botName: "Bot", x: 0, y: 0 }],
      edges: [],
    } });
    const initial = await workflows.admitRun("owner", workflow.id, { requestId: "manual_run" });
    const previous: TeamworkRun = {
      ...initial.run,
      status: "failed", finishedAt: 101, snapshotSequence: 4,
      nodeStates: { worker: { status: "disconnected", roundsCompleted: 0, startedAt: 99, finishedAt: 101,
        error: "node_host_disconnected", lastInputClientMsgId: phase === "after-send" ? "sent" : undefined } },
    };
    await workflows.saveRun("owner", workflow.id, { run: previous });
    const current = phase === "retargeted" ? await workflows.update("owner", workflow.id, {
      revision: workflow.revision, config: { name: workflow.name, edges: [], nodes: [{ ...workflow.nodes[0]!, botId: "other" }] },
    }) : workflow;
    const input = { revision: current.revision, nodeId: "worker", expectedSequence: 4 };
    const attempts = await Promise.allSettled(["claim_a", "claim_b"].map(claimId =>
      workflows.claimRetry("owner", workflow.id, previous.id, { ...input, claimId })));
    expect(attempts.filter(item => item.status === "fulfilled")).toHaveLength(phase === "before-send" ? 1 : 0);
    expect(attempts[1]).toMatchObject({ reason: { message: phase === "retargeted" ? "teamwork_conflict" : "teamwork_retry_conflict" } });
  });
});

it("atomically reserves a failed node retry for one device and excludes ordinary launches until it settles", async () => {
  await withWorkflows(async workflows => {
    const workflow = await workflows.create("owner", { config: {
      name: "Retry contention",
      nodes: [{ id: "worker", kind: "bot", hostId: "host", hostPublicKey: "key", hostName: "Host", botId: "bot", botName: "Bot", x: 0, y: 0 }],
      edges: [],
    } });
    const initial = await workflows.admitRun("owner", workflow.id, { requestId: "first_cli_run" });
    const previous: TeamworkRun = {
      ...initial.run,
      status: "failed", finishedAt: 101, snapshotSequence: 4,
      nodeStates: { worker: { status: "failed", roundsCompleted: 0, lastInputClientMsgId: "first_input" } },
    };
    await workflows.saveRun("owner", workflow.id, { run: previous });
    const input = { revision: workflow.revision, nodeId: "worker", expectedSequence: 4 };
    const attempts = await Promise.allSettled(["device_a_claim", "device_b_claim"].map(claimId =>
      workflows.claimRetry("owner", workflow.id, previous.id, { ...input, claimId })));
    expect(attempts.map(result => result.status)).toEqual(["fulfilled", "rejected"]);
    expect(attempts[1]).toMatchObject({ reason: { message: "teamwork_retry_conflict" } });
    const claimant = (await workflows.detail("owner", workflow.id)).runs[0]!;
    expect(claimant).toMatchObject({ status: "running", snapshotSequence: 5 });
    expect(claimant.finishedAt).toBeUndefined();
    await workflows.interruptHeadlessRuns();
    expect((await workflows.detail("owner", workflow.id)).runs).toEqual([claimant]);

    await expect(workflows.saveRun("owner", workflow.id, { run: { ...runningSnapshot(workflow.id), id: "another_app_run" } }))
      .rejects.toThrow("teamwork_active_run");
    await expect(workflows.admitRun("owner", workflow.id, { requestId: "another_run" }))
      .rejects.toThrow("teamwork_active_run");
    await expect(workflows.remove("owner", workflow.id, { revision: workflow.revision }))
      .rejects.toThrow("teamwork_active_run");
    const settled: TeamworkRun = { ...previous, snapshotSequence: 6, finishedAt: 102 };
    await expect(workflows.saveRun("owner", workflow.id, { run: settled })).resolves.toEqual(claimant);
    await expect(workflows.saveRun("owner", workflow.id, { run: settled, retryClaimId: "device_b_claim" })).resolves.toEqual(claimant);
    await expect(workflows.saveRun("owner", workflow.id, { run: settled, retryClaimId: "device_a_claim" })).resolves.toEqual({ ...settled, cancellationAttempt: "device_a_claim" });
    await expect(workflows.claimRetry("owner", workflow.id, previous.id, { ...input, claimId: "stale_claim" }))
      .rejects.toThrow("teamwork_retry_conflict");

    const second = await workflows.claimRetry("owner", workflow.id, previous.id, { ...input, expectedSequence: 6, claimId: "fresh_claim" });
    expect(second.snapshotSequence).toBe(7);
    await expect(workflows.stopRun("owner", workflow.id, previous.id)).rejects.toThrow("teamwork_stop_stale");
    await expect(workflows.stopRun("owner", workflow.id, previous.id, undefined, "device_a_claim")).rejects.toThrow("teamwork_stop_stale");
    expect((await workflows.detail("owner", workflow.id)).runs[0]).toEqual(second);
    const stopped = await workflows.stopRun("owner", workflow.id, previous.id, undefined, "fresh_claim");
    expect(stopped.status).toBe("stopped");
    await expect(workflows.saveRun("owner", workflow.id, { run: { ...settled, status: "completed", snapshotSequence: 8 }, retryClaimId: "fresh_claim" }))
      .resolves.toEqual(stopped);
    await expect(workflows.claimRetry("owner", workflow.id, previous.id, { ...input, expectedSequence: 7, claimId: "after_stop" }))
      .rejects.toThrow("teamwork_retry_conflict");
    await expect(workflows.admitRun("owner", workflow.id, { requestId: "another_run" }))
      .resolves.toMatchObject({ run: { status: "running" } });
  });
});

it("returns one retry receipt and one conflict to two authenticated owner devices", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "tarobird-tw-retry-http-"));
  let hub: HubServer | undefined;
  try {
    hub = await HubServer.start({ stateDir: dir });
    const first = testDevice("retry_device_one");
    const second = testDevice("retry_device_two");
    await bootstrapTrusted(hub.auth, deviceFields(first));
    await bootstrapTrusted(hub.auth, deviceFields(second));
    const sessions = await Promise.all([loginFor(hub.auth, first), loginFor(hub.auth, second)]);
    const workflow = await hub.teamworks.create("owner", { config: {
      name: "Retry over HTTP",
      nodes: [{ id: "worker", kind: "bot", hostId: "host", hostPublicKey: "key", hostName: "Host", botId: "bot", botName: "Bot", x: 0, y: 0 }],
      edges: [],
    } });
    const run: TeamworkRun = {
      ...runningSnapshot(workflow.id),
      status: "failed", finishedAt: 101,
      nodeStates: { worker: { status: "failed", roundsCompleted: 0 } },
    };
    await hub.teamworks.saveRun("owner", workflow.id, { run });
    const url = `${hub.url}/api/teamworks/${workflow.id}/runs/${run.id}/retry`;
    const responses = await Promise.all(sessions.map(({ token }, index) => fetch(url, {
      method: "POST", headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ revision: workflow.revision, nodeId: "worker", claimId: `claim_${index}` }),
    })));
    expect(responses.map(response => response.status).sort()).toEqual([200, 409]);
    for (const response of responses) {
      const body = await response.json();
      if (response.ok) expect(body).toMatchObject({ id: run.id, status: "running", snapshotSequence: 1 });
      else expect(body).toEqual({ error: "teamwork_retry_conflict" });
    }
  } finally {
    await hub?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("keeps the Team work retry verb out of the legacy Agent Bus stop route", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "tarobird-bus-route-"));
  const hub = await HubServer.start({ stateDir: dir });
  try {
    const device = testDevice("route_device");
    await bootstrapTrusted(hub.auth, deviceFields(device));
    const { token } = await loginFor(hub.auth, device);
    const stop = vi.spyOn(hub.agentBuses, "stop");
    const res = await fetch(`${hub.url}/api/agent-buses/bus_one/runs/run_one/retry`, {
      method: "POST", headers: { Authorization: `Bearer ${token}` }, body: "{}",
    });
    expect(stop).not.toHaveBeenCalled();
    expect(res.status).toBe(404);
  } finally {
    await hub.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("keeps old readers compatible with the list and history of paused text replies", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "tarobird-tw-reader-"));
  const hub = await HubServer.start({ stateDir: dir });
  try {
    const device = testDevice("text_reply_reader");
    await bootstrapTrusted(hub.auth, deviceFields(device));
    const { token } = await loginFor(hub.auth, device);
    const workflow = await hub.teamworks.create("owner", { config: {
      name: "Mixed versions",
      nodes: [{ id: "worker", kind: "bot", hostId: "host", hostPublicKey: "key", hostName: "Host", botId: "bot", botName: "Bot", x: 0, y: 0 }],
      edges: [],
    } });
    const pendingApproval = { messageId: "question", detail: "Please confirm", kind: "text_reply" as const };
    const run = runningSnapshot(workflow.id);
    run.nodeStates.worker = { status: "blocked", roundsCompleted: 0, pendingApproval };
    await hub.teamworks.saveRun("owner", workflow.id, { run });
    const base = hub.url + "/api/teamworks";
    const get = async (url: string) => {
      const response = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
      expect(response.status).toBe(200);
      return response.json();
    };
    for (const query of ["", "?textReply=1", ""]) {
      const list = await get(base + query);
      const detail = await get(base + "/" + workflow.id + query);
      const expected = query ? pendingApproval : { messageId: "question", detail: "Please confirm" };
      for (const snapshot of [list.items[0].latestRun, detail.workflow.latestRun, detail.runs[0]]) {
        expect(snapshot.nodeStates.worker.status).toBe("blocked");
        expect(snapshot.nodeStates.worker.pendingApproval).toEqual(expected);
      }
    }
    expect((await hub.teamworks.detail("owner", workflow.id)).runs[0]?.nodeStates.worker?.pendingApproval).toEqual(pendingApproval);
  } finally {
    await hub.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
