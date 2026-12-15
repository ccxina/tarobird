import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { Conversation } from "../../src/client-protocol/index.js";
import type { HubConnection } from "./connection.js";
import { conversationFolderLookup } from "./conversation-folder-visibility.js";
import { dragSelectLock } from "./drag-select-lock.js";
import { addGlobalListener, subscribeMediaQuery } from "./global-event-hub.js";
import { t } from "./i18n.js";

export const FOLDER_DRAG_HOLD_MS = 280;
export const FOLDER_DRAG_MOVE_CANCEL_PX = 6;
const AUTO_SCROLL_EDGE_PX = 36;
const AUTO_SCROLL_SPEED_PX_PER_MS = 0.4;
const PREVIEW_OFFSET_X = 14;
const PREVIEW_OFFSET_Y = 14;
const DEFAULT_PREVIEW_WIDTH = 220;
const DEFAULT_PREVIEW_HEIGHT = 58;
const VIEWPORT_MARGIN = 8;

export type FolderDragHost = {
  id: string;
  name: string;
  connection: HubConnection;
  conversations: readonly Conversation[];
};

export type FolderDropStatus = "none" | "valid" | "same-folder" | "cross-host";

export type FolderDropTarget = {
  hostId: string;
  folderId: string | null;
  folderName: string;
  hostName?: string;
  status: Exclude<FolderDropStatus, "none">;
  element: HTMLElement;
};

export type ActiveFolderDrag = {
  hostId: string;
  sourceHostName: string;
  conversationId: string;
  title: string;
  currentFolderId: string | null;
  target: FolderDropTarget | undefined;
  showTempUnfiled: boolean;
  initialX: number;
  initialY: number;
};

export function isDesktopFolderDragViewport(): boolean {
  return typeof matchMedia !== "function" || !matchMedia("(max-width:760px)").matches;
}

function hasOpenModalDialog(): boolean {
  try {
    return !!document.querySelector("dialog:modal");
  } catch {
    return !!document.querySelector("dialog[open]");
  }
}

export function resolveElementHostId(element: HTMLElement, hosts: readonly Pick<FolderDragHost, "id">[]): string {
  let current: HTMLElement | null = element;
  while (current) {
    if (current.dataset.hostId) return current.dataset.hostId;
    current = current.parentElement;
  }
  return hosts.length === 1 ? hosts[0]!.id : "";
}

export function hasVisibleUnfiledSection(root: HTMLElement, hostId: string, hosts: readonly Pick<FolderDragHost, "id">[]): boolean {
  const sections = [...root.querySelectorAll<HTMLElement>('.conversation-folder[data-folder-id=""]')];
  return sections.some(section =>
    !section.closest("[hidden],[inert]") && resolveElementHostId(section, hosts) === hostId,
  );
}

export function findFolderScrollContainer(root: HTMLElement, start: HTMLElement | null): HTMLElement | null {
  if (typeof getComputedStyle !== "function") return null;
  let fallback: HTMLElement | null = null;
  let current: HTMLElement | null = start ?? root;
  while (current && current !== document.body && current !== document.documentElement) {
    const overflowY = getComputedStyle(current).overflowY;
    if (/(auto|scroll)/.test(overflowY)) {
      if (current.scrollHeight > current.clientHeight + 1) return current;
      fallback ??= current;
    }
    if (current.classList.contains("sidebar")) break;
    current = current.parentElement;
  }
  return fallback;
}

function pointInRect(x: number, y: number, rect: DOMRect, clip?: DOMRect | null): boolean {
  if (rect.width <= 0 || rect.height <= 0) return false;
  const hasClip = !!clip && clip.width > 0 && clip.height > 0;
  const left = hasClip ? Math.max(rect.left, clip.left) : rect.left;
  const right = hasClip ? Math.min(rect.right, clip.right) : rect.right;
  const top = hasClip ? Math.max(rect.top, clip.top) : rect.top;
  const bottom = hasClip ? Math.min(rect.bottom, clip.bottom) : rect.bottom;
  return right > left && bottom > top && x >= left && x <= right && y >= top && y <= bottom;
}

