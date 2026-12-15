import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import {
  PLUGIN_AGENT_HOST_CAPABILITY,
  PLUGIN_AGENT_PROTOCOL_VERSION,
  pluginAgentToolsListSchema,
  type PluginAgentToolDefinition,
} from "../src/client-protocol/plugin-agent.js";
import {
  PLUGIN_HOST_PROTOCOL,
  catalogV1CapabilitySchema,
  pluginCapabilitySchema,
  pluginManifestSchema,
} from "../src/client-protocol/plugins.js";
import { handlePluginHostMessage } from "../client/src/plugin-sandbox-runtime.js";
import { createPluginBotBridge, type BotBridgeTurnSnapshot } from "../client/src/plugin-bot-bridge.js";
import type { HubConnection } from "../client/src/connection.js";
import type { ClientFrame } from "../src/client-protocol/index.js";
import { createAppPlatformTools } from "../src/gateway/app-tools.js";
import { GatewayChannel } from "../src/gateway/channel.js";
import { GatewayReceipts } from "../src/gateway/receipts.js";
import { attachGateway } from "../src/gateway/service.js";
import { GatewayTransport } from "../src/gateway/transport.js";
import { deviceProof } from "../src/hub/auth.js";
import { HubServer } from "../src/hub/server.js";
import { createCoreServiceRuntime } from "../src/core/runtime.js";

