import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { attachGateway } from "../src/gateway/service.js";
import type { GatewayChannel } from "../src/gateway/channel.js";
import { hashSecret } from "../src/hub/auth.js";
import { HubServer } from "../src/hub/server.js";
import { startHubControl } from "../src/hub/service.js";
import { LocalHostClient } from "../src/host-cli/client.js";
import { initializeHost } from "../src/host-cli/setup.js";
import { HOST_CLI_HELP, runHostCli } from "../src/host-cli/cli.js";
import { runGroupAssignCommand, type GroupAssignOptions } from "../src/host-cli/group-assign.js";
import { GROUP_ASSIGN_ROUTE } from "../src/client-protocol/group-assign.js";
import { createCoreServiceRuntime } from "../src/core/runtime.js";
import type { CoreBridgeLike } from "../src/core/types.js";
import type { Conversation, Message } from "../src/client-protocol/index.js";

type Turn = Parameters<CoreBridgeLike["handleAuthorizedMessage"]>[0];
async function until(check: () => Promise<boolean>, milliseconds = 20_000): Promise<void> {
  const end = Date.now() + milliseconds;
  while (!await check()) { if (Date.now() > end) throw new Error("condition_timeout"); await new Promise(resolve => setTimeout(resolve, 25)); }
}

let root: string, hub: HubServer, room: Conversation, channel: GatewayChannel | undefined, control: (() => Promise<void>) | undefined;
const secrets: Record<string, string> = { lead: "lead-secret-".repeat(4), writer: "writer-secret-".repeat(4), reviewer: "reviewer-secret-".repeat(4) };
const state = (botId: string) => path.join(root, "bots", botId);
/** The environment a Bot's engine gives its CLI during a turn. */
const asBot = (botId: string, message?: string) => {
  vi.stubEnv("TAROBOT_ACTIVE_INSTANCE", botId); vi.stubEnv("TAROBOT_ACTIVE_STATE_DIR", state(botId)); vi.stubEnv("TAROBOT_MESSAGE_ID", message);
};
const assign = (options: GroupAssignOptions, conversationId?: string) => runGroupAssignCommand(root, conversationId, options);
const code = (promise: Promise<unknown>) => promise.then(() => "ok", (error: { code?: string; message: string }) => error.code ?? error.message);
const handoffs = () => hub.store.db.all<{ kind: string; from_key: string; to_key: string; root_message_id: string }>(
  "SELECT kind, from_key, to_key, root_message_id FROM group_handoffs ORDER BY created_at, rowid");