export function resolveFolderDropTarget(
  root: HTMLElement,
  x: number,
  y: number,
  sourceHostId: string,
  currentFolderId: string | null,
  hosts: readonly FolderDragHost[],
  clipRect?: DOMRect | null,
): FolderDropTarget | undefined {
  // Sticky temporary Unfiled drop zone visually overlays scrolled folders beneath it,
  // so check dedicated drop targets before regular folder sections.
  const tempTargets = [...root.querySelectorAll<HTMLElement>('[data-folder-drop-target="true"][data-folder-id]')];
  const folderSections = [...root.querySelectorAll<HTMLElement>(".conversation-folder[data-folder-id]")];

  const matchElement = (element: HTMLElement, applyClip: boolean): FolderDropTarget | undefined => {
    if (element.closest("[hidden],[inert]")) return undefined;
    const rect = element.getBoundingClientRect();
    if (!pointInRect(x, y, rect, applyClip ? clipRect : undefined)) return undefined;
    const rawFolderId = element.dataset.folderId ?? "";
    const folderId = rawFolderId === "" ? null : rawFolderId;
    const targetHostId = resolveElementHostId(element, hosts);
    if (!targetHostId) return undefined;
    const targetHost = hosts.find(host => host.id === targetHostId);
    const folderName = folderId === null
      ? t("未分组")
      : targetHost?.connection.state.conversationFolders?.folders.find(folder => folder.id === folderId)?.name
        ?? element.querySelector<HTMLElement>(".folder-name")?.textContent?.trim()
        ?? "";
    const status: Exclude<FolderDropStatus, "none"> = targetHostId !== sourceHostId
      ? "cross-host"
      : folderId === currentFolderId
        ? "same-folder"
        : "valid";
    return {
      hostId: targetHostId,
      folderId,
      folderName,
      hostName: targetHost?.name,
      status,
      element,
    };
  };

  for (const temp of tempTargets) {
    const matched = matchElement(temp, false);
    if (matched) return matched;
  }
  for (const section of folderSections) {
    const matched = matchElement(section, true);
    if (matched) return matched;
  }

  // In grouped multi-host sidebars, a peer host without folder sections should
  // still refuse drops clearly instead of appearing as neutral blank space.
  const hostSections = [...root.querySelectorAll<HTMLElement>(".host-directory-section[data-host-id]")];
  for (const section of hostSections) {
    if (section.closest("[hidden],[inert]")) continue;
    const targetHostId = section.dataset.hostId ?? "";
    if (!targetHostId || targetHostId === sourceHostId) continue;
    if (!pointInRect(x, y, section.getBoundingClientRect(), clipRect)) continue;
    const targetHost = hosts.find(host => host.id === targetHostId);
    return {
      hostId: targetHostId,
      folderId: null,
      folderName: targetHost?.name ?? "",
      hostName: targetHost?.name,
      status: "cross-host",
      element: section,
    };
  }
  return undefined;
}

export function clampDragPreviewPosition(
  x: number,
  y: number,
  previewWidth = DEFAULT_PREVIEW_WIDTH,
  previewHeight = DEFAULT_PREVIEW_HEIGHT,
  viewportWidth = typeof window !== "undefined" ? window.innerWidth : 1280,
  viewportHeight = typeof window !== "undefined" ? window.innerHeight : 800,
): { left: number; top: number } {
  const width = previewWidth > 0 ? previewWidth : DEFAULT_PREVIEW_WIDTH;
  const height = previewHeight > 0 ? previewHeight : DEFAULT_PREVIEW_HEIGHT;
  const maxLeft = Math.max(VIEWPORT_MARGIN, viewportWidth - width - VIEWPORT_MARGIN);
  const maxTop = Math.max(VIEWPORT_MARGIN, viewportHeight - height - VIEWPORT_MARGIN);
  return {
    left: Math.min(maxLeft, Math.max(VIEWPORT_MARGIN, Math.round(x + PREVIEW_OFFSET_X))),
    top: Math.min(maxTop, Math.max(VIEWPORT_MARGIN, Math.round(y + PREVIEW_OFFSET_Y))),
  };
}

export function folderDropHint(target: FolderDropTarget | undefined): { status: FolderDropStatus; label: string } {
  if (!target) return { status: "none", label: t("拖动至目标分组，Esc 取消") };
  if (target.status === "cross-host") return { status: "cross-host", label: t("仅可移至同主机分组") };
  if (target.status === "same-folder") return { status: "same-folder", label: t("当前分组") };
  if (target.folderId === null) return { status: "valid", label: t("移至「未分组」") };
  return { status: "valid", label: t("移至「{0}」", target.folderName) };
}

