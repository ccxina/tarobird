import { expect, it } from "vitest";
import { readSharedListing, sendSharedItem, type ShareBridge } from "../client/src/share-controller.js";
import { uploadFieldsSchema } from "../src/client-protocol/index.js";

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

it("shows and sends previously saved filenames with many Unicode scalars", async () => {
  const legacyName = "👩‍🔧".repeat(120) + ".txt";
  const exactName = "😀".repeat(251) + ".txt";
  const record = { ...good(A, "first"), files: [
    { name: legacyName, type: "text/plain", size: 24 },
    { name: exactName, type: "text/plain", size: 24 },
  ] };
  const listing = readSharedListing([record]);
  expect(listing.items).toHaveLength(1);
  const names = ["👩‍🔧".repeat(83) + ".txt", exactName];
  expect(listing.items[0]!.files.map(file => file.name)).toEqual(names);

  const delivery = { hubKey: "fixture_hub", conversationId: "conversation", deviceId: "device", text: "first" };
  const native: ShareBridge = {
    async prepare() { return { ...record, delivery }; },
    async setMaxFileBytes() {}, async list() { return { items: [record] }; },
    async readChunk() { return { data: Buffer.alloc(24).toString("base64") }; },
    async remove({ id }) { expect(id).toBe(A); }, async clear() {},
  };
  await sendSharedItem(native, listing.items[0]!, delivery, async (file, index) => {
    expect(file.name).toBe(names[index]);
    expect(uploadFieldsSchema.safeParse({ name: file.name, size: file.size, mime: file.type, sha256: "a".repeat(64), conversationId: delivery.conversationId }).success).toBe(true);
    expect((await file.readChunk(0, 24)).size).toBe(24);
    return `attachment_${index}`;
  }, async frame => expect(frame).toMatchObject({ attachments: ["attachment_0", "attachment_1"] }));
});
