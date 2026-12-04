import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { HubStore } from "../src/hub/store.js";
import { HubServer } from "../src/hub/server.js";
import { recoverGroupSettlements } from "../src/hub/group-handoff-recovery.js";

it("resumes an addressed room reply after a restart between its local receipt and its handoff", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "group-settlement-"));
  try {
    const initial = await HubStore.open(root);
    let inputId: string;
    try {
      await initial.db.run("INSERT INTO bots(id,name,secret_hash) VALUES ('writer','Writer','fixture'),('editor','Editor','fixture')");
      const room = await initial.createConversation("owner", ["writer", "editor"], "Review", "review", { type: "group" });
      const input = await initial.sendMessage("owner", { conversationId: room.id,
        clientMsgId: "draft", mentions: ["writer"], text: "Draft a paragraph", attachments: [] });
      inputId = input.message.id;
      await initial.publishBotMessage("writer", { conversationId: room.id, replyTo: inputId, status: "complete",
        blocks: [{ type: "text", text: "@Editor check paragraph three." }] });
      await initial.acknowledgeDelivery("writer", inputId, { outcome: "completed" });
      expect(await initial.db.get("SELECT speaker_key FROM group_handoff_pending WHERE input_id=?", [inputId])).toEqual({ speaker_key: "local:writer" });
    } finally { await initial.db.close(); }
    const hub = await HubServer.start({ stateDir: root });
    try {
      await Promise.all([recoverGroupSettlements(hub.store.db, hub.groupHandoffs), recoverGroupSettlements(hub.store.db, hub.groupHandoffs)]);
      expect(await hub.store.db.all("SELECT to_key FROM group_handoffs WHERE root_message_id=?", [inputId])).toEqual([{ to_key: "local:editor" }]);
      expect(await hub.store.db.get("SELECT 1 FROM group_handoff_pending")).toBeUndefined();
    } finally { await hub.close(); }
  } finally { await rm(root, { recursive: true, force: true }); }
});
