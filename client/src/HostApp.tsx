import { BotMessageHostsContext, LocalHostKeyContext } from "./bot-message-hosts.js";
import { RELAY_CERT_ALERT_CONVERSATION_ID } from "../../src/client-protocol/relay-cert-alerts.js";
import { WorkbenchLibraryContext, type WorkbenchFileRequest, type WorkbenchFileTarget, type WorkbenchLibraryHost } from "./workbench-library-context.js";
import { workbenchScope } from "./workbench-model.js";
import { GlobalPinSection } from "./GlobalPinSection.js";
import { buildConversationRows, navigationItems } from "./conversation-inbox.js";
import { conversationPendingQuestionTotal, conversationUnreadTotal, filterUnreadHostItems, hasHiddenInboxFilterMatches, isUnreadSelectionTarget, sidebarWorkingTotal, type InboxFilter } from './conversation-unread.js';
import { flushWidgetStateWithin } from "./widget-state-lifecycle.js";
import { ConversationBulkProvider, ConversationBulkToolbar } from './ConversationBulkSelection.js';
import { localControllerMessage, localHostStartFailureMessage } from "./local-controller-message.js";
import { LocalHostStartButton, LocalHostStartError, type LocalHostStartControl } from "./LocalHostStart.js";
import { QUIT_HOST_STATUS_EVENT, inspectLocalHost, localHostStopFailureMessage, stopLocalHost, takeLaunchHostStart, workingBotCount, type LocalHostStopControl } from "./local-host-run.js";
import { coalescedReader } from "./coalesced-reader.js";
import { shareDirectory } from "./share-directory.js";
import type { OpenNetwork, NetworkNavigationGuard } from "./network-navigation.js";
import { FolderListOptions } from "./ConversationFolders.js";
import type { AgentBusNavigation } from "./AgentBusList.js";
import { TeamworkList, useTeamworkSidebarLists, type TeamworkListSource } from "./teamwork/TeamworkList.js";
import type { MobileTeamworkListProps } from "./teamwork/MobileTeamworkList.js";
import { TeamworkErrorBoundary } from "./teamwork/TeamworkErrorBoundary.js";
import { teamworkRuntime } from "./teamwork/runtime-manager.js";
import { watchTeamworkNotifications, type TeamworkNotificationFocus } from "./teamwork/notifications.js";
import { onlineTeamworkConnection, primaryTeamworkHost, teamworkStorageTarget, watchTeamworkRunWrites } from "./teamwork/storage.js";
const WideMobileTeamworkList = lazy(() => import("./teamwork/MobileTeamworkList.js").then(m => ({ default: m.WideMobileTeamworkList })));
const TeamworkWorkspace = lazy(() => import("./teamwork/TeamworkWorkspace.js").then(m => ({ default: m.TeamworkWorkspace })));
import type { AdhdSidebarOptions } from "./AdhdBoard.js";
import { adhdBoardSupported, adhdSupported, type AdhdPaneRef } from "./adhd-board-state.js";
import { timeoutSignal } from "./abort-signals.js";
import { DisconnectedBotsSwitch, HostGroupingSwitch, SidebarLayoutSwitch, SidebarOverviewContext, emptyInboxFilterMessage } from "./SidebarLayoutSwitch.js";
import { OverviewBoard, OverviewSidebar, OverviewSummary, type OverviewHost } from "./ConversationOverview.js";
import { Sidebar } from "./Sidebar.js";
import { BrandName } from "./BrandScenes.js";
import { defaultNetworkName } from "./network-name.js";
import { canOfferDesktopJoin, readDesktopJoinIntent, writeDesktopJoinIntent, type DesktopJoinIntent } from "./desktop-join-intent.js";
import { electronBridge, invoke, isDesktop, isElectron } from "./desktop-bridge.js";
import { buildTrayActivity, currentTrayConversation, readTrayReplyAuthors, type TrayConversationTarget, type TrayReplyAuthors } from "./windows-tray-activity.js";
import { DesktopUpdateNotice, startDesktopUpdateChecks } from "./DesktopUpdates.js";
import { clearWorkbenchBrowserData } from "./workbench-reset.js";
import { clearHostWakeConfig } from "./host-wake.js";
import { maintainSystemPush } from "./system-push.js";
import { maintainUnifiedPush, unregisterHostNotifications, migrateLegacyUnifiedPush } from "./unifiedpush.js";
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentType, type ReactNode, type RefObject } from "react";
import { addGlobalListener } from "./global-event-hub.js";
import { LoaderCircle, Monitor, Plus } from "lucide-react";
import { HostRegistry, type RuntimeHost } from "./host-registry.js";
import { browserPeerRouteUnavailable, HostConnections, networkHostBlocked, type ConnectedHost } from "./host-connections.js";
import { connectionErrorMessage } from "./connection-verification.js";
import { beforePairRefusalMessage, existingHostPairingStatus, savedHostIssue, type ExistingHostStatus } from "./saved-host-status.js";
import { browserPeerRouteLabel } from "./browser-peer-routes.js";
import { useCrossHostFolderOrderSync } from "./use-cross-host-folder-order.js";
import { prepareLocalController, recoverLocalController, startLocalHost, watchLocalHostRecovery, type LocalControllerIssue } from "./local-controller.js";
import { LocalControllerStartupError, type StartupAttempt } from "./startup-diagnostics.js";
import { StartupFailure } from "./StartupFailure.js";
import { AutoHostDialog } from "./AutoHostDialog.js";
import { cache, ClientCache, defaultPreferences, type Identity, type Preferences, type SidebarLayout, type ConversationActivity } from "./storage.js";
import type { Conversation } from "../../src/client-protocol/index.js";
import type { Bot, HubConnection } from "./connection.js";
import { conversationsMatching } from "./conversation-query.js";
import type { SidebarSlice } from "./ConversationList.js";
import { SidebarBotSettingsProvider } from "./SidebarBotSettings.js";
import { AvatarProvider } from "./Avatar.js";
import { BotReferences } from "./BotReferences.js";
import { BrandMark } from "./BrandScenes.js";
import { CreationDialog } from "./CreationDialog.js";
import { PageLoadBoundary } from "./PageLoadBoundary.js";
import { RuntimeHostContext } from "./RuntimeHost.js";
import { applyAppearance, syncThemeColor } from "./appearance.js";
import { listedConversations, setTicketConversationsVisible, useTicketConversationsVisible } from "./dispatcher.js";
import type { ForwardHostTarget } from "./cross-host-forward.js";
import { deleteNativeIdentity, flushDeferredPairingLink, installNativeEvents, nativePlatform, PAIRING_LINK_EVENT, updateBadge, type PairingLinkDetail } from "./native.js";
import { pairingInviteError } from "./pairing-invite-errors.js";
import { useBackAction } from "./back-navigation.js";
import { installPushActions } from "./notifications.js";
import { ListenerScope } from "./listener-scope.js";
import { clearHostPush } from "./notifications.js";
import { clearHostShares } from "./share-inbox.js";
import { hostCleanupError, pairingState, pairingStateLabel } from "./pairing-state.js";
import type { ResetStep } from "./local-reset.js";
import { setLocale, t, useLocale } from "./i18n.js";
import "./hosts.css";
import type { MobileHost, MobileInboxState, MobileScrollPositions, MobileTab } from "./MobileHome.js";
import { HostPlatformIcon } from "./HostSourceBadge.js";
import { hostNameSchema, hostProfileSchema } from "../../src/client-protocol/host-profile.js";
import { HubHttpError } from "./http-error.js";
import { inspectBrowserPairingHash, stripBrowserPairingHash, type ConnectPayload } from "./web-browser.js";

const AdhdBoard = lazy(() => import("./AdhdBoard.js").then(module => ({ default: module.AdhdBoard })));
const ConnectionPanel = lazy(() => import("./ConnectionPanel.js").then(module => ({ default: module.ConnectionPanel })));
const NetworkManager = lazy(() => import("./NetworkManager.js").then(module => ({ default: module.NetworkManager })));
const PreferencesPanel = lazy(() => import("./PreferencesPanel.js").then(module => ({ default: module.PreferencesPanel })));
const CombinedSidebar = lazy(() => import("./CombinedSidebar.js").then(module => ({ default: module.CombinedSidebar })));
const RecentSidebar = lazy(() => import("./RecentSidebar.js").then(module => ({ default: module.RecentSidebar })));
const ConversationList = lazy(() => import("./ConversationList.js").then(module => ({ default: module.ConversationList })));
const LocalReset = lazy(() => import("./LocalReset.js").then(module => ({ default: module.LocalReset })));
import type { UsageOverviewHostSource } from "./UsageOverviewWorkspace.js";

export type HostCommand = { serial: number; kind: "archive-selection" | "connection-settings" | "app-settings" | "bot-capabilities" | "bot-operations" | "bot-settings" | "select" | "bot" | "group" | "direct" | "schedule" | "home" | "search-history"; conversationId?: string; conversationIds?: string[]; messageId?: string; botId?: string; showGroupItems?: boolean; tab?: MobileTab; query?: string };
export type HostDirectory = { conversations: Conversation[]; activity: Record<string, ConversationActivity>; pins: string[]; globalPins?: string[]; bots: Bot[]; traySession?: number; trayAuthors?: TrayReplyAuthors };
export type ManagedWorkspace = {
  updateFooterVisibility: (hostId: string, visible: boolean) => void;
  host: RuntimeHost; active: boolean; command?: HostCommand;
  /** Verified native host identity; loopback routes alone do not establish locality. */
  localHost?: boolean;
  networkNotice?: ReactNode;
  openAdhd?: () => void;
  openAgentBus?: () => void;
  openUsageOverview?: () => void;
  closeUsageOverview?: () => void;
  usageOverviewOpen?: boolean;
  usageOverviewHosts?: readonly UsageOverviewHostSource[];
  /** Opens Team work on a new blank workflow (the ＋ menu item). */
  createTeamwork?: () => void;
  adhdBlocked?: boolean;
  sidebarCollapsed?: boolean;
  toggleSidebar?: () => void;
  lifecycleChanged: (registration: string, busy: boolean, dirty: boolean, saving: boolean, panels: boolean) => void;
  controls: ReactNode; navigation: (current: HostDirectory & { selected: string }, query?: string) => ReactNode;
  unreadCount: number;
  /** Questions waiting for the owner's answer, for the 待处理 filter. */
  pendingCount: number;
  /** Conversations classified as working by Conversation Overview, for the 工作中 filter. */
  workingCount: number;
  inboxFilter?: InboxFilter;
  changeInboxFilter: (value: InboxFilter | undefined) => void;
  /** This host's coalesced DirectoryObserver result, once its first read completed. */
  directory?: HostDirectory;
  mobileHosts: (current: HostDirectory) => MobileHost[];
  mobileTab: MobileTab;
  mobileTeamwork?: MobileTeamworkListProps;
  openMobileTeamworkList?: () => void;
  setMobileTab: (value: MobileTab) => void;
  mobileInbox: MobileInboxState;
  updateMobileInbox: (value: MobileInboxState) => void;
  mobileScrollPositions: RefObject<MobileScrollPositions>;
  mobileSelect: (id: string, value: Omit<HostCommand, "serial">) => void;
  activeConversation?: { hostId: string; conversationId: string };
  conversationsArchived: (hostId: string, ids: string[]) => void;
  manageHosts: OpenNetwork; manageConnections: OpenNetwork; addHost: () => void;
  /** More than one paired host: host scope is shown in the sidebar and header. */
  multiHost: boolean;
  /** Owner-picked mockup 29 A: the footer menu lists the paired hosts so one click switches to another. */
  hostSwitch?: { hosts: { id: string; name: string; connection?: HubConnection }[]; select: (id: string) => void };
  /** Total non-blocked registered host count (even while a host is temporarily unready). */
  registeredHostCount?: number;
  /** Session Host filter ID ("" = all hosts), shared with the desktop Host menu. */
  hostFilter: string;
  /** Non-blocked Host choices offered by the phone Messages Host switcher. */
  hostFilterOptions: { id: string; name: string }[];
  /** Changes the phone session Host filter while keeping MobileHome open on Messages. */
  changeMobileHostFilter: (hostId: string) => void;
  preferences: Preferences; updatePreferences: (value: Preferences) => void;
  create: (kind: "bot" | "group" | "direct" | "schedule", options?: { ignoreFilter?: boolean }) => void;
  selection: (id: string) => void;
  conversationOpened: () => void;
  consumed: (serial: number) => void;
  shareHosts: { hubKey: string; deviceId: string; name: string; open: (conversationId: string) => void }[];
  resourceHosts?: { id: string; name: string; connection: HubConnection }[];
  forwardHosts?: (current: HostDirectory) => ForwardHostTarget[];
  openForwardedConversation?: (hostId: string, conversationId: string, messageId?: string) => void;
};
export type ConversationPane = {
  conversationId: string; host: RuntimeHost; visible: boolean; focused: boolean;
  expanded: boolean; expandForWorkbench: () => void;
  headerLeading?: ReactNode; headerMeta?: ReactNode; headerTrailing?: ReactNode;
  directory: HostDirectory;
  forwardHosts?: ForwardHostTarget[];
  openForwardedConversation?: (hostId: string, conversationId: string, messageId?: string) => void;
  preferences: Preferences; updatePreferences: (value: Preferences) => void;
  navigate: (conversationId: string, messageId?: string, createdTitle?: string) => void;
  replace: (conversationId: string) => void;
  busyChanged: (busy: boolean, unsaved: boolean, saving: boolean) => void; localHost?: boolean;
  focusRequest?: { serial: number; messageId?: string };
  focusHandled: (serial: number) => void;
  microphoneBusy: boolean; claimMicrophone: () => boolean; releaseMicrophone: () => void;
};
export type WorkspaceProps = { connection: HubConnection; forget: () => Promise<void>; shell?: ManagedWorkspace; pane?: ConversationPane };
export type BrowserPairingImport = { serial: number; source?: "browser" | "deep-link"; payload?: ConnectPayload; error?: string };
export type PairingProps = {
  connected: (identity: Identity) => void | Promise<void>;
  pendingConnection?: HubConnection;
  localHostReady?: boolean;
  manage?: () => void;
  manageConnections?: () => void;
  existingHostStatus?: (publicKey: string) => ExistingHostStatus | undefined;
  browserImport?: BrowserPairingImport;
  consumeBrowserImport?: (serial: number) => void;
  save?: (identity: Identity, hostName: string) => Promise<void>;
  beforePair?: (publicKey: string) => Promise<void>;
  discard?: (identity: Identity) => Promise<void>;
  cancel?: () => void;
};

/** Directory reads never scan message bodies. Each callback retains its host and
 * registration; changing the visible host has no transport lifecycle effect. */
