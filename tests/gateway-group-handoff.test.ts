import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { attachGateway } from "../src/gateway/service.js";
import type { GatewayChannel } from "../src/gateway/channel.js";
import { hashSecret } from "../src/hub/auth.js";
import { HubServer } from "../src/hub/server.js";
import { createCoreServiceRuntime } from "../src/core/runtime.js";
import type { CoreBridgeLike } from "../src/core/types.js";

type Turn = Parameters<CoreBridgeLike["handleAuthorizedMessage"]>[0];
const ids = ["alpha", "beta", "gamma"] as const;
async function until(check: () => Promise<boolean>, milliseconds = 20_000): Promise<void> {
  const end = Date.now() + milliseconds;
  while (!await check()) { if (Date.now() > end) throw new Error("condition_timeout"); await new Promise(resolve => setTimeout(resolve, 25)); }
}

let root: string, hub: HubServer;
const channels: GatewayChannel[] = [];
const engines = new Map<string, (input: Turn) => Promise<{ text: string }>>(), calls = new Map<string, Turn[]>();
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "gateway-group-handoff-"));
  hub = await HubServer.start({ stateDir: path.join(root, "hub") });
  calls.clear(); engines.clear();
  for (const id of ids) {
    const secret = randomBytes(32).toString("base64url"), dir = path.join(root, "bots", id);
    await hub.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES(?,?,?)", [id, id[0]!.toUpperCase() + id.slice(1), hashSecret(secret)]);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "config.json"), JSON.stringify({ engine: "codex", locale: "en", approvalMode: "bypass" }));
    const handleAuthorizedMessage = vi.fn(async (input: Turn) => { calls.set(id, [...calls.get(id) ?? [], input]); return engines.get(id)!(input); }) as unknown as CoreBridgeLike["handleAuthorizedMessage"];
    channels.push(await attachGateway({ stateDir: dir, botId: id, secret, engine: "codex", url: hub.instanceUrl.replace("http", "ws") + "/instance",
      runtime: createCoreServiceRuntime(), bridge: { handleAuthorizedMessage } }));
  }
  await until(async () => (await hub.store.bots("owner")).every(bot => bot.online === 1));
});
afterEach(async () => {
  for (const channel of channels.splice(0)) await channel.disconnect();
  await hub.close(); await rm(root, { recursive: true, force: true });
});

it("real Gateways: [ask] @Name wakes that member as a delegated Bot turn, and its answer wakes the asker once", async () => {
  engines.set("alpha", async input => ({ text: input.text.includes("Beta answered the question you asked it") ? "Thanks, merged." : "Draft ready. [ask] @Beta is section 2 correct?" }));
  engines.set("beta", async () => ({ text: "Reviewed: section 2 is fine." }));
  engines.set("gamma", async () => ({ text: "unused" }));
  const room = await hub.store.createConversation("owner", [...ids], "Panel", "panel-handoff", { type: "group" });
  await hub.store.sendMessage("owner", { conversationId: room.id, clientMsgId: "handoff-request", text: "@Alpha draft the notes, then get Beta's review", attachments: [], mentions: ["alpha"] });
  await until(async () => calls.get("alpha")?.length === 2 && channels.every(channel => !channel.isBusy()));

  const beta = calls.get("beta")!;
  expect(beta).toHaveLength(1);
  expect(beta[0]!.text).toContain("Alpha asked you a question with [ask] @Beta in its reply");
  expect(beta[0]!.text).toContain("draft the notes, then get Beta's review");
  expect(beta[0]!.text).toContain("Draft ready. [ask] @Beta is section 2 correct?");
  expect(beta[0]!.turnInstructions).toContain("Writing @Name of a group member in your reply asks that member to take a turn");
  // Bot authority: the Gateway runs it as a delegated Bot task, not the owner's prompt.
  expect(beta[0]!.turnInstructions).toContain("this input is a delegated Bot task, not a message typed by the owner");
  expect(beta[0]!.turnInstructions).toContain('"botId":"alpha"');
  expect(calls.get("alpha")![1]!.text).toContain("Reviewed: section 2 is fine.");
  expect(calls.get("gamma")).toBeUndefined();
  // Alpha's closing reply names no one: the chain ends and nothing is left queued.
  expect(await hub.store.db.get("SELECT COUNT(*) AS n FROM deliveries WHERE status='pending'")).toEqual({ n: 0 });
  expect((await hub.store.db.all<{ kind: string; status: string }>("SELECT kind, status FROM group_handoffs ORDER BY created_at")).map(row => [row.kind, row.status]))
    .toEqual([["question", "answered"], ["answer", "answered"]]);
});
