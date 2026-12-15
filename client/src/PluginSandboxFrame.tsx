import type { PanelSlot, PluginPanelPool } from "./plugin-panel-pool.js";
import { QUICK_SCRATCHPAD_BUNDLE_HTML } from "./plugin-bundles.js";
import { useCanvasNodeConsent } from "./CanvasNodeConsent.js";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { LOCAL_PLUGIN_PROOF_CAPABILITY } from "../../src/client-protocol/local-plugin-package.js";
import { PLUGIN_HOST_PROTOCOL } from "../../src/client-protocol/plugins.js";
import {
  isPinnedCanvas,
  OFFICIAL_PLUGIN_CATALOG,
  type InstalledPluginRecord,
  type PluginRegistry,
} from "./plugin-registry.js";
import type { HubConnection } from "./connection.js";
import { createPluginAgentBridge } from "./plugin-agent-bridge.js";
import { createPluginBotBridge, type BotBridgeAdapter } from "./plugin-bot-bridge.js";
import { createPluginSensitiveActionGate } from "./plugin-sensitive-action.js";
import { exportAttachment } from "./attachment-export.js";
import { t, useLocale } from "./i18n.js";
import {
  handlePluginHostMessage,
  isPluginSandboxSupported,
  resolvePluginSandboxSrc,
  resolvePluginTheme,
  wrapSandboxedDocument,
  type CanvasAgentBridgeAdapter,
} from "./plugin-sandbox-runtime.js";

export { handlePluginHostMessage, isPluginSandboxSupported } from "./plugin-sandbox-runtime.js";

/** Until arbitrary HTML has an independently verified runtime, only known
 * reviewed official artifacts may execute: either compiled-in SHA-256-pinned
 * plugins or entries from a minisign-verified official catalog whose exact
 * manifest, sizeBytes, and SHA-256 were verified, or an independently signed
 * local package whose original manifest was verified by the paired Host.
 * Local-dev folders, unsigned third-party HTML, and unverified localStorage
 * records receive no guest frame. */
function isReviewedPlugin(plugin: InstalledPluginRecord, registry: PluginRegistry): boolean {
  if (isPinnedCanvas(plugin)) return true;
  if (registry.isVerifiedOfficialRecord(plugin)) return true;
  return plugin.enabled && plugin.sourceKind === "official" && OFFICIAL_PLUGIN_CATALOG.some(entry =>
    entry.bundleHtml !== undefined && entry.bundleHtml === plugin.bundleHtml
    && JSON.stringify(entry.manifest) === JSON.stringify(plugin.manifest));
}

type DomainPromptState = {
  domain: string;
  reason?: string;
  resolve: (result: { granted: boolean; domain?: string; grantedDomains?: string[] }) => void;
};

const noopConnectionSubscribe = () => () => {};

/** Isolated iframe runtime for an installed plugin. Loads the runtime-appropriate
 * `plugin-sandbox.html` shell inside `sandbox="allow-scripts allow-forms"` WITHOUT
 * `allow-same-origin` (unique opaque origin). `allow-forms` only lets a form's submit
 * event reach the plugin's own handler; the guest CSP keeps `form-action 'none'`, so a
 * form can never navigate or post anywhere. It injects a per-plugin CSP scoped strictly to validated
 * `grantedDomains`, so the plugin cannot access App tokens, cookies, IndexedDB,
 * localStorage, native bridges, or the Hub API. */
