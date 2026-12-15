import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Conversation } from "../../src/client-protocol/index.js";
import type { ConversationFoldersState, FolderEdit } from "../../src/client-protocol/conversation-folders.js";
import { ConversationBulkProvider, useConversationBulk } from "../src/ConversationBulkSelection.js";
import { FolderListOptions, FolderSections, type FolderHost } from "../src/ConversationFolders.js";
import { FOLDER_DRAG_HOLD_MS } from "../src/conversation-folder-drag.js";
import type { HubConnection } from "../src/connection.js";
import type { InboxRow } from "../src/conversation-inbox.js";
import { setLocale } from "../src/i18n.js";

type MockConnection = HubConnection & {
  changeMock: ReturnType<typeof vi.fn<(edit: FolderEdit, revision?: number) => Promise<void>>>;
  emit: () => void;
};

function makeConversation(id: string, title: string, extra: Partial<Conversation> = {}): Conversation {
  return {
    id,
    type: "direct",
    title,
    ownerId: "owner",
    botIds: ["bot"],
    createdAt: 1,
    archived: false,
    ...extra,
  };
}

function makeInboxRow(hostId: string, hostName: string, conversation: Conversation): InboxRow {
  return {
    key: `${hostId}\0${conversation.id}`,
    hostId,
    hostName,
    conversation,
    botNames: ["Bot"],
    topicTitles: [],
    preview: "",
    activityAt: 1,
    sortAt: 1,
    unread: 0,
    unreadTarget: conversation.id,
    attention: [],
    agent: { state: "idle", at: 0 },
    pinned: false,
  };
}

function makeConnection(
  hubKey: string,
  folders: ConversationFoldersState,
  overrides: { status?: "online" | "offline"; foldersAvailable?: boolean; onChange?: (edit: FolderEdit, revision?: number) => Promise<void> } = {},
): MockConnection {
  const listeners = new Set<() => void>();
  const changeMock = vi.fn<(edit: FolderEdit, revision?: number) => Promise<void>>(
    overrides.onChange ?? (async () => {}),
  );
  const conn = {
    identity: { hubPublicKey: hubKey, deviceId: `dev_${hubKey}`, publicKey: `pk_${hubKey}` },
    cache: {
      operationRecord: async () => undefined,
      saveOperationRecord: async () => {},
      deleteOperationRecord: async () => {},
    },
    state: {
      status: overrides.status ?? "online",
      foldersAvailable: overrides.foldersAvailable ?? true,
      folderReorderAvailable: true,
      folderPinAvailable: true,
      conversationFolders: folders,
      bots: [],
      avatars: [],
      cacheRevision: 0,
      outbox: 0,
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    changeConversationFolders: changeMock,
    changeMock,
    emit() {
      for (const listener of listeners) listener();
    },
  };
  return conn as unknown as MockConnection;
}

function makeRect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    x: left,
    y: top,
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    toJSON() { return this; },
  } as DOMRect;
}

function setRect(el: Element | null, left: number, top: number, width: number, height: number) {
  expect(el).toBeTruthy();
  Object.defineProperty(el!, "getBoundingClientRect", {
    configurable: true,
    value: () => makeRect(left, top, width, height),
  });
}

let container: HTMLElement;
let root: Root;
let mobileMatches = false;
let mediaListeners: Set<() => void>;
let rafId = 0;

function dispatchPointer(
  target: EventTarget,
  type: "pointerdown" | "pointermove" | "pointerup" | "pointercancel",
  init: {
    pointerId?: number;
    pointerType?: string;
    isPrimary?: boolean;
    button?: number;
    buttons?: number;
    clientX?: number;
    clientY?: number;
    ctrlKey?: boolean;
    metaKey?: boolean;
    altKey?: boolean;
    shiftKey?: boolean;
  } = {},
) {
  const event = new Event(type, { bubbles: true, cancelable: true }) as PointerEvent;
  Object.defineProperties(event, {
    pointerId: { value: init.pointerId ?? 1 },
    pointerType: { value: init.pointerType ?? "mouse" },
    isPrimary: { value: init.isPrimary ?? true },
    button: { value: init.button ?? 0 },
    buttons: { value: init.buttons ?? (type === "pointerup" || type === "pointercancel" ? 0 : 1) },
    clientX: { value: init.clientX ?? 0 },
    clientY: { value: init.clientY ?? 0 },
    ctrlKey: { value: init.ctrlKey ?? false },
    metaKey: { value: init.metaKey ?? false },
    altKey: { value: init.altKey ?? false },
    shiftKey: { value: init.shiftKey ?? false },
  });
  target.dispatchEvent(event);
  return event;
}

function dispatchClick(target: EventTarget, detail = 1) {
  // linkedom only dispatches upward without a W3C capture phase on document.
  // Run a document capture probe first; if a capture listener suppresses the
  // synthetic click (preventDefault), do not deliver it to the target.
  const captureProbe = new Event("click", { bubbles: false, cancelable: true }) as MouseEvent;
  Object.defineProperty(captureProbe, "detail", { value: detail });
  document.dispatchEvent(captureProbe);
  if (captureProbe.defaultPrevented) return captureProbe;
  const event = new Event("click", { bubbles: true, cancelable: true }) as MouseEvent;
  Object.defineProperty(event, "detail", { value: detail });
  target.dispatchEvent(event);
  return event;
}

function dispatchKey(target: EventTarget, key: string) {
  const event = new Event("keydown", { bubbles: true, cancelable: true }) as KeyboardEvent;
  Object.defineProperty(event, "key", { value: key });
  target.dispatchEvent(event);
  return event;
}

