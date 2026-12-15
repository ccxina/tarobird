import { act, createElement, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ConversationWorkspace } from "../src/ConversationWorkspace.js";
import type { Message } from "../../src/client-protocol/index.js";
import type { HubConnection } from "../src/connection.js";
import { ResourcesTriggerButton } from "../src/ResourcesPanel.js";
import { setLocale } from "../src/i18n.js";
import { HubHttpError } from "../src/http-error.js";

vi.mock("@capacitor/core", () => ({ Capacitor: { isNativePlatform: () => false, getPlatform: () => "web" } }));
vi.mock("../src/workbench-library.js", () => ({ listWorkbenchLibrary: async () => ({ entries: [] }) }));

const baseline = Date.parse("2026-11-28T10:00:00Z");
const noop = () => {};
let root: Root;
let container: HTMLElement;
let visibility: { hidden: boolean };

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(baseline);
  const dom = parseHTML("<html><body><div id='root'></div></body></html>");
  visibility = { hidden: false };
  Object.defineProperty(dom.document, "hidden", { get: () => visibility.hidden });
  Object.defineProperty(dom.document, "visibilityState", { get: () => visibility.hidden ? "hidden" : "visible" });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", dom.window);
  vi.stubGlobal("document", dom.document);
  vi.stubGlobal("Node", dom.Node);
  vi.stubGlobal("HTMLElement", dom.HTMLElement);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  setLocale("zh");
  container = document.getElementById("root")!;
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function connection(extra = {}, state = {}) {
  return {
    subscribe: () => noop,
    state: { status: "online", user: { id: "member_example", role: "member" }, ...state },
    isReadOnly: false,
    identity: { hubPublicKey: "synthetic-host" },
    http: vi.fn().mockResolvedValue({ items: [], nextCursor: null }),
    ...extra,
  } as unknown as HubConnection;
}

type WorkspaceProps = ComponentProps<typeof ConversationWorkspace>;
function workspace(conn: HubConnection, options: Partial<WorkspaceProps> = {}) {
  return createElement(ConversationWorkspace, {
    id: "workspace",
    connection: conn,
    conversation: { id: "example", type: "direct", botIds: ["bot_example"] } as WorkspaceProps["conversation"],
    bots: [{ id: "bot_example", name: "Example Bot", engine: "codex", online: 1 }] as WorkspaceProps["bots"],
    botLabels: new Map(),
    hostName: "Example Host",
    connectionSummary: "5ms",
    streamingBots: [],
    messages: [],
    comms: undefined,
    commsLoading: false,
    onRefreshComms: noop,
    onClose: noop,
    onJumpConversation: noop,
    onLocateMessage: noop,
    onOpenAllFiles: noop,
    onOpenWorkbenchFile: noop,
    ...options,
  });
}

const attachment = (name: string, mime: string) => ({
  attachmentId: "file_example", messageId: "msg_example", conversationId: "example",
  conversationTitle: "Example", name, mime, size: 10, authorId: "user_example",
  authorType: "user", authorName: "Example User", createdAt: baseline,
});

