import type { PluginAgentEventFrame, PluginAgentState, PluginAgentToolDefinition } from "../../src/client-protocol/plugin-agent.js";
import type { HubConnection } from "./connection.js";
import type { PluginAgentBridgeAdapter } from "./plugin-sandbox-runtime.js";

type Registration = {
  tools: PluginAgentToolDefinition[];
  state?: PluginAgentState | null;
  hostClientId?: string;
  stateRevision: number;
  retry?: ReturnType<typeof setTimeout>;
};

/** One sandbox on one Host, conversation and tab. Hiding it suspends Host
 * access while keeping the frame and its registrations available on return. */
export function createPluginAgentBridge(options: {
  connection: Pick<HubConnection, "pluginAgentAttach" | "pluginAgentDetach" | "pluginAgentRequest">;
  pluginId: string;
  title: () => string;
  conversationId: string;
  windowId: string;
  tabId: string;
  isCurrent: () => boolean;
  onEvent: (clientId: string, event: Pick<PluginAgentEventFrame, "event" | "data">) => void;
}): PluginAgentBridgeAdapter & { setVisible(visible: boolean): void; dispose(): void } {
  const { connection, pluginId, title, conversationId, windowId, tabId, isCurrent, onEvent } = options;
  const clients = new Map<string, Registration>();
  let visible = false;
  const active = () => visible && isCurrent();
  const detach = (registration: Registration) => {
    clearTimeout(registration.retry);
    const id = registration.hostClientId;
    registration.hostClientId = undefined;
    return id ? connection.pluginAgentDetach(id, true) : Promise.resolve(true);
  };

  async function attach(clientId: string, registration: Registration, retry = -1) {
    // Local IDs belong to the iframe. Each Host attachment gets a separate
    // ID so a delayed attach, callback, or revoke cannot affect its successor.
    const hostClientId = `pa_${crypto.randomUUID()}`;
    registration.hostClientId = hostClientId;
    const ownsAttachment = () => clients.get(clientId) === registration && registration.hostClientId === hostClientId;
    try {
      const result = await connection.pluginAgentAttach({
        pluginId, pluginTitle: title(), conversationId, windowId, tabId, clientId: hostClientId,
        tools: registration.tools, state: registration.state,
        onEvent: (event) => {
          if (!ownsAttachment() || !active()) return;
          if (event.event === "closed") clients.delete(clientId);
          onEvent(clientId, event);
        },
      });
      if (!ownsAttachment() || !active()) throw new Error("plugin_agent_offline");
      return {
        connected: true, protocolVersion: result.protocolVersion, pluginId: result.pluginId,
        conversationId: result.conversationId, tabId: result.tabId,
      };
    } catch (error) {
      if (ownsAttachment()) {
        registration.hostClientId = undefined;
        const transient = error instanceof TypeError || (error instanceof Error && error.message === "plugin_agent_offline");
        if (retry >= 0 && retry < 5 && transient && active()) {
          registration.retry = setTimeout(() => {
            if (active() && clients.get(clientId) === registration && !registration.hostClientId) {
              void attach(clientId, registration, retry + 1).catch(() => undefined);
            }
          }, 500 * 2 ** retry);
        } else {
          clients.delete(clientId);
          if (isCurrent()) onEvent(clientId, { event: "closed" });
        }
      }
      void connection.pluginAgentDetach(hostClientId, true).catch(() => undefined);
      throw error;
    }
  }

  function requireClient(clientId: string) {
    const registration = clients.get(clientId);
    const hostClientId = registration?.hostClientId;
    if (!active() || !registration || !hostClientId) throw new Error("plugin_agent_offline");
    return { registration, hostClientId };
  }

  async function request(hostClientId: string, operation: "state" | "activate" | "result", body?: unknown) {
    const response = await connection.pluginAgentRequest(hostClientId, operation, {
      method: "POST",
      ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
    });
    return response.ok;
  }

  return {
    async connect(clientId, tools, state) {
      if (!active()) throw new Error("plugin_agent_offline");
      if (clients.has(clientId)) throw new Error("plugin_agent_already_attached");
      const registration = { tools, state, stateRevision: 0 };
      clients.set(clientId, registration);
      return attach(clientId, registration);
    },
    async disconnect(clientId) {
      const registration = clients.get(clientId);
      if (!registration) return false;
      clients.delete(clientId);
      return detach(registration);
    },
    async sendState(clientId, state) {
      const { registration, hostClientId } = requireClient(clientId);
      const revision = ++registration.stateRevision;
      const ok = await request(hostClientId, "state", { state });
      if (ok && registration.stateRevision === revision && registration.hostClientId === hostClientId) registration.state = state;
      return ok;
    },
    async activate(clientId) {
      return request(requireClient(clientId).hostClientId, "activate");
    },
    async sendResult(clientId, requestId, payload) {
      return request(requireClient(clientId).hostClientId, "result", { requestId, ...payload });
    },
    setVisible(next) {
      if (visible === next) return;
      visible = next;
      if (visible) {
        for (const [clientId, registration] of clients) void attach(clientId, registration, 0).catch(() => undefined);
      } else {
        for (const registration of clients.values()) void detach(registration).catch(() => undefined);
      }
    },
    dispose() {
      visible = false;
      const registrations = [...clients.values()];
      clients.clear();
      for (const registration of registrations) void detach(registration).catch(() => undefined);
    },
  };
}
