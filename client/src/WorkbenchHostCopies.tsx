import { useEffect, useState } from "react";
import type { WorkbenchHostCopyLink, WorkbenchHostCopySummary } from "../../src/client-protocol/workbench-host-copy.js";
import { CreationDialog } from "./CreationDialog.js";
import { t } from "./i18n.js";
import { workbenchErrorText } from "./workbench-error.js";
import type { WorkbenchController } from "./workbench-controller.js";
import type { WorkbenchTab } from "./workbench-model.js";

const errorCode = (error: unknown) => error instanceof Error ? error.message : "workbench_failed";

export function WorkbenchHostCopySave({ controller, tab, revision, online }: {
  controller: WorkbenchController; tab: WorkbenchTab; revision: number | undefined; online: boolean;
}) {
  const [link, setLink] = useState<WorkbenchHostCopyLink>();
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    let active = true;
    void controller.hostCopyLink(tab.id).then(value => {
      if (active) { setLink(value); setLoaded(true); }
    }).catch(error => { if (active) controller.setError(errorCode(error)); });
    return () => { active = false; };
  }, [controller, tab.id]);
  const save = async () => {
    setSaving(true);
    controller.setError();
    try { setLink(await controller.saveHostCopy(tab.id)); }
    catch (error) { controller.setError(errorCode(error)); }
    finally { setSaving(false); }
  };
  return <div className="workbench-host-copy-save">
    <small role="status">{link
      ? link.localRevision === revision && link.title === tab.title ? t("已保存到主机 · 版本 {0}", link.revision) : t("主机版本 {0} · 有本机更改", link.revision)
      : loaded ? t("仅保存在本机") : null}</small>
    <button type="button" disabled={!online || !loaded || saving || revision === undefined}
      title={t("同一账户的已配对设备可在此对话打开主机副本。")}
      onClick={() => void save()}>{saving ? t("正在保存到主机…") : t("保存到主机")}</button>
  </div>;
}

export function WorkbenchHostCopies({ controller, close, returnFocus }: {
  controller: WorkbenchController; close: () => void; returnFocus: React.RefObject<HTMLElement | null>;
}) {
  const [items, setItems] = useState<WorkbenchHostCopySummary[]>();
  const [error, setError] = useState<string>();
  const [opening, setOpening] = useState(false);
  useEffect(() => {
    let active = true;
    void controller.listHostCopies().then(value => { if (active) setItems(value); })
      .catch(failure => { if (active) setError(errorCode(failure)); });
    return () => { active = false; };
  }, [controller]);
  const open = async (id: string) => {
    setError(undefined); setOpening(true);
    try { await controller.openHostCopy(id); close(); }
    catch (failure) { setError(errorCode(failure)); }
    finally { setOpening(false); }
  };
  return <CreationDialog mobilePage title={t("从主机打开")} closeLabel={t("关闭")} close={close} returnFocus={returnFocus} busy={opening}>
    <p>{t("打开主机上的最新版本。本机已有的编辑会保留。")}</p>
    {error && <p role="alert">{workbenchErrorText(error)}</p>}
    {!items && !error && <p role="status">{t("正在读取…")}</p>}
    {items?.length === 0 && <p>{t("此对话没有已保存到主机的笔记或白板。")}</p>}
    {items?.map(item => <button type="button" className="workbench-start-row" key={item.id} disabled={opening} onClick={() => void open(item.id)}>
      <span>{item.title}</span><small>{t("主机版本 {0}", item.revision)}</small>
    </button>)}
  </CreationDialog>;
}