beforeEach(() => {
  vi.useFakeTimers();
  setLocale("zh");
  mobileMatches = false;
  mediaListeners = new Set();
  rafId = 0;
  const dom = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", dom.window);
  vi.stubGlobal("document", dom.document);
  vi.stubGlobal("Node", dom.Node);
  vi.stubGlobal("Element", dom.Element);
  vi.stubGlobal("HTMLElement", dom.HTMLElement);
  vi.stubGlobal("Event", dom.Event);
  vi.stubGlobal("CustomEvent", dom.CustomEvent);
  vi.stubGlobal("MouseEvent", dom.MouseEvent);
  vi.stubGlobal("KeyboardEvent", dom.KeyboardEvent);
  vi.stubGlobal("localStorage", (() => {
    const store = new Map<string, string>();
    return {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
      removeItem: (k: string) => { store.delete(k); },
      clear: () => { store.clear(); },
    };
  })());
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query === "(max-width:760px)" ? mobileMatches : false,
    media: query,
    addEventListener: (_: string, listener: () => void) => { mediaListeners.add(listener); },
    removeEventListener: (_: string, listener: () => void) => { mediaListeners.delete(listener); },
  }));
  vi.stubGlobal("getComputedStyle", () => ({ overflowY: "visible" }));
  vi.stubGlobal("requestAnimationFrame", () => ++rafId);
  vi.stubGlobal("cancelAnimationFrame", () => {});
  Object.defineProperty(dom.window, "innerWidth", { configurable: true, value: 1360 });
  Object.defineProperty(dom.window, "innerHeight", { configurable: true, value: 900 });
  container = document.getElementById("root")!;
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  delete document.documentElement.dataset.dragLockFolder;
  delete document.documentElement.dataset.folderDragStatus;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function renderSidebar({
  hosts,
  onSelect,
  conversationDrag = true,
  bulkActive = false,
  combined = false,
}: {
  hosts: (Omit<FolderHost, "conversations"> & { conversations: Conversation[]; rows: InboxRow[] })[];
  onSelect?: (conversationId: string) => void;
  conversationDrag?: boolean;
  bulkActive?: boolean;
  combined?: boolean;
}) {
  function BulkStarter() {
    const bulk = useConversationBulk();
    if (bulkActive && bulk && !bulk.active && hosts[0]?.conversations[0]) {
      queueMicrotask(() => bulk.begin(hosts[0]!.connection, hosts[0]!.conversations[0]!, null));
    }
    return null;
  }

  return act(async () => {
    root.render(
      <ConversationBulkProvider hosts={hosts} visible scopeKey="test">
        <BulkStarter />
        <FolderListOptions
          hosts={hosts}
          visible
          scope="conversations"
          combined={combined}
          conversationDrag={conversationDrag}
          options={null}
        >
          {hosts.map(host => (
            <section key={host.id} className="host-directory-section" data-host-id={host.id}>
              <FolderSections
                connection={host.connection}
                hostId={host.id}
                hostName={host.name}
                conversations={host.conversations}
                rows={host.rows}
                visible
                renderRow={row => {
                  const c = row.conversation;
                  const canDrag = !c.parentId && !c.archived && host.connection.state.status === "online" && !!host.connection.state.foldersAvailable;
                  return (
                    <button
                      type="button"
                      className="conversation-row"
                      data-conversation-id={c.id}
                      data-host-id={host.id}
                      onClick={() => onSelect?.(c.id)}
                    >
                      <span className="avatar direct" data-folder-drag-avatar={canDrag ? "true" : undefined}>A</span>
                      <span className="row-text"><strong>{c.title}</strong></span>
                    </button>
                  );
                }}
              />
            </section>
          ))}
        </FolderListOptions>
      </ConversationBulkProvider>,
    );
  });
}