it.skipIf(process.platform === "win32")("uses the live turn's paired Node and CLI with an incompatible tarobot on PATH", async () => {
  const exec = promisify(execFile);
  const oldBin = path.join(root, "old cli");
  await mkdir(oldBin);
  await writeFile(path.join(oldBin, "tarobot"), "#!/bin/sh\nprintf 'old CLI rejects --to\\n' >&2\nexit 91\n", { mode: 0o700 });
  const env = {
    ...process.env, PATH: `${oldBin}${path.delimiter}${process.env.PATH ?? ""}`,
    NODE_OPTIONS: `--import=${pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href}`,
    TAROBOT_HOST_DIR: root, TAROBOT_ACTIVE_INSTANCE: "lead", TAROBOT_ACTIVE_STATE_DIR: state("lead"),
  };
  await expect(exec("tarobot", ["groups", "assign", "--to", "Writer"], { env })).rejects.toMatchObject({ code: 91 });
  vi.stubEnv("TAROBOT_NODE_EXECUTABLE", process.execPath);
  vi.stubEnv("TAROBOT_CLI_ENTRYPOINT", path.resolve("src/index.ts"));
  type Receipt = { taskId: string; to: { key: string } };
  const work: Promise<{ writer: Receipt; reviewer: Receipt; replay: Receipt; instructions: string }>[] = [];
  channel = await attachGateway({ stateDir: state("lead"), botId: "lead", secret: secrets.lead!, engine: "claude",
    url: hub.instanceUrl.replace("http", "ws") + "/instance", runtime: createCoreServiceRuntime(), bridge: {
      handleAuthorizedMessage: async turn => {
        const run = async () => {
          const instructions = turn.turnInstructions ?? "";
          const guide = /("\$TAROBOT_NODE_EXECUTABLE" "\$TAROBOT_CLI_ENTRYPOINT"|tarobot) groups assign --to NAME[^\n]*?--context-message (msg_[A-Za-z0-9_-]+)/.exec(instructions);
          const assign = async (to: string, text: string, id: string) => {
            if (!guide) throw new Error("assignment command missing from live turn");
            const { stdout } = await exec("/bin/sh", ["-c", `${guide[1]} groups assign --to "$1" --text "$2" --context-message "$3" --request-id "$4" --state-dir "$5" --json`,
              "fixture", to, text, guide[2]!, id, root], { env: { ...turn.extraEnv, ...env, TAROBOT_NODE_EXECUTABLE: turn.extraEnv?.TAROBOT_NODE_EXECUTABLE, TAROBOT_CLI_ENTRYPOINT: turn.extraEnv?.TAROBOT_CLI_ENTRYPOINT } });
            return JSON.parse(stdout) as Receipt;
          };
          const writer = await assign("Writer", "Draft the first part", "writer-once");
          const reviewer = await assign("Reviewer", "Check the second part", "reviewer-once");
          const replay = await assign("Writer", "Draft the first part", "writer-once");
          return { writer, reviewer, replay, instructions };
        };
        const result = run();
        work.push(result);
        await result.catch(() => undefined);
        return { text: "Finished assignment attempt." };
      },
    } });
  await hub.store.sendMessage("owner", { conversationId: room.id, clientMsgId: "fixture_old_cli", text: "Assign two tasks to the group", attachments: [], mentions: ["lead"] });
  await until(async () => work.length === 1);
  const result = await work[0]!;
  expect(result).toMatchObject({ writer: { to: { key: "local:writer" } }, reviewer: { to: { key: "local:reviewer" } }, replay: { taskId: result.writer.taskId } });
  expect(result.instructions).toContain('& "$env:TAROBOT_NODE_EXECUTABLE" "$env:TAROBOT_CLI_ENTRYPOINT" groups assign');
  expect(result.instructions).toContain("Use the [task] text fallback only if the matching CLI is unavailable or explicitly unsupported");
  expect((await handoffs()).map(row => row.to_key)).toEqual(["local:writer", "local:reviewer"]);
}, 20_000);

beforeEach(async () => {
  for (const key of ["TAROBOT_ACTIVE_INSTANCE", "TAROBOT_INSTANCE", "TAROBOT_ACTIVE_STATE_DIR", "TAROBOT_STATE_DIR", "TAROBOT_MESSAGE_ID"]) vi.stubEnv(key, undefined);
  root = await mkdtemp(path.join(os.tmpdir(), "group-assign-")); await initializeHost(root, "Local"); hub = await HubServer.start({ stateDir: root });
  for (const [id, name] of [["lead", "Lead"], ["writer", "Writer"], ["reviewer", "Reviewer"]] as const) {
    await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,engine) VALUES(?,?,?,'claude')", [id, name, hashSecret(secrets[id]!)]);
    await mkdir(state(id), { recursive: true });
    await writeFile(path.join(state(id), "gateway.key"), secrets[id]!, { mode: 0o600 }); await chmod(path.join(state(id), "gateway.key"), 0o600);
    await writeFile(path.join(state(id), "config.json"), JSON.stringify({ engine: "claude", locale: "zh", approvalMode: "bypass" }));
  }
  control = await startHubControl(root, { running: true, pid: process.pid, url: hub.url, instanceUrl: hub.instanceUrl, publicKey: hub.auth.publicKey }, () => {}, { enrollController: value => hub.enrollLocalController(value) });
  (await LocalHostClient.connect(root, { enroll: true })).close();
  room = await hub.store.createConversation("owner", ["lead", "writer", "reviewer"], "Project", "project", { type: "group" });
});
afterEach(async () => {
  vi.unstubAllEnvs(); await channel?.disconnect(); channel = undefined; await control?.(); control = undefined;
  await hub.close(); await rm(root, { recursive: true, force: true });
});

