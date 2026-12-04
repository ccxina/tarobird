import "fake-indexeddb/auto";
import { generateKeyPairSync } from "node:crypto";
import { expect, it, vi } from "vitest";
import { BoardSession, type BoardController } from "../src/workbench-board.js";
import type { HubConnection } from "../src/connection.js";
import { WorkbenchController } from "../src/workbench-controller.js";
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

async function openWorkbench(cache: ClientCache, copy: unknown) {
  const connection = {
    identity: { deviceId: "fixture_device", hubPublicKey: owner.host },
    state: { status: "online", user: { id: owner.user }, workbenchHostCopyAvailable: true },
    cache, http: async () => copy, subscribe: () => () => undefined, conversationRevision: () => 0,
  } as unknown as HubConnection;
  const controller = new WorkbenchController({ connection, conversationId: "fixture_chat" });
  await controller.initialize();
  controller.setVisible(true);
  return controller;
}
const hostNote = { id: "host_note", title, kind: "markdown", revision: 1, updatedAt: 1, content: { kind: "markdown", text: "# From the Host" } };

it("opens the saved Host note while the downloaded tab has an uncommitted composing draft", async () => {
  const cache = new ClientCache("host_copy_draft_" + crypto.randomUUID());
  const controller = await openWorkbench(cache, hostNote);
  try {
    const original = await controller.openHostCopy(hostNote.id);
    const session = controller.markdownSession(original)!;
    session.setComposing(true);
    session.local("# Private composing draft");
    expect(session.hasPendingEdits()).toBe(true);
    expect(await cache.readWorkbenchMarkdown(scope, original)).toMatchObject({ revision: 0, content: hostNote.content.text });

    const clean = await controller.openHostCopy(hostNote.id);
    expect(clean).not.toBe(original);
    expect(controller.markdownSession(clean)?.text()).toBe(hostNote.content.text);
    expect(session.text()).toBe("# Private composing draft");
    expect(await controller.openHostCopy(hostNote.id)).toBe(clean);

    session.setComposing(false);
    await session.flush();
    expect(await cache.readWorkbenchMarkdown(scope, original)).toMatchObject({ revision: 1, content: "# Private composing draft" });
  } finally { controller.dispose(); cache.close(); }
});

it("opens the saved Host whiteboard while the downloaded editor still holds a pending gesture", async () => {
  const cache = new ClientCache("host_copy_board_draft_" + crypto.randomUUID());
  const hostBoard = { id: "host_board", title, kind: "whiteboard", revision: 1, updatedAt: 1,
    content: { kind: "whiteboard", scene: emptyBoard("fixture").scene, files: {} } };
  const controller = await openWorkbench(cache, hostBoard);
  try {
    const original = await controller.openHostCopy(hostBoard.id);
    const stored = (await cache.readWorkbenchBoard(scope, original))!;
    const session = new BoardSession(stored, (revision, document) => controller.persistBoard(revision, document),
      { create: elements => elements, apply: () => undefined, selection: () => [] }, controller.boardDocument);
    controller.bindBoard(original, { dirty: () => session.dirty(), flush: () => session.flush() } as BoardController);
    session.setWritable(true);
    session.local({ ...stored.scene, elements: [{ id: "local-shape", type: "rectangle", x: 10, y: 20, width: 30, height: 40 }] }, {});
    expect(session.dirty()).toBe(true);
    expect(await cache.readWorkbenchBoard(scope, original)).toMatchObject({ revision: 0, scene: { elements: [] } });

    const clean = await controller.openHostCopy(hostBoard.id);
    expect(clean).not.toBe(original);
    expect(await cache.readWorkbenchBoard(scope, clean)).toMatchObject({ revision: 0, scene: { elements: [] } });
    expect(await cache.readWorkbenchBoard(scope, original)).toMatchObject({ revision: 1, scene: { elements: [{ id: "local-shape" }] } });
    expect(await controller.openHostCopy(hostBoard.id)).toBe(clean);
  } finally { controller.dispose(); cache.close(); }
});

it("opens a fresh Host snapshot if another window edits the candidate during selection", async () => {
  const cache = new ClientCache("host_copy_selection_" + crypto.randomUUID());
  const controller = await openWorkbench(cache, hostNote);
  try {
    const candidate = await controller.openHostCopy(hostNote.id);
    const original = (await cache.readWorkbenchMarkdown(scope, candidate))!;
    const saveWorkbench = cache.saveWorkbench.bind(cache);
    const save = vi.spyOn(cache, "saveWorkbench");
    save.mockImplementationOnce(async (scope, revision, layout, copyToReuse) => {
      expect(copyToReuse).toEqual({ id: candidate, kind: "markdown", revision: 0 });
      await cache.saveWorkbenchMarkdown(scope, original.revision, { ...original, revision: 1, content: "Saved by another window" });
      return saveWorkbench(scope, revision, layout, copyToReuse);
    });
    const canonical = await controller.openHostCopy(hostNote.id);
    expect(canonical).not.toBe(candidate);
    expect(controller.markdownSession(canonical)?.text()).toBe(hostNote.content.text);
    expect(await cache.readWorkbenchMarkdown(scope, candidate)).toMatchObject({ content: "Saved by another window" });
    expect(await controller.openHostCopy(hostNote.id)).toBe(canonical);
  } finally { controller.dispose(); cache.close(); }
});
