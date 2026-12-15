import { useLayoutEffect, useMemo, useState, useSyncExternalStore, type ComponentProps } from "react";
import { electronBridge, isElectron } from "./desktop-bridge.js";
import { PluginSandboxFrame } from "./PluginSandboxFrame.js";
import { PANEL_LIMIT, PanelSlot, PluginPanelPool } from "./plugin-panel-pool.js";
import { t } from "./i18n.js";

const pool = new PluginPanelPool(isElectron() ? async () => await electronBridge().isMemoryPressure?.() ?? false : undefined);

type Props = ComponentProps<typeof PluginSandboxFrame> & { label: string; closePanel: () => void; hidePanel: () => void };

export function DesktopPluginPanel({ label, closePanel, hidePanel, ...props }: Props) {
  const [slot] = useState(() => new PanelSlot());
  const [choice, choose] = useState<PanelSlot>();
  const session = useMemo(() => ({ slot, pool }), [slot]);
  const visible = !!props.pluginAgentVisible;
  useSyncExternalStore(pool.subscribe, pool.snapshot);
  useLayoutEffect(() => { slot.label = label; slot.close = closePanel; }, [slot, label, closePanel]);
  useLayoutEffect(() => () => pool.remove(slot), [slot]);
  useLayoutEffect(() => {
    pool.show(slot, visible);
    if (!visible) choose(undefined);
  }, [slot, visible]);

  if (slot.live) return <PluginSandboxFrame {...props} panel={session}/>;
  if (!visible) return null;
  const candidates = pool.background();
  return <div className="plugin-panel-limit">
    <strong>{t("已打开 {0} 个插件面板", PANEL_LIMIT)}</strong>
    <p>{t("这些面板可能有未保存的内容。可以切回原对话保存，或选择一个面板关闭。")}</p>
    {choice && candidates.includes(choice) ? <>
      <p><bdi>{choice.label}</bdi></p>
      <p>{t("关闭后，未保存的进度将丢失。")}</p>
      <button type="button" onClick={() => choose(undefined)}>{t("取消")}</button>
      <button type="button" onClick={() => { pool.closeHidden(choice); choose(undefined); }}>{t("关闭并继续")}</button>
    </> : <>
      {candidates.map((item, index) => <button type="button" key={index} onClick={() => choose(item)}><bdi>{item.label}</bdi></button>)}
      <button type="button" onClick={slot.restore === undefined ? closePanel : hidePanel}>{t("取消")}</button>
    </>}
  </div>;
}
