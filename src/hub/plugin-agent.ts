import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { WorkbenchActor } from "./workbench.js";
import { z } from "zod";
import {
  PLUGIN_AGENT_PROTOCOL_VERSION,
  pluginAgentResultPayloadSchema,
  pluginAgentStateSchema,
  pluginAgentToolNameSchema,
  pluginAgentToolsListSchema,
  type PluginAgentState,
  type PluginAgentToolDefinition,
  type PluginAgentTurnSummary,
} from "../client-protocol/plugin-agent.js";
import { HubError, type HubStore } from "./store.js";

const DEFAULT_TOKEN_TTL_MS = 15 * 60 * 1000;
const TOOL_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_TOKENS = 512;
const MAX_PENDING_CALLS = 64;
const MAX_CALLS_PER_SESSION = 8;

export type PluginAgentGrant = {
  tokenHash: string;
  userId: string;
  deviceId: string;
  conversationId: string;
  windowId: string;
  tabId: string;
  pluginId: string;
  pluginTitle?: string;
  clientId: string;
  tools: PluginAgentToolDefinition[];
  expiresAt: number;
  state: PluginAgentState | null;
};

type PluginAgentScope = Omit<PluginAgentGrant, "tokenHash" | "expiresAt" | "state"> & {
  state?: PluginAgentState | null;
};

export type PluginAgentEventSink = {
  ownerKey?: unknown;
  isOpen: () => boolean;
  send: (type: "hello" | "tool_call" | "tool_cancel" | "closed", data: Record<string, unknown>) => void;
  close: (reason: string) => void;
};

type ClientSession = {
  key: string;
  grant: PluginAgentGrant;
  sink: PluginAgentEventSink;
  focusOrder: number;
};

