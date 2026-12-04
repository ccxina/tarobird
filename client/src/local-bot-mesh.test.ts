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

it.each([
  { label: "omits selfTargetSupported", capability: {} },
  { label: "sets selfTargetSupported to false", capability: { selfTargetSupported: false as const } },
])("stops before a later same-source self-target batch when an earlier batch receipt $label", async ({ capability }) => {
  const crowded = Array.from({ length: 257 }, (_, index) => ({ id: `bot_${String(index).padStart(3, "0")}`, name: `Bot ${index}`, online: true }));
  const lastSource = crowded[256]!.id;
  // Every other Bot already has all 257 grants; only the last Bot is missing grants so its self-target lands in batch 2 (index 256).
  const existingGrants = crowded.slice(0, 256).flatMap(source => crowded.map(target => ({ sourceBot: source.id, targetBot: target.id })));
  const before = { revision, selfTargetSupported: true as const, bots: crowded, grants: existingGrants };
  const nextRevision = "b".repeat(64);
  const save = vi.fn(async (command: BotMessageGrantsCommand) => ({
    revision: nextRevision,
    ...capability,
    bots: crowded,
    grants: [...existingGrants, ...command.changes.map(({ targetBot }) => ({ sourceBot: command.sourceBot, targetBot }))],
  }));
  const complete = vi.fn();

  await expect(applyLocalMesh(before, save, complete)).rejects.toThrow("grants_changed");
  expect(save).toHaveBeenCalledTimes(1);
  expect(save.mock.calls[0]![0]).toMatchObject({ sourceBot: lastSource, revision });
  expect(save.mock.calls[0]![0].changes).toHaveLength(256);
  expect(save.mock.calls[0]![0].changes.some(change => change.targetBot === lastSource)).toBe(false);
  expect(complete).not.toHaveBeenCalled();
});

it("completes a multi-batch same-source self-target plan when every batch receipt retains selfTargetSupported, and still guards subsequent sources when revoked", async () => {
  const crowded = Array.from({ length: 257 }, (_, index) => ({ id: `bot_${String(index).padStart(3, "0")}`, name: `Bot ${index}`, online: true }));
  const lastSource = crowded[256]!.id;
  const existingGrants = crowded.slice(0, 256).flatMap(source => crowded.map(target => ({ sourceBot: source.id, targetBot: target.id })));
  const before = { revision, selfTargetSupported: true as const, bots: crowded, grants: existingGrants };
  let persisted = [...existingGrants];
  let rev = 1;
  const save = vi.fn(async (command: BotMessageGrantsCommand) => {
    persisted = [...persisted, ...command.changes.map(({ targetBot }) => ({ sourceBot: command.sourceBot, targetBot }))];
    rev += 1;
    return { revision: String(rev).repeat(64).slice(0, 64), selfTargetSupported: true as const, bots: crowded, grants: persisted };
  });
  const complete = vi.fn();
  await applyLocalMesh(before, save, complete);
  expect(save).toHaveBeenCalledTimes(2);
  expect(save.mock.calls[0]![0].changes).toHaveLength(256);
  expect(save.mock.calls[1]![0].changes).toEqual([{ targetBot: lastSource, allowed: true }]);
  expect(complete).toHaveBeenCalledTimes(1);

  // Also verify cross-source revocation: source 1 only writes cross-Bot, receipt drops capability -> source 2 never writes self-target.
  const two = bots.slice(0, 2);
  const crossBefore = {
    revision,
    selfTargetSupported: true as const,
    bots: two,
    grants: [{ sourceBot: "alpha", targetBot: "alpha" }, { sourceBot: "beta", targetBot: "alpha" }],
  };
  const crossSave = vi.fn(async (command: BotMessageGrantsCommand) => ({
    revision: "c".repeat(64),
    bots: two,
    grants: [...crossBefore.grants, ...command.changes.map(({ targetBot }) => ({ sourceBot: command.sourceBot, targetBot }))],
  }));
  const crossComplete = vi.fn();
  await expect(applyLocalMesh(crossBefore, crossSave, crossComplete)).rejects.toThrow("grants_changed");
  expect(crossSave).toHaveBeenCalledTimes(1);
  expect(crossSave.mock.calls[0]![0]).toMatchObject({ sourceBot: "alpha", changes: [{ targetBot: "beta", allowed: true }] });
  expect(crossComplete).toHaveBeenCalledTimes(1);
});