type PendingHold = {
  pointerId: number;
  startX: number;
  startY: number;
  x: number;
  y: number;
  rowTop: number;
  row: HTMLElement;
  hostId: string;
  conversationId: string;
  buttonsReliable: boolean;
};

type ActiveSession = {
  pointerId: number;
  row: HTMLElement;
  scroller: HTMLElement | null;
  hostId: string;
  sourceHostName: string;
  conversationId: string;
  title: string;
  currentFolderId: string | null;
  initialX: number;
  initialY: number;
  x: number;
  y: number;
  hasMoved: boolean;
  buttonsReliable: boolean;
  showTempUnfiled: boolean;
  folders: HubConnection["state"]["conversationFolders"];
  target: FolderDropTarget | undefined;
  unsubscribeHost?: () => void;
};

function clearDropAttributes(root: HTMLElement | null) {
  if (!root) return;
  delete root.dataset.folderDragActive;
  for (const el of root.querySelectorAll<HTMLElement>("[data-folder-dragging],[data-folder-drop-eligible],[data-folder-drop-over],[data-folder-drop-invalid]")) {
    delete el.dataset.folderDragging;
    delete el.dataset.folderDropEligible;
    delete el.dataset.folderDropOver;
    delete el.dataset.folderDropInvalid;
  }
}

