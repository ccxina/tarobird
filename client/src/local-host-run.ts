import { invoke, isElectron } from "./desktop-bridge.js";
import { t } from "./i18n.js";
import type { HubConnection } from "./connection.js";

/** Desktop App only (#814): what Quit does with this computer's local Host. */
export type QuitHostChoice = "ask" | "app" | "stop";
/** Same event name as `QUIT_HOST_STATUS_EVENT` in electron/quit-host.mjs. */
export const QUIT_HOST_STATUS_EVENT = "tarobot:quit-host-status";

type NativeHostStatus = { available?: boolean; running?: boolean; publicKey?: string; supervisor?: string; hostEnabled?: boolean };
type NativeRunRequest = (args: { action: "status" | "stop" }) => Promise<NativeHostStatus>;
type OpsStatus = { instances?: { status?: { activeTurns?: unknown } | null }[] };

/** Bots on this Host with a turn running now: the Hub's own per-Bot active
 * turn count (`/api/ops`, the same source as Operations). Bounded, and
 * `undefined` when it cannot be read: callers then make no count claim. */
export async function workingBotCount(connection: Pick<HubConnection, "http"> | undefined, timeoutMs = 1200): Promise<number | undefined> {
  if (!connection) return undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const status = await Promise.race([
      connection.http<OpsStatus>("/api/ops"),
      new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), timeoutMs); }),
    ]);
    if (!status || !Array.isArray(status.instances)) return undefined;
    return status.instances.filter(bot => { const turns = bot?.status?.activeTurns; return typeof turns === "number" && turns > 0; }).length;
  } catch { return undefined; }
  finally { clearTimeout(timer); }
}

export type LocalHostRunState = { stoppable: boolean; workingBots?: number };
/** Offered only while this desktop's own Host runs as an App-managed Host:
 * a Host launched by an OS service (`supervisor`) belongs to the CLI. */
export async function inspectLocalHost(expectedKey: string, connection: Pick<HubConnection, "http"> | undefined, request: NativeRunRequest = args => invoke("desktop_host", args)): Promise<LocalHostRunState> {
  const [status, workingBots] = await Promise.all([
    Promise.resolve().then(() => request({ action: "status" })).catch(() => undefined),
    workingBotCount(connection),
  ]);
  const stoppable = !!status && status.available !== false && status.running === true && !status.supervisor && (!status.publicKey || status.publicKey === expectedKey);
  return { stoppable, ...(workingBots === undefined ? {} : { workingBots }) };
}

export function localHostStopFailureMessage(): string {
  return t("未能停止本机主机，它可能仍在运行。请稍后再试；仍失败时在终端运行 tarobot stop 查看原因。");
}
/** The explicit "Stop local host": the same native `desktop_host` stop as
 * `tarobot stop`, which keeps the Host stopped until an explicit start. It
 * never asks for a start on the next launch (only "Quit and stop Host" does). */
export async function stopLocalHost(request: NativeRunRequest = args => invoke("desktop_host", args)): Promise<{ ok: true } | { ok: false; message: string }> {
  try {
    const result = await request({ action: "stop" });
    return result && result.running === false ? { ok: true } : { ok: false, message: localHostStopFailureMessage() };
  } catch { return { ok: false, message: localHostStopFailureMessage() }; }
}

export type LocalHostStopControl = { busy: boolean; error: string; inspect: () => Promise<LocalHostRunState>; stop: () => Promise<boolean> };

export async function quitHostChoice(): Promise<QuitHostChoice> {
  const value = await invoke<{ choice?: unknown }>("desktop_quit_host_get");
  return value?.choice === "app" || value?.choice === "stop" ? value.choice : "ask";
}
export async function setQuitHostChoice(choice: QuitHostChoice): Promise<void> { await invoke("desktop_quit_host_set", { choice }); }
/** True once after "Quit and stop Host": the next launch starts the Host. */
export async function takeLaunchHostStart(): Promise<boolean> {
  if (!isElectron()) return false;
  try { return (await invoke<{ startHost?: unknown }>("desktop_quit_host_launch"))?.startHost === true; }
  catch { return false; }
}
