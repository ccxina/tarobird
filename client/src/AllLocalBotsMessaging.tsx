import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Check, Network } from "lucide-react";
import { botMessageGrantsSnapshotSchema, type BotMessageGrantsSnapshot } from "../../src/client-protocol/bot-message-grants.js";
import { errorText } from "./BotMessageGrants.js";
import type { HubConnection } from "./connection.js";
import { t } from "./i18n.js";
import { applyLocalMesh, canShowLocalMesh, localMeshCounts, missingLocalGrants } from "./local-bot-mesh.js";

const route = "/api/bot-messages/grants";

export function localMeshCompleteNotice(snapshot: BotMessageGrantsSnapshot): string {
  if (snapshot.selfTargetSupported && snapshot.bots.length === 1) return t("已开通：本机 1 个 Bot 可以向自身其他对话发消息。");
  if (snapshot.selfTargetSupported) return t("已开通：本机 {0} 个 Bot 可以相互发消息（含自身其他对话）。", snapshot.bots.length);
  return t("已开通：本机 {0} 个 Bot 可以相互发消息。", snapshot.bots.length);
}

/** One click in the Bot 通信 tab: every local Bot may message every other local Bot
 * (plus its own other conversations on Hosts advertising `selfTargetSupported`).
 * It uses the existing per-source `local-message-grants` command with the Host's current revision, adds only the
 * missing grants (existing grants are untouched), and confirms the result with a fresh read.
 * Revoking stays in Settings → Bot 消息授权. Owner-only; the caller decides when to show it. */
export function AllLocalBotsMessaging({ connection, active, refreshKey, onLayoutChange }: {
  connection: HubConnection;
  active: boolean;
  refreshKey: number;
  onLayoutChange?: () => void;
}) {
  const [view, setView] = useState<BotMessageGrantsSnapshot>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(""), [notice, setNotice] = useState("");
  const mounted = useRef(true);
  const running = useRef(false);
  const lastRefresh = useRef(refreshKey);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const read = useCallback(async (signal?: AbortSignal) => botMessageGrantsSnapshotSchema.parse(await connection.http(route, { signal })), [connection]);
  useEffect(() => {
    if (!active || busy) return;
    const controller = new AbortController();
    void read(controller.signal).then(fresh => {
      if (controller.signal.aborted || !mounted.current || running.current) return;
      setView(fresh);
      if (lastRefresh.current !== refreshKey) {
        lastRefresh.current = refreshKey;
        setNotice("");
        setError("");
      }
    }).catch(failure => {
      if (controller.signal.aborted || !mounted.current || running.current || lastRefresh.current === refreshKey) return;
      lastRefresh.current = refreshKey;
      setNotice("");
      setError(errorText(failure));
    });
    return () => controller.abort();
  }, [active, busy, read, refreshKey]);
  const visibleMesh = !!view && canShowLocalMesh(view);
  const meshDone = visibleMesh && localMeshCounts(view).allowed === localMeshCounts(view).total;
  useLayoutEffect(() => {
    if (!visibleMesh) return;
    onLayoutChange?.();
  }, [visibleMesh, meshDone, error, notice, onLayoutChange]);
  if (!visibleMesh) return null;
  const run = async () => {
    if (running.current) return;
    running.current = true;
    setBusy(true); setError(""); setNotice("");
    let finished = 0;
    const sources = missingLocalGrants(view).length;
    try {
      let fresh = await read();
      if (!mounted.current) return;
      setView(fresh);
      if (fresh.revision !== view.revision) throw new Error("grants_changed");
      await applyLocalMesh(fresh, command => {
        if (!mounted.current) throw new Error("grants_changed");
        return connection.saveBotMessageGrants(command);
      }, receipt => {
        finished += 1;
        if (mounted.current) setView(receipt);
      });
      // A write receipt is not the final word: confirm with a fresh read.
      fresh = await read();
      if (!mounted.current) return;
      setView(fresh);
      if (missingLocalGrants(fresh).length) throw new Error("grants_changed");
      setNotice(localMeshCompleteNotice(fresh));
    } catch (failure) {
      if (!mounted.current) return;
      const reason = failure instanceof Error && failure.message === "grants_changed" ? t("授权又发生了变化，请重新载入后核对。") : errorText(failure);
      setError(finished ? t("已开通 {0}/{1} 个 Bot，之后中断：{2}", finished, sources, reason) : reason);
    } finally {
      running.current = false;
      if (mounted.current) setBusy(false);
    }
  };

  return <LocalBotMeshRow snapshot={view} busy={busy} error={error} notice={notice} onRun={run}/>;
}

export function LocalBotMeshRow({ snapshot, busy, disabled = false, disabledHint, error, notice, onRun }: {
  snapshot?: BotMessageGrantsSnapshot; busy: boolean; disabled?: boolean; disabledHint?: string;
  error?: string; notice?: string; onRun: () => Promise<void>;
}) {
  const feedback = (error || notice) && <p className={`workspace-mesh-feedback${error ? " is-error" : ""}`} role={error ? "alert" : "status"}>{error || notice}</p>;
  if (!snapshot || !canShowLocalMesh(snapshot)) return feedback ? <div className="workspace-mesh">{feedback}</div> : null;
  const counts = localMeshCounts(snapshot), done = counts.allowed === counts.total;
  const summary = snapshot.selfTargetSupported
    ? t("本机 {0} 个 Bot · 已开通 {1}/{2} 条授权（含自身其他对话）", counts.bots, counts.allowed, counts.total)
    : t("本机 {0} 个 Bot · 已开通 {1}/{2} 条授权", counts.bots, counts.allowed, counts.total);
  return <div className="workspace-mesh">
    <div className={`workspace-mesh-row${done ? " is-done" : ""}`}>
      <span className="workspace-mesh-icon" aria-hidden="true">{done ? <Check size={14}/> : <Network size={14}/>}</span>
      <span className="workspace-mesh-text">
        <strong>{done ? t("本机所有 Bot 已相互通信") : t("本机所有 Bot 相互通信")}</strong>
        <small>{summary}</small>
      </span>
      {!done && <button type="button" className="workspace-mesh-btn" disabled={busy || disabled} title={disabledHint} onClick={() => void onRun()}>{busy ? t("正在开通…") : t("一键开通")}</button>}
    </div>
    {feedback}
  </div>;
}
