import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { teamworkWorkflowConfigSchema, type TeamworkRun } from "../src/client-protocol/teamwork.js";
import { teamworkTextQuestionExcerpt } from "../src/client-protocol/teamwork-question.js";
import { hashSecret } from "../src/hub/auth.js";
import { HubStore } from "../src/hub/store.js";
import { HubTeamworkWorkflows } from "../src/hub/teamwork.js";
import { HubTeamworkRunner } from "../src/hub/teamwork-runner.js";

const ASK = "草稿已经填好：视频已 Ready。点 Post 会用你的账号公开发帖，发之前要你确认。回我一个「发」我就点 Post。";

describe("teamworkTextQuestionExcerpt", () => {
  it.each([
    ASK,
    "Draft is ready. Reply with \"post\" and I'll publish it.",
    "The release notes are final. Waiting for your approval before I push the tag.",
    "要不要现在发布？",
    "投稿の準備ができました。確認をお願いします。",
    "[本人确认] 发布前请确认",
  ])("pauses every policy for an explicit owner request: %s", text => {
    for (const policy of ["auto_resolve", "upstream_resolve", "pause_branch"] as const) {
      expect(teamworkTextQuestionExcerpt(text, policy)).toBeTruthy();
    }
  });

  it.each([
    "视频已经剪好并导出。如需调整请告诉我。",
    "Done. Let me know if you want any changes.",
    "## 假设说明\n- 默认横屏 16:9",
    "```\n回我一个「发」\n```\nThe snippet above is the template the upstream Bot used.",
    "> 需要你确认\n\nThe quoted line came from the upstream handoff.",
  ])("does not pause a courtesy ending or quoted text: %s", text => {
    expect(teamworkTextQuestionExcerpt(text, "auto_resolve")).toBeUndefined();
  });

  it.each([
    "设备离线，我没有弹 [本人确认] 卡，就算你确认了也发不出去。",
    "我未弹出【 本人确认 】卡片，任务已结束。",
    "这不是这个节点的 [本人确认] 卡片。操作已完成。",
    "即使您批准了，也无法继续。",
    "没有弹 [本人确认] 卡。为什么？设备离线。",
  ])("ignores a report about an absent card or ineffective consent: %s", text => {
    for (const policy of ["auto_resolve", "upstream_resolve", "pause_branch"] as const) {
      expect(teamworkTextQuestionExcerpt(text, policy)).toBeUndefined();
    }
  });

  it.each([
    "没有弹 [本人确认] 卡。现在需要你确认。",
    "没弹出【本人确认】卡片，请确认是否发布？",
    "即使你确认了也无法上传。回我一个「继续」再试。",
    "这个节点没有弹 [本人确认] 卡。\n[本人确认] 正式发送",
    "不是这个节点的 [本人确认] 卡片。你确认后才会提交。",
    "就算其他检查通过，也需要你确认。",
    "我没有弹\n\n[本人确认] 卡片发布",
    "没有弹 [本人确认] 卡，麻烦你批准发送。",
    "没有弹 [本人确认] 卡，确认后我再发布。",
    "未弹出 [本人确认] 卡片，能否继续发送？",
  ])("keeps a real request alongside narration: %s", text => {
    expect(teamworkTextQuestionExcerpt(text, "auto_resolve")).toBe(text);
  });

  it("pauses a trailing question only in pause_branch", () => {
    const text = "Two cover options are ready. Which one do you prefer?";
    expect(teamworkTextQuestionExcerpt(text, "pause_branch")).toBeTruthy();
    expect(teamworkTextQuestionExcerpt(text, "auto_resolve")).toBeUndefined();
  });

  it("only reads the end of a long reply", () => {
    const text = `${ASK}\n\n${"Body paragraph.\n\n".repeat(3)}Final report attached.`;
    expect(teamworkTextQuestionExcerpt(text, "auto_resolve")).toBeUndefined();
  });
});

