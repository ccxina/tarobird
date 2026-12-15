import { randomBytes, randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { attachGateway } from "../src/gateway/service.js";
import type { GatewayChannel } from "../src/gateway/channel.js";
import { hashSecret } from "../src/hub/auth.js";
import { messageHostId, BotMessages } from "../src/hub/bot-messages.js";
import { HubServer } from "../src/hub/server.js";
import { teamworkFinalReply } from "../src/client-protocol/teamwork-reply.js";
import { readTeamworkConfirmation } from "../src/hub/teamwork-confirmation.js";
import { HubTeamworkRunner } from "../src/hub/teamwork-runner.js";
import { deferred } from "./helpers/deferred.js";
import { blocksText, type CardElement } from "../src/client-protocol/index.js";
import { HubError } from "../src/hub/store.js";
import { networkId } from "../src/hub/private-network.js";
import { networkCanonical, networkManifestSchema } from "../src/client-protocol/private-network.js";
import { createCoreServiceRuntime } from "../src/core/runtime.js";
import type { CoreBridgeLike } from "../src/core/types.js";

type Turn = Parameters<CoreBridgeLike["handleAuthorizedMessage"]>[0];

async function until(check: () => Promise<boolean>, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!await check()) {
    if (Date.now() > deadline) throw new Error("condition_timeout");
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

describe("Cross-Host Team work handoff question instructions", () => {
  let root: string;
  let a: HubServer;
  let b: HubServer;
  let source: BotMessages;
  let channel: GatewayChannel | undefined;
  const guard = async () => undefined;
  const targetSecret = "target-secret-".repeat(4);

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "gateway-teamwork-handoff-"));
    a = await HubServer.start({ stateDir: path.join(root, "a") });
    b = await HubServer.start({ stateDir: path.join(root, "b") });
    await a.profile.update({ name: "Mac", revision: 0 });
    await b.profile.update({ name: "Windows", revision: 0 });
    await a.store.db.run("INSERT INTO bots(id,name,secret_hash,engine) VALUES('source','Source',?,'claude')", [hashSecret("source-secret-".repeat(4))]);
    await b.store.db.run("INSERT INTO bots(id,name,secret_hash,engine) VALUES('target','Target',?,'claude')", [hashSecret(targetSecret)]);
    const nonce = randomBytes(32).toString("base64url");
    const manifest = networkManifestSchema.parse({
      v: 2,
      id: networkId(a.auth.publicKey, nonce),
      name: "Test",
      authorityKey: a.auth.publicKey,
      genesisNonce: nonce,
      revision: 1,
      hosts: [a, b].map((hub, index) => ({
        publicKey: hub.auth.publicKey,
        name: index ? "Windows" : "Mac",
        routes: [],
        protocol: 2,
        state: "active",
        revoked: false,
      })),
      devices: [],
      revokedMembers: [],
      blockedBindings: [],
    });
    const membership = { manifest, signature: a.auth.signNetworkManifest(manifest) };
    for (const hub of [a, b]) {
      await hub.store.db.run(
        "INSERT INTO meta(key,value) VALUES('private-network:v1',?)",
        [JSON.stringify({ v: 1, routes: [], membership, imported: {}, revokedMembers: [], revokedHosts: [], retiredNetworks: [], admissions: [], peers: [], proofs: [], intents: {}, lastSyncedAt: Date.now(), waiting: false })],
      );
    }
    source = new BotMessages(a.store, a.auth, a.network, a.attachments, async (_host, signed, body) =>
      b.botMessages.receive(signed, signed.passport.method, signed.passport.path, body),
    );
    await b.botMessages.grant({ sourceHost: "Mac", sourceBot: "source", targetBot: "target" }, guard);
  });

  afterEach(async () => {
    await channel?.disconnect();
    channel = undefined;
    await a.close();
    await b.close();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });

  async function attachTargetGateway(handler?: CoreBridgeLike["handleAuthorizedMessage"]) {
    const stateDir = path.join(root, "bots", "target");
    await mkdir(stateDir, { recursive: true });
    await writeFile(path.join(stateDir, "gateway.key"), targetSecret, { mode: 0o600 });
    await chmod(path.join(stateDir, "gateway.key"), 0o600);
    await writeFile(path.join(stateDir, "config.json"), JSON.stringify({ engine: "claude", locale: "zh", approvalMode: "bypass" }));
    const captured: Array<{ text: string; turnInstructions: string; questionCapability: string }> = [];
    const handleAuthorizedMessage = (async (turn: Turn) => {
      const guide = await turn.appPlatformTools!.call({
        name: "app_capability",
        arguments: { topic: "questions" },
        callId: `q-${captured.length}`,
        sessionId: `s-${captured.length}`,
        abortSignal: new AbortController().signal,
      });
      captured.push({
        text: turn.text,
        turnInstructions: turn.turnInstructions ?? "",
        questionCapability: guide.text,
      });
      return { text: "ok" };
    }) as unknown as CoreBridgeLike["handleAuthorizedMessage"];
    channel = await attachGateway({
      stateDir,
      botId: "target",
      secret: targetSecret,
      engine: "claude",
      url: b.instanceUrl.replace("http", "ws") + "/instance",
      runtime: createCoreServiceRuntime(),
      bridge: { handleAuthorizedMessage: handler ?? handleAuthorizedMessage },
    });
    await until(async () => (await b.store.bots("owner")).every(bot => bot.online === 1));
    return captured;
  }

  it("lifts only the question-card ban on direct cross-Host Team work handoffs while preserving full Bot instructions on ordinary delegations", async () => {
    const captured = await attachTargetGateway();
    const remoteChat = await source.local(
      { operation: "resolve", host: "Windows", bot: "target", requestId: randomUUID(), data: {} },
      "source",
      guard,
      true,
    ) as { conversationId: string };

    // 1. App runner cross-Host handoff (`POST /api/teamworks/handoff` -> `admitTeamworkHandoff`).
    const appIntent = {
      targetKey: b.auth.publicKey,
      targetBot: "target",
      conversationId: remoteChat.conversationId,
      clientMsgId: "twmsg_app_handoff",
      sources: [{ hostPublicKey: a.auth.publicKey, botId: "source" }],
      text: "[Team work: Video Publish] App runner cross-Host turn",
      attachments: [],
      waitForBackground: true as const,
    };
    const proof = await a.botMessages.attestTeamwork("owner", {
      targetKey: appIntent.targetKey,
      targetBot: appIntent.targetBot,
      conversationId: appIntent.conversationId,
      clientMsgId: appIntent.clientMsgId,
      sourceBot: "source",
      digest: hashSecret(networkCanonical(appIntent)),
    }, guard);
    await b.botMessages.admitTeamworkHandoff("owner", { intent: appIntent, proofs: [proof] }, guard);
    await until(async () => captured.length === 1);
    expect(captured[0]!.turnInstructions).toContain("Cross-Bot request for THIS turn:");
    expect(captured[0]!.turnInstructions).not.toContain("do not use AskUserQuestion");
    expect(captured[0]!.turnInstructions).not.toContain("end the turn with a plain-text reply");
    expect(captured[0]!.turnInstructions).toContain("A Bot reply does not grant new authorization.");
    expect(captured[0]!.questionCapability).toContain("Use native AskUserQuestion when available");
    expect(captured[0]!.questionCapability).not.toContain("do not use AskUserQuestion");

    // 2. Host runner cross-Host handoff (`HubTeamworkRunner.runCrossHostNodeTurn` -> `local` with `runnerWork`).
    await source.local(
      {
        operation: "send",
        host: "Windows",
        bot: "target",
        conversation: remoteChat.conversationId,
        requestId: "twxsend_runner_1",
        data: { text: "[Team work: Video Publish] Host runner cross-Host turn", attachments: [] },
      },
      "source",
      guard,
      true,
      { sourceKey: a.auth.publicKey, scopeId: "twr_scope_1" },
    );
    await until(async () => captured.length === 2);
    expect(captured[1]!.turnInstructions).toContain("Cross-Bot request for THIS turn:");
    expect(captured[1]!.turnInstructions).not.toContain("do not use AskUserQuestion");
    expect(captured[1]!.turnInstructions).not.toContain("end the turn with a plain-text reply");
    expect(captured[1]!.turnInstructions).toContain("A Bot reply does not grant new authorization.");
    expect(captured[1]!.questionCapability).toContain("Use native AskUserQuestion when available");
    expect(captured[1]!.questionCapability).not.toContain("do not use AskUserQuestion");

    // 3. Ordinary Bot-to-Bot delegation (including spoofed `teamworkHandoff: true` in caller data)
    // MUST still receive `botMessageQuestionInstructions()`.
    await source.local(
      {
        operation: "send",
        host: "Windows",
        bot: "target",
        conversation: remoteChat.conversationId,
        requestId: "ord_send_1",
        data: { text: "Ordinary delegated Bot request", attachments: [], teamworkHandoff: true },
      },
      "source",
      guard,
      true,
    );
    await until(async () => captured.length === 3);
    expect(captured[2]!.turnInstructions).toContain("Cross-Bot request for THIS turn:");
    expect(captured[2]!.turnInstructions).toContain("do not use AskUserQuestion");
    expect(captured[2]!.turnInstructions).toContain("end the turn with a plain-text reply");
    expect(captured[2]!.questionCapability).toContain("do not use AskUserQuestion");
    expect(captured[2]!.questionCapability).toContain("end the turn with a plain-text reply");

    // 4. Bot CLI `messages send --context-message` sub-delegation sent from inside an active
    // Team work turn inherits `teamworkScope` for cancellation, NOT `teamworkHandoff`.
    const localChat = await a.store.createConversation("owner", ["source"], "Source TW", "src_tw");
    const activeTwInput = await a.store.sendMessage("owner", {
      conversationId: localChat.id,
      clientMsgId: "tw_local_parent",
      text: "Parent teamwork turn",
      attachments: [],
      mentions: ["source"],
      teamworkWork: { sourceKey: a.auth.publicKey, scopeId: "twr_parent_scope" },
    });
    await a.store.db.run("UPDATE deliveries SET dispatched=1 WHERE message_id=?", [activeTwInput.message.id]);
    await source.local(
      {
        operation: "send",
        host: "Windows",
        bot: "target",
        conversation: remoteChat.conversationId,
        contextMessage: activeTwInput.message.id,
        requestId: "sub_delegate_1",
        data: { text: "Sub-delegated helper ask from inside Team work", attachments: [], teamworkHandoff: true },
      },
      "source",
      guard,
      false,
    );
    await until(async () => captured.length === 4);
    expect(captured[3]!.turnInstructions).toContain("Cross-Bot request for THIS turn:");
    expect(captured[3]!.turnInstructions).toContain("do not use AskUserQuestion");
    expect(captured[3]!.turnInstructions).toContain("end the turn with a plain-text reply");
    expect(captured[3]!.questionCapability).toContain("do not use AskUserQuestion");
    expect(captured[3]!.questionCapability).toContain("end the turn with a plain-text reply");
  }, 30_000);

  it.each([
    { remote: false, policy: "pause_branch", prompt: "async", preface: "" },
    { remote: false, policy: "auto_resolve", prompt: "choice", preface: "Unconfirmed draft" },
    { remote: true, policy: "pause_branch", prompt: "async", preface: "Unconfirmed draft" },
    { remote: true, policy: "auto_resolve", prompt: "async", preface: "Unconfirmed draft" },
  ] as const)("waits past a completed Gateway ack ($remote, $policy, $prompt)", async ({ remote, policy, prompt, preface }) => {
    const resume = deferred<void>();
    const resumed = vi.fn();
    await attachTargetGateway(async turn => {
      if (/User answers to request_user_input_async|<lark_card_action>/.test(turn.text)) {
        resumed(turn.text);
        await resume.promise;
        return { text: "Owner chose to wait" };
      }
      if (prompt === "choice") {
        return { text: preface + '\n```tool-call\n' + JSON.stringify({ name: "send.choice", payload: {
          title: "[本人确认] Publish now?",
          prompt: "Choose what to do with the draft.",
          options: [
            { label: "Publish", title: "Publish this example", value: "example_publish" },
            { label: "Wait", title: "Keep the draft", value: "example_keep_draft" },
          ],
        } }) + '\n```' };
      }
      await turn.onEngineEvent?.({ type: "user_input_request", toolName: "request_user_input_async", requestId: "review",
        toolInput: { questions: [{ header: "[本人确认] Publish now?", question: "Publish now?",
          options: [{ label: "Publish" }, { label: "Wait" }] }] } });
      return { text: preface };
    });
    const hub = remote ? a : b;
    const conversationId = remote
      ? (await source.local({ operation: "resolve", host: "Windows", bot: "target",
        requestId: randomUUID(), data: {} }, "source", guard, true) as { conversationId: string }).conversationId
      : (await b.store.createConversation("owner", ["target"], "Review", "review_chat")).id;
    const upstreamChat = remote ? await a.store.createConversation("owner", ["source"], "Input", "upstream_chat") : undefined;
    const followup = (remote ? new HubTeamworkRunner(a.store, a.teamworks, {
      localPublicKey: a.auth.publicKey, botMessages: source, pollMs: 25,
      onBotDispatchNeeded: () => {
        void (async () => {
          for (const input of await a.store.pendingForBot("source")) {
            await a.store.publishBotMessage("source", { conversationId: input.conversationId, replyTo: input.id,
              blocks: [{ type: "text", text: "Review this draft" }] });
            await a.store.acknowledgeDelivery("source", input.id);
          }
        })();
      },
      onConversationsCreated: () => undefined,
    }) : b.teamworkRunner);
    try {
      const workflow = await hub.teamworks.create("owner", { config: {
        name: "Example review", questionPolicy: policy, nodes: [{
          id: "review", kind: "bot", hostId: messageHostId(b.auth.publicKey), hostPublicKey: b.auth.publicKey,
          hostName: "Windows", botId: "target", botName: "Target", conversationId, x: 0, y: 0,
        }, ...(upstreamChat ? [{
          id: "upstream", kind: "bot" as const, hostId: messageHostId(a.auth.publicKey), hostPublicKey: a.auth.publicKey,
          hostName: "Mac", botId: "source", botName: "Source", conversationId: upstreamChat.id, x: 0, y: 0,
        }] : [])], edges: upstreamChat ? [{ id: "handoff", fromNodeId: "upstream", toNodeId: "review" }] : [],
      } });
      const admitted = await followup.start("owner", workflow.id, { goal: "Review a draft" });
      const node = async () => (await hub.teamworks.detail("owner", workflow.id)).runs.find(run => run.id === admitted.id)?.nodeStates.review;
      await vi.waitFor(async () => {
        const state = await node();
        expect(state).toMatchObject({ status: "blocked", pendingApproval: { messageId: expect.any(String) } });
        const ack = await b.store.db.get<{ status: string; outcome_json: string }>(
          "SELECT status,outcome_json FROM deliveries WHERE message_id=? AND bot_id='target'", [state!.lastInputMessageId!],
        );
        expect(ack).toMatchObject({ status: "accepted", outcome_json: '{"outcome":"completed"}' });
      }, { timeout: 10_000, interval: 25 });
      const pending = (await node())!;
      if (remote) {
        const ordinary = await source.local({
          operation: "wait", host: "Windows", bot: "target", conversation: conversationId,
          requestId: randomUUID(), data: { messageId: pending.lastInputMessageId },
        }, "source", guard, true);
        expect(ordinary).toMatchObject({ status: "completed", turnOutcome: "completed", text: expect.stringContaining(preface) });
        expect(ordinary).not.toHaveProperty("pendingApproval");
      }
      const card = await b.store.messageForUser("owner", pending.pendingApproval!.messageId);
      const findButton = (elements: CardElement[]): CardElement | undefined => {
        for (const element of elements) {
          const value = element.value as { cctb_lark?: string; label?: string } | undefined;
          if (element.type === "button" && (element.name === "askq_submit" || value?.cctb_lark === "choice" && value.label === "Wait")) return element;
          const nested = findButton(element.children ?? []);
          if (nested) return nested;
        }
      };
      const button = card.blocks.flatMap(block => block.type === "card" ? findButton(block.elements) ?? [] : [])[0]!;
      expect(button.actionId).toBeTruthy();
      const values: Record<string, string> = prompt === "choice" ? {} : { q0: "1" };
      const action = { v: 1 as const, type: "interaction.submit" as const, conversationId, messageId: card.id,
        actionId: button.actionId!, clientActionId: "owner_answer", values };
      await b.store.enqueueAction("owner", action.clientActionId, action, "target", conversationId, {
        ...action, userId: "owner", tag: "button", name: button.name ?? "", value: button.value ?? {},
      });
      await b["dispatchActions"]("target");
      await vi.waitFor(() => expect(resumed).toHaveBeenCalledOnce(), { timeout: 8_000 });
      expect(resumed.mock.calls[0]![0]).toContain("Wait");
      if (prompt === "choice") {
        expect(resumed.mock.calls[0]![0]).toContain("choice_value: example_keep_draft");
        expect(resumed.mock.calls[0]![0]).not.toContain("example_publish");
      }
      await vi.waitFor(async () => {
        const receipt = await b.store.messageForUser("owner", card.id);
        expect(receipt.version).toBeGreaterThan(card.version);
        expect(blocksText(receipt.blocks)).toContain("Wait");
        expect(await node()).toMatchObject({ status: "running" });
        expect((await node())?.pendingApproval).toBeUndefined();
      }, { timeout: 8_000 });
      resume.resolve();
      await vi.waitFor(async () => {
        expect(await node()).toMatchObject({ status: "completed", fullOutput: "Owner chose to wait" });
      }, { timeout: 8_000 });
      const outline = await b.store.db.all<{ reply_to: string; blocks_json: string }>(
        "SELECT reply_to,blocks_json FROM messages WHERE reply_to=? AND author_id='target'", [card.id],
      );
      expect(outline.some(row => row.blocks_json.includes("Owner chose to wait"))).toBe(true);
    } finally {
      resume.resolve();
      if (remote) followup.close();
    }
  }, 30_000);

  it.each(["caption", "file-only", "streamed", "cumulative", "native"] as const)(
    "keeps only the final file of a synchronous approval (%s)", async mode => {
    const workspace = path.join(root, "bots", "target", "workspace");
    await mkdir(workspace, { recursive: true });
    const report = path.join(workspace, "report.txt");
    await writeFile(report, "final");
    const draftFile = path.join(workspace, "draft", "report.txt");
    await mkdir(path.dirname(draftFile), { recursive: true });
    await writeFile(draftFile, "earlier");
    await attachTargetGateway(async turn => {
      const prefix = mode === "cumulative" ? `Draft\n[send-file:${draftFile}]` : "Draft";
      if (mode === "streamed" || mode === "cumulative") await turn.onEngineEvent?.({ type: "assistant_text", text: prefix });
      await turn.onApprovalRequest!({
        engine: "claude", toolName: "AskUserQuestion",
        toolInput: { questions: [{ header: "[本人确认] Report", question: "Use this report?",
          options: [{ label: "Use" }, { label: "Wait" }] }] },
      });
      if (mode === "native") {
        await turn.appPlatformTools!.call({
          name: "app_send_file", arguments: { path: report, kind: "file" },
          callId: "approved-file", sessionId: "review", abortSignal: turn.abortSignal!,
        });
        return { text: "Final report" };
      }
      const caption = mode === "caption" ? "Final report" : mode === "cumulative" ? prefix : "";
      return { text: `${caption}\n[send-file:${report}]` };
    });
    const chat = await b.store.createConversation("owner", ["target"], "Review", "report_chat");
    const workflow = await b.teamworks.create("owner", { config: {
      name: "Confirm report", questionPolicy: "auto_resolve", nodes: [{
        id: "review", kind: "bot", hostId: messageHostId(b.auth.publicKey), hostPublicKey: b.auth.publicKey,
        hostName: "Windows", botId: "target", botName: "Target", conversationId: chat.id, x: 0, y: 0,
      }], edges: [],
    } });
    const run = await b.teamworkRunner.start("owner", workflow.id, { goal: "Review" });
    const state = async () => (await b.teamworks.detail("owner", workflow.id)).runs.find(r => r.id === run.id)!.nodeStates.review!;
    await vi.waitFor(async () => expect((await state()).status).toBe("blocked"), { timeout: 10_000 });
    const { lastInputMessageId: inputId, pendingApproval } = await state();
    const card = await b.store.messageForUser("owner", pendingApproval!.messageId);
    const find = (items: CardElement[]): CardElement | undefined => items.reduce<CardElement | undefined>(
      (hit, el) => hit ?? (el.name === "askq_submit" ? el : find(el.children ?? [])), undefined);
    const button = card.blocks.flatMap(block => block.type === "card" ? find(block.elements) ?? [] : [])[0]!;
    const draft = await channel!.send(chat.id, { file: { source: Buffer.from("draft"), fileName: "report.txt" } }, { replyTo: inputId });
    const action = { v: 1 as const, type: "interaction.submit" as const, conversationId: chat.id, messageId: card.id,
      actionId: button.actionId!, clientActionId: "owner_confirm", values: { q0: "0" } };
    await b.store.enqueueAction("owner", action.clientActionId, action, "target", chat.id, {
      ...action, userId: "owner", tag: "button", name: button.name ?? "", value: button.value ?? {},
    });
    await b["dispatchActions"]("target");
    await vi.waitFor(async () => expect((await state()).status).toBe("completed"), { timeout: 10_000 });
    const { confirmation, replies } = await readTeamworkConfirmation(b.store, chat.id, "target", inputId!);
    const files = replies.filter(row => row.blocks.some(block => block.type === "file"));
    expect(files).toHaveLength(2);
    expect(confirmation.state).toBe("ready");
    if (confirmation.state !== "ready") throw new Error("missing confirmed output");
    const terminal = confirmation.replies.find(row => row.blocks.some(block => block.type === "card" && block.extra?.teamworkConfirmedBy));
    expect(terminal).toBeDefined();
    expect((await state()).lastMessageId).toBe(terminal!.id);
    expect(teamworkFinalReply(confirmation.replies)?.reply.id).toBe(terminal!.id);
    expect(confirmation.replies.map(row => row.id)).not.toContain(draft.messageId);
    expect(confirmation.replies.map(row => row.id)).toContain(files.find(row => row.id !== draft.messageId)!.id);
  }, 30_000);

  it.each(["omitted_capability", "legacy_route_forbidden"] as const)(
    "omits teamworkHandoff on the wire when talking to an older strict peer (%s)",
    async (peerMode) => {
      const seenSendBodies: Array<Record<string, unknown>> = [];
      const legacySource = new BotMessages(a.store, a.auth, a.network, a.attachments, async (_host, signed, body) => {
        if (signed.passport.path === "/api/bot-messages/capabilities") {
          if (peerMode === "legacy_route_forbidden") {
            throw new HubError("bot_message_operation_forbidden", 403);
          }
          const reply = await b.botMessages.receive(signed, signed.passport.method, signed.passport.path, body) as Record<string, unknown>;
          const { teamworkHandoff: _removed, ...olderCapabilities } = reply;
          return olderCapabilities;
        }
        if (signed.passport.path === "/api/bot-messages/send") {
          const parsed = JSON.parse(body.toString("utf8")) as Record<string, unknown>;
          seenSendBodies.push(parsed);
          if ("teamworkHandoff" in parsed) {
            throw new Error("older_strict_peer_rejected_unknown_teamworkHandoff");
          }
        }
        return b.botMessages.receive(signed, signed.passport.method, signed.passport.path, body);
      });

      const remoteChat = await legacySource.local(
        { operation: "resolve", host: "Windows", bot: "target", requestId: randomUUID(), data: {} },
        "source",
        guard,
        true,
      ) as { conversationId: string };

      const receipt = await legacySource.local(
        {
          operation: "send",
          host: "Windows",
          bot: "target",
          conversation: remoteChat.conversationId,
          requestId: `legacy_tw_${peerMode}`,
          data: { text: "Cross-host node turn to older peer", attachments: [] },
        },
        "source",
        guard,
        true,
        { sourceKey: a.auth.publicKey, scopeId: `scope_${peerMode}` },
      ) as { messageId: string };

      expect(receipt.messageId).toBeTruthy();
      expect(seenSendBodies).toHaveLength(1);
      expect(seenSendBodies[0]).toMatchObject({ text: "Cross-host node turn to older peer", teamworkScope: expect.any(String) });
      expect(seenSendBodies[0]).not.toHaveProperty("teamworkHandoff");
    },
  );
});
