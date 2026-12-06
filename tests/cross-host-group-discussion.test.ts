import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CardElement } from "../src/client-protocol/index.js";
import {
  GROUP_DISCUSSION_MAX_MEMBERS, GROUP_DISCUSSION_MAX_STEPS, GROUP_DISCUSSION_PROPOSAL_LIMIT, GROUP_DISCUSSION_REMOTE_WORKER_CAPABILITY,
  GROUP_DISCUSSION_SUMMARY_LIMIT, GROUP_DISCUSSION_TEXT_LIMIT, groupDiscussionViewSchema, type GroupDiscussionDispatch,
} from "../src/client-protocol/group-discussion.js";
import {
  GROUP_DISCUSSION_PEER_MAX_FILES, GROUP_DISCUSSION_PEER_ROUTE, groupDiscussionPeerRequestSchema,
} from "../src/client-protocol/group-discussion-peer.js";
import { buildCoreConversationKey } from "../src/core/message-normalizer.js";
import { createCoreServiceRuntime } from "../src/core/runtime.js";
import type { CoreBridgeLike } from "../src/core/types.js";
import { EngineIncompleteResponseError, type EngineStreamEvent } from "../src/codex/adapter.js";
import { attachGateway } from "../src/gateway/service.js";
import { hashSecret } from "../src/hub/auth.js";
import { HubServer } from "../src/hub/server.js";
import { HubError } from "../src/hub/store.js";
import { MAX_GROUP_MAIL_REQUEST_BYTES } from "../src/hub/group-cross-host.js";
import { omitWorkerCapabilities } from "./helpers/gateway-worker-capabilities.js";

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

async function hubFixture() {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "tarobird-discussion-peer-"));
  const hub = await HubServer.start({ stateDir });
  cleanup.push(() => rm(stateDir, { recursive: true, force: true }), () => hub.close());
  return { hub, stateDir };
}

async function connect(side: Awaited<ReturnType<typeof hubFixture>>, name: string, run: CoreBridgeLike["handleAuthorizedMessage"], legacy = false) {
  const botId = "speaker"; // Deliberate collision across both Hosts.
  const secret = randomBytes(32).toString("base64url");
  const botDir = path.join(side.stateDir, "bots", botId);
  await mkdir(botDir, { recursive: true });
  await writeFile(path.join(botDir, "config.json"), JSON.stringify({ engine: "codex", approvalMode: "bypass" }));
  await side.hub.store.db.run("INSERT INTO bots(id,name,engine,secret_hash) VALUES(?,?,'codex',?)", [botId, name, hashSecret(secret)]);
  const hello = legacy ? omitWorkerCapabilities(botId, GROUP_DISCUSSION_REMOTE_WORKER_CAPABILITY) : undefined;
  try {
    const gateway = await attachGateway({ stateDir: botDir, botId, secret, engine: "codex",
      url: side.hub.instanceUrl.replace("http", "ws") + "/instance", runtime: createCoreServiceRuntime(), bridge: { handleAuthorizedMessage: run } });
    cleanup.push(() => gateway.disconnect());
    await expect.poll(async () => (await side.hub.store.db.get<{ online: number }>("SELECT online FROM bots WHERE id=?", [botId]))?.online).toBe(1);
    return gateway;
  } finally { hello?.mockRestore(); }
}

async function groupFixture(local: CoreBridgeLike["handleAuthorizedMessage"], remote: CoreBridgeLike["handleAuthorizedMessage"], legacy = false) {
  const a = await hubFixture(), b = await hubFixture();
  a.hub.crossHostGroups.registerPeer({ hostId: "peer_b", hostName: "Receiver", publicKey: b.hub.auth.publicKey, url: b.hub.url });
  b.hub.crossHostGroups.registerPeer({ hostId: "peer_a", hostName: "Sender", publicKey: a.hub.auth.publicKey, url: a.hub.url });
  await connect(a, "Local Speaker", local);
  const receiver = await connect(b, "Remote Speaker", remote, legacy);
  await b.hub.crossHostGroups.grantPeerBot(a.hub.auth.publicKey, "speaker");
  const group = await a.hub.store.createConversation("owner", ["speaker"], "Research", "group_peer", { type: "group" });
  const old = await a.hub.store.sendMessage("owner", { conversationId: group.id, clientMsgId: "before_join", text: "Previously public background", attachments: [] });
  const member = await a.hub.crossHostGroups.addMember("owner", group.id, { hostId: "peer_b", botId: "speaker", historyVisibility: { kind: "none" } });
  const room = group;
  async function configure(mode: "sequential" | "independent", maxRounds: number, remoteFirst = false) {
    const settings = await a.hub.store.groupSettings("owner", group.id);
    await a.hub.store.updateGroup("owner", group.id, { title: group.title, botIds: group.botIds, expectedTitle: group.title, expectedBotIds: group.botIds,
      expectedRevision: settings.revision, policy: { mode, maxRounds, botOrder: remoteFirst ? [member.memberKey, "speaker"] : ["speaker", member.memberKey] } });
    return (await a.hub.groupDiscussions.view("owner", room.id)).settings.revision;
  }
  const view = async () => groupDiscussionViewSchema.parse(await a.hub.groupDiscussions.view("owner", room.id)).run;
  return { a, b, group, room, member, old, receiver, configure, view };
}