describe("Host-run text question", () => {
  let cleanup: (() => Promise<void>) | undefined;
  afterEach(async () => { await cleanup?.(); cleanup = undefined; });

  async function fixture() {
    const dir = await mkdtemp(path.join(tmpdir(), "teamwork-text-question-"));
    const store = await HubStore.open(dir);
    for (const id of ["bot_a", "bot_b"]) {
      await store.db.run("INSERT INTO bots(id,name,secret_hash,engine) VALUES(?,?,?,?)", [id, id, hashSecret(`secret_${id}`), "claude"]);
    }
    const [convA, convB] = [
      await store.createConversation("owner", ["bot_a"], "Publish", "tw_text_a"),
      await store.createConversation("owner", ["bot_b"], "Summary", "tw_text_b"),
    ];
    const workflows = new HubTeamworkWorkflows(store);
    let work: Promise<void> | undefined;
    const runner = new HubTeamworkRunner(store, workflows, {
      localPublicKey: "pk", pollMs: 10, onConversationsCreated: () => {}, onBotDispatchNeeded: () => {},
      trackRun: pending => { work = pending; },
    });
    const config = teamworkWorkflowConfigSchema.parse({
      name: "Publish then summarize",
      nodes: [["a", convA.id], ["b", convB.id]].map(([id, conversationId], index) => ({
        id, kind: "conversation", hostId: "host", hostPublicKey: "pk", hostName: "Example Host",
        botId: `bot_${id}`, botName: id, conversationId, x: index * 300, y: 0,
      })),
      edges: [{ id: "ab", fromNodeId: "a", toNodeId: "b" }],
    });
    const saved = await workflows.create("owner", { config });
    cleanup = async () => {
      runner.close();
      await work?.catch(() => undefined);
      await store.db.close();
      await rm(dir, { recursive: true, force: true });
    };
    const answered = new Set<string>();
    const inputs = async (conversationId: string) => (await store.db.all<{ id: string; text: string }>(
      "SELECT m.id, m.blocks_json AS text FROM messages m JOIN deliveries d ON d.message_id=m.id WHERE m.conversation_id=? ORDER BY m.created_at, m.rowid",
      [conversationId],
    ));
    /** Reply as the node's Bot to the next unanswered input in its conversation. */
    const reply = async (conversationId: string, botId: string, text: string) => {
      const next = async () => (await inputs(conversationId)).find(input => !answered.has(input.id));
      await expect.poll(next, { timeout: 5_000 }).toBeDefined();
      const input = (await next())!;
      answered.add(input.id);
      const message = await store.publishBotMessage(botId, { conversationId, replyTo: input.id, blocks: [{ type: "text", text }] });
      await store.acknowledgeDelivery(botId, input.id);
      return { input, message };
    };
    const start = async () => {
      const run = await runner.start("owner", saved.id, { goal: "Publish the video" });
      const snapshot = async () => (await workflows.detail("owner", saved.id)).runs.find(item => item.id === run.id) as TeamworkRun;
      return { run, snapshot };
    };
    return { store, runner, saved, convA, convB, inputs, reply, start, work: () => work };
  }

  it("waits for the owner's reply, then hands the new answer downstream", async () => {
    const f = await fixture();
    const { run, snapshot } = await f.start();
    const asked = await f.reply(f.convA.id, "bot_a", ASK);
    await expect.poll(async () => (await snapshot()).nodeStates.a, { timeout: 5_000 }).toMatchObject({
      status: "blocked", pendingApproval: { messageId: asked.message.id, kind: "text_reply" },
    });
    expect(await f.inputs(f.convB.id)).toHaveLength(0);

    await expect(f.runner.answerTextQuestion("owner", f.saved.id, run.id, { nodeId: "a", messageId: "stale", text: "发" }))
      .rejects.toThrow("teamwork_text_reply_not_waiting");
    await f.runner.answerTextQuestion("owner", f.saved.id, run.id, { nodeId: "a", messageId: asked.message.id, text: "发" });
    await expect.poll(async () => (await snapshot()).nodeStates.a?.status, { timeout: 5_000 }).toBe("running");
    const sent = await f.inputs(f.convA.id);
    expect(sent.at(-1)?.text).toContain("发");

    await f.reply(f.convA.id, "bot_a", "Posted: the video is public.");
    const downstream = await f.reply(f.convB.id, "bot_b", "Summary done");
    expect(downstream.input.text).toContain("Posted: the video is public.");
    expect(downstream.input.text).not.toContain("回我一个");
    await expect.poll(async () => (await snapshot()).status, { timeout: 5_000 }).toBe("completed");
    expect((await snapshot()).nodeStates.a?.fullOutput).toBe("Posted: the video is public.");
  });

  it("accepts the current reply as the output when the owner continues without replying", async () => {
    const f = await fixture();
    const { run, snapshot } = await f.start();
    const asked = await f.reply(f.convA.id, "bot_a", ASK);
    await expect.poll(async () => (await snapshot()).nodeStates.a?.status, { timeout: 5_000 }).toBe("blocked");
    await f.runner.answerTextQuestion("owner", f.saved.id, run.id, { nodeId: "a", messageId: asked.message.id });
    const downstream = await f.reply(f.convB.id, "bot_b", "Summary done");
    expect(downstream.input.text).toContain("回我一个「发」");
    await expect.poll(async () => (await snapshot()).status, { timeout: 5_000 }).toBe("completed");
  });

  it("resumes when the owner replies in the node's own conversation", async () => {
    const f = await fixture();
    const { snapshot, run } = await f.start();
    await f.reply(f.convA.id, "bot_a", ASK);
    await expect.poll(async () => (await snapshot()).nodeStates.a?.status, { timeout: 5_000 }).toBe("blocked");
    await new Promise(resolve => setTimeout(resolve, 5));
    const typed = await f.store.sendMessage("owner", { conversationId: f.convA.id, clientMsgId: "owner_typed", text: "发", attachments: [] });
    await expect.poll(async () => (await snapshot()).nodeStates.a?.status, { timeout: 5_000 }).toBe("running");
    expect(await f.store.db.serial(() => f.store.db.get(
      "SELECT scope_id,bot_id FROM teamwork_inputs WHERE message_id=?", [typed.message.id],
    ))).toEqual({ scope_id: run.id, bot_id: "bot_a" });
    const replay = await f.store.sendMessage("owner", { conversationId: f.convA.id, clientMsgId: "owner_typed", mentions: ["bot_a"], text: "发", attachments: [] });
    expect(replay.message.id).toBe(typed.message.id);
    expect(replay.duplicate).toBe(true);
    await f.reply(f.convA.id, "bot_a", "Posted after the owner's reply.");
    const downstream = await f.reply(f.convB.id, "bot_b", "Summary done");
    expect(downstream.input.text).toContain("Posted after the owner's reply.");
  });

  it("does not ask again when the answer after an in-chat reply describes an absent card", async () => {
    const f = await fixture();
    const { snapshot } = await f.start();
    await f.reply(f.convA.id, "bot_a", "需要你确认是否整理预览，回我一个「好的」。");
    await expect.poll(async () => (await snapshot()).nodeStates.a?.status).toBe("blocked");
    expect(await f.inputs(f.convB.id)).toHaveLength(0);
    const typed = await f.store.sendMessage("owner", { conversationId: f.convA.id, clientMsgId: "owner_preview", text: "好的", attachments: [] });
    await expect.poll(async () => (await snapshot()).nodeStates.a?.lastInputMessageId).toBe(typed.message.id);
    const report = "预览完成。我没弹 [本人确认] 卡，设备离线，就算你确认了也发不出去。";
    await f.reply(f.convA.id, "bot_a", report);
    const downstream = await f.reply(f.convB.id, "bot_b", "Summary done");
    expect(downstream.input.text).toContain(report);
    await expect.poll(async () => (await snapshot()).status).toBe("completed");
    expect(await f.inputs(f.convB.id)).toHaveLength(1);
  });

  it("does not adopt a Bot's message or a second workflow as the owner's answer", async () => {
    const f = await fixture();
    const { snapshot } = await f.start();
    const { message } = await f.reply(f.convA.id, "bot_a", ASK);
    await expect.poll(async () => (await snapshot()).nodeStates.a?.status).toBe("blocked");
    for (const extra of [
      { clientMsgId: "collaboration", botSource: { hostId: "hub", hostName: "Host", botId: "bot_b", botName: "Writer", requestId: "request_b", hops: 1 } },
      { clientMsgId: "twmsg_another", teamworkWork: { sourceKey: "pk", scopeId: "another_run" } },
    ]) {
      await f.store.sendMessage("owner", { conversationId: f.convA.id, text: "Other work", mentions: ["bot_a"], attachments: [], ...extra });
      await f.reply(f.convA.id, "bot_a", "Unrelated result");
      await new Promise(resolve => setTimeout(resolve, 160));
      expect((await snapshot()).nodeStates.a?.pendingApproval?.messageId).toBe(message.id);
      expect(await f.inputs(f.convB.id)).toHaveLength(0);
    }
    await f.store.sendMessage("owner", { conversationId: f.convA.id, clientMsgId: "owner_reply", text: "Yes", attachments: [] });
    await f.reply(f.convA.id, "bot_a", "Owner result");
    const downstream = await f.reply(f.convB.id, "bot_b", "Summary done");
    expect(downstream.input.text).toContain("Owner result");
    expect(downstream.input.text).not.toContain("Unrelated result");
  });
});

it.each(["已经完成，不需要你确认。", "不用等你确认。", "I don't need your approval.", "We are not waiting for your approval."])("ignores a negated confirmation: %s", text => {
  expect(teamworkTextQuestionExcerpt(text, "auto_resolve")).toBeUndefined();
});

it("keeps a second explicit request even if an earlier step needs no approval", () => {
  expect(teamworkTextQuestionExcerpt("预览不需要你确认。正式发布需要你确认。", "auto_resolve")).toBeTruthy();
  expect(teamworkTextQuestionExcerpt("I don't need your approval to draft. Reply with 'publish' to send.", "auto_resolve")).toBeTruthy();
});
