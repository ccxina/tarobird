import { useEffect, useState } from "react";
import { ChevronDown, ChevronRight, FileText, Presentation, SquarePen } from "lucide-react";
import { localeIntlTag, t, useLocale } from "./i18n.js";
import { SidePanelFilePreview, type SidePanelFilePreviewProps } from "./SidePanelFilePreview.js";
import type { WorkbenchController } from "./workbench-controller.js";
import type { WorkbenchItemKind } from "./workbench-library.js";
import type { WorkbenchLayout, WorkbenchTab } from "./workbench-model.js";

type RecentFile = WorkbenchTab & { kind: WorkbenchItemKind };
export function isRecentFile(tab: WorkbenchTab): tab is RecentFile {
  return tab.kind === "markdown" || tab.kind === "whiteboard" || tab.kind === "design" && tab.designFormat === "slides";
}

function lastViewed(at: number, locale: string) {
  const minutes = Math.floor((Date.now() - at) / 60_000);
  if (minutes < 1) return t("刚刚");
  if (minutes < 60) return t("{0} 分钟前", minutes);
  if (minutes < 1440) return t("{0} 小时前", Math.floor(minutes / 60));
  return new Date(at).toLocaleDateString(localeIntlTag(locale), { month: "short", day: "numeric" });
}

function Cover({ controller, tab }: { controller: WorkbenchController; tab: RecentFile }) {
  const { id, kind } = tab;
  const { boards, notes } = controller.getSnapshot();
  const board = boards.get(id);
  const markdown = controller.markdownSession(id)?.text() ?? notes.get(id)?.content;
  const design = controller.designSession(id)?.document;
  const [saved, setSaved] = useState<Omit<SidePanelFilePreviewProps, "tab">>();
  const loaded = !!board || markdown !== undefined || !!design;
  useEffect(() => {
    if (loaded) return;
    let cancelled = false;
    const { scope, connection: { cache } } = controller;
    async function load() {
      if (kind === "markdown") return { markdown: (await cache.readWorkbenchMarkdown(scope, id))?.content };
      if (kind === "whiteboard") return { board: await cache.readWorkbenchBoard(scope, id) };
      return { design: await cache.readWorkbenchDesign(scope, id) };
    }
    // Preview failure does not prevent the normal full editor from opening.
    void load().then(value => { if (!cancelled) setSaved(value); }).catch(() => {});
    return () => { cancelled = true; };
  }, [controller, id, kind, loaded]);
  return <span className="side-recent-cover">
    <SidePanelFilePreview tab={tab} {...(loaded ? { board, markdown, design } : saved)}/>
  </span>;
}

export function SidePanelRecents({ controller, layout, open }: {
  controller: WorkbenchController; layout: WorkbenchLayout; open(tab: RecentFile): void;
}) {
  const locale = useLocale();
  const [times, setTimes] = useState<Map<string, number>>();
  const [all, setAll] = useState(false);
  useEffect(() => {
    let cancelled = false;
    void controller.connection.cache.readRecentWorkbenchTabs(controller.scope).catch(() => []).then(entries => {
      if (!cancelled) setTimes(new Map(entries.map(({ id, at }) => [id, at])));
    });
    return () => { cancelled = true; };
  }, [controller]);
  if (!times) return null;
  // Older layouts have no visit timestamps. Use their active tab first, then
  // the latest closed/created tabs without inventing dates.
  const files = [...layout.closed.slice().reverse(), ...layout.tabs.slice().reverse()].filter(isRecentFile)
    .sort((a, b) => (times.get(b.id) ?? 0) - (times.get(a.id) ?? 0) || Number(b.id === layout.active) - Number(a.id === layout.active));
  if (!files.length) return null;
  return <section className="side-recents" data-count={files.length} aria-label={t("最近文件")}>
    <h3><span>{t("最近文件")}</span>
      {files.length > 2 && <button type="button" className="side-panel-start-link" aria-expanded={all} onClick={() => setAll(!all)}>
        {all ? t("收起") : t("查看全部")}{all ? <ChevronDown size={13}/> : <ChevronRight size={13}/>}
      </button>}
    </h3>
    <div className="side-recent-files" data-expanded={all}>
      {(all ? files : files.slice(0, 3)).map((tab, index) => {
        const at = times.get(tab.id);
        const [kind, Icon, label] = tab.kind === "markdown" ? ["note", FileText, t("笔记")] as const
          : tab.kind === "whiteboard" ? ["board", SquarePen, t("白板")] as const : ["slides", Presentation, t("演示文稿")] as const;
        return <button key={tab.id} type="button" className="side-recent-file" data-kind={kind}
          title={tab.title} aria-label={tab.title} onClick={() => open(tab)}>
          {index < 3 && <Cover controller={controller} tab={tab}/>}
          <Icon size={15} aria-hidden="true"/><span className="side-recent-name">{tab.title}</span>
          <small>{at ? lastViewed(at, locale) : label}</small>
        </button>;
      })}
    </div>
  </section>;
}
