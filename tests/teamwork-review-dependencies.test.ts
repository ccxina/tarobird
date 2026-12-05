import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { TeamworkOrchestrator, type TeamworkOrchestratorCallbacks } from "../client/src/teamwork/orchestrator.js";
import { teamworkWorkflowConfigSchema, type TeamworkNode, type TeamworkRun, type TeamworkWorkflowConfig } from "../src/client-protocol/teamwork.js";
import { HubStore } from "../src/hub/store.js";
import { HubTeamworkWorkflows } from "../src/hub/teamwork.js";
import { HubTeamworkRunner } from "../src/hub/teamwork-runner.js";
import { deferred } from "./helpers/deferred.js";

type Turn = (node: TeamworkNode, prompt: string) => Promise<string>;

function edge(fromNodeId: string, toNodeId: string, relation = "handoff", mergePolicy = "all") {
  return { id: `${fromNodeId}_${toNodeId}`, fromNodeId, toNodeId, relation, mergePolicy };
}

function workflow(ids: string[], edges: ReturnType<typeof edge>[]) {
  return teamworkWorkflowConfigSchema.parse({
    name: "Review dependencies",
    nodes: ids.map((id, index) => ({
      id, kind: "conversation", hostId: "host", hostPublicKey: "pk", hostName: "Example Host",
      botId: `bot_${id}`, botName: id, conversationId: `conv_${id}`, x: index * 100, y: 0,
    })),
    edges,
  });
}

function launchApp(config: TeamworkWorkflowConfig, turn: Turn) {
  const runner = new TeamworkOrchestrator();
  vi.spyOn(runner as unknown as {
    executeNodeTurn(input: { node: TeamworkNode; prompt: string }): Promise<{ output: string; artifacts: [] }>;
  }, "executeNodeTurn").mockImplementation(async ({ node, prompt }) => ({ output: await turn(node, prompt), artifacts: [] }));
  let snapshot: TeamworkRun | undefined;
  const host = { host: { id: "host", publicKey: "pk" }, connection: { state: { status: "online" } } };
  const callbacks: TeamworkOrchestratorCallbacks = {
    getHosts: () => [host] as unknown as ReturnType<TeamworkOrchestratorCallbacks["getHosts"]>,
    onRunUpdate: run => { snapshot = run; },
    onNodeConversationBound: () => {},
  };
  const work = runner.start({ workflowId: "workflow", workflow: config, goal: "Run fixture", callbacks });
  return { snapshot: () => snapshot, close: () => { runner.stop(); return work; } };
}

async function launchHost(config: TeamworkWorkflowConfig, turn: Turn) {
  const dir = await mkdtemp(path.join(tmpdir(), "teamwork-review-dependencies-"));
  const store = await HubStore.open(dir);
  const workflows = new HubTeamworkWorkflows(store);
  let work: Promise<void> | undefined;
  const runner = new HubTeamworkRunner(store, workflows, {
    localPublicKey: "pk", onConversationsCreated: () => {}, onBotDispatchNeeded: () => {},
    trackRun: pending => { work = pending; },
  });
  vi.spyOn(runner as unknown as {
    runLocalNodeTurn(userId: string, config: unknown, node: TeamworkNode, prompt: string):
      Promise<{ output: string; localAttachmentIds: [] }>;
  }, "runLocalNodeTurn").mockImplementation(async (_owner, _workflow, node, prompt) => ({
    output: await turn(node, prompt), localAttachmentIds: [],
  }));
  const saved = await workflows.create("owner", { config });
  const run = await runner.start("owner", saved.id, { goal: "Run fixture" });
  return {
    snapshot: async () => (await workflows.detail("owner", saved.id)).runs.find(item => item.id === run.id),
    close: async () => {
      runner.close();
      try {
        await work;
      } finally {
        await store.db.close();
        await rm(dir, { recursive: true, force: true });
      }
    },
  };
}

