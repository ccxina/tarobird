import { useLayoutEffect, useRef, useSyncExternalStore, type KeyboardEvent, type ReactNode } from "react";
import { Columns2, FileText, Files, Globe, LayoutGrid, Plus, Presentation, Puzzle, SquarePen, X } from "lucide-react";
import type { WorkbenchController } from "./workbench-controller.js";
import type { WorkbenchTab } from "./workbench-model.js";
import { t } from "./i18n.js";
import "./workbench.css";

/** A tab that is not a Workbench page: the side conversation or a plugin's side panel. */
export type SidePanelExtraTab = { key: string; icon: ReactNode; title: string; closeLabel: string; selected: boolean; select(): void; close(): void };

/** What the side panel's tab row shows besides the Workbench's own pages (desktop only). */
export type SidePanelChrome = {
  /** The Files tab, pinned first. Absent when this conversation has no readable workspace. */
  files?: { selected: boolean; select(): void };
  extraTabs: SidePanelExtraTab[];
  /** Close the whole side panel; open tabs stay as they are. */
  close(): void;
};

/** An installed plugin's side panel, listed on the start page next to the Workbench plugins. */
export type SidePanelPluginItem = { key: string; icon?: string; fallbackIcon?: string; label: string; open(): void };

/** What the start page needs from outside the Workbench. */
export type SidePanelStart = {
  openSide?: { open(): void; disabled: boolean };
  sidePlugins: SidePanelPluginItem[];
  /** Open the Files tab and focus its search field. */
  searchFiles?(): void;
};

/** The chrome is shared across several panels. Move focus without swapping out the tab row
 * under the keyboard user. Enter or Space activates the focused button. */
export function navigatePanelTabs(event: KeyboardEvent<HTMLDivElement>) {
  if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
  const keys = ["ArrowLeft", "ArrowRight", "Home", "End"];
  if (!keys.includes(event.key)) return;
  const tabs = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
  const at = tabs.findIndex(tab => tab === event.target);
  if (at < 0) return;
  event.preventDefault();
  const next = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1
    : (at + (event.key === "ArrowLeft" ? -1 : 1) + tabs.length) % tabs.length;
  tabs[next]?.focus();
}

/** The Files tab is pinned and shows only its icon until it is selected. */
export function SidePanelFilesTab({ selected, select, controls }: { selected: boolean; select(): void; controls?: string }) {
  return <>
    <button type="button" role="tab" className="side-panel-files-tab" aria-selected={selected} aria-controls={controls} tabIndex={selected ? 0 : -1}
      aria-label={t("文件")} title={t("文件")} onClick={select}><Files size={15} aria-hidden="true"/>{selected && <span>{t("文件")}</span>}</button>
    <span className="side-panel-tab-separator" aria-hidden="true"/>
  </>;
}

/** The × sits beside its tab rather than inside it, so it stays a real button for pointers and screen readers;
 * keyboard users close the focused tab with Delete. */
function TabClose({ label, close }: { label: string; close(): void }) {
  return <button type="button" className="side-panel-tab-close" tabIndex={-1} aria-label={label} title={label} onClick={close}><X size={12} aria-hidden="true"/></button>;
}

const closeOnDelete = (close: () => void) => (event: KeyboardEvent<HTMLButtonElement>) => {
  if (event.key !== "Delete" && event.key !== "Backspace") return;
  event.preventDefault(); close();
};

export function SidePanelExtraTabButton({ tab }: { tab: SidePanelExtraTab }) {
  return <>
    <button type="button" role="tab" className="side-panel-extra-tab" aria-selected={tab.selected} tabIndex={tab.selected ? 0 : -1} title={tab.title}
      onClick={tab.select} onKeyDown={closeOnDelete(tab.close)}>{tab.icon}<span>{tab.title}</span></button>
    <TabClose label={tab.closeLabel} close={tab.close}/>
  </>;
}

/** The «新标签页» tab in front of the open pages. */
export function SidePanelStartTab({ close }: { close(): void }) {
  return <>
    <button type="button" role="tab" className="side-panel-start-tab" aria-selected tabIndex={0} title={t("新标签页")} onKeyDown={closeOnDelete(close)}>
      <LayoutGrid size={14} aria-hidden="true"/><span>{t("新标签页")}</span></button>
    <TabClose label={t("关闭新标签页")} close={close}/>
  </>;
}

const noSubscription = () => () => undefined;
const noTabs = () => undefined;

function tabKind(tab: WorkbenchTab) {
  return tab.kind === "design" ? (tab.designFormat === "slides" ? "slides" : "design") : tab.kind === "whiteboard" ? "board" : tab.kind === "markdown" ? "note" : tab.kind === "browser" ? "web" : tab.kind;
}

