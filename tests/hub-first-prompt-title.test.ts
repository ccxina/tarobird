import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { HubServer } from "../src/hub/server.js";
import { LocalHostClient } from "../src/host-cli/client.js";
import { runConversationsCommand } from "../src/host-cli/conversations.js";
import { startHubControl } from "../src/hub/service.js";
import { firstPromptTitle } from "../src/hub/first-prompt-title.js";

let root: string, hub: HubServer, client: LocalHostClient, stopControl: () => Promise<void>;
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "first-prompt-title-"));
  hub = await HubServer.start({ stateDir: root });
  await hub.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES('bot','Sol','fixture')");
  stopControl = await startHubControl(root, {
    running: true, pid: process.pid, url: hub.url, instanceUrl: hub.instanceUrl, publicKey: hub.auth.publicKey,
  }, () => {}, { enrollController: value => hub.enrollLocalController(value) });
  client = await LocalHostClient.connect(root, { enroll: true });
});
afterEach(async () => {
  client?.close();
  await stopControl?.();
  await hub?.close();
  await rm(root, { recursive: true, force: true });
});

const placeholder = "与 Sol 的新对话";
const create = async (id: string, fields: Record<string, unknown> = {}) =>
  client.request<{ id: string; title: string }>("/api/conversations", "POST", {
    v: 1, type: "conversation.create", conversationType: "direct", botIds: ["bot"], title: placeholder,
    clientActionId: id, ...fields,
  });
const title = async (id: string) => (await hub.store.conversations("owner")).find(chat => chat.id === id)?.title;
const send = (conversationId: string, clientMsgId: string, text: string) =>
  hub.store.sendMessage("owner", { conversationId, clientMsgId, text, attachments: [] });

it("seeds a CLI-created chat once and keeps the durable title after create and send retries", async () => {
  const flags = { bot: "bot", requestId: "cli_unnamed" };
  const result = await runConversationsCommand(client, "create", flags);
  if (!("conversation" in result)) throw new Error("expected CLI creation receipt");
  const chat = result.conversation;
  expect(chat.title).toBe(placeholder);
  const text = "帮我修 Windows 对话列表跳动。再补测试";
  const [first] = await Promise.all([
    send(chat.id, "first", text),
    send(chat.id, "second", "Another message"),
  ]);
  expect(await title(chat.id)).toBe("帮我修 Windows 对话列表跳动");
  const retry = await send(chat.id, "first", text);
  expect(retry.duplicate).toBe(true);
  expect(retry.message.id).toBe(first.message.id);
  expect(await runConversationsCommand(client, "create", flags)).toMatchObject({
    conversation: { id: chat.id, title: "帮我修 Windows 对话列表跳动" },
  });
});

it("preserves explicit, pre-send manual, legacy and group titles", async () => {
  const named = await runConversationsCommand(client, "create", { bot: "bot", title: placeholder });
  if (!("conversation" in named)) throw new Error("expected CLI creation receipt");
  const renamed = await create("renamed", { titleFromFirstPrompt: true });
  // Even renaming to the original placeholder records an explicit choice.
  await hub.store.updateConversation("owner", renamed.id, { title: placeholder });
  const legacy = await create("legacy");
  const group = await create("group", { titleFromFirstPrompt: true, conversationType: "group" });
  for (const [index, chat] of [named.conversation, renamed, legacy, group].entries()) {
    await send(chat.id, `message_${index}`, "Should never become the title");
    expect(await title(chat.id)).toBe(placeholder);
  }
});

it("a manual rename wins in either order against the first prompt", async () => {
  for (const renameFirst of [true, false]) {
    const chat = await create(`race_${renameFirst}`, { titleFromFirstPrompt: true });
    const rename = () => hub.store.updateConversation("owner", chat.id, { title: "Chosen name" });
    const prompt = () => send(chat.id, `prompt_${renameFirst}`, "Suggested title");
    await Promise.all(renameFirst ? [rename(), prompt()] : [prompt(), rename()]);
    expect(await title(chat.id)).toBe("Chosen name");
  }
});

it("clears the pending flag on the published update even if the suggested title matches", async () => {
  const chat = await create("matching", { titleFromFirstPrompt: true });
  expect(chat).toHaveProperty("titleFromFirstPrompt", true);
  const first = await send(chat.id, "matching_message", placeholder);
  expect(first.titledConversation).toMatchObject({ id: chat.id, title: placeholder });
  expect(first.titledConversation).not.toHaveProperty("titleFromFirstPrompt");
  await send(chat.id, "next_message", "Another suggestion");
  expect(await title(chat.id)).toBe(placeholder);
});

it("waits for usable human text and never seeds from Bot-authored inputs", async () => {
  const chat = await create("unnamed", { titleFromFirstPrompt: true });
  await hub.store.publishBotMessage("bot", { conversationId: chat.id, blocks: [{ type: "text", text: "Bot hello" }] });
  await hub.store.db.transaction(() => hub.store.historyNoticeInTransaction(chat.id, "fixture", "System notice"));
  await hub.store.sendMessage("owner", {
    conversationId: chat.id, clientMsgId: "delegated", text: "Bot task", attachments: [],
    botSource: { hostId: "fixture_host", hostName: "Fixture", botId: "sender", botName: "Sender", requestId: "delegate", hops: 1 },
  });
  await send(chat.id, "command", " /help ");
  expect(await title(chat.id)).toBe(placeholder);
  await expect(hub.store.sendMessage("owner", {
    conversationId: chat.id, clientMsgId: "rejected", text: "Invalid upload", attachments: ["missing"],
  })).rejects.toThrow("attachment_not_found");
  await send(chat.id, "ordinary", "  /review   Check the queue.  Then test upgrades.");
  expect(await title(chat.id)).toBe("Check the queue");
  await hub.store.updateConversation("owner", chat.id, { title: "My title" });
  await send(chat.id, "later", "Another message");
  expect(await title(chat.id)).toBe("My title");
});

it("keeps pre-upgrade data intact and persists pending and assigned titles across Host restarts", async () => {
  const old = await create("pre_upgrade");
  await hub.store.db.exec("ALTER TABLE conversations DROP COLUMN title_pending");
  await hub.close();
  hub = await HubServer.start({ stateDir: root });
  await send(old.id, "old_message", "Prompt in an existing conversation");
  expect(await title(old.id)).toBe(placeholder);
  const pending = await hub.store.createConversation("owner", ["bot"], placeholder, "pending", { titleFromFirstPrompt: true });
  await hub.close();
  hub = await HubServer.start({ stateDir: root });
  await send(pending.id, "after_start", "Name after restart");
  await hub.close();
  hub = await HubServer.start({ stateDir: root });
  await send(pending.id, "another_start", "Keep prior title");
  expect(await title(pending.id)).toBe("Name after restart");
});

it.each([
  ["\n \t 修复　对话列表！然后检查同步。", "修复 对话列表"],
  ["  /review@bot  Check   the queue,\nMore details", "Check the queue"],
  ["/help", ""],
  ["  \n  ", ""],
  ["！…", ""],
  ["Fix the recurring Windows conversation jitter after refresh", "Fix the recurring Windows conversation"],
  ["中".repeat(25), "中".repeat(20)],
  ["x".repeat(41), "x".repeat(40)],
  ["𠮷".repeat(21), "𠮷".repeat(20)],
  ["👩🏽‍💻".repeat(41), "👩🏽‍💻".repeat(36)],
  ["e\u0301".repeat(41), "e\u0301".repeat(40)],
])("derives a bounded title from %s", (prompt, expected) => {
  expect(firstPromptTitle(prompt)).toBe(expected);
});