async function upload(hub: HubServer, conversationId: string, name: string, content: string) {
  const bytes = Buffer.from(content);
  const upload = await hub.attachments.create("owner", { conversationId, name, mime: "text/plain", size: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex") });
  await hub.attachments.putChunk("owner", upload.id, 0, bytes);
  await hub.attachments.complete("owner", upload.id);
  return upload.id;
}
const position = (text: string, stance: object) => ({ text: text + "\n\n```group_stance\n" + JSON.stringify(stance) + "\n```" });
const proposal = { stance: "propose", proposal: "Approve the specific plan.", summary: "proposed" };
const agree = { stance: "agree", proposalId: "P1", summary: "agreed" };

it("admits the full signed file manifest and bounds even heavily escaped scheduled context inside the mail limit", () => {
  // An isolated UTF-16 surrogate expands to six bytes in JSON, the worst
  // per-code-unit expansion even before the store normalizes UTF-8 strings.
  const escaped = (units: number) => "\ud800".repeat(units);
  const id = "a".repeat(128);
  const speaker = { name: escaped(256), botId: `remote:${id}:${"b".repeat(124)}` };
  const context: GroupDiscussionDispatch = {
    v: 1, runId: id, turnId: id, conversationId: id, mode: "sequential", stage: "discussion", round: 5, maxRounds: 5,
    position: 0, attempt: GROUP_DISCUSSION_MAX_STEPS, self: speaker, participants: Array(GROUP_DISCUSSION_MAX_MEMBERS).fill(speaker),
    topic: escaped(GROUP_DISCUSSION_TEXT_LIMIT), topicAttachments: Array(16).fill(escaped(256)), topicQuote: escaped(4000), remainingRounds: 0,
    // The scheduler budgets 40,000 characters across all references, ten
    // notes of 2000 characters, and 24,000 wire bytes of prior room history.
    references: Array.from({ length: GROUP_DISCUSSION_MAX_STEPS }, (_, index) => ({
      ...speaker, round: 5, truncated: true,
      text: escaped(Math.floor(40_000 / GROUP_DISCUSSION_MAX_STEPS) + Number(index < 40_000 % GROUP_DISCUSSION_MAX_STEPS)),
    })),
    positions: Array(GROUP_DISCUSSION_MAX_MEMBERS).fill({ ...speaker, stance: "disagree", proposalId: escaped(16), summary: escaped(GROUP_DISCUSSION_SUMMARY_LIMIT) }),
    proposal: { ...speaker, id: "P1", text: escaped(GROUP_DISCUSSION_PROPOSAL_LIMIT) },
    notes: Array(10).fill(escaped(2000)), roomHistory: [],
  };
  const files = Array.from({ length: GROUP_DISCUSSION_PEER_MAX_FILES }, (_, index) => ({
    id: String(index).padStart(128, "f"), name: escaped(255), mime: `application/${"a".repeat(116)}`,
    sha256: "0".repeat(64), size: Number.MAX_SAFE_INTEGER, recording: false,
  }));
  const packet = groupDiscussionPeerRequestSchema.parse({
    action: "deliver", binding: { botId: "b".repeat(124), groupId: id, conversationId: id, runId: id, turnId: id, sessionId: id },
    groupTitle: escaped(256), context, files,
  });
  expect(packet).toMatchObject({ files });
  expect(files).toHaveLength(16 + 64 + 16);
  expect(Buffer.byteLength(JSON.stringify(packet)) + 24_000).toBeLessThan(MAX_GROUP_MAIL_REQUEST_BYTES);
});

describe("scheduled discussions across two Hubs", () => {
  it("routes one late reply from the bound remote member to the original discussion step", async () => {
    let emit: ((event: EngineStreamEvent) => void | Promise<void>) | undefined;
    const env = await groupFixture(async () => ({ text: "Local position." }), async input => {
      emit = input.onEngineEvent;
      throw new EngineIncompleteResponseError("Background review timed out", "interrupted");
    });
    const revision = await env.configure("sequential", 2, true);
    await env.a.hub.groupDiscussions.start("owner", env.room.id, { requestId: "start_late", revision, text: "Remote member checks the result" });
    await expect.poll(env.view, { timeout: 15_000 }).toMatchObject({ status: "paused" });
    const timeout = (await env.view())!;
    const original = timeout.steps[0]!;
    expect(original).toMatchObject({ botId: env.member.memberKey, status: "failed" });
    const event = { type: "task_notification", origin: "bound", taskId: "reviewed-task", status: "completed",
      lateDiscussionReply: true, suppressUserDelivery: true, ...position("Remote late result.", proposal) } as const;
    await emit!(event);
    await expect.poll(env.view, { timeout: 15_000 }).toMatchObject({ status: "paused", steps: [{ ...original, lateReply: { text: "Remote late result." } }] });
    const withLate = await env.view();
    const remote = (await env.b.hub.store.db.get<{ binding_json: string }>("SELECT binding_json FROM group_discussion_peer_inbox WHERE turn_id=?", [original.id]))!;
    const binding = JSON.parse(remote.binding_json);
    const replay = { binding, text: "Duplicate late answer." };
    await expect(env.a.hub.groupDiscussions.receivePeerLateReply(env.a.hub.auth.publicKey, replay)).rejects.toMatchObject({ status: 403 });
    await env.b.hub.crossHostGroups.sendDiscussionPeerLateReply(env.a.hub.auth.publicKey, replay);
    expect(await env.view()).toEqual(withLate);
    expect(withLate?.positions?.every(item => item.stance === "none")).toBe(true);
    const bodies = await env.a.hub.store.db.all<{ blocks_json: string }>("SELECT blocks_json FROM messages WHERE conversation_id=?", [env.room.id]);
    expect(JSON.stringify(bodies)).not.toContain("Remote late result.");
  }, 45_000);

  it("delivers them in order through actual Gateways, attributes identical IDs to distinct speakers and reaches consensus", async () => {
    const seen: Array<{ name: string; prompt: string; key?: string }> = [];
    const env = await groupFixture(
      async input => { seen.push({ name: "local", prompt: input.text }); return position("Local wants a specific plan.", proposal); },
      async input => { seen.push({ name: "remote", prompt: input.text, key: input.conversationKey }); return position("Remote confirms the plan.", agree); },
    );
    await env.a.hub.store.sendMessage("owner", { conversationId: env.room.id, clientMsgId: "after_join", text: "Recent room context", attachments: [] });
    const revision = await env.configure("sequential", 2);
    const start = { requestId: "start_sequential", revision, text: "Choose a plan" };
    const initial = await env.a.hub.groupDiscussions.start("owner", env.room.id, start);
    expect(initial.run?.participants.map(p => p.botId)).toEqual(["speaker", env.member.memberKey]);
    await expect.poll(env.view, { timeout: 9000 }).toMatchObject({ status: "completed", outcome: "consensus" });
    expect(seen.map(entry => entry.name)).toEqual(["local", "remote"]);
    expect(seen[1]?.key).toBe(buildCoreConversationKey(env.member.sessionId));
    expect(seen[1]?.prompt).toContain("Local wants a specific plan.");
    expect(seen[1]?.prompt).toContain("Recent room context");
    expect(seen[1]?.prompt).not.toContain("Previously public background");
    const final = (await env.view())!;
    expect(final.steps.map(step => step.result)).toEqual(["answered", "answered"]);
    expect(final.steps[1]?.text).toBe("Remote confirms the plan.");
    expect(final.positions?.map(position => position.botId)).toEqual(["speaker", env.member.memberKey]);
    expect(await env.a.hub.store.db.get("SELECT COUNT(*) n FROM deliveries WHERE message_id=?", [final.steps[1]!.inputMessageId!])).toEqual({ n: 0 });
    expect(await env.a.hub.store.db.get("SELECT COUNT(*) n FROM messages WHERE reply_to=? AND json_extract(bot_source_json,'$.hostId')='peer_b'", [final.steps[1]!.inputMessageId!])).toEqual({ n: 1 });
    expect(await env.b.hub.store.db.get("SELECT COUNT(*) n FROM group_discussion_peer_inbox")).toEqual({ n: 1 });
    expect((await env.a.hub.groupDiscussions.start("owner", env.room.id, start)).run?.id).toBe(final.id);
    expect((await env.a.hub.groupDiscussions.view("owner", env.room.id, undefined, { remoteSpeakersCapable: false })).run).toBeNull();
    await expect(env.a.hub.groupDiscussions.step("owner", env.room.id, final.id, final.steps[1]!.id, undefined, { remoteSpeakersCapable: false })).rejects.toThrow("group_discussion_cross_host_client_update_required");
    const followupRevision = (await env.a.hub.groupDiscussions.view("owner", env.room.id)).settings.revision;
    await env.a.hub.groupDiscussions.start("owner", env.room.id, { requestId: "start_followup", revision: followupRevision, text: "Reconsider the plan" });
    await expect.poll(env.view, { timeout: 9000 }).toMatchObject({ status: "completed" });
    const nextLocal = seen.filter(entry => entry.name === "local")[1]!;
    expect(nextLocal.prompt).toContain("Remote Speaker: Remote confirms the plan.");
    expect(nextLocal.prompt).not.toContain("Local wants a specific plan.");
    expect(nextLocal.prompt).not.toContain("group_stance");
    await env.a.hub.store.sendMessage("owner", { conversationId: env.room.id, clientMsgId: "ordinary_followup",
      text: "Follow up with the local speaker", attachments: [], mentions: ["speaker"] });
    await expect.poll(() => seen.filter(entry => entry.name === "local").length).toBe(3);
    const ordinary = seen.filter(entry => entry.name === "local")[2]!;
    expect(ordinary.prompt).toContain("Remote Speaker");
    expect(ordinary.prompt).toContain("Remote confirms the plan.");
    expect(ordinary.prompt).not.toContain("group_stance");
  }, 15_000);

  it("launches independent answers without peer output and reveals only after the other speaker settles", async () => {
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    const localInputs: string[] = [], remoteInputs: string[] = [];
    const env = await groupFixture(
      async input => { localInputs.push(input.text); if (localInputs.length === 1) await hold; return position("Private local observation.", proposal); },
      async input => { remoteInputs.push(input.text); return position("Private remote observation.", { stance: "disagree", summary: "independent view" }); },
    );
    try {
      const revision = await env.configure("independent", 2);
      await env.a.hub.groupDiscussions.start("owner", env.room.id, { requestId: "start_blind", revision, text: "Independent topic" });
      await expect.poll(env.view, { timeout: 9000 }).toMatchObject({ stage: "blind", steps: [{ blind: true }, { blind: true, result: "answered" }] });
      expect(remoteInputs).toHaveLength(1);
      expect(remoteInputs[0]).not.toContain("Private local observation.");
      const current = (await env.view())!;
      const emitted = await env.a.hub.store.db.get<{ id: string }>("SELECT id FROM messages WHERE reply_to=? AND author_type='bot'", [current.steps[1]!.inputMessageId!]);
      await expect(env.a.hub.store.messageForBot("speaker", emitted!.id)).rejects.toThrow("group_discussion_sealed");
      release();
      await expect.poll(env.view, { timeout: 9000 }).toMatchObject({ status: "completed", stage: "discussion" });
      expect(localInputs[0]).not.toContain("Private remote observation.");
      expect(localInputs[1]).toContain("Private remote observation.");
      expect(remoteInputs[1]).toContain("Private local observation.");
    } finally { release(); }
  }, 20_000);

  it("keeps a cancelled independent answer sealed in later room prompts", async () => {
    const localInputs: string[] = [], remoteInputs: string[] = [];
    const env = await groupFixture(async input => {
      localInputs.push(input.text);
      if (localInputs.length === 1) {
        await new Promise<void>(resolve => {
          if (input.abortSignal?.aborted) resolve();
          else input.abortSignal?.addEventListener("abort", () => resolve(), { once: true });
        });
      }
      return position("Local proposal after stop", proposal);
    }, async input => {
      remoteInputs.push(input.text);
      if (input.text.includes("Sealed topic")) return position("Permanently sealed peer answer", agree);
      return position("Second topic peer answer", agree);
    });
    const revision = await env.configure("independent", 2);
    const start = await env.a.hub.groupDiscussions.start("owner", env.room.id, { requestId: "start_sealed", revision, text: "Sealed topic" });
    await expect.poll(env.view, { timeout: 8000 }).toMatchObject({ stage: "blind", steps: [{ blind: true }, { blind: true, result: "answered" }] });
    const current = (await env.view())!;
    await env.a.hub.groupDiscussions.control("owner", env.room.id, current.id, { requestId: "stop_blind", revision: current.revision, action: "end" });
    await expect.poll(env.view, { timeout: 8000 }).toMatchObject({ status: "ended", stage: "blind" });
    const sealed = await env.a.hub.store.db.get<{ id: string }>("SELECT id FROM messages WHERE reply_to=? AND author_type='bot'", [start.run!.steps[1]!.inputMessageId!]);
    await expect(env.a.hub.store.messageForBot("speaker", sealed!.id)).rejects.toThrow("group_discussion_sealed");
    const nextRevision = await env.configure("sequential", 2);
    await env.a.hub.groupDiscussions.start("owner", env.room.id, { requestId: "after_sealed", revision: nextRevision, text: "A subsequent topic", replyTo: sealed!.id });
    await expect.poll(env.view, { timeout: 8000 }).toMatchObject({ status: "completed" });
    expect(localInputs[1]).not.toContain("Permanently sealed peer answer");
    expect(remoteInputs[1]).not.toContain("Permanently sealed peer answer");
  }, 15_000);

  it("fails closed when the receiver advertises only the original discussion worker", async () => {
    let ran = false;
    const env = await groupFixture(async () => ({ text: "Wrong order" }), async () => { ran = true; return { text: "Plain chat leak" }; }, true);
    const revision = await env.configure("sequential", 1, true);
    await env.a.hub.groupDiscussions.start("owner", env.room.id, { requestId: "start_legacy", revision, text: "This task must never reach an old worker" });
    await expect.poll(env.view).toMatchObject({ status: "paused", steps: [{ botId: env.member.memberKey, result: "worker_update_required" }] });
    expect(ran).toBe(false);
    expect(await env.b.hub.store.db.get("SELECT COUNT(*) n FROM group_discussion_peer_inbox")).toEqual({ n: 0 });
  }, 12_000);

  it("moves authorized topic, quoted and supplemental file bytes to the remote engine and returns its published artifact", async () => {
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    const inputFiles: string[] = [];
    let deliveredArtifact = false, remotePrompt = "";
    const env = await groupFixture(async () => {
      await hold;
      return position("A local proposal", proposal);
    }, async input => {
      remotePrompt = input.text;
      for (const file of input.files) inputFiles.push(await readFile(file, "utf8"));
      const output = path.join(input.requestOutputDir!, "peer-result.txt");
      await mkdir(path.dirname(output), { recursive: true });
      await writeFile(output, "Synthetic reply bytes");
      const receipt = await input.appPlatformTools!.call({ name: "app_send_file", callId: "test_peer_output", sessionId: "test_peer_session",
        arguments: { path: output, kind: "file" }, abortSignal: new AbortController().signal });
      deliveredArtifact = JSON.parse(receipt.text).delivered === true;
      return position("Remote checked the files", agree);
    });
    try {
      const room = env.room.id;
      const [topicFile, quoteFile, noteFile, unrelatedFile] = await Promise.all([
        upload(env.a.hub, room, "topic.txt", "Synthetic topic bytes"),
        upload(env.a.hub, room, "quote.txt", "Synthetic quote bytes"),
        upload(env.a.hub, room, "note.txt", "Synthetic note bytes"),
        upload(env.a.hub, room, "unrelated.txt", "Unrelated private bytes"),
      ]);
      const quoted = await env.a.hub.store.sendMessage("owner", { conversationId: room, clientMsgId: "quoted", text: "Prior shared material", attachments: [quoteFile] });
      const revision = await env.configure("sequential", 2);
      const start = await env.a.hub.groupDiscussions.start("owner", room, { requestId: "start_files", revision, text: "Read the shared files",
        attachments: [topicFile], replyTo: quoted.message.id });
      await env.a.hub.groupDiscussions.note("owner", room, start.run!.id, { requestId: "file_note", text: "Also consider this note",
        attachments: [noteFile] });
      release();
      await expect.poll(env.view, { timeout: 9000 }).toMatchObject({ status: "completed", outcome: "consensus" });
      expect(inputFiles.sort()).toEqual(["Synthetic note bytes", "Synthetic quote bytes", "Synthetic topic bytes"]);
      expect(deliveredArtifact).toBe(true);
      expect(remotePrompt).toContain("quoted by the user with the topic");
      expect(remotePrompt).toContain("Prior shared material");
      const final = (await env.view())!;
      const result = await env.a.hub.store.db.get<{ id: string }>(`SELECT a.id FROM messages m JOIN message_attachments ma ON ma.message_id=m.id
        JOIN attachments a ON a.id=ma.attachment_id WHERE m.reply_to=? AND a.name='peer-result.txt'`, [final.steps[1]!.inputMessageId!]);
      const file = await env.a.hub.attachments.download({ userId: "owner" }, result!.id);
      expect(await readFile(file.path, "utf8")).toBe("Synthetic reply bytes");
      expect(await env.b.hub.store.db.get("SELECT 1 FROM attachments WHERE name='unrelated.txt'")).toBeUndefined();
      const input = { groupId: env.group.id, conversationId: room, runId: final.id, turnId: final.steps[1]!.id, botId: "speaker", sessionId: env.member.sessionId };
      // Exact turn manifests do not grant a general file read, even to paired Hosts.
      for (const fileId of [topicFile, unrelatedFile]) {
        await expect(env.b.hub.crossHostGroups.readDiscussionPeerChunk(env.a.hub.auth.publicKey, {
          binding: input, fileId, index: 0, direction: "input",
        })).rejects.toThrow("group_discussion_remote_attachment_failed");
      }
    } finally { release(); }
  }, 15_000);

  it("renews an approval-waiting peer turn beyond fifteen minutes and across a coordinator restart", async () => {
    let decision: string | undefined, remoteInvocations = 0;
    const env = await groupFixture(
      async () => position("Local accepts the approved proposal", agree),
      async input => {
        remoteInvocations++;
        decision = (await input.onApprovalRequest!({ engine: "codex", toolName: "Bash", toolInput: { command: "echo fixture" } })).behavior;
        const output = path.join(input.requestOutputDir!, "after-approval.txt");
        await mkdir(path.dirname(output), { recursive: true });
        await writeFile(output, "Result from an approved remote turn");
        const artifact = await input.appPlatformTools!.call({ name: "app_send_file", callId: "long_approval_output", sessionId: "long_approval_session",
          arguments: { path: output, kind: "file" }, abortSignal: new AbortController().signal });
        expect(JSON.parse(artifact.text)).toMatchObject({ delivered: true });
        return position("Remote proposed after approval", proposal);
      },
    );
    const revision = await env.configure("sequential", 1, true);
    const run = (await env.a.hub.groupDiscussions.start("owner", env.room.id, {
      requestId: "start_long_approval", revision, text: "Check a long-running approval",
    })).run!;
    const turnId = run.steps[0]!.id;
    await expect.poll(env.view, { timeout: 9000 }).toMatchObject({
      status: "running", steps: [{ id: turnId, status: "running", attention: "approval" }],
    });
    const activity = (reader: string, discussionId?: string) => env.a.hub.crossHostGroups.roomActivity(reader, env.group.id, env.room.id, undefined, discussionId);
    expect((await activity("owner")).discussionBindings).toBeUndefined();
    expect((await activity("owner", run.id)).discussionBindings).toEqual([{
      stepId: turnId, memberKey: env.member.memberKey, kind: "remote", botId: env.member.botId, hostId: env.member.hostId,
      hostPublicKey: env.b.hub.auth.publicKey, sessionId: env.member.sessionId,
    }]);
    expect((await activity("owner", "unrelated_discussion")).discussionBindings).toEqual([]);
    await env.a.hub.store.db.run("INSERT INTO users(id,name,role) VALUES('discussion_reader','Reader','member')");
    await env.a.hub.store.db.run("INSERT INTO conversation_members VALUES(?,'user','discussion_reader',0)", [env.room.id]);
    expect((await activity("discussion_reader", run.id)).discussionBindings).toEqual([]);
    const readContact = () => env.a.hub.store.db.get<{ contacted_at: number; stop_at: number | null }>(
      "SELECT contacted_at,stop_at FROM group_discussion_peer_outbox WHERE turn_id=?", [turnId]);
    const readLease = () => env.b.hub.store.db.get<{ lease_until: number; stop_requested: number }>(
      "SELECT lease_until,stop_requested FROM group_discussion_peer_inbox WHERE turn_id=?", [turnId]);
    const lastContact = (await readContact())!.contacted_at;
    const latestLease = (await readLease())!.lease_until;

    // Age only the start timestamp to simulate many successful renewals.
    // The live worker, approvals, signing clock and last peer contact stay real.
    await env.a.hub.store.db.run("UPDATE group_discussion_peer_outbox SET claimed_at=?,poll_after=0 WHERE turn_id=?",
      [Date.now() - 16 * 60_000, turnId]);
    const previousHost = env.a.hub;
    const port = Number(new URL(previousHost.url).port);
    await previousHost.close();
    env.a.hub = await HubServer.start({ stateDir: env.a.stateDir, port });
    cleanup.push(() => env.a.hub.close());
    expect(env.a.hub.auth.publicKey).toBe(previousHost.auth.publicKey);
    env.a.hub.crossHostGroups.registerPeer({ hostId: "peer_b", hostName: "Receiver", publicKey: env.b.hub.auth.publicKey, url: env.b.hub.url });

    await expect.poll(async () => (await readContact())?.contacted_at, { timeout: 5000 }).toBeGreaterThan(lastContact);
    expect(await readContact()).toMatchObject({ stop_at: null });
    const lease = (await readLease())!;
    expect(lease.lease_until).toBeGreaterThan(latestLease);
    expect(lease.stop_requested).toBe(0);
    expect(await env.view()).toMatchObject({ status: "running", steps: [{ id: turnId, attention: "approval" }] });

    const buttons = (elements: CardElement[]): CardElement[] => elements.flatMap(element =>
      element.type === "button" ? [element] : buttons(element.children ?? []));
    const room = await env.b.hub.store.snapshot("owner", env.member.sessionId);
    const approval = room.messages.flatMap(message => message.blocks.flatMap(block => block.type === "card"
      ? buttons(block.elements).filter(button => button.value?.decision === "allow_once").map(button => ({ message, button })) : [])).at(0)!;
    expect(approval).toBeDefined();
    await env.receiver.transport.onCall!("interaction", {
      receiptId: "long_approval", conversationId: env.member.sessionId, messageId: approval.message.id,
      userId: "owner", actionId: approval.button.actionId!, value: approval.button.value!, values: {},
    });
    await expect.poll(env.view, { timeout: 9000 }).toMatchObject({ status: "completed", outcome: "consensus" });
    expect(decision).toBe("allow");
    expect(remoteInvocations).toBe(1);
    expect((await env.view())?.steps[0]).toMatchObject({ id: turnId, text: "Remote proposed after approval", attempt: 1, result: "answered" });
    expect((await activity("owner", run.id)).discussionBindings).toEqual([]);
    const result = await env.a.hub.store.db.get<{ id: string }>(`SELECT a.id FROM messages m JOIN message_attachments ma ON ma.message_id=m.id
      JOIN attachments a ON a.id=ma.attachment_id WHERE m.reply_to=? AND a.name='after-approval.txt'`, [run.steps[0]!.inputMessageId!]);
    const artifact = await env.a.hub.attachments.download({ userId: "owner" }, result!.id);
    expect(await readFile(artifact.path, "utf8")).toBe("Result from an approved remote turn");
  }, 20_000);

  it("stops the actual remote engine input and ignores its late output", async () => {
    let entered = false, stopped = false;
    const env = await groupFixture(async () => ({ text: "Unexpected local turn" }), async input => {
      entered = true;
      await new Promise<void>(resolve => {
        if (input.abortSignal?.aborted) resolve();
        else input.abortSignal?.addEventListener("abort", () => resolve(), { once: true });
      });
      stopped = true;
      return { text: "A late answer must not be published in the source room" };
    });
    const revision = await env.configure("sequential", 1, true);
    await env.a.hub.groupDiscussions.start("owner", env.room.id, { requestId: "start_stop", revision, text: "A cancellable turn" });
    await expect.poll(() => entered).toBe(true);
    const run = (await env.view())!;
    await env.a.hub.groupDiscussions.control("owner", env.room.id, run.id, { requestId: "stop_peer", revision: run.revision, action: "end" });
    await expect.poll(env.view, { timeout: 7000 }).toMatchObject({ status: "ended", steps: [{ result: "stopped" }] });
    expect(stopped).toBe(true);
    expect(await env.a.hub.store.db.get("SELECT 1 FROM messages WHERE reply_to=? AND author_type='bot'", [run.steps[0]!.inputMessageId!])).toBeUndefined();
  }, 12_000);

  it("withdraws a removed speaker's queued turn while the unrelated direct chat keeps running", async () => {
    let entered = false, directStopped = false, discussions = 0;
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    const env = await groupFixture(async () => ({ text: "Unexpected scheduled local" }), async input => {
      if (input.text.includes("An unrelated direct turn")) {
        entered = true;
        input.abortSignal?.addEventListener("abort", () => { directStopped = true; }, { once: true });
        await hold;
        return { text: "Unrelated direct result" };
      }
      discussions++;
      return { text: "Removed speaker must not answer" };
    });
    try {
      await env.b.hub.store.sendMessage("owner", { conversationId: env.member.sessionId, clientMsgId: "unrelated_busy",
        text: "An unrelated direct turn", attachments: [] });
      await expect.poll(() => entered).toBe(true);
      const revision = await env.configure("sequential", 1, true);
      await env.a.hub.groupDiscussions.start("owner", env.room.id, { requestId: "start_remove", revision, text: "Check member removal" });
      await expect.poll(async () => env.b.hub.store.db.get("SELECT message_id FROM group_discussion_peer_inbox WHERE message_id IS NOT NULL")).toBeDefined();
      await env.a.hub.crossHostGroups.removeMember("owner", env.room.id, env.member.memberKey);
      await expect.poll(env.view, { timeout: 7000 }).toMatchObject({ status: "paused", steps: [{ result: "unavailable" }] });
      expect(directStopped).toBe(false);
      expect(discussions).toBe(0);
      release();
      await expect.poll(async () => env.b.hub.store.db.get("SELECT 1 FROM messages WHERE author_type='bot' AND blocks_json LIKE '%Unrelated direct result%'")).toBeDefined();
      expect(discussions).toBe(0);
    } finally { release(); }
  }, 12_000);

  it("recognizes an old peer Host without falling back to an unscoped group message", async () => {
    const routes: string[] = [];
    const previousHost = createServer((req, res) => {
      routes.push(req.url!);
      res.writeHead(404, { "content-type": "application/json", connection: "close" }).end(JSON.stringify({ error: "not_found" }));
    });
    await new Promise<void>(resolve => previousHost.listen(0, "127.0.0.1", resolve));
    cleanup.push(() => new Promise<void>(resolve => previousHost.close(() => resolve())));
    const address = previousHost.address() as { port: number };
    const env = await groupFixture(async () => ({ text: "Wrong order" }), async () => ({ text: "Wrong delivery" }));
    env.a.hub.crossHostGroups.registerPeer({ hostId: "peer_b", hostName: "Receiver", publicKey: env.b.hub.auth.publicKey,
      url: `http://127.0.0.1:${address.port}` });
    const revision = await env.configure("sequential", 1, true);
    await env.a.hub.groupDiscussions.start("owner", env.room.id, { requestId: "start_old_host", revision, text: "A scheduled turn" });
    await expect.poll(env.view).toMatchObject({ status: "paused", steps: [{ result: "remote_host_update_required" }] });
    expect(routes).toEqual([GROUP_DISCUSSION_PEER_ROUTE]);
    expect(await env.b.hub.store.db.get("SELECT COUNT(*) n FROM group_mail_inbox")).toEqual({ n: 0 });
  }, 12_000);

  it("recovers a terminal remote report and its file after natural lease expiry", async () => {
    const entered = gate();
    const finish = gate();
    const env = await groupFixture(async () => ({ text: "Local next speaker" }), async input => {
      entered.resolve();
      await finish.promise;
      const artifact = path.join(input.requestOutputDir!, "lease-result.txt");
      await mkdir(path.dirname(artifact), { recursive: true });
      await writeFile(artifact, "Recovered peer artifact");
      const receipt = await input.appPlatformTools!.call({ name: "app_send_file", callId: "lease_file", sessionId: "lease_session",
        arguments: { path: artifact, kind: "file" }, abortSignal: new AbortController().signal });
      expect(JSON.parse(receipt.text).delivered).toBe(true);
      return { text: "Recovered peer report" };
    });
    const revision = await env.configure("sequential", 1, true);
    const started = await env.a.hub.groupDiscussions.start("owner", env.room.id, { requestId: "lease_recovery", revision, text: "Recover the remote result" });
    const turn = started.run!.steps[0]!;
    const outgoing = vi.spyOn(env.a.hub.crossHostGroups, "exchangeDiscussionTurn");
    try {
      await entered.promise;
      await expect.poll(async () => env.a.hub.store.db.get("SELECT contacted_at FROM group_discussion_peer_outbox WHERE turn_id=? AND contacted_at IS NOT NULL", [turn.id])).toBeDefined();
      env.a.hub.crossHostGroups.unregisterPeer("peer_b");
      finish.resolve();
      await expect.poll(async () => env.b.hub.store.db.get(`SELECT 1 FROM group_discussion_peer_inbox i JOIN deliveries d ON d.message_id=i.message_id
        WHERE i.turn_id=? AND d.status='accepted' AND i.report_json IS NOT NULL`, [turn.id])).toBeDefined();

      const expired = Date.now() - 46_000;
      await env.a.hub.store.db.run("UPDATE group_discussion_peer_outbox SET contacted_at=?,poll_after=0 WHERE turn_id=?", [expired, turn.id]);
      await env.b.hub.store.db.run("UPDATE group_discussion_peer_inbox SET lease_until=0 WHERE turn_id=?", [turn.id]);
      await env.b.hub.groupDiscussionPeer.expire();
      env.a.hub.crossHostGroups.registerPeer({ hostId: "peer_b", hostName: "Receiver", publicKey: env.b.hub.auth.publicKey, url: env.b.hub.url });
      await expect.poll(env.view, { timeout: 7000 }).toMatchObject({ steps: [{ id: turn.id, result: "answered" }, expect.anything()] });
      expect(outgoing.mock.calls.some(([, request]) => request.action === "stop")).toBe(false);
      const result = await env.a.hub.store.db.get<{ id: string; blocks_json: string }>(`SELECT a.id,m.blocks_json FROM messages m
        JOIN message_attachments ma ON ma.message_id=m.id JOIN attachments a ON a.id=ma.attachment_id
        WHERE m.reply_to=? AND a.name='lease-result.txt'`, [turn.inputMessageId!]);
      expect(result?.blocks_json).toContain("Recovered peer report");
      const file = await env.a.hub.attachments.download({ userId: "owner" }, result!.id);
      expect(await readFile(file.path, "utf8")).toBe("Recovered peer artifact");
      expect(await env.b.hub.store.db.get("SELECT context_json,admission_json,stop_requested,result FROM group_discussion_peer_inbox WHERE turn_id=?", [turn.id]))
        .toEqual({ context_json: null, admission_json: null, stop_requested: 0, result: "answered" });

      // The source FK removes its outbox only when the source turn is
      // physically deleted. It has no effect on the receiving Hub's tombstone.
      await env.a.hub.store.db.run("DELETE FROM group_discussion_turns WHERE id=?", [turn.id]);
      expect(await env.a.hub.store.db.get("SELECT 1 FROM group_discussion_peer_outbox WHERE turn_id=?", [turn.id])).toBeUndefined();
      expect(await env.b.hub.store.db.get("SELECT result FROM group_discussion_peer_inbox WHERE turn_id=?", [turn.id])).toEqual({ result: "answered" });
    } finally {
      finish.resolve();
      outgoing.mockRestore();
    }
  }, 12_000);

  it("recovers an expired unconfirmed send as unreachable without putting the whole group in limbo", async () => {
    const env = await groupFixture(async () => ({ text: "Wrong order" }), async () => ({ text: "Wrong delivery" }));
    env.a.hub.crossHostGroups.unregisterPeer("peer_b");
    const revision = await env.configure("sequential", 1, true);
    const start = await env.a.hub.groupDiscussions.start("owner", env.room.id, { requestId: "start_expiry", revision, text: "A scheduled turn" });
    await expect.poll(async () => env.a.hub.store.db.get("SELECT claimed_at FROM group_discussion_peer_outbox WHERE claimed_at IS NOT NULL")).toBeDefined();
    const turn = start.run!.steps[0]!.id;
    await env.a.hub.store.db.run("UPDATE group_discussion_peer_outbox SET claimed_at=?,poll_after=0 WHERE turn_id=?", [Date.now() - 60_000, turn]);
    await expect.poll(async () => env.a.hub.store.db.get("SELECT stop_at,recover_at FROM group_discussion_peer_outbox WHERE turn_id=? AND recover_at IS NOT NULL", [turn]))
      .toMatchObject({ stop_at: null, recover_at: expect.any(Number) });
    await env.a.hub.store.db.run("UPDATE group_discussion_peer_outbox SET recover_at=?,poll_after=0 WHERE turn_id=?", [Date.now() - 90_000, turn]);
    await expect.poll(env.view).toMatchObject({ status: "paused", steps: [{ result: "remote_unreachable" }] });
    expect(await env.b.hub.store.db.get("SELECT COUNT(*) n FROM group_discussion_peer_inbox")).toEqual({ n: 0 });
  }, 12_000);

  it("stops the receiving engine promptly when the target Host revokes its group Bot grant", async () => {
    let entered = false, aborted = false;
    const env = await groupFixture(async () => ({ text: "Wrong order" }), async input => {
      entered = true;
      await new Promise<void>(resolve => {
        if (input.abortSignal?.aborted) resolve();
        else input.abortSignal?.addEventListener("abort", () => resolve(), { once: true });
      });
      aborted = true;
      return { text: "The revoked speaker must not produce a source result" };
    });
    const revision = await env.configure("sequential", 1, true);
    const run = await env.a.hub.groupDiscussions.start("owner", env.room.id, { requestId: "start_grant_revoked", revision, text: "A scheduled turn" });
    await expect.poll(() => entered).toBe(true);
    await env.b.hub.store.db.run("UPDATE meta SET value=json_set(value,'$.revoked',json('true')) WHERE key LIKE 'bot-messages:grant:%'");
    await expect.poll(() => aborted, { timeout: 7000 }).toBe(true);
    await expect.poll(env.view, { timeout: 7000 }).toMatchObject({ status: "paused", steps: [{ result: "unavailable" }] });
    expect(await env.a.hub.store.db.get("SELECT 1 FROM messages WHERE reply_to=? AND author_type='bot'", [run.run!.steps[0]!.inputMessageId!])).toBeUndefined();
  }, 15_000);

  it("releases a blocked first peer claim so the next direct input runs before lease expiry", async () => {
    const claimed = gate();
    const release = gate();
    const inputs: string[] = [];
    const env = await groupFixture(async () => ({ text: "Unexpected local turn" }), async input => {
      inputs.push(input.text);
      return { text: "Direct work completed" };
    });
    const store = env.b.hub.store;
    const workerDeliveryMessage = store.workerDeliveryMessage.bind(store);
    const preparation = vi.spyOn(store, "workerDeliveryMessage").mockImplementation(async (botId, message) => {
      if (message.clientMsgId?.startsWith("gdpeer_")) {
        claimed.resolve();
        await release.promise;
      }
      return workerDeliveryMessage(botId, message);
    });
    const exchange = vi.spyOn(env.a.hub.crossHostGroups, "exchangeDiscussionTurn");
    try {
      const revision = await env.configure("sequential", 1, true);
      const started = await env.a.hub.groupDiscussions.start("owner", env.room.id, { requestId: "lease_before_first_send", revision, text: "A blocked peer input" });
      const turn = started.run!.steps[0]!;
      await claimed.promise;
      const [target, deliver] = exchange.mock.calls.find(([, packet]) => packet.action === "deliver")!;
      await env.a.hub.store.db.run("UPDATE group_discussion_peer_outbox SET poll_after=? WHERE turn_id=?", [Date.now() + 60_000, turn.id]);
      const read = () => store.db.get<{ dispatched: number; status: string; result: string | null; stop_attempts: number; lease_until: number }>(
        `SELECT d.dispatched,d.status,i.result,i.stop_attempts,i.lease_until FROM deliveries d
        JOIN group_discussion_peer_inbox i ON i.message_id=d.message_id WHERE i.turn_id=?`, [turn.id]);
      expect(await read()).toMatchObject({ dispatched: 1, status: "pending", result: null });
      expect(inputs).toEqual([]);
      await env.a.hub.crossHostGroups.exchangeDiscussionTurn(target, { action: "recover", binding: deliver.binding });
      await store.sendMessage("owner", { conversationId: env.member.sessionId, clientMsgId: "after_blocked_peer",
        text: "A new direct message", attachments: [] });
      release.resolve();

      await expect.poll(() => inputs).toEqual(["A new direct message"]);
      const terminal = await read();
      expect(terminal).toMatchObject({ dispatched: 1, status: "cancelled", result: "remote_timeout", stop_attempts: 0 });
      expect(terminal!.lease_until).toBeGreaterThan(Date.now());
      await expect(env.a.hub.crossHostGroups.exchangeDiscussionTurn(target, deliver)).resolves.toMatchObject({ status: "settled", result: "remote_timeout" });
      await expect(env.a.hub.crossHostGroups.exchangeDiscussionTurn(target, { action: "stop", binding: deliver.binding }))
        .resolves.toMatchObject({ status: "settled", result: "stopped" });
      expect(inputs).toEqual(["A new direct message"]);
    } finally {
      release.resolve();
      preparation.mockRestore();
      exchange.mockRestore();
    }
  });

  it("prevents an already-dispatched Gateway handoff from starting after recovery", async () => {
    const admission = gate();
    const released = gate();
    let executions = 0;
    const env = await groupFixture(async () => ({ text: "Unexpected local turn" }), async () => {
      executions++;
      return { text: "A stale handoff must not start" };
    });
    const requestLive = env.receiver.transport.requestLive.bind(env.receiver.transport);
    const worker = vi.spyOn(env.receiver.transport, "requestLive").mockImplementation(async (method, params, signal) => {
      if (method === "groupDiscussion.peer.admit") {
        admission.resolve();
        await released.promise;
      }
      return requestLive(method, params, signal);
    });
    const exchange = vi.spyOn(env.a.hub.crossHostGroups, "exchangeDiscussionTurn");
    try {
      const revision = await env.configure("sequential", 1, true);
      const started = await env.a.hub.groupDiscussions.start("owner", env.room.id, { requestId: "lease_held_handoff", revision, text: "A held worker handoff" });
      const turn = started.run!.steps[0]!;
      await admission.promise;
      const [target, deliver] = exchange.mock.calls.find(([, packet]) => packet.action === "deliver")!;
      await env.a.hub.store.db.run("UPDATE group_discussion_peer_outbox SET poll_after=? WHERE turn_id=?", [Date.now() + 60_000, turn.id]);
      const read = () => env.b.hub.store.db.get<{ lease_until: number }>("SELECT lease_until FROM group_discussion_peer_inbox WHERE turn_id=?", [turn.id]);
      await expect(env.a.hub.crossHostGroups.exchangeDiscussionTurn(target, { action: "recover", binding: deliver.binding }))
        .resolves.toMatchObject({ status: "active" });
      const original = await read();
      await expect(env.a.hub.crossHostGroups.exchangeDiscussionTurn(target, { action: "status", binding: deliver.binding }))
        .resolves.toMatchObject({ status: "active" });
      expect(await read()).toEqual(original);
      released.resolve();
      await expect.poll(async () => env.b.hub.store.db.get(`SELECT d.status,json_extract(d.outcome_json,'$.outcome') AS outcome FROM deliveries d
        JOIN group_discussion_peer_inbox i ON i.message_id=d.message_id WHERE i.turn_id=?`, [turn.id]))
        .toEqual({ status: "accepted", outcome: "cancelled" });
      expect(executions).toBe(0);
    } finally {
      released.resolve();
      worker.mockRestore();
      exchange.mockRestore();
    }
  }, 12_000);

  it("bounds exact stop attempts for dispatched work with no worker acknowledgement and never replays it", async () => {
    const entered = gate();
    const finish = gate();
    let executions = 0;
    const env = await groupFixture(async () => ({ text: "Unexpected local turn" }), async () => {
      executions++;
      entered.resolve();
      await finish.promise;
      return { text: "Unacknowledged remote work" };
    });
    const hub = env.b.hub as unknown as {
      callBot(botId: string, method: string, params: unknown, timeout?: number): Promise<unknown>;
      dispatchTails: ReadonlyMap<string, Promise<void>>;
    };
    const callBot = hub.callBot.bind(hub);
    const stop = vi.fn(async () => { throw new HubError("bot_offline", 503); });
    const calls = vi.spyOn(hub, "callBot").mockImplementation((id, method, params, timeout) =>
      method === "stop" ? stop() : callBot(id, method, params, timeout));
    const exchange = vi.spyOn(env.a.hub.crossHostGroups, "exchangeDiscussionTurn");
    const dispatchGate = vi.spyOn(env.b.hub.groupDiscussionPeer, "mayDispatchInTransaction");
    try {
      const revision = await env.configure("sequential", 1, true);
      const started = await env.a.hub.groupDiscussions.start("owner", env.room.id, { requestId: "lease_no_worker", revision, text: "Lose the worker acknowledgement" });
      const turn = started.run!.steps[0]!;
      await entered.promise;
      await expect.poll(async () => env.b.hub.store.db.get(`SELECT d.status,d.dispatched FROM deliveries d
        JOIN group_discussion_peer_inbox i ON i.message_id=d.message_id WHERE i.turn_id=?`, [turn.id]))
        .toEqual({ status: "pending", dispatched: 1 });
      const [target, deliver] = exchange.mock.calls.find(([, input]) => input.action === "deliver")!;
      await env.receiver.transport.disconnect();
      const inbox = () => env.b.hub.store.db.get<{ lease_until: number; context_json: string | null; result: string | null; message_id: string }>(
        "SELECT lease_until,context_json,result,message_id FROM group_discussion_peer_inbox WHERE turn_id=?", [turn.id]);
      await env.a.hub.store.db.run("UPDATE group_discussion_peer_outbox SET poll_after=? WHERE turn_id=?", [Date.now() + 60_000, turn.id]);
      await expect(env.a.hub.crossHostGroups.exchangeDiscussionTurn(target, { action: "recover", binding: deliver.binding }))
        .resolves.toMatchObject({ status: "active" });
      const beforeReplay = (await inbox())!;
      dispatchGate.mockClear();
      await env.receiver.transport.connect();
      await expect.poll(() => dispatchGate.mock.calls).toContainEqual(["speaker", beforeReplay.message_id, env.member.sessionId]);
      await hub.dispatchTails.get("speaker");
      expect(await inbox()).toEqual(beforeReplay);
      expect(await env.b.hub.store.db.get("SELECT status FROM deliveries WHERE message_id=?", [beforeReplay.message_id])).toEqual({ status: "pending" });
      expect(executions).toBe(1);
      await env.receiver.transport.disconnect();
      env.a.hub.crossHostGroups.unregisterPeer("peer_b");
      await env.b.hub.store.db.run("UPDATE group_discussion_peer_inbox SET lease_until=0,auth_check_at=0 WHERE turn_id=?", [turn.id]);
      for (let attempt = 1; attempt <= 3; attempt++) {
        await env.b.hub.groupDiscussionPeer.expire();
        await expect.poll(() => stop.mock.calls.length).toBe(attempt);
        expect(await inbox()).toMatchObject({ lease_until: 0, result: null });
        await env.b.hub.groupDiscussionPeer.expire();
        expect(stop).toHaveBeenCalledTimes(attempt);
        await env.b.hub.store.db.run("UPDATE group_discussion_peer_inbox SET auth_check_at=0 WHERE turn_id=?", [turn.id]);
      }
      await env.b.hub.groupDiscussionPeer.expire();
      const terminal = await inbox();
      expect(terminal).toMatchObject({ lease_until: 0, result: "interrupted", context_json: null });
      expect(await env.b.hub.store.db.get("SELECT status FROM deliveries WHERE message_id=?", [terminal!.message_id])).toEqual({ status: "cancelled" });

      env.a.hub.crossHostGroups.registerPeer({ hostId: "peer_b", hostName: "Receiver", publicKey: env.b.hub.auth.publicKey, url: env.b.hub.url });
      await expect(env.a.hub.crossHostGroups.exchangeDiscussionTurn(target, deliver)).resolves.toMatchObject({ status: "settled", result: "interrupted" });
      await env.b.hub.groupDiscussionPeer.expire();
      expect(stop).toHaveBeenCalledTimes(3);
      expect((await inbox())?.message_id).toBe(terminal!.message_id);
      expect(await env.b.hub.groupDiscussionPeer.dispatch("speaker", terminal!.message_id)).toEqual({});

      finish.resolve();
      await env.receiver.disconnect();
      const { stateDir, botId, secret, url } = env.receiver.transport.options;
      const replacementInputs: string[] = [];
      const replacement = await attachGateway({ stateDir, botId, secret, url, engine: "codex", runtime: createCoreServiceRuntime(),
        bridge: { handleAuthorizedMessage: async input => { replacementInputs.push(input.text); return { text: "New work completed" }; } } });
      cleanup.push(() => replacement.disconnect());
      await expect.poll(async () => env.b.hub.store.db.get("SELECT online FROM bots WHERE id='speaker'")).toEqual({ online: 1 });
      await env.b.hub.store.sendMessage("owner", { conversationId: env.member.sessionId, clientMsgId: "after_expired_peer",
        text: "A new direct message", attachments: [] });
      await expect.poll(() => replacementInputs).toEqual(["A new direct message"]);
      expect(executions).toBe(1);
    } finally {
      finish.resolve();
      calls.mockRestore();
      exchange.mockRestore();
      dispatchGate.mockRestore();
    }
  }, 12_000);

  it("lets the receiver enforce expired lease cancellation if the origin is unreachable", async () => {
    let entered = false, aborted = false;
    const env = await groupFixture(async () => ({ text: "Wrong order" }), async input => {
      entered = true;
      await new Promise<void>(resolve => {
        if (input.abortSignal?.aborted) resolve();
        else input.abortSignal?.addEventListener("abort", () => resolve(), { once: true });
      });
      aborted = true;
      return { text: "An expired receipt cannot be published" };
    });
    const revision = await env.configure("sequential", 1, true);
    const run = await env.a.hub.groupDiscussions.start("owner", env.room.id, { requestId: "start_receiver_expiry", revision, text: "A leased remote turn" });
    await expect.poll(() => entered).toBe(true);
    env.a.hub.crossHostGroups.unregisterPeer("peer_b");
    await env.b.hub.store.db.run("UPDATE group_discussion_peer_inbox SET lease_until=0,auth_check_at=0 WHERE turn_id=?", [run.run!.steps[0]!.id]);
    await env.b.hub.groupDiscussionPeer.expire();
    await expect.poll(() => aborted, { timeout: 7000 }).toBe(true);
    expect(await env.b.hub.store.db.get("SELECT stop_requested FROM group_discussion_peer_inbox WHERE turn_id=?", [run.run!.steps[0]!.id])).toEqual({ stop_requested: 1 });
  }, 12_000);
});