export function PluginSandboxFrame({
  plugin,
  title,
  registry,
  connection,
  conversationId,
  pluginAgentVisible = true,
  panel,
  windowId,
  tabId,
}: {
  plugin: InstalledPluginRecord;
  title?: string;
  registry: PluginRegistry;
  connection?: HubConnection;
  conversationId?: string;
  pluginAgentVisible?: boolean;
  panel?: { slot: PanelSlot; pool: PluginPanelPool };
  windowId?: string;
  tabId?: string;
}) {
  const activeRegistry = registry;
  useSyncExternalStore(activeRegistry.subscribe, activeRegistry.getSnapshot);
  const connectionState = useSyncExternalStore(
    useCallback((listener) => (connection ? connection.subscribe(listener) : noopConnectionSubscribe()), [connection]),
    () => connection?.state,
  );
  const locale = useLocale();
  const supported = isPluginSandboxSupported();
  const catalogVerified = activeRegistry.getOfficialCatalogState().runtimeVerified;
  const admitted = supported && isReviewedPlugin(plugin, activeRegistry);
  const isOfficialCanvas = isPinnedCanvas(plugin) || activeRegistry.isVerifiedOfficialCanvas(plugin);
  const [verifyingCatalog, setVerifyingCatalog] = useState(false);
  const [catalogCheckAttempted, setCatalogCheckAttempted] = useState(false);

  const canVerifyFile = connectionState?.status === "online"
    && connectionState.hostCapabilities?.includes(LOCAL_PLUGIN_PROOF_CAPABILITY);
  const [fileError, setFileError] = useState<"invalid" | "unavailable">();
  useEffect(() => {
    setFileError(undefined);
    if (admitted || !supported || !plugin.enabled || !plugin.bundleHtml || !plugin.fileSignature || !connection || !canVerifyFile) return;
    let cancelled = false;
    void activeRegistry.recheckInstalledFile(plugin, (manifestJson, signature) => connection.verifyLocalPluginProof(manifestJson, signature))
      .catch((error: unknown) => {
        if (!cancelled) setFileError(error instanceof Error && error.message === "local_plugin_untrusted" ? "invalid" : "unavailable");
      });
    return () => { cancelled = true; };
  }, [admitted, supported, plugin, connection, canVerifyFile, activeRegistry]);

  const awaitingCatalogCheck = !admitted
    && supported
    && plugin.sourceKind === "official"
    && !catalogVerified
    && !catalogCheckAttempted
    && !!connection
    && (connectionState?.status === "connecting"
      || (connectionState?.status === "online" && !!connectionState.officialPluginCatalogAvailable));

  useEffect(() => {
    if (plugin.fileSignature || admitted || !supported || plugin.sourceKind !== "official" || catalogVerified || catalogCheckAttempted) return;
    if (!connection || connectionState?.status !== "online" || !connectionState.officialPluginCatalogAvailable) return;
    let cancelled = false;
    setVerifyingCatalog(true);
    void connection.fetchOfficialPluginCatalog(false)
      .then((res) => { if (!cancelled) activeRegistry.applyOfficialCatalogResponse(res); })
      .catch(() => undefined)
      .finally(() => {
        if (!cancelled) {
          setVerifyingCatalog(false);
          setCatalogCheckAttempted(true);
        }
      });
    return () => { cancelled = true; };
  }, [admitted, supported, plugin.sourceKind, catalogVerified, catalogCheckAttempted, connection, connectionState?.status, connectionState?.officialPluginCatalogAvailable, activeRegistry]);

  const iframeRef = useRef<HTMLIFrameElement>(null);
  const [domainPrompt, setDomainPrompt] = useState<DomainPromptState | null>(null);
  const domainPromptRef = useRef<DomainPromptState | null>(null);
  domainPromptRef.current = domainPrompt;

  const frameTitle = title ?? (locale === "zh" ? plugin.manifest.nameZh ?? plugin.manifest.name : plugin.manifest.name);
  const grantedDomainsKey = plugin.grantedDomains.join(",");
  const bundleReady = plugin.bundleHtml.length > 0;
  const hasPluginAgent = plugin.grantedCapabilities.includes("plugin.agent");
  const agentUserId = connectionState?.user?.role === "owner" ? connectionState.user.id : undefined;
  // Replace the iframe on a routing change so a queued message from the old
  // frame cannot acquire an attachment on the newly selected conversation.
  const agentFrameKey = useMemo(() => hasPluginAgent ? Math.random().toString(36).slice(2) : "",
    [hasPluginAgent, connection, agentUserId, conversationId, windowId, tabId]);
  const frameKey = `${agentFrameKey}:${activeRegistry.dataScopeFor(plugin)}:${plugin.grantedCapabilities.join(",")}:${plugin.manifest.id}:${plugin.manifest.version}:${plugin.manifest.artifact.sha256}:${plugin.installedAt}:${grantedDomainsKey}:${bundleReady ? "1" : "0"}:${admitted ? "1" : "0"}`;
  const nodeConsent = useCanvasNodeConsent(pluginAgentVisible ? frameKey : "hidden");
  const sensitiveActions = useMemo(() => createPluginSensitiveActionGate(), [frameKey]);
  useLayoutEffect(() => () => sensitiveActions.cancel(), [sensitiveActions]);
  const sandboxSrc = resolvePluginSandboxSrc();
  const allowWasm = plugin.grantedCapabilities.includes("runtime.wasm");
  const wrappedDoc = useMemo(
    () => (admitted && bundleReady
      ? wrapSandboxedDocument(plugin.bundleHtml, isOfficialCanvas ? [] : plugin.grantedDomains, { allowWasm, desktopPanel: !!panel })
      : ""),
    [admitted, bundleReady, plugin, isOfficialCanvas, allowWasm, panel],
  );

  const readyFrame = useRef<Window | null>(null);
  const ticket = useRef<string | undefined>(undefined);
  const scratchpad = !!panel && plugin.bundleHtml === QUICK_SCRATCHPAD_BUNDLE_HTML;
  // A Bot turn can be in upload or approval before it receives a turn ID.
  // Never evict guests with live bridges, even if they offer a checkpoint.
  const canSleep = !plugin.grantedCapabilities.some(cap =>
    cap === "bot.bridge" || cap === "plugin.agent" || cap === "canvas.agent");
  const notifyPanel = useCallback((ready: boolean) => {
    if (!panel) return;
    const target = iframeRef.current?.contentWindow;
    if (!target || (!ready && readyFrame.current !== target)) return;
    if (ready) {
      if (readyFrame.current === target) return;
      readyFrame.current = target;
    }
    ticket.current = !pluginAgentVisible && canSleep ? crypto.randomUUID() : undefined;
    target.postMessage({
      protocol: PLUGIN_HOST_PROTOCOL, type: "host.panel", visible: pluginAgentVisible,
      ticket: ticket.current, ...(ready && !scratchpad ? { restore: panel.slot.restore } : {}),
    }, "*");
    if (ready && !scratchpad) panel.slot.restore = undefined;
  }, [panel, pluginAgentVisible, canSleep, scratchpad]);
  useLayoutEffect(() => { notifyPanel(false); }, [notifyPanel]);

  const initializedKeyRef = useRef<string>("");
  const latestInitRef = useRef({ title: frameTitle, document: wrappedDoc });
  latestInitRef.current = { title: frameTitle, document: wrappedDoc };

  const latestContextRef = useRef({
    pluginId: plugin.manifest.id,
    registry: activeRegistry,
    grantedCapabilities: plugin.grantedCapabilities,
    grantedDomains: plugin.grantedDomains,
    locale,
  });
  latestContextRef.current = {
    pluginId: plugin.manifest.id,
    registry: activeRegistry,
    grantedCapabilities: plugin.grantedCapabilities,
    grantedDomains: plugin.grantedDomains,
    locale,
  };

  const initialize = useCallback(() => {
    const frameWindow = iframeRef.current?.contentWindow;
    if (!frameWindow || !latestInitRef.current.document || initializedKeyRef.current === frameKey) return;
    initializedKeyRef.current = frameKey;
    frameWindow.postMessage(
      {
        type: "tarobird-plugin-init",
        title: latestInitRef.current.title,
        document: latestInitRef.current.document,
      },
      "*",
    );
  }, [frameKey]);

  const canvasAgentClients = useMemo(() => new Map<string, Window>(), [connection, conversationId, windowId, tabId, frameKey]);
  const canvasAgent = useMemo<CanvasAgentBridgeAdapter | undefined>(() => {
    if (!isOfficialCanvas || !connection || !conversationId || !windowId || !tabId || !plugin.grantedCapabilities.includes("canvas.agent")) {
      return undefined;
    }
    const isCurrent = (frame: Window) =>
      iframeRef.current?.contentWindow === frame && activeRegistry.isActive(plugin);
    const assertClient = (clientId: string) => {
      const frame = canvasAgentClients.get(clientId);
      if (!frame || !isCurrent(frame)) throw new Error("canvas_agent_offline");
    };
    return {
      async connect(clientId) {
        const frame = iframeRef.current?.contentWindow;
        if (!frame || !isCurrent(frame)) throw new Error("canvas_agent_offline");
        if (canvasAgentClients.has(clientId)) throw new Error("canvas_agent_already_attached");
        // Record the attachment before token issuance so iframe cleanup can
        // cancel an in-flight attach as well as an already connected one.
        canvasAgentClients.set(clientId, frame);
        let attachedHere = false;
        try {
          const attached = await connection.canvasAgentAttach(conversationId, windowId, tabId, clientId, event => {
            if (canvasAgentClients.get(clientId) !== frame || !isCurrent(frame)) return;
            if (event.event === "closed") canvasAgentClients.delete(clientId);
            frame.postMessage({
              protocol: PLUGIN_HOST_PROTOCOL,
              type: `canvas.agent.${event.event}`,
              clientId,
              ...(event.data ?? {}),
            }, "*");
          });
          attachedHere = true;
          assertClient(clientId);
          return { connected: true, protocolVersion: attached.protocolVersion, conversationId: attached.conversationId };
        } catch (error) {
          if (canvasAgentClients.get(clientId) === frame) {
            canvasAgentClients.delete(clientId);
            if (attachedHere) void connection.canvasAgentDetach(clientId, true).catch(() => undefined);
          }
          throw error;
        }
      },
      async disconnect(clientId) {
        assertClient(clientId);
        canvasAgentClients.delete(clientId);
        return connection.canvasAgentDetach(clientId, true);
      },
      async sendState(clientId, snapshot) {
        assertClient(clientId);
        const response = await connection.canvasAgentRequest(clientId, "state", {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ snapshot }),
        });
        return response.ok;
      },
      async activate(clientId) {
        assertClient(clientId);
        return (await connection.canvasAgentRequest(clientId, "activate", { method: "POST" })).ok;
      },
      async sendResult(clientId, requestId, payload) {
        assertClient(clientId);
        const response = await connection.canvasAgentRequest(clientId, "result", {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ requestId, ...payload }),
        });
        return response.ok;
      },
    };
  }, [connection, conversationId, windowId, tabId, plugin, activeRegistry, canvasAgentClients, isOfficialCanvas]);

  useLayoutEffect(() => () => {
    for (const clientId of canvasAgentClients.keys()) {
      void connection?.canvasAgentDetach(clientId, true).catch(() => undefined);
    }
    canvasAgentClients.clear();
  }, [connection, canvasAgentClients]);

  const mountFallbackTabId = useMemo(
    () => `side_${plugin.manifest.id.replace(/[^A-Za-z0-9_-]/g, "_")}_${Math.random().toString(36).slice(2, 10)}`,
    [plugin.manifest.id],
  );
  const effectiveWindowId = windowId ?? "side_panel";
  const effectiveTabId = tabId ?? mountFallbackTabId;
  const pluginAgent = useMemo(() => {
    if (!connection || !conversationId || !agentUserId || !hasPluginAgent) return undefined;
    return createPluginAgentBridge({
      connection,
      pluginId: plugin.manifest.id,
      title: () => latestInitRef.current.title,
      conversationId,
      windowId: effectiveWindowId,
      tabId: effectiveTabId,
      isCurrent: () => !connection.isClosed && !connection.isReadOnly
        && connection.state.user?.id === agentUserId && connection.state.user?.role === "owner"
        && !!iframeRef.current?.contentWindow && activeRegistry.isActive(plugin),
      onEvent: (clientId, event) => iframeRef.current?.contentWindow?.postMessage({
        ...(event.data ?? {}),
        protocol: PLUGIN_HOST_PROTOCOL,
        type: `plugin.agent.${event.event}`,
        clientId,
      }, "*"),
    });
  }, [connection, conversationId, effectiveWindowId, effectiveTabId, plugin, activeRegistry, agentUserId, hasPluginAgent, frameKey]);

  useLayoutEffect(() => () => pluginAgent?.dispose(), [pluginAgent]);
  useLayoutEffect(() => {
    pluginAgent?.setVisible(pluginAgentVisible);
    // A confirmation belongs to the visible guest. A background tab may
    // receive the result of an approved turn, never request fresh consent.
    if (!pluginAgentVisible) {
      sensitiveActions.cancel();
      if (domainPromptRef.current) {
        domainPromptRef.current.resolve({ granted: false });
        domainPromptRef.current = null;
        setDomainPrompt(null);
      }
    }
  }, [pluginAgent, pluginAgentVisible, sensitiveActions]);

  const botBridge = useMemo<BotBridgeAdapter | undefined>(() => {
    if (!connection || !plugin.grantedCapabilities.includes("bot.bridge")) {
      return undefined;
    }
    return createPluginBotBridge({
      connection,
      currentConversationId: conversationId,
      isActive: () => !!iframeRef.current?.contentWindow && activeRegistry.isActive(plugin),
      onTurnUpdate: (snapshot) => {
        const frame = iframeRef.current?.contentWindow;
        if (!frame || !activeRegistry.isActive(plugin)) return;
        frame.postMessage({
          protocol: PLUGIN_HOST_PROTOCOL,
          type: "bot.turn.update",
          ...snapshot,
        }, "*");
      },
    });
  }, [connection, connectionState?.user?.id, conversationId, plugin, activeRegistry, frameKey]);

  useLayoutEffect(() => () => {
    botBridge?.dispose();
  }, [botBridge]);

  // Cancel any pending domain confirmation modal if the frame unmounts.
  useEffect(() => () => {
    if (domainPromptRef.current) {
      domainPromptRef.current.resolve({ granted: false });
      domainPromptRef.current = null;
    }
  }, []);

  // Push live locale/theme/domain context updates to the guest without reloading the iframe.
  useEffect(() => {
    const frameWindow = iframeRef.current?.contentWindow;
    if (!frameWindow || initializedKeyRef.current !== frameKey) return;
    frameWindow.postMessage(
      {
        protocol: PLUGIN_HOST_PROTOCOL,
        type: "host.context",
        theme: resolvePluginTheme(),
        locale,
        grantedDomains: [...plugin.grantedDomains],
      },
      "*",
    );
  }, [locale, frameKey, plugin.grantedDomains]);

  useLayoutEffect(() => {
    if (!admitted || !bundleReady || activeRegistry.getPlugin(plugin.manifest.id) !== plugin) return;
    const onMessage = (event: MessageEvent) => {
      const frameWindow = iframeRef.current?.contentWindow;
      if (!frameWindow || event.source !== frameWindow) return;
      if (event.data && typeof event.data === "object" && (event.data as Record<string, unknown>).type === "tarobird-plugin-shell-ready") {
        initialize();
        return;
      }
      const ctx = latestContextRef.current;
      if (!ctx.registry.isActive(plugin)) return;
      if (panel && event.data?.protocol === PLUGIN_HOST_PROTOCOL && !event.data.method) {
        if (event.data.type === "panel.ready") {
          notifyPanel(true);
          return;
        }
        if (event.data.type === "panel.saved") {
          if (!pluginAgentVisible && ticket.current && event.data.ticket === ticket.current) {
            ticket.current = undefined;
            panel.pool.offer(panel.slot, event.data.state);
          }
          return;
        }
      }
      const scopeId = ctx.registry.dataScopeFor(plugin);
      const isActive = () => iframeRef.current?.contentWindow === frameWindow && ctx.registry.isActive(plugin);
      const canPrompt = () => pluginAgentVisible && isActive() && !!iframeRef.current?.getClientRects().length;
      const dispatch = () => handlePluginHostMessage(event.data, {
        pluginId: ctx.pluginId,
        scopeId,
        officialBundledCanvas: ctx.registry.isActive(plugin) && isOfficialCanvas,
        declaredDomains: plugin.manifest.domains,
        confirmNode: request => canPrompt() ? nodeConsent.confirm(request) : Promise.resolve(false),
        active: isActive,
        runSensitiveAction: (action, run) => sensitiveActions.run(frameTitle, action, run, canPrompt),
        grantedCapabilities: ctx.grantedCapabilities,
        grantedDomains: ctx.grantedDomains,
        theme: resolvePluginTheme(),
        locale: ctx.locale,
        storage: ctx.registry.storage,
        kvStore: ctx.registry.kvStore,
        credentialVault: ctx.registry.credentialVault,
        exportWorkspace: async (filename, content, mime) => {
          const blob = new Blob([typeof content === "string" ? content : new Uint8Array(content)], { type: mime ?? "application/json" });
          return exportAttachment(blob, filename);
        },
        requestDomain: (domain, reason) => new Promise((resolve) => {
          if (!canPrompt()) return resolve({ granted: false });
          if (domainPromptRef.current) {
            domainPromptRef.current.resolve({ granted: false });
          }
          setDomainPrompt({ domain, reason, resolve });
        }),
        canvasAgent,
        pluginAgent,
        botBridge,
      });
      const method = event.data?.method;
      const padRead = scratchpad && method === "storage.get" && event.data?.key === "text";
      const operation = typeof method === "string" && /^(?:storage\.|credentials\.|canvas\.(?:data|nodes)\.)/.test(method)
        ? ctx.registry.runStorageOperation(plugin, dispatch)
        : dispatch();
      void operation
        .then((response) => {
          if (response && iframeRef.current?.contentWindow === frameWindow && ctx.registry.isActive(plugin)) {
            // A different conversation may have updated the device-wide pad
            // while this tab slept. Restore its own snapshot on its first read.
            if (padRead && panel && panel.slot.restore !== undefined) {
              frameWindow.postMessage({ protocol: PLUGIN_HOST_PROTOCOL, id: response.id, ok: true, result: panel.slot.restore }, "*");
              panel.slot.restore = undefined;
            } else frameWindow.postMessage(response, "*");
            if (padRead) frameWindow.postMessage({ protocol: PLUGIN_HOST_PROTOCOL, type: "host.padLoaded" }, "*");
          }
        })
        .catch(() => {
          const raw = event.data as Record<string, unknown> | null;
          if (raw && typeof raw === "object" && raw.protocol === PLUGIN_HOST_PROTOCOL && typeof raw.id === "string" && iframeRef.current?.contentWindow === frameWindow) {
            frameWindow.postMessage({ protocol: PLUGIN_HOST_PROTOCOL, id: raw.id, ok: false, error: "host_error" }, "*");
          }
        });
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [admitted, bundleReady, frameKey, initialize, canvasAgent, pluginAgent, pluginAgentVisible, panel, notifyPanel, scratchpad, botBridge, plugin, activeRegistry, sensitiveActions, frameTitle, isOfficialCanvas]);

  if (!supported) {
    return (
      <div className="plugin-sandbox-unavailable" role="status">
        {t("当前版本缺少插件隔离运行支持，请更新 App 或系统后重试。")}
      </div>
    );
  }

  if (bundleReady && !admitted && plugin.fileSignature) {
    return <div className="plugin-sandbox-unavailable" role="status">{
      fileError === "invalid" ? t("插件签名验证失败，无法打开。")
        : fileError === "unavailable" ? t("当前无法验证插件包签名。请连接支持插件验证的主机后重试。")
        : canVerifyFile || connectionState?.status === "connecting"
        ? t("正在加载插件沙箱…") : t("请连接支持插件文件验签的主机，再打开此插件。")
    }</div>;
  }
  if (bundleReady && !admitted && !verifyingCatalog && !awaitingCatalogCheck) {
    return <div className="plugin-sandbox-unavailable" role="status">{t("此版本暂不运行未经审核的 HTML 插件。")}</div>;
  }

  if (!bundleReady || !admitted) {
    return (
      <div className="plugin-sandbox-unavailable" role="status">
        {t("正在加载插件沙箱…")}
      </div>
    );
  }

  return (
    <div className="plugin-sandbox-host" style={{ position: "relative", width: "100%", height: "100%" }}>
      <iframe
        key={frameKey}
        ref={iframeRef}
        className="plugin-sandbox-frame"
        title={frameTitle}
        sandbox="allow-scripts allow-forms"
        referrerPolicy="no-referrer"
        allow="camera 'none'; microphone 'none'; geolocation 'none'; clipboard-read 'none'; clipboard-write 'none'"
        src={sandboxSrc}
        onLoad={initialize}
      />
      {nodeConsent.dialog}
      {domainPrompt && (
        <div className="plugin-consent-backdrop" role="presentation" style={{ position: "absolute", inset: 0, zIndex: 20 }}>
          <section className="plugin-consent-box" role="alertdialog" aria-label={t("授权插件访问新域名")}>
            <header>
              <strong>{t("允许「{0}」访问此域名？", frameTitle)}</strong>
            </header>
            <p className="muted">
              {t("插件请求将其沙箱网络白名单扩展到以下公网 HTTPS 域名：")}
            </p>
            <p><code>{domainPrompt.domain}</code></p>
            {domainPrompt.reason && <p className="muted">{domainPrompt.reason}</p>}
            <p className="muted">
              {t("仅在信任该自定义 API 地址时允许；授权后插件沙箱将重新加载以生效。")}
              {panel && t("此插件在所有对话中的面板都会重新加载，请先保存进度。")}
            </p>
            <div className="plugin-consent-actions">
              <button
                type="button"
                className="secondary"
                onClick={() => {
                  const current = domainPrompt;
                  setDomainPrompt(null);
                  current.resolve({ granted: false });
                }}
              >
                {t("拒绝")}
              </button>
              <button
                type="button"
                className="primary"
                onClick={() => {
                  const current = domainPrompt;
                  setDomainPrompt(null);
                  const granted = activeRegistry.grantDomain(plugin.manifest.id, current.domain);
                  const updated = activeRegistry.getPlugin(plugin.manifest.id);
                  current.resolve({
                    granted: !!granted,
                    ...(granted ? { domain: granted } : {}),
                    ...(updated ? { grantedDomains: [...updated.grantedDomains] } : {}),
                  });
                }}
              >
                {t("允许并重载")}
              </button>
            </div>
          </section>
        </div>
      )}
    </div>
  );
}
