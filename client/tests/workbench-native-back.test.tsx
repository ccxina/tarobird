import "fake-indexeddb/auto";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import { afterEach, expect, it, vi } from "vitest";
import { Capacitor } from "@capacitor/core";
import { dispatchNativeBack } from "../src/back-navigation.js";
import type { ClientCache } from "../src/storage.js";
import { emptyMarkdown } from "../src/workbench-markdown.js";
import { emptyWorkbench, workbenchScope } from "../src/workbench-model.js";

const chat = { id: "chat", type: "direct", title: "Example chat", ownerId: "owner", botIds: [], archived: false, createdAt: 1 } as const;
const identity = { deviceId: "device", name: "Example device", publicKey: "device-key", hubPublicKey: Buffer.from("302a300506032b6570032100" + "01".repeat(32), "hex").toString("base64"), routes: [] };
const note = emptyMarkdown("note", "Saved note");
const scope = workbenchScope(identity.hubPublicKey, chat.ownerId, chat.id);
let root: Root | undefined, cache: ClientCache | undefined;

afterEach(async () => {
  await act(async () => root?.unmount());
  cache?.close();
  root = undefined;
  cache = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function mount(phone: boolean) {
  const dom = parseHTML("<html><body><div id='root'></div></body></html>");
  vi.stubGlobal("window", dom.window);
  vi.stubGlobal("document", dom.document);
  vi.stubGlobal("location", new URL("https://app.example/"));
  const stored = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
    removeItem: (key: string) => stored.delete(key),
  });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("innerWidth", phone ? 390 : 1360);
  vi.stubGlobal("matchMedia", (media: string) => ({
    media, matches: (phone && media === "(max-width:760px)") || media === "(prefers-reduced-motion: reduce)", addEventListener() {}, removeEventListener() {},
  }));
  vi.stubGlobal("getComputedStyle", (element: HTMLElement) => element.style);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) => setTimeout(() => fn(performance.now()), 0));
  vi.stubGlobal("cancelAnimationFrame", clearTimeout);
  for (const name of ["HTMLElement", "Element", "HTMLButtonElement", "HTMLInputElement", "HTMLIFrameElement", "MutationObserver", "Node", "Event"] as const) {
    vi.stubGlobal(name, dom.window[name]);
  }
  Object.defineProperties(dom.HTMLElement.prototype, {
    getClientRects: { configurable: true, value(this: HTMLElement) { return this.closest("dialog:not([open])") ? [] : [{}]; } },
    showModal: { configurable: true, value(this: HTMLElement) { this.setAttribute("open", ""); } },
    close: { configurable: true, value(this: HTMLElement) { this.removeAttribute("open"); } },
    open: { configurable: true, get(this: HTMLElement) { return this.hasAttribute("open"); } },
  });
  vi.spyOn(Capacitor, "getPlatform").mockReturnValue(phone ? "android" : "web");
  const [{ Workspace }, { HubConnection }, { ClientCache, defaultPreferences }, { setLocale }] = await Promise.all([
    import("../src/App.js"), import("../src/connection.js"), import("../src/storage.js"), import("../src/i18n.js"),
  ]);
  setLocale("zh");
  cache = new ClientCache(`workbench-back-${crypto.randomUUID()}`);
  await cache.saveIdentity(identity);
  await cache.savePreferences({ ...defaultPreferences, locale: "zh", sidebarLayout: "recent" });
  await cache.saveConversations([{ ...chat, botIds: [] }]);
  await cache.saveDraft(chat.id, "Unsent chat draft");
  await cache.saveWorkbenchMarkdown(scope, -1, note);
  await cache.saveWorkbench(scope, -1, { ...emptyWorkbench(), closed: [{ kind: "markdown", id: note.id, title: "Example note" }] });
  const connection = new HubConnection(identity, cache);
  vi.spyOn(connection, "resume").mockImplementation(() => {});
  connection.state = { ...connection.state, user: { id: chat.ownerId, name: "Owner", role: "owner" } };
  root = createRoot(document.getElementById("root")!);
  await act(async () => root!.render(createElement(Workspace, { connection, forget: async () => {} })));
}

const button = (label: string, within: ParentNode = document) => [...within.querySelectorAll("button")]
  .find(node => node.getAttribute("aria-label") === label || node.textContent?.trim() === label);
async function press(label: string, within?: ParentNode) {
  const node = button(label, within);
  expect(node, label).toBeDefined();
  await act(async () => node!.click());
}
async function back(expected = true) {
  await act(async () => expect(dispatchNativeBack()).toBe(expected));
}
async function loaded<T>(read: () => T): Promise<NonNullable<T>> {
  const deadline = Date.now() + 5000;
  let result = read();
  while (result == null && Date.now() < deadline) {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 25)); });
    result = read();
  }
  expect(result).toBeDefined();
  expect(result).not.toBeNull();
  return result!;
}
const panel = () => document.querySelector<HTMLElement>("aside.workbench:not([hidden])");
const chatIsOpen = () => !!document.querySelector(".app-shell.mobile-chat-open");
const draft = () => document.querySelector("textarea")?.value;

it("dismisses the Workbench dialog, menu and phone panel one at a time and preserves chat and data", async () => {
  await mount(true);
  await loaded(() => button(chat.title));
  await press(chat.title);
  await loaded(() => draft() || undefined);
  expect(draft()).toBe("Unsent chat draft");
  const header = document.querySelector(".conversation-header")!;
  const open = async () => {
    await press("更多聊天操作", header);
    await press("工作台", document.querySelector("dialog[aria-label='聊天操作']")!);
    await loaded(panel);
  };
  await open();
  await back();
  expect(panel()).toBeNull();
  expect(chatIsOpen()).toBe(true);
  expect(header.textContent).toContain(chat.title);
  expect(draft()).toBe("Unsent chat draft");
  await back();
  expect(chatIsOpen()).toBe(false);
  await press(chat.title);
  expect(panel()).toBeNull();
  expect(draft()).toBe("Unsent chat draft");
  await open();

  await press("全部标签和已关闭内容", panel()!);
  await press("删除这篇笔记：Example note", panel()!);
  expect(panel()!.querySelector(".workbench-dialog[open]")).not.toBeNull();
  await back();
  expect(panel()!.querySelector(".workbench-dialog[open]")).toBeNull();
  expect(await cache!.readWorkbenchMarkdown(scope, note.id)).toEqual(note);

  await press("全部标签和已关闭内容", panel()!);
  expect(panel()!.querySelector(".workbench-menu")).not.toBeNull();
  await back();
  expect(panel()!.querySelector(".workbench-menu")).toBeNull();

  await press("全部标签和已关闭内容", panel()!);
  expect(button("删除这篇笔记：Example note", panel()!)).toBeDefined();
  await back();
  await press("返回聊天", panel()!);
  expect(panel()).toBeNull();
  expect(chatIsOpen()).toBe(true);
  expect(draft()).toBe("Unsent chat draft");
}, 20_000);

it("leaves the desktop Workbench open on the native back event", async () => {
  await mount(false);
  await loaded(() => button("侧边栏"));
  await press("侧边栏");
  await loaded(panel);
  await back(false);
  expect(panel()).not.toBeNull();
}, 20_000);
