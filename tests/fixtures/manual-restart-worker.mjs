// Real Gateway, Hub transport and scheduler with a synthetic adapter boundary.
import { register } from "tsx/esm/api";
register();
const { runGatewayWorker } = await import("../../src/gateway/worker.ts");
const { Bridge } = await import("../../src/runtime/bridge.ts");
const { CronScheduler } = await import("../../src/runtime/cron-scheduler.ts");
const { GatewayTransport } = await import("../../src/gateway/transport.ts");
const { GatewayReceipts, ReceiptDeferredError } = await import("../../src/gateway/receipts.ts");

let nativeWork = false, holdCancel = false, holdExit = false, dropCancelReceipt = false;
let releaseCancel, releaseExit;
let gateNextInput, gateNextRunning;
function gate() {
  let advance, release;
  const allowed = new Promise(resolve => { advance = resolve; });
  const finished = new Promise(resolve => { release = resolve; });
  return { advance, allowed, release, finished };
}
const held = new Map();
const originalSend = process.send.bind(process);
process.send = (message, ...args) => {
  if (dropCancelReceipt && message.type === "restart.manual.result" && message.phase === "cancelled") {
    dropCancelReceipt = false;
    const callback = args.at(-1);
    if (typeof callback === "function") callback(null);
    return true;
  }
  return originalSend(message, ...args);
};
process.on("message", ({ type, messageId }) => {
  if (type === "fixture.block") nativeWork = true;
  else if (type === "fixture.unblock") nativeWork = false;
  else if (type === "fixture.hold-cancel") holdCancel = true;
  else if (type === "fixture.release-cancel") { holdCancel = false; releaseCancel?.(); }
  else if (type === "fixture.hold-exit") holdExit = true;
  else if (type === "fixture.release-exit") { holdExit = false; releaseExit?.(); }
  else if (type === "fixture.drop-cancel") dropCancelReceipt = true;
  else if (type === "fixture.gate-input") gateNextInput = gate();
  else if (type === "fixture.gate-running") gateNextRunning = gate();
  else if (type === "fixture.check-input") held.get(messageId)?.advance();
  else if (type === "fixture.release-input") held.get(messageId)?.release();
  else if (type === "fixture.release-inputs") {
    for (const pending of held.values()) { pending.advance(); pending.release(); }
  }
  else return;
  process.send({ type });
});
Bridge.prototype.hasPendingNativeWork = () => nativeWork;
Bridge.prototype.handleAuthorizedMessage = async input => {
  const messageId = input.taskInputMessageId;
  if (gateNextInput) {
    const pending = gateNextInput; gateNextInput = undefined;
    held.set(messageId, pending);
    process.send({ type: "fixture.before-input", messageId });
    await pending.allowed;
    try { input.assertBeforeInputCommit(); }
    catch (error) {
      if (error instanceof ReceiptDeferredError) pending.deferred = true;
      throw error;
    } finally { if (!pending.deferred) held.delete(messageId); }
  }
  process.send({ type: "fixture.executed", messageId });
  if (gateNextRunning) {
    const pending = gateNextRunning; gateNextRunning = undefined;
    held.set(messageId, pending);
    await pending.finished;
    held.delete(messageId);
  }
  return { text: "Synthetic reply" };
};
const runReceipt = GatewayReceipts.prototype.run;
GatewayReceipts.prototype.run = async function (key, ...args) {
  try { return await runReceipt.call(this, key, ...args); }
  catch (error) {
    const messageId = key.startsWith("message:") ? key.slice("message:".length) : undefined;
    const pending = held.get(messageId);
    if (error instanceof ReceiptDeferredError && pending?.deferred) {
      // Core has recorded the skip and the receipt has rolled back. Hold the
      // original handoff before Gateway removes it from its processing set.
      process.send({ type: "fixture.pre-input-deferred", messageId });
      await pending.finished;
      held.delete(messageId);
    }
    throw error;
  }
};
const resume = CronScheduler.prototype.resumeAdmission;
CronScheduler.prototype.resumeAdmission = async function () {
  const restoring = resume.call(this);
  if (holdCancel) {
    process.send({ type: "fixture.resuming" });
    await new Promise(resolve => { releaseCancel = resolve; });
  }
  await restoring;
};
const stop = CronScheduler.prototype.stop;
CronScheduler.prototype.stop = async function () {
  if (holdExit) {
    process.send({ type: "fixture.retiring" });
    await new Promise(resolve => { releaseExit = resolve; });
  }
  await stop.call(this);
};
const connect = GatewayTransport.prototype.connect;
GatewayTransport.prototype.connect = async function () {
  const boot = this.onBoot;
  this.onBoot = async () => { await boot?.(); process.send({ type: "fixture.ready" }); };
  return connect.call(this);
};
await runGatewayWorker(process.argv.slice(2).slice(1));
