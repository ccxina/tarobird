import { describe, expect, it, vi } from "vitest";
import { createPluginAgentBridge } from "../client/src/plugin-agent-bridge.js";
import type { HubConnection } from "../client/src/connection.js";

type Attachment = Parameters<HubConnection["pluginAgentAttach"]>[0];
const tools = [{ name: "fixture.inspect", description: "Read fixture state", inputSchema: { type: "object" } }];
const receipt = ({ pluginId, conversationId, clientId, tabId }: Attachment) => ({ protocolVersion: 1, pluginId, conversationId, clientId, tabId });

function host() {
  return {
    pluginAgentAttach: vi.fn(async (input: Attachment) => receipt(input)),
    pluginAgentDetach: vi.fn(async (_clientId: string, _revoke?: boolean) => true),
    pluginAgentRequest: vi.fn(async () => new Response(null, { status: 200 })),
  };
}

function bind(connection: ReturnType<typeof host>, conversationId: string, windowId: string, tabId: string) {
  const onEvent = vi.fn();
  const bridge = createPluginAgentBridge({
    connection, conversationId, windowId, tabId, onEvent, pluginId: "example.fixture", title: () => "Fixture", isCurrent: () => true,
  });
  bridge.setVisible(true);
  return { bridge, onEvent };
}

describe("Sandbox live plugin bindings", () => {
  it("suspends a hidden Workbench tab and reconnects its existing registration with the latest state", async () => {
    const connection = host();
    const { bridge, onEvent } = bind(connection, "chat_one", "window_one", "tab_one");
    await bridge.connect("plugin_client", tools, { frame: 1 });
    await bridge.sendState("plugin_client", { frame: 80 });
    const [first] = connection.pluginAgentAttach.mock.calls[0]!;
    bridge.setVisible(false);
    expect(connection.pluginAgentDetach).toHaveBeenCalledWith(first.clientId, true);
    await expect(bridge.sendState("plugin_client", { frame: 81 })).rejects.toThrow("plugin_agent_offline");
    first.onEvent({ v: 1, type: "plugin.agent.event", clientId: first.clientId, event: "tool_call" });
    expect(onEvent).not.toHaveBeenCalled();

    bridge.setVisible(true);
    const [resumed] = connection.pluginAgentAttach.mock.calls[1]!;
    expect(resumed).toMatchObject({ conversationId: "chat_one", windowId: "window_one", tabId: "tab_one", state: { frame: 80 } });
    expect(resumed.clientId).not.toBe(first.clientId);
    resumed.onEvent({ v: 1, type: "plugin.agent.event", clientId: resumed.clientId, event: "hello" });
    expect(onEvent).toHaveBeenCalledWith("plugin_client", expect.objectContaining({ event: "hello" }));
    bridge.dispose();
    expect(connection.pluginAgentDetach).toHaveBeenCalledWith(resumed.clientId, true);
  });

  it("resumes a retained tab after a transient reconnect error without losing its tools", async () => {
    vi.useFakeTimers();
    const connection = host();
    const { bridge, onEvent } = bind(connection, "chat_one", "window_one", "tab_one");
    try {
      await bridge.connect("guest", tools);
      bridge.setVisible(false);
      connection.pluginAgentAttach.mockRejectedValueOnce(new Error("plugin_agent_offline"));
      bridge.setVisible(true);
      await vi.advanceTimersByTimeAsync(501);
      expect(connection.pluginAgentAttach).toHaveBeenCalledTimes(3);
      expect(onEvent).not.toHaveBeenCalled();
      await expect(bridge.activate("guest")).resolves.toBe(true);
    } finally { bridge.dispose(); vi.useRealTimers(); }
  });

  it("forgets an explicit disconnect while hidden so the tab does not reconnect", async () => {
    const connection = host();
    const { bridge } = bind(connection, "chat_one", "window_one", "tab_one");
    await bridge.connect("plugin_client", tools);
    bridge.setVisible(false);
    await expect(bridge.disconnect("plugin_client")).resolves.toBe(true);
    bridge.setVisible(true);
    expect(connection.pluginAgentAttach).toHaveBeenCalledTimes(1);
    expect(connection.pluginAgentDetach).toHaveBeenCalledTimes(1);
    await expect(bridge.activate("plugin_client")).rejects.toThrow("plugin_agent_offline");
  });

  it("discards a side-panel attach still in flight when the selected Host or conversation changes", async () => {
    const oldHost = host(), newHost = host();
    let finishOld!: (value: ReturnType<typeof receipt>) => void;
    oldHost.pluginAgentAttach.mockImplementationOnce(() => new Promise((resolve) => { finishOld = resolve; }));
    const old = bind(oldHost, "chat_one", "side_panel", "side_one");
    const late = old.bridge.connect("same_plugin_client", tools);
    const [stale] = oldHost.pluginAgentAttach.mock.calls[0]!;
    old.bridge.dispose();
    const current = bind(newHost, "chat_two", "side_panel", "side_two");
    await expect(current.bridge.connect("same_plugin_client", tools)).resolves.toMatchObject({ conversationId: "chat_two" });
    const [fresh] = newHost.pluginAgentAttach.mock.calls[0]!;
    finishOld(receipt(stale));
    await expect(late).rejects.toThrow("plugin_agent_offline");
    stale.onEvent({ v: 1, type: "plugin.agent.event", clientId: stale.clientId, event: "tool_call" });
    expect(old.onEvent).not.toHaveBeenCalled();
    expect(current.onEvent).not.toHaveBeenCalled();
    expect(oldHost.pluginAgentDetach).toHaveBeenCalledWith(stale.clientId, true);
    expect(newHost.pluginAgentDetach).not.toHaveBeenCalled();
    await current.bridge.sendState("same_plugin_client", { frame: 2 });
    expect(newHost.pluginAgentRequest).toHaveBeenCalledWith(fresh.clientId, "state", expect.anything());
    expect(oldHost.pluginAgentRequest).not.toHaveBeenCalled();
    current.bridge.dispose();
  });
});