describe("desktop long-press avatar drag to folders", () => {
  it("short click (< hold threshold) does not start drag and allows normal selection", async () => {
    const chat = makeConversation("c1", "方案讨论");
    const conn = makeConnection("hub_a", {
      revision: 1,
      folders: [{ id: "work", name: "工作" }],
      assignments: [],
    });
    const onSelect = vi.fn();
    await renderSidebar({
      hosts: [{ id: "host_a", name: "主机 A", connection: conn, conversations: [chat], rows: [makeInboxRow("host_a", "主机 A", chat)] }],
      onSelect,
    });

    const row = container.querySelector<HTMLElement>('[data-conversation-id="c1"]')!;
    const avatar = row.querySelector<HTMLElement>("[data-folder-drag-avatar]")!;
    setRect(row, 10, 100, 240, 56);

    await act(async () => {
      dispatchPointer(avatar, "pointerdown", { clientX: 28, clientY: 120 });
      vi.advanceTimersByTime(FOLDER_DRAG_HOLD_MS - 40);
      dispatchPointer(document, "pointerup", { clientX: 28, clientY: 120 });
      dispatchClick(avatar, 1);
    });

    expect(document.querySelector(".folder-drag-preview")).toBeNull();
    expect(onSelect).toHaveBeenCalledExactlyOnceWith("c1");
    expect(conn.changeMock).not.toHaveBeenCalled();
  });

  it("cancels pending hold when pointer moves > 6px or sidebar scrolls before hold completes", async () => {
    const chat = makeConversation("c1", "方案讨论");
    const conn = makeConnection("hub_a", {
      revision: 1,
      folders: [{ id: "work", name: "工作" }],
      assignments: [],
    });
    await renderSidebar({
      hosts: [{ id: "host_a", name: "主机 A", connection: conn, conversations: [chat], rows: [makeInboxRow("host_a", "主机 A", chat)] }],
    });

    const row = container.querySelector<HTMLElement>('[data-conversation-id="c1"]')!;
    const avatar = row.querySelector<HTMLElement>("[data-folder-drag-avatar]")!;
    setRect(row, 10, 100, 240, 56);

    // Move > 6px cancels hold.
    await act(async () => {
      dispatchPointer(avatar, "pointerdown", { clientX: 28, clientY: 120 });
      dispatchPointer(document, "pointermove", { clientX: 28, clientY: 132 });
      vi.advanceTimersByTime(FOLDER_DRAG_HOLD_MS + 50);
    });
    expect(document.querySelector(".folder-drag-preview")).toBeNull();
    await act(async () => { dispatchPointer(document, "pointerup", { clientX: 28, clientY: 132 }); });

    // Scrolling sidebar ancestor cancels hold.
    const scroller = container.querySelector<HTMLElement>(".sidebar-list-context")!;
    await act(async () => {
      dispatchPointer(avatar, "pointerdown", { clientX: 28, clientY: 120 });
      scroller.dispatchEvent(new Event("scroll", { bubbles: true }));
      vi.advanceTimersByTime(FOLDER_DRAG_HOLD_MS + 50);
    });
    expect(document.querySelector(".folder-drag-preview")).toBeNull();
    expect(conn.changeMock).not.toHaveBeenCalled();
  });

  it("moves conversation to another same-host folder (including collapsed) and suppresses post-drop click", async () => {
    const chat = makeConversation("c1", "周报整理");
    const conn = makeConnection("hub_a", {
      revision: 2,
      folders: [{ id: "work", name: "工作" }, { id: "life", name: "生活" }],
      assignments: [{ conversationId: "c1", folderId: "work" }],
    });
    const onSelect = vi.fn();
    await renderSidebar({
      hosts: [{ id: "host_a", name: "主机 A", connection: conn, conversations: [chat], rows: [makeInboxRow("host_a", "主机 A", chat)] }],
      onSelect,
    });

    // Collapse the destination folder "life" first.
    const lifeSection = container.querySelector<HTMLElement>('.conversation-folder[data-folder-id="life"]')!;
    const lifeHeading = lifeSection.querySelector<HTMLButtonElement>(".folder-heading")!;
    await act(async () => { dispatchClick(lifeHeading, 1); });
    expect(lifeHeading.getAttribute("aria-expanded")).toBe("false");

    const workSection = container.querySelector<HTMLElement>('.conversation-folder[data-folder-id="work"]')!;
    const row = container.querySelector<HTMLElement>('[data-conversation-id="c1"]')!;
    const avatar = row.querySelector<HTMLElement>("[data-folder-drag-avatar]")!;
    setRect(workSection, 0, 20, 260, 120);
    setRect(row, 8, 60, 244, 60);
    setRect(lifeSection, 0, 150, 260, 36);

    await act(async () => {
      dispatchPointer(avatar, "pointerdown", { clientX: 24, clientY: 80 });
      vi.advanceTimersByTime(FOLDER_DRAG_HOLD_MS);
    });

    expect(row.dataset.folderDragging).toBe("true");
    expect(workSection.dataset.folderDropEligible).toBeUndefined();
    expect(lifeSection.dataset.folderDropEligible).toBe("true");
    expect(document.documentElement.dataset.dragLockFolder).toBe("true");

    const preview = document.querySelector<HTMLElement>(".folder-drag-preview")!;
    expect(preview).toBeTruthy();
    expect(preview.textContent).toContain("周报整理");
    expect(preview.textContent).toContain("当前分组");

    // Drag over collapsed folder "life".
    await act(async () => {
      dispatchPointer(document, "pointermove", { clientX: 60, clientY: 165 });
    });
    expect(lifeSection.dataset.folderDropOver).toBe("true");
    expect(preview.textContent).toContain("移至「生活」");

    // Drop on collapsed folder, then dispatch browser synthetic click on heading & row.
    await act(async () => {
      dispatchPointer(document, "pointerup", { clientX: 60, clientY: 165 });
      dispatchClick(lifeHeading, 1);
      await Promise.resolve();
    });

    expect(conn.changeMock).toHaveBeenCalledExactlyOnceWith({
      type: "move",
      conversationId: "c1",
      folderId: "life",
    });
    expect(lifeHeading.getAttribute("aria-expanded")).toBe("false");
    expect(onSelect).not.toHaveBeenCalled();
    expect(row.dataset.folderDragging).toBeUndefined();
    expect(lifeSection.dataset.folderDropEligible).toBeUndefined();
    expect(lifeSection.dataset.folderDropOver).toBeUndefined();
    expect(document.documentElement.dataset.dragLockFolder).toBeUndefined();
    expect(container.querySelector('[role="status"]')?.textContent).toContain("已将「周报整理」移至「生活」");
  });

  it("shows temporary Unfiled drop zone when Unfiled has 0 rows and moves conversation to folderId: null", async () => {
    const chat = makeConversation("c1", "需求梳理");
    const conn = makeConnection("hub_a", {
      revision: 1,
      folders: [{ id: "work", name: "工作" }],
      assignments: [{ conversationId: "c1", folderId: "work" }],
    });
    await renderSidebar({
      hosts: [{ id: "host_a", name: "主机 A", connection: conn, conversations: [chat], rows: [makeInboxRow("host_a", "主机 A", chat)] }],
    });

    // Unfiled section is hidden because 0 conversations are unfiled.
    expect(container.querySelector('.conversation-folder[data-folder-id=""]')).toBeNull();
    expect(container.querySelector('[data-folder-temp-unfiled="true"]')).toBeNull();

    const workSection = container.querySelector<HTMLElement>('.conversation-folder[data-folder-id="work"]')!;
    const row = container.querySelector<HTMLElement>('[data-conversation-id="c1"]')!;
    const avatar = row.querySelector<HTMLElement>("[data-folder-drag-avatar]")!;
    setRect(workSection, 0, 20, 260, 120);
    setRect(row, 8, 60, 244, 60);

    await act(async () => {
      dispatchPointer(avatar, "pointerdown", { clientX: 24, clientY: 80 });
      vi.advanceTimersByTime(FOLDER_DRAG_HOLD_MS);
    });

    const tempUnfiled = container.querySelector<HTMLElement>('[data-folder-temp-unfiled="true"]')!;
    expect(tempUnfiled).toBeTruthy();
    expect(tempUnfiled.dataset.hostId).toBe("host_a");
    expect(tempUnfiled.dataset.folderId).toBe("");
    expect(tempUnfiled.dataset.folderDropEligible).toBe("true");
    expect(tempUnfiled.textContent).toContain("移至「未分组」");

    setRect(tempUnfiled, 0, 220, 260, 44);
    await act(async () => {
      dispatchPointer(document, "pointermove", { clientX: 100, clientY: 240 });
    });
    expect(tempUnfiled.dataset.folderDropOver).toBe("true");
    expect(document.querySelector(".folder-drag-preview")?.textContent).toContain("移至「未分组」");

    await act(async () => {
      dispatchPointer(document, "pointerup", { clientX: 100, clientY: 240 });
      await Promise.resolve();
    });

    expect(conn.changeMock).toHaveBeenCalledExactlyOnceWith({
      type: "move",
      conversationId: "c1",
      folderId: null,
    });
    expect(container.querySelector('[data-folder-temp-unfiled="true"]')).toBeNull();
  });

  it("dropping onto the current folder is a no-op with 0 API calls", async () => {
    const chat = makeConversation("c1", "周报整理");
    const conn = makeConnection("hub_a", {
      revision: 1,
      folders: [{ id: "work", name: "工作" }],
      assignments: [{ conversationId: "c1", folderId: "work" }],
    });
    await renderSidebar({
      hosts: [{ id: "host_a", name: "主机 A", connection: conn, conversations: [chat], rows: [makeInboxRow("host_a", "主机 A", chat)] }],
    });

    const workSection = container.querySelector<HTMLElement>('.conversation-folder[data-folder-id="work"]')!;
    const row = container.querySelector<HTMLElement>('[data-conversation-id="c1"]')!;
    const avatar = row.querySelector<HTMLElement>("[data-folder-drag-avatar]")!;
    setRect(workSection, 0, 20, 260, 120);
    setRect(row, 8, 60, 244, 60);

    await act(async () => {
      dispatchPointer(avatar, "pointerdown", { clientX: 24, clientY: 80 });
      vi.advanceTimersByTime(FOLDER_DRAG_HOLD_MS);
      dispatchPointer(document, "pointermove", { clientX: 50, clientY: 90 });
    });

    expect(workSection.dataset.folderDropOver).toBeUndefined();
    expect(document.querySelector(".folder-drag-preview")?.textContent).toContain("当前分组");

    await act(async () => {
      dispatchPointer(document, "pointerup", { clientX: 50, clientY: 90 });
    });
    expect(conn.changeMock).not.toHaveBeenCalled();
  });

  it("rejects hovering and dropping onto another host's folder with 0 API calls", async () => {
    const chatA = makeConversation("same", "同名对话");
    const chatB = makeConversation("same", "同名对话");
    const connA = makeConnection("hub_a", {
      revision: 1,
      folders: [{ id: "work", name: "A 分组" }],
      assignments: [{ conversationId: "same", folderId: "work" }],
    });
    const connB = makeConnection("hub_b", {
      revision: 1,
      folders: [{ id: "work", name: "B 分组" }],
      assignments: [{ conversationId: "same", folderId: "work" }],
    });
    await renderSidebar({
      hosts: [
        { id: "host_a", name: "主机 A", connection: connA, conversations: [chatA], rows: [makeInboxRow("host_a", "主机 A", chatA)] },
        { id: "host_b", name: "主机 B", connection: connB, conversations: [chatB], rows: [makeInboxRow("host_b", "主机 B", chatB)] },
      ],
    });

    const folderA = container.querySelector<HTMLElement>('.conversation-folder[data-host-id="host_a"][data-folder-id="work"]')!;
    const folderB = container.querySelector<HTMLElement>('.conversation-folder[data-host-id="host_b"][data-folder-id="work"]')!;
    const rowA = folderA.querySelector<HTMLElement>('[data-conversation-id="same"]')!;
    const avatarA = rowA.querySelector<HTMLElement>("[data-folder-drag-avatar]")!;
    setRect(folderA, 0, 20, 260, 100);
    setRect(rowA, 8, 56, 244, 56);
    setRect(folderB, 0, 140, 260, 100);

    await act(async () => {
      dispatchPointer(avatarA, "pointerdown", { clientX: 24, clientY: 76 });
      vi.advanceTimersByTime(FOLDER_DRAG_HOLD_MS);
      dispatchPointer(document, "pointermove", { clientX: 60, clientY: 180 });
    });

    expect(folderB.dataset.folderDropEligible).toBeUndefined();
    expect(folderB.dataset.folderDropOver).toBeUndefined();
    expect(folderB.dataset.folderDropInvalid).toBe("true");
    expect(document.documentElement.dataset.folderDragStatus).toBe("cross-host");
    expect(document.querySelector(".folder-drag-preview")?.textContent).toContain("仅可移至同主机分组");

    await act(async () => {
      dispatchPointer(document, "pointerup", { clientX: 60, clientY: 180 });
    });

    expect(connA.changeMock).not.toHaveBeenCalled();
    expect(connB.changeMock).not.toHaveBeenCalled();
    expect(folderB.dataset.folderDropInvalid).toBeUndefined();
    expect(document.documentElement.dataset.folderDragStatus).toBeUndefined();
  });

  it("aborts cleanly on Escape, blur, and pointercancel with 0 API calls and clears all attributes", async () => {
    const chat = makeConversation("c1", "周报整理");
    const conn = makeConnection("hub_a", {
      revision: 1,
      folders: [{ id: "work", name: "工作" }, { id: "life", name: "生活" }],
      assignments: [{ conversationId: "c1", folderId: "work" }],
    });
    const onSelect = vi.fn();
    await renderSidebar({
      hosts: [{ id: "host_a", name: "主机 A", connection: conn, conversations: [chat], rows: [makeInboxRow("host_a", "主机 A", chat)] }],
      onSelect,
    });

    const workSection = container.querySelector<HTMLElement>('.conversation-folder[data-folder-id="work"]')!;
    const lifeSection = container.querySelector<HTMLElement>('.conversation-folder[data-folder-id="life"]')!;
    const row = container.querySelector<HTMLElement>('[data-conversation-id="c1"]')!;
    const avatar = row.querySelector<HTMLElement>("[data-folder-drag-avatar]")!;
    setRect(workSection, 0, 20, 260, 100);
    setRect(row, 8, 56, 244, 56);
    setRect(lifeSection, 0, 140, 260, 100);

    for (const reason of ["escape", "blur", "pointercancel"] as const) {
      await act(async () => {
        dispatchPointer(avatar, "pointerdown", { pointerId: 3, clientX: 24, clientY: 76 });
        vi.advanceTimersByTime(FOLDER_DRAG_HOLD_MS);
        dispatchPointer(document, "pointermove", { pointerId: 3, clientX: 50, clientY: 160 });
      });
      expect(lifeSection.dataset.folderDropOver).toBe("true");
      expect(row.dataset.folderDragging).toBe("true");

      await act(async () => {
        if (reason === "escape") {
          dispatchKey(document, "Escape");
          dispatchPointer(document, "pointerup", { pointerId: 3, clientX: 50, clientY: 160 });
          dispatchClick(row, 1);
        } else if (reason === "blur") {
          window.dispatchEvent(new Event("blur"));
        } else {
          dispatchPointer(document, "pointercancel", { pointerId: 3, clientX: 50, clientY: 160 });
        }
      });

      expect(document.querySelector(".folder-drag-preview")).toBeNull();
      expect(row.dataset.folderDragging).toBeUndefined();
      expect(lifeSection.dataset.folderDropEligible).toBeUndefined();
      expect(lifeSection.dataset.folderDropOver).toBeUndefined();
      expect(document.documentElement.dataset.dragLockFolder).toBeUndefined();
      expect(document.documentElement.dataset.folderDragStatus).toBeUndefined();
      expect(conn.changeMock).not.toHaveBeenCalled();
    }
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("does not activate for touch pointer, topics, bulk mode, mobile viewport, offline host, or text area", async () => {
    const topChat = makeConversation("c1", "顶层对话");
    const topicChat = makeConversation("t1", "子话题", { parentId: "group_1" });
    const onlineConn = makeConnection("hub_a", {
      revision: 1,
      folders: [{ id: "work", name: "工作" }],
      assignments: [],
    });
    const offlineConn = makeConnection("hub_b", {
      revision: 1,
      folders: [{ id: "work", name: "工作" }],
      assignments: [],
    }, { status: "offline" });
    const legacyConn = makeConnection("hub_c", {
      revision: 1,
      folders: [{ id: "work", name: "工作" }],
      assignments: [],
    }, { foldersAvailable: false });

    await renderSidebar({
      hosts: [
        {
          id: "host_a",
          name: "主机 A",
          connection: onlineConn,
          conversations: [topChat, topicChat],
          rows: [makeInboxRow("host_a", "主机 A", topChat), makeInboxRow("host_a", "主机 A", topicChat)],
        },
        {
          id: "host_b",
          name: "离线主机",
          connection: offlineConn,
          conversations: [makeConversation("c_off", "离线对话")],
          rows: [makeInboxRow("host_b", "离线主机", makeConversation("c_off", "离线对话"))],
        },
        {
          id: "host_c",
          name: "旧版主机",
          connection: legacyConn,
          conversations: [makeConversation("c_old", "旧版对话")],
          rows: [makeInboxRow("host_c", "旧版主机", makeConversation("c_old", "旧版对话"))],
        },
      ],
    });

    const row = container.querySelector<HTMLElement>('[data-conversation-id="c1"]')!;
    const avatar = row.querySelector<HTMLElement>("[data-folder-drag-avatar]")!;
    const rowText = row.querySelector<HTMLElement>(".row-text")!;
    setRect(row, 8, 56, 244, 56);

    // 1. Touch pointer does not activate.
    await act(async () => {
      dispatchPointer(avatar, "pointerdown", { pointerType: "touch", clientX: 24, clientY: 76 });
      vi.advanceTimersByTime(FOLDER_DRAG_HOLD_MS + 50);
    });
    expect(document.querySelector(".folder-drag-preview")).toBeNull();
    await act(async () => { dispatchPointer(document, "pointerup", { pointerType: "touch" }); });

    // 2. Pressing on row text (not avatar) does not activate.
    await act(async () => {
      dispatchPointer(rowText, "pointerdown", { clientX: 120, clientY: 76 });
      vi.advanceTimersByTime(FOLDER_DRAG_HOLD_MS + 50);
    });
    expect(document.querySelector(".folder-drag-preview")).toBeNull();
    await act(async () => { dispatchPointer(document, "pointerup"); });

    // 3. Topic, offline host, and legacy host avatars are not marked draggable and cannot activate even if forced.
    for (const id of ["t1", "c_off", "c_old"]) {
      const targetRow = container.querySelector<HTMLElement>(`[data-conversation-id="${id}"]`)!;
      expect(targetRow.querySelector("[data-folder-drag-avatar]")).toBeNull();
      const fakeAvatar = targetRow.querySelector<HTMLElement>(".avatar")!;
      fakeAvatar.dataset.folderDragAvatar = "true";
      setRect(targetRow, 8, 120, 244, 56);
      await act(async () => {
        dispatchPointer(fakeAvatar, "pointerdown", { clientX: 24, clientY: 140 });
        vi.advanceTimersByTime(FOLDER_DRAG_HOLD_MS + 50);
      });
      expect(document.querySelector(".folder-drag-preview")).toBeNull();
      await act(async () => { dispatchPointer(document, "pointerup"); });
    }

    // 4. Narrow mobile viewport does not activate.
    mobileMatches = true;
    await act(async () => {
      dispatchPointer(avatar, "pointerdown", { clientX: 24, clientY: 76 });
      vi.advanceTimersByTime(FOLDER_DRAG_HOLD_MS + 50);
    });
    expect(document.querySelector(".folder-drag-preview")).toBeNull();
    mobileMatches = false;

    // 4b. Open modal dialog blocks activation.
    const modal = document.createElement("dialog");
    modal.setAttribute("open", "");
    document.body.append(modal);
    await act(async () => {
      dispatchPointer(avatar, "pointerdown", { clientX: 24, clientY: 76 });
      vi.advanceTimersByTime(FOLDER_DRAG_HOLD_MS + 50);
    });
    expect(document.querySelector(".folder-drag-preview")).toBeNull();
    modal.remove();

    // 5. Bulk selection mode disables drag.
    await renderSidebar({
      hosts: [{ id: "host_a", name: "主机 A", connection: onlineConn, conversations: [topChat], rows: [makeInboxRow("host_a", "主机 A", topChat)] }],
      bulkActive: true,
    });
    const bulkRow = container.querySelector<HTMLElement>('[data-conversation-id="c1"]')!;
    const bulkAvatar = bulkRow.querySelector<HTMLElement>(".avatar")!;
    setRect(bulkRow, 8, 56, 244, 56);
    await act(async () => {
      dispatchPointer(bulkAvatar, "pointerdown", { clientX: 24, clientY: 76 });
      vi.advanceTimersByTime(FOLDER_DRAG_HOLD_MS + 50);
    });
    expect(document.querySelector(".folder-drag-preview")).toBeNull();
  });

  it("displays an accessible alert when moving fails and guards duplicate saves", async () => {
    let rejectMove!: (error: Error) => void;
    const chat = makeConversation("c1", "周报整理");
    const conn = makeConnection("hub_a", {
      revision: 1,
      folders: [{ id: "work", name: "工作" }, { id: "life", name: "生活" }],
      assignments: [{ conversationId: "c1", folderId: "work" }],
    }, {
      onChange: () => new Promise<void>((_, reject) => { rejectMove = reject; }),
    });
    await renderSidebar({
      hosts: [{ id: "host_a", name: "主机 A", connection: conn, conversations: [chat], rows: [makeInboxRow("host_a", "主机 A", chat)] }],
    });

    const workSection = container.querySelector<HTMLElement>('.conversation-folder[data-folder-id="work"]')!;
    const lifeSection = container.querySelector<HTMLElement>('.conversation-folder[data-folder-id="life"]')!;
    const row = container.querySelector<HTMLElement>('[data-conversation-id="c1"]')!;
    const avatar = row.querySelector<HTMLElement>("[data-folder-drag-avatar]")!;
    setRect(workSection, 0, 20, 260, 100);
    setRect(row, 8, 56, 244, 56);
    setRect(lifeSection, 0, 140, 260, 100);

    await act(async () => {
      dispatchPointer(avatar, "pointerdown", { clientX: 24, clientY: 76 });
      vi.advanceTimersByTime(FOLDER_DRAG_HOLD_MS);
      dispatchPointer(document, "pointermove", { clientX: 50, clientY: 160 });
      dispatchPointer(document, "pointerup", { clientX: 50, clientY: 160 });
    });

    // While first save is still pending, another long-press cannot start a duplicate save.
    await act(async () => {
      dispatchPointer(avatar, "pointerdown", { clientX: 24, clientY: 76 });
      vi.advanceTimersByTime(FOLDER_DRAG_HOLD_MS + 50);
    });
    expect(document.querySelector(".folder-drag-preview")).toBeNull();
    expect(conn.changeMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      rejectMove(new Error("分组已在其他设备更新，请重试"));
      await Promise.resolve();
      await Promise.resolve();
    });

    const alert = container.querySelector<HTMLElement>('[role="alert"]')!;
    expect(alert).toBeTruthy();
    expect(alert.textContent).toContain("分组已在其他设备更新，请重试");

    const dismiss = alert.querySelector<HTMLButtonElement>("button")!;
    await act(async () => { dispatchClick(dismiss, 1); });
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it("cancels drag immediately if host goes offline mid-drag, and allows fresh clicks right after a drop", async () => {
    const chat = makeConversation("c1", "周报整理");
    const conn = makeConnection("hub_a", {
      revision: 1,
      folders: [{ id: "work", name: "工作" }, { id: "life", name: "生活" }],
      assignments: [{ conversationId: "c1", folderId: "work" }],
    });
    const onSelect = vi.fn();
    await renderSidebar({
      hosts: [{ id: "host_a", name: "主机 A", connection: conn, conversations: [chat], rows: [makeInboxRow("host_a", "主机 A", chat)] }],
      onSelect,
    });

    const workSection = container.querySelector<HTMLElement>('.conversation-folder[data-folder-id="work"]')!;
    const lifeSection = container.querySelector<HTMLElement>('.conversation-folder[data-folder-id="life"]')!;
    const row = container.querySelector<HTMLElement>('[data-conversation-id="c1"]')!;
    const avatar = row.querySelector<HTMLElement>("[data-folder-drag-avatar]")!;
    setRect(workSection, 0, 20, 260, 100);
    setRect(row, 8, 56, 244, 56);
    setRect(lifeSection, 0, 140, 260, 100);

    // Drag outside all folders -> shows drag hint; releasing cancels with 0 API calls.
    await act(async () => {
      dispatchPointer(avatar, "pointerdown", { clientX: 24, clientY: 76 });
      vi.advanceTimersByTime(FOLDER_DRAG_HOLD_MS);
      dispatchPointer(document, "pointermove", { clientX: 500, clientY: 500 });
    });
    expect(document.querySelector(".folder-drag-preview")?.textContent).toContain("拖动至目标分组，Esc 取消");
    await act(async () => {
      dispatchPointer(document, "pointerup", { clientX: 500, clientY: 500 });
    });
    expect(conn.changeMock).not.toHaveBeenCalled();

    // A fresh click right after drag finishes (within 800ms) must immediately select the row.
    await act(async () => {
      dispatchPointer(avatar, "pointerdown", { clientX: 24, clientY: 76 });
      vi.advanceTimersByTime(50);
      dispatchPointer(document, "pointerup", { clientX: 24, clientY: 76 });
      dispatchClick(avatar, 1);
    });
    expect(onSelect).toHaveBeenCalledExactlyOnceWith("c1");

    // Host going offline mid-drag cancels cleanly without API calls.
    await act(async () => {
      dispatchPointer(avatar, "pointerdown", { clientX: 24, clientY: 76 });
      vi.advanceTimersByTime(FOLDER_DRAG_HOLD_MS);
    });
    expect(document.querySelector(".folder-drag-preview")).toBeTruthy();

    await act(async () => {
      (conn.state as { status: string }).status = "offline";
      conn.emit();
    });
    expect(document.querySelector(".folder-drag-preview")).toBeNull();
    expect(row.dataset.folderDragging).toBeUndefined();
    expect(document.documentElement.dataset.dragLockFolder).toBeUndefined();
    expect(conn.changeMock).not.toHaveBeenCalled();
  });

  it("works in single-host mode even when FolderSections omits hostId prop", async () => {
    const chat = makeConversation("c1", "单主机对话");
    const conn = makeConnection("hub_local", {
      revision: 1,
      folders: [{ id: "work", name: "工作" }, { id: "life", name: "生活" }],
      assignments: [{ conversationId: "c1", folderId: "work" }],
    });
    const host: FolderHost = { id: "local", name: "我的主机", connection: conn, conversations: [chat] };
    await act(async () => {
      root.render(
        <FolderListOptions hosts={[host]} visible scope="conversations" conversationDrag options={null}>
          <FolderSections
            connection={conn}
            conversations={[chat]}
            rows={[makeInboxRow("local", "我的主机", chat)]}
            visible
            renderRow={row => (
              <button type="button" className="conversation-row" data-conversation-id={row.conversation.id}>
                <span className="avatar direct" data-folder-drag-avatar="true">A</span>
                <span className="row-text"><strong>{row.conversation.title}</strong></span>
              </button>
            )}
          />
        </FolderListOptions>,
      );
    });

    const workSection = container.querySelector<HTMLElement>('.conversation-folder[data-folder-id="work"]')!;
    const lifeSection = container.querySelector<HTMLElement>('.conversation-folder[data-folder-id="life"]')!;
    expect(workSection.dataset.hostId).toBe("local");
    expect(lifeSection.dataset.hostId).toBe("local");

    const row = container.querySelector<HTMLElement>('[data-conversation-id="c1"]')!;
    const avatar = row.querySelector<HTMLElement>("[data-folder-drag-avatar]")!;
    setRect(workSection, 0, 20, 260, 100);
    setRect(row, 8, 56, 244, 56);
    setRect(lifeSection, 0, 140, 260, 100);

    await act(async () => {
      dispatchPointer(avatar, "pointerdown", { clientX: 24, clientY: 76 });
      vi.advanceTimersByTime(FOLDER_DRAG_HOLD_MS);
      dispatchPointer(document, "pointermove", { clientX: 50, clientY: 160 });
      dispatchPointer(document, "pointerup", { clientX: 50, clientY: 160 });
      await Promise.resolve();
    });

    expect(conn.changeMock).toHaveBeenCalledExactlyOnceWith({
      type: "move",
      conversationId: "c1",
      folderId: "life",
    });
  });

  it("does not commit a move on stationary hold-and-release when temporary Unfiled mounts under a bottom-edge row", async () => {
    const chat = makeConversation("c1", "底部对话");
    const conn = makeConnection("hub_a", {
      revision: 1,
      folders: [{ id: "work", name: "工作" }],
      assignments: [{ conversationId: "c1", folderId: "work" }],
    });
    const onSelect = vi.fn();
    await renderSidebar({
      hosts: [{ id: "host_a", name: "主机 A", connection: conn, conversations: [chat], rows: [makeInboxRow("host_a", "主机 A", chat)] }],
      onSelect,
    });

    const workSection = container.querySelector<HTMLElement>('.conversation-folder[data-folder-id="work"]')!;
    const row = container.querySelector<HTMLElement>('[data-conversation-id="c1"]')!;
    const avatar = row.querySelector<HTMLElement>("[data-folder-drag-avatar]")!;
    setRect(workSection, 0, 20, 260, 260);
    setRect(row, 8, 224, 244, 52);

    // Ensure the temporary Unfiled drop zone overlaps the pointer immediately upon mount.
    const originalGetRect = HTMLElement.prototype.getBoundingClientRect;
    HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
      if (this.dataset?.folderTempUnfiled === "true") return makeRect(0, 236, 260, 44);
      return originalGetRect.call(this);
    };

    try {
      await act(async () => {
        dispatchPointer(avatar, "pointerdown", { pointerId: 5, clientX: 24, clientY: 248 });
        vi.advanceTimersByTime(FOLDER_DRAG_HOLD_MS);
      });

      const tempUnfiled = container.querySelector<HTMLElement>('[data-folder-temp-unfiled="true"]')!;
      expect(tempUnfiled).toBeTruthy();
      expect(tempUnfiled.dataset.folderDropEligible).toBe("true");
      expect(tempUnfiled.dataset.folderDropOver).toBeUndefined();
      expect(document.querySelector(".folder-drag-preview")?.textContent).toContain("当前分组");

      // Minor hand jitter within the movement threshold must not promote to a move.
      await act(async () => {
        dispatchPointer(document, "pointermove", { pointerId: 5, clientX: 26, clientY: 250 });
      });
      expect(tempUnfiled.dataset.folderDropOver).toBeUndefined();
      expect(document.querySelector(".folder-drag-preview")?.textContent).toContain("当前分组");

      // Releasing without moving must not commit a move or click-select the row.
      await act(async () => {
        dispatchPointer(document, "pointerup", { pointerId: 5, clientX: 26, clientY: 250 });
        dispatchClick(row, 1);
        await Promise.resolve();
      });
      expect(conn.changeMock).not.toHaveBeenCalled();
      expect(onSelect).not.toHaveBeenCalled();

      // Deliberately moving past the threshold over the Unfiled drop zone highlights and commits.
      await act(async () => {
        dispatchPointer(avatar, "pointerdown", { pointerId: 6, clientX: 24, clientY: 248 });
        vi.advanceTimersByTime(FOLDER_DRAG_HOLD_MS);
        dispatchPointer(document, "pointermove", { pointerId: 6, clientX: 40, clientY: 252 });
      });
      const activeTempUnfiled = container.querySelector<HTMLElement>('[data-folder-temp-unfiled="true"]')!;
      expect(activeTempUnfiled.dataset.folderDropOver).toBe("true");
      expect(document.querySelector(".folder-drag-preview")?.textContent).toContain("移至「未分组」");

      await act(async () => {
        dispatchPointer(document, "pointerup", { pointerId: 6, clientX: 40, clientY: 252 });
        await Promise.resolve();
      });
      expect(conn.changeMock).toHaveBeenCalledExactlyOnceWith({
        type: "move",
        conversationId: "c1",
        folderId: null,
      });
    } finally {
      HTMLElement.prototype.getBoundingClientRect = originalGetRect;
    }
  });

  it("gates edge auto-scroll until pointer moves and suppresses downward auto-scroll over temporary Unfiled", async () => {
    const rafCallbacks = new Map<number, FrameRequestCallback>();
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      const id = ++rafId;
      rafCallbacks.set(id, cb);
      return id;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => {
      rafCallbacks.delete(id);
    });
    const flushRaf = (now: number) => {
      const pending = [...rafCallbacks.entries()];
      rafCallbacks.clear();
      for (const [, cb] of pending) cb(now);
    };

    const chat = makeConversation("c1", "边缘对话");
    const conn = makeConnection("hub_a", {
      revision: 1,
      folders: [{ id: "work", name: "工作" }, { id: "life", name: "生活" }],
      assignments: [{ conversationId: "c1", folderId: "work" }],
    });
    await renderSidebar({
      hosts: [{ id: "host_a", name: "主机 A", connection: conn, conversations: [chat], rows: [makeInboxRow("host_a", "主机 A", chat)] }],
    });

    const scroller = container.querySelector<HTMLElement>(".sidebar-list-context")!;
    vi.stubGlobal("getComputedStyle", (el: Element) => ({ overflowY: el === scroller ? "auto" : "visible" }));
    setRect(scroller, 0, 0, 260, 200);
    Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 200 });
    Object.defineProperty(scroller, "scrollHeight", { configurable: true, value: 800 });
    scroller.scrollTop = 100;

    const workSection = container.querySelector<HTMLElement>('.conversation-folder[data-folder-id="work"]')!;
    const lifeSection = container.querySelector<HTMLElement>('.conversation-folder[data-folder-id="life"]')!;
    const row = container.querySelector<HTMLElement>('[data-conversation-id="c1"]')!;
    const avatar = row.querySelector<HTMLElement>("[data-folder-drag-avatar]")!;
    setRect(workSection, 0, 0, 260, 120);
    setRect(lifeSection, 0, 120, 260, 80);
    setRect(row, 8, 152, 244, 44);

    // Long-press right inside the bottom 36px auto-scroll zone without moving.
    await act(async () => {
      dispatchPointer(avatar, "pointerdown", { pointerId: 10, clientX: 24, clientY: 186 });
      vi.advanceTimersByTime(FOLDER_DRAG_HOLD_MS);
    });
    const tempUnfiled = container.querySelector<HTMLElement>('[data-folder-temp-unfiled="true"]')!;
    setRect(tempUnfiled, 0, 160, 260, 40);

    await act(async () => {
      flushRaf(performance.now() + 16);
      flushRaf(performance.now() + 32);
    });
    expect(scroller.scrollTop).toBe(100);

    // Moving > 6px inside the sticky temporary Unfiled drop zone highlights it without scrolling down.
    await act(async () => {
      dispatchPointer(document, "pointermove", { pointerId: 10, clientX: 48, clientY: 186 });
      flushRaf(performance.now() + 48);
      flushRaf(performance.now() + 64);
    });
    expect(tempUnfiled.dataset.folderDropOver).toBe("true");
    expect(scroller.scrollTop).toBe(100);

    // Moving into the top edge auto-scroll zone scrolls upward once hasMoved is true.
    await act(async () => {
      dispatchPointer(document, "pointermove", { pointerId: 10, clientX: 48, clientY: 12 });
      flushRaf(performance.now() + 80);
    });
    expect(scroller.scrollTop).toBeLessThan(100);

    // Moving into the bottom edge over a regular folder (outside temporary Unfiled) scrolls downward.
    const afterUp = scroller.scrollTop;
    setRect(tempUnfiled, 0, 0, 0, 0);
    await act(async () => {
      dispatchPointer(document, "pointermove", { pointerId: 10, clientX: 48, clientY: 188 });
      flushRaf(performance.now() + 96);
    });
    expect(scroller.scrollTop).toBeGreaterThan(afterUp);

    await act(async () => {
      dispatchKey(document, "Escape");
      dispatchPointer(document, "pointerup", { pointerId: 10, clientX: 48, clientY: 188 });
    });
  });

  it("reconciles mid-drag remote folder additions, renames, and Unfiled appearance, and cancels when dragged chat moves remotely", async () => {
    const chat1 = makeConversation("c1", "主对话");
    const chat2 = makeConversation("c2", "其他对话");
    const conn = makeConnection("hub_a", {
      revision: 1,
      folders: [{ id: "work", name: "工作" }, { id: "life", name: "生活" }],
      assignments: [
        { conversationId: "c1", folderId: "work" },
        { conversationId: "c2", folderId: "work" },
      ],
    });
    const onSelect = vi.fn();
    await renderSidebar({
      hosts: [{
        id: "host_a",
        name: "主机 A",
        connection: conn,
        conversations: [chat1, chat2],
        rows: [makeInboxRow("host_a", "主机 A", chat1), makeInboxRow("host_a", "主机 A", chat2)],
      }],
      onSelect,
    });

    const workSection = container.querySelector<HTMLElement>('.conversation-folder[data-folder-id="work"]')!;
    const lifeSection = container.querySelector<HTMLElement>('.conversation-folder[data-folder-id="life"]')!;
    const row1 = container.querySelector<HTMLElement>('[data-conversation-id="c1"]')!;
    const avatar1 = row1.querySelector<HTMLElement>("[data-folder-drag-avatar]")!;
    setRect(workSection, 0, 20, 260, 120);
    setRect(row1, 8, 56, 244, 52);
    setRect(lifeSection, 0, 150, 260, 80);

    await act(async () => {
      dispatchPointer(avatar1, "pointerdown", { pointerId: 12, clientX: 24, clientY: 76 });
      vi.advanceTimersByTime(FOLDER_DRAG_HOLD_MS);
      dispatchPointer(document, "pointermove", { pointerId: 12, clientX: 60, clientY: 180 });
    });
    expect(container.querySelector('[data-folder-temp-unfiled="true"]')).toBeTruthy();
    expect(document.querySelector(".folder-drag-preview")?.textContent).toContain("移至「生活」");

    // Remote device renames hovered folder, adds a new folder, and moves chat2 into Unfiled.
    await act(async () => {
      (conn as { state: unknown }).state = {
        ...conn.state,
        conversationFolders: {
          revision: 2,
          folders: [
            { id: "work", name: "工作" },
            { id: "life", name: "个人生活" },
            { id: "urgent", name: "紧急" },
          ],
          assignments: [{ conversationId: "c1", folderId: "work" }],
        },
      };
      conn.emit();
    });

    // Real Unfiled appeared, so temporary Unfiled drop zone is removed (no duplicate).
    const realUnfiled = container.querySelector<HTMLElement>('.conversation-folder[data-folder-id=""]')!;
    const urgentSection = container.querySelector<HTMLElement>('.conversation-folder[data-folder-id="urgent"]')!;
    expect(realUnfiled).toBeTruthy();
    expect(container.querySelector('[data-folder-temp-unfiled="true"]')).toBeNull();
    expect(realUnfiled.dataset.folderDropEligible).toBe("true");
    expect(urgentSection.dataset.folderDropEligible).toBe("true");
    // Preview label reconciled with the renamed hovered folder without needing another pointermove.
    expect(document.querySelector(".folder-drag-preview")?.textContent).toContain("移至「个人生活」");

    // Remote device moves the dragged conversation itself to another folder -> drag cancels cleanly.
    await act(async () => {
      (conn as { state: unknown }).state = {
        ...conn.state,
        conversationFolders: {
          revision: 3,
          folders: [
            { id: "work", name: "工作" },
            { id: "life", name: "个人生活" },
            { id: "urgent", name: "紧急" },
          ],
          assignments: [{ conversationId: "c1", folderId: "urgent" }],
        },
      };
      conn.emit();
    });

    expect(document.querySelector(".folder-drag-preview")).toBeNull();
    expect(document.documentElement.dataset.dragLockFolder).toBeUndefined();
    expect(container.querySelector("[data-folder-drop-eligible]")).toBeNull();

    // Holding for >800ms after mid-hold cancel and then releasing still suppresses the trailing click.
    await act(async () => {
      vi.advanceTimersByTime(1500);
      dispatchPointer(document, "pointerup", { pointerId: 12, clientX: 60, clientY: 180 });
      dispatchClick(row1, 1);
    });
    expect(onSelect).not.toHaveBeenCalled();
    expect(conn.changeMock).not.toHaveBeenCalled();
  });

  it("suppresses late-release clicks (>800ms) after mid-hold cancels and aborts on lostpointercapture", async () => {
    const chat = makeConversation("c1", "周报整理");
    const conn = makeConnection("hub_a", {
      revision: 1,
      folders: [{ id: "work", name: "工作" }, { id: "life", name: "生活" }],
      assignments: [{ conversationId: "c1", folderId: "work" }],
    });
    const onSelect = vi.fn();
    await renderSidebar({
      hosts: [{ id: "host_a", name: "主机 A", connection: conn, conversations: [chat], rows: [makeInboxRow("host_a", "主机 A", chat)] }],
      onSelect,
    });

    const listContext = container.querySelector<HTMLElement>(".sidebar-list-context")!;
    const workSection = container.querySelector<HTMLElement>('.conversation-folder[data-folder-id="work"]')!;
    const lifeSection = container.querySelector<HTMLElement>('.conversation-folder[data-folder-id="life"]')!;
    const row = container.querySelector<HTMLElement>('[data-conversation-id="c1"]')!;
    const avatar = row.querySelector<HTMLElement>("[data-folder-drag-avatar]")!;
    setRect(workSection, 0, 20, 260, 100);
    setRect(row, 8, 56, 244, 56);
    setRect(lifeSection, 0, 140, 260, 100);

    // 1. Mid-hold resize cancels and suppresses a click released >800ms later.
    await act(async () => {
      dispatchPointer(avatar, "pointerdown", { pointerId: 21, clientX: 24, clientY: 76 });
      vi.advanceTimersByTime(FOLDER_DRAG_HOLD_MS);
      dispatchPointer(document, "pointermove", { pointerId: 21, clientX: 50, clientY: 160 });
    });
    expect(document.querySelector(".folder-drag-preview")).toBeTruthy();

    await act(async () => {
      window.dispatchEvent(new Event("resize"));
    });
    expect(document.querySelector(".folder-drag-preview")).toBeNull();

    await act(async () => {
      vi.advanceTimersByTime(1500);
      dispatchPointer(document, "pointerup", { pointerId: 21, clientX: 50, clientY: 160 });
      dispatchClick(row, 1);
    });
    expect(onSelect).not.toHaveBeenCalled();

    // 2. lostpointercapture for a different pointerId is ignored; matching pointerId cancels cleanly.
    await act(async () => {
      dispatchPointer(avatar, "pointerdown", { pointerId: 22, clientX: 24, clientY: 76 });
      vi.advanceTimersByTime(FOLDER_DRAG_HOLD_MS);
      dispatchPointer(document, "pointermove", { pointerId: 22, clientX: 50, clientY: 160 });
    });
    expect(lifeSection.dataset.folderDropOver).toBe("true");

    const unrelatedCaptureLoss = new Event("lostpointercapture", { bubbles: true });
    Object.defineProperty(unrelatedCaptureLoss, "pointerId", { value: 99 });
    await act(async () => {
      listContext.dispatchEvent(unrelatedCaptureLoss);
    });
    expect(document.querySelector(".folder-drag-preview")).toBeTruthy();

    const matchingCaptureLoss = new Event("lostpointercapture", { bubbles: true });
    Object.defineProperty(matchingCaptureLoss, "pointerId", { value: 22 });
    await act(async () => {
      listContext.dispatchEvent(matchingCaptureLoss);
    });
    expect(document.querySelector(".folder-drag-preview")).toBeNull();
    expect(lifeSection.dataset.folderDropOver).toBeUndefined();
    expect(document.documentElement.dataset.dragLockFolder).toBeUndefined();

    // Late release after lostpointercapture still suppresses trailing click.
    await act(async () => {
      vi.advanceTimersByTime(1500);
      dispatchPointer(document, "pointerup", { pointerId: 22, clientX: 50, clientY: 160 });
      dispatchClick(row, 1);
    });
    expect(onSelect).not.toHaveBeenCalled();

    // 3. Container becoming inert/hidden mid-drag cancels cleanly and suppresses late-release click.
    await act(async () => {
      dispatchPointer(avatar, "pointerdown", { pointerId: 23, clientX: 24, clientY: 76 });
      vi.advanceTimersByTime(FOLDER_DRAG_HOLD_MS);
      dispatchPointer(document, "pointermove", { pointerId: 23, clientX: 50, clientY: 160 });
    });
    expect(document.querySelector(".folder-drag-preview")).toBeTruthy();

    listContext.setAttribute("inert", "");
    await act(async () => {
      dispatchPointer(document, "pointermove", { pointerId: 23, clientX: 52, clientY: 162 });
    });
    expect(document.querySelector(".folder-drag-preview")).toBeNull();
    expect(document.documentElement.dataset.dragLockFolder).toBeUndefined();
    listContext.removeAttribute("inert");

    await act(async () => {
      vi.advanceTimersByTime(1500);
      dispatchPointer(document, "pointerup", { pointerId: 23, clientX: 52, clientY: 162 });
      dispatchClick(row, 1);
    });
    expect(onSelect).not.toHaveBeenCalled();

    // Subsequent fresh click selects normally.
    await act(async () => {
      dispatchPointer(avatar, "pointerdown", { pointerId: 24, clientX: 24, clientY: 76 });
      vi.advanceTimersByTime(40);
      dispatchPointer(document, "pointerup", { pointerId: 24, clientX: 24, clientY: 76 });
      dispatchClick(avatar, 1);
    });
    expect(onSelect).toHaveBeenCalledExactlyOnceWith("c1");
    expect(conn.changeMock).not.toHaveBeenCalled();
  });
});
