import { expect, it, vi } from "vitest";
import type { Message } from "../src/client-protocol/index.js";
import { desktopNotice, localDispatcherOwnerForWorker, shouldNotifyBotMessage } from "../client/src/message-notification.js";
import { notificationPreferencesSchema } from "../src/client-protocol/push.js";
import { translateCard } from "../src/gateway/card-translator.js";
import { renderCoreQueueWaitCard } from "../src/core/card-renderer.js";
const spec = { profile: "gateway" as const, taskId: "task", conversationKey: "lark:chat", waitedMs: 0 };
const base: Message = { id: "same_reply", replyTo: "task", conversationId: "chat", authorId: "bot", authorType: "bot", status: "complete", createdAt: 1, version: 1, blocks: [] };
it.each(["queued", "started", "cancelled", "skipped", "interrupted", "failed", "expired"])("%s queue state does not consume the desktop notification claim", state => {
  const card = translateCard(renderCoreQueueWaitCard(spec));
  card.extra!.appQueue = { ...(card.extra!.appQueue as Record<string, never>), state };
  expect(shouldNotifyBotMessage({ ...base, status: ["failed", "interrupted"].includes(state) ? "error" : "complete", blocks: [card] })).toBe(false);
});
it("ignores legacy queue publication and lets the same ID's actual reply claim exactly once", async () => {
  const queued = translateCard(renderCoreQueueWaitCard(spec)); delete queued.extra!.appQueue;
  const complete: Message = { ...base, blocks: [{ type: "card", elements: [], extra: { nativeRun: { version: 1, id: "run", phase: "done", revision: 1, startedAt: 1, updatedAt: 2, count: 0, completed: 0, failed: 0, truncated: false } } }] };
  const claimed = new Set<string>(), notify = vi.fn(), claim = vi.fn(async (id: string) => { if (claimed.has(id)) return false; claimed.add(id); return true; });
  for (const message of [{ ...base, blocks: [queued] }, complete, complete]) if (shouldNotifyBotMessage(message) && await claim(message.id)) notify(message.id);
  expect(claim).toHaveBeenCalledTimes(2); expect(notify).toHaveBeenCalledExactlyOnceWith(base.id);
});
it.each([
  ["streaming", true, "**正在转写音频…**"],
  ["complete", false, "**音频转写完成**"],
  ["complete", false, "**已停止转写**"],
  ["complete", false, "**转写已中断**"],
] as const)("suppresses desktop notifications for transcription cards (%s active=%s %s)", (status, active, heading) => {
  const prefs = notificationPreferencesSchema.parse({ enabled: true });
  const card: Message = {
    ...base,
    id: "transcribe_card",
    status,
    blocks: [{ type: "card", elements: [{ type: "markdown", text: heading }], extra: { appTranscription: { version: 1, active, at: 1 } } }],
  };
  expect(shouldNotifyBotMessage(card)).toBe(false);
  expect(desktopNotice(card, prefs)).toBeUndefined();
});

it("suppresses desktop notices for muted Bots while keeping other Bots in the same conversation active", () => {
  const prefs = notificationPreferencesSchema.parse({ enabled: true });
  const alphaReply: Message = { ...base, id: "alpha_reply", authorId: "alpha", blocks: [{ type: "text", text: "Alpha done" }] };
  const alphaAction: Message = { ...base, id: "alpha_action", authorId: "alpha", blocks: [{ type: "card", elements: [{ type: "button", text: "Approve", actionId: "ok" }] }] };
  const betaReply: Message = { ...base, id: "beta_reply", authorId: "beta", blocks: [{ type: "text", text: "Beta done" }] };
  const remoteAlphaReply: Message = {
    ...alphaReply,
    id: "remote_alpha_reply",
    botSource: { hostId: `hub_${"b".repeat(64)}`, hostName: "Remote Host", botId: "alpha", botName: "Remote Alpha", hops: 1, requestId: "req_1" },
  };
  expect(desktopNotice(alphaReply, prefs, ["alpha"])).toBeUndefined();
  expect(desktopNotice(alphaAction, prefs, ["alpha"])).toBeUndefined();
  expect(desktopNotice(betaReply, prefs, ["alpha"])?.kind).toBe("answer");
  expect(desktopNotice(remoteAlphaReply, prefs, ["alpha"])?.kind).toBe("answer");
  expect(desktopNotice(alphaReply, prefs, [])?.kind).toBe("answer");
  expect(desktopNotice(alphaReply, prefs)?.kind).toBe("answer");
});

it("resolves owning local Dispatcher for hidden engine workers and suppresses desktop notices when that Dispatcher is muted", () => {
  const prefs = notificationPreferencesSchema.parse({ enabled: true });
  const dispatchWorkers = [{ id: "worker_1" }, { id: "rworker_1" }];
  const workerApproval: Message = {
    ...base,
    id: "worker_approval",
    authorId: "worker_1",
    blocks: [{ type: "card", elements: [{ type: "button", text: "Approve", actionId: "allow", value: { requestId: "req_1", cctb_lark: "approval", decision: "allow_once" } }] }],
  };
  const localTicket = { ticket: { id: "tk_1", dispatcherBotId: "disp_1" } };
  const remoteTicket = { ticket: { id: "rtk_1", dispatcherBotId: "disp_1" } };

  const localOwner = localDispatcherOwnerForWorker(workerApproval, dispatchWorkers, localTicket);
  expect(localOwner).toBe("disp_1");
  expect(desktopNotice(workerApproval, prefs, ["disp_1"], localOwner)).toBeUndefined();
  expect(desktopNotice(workerApproval, prefs, ["disp_2"], localOwner)?.kind).toBe("action");

  // Receiving Host's cross-host ticket (`rtk_*`) belongs to a remote Host's dispatcher, not local `disp_1`.
  const remoteTicketOwner = localDispatcherOwnerForWorker({ ...workerApproval, authorId: "rworker_1" }, dispatchWorkers, remoteTicket);
  expect(remoteTicketOwner).toBeUndefined();
  expect(desktopNotice({ ...workerApproval, authorId: "rworker_1" }, prefs, ["disp_1"], remoteTicketOwner)?.kind).toBe("action");

  // Remote peer Bot replies (`botSource`) and ordinary Bots never inherit a local Dispatcher mute.
  expect(localDispatcherOwnerForWorker({
    ...workerApproval,
    botSource: { hostId: `hub_${"b".repeat(64)}`, hostName: "Remote", botId: "worker_1", botName: "Remote", hops: 1, requestId: "req_2" },
  }, dispatchWorkers, localTicket)).toBeUndefined();
  expect(localDispatcherOwnerForWorker({ ...workerApproval, authorId: "ordinary_bot" }, dispatchWorkers, localTicket)).toBeUndefined();
});
