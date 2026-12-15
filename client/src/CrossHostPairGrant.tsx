import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CrossHostMessageGrantsSnapshot } from "../../src/client-protocol/bot-message-grants.js";
import { matchingPairScopes, pairDirectionFromSnapshot, readPairDirection, saveHostPair, type PairDirection, type PairReceiver } from "./cross-host-pair-grants.js";
import type { HubConnection } from "./connection.js";
import { t } from "./i18n.js";

function directionStatus(status: PairDirection["status"]) {
  switch (status) {
    case "enabled": return t("已同意");
    case "disabled": return t("未同意");
    case "unreachable": return t("主机未连接");
    case "owner-required": return t("需要主机所有者权限");
    case "unsupported": return t("请更新接收主机并核对网络");
    case "network-changed": return t("两台主机已不在同一私有网络");
    case "unconfirmed": return t("尚未确认");
  }
}

export function CrossHostPairGrant({ connection, peerConnection, peerAvailable, active, online, receiverId, receiverName, peerId, peerName,
  networkId, snapshot, blocked, draftLocked, refreshKey, onRecheck, onStart, onFinish }: {
  connection: HubConnection; peerConnection?: HubConnection; peerAvailable: boolean; active: boolean; online: boolean;
  receiverId: string; receiverName: string; peerId: string; peerName: string; networkId?: string;
  snapshot?: CrossHostMessageGrantsSnapshot; blocked: boolean; draftLocked: boolean; refreshKey: number;
  onRecheck: () => void; onStart: () => boolean; onFinish: (snapshot?: CrossHostMessageGrantsSnapshot) => void;
}) {
  const receiver: PairReceiver = { connection, receiverId, sourceId: peerId, networkId, online };
  const peerOnline = peerAvailable && peerConnection?.state.status === "online" && !peerConnection.isReadOnly;
  const peerRole = peerConnection?.state.user?.role;
  const peer = useMemo<PairReceiver>(() => ({
    connection: peerConnection, receiverId: peerId, sourceId: receiverId, networkId, online: peerOnline,
  }), [peerConnection, peerId, receiverId, networkId, peerOnline, peerRole]);
  const [localAfterWrite, setLocalAfterWrite] = useState<PairDirection>();
  const local = pairDirectionFromSnapshot(receiver, snapshot);
  const localStatus = !snapshot && local.status === "unconfirmed" ? localAfterWrite?.status ?? local.status : local.status;
  const [remote, setRemote] = useState<{ peer: PairReceiver; side: PairDirection }>();
  const [checking, setChecking] = useState(false);
  const [pendingResult, setPendingResult] = useState<boolean>();
  const read = useRef<AbortController | undefined>(undefined), write = useRef<AbortController | undefined>(undefined);
  const checkbox = useRef<HTMLInputElement>(null), details = useRef<HTMLUListElement>(null), id = useId();
  const restoreFocus = useRef(false);
  const inspectPeer = useCallback(() => {
    if (!active || !peer.online || peer.connection?.state.user?.role !== "owner" || write.current || read.current) return;
    const controller = new AbortController();
    read.current = controller; setChecking(true);
    void readPairDirection(peer, controller.signal).then(side => {
      if (!controller.signal.aborted) setRemote({ peer, side });
    }).finally(() => {
      if (read.current === controller) { read.current = undefined; setChecking(false); }
    });
  }, [active, peer]);
  useEffect(() => {
    setChecking(false);
    inspectPeer();
    const visible = () => { if (document.visibilityState === "visible") inspectPeer(); };
    const timer = setInterval(visible, 30_000);
    window.addEventListener("focus", visible); document.addEventListener("visibilitychange", visible);
    return () => {
      read.current?.abort(); read.current = undefined;
      clearInterval(timer);
      window.removeEventListener("focus", visible); document.removeEventListener("visibilitychange", visible);
    };
  }, [inspectPeer, refreshKey]);
  useEffect(() => () => write.current?.abort(), []);

  const remoteSide = remote?.peer === peer ? remote.side : undefined;
  const remoteStatus = !peerAvailable ? "network-changed" : !peerOnline ? "unreachable" : peerRole !== "owner" ? "owner-required" : remoteSide?.status ?? "unconfirmed";
  const sameScope = matchingPairScopes(local, remoteSide);
  const checked = sameScope && localStatus === "enabled" && remoteStatus === "enabled";
  const off = localStatus === "disabled" && remoteStatus === "disabled";
  const anyEnabled = localStatus === "enabled" || remoteStatus === "enabled";
  const partial = anyEnabled && !checked;
  const verified = sameScope && [localStatus, remoteStatus].every(status => status === "enabled" || status === "disabled");
  const unavailable = !verified && !checking;
  const incomplete = pendingResult !== undefined && !(pendingResult ? checked : off);
  useLayoutEffect(() => {
    if (checkbox.current) checkbox.current.indeterminate = partial;
    if (blocked || !restoreFocus.current) return;
    restoreFocus.current = false;
    if (document.activeElement === document.body) {
      const target = checkbox.current?.disabled ? details.current : checkbox.current;
      target?.focus({ preventScroll: true });
    }
  }, [partial, blocked]);

  const change = async (enable: boolean) => {
    if (blocked || write.current || enable && !verified || !enable && !anyEnabled || !onStart()) return;
    const controller = new AbortController();
    write.current = controller;
    restoreFocus.current = true;
    read.current?.abort(); read.current = undefined; setChecking(false);
    setPendingResult(undefined);
    let latest: CrossHostMessageGrantsSnapshot | undefined;
    try {
      const [localResult, remoteResult] = await saveHostPair([receiver, peer], enable, controller.signal);
      if (controller.signal.aborted) return;
      latest = localResult.snapshot;
      setLocalAfterWrite(localResult.snapshot ? undefined : localResult);
      setRemote({ peer, side: remoteResult });
      const expected = enable ? "enabled" : "disabled";
      if (localResult.status !== expected || remoteResult.status !== expected || enable && !matchingPairScopes(localResult, remoteResult)) setPendingResult(enable);
    } finally {
      write.current = undefined;
      onFinish(latest);
    }
  };

  return <section className="cross-grants-pair" aria-labelledby={id} aria-busy={checking || !!write.current}>
    <label className="cross-grants-select-page cross-grants-pair-toggle">
      <input ref={checkbox} type="checkbox" checked={checked} disabled={blocked || checking || !verified} aria-describedby={`${id}-scope ${id}-directions`} onChange={() => { void change(!checked); }}/>
      <span id={id}>{t("双方主机 Bot 双向互通")}</span>
    </label>
    <p className="cross-grants-pair-names">{t("{0} ↔ {1}", receiverName, peerName)}</p>
    <p id={`${id}-scope`} className="message-grants-hint">{t("开启后，这两台主机现有和新建的普通 Bot 都可双向发送协作消息和文件。双方同意后生效。下方单独设置的 Bot 授权在关闭互通后仍然有效。")}</p>
    <ul id={`${id}-directions`} ref={details} tabIndex={-1} className="cross-grants-pair-directions" aria-live="polite">
      <li>{t("{0} → {1} · {2}", peerName, receiverName, directionStatus(localStatus))}</li>
      <li>{t("{0} → {1} · {2}", receiverName, peerName, directionStatus(remoteStatus))}</li>
    </ul>
    {!!write.current && <p className="message-grants-hint" role="status">{t("正在保存并核对…")}</p>}
    {!sameScope && <p className="message-grants-hint">{t("两端的网络成员状态尚未同步，请核对后重试。")}</p>}
    {draftLocked && <p className="message-grants-hint">{t("请先保存或放弃下方的单独授权修改。")}</p>}
    {incomplete && <p className="message-grants-hint" role="status">{t("双向设置尚未核对完成，可以按当前状态重试。")}</p>}
    {(partial || unavailable) && <div className="message-grants-actions cross-grants-pair-actions">
      {unavailable && <button type="button" disabled={blocked && !draftLocked} className="secondary" onClick={onRecheck}>{t("核对双向状态")}</button>}
      {partial && verified && <button type="button" disabled={blocked || checking} className="secondary" onClick={() => { void change(true); }}>{t("重试开启双向互通")}</button>}
      {partial && <button type="button" disabled={blocked} className="secondary" onClick={() => { void change(false); }}>{t("关闭双向互通")}</button>}
    </div>}
  </section>;
}