function DirectoryObserver({ entry, changed, windowsTray }: { entry: ConnectedHost; changed: (id: string, registration: string, value: HostDirectory) => void; windowsTray: boolean }) {
  const connection = entry.connection!;
  const requestDirectory = useRef<() => void>(() => {});
  const revision = useSyncExternalStore((f) => connection.subscribe(f), () => connection.state.cacheRevision);
  const readTraySession = () => windowsTray && connection.state.status === "online" && !connection.state.syncProgress ? connection.sessionEpoch : undefined;
  const traySession = useSyncExternalStore((f) => connection.subscribe(f), readTraySession);
  const bots = connection.state.bots, status = connection.state.status;
  useEffect(() => maintainSystemPush(connection), [connection]);
  useEffect(() => {
    if (status !== "online") return;
    let disposed = false; let stop: (() => void) | undefined;
    void maintainUnifiedPush(connection).then((cleanup) => { if (disposed) cleanup(); else stop = cleanup; }).catch(() => undefined);
    return () => { disposed = true; stop?.(); };
  }, [connection, status]);
  useEffect(() => {
    let previousAuthors: TrayReplyAuthors = Object.create(null);
    const reader = coalescedReader(async () => {
      const traySession = readTraySession();
      const [conversations, activity, pins, saved, globalPins] = await Promise.all([connection.cache.conversations(), connection.cache.activity(), connection.cache.pins(), connection.cache.botNames(), connection.cache.pins("global")]);
      const trayAuthors = traySession === undefined ? undefined : await readTrayReplyAuthors(connection, conversations, activity, previousAuthors).catch(() => undefined);
      previousAuthors = trayAuthors ?? Object.create(null);
      return { conversations, activity, pins, globalPins, traySession, trayAuthors,
        bots: connection.state.bots.length || connection.state.status === "online" ? connection.state.bots : saved.filter(bot => !bot.deletedAt).map((bot) => ({ engine: "", model: "", effort: "", ...bot, online: 0 })),
      };
    }, value => changed(entry.host.id, entry.host.registrationId, value));
    requestDirectory.current = reader.request;
    const unsubscribe = connection.cache.subscribeSortTimeBackfill(reader.request);
    return () => { unsubscribe(); reader.close(); requestDirectory.current = () => {}; };
  }, [connection, entry.host.id, entry.host.registrationId, changed, windowsTray]);
  useEffect(() => requestDirectory.current(), [connection, revision, bots, status, traySession, entry.host.id, entry.host.registrationId, changed]);
  return null;
}

type HostAppProps = { Workspace: ComponentType<WorkspaceProps>; Pairing: ComponentType<PairingProps> };
// Fast Refresh preserves useState but reruns effect cleanup. The inner shell
// owns permanently closable registry/cache handles, so a dev module update must
// remount it. Vite timestamps import.meta.url for both direct and propagated
// dependency updates. Ordinary renders and production always keep a stable key.
const hostLifetimeKey = import.meta.hot ? import.meta.url : "production";
function hostConnectionLabel(entry: ConnectedHost): string {
  return entry.connection?.state.status === "online" ? t("已连接") : browserPeerRouteUnavailable(entry.host.publicKey, entry) ? browserPeerRouteLabel() : t("离线");
}

export function HostApp(props: HostAppProps) {
  return <HostAppSession key={hostLifetimeKey} {...props}/>;
}

