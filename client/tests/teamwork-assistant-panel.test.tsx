import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "../src/i18n.js";
import {
  TeamworkAssistantPanel,
  type TeamworkAssistantMessage,
  type TeamworkAssistantOption,
  type TeamworkAssistantPanelProps,
} from "../src/teamwork/TeamworkAssistantPanel.js";

const OPTIONS: TeamworkAssistantOption[] = [
  {
    key: "host_a:bot_codex",
    hostName: "Studio Host",
    hostPublicKey: "pk_studio_host_0001",
    botId: "bot_codex",
    botName: "Planner Bot",
  },
];

function makeProps(overrides: Partial<TeamworkAssistantPanelProps> = {}): TeamworkAssistantPanelProps {
  return {
    options: OPTIONS,
    selectedKey: OPTIONS[0]!.key,
    onSelect: () => {},
    renderAvatar: () => null,
    onSubmit: async () => true,
    messages: [],
    disabled: false,
    busy: false,
    status: "",
    error: "",
    defaultCollapsed: false,
    ...overrides,
  };
}

describe("TeamworkAssistantPanel ResizeObserver scheduling and collapsed launcher cue", () => {
  let root: Root | undefined;
  let container: HTMLElement | undefined;
  let roCallbacks: Array<() => void> = [];
  let roDisconnects = 0;
  let rafQueue: Map<number, FrameRequestCallback>;
  let nextRafId = 1;
  let canceledRafIds: number[] = [];

  beforeEach(() => {
    setLocale("zh");
    roCallbacks = [];
    roDisconnects = 0;
    rafQueue = new Map();
    nextRafId = 1;
    canceledRafIds = [];

    const dom = parseHTML("<!doctype html><html><body><div id='stage'><div id='root'></div></div></body></html>");
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("window", dom.window);
    vi.stubGlobal("document", dom.document);
    vi.stubGlobal("HTMLElement", dom.HTMLElement);
    vi.stubGlobal("Node", dom.Node);
    vi.stubGlobal("getComputedStyle", () => ({
      maxHeight: "none",
      paddingTop: "12px",
      paddingBottom: "12px",
      borderTopWidth: "1px",
      borderBottomWidth: "1px",
      rowGap: "8px",
      gap: "8px",
      position: "static",
    }));
    vi.stubGlobal("ResizeObserver", class {
      private cb: () => void;
      constructor(cb: () => void) {
        this.cb = cb;
        roCallbacks.push(cb);
      }
      observe() {}
      unobserve() {}
      disconnect() {
        roDisconnects += 1;
      }
    });
    vi.stubGlobal("MutationObserver", class {
      observe() {}
      disconnect() {}
    });
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      const id = nextRafId++;
      rafQueue.set(id, cb);
      return id;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => {
      canceledRafIds.push(id);
      rafQueue.delete(id);
    });
    dom.window.requestAnimationFrame = globalThis.requestAnimationFrame;
    dom.window.cancelAnimationFrame = globalThis.cancelAnimationFrame;

    container = dom.document.getElementById("root") as HTMLElement;
    root = createRoot(container);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root!.unmount();
      });
      root = undefined;
    }
    setLocale("zh");
    vi.unstubAllGlobals();
  });

  it("coalesces ResizeObserver notifications into a single requestAnimationFrame and cancels pending rAF on cleanup", async () => {
    await act(async () => {
      root!.render(createElement(TeamworkAssistantPanel, makeProps({ defaultCollapsed: false })));
    });
    expect(roCallbacks.length).toBe(1);
    const textarea = container!.querySelector("textarea") as HTMLTextAreaElement;
    expect(textarea).toBeTruthy();

    // Clear height written by initial layout effect so we can detect synchronous vs deferred writes.
    textarea.style.height = "";
    Object.defineProperty(textarea, "scrollHeight", { value: 96, configurable: true });

    // Fire ResizeObserver 4 times synchronously within the same frame.
    roCallbacks[0]!();
    roCallbacks[0]!();
    roCallbacks[0]!();
    roCallbacks[0]!();

    // Must NOT mutate textarea height synchronously inside the ResizeObserver callback!
    expect(textarea.style.height).toBe("");
    // Must coalesce all 4 notifications into a single pending rAF.
    expect(rafQueue.size).toBe(1);

    // Flush the single scheduled frame -> height syncs cleanly.
    const [[pendingId, flush]] = Array.from(rafQueue.entries());
    rafQueue.delete(pendingId);
    await act(async () => {
      flush(16);
    });
    expect(textarea.style.height).toBe("96px");

    // Schedule another resize notification, then unmount before it fires -> must cancel rAF & disconnect observer.
    roCallbacks[0]!();
    expect(rafQueue.size).toBe(1);
    const [unflushedId] = Array.from(rafQueue.keys());
    await act(async () => {
      root!.unmount();
      root = undefined;
    });
    expect(canceledRafIds).toContain(unflushedId);
    expect(roDisconnects).toBeGreaterThanOrEqual(1);
  });

  it("shows a warm cue and localized aria-label when a Bot question arrives while collapsed, and clears it on expand", async () => {
    const userMsg: TeamworkAssistantMessage = {
      id: "m_user_1",
      role: "user",
      text: "请帮我梳理流程",
      at: 1_700_000_000_000,
    };
    const question1: TeamworkAssistantMessage = {
      id: "m_bot_q1",
      role: "assistant",
      text: "请问审查回路最多允许几轮打回？",
      at: 1_700_000_001_000,
    };
    const question2: TeamworkAssistantMessage = {
      id: "m_bot_q2",
      role: "assistant",
      text: "发布节点是否需要复用原会话？",
      at: 1_700_000_002_000,
    };

    await act(async () => {
      root!.render(createElement(TeamworkAssistantPanel, makeProps({
        defaultCollapsed: true,
        messages: [userMsg],
        busy: true,
      })));
    });

    const getLauncher = () => container!.querySelector(".teamwork-assistant-launcher") as HTMLButtonElement | null;
    expect(getLauncher()?.getAttribute("aria-label")).toBe("展开编辑助手，处理中");
    expect(container!.querySelector(".teamwork-assistant-launcher-cue")).toBeNull();

    // Bot clarifying question arrives while collapsed.
    await act(async () => {
      root!.render(createElement(TeamworkAssistantPanel, makeProps({
        defaultCollapsed: true,
        messages: [userMsg, question1],
        busy: false,
      })));
    });

    const launcher1 = getLauncher()!;
    expect(launcher1.classList.contains("has-unread-question")).toBe(true);
    expect(launcher1.getAttribute("data-launcher-cue")).toBe("question");
    expect(launcher1.getAttribute("aria-label")).toBe("展开编辑助手，Bot 有新提问待回复");
    expect(container!.querySelector(".teamwork-assistant-launcher-cue.is-question")?.textContent).toBe("待回复");
    expect(container!.querySelector('[role="status"]')?.textContent).toBe("Bot 有新提问待回复");

    // Second unread Bot question arrives while still collapsed -> count shown.
    await act(async () => {
      root!.render(createElement(TeamworkAssistantPanel, makeProps({
        defaultCollapsed: true,
        messages: [userMsg, question1, question2],
        busy: false,
      })));
    });
    expect(container!.querySelector(".teamwork-assistant-launcher-cue.is-question")?.textContent).toBe("待回复 · 2");
    expect(getLauncher()?.getAttribute("aria-label")).toBe("展开编辑助手，Bot 有 2 条新提问待回复");

    // Expanding clears the cue; collapsing again keeps it cleared.
    await act(async () => {
      getLauncher()!.click();
    });
    expect(getLauncher()).toBeNull();
    const collapseBtn = container!.querySelector(".teamwork-assistant-icon-btn") as HTMLButtonElement;
    expect(collapseBtn).toBeTruthy();
    await act(async () => {
      collapseBtn.click();
    });

    const launcherAfter = getLauncher()!;
    expect(launcherAfter.classList.contains("has-unread-question")).toBe(false);
    expect(launcherAfter.getAttribute("data-launcher-cue")).toBeNull();
    expect(launcherAfter.getAttribute("aria-label")).toBe("展开编辑助手");
    expect(container!.querySelector(".teamwork-assistant-launcher-cue")).toBeNull();
  });

  it("localizes the collapsed question cue and aria-label in en and ja, and clears if thread resets", async () => {
    const question: TeamworkAssistantMessage = {
      id: "m_bot_q_i18n",
      role: "assistant",
      text: "Which branch should be reviewed?",
      at: 1_700_000_005_000,
    };

    for (const [lang, expectedBadge, expectedAria] of [
      ["en", "Needs reply", "Expand edit assistant, new Bot question awaiting reply"],
      ["ja", "返信待ち", "編集アシスタントを展開、Bot から新しい質問があり返信待ちです"],
    ] as const) {
      await act(async () => {
        setLocale(lang);
        root!.render(createElement(TeamworkAssistantPanel, makeProps({
          defaultCollapsed: true,
          messages: [],
        })));
      });
      await act(async () => {
        root!.render(createElement(TeamworkAssistantPanel, makeProps({
          defaultCollapsed: true,
          messages: [question],
        })));
      });
      const launcher = container!.querySelector(".teamwork-assistant-launcher") as HTMLButtonElement;
      expect(launcher.getAttribute("aria-label")).toBe(expectedAria);
      expect(container!.querySelector(".teamwork-assistant-launcher-cue.is-question")?.textContent).toBe(expectedBadge);

      // Resetting the thread while collapsed clears the cue cleanly.
      await act(async () => {
        root!.render(createElement(TeamworkAssistantPanel, makeProps({
          defaultCollapsed: true,
          messages: [],
        })));
      });
      expect(container!.querySelector(".teamwork-assistant-launcher-cue")).toBeNull();
    }
  });

  it("shows an applied cue when a canvas patch finishes while collapsed and clears it on expand", async () => {
    const appliedMsg: TeamworkAssistantMessage = {
      id: "m_bot_applied",
      role: "assistant",
      text: "已应用画布修改：新增 2 个节点",
      applied: true,
      at: 1_700_000_010_000,
    };
    await act(async () => {
      root!.render(createElement(TeamworkAssistantPanel, makeProps({
        defaultCollapsed: true,
        messages: [],
        busy: true,
      })));
    });
    await act(async () => {
      root!.render(createElement(TeamworkAssistantPanel, makeProps({
        defaultCollapsed: true,
        messages: [appliedMsg],
        busy: false,
        status: "画布修改已保存。",
      })));
    });
    const launcher = container!.querySelector(".teamwork-assistant-launcher") as HTMLButtonElement;
    expect(launcher.getAttribute("data-launcher-cue")).toBe("applied");
    expect(launcher.getAttribute("aria-label")).toBe("展开编辑助手，画布修改已应用");
    expect(container!.querySelector(".teamwork-assistant-launcher-cue.is-applied")?.textContent).toBe("已更新");
  });
});