it.each(["owner", "member"] as const)("retains and dates a failed resource sample for the %s role", async role => {
  const sample = { sampledAt: baseline, summary: { totalCpuPercent: 7, totalMemoryBytes: 128 * 1024 ** 2 } };
  const request = vi.fn()
    .mockResolvedValueOnce(sample)
    .mockRejectedValueOnce(new HubHttpError(503, "host_resources_timeout"))
    .mockImplementation(async () => ({ ...sample, sampledAt: Date.now(), summary: { ...sample.summary, totalCpuPercent: 23 } }));
  const conn = connection({ hostResources: request }, {
    hostResourcesAvailable: true, user: { id: "example_user", role },
  });
  const trigger = (open: boolean) => createElement(ResourcesTriggerButton, { connection: conn, onOpen: noop, open });
  await act(async () => root.render(trigger(false)));
  expect(request).toHaveBeenCalledTimes(1);
  const button = container.querySelector("button")!;
  const tooltip = () => button.getAttribute("title");
  const description = () => document.getElementById(button.getAttribute("aria-describedby")!)?.textContent;
  expect(tooltip()).toContain("资源管理 · TaroBird 占用 CPU 7.0%，内存 128 MB");
  await act(async () => vi.advanceTimersByTimeAsync(15_000));
  expect(request).toHaveBeenCalledTimes(2);
  expect(tooltip()).toContain("CPU 7.0%，内存 128 MB");
  expect(tooltip()).toMatch(/上次采样于 .*15秒(?:钟)?前/);
  expect(tooltip()).toContain(new Intl.DateTimeFormat("zh-CN", { dateStyle: "short", timeStyle: "medium" }).format(baseline));
  expect(description()).toBe(tooltip());
  expect(button.getAttribute("data-stale")).toBe("true");
  expect(button.querySelector(".resources-footer-metrics")?.textContent).toContain("旧读数");

  await act(async () => root.render(trigger(true)));
  await act(async () => vi.advanceTimersByTimeAsync(30_000));
  expect(request).toHaveBeenCalledTimes(2);
  await act(async () => root.render(trigger(false)));
  expect(request).toHaveBeenCalledTimes(3);
  expect(tooltip()).toContain("CPU 23.0%");
  expect(tooltip()).not.toContain("上次采样");
  expect(button.hasAttribute("data-stale")).toBe(false);
  expect(button.querySelector(".resources-footer-metrics")?.textContent).not.toContain("旧读数");

  visibility.hidden = true;
  await act(async () => vi.advanceTimersByTimeAsync(30_000));
  expect(request).toHaveBeenCalledTimes(3);
  visibility.hidden = false;
  await act(async () => vi.advanceTimersByTimeAsync(15_000));
  expect(request).toHaveBeenCalledTimes(4);
  await act(async () => root.render(null));
  await act(async () => vi.advanceTimersByTimeAsync(30_000));
  expect(request).toHaveBeenCalledTimes(4);
});

it("marks an aged resource sample during polling suspension using the Host clock", async () => {
  const offset = 5 * 60_000;
  const sample = { sampledAt: baseline + offset, summary: { totalCpuPercent: 7, totalMemoryBytes: 128 * 1024 ** 2 } };
  const request = vi.fn().mockResolvedValueOnce(sample).mockResolvedValueOnce(sample)
    .mockImplementation(async () => ({ ...sample, sampledAt: Date.now() + offset }));
  const conn = connection({ hostResources: request }, { hostResourcesAvailable: true, serverTimeOffset: offset });
  const trigger = (open: boolean) => createElement(ResourcesTriggerButton, { connection: conn, onOpen: noop, open });
  await act(async () => root.render(trigger(false)));
  await act(async () => root.render(trigger(true)));
  const button = container.querySelector("button")!;
  await act(async () => vi.advanceTimersByTimeAsync(29_999));
  expect(button.getAttribute("title")).not.toContain("上次采样");
  await act(async () => vi.advanceTimersByTimeAsync(1));
  expect(request).toHaveBeenCalledTimes(1);
  expect(button.getAttribute("title")).toMatch(/上次采样于 .*30秒(?:钟)?前/);
  expect(button.getAttribute("title")).toContain("CPU 7.0%");
  await act(async () => root.render(trigger(false)));
  expect(request).toHaveBeenCalledTimes(2);
  expect(button.getAttribute("title")).toContain("上次采样");
  await act(async () => vi.advanceTimersByTimeAsync(15_000));
  expect(request).toHaveBeenCalledTimes(3);
  expect(button.getAttribute("title")).not.toContain("上次采样");
});

it("shows a loading state until the first file response returns", async () => {
  let provide!: (data: unknown) => void;
  const pending = new Promise(resolve => { provide = resolve; });
  await act(async () => root.render(workspace(connection({ http: () => pending }))));
  expect(container.textContent).toContain("正在读取产物…");
  expect(container.textContent).not.toContain("暂无本轮改动、工作台内容或对话文件。");
  await act(async () => provide({ items: [attachment("Example.png", "image/png")], nextCursor: null }));
  expect(container.textContent).not.toContain("正在读取产物…");
  expect(container.querySelector(".workspace-file-tile-name")?.textContent).toBe("Example.png");
});

