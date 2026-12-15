import path from "node:path";
import { parseArgs } from "node:util";
import { buildEngineEnvironment, createBridgeDependencies } from "../core/engine-factory.js";
import { recoverInterruptedCoreTurns } from "../core/recovery.js";
import { appAgentInstructions } from "./agent-instructions.js";
import type { EnvSource } from "../config.js";
import { createCoreServiceRuntime } from "../core/runtime.js";
import { sendCoreCronFailureNotification } from "../core/cron.js";
import { CronStore } from "../state/cron-store.js";
import { CronScheduler } from "../runtime/cron-scheduler.js";
import { acquireInstanceLock } from "../state/instance-lock.js";
import { loadInstanceConfig, type InstanceEngine } from "../state/instance-config.js";
import { attachGateway } from "./service.js";
import { readGatewaySecret } from "./transport.js";
import { loadGatewayEnvironment, GATEWAY_LEGACY_IDENTITY_KEYS } from "./environment.js";
import { createDefaultTranscribeVoice } from "../core/voice.js";
import { FileWorkflowStore } from "../state/file-workflow-store.js";
import { startGatewayBus } from "./bus.js";
import type { CoreBridgeLike } from "../core/types.js";
import { withChannelProfile } from "./platform-profile.js";
import { clearRestartLoopState, isRestartLoopTripped, recordUncleanBootAndCheck } from "../runtime/restart-loop-guard.js";
import { appendServiceLifecycleEventSync, monitorServiceCrashes } from "../runtime/service-lifecycle-log.js";
import { appendAuditEventBestEffort } from "../runtime/audit-events.js";
import { cancelDrainRequestSchema, drainCommitSchema, drainStatusRequestSchema, manualRestartRequestSchema, restartRequestSchema, shutdownRequestSchema, type DrainBlocker, type ManualRestartReceipt, type ManualRestartRequest } from "./control.js";
import type { RestartBlocker } from "../client-protocol/bot-restart.js";
import { gatewayActiveWorkCount, gatewayDrainBlockers } from "./activity.js";
import { createIdleWatch } from "./idle-watch.js";
import { migrateManagedLegacyAntigravityRuntime } from "./antigravity-runtime-migration.js";
import { settleProcessTreeKills } from "../codex/process-tree.js";
import { inspectEngineCli, pickEngineLaunchEnv, type EngineCliSnapshot } from "../runtime/engine-cli-fingerprint.js";

export async function createGatewayBridge(env: EnvSource) {
 const { config, bridge } = await createBridgeDependencies(env, { transport: "gateway", startupInstructions: appAgentInstructions });
 return { stateDir: config.stateDir, bridge };
}

/** Standalone App worker. Shared runtime comes from core; all transport and
 * lifecycle capabilities belong to the App Gateway and its Hub supervisor. */
