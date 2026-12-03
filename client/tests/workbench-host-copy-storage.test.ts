import "fake-indexeddb/auto";
import { generateKeyPairSync } from "node:crypto";
import { expect, it } from "vitest";
import { HostRegistry } from "../src/host-registry.js";
import { ClientCache, type Identity } from "../src/storage.js";
import { emptyBoard, changeWorkbench, emptyWorkbench, workbenchScope } from "../src/workbench-model.js";
import { emptyMarkdown } from "../src/workbench-markdown.js";

const fixtureHostKey = () => generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "der" }).toString("base64");
const owner = { host: fixtureHostKey(), user: "owner" };
const scope = workbenchScope(owner.host, owner.user, "fixture_chat");
const title = "Fixture title";

it("retires host-copy receipts in local tab and library deletion transactions", async () => {
  const cache = new ClientCache("host_copy_" + crypto.randomUUID());
  try {
    const start = emptyWorkbench();
    const board = changeWorkbench(start, { type: "open", tab: { id: "board", kind: "whiteboard", title } });
    const note = changeWorkbench(board, { type: "open", tab: { id: "note", kind: "markdown", title } });
    await cache.saveWorkbench(scope, -1, start);
    await cache.createWorkbenchBoardAndLayout(scope, emptyBoard("board"), start.revision, board);
    await cache.createWorkbenchMarkdownAndLayout(scope, emptyMarkdown("note", "local text"), board.revision, note);
    const boardLink = await cache.reserveWorkbenchHostCopyLink(scope, "board", title);
    const noteLink = await cache.reserveWorkbenchHostCopyLink(scope, "note", title);
    expect(await cache.reserveWorkbenchHostCopyLink(scope, "note", title)).toEqual(noteLink);
    await cache.writeWorkbenchHostCopyLink(scope, "board", { ...boardLink, revision: 1 }, boardLink.id);
    await cache.writeWorkbenchHostCopyLink(scope, "note", { ...noteLink, revision: 1 }, noteLink.id);
    const closed = changeWorkbench(note, { type: "delete", id: "board" });
    await expect(cache.deleteWorkbenchBoardAndLayout(scope, "board", 2, note.revision, closed)).rejects.toThrow("whiteboard_revision_conflict");
    expect(await cache.readWorkbenchHostCopyLink(scope, "board")).toMatchObject({ title, id: boardLink.id });
    await cache.deleteWorkbenchBoardAndLayout(scope, "board", 0, note.revision, closed);
    expect(await cache.readWorkbenchHostCopyLink(scope, "board")).toBeUndefined();
    await expect(cache.writeWorkbenchHostCopyLink(scope, "board", { ...boardLink, revision: 2 }, boardLink.id)).rejects.toThrow("workbench_tab_not_found");
    expect(await cache.readWorkbenchHostCopyLink(scope, "note")).toMatchObject({ title, id: noteLink.id });
    await cache.deleteWorkbenchItems(owner, scope, [{ kind: "markdown", id: "note" }]);
    expect(await cache.readWorkbenchHostCopyLink(scope, "note")).toBeUndefined();
  } finally { cache.close(); }
});

it("removes local copy metadata with the removed Host cache only", async () => {
  const registry = new HostRegistry("host_copy_registry_" + crypto.randomUUID());
  const identities: Identity[] = [owner.host, fixtureHostKey()].map(hubPublicKey => ({
    deviceId: "fixture_device", publicKey: "fixture_public", hubPublicKey, name: "Fixture device", routes: [],
  }));
  const caches: ClientCache[] = [];
  try {
    const [retiring, keeping] = await Promise.all(identities.map((identity, index) => registry.add(identity, "Fixture Host " + index)));
    const opened = await Promise.all([registry.open(retiring!.id), registry.open(keeping!.id)]);
    for (const { cache, host } of opened) {
      caches.push(cache);
      const current = workbenchScope(host.publicKey, owner.user, "fixture_chat");
      const initial = changeWorkbench(emptyWorkbench(), { type: "open", tab: { id: "note", kind: "markdown", title } });
      await cache.saveWorkbench(current, -1, emptyWorkbench());
      await cache.createWorkbenchMarkdownAndLayout(current, emptyMarkdown("note", "local text"), 0, initial);
      const link = await cache.reserveWorkbenchHostCopyLink(current, "note", title);
      await cache.writeWorkbenchHostCopyLink(current, "note", { ...link, revision: 1 }, link.id);
    }
    opened[0]!.cache.close();
    const fixtureNoop = async () => {};
    const plan = await registry.beginRemoval(retiring!.id);
    await registry.finishRemoval(plan.id, plan.registrationId, { shared: fixtureNoop, push: fixtureNoop, browser: fixtureNoop, key: fixtureNoop });
    const reopened = new ClientCache(retiring!.databaseName);
    caches.push(reopened);
    expect(await reopened.readWorkbenchHostCopyLink(scope, "note")).toBeUndefined();
    expect(await reopened.readWorkbenchMarkdown(scope, "note")).toBeUndefined();
    const otherScope = workbenchScope(keeping!.publicKey, owner.user, "fixture_chat");
    expect(await opened[1]!.cache.readWorkbenchHostCopyLink(otherScope, "note")).toMatchObject({ title, revision: 1 });
    expect(await opened[1]!.cache.readWorkbenchMarkdown(otherScope, "note")).toMatchObject({ content: "local text" });
  } finally { caches.forEach(cache => cache.close()); registry.close(); }
});