it("assigns two members from one live group turn at once, before the turn ends, idempotently by request ID", async () => {
  const during: Array<{ results: string[]; pending: string[] }> = [];
  let context = "";
  const handleAuthorizedMessage = vi.fn(async (turn: Turn) => {
    asBot("lead");
    // The Gateway names this turn's message for cross-Bot CLI use.
    context = /--context-message (msg_[A-Za-z0-9_-]+)/.exec(turn.turnInstructions ?? "")?.[1] ?? "";
    const writer = await assign({ to: "Writer", text: "写第一节", "context-message": context, "request-id": "assign-writer" });
    const reviewer = await assign({ to: "@reviewer", text: "审第二节", "context-message": context, "request-id": "assign-reviewer" });
    const replay = await assign({ to: "writer", text: "写第一节", "context-message": context, "request-id": "assign-writer" });
    const conflict = await code(assign({ to: "Reviewer", text: "写第一节", "context-message": context, "request-id": "assign-writer" }));
    // Both members already have their task while this turn is still running.
    const pending = await hub.store.db.all<{ bot_id: string }>(
      "SELECT d.bot_id FROM deliveries d JOIN messages m ON m.id=d.message_id WHERE m.author_type='system' AND d.status='pending' ORDER BY d.bot_id");
    during.push({ results: [writer.to.key, reviewer.to.key, String(replay.taskId === writer.taskId), conflict, String(writer.taskId !== reviewer.taskId)], pending: pending.map(row => row.bot_id) });
    return { text: "已派给 Writer 和 Reviewer。" };
  }) as unknown as CoreBridgeLike["handleAuthorizedMessage"];
  channel = await attachGateway({ stateDir: state("lead"), botId: "lead", secret: secrets.lead!, engine: "claude", url: hub.instanceUrl.replace("http", "ws") + "/instance",
    runtime: createCoreServiceRuntime(), bridge: { handleAuthorizedMessage } });
  await until(async () => (await hub.store.bots("owner")).find(bot => bot.id === "lead")?.online === 1);
  const ask = await hub.store.sendMessage("owner", { conversationId: room.id, clientMsgId: "ask", text: "@Lead 分给 Writer 写、Reviewer 审", attachments: [], mentions: ["lead"] });
  await until(async () => during.length === 1 && !channel!.isBusy());

  expect(context).toBe(ask.message.id);
  expect(during[0]).toEqual({ results: ["local:writer", "local:reviewer", "true", "idempotency_conflict", "true"], pending: ["reviewer", "writer"] });
  expect((await handoffs()).map(row => [row.kind, row.from_key, row.to_key, row.root_message_id])).toEqual([
    ["question", "local:lead", "local:writer", ask.message.id], ["question", "local:lead", "local:reviewer", ask.message.id]]);

  // Once the turn has settled, its context assigns nothing.
  asBot("lead");
  expect(await code(assign({ to: "Writer", text: "再写一节", "context-message": context, "request-id": "late" }))).toBe("group_assign_context_not_active");
  expect(await handoffs()).toHaveLength(2);
});