it("reports a failed first file read and only shows empty after a successful retry", async () => {
  const http = vi.fn().mockRejectedValueOnce(new Error("fixture failure")).mockResolvedValue({ items: [], nextCursor: null });
  await act(async () => root.render(workspace(connection({ http }))));
  expect(container.textContent).toContain("暂时无法读取产物，请刷新。");
  expect(container.textContent).not.toContain("暂无本轮改动、工作台内容或对话文件。");
  const refresh = container.querySelector('button[aria-label="刷新工作区"]') as HTMLButtonElement;
  await act(async () => refresh.click());
  expect(container.textContent).toContain("暂无本轮改动、工作台内容或对话文件。");
});

it("does not claim a conversation is idle before the first supported queue read", async () => {
  let provide!: (data: unknown) => void;
  const pending = new Promise(resolve => { provide = resolve; });
  const http = (route: string) => route.includes("/queue?") ? pending : Promise.resolve({ items: [], nextCursor: null });
  await act(async () => root.render(workspace(connection({ http }, { promptQueueAvailable: true }))));
  expect(container.textContent).toContain("正在读取任务状态…");
  expect(container.textContent).not.toContain("当前空闲");
  await act(async () => provide({ supported: true, revision: "1", botId: "bot_example", conversationId: "example", items: [],
    capabilities: { reorder: false, edit: false, cancel: false } }));
  expect(container.textContent).toContain("当前空闲");
});

it("uses the same normalized MIME type for each file badge and description", async () => {
  const records = [attachment("scan.heic", "IMAGE/HEIC"), attachment("brief", "application/pdf; charset=binary")];
  const conn = connection({ http: async () => ({ items: records.map((file, i) => ({ ...file, attachmentId: "example_" + i })), nextCursor: null }) });
  await act(async () => root.render(workspace(conn)));
  const tiles = [...container.querySelectorAll(".workspace-file-tile")];
  expect(tiles[0]?.querySelector(".workspace-file-badge")?.textContent).toBe("IMG");
  expect(tiles[0]?.querySelector(".workspace-file-badge")?.classList.contains("is-img")).toBe(true);
  expect(tiles[0]?.querySelector(".workspace-file-tile-meta")?.textContent).toContain("图片");
  expect(tiles[1]?.querySelector(".workspace-file-badge")?.textContent).toBe("PDF");
  expect(tiles[1]?.querySelector(".workspace-file-tile-meta")?.textContent).toContain("PDF 文档");
});

function runMessage(id: string, opts: {
  conversationId?: string;
  phase?: "thinking" | "working" | "answering" | "done";
  detailsUnavailable?: boolean;
  forwardedFrom?: Message["forwardedFrom"];
  runChanges?: { files: number; edits: number; additions: number | null; deletions: number | null; unavailable?: number; childEdits?: number; partial?: boolean };
} = {}) {
  const runId = `run_${id}`;
  const phase = opts.phase ?? "done";
  return {
    id,
    conversationId: opts.conversationId ?? "example",
    authorId: "bot_example",
    authorType: "bot" as const,
    createdAt: baseline,
    version: 1,
    status: phase === "done" ? "complete" as const : "streaming" as const,
    ...(opts.forwardedFrom ? { forwardedFrom: opts.forwardedFrom } : {}),
    blocks: [{
      type: "card" as const,
      title: "Run",
      elements: [{ type: "markdown" as const, text: "done" }],
      extra: {
        nativeRun: {
          version: 1,
          id: runId,
          revision: 1,
          phase,
          startedAt: baseline,
          updatedAt: baseline,
          ...(phase === "done" ? { endedAt: baseline } : {}),
          ...(opts.detailsUnavailable ? { detailsUnavailable: true } : {}),
          count: 1,
          completed: phase === "done" ? 1 : 0,
          failed: 0,
          truncated: false,
        },
        ...(opts.runChanges ? {
          runChanges: {
            v: 1,
            runId,
            revision: 1,
            unavailable: 0,
            partial: false,
            childEdits: 0,
            ...opts.runChanges,
          },
        } : {}),
      },
    }],
  };
}

