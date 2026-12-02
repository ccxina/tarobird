import { expect, it, vi } from "vitest";
import type { BotMessageGrantsCommand } from "../../src/client-protocol/bot-message-grants.js";
import { applyLocalMesh, canShowLocalMesh, localMeshCounts, missingLocalGrants } from "./local-bot-mesh.js";

const revision = "a".repeat(64);
const bots = ["alpha", "beta", "gamma"].map(id => ({ id, name: id, online: true }));

it("on a supporting Host, includes each Bot's own other conversations in counts and missing grants", () => {
  const two = bots.slice(0, 2);
  // A ↔ B already allowed, self-grants missing: 2/4 -> missing A→A and B→B only.
  const partial = { revision, selfTargetSupported: true, bots: two, grants: [{ sourceBot: "alpha", targetBot: "beta" }, { sourceBot: "beta", targetBot: "alpha" }] };
  expect(canShowLocalMesh(partial)).toBe(true);
  expect(localMeshCounts(partial)).toEqual({ bots: 2, total: 4, allowed: 2 });
  expect(missingLocalGrants(partial)).toEqual([
    { sourceBot: "alpha", targets: ["alpha"] },
    { sourceBot: "beta", targets: ["beta"] },
  ]);

  const full = { ...partial, grants: [...partial.grants, { sourceBot: "alpha", targetBot: "alpha" }, { sourceBot: "beta", targetBot: "beta" }] };
  expect(localMeshCounts(full)).toEqual({ bots: 2, total: 4, allowed: 4 });
  expect(missingLocalGrants(full)).toEqual([]);
});

it("on a supporting Host with one Bot, allows going from 0/1 to 1/1 and produces zero writes when repeated", async () => {
  const one = { revision, selfTargetSupported: true, bots: bots.slice(0, 1), grants: [] };
  expect(canShowLocalMesh(one)).toBe(true);
  expect(localMeshCounts(one)).toEqual({ bots: 1, total: 1, allowed: 0 });
  expect(missingLocalGrants(one)).toEqual([{ sourceBot: "alpha", targets: ["alpha"] }]);

  const nextRevision = "b".repeat(64);
  const save = vi.fn(async (command: BotMessageGrantsCommand) => ({
    ...one,
    revision: nextRevision,
    grants: command.changes.map(({ targetBot }) => ({ sourceBot: command.sourceBot, targetBot })),
  }));
  const completed: unknown[] = [];
  await applyLocalMesh(one, save, receipt => completed.push(receipt));
  expect(save).toHaveBeenCalledTimes(1);
  expect(save).toHaveBeenCalledWith({ operation: "local-message-grants", sourceBot: "alpha", revision, changes: [{ targetBot: "alpha", allowed: true }] });
  expect(completed).toHaveLength(1);

  const after = { ...one, revision: nextRevision, grants: [{ sourceBot: "alpha", targetBot: "alpha" }] };
  expect(localMeshCounts(after)).toEqual({ bots: 1, total: 1, allowed: 1 });
  expect(missingLocalGrants(after)).toEqual([]);
  save.mockClear();
  await applyLocalMesh(after, save);
  expect(save).not.toHaveBeenCalled();
});

it("on an older Host without selfTargetSupported, skips self-grants and hides single-Bot mesh", async () => {
  const view = { revision, bots, grants: [{ sourceBot: "alpha", targetBot: "beta" }, { sourceBot: "alpha", targetBot: "alpha" }] };
  expect(canShowLocalMesh(view)).toBe(true);
  expect(missingLocalGrants(view)).toEqual([
    { sourceBot: "alpha", targets: ["gamma"] },
    { sourceBot: "beta", targets: ["alpha", "gamma"] },
    { sourceBot: "gamma", targets: ["alpha", "beta"] },
  ]);
  expect(localMeshCounts(view)).toEqual({ bots: 3, total: 6, allowed: 1 });

  const single = { revision, bots: bots.slice(0, 1), grants: [] };
  expect(canShowLocalMesh(single)).toBe(false);
  expect(missingLocalGrants(single)).toEqual([]);
  expect(localMeshCounts(single)).toEqual({ bots: 1, total: 0, allowed: 0 });

  const save = vi.fn(async (command: BotMessageGrantsCommand) => ({
    ...view,
    grants: [...view.grants, ...command.changes.map(({ targetBot }) => ({ sourceBot: command.sourceBot, targetBot }))],
  }));
  await applyLocalMesh(view, save);
  for (const [command] of save.mock.calls) {
    expect(command.changes.some(change => change.targetBot === command.sourceBot)).toBe(false);
  }
});

it("is empty once every pair is allowed, and ignores grants to Bots that are no longer listed", () => {
  const grants = bots.flatMap(source => bots.map(target => ({ sourceBot: source.id, targetBot: target.id })));
  const view = { revision, selfTargetSupported: true, bots, grants: [...grants, { sourceBot: "alpha", targetBot: "deleted" }] };
  expect(missingLocalGrants(view)).toEqual([]);
  expect(localMeshCounts(view)).toEqual({ bots: 3, total: 9, allowed: 9 });
  expect(canShowLocalMesh({ revision, selfTargetSupported: true, bots: [], grants: [] })).toBe(false);
  expect(localMeshCounts({ revision, selfTargetSupported: true, bots: [], grants: [] })).toEqual({ bots: 0, total: 0, allowed: 0 });
});

it("bounds each signed batch (including self-targets) and stops on a stale revision without replay", async () => {
  const crowded = Array.from({ length: 257 }, (_, index) => ({ id: `bot_${index}`, name: `Bot ${index}`, online: true }));
  const before = { revision, selfTargetSupported: true, bots: crowded, grants: [] };
  const nextRevision = "b".repeat(64);
  const conflict = new Error("bot_message_grants_changed");
  const save = vi.fn(async (command: BotMessageGrantsCommand) => {
    if (command.revision !== revision) throw conflict;
    return { ...before, revision: nextRevision, grants: command.changes.map(({ targetBot }) => ({ sourceBot: command.sourceBot, targetBot })) };
  });
  const complete = vi.fn();
  await expect(applyLocalMesh(before, save, complete)).rejects.toBe(conflict);
  expect(save.mock.calls.map(([command]) => [command.sourceBot, command.revision, command.changes.length])).toEqual([
    ["bot_0", revision, 256],
    ["bot_0", nextRevision, 1],
  ]);
  expect(complete).not.toHaveBeenCalled();
});