export function useConversationFolderDrag({
  root,
  hosts,
  enabled,
  scope,
}: {
  root: RefObject<HTMLDivElement | null>;
  hosts: readonly FolderDragHost[];
  enabled: boolean;
  scope: string;
}) {
  const latest = useRef({ hosts, enabled });
  latest.current = { hosts, enabled };
  const previewRef = useRef<HTMLDivElement | null>(null);
  const aliveRef = useRef(true);
  const savingRef = useRef(false);
  const [activeDrag, setActiveDrag] = useState<ActiveFolderDrag>();
  const [syncTick, setSyncTick] = useState(0);
  const [error, setError] = useState("");
  const [announcement, setAnnouncement] = useState("");
  const reconcileLayoutRef = useRef<(() => void) | undefined>(undefined);

  useEffect(() => {
    aliveRef.current = true;
    return () => { aliveRef.current = false; };
  }, []);

  useEffect(() => {
    setError("");
  }, [enabled, scope]);

  const clearError = useCallback(() => setError(""), []);

  // Re-apply DOM drop highlights, target reconciliation, and preview coordinates
  // after React commits layout or remote folder updates.
  useLayoutEffect(() => {
    if (!activeDrag) return;
    reconcileLayoutRef.current?.();
  }, [activeDrag, hosts, syncTick]);

  useEffect(() => {
    const container = root.current;
    if (!enabled || !container) {
      setActiveDrag(undefined);
      delete document.documentElement.dataset.folderDragStatus;
      dragSelectLock("folder", false);
      clearDropAttributes(container);
      return;
    }

    let pending: PendingHold | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let active: ActiveSession | undefined;
    let frame = 0;
    let lastTick = 0;
    let suppressClickUntil = 0;
    let suppressClickPointer: number | undefined;

    const cancelPending = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      pending = undefined;
    };

    const positionPreview = () => {
      const node = previewRef.current;
      if (!active || !node) return;
      const pos = clampDragPreviewPosition(active.x, active.y, node.offsetWidth, node.offsetHeight);
      node.style.transform = `translate3d(${pos.left}px, ${pos.top}px, 0)`;
    };

    const syncHighlights = () => {
      if (!active) return;
      container.dataset.folderDragActive = "true";
      if (active.row.isConnected) active.row.dataset.folderDragging = "true";
      const allTargets = [
        ...container.querySelectorAll<HTMLElement>('.conversation-folder[data-folder-id], [data-folder-drop-target="true"][data-folder-id], .host-directory-section[data-host-id]'),
      ];
      for (const el of allTargets) {
        delete el.dataset.folderDropEligible;
        delete el.dataset.folderDropOver;
        delete el.dataset.folderDropInvalid;
        if (el.closest("[hidden],[inert]")) continue;
        if (el.classList.contains("conversation-folder") || el.dataset.folderDropTarget === "true") {
          const targetHostId = resolveElementHostId(el, latest.current.hosts);
          const rawFolderId = el.dataset.folderId ?? "";
          const folderId = rawFolderId === "" ? null : rawFolderId;
          if (targetHostId === active.hostId && folderId !== active.currentFolderId) {
            el.dataset.folderDropEligible = "true";
          }
        }
      }
      const target = active.target;
      if (target && target.element.isConnected) {
        if (target.status === "valid") target.element.dataset.folderDropOver = "true";
        else if (target.status === "cross-host") target.element.dataset.folderDropInvalid = "true";
      }
      document.documentElement.dataset.folderDragStatus = target?.status ?? "none";
    };

    const computeClipRect = (session: ActiveSession): DOMRect | null => {
      const scroller = session.scroller && session.scroller.isConnected ? session.scroller : null;
      if (scroller) return scroller.getBoundingClientRect();
      return container.getBoundingClientRect();
    };

    const sameTarget = (a: FolderDropTarget | undefined, b: FolderDropTarget | undefined): boolean =>
      a?.element === b?.element && a?.hostId === b?.hostId && a?.folderId === b?.folderId && a?.status === b?.status && a?.folderName === b?.folderName;

    const updateTarget = () => {
      if (!active) return;
      const next = resolveFolderDropTarget(
        container,
        active.x,
        active.y,
        active.hostId,
        active.currentFolderId,
        latest.current.hosts,
        computeClipRect(active),
      );
      if (sameTarget(active.target, next)) return;
      active.target = next;
      syncHighlights();
      const snapshot = active;
      setActiveDrag(old => old ? { ...old, target: snapshot.target } : old);
    };

    const stopActive = (mode: "commit" | "cancel" | "cancel-held" | "escape" | "teardown") => {
      const previous = active;
      if (!previous) return;
      active = undefined;
      if (frame) {
        cancelAnimationFrame(frame);
        frame = 0;
      }
      lastTick = 0;
      previous.unsubscribeHost?.();
      clearDropAttributes(container);
      delete document.documentElement.dataset.folderDragStatus;
      dragSelectLock("folder", false);
      try {
        if (container.hasPointerCapture?.(previous.pointerId)) {
          container.releasePointerCapture?.(previous.pointerId);
        }
      } catch { /* Pointer may already be released. */ }
      if (mode === "commit" || mode === "cancel") {
        suppressClickPointer = undefined;
        suppressClickUntil = Date.now() + 800;
      } else if (mode === "escape" || mode === "cancel-held") {
        // The pointer button may still be held when the drag is cancelled
        // mid-hold; suppress the click generated when the user eventually lifts it.
        suppressClickPointer = previous.pointerId;
        suppressClickUntil = Infinity;
      } else {
        suppressClickPointer = undefined;
        suppressClickUntil = 0;
      }
      if (aliveRef.current) setActiveDrag(undefined);
    };

    const validateActiveHost = (session: ActiveSession): FolderDragHost | undefined => {
      if (!latest.current.enabled || !isDesktopFolderDragViewport() || document.hidden || hasOpenModalDialog()) return undefined;
      if (!container.isConnected || container.closest("[hidden],[inert]")) return undefined;
      if (!session.row.isConnected || !container.contains(session.row) || session.row.closest("[hidden],[inert]")) return undefined;
      const host = latest.current.hosts.find(item => item.id === session.hostId);
      if (!host || host.connection.state.status !== "online" || !host.connection.state.foldersAvailable) return undefined;
      const conversation = host.conversations.find(item => item.id === session.conversationId);
      if (!conversation || conversation.parentId || conversation.archived) return undefined;
      if (conversationFolderLookup(host.connection.state.conversationFolders)(conversation) !== session.currentFolderId) return undefined;
      return host;
    };

    const reconcileLayout = () => {
      if (!active) return;
      if (!validateActiveHost(active)) {
        stopActive("cancel-held");
        return;
      }
      const nextShowTempUnfiled = active.currentFolderId !== null
        && !hasVisibleUnfiledSection(container, active.hostId, latest.current.hosts);
      let stateChanged = false;
      if (nextShowTempUnfiled !== active.showTempUnfiled) {
        active.showTempUnfiled = nextShowTempUnfiled;
        stateChanged = true;
      }
      if (active.hasMoved) {
        const nextTarget = resolveFolderDropTarget(
          container,
          active.x,
          active.y,
          active.hostId,
          active.currentFolderId,
          latest.current.hosts,
          computeClipRect(active),
        );
        if (!sameTarget(active.target, nextTarget)) {
          active.target = nextTarget;
          stateChanged = true;
        }
      }
      syncHighlights();
      positionPreview();
      if (stateChanged && aliveRef.current) {
        const snapshot = active;
        setActiveDrag(old => old ? {
          ...old,
          showTempUnfiled: snapshot.showTempUnfiled,
          target: snapshot.target,
        } : old);
      }
    };
    reconcileLayoutRef.current = reconcileLayout;

    const tick = (now: number) => {
      frame = 0;
      if (!active) return;
      if (!validateActiveHost(active)) {
        stopActive("cancel-held");
        return;
      }
      const elapsed = lastTick ? Math.min(32, Math.max(0, now - lastTick)) : 16;
      lastTick = now;
      const scroller = active.scroller;
      if (active.hasMoved && scroller && scroller.isConnected && scroller.scrollHeight > scroller.clientHeight + 1) {
        const box = scroller.getBoundingClientRect();
        if (active.x >= box.left && active.x <= box.right && active.y >= box.top && active.y <= box.bottom) {
          const edge = Math.min(AUTO_SCROLL_EDGE_PX, (box.bottom - box.top) / 4);
          let direction = active.y < box.top + edge ? -1 : active.y > box.bottom - edge ? 1 : 0;
          if (direction > 0 && active.target?.element.dataset.folderTempUnfiled === "true") {
            direction = 0;
          }
          if (direction !== 0) {
            const before = scroller.scrollTop;
            scroller.scrollTop += direction * elapsed * AUTO_SCROLL_SPEED_PX_PER_MS;
            if (scroller.scrollTop !== before) updateTarget();
          }
        }
      }
      frame = requestAnimationFrame(tick);
    };

    const activate = () => {
      const held = pending;
      cancelPending();
      if (!held || active || savingRef.current || !latest.current.enabled) return;
      if (!isDesktopFolderDragViewport() || document.hidden || hasOpenModalDialog()) return;
      if (!held.row.isConnected || !container.contains(held.row) || held.row.closest("[hidden],[inert]")) return;
      if (held.row.dataset.conversationId !== held.conversationId) return;
      if (Math.abs(held.row.getBoundingClientRect().top - held.rowTop) > FOLDER_DRAG_MOVE_CANCEL_PX) return;

      const host = latest.current.hosts.find(item => item.id === held.hostId);
      if (!host || host.connection.state.status !== "online" || !host.connection.state.foldersAvailable) return;
      const conversation = host.conversations.find(item => item.id === held.conversationId);
      if (!conversation || conversation.parentId || conversation.archived) return;

      const currentFolderId = conversationFolderLookup(host.connection.state.conversationFolders)(conversation);
      const showTempUnfiled = currentFolderId !== null && !hasVisibleUnfiledSection(container, host.id, latest.current.hosts);
      const scroller = findFolderScrollContainer(container, held.row);

      const session: ActiveSession = {
        pointerId: held.pointerId,
        row: held.row,
        scroller,
        hostId: host.id,
        sourceHostName: host.name,
        conversationId: conversation.id,
        title: conversation.title,
        currentFolderId,
        initialX: held.x,
        initialY: held.y,
        x: held.x,
        y: held.y,
        hasMoved: false,
        buttonsReliable: held.buttonsReliable,
        showTempUnfiled,
        folders: host.connection.state.conversationFolders,
        target: undefined,
      };
      session.target = resolveFolderDropTarget(
        container,
        session.x,
        session.y,
        session.hostId,
        session.currentFolderId,
        latest.current.hosts,
        computeClipRect(session),
      );
      session.unsubscribeHost = host.connection.subscribe(() => {
        if (active !== session) return;
        if (!validateActiveHost(session)) {
          stopActive("cancel-held");
          return;
        }
        if (host.connection.state.conversationFolders !== session.folders) {
          session.folders = host.connection.state.conversationFolders;
          if (aliveRef.current) setSyncTick(n => n + 1);
        }
      });

      active = session;
      suppressClickPointer = undefined;
      suppressClickUntil = Infinity;
      dragSelectLock("folder", true);
      try { container.setPointerCapture?.(session.pointerId); } catch { /* Synthetic pointer events have no active capture. */ }
      syncHighlights();
      setError("");
      setActiveDrag({
        hostId: session.hostId,
        sourceHostName: session.sourceHostName,
        conversationId: session.conversationId,
        title: session.title,
        currentFolderId: session.currentFolderId,
        target: session.target,
        showTempUnfiled: session.showTempUnfiled,
        initialX: session.x,
        initialY: session.y,
      });
      if (typeof requestAnimationFrame === "function") {
        lastTick = performance.now();
        frame = requestAnimationFrame(tick);
      }
    };

    const commitDrop = (session: ActiveSession, target: FolderDropTarget | undefined) => {
      if (!target) return;
      if (target.status === "cross-host") {
        if (aliveRef.current) setAnnouncement(t("仅可移至同主机分组"));
        return;
      }
      if (target.status !== "valid") return;
      if (target.hostId !== session.hostId || target.folderId === session.currentFolderId) return;
      if (savingRef.current) return;
      const host = latest.current.hosts.find(item => item.id === session.hostId);
      if (!host || host.connection.state.status !== "online" || !host.connection.state.foldersAvailable) return;

      savingRef.current = true;
      if (aliveRef.current) setError("");
      void host.connection
        .changeConversationFolders({
          type: "move",
          conversationId: session.conversationId,
          folderId: target.folderId,
        })
        .then(
          () => {
            if (!aliveRef.current) return;
            setAnnouncement(
              target.folderId === null
                ? t("已将「{0}」移至「未分组」", session.title)
                : t("已将「{0}」移至「{1}」", session.title, target.folderName),
            );
          },
          (err: unknown) => {
            if (!aliveRef.current) return;
            const message = err instanceof Error && err.message ? err.message : t("移动对话失败，请重试");
            setError(message);
            setAnnouncement(message);
          },
        )
        .finally(() => {
          savingRef.current = false;
        });
    };

    const onPointerDown = (event: PointerEvent) => {
      suppressClickPointer = undefined;
      suppressClickUntil = 0;
      const hadGesture = !!pending || !!active;
      cancelPending();
      if (active) stopActive("cancel");
      if (hadGesture || savingRef.current || !latest.current.enabled) return;
      if (!event.isPrimary || event.button !== 0 || event.pointerType === "touch") return;
      if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
      if (!isDesktopFolderDragViewport() || hasOpenModalDialog()) return;
      if (!(event.target instanceof Element)) return;

      const avatar = event.target.closest<HTMLElement>("[data-folder-drag-avatar]");
      if (!avatar || !container.contains(avatar)) return;
      const row = avatar.closest<HTMLElement>(".conversation-row[data-conversation-id]");
      if (!row || !container.contains(row) || row.closest("[hidden],[inert]") || (row as HTMLButtonElement).disabled) return;
      const conversationId = row.dataset.conversationId;
      if (!conversationId) return;
      const hostId = resolveElementHostId(row, latest.current.hosts);
      if (!hostId) return;
      const host = latest.current.hosts.find(item => item.id === hostId);
      if (!host || host.connection.state.status !== "online" || !host.connection.state.foldersAvailable) return;
      const conversation = host.conversations.find(item => item.id === conversationId);
      if (!conversation || conversation.parentId || conversation.archived) return;

      pending = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        x: event.clientX,
        y: event.clientY,
        rowTop: row.getBoundingClientRect().top,
        row,
        hostId: host.id,
        conversationId: conversation.id,
        buttonsReliable: !!(event.buttons & 1),
      };
      timer = setTimeout(activate, FOLDER_DRAG_HOLD_MS);
    };

    const onPointerMove = (event: PointerEvent) => {
      if (pending && event.pointerId === pending.pointerId) {
        pending.x = event.clientX;
        pending.y = event.clientY;
        if (pending.buttonsReliable && !(event.buttons & 1)) {
          cancelPending();
          return;
        }
        pending.buttonsReliable ||= !!(event.buttons & 1);
        if (Math.hypot(event.clientX - pending.startX, event.clientY - pending.startY) > FOLDER_DRAG_MOVE_CANCEL_PX) {
          cancelPending();
        }
        return;
      }
      if (!active || event.pointerId !== active.pointerId) return;
      if (active.buttonsReliable && !(event.buttons & 1)) {
        stopActive("cancel");
        return;
      }
      active.buttonsReliable ||= !!(event.buttons & 1);
      if (!validateActiveHost(active)) {
        stopActive("cancel-held");
        return;
      }
      active.x = event.clientX;
      active.y = event.clientY;
      if (!active.hasMoved && Math.hypot(active.x - active.initialX, active.y - active.initialY) > FOLDER_DRAG_MOVE_CANCEL_PX) {
        active.hasMoved = true;
      }
      positionPreview();
      if (active.hasMoved) updateTarget();
    };

    const onPointerUp = (event: PointerEvent) => {
      if (pending && event.pointerId === pending.pointerId) {
        cancelPending();
        return;
      }
      if (suppressClickPointer !== undefined && event.pointerId === suppressClickPointer) {
        suppressClickPointer = undefined;
        suppressClickUntil = Date.now() + 800;
        return;
      }
      if (!active || event.pointerId !== active.pointerId) return;
      const session = active;
      session.x = event.clientX;
      session.y = event.clientY;
      const shouldCommit = event.type === "pointerup" && session.hasMoved && !!validateActiveHost(session);
      const finalTarget = shouldCommit
        ? resolveFolderDropTarget(
          container,
          session.x,
          session.y,
          session.hostId,
          session.currentFolderId,
          latest.current.hosts,
          computeClipRect(session),
        )
        : undefined;
      stopActive(event.type === "pointerup" ? "commit" : "cancel");
      if (shouldCommit) commitDrop(session, finalTarget);
    };

    const onScroll = (event: Event) => {
      if (pending) {
        const scrolled = event.target instanceof Node && (event.target === document || event.target.contains(pending.row));
        if (scrolled || Math.abs(pending.row.getBoundingClientRect().top - pending.rowTop) > 4) {
          cancelPending();
        }
      }
      if (active && active.hasMoved) updateTarget();
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (pending) {
        cancelPending();
        return;
      }
      if (active) {
        event.preventDefault();
        event.stopImmediatePropagation();
        stopActive("escape");
        if (aliveRef.current) setAnnouncement(t("已取消移动对话"));
      }
    };

    const onCancel = () => {
      cancelPending();
      if (active) stopActive("cancel-held");
    };

    const onLostPointerCapture = (event: Event) => {
      if (!active) return;
      const pointerId = (event as Partial<PointerEvent>).pointerId;
      if (typeof pointerId === "number" && pointerId !== active.pointerId) return;
      stopActive("cancel-held");
    };

    const onClick = (event: MouseEvent) => {
      if (event.detail > 0 && Date.now() < suppressClickUntil) {
        event.preventDefault();
        event.stopImmediatePropagation();
        suppressClickUntil = 0;
        suppressClickPointer = undefined;
      }
    };

    const onDragStart = (event: DragEvent) => {
      if (pending || active) {
        event.preventDefault();
      }
    };

    container.addEventListener("lostpointercapture", onLostPointerCapture);
    const cleanups: (() => void)[] = [
      () => container.removeEventListener("lostpointercapture", onLostPointerCapture),
      addGlobalListener(document, "pointerdown", onPointerDown, { capture: true }),
      addGlobalListener(document, "pointermove", onPointerMove, { capture: true }),
      addGlobalListener(document, "pointerup", onPointerUp, { capture: true }),
      addGlobalListener(document, "pointercancel", onPointerUp, { capture: true }),
      addGlobalListener(document, "scroll", onScroll, { capture: true }),
      addGlobalListener(document, "keydown", onKeyDown, { capture: true }),
      addGlobalListener(document, "click", onClick, { capture: true }),
      addGlobalListener(document, "contextmenu", onCancel, { capture: true }),
      addGlobalListener(document, "dragstart", onDragStart, { capture: true }),
      addGlobalListener(document, "visibilitychange", onCancel),
      addGlobalListener(window, "blur", onCancel),
      addGlobalListener(window, "resize", onCancel),
    ];
    if (typeof matchMedia === "function" && typeof matchMedia("(max-width:760px)")?.addEventListener === "function") {
      cleanups.push(subscribeMediaQuery("(max-width:760px)", onCancel));
    }

    return () => {
      cancelPending();
      stopActive("teardown");
      reconcileLayoutRef.current = undefined;
      for (const cleanup of cleanups) cleanup();
    };
  }, [root, enabled, scope]);

  return { activeDrag, previewRef, error, clearError, announcement };
}