it("communicates active, unavailable, and child-only run-change states without false positives on read-only turns", async () => {
  const ownerConn = connection({}, { user: { id: "owner", role: "owner" } });

  // Active turn: shows pending notice instead of claiming no changes.
  await act(async () => root.render(workspace(ownerConn, { messages: [runMessage("active_1", { phase: "working" })] })));
  expect(container.textContent).toContain("本轮仍在进行，完成后可查看已确认的修改。");
  expect(container.textContent).not.toContain("暂无本轮改动、工作台内容或对话文件。");

  // Active follow-up turn keeps prior turn's recorded changes visible alongside the pending notice.
  const priorEdit = runMessage("edit_1", { phase: "done", runChanges: { files: 1, edits: 1, additions: 4, deletions: 1 } });
  await act(async () => root.render(workspace(ownerConn, { messages: [priorEdit, runMessage("active_2", { phase: "working" })] })));
  expect(container.textContent).toContain("本轮仍在进行，完成后可查看已确认的修改。");
  expect(container.textContent).toContain("1 个文件已更改");

  // Unrecorded edit receipt: communicates unavailability honestly.
  await act(async () => root.render(workspace(ownerConn, {
    messages: [runMessage("unavail_1", { phase: "done", runChanges: { files: 0, edits: 0, additions: 0, deletions: 0, unavailable: 1 } })],
  })));
  expect(container.textContent).toContain("这轮没有保存可查看的差异，不代表没有修改文件。");
  expect(container.textContent).not.toContain("暂无本轮改动、工作台内容或对话文件。");

  // Unavailable journal details: communicates unavailability honestly.
  await act(async () => root.render(workspace(ownerConn, {
    messages: [runMessage("details_unavail", { phase: "done", detailsUnavailable: true })],
  })));
  expect(container.textContent).toContain("本轮修改记录暂不可用，无法汇总改动。");

  // Child-only edits: communicates that edits live in child tasks.
  await act(async () => root.render(workspace(ownerConn, {
    messages: [runMessage("child_only", { phase: "done", runChanges: { files: 0, edits: 0, additions: 0, deletions: 0, childEdits: 2 } })],
  })));
  expect(container.textContent).toContain("子任务的修改另见运行过程，未混入本轮统计。");

  // Completed read-only turn: keeps empty state cleanly (no false positive).
  await act(async () => root.render(workspace(ownerConn, {
    messages: [runMessage("readonly_1", { phase: "done", runChanges: { files: 0, edits: 0, additions: 0, deletions: 0 } })],
  })));
  expect(container.textContent).toContain("暂无本轮改动、工作台内容或对话文件。");
  expect(container.textContent).not.toContain("本轮仍在进行");
  expect(container.textContent).not.toContain("这轮没有保存可查看的差异");
});

it("waits for message history before reporting empty and excludes forwarded or cross-conversation diff cards", async () => {
  const ownerConn = connection({}, { user: { id: "owner", role: "owner" } });
  await act(async () => root.render(workspace(ownerConn, { messages: [], messagesReady: false })));
  expect(container.textContent).toContain("正在读取产物…");
  expect(container.textContent).not.toContain("暂无本轮改动、工作台内容或对话文件。");

  const foreign = runMessage("foreign_1", { conversationId: "other_conv", phase: "done", runChanges: { files: 3, edits: 3, additions: 10, deletions: 2 } });
  const forwarded = runMessage("fwd_1", {
    forwardedFrom: { conversationId: "other_conv", messageId: "orig_1", conversationTitle: "Original", authorName: "Author", createdAt: 1 },
    phase: "done",
    runChanges: { files: 2, edits: 2, additions: 8, deletions: 1 },
  });
  await act(async () => root.render(workspace(ownerConn, { messages: [foreign, forwarded], messagesReady: true })));
  expect(container.textContent).toContain("暂无本轮改动、工作台内容或对话文件。");
  expect(container.textContent).not.toContain("个文件已更改");
});