function HostAppSession({ Workspace, Pairing }: HostAppProps) {
  useLocale();
  const nativeTeamworkDevice = ["ios", "android"].includes(nativePlatform());
  const windowsTray = isElectron() && window.tarobotDesktop?.platform === "win32";
  const [registry] = useState(() => new HostRegistry());
  const subscribeBoardWindow = useCallback((notify: () => void) => {
    let frame = 0;
    const schedule = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => { frame = 0; notify(); });
    };
    const off = addGlobalListener(window, "resize", schedule);
    return () => { cancelAnimationFrame(frame); off(); };
  }, []);
  // Agent Bus stays desktop-only; the ADHD board also opens on a wide iPad or unfolded iPhone.
  const desktopBoard = useSyncExternalStore(subscribeBoardWindow, () => adhdSupported(nativePlatform(), innerWidth));
  const adhdBoard = useSyncExternalStore(subscribeBoardWindow, () => adhdBoardSupported(nativePlatform(), innerWidth, innerHeight, navigator.userAgent));
  const [adhd, setAdhd] = useState(false);
  // 全览 opened over the main area (B). Not remembered: 全览 always opens in the sidebar (A).
  const [overviewExpanded, setOverviewExpanded] = useState(false);
  const [updateFooterHost, setUpdateFooterHost] = useState<string>();
  const updateFooterVisibility = useCallback((hostId: string, visible: boolean) => {
    setUpdateFooterHost((current) => visible ? hostId : current === hostId ? undefined : current);
  }, []);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const overviewWide = useSyncExternalStore(subscribeBoardWindow, () => innerWidth > 760);
  const restoreOverviewFocus = useRef(false);
  const [busNavigation, setBusNavigation] = useState<AgentBusNavigation>();
  const [teamworkOpen, setTeamworkOpen] = useState(false);
  const [usageOverviewOpen, setUsageOverviewOpen] = useState(false);
  const teamworkLeaveGuard = useRef<((action: () => void) => void) | null>(null);
  const leaveTeamworkForNavigation = useCallback((navigate: () => void) => {
    const leave = () => {
      setTeamworkOpen(false);
      setOverviewExpanded(false);
      setUsageOverviewOpen(false);
      setMobileTab(current => current === "teamwork" ? "messages" : current);
      navigate();
    };
    if (teamworkLeaveGuard.current) teamworkLeaveGuard.current(leave);
    else leave();
  }, []);
  const [teamworkSelection, setTeamworkSelection] = useState<{ id?: string; scope?: string; blank?: boolean; phoneView?: boolean; notificationFocus?: TeamworkNotificationFocus }>();
  /** Opens a saved workflow, the first one, or (blank) a new unsaved draft. */
  const openTeamwork = (workflowId?: string, blank = false, scope = defaultTeamworkTarget.key, phoneView = false) => {
    setUsageOverviewOpen(false);
    setTeamworkSelection({ id: workflowId, scope, blank, phoneView });
    setTeamworkOpen(true);
  };
  const adhdRef = useRef(adhd); adhdRef.current = adhd;
  const [boardNavigation, setBoardNavigation] = useState<{ hostId: string; conversationId: string; messageId?: string; serial: number }>();
  const [pool] = useState(() => new HostConnections(registry));
  const [crossHostOrderSource] = useState(() => ({
    subscribe: (listener: () => void) => pool.subscribe(listener),
    getConnections: () => pool.state.hosts
      .filter(entry => entry.connection && !networkHostBlocked(entry, pool.localHostKey))
      .map(entry => entry.connection!),
  }));
  useCrossHostFolderOrderSync(crossHostOrderSource);
  const state = useSyncExternalStore((f) => pool.subscribe(f), () => pool.state);
  const [loading, setLoading] = useState(true), [legacyReset, setLegacyReset] = useState(false), [error, setError] = useState("");
  const [localStartupError, setLocalStartupError] = useState("");
  const nativeBootAttempted = useRef(false);
  const localControllerEpoch = useRef(0);
  const lastLocalNotice = useRef("");
  // The issue itself, not just its text: a stopped local host offers the
  // explicit start action (issue #63). Automatic recovery never starts it.
  const [localIssue, setLocalIssue] = useState<LocalControllerIssue>();
  const showLocalIssue = (issue?: Parameters<typeof localControllerMessage>[0]) => {
    setLocalIssue(issue);
    const message = issue ? localControllerMessage(issue) : "";
    if (message !== lastLocalNotice.current) { lastLocalNotice.current = message; setLocalStartupError(message); }
  };
  const [localStart, setLocalStart] = useState({ busy: false, error: "" });
  const localStartBusy = useRef(false);
  const localRecovery = useRef<(() => Promise<unknown>) | undefined>(undefined);
  const startLocal = async () => {
    if (localStartBusy.current) return;
    localStartBusy.current = true; setLocalStart({ busy: true, error: "" });
    const failed = (error: string) => {
      setLocalStart({ busy: false, error });
      // A banner closed while starting must not hide why the start failed.
      lastLocalNotice.current = localControllerMessage("stopped"); setLocalStartupError(lastLocalNotice.current);
    };
    try {
      const result = await startLocalHost();
      if (!result.ok) { failed(result.message); return; }
      // Reconnect through the ordinary local-controller recovery right away
      // instead of waiting for the next focus/60-second check.
      await localRecovery.current?.();
      setLocalStart({ busy: false, error: "" });
    } catch { failed(localHostStartFailureMessage()); }
    finally { localStartBusy.current = false; }
  };
  const localStartControl: LocalHostStartControl = { ...localStart, start: () => { void startLocal(); } };
  const localStopped = localIssue === "stopped";
  // Explicit "Stop local host" (#814): stays stopped until started, like
  // `tarobot stop`; the ordinary recovery then shows the stopped state.
  const [localStop, setLocalStop] = useState({ busy: false, error: "" });
  const localStopBusy = useRef(false);
  const stopLocal = async (): Promise<boolean> => {
    if (localStopBusy.current) return false;
    localStopBusy.current = true; setLocalStop({ busy: true, error: "" });
    try {
      const result = await stopLocalHost();
      if (!result.ok) { setLocalStop({ busy: false, error: result.message }); return false; }
      // The Host is already stopped; a refresh hiccup is not a stop failure.
      await Promise.resolve(localRecovery.current?.()).catch(() => undefined);
      setLocalStop({ busy: false, error: "" });
      return true;
    } catch { setLocalStop({ busy: false, error: localHostStopFailureMessage() }); return false; }
    finally { localStopBusy.current = false; }
  };
  const localStopControl: LocalHostStopControl = { ...localStop, stop: stopLocal, inspect: () => {
    const local = pool.state.hosts.find(entry => entry.host.publicKey === pool.localHostKey);
    return inspectLocalHost(pool.localHostKey, local?.connection?.state.status === "online" ? local.connection : undefined);
  } };
  // A new stopped episode starts without an earlier attempt's failure text.
  useEffect(() => { if (!localStartBusy.current) setLocalStart(old => old.error ? { busy: false, error: "" } : old); }, [localIssue]);
  const [startupAttempts, setStartupAttempts] = useState<StartupAttempt[]>();
  const [preferences, setPreferences] = useState<Preferences>(defaultPreferences);
  const [activeId, setActiveId] = useState(""), [filter, setFilter] = useState("");
  // 「本主机」 was removed (owner, 2026-12-05: 「本主机没什么用，最上面可以选主机的」): the Host menu above the list does it.
  const [historyHostId, setHistoryHostId] = useState("");
  const [mobileTab, setMobileTab] = useState<MobileTab>("messages");
  const [mobileInbox, setMobileInbox] = useState<MobileInboxState>({ query: "", filter: "all" });
  const mobileScrollPositions = useRef<MobileScrollPositions>({ messages: 0, bots: 0, teamwork: 0, me: 0, overview: 0, recent: 0 });
  const [localHostKey, setLocalHostKey] = useState("");
  pool.localHostKey = localHostKey;
  const [connections, setConnections] = useState(false);
  const [workbenchFileRequest, setWorkbenchFileRequest] = useState<WorkbenchFileRequest>();
  const [boardConnectionSettings, setBoardConnectionSettings] = useState("");
  const connectionNavigationGuard = useRef<NetworkNavigationGuard | undefined>(undefined);
  const openConnections: OpenNetwork = beforeLeave => { connectionNavigationGuard.current = beforeLeave; setConnections(true); };
  const leaveConnectionPage = (navigate: () => void) => {
    const guard = connectionNavigationGuard.current; connectionNavigationGuard.current = undefined; setConnections(false);
    if (guard) guard(navigate); else navigate();
  };
  const [joinIntent, setJoinIntent] = useState<DesktopJoinIntent | undefined>(readDesktopJoinIntent);
  const rememberJoin = (intent?: DesktopJoinIntent) => { writeDesktopJoinIntent(intent); setJoinIntent(intent); };
  const [initialJoin, setInitialJoin] = useState<{hostId:string;networkHostId:string}>();
  const [pairingEpoch, setPairingEpoch] = useState(0);
  const [pairing, setPairing] = useState(false), [managing, setManaging] = useState(false);
  const [capturedBrowserImport, setCapturedBrowserImport] = useState<BrowserPairingImport>();
  const [deliveredBrowserImport, setDeliveredBrowserImport] = useState<BrowserPairingImport>();
  const browserImportSerial = useRef(0);
  const consumeBrowserImport = useCallback((serial: number) => {
    setDeliveredBrowserImport((old) => old?.serial === serial ? undefined : old);
  }, []);
  const networkNavigationGuard = useRef<NetworkNavigationGuard | undefined>(undefined);
  const [networkInitialHostKey, setNetworkInitialHostKey] = useState<string>();
  const [networkInitialHostDetails, setNetworkInitialHostDetails] = useState(false);
  const [networkDeviceHostKey, setNetworkDeviceHostKey] = useState<string>();
  const [networkDeviceMode, setNetworkDeviceMode] = useState<"invite" | "approve" | "manage">("invite");
  const openNetwork: OpenNetwork = (beforeLeave, hostKey, options) => { setNetworkInitialHostDetails(!!options?.details); networkNavigationGuard.current = beforeLeave; setNetworkInitialHostKey(hostKey ?? state.hosts.find(entry => entry.host.id === activeId)?.host.publicKey); setManaging(true); };
  const leaveNetworkPage = (navigate: () => void) => {
    const guard = networkNavigationGuard.current; networkNavigationGuard.current = undefined;
    setManaging(false); setInitialJoin(undefined); setNetworkInitialHostKey(undefined); setNetworkInitialHostDetails(false);
    if (guard) guard(navigate); else navigate();
  };
  // The pairing page follows the request it last created; another host's
  // unanswered request stays saved and is offered again afterwards.
  const [pairingFocus, setPairingFocus] = useState<string>();
  const pendingEntry = state.hosts.find((entry) => !!pairingFocus && entry.connection?.identity.pendingPairing && entry.connection.identity.deviceId === pairingFocus)
    ?? state.hosts.find((entry) => entry.host.id === activeId && entry.connection?.identity.pendingPairing) ?? state.hosts.find((entry) => entry.connection?.identity.pendingPairing);
  const pendingConnection = pendingEntry?.connection;
  const pairingVisible = pairing || !!pendingConnection && activeId === pendingEntry?.host.id;
  const pairingRef = useRef(pairingVisible); pairingRef.current = pairingVisible;
  const [chooseCreation, setChooseCreation] = useState<"bot" | "group" | "direct" | "schedule">();
  const [recentBalancedHosts, setRecentBalancedHosts] = useState<string[]>([]);
  const [commands, setCommands] = useState<Record<string, HostCommand>>({}), [selected, setSelected] = useState<Record<string, string>>({});
  const [inboxFilter, setInboxFilter] = useState<InboxFilter>();
  const [retainedOpen, setRetainedOpen] = useState<{ hostId: string; conversationId: string }>();
  const [directories, setDirectories] = useState<Record<string, HostDirectory & { registration: string }>>({});
  const directoriesRef = useRef(directories); directoriesRef.current = directories;
  const pairingRegistration = state.hosts.find((entry) => entry.connection?.identity.pendingPairing)?.host.registrationId;
  const previousPairingRegistration = useRef<string | undefined>(undefined);
  const sequence = useRef(0), activeRef = useRef(activeId); activeRef.current = activeId;
  const entriesRef = useRef(state.hosts); entriesRef.current = state.hosts;
  const [visited, setVisited] = useState<string[]>([]);
  const [workspaceLocks, setWorkspaceLocks] = useState<Record<string, { busy: boolean; dirty: boolean; saving: boolean; panels: boolean }>>({});
  const lifecycleChanged = useCallback((registration: string, busy: boolean, dirty: boolean, saving: boolean, panels: boolean) => setWorkspaceLocks(old => old[registration]?.busy === busy && old[registration]?.dirty === dirty && old[registration]?.saving === saving && old[registration]?.panels === panels ? old : { ...old, [registration]: { busy, dirty, saving, panels } }), []);
  const workspaceLocked = state.hosts.some(entry => workspaceLocks[entry.host.registrationId]?.busy);
  const [boardEntryPending, setBoardEntryPending] = useState(false), [boardEntryConfirm, setBoardEntryConfirm] = useState(false);
  const widgetEntry = useRef<object | undefined>(undefined);
  const boardEntryLatest = useRef<(discardDirty?: boolean, flushed?: boolean) => void>(() => {});
  useEffect(() => () => { widgetEntry.current = undefined; }, []);
  const continueBoardEntry = (discardDirty = false, flushed = false) => {
    if (widgetEntry.current) return;
    if (workspaceLocked) { setBusNavigation(undefined); setBoardEntryPending(false); setError(t("请先完成各对话的发送、上传或录音。")); return; }
    if (state.hosts.some(entry => workspaceLocks[entry.host.registrationId]?.saving)) { setBoardEntryPending(true); return; }
    setBoardEntryPending(false);
    if (!discardDirty && state.hosts.some(entry => workspaceLocks[entry.host.registrationId]?.dirty)) { setBoardEntryConfirm(true); return; }
    if (!flushed) {
      const pending = flushWidgetStateWithin([...document.querySelectorAll(".host-workspace")]);
      if (pending) {
        const token = {}, host = activeRef.current;
        widgetEntry.current = token;
        void pending.then(() => {
          if (widgetEntry.current !== token) return;
          widgetEntry.current = undefined;
          if (activeRef.current === host && entriesRef.current.some(entry => entry.host.id === host && entry.connection && !entry.connection.isReadOnly)) boardEntryLatest.current(discardDirty, true);
        });
        return;
      }
    }
    setBoardNavigation(undefined); setAdhd(true);
  };
  boardEntryLatest.current = continueBoardEntry;
  const enterBoard = () => { setUsageOverviewOpen(false); setBusNavigation(undefined); continueBoardEntry(); };
  const cancelBoardEntry = () => { widgetEntry.current = undefined; setBoardEntryConfirm(false); setBusNavigation(undefined); };
  const openAgentBus = (hostId: string, registrationId: string, workspaceId?: string) => {
    setUsageOverviewOpen(false);
    setBusNavigation({ hostId, registrationId, workspaceId, serial: ++sequence.current }); continueBoardEntry();
  };
  useEffect(() => { if (boardEntryPending) continueBoardEntry(); }, [workspaceLocks, boardEntryPending]);
  const initialized = useRef(false);
  const changed = useCallback((id: string, registration: string, value: HostDirectory) => {
    if (entriesRef.current.some((entry) => entry.host.id === id && entry.host.registrationId === registration)) setDirectories(old => {
      const previous = old[id]?.registration === registration ? old[id] : undefined;
      const shared = shareDirectory(previous, value);
      return shared === previous ? old : { ...old, [id]: { ...shared, registration } };
    });
  }, []);
  const selectHost = useCallback((id: string) => { setHistoryHostId(old => old === id ? old : ""); setActiveId(id); void registry.selectHost(id).catch(() => undefined); setVisited((old) => old.includes(id) ? old : [...old, id]); }, [registry]);
  const unreadDirectoryFor = (id: string) => {
    const entry = entriesRef.current.find(item => item.host.id === id);
    const dir = directoriesRef.current[id];
    return entry && dir?.registration === entry.host.registrationId ? dir : undefined;
  };
  const changeInboxFilter = (next: InboxFilter | undefined) => {
    if (next === inboxFilter) return;
    setInboxFilter(next);
    if (!next) { setRetainedOpen(undefined); return; }
    const convId = activeRef.current ? selected[activeRef.current] ?? "" : "";
    const data = activeRef.current ? unreadDirectoryFor(activeRef.current) : undefined;
    if (activeRef.current && convId && data && isUnreadSelectionTarget(data.conversations, data.activity, data.globalPins, convId, preferences.sidebarLayout, next)) {
      setRetainedOpen({ hostId: activeRef.current, conversationId: convId });
    } else {
      setRetainedOpen(undefined);
    }
  };
  // Each Host's Workspace has its own sidebar copy of the shared list. Opening a chat on another Host shows that
  // copy, which kept its own scroll: keep the opened row where it was on screen instead (owner, 2026-11-29).
  const listAnchor = useRef<{ hostId: string; conversationId: string; top: number; until: number }>(undefined);
  const visibleList = () => document.querySelector<HTMLElement>(".host-workspace:not([hidden]) .host-directory");
  const listRow = (list: HTMLElement, hostId: string, conversationId: string) => {
    const id = CSS.escape(conversationId);
    return list.querySelector<HTMLElement>(`[data-host-id="${CSS.escape(hostId)}"] [data-conversation-id="${id}"]`);
  };
  const rememberListRow = (hostId: string, conversationId: string) => {
    const list = visibleList(), row = list && listRow(list, hostId, conversationId);
    listAnchor.current = row ? { hostId, conversationId, top: row.getBoundingClientRect().top, until: performance.now() + 1000 } : undefined;
  };
  useLayoutEffect(() => {
    const anchor = listAnchor.current;
    if (!anchor || anchor.hostId !== activeId) return;
    // The new list can still settle for a frame or two after it is shown; re-placing the row is idempotent.
    let attempts = 0;
    let frame: number | undefined;
    const place = () => {
      if (listAnchor.current !== anchor || activeRef.current !== anchor.hostId) return;
      const list = visibleList(), row = list && listRow(list, anchor.hostId, anchor.conversationId);
      if (list && row) list.scrollTop += row.getBoundingClientRect().top - anchor.top;
      if (performance.now() < anchor.until && attempts < 3) {
        attempts++;
        frame = requestAnimationFrame(place);
      } else {
        listAnchor.current = undefined;
      }
    };
    place();
    return () => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      if (listAnchor.current === anchor) listAnchor.current = undefined;
    };
  }, [activeId]);
  const widenFilterForConversation = useCallback((hostId: string) => {
    setFilter(current => current === hostId ? current : "");
  }, []);
  const command = (id: string, value: Omit<HostCommand, "serial">) => {
    setUsageOverviewOpen(false);
    if (id !== activeRef.current && value.kind === "select" && value.conversationId) rememberListRow(id, value.conversationId);
    else listAnchor.current = undefined;
    if (value.kind === "select" || value.kind === "search-history") setMobileTab(current => current === "teamwork" ? "messages" : current);
    if (value.kind === "select" && value.conversationId) widenFilterForConversation(id);
    selectHost(id);
    if (inboxFilter && value.kind === "select" && value.conversationId !== undefined) {
      const conversationId = value.conversationId;
      const data = unreadDirectoryFor(id);
      setRetainedOpen(previous => {
        if (previous?.hostId === id && previous.conversationId === conversationId) return previous;
        return data && isUnreadSelectionTarget(data.conversations, data.activity, data.globalPins, conversationId, preferences.sidebarLayout, inboxFilter)
          ? { hostId: id, conversationId }
          : undefined;
      });
    }
    setCommands((old) => ({ ...old, [id]: { ...value, serial: ++sequence.current } }));
  };
  const conversationsArchived = (id: string, ids: string[]) => setCommands(old => ({ ...old, [id]: { kind: "archive-selection", conversationIds: ids, serial: ++sequence.current } }));
  const exitBoard = (layout?: SidebarLayout, pane?: AdhdPaneRef, overview?: boolean) => {
    // ADHD's own view switch also offers 全览 (owner, 2026-11-29). Picking 按 Bot / 按对话 there leaves 全览 too,
    // so a board entered from 全览 does not return to it.
    if (overview) setPreferences(old => old.sidebarOverview ? old : { ...old, sidebarOverview: true });
    else if (layout) setPreferences(old => ({ ...old, sidebarLayout: layout, sidebarOverview: false }));
    // Revalidate after any delayed save: a removed/re-paired host must not
    // inherit a pane's target, even when its conversation IDs happen to match.
    const host = pane && entriesRef.current.find(entry => entry.host.id === pane.hostId && entry.host.registrationId === pane.registrationId);
    const directory = pane && directoriesRef.current[pane.hostId];
    const target = pane && host?.connection && host.host.state === "ready" && !networkHostBlocked(host, localHostKey)
      && directory?.registration === pane.registrationId && directory.conversations.some(chat => chat.id === pane.conversationId) ? pane : undefined;
    setAdhd(false);
    if (target) command(target.hostId, { kind: "select", conversationId: target.conversationId });
    else if (selected[activeId]) command(activeId, { kind: "select", conversationId: selected[activeId] });
  };
  useEffect(() => {
    let alive = true;
    void (async () => {
      const prefs = await registry.preferences(); if (!alive) return; setLocale(prefs.locale); setPreferences(prefs);
      // Complete old single-host cleanup before importing its database. It is
      // never reused as the multi-host removal path.
      if (await cache.pendingReset() && !(await registry.list()).length) { setLegacyReset(true); return; }
      try { await registry.importLegacy(t("我的主机")); } catch { if (alive) setError(t("旧版主机记录存在冲突，原数据已保留。其他主机仍可使用。")); }
      await migrateLegacyUnifiedPush(await registry.list()).catch(() => { if (alive) setError(t("旧版推送配置迁移未完成，请在通知设置中检查或更新 Android 客户端。")); });
      await registry.recoverPreparations();
      const records = await registry.list();
      const pending = records.find(record => record.state === "ready" && record.publicKey === readDesktopJoinIntent()?.targetKey);
      const saved = await registry.selectedHost(); if (alive && (pending || saved)) selectHost(pending?.id ?? saved!);
      if (!alive) return;
      const migrationRepair = await registry.migrationRepairHosts();
      if (migrationRepair.length && alive) setError(t("部分桌面配对凭据无法迁移，请在连接设置中重新配对。历史和草稿已保留。"));
      // Repair is host-scoped. Native bootstrap must still identify and prove
      // a healthy local controller before any connection starts. Registry.open
      // fences a damaged local record without blocking independently paired hosts.
      if (isDesktop()) {
        try {
          nativeBootAttempted.current = true;
          // After "Quit and stop Host" the next launch starts the Host again
          // (an explicit start, which re-enables it). Only for an existing
          // local Host; a failure leaves the ordinary stopped state.
          if (await takeLaunchHostStart() && await registry.nativeLocalHost() && alive) await startLocalHost().catch(() => undefined);
          if (!alive) return;
          const local = await prepareLocalController(registry);
          if (!alive) return;
          pool.localHostKey = local.publicKey ?? "";
          pool.localControllerPending = local.pending;
          setLocalHostKey(pool.localHostKey);
          showLocalIssue(local.issue);
        } catch (error) {
          if (alive) {
            setStartupAttempts(error instanceof LocalControllerStartupError ? error.attempts : undefined);
            showLocalIssue(error instanceof LocalControllerStartupError
              ? (error.attempts.find(a => a.reason?.startsWith("state_"))?.reason?.slice(6) as Parameters<typeof localControllerMessage>[0]) ?? "background"
              : "background");
          }
          return;
        }
      }
      await pool.start(); initialized.current = true;
    })().catch(() => { if (alive) setError(t("无法读取本地数据，请重试。")); }).finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; pool.close(); registry.close(); };
  }, [pool, registry, selectHost]);
  useEffect(() => {
    if (loading || !nativeBootAttempted.current || !isDesktop()) return;
    let alive = true;
    let inFlight: Promise<{}> | undefined;
    const recover = () => inFlight ??= (async () => {
      const expectedKey = pool.localHostKey, epoch = localControllerEpoch.current;
      const current = () => alive && pool.localHostKey === expectedKey && localControllerEpoch.current === epoch;
      try {
        const applied = await recoverLocalController(registry, pool, local => {
          setLocalHostKey(pool.localHostKey);
          showLocalIssue(local.issue);
          setStartupAttempts(undefined);
        }, () => alive && localControllerEpoch.current === epoch);
        if (applied && !initialized.current) { await pool.start(); if (alive) initialized.current = true; }
      } catch (error) {
        if (current()) {
          setStartupAttempts(error instanceof LocalControllerStartupError ? error.attempts : undefined);
          showLocalIssue(error instanceof LocalControllerStartupError ? (error.attempts.find(a => a.reason?.startsWith("state_"))?.reason?.slice(6) as Parameters<typeof localControllerMessage>[0]) ?? "background" : "background");
        }
      }
      return {};
    })().finally(() => { inFlight = undefined; });
    // An explicit start waits for any check already in flight (it may have read
    // the stopped state), then runs a fresh one.
    const recoverNow = async () => { await inFlight?.catch(() => undefined); await recover(); };
    localRecovery.current = recoverNow;
    const stop = watchLocalHostRecovery(recover);
    return () => { alive = false; stop(); if (localRecovery.current === recoverNow) localRecovery.current = undefined; };
  }, [loading, pool, registry]);
  // The Quit prompt asks the App how many Bots on this computer's Host have
  // a turn running (see electron/quit-host.mjs); unknown makes no claim.
  useEffect(() => {
    if (!isElectron()) return;
    const answer = (event: Event) => {
      const pending = (event as CustomEvent<{ pending?: Promise<unknown>[] }>).detail?.pending;
      if (!Array.isArray(pending)) return;
      const local = pool.localHostKey && !pool.localControllerPending ? pool.state.hosts.find(entry => entry.host.publicKey === pool.localHostKey) : undefined;
      pending.push(local?.connection?.state.status === "online" ? workingBotCount(local.connection) : Promise.resolve(undefined));
    };
    window.addEventListener(QUIT_HOST_STATUS_EVENT, answer);
    return () => window.removeEventListener(QUIT_HOST_STATUS_EVENT, answer);
  }, [pool]);
  useEffect(() => {
    if (loading) return;
    setLocale(preferences.locale); applyAppearance(preferences); setTicketConversationsVisible(preferences.showTicketConversations); document.documentElement.style.setProperty("--font-size", `${preferences.fontSize}px`);
    void registry.savePreferences(preferences).catch(() => setError(t("无法保存外观设置。")));
  }, [preferences, loading, registry]);
  useEffect(() => { const query = matchMedia("(prefers-color-scheme: dark)"); query.addEventListener("change", syncThemeColor); return () => query.removeEventListener("change", syncThemeColor); }, []);
  useEffect(() => {
    if (!isDesktop() && nativePlatform() !== "android") return;
    return startDesktopUpdateChecks();
  }, []);
  useEffect(() => {
    if (nativePlatform() !== "web") return;
    const capture = () => {
      const result = inspectBrowserPairingHash(window.location.hash, window.location.origin);
      if (result.kind === "none") return;
      // Strip the fragment immediately so one-time invites never linger in URL history,
      // even when the browser is already paired, revoked, or the link is malformed.
      stripBrowserPairingHash();
      const serial = ++browserImportSerial.current;
      if (result.kind === "valid") setCapturedBrowserImport({ serial, payload: result.payload });
      else if (result.kind === "origin_mismatch") setCapturedBrowserImport({ serial, error: t("此浏览器配对链接与当前访问地址不匹配，请使用目标主机生成的链接。") });
      else setCapturedBrowserImport({ serial, error: t("浏览器配对链接无效或不完整，请在已配对设备重新生成并打开。") });
    };
    capture();
    window.addEventListener("hashchange", capture);
    return () => window.removeEventListener("hashchange", capture);
  }, []);
  useEffect(() => {
    const onPairLink = (event: Event) => {
      const detail = (event as CustomEvent<PairingLinkDetail>).detail;
      if (!detail?.payload) return;
      event.preventDefault();
      const serial = ++browserImportSerial.current;
      if (detail.payload.kind !== "connect") {
        setCapturedBrowserImport({ serial, source: "deep-link", error: t("请扫描已信任设备显示的 Hub 二维码") });
        return;
      }
      if (!detail.payload.invite) {
        setCapturedBrowserImport({ serial, source: "deep-link", error: pairingInviteError("invite_required") ?? t("配对二维码无效") });
        return;
      }
      setCapturedBrowserImport({ serial, source: "deep-link", payload: detail.payload });
    };
    window.addEventListener(PAIRING_LINK_EVENT, onPairLink);
    flushDeferredPairingLink();
    return () => window.removeEventListener(PAIRING_LINK_EVENT, onPairLink);
  }, []);
  useEffect(() => {
    if (loading || !capturedBrowserImport) return;
    const incoming = capturedBrowserImport;
    setCapturedBrowserImport(undefined);
    if (incoming.error) {
      if (!pairingVisible && state.hosts.length > 0) setError(incoming.error);
      else setDeliveredBrowserImport(incoming);
      return;
    }
    const payload = incoming.payload;
    if (!payload) return;
    leaveTeamworkForNavigation(() => {
      const matchingPending = entriesRef.current.find(entry => entry.host.publicKey === payload.hubPublicKey && entry.connection?.identity.pendingPairing);
      setAdhd(false); setManaging(false); setConnections(false);
      if (matchingPending?.connection) {
        setPairingFocus(matchingPending.connection.identity.deviceId);
        selectHost(matchingPending.host.id);
      }
      setPairing(true);
      setDeliveredBrowserImport(incoming);
    });
  }, [loading, capturedBrowserImport, pairingVisible, state.hosts, selectHost, leaveTeamworkForNavigation]);
  useEffect(() => {
    if (loading) return;
    const ready = state.hosts.filter((entry) => entry.connection && (!networkHostBlocked(entry, localHostKey) || entry.host.id === historyHostId));
    if (!ready.some((entry) => entry.host.id === activeId) && ready[0]) selectHost(ready[0].host.id);
    const unblocked = state.hosts.filter((entry) => !networkHostBlocked(entry, localHostKey));
    if (filter && (unblocked.length <= 1 || !unblocked.some((entry) => entry.host.id === filter))) setFilter("");
  }, [state.hosts, activeId, filter, loading, selectHost, historyHostId, localHostKey]);
  const hiddenPairCompletions = useRef(new Set<string>());
  useEffect(() => {
    // Approval can arrive while the user is in a different workspace. Finish
    // durable pairing without stealing focus; the join-intent banner remains.
    for (const entry of state.hosts) {
      const connection = entry.connection;
      if (!connection?.identity.pendingPairing || connection.state.status !== "online" || pairingVisible && entry === pendingEntry || hiddenPairCompletions.current.has(entry.host.registrationId)) continue;
      hiddenPairCompletions.current.add(entry.host.registrationId);
      void connection.cache.savePendingPairing(connection.identity).then(() => {
        delete connection.identity.pendingPairing; connection.refreshCache();
      }).catch(() => setError(t("配对已批准，但本地进度尚未保存，请重新打开 App 重试。"))).finally(() => hiddenPairCompletions.current.delete(entry.host.registrationId));
    }
  }, [state.hosts, pairingVisible, pendingEntry]);
  useTicketConversationsVisible(); // Re-render badges and lists when the device shows ticket conversations.
  let globalUnreadCount = 0;
  let unreadCount = 0, pendingCount = 0, workingCount = 0;
  for (const entry of state.hosts) {
    if (networkHostBlocked(entry, localHostKey)) continue;
    const value = directories[entry.host.id];
    if (value?.registration !== entry.host.registrationId) continue;
    const hostUnreadCount = conversationUnreadTotal(value.conversations, value.activity);
    globalUnreadCount += hostUnreadCount;
    if (filter && entry.host.id !== filter) continue;
    unreadCount += hostUnreadCount;
    pendingCount += conversationPendingQuestionTotal(value.conversations, value.activity);
    if (entry.connection) workingCount += sidebarWorkingTotal(
      { id: entry.host.id, name: entry.host.name, connection: entry.connection, ...value },
      preferences.showDisconnectedBots,
      preferences.sidebarLayout === "recent",
    );
  }
  const activeConversationId = activeId ? selected[activeId] ?? "" : "";
  const pendingSelectId = activeId && commands[activeId]?.kind === "select" ? commands[activeId]?.conversationId : undefined;
  useEffect(() => {
    if (!inboxFilter) return;
    if (pendingSelectId !== undefined && pendingSelectId !== activeConversationId) return;
    if (!activeId || !activeConversationId) { setRetainedOpen(undefined); return; }
    setRetainedOpen(previous => {
      if (previous && previous.hostId === activeId && previous.conversationId === activeConversationId) return previous;
      const data = unreadDirectoryFor(activeId);
      if (data && isUnreadSelectionTarget(data.conversations, data.activity, data.globalPins, activeConversationId, preferences.sidebarLayout, inboxFilter)) {
        return { hostId: activeId, conversationId: activeConversationId };
      }
      return undefined;
    });
  }, [inboxFilter, activeId, activeConversationId, pendingSelectId, directories, state.hosts, preferences.sidebarLayout]);
  const badgeRequest = useRef<{ count: number; pending: boolean; applied: boolean } | undefined>(undefined);
  useEffect(() => {
    document.title = globalUnreadCount ? `(${globalUnreadCount}) TaroBird` : "TaroBird";
  }, [globalUnreadCount]);
  useEffect(() => {
    const previous = badgeRequest.current;
    if (previous?.count === globalUnreadCount && (previous.applied || previous.pending)) return;
    const request = { count: globalUnreadCount, pending: true, applied: false }; badgeRequest.current = request;
    // Deduplicate successful/in-flight calls; a failed native bridge still gets
    // another attempt on the next directory or host update, as before.
    void updateBadge(globalUnreadCount).then(() => { request.applied = true; }).catch(() => undefined).finally(() => { request.pending = false; });
  }, [globalUnreadCount, directories, state.hosts]);
  const trayActivity = useMemo(() => windowsTray
    ? loading || pairingVisible ? { rows: [], more: 0 } : buildTrayActivity(state.hosts, directories, localHostKey)
    : undefined, [windowsTray, loading, pairingVisible, state.hosts, directories, localHostKey]);
  const lastTrayActivity = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!trayActivity) return;
    const key = JSON.stringify(trayActivity);
    if (lastTrayActivity.current === key) return;
    lastTrayActivity.current = key;
    void invoke("desktop_tray_activity", trayActivity).catch(() => {
      if (lastTrayActivity.current === key) lastTrayActivity.current = undefined;
    });
  }, [trayActivity]);
  useEffect(() => {
    if (!windowsTray) return;
    return () => { lastTrayActivity.current = undefined; void invoke("desktop_tray_activity", { rows: [], more: 0 }).catch(() => undefined); };
  }, [windowsTray]);
  useEffect(() => {
    if (loading) return;
    type NavigationTarget = { conversationId?: string; messageId?: string; hostId?: string };
    const navigate = (target: NavigationTarget, rejectNativeLink: () => void, trayTarget?: TrayConversationTarget) => {
      if (!target?.conversationId) return;
      if (pairingRef.current) return;
      const trayTargetCurrent = () => !trayTarget || (!pairingRef.current
        && currentTrayConversation(pool.state.hosts, directoriesRef.current, pool.localHostKey, trayTarget));
      if (!trayTargetCurrent()) return;
      const candidates = entriesRef.current.filter((entry) => entry.host.state === "ready" && !networkHostBlocked(entry, pool.localHostKey) && (!target.hostId || entry.host.id === target.hostId));
      // Legacy links have no trustworthy host identity. Never guess among two
      // Hubs even when one cache currently lacks the requested conversation.
      if (candidates.length !== 1) {
        if (target.hostId && entriesRef.current.some((entry) => entry.host.id === target.hostId && entry.host.state === "preparing")) return;
        setError(t("无法确定这条通知所属的主机，请从会话列表选择。")); rejectNativeLink(); return;
      }
      const entry = candidates[0]!;
      if (!entry.connection) {
        if (entry.error) { setError(t("目标主机尚未连接，请在主机管理中重试。")); rejectNativeLink(); }
        return;
      }
      const { conversationId, messageId } = target;
      leaveTeamworkForNavigation(() => {
        if (!trayTargetCurrent()) return;
        if (!entriesRef.current.some(current => current.host.registrationId === entry.host.registrationId
          && current.connection === entry.connection && !networkHostBlocked(current, pool.localHostKey))) {
          setError(t("目标主机尚未连接，请在主机管理中重试。"));
          return;
        }
        if (conversationId === RELAY_CERT_ALERT_CONVERSATION_ID) {
          if (adhdRef.current) setAdhd(false);
          selectHost(entry.host.id);
          setCommands((old) => ({ ...old, [entry.host.id]: { serial: ++sequence.current, kind: "connection-settings" } }));
          return;
        }
        if (adhdRef.current) {
          setBoardNavigation({ hostId: entry.host.id, conversationId, messageId, serial: ++sequence.current });
          return;
        }
        selectHost(entry.host.id);
        widenFilterForConversation(entry.host.id);
        setMobileInbox(current => current.botScope && current.botScope.hostId !== entry.host.id ? { ...current, botScope: undefined } : current);
        setCommands((old) => ({ ...old, [entry.host.id]: { serial: ++sequence.current, kind: "select", conversationId, messageId } }));
      });
      rejectNativeLink();
    };
    const navigateLink = (event: Event) => navigate((event as CustomEvent<NavigationTarget>).detail, () => event.preventDefault());
    window.addEventListener("tarocub-navigate", navigateLink);
    const stopTray = windowsTray ? electronBridge().on("tray-conversation", payload => {
      const target = payload as TrayConversationTarget | null;
      if (typeof target?.hostId === "string" && typeof target.registrationId === "string" && typeof target.conversationId === "string") {
        navigate(target, () => undefined, target);
      }
    }) : undefined;
    const scope = new ListenerScope();
    installNativeEvents(() => pool.resume(), scope);
    let latestTeamworkClick = 0;
    installPushActions(scope, (target) => {
      if (pairingRef.current) return false;
      const entry = pool.state.hosts.find(current => current.host.id === target.hostId);
      if (!entry || entry.host.state === "removing" || networkHostBlocked(entry, pool.localHostKey)) return true;
      const connection = entry.connection;
      if (entry.host.state !== "ready" || !connection || connection.state.status !== "online") return false;
      const { ownerId, workflowId, runId, nodeId } = target.teamwork;
      const targetScope = JSON.stringify([entry.host.publicKey, ownerId]);
      const isCurrent = () => !connection.isClosed && !connection.identity.pendingPairing && connection.state.status === "online"
        && teamworkStorageTarget(connection, false).key === targetScope
        && pool.state.hosts.some(current => current.host.registrationId === entry.host.registrationId
          && current.host.state === "ready" && current.connection === connection && !networkHostBlocked(current, pool.localHostKey));
      if (!isCurrent()) return true;
      const requestId = ++sequence.current;
      latestTeamworkClick = requestId;
      const open = () => {
        if (requestId !== latestTeamworkClick || pairingRef.current || !isCurrent()) return;
        setAdhd(false);
        setOverviewExpanded(false);
        setUsageOverviewOpen(false);
        const phoneView = nativeTeamworkDevice || (!isDesktop() && matchMedia("(max-width: 760px)").matches);
        if (phoneView) setMobileTab("teamwork");
        setTeamworkSelection({ id: workflowId, scope: targetScope, phoneView, notificationFocus: { workflowId, runId, nodeId, requestId } });
        setTeamworkOpen(true);
      };
      if (teamworkLeaveGuard.current) teamworkLeaveGuard.current(open);
      else open();
      return true;
    });
    return () => { stopTray?.(); scope.close(); window.removeEventListener("tarocub-navigate", navigateLink); };
  }, [loading, pool, selectHost, leaveTeamworkForNavigation, widenFilterForConversation, windowsTray, nativeTeamworkDevice]);
  useEffect(() => {
    const previous = previousPairingRegistration.current;
    if (previous && !state.hosts.some((entry) => entry.host.registrationId === previous)) { setPairing(false); setManaging(false); setConnections(false); setInitialJoin(undefined); setPairingEpoch((value) => value + 1); }
    previousPairingRegistration.current = pairingRegistration ?? (state.hosts.some((entry) => entry.host.registrationId === previous && entry.host.state === "removing") ? previous : undefined);
  }, [pairingRegistration, state.hosts]);
  const navigationAvailability = state.hosts.map(({ host, connection }) =>
    `${host.id}:${host.state}:${connection?.state.status}:${connection?.sessionEpoch}`).join("|");
  useEffect(() => { if (!loading && !pairing) window.dispatchEvent(new Event("tarocub-navigation-ready")); }, [loading, pairing, navigationAvailability]);
  const create = (kind: "bot" | "group" | "direct" | "schedule", options?: { ignoreFilter?: boolean }) => {
    const scopedFilter = options?.ignoreFilter ? "" : filter;
    const hosts = state.hosts.filter((entry) => entry.connection && !networkHostBlocked(entry, localHostKey) && (kind === "bot" || !scopedFilter || entry.host.id === scopedFilter));
    if (hosts.length === 1 && hosts[0]!.connection?.state.status === "online" && (!(kind === "bot" || kind === "schedule") || hosts[0]!.connection?.state.user?.role === "owner")) command(hosts[0]!.host.id, { kind }); else setChooseCreation(kind);
  };
  const changeMobileHostFilter = (id: string) => {
    setFilter(id);
    if (id && id !== activeRef.current && entriesRef.current.some((entry) => entry.host.id === id && entry.connection && !networkHostBlocked(entry, localHostKey))) {
      command(id, { kind: "home", tab: "messages" });
    }
  };
  const allHosts = useMemo(() => state.hosts.map((entry) => ({ ...entry, host: { ...entry.host, name: state.hosts.filter((other) => other.host.name === entry.host.name).length > 1 ? `${entry.host.name} · ${entry.host.id.slice(4, 12)}` : entry.host.name } })), [state.hosts]);
  const hosts = allHosts.filter(entry => !networkHostBlocked(entry, localHostKey));
  const teamworkHostsRef = useRef<Array<ConnectedHost & { directory?: HostDirectory; blocked?: boolean; local?: boolean }>>([]);
  teamworkHostsRef.current = allHosts.map(entry => ({
    ...entry,
    directory: directories[entry.host.id]?.registration === entry.host.registrationId ? directories[entry.host.id] : undefined,
    blocked: networkHostBlocked(entry, localHostKey),
    local: isDesktop() && entry.host.publicKey === localHostKey,
  }));
  const primaryHost = primaryTeamworkHost(teamworkHostsRef.current, activeId);
  const defaultTeamworkTarget = teamworkStorageTarget(primaryHost?.connection, allHosts.length === 0);
  const teamworkSources = useMemo(() => allHosts.flatMap((entry): TeamworkListSource[] => {
    if (entry.host.state !== "ready" || networkHostBlocked(entry, localHostKey)) return [];
    const target = teamworkStorageTarget(entry.connection, false);
    return target.key ? [{ hostId: entry.host.id, hostName: entry.host.name, target: { ...target, key: target.key } }] : [];
  }), [allHosts, localHostKey]);
  const openMobileTeamworkList = () => {
    setOverviewExpanded(false);
    setUsageOverviewOpen(false);
    setMobileTab("teamwork");
  };
  const closeMobileTeamworkList = () => setMobileTab("messages");
  const mobileTeamwork: MobileTeamworkListProps = {
    sources: teamworkSources,
    open: ({ hostId, target }, workflowId) => {
      const connection = target.remote && onlineTeamworkConnection(target);
      if (!connection || connection.isClosed || connection.isAuthRejected || !pool.state.hosts.some(entry =>
        entry.host.id === hostId && entry.host.state === "ready" && entry.connection === connection
          && !networkHostBlocked(entry, pool.localHostKey))) return;
      openTeamwork(workflowId, false, target.key, true);
    },
  };
  const sidebarTeamworkSources = useMemo(
    () => filter ? teamworkSources.filter(source => source.hostId === filter) : teamworkSources,
    [filter, teamworkSources],
  );
  const sidebarCreationSource = sidebarTeamworkSources.find(source => source.hostId === activeId) ?? sidebarTeamworkSources[0];
  // A row opens the account scope where its workflow is stored, even while
  // the ordinary conversation underneath the canvas belongs to another host.
  const selectionScope = teamworkSelection?.scope;
  const selectedTeamworkSource = teamworkSources.find(source => source.target.key === selectionScope);
  const phoneTeamworkView = !!teamworkSelection?.phoneView;
  const selectedTarget = selectedTeamworkSource?.target;
  const selectedConnection = selectedTarget?.connection;
  const phoneTarget = selectedTarget?.remote && selectedConnection && !selectedConnection.isClosed && !selectedConnection.isAuthRejected
    ? selectedTarget
    : undefined;
  const viewTarget = phoneTeamworkView ? phoneTarget
    : selectionScope && selectionScope !== defaultTeamworkTarget.key ? selectedTarget
    : defaultTeamworkTarget;
  const { key: teamworkScope, connection: teamworkConnection, remote: teamworkRemote } = viewTarget ?? {};
  const teamworkTarget = useMemo(
    () => ({ key: teamworkScope, connection: teamworkConnection, remote: teamworkRemote }),
    [teamworkScope, teamworkConnection, teamworkRemote],
  );
  useEffect(() => {
    const getTeamworkHosts = () => teamworkHostsRef.current;
    teamworkRuntime.setHostsProvider(getTeamworkHosts);
    const stopRunWrites = watchTeamworkRunWrites(getTeamworkHosts);
    const stopParticipantReads = teamworkRuntime.watchParticipantRuns();
    return () => {
      stopRunWrites();
      stopParticipantReads();
    };
  }, []);
  useEffect(() => {
    if (!loading && isDesktop()) {
      return watchTeamworkNotifications(() => pool.state.hosts.filter(entry => !networkHostBlocked(entry, pool.localHostKey)));
    }
  }, [loading, pool]);
  const viewingHistory = (entry: ConnectedHost) => historyHostId === entry.host.id && networkHostBlocked(entry, localHostKey);
  // One host: no scope chrome at all (the workspace menu names it and manages
  // hosts). Several: one filter row; host sections are an optional presentation.
  const multiHost = hosts.length > 1;
  const libraryHosts = hosts.flatMap(entry => entry.host.state === "ready" && entry.connection && !entry.connection.isReadOnly
    ? [{ id: entry.host.id, name: entry.host.name, connection: entry.connection }] : []);
  const usageOverviewHosts = useMemo(() => allHosts.flatMap(entry => {
    if (networkHostBlocked(entry, localHostKey) || entry.host.state !== "ready" || entry.connection?.identity.pendingPairing) return [];
    const data = directories[entry.host.id]?.registration === entry.host.registrationId ? directories[entry.host.id] : undefined;
    return [{ id: entry.host.id, name: entry.host.name, connection: entry.connection, bots: data?.bots ?? entry.connection?.state.bots ?? [] }];
  }), [allHosts, directories, localHostKey]);
  const openLibraryFile = async (target: WorkbenchLibraryHost, file: WorkbenchFileTarget) => {
    const valid = () => entriesRef.current.some(entry => entry.host.id === target.id && entry.host.state === "ready"
      && entry.connection === target.connection && !networkHostBlocked(entry, localHostKey))
      && !target.connection.isClosed && !target.connection.isReadOnly && !!target.connection.state.user
      && file.scope === workbenchScope(target.connection.identity.hubPublicKey!, target.connection.state.user.id, file.conversationId);
    if (!valid()) throw new Error("workbench_scope_unavailable");
    const conversation = await target.connection.cache.conversation(file.conversationId);
    if (!valid()) throw new Error("workbench_scope_unavailable");
    if (!conversation || conversation.archived) throw new Error("workbench_library_conversation_unavailable");
    leaveTeamworkForNavigation(() => {
      if (!valid()) { setError(t("目标主机尚未连接，请在主机管理中重试。")); return; }
      const serial = ++sequence.current;
      setWorkbenchFileRequest({ serial, host: target, file });
      if (adhdRef.current) setBoardNavigation({ hostId: target.id, conversationId: file.conversationId, serial });
      else command(target.id, { kind: "select", conversationId: file.conversationId });
    });
  };
  const overviewOn = !!preferences.sidebarOverview && !adhd && overviewWide;
  const overviewBoardOpen = overviewOn && overviewExpanded && !pairingVisible;
  const mobileTeamworkLoading = useRef<HTMLDivElement>(null);
  useBackAction(mobileTeamworkLoading, () => {
    if (teamworkOpen) setTeamworkOpen(false);
    else closeMobileTeamworkList();
  });
  const wideMobileTeamworkListOpen = overviewWide && mobileTab === "teamwork" && !teamworkOpen && !adhd && !pairingVisible;
  const teamworkSidebarVisible = desktopBoard && !adhd && !teamworkOpen && !wideMobileTeamworkListOpen && !pairingVisible && !overviewOn && !inboxFilter;
  const teamworkSidebarData = useTeamworkSidebarLists(sidebarTeamworkSources, teamworkSidebarVisible);
  useEffect(() => { if (!overviewOn) setOverviewExpanded(false); }, [overviewOn]);
  useLayoutEffect(() => {
    if (!overviewBoardOpen && restoreOverviewFocus.current) {
      restoreOverviewFocus.current = false;
      document.querySelector<HTMLButtonElement>(".host-workspace:not([hidden]) .overview-expand")?.focus({ preventScroll: true });
    }
  }, [overviewBoardOpen]);
  const collapseOverview = () => {
    restoreOverviewFocus.current = true;
    setOverviewExpanded(false);
  };
  const controls = multiHost ? <div className="host-controls"><label><Monitor size={15}/><select aria-label={t("筛选运行主机")} value={filter} onChange={(event) => { const id = event.target.value; setFilter(id); if (id) selectHost(id); }}><option value="">{t("全部主机")}</option>{hosts.map((entry) => <option key={entry.host.id} value={entry.host.id}>{entry.host.name}</option>)}</select></label></div> : null;
  const overviewControl = adhd || !overviewWide ? undefined : {
    active: !!preferences.sidebarOverview,
    open: () => setPreferences(old => old.sidebarOverview ? old : { ...old, sidebarOverview: true }),
    close: () => { setOverviewExpanded(false); setPreferences(old => old.sidebarOverview ? { ...old, sidebarOverview: false } : old); },
  };
  const overviewHosts = (entries: ConnectedHost[], dataFor: (id: string) => HostDirectory | undefined): OverviewHost[] => entries.flatMap(entry => {
    const data = dataFor(entry.host.id);
    return entry.connection && data ? [{ id: entry.host.id, name: entry.host.name, connection: entry.connection, ...data, viewingHistory: viewingHistory(entry) }] : [];
  });
  const openFromOverview = (hostId: string, conversationId: string) => { setOverviewExpanded(false); command(hostId, { kind: "select", conversationId }); };
  const hostsInScope = (currentId: string, scope: string) => {
    const available = historyHostId === currentId
      ? allHosts.filter(entry => entry.host.id === currentId || !networkHostBlocked(entry, localHostKey))
      : hosts;
    return available.filter(entry => !scope || entry.host.id === scope);
  };
  const navigation = (currentId: string, current: HostDirectory & { selected: string }, board?: AdhdSidebarOptions, sidebarQuery = "") => {
    const recent = !board && preferences.sidebarLayout === "recent";
    // 最近 lists conversation rows, so every row renders as in 按对话.
    const layout = board || recent ? "conversations" : preferences.sidebarLayout;
    // The board picker and the sidebar search box both narrow the list.
    const query = (board ? board.query : sidebarQuery).trim().toLocaleLowerCase();
    const entries = board ? hosts.filter(entry => !filter || entry.host.id === filter)
      : hostsInScope(currentId, filter);
    const dataFor = (id: string) => {
      const data = board ? directories[id]?.registration === entries.find(entry => entry.host.id === id)?.host.registrationId ? directories[id] : undefined : id === currentId ? current : directories[id];
      if (!data || !query) return data;
      const host = entries.find(entry => entry.host.id === id);
      return { ...data, conversations: conversationsMatching(data.conversations, data.bots, query, host?.host.name) };
    };
    if (!board && overviewOn) {
      return <OverviewSidebar hosts={overviewHosts(entries, dataFor)} showDisconnectedBots={preferences.showDisconnectedBots}
        current={activeId && !usageOverviewOpen ? { hostId: activeId, conversationId: activeId === currentId ? current.selected : selected[activeId] ?? "" } : undefined}
        open={openFromOverview} expand={() => { setUsageOverviewOpen(false); setOverviewExpanded(true); }}/>;
    }
    const activeInboxFilter = board ? undefined : inboxFilter;
    const unreadFilterActive = !!activeInboxFilter;
    const toolbarHost = entries.find(entry => entry.host.id === activeId && entry.connection && dataFor(entry.host.id)) ?? entries.find(entry => entry.connection && dataFor(entry.host.id));
    const grouping = <>{multiHost && <HostGroupingSwitch menu checked={preferences.sidebarGroupByHost} change={sidebarGroupByHost => setPreferences({ ...preferences, sidebarGroupByHost })}/>}<DisconnectedBotsSwitch menu checked={preferences.showDisconnectedBots} change={showDisconnectedBots => setPreferences({ ...preferences, showDisconnectedBots })}/></>;
    const groupsVisible = !adhd && !teamworkOpen && !pairingVisible && currentId === activeId;
    const leadingSection = desktopBoard && !board && !unreadFilterActive && !query ? <>
      <TeamworkList sources={sidebarTeamworkSources} attentionSources={teamworkSources} data={teamworkSidebarData} showHosts={entries.length > 1} visible={groupsVisible}
        open={(source, id) => openTeamwork(id, false, source.target.key)}
        create={sidebarCreationSource && (() => openTeamwork(undefined, true, sidebarCreationSource.target.key))}/>
    </> : undefined;
    const render = (id: string, slice?: SidebarSlice, showHostBadge = false) => {
      const entry = entries.find(entry => entry.host.id === id)!;
      const data = dataFor(id);
      if (!entry.connection || !data) return null;
      return <div data-host-id={entry.host.id}><AvatarProvider connection={entry.connection} conversations={data.conversations} directory={data.bots}><BotReferences bots={data.bots}><Suspense fallback={null}><ConversationList showDisconnectedBots={preferences.showDisconnectedBots || viewingHistory(entry)} layout={layout} slice={slice} selection={board?.selection(entry.host.id, entry.host.registrationId)} filtered={!!query} inboxFilter={activeInboxFilter} retainedConversationId={unreadFilterActive && retainedOpen?.hostId === entry.host.id ? retainedOpen.conversationId : undefined} openBot={(botId, destination) => { if (!board) command(entry.host.id, { kind: destination === "capabilities" ? "bot-capabilities" : "bot-operations", botId }); }} connection={entry.connection} hostId={entry.host.id} hostName={entry.host.name} showHostBadge={showHostBadge} visible={board ? board.visible : !pairingVisible && currentId === activeId} conversations={data.conversations} bots={data.bots} pins={data.pins} globalPins={data.globalPins} showGlobalPins={false} activity={data.activity} selected={board ? board.focused?.hostId === entry.host.id && board.focused.registrationId === entry.host.registrationId ? board.focused.conversationId : "" : usageOverviewOpen ? "" : entry.host.id === activeId ? currentId === entry.host.id ? current.selected : selected[entry.host.id] ?? "" : ""} select={(id) => { if (board) { if (id && entry.host.state === "ready") board.select({ hostId: entry.host.id, registrationId: entry.host.registrationId, conversationId: id }); } else command(entry.host.id, { kind: "select", conversationId: id }); }} newChat={(botId) => { if (!board) command(entry.host.id, { kind: "direct", botId }); }}/></Suspense></BotReferences></AvatarProvider></div>;
    };
    const bulkHosts = entries.flatMap(entry => {
      const data = entry.host.id === currentId && !board ? current : directories[entry.host.id];
      return entry.connection && data ? [{ id: entry.host.id, name: entry.host.name, connection: entry.connection, conversations: data.conversations }] : [];
    });
    const sidebarSettingsHosts = entries.flatMap(entry => {
      const data = board
        ? (directories[entry.host.id]?.registration === entry.host.registrationId ? directories[entry.host.id] : undefined)
        : (entry.host.id === currentId ? current : directories[entry.host.id]);
      return entry.connection && data ? [{ id: entry.host.id, name: entry.host.name, connection: entry.connection, conversations: data.conversations, bots: data.bots }] : [];
    });
    const sidebarVisible = board ? board.visible : !pairingVisible && currentId === activeId && !adhd && !overviewBoardOpen;
    const selectedScope = board
      ? `${board.focused?.hostId ?? ""}:${board.focused?.registrationId ?? ""}:${board.focused?.conversationId ?? ""}`
      : `${activeId}:${activeId === currentId ? current.selected : selected[activeId] ?? ""}`;
    const combinedFolders = !preferences.sidebarGroupByHost && entries.length > 1;
    const bulkScope = (children: ReactNode) => <ConversationBulkProvider hosts={bulkHosts} showGroupHint={layout !== "conversations"} visible={board ? board.visible : !pairingVisible && currentId === activeId && !adhd} scopeKey={`${layout}:${filter}:${!!board}`} archived={(host, ids) => { if (!board) conversationsArchived(host.id, ids); }}><SidebarBotSettingsProvider hosts={sidebarSettingsHosts} visible={sidebarVisible} scope={`${layout}:${filter}:${!!board}:${selectedScope}`}><ConversationBulkToolbar/><FolderListOptions hosts={bulkHosts} combined={combinedFolders} defaultConnection={toolbarHost?.connection} visible={board ? board.visible : !pairingVisible && currentId === activeId && !adhd} scope={`${preferences.sidebarLayout}:${filter}:${!!board}:${preferences.sidebarGroupByHost}`} conversationDrag={!board && !recent && layout === "conversations"} options={grouping}>{children}</FolderListOptions></SidebarBotSettingsProvider></ConversationBulkProvider>;
    if (query && !entries.some(entry => dataFor(entry.host.id)?.conversations.some(c => !c.archived))) return bulkScope(<><p className="empty-sidebar">{t("没有找到对话，换个关键词试试。")}</p></>);
    const unavailable = (entry: ConnectedHost) => <button className="host-unavailable" onClick={() => setManaging(true)}>{entry.host.name} · {entry.host.state === "removing" ? t("等待完成移除") : entry.error ? t("无法打开主机，请重试") : localStopped && entry.host.publicKey === localHostKey ? t("本机主机已停用") : t("正在连接主机…")}</button>;
    if (recent) {
      const ready = entries.flatMap(entry => {
        const data = dataFor(entry.host.id);
        return entry.connection && data ? [{ id: entry.host.id, name: entry.host.name, connection: entry.connection, ...data, viewingHistory: viewingHistory(entry) }] : [];
      });
      return bulkScope(<div className="host-directory-content"><Suspense fallback={null}><RecentSidebar showDisconnectedBots={preferences.showDisconnectedBots} inboxFilter={activeInboxFilter} retainedOpen={unreadFilterActive ? retainedOpen : undefined} hosts={ready} render={(id, slice) => render(id, slice)}/></Suspense>{entries.filter(entry => !entry.connection || !dataFor(entry.host.id)).map(entry => <div key={entry.host.id}>{unavailable(entry)}</div>)}</div>);
    }
    if (combinedFolders) {
      const ready = entries.flatMap(entry => {
        const data = dataFor(entry.host.id);
        return entry.connection && data ? [{ id: entry.host.id, name: entry.host.name, connection: entry.connection, ...data, viewingHistory: viewingHistory(entry) }] : [];
      });
      return bulkScope(<div className="host-directory-content"><Suspense fallback={null}><CombinedSidebar showDisconnectedBots={preferences.showDisconnectedBots} filtered={!!query} inboxFilter={activeInboxFilter} retainedOpen={unreadFilterActive ? retainedOpen : undefined} leadingSection={leadingSection} hosts={ready} layout={layout} retained={board ? id => board.selection(id, entries.find(entry => entry.host.id === id)!.host.registrationId).selected : undefined} render={render}/></Suspense>{entries.filter(entry => !entry.connection || !dataFor(entry.host.id)).map(entry => <div key={entry.host.id}>{unavailable(entry)}</div>)}</div>);
    }
    const unreadMatchesByHost = new Map(entries.flatMap(entry => {
      const data = dataFor(entry.host.id);
      if (!unreadFilterActive || !data) return [];
      return [[entry.host.id, filterUnreadHostItems(data.conversations, data.activity, data.globalPins, retainedOpen?.hostId === entry.host.id ? retainedOpen.conversationId : undefined, activeInboxFilter)] as const];
    }));
    const listedHosts = entries.flatMap(entry => {
      const data = dataFor(entry.host.id); if (!entry.connection || !data) return [];
      const match = unreadMatchesByHost.get(entry.host.id);
      const host = { id: entry.host.id, name: entry.host.name, connection: entry.connection, ...data, conversations: match ? match.conversations : data.conversations, viewingHistory: viewingHistory(entry) };
      const boardSelection = board?.selection(entry.host.id, entry.host.registrationId).selected;
      return [{ ...host, ...navigationItems(host, preferences.showDisconnectedBots, boardSelection) }];
    });
    const listedRows = buildConversationRows(listedHosts).filter(row => {
      const match = unreadMatchesByHost.get(row.hostId);
      return !match || match.matchingIds.has(row.conversation.id) || match.groupIds.has(row.conversation.id);
    });
    const globalRows = listedRows.filter(row => row.globallyPinned);
    const hasHiddenMatches = listedHosts.some(host => hasHiddenInboxFilterMatches(activeInboxFilter, unreadMatchesByHost.get(host.id), host.conversations, host.activity));
    const visibleHostIds = unreadFilterActive || query ? new Set(listedRows.filter(row => !row.globallyPinned).map(row => row.hostId)) : undefined;
    const visibleEntries = visibleHostIds
      ? entries.filter(entry => visibleHostIds.has(entry.host.id))
      : entries;
    return bulkScope(<div className="host-directory-content">{globalRows.length > 0 && <GlobalPinSection>{globalRows.map(row => <div key={row.key}>{render(row.hostId, { kind: "conversation", id: row.conversation.id, ...(layout === "conversations" ? { inbox: row } : {}) }, entries.length > 1)}</div>)}</GlobalPinSection>}<div className="sidebar-directory-groups">{leadingSection}</div>{visibleEntries.map(entry => <section key={entry.host.id} data-host-id={entry.host.id} className="host-directory-section" aria-label={t("主机：{0}", entry.host.name)}>{entries.length > 1 && <div className="host-heading-row"><button className="host-heading" aria-label={t("{0}，{1}", entry.host.name, hostConnectionLabel(entry))} onClick={() => selectHost(entry.host.id)}><HostPlatformIcon platform={entry.connection?.state.hostPlatform} size={13}/><strong>{entry.host.name}</strong><i className={`status-dot ${entry.connection?.state.status === "online" ? "online" : ""}`}/></button></div>}{entry.connection && dataFor(entry.host.id) ? render(entry.host.id) : unavailable(entry)}</section>)}{unreadFilterActive && !visibleEntries.length && !globalRows.length && <p className="empty-sidebar">{emptyInboxFilterMessage(activeInboxFilter, hasHiddenMatches)}</p>}</div>);
  };
  const savePairing = async (identity: Identity, name: string) => {
    localControllerEpoch.current++;
    setPairing(true); setPairingFocus(identity.deviceId);
    if (isDesktop() && !identity.pendingPairing && identity.deployment === "computer") {
      pool.localHostKey = identity.hubPublicKey ?? ""; pool.localControllerPending = false;
      setLocalHostKey(pool.localHostKey); showLocalIssue();
      if (pool.localHostKey) await registry.rememberNativeLocalHost(pool.localHostKey);
    }
    await navigator.locks.request("tarocub-first-pairing", async () => {
      const legacy = new ClientCache();
      try {
        if (!(await registry.list()).length && !await legacy.identity()) { await legacy.initializeIdentity(identity); await registry.importLegacy(name); }
        else await registry.add(identity, name);
      } finally { legacy.close(); }
    });
    if (isDesktop() && identity.pendingPairing && pool.localHostKey && identity.hubPublicKey !== pool.localHostKey) {
      const local = state.hosts.find(entry => entry.host.publicKey === pool.localHostKey);
      if (canOfferDesktopJoin(local?.connection?.state.network, pool.localHostKey, identity.hubPublicKey!) !== false) rememberJoin({ sourceKey: pool.localHostKey, targetKey: identity.hubPublicKey! });
      const target = (await registry.list()).find(item => item.publicKey === identity.hubPublicKey); if (target) selectHost(target.id);
    }
  };
  const discardPairing = async (identity: Identity) => { if (identity.keyRef && (await cache.identity())?.deviceId !== identity.deviceId && !(await registry.list()).some((host) => host.deviceId === identity.deviceId && host.publicKey === identity.hubPublicKey)) await deleteNativeIdentity(identity.keyRef); };
  const onConnected = async (identity: Identity) => {
    const hosts = await registry.list();
    const host = hosts.find((item) => item.deviceId === identity.deviceId && item.publicKey === identity.hubPublicKey);
    if (!host) throw new Error(t("主机连接尚未就绪。其他主机的配对和数据会保留。"));
    const connection = pool.connection(host.id);
    if (identity.pendingPairing) {
      if (!connection || connection.state.status !== "online") return;
      await connection.cache.savePendingPairing(identity);
      delete identity.pendingPairing; delete connection.identity.pendingPairing;
      connection.refreshCache();
    }
    selectHost(host.id); connection?.resume(); setPairing(false);
    // Pairing proves direct ownership first. Network membership is a separate,
    // visible confirmation; never silently merge two existing networks.
    const local = hosts.find(item => item.publicKey === localHostKey);
    if (local && local.id !== host.id) {
      const offer = canOfferDesktopJoin(pool.connection(local.id)?.state.network, local.publicKey, host.publicKey);
      if (offer !== false) {
        rememberJoin({ sourceKey: local.publicKey, targetKey: host.publicKey });
        if (offer) { setInitialJoin({ hostId: local.id, networkHostId: host.id }); setManaging(true); }
      } else if (joinIntent?.sourceKey === local.publicKey && joinIntent.targetKey === host.publicKey) rememberJoin(undefined);
    }
    else if (isDesktop() && identity.hubPublicKey === pool.localHostKey) {
      const existing = hosts.find(item => item.id !== host.id && item.state === "ready" && !item.networkBlocked);
      if (existing) { rememberJoin({ sourceKey: host.publicKey, targetKey: existing.publicKey }); setInitialJoin({ hostId: host.id, networkHostId: existing.id }); setManaging(true); return; }
      void (async () => {
        await pool.refresh();
        const c = pool.connection(host.id); if (!c) return;
        if (c.state.status !== "online") await new Promise<void>(resolve => { const timer = setTimeout(() => { stop(); resolve(); }, 10000); const stop = c.subscribe(() => { if (c.state.status === "online" || c.isClosed) { clearTimeout(timer); stop(); resolve(); } }); });
        const view = await c.refreshNetwork();
        if (view?.sync === "standalone" && !view.membership) await c.networkCommand({ operation: "create", name: defaultNetworkName(host.name) });
        await pool.refreshNetwork();
      })().catch(() => setError(t("本机已准备好，网络尚未创建。请在「设备与网络」中重试。")));
    }
  };
  const beforePair = async (publicKey: string) => {
    const existing = (await registry.list()).find(host => host.publicKey === publicKey);
    if (existing) {
      const entry = entriesRef.current.find(item => item.host.id === existing.id);
      throw new Error(beforePairRefusalMessage(existing, entry, pool.localHostKey));
    }
  };
  const existingHostStatus = (publicKey: string): ExistingHostStatus | undefined => {
    const entry = state.hosts.find((item) => item.host.publicKey === publicKey && !item.connection?.identity.pendingPairing);
    return existingHostPairingStatus(entry, localHostKey);
  };
  const joinSource = state.hosts.find(entry => entry.host.publicKey === joinIntent?.sourceKey && entry.host.publicKey === localHostKey);
  const joinTarget = state.hosts.find(entry => entry.host.publicKey === joinIntent?.targetKey && !entry.host.networkBlocked);
  const destination = joinTarget?.connection?.state.network?.membership?.manifest;
  const sourceMembership = joinSource?.connection?.state.network?.membership?.manifest;
  const joinedIntent = !!destination && sourceMembership?.id === destination.id && sourceMembership.authorityKey === destination.authorityKey && !!sourceMembership.hosts.some(host => host.publicKey === localHostKey && host.state === "active" && !host.revoked);
  useEffect(() => { if (joinedIntent) rememberJoin(undefined); }, [joinedIntent]);
  const continueJoin = () => { if (!joinSource || !joinTarget) return; setInitialJoin({ hostId: joinSource.host.id, networkHostId: joinTarget.host.id }); setManaging(true); };
  const unfinishedJoin = joinSource && joinTarget && !joinedIntent && canOfferDesktopJoin(joinSource.connection?.state.network, joinSource.host.publicKey, joinTarget.host.publicKey) && !joinTarget.connection?.identity.pendingPairing;
  const networkNotice = unfinishedJoin ? <div className="network-change-notice" role="status"><span>{t("这台电脑尚未加入「{0}」的网络。本机 Bot 尚未向该网络开放；已配对的远程主机在线时仍可使用。", joinTarget!.host.name)}</span><button onClick={continueJoin}>{t("继续加入网络")}</button><button onClick={() => rememberJoin(undefined)}>{t("暂不加入")}</button></div> : state.hosts.some(entry => entry.connection?.state.networkChange) ? <div className="network-change-notice" role="status"><span>{t("主机网络已变更，请确认后同步其他主机。")}</span><button onClick={() => setManaging(true)}>{t("查看变更")}</button></div> : undefined;
  const boardSettingsHost = allHosts.find(entry => entry.host.registrationId === boardConnectionSettings && entry.connection && !networkHostBlocked(entry, localHostKey));
  const networkDeviceHost = state.hosts.find(entry => entry.host.publicKey === networkDeviceHostKey && entry.connection && !entry.host.networkBlocked);
  if (loading) return <div className="loading-screen"><BrandMark/><span><LoaderCircle className="spin" size={16}/>{t("正在打开 TaroBird…")}</span></div>;
  if (legacyReset) return <Suspense fallback={<div className="loading-screen" role="status"><LoaderCircle className="spin"/></div>}><LocalReset complete={() => location.reload()}/></Suspense>;
  if ((error || localStartupError) && !initialized.current) return <StartupFailure message={localStartupError || error} attempts={startupAttempts}/>;
  return <SidebarOverviewContext.Provider value={overviewControl}><LocalHostKeyContext.Provider value={localHostKey}><BotMessageHostsContext.Provider value={state.hosts}><WorkbenchLibraryContext.Provider value={{ hosts: libraryHosts, open: openLibraryFile, request: workbenchFileRequest, consumed: serial => setWorkbenchFileRequest(old => old?.serial === serial ? undefined : old) }}>{state.hosts.filter((entry) => entry.connection).map((entry) => <DirectoryObserver key={entry.host.registrationId} entry={entry} changed={changed} windowsTray={windowsTray}/>)}
    {!!localStartupError && <div className="host-error" role="alert"><span className="host-error-text">{localStartupError}</span><span className="host-error-actions">{localStopped && <LocalHostStartButton control={localStartControl} className="primary"/>}<button type="button" onClick={() => setLocalStartupError("")}>{t("关闭")}</button></span>{localStopped && <LocalHostStartError control={localStartControl}/>}</div>}
    {!!error && <div className="host-error" role="alert"><span className="host-error-text">{error}</span><span className="host-error-actions"><button type="button" onClick={() => setError("")}>{t("关闭")}</button></span></div>}
    {adhd && !pairingVisible && <Suspense fallback={<div className="loading-screen">{t("正在读取面板…")}</div>}><AdhdBoard navigationRejected={serial => setWorkbenchFileRequest(old => old?.serial === serial ? undefined : old)} busNavigation={busNavigation} obscured={teamworkOpen} compact={!adhdBoard} agentBus={desktopBoard} activeHostId={activeId} navigation={boardNavigation} registry={registry} preferences={preferences} updatePreferences={setPreferences} Workspace={Workspace} sidebarControls={controls} tools={{ manageHosts: openNetwork, manageConnections: openConnections, addHost: () => { setAdhd(false); setPairing(true); }, createBot: hostId => { setAdhd(false); command(hostId, { kind: "bot" }); } }} renderConversations={options => navigation(activeId, { ...(directories[activeId] ?? { conversations: [], bots: [], pins: [], activity: {} }), selected: selected[activeId] ?? "" }, options)}
      hosts={allHosts.map(entry => ({ ...entry, directory: directories[entry.host.id]?.registration === entry.host.registrationId ? directories[entry.host.id] : undefined, blocked: networkHostBlocked(entry, localHostKey), local: isDesktop() && entry.host.publicKey === localHostKey }))}
      exit={exitBoard} overview={overviewWide} open={(hostId, conversationId) => { setAdhd(false); command(hostId, { kind: "select", conversationId }); }}/></Suspense>}
    {teamworkOpen && !pairingVisible && <TeamworkErrorBoundary close={() => setTeamworkOpen(false)}><Suspense fallback={<div ref={phoneTeamworkView ? mobileTeamworkLoading : undefined} className="loading-screen" role="status">{t("正在打开 Team work…")}</div>}><TeamworkWorkspace
      hosts={allHosts.map(entry => ({ ...entry, directory: directories[entry.host.id]?.registration === entry.host.registrationId ? directories[entry.host.id] : undefined, blocked: networkHostBlocked(entry, localHostKey), local: isDesktop() && entry.host.publicKey === localHostKey }))}
      browserUnavailablePeers={state.browserUnavailablePeers}
      activeHostId={selectedTeamworkSource?.hostId ?? activeId}
      key={phoneTeamworkView ? JSON.stringify(["phone", selectionScope, teamworkSelection?.id, !!phoneTarget]) : teamworkTarget.key ?? "unavailable"}
      target={teamworkTarget}
      phoneView={phoneTeamworkView}
      initialWorkflowId={phoneTeamworkView || teamworkSelection?.scope === teamworkTarget.key ? teamworkSelection?.id : undefined}
      notificationFocus={teamworkSelection?.scope === teamworkTarget.key ? teamworkSelection?.notificationFocus : undefined}
      startBlank={teamworkSelection?.scope === teamworkTarget.key && !!teamworkSelection?.blank}
      showing={phoneTeamworkView ? undefined : workflowId => {
        // Once a new draft is saved (or another workflow opened), a remount, e.g.
        // after the Host goes away and comes back, reopens that workflow.
        const scope = teamworkTarget.key;
        if (scope) setTeamworkSelection(old => old?.id === workflowId && old.scope === scope && !old.blank ? old : { id: workflowId, scope, blank: false });
      }}
      leaveGuard={teamworkLeaveGuard}
      close={() => setTeamworkOpen(false)}
      openConversation={(hostId, conversationId) => { setTeamworkOpen(false); setAdhd(false); command(hostId, { kind: "select", conversationId }); }}
      openLegacyAgentBus={() => {
        const target = allHosts.find(entry => entry.host.id === activeId && entry.connection && !networkHostBlocked(entry, localHostKey))
          ?? allHosts.find(entry => entry.connection && !networkHostBlocked(entry, localHostKey));
        setTeamworkOpen(false);
        if (target) openAgentBus(target.host.id, target.host.registrationId);
      }}
    /></Suspense></TeamworkErrorBoundary>}
    {wideMobileTeamworkListOpen && <TeamworkErrorBoundary close={closeMobileTeamworkList}><Suspense fallback={<div ref={mobileTeamworkLoading} className="loading-screen" role="status">{t("正在读取工作流…")}</div>}>
      <WideMobileTeamworkList {...mobileTeamwork} close={closeMobileTeamworkList}/>
    </Suspense></TeamworkErrorBoundary>}
    {overviewBoardOpen && !wideMobileTeamworkListOpen && (() => {
      const entries = hostsInScope(activeId, filter);
      const boardHosts = overviewHosts(entries, id => {
        const entry = entries.find(host => host.host.id === id), data = directories[id];
        return entry && data?.registration === entry.host.registrationId ? data : undefined;
      });
      return <div className="overview-shell"><Sidebar shown active><div className="brand"><BrandName/></div>
        <SidebarLayoutSwitch value={preferences.sidebarLayout} change={sidebarLayout => setPreferences(old => ({ ...old, sidebarLayout }))}
          adhd={adhdBoard ? { open: () => { setOverviewExpanded(false); enterBoard(); }, disabled: workspaceLocked, reason: workspaceLocked ? t("请先完成各对话的发送、上传或录音。") : undefined } : undefined}/>
        <OverviewSummary hosts={boardHosts} showDisconnectedBots={preferences.showDisconnectedBots}/></Sidebar>
        <OverviewBoard hosts={boardHosts} showDisconnectedBots={preferences.showDisconnectedBots} open={openFromOverview} collapse={collapseOverview}/></div>;
    })()}
    {/* While the board is open, retain only workspaces with live or sleeping plugin tabs. */}
    {allHosts.filter((entry) => entry.connection && visited.includes(entry.host.id)
      && (!adhd || workspaceLocks[entry.host.registrationId]?.panels)).map((entry) => <section key={entry.host.registrationId} hidden={adhd || pairingVisible || activeId !== entry.host.id || overviewBoardOpen || teamworkOpen || wideMobileTeamworkListOpen} style={adhd || pairingVisible || activeId !== entry.host.id ? { display: "none" } : undefined} className="host-workspace" data-active-host={entry.host.id}><Workspace connection={entry.connection!} forget={async () => { setManaging(true); }} shell={{ host: entry.host, lifecycleChanged, updateFooterVisibility, openAgentBus: desktopBoard && !networkHostBlocked(entry, localHostKey) ? () => openTeamwork(undefined) : undefined, createTeamwork: desktopBoard && !networkHostBlocked(entry, localHostKey) ? () => openTeamwork(undefined, true, sidebarCreationSource?.target.key) : undefined, openUsageOverview: !networkHostBlocked(entry, localHostKey) ? () => { setOverviewExpanded(false); setUsageOverviewOpen(true); } : undefined, closeUsageOverview: () => setUsageOverviewOpen(false), usageOverviewOpen: usageOverviewOpen && !pairingVisible && activeId === entry.host.id, usageOverviewHosts, adhdBlocked: workspaceLocked, openAdhd: adhdBoard && !networkHostBlocked(entry, localHostKey) ? enterBoard : undefined, sidebarCollapsed, toggleSidebar: () => setSidebarCollapsed(old => !old), localHost: isDesktop() && !!localHostKey && entry.host.publicKey === localHostKey, active: !adhd && !pairingVisible && activeId === entry.host.id && !overviewBoardOpen && !teamworkOpen && !wideMobileTeamworkListOpen, command: commands[entry.host.id], directory: directories[entry.host.id]?.registration === entry.host.registrationId ? directories[entry.host.id] : undefined, networkNotice: networkHostBlocked(entry, localHostKey) ? <div className="network-change-notice" role="status"><span>{t("这是已停用连接的本机历史。历史和草稿保留。")}</span><button onClick={() => setConnections(true)}>{t("此设备的连接")}</button></div> : networkNotice, controls, navigation: (current, query) => navigation(entry.host.id, current, undefined, query), unreadCount, pendingCount, workingCount, inboxFilter, changeInboxFilter, mobileHosts: (current) => (historyHostId === entry.host.id ? allHosts.filter(other => other.host.id === entry.host.id || !networkHostBlocked(other, localHostKey)) : hosts).flatMap((other) => {
        const data = other.host.id === entry.host.id ? current : directories[other.host.id];
        return other.connection && data ? [{ id: other.host.id, name: other.host.name, connection: other.connection, ...data, viewingHistory: viewingHistory(other) }] : [];
      }), mobileTab, setMobileTab, mobileTeamwork: !isDesktop() ? mobileTeamwork : undefined, openMobileTeamworkList: nativeTeamworkDevice ? openMobileTeamworkList : undefined, mobileInbox, mobileScrollPositions, updateMobileInbox: setMobileInbox, mobileSelect: command, activeConversation: activeId ? { hostId: activeId, conversationId: selected[activeId] ?? "" } : undefined, conversationsArchived, manageHosts: openNetwork, manageConnections: openConnections, addHost: () => setPairing(true), multiHost, hostSwitch: multiHost ? { hosts: hosts.map(other => ({ id: other.host.id, name: other.host.name, connection: other.connection })), select: selectHost } : undefined, registeredHostCount: (historyHostId === entry.host.id ? allHosts.filter(other => other.host.id === entry.host.id || !networkHostBlocked(other, localHostKey)) : hosts).length, hostFilter: filter, hostFilterOptions: hosts.map(other => ({ id: other.host.id, name: other.host.name })), changeMobileHostFilter, preferences, updatePreferences: setPreferences, create, selection: (id) => setSelected((old) => old[entry.host.id] === id ? old : { ...old, [entry.host.id]: id }), conversationOpened: () => {
        if (activeRef.current === entry.host.id && entriesRef.current.some(current => current.host.registrationId === entry.host.registrationId && current.connection === entry.connection)) {
          widenFilterForConversation(entry.host.id);
        }
      }, consumed: (serial) => setCommands((old) => { if (old[entry.host.id]?.serial !== serial) return old; const next = { ...old }; delete next[entry.host.id]; return next; }), shareHosts: hosts.map((other) => ({ hubKey: other.host.publicKey, deviceId: other.host.deviceId, name: other.host.name, open: (conversationId) => command(other.host.id, { kind: "select", conversationId }) })), resourceHosts: hosts.filter((other) => other.connection).map((other) => ({ id: other.host.id, name: other.host.name, connection: other.connection! })), forwardHosts: (current) => hosts.flatMap((other) => {
        if (other.host.state !== "ready" || !other.connection || other.connection.identity.pendingPairing) return [];
        if (other.host.id !== entry.host.id && other.connection.isReadOnly) return [];
        const data = other.host.id === entry.host.id ? current : (directories[other.host.id]?.registration === other.host.registrationId ? directories[other.host.id] : undefined);
        return [{ id: other.host.id, name: other.host.name, connection: other.connection, conversations: listedConversations(data?.conversations ?? []), bots: data?.bots ?? other.connection.state.bots, currentHost: other.host.id === entry.host.id }];
      }), openForwardedConversation: (hostId, conversationId, messageId) => { setFilter(current => current === hostId ? current : ""); command(hostId, { kind: "select", conversationId, ...(messageId ? { messageId } : {}) }); } }}/></section>)}
    <DesktopUpdateNotice hasSidebarFooter={!!activeId && updateFooterHost === activeId && !pairingVisible && !teamworkOpen && !wideMobileTeamworkListOpen && !overviewBoardOpen && !adhd} onOpenSettings={activeId && !pairingVisible ? () => { setTeamworkOpen(false); setOverviewExpanded(false); setUsageOverviewOpen(false); setAdhd(false); command(activeId, { kind: "app-settings" }); } : undefined}/>
    {(pairingVisible || !state.hosts.length) && <Pairing localHostReady={!!localHostKey && state.hosts.some(entry => entry.host.publicKey === localHostKey && !entry.connection?.identity.pendingPairing)} key={pairingEpoch} manage={() => setManaging(true)} manageConnections={() => setConnections(true)} existingHostStatus={existingHostStatus} browserImport={deliveredBrowserImport} consumeBrowserImport={consumeBrowserImport} pendingConnection={pendingConnection} save={savePairing} beforePair={beforePair} discard={discardPairing} connected={onConnected} cancel={state.hosts.some((entry) => entry.connection && !entry.connection.identity.pendingPairing) ? () => { const ready = state.hosts.find((entry) => entry.connection && !entry.connection.identity.pendingPairing); if (ready) selectHost(ready.host.id); setPairing(false); } : undefined}/>}
    {!pairingVisible && !!state.hosts.length && !hosts.some((entry) => entry.connection) && !historyHostId && (() => {
      const failedEntry = hosts.find((entry) => entry.error);
      return <main className="pairing-page"><BrandMark/><p>{failedEntry?.error ? connectionErrorMessage(failedEntry.error) : t("主机连接尚未就绪。其他主机的配对和数据会保留。")}</p><button onClick={() => { void registry.recoverPreparations().then(() => pool.refresh()); }}>{t("重试")}</button><button onClick={() => setConnections(true)}>{t("此设备的连接")}</button><button onClick={() => setManaging(true)}>{t("设备与网络")}</button><button onClick={() => setPairing(true)}>{t("连接另一台主机")}</button></main>;
    })()}
    {boardEntryPending && <div className="adhd-entry-notice" role="status"><span>{t("正在保存草稿…")}</span><button onClick={() => setBoardEntryPending(false)}>{t("取消")}</button></div>}
    {boardEntryConfirm && <CreationDialog title={t("有草稿尚未保存")} close={cancelBoardEntry} showHost={false} className="adhd-leave-dialog"><p>{state.hosts.filter(entry => workspaceLocks[entry.host.registrationId]?.dirty).map(entry => entry.host.name).join(" · ")}</p><p>{t("关闭后，未保存的文字或附件修改将丢失。已保存的内容和正在运行的任务会保留。")}</p><footer><button className="primary" onClick={cancelBoardEntry}>{t("继续编辑")}</button><button className="text-danger" disabled={workspaceLocked || state.hosts.some(entry => workspaceLocks[entry.host.registrationId]?.saving)} onClick={() => { setBoardEntryConfirm(false); continueBoardEntry(true); }}>{t("放弃未保存的修改")}</button></footer></CreationDialog>}
    {chooseCreation === "direct" && hosts.length >= 2 ? (
      <AutoHostDialog
        hosts={hosts}
        loadBalancing={preferences.loadBalancing}
        recentAssignments={recentBalancedHosts}
        onAssigned={(hostId) => setRecentBalancedHosts((old) => [...old.slice(-9), hostId])}
        onManualHost={(hostId) => { command(hostId, { kind: "direct" }); setChooseCreation(undefined); }}
        onCreated={(hostId, conversation) => { setChooseCreation(undefined); command(hostId, { kind: "select", conversationId: conversation.id }); }}
        close={() => setChooseCreation(undefined)}
      />
    ) : chooseCreation && <CreationDialog title={t("选择运行主机")} close={() => setChooseCreation(undefined)}><p>{chooseCreation === "group" ? t("所选主机保存这个群组。创建后，可在群组设置中加入其他主机上已授权的 Bot。") : t("Bot、工作区和会话将保存在所选主机上。")}</p><div className="host-choices">{hosts.map((entry) => <button key={entry.host.id} disabled={!entry.connection || entry.connection.state.status !== "online" || (chooseCreation === "bot" || chooseCreation === "schedule") && entry.connection.state.user?.role !== "owner"} onClick={() => { command(entry.host.id, { kind: chooseCreation }); setChooseCreation(undefined); }}><Monitor size={20}/><span><strong>{entry.host.name}</strong><small>{(chooseCreation === "bot" || chooseCreation === "schedule") && entry.connection?.state.user?.role !== "owner" ? t("需要管理员权限") : hostConnectionLabel(entry)}</small></span></button>)}</div></CreationDialog>}
    {managing && <PageLoadBoundary close={() => { setManaging(false); setInitialJoin(undefined); setNetworkInitialHostKey(undefined); setNetworkInitialHostDetails(false); networkNavigationGuard.current = undefined; }}><Suspense fallback={null}><NetworkManager entries={state.hosts} browserUnavailablePeers={state.browserUnavailablePeers} localHostKey={localHostKey} localHostStart={localStopped ? localStartControl : undefined} localHostStop={isElectron() && localHostKey && !localStopped ? localStopControl : undefined} initialJoin={initialJoin} initialHostKey={networkInitialHostKey} initialHostDetails={networkInitialHostDetails} close={() => { setManaging(false); setInitialJoin(undefined); setNetworkInitialHostKey(undefined); setNetworkInitialHostDetails(false); networkNavigationGuard.current = undefined; }} addHost={() => leaveNetworkPage(() => setPairing(true))} manageConnections={() => openConnections(navigate => leaveNetworkPage(navigate))} confirmDevice={(hostKey, mode = "invite") => { setNetworkDeviceMode(mode); setNetworkDeviceHostKey(hostKey); }} onChanged={() => { void pool.refreshNetwork(); }}/></Suspense></PageLoadBoundary>}
    {networkDeviceHost && <RuntimeHostContext.Provider value={networkDeviceHost.host.name}><Suspense fallback={null}><PreferencesPanel key={`${networkDeviceHost.host.registrationId}:${networkDeviceMode}`} connection={networkDeviceHost.connection!} preferences={preferences} update={setPreferences} initialSection="devices" initialPairingStep={networkDeviceMode === "manage" ? undefined : networkDeviceMode === "approve" ? 1 : 0} singleSection backLabel={t("返回设备与网络")} close={() => setNetworkDeviceHostKey(undefined)} forget={async () => { setNetworkDeviceHostKey(undefined); openConnections(navigate => leaveNetworkPage(navigate)); }} manageNetwork={(beforeLeave, hostKey) => {
      const navigate = () => { setNetworkDeviceHostKey(undefined); setNetworkInitialHostKey(hostKey ?? networkDeviceHost.host.publicKey); };
      if (beforeLeave) beforeLeave(navigate); else navigate();
    }} manageConnections={beforeLeave => openConnections(navigate => { const leave = () => { setNetworkDeviceHostKey(undefined); leaveNetworkPage(navigate); }; if (beforeLeave) beforeLeave(leave); else leave(); })}/></Suspense></RuntimeHostContext.Provider>}
    {boardSettingsHost && <RuntimeHostContext.Provider value={boardSettingsHost.host.name}><Suspense fallback={null}><ConnectionPanel key={boardSettingsHost.host.registrationId} connection={boardSettingsHost.connection!} close={() => setBoardConnectionSettings("")} backLabel={t("返回此设备的连接")}/></Suspense></RuntimeHostContext.Provider>}
    {connections && <HostManager registry={registry} entries={state.hosts} pool={pool} close={() => { setConnections(false); connectionNavigationGuard.current = undefined; }} history={id => leaveConnectionPage(() => { setHistoryHostId(id); selectHost(id); })} settings={id => { const entry = allHosts.find(entry => entry.host.id === id); if (entry) setBoardConnectionSettings(entry.host.registrationId); }} add={() => leaveConnectionPage(() => setPairing(true))}/>}</WorkbenchLibraryContext.Provider></BotMessageHostsContext.Provider></LocalHostKeyContext.Provider></SidebarOverviewContext.Provider>;
}

