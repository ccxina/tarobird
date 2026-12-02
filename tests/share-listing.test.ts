import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
import { readSharedListing, sendSharedItem, sharedItemSchema, type ShareBridge } from "../client/src/share-controller.js";

import { uploadFile } from "../client/src/files.js";

const good = (id: string, text: string) => ({ id, createdAt: 1_800_000_000_000, text, files: [] });
const A = "884b9026-9029-4a6b-ad36-cd40b6f9a241", B = "5a6c0c1e-7d1b-4c7e-8f3a-2b9d6e4f1a20", BROKEN = "0d1f0a52-3b0e-4d6c-9a57-1f2e3d4c5b6a";

it("shows the records it can read and leaves out the one it cannot", () => {
  const listing = readSharedListing([good(A, "first"), { id: BROKEN, createdAt: "yesterday", text: 7 }, good(B, "second")]);
  expect(listing.items.map(item => item.text)).toEqual(["first", "second"]);
});

it("still lists the id of a record it cannot read, so nothing saved for it is treated as finished", () => {
  const listing = readSharedListing([good(A, "first"), { id: BROKEN, createdAt: "yesterday", text: 7 }, null, "text", { text: "no id" }]);
  expect(listing.ids).toEqual([A, BROKEN]);
  expect(listing.items.map(item => item.id)).toEqual([A]);
});

it("an empty listing and a listing of only unreadable records both show nothing", () => {
  expect(readSharedListing([])).toEqual({ items: [], ids: [] });
  expect(readSharedListing([{ id: BROKEN }]).items).toEqual([]);
});


it("avoids rereading a prepared native file for upload or deduplication", async () => {
  const bytes = Buffer.alloc(8 * 1024 * 1024 + 13, 65);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const delivery = { hubKey: "fixture-hub", deviceId: "fixture-device", conversationId: "fixture-chat", text: "" };
  async function upload(stagedSha256: string | undefined, complete: boolean) {
    const item = { ...good(A, ""), files: [{ name: "shared.txt", type: "text/plain", size: bytes.length, stagedSha256 }], delivery };
    const readChunk = vi.fn<ShareBridge["readChunk"]>(async ({ offset, length }) => ({ data: bytes.subarray(offset, offset + length).toString("base64") }));
    const native: ShareBridge = { setMaxFileBytes: vi.fn(), list: vi.fn(), prepare: vi.fn(async () => item), readChunk, remove: vi.fn(), clear: vi.fn() };
    const http = vi.fn(async (route: string, init?: RequestInit) => {
      if (route === "/api/uploads") {
        expect(JSON.parse(String(init?.body))).toMatchObject({ sha256, size: bytes.length });
        return { id: "uploaded" };
      }
      if (init?.method === "PUT") {
        const offset = Number(route.split("/").at(-1)) * 8 * 1024 * 1024;
        const sent = Buffer.from(await (init.body as Blob).arrayBuffer());
        expect(sent.equals(bytes.subarray(offset, offset + sent.length))).toBe(true);
        return {};
      }
      return { complete, chunks: [] };
    });
    const connection = { state: { status: "online", maxFileBytes: 16 * 1024 * 1024 }, subscribe: () => () => undefined,
      resume: () => undefined, isClosed: false, beginFileTransfer: () => () => undefined, http };
    const send = vi.fn();
    await sendSharedItem(native, sharedItemSchema.parse(item), delivery,
      file => uploadFile(connection as never, delivery.conversationId, file, () => undefined), send);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ attachments: ["uploaded"] }));
    expect(native.remove).toHaveBeenCalledWith({ id: A });
    return readChunk.mock.calls.reduce((total, [entry]) => total + entry.length, 0);
  }
  expect(await upload(undefined, false)).toBe(2 * bytes.length);
  expect(await upload(undefined, true)).toBe(bytes.length);
  expect(await upload("malformed", false)).toBe(2 * bytes.length);
  expect(await upload(sha256, false)).toBe(bytes.length);
  expect(await upload(sha256, true)).toBe(0);
});