describe("authority of the caller's turn", () => {
  let ask: Message;
  /** A delivery handed to the Bot's worker and not settled: a live turn. */
  const live = async (message: Message, botId = "lead") => {
    await hub.store.db.run("UPDATE deliveries SET dispatched=1 WHERE message_id=? AND bot_id=?", [message.id, botId]);
    return message;
  };
  beforeEach(async () => {
    ask = (await hub.store.sendMessage("owner", { conversationId: room.id, clientMsgId: "ask", text: "@Lead 安排一下", attachments: [], mentions: ["lead"] })).message;
  });

  it("refuses anything but this Bot's own live turn, and never a person's session", async () => {
    // Not a Bot: the owner's controller cannot assign as a Bot.
    await expect(assign({ to: "Writer", text: "x", "context-message": ask.id })).rejects.toThrow("只能由 Bot");
    // Not yet handed to the worker: no live turn.
    asBot("lead");
    expect(await code(assign({ to: "Writer", text: "x", "context-message": ask.id }))).toBe("group_assign_context_not_active");
    await live(ask);
    // Another Bot cannot borrow the Lead's turn.
    asBot("writer");
    expect(await code(assign({ to: "Reviewer", text: "x", "context-message": ask.id }))).toBe("group_assign_context_not_active");
    // A missing context is refused before any request.
    asBot("lead");
    await expect(assign({ to: "Writer", text: "x" })).rejects.toThrow("--context-message");
    // A person's bearer session or a wrong instance key never reaches the route.
    const post = (authorization: string) => fetch(hub.instanceUrl + GROUP_ASSIGN_ROUTE, { method: "POST", headers: { Authorization: authorization, "Content-Type": "application/json" },
      body: JSON.stringify({ contextMessage: ask.id, to: "Writer", text: "x", requestId: "r1" }) });
    expect((await post("Bearer owner-session")).status).toBe(401);
    expect((await post(`Instance lead:${"wrong".repeat(8)}`)).status).toBe(401);
    expect(await handoffs()).toEqual([]);
    // The env context works when the engine provides it.
    asBot("lead", ask.id);
    expect((await assign({ to: "Writer", text: "写", "request-id": "env-context" })).sourceMessageId).toBe(ask.id);
  });

  it("resolves the target by key, Bot ID or display name, and refuses unknown, ambiguous, self and mismatched rooms", async () => {
    await live(ask); asBot("lead", ask.id);
    await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,engine) VALUES('twin_a','Twin','x','claude'),('twin_b','twin','x','claude')");
    await hub.store.db.run("INSERT INTO conversation_members(conversation_id,member_type,member_id) VALUES(?,'bot','twin_a'),(?,'bot','twin_b')", [room.id, room.id]);
    expect(await code(assign({ to: "Nobody", text: "x" }))).toBe("group_assign_target_not_found");
    expect(await code(assign({ to: "Twin", text: "x" }))).toBe("group_assign_target_ambiguous");
    expect((await assign({ to: "local:twin_b", text: "x", "request-id": "by-key" })).to).toEqual({ key: "local:twin_b", name: "twin" });
    expect(await code(assign({ to: "Lead", text: "x" }))).toBe("group_assign_self");
    const other = await hub.store.createConversation("owner", ["lead"], "Other", "other", { type: "group" });
    expect(await code(assign({ to: "Writer", text: "x" }, other.id))).toBe("group_assign_context_mismatch");
    // A remote member by its display name is the room's cross-Host member key.
    await hub.store.db.run(
      `INSERT INTO group_session_members(conversation_id,group_id,member_key,kind,host_id,host_name,host_public_key,bot_id,session_id,
        session_title,name_snapshot,avatar_snapshot,engine_snapshot,joined_at,joined_after_seq,history_visibility_json,active)
       VALUES(?,?,'remote:peer_host:qa','remote','peer_host','Peer host',NULL,'qa','peer_session','Private chat','Remote QA',NULL,'codex',?,0,'{"kind":"none"}',1)`,
      [room.id, room.id, Date.now()]);
    expect((await assign({ to: "remote qa", text: "跑回归", "request-id": "remote" })).to).toEqual({ key: "remote:peer_host:qa", name: "Remote QA" });
    expect(await hub.store.db.get("SELECT member_key, source_message_id IS NOT NULL AS sourced FROM group_remote_questions")).toEqual({ member_key: "remote:peer_host:qa", sourced: 1 });
  });

  it("refuses direct chats, discussions, withdrawn requests and parallel posts", async () => {
    asBot("lead");
    const home = await hub.store.createConversation("owner", ["lead"], "Lead", "home");
    const direct = await live((await hub.store.sendMessage("owner", { conversationId: home.id, clientMsgId: "direct", text: "安排", attachments: [] })).message);
    expect(await code(assign({ to: "Writer", text: "x", "context-message": direct.id }))).toBe("group_assign_not_group_turn");

    await live(ask);
    await hub.store.db.run("UPDATE messages SET discussion_json='{}' WHERE id=?", [ask.id]);
    expect(await code(assign({ to: "Writer", text: "x", "context-message": ask.id }))).toBe("group_assign_discussion_turn");
    await hub.store.db.run("UPDATE messages SET discussion_json=NULL, status='deleted' WHERE id=?", [ask.id]);
    expect(await code(assign({ to: "Writer", text: "x", "context-message": ask.id }))).toBe("group_assign_request_withdrawn");

    // A parallel-mode post is an independent answer, not a room request: the core refuses it.
    const current = await hub.store.groupSettings("owner", room.id);
    await hub.store.updateGroup("owner", room.id, { title: room.title, expectedTitle: room.title, botIds: room.botIds, expectedBotIds: room.botIds,
      policy: { ...current.policy, mode: "parallel" }, expectedRevision: current.revision });
    const broadcast = await live((await hub.store.sendMessage("owner", { conversationId: room.id, clientMsgId: "all", text: "大家都说说", attachments: [] })).message);
    expect(await code(assign({ to: "Writer", text: "x", "context-message": broadcast.id }))).toMatch(/^group_assignment_/u);
    expect(await handoffs()).toEqual([]);
  });

  it("refuses a live group-mail turn when its peer has no grant for this Bot", async () => {
    asBot("lead");
    const session = await hub.store.createConversation("owner", ["lead"], "Lead", "member-session");
    const mail = await live((await hub.store.sendMessage("owner", { conversationId: session.id, clientMsgId: "gmail_req1", text: "[group mail] do it", attachments: [], mentions: ["lead"],
      botSource: { hostId: "room_host", hostName: "Room host", botId: "grp_remote", botName: "Remote group", requestId: "req1", hops: 1 } })).message);
    await hub.store.db.run(
      `INSERT INTO group_mail_inbox(request_id,group_id,conversation_id,source_host_id,source_host_name,source_public_key,bot_id,session_id,delivered_message_id,status,received_at,reply_forwarded,reply_attempts,reply_next_at)
       VALUES('req1','grp_remote','room_remote','room_host','Room host','pk','lead',?,?,'delivered',?,0,0,0)`, [session.id, mail.id, Date.now()]);
    const refused = await assign({ to: "Writer", text: "x", "context-message": mail.id }).catch((error: Error & { code?: string }) => error);
    expect((refused as { code?: string }).code).toBe("group_assign_remote_peer_unauthorized");
    expect(await handoffs()).toEqual([]);
  });
});

describe("tarobot groups assign entry point", () => {
  it("is Bot-only, rejects unrelated flags and documents the turn context", async () => {
    await expect(runHostCli(["groups", "assign", "--to", "Writer", "--text", "x", "--state-dir", root])).rejects.toThrow("只能由 Bot");
    await expect(runHostCli(["groups", "assign", "--to", "Writer", "--text", "x", "--file", "a.png", "--state-dir", root])).rejects.toThrow("groups assign 不支持 --file");
    asBot("lead");
    await expect(runHostCli(["groups", "assign", "--to", "Writer", "--text", "x", "--text-file", "t.txt", "--context-message", "msg_x", "--state-dir", root])).rejects.toThrow("--text 或 --text-file");
    expect(HOST_CLI_HELP).toContain("groups assign [CONVERSATION] --to MEMBER (--text T | --text-file F) [--context-message ID] [--request-id ID]");
  });
});