function HostManager({ registry, entries, pool, close, add, settings, history }: { registry: HostRegistry; entries: ConnectedHost[]; pool: HostConnections; close: () => void; add: () => void; settings: (id:string) => void; history: (id:string) => void }) {
  const [names, setNames] = useState<Record<string, string>>({}), [busy, setBusy] = useState(false), [error, setError] = useState("");
  const saving = useRef(false);
  const [savedName, setSavedName] = useState("");
  const [editingName, setEditingName] = useState<string>(), [discardName, setDiscardName] = useState(false);
  const renameEntry = entries.find(entry => entry.host.registrationId === editingName);
  const clearRename = () => { if (renameEntry) setNames(old => { const next = { ...old }; delete next[renameEntry.host.id]; return next; }); setEditingName(undefined); setDiscardName(false); };
  const closeRename = () => { if (busy || saving.current) return; if (renameEntry && (names[renameEntry.host.id] ?? renameEntry.host.name) !== renameEntry.host.name) setDiscardName(true); else clearRename(); };
  const canRename = (entry: ConnectedHost) => entry.host.state === "ready" && !networkHostBlocked(entry, pool.localHostKey)
    && entry.connection?.state.status === "online" && entry.connection.state.user?.role === "owner";
  async function saveName(entry: ConnectedHost) {
    if (saving.current || busy || !canRename(entry)) return;
    saving.current = true; setBusy(true); setError(""); setSavedName("");
    try {
      const name = hostNameSchema.parse(names[entry.host.id] ?? entry.host.name), c = entry.connection!;
      const profile = hostProfileSchema.parse(await c.http("/api/host-profile", { signal: timeoutSignal(20_000) }));
      if (!canRename(entry)) throw new Error(t("连接恢复后即可操作"));
      const saved = hostProfileSchema.parse(await c.http("/api/host-profile", { method: "PATCH", signal: timeoutSignal(20_000), body: JSON.stringify({ name, revision: profile.revision }) }));
      setSavedName(saved.name); setEditingName(undefined);
      setNames(old => { const next = { ...old }; delete next[entry.host.id]; return next; });
      // The host receipt is success. A cache/directory failure cannot turn it
      // into a failed rename or make the next attempt submit the old revision.
      await registry.cacheHostProfile(entry.host.id, entry.host.registrationId, saved).catch(() => undefined);
      void c.refreshNetwork().catch(() => undefined);
    } catch (e) {
      setError(e instanceof HubHttpError && e.status === 404 ? t("此主机尚不支持共享改名，请先更新主机。名称未改变。")
        : e instanceof HubHttpError && e.status === 409 ? t("主机名称已被其他设备修改，请重新打开名称编辑后保存。")
        : e instanceof Error ? e.message : t("操作失败"));
    } finally { saving.current = false; setBusy(false); }
  }
  const [removal, setRemoval] = useState<{ entry: ConnectedHost; drafts?: number; queued?: number }>();
  const [localOnly, setLocalOnly] = useState(false);
  async function inspect(entry: ConnectedHost) {
    setLocalOnly(false); setError("");
    try { const handle = await registry.open(entry.host.id); try { setRemoval({ entry, drafts: await handle.cache.draftCount(), queued: (await handle.cache.outbox()).length }); } finally { handle.cache.close(); } } catch { setRemoval({ entry }); }
  }
  async function remove(entry: ConnectedHost) {
    setBusy(true); setError(""); let step: ResetStep | undefined;
    try {
      const current = (await registry.list()).find((host) => host.id === entry.host.id); if (!current) { setRemoval(undefined); return; }
      if (current.state !== "removing") {
        const openCache = entry.connection && !entry.connection.cache.isClosed ? entry.connection.cache : undefined;
        const revoked = entry.connection?.isRevoked || !!(openCache && await openCache.identityRevoked(entry.connection!.identity));
        // Remote push removal must be acknowledged before credentials are fenced.
        // An already revoked identity cannot receive server push deliveries.
        const authenticated = entry.connection && (entry.connection.state.user || (openCache ? (await openCache.profiles()).user : undefined));
        if (!revoked && authenticated && !localOnly) { if (entry.connection?.state.status !== "online") throw new Error(t("请先连接此主机，以注销它的推送。其他主机仍可正常使用。")); await unregisterHostNotifications(entry.connection); }
        await registry.beginRemoval(entry.host.id); setRemoval(undefined);
      }
      await pool.refresh();
      await registry.finishRemoval(entry.host.id, entry.host.registrationId, { shared: clearHostShares, push: clearHostPush, browser: (host, scopes) => clearWorkbenchBrowserData(host.publicKey, scopes), wake: host => clearHostWakeConfig(host.id), key: deleteNativeIdentity }, value => { step = value; });
      setRemoval(undefined);
    } catch (e) { setError(step ? hostCleanupError(step) : e instanceof Error ? e.message : t("操作失败")); } finally { setBusy(false); }
  }
  return <CreationDialog mobilePage title={t("此设备的连接")} close={close} closeLabel={t("关闭连接管理")} busy={busy} showHost={false} className="saved-host-manager">
    <p className="muted">{t("这些连接保存在此设备。移除连接不会让主机退出网络，也不会删除主机上的 Bot。")}</p>
    {!entries.length && <p className="settings-note">{t("还没有保存的主机连接。")}</p>}
    {entries.map(entry => {
      const blocked = networkHostBlocked(entry, pool.localHostKey);
      const issue = savedHostIssue(entry, pool.localHostKey);
      return <section className="host-manager-row" aria-label={entry.host.name} key={entry.host.registrationId}>
      <div className="saved-host-heading"><Monitor size={20} aria-hidden="true"/><div><strong>{entry.host.name}</strong><small>{t("公钥尾号 {0}", entry.host.publicKey.slice(-8))}</small></div><span className="saved-host-state">{issue ? issue.label : pairingState(entry.connection?.identity) ? pairingStateLabel(pairingState(entry.connection?.identity)!) : hostConnectionLabel(entry)}</span></div>
      {issue && <p className="muted">{issue.detail}</p>}
      <div className="quick-actions">
        {blocked && <button disabled={busy || !entry.connection} onClick={() => history(entry.host.id)}>{t("查看历史记录")}</button>}
        <button disabled={busy || !canRename(entry)} onClick={() => { setSavedName(""); setError(""); setEditingName(entry.host.registrationId); }}>{t("修改名称")}</button>
        <button disabled={!entry.connection || busy || !!issue?.disableSettings} onClick={event => { event.currentTarget.focus({ preventScroll: true }); settings(entry.host.id); }}>{t("设置连接")}</button>
        <button className="text-danger" disabled={busy} onClick={event => { event.currentTarget.focus({ preventScroll: true }); if (entry.host.state === "removing") void remove(entry); else void inspect(entry); }}>{entry.host.state === "removing" ? t("重试清理") : t("从此设备移除")}</button>
      </div>
    </section>;
    })}
    {renameEntry && <CreationDialog mobilePage title={t("修改主机名称")} close={closeRename} closeLabel={t("返回此设备的连接")} busy={busy} showHost={false}>
      <form className="network-form" onSubmit={event => { event.preventDefault(); void saveName(renameEntry); }}><label className="network-field">{t("主机名称")}<input maxLength={100} disabled={busy} value={names[renameEntry.host.id] ?? renameEntry.host.name} onChange={event => setNames(old => ({ ...old, [renameEntry.host.id]: event.target.value }))}/></label><p className="muted">{t("名称会同步到连接这台主机的其他设备。")}</p>{error && <p role="alert" className="error-text">{error}</p>}<footer className="network-actions"><button type="button" disabled={busy} onClick={closeRename}>{t("取消")}</button><button type="submit" className="primary" disabled={busy || !canRename(renameEntry) || !hostNameSchema.safeParse(names[renameEntry.host.id] ?? renameEntry.host.name).success}>{t("保存名称")}</button></footer></form>
    </CreationDialog>}
    {discardName && <CreationDialog title={t("放弃主机名称修改？")} close={() => setDiscardName(false)} showHost={false} closeLabel={t("关闭确认")}><p>{t("主机名称尚未保存。")}</p><div className="quick-actions"><button onClick={() => setDiscardName(false)}>{t("继续编辑")}</button><button onClick={clearRename}>{t("放弃修改")}</button></div></CreationDialog>}
    {savedName && <p role="status">{t("主机名称已保存为「{0}」，其他设备连接后会同步。", savedName)}</p>}{error && !renameEntry && !removal && <p role="alert" className="error-text">{error}</p>}<button disabled={busy} onClick={add}><Plus size={16}/>{t("连接另一台主机")}</button>
    {removal && <CreationDialog title={t("从此设备移除「{0}」？", removal.entry.host.name)} close={() => setRemoval(undefined)} closeLabel={t("关闭确认")} busy={busy} showHost={false}><p>{t("将清除此主机的 {0} 份草稿和 {1} 条待发送内容。其他主机的数据保留。", removal.drafts ?? t("未知"), removal.queued ?? t("未知"))}</p><p className="muted">{removal.entry.connection?.state.status === "online" ? t("主机上的历史记录和设备授权不会删除。将先注销此主机的推送，再清理本地连接。") : t("此主机当前离线，无法确认远端注销。只有明确选择仅移除本机连接后才会继续。")}</p><p className="muted">{t("此主机正在进行的上传会取消，未发送的附件草稿、本机笔记和白板也会移除。笔记和白板仅存于本机，请先导出需要保留的内容。")}</p>{isElectron() && <p className="muted">{t("此设备上属于该主机的工作台网页登录状态和网站缓存也会清除。其他主机的网站数据保留。")}</p>}{removal.entry.connection?.state.status !== "online" && <label className="settings-row"><input type="checkbox" checked={localOnly} onChange={(event) => setLocalOnly(event.target.checked)}/>{t("仅移除本机连接；该主机的推送与授权未撤销，恢复连接后请在主机端撤销此设备。")}</label>}{error && <p role="alert">{error}</p>}<footer className="network-actions"><button type="button" disabled={busy} onClick={() => setRemoval(undefined)}>{t("取消")}</button><button type="button" disabled={busy || removal.entry.connection?.state.status !== "online" && !localOnly} className="text-danger" onClick={() => { void remove(removal.entry); }}>{busy ? t("处理中…") : t("确认移除")}</button></footer></CreationDialog>}
  </CreationDialog>;
}