type PendingToolCall = {
  sessionKey: string;
  tokenHash: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function sessionKey(grant: Pick<PluginAgentGrant, "userId" | "deviceId" | "conversationId" | "windowId" | "tabId" | "pluginId" | "clientId">): string {
  return JSON.stringify([grant.userId, grant.deviceId, grant.conversationId, grant.windowId, grant.tabId, grant.pluginId, grant.clientId]);
}

/**
 * Generalized Host-brokered live Plugin ↔ Bot RPC / MCP router.
 * Issues short-lived tab-scoped `pa_` tokens bound strictly to
 * (userId, deviceId, conversationId, windowId, tabId, pluginId, clientId).
 * Sandboxed plugin iframes never receive Hub tokens, localhost access, or
 * cross-conversation visibility; all calls are authorized by the active user turn.
 */
export class PluginAgentBroker {
  private readonly grants = new Map<string, PluginAgentGrant>();
  private readonly sessions = new Map<string, ClientSession>();
  private readonly pending = new Map<string, PendingToolCall>();
  private focusSeq = 0;
  private closed = false;

  constructor(
    private readonly store: HubStore,
    private readonly ttlMs = DEFAULT_TOKEN_TTL_MS,
    private readonly maxTokens = DEFAULT_MAX_TOKENS,
  ) {}

  private async validateScopeInQueue({ userId, deviceId, conversationId }: Pick<PluginAgentGrant, "userId" | "deviceId" | "conversationId">): Promise<void> {
    const row = await this.store.db.get<{ revoked: number; user_id: string }>("SELECT revoked,user_id FROM devices WHERE id=?", [deviceId]);
    if (row?.revoked !== 0 || row.user_id !== userId) throw new HubError("device_revoked", 401);
    await this.store.requireOwner(userId);
    await this.store.requireMember(userId, conversationId);
  }

  private requireCurrentGrant(grant: PluginAgentGrant): void {
    if (this.closed || this.grants.get(grant.tokenHash) !== grant || grant.expiresAt <= Date.now()) {
      throw new HubError("plugin_agent_unauthorized", 401);
    }
  }

  private pruneExpired(): void {
    const now = Date.now();
    for (const [hash, grant] of this.grants) {
      if (grant.expiresAt <= now) {
        this.grants.delete(hash);
        const key = sessionKey(grant);
        const session = this.sessions.get(key);
        if (session?.grant.tokenHash === hash) {
          this.dropSession(key, "PLUGIN_AGENT_TOKEN_EXPIRED");
        }
      }
    }
  }

  private rejectPendingForSession(key: string, reason: string): void {
    for (const [reqId, req] of this.pending) {
      if (req.sessionKey === key) {
        this.pending.delete(reqId);
        clearTimeout(req.timer);
        req.reject(new Error(reason));
      }
    }
  }

  private dropSession(key: string, reason: string): void {
    const existing = this.sessions.get(key);
    if (!existing) return;
    this.sessions.delete(key);
    this.rejectPendingForSession(key, reason);
    try { existing.sink.close(reason); } catch { /* ignore */ }
  }

  async issueToken(input: PluginAgentScope, validateInQueue?: () => Promise<void>, renewToken?: string): Promise<{
    token: string;
    expiresAt: number;
    protocolVersion: number;
    pluginId: string;
    clientId: string;
    conversationId: string;
    windowId: string;
    tabId: string;
  }> {
    const validatedTools = pluginAgentToolsListSchema.parse(input.tools);
    const validatedState = input.state === undefined || input.state === null ? null : pluginAgentStateSchema.parse(input.state);
    await this.store.db.serial(async () => {
      await validateInQueue?.();
      await this.validateScopeInQueue(input);
    });
    if (this.closed) throw new HubError("hub_stopping", 503);
    this.pruneExpired();
    const targetKey = sessionKey(input);
    const prior = [...this.grants.values()].find((grant) => sessionKey(grant) === targetKey);
    if (renewToken) {
      if (!prior || prior.tokenHash !== hashToken(renewToken)) throw new HubError("plugin_agent_unauthorized", 401);
      // Renewal normally runs minutes early. Let already admitted calls finish
      // with their original credential before rotating it on the client's retry.
      if ([...this.pending.values()].some(call => call.tokenHash === prior.tokenHash)) {
        throw new HubError("plugin_agent_renewal_busy", 409);
      }
    } else if (prior) {
      throw new HubError("plugin_agent_client_in_use", 409);
    }
    if (prior) {
      this.grants.delete(prior.tokenHash);
      if (this.sessions.get(targetKey)?.grant === prior) this.dropSession(targetKey, "PLUGIN_AGENT_TOKEN_REPLACED");
    }

    while (this.grants.size >= this.maxTokens) {
      const oldest = this.grants.entries().next().value;
      if (!oldest) break;
      const [oldestHash, oldestGrant] = oldest;
      this.grants.delete(oldestHash);
      const oldestKey = sessionKey(oldestGrant);
      if (this.sessions.get(oldestKey)?.grant.tokenHash === oldestHash) {
        this.dropSession(oldestKey, "PLUGIN_AGENT_TOKEN_EVICTED");
      }
    }

    const token = `pa_${randomBytes(32).toString("base64url")}`;
    const tokenHash = hashToken(token);
    const expiresAt = Date.now() + this.ttlMs;
    this.grants.set(tokenHash, {
      tokenHash,
      userId: input.userId,
      deviceId: input.deviceId,
      conversationId: input.conversationId,
      windowId: input.windowId,
      tabId: input.tabId,
      pluginId: input.pluginId,
      ...(input.pluginTitle ? { pluginTitle: input.pluginTitle } : {}),
      clientId: input.clientId,
      tools: validatedTools,
      expiresAt,
      state: validatedState ?? prior?.state ?? null,
    });

    return {
      token,
      expiresAt,
      protocolVersion: PLUGIN_AGENT_PROTOCOL_VERSION,
      pluginId: input.pluginId,
      clientId: input.clientId,
      conversationId: input.conversationId,
      windowId: input.windowId,
      tabId: input.tabId,
    };
  }

  async verifyToken(rawToken: string | undefined, expectedClientId?: string): Promise<PluginAgentGrant> {
    if (!rawToken || !rawToken.startsWith("pa_")) throw new HubError("plugin_agent_unauthorized", 401);
    this.pruneExpired();
    const grant = this.grants.get(hashToken(rawToken));
    if (!grant || grant.expiresAt <= Date.now()) {
      throw new HubError("plugin_agent_unauthorized", 401);
    }
    if (expectedClientId && grant.clientId !== expectedClientId) {
      throw new HubError("plugin_agent_forbidden", 403);
    }
    await this.store.db.serial(() => this.validateScopeInQueue(grant));
    this.requireCurrentGrant(grant);
    return grant;
  }

  async sweepRevokedDevices(): Promise<void> {
    if (this.closed) return;
    this.pruneExpired();
    const deviceIds = new Set<string>();
    for (const grant of this.grants.values()) deviceIds.add(grant.deviceId);
    for (const session of this.sessions.values()) deviceIds.add(session.grant.deviceId);
    for (const deviceId of deviceIds) {
      const row = await this.store.db.serial(() =>
        this.store.db.get<{ revoked: number }>("SELECT revoked FROM devices WHERE id=?", [deviceId]),
      );
      if (!row || row.revoked !== 0) {
        this.revokeForDevice(deviceId);
      }
    }
  }

  revoke(input: { userId: string; deviceId: string; conversationId?: string; pluginId?: string; clientId?: string; token?: string }): void {
    const tokenHash = input.token && hashToken(input.token);
    for (const [hash, grant] of this.grants) {
      if (grant.userId !== input.userId || grant.deviceId !== input.deviceId || tokenHash && tokenHash !== hash) continue;
      if (input.conversationId && grant.conversationId !== input.conversationId) continue;
      if (input.pluginId && grant.pluginId !== input.pluginId) continue;
      if (input.clientId && grant.clientId !== input.clientId) continue;
      this.grants.delete(hash);
      const key = sessionKey(grant);
      const session = this.sessions.get(key);
      if (session?.grant.tokenHash === hash) {
        this.dropSession(key, "PLUGIN_AGENT_DISCONNECTED");
      }
    }
  }

  revokeForDevice(deviceId: string): void {
    for (const [hash, grant] of this.grants) {
      if (grant.deviceId !== deviceId) continue;
      this.grants.delete(hash);
      const key = sessionKey(grant);
      const session = this.sessions.get(key);
      if (session?.grant.tokenHash === hash) {
        this.dropSession(key, "DEVICE_REVOKED");
      }
    }
    for (const [key, session] of [...this.sessions.entries()]) {
      if (session.grant.deviceId === deviceId) {
        this.dropSession(key, "DEVICE_REVOKED");
      }
    }
  }

  detachForOwner(ownerKey: unknown, clientId?: string, token?: string): void {
    const tokenHash = token && hashToken(token);
    for (const [key, session] of [...this.sessions.entries()]) {
      if (session.sink.ownerKey !== ownerKey) continue;
      if (clientId && session.grant.clientId !== clientId || tokenHash && tokenHash !== session.grant.tokenHash) continue;
      this.dropSession(key, "PLUGIN_AGENT_DISCONNECTED");
    }
  }

  attachClientSink(grant: PluginAgentGrant, sink: PluginAgentEventSink): void {
    this.requireCurrentGrant(grant);
    const key = sessionKey(grant);
    if ([...this.sessions.values()].some((session) => session.key !== key && session.sink.ownerKey === sink.ownerKey && session.grant.clientId === grant.clientId)) {
      throw new HubError("plugin_agent_client_in_use", 409);
    }
    const current = this.sessions.get(key);
    if (current?.grant !== grant || current.sink.ownerKey !== sink.ownerKey || !current.sink.isOpen()) {
      this.dropSession(key, "PLUGIN_AGENT_DISCONNECTED");
      this.sessions.set(key, { key, grant, sink, focusOrder: ++this.focusSeq });
    }
    sink.send("hello", {
      protocolVersion: PLUGIN_AGENT_PROTOCOL_VERSION,
      pluginId: grant.pluginId,
      clientId: grant.clientId,
      conversationId: grant.conversationId,
      windowId: grant.windowId,
      tabId: grant.tabId,
    });
  }

  updateState(grant: PluginAgentGrant, rawState: unknown): void {
    this.requireCurrentGrant(grant);
    const session = this.sessions.get(sessionKey(grant));
    if (!session || session.grant.tokenHash !== grant.tokenHash) {
      throw new HubError("plugin_agent_disconnected", 409);
    }
    session.grant.state = rawState === null || rawState === undefined ? null : pluginAgentStateSchema.parse(rawState);
  }

  activateClient(grant: PluginAgentGrant): void {
    this.requireCurrentGrant(grant);
    const session = this.sessions.get(sessionKey(grant));
    if (!session || session.grant.tokenHash !== grant.tokenHash) {
      throw new HubError("plugin_agent_disconnected", 409);
    }
    session.focusOrder = ++this.focusSeq;
  }

  resolveResult(grant: PluginAgentGrant, rawBody: unknown): boolean {
    this.requireCurrentGrant(grant);
    const body = pluginAgentResultPayloadSchema.parse(rawBody);
    const pending = this.pending.get(body.requestId);
    if (!pending || pending.sessionKey !== sessionKey(grant) || pending.tokenHash !== grant.tokenHash) return false;
    this.pending.delete(body.requestId);
    clearTimeout(pending.timer);
    if (body.error) pending.reject(new Error(body.error.code));
    else pending.resolve(body.result);
    return true;
  }

  private sessionsForConversation(actor: Pick<WorkbenchActor, "userId" | "conversationId" | "context">): ClientSession[] {
    this.pruneExpired();
    const now = Date.now();
    const preferredDevice = actor.context?.target.deviceId;
    return [...this.sessions.values()]
      .filter((s) =>
        s.grant.conversationId === actor.conversationId
        && s.grant.userId === actor.userId
        && this.grants.has(s.grant.tokenHash)
        && s.sink.isOpen()
        && s.grant.expiresAt > now,
      )
      .sort((a, b) => {
        if (preferredDevice) {
          const aMatch = a.grant.deviceId === preferredDevice ? 1 : 0;
          const bMatch = b.grant.deviceId === preferredDevice ? 1 : 0;
          if (aMatch !== bMatch) return bMatch - aMatch;
        }
        return b.focusOrder - a.focusOrder;
      });
  }

  /** Dispatch hint only. Live tool invocations still validate actor & session. */
  connectedPluginsForConversation(target: Pick<WorkbenchActor, "userId" | "conversationId" | "context">): PluginAgentTurnSummary[] {
    if (this.sessions.size === 0) return [];
    return this.sessionsForConversation(target).slice(0, 8).map((s) => ({
      pluginId: s.grant.pluginId,
      tabId: s.grant.tabId,
      ...(s.grant.pluginTitle ? { title: s.grant.pluginTitle } : {}),
      tools: s.grant.tools.map((t) => t.name),
    }));
  }

  async listSessionsForBot(actor: WorkbenchActor): Promise<{
    sessions: Array<{
      pluginId: string;
      tabId: string;
      title?: string;
      state: PluginAgentState | null;
      tools: PluginAgentToolDefinition[];
    }>;
  }> {
    await this.sweepRevokedDevices();
    await actor.validate();
    const list = this.sessionsForConversation(actor);
    return {
      sessions: list.map((s) => ({
        pluginId: s.grant.pluginId,
        tabId: s.grant.tabId,
        ...(s.grant.pluginTitle ? { title: s.grant.pluginTitle } : {}),
        state: s.grant.state,
        tools: s.grant.tools,
      })),
    };
  }

  async listToolsForBot(actor: WorkbenchActor, filter?: { pluginId?: string; tabId?: string }): Promise<{
    sessions: Array<{ pluginId: string; tabId: string; title?: string; state: PluginAgentState | null }>;
    tools: Array<PluginAgentToolDefinition & { pluginId: string; tabId: string; qualifiedName: string }>;
  }> {
    await this.sweepRevokedDevices();
    await actor.validate();
    const list = this.sessionsForConversation(actor).filter((s) =>
      (!filter?.pluginId || s.grant.pluginId === filter.pluginId)
      && (!filter?.tabId || s.grant.tabId === filter.tabId),
    );
    const sessions = list.map((s) => ({
      pluginId: s.grant.pluginId,
      tabId: s.grant.tabId,
      ...(s.grant.pluginTitle ? { title: s.grant.pluginTitle } : {}),
      state: s.grant.state,
    }));
    const tools: Array<PluginAgentToolDefinition & { pluginId: string; tabId: string; qualifiedName: string }> = [];
    for (const s of list) {
      for (const tool of s.grant.tools) {
        tools.push({
          ...tool,
          pluginId: s.grant.pluginId,
          tabId: s.grant.tabId,
          qualifiedName: `${s.grant.pluginId}:${tool.name}`,
        });
      }
    }
    return { sessions, tools };
  }

  private resolveTargetSession(
    actor: WorkbenchActor,
    rawToolName: string,
    explicitPluginId?: string,
    explicitTabId?: string,
  ): { session: ClientSession; tool: PluginAgentToolDefinition } {
    let pluginId = explicitPluginId;
    let toolName = rawToolName;
    if (!pluginId && rawToolName.includes(":")) {
      const idx = rawToolName.indexOf(":");
      pluginId = rawToolName.slice(0, idx);
      toolName = rawToolName.slice(idx + 1);
    }
    if (!pluginAgentToolNameSchema.safeParse(toolName).success) {
      throw new HubError("plugin_agent_unknown_tool", 400);
    }
    const all = this.sessionsForConversation(actor);
    const scoped = all.filter((s) =>
      (!pluginId || s.grant.pluginId === pluginId)
      && (!explicitTabId || s.grant.tabId === explicitTabId),
    );
    if (scoped.length === 0) {
      throw new HubError("plugin_agent_disconnected", 409);
    }
    const matching = scoped
      .map((session) => ({ session, tool: session.grant.tools.find((t) => t.name === toolName) }))
      .filter((entry): entry is { session: ClientSession; tool: PluginAgentToolDefinition } => entry.tool !== undefined);
    if (matching.length === 0) {
      throw new HubError("plugin_agent_unknown_tool", 400);
    }
    if (matching.length === 1) {
      return matching[0]!;
    }
    // Try narrowing via active workbench target context when available.
    if (actor.context?.target) {
      const { deviceId, windowId, tabId } = actor.context.target;
      const narrowed = matching.filter((m) =>
        m.session.grant.deviceId === deviceId
        && m.session.grant.windowId === windowId
        && (!tabId || m.session.grant.tabId === tabId),
      );
      if (narrowed.length === 1) return narrowed[0]!;
    }
    throw new HubError("plugin_agent_ambiguous_target", 409);
  }

  async callToolForBot(input: {
    actor: WorkbenchActor;
    tool: string;
    args: unknown;
    pluginId?: string;
    tabId?: string;
    signal?: AbortSignal;
  }): Promise<unknown> {
    if (this.closed) throw new HubError("hub_stopping", 503);
    const parsedArgs = input.args === undefined || input.args === null
      ? {}
      : z.record(z.string(), z.unknown()).parse(input.args);
    await this.sweepRevokedDevices();
    await input.actor.validate();
    const { session, tool } = this.resolveTargetSession(input.actor, input.tool, input.pluginId, input.tabId);
    if (this.pending.size >= MAX_PENDING_CALLS
      || [...this.pending.values()].filter((call) => call.sessionKey === session.key).length >= MAX_CALLS_PER_SESSION) {
      throw new HubError("plugin_agent_busy", 429);
    }
    const result = await this.dispatchToolCall(session, tool.name, parsedArgs, input.signal);
    await input.actor.validate();
    if (this.sessions.get(session.key) !== session) throw new HubError("plugin_agent_disconnected", 409);
    return result;
  }

  private dispatchToolCall(
    session: ClientSession,
    tool: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    signal?.throwIfAborted();
    const requestId = randomUUID();
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      const cancel = (reason: "aborted" | "timeout") => {
        if (!this.pending.delete(requestId)) return;
        cleanup();
        try { session.sink.send("tool_cancel", { requestId, reason }); } catch { /* disconnected */ }
        reject(new Error(reason === "aborted" ? "PLUGIN_TOOL_CANCELLED" : "PLUGIN_TOOL_TIMEOUT"));
      };
      const onAbort = () => cancel("aborted");
      const timer = setTimeout(() => cancel("timeout"), TOOL_TIMEOUT_MS);
      signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.set(requestId, {
        sessionKey: session.key,
        tokenHash: session.grant.tokenHash,
        timer,
        resolve: (value) => { cleanup(); resolve(value); },
        reject: (err) => { cleanup(); reject(err); },
      });
      try {
        session.sink.send("tool_call", { requestId, tool, arguments: args });
      } catch {
        this.pending.delete(requestId);
        cleanup();
        reject(new HubError("plugin_agent_disconnected", 409));
      }
    });
  }

  async handleMcpRequest(input: {
    actor: WorkbenchActor;
    body: unknown;
    signal?: AbortSignal;
  }): Promise<{ status: number; body: Record<string, unknown> }> {
    try {
      await input.actor.validate();
    } catch {
      return {
        status: 403,
        body: { jsonrpc: "2.0", id: null, error: { code: -32003, message: "plugin_agent_forbidden" } },
      };
    }

    const req = z.object({
      jsonrpc: z.literal("2.0").optional(),
      id: z.union([z.string(), z.number(), z.null()]).optional(),
      method: z.string(),
      params: z.record(z.string(), z.unknown()).optional(),
    }).safeParse(input.body);

    if (!req.success) {
      return { status: 400, body: { jsonrpc: "2.0", id: null, error: { code: -32600, message: "invalid_request" } } };
    }
    const { id = null, method, params } = req.data;
    if (method === "initialize") {
      return {
        status: 200,
        body: {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: "2025-03-26",
            capabilities: { tools: {} },
            serverInfo: { name: "tarobird-plugin-agent", version: "1.0.0" },
          },
        },
      };
    }
    if (method === "notifications/initialized") {
      return { status: 200, body: { jsonrpc: "2.0", id, result: {} } };
    }
    if (method === "tools/list") {
      const pluginId = typeof params?.pluginId === "string" ? params.pluginId : undefined;
      const tabId = typeof params?.tabId === "string" ? params.tabId : undefined;
      let listed;
      try {
        listed = await this.listToolsForBot(input.actor, { pluginId, tabId });
      } catch (error) {
        const denied = error instanceof HubError && (error.status === 401 || error.status === 403);
        return { status: denied ? 403 : 503, body: { jsonrpc: "2.0", id,
          error: { code: denied ? -32003 : -32603, message: denied ? "plugin_agent_forbidden" : "plugin_agent_unavailable" } } };
      }
      // Keep the session list for explicit tab selection. Never guess which
      // tab should receive an ambiguous call.
      const unique = new Map<string, (typeof listed.tools)[number]>();
      const ambiguous = new Set<string>();
      for (const tool of listed.tools) {
        if (unique.has(tool.qualifiedName)) ambiguous.add(tool.qualifiedName);
        else unique.set(tool.qualifiedName, tool);
      }
      const distinctPlugins = new Set(listed.sessions.map((s) => s.pluginId)).size;
      return {
        status: 200,
        body: {
          jsonrpc: "2.0",
          id,
          result: {
            sessions: listed.sessions,
            tools: [...unique.values()].map((t) => ({
              name: distinctPlugins > 1 ? t.qualifiedName : t.name,
              description: "[" + t.pluginId + "] " + t.description + (ambiguous.has(t.qualifiedName) ? " Pass _tabId from sessions to choose a tab." : ""),
              inputSchema: t.inputSchema,
              ...(t.annotations ? { annotations: t.annotations } : {}),
              _meta: { pluginId: t.pluginId, ...(!ambiguous.has(t.qualifiedName) ? { tabId: t.tabId } : {}), tool: t.name },
            })),
          },
        },
      };
    }
    if (method === "tools/call") {
      const toolName = typeof params?.name === "string" ? params.name : "";
      const rawArgs = (params?.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
        ? params.arguments
        : {}) as Record<string, unknown>;
      const pluginId = typeof params?.pluginId === "string"
        ? params.pluginId
        : typeof rawArgs._pluginId === "string" ? rawArgs._pluginId : undefined;
      const tabId = typeof params?.tabId === "string"
        ? params.tabId
        : typeof rawArgs._tabId === "string" ? rawArgs._tabId : undefined;
      const { _pluginId: _p, _tabId: _t, ...restArgs } = rawArgs;
      try {
        const result = await this.callToolForBot({
          actor: input.actor,
          tool: toolName,
          args: restArgs,
          pluginId,
          tabId,
          signal: input.signal,
        });
        return {
          status: 200,
          body: {
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: JSON.stringify(result ?? {}) }],
            },
          },
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : "PLUGIN_TOOL_FAILED";
        return {
          status: 200,
          body: {
            jsonrpc: "2.0",
            id,
            result: {
              isError: true,
              content: [{ type: "text", text: JSON.stringify({ error: message }) }],
            },
          },
        };
      }
    }
    return { status: 200, body: { jsonrpc: "2.0", id, error: { code: -32601, message: "method_not_found" } } };
  }

  dispose(): void {
    this.closed = true;
    for (const key of [...this.sessions.keys()]) {
      this.dropSession(key, "PLUGIN_AGENT_DISCONNECTED");
    }
    this.grants.clear();
  }
}