const ARCADE_TOOLS: PluginAgentToolDefinition[] = [
  {
    name: "arcade.live_state",
    description: "Inspect live ROM, 1P/2P coordinates, HP, enemies and active Bot2pProfile.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  {
    name: "arcade.profile_apply",
    description: "Hot-load and persist a Bot2pProfile JSON directly into the running WASM 2P engine.",
    inputSchema: {
      type: "object",
      properties: { profile: { type: "object" } },
      required: ["profile"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
];

describe("plugin.agent manifest & sandbox runtime capability gating", () => {
  it("accepts plugin.agent in pluginCapabilitySchema while keeping catalog v1 schema backward compatible", () => {
    expect(pluginCapabilitySchema.safeParse("plugin.agent").success).toBe(true);
    expect(catalogV1CapabilitySchema.safeParse("plugin.agent").success).toBe(false);
    const manifest = pluginManifestSchema.parse({
      schemaVersion: 1,
      id: "tarobird.arcade",
      name: "TaroBird Arcade",
      version: "0.8.0",
      description: "Live WASM arcade cabinet with Bot 2P co-op.",
      source: { repository: "cloveric/tarobird-arcade", commit: "0123456789abcdef" },
      artifact: { sha256: "a".repeat(64), sizeBytes: 12345 },
      entry: "index.html",
      platforms: ["desktop"],
      contributions: [{ kind: "side-panel", id: "arcade", title: "Arcade" }],
      domains: [],
      capabilities: ["runtime.wasm", "bot.bridge", "plugin.agent"],
      official: false,
    });
    expect(manifest.capabilities).toContain("plugin.agent");
    expect(pluginAgentToolsListSchema.safeParse([ARCADE_TOOLS[0], ARCADE_TOOLS[0]]).success).toBe(false);
    expect(pluginAgentToolsListSchema.safeParse([{ name: "Bad Name!", description: "nope", inputSchema: {} }]).success).toBe(false);
  });

  it("gates plugin.agent.* strictly on capability grant without requiring officialBundledCanvas", async () => {
    const store = new Map<string, string>();
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
      removeItem: (k: string) => { store.delete(k); },
    };
    const connect = vi.fn(async () => ({ connected: true, protocolVersion: 1, pluginId: "tarobird.arcade", conversationId: "chat_1", tabId: "tab_1" }));
    const sendState = vi.fn(async () => true);
    const activate = vi.fn(async () => true);
    const sendResult = vi.fn(async () => true);
    const disconnect = vi.fn(async () => true);
    const baseCtx = {
      pluginId: "tarobird.arcade",
      officialBundledCanvas: false,
      grantedCapabilities: ["runtime.wasm"] as const,
      theme: "dark" as const,
      locale: "zh",
      storage,
      pluginAgent: { connect, disconnect, sendState, activate, sendResult },
    };

    // Denied without explicit plugin.agent grant
    expect(await handlePluginHostMessage(
      { protocol: PLUGIN_HOST_PROTOCOL, id: "p1", method: "plugin.agent.connect", clientId: "arc_1", tools: ARCADE_TOOLS },
      baseCtx,
    )).toMatchObject({ ok: false, error: "capability_denied" });
    expect(connect).not.toHaveBeenCalled();

    // Non-canvas plugin with plugin.agent granted succeeds while canvas.* stays denied
    const grantedCtx = { ...baseCtx, grantedCapabilities: ["runtime.wasm", "plugin.agent"] as const };
    expect(await handlePluginHostMessage(
      { protocol: PLUGIN_HOST_PROTOCOL, id: "c1", method: "canvas.agent.connect", clientId: "arc_1" },
      grantedCtx,
    )).toMatchObject({ ok: false, error: "capability_denied" });
    expect(await handlePluginHostMessage(
      { protocol: PLUGIN_HOST_PROTOCOL, id: "p2", method: "plugin.agent.connect", clientId: "arc_1", tools: ARCADE_TOOLS, state: { game: "wof" } },
      grantedCtx,
    )).toMatchObject({ ok: true, result: { connected: true, pluginId: "tarobird.arcade", tabId: "tab_1" } });
    expect(await handlePluginHostMessage(
      { protocol: PLUGIN_HOST_PROTOCOL, id: "p3", method: "plugin.agent.state", clientId: "arc_1", state: { frame: 1200 } },
      grantedCtx,
    )).toMatchObject({ ok: true, result: true });
    expect(await handlePluginHostMessage(
      { protocol: PLUGIN_HOST_PROTOCOL, id: "p4", method: "plugin.agent.activate", clientId: "arc_1" },
      grantedCtx,
    )).toMatchObject({ ok: true, result: true });
    expect(await handlePluginHostMessage(
      { protocol: PLUGIN_HOST_PROTOCOL, id: "p5", method: "plugin.agent.result", clientId: "arc_1", requestId: "req_1", result: { applied: true } },
      grantedCtx,
    )).toMatchObject({ ok: true, result: true });
    expect(await handlePluginHostMessage(
      { protocol: PLUGIN_HOST_PROTOCOL, id: "p6", method: "plugin.agent.disconnect", clientId: "arc_1" },
      grantedCtx,
    )).toMatchObject({ ok: true, result: true });
    expect(connect).toHaveBeenCalledTimes(1);
    expect(sendState).toHaveBeenCalledWith("arc_1", { frame: 1200 });
    expect(sendResult).toHaveBeenCalledWith("arc_1", "req_1", { result: { applied: true } });
    expect(disconnect).toHaveBeenCalledWith("arc_1");
  });
});

describe("Gateway plugin.agent capability negotiation", () => {
  const cleanups: (() => Promise<void>)[] = [];
  afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

  async function connectGateway(capabilities: string[]) {
    const root = await mkdtemp(path.join(os.tmpdir(), "gateway-plugin-agent-cap-"));
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await once(server, "listening");
    const frames: Array<{ type: string; method?: string }> = [];
    server.on("connection", (ws) => ws.on("message", (raw) => {
      const frame = JSON.parse(raw.toString());
      frames.push(frame);
      if (frame.type === "instance.hello") ws.send(JSON.stringify({ v: 1, type: "instance.ready", capabilities }));
    }));
    const transport = new GatewayTransport({
      stateDir: root, botId: "fixture", secret: "fixture", engine: "codex",
      url: `ws://127.0.0.1:${(server.address() as { port: number }).port}/instance`,
    });
    const channel = new GatewayChannel(transport);
    cleanups.push(async () => {
      await transport.disconnect();
      for (const ws of server.clients) ws.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(root, { recursive: true, force: true });
    });
    await transport.connect();
    await vi.waitFor(() => expect((transport as unknown as { ready: boolean }).ready).toBe(true), { timeout: 4000 });
    const tools = createAppPlatformTools({ channel, stateDir: root, conversationId: "chat_fixture", receipts: new GatewayReceipts(root), signal: new AbortController().signal });
    return { transport, channel, frames, names: tools.definitions.map((tool) => tool.name) };
  }

  it("omits app_plugin_agent and sends no plugin.agent.* request when Host does not announce plugin.agent.v1", async () => {
    const { transport, channel, frames, names } = await connectGateway([]);
    expect(channel.supportsPluginAgent()).toBe(false);
    expect(names).not.toContain("app_plugin_agent");
    await expect(transport.requestLive("plugin.agent.sessions", { conversationId: "chat_fixture", contextMessageId: "m" })).rejects.toThrow("plugin_agent_unsupported");
    await expect(transport.requestLive("plugin.agent.call", { conversationId: "chat_fixture", contextMessageId: "m", tool: "arcade.live_state", arguments: {} })).rejects.toThrow("plugin_agent_unsupported");
    await expect(transport.request("plugin.agent.sessions", { conversationId: "chat_fixture" })).rejects.toThrow("plugin_agent_requires_live_request");
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(frames.filter((f) => f.type === "instance.request" && f.method?.startsWith("plugin.agent."))).toEqual([]);
  });

  it("offers app_plugin_agent (v16) when Host announces plugin.agent.v1", async () => {
    const { channel, names } = await connectGateway([PLUGIN_AGENT_HOST_CAPABILITY]);
    expect(channel.supportsPluginAgent()).toBe(true);
    expect(names).toContain("app_plugin_agent");
  });
});

describe("Host PluginAgentBroker end-to-end handshake, auth, security & Gateway MCP", () => {
  const secret = "fixture-plugin-bot-0123456789abcdef";
  const sockets: WebSocket[] = [];
  const hubs: HubServer[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const socket of sockets.splice(0)) socket.terminate();
    for (const hub of hubs.splice(0).reverse()) await hub.close();
    for (const dir of tempDirs.splice(0).reverse()) await rm(dir, { recursive: true, force: true });
  });

  async function peer(url: string) {
    const socket = new WebSocket(url);
    sockets.push(socket);
    const frames: Array<Record<string, any>> = [];
    socket.on("message", (raw) => frames.push(JSON.parse(String(raw))));
    await new Promise<void>((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
    return {
      socket,
      send: (frame: unknown) => socket.send(JSON.stringify({ v: 1, ...(frame as object) })),
      async next(type: string, where: (frame: any) => boolean = () => true) {
        const deadline = Date.now() + 3_000;
        while (Date.now() < deadline) {
          const index = frames.findIndex((frame) => frame.type === type && where(frame));
          if (index >= 0) return frames.splice(index, 1)[0]!;
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        throw new Error(`Timed out waiting for ${type}; buffered ${frames.map((frame) => frame.type).join(", ")}`);
      },
    };
  }

  async function app(hub: HubServer, deviceId: string) {
    const keys = generateKeyPairSync("ed25519");
    await hub.enrollLocalController({
      deviceId, name: "Plugin test App", platform: "macos",
      publicKey: keys.publicKey.export({ type: "spki", format: "der" }).toString("base64"),
    });
    const socket = await peer(hub.url.replace(/^http/, "ws") + "/ws");
    const nonce = randomBytes(32).toString("base64url");
    socket.send({ type: "hello", deviceId, nonce, protocolVersions: [1], capabilities: ["cards.v1", "management.v1"], cursors: {} });
    const challenge = await socket.next("challenge");
    socket.send({ type: "auth", signature: sign(null, deviceProof(deviceId, challenge.nonce, nonce), keys.privateKey).toString("base64") });
    const { sessionToken } = await socket.next("ready");
    await socket.next("sync.complete");
    return {
      ...socket, deviceId, sessionToken: sessionToken as string,
      request: (route: string, body?: unknown, origin?: string) => fetch(hub.url + route, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          Authorization: `Bearer ${sessionToken}`,
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
          ...(origin ? { Origin: origin } : {}),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    };
  }

  function pluginPost(hub: HubServer, command: string, grant: { clientId: string; token: string }, body: unknown = {}, origin?: string) {
    return fetch(`${hub.url}/api/plugin-agent/${command}?clientId=${grant.clientId}`, {
      method: "POST",
      headers: {
        Authorization: `PluginAgent ${grant.token}`,
        "Content-Type": "application/json",
        ...(origin ? { Origin: origin } : {}),
      },
      body: JSON.stringify(body),
    });
  }

  async function attachPlugin(
    hub: HubServer,
    owner: Awaited<ReturnType<typeof app>>,
    input: { pluginId?: string; pluginTitle?: string; conversationId: string; windowId: string; tabId: string; clientId: string; tools?: PluginAgentToolDefinition[]; state?: Record<string, unknown> },
  ) {
    const res = await owner.request("/api/plugin-agent/token", {
      pluginId: input.pluginId ?? "tarobird.arcade",
      pluginTitle: input.pluginTitle ?? "TaroBird Arcade",
      conversationId: input.conversationId,
      windowId: input.windowId,
      tabId: input.tabId,
      clientId: input.clientId,
      tools: input.tools ?? ARCADE_TOOLS,
      ...(input.state ? { state: input.state } : {}),
    });
    expect(res.status).toBe(200);
    const issued = await res.json() as { token: string; clientId: string; pluginId: string; windowId: string; tabId: string; protocolVersion: number };
    expect(issued).toMatchObject({ clientId: input.clientId, protocolVersion: PLUGIN_AGENT_PROTOCOL_VERSION });
    owner.send({ type: "plugin.agent.attach", token: issued.token, clientId: input.clientId });
    await owner.next("plugin.agent.event", (frame) => frame.event === "hello" && frame.clientId === input.clientId);
    return issued;
  }

  async function startHub() {
    const dir = await mkdtemp(path.join(os.tmpdir(), "plugin-agent-hub-"));
    tempDirs.push(dir);
    const hub = await HubServer.start({ stateDir: dir });
    hubs.push(hub);
    await hub.store.db.run("INSERT INTO bots(id,name,engine,secret_hash) VALUES('plugin_bot','Plugin Bot','codex',?)", [createHash("sha256").update(secret).digest("hex")]);
    const chat = await hub.store.createConversation("owner", ["plugin_bot"], "Arcade Chat", "arcade_chat");
    return { hub, dir, chat };
  }

  function mcpCall(hub: HubServer, conversationId: string, messageId: string | undefined, body: unknown, key = secret) {
    return fetch(hub.instanceUrl + "/api/plugin-agent/mcp", {
      method: "POST",
      headers: {
        Authorization: `Instance plugin_bot:${key}`,
        "Content-Type": "application/json",
        "x-tarobird-conversation-id": conversationId,
        ...(messageId ? { "x-tarobird-context-message": messageId } : {}),
      },
      body: JSON.stringify(body),
    });
  }

  it("blocks null origins, cross-device attaches, and ambiguous multi-tab calls while serving MCP & disambiguated calls", async () => {
    const { hub, chat } = await startHub();
    const owner = await app(hub, "owner_dev");
    const second = await app(hub, "second_dev");

    // Null origin blocked on token & bridge routes
    expect((await owner.request("/api/plugin-agent/token", {
      pluginId: "tarobird.arcade", conversationId: chat.id, windowId: "side_panel", tabId: "t1", clientId: "c1", tools: ARCADE_TOOLS,
    }, "null")).status).toBe(403);

    const tab1 = await attachPlugin(hub, owner, { conversationId: chat.id, windowId: "side_panel", tabId: "tab_1", clientId: "arc_1", state: { game: "wof" } });
    expect((await pluginPost(hub, "state", tab1, { state: { frame: 100 } }, "null")).status).toBe(403);
    expect((await pluginPost(hub, "state", tab1, { state: { frame: 100 } })).status).toBe(200);

    // Cross-device attach with stolen token rejected
    second.send({ type: "plugin.agent.attach", token: tab1.token, clientId: tab1.clientId });
    expect(await second.next("error")).toMatchObject({ code: "plugin_agent_forbidden" });

    // Second live tab of same plugin in same conversation triggers ambiguity guard until tabId is supplied
    const tab2 = await attachPlugin(hub, owner, { conversationId: chat.id, windowId: "win_2", tabId: "tab_2", clientId: "arc_2", state: { game: "1945kiii" } });
    const botSock = await peer(hub.instanceUrl.replace(/^http/, "ws") + "/instance");
    botSock.send({ type: "instance.hello", botId: "plugin_bot", secret, engine: "codex", model: "", effort: "", capabilities: [PLUGIN_AGENT_HOST_CAPABILITY] });
    const ready = await botSock.next("instance.ready");
    expect(ready.capabilities).toContain(PLUGIN_AGENT_HOST_CAPABILITY);

    const turn = await hub.store.sendMessage("owner", { conversationId: chat.id, clientMsgId: "turn_1", text: "Tune 2P", attachments: [] });
    const delivery = await botSock.next("instance.message", (f) => f.message.id === turn.message.id);
    expect(delivery.connectedPlugins).toHaveLength(2);
    expect(delivery.connectedPlugins[0]).toMatchObject({ pluginId: "tarobird.arcade", tools: ["arcade.live_state", "arcade.profile_apply"] });

    // MCP tools/list returns both sessions
    const listRes = await mcpCall(hub, chat.id, turn.message.id, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(listRes.status).toBe(200);
    const listJson = await listRes.json() as { result: { sessions: unknown[]; tools: Array<{ name: string }> } };
    expect(listJson.result.sessions).toHaveLength(2);
    expect(listJson.result.tools.filter((t) => t.name === "arcade.live_state")).toHaveLength(1);

    // Ambiguous call without tabId fails closed
    const ambigRes = await mcpCall(hub, chat.id, turn.message.id, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "arcade.live_state", arguments: {} } });
    const ambigJson = await ambigRes.json() as { result: { isError: boolean; content: Array<{ text: string }> } };
    expect(ambigJson.result.isError).toBe(true);
    expect(ambigJson.result.content[0]!.text).toContain("plugin_agent_ambiguous_target");

    // Disambiguated call with tabId reaches tab2 cleanly
    const callPromise = mcpCall(hub, chat.id, turn.message.id, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "arcade.live_state", tabId: "tab_2", arguments: {} } });
    const event = await owner.next("plugin.agent.event", (f) => f.event === "tool_call" && f.clientId === tab2.clientId);
    expect(event.data.tool).toBe("arcade.live_state");
    expect((await pluginPost(hub, "result", tab2, { requestId: event.data.requestId, result: { game: "1945kiii", frame: 420 } })).status).toBe(200);
    const callJson = await (await callPromise).json() as { result: { content: Array<{ text: string }> } };
    expect(JSON.parse(callJson.result.content[0]!.text)).toEqual({ game: "1945kiii", frame: 420 });

    // After turn ends, further MCP calls fail closed
    await hub.store.acknowledgeDelivery("plugin_bot", turn.message.id);
    expect((await mcpCall(hub, chat.id, turn.message.id, { jsonrpc: "2.0", id: 4, method: "tools/list" })).status).toBe(409);

    // Revoke disconnects cleanly
    expect((await owner.request("/api/plugin-agent/revoke", { conversationId: chat.id, pluginId: "tarobird.arcade", clientId: tab1.clientId, token: tab1.token })).status).toBe(200);
    expect((await pluginPost(hub, "activate", tab1)).status).toBe(401);
  });

  it("streams only the plugin input's Gateway progress and answer after another user message", async () => {
    const { hub, dir, chat } = await startHub();
    const owner = await app(hub, "owner_bridge");
    const stateDir = path.join(dir, "bot_state");
    await mkdir(stateDir);
    await writeFile(path.join(stateDir, "config.json"), JSON.stringify({ engine: "codex", locale: "en" }));
    let allowTool!: () => void, finishTurn!: () => void;
    const startTool = new Promise<void>((resolve) => { allowTool = resolve; });
    const finish = new Promise<void>((resolve) => { finishTurn = resolve; });
    const gateway = await attachGateway({
      stateDir, url: hub.instanceUrl.replace(/^http/, "ws") + "/instance", botId: "plugin_bot", secret, engine: "codex",
      runtime: createCoreServiceRuntime(),
      bridge: {
        async handleAuthorizedMessage(input) {
          if (input.authoredText !== "Run plugin report") return { text: "Other user answer" };
          await startTool;
          await input.onEngineEvent?.({ type: "tool_use", toolUseId: "fixture_tool", toolName: "Read", toolInput: { path: "fixture.txt" } });
          await finish;
          await input.onEngineEvent?.({ type: "tool_result", toolUseId: "fixture_tool", toolName: "Read", output: "Fixture data" });
          return { text: "Plugin report ready" };
        },
      },
    });
    const updates: BotBridgeTurnSnapshot[] = [];
    // Connect the adapter to the real App socket and Hub history. The WebView's
    // local cache and the model service are the only fixture replacements.
    const connection = {
      state: { user: { id: "owner" }, bots: [{ id: "plugin_bot", name: "Plugin Bot", online: 1, engine: "codex", model: "" }] },
      isClosed: false, isReadOnly: false,
      cache: {
        conversations: async () => [chat],
        messages: async (id: string) => (await hub.store.snapshot("owner", id)).messages,
      },
      async send(frame: ClientFrame) {
        owner.send(frame);
        await owner.next("message.ack", (ack) => "clientMsgId" in frame && ack.clientMsgId === frame.clientMsgId);
      },
      subscribeConversationHistory(id: string, notify: () => void) {
        return hub.store.subscribe((event) => { if (event.conversationId === id) notify(); });
      },
    } as unknown as HubConnection;
    const bridge = createPluginBotBridge({
      connection, currentConversationId: chat.id, isActive: () => true, onTurnUpdate: (update) => updates.push(update),
    });
    try {
      const sent = await bridge.sendTurn({ conversationId: chat.id, botId: "plugin_bot", prompt: "Run plugin report" });
      await gateway.send(chat.id, { text: "Unbound Bot publication" });
      await connection.send({ v: 1, type: "message.send", conversationId: chat.id, clientMsgId: "other_user_input", text: "Different input", attachments: [] });
      allowTool();
      await expect.poll(() => updates.some((update) =>
        update.status === "streaming" && update.tools.some((tool) => tool.name === "Read" && tool.status === "running"),
      ), { timeout: 4_000 }).toBe(true);
      finishTurn();
      await expect.poll(() => bridge.pollTurn(sent.turnId), { timeout: 4_000 }).toMatchObject({
        status: "complete", text: "Plugin report ready",
      });
      expect(updates.map((snapshot) => snapshot.text).join(" ")).not.toMatch(/Unbound Bot publication|Other user answer/);
      expect((await hub.store.snapshot("owner", chat.id)).messages.some((m) => m.clientMsgId === "other_user_input")).toBe(true);
    } finally {
      allowTool();
      finishTurn();
      bridge.dispose();
      await gateway.disconnect();
    }
  }, 12_000);

  it("runs a live app_plugin_agent tool call end-to-end through Gateway into the connected plugin", async () => {
    const { hub, dir, chat } = await startHub();
    const owner = await app(hub, "owner_gw");
    const arcade = await attachPlugin(hub, owner, { conversationId: chat.id, windowId: "side_panel", tabId: "side_arcade", clientId: "arc_live", state: { rom: "wofj.zip" } });
    const stateDir = path.join(dir, "bot_state");
    await mkdir(stateDir, { recursive: true });
    await writeFile(path.join(stateDir, "config.json"), JSON.stringify({ engine: "codex", locale: "zh" }));

    let resolveTurn!: (value: unknown) => void;
    let rejectTurn!: (error: unknown) => void;
    const turnDone = new Promise<unknown>((resolve, reject) => { resolveTurn = resolve; rejectTurn = reject; });
    void turnDone.catch(() => undefined);

    const gateway = await attachGateway({
      stateDir,
      url: hub.instanceUrl.replace(/^http/, "ws") + "/instance",
      botId: "plugin_bot",
      secret,
      engine: "codex",
      runtime: createCoreServiceRuntime(),
      bridge: {
        handleAuthorizedMessage: async (input) => {
          try {
            const tools = input.appPlatformTools;
            const signal = new AbortController().signal;
            const listed = await tools?.call({ callId: "c1", sessionId: "s1", name: "app_plugin_agent", arguments: { action: "list_tools" }, abortSignal: signal });
            const applied = await tools?.call({
              callId: "c2", sessionId: "s1", name: "app_plugin_agent",
              arguments: { action: "call_tool", pluginId: "tarobird.arcade", tool: "arcade.profile_apply", arguments: { profile: { game_id: "wof" } } },
              abortSignal: signal,
            });
            const muted = createAppPlatformTools({ channel: gateway, stateDir, conversationId: chat.id, receipts: new GatewayReceipts(stateDir), signal, suppressDelivery: true });
            const blocked = await muted.call({ callId: "c3", sessionId: "s1", name: "app_plugin_agent", arguments: { action: "list_sessions" }, abortSignal: signal });
            resolveTurn({
              names: tools?.definitions.map((d) => d.name),
              turnInstructions: tools?.turnInstructions,
              listed: listed?.text,
              applied: applied?.text,
              blocked: blocked.isError,
            });
          } catch (error) {
            rejectTurn(error);
          }
          return { text: "Live arcade profile applied!" };
        },
      },
    });
    try {
      await hub.store.sendMessage("owner", { conversationId: chat.id, clientMsgId: "gw_live_turn", text: "帮我热更新一下 2P 策略", attachments: [] });
      const frame = await owner.next("plugin.agent.event", (incoming) => incoming.event === "tool_call");
      expect(frame).toMatchObject({ clientId: arcade.clientId, data: { tool: "arcade.profile_apply", arguments: { profile: { game_id: "wof" } } } });
      expect((await pluginPost(hub, "result", arcade, { requestId: frame.data.requestId, result: { hotLoaded: true, persisted: true, gameId: "wof" } })).status).toBe(200);
      expect(await turnDone).toMatchObject({
        names: expect.arrayContaining(["app_plugin_agent"]),
        turnInstructions: expect.stringContaining("tarobird.arcade"),
        listed: expect.stringContaining("arcade.profile_apply"),
        applied: expect.stringContaining("\"hotLoaded\":true"),
        blocked: true,
      });
    } finally {
      await gateway.disconnect();
    }
  });
});