export async function runGatewayWorker(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: { "state-dir": { type: "string" }, "bot-id": { type: "string" }, "hub-url": { type: "string" } } });
  if (positionals[0] !== "run" || !values["state-dir"] || !values["bot-id"] || !values["hub-url"]) throw new Error("gateway run requires state-dir, bot-id and hub-url");
  const stateDir = path.resolve(values["state-dir"]), botId = values["bot-id"];
  const requireCliReady = process.env.TAROBOT_REQUIRE_CLI_READY === "1";
  delete process.env.TAROBOT_REQUIRE_CLI_READY;
  const stopCrashMonitor = monitorServiceCrashes(stateDir, botId, "gateway");
  let lock: Awaited<ReturnType<typeof acquireInstanceLock>> | undefined;
  let resolveStop: () => void = () => {}; const stopped = new Promise<void>((resolve) => { resolveStop = resolve; }); let restarting = false;
  let restartReceipts = 0, draining = false, restartRequested = false;
  let manualRestartId: string | undefined, cancelledRestartId: string | undefined;
  let manualCancellation: Promise<ManualRestartReceipt["phase"]> | undefined;
  let retiring = false;
  let stopRequested = false, startupComplete = false, channelStop: Promise<void> | undefined;
  let cliNotReadyNotice: Promise<void> | undefined;
  const notifyWorkerCliNotReady = (engine: InstanceEngine): Promise<void> => {
    if (cliNotReadyNotice) return cliNotReadyNotice;
    cliNotReadyNotice = new Promise<void>((resolve) => {
      if (!process.send) { resolve(); return; }
      let settled = false;
      const done = () => { if (!settled) { settled = true; clearTimeout(timer); resolve(); } };
      const timer = setTimeout(done, 1_000);
      timer.unref();
      try { process.send({ type: "worker.cli_not_ready", pid: process.pid, engine }, () => done()); }
      catch { done(); }
    });
    return cliNotReadyNotice;
  };
  const sendWorkerCliSnapshot = (snapshot: EngineCliSnapshot, launchEnv: NodeJS.ProcessEnv): void => {
    if (!process.send) return;
    try { process.send({ type: "worker.cli", pid: process.pid, ...snapshot, launchEnv }); }
    catch { /* parent supervisor already stopped or standalone run */ }
  };
  let drainId: string | undefined, drainCommitted = false, isIdle = () => false;
  let drainBlockers = (): DrainBlocker[] => [{ botId, type: "worker", count: 1 }];
  let restartBlockers: (() => RestartBlocker[]) | undefined;
  let checkCliBeforeResume = () => true;
  let admissionRevision = 0;
  const hasRestart = () => restartRequested || manualRestartId !== undefined;
  const admissionPaused = () => retiring || draining || hasRestart();
  const pauseAdmission = () => {
    admissionRevision++;
    scheduler?.pauseAdmission();
    channel?.pauseQueueAdmission?.();
  };
  // Claim retirement before yielding to teardown. A cancellation arriving after
  // this point must never reopen admission on a process that is already exiting.
  const idleWatch = createIdleWatch(
    () => (draining ? drainCommitted : restartRequested || (!!manualRestartId && !manualCancellation)) && isIdle(),
    () => { retiring = true; idleWatch.stop(); resolveStop(); },
  );
  const sendReceipt = (receipt: object, holdIdle = false) => {
    if (!process.send) return;
    if (holdIdle) restartReceipts++;
    const finish = () => { if (holdIdle) restartReceipts--; };
    try { process.send(receipt, finish); } catch { finish(); }
  };
  const manualPhase = (generation: string): ManualRestartReceipt["phase"] => {
    if (retiring) return "retiring";
    if (draining) return "draining";
    if (restartRequested) return "required";
    if (manualRestartId) return manualRestartId === generation ? "waiting" : "unavailable";
    return cancelledRestartId === generation ? "cancelled" : "absent";
  };
  const cancelManualRestart = async (generation: string): Promise<ManualRestartReceipt["phase"]> => {
    if (!checkCliBeforeResume()) return manualPhase(generation);
    const revision = admissionRevision;
    try { await scheduler?.resumeAdmission(); }
    catch {
      pauseAdmission();
      return "unavailable";
    }
    const phase = manualPhase(generation);
    if (phase !== "waiting") return phase;
    if (revision !== admissionRevision) return "unavailable";
    manualRestartId = undefined;
    cancelledRestartId = generation;
    restarting = false;
    idleWatch.want(false);
    channel?.resumeQueueAdmission?.();
    return "cancelled";
  };
  const handleManualRestart = ({ type, generation, requestId }: ManualRestartRequest) => {
    const reply = (phase: ManualRestartReceipt["phase"]) => {
      const blockers = phase === "waiting" || phase === "required" || phase === "draining" ? restartBlockers?.() : undefined;
      sendReceipt({ type: "restart.manual.result", generation, requestId, pid: process.pid, phase, ...(blockers ? { blockers } : {}) },
        type === "restart.manual.start");
    };
    const phase = manualPhase(generation);
    if (type === "restart.manual.start" && phase === "absent") {
      manualRestartId = generation;
      restarting = true;
      pauseAdmission();
      idleWatch.want(true);
      reply("waiting");
    } else if (type === "restart.manual.cancel" && phase === "waiting") {
      manualCancellation ??= cancelManualRestart(generation).finally(() => { manualCancellation = undefined; });
      void manualCancellation.then(reply);
    } else {
      reply(phase);
    }
  };
  const stop = () => {
    // A dead parent must not leave its retiring worker reconnecting to a new
    // Hub and accepting input while cron/Bus cleanup is still in progress.
    stopRequested = true;
    retiring = true;
    pauseAdmission();
    idleWatch.stop();
    if (channel && !channelStop) { channelStop = channel.disconnect(); void channelStop.catch(() => undefined); }
    resolveStop();
  };
  const message = (value: unknown) => {
    if (shutdownRequestSchema.safeParse(value).success) { stop(); return; }
    const manual = manualRestartRequestSchema.safeParse(value);
    if (manual.success) { handleManualRestart(manual.data); return; }
    const cancel = cancelDrainRequestSchema.safeParse(value);
    if (cancel.success) {
      draining = false; drainId = undefined; drainCommitted = false; restarting = retiring || hasRestart();
      idleWatch.want(hasRestart());
      restartReceipts++;
      const resume = retiring || hasRestart() ? Promise.resolve(true) : Promise.resolve(scheduler?.resumeAdmission()).then(() => {
        if (!admissionPaused()) channel?.resumeQueueAdmission?.();
        return true;
      }, error => { console.error(error instanceof Error ? error.message : "cron_resume_failed"); return false; });
      void resume.then(ok => {
        if (cancel.data.requestId) sendReceipt({ type: "drain.cancelled", requestId: cancel.data.requestId, pid: process.pid, ok }, true);
        restartReceipts--;
      });
      return;
    }
    const status = drainStatusRequestSchema.safeParse(value);
    if (status.success) { sendReceipt({ type: "drain.status.result", requestId: status.data.requestId, drainId: status.data.drainId, pid: process.pid, idle: draining && status.data.drainId === drainId && isIdle(), blockers: drainBlockers().slice(0, 128) }); return; }
    const commit = drainCommitSchema.safeParse(value);
    if (commit.success) { if (draining && commit.data.drainId === drainId) drainCommitted = true; return; }
    const request = restartRequestSchema.safeParse(value); if (!request.success) return;
    restarting = true;
    if (request.data.type === "drain.whenIdle") { draining = true; drainId = request.data.requestId; drainCommitted = false; }
    else restartRequested = true;
    pauseAdmission();
    idleWatch.want(true);
    if (request.data.requestId) sendReceipt({ type: "restart.queued", requestId: request.data.requestId, pid: process.pid }, true);
  };
  process.once("SIGINT", stop); process.once("SIGTERM", stop); process.once("disconnect", stop); process.on("message", message);
  sendReceipt({ type: "restart.manual.capable", pid: process.pid });
  let channel: Awaited<ReturnType<typeof attachGateway>> | undefined; let scheduler: CronScheduler | undefined; let alive: ReturnType<typeof setInterval> | undefined;
  let bus: Awaited<ReturnType<typeof startGatewayBus>>; let workerBridge: CoreBridgeLike | undefined;
  try {
    lock = await acquireInstanceLock(stateDir);
    // Use the same persisted window as the Feishu service. A stale lock counts
    // hard kills; handled fatal exits below count even though they release it.
    const loop = lock.recoveredStale ? await recordUncleanBootAndCheck(stateDir) : await isRestartLoopTripped(stateDir);
    if (loop.tripped) {
      const detail = "连续异常退出，已暂缓本次启动恢复；仍可接收新消息。";
      const event = { type: "service.startup_maintenance" as const, instanceName: botId, outcome: "success" as const, detail, metadata: { channel: "gateway", recoverySkipped: true, uncleanBoots: loop.recentBoots.length } };
      appendServiceLifecycleEventSync(stateDir, event);
      await appendAuditEventBestEffort(stateDir, event);
      console.warn(detail);
    }
    try {
      startup: {
        // Engines and the shared ASR pipeline read process.env when launched/called.
        // This is a dedicated worker, so instance credentials never enter the Hub.
        const workerEnv = await loadGatewayEnvironment(stateDir, botId, process.env);
        for (const key of GATEWAY_LEGACY_IDENTITY_KEYS) delete process.env[key];
        Object.assign(process.env, workerEnv);
        const startupConfig = await loadInstanceConfig(stateDir);
        const cliLaunchEnv = pickEngineLaunchEnv(process.env);
        const startupSnapshot = inspectEngineCli(startupConfig.engine, cliLaunchEnv);
        if (requireCliReady && !startupSnapshot.fingerprint) {
          restarting = true;
          startupComplete = true;
          await notifyWorkerCliNotReady(startupConfig.engine);
          break startup;
        }
        if (!loop.tripped) {
          await new FileWorkflowStore(stateDir).failInterruptedProcessing();
          await recoverInterruptedCoreTurns(stateDir, botId);
          if (stopRequested) break startup;
          await migrateManagedLegacyAntigravityRuntime(stateDir, buildEngineEnvironment(workerEnv, "gateway")).catch(() => {
            console.warn("antigravity_runtime_migration_deferred");
          });
        }
        if (stopRequested) break startup;
        // Re-check right before adapter creation and report the worker's
        // authoritative CLI snapshot + launch env ONCE to the parent watcher.
        const postMigrationConfig = await loadInstanceConfig(stateDir);
        const cliSnapshot = inspectEngineCli(postMigrationConfig.engine, cliLaunchEnv);
        if (
          requireCliReady
          && (
            !cliSnapshot.fingerprint
            || (startupSnapshot.engine === cliSnapshot.engine && startupSnapshot.fingerprint && cliSnapshot.fingerprint !== startupSnapshot.fingerprint)
          )
        ) {
          restarting = true;
          startupComplete = true;
          await notifyWorkerCliNotReady(postMigrationConfig.engine);
          break startup;
        }
        sendWorkerCliSnapshot(cliSnapshot, cliLaunchEnv);
        const { bridge } = await createGatewayBridge(process.env);
        workerBridge = bridge;
        const config = await loadInstanceConfig(stateDir), runtime = createCoreServiceRuntime({ transcribeMedia: createDefaultTranscribeVoice({ stateDir, ...(process.env.ASR_MAX_AUDIO_SECONDS ? { maxAudioSeconds: Number(process.env.ASR_MAX_AUDIO_SECONDS) } : {}) }) });
        // Re-verify CLI readiness immediately before opening the Hub WebSocket
        // so a CLI disappearing or changing during startup never connects with a mismatched baseline.
        const preAttachSnapshot = inspectEngineCli(config.engine, cliLaunchEnv);
        if (
          requireCliReady
          && (
            !preAttachSnapshot.fingerprint
            || (config.engine === cliSnapshot.engine && cliSnapshot.fingerprint && preAttachSnapshot.fingerprint !== cliSnapshot.fingerprint)
          )
        ) {
          restarting = true;
          startupComplete = true;
          await notifyWorkerCliNotReady(config.engine);
          break startup;
        }
        let cliAdmissionReadyConfirmed = !requireCliReady;
        const checkCliReadyLive = (): boolean => {
          const latest = inspectEngineCli(config.engine, cliLaunchEnv);
          // Never overwrite the worker's loaded CLI baseline with a newer on-disk
          // generation: an already-spawned engine child still runs `cliSnapshot`,
          // so any missing or changed on-disk fingerprint before commit must defer
          // input and hand off to BotManager's settle-and-respawn flow.
          if (
            !latest.fingerprint
            || (config.engine === cliSnapshot.engine && cliSnapshot.fingerprint && latest.fingerprint !== cliSnapshot.fingerprint)
          ) {
            if (!restartRequested) {
              restartRequested = true;
              restarting = true;
              startupComplete = true;
              void notifyWorkerCliNotReady(config.engine);
              scheduler?.pauseAdmission();
              channel?.pauseQueueAdmission?.();
              idleWatch.want(true);
            }
            return false;
          }
          return true;
        };
        const ensureCliReadyAtAdmission = (): boolean => {
          if (cliAdmissionReadyConfirmed) return true;
          return checkCliReadyLive();
        };
        const assertCliReadyForChildSpawn = (): boolean => {
          if (admissionPaused()) return false;
          return requireCliReady ? checkCliReadyLive() : true;
        };
        checkCliBeforeResume = () => !requireCliReady || checkCliReadyLive();
        // Gateway warnings are static codes, never transport payloads or secrets.
        channel = await attachGateway({ stateDir, botId, recoverDeliveries: !loop.tripped, url: values["hub-url"], secret: await readGatewaySecret(path.join(stateDir, "gateway.key")), bridge, runtime, engine: config.engine, model: config.model, effort: config.effort, requireMentionInGroup: true, isQueueAdmissionPaused: () => admissionPaused() || !ensureCliReadyAtAdmission(), assertCliReadyForChildSpawn, confirmEngineInputCommitted: () => { cliAdmissionReadyConfirmed = true; }, getActiveWorkCount: () => gatewayActiveWorkCount(runtime, bus?.activeCount() ?? 0), onWarning: code => console.warn(`[${new Date().toISOString()}] ${code}`) });
        if (stopRequested || cliNotReadyNotice) break startup;
        const store = new CronStore(stateDir, { defaultTimezone: config.timezone });
        scheduler = new CronScheduler({ store, stateDir, instanceName: botId, executorManagesAdmission: true, executor: (job, signal, lifecycle) => channel!.runCron!(job, signal, lifecycle), onJobFailure: async (job, detail) => { await channel!.inConversation(job.larkChatId ?? "", () => sendCoreCronFailureNotification(channel!, job, detail)); } });
        if (admissionPaused()) pauseAdmission();
        await scheduler.start(); runtime.cronRuntime = { store, scheduler };
        if (stopRequested) break startup;
        bus = await startGatewayBus(stateDir, botId, bridge);
        if (stopRequested) break startup;
        startupComplete = true;
        drainBlockers = () => {
          const reasons = gatewayDrainBlockers(runtime, botId);
          const add = (type: DrainBlocker["type"], count: number) => { if (count) reasons.push({ botId, type, count }); };
          add("transport", restartReceipts + Number(!!channel?.isBusy()));
          add("cron", scheduler?.activeCount() ?? 0);
          add("bus", bus?.activeCount() ?? 0);
          // A native background task or its result review can outlive the Core
          // foreground run. Never commit drain while the engine still owns it.
          add("worker", Number(bridge.hasPendingNativeWork?.() ?? false));
          return reasons;
        };
        isIdle = () => drainBlockers().length === 0;
        restartBlockers = () => {
          const counts = new Map<RestartBlocker["type"], number>();
          for (const blocker of drainBlockers()) {
            const type = blocker.type === "worker" ? "native_work" : blocker.type;
            counts.set(type, (counts.get(type) ?? 0) + blocker.count);
          }
          return [...counts].map(([type, count]) => ({ type, count }));
        };
        idleWatch.arm();
        // The poll this replaced also kept the process alive while every other handle was unreferenced
        // (a reconnect wait, for instance). One timer that practically never fires does that without waking it.
        alive = setInterval(() => {}, 0x7fffffff);
        await stopped;
      }
    } finally {
      retiring = true;
      idleWatch.stop(); if (alive) clearInterval(alive);
      try { await scheduler?.stop(); } finally {
        try { await bus?.stop(); } finally {
          try { await (channelStop ?? channel?.disconnect()); } finally {
            // Adapters start process-tree kills without awaiting them. Their
            // SIGTERM/SIGKILL escalation must finish before exit, while this
            // worker still holds the instance lock.
            try { await workerBridge?.destroy?.(); } finally { await settleProcessTreeKills(); }
          }
        }
      }
    }
    // Only a fully clean shutdown forgives the history. Cleanup failures must
    // retain it, otherwise a fatal startup/teardown loop never trips the guard.
    if (startupComplete) await clearRestartLoopState(stateDir);
  } catch (error) {
    if (lock) await recordUncleanBootAndCheck(stateDir);
    appendServiceLifecycleEventSync(stateDir, { type: "service.fatal", instanceName: botId, outcome: "error", detail: error instanceof Error ? error.message : String(error), metadata: { channel: "gateway" } });
    throw error;
  } finally {
    try { await lock?.release(); } finally {
      stopCrashMonitor();
      process.off("SIGINT", stop); process.off("SIGTERM", stop); process.off("disconnect", stop); process.off("message", message);
    }
  }
  if (cliNotReadyNotice) await cliNotReadyNotice;
  // Engine transports can retain background handles. All durable work has
  // stopped above; the owning Hub supervises this dedicated process.
  process.exit(restarting ? 75 : 0);
}