describe.each([["App", launchApp], ["Host", launchHost]] as const)("%s review dependencies", (_name, launch) => {
  it.each(["forward only", "legacy pair", "ordinary forward"] as const)("waits for a deliverable in the %s graph", async layout => {
    const forward = edge("merge", "review", layout === "ordinary forward" ? "handoff" : "review_loop");
    const feedback = edge("review", "merge", "review_loop");
    const config = workflow(["review", "plan", "left", "right", "merge"], [
      edge("plan", "left"), edge("plan", "right"), edge("left", "merge"), edge("right", "merge"),
      // Put the feedback first and the reviewer leftmost to avoid inferring order from canvas position or edge order.
      ...(layout === "forward only" ? [forward] : [feedback, forward]),
    ]);
    const slow = deferred<string>();
    const turns: Array<{ id: string; prompt: string }> = [];
    const run = await launch(config, async (node, prompt) => {
      turns.push({ id: node.id, prompt });
      if (node.id === "right") return slow.promise;
      if (node.id === "merge") return prompt.includes("Needs changes") ? "A and B revised" : "A and B ready";
      if (node.id === "review") return prompt.includes("A and B revised") ? "LGTM" : "Needs changes";
      return node.id === "left" ? "Writer A" : "Plan";
    });
    try {
      await expect.poll(async () => (await run.snapshot())?.nodeStates.left?.status).toBe("completed");
      await expect.poll(() => turns.some(turn => turn.id === "right")).toBe(true);
      expect(turns.map(turn => turn.id).sort()).toEqual(["left", "plan", "right"]);
      slow.resolve("Writer B");
      await expect.poll(async () => (await run.snapshot())?.status).toBe("completed");
      const joins = turns.filter(turn => turn.id === "merge");
      const reviews = turns.filter(turn => turn.id === "review");
      const rounds = layout === "forward only" ? 1 : 2;
      expect(joins).toHaveLength(rounds);
      expect(reviews).toHaveLength(rounds);
      for (const join of joins) {
        expect(join.prompt).toContain("Writer A");
        expect(join.prompt).toContain("Writer B");
      }
      expect(reviews[0]?.prompt).toContain("A and B ready");
      if (rounds === 2) {
        expect(joins[1]?.prompt).toContain("Needs changes");
        expect(reviews[1]?.prompt).toContain("A and B revised");
      }
      const final = await run.snapshot();
      expect(final?.edgeStates.merge_review?.transfers).toBe(rounds);
      if (rounds === 2) expect(final?.edgeStates.review_merge?.transfers).toBe(1);
    } finally {
      slow.resolve("Writer B");
      await run.close();
    }
  });

  it("seeds a pure review ring once and retains its round limit", async () => {
    const config = workflow(["author", "review", "check"], [
      edge("check", "author", "review_loop"), edge("review", "check", "review_loop"), edge("author", "review", "review_loop"),
    ]);
    const prompts: Array<{ id: string; prompt: string }> = [];
    const run = await launch(config, async (node, prompt) => {
      prompts.push({ id: node.id, prompt });
      return `Output from ${node.id}`;
    });
    try {
      await expect.poll(async () => (await run.snapshot())?.status).toBe("completed");
      expect(prompts.map(turn => turn.id)).toEqual(["author", "review", "check", "author", "review", "check", "author"]);
      expect(prompts[1]?.prompt).toContain("Output from author");
      expect(prompts[3]?.prompt).toContain("Output from check");
      expect(Object.values((await run.snapshot())!.edgeStates).map(state => state.transfers)).toEqual([2, 2, 2]);
    } finally {
      await run.close();
    }
  });

  it.each(["all", "any"])("treats a forward review edge as a real merge(%s) input", async mergePolicy => {
    const slow = deferred<string>();
    const config = workflow(["review", "first", "second"], [
      edge("first", "review", "review_loop", mergePolicy), edge("second", "review"),
    ]);
    const reviews: string[] = [];
    const run = await launch(config, async (node, prompt) => {
      if (node.id === "second") return slow.promise;
      if (node.id === "first") return "LGTM";
      reviews.push(prompt);
      return "Needs changes";
    });
    try {
      await expect.poll(async () => (await run.snapshot())?.nodeStates.first?.status).toBe("completed");
      if (mergePolicy === "any") await expect.poll(() => reviews.length).toBe(1);
      else expect(reviews).toHaveLength(0);
      slow.resolve("Second input");
      await expect.poll(async () => (await run.snapshot())?.status).toBe("completed");
      expect(reviews[0]).toContain("LGTM");
      if (mergePolicy === "all") {
        expect(reviews).toHaveLength(1);
        expect(reviews[0]).toContain("Second input");
      }
    } finally {
      slow.resolve("Second input");
      await run.close();
    }
  });

  it("holds early feedback for the first all-input merge", async () => {
    const slow = deferred<string>();
    const config = workflow(["plan", "left", "right", "merge", "review", "checkpoint"], [
      edge("plan", "left"), edge("plan", "right"), edge("left", "merge"), edge("right", "merge"),
      edge("plan", "review", "handoff", "any"), edge("merge", "review", "handoff", "any"), edge("review", "merge", "review_loop", "any"), edge("review", "checkpoint"),
    ]);
    const joins: string[] = [];
    const run = await launch(config, async (node, prompt) => {
      if (node.id === "right") return slow.promise;
      if (node.id === "left") return "Writer A";
      if (node.id === "review") return prompt.includes("Combined") ? "LGTM" : "Needs changes";
      if (node.id === "merge") {
        joins.push(prompt);
        return "Combined";
      }
      return "Plan";
    });
    try {
      await expect.poll(async () => (await run.snapshot())?.nodeStates.left?.status).toBe("completed");
      await expect.poll(async () => (await run.snapshot())?.nodeStates.checkpoint?.status).toBe("completed");
      expect((await run.snapshot())?.nodeStates.merge?.status).toBe("idle");
      expect(joins).toHaveLength(0);
      slow.resolve("Writer B");
      await expect.poll(async () => (await run.snapshot())?.status).toBe("completed");
      expect(joins).toHaveLength(1);
      expect(joins[0]).toContain("Writer A");
      expect(joins[0]).toContain("Writer B");
      expect(joins[0]).toContain("Needs changes");
    } finally {
      slow.resolve("Writer B");
      await run.close();
    }
  });
});