function tabIcon(tab: WorkbenchTab) {
  return tab.kind === "design" ? tab.designFormat === "slides" ? <Presentation size={14}/> : <LayoutGrid size={14}/>
    : tab.kind === "browser" ? <Globe size={14}/> : tab.kind === "whiteboard" ? <SquarePen size={14}/> : tab.kind === "markdown" ? <FileText size={14}/>
    : tab.kind === "plugin" ? <Puzzle size={14}/> : <Columns2 size={14}/>;
}

/** Keep a docked side panel's tab row level with the chat header beside it. */
export function useAdjacentHeaderHeight(row: { current: HTMLElement | null }, visible: boolean) {
  useLayoutEffect(() => {
    const element = row.current, aside = element?.closest("aside");
    const header = aside?.parentElement?.querySelector<HTMLElement>(":scope > .conversation-main > .conversation-header");
    if (!element || !header || !visible) return;
    const measure = () => {
      const measured = header.getBoundingClientRect().height;
      element.style.setProperty("--workbench-header-height", `${measured}px`);
      element.dataset.headerRoomy = String(measured >= 48);
    };
    const observer = new ResizeObserver(measure); observer.observe(header); measure();
    return () => { observer.disconnect(); element.style.removeProperty("--workbench-header-height"); delete element.dataset.headerRoomy; };
  }, [visible]);
}

/**
 * The side panel's tab row above the Files panel, the side conversation and a plugin's panel.
 * The Workbench draws the same row itself, with its own page menus.
 */
export function SidePanelTabRow({ chrome, controller, visible, openWorkbenchTab, newTab }: {
  chrome: SidePanelChrome; controller?: WorkbenchController; visible: boolean;
  openWorkbenchTab(id: string): void; newTab?(): void;
}) {
  const row = useRef<HTMLDivElement>(null);
  useAdjacentHeaderHeight(row, visible);
  const snapshot = useSyncExternalStore(controller?.subscribe ?? noSubscription, controller ? controller.getSnapshot : noTabs);
  const pages = snapshot?.ready ? snapshot.layout.tabs : [];
  const selected = chrome.files?.selected ? "files" : chrome.extraTabs.find(tab => tab.selected)?.key;
  useLayoutEffect(() => {
    if (!visible || document.documentElement.dataset.windowChrome !== "windows-overlay") return;
    const strip = row.current?.querySelector<HTMLElement>(".workbench-tabs");
    const tab = strip?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (!strip || !tab) return;
    // The selected side chat's X is a sibling. Reveal both without scrolling
    // the surrounding conversation or changing the user's window size.
    const reveal = () => {
      if (!strip.clientWidth) return;
      const bounds = strip.getBoundingClientRect();
      const left = tab.getBoundingClientRect().left;
      const close = tab.nextElementSibling;
      const right = (close?.matches(".side-panel-tab-close") ? close : tab).getBoundingClientRect().right;
      if (left < bounds.left) strip.scrollLeft += Math.floor(left - bounds.left);
      else if (right > bounds.right) strip.scrollLeft += Math.ceil(right - bounds.right) + 2;
    };
    const observer = new ResizeObserver(reveal);
    observer.observe(strip);
    observer.observe(tab);
    reveal();
    return () => observer.disconnect();
  }, [visible, selected, pages.length, chrome.extraTabs.length]);
  return <div ref={row} className="workbench-tabrow side-panel-tabrow">
    <div className="workbench-tab-strip">
      <div className="workbench-tabs" role="tablist" onKeyDown={navigatePanelTabs} aria-label={t("侧边栏标签")}>
        {chrome.files && <SidePanelFilesTab {...chrome.files}/>}
        {pages.map(tab => <button key={tab.id} type="button" role="tab" data-kind={tabKind(tab)} aria-selected={false} tabIndex={-1} title={tab.title}
          onClick={() => openWorkbenchTab(tab.id)}>{tabIcon(tab)}<span>{tab.title}</span></button>)}
        {chrome.extraTabs.map(tab => <SidePanelExtraTabButton key={tab.key} tab={tab}/>)}
      </div>
      {newTab && <button type="button" className="workbench-new-tab" aria-label={t("新标签页")} title={t("新标签页")} onClick={newTab}><Plus size={18}/></button>}
    </div>
    <div className="workbench-tab-actions">
      <button type="button" aria-label={t("返回聊天")} title={t("返回聊天")} onClick={chrome.close}><X size={18}/></button>
    </div>
  </div>;
}
