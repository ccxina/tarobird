import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { expect, it } from "vitest";
import { HubServer } from "../src/hub/server.js";
import { enrollTrusted, loginFor, testDevice } from "./helpers/pairing-invite.js";
import { workbenchHostCopySchema } from "../src/client-protocol/workbench-host-copy.js";

it("preserves private Workbench copies across devices and rejects conflicting or unauthorized writes", async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "workbench-host-copy-"));
  let hub = await HubServer.start({ stateDir });
  try {
    await hub.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES('fixture','Fixture Bot','fixture')");
    const chat = await hub.store.createConversation("owner", ["fixture"], "Workbench fixture", "workbench-copy");
    const other = await hub.store.createConversation("owner", ["fixture"], "Other fixture", "other-copy");
    const a = testDevice("fixture_device_a"), b = testDevice("fixture_device_b"), member = testDevice("fixture_member");
    await enrollTrusted(hub.auth, a);
    await enrollTrusted(hub.auth, b);
    await hub.store.db.run("INSERT INTO users(id,name,role) VALUES('member','Fixture member','member')");
    await enrollTrusted(hub.auth, member, "member");
    await hub.store.db.run("INSERT INTO conversation_members(conversation_id,member_type,member_id) VALUES(?,'user','member')", [chat.id]);
    const tokens = new Map();
    async function login() {
      for (const device of [a, b, member]) tokens.set(device.deviceId, (await loginFor(hub.auth, device)).token);
    }
    await login();
    const request = async (device: typeof a, id = "", input?: unknown, conversationId = chat.id, method = input ? "PUT" : "GET") => {
      const response = await fetch(hub.url + "/api/conversations/" + conversationId + "/workbench-copies" + (id ? "/" + id : ""), {
        headers: { authorization: "Bearer " + tokens.get(device.deviceId), "content-type": "application/json" },
        method, ...(input ? { body: JSON.stringify(input) } : {}),
      });
      return { status: response.status, result: await response.json() };
    };
    expect(await request(b)).toEqual({ status: 200, result: [] });
    const note = { title: "Fixture.md", expectedRevision: 0, content: { kind: "markdown", text: "# Original\n" } };
    const file = { id: "asset", mimeType: "image/png", dataURL: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a6ioAAAAASUVORK5CYII=", created: 1 };
    const board = { title: "Fixture board", expectedRevision: 0, content: { kind: "whiteboard",
      scene: { elements: [{ id: "picture", type: "image", fileId: file.id }], appState: {} }, files: { [file.id]: file },
    } };
    expect(await request(a, "note", note)).toMatchObject({ status: 200, result: { id: "note", revision: 1 } });
    // Send a normal editor snapshot including undo-only and deleted image data.
    const rawBoard = { ...board, content: { ...board.content,
      scene: { ...board.content.scene, elements: [...board.content.scene.elements, { id: "removed", type: "image", fileId: "removedAsset", isDeleted: true }] },
      files: { ...board.content.files, removedAsset: { ...file, id: "removedAsset" }, undoAsset: { ...file, id: "undoAsset" } },
    } };
    expect(await request(a, "board", rawBoard)).toMatchObject({ status: 200, result: { id: "board", revision: 1 } });
    const stored = await hub.store.db.get<{ value: string }>("SELECT value FROM meta WHERE key GLOB ?", ["workbench-host-copy:*:board"]);
    expect(workbenchHostCopySchema.parse(JSON.parse(stored!.value)).content).toEqual(board.content);
    expect(await request(a, "board", { ...board, content: { ...board.content, files: {} } })).toMatchObject({ status: 422 });
    expect(await request(member)).toEqual({ status: 200, result: [] });
    expect(await request(member, "note")).toMatchObject({ status: 404 });
    expect(await request(member, "note", { ...note, expectedRevision: 1 })).toMatchObject({ status: 409 });
    expect(await request(member, "note", note, other.id)).toMatchObject({ status: 403 });
    expect(await request(b, "note", undefined, other.id)).toMatchObject({ status: 404 });

    await hub.close();
    hub = await HubServer.start({ stateDir });
    await login();
    const listing = await request(b);
    expect(listing.status).toBe(200);
    expect(listing.result).toHaveLength(2);
    expect(listing.result.every((item: object) => !("content" in item))).toBe(true);
    expect(workbenchHostCopySchema.parse((await request(b, "board")).result).content).toEqual(board.content);
    const changed = { ...note, expectedRevision: 1, content: { ...note.content, text: "# From B\n" } };
    const concurrent = await Promise.all([request(a, "note", { ...changed, content: { ...note.content, text: "# From A\n" } }), request(b, "note", changed)]);
    expect(concurrent.map(value => value.status).sort()).toEqual([200, 409]);
    const winner = (await request(a, "note")).result;
    expect(winner.revision).toBe(2);
    expect(await request(b, "note", { ...changed, content: winner.content })).toMatchObject({ status: 200, result: { revision: 2 } });
    const nextBoard = { ...board, expectedRevision: 1, content: { ...board.content,
      scene: { ...board.content.scene, elements: [...board.content.scene.elements, { id: "edit", type: "rectangle" }] },
    } };
    expect(await request(b, "board", nextBoard)).toMatchObject({ status: 200, result: { revision: 2 } });
    expect(workbenchHostCopySchema.parse((await request(a, "board")).result).content).toEqual(nextBoard.content);

    const remove = (device: typeof a, revision: number, conversationId = chat.id) => request(device, "board", { expectedRevision: revision }, conversationId, "DELETE");
    expect(await remove(a, 1)).toMatchObject({ status: 409, result: { error: "workbench_host_copy_conflict" } });
    expect(await remove(member, 2)).toMatchObject({ status: 404 });
    expect(await remove(member, 2, other.id)).toMatchObject({ status: 403 });
    expect(await remove(b, 2, other.id)).toMatchObject({ status: 404 });
    expect((await request(a, "board")).result.revision).toBe(2);
    for (let i = 0; i < 62; i++) expect((await request(a, "extra_" + i, note)).status).toBe(200);
    expect((await request(a, "overflow", note)).status).toBe(413);
    expect(await remove(b, 2)).toEqual({ status: 200, result: { deleted: true } });
    expect(await remove(b, 2)).toEqual({ status: 200, result: { deleted: true } });
    expect((await request(a, "board")).status).toBe(404);
    expect((await request(a, "board", rawBoard)).status).toBe(410);
    expect(await hub.store.db.get("SELECT value FROM meta WHERE key GLOB ?", ["workbench-host-copy:*:board"])).toBeUndefined();
    expect(await hub.store.db.get("SELECT value FROM meta WHERE key GLOB ?", ["workbench-host-copy-retired:*:board"])).toEqual({ value: "2" });
    expect((await request(a, "overflow", note)).status).toBe(200);
  } finally {
    await hub.close();
    await rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
