import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useLayoutEffect,
  useImperativeHandle,
  type Ref,
  type ReactNode,
  type HTMLAttributes,
  useRef,
  useState,
  useSyncExternalStore,
  type DragEvent as ReactDragEvent,
  type PointerEvent as ReactPointerEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import {
  ArrowLeft,
  ArrowLeftRight,
  ArrowRight,
  Bell,
  Bot as BotIcon,
  Check,
  CheckCircle2,
  ChevronDown,
  CircleAlert,
  ChevronUp,
  CircleDot,
  ExternalLink,
  FileText,
  Eye,
  GitBranch,
  History,
  LayoutGrid,
  LoaderCircle,
  Maximize2,
  MessageSquare,
  Minus,
  Network,
  PanelLeftClose,
  PanelLeftOpen,
  Pencil,
  Play,
  Plus,
  Radio,
  Redo2,
  Repeat,
  RotateCcw,
  Save,
  Search,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Square,
  Trash2,
  Undo2,
  Unlink,
  WifiOff,
  Workflow,
  X,
} from "lucide-react";
import {
  TEAMWORK_GOAL_MAX,
  TEAMWORK_MAX_EDGES,
  TEAMWORK_MAX_NODES,
  TEAMWORK_REVIEW_ERRORS,
  teamworkContinuation,
  teamworkDependencies,
  teamworkDraftConfigSchema,
  teamworkUnboundedCycles,
  type TeamworkCurveStyle,
  type TeamworkEdge,
  type TeamworkEdgeRelation,
  type TeamworkLayoutPreset,
  type TeamworkMergePolicy,
  type TeamworkNode,
  type TeamworkNodeRuntimeStatus,
  type TeamworkPayloadMode,
  type TeamworkQuestionPolicy,
  type TeamworkRun,
  type TeamworkTriggerMode,
  type TeamworkWorkflow,
  type TeamworkWorkflowConfig,
  TEAMWORK_STOPPED,
} from "../../../src/client-protocol/teamwork.js";
import type { AdhdHost } from "../AdhdBoard.js";
import { AgentBusPanel } from "../AgentBusPanel.js";
import { Avatar, AvatarProvider, ConversationAvatar } from "../Avatar.js";
import { CreationDialog } from "../CreationDialog.js";
import { DesktopMenu, DesktopMenuPortalContext } from "../DesktopMenu.js";
import { isDispatcher } from "../dispatcher.js";
import { t, useLocale } from "../i18n.js";
import { browserPeerRouteUnavailable } from "../host-connections.js";
import { browserPeerRouteGuidance, browserPeerRouteLabel } from "../browser-peer-routes.js";
import { HubHttpError } from "../http-error.js";
import { topologyRelation } from "../../../src/client-protocol/teamwork-relations.js";
import {
  computeEdgeDragPreview,
  computeEdgeLayout,
  EDGE_CHIP_SIZE,
  EDGE_LABEL_MAX_WIDTH,
  NODE_HEIGHT,
  NODE_WIDTH,
  nodeBox,
  portCenter,
  type AdaptiveEdgeGeometry,
  type LabelRect,
  type NodeBox,
  type PortSide,
} from "./geometry.js";
import {
  buildEdgeTooltipData,
  edgePillText,
  estimatePillWidth,
  formatEdgeDuration,
  relationLabel,
  shouldShowEdgeDuration,
  type EdgeDisplayStatus,
} from "./edge-label.js";
import {
  computeLayoutPreset,
  findOpenPositionForNewNode,
  resolveSoftOverlap,
  snapNodePosition,
  type AlignmentGuide,
} from "./layout.js";
import { teamworkRuntime } from "./runtime-manager.js";
import { canWakeCoordinator, isParticipantRun, participantRoute, planParticipantLaunch } from "./participant.js";
import { TEAMWORK_CONTINUE_CAPABILITY } from "../../../src/client-protocol/teamwork-participant.js";
import { desktopInBackground, type TeamworkNotificationFocus } from "./notifications.js";
import { sidebarReminders, rememberReminders } from "./sidebar-reminders.js";
import {
  canReuseTeamworkRunGoal,
  formatTeamworkRunTime,
  orderTeamworkRuns,
  selectLatestGoalRun,
  teamworkRunGoalText,
} from "./past-goals.js";
import { teamworkDisplayNodes } from "./conversation-titles.js";
import {
  checkTeamworkCrossHostPermissions,
  setTeamworkCrossHostDirectionAllowed,
  teamworkPermissionScope,
  type TeamworkCrossHostPermissionCheck,
} from "./permissions.js";
import {
  createTeamworkWorkflow,
  deleteTeamworkDraft,
  hasPendingTeamworkRunWrite,
  isRemoteTeamwork,
  listTeamworkWorkflows,
  onlineTeamworkConnection,
  readAuthoritativeTeamworkDetail,
  subscribeTeamworksChanged,
  type TeamworkStorageTarget,
  TeamworkLocalStorageError,
  mergeTeamworkBindings,
  updateTeamworkDraft,
  workflowConfig,
} from "./storage.js";
import { TeamworkAssistantPanel, type TeamworkAssistantMessage } from "./TeamworkAssistantPanel.js";
import { askTeamworkAssistant, assistantTargets, bindRepeatedParticipants } from "./assistant-session.js";
import type { AssistantPatchSummary, AssistantTarget } from "./assistant-plan.js";
import { buildNodeReplaceTargets, replaceTeamworkNodeAgent } from "./node-replace.js";
import { TeamworkNodeAgentPicker } from "./TeamworkNodeAgentPicker.js";
import {
  classifyTeamworkFocusTermination,
  downstreamNodeLabels,
  extractWaitingTeamworkNodes,
  hasNonEmptyDraftValues,
  pickNextWaitingNodeId,
  unresolvedWaitingNodes,
  waitingNodeKind,
  type TeamworkPendingCardState,
  type TeamworkWaitingNode,
} from "./inline-questions.js";
import type { QuestionDraft } from "../question-draft.js";
import {
  TeamworkInlineFocusCard,
  useTeamworkWaitingCards,
  type TeamworkFrozenFocusSession,
  type TeamworkTextReplyHandler,
} from "./TeamworkInlineQuestionsDrawer.js";
import { useBackAction } from "../back-navigation.js";
import { phoneNodeBoxes } from "./phone-layout.js";
import { phoneTeamworkSummary } from "./phone-summary.js";
import { PhoneZoomControls, usePhoneViewport } from "./phone-viewport.js";
import "./teamwork.css";
import "./phone-canvas.css";

function CanvasPlane({ phone, planeRef, handlers, children }: {
  phone: boolean;
  planeRef: Ref<HTMLDivElement>;
  handlers: HTMLAttributes<HTMLDivElement>;
  children: ReactNode;
}) {
  // Put touch capture on the canvas only, never on the answer sheet or goal editor.
  if (!phone) return <>{children}</>;
  return <div className="teamwork-phone-plane" ref={planeRef} {...handlers}>{children}</div>;
}

const NODE_DRAG_THRESHOLD_PX = 4;

const NO_PERMISSION_CHECKS: TeamworkCrossHostPermissionCheck[] = [];

const MOBILE_SHEET_MEDIA = "(max-width: 760px)";

function positionMinimapAboveWaitingActions(stage: HTMLElement) {
  const map = stage.querySelector<HTMLElement>(".teamwork-minimap");
  if (!map) return;
  const buttons = stage.querySelectorAll(".teamwork-approval-callout button");
  if (!buttons.length) {
    map.style.translate = "";
    map.style.visibility = "";
    return;
  }
  // Measure the unshifted anchor so panning back or resizing restores the normal position.
  const bounds = stage.getBoundingClientRect();
  const left = bounds.left + map.offsetLeft;
  const right = left + map.offsetWidth;
  const height = map.offsetHeight;
  const anchor = bounds.top + map.offsetTop;
  const gap = 8;
  const actions = Array.from(buttons, button => button.getBoundingClientRect())
    .filter(rect => rect.right + gap > left && rect.left - gap < right)
    .sort((a, b) => b.top - a.top);
  let top = anchor;
  for (const rect of actions) {
    if (rect.bottom + gap > top && rect.top - gap < top + height) top = rect.top - gap - height;
  }
  map.style.translate = top === anchor ? "" : `0 ${top - anchor}px`;
  map.style.visibility = top < anchor && top < bounds.top + gap ? "hidden" : "";
}

function subscribeMobileSheet(notify: () => void): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return () => {};
  const query = window.matchMedia(MOBILE_SHEET_MEDIA);
  query.addEventListener("change", notify);
  return () => query.removeEventListener("change", notify);
}
function getMobileSheetSnapshot(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia(MOBILE_SHEET_MEDIA).matches;
}

function workflowError(error: unknown, fallback: string): string {
  if (error instanceof TeamworkLocalStorageError) return t("无法写入 Team work 本地存储。请检查此设备的存储空间后重试。");
  if (error instanceof HubHttpError && error.code === "teamwork_conflict") return t("工作流已更新，请重新打开后重试。");
  if (error instanceof Error && error.message === "teamwork_participant_offline") return t("执行主机未连接，请在主机恢复后重试。");
  if (error instanceof Error && error.message === "teamwork_participant_start_unconfirmed") {
    return t("尚未确认任务是否启动。请查看运行记录后重试。");
  }
  return error instanceof Error ? error.message : fallback;
}

function runIsActive(run?: TeamworkRun): boolean {
  return run?.status === "running" || run?.status === "watching";
}

interface DragPayload {
  kind: "conversation" | "bot";
  hostId: string;
  hostPublicKey: string;
  hostName: string;
  botId: string;
  botName: string;
  conversationId?: string;
  conversationTitle?: string;
}

const DRAG_MIME = "application/x-tarobird-teamwork-node";

function makeId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
}

function emptyWorkflowConfig(name = ""): TeamworkWorkflowConfig {
  return {
    name: name || t("未命名工作流"),
    description: "",
    triggerMode: "manual",
    questionPolicy: "auto_resolve",
    layoutPreset: "free",
    nodes: [],
    edges: [],
  };
}

type NodeDisplayStatus = TeamworkNodeRuntimeStatus | "stopped" | "not_started";

function reviewErrorLabel(error: string | undefined): string {
  switch (error) {
    case TEAMWORK_REVIEW_ERRORS.noReturn:
      return t("审查未通过。请从审阅节点连回作者，再重新运行。");
    case TEAMWORK_REVIEW_ERRORS.exhausted:
      return t("已用完返工次数，最后一版仍未通过审查。");
    case TEAMWORK_REVIEW_ERRORS.unapproved:
      return t("流程结束前未收到审查通过。请检查审查节点和返工回边。");
    default:
      return "";
  }
}

function nodeStatusLabel(status: TeamworkNodeRuntimeStatus): string {
  if (status === "running") return t("执行中");
  if (status === "completed") return t("已完成");
  if (status === "failed") return t("失败");
  if (status === "blocked") return t("待授权");
  if (status === "disconnected") return t("已断开");
  if (status === "queued") return t("排队中");
  return t("待机");
}

function nodeSnapshotStatus(run: TeamworkRun | undefined, nodeId: string): NodeDisplayStatus | undefined {
  const node = run?.nodeStates[nodeId];
  if (run?.status === "stopped" && node?.status === "idle") {
    return node.error === TEAMWORK_STOPPED ? "stopped" : "not_started";
  }
  return node?.status;
}

function nodeDisplayStatusLabel(status: NodeDisplayStatus): string {
  if (status === "stopped") return t("已停止");
  if (status === "not_started") return t("未开始");
  return nodeStatusLabel(status);
}

export function TeamworkWorkspace({
  hosts,
  browserUnavailablePeers,
  activeHostId,
  target,
  initialWorkflowId,
  notificationFocus,
  startBlank = false,
  phoneView = false,
  showing,
  leaveGuard,
  close,
  openConversation,
  openLegacyAgentBus,
}: {
  hosts: AdhdHost[];
  browserUnavailablePeers?: ReadonlySet<string>;
  activeHostId: string;
  target: TeamworkStorageTarget;
  initialWorkflowId?: string;
  notificationFocus?: TeamworkNotificationFocus;
  /** Open on a new unsaved draft instead of a saved workflow. */
  startBlank?: boolean;
  /** Set by the opener for the lifetime of this surface, including rotation. */
  phoneView?: boolean;
  /** Reports the saved workflow on screen (also a new draft once saved), so
   * the opener can reopen that one if Team work is mounted again. */
  showing?: (workflowId: string) => void;
  leaveGuard?: Ref<(action: () => void) => void>;
  close: () => void;
  openConversation: (hostId: string, conversationId: string) => void;
  openLegacyAgentBus?: () => void;
}) {
  const locale = useLocale();
  const unavailableInBrowser = useCallback((key: string) =>
    browserPeerRouteUnavailable(key, hosts.find(host => host.host.publicKey === key), browserUnavailablePeers),
  [hosts, browserUnavailablePeers]);
  const readyHosts = useMemo(
    () => hosts.filter(h => h.connection && !h.blocked && h.host.state === "ready"),
    [hosts],
  );
  const primaryHost = useMemo(
    () =>
      readyHosts.find(h => h.host.id === activeHostId && h.connection?.state.status === "online") ??
      readyHosts.find(h => h.connection?.state.status === "online") ??
      readyHosts[0],
    [readyHosts, activeHostId],
  );
  const hostsRef = useRef(hosts);
  hostsRef.current = hosts;

  const [workflows, setWorkflows] = useState<TeamworkWorkflow[]>([]);
  const workflowChoicesRequest = useRef<{ epoch: number } | undefined>(undefined);
  const workflowSwitcherId = useId();
  const questionPolicyHintId = useId();
  const workflowSwitcherTrigger = useRef<HTMLButtonElement>(null);
  const workflowTitleInput = useRef<HTMLInputElement>(null);
  const [workflowSwitcherTarget, setWorkflowSwitcherTarget] = useState<TeamworkStorageTarget>();
  const workflowSwitcherOpen = workflowSwitcherTarget === target;
  const [currentWorkflow, setCurrentWorkflow] = useState<TeamworkWorkflow | undefined>(undefined);
  const currentWorkflowRef = useRef(currentWorkflow);
  currentWorkflowRef.current = currentWorkflow;
  const [config, setConfig] = useState<TeamworkWorkflowConfig>(() => emptyWorkflowConfig());
  const [graphDirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const [statusBanner, setStatusBanner] = useState("");
  const [errorBanner, setErrorBanner] = useState("");

  // Left palette state (collapsible for wider canvas view; collapsed by default on phone viewports)
  const [paletteOpen, setPaletteOpen] = useState(() =>
    typeof window === "undefined" ? true : window.innerWidth > 760,
  );
  const [paletteTab, setPaletteTab] = useState<"conversations" | "bots">("conversations");
  const [paletteQuery, setPaletteQuery] = useState("");
  const [dropActive, setDropActive] = useState(false);

  // Canvas viewport state
  const stageRef = useRef<HTMLDivElement>(null);
  const commandBarRef = useRef<HTMLDivElement>(null);
  const goalInputRef = useRef<HTMLTextAreaElement>(null);
  const pastGoalsPopoverRef = useRef<HTMLDivElement>(null);
  const pastGoalsButtonRef = useRef<HTMLButtonElement>(null);
  const [stageSize, setStageSize] = useState({ width: 0, height: 0 });
  const [viewport, setViewport] = useState({ x: 36, y: 24, zoom: 1 });
  const [panning, setPanning] = useState(false);
  const panOrigin = useRef<{ x: number; y: number; vx: number; vy: number } | undefined>(undefined);
  const workflowEpochRef = useRef(0);
  const assistantRequest = useRef<AbortController | undefined>(undefined);
  const [assistantScope, setAssistantScope] = useState(() => makeId("editor"));
  const assistantThreadScopeRef = useRef(makeId("editor-thread"));
  const [assistantKey, setAssistantKey] = useState("");
  const assistantKeyRef = useRef("");
  assistantKeyRef.current = assistantKey;
  const [assistantBusy, setAssistantBusy] = useState(false);
  const [assistantError, setAssistantError] = useState("");
  const [assistantStatus, setAssistantStatus] = useState("");
  const [assistantMessages, setAssistantMessages] = useState<TeamworkAssistantMessage[]>([]);
  const assistantConversationRef = useRef<string | undefined>(undefined);
  const assistantParticipantsRef = useRef<Map<string, AssistantTarget>>(new Map());
  const assistantRequestsRef = useRef<string[]>([]);
  const [assistantCollapsed, setAssistantCollapsed] = useState(!startBlank);
  const clearAssistantThread = useCallback(() => {
    if (assistantRequest.current) return;
    assistantThreadScopeRef.current = makeId("editor-thread");
    assistantConversationRef.current = undefined;
    assistantParticipantsRef.current = new Map();
    assistantRequestsRef.current = [];
    setAssistantMessages([]);
    setAssistantError("");
    setAssistantStatus("");
  }, []);
  const resetAssistant = useCallback(() => {
    assistantRequest.current?.abort();
    assistantRequest.current = undefined;
    assistantThreadScopeRef.current = makeId("editor-thread");
    assistantConversationRef.current = undefined;
    assistantParticipantsRef.current = new Map();
    assistantRequestsRef.current = [];
    assistantKeyRef.current = "";
    setAssistantScope(makeId("editor"));
    setAssistantKey("");
    setAssistantBusy(false);
    setAssistantError("");
    setAssistantStatus("");
    setAssistantMessages([]);
  }, []);
  const selectAssistantEditor = useCallback((nextKey: string) => {
    if (nextKey === assistantKeyRef.current || assistantRequest.current) return;
    assistantKeyRef.current = nextKey;
    setAssistantKey(nextKey);
    clearAssistantThread();
  }, [clearAssistantThread]);
  const startingRunRef = useRef<symbol | undefined>(undefined);
  const lastUndoCoalesceRef = useRef<{ key: string; at: number } | undefined>(undefined);

  // Node drag & snap guides
  const [dragLayout, setDragLayout] = useState<{
    startBox: NodeBox;
    edges: ReadonlyMap<string, AdaptiveEdgeGeometry>;
  }>();
  const draggingNodeId = dragLayout?.startBox.id;
  const dragOrigin = useRef<{
    nodeId: string;
    startX: number;
    startY: number;
    nodeX: number;
    nodeY: number;
    preDragConfig: TeamworkWorkflowConfig;
    startBox: NodeBox;
    startEdges: ReadonlyMap<string, AdaptiveEdgeGeometry>;
    moved: boolean;
    dragged: boolean;
  } | undefined>(undefined);
  const suppressIdentityClickRef = useRef<string | undefined>(undefined);
  const [guides, setGuides] = useState<AlignmentGuide[]>([]);
  const [animatingLayout, setAnimatingLayout] = useState(false);

  // In-place node Agent replacement popover
  const replacePickerId = useId();
  const [replacingNodeId, setReplacingNodeId] = useState<string | undefined>(undefined);
  const replacingNodeIdRef = useRef<string | undefined>(undefined);
  replacingNodeIdRef.current = replacingNodeId;
  const nodeIdentityRefs = useRef(new Map<string, HTMLButtonElement>());

  // Edge drawing state (drag from any of the 4 side ports)
  const [connectingFrom, setConnectingFrom] = useState<{ nodeId: string; port: "top" | "right" | "bottom" | "left"; x: number; y: number } | undefined>(undefined);
  const [keyboardConnectFrom, setKeyboardConnectFrom] = useState<string>();
  const [hoverTargetNodeId, setHoverTargetNodeId] = useState<string | undefined>(undefined);

  // Undo / Redo history & Space-pan & Unsaved leave confirmation (refs keep Undo/Redo atomic under React StrictMode)
  const [undoStack, setUndoStack] = useState<TeamworkWorkflowConfig[]>([]);
  const [redoStack, setRedoStack] = useState<TeamworkWorkflowConfig[]>([]);
  const configRef = useRef(config);
  configRef.current = config;
  const undoStackRef = useRef(undoStack);
  undoStackRef.current = undoStack;
  const redoStackRef = useRef(redoStack);
  redoStackRef.current = redoStack;
  const dirtyRef = useRef(false);
  const [spacePressed, setSpacePressed] = useState(false);
  const [pendingLeaveAction, setPendingLeaveAction] = useState<{ run: () => void } | undefined>(undefined);

  // Selection & side drawers
  const [selectedNodeId, setSelectedNodeId] = useState<string | undefined>(undefined);
  const [selectedEdgeId, setSelectedEdgeId] = useState<string | undefined>(undefined);
  const [hoveredEdgeId, setHoveredEdgeId] = useState<string | undefined>(undefined);
  const [focusedEdgeId, setFocusedEdgeId] = useState<string | undefined>(undefined);
  const [domTruncatedEdgeIds, setDomTruncatedEdgeIds] = useState<ReadonlySet<string>>(() => new Set());
  const pillSpanRefs = useRef(new Map<string, HTMLSpanElement>());
  const edgeTooltipRef = useRef<HTMLDivElement>(null);
  const [edgeTooltipSize, setEdgeTooltipSize] = useState<{ key: string; width: number; height: number } | undefined>(undefined);
  const edgeTooltipId = useId();
  const [rightDrawer, setRightDrawer] = useState<"none" | "audit" | "legacy_bus">("none");
  const [waitingPanelOpen, setWaitingPanelOpen] = useState(false);
  const [waitingCollapsedByUser, setWaitingCollapsedByUser] = useState(false);
  const [focusedWaitingNodeId, setFocusedWaitingNodeId] = useState<string | undefined>(undefined);
  const [waitingTransitionNotice, setWaitingTransitionNotice] = useState("");
  const [waitingDrafts, setWaitingDrafts] = useState<Record<string, QuestionDraft["values"]>>({});
  const [frozenFocusSession, setFrozenFocusSession] = useState<TeamworkFrozenFocusSession | undefined>(
    undefined,
  );
  const lastOpenFocusRef = useRef<
    { runId: string; item: TeamworkWaitingNode; cardState: TeamworkPendingCardState | undefined } | undefined
  >(undefined);
  const focusCardWrapRef = useRef<HTMLDivElement>(null);
  const resetWaitingRef = useRef<() => void>(() => {});
  const [legacyBusHostId, setLegacyBusHostId] = useState<string>(primaryHost?.host.id ?? "");

  // Cross-host permissions state
  const [permissionResult, setPermissionResult] = useState<{
    scope: string;
    checks: TeamworkCrossHostPermissionCheck[];
  }>();
  const permissionScope = teamworkPermissionScope(config.nodes, config.edges, hosts, target.key);
  const ownerScopeRef = useRef(target.key);
  ownerScopeRef.current = target.key;
  const permissionRequestRef = useRef(0);
  const permissionChecks = permissionResult?.scope === permissionScope ? permissionResult.checks : NO_PERMISSION_CHECKS;
  const [togglingPermKey, setTogglingPermKey] = useState<string | undefined>(undefined);

  // Execution state backed by App-global persistent teamworkRuntime (survives closing Team work!)
  const [goal, setGoal] = useState("");
  const [cleanGoal, setCleanGoal] = useState("");
  const goalRef = useRef("");
  const composingGoal = useRef(false);
  const dirty = graphDirty || goal !== cleanGoal;
  dirtyRef.current = dirty;
  const [blockedByCycle, setBlockedByCycle] = useState(false);
  const cycles = useMemo(() => teamworkUnboundedCycles(config), [config.nodes, config.edges]);
  const cycleEdgeIds = useMemo(() => new Set(cycles.map(({ edge }) => edge.id)), [cycles]);
  const cycle = cycles.find(({ edge }) => edge.id === selectedEdgeId) ?? cycles.at(-1);
  const [activeRun, setActiveRun] = useState<TeamworkRun | undefined>(undefined);
  const activeRunRef = useRef<TeamworkRun | undefined>(undefined);
  activeRunRef.current = activeRun;
  const [runHistory, setRunHistory] = useState<TeamworkRun[]>([]);
  const [pastGoalsOpen, setPastGoalsOpen] = useState(false);
  const [latestGoalExpanded, setLatestGoalExpanded] = useState(false);
  const [expandedDrawerRunId, setExpandedDrawerRunId] = useState<string | undefined>(undefined);
  const isMobileViewport = useSyncExternalStore(subscribeMobileSheet, getMobileSheetSnapshot, () => false);
  const pastGoalsPopoverId = useId();
  const latestGoalBodyId = useId();
  const [runStorageFailure, setRunStorageFailure] = useState(false);
  const [pendingRunSync, setPendingRunSync] = useState<{ target: TeamworkStorageTarget; workflowId: string }>();
  const runSyncPending = pendingRunSync?.target === target && pendingRunSync.workflowId === currentWorkflow?.id;
  const currentWorkflowId = currentWorkflow?.id;
  const scopedActiveRun = currentWorkflowId && activeRun?.workflowId === currentWorkflowId ? activeRun : undefined;
  const orderedRunHistory = useMemo(
    () => (currentWorkflowId ? orderTeamworkRuns(runHistory, scopedActiveRun, currentWorkflowId) : []),
    [currentWorkflowId, runHistory, scopedActiveRun],
  );
  const runningRun = orderedRunHistory.find(runIsActive) ?? (runIsActive(scopedActiveRun) ? scopedActiveRun : undefined);
  const latestGoalRun = useMemo(
    () => selectLatestGoalRun(orderedRunHistory, runningRun, scopedActiveRun, currentWorkflowId),
    [orderedRunHistory, runningRun, scopedActiveRun, currentWorkflowId],
  );
  const workflowIsExecuting = currentWorkflow && teamworkRuntime.isRunning(target, currentWorkflow.id);
  const running = !!runningRun || !!workflowIsExecuting;

  const closePastGoals = useCallback((restoreFocus = true) => {
    setPastGoalsOpen(false);
    if (restoreFocus) pastGoalsButtonRef.current?.focus();
  }, []);

  const reuseRunGoal = useCallback((run: TeamworkRun) => {
    if (!canReuseTeamworkRunGoal(run, running)) return;
    goalRef.current = run.goal;
    setGoal(run.goal);
    setStatusBanner("");
    setPastGoalsOpen(false);
    const input = goalInputRef.current;
    if (input) {
      input.focus();
      input.setSelectionRange(run.goal.length, run.goal.length);
    }
  }, [running]);

  const inspectPastRun = useCallback((run: TeamworkRun) => {
    setActiveRun(run);
    setExpandedDrawerRunId(run.id);
    setRightDrawer("audit");
    setPastGoalsOpen(false);
  }, []);

  useEffect(() => {
    setPastGoalsOpen(false);
    setLatestGoalExpanded(false);
    setExpandedDrawerRunId(undefined);
  }, [currentWorkflow?.id, target]);

  useEffect(() => {
    if (!pastGoalsOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (isMobileViewport) return;
      const node = event.target as Node | null;
      if (node && (pastGoalsPopoverRef.current?.contains(node) || pastGoalsButtonRef.current?.contains(node))) return;
      setPastGoalsOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      closePastGoals(true);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [pastGoalsOpen, isMobileViewport, closePastGoals]);

  useEffect(() => {
    if (pastGoalsOpen && isMobileViewport) {
      pastGoalsPopoverRef.current?.focus({ preventScroll: true });
    }
  }, [pastGoalsOpen, isMobileViewport]);

  useEffect(() => {
    if (running) setReplacingNodeId(undefined);
  }, [running]);

  useLayoutEffect(() => () => { workflowEpochRef.current += 1; assistantRequest.current?.abort(); }, []);
  useLayoutEffect(() => () => { workflowChoicesRequest.current = undefined; }, [target]);

  useEffect(() => {
    const wfId = currentWorkflow?.id;
    if (!wfId) {
      setRunStorageFailure(false);
      return;
    }
    let lastLive: TeamworkRun | undefined;
    const syncLive = () => {
      setRunStorageFailure(teamworkRuntime.hasRunStorageFailure(target, wfId));
      const liveRun = teamworkRuntime.getRun(target, wfId);
      if (liveRun === lastLive && !liveRun) return;
      if (liveRun?.status === "stopped" && liveRun.id === lastLive?.id && runIsActive(lastLive)) {
        startingRunRef.current = undefined;
      }
      lastLive = liveRun;
      if (liveRun) {
        setActiveRun(prev =>
          !prev || prev.workflowId !== wfId || prev.id === liveRun.id || runIsActive(liveRun) ? liveRun : prev,
        );
        setRunHistory(prev =>
          [liveRun, ...prev.filter(item => item.workflowId === wfId && item.id !== liveRun.id)].slice(0, 20),
        );
      }
    };
    syncLive();
    const unsubRuntime = teamworkRuntime.subscribe(syncLive);
    const unsubBind = teamworkRuntime.registerBindHandler(target, wfId, (before, after) => {
      setConfig(prev => mergeTeamworkBindings(before, prev, after) ?? prev);
      setCurrentWorkflow(prev => prev?.id === wfId && prev.revision === before.revision ? after : prev);
      setWorkflows(prev => prev.map(wf => wf.id === wfId && wf.revision === before.revision ? after : wf));
    });
    return () => {
      unsubRuntime();
      unsubBind();
    };
  }, [currentWorkflow?.id, target]);

  useEffect(() => {
    const workflowId = currentWorkflow?.id;
    if (!workflowId || !isRemoteTeamwork(target)) return;
    let generation = 0;
    const refreshPending = () => {
      const current = ++generation;
      void hasPendingTeamworkRunWrite(target, workflowId).then(pending => {
        if (current === generation) setPendingRunSync(pending ? { target, workflowId } : undefined);
      });
    };
    const unsubscribe = subscribeTeamworksChanged(refreshPending);
    refreshPending();
    return () => { generation++; unsubscribe(); };
  }, [currentWorkflow?.id, target]);

  const [phoneLoadFailed, setPhoneLoadFailed] = useState(false);
  const [phoneStale, setPhoneStale] = useState(false);
  useEffect(() => {
    const workflowId = currentWorkflow?.id;
    if (!workflowId || !isRemoteTeamwork(target)) return;
    let alive = true;
    let pending = false;
    const refresh = () => {
      if (pending || teamworkRuntime.isRunning(target, workflowId)) return;
      const workflow = currentWorkflowRef.current;
      if (!workflow || workflow.id !== workflowId) return;
      pending = true;
      const reading = phoneView
        ? teamworkRuntime.observeSavedDetail(target, workflow)
        : teamworkRuntime.readSavedDetail(target, workflow);
      void reading.then(detail => {
        if (!alive || !detail || teamworkRuntime.isRunning(target, workflowId)) return;
        const base = currentWorkflowRef.current;
        const remote = detail.workflow;
        if (phoneView && base && remote.revision !== base.revision &&
          !mergeTeamworkBindings(base, configRef.current, remote)) {
          setPhoneStale(true);
          return;
        }
        if (
          base &&
          base.id === workflowId &&
          remote.id === workflowId &&
          remote.revision !== base.revision &&
          mergeTeamworkBindings(base, configRef.current, remote)
        ) {
          setConfig(prev => mergeTeamworkBindings(base, prev, remote) ?? prev);
          setCurrentWorkflow(prev =>
            prev?.id === workflowId && prev.revision === base.revision ? remote : prev,
          );
          setWorkflows(prev =>
            prev.map(wf => (wf.id === workflowId && wf.revision === base.revision ? remote : wf)),
          );
        }
        const workflowRuns = detail.runs.filter(run => run.workflowId === workflowId);
        setRunHistory(workflowRuns);
        setActiveRun(previous => phoneView
          ? workflowRuns.find(runIsActive) ?? workflowRuns[0]
          : workflowRuns.find(run => run.id === previous?.id) ?? workflowRuns[0]);
      }).catch(error => {
        if (alive && phoneView && error instanceof HubHttpError && [401, 403, 404].includes(error.status)) {
          setPhoneLoadFailed(true);
        }
      }).finally(() => { pending = false; });
    };
    refresh();
    const timer = setInterval(refresh, 2_500);
    return () => { alive = false; clearInterval(timer); };
  }, [currentWorkflow?.id, target, target.connection?.state.status, phoneView]);

  // Fit a given node list (or current nodes) cleanly in view, accounting for the bottom command bar
  const fitNodesToView = useCallback((targetNodes: readonly TeamworkNode[]) => {
    if (phoneView) return;
    const rect = stageRef.current?.getBoundingClientRect();
    if (!rect || targetNodes.length === 0) {
      setViewport({ x: 36, y: 24, zoom: 1 });
      return;
    }
    const minX = Math.min(...targetNodes.map(n => n.x)) - 56;
    const minY = Math.min(...targetNodes.map(n => n.y)) - 48;
    const maxX = Math.max(...targetNodes.map(n => n.x + NODE_WIDTH)) + 56;
    const maxY = Math.max(...targetNodes.map(n => n.y + NODE_HEIGHT)) + 148;
    const bw = Math.max(260, maxX - minX);
    const bh = Math.max(220, maxY - minY);
    const zoom = Math.min(1.08, Math.max(0.45, Math.min(rect.width / bw, rect.height / bh)));
    const x = (rect.width - bw * zoom) / 2 - minX * zoom;
    const y = (rect.height - bh * zoom) / 2 - minY * zoom;
    setViewport({ x: Math.round(x), y: Math.round(y), zoom: Number(zoom.toFixed(2)) });
  }, [phoneView]);

  const refreshWorkflowChoices = async () => {
    const epoch = workflowEpochRef.current;
    if (workflowChoicesRequest.current?.epoch === epoch || savingRef.current) return;
    const request = { epoch };
    workflowChoicesRequest.current = request;
    try {
      const list = await listTeamworkWorkflows(target);
      if (workflowChoicesRequest.current !== request || workflowEpochRef.current !== epoch) return;
      // A load, save or binding update may have replaced the list during this read.
      setWorkflows(previous => previous === workflows ? list : previous);
    } catch {
      // Keep the choices usable if a refresh fails.
    } finally {
      if (workflowChoicesRequest.current === request) workflowChoicesRequest.current = undefined;
    }
  };

  const openWorkflowSwitcher = () => {
    setWorkflowSwitcherTarget(target);
    void refreshWorkflowChoices();
  };

  const [loadedDetailId, setLoadedDetailId] = useState<string>();
  // Load saved workflows
  const loadWorkflows = useCallback(async (selectId?: string) => {
    resetAssistant();
    setAssistantCollapsed(true);
    const epoch = ++workflowEpochRef.current;
    setLoadedDetailId(undefined);
    setPhoneLoadFailed(false);
    setPhoneStale(false);
    // A missing or revoked selection must never open a different workflow.
    const selected = phoneView && selectId
      ? await readAuthoritativeTeamworkDetail(selectId, target).catch(() => undefined)
      : undefined;
    const list = phoneView ? selected ? [selected.workflow] : [] : await listTeamworkWorkflows(target);
    if (workflowEpochRef.current !== epoch) return;
    if (phoneView && !selected) {
      setCurrentWorkflow(undefined);
      setActiveRun(undefined);
      setRunHistory([]);
      setWaitingPanelOpen(false);
      setConfig(emptyWorkflowConfig());
      setPhoneLoadFailed(true);
      return;
    }
    setWorkflows(list);
    if (!list.length) setAssistantCollapsed(false);
    const chosen = (selectId ? list.find(w => w.id === selectId) : undefined) ?? list[0];
    if (chosen) {
      setCurrentWorkflow(chosen);
      const nextConfig = workflowConfig(chosen);
      configRef.current = nextConfig;
      undoStackRef.current = [];
      redoStackRef.current = [];
      lastUndoCoalesceRef.current = undefined;
      setConfig(nextConfig);
      setDirty(false);
      dirtyRef.current = false;
      setSelectedNodeId(undefined);
      setSelectedEdgeId(undefined);
      setHoveredEdgeId(undefined);
      setFocusedEdgeId(undefined);
      setReplacingNodeId(undefined);
      setFocusedWaitingNodeId(undefined);
      setWaitingTransitionNotice("");
      setWaitingPanelOpen(false);
      setWaitingCollapsedByUser(false);
      setWaitingDrafts({});
      setFrozenFocusSession(undefined);
      lastOpenFocusRef.current = undefined;
      resetWaitingRef.current();
      setGuides([]);
      setConnectingFrom(undefined);
      setKeyboardConnectFrom(undefined);
      goalRef.current = chosen.draftGoal ?? "";
      setGoal(goalRef.current);
      setCleanGoal(goalRef.current);
      setStatusBanner("");
      setBlockedByCycle(false);
      setErrorBanner("");
      const liveRun = teamworkRuntime.getRun(target, chosen.id);
      const initialRuns = orderTeamworkRuns(
        chosen.latestRun ? [chosen.latestRun] : [],
        liveRun,
        chosen.id,
      );
      setRunHistory(initialRuns);
      setActiveRun((runIsActive(liveRun) ? liveRun : undefined) ?? initialRuns[0] ?? liveRun ?? chosen.latestRun);
      const detail = selected ?? await teamworkRuntime.readSavedDetail(target, chosen);
      if (workflowEpochRef.current !== epoch) return;
      const latestLiveRun = teamworkRuntime.getRun(target, chosen.id);
      if (detail) {
        if (
          detail.workflow.id === chosen.id &&
          detail.workflow.revision !== chosen.revision &&
          mergeTeamworkBindings(chosen, configRef.current, detail.workflow)
        ) {
          setConfig(prev => mergeTeamworkBindings(chosen, prev, detail.workflow) ?? prev);
          setCurrentWorkflow(prev =>
            prev?.id === chosen.id && prev.revision === chosen.revision ? detail.workflow : prev,
          );
          setWorkflows(prev =>
            prev.map(wf => (wf.id === chosen.id && wf.revision === chosen.revision ? detail.workflow : wf)),
          );
        }
        const detailRuns = detail.runs.filter(r => r.workflowId === chosen.id);
        const liveIsActive = runIsActive(latestLiveRun);
        const mergedRuns = liveIsActive && latestLiveRun
          ? [latestLiveRun, ...detailRuns.filter(r => r.id !== latestLiveRun.id)]
          : detailRuns;
        setRunHistory(mergedRuns);
        setActiveRun((phoneView ? mergedRuns.find(runIsActive) : undefined) ?? mergedRuns[0] ?? chosen.latestRun ?? latestLiveRun);
      } else {
        const fallbackRuns = orderTeamworkRuns(
          chosen.latestRun ? [chosen.latestRun] : [],
          latestLiveRun,
          chosen.id,
        );
        setRunHistory(fallbackRuns);
        setActiveRun((runIsActive(latestLiveRun) ? latestLiveRun : undefined) ?? fallbackRuns[0] ?? latestLiveRun ?? chosen.latestRun);
      }
      setUndoStack([]);
      setRedoStack([]);
      setLoadedDetailId(chosen.id);
      requestAnimationFrame(() => fitNodesToView(chosen.nodes));
    }
  }, [fitNodesToView, target, resetAssistant, phoneView]);

  const loadedInitialRef = useRef<string | symbol | undefined>(undefined);
  const INITIAL_EMPTY = useRef(Symbol("initial"));
  const INITIAL_BLANK = useRef(Symbol("blank"));
  const shownWorkflowId = useRef<string | undefined>(undefined);
  shownWorkflowId.current = currentWorkflow?.id;
  const showingRef = useRef(showing);
  showingRef.current = showing;
  useEffect(() => {
    if (currentWorkflow?.id) showingRef.current?.(currentWorkflow.id);
  }, [currentWorkflow?.id]);
  const loadedTarget = useRef(target);
  useEffect(() => {
    const key = startBlank ? INITIAL_BLANK.current : initialWorkflowId ?? INITIAL_EMPTY.current;
    const sameTarget = loadedTarget.current === target;
    loadedTarget.current = target;
    // The opener echoing back the workflow already on screen is not a request
    // to load it again. A new connection still reloads it, below.
    if (sameTarget && !startBlank && initialWorkflowId && initialWorkflowId === shownWorkflowId.current) {
      loadedInitialRef.current = key;
      return;
    }
    // Never wipe unsaved canvas edits when a host connection refreshes in the background.
    if (dirtyRef.current && loadedInitialRef.current === key) return;
    const reopened = loadedInitialRef.current === key;
    loadedInitialRef.current = key;
    if (startBlank && !phoneView) {
      // Open the draft once. A reconnect re-runs this effect, and by then the draft may be saved.
      if (reopened) return;
      // Same as 新建工作流 on the canvas: an unsaved draft, with the saved list still in the switcher.
      resetToBlankWorkflow();
      setDirty(true);
      const epoch = workflowEpochRef.current;
      void listTeamworkWorkflows(target).then(list => {
        if (workflowEpochRef.current === epoch) setWorkflows(list);
      }, () => undefined);
      return;
    }
    void loadWorkflows(initialWorkflowId);
  }, [loadWorkflows, initialWorkflowId, startBlank, target, phoneView]);

  // Re-fit view smoothly when opening/closing side drawers so nodes never hide behind them
  useEffect(() => {
    const nodes = configRef.current.nodes;
    if (nodes.length > 0) {
      const frame = requestAnimationFrame(() => fitNodesToView(nodes));
      return () => cancelAnimationFrame(frame);
    }
  }, [rightDrawer, paletteOpen, fitNodesToView]);

  // Position and other canvas edits leave the authorization inputs and timer intact.
  const refreshPermissions = useCallback(async () => {
    const { nodes, edges } = configRef.current;
    const scope = teamworkPermissionScope(nodes, edges, hostsRef.current, ownerScopeRef.current);
    const request = ++permissionRequestRef.current;
    const checks = await checkTeamworkCrossHostPermissions(nodes, edges, hostsRef.current);
    const current = configRef.current;
    if (permissionRequestRef.current !== request ||
      teamworkPermissionScope(current.nodes, current.edges, hostsRef.current, ownerScopeRef.current) !== scope) return;
    setPermissionResult({ scope, checks });
    return checks;
  }, []);

  useEffect(() => {
    void refreshPermissions();
    const timer = setInterval(() => {
      if (!startingRunRef.current) void refreshPermissions();
    }, 8000);
    return () => {
      clearInterval(timer);
      permissionRequestRef.current++;
    };
  }, [refreshPermissions, permissionScope]);

  const missingPermissions = useMemo(
    () => permissionChecks.filter(c => c.status !== "allowed"),
    [permissionChecks],
  );

  const edgePermissionByEdgeId = useMemo(() => {
    const map = new Map<string, TeamworkCrossHostPermissionCheck>();
    for (const check of permissionChecks) {
      for (const edgeId of check.direction.edgeIds) map.set(edgeId, check);
    }
    return map;
  }, [permissionChecks]);

  // Measure each card so edges meet its port circles: a card grows when it
  // shows a role, an output excerpt or an approval request.
  const [nodeSizes, setNodeSizes] = useState<ReadonlyMap<string, { w: number; h: number }>>(() => new Map());
  const sizeObserverRef = useRef<ResizeObserver | undefined>(undefined);
  const observedNodesRef = useRef(new Set<Element>());
  useEffect(() => {
    if (typeof ResizeObserver === "undefined") return;
    const pendingNodes = new Set<HTMLElement>();
    let rafId: number | undefined;
    const flushNodeSizes = () => {
      rafId = undefined;
      if (pendingNodes.size === 0) return;
      const targets = Array.from(pendingNodes);
      pendingNodes.clear();
      setNodeSizes(prev => {
        let next: Map<string, { w: number; h: number }> | undefined;
        for (const element of targets) {
          const id = element.dataset.nodeId;
          if (!id || !element.isConnected) continue;
          const size = { w: element.offsetWidth, h: element.offsetHeight };
          const old = (next ?? prev).get(id);
          if (!size.w || !size.h || (old && old.w === size.w && old.h === size.h)) continue;
          next ??= new Map(prev);
          next.set(id, size);
        }
        return next ?? prev;
      });
    };
    const observer = new ResizeObserver(entries => {
      for (const entry of entries) pendingNodes.add(entry.target as HTMLElement);
      if (rafId !== undefined) return;
      if (typeof requestAnimationFrame === "function") {
        rafId = requestAnimationFrame(flushNodeSizes);
      } else {
        flushNodeSizes();
      }
    });
    sizeObserverRef.current = observer;
    const observed = observedNodesRef.current;
    return () => {
      if (rafId !== undefined && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafId);
      }
      rafId = undefined;
      pendingNodes.clear();
      observer.disconnect();
      observed.clear();
      sizeObserverRef.current = undefined;
    };
  }, []);
  useEffect(() => {
    const observer = sizeObserverRef.current;
    const stage = stageRef.current;
    if (!observer || !stage) return;
    const current = new Set<Element>(stage.querySelectorAll(".teamwork-node[data-node-id]"));
    for (const element of observedNodesRef.current) {
      if (!current.has(element)) {
        observer.unobserve(element);
        observedNodesRef.current.delete(element);
      }
    }
    for (const element of current) {
      if (observedNodesRef.current.has(element)) continue;
      observer.observe(element);
      observedNodesRef.current.add(element);
    }
  });

  // Track stage size for live MiniMap viewport rect and bound bottom-bar overlays inside the stage.
  const syncCommandBarLayout = useCallback(() => {
    const stage = stageRef.current;
    const commandBar = commandBarRef.current;
    if (phoneView || !stage || !commandBar) return;
    stage.style.setProperty("--teamwork-command-height", `${commandBar.offsetHeight}px`);
    if (stage.clientHeight <= 0) return;
    positionMinimapAboveWaitingActions(stage);
    const stageRect = stage.getBoundingClientRect();
    const barRect = commandBar.getBoundingClientRect();
    const availableAbove = Math.floor(barRect.top - stageRect.top - 16);
    const availableStage = Math.floor(barRect.bottom - stageRect.top - 16);
    if (availableAbove < 160 && availableStage > availableAbove) {
      stage.style.setProperty("--teamwork-popover-bottom", "0px");
      stage.style.setProperty("--teamwork-popover-max-height", `${Math.max(0, availableStage)}px`);
    } else {
      stage.style.setProperty("--teamwork-popover-bottom", "calc(100% + 8px)");
      stage.style.setProperty("--teamwork-popover-max-height", `${Math.max(0, availableAbove)}px`);
    }
  }, [phoneView]);

  useEffect(() => {
    const stage = stageRef.current;
    const commandBar = commandBarRef.current;
    if (!stage || !commandBar) return;
    const syncStage = () => {
      const width = stage.clientWidth;
      const height = stage.clientHeight;
      setStageSize(prev => (prev.width === width && prev.height === height ? prev : { width, height }));
    };
    syncStage();
    syncCommandBarLayout();
    if (typeof ResizeObserver !== "undefined") {
      let stageDirty = false;
      let commandDirty = false;
      let rafId: number | undefined;
      const flush = () => {
        rafId = undefined;
        if (!stage.isConnected || !commandBar.isConnected) return;
        // The command bar layout depends on both the stage and the bar size.
        if (commandDirty || stageDirty) {
          commandDirty = false;
          syncCommandBarLayout();
        }
        if (stageDirty) {
          stageDirty = false;
          syncStage();
        }
      };
      const observer = new ResizeObserver(entries => {
        for (const { target } of entries) {
          if (target === stage) stageDirty = true;
          else commandDirty = true;
        }
        if (rafId !== undefined) return;
        if (typeof requestAnimationFrame === "function") {
          rafId = requestAnimationFrame(flush);
        } else {
          flush();
        }
      });
      observer.observe(stage);
      observer.observe(commandBar, { box: "border-box" });
      return () => {
        if (rafId !== undefined && typeof cancelAnimationFrame === "function") {
          cancelAnimationFrame(rafId);
        }
        rafId = undefined;
        observer.disconnect();
      };
    }
  }, [syncCommandBarLayout]);

  useLayoutEffect(() => {
    if (pastGoalsOpen) syncCommandBarLayout();
  }, [pastGoalsOpen, latestGoalExpanded, syncCommandBarLayout]);

  // Warn before closing tab/window when there are unsaved Team work edits.
  useEffect(() => {
    if (!dirty) return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [dirty]);

  const updateConfig = useCallback((
    updater: (prev: TeamworkWorkflowConfig) => TeamworkWorkflowConfig,
    recordHistory = true,
    coalesceKey?: string,
  ) => {
    if (phoneView) return;
    const prev = configRef.current;
    const next = updater(prev);
    if (next === prev) return;
    configRef.current = next;
    setConfig(next);
    if (recordHistory) {
      const now = Date.now();
      const coalescing =
        !!coalesceKey &&
        lastUndoCoalesceRef.current?.key === coalesceKey &&
        now - lastUndoCoalesceRef.current.at < 900;
      if (!coalescing) {
        const nextUndo = [...undoStackRef.current.slice(-39), prev];
        undoStackRef.current = nextUndo;
        setUndoStack(nextUndo);
      }
      lastUndoCoalesceRef.current = coalesceKey ? { key: coalesceKey, at: now } : undefined;
      redoStackRef.current = [];
      setRedoStack([]);
    }
    setDirty(true);
    setErrorBanner("");
  }, [phoneView]);

  const handleUndo = useCallback(() => {
    const stack = undoStackRef.current;
    if (stack.length === 0) return;
    const previous = stack[stack.length - 1]!;
    const current = configRef.current;
    const nextUndo = stack.slice(0, -1);
    const nextRedo = [...redoStackRef.current.slice(-39), current];
    configRef.current = previous;
    undoStackRef.current = nextUndo;
    redoStackRef.current = nextRedo;
    setConfig(previous);
    setUndoStack(nextUndo);
    setRedoStack(nextRedo);
    setReplacingNodeId(undefined);
    setDirty(true);
  }, []);

  const handleRedo = useCallback(() => {
    const stack = redoStackRef.current;
    if (stack.length === 0) return;
    const next = stack[stack.length - 1]!;
    const current = configRef.current;
    const nextRedo = stack.slice(0, -1);
    const nextUndo = [...undoStackRef.current.slice(-39), current];
    configRef.current = next;
    redoStackRef.current = nextRedo;
    undoStackRef.current = nextUndo;
    setConfig(next);
    setRedoStack(nextRedo);
    setUndoStack(nextUndo);
    setReplacingNodeId(undefined);
    setDirty(true);
  }, []);

  const guardUnsaved = useCallback((action: () => void) => {
    if (dirty) {
      setPendingLeaveAction({ run: action });
    } else {
      action();
    }
  }, [dirty]);
  useImperativeHandle(leaveGuard, () => guardUnsaved, [guardUnsaved]);

  const handleStageKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (phoneView || pendingLeaveAction || event.defaultPrevented || event.nativeEvent.isComposing) return;
    if (event.key === "Escape" && keyboardConnectFrom) {
      event.preventDefault();
      setKeyboardConnectFrom(undefined);
      return;
    }
    const eventTarget = event.target as Element;
    if (event.key === "Escape" && eventTarget.closest(".teamwork-edge-pill")) {
      if (hoveredEdgeId || focusedEdgeId || selectedEdgeId) {
        event.preventDefault();
        setHoveredEdgeId(undefined);
        setFocusedEdgeId(undefined);
        setSelectedEdgeId(undefined);
        return;
      }
    }
    if (eventTarget.closest("input, textarea, select, [contenteditable], .teamwork-assistant, .teamwork-focus-card, .teamwork-focus-collapsed-bar")) return;
    if (event.metaKey || event.ctrlKey) {
      const key = event.key.toLowerCase();
      if (key !== "z" && key !== "y") return;
      event.preventDefault();
      if (key === "y" || event.shiftKey) handleRedo();
      else handleUndo();
      return;
    }
    if (eventTarget.closest("button, [role='button'], [role='tab'], [role='separator'], a[href]")) return;
    if (event.key === " " && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault();
      setSpacePressed(true);
      return;
    }
    if (event.key === "Escape") {
      if (connectingFrom) setConnectingFrom(undefined);
      else {
        setHoveredEdgeId(undefined);
        setFocusedEdgeId(undefined);
        setSelectedEdgeId(undefined);
        setSelectedNodeId(undefined);
      }
      return;
    }
    if (event.key !== "Delete" && event.key !== "Backspace") return;
    if (selectedEdgeId) {
      event.preventDefault();
      updateConfig(prev => ({ ...prev, edges: prev.edges.filter(edge => edge.id !== selectedEdgeId) }));
      setSelectedEdgeId(undefined);
    } else if (selectedNodeId) {
      event.preventDefault();
      updateConfig(prev => ({
        ...prev,
        nodes: prev.nodes.filter(n => n.id !== selectedNodeId),
        edges: prev.edges.filter(edge => edge.fromNodeId !== selectedNodeId && edge.toNodeId !== selectedNodeId),
      }));
      setSelectedNodeId(undefined);
      if (replacingNodeIdRef.current === selectedNodeId) setReplacingNodeId(undefined);
      stageRef.current?.focus({ preventScroll: true });
    }
  };

  useEffect(() => {
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.key === " ") setSpacePressed(false);
    };
    const onBlur = () => setSpacePressed(false);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onBlur);
    };
  }, []);

  useEffect(() => {
    if (!hoveredEdgeId && !focusedEdgeId) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      setHoveredEdgeId(undefined);
      setFocusedEdgeId(undefined);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [hoveredEdgeId, focusedEdgeId]);

  const phoneReady = !phoneLoadFailed && !phoneStale && !!currentWorkflow && currentWorkflow.id === initialWorkflowId &&
    loadedDetailId === currentWorkflow.id && !!onlineTeamworkConnection(target) && !!target.remote;
  const handleSave = useCallback(async (
    { saveGoal = true, proposal }: { saveGoal?: boolean; proposal?: TeamworkWorkflowConfig } = {},
  ): Promise<TeamworkWorkflow | undefined> => {
    if (savingRef.current) return undefined;
    if (phoneView && (!phoneReady || proposal || !saveGoal || running)) return undefined;
    const snapshot = configRef.current;
    // On phones only draftGoal can change. Never serialize projected positions or pending UI edits.
    const candidate = phoneView && currentWorkflow ? workflowConfig(currentWorkflow) : proposal ?? snapshot;
    const savedGoal = goalRef.current;
    const epoch = workflowEpochRef.current;
    if (!candidate.name.trim()) {
      setErrorBanner(t("请输入工作流名称"));
      return undefined;
    }
    const parsed = teamworkDraftConfigSchema.safeParse({
      ...candidate,
      draftGoal: saveGoal ? savedGoal || undefined : currentWorkflow?.draftGoal,
    });
    if (!parsed.success) {
      setErrorBanner(t("工作流无法保存，请检查节点和连线设置后重试。"));
      return undefined;
    }
    savingRef.current = true;
    setSaving(true);
    setErrorBanner("");
    setStatusBanner("");
    try {
      const saved = currentWorkflow
        ? await updateTeamworkDraft(currentWorkflow, parsed.data, target)
        : await createTeamworkWorkflow(parsed.data, target, assistantScope);
      if (workflowEpochRef.current !== epoch) return undefined;
      setCurrentWorkflow(saved);
      setLoadedDetailId(saved.id);
      setWorkflows(items => [saved, ...items.filter(item => item.id !== saved.id)]);
      const savedConfig = workflowConfig(saved);
      // Reattach a recovered create, but leave newer local edits available to save.
      if (!currentWorkflow && JSON.stringify(teamworkDraftConfigSchema.parse(savedConfig)) !== JSON.stringify(parsed.data)) {
        throw new Error(t("已找回上次保存的工作流，请核对画布后重试。"));
      }
      if (configRef.current !== snapshot || (saveGoal && goalRef.current !== savedGoal)) {
        setErrorBanner(t("保存期间又有修改，请再次保存。"));
        return undefined;
      }
      if (proposal) updateConfig(() => savedConfig);
      else {
        configRef.current = savedConfig;
        setConfig(savedConfig);
      }
      setDirty(false);
      if (saveGoal) {
        setCleanGoal(savedGoal);
        setStatusBanner(teamworkUnboundedCycles(saved).length || saved.draftGoal
          ? t("Team work 草稿已保存")
          : t("Team work 工作流已保存"));
      }
      return saved;
    } catch (err) {
      if (workflowEpochRef.current === epoch) {
        // Older Hosts use the same error for unknown fields and other validation failures.
        const rejectedDraftGoal = saveGoal && parsed.data.draftGoal !== undefined
          && err instanceof HubHttpError && err.status === 400 && err.code === "invalid_request";
        setErrorBanner(rejectedDraftGoal
          ? t("草稿未保存，输入内容仍在编辑器中。请检查工作流设置后重试。如果主机版本较旧，请更新主机后再保存。离开前可先复制总目标留存。")
          : workflowError(err, t("保存工作流失败")));
      }
      return undefined;
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }, [assistantScope, currentWorkflow, target, updateConfig, phoneView, phoneReady, running]);

  const resetToBlankWorkflow = useCallback(() => {
    resetAssistant();
    setAssistantCollapsed(false);
    workflowEpochRef.current += 1;
    setCurrentWorkflow(undefined);
    const blank = emptyWorkflowConfig(t("新建 Team work"));
    configRef.current = blank;
    undoStackRef.current = [];
    redoStackRef.current = [];
    lastUndoCoalesceRef.current = undefined;
    setConfig(blank);
    setActiveRun(undefined);
    setRunHistory([]);
    setSelectedEdgeId(undefined);
    setSelectedNodeId(undefined);
    setHoveredEdgeId(undefined);
    setFocusedEdgeId(undefined);
    setReplacingNodeId(undefined);
    setFocusedWaitingNodeId(undefined);
    setWaitingTransitionNotice("");
    setWaitingPanelOpen(false);
    setWaitingCollapsedByUser(false);
    setWaitingDrafts({});
    setFrozenFocusSession(undefined);
    lastOpenFocusRef.current = undefined;
    resetWaitingRef.current();
    setGuides([]);
    setConnectingFrom(undefined);
    setKeyboardConnectFrom(undefined);
    goalRef.current = "";
    setGoal("");
    setCleanGoal("");
    setBlockedByCycle(false);
    setErrorBanner("");
    setStatusBanner("");
    setUndoStack([]);
    setRedoStack([]);
    setViewport({ x: 36, y: 24, zoom: 1 });
    setDirty(false);
  }, [resetAssistant]);

  const handleCreateNew = () => {
    guardUnsaved(() => {
      resetToBlankWorkflow();
      setDirty(true);
    });
  };

  const handleDeleteWorkflow = async () => {
    if (!currentWorkflow || running) return;
    setErrorBanner("");
    try {
      await deleteTeamworkDraft(currentWorkflow, target);
      setDirty(false);
      dirtyRef.current = false;
      const list = await listTeamworkWorkflows(target);
      setWorkflows(list);
      if (list[0]) {
        void loadWorkflows(list[0].id);
      } else {
        resetToBlankWorkflow();
      }
    } catch (err) {
      setErrorBanner(workflowError(err, t("删除工作流失败")));
    }
  };

  // Store a Bot node without allocating its dedicated chat until the saved workflow runs.
  const addNodeToCanvas = useCallback(
    (payload: DragPayload, canvasPoint?: { x: number; y: number }) => {
      if (configRef.current.nodes.length >= TEAMWORK_MAX_NODES) {
        setErrorBanner(t("画布最多支持 {0} 个节点。", TEAMWORK_MAX_NODES));
        return;
      }
      const pos = canvasPoint ?? findOpenPositionForNewNode(configRef.current.nodes);
      const nodeId = makeId("twn");
      const newNode: TeamworkNode = {
        id: nodeId,
        kind: payload.kind,
        hostId: payload.hostId,
        hostPublicKey: payload.hostPublicKey,
        hostName: payload.hostName,
        botId: payload.botId,
        botName: payload.botName,
        ...(payload.conversationId ? { conversationId: payload.conversationId } : {}),
        conversationTitle: payload.conversationTitle ?? "",
        role: "",
        x: Math.round(pos.x),
        y: Math.round(pos.y),
      };

      setAnimatingLayout(true);
      updateConfig(prev => ({
        ...prev,
        nodes: resolveSoftOverlap([...prev.nodes, newNode], nodeId, 28),
      }));
      setSelectedNodeId(nodeId);
      setSelectedEdgeId(undefined);
      setTimeout(() => setAnimatingLayout(false), 380);
    },
    [updateConfig],
  );

  // Canvas drag-over & drop from left palette
  const screenToCanvas = useCallback(
    (clientX: number, clientY: number) => {
      const rect = stageRef.current?.getBoundingClientRect();
      if (!rect) return { x: 160, y: 160 };
      return {
        x: (clientX - rect.left - viewport.x) / viewport.zoom - NODE_WIDTH / 2,
        y: (clientY - rect.top - viewport.y) / viewport.zoom - NODE_HEIGHT / 2,
      };
    },
    [viewport],
  );

  const handleStageDragOver = (event: ReactDragEvent<HTMLDivElement>) => {
    if (event.dataTransfer.types.includes(DRAG_MIME)) {
      event.preventDefault();
      event.dataTransfer.dropEffect = "copy";
      if (!dropActive) setDropActive(true);
    }
  };

  const handleStageDrop = (event: ReactDragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDropActive(false);
    const raw = event.dataTransfer.getData(DRAG_MIME);
    if (!raw) return;
    try {
      const payload = JSON.parse(raw) as DragPayload;
      const point = screenToCanvas(event.clientX, event.clientY);
      addNodeToCanvas(payload, point);
    } catch {
      /* Ignore malformed drops */
    }
  };

  const fitToView = useCallback(() => {
    fitNodesToView(config.nodes);
  }, [config.nodes, fitNodesToView]);

  // Layout preset switch with smooth animation + auto-fit so all nodes stay cleanly framed
  const applyLayoutPreset = (preset: TeamworkLayoutPreset) => {
    const nextNodes = computeLayoutPreset(preset, config.nodes, config.edges);
    setAnimatingLayout(true);
    updateConfig(prev => ({
      ...prev,
      layoutPreset: preset,
      nodes: computeLayoutPreset(preset, prev.nodes, prev.edges),
    }));
    fitNodesToView(nextNodes);
    setTimeout(() => setAnimatingLayout(false), 400);
  };

  // Connect two nodes with a directed edge
  const connectNodes = useCallback(
    (fromNodeId: string, toNodeId: string) => {
      if (fromNodeId === toNodeId) return;
      const { edges, nodes } = configRef.current;
      if (!nodes.some(node => node.id === fromNodeId) || !nodes.some(node => node.id === toNodeId)) return;
      if (edges.some(e => e.fromNodeId === fromNodeId && e.toNodeId === toNodeId)) return;
      if (edges.length >= TEAMWORK_MAX_EDGES) {
        setErrorBanner(t("画布最多支持 {0} 条连线。", TEAMWORK_MAX_EDGES));
        return;
      }
      const reverse = edges.find(e => e.fromNodeId === toNodeId && e.toNodeId === fromNodeId);
      const edgeId = makeId("twe");
      // A new edge starts with the relation its connections give it; the
      // canvas label follows the connections as edges come and go.
      const plainEdge = { id: edgeId, fromNodeId, toNodeId, relation: "handoff" as const };
      const relation: TeamworkEdgeRelation = reverse ? "review_loop" : topologyRelation(plainEdge, [...edges, plainEdge]);

      const newEdge: TeamworkEdge = {
        id: edgeId,
        fromNodeId,
        toNodeId,
        relation,
        taskPrompt: "",
        mergePolicy: "all",
        maxRounds: 2,
        payloadMode: "full_reply",
        curveStyle: "auto",
      };
      // Keep the existing forward edge as-is (e.g. handoff) so only the return back-edge acts as review_loop!
      updateConfig(prev => ({
        ...prev,
        edges: [...prev.edges, newEdge],
      }));
      setSelectedEdgeId(edgeId);
      setSelectedNodeId(undefined);
    },
    [updateConfig],
  );

  // Stage pointer handlers (pan canvas, move dragged node, draw draft connection line)
  const handleStagePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 && event.button !== 1) return;
    if (!spacePressed && (event.target as HTMLElement).closest(".teamwork-node, .teamwork-edge-pill, .teamwork-inspector, .teamwork-command-bar, .teamwork-zoom-pill, .teamwork-minimap, .teamwork-focus-card, .teamwork-focus-collapsed-bar")) {
      return;
    }
    setSelectedEdgeId(undefined);
    setSelectedNodeId(undefined);
    setReplacingNodeId(undefined);
    setConnectingFrom(undefined);
    setKeyboardConnectFrom(undefined);
    if (event.button === 0) event.currentTarget.focus({ preventScroll: true });
    setPanning(true);
    panOrigin.current = { x: event.clientX, y: event.clientY, vx: viewport.x, vy: viewport.y };
  };

  const handleStagePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (panning && panOrigin.current) {
      // Read the origin now: a release clears it before React runs a queued update.
      const origin = panOrigin.current;
      const x = origin.vx + event.clientX - origin.x;
      const y = origin.vy + event.clientY - origin.y;
      setViewport(v => ({ ...v, x, y }));
      return;
    }
    if (dragOrigin.current) {
      const origin = dragOrigin.current;
      const dist = Math.hypot(event.clientX - origin.startX, event.clientY - origin.startY);
      if (!origin.dragged) {
        if (dist <= NODE_DRAG_THRESHOLD_PX) return;
        origin.dragged = true;
        setReplacingNodeId(undefined);
        setDragLayout({ startBox: origin.startBox, edges: origin.startEdges });
      }
      const rawX = origin.nodeX + (event.clientX - origin.startX) / viewport.zoom;
      const rawY = origin.nodeY + (event.clientY - origin.startY) / viewport.zoom;
      const snapped = snapNodePosition(origin.nodeId, rawX, rawY, config.nodes, 10);
      if (snapped.x !== origin.nodeX || snapped.y !== origin.nodeY) origin.moved = true;
      setGuides(snapped.guides);
      setConfig(prev => {
        const next: TeamworkWorkflowConfig = {
          ...prev,
          layoutPreset: "free",
          nodes: prev.nodes.map(n => (n.id === origin.nodeId ? { ...n, x: snapped.x, y: snapped.y } : n)),
        };
        configRef.current = next;
        return next;
      });
      setDirty(true);
      return;
    }
    if (connectingFrom) {
      const rect = stageRef.current?.getBoundingClientRect();
      if (rect) {
        setConnectingFrom(prev =>
          prev
            ? {
                ...prev,
                x: (event.clientX - rect.left - viewport.x) / viewport.zoom,
                y: (event.clientY - rect.top - viewport.y) / viewport.zoom,
              }
            : undefined,
        );
      }
    }
  };

  const handleStagePointerUp = useCallback(() => {
    if (panning) {
      setPanning(false);
      panOrigin.current = undefined;
    }
    if (dragOrigin.current) {
      const { nodeId: draggedId, preDragConfig, moved, dragged } = dragOrigin.current;
      dragOrigin.current = undefined;
      setDragLayout(undefined);
      setGuides([]);
      if (dragged) {
        suppressIdentityClickRef.current = draggedId;
        window.setTimeout(() => {
          if (suppressIdentityClickRef.current === draggedId) suppressIdentityClickRef.current = undefined;
        }, 0);
      }
      if (moved) {
        const nextUndo = [...undoStackRef.current.slice(-39), preDragConfig];
        undoStackRef.current = nextUndo;
        redoStackRef.current = [];
        setUndoStack(nextUndo);
        setRedoStack([]);
        setAnimatingLayout(true);
        setConfig(prev => {
          const next = { ...prev, nodes: resolveSoftOverlap(prev.nodes, draggedId, 24) };
          configRef.current = next;
          return next;
        });
        setTimeout(() => setAnimatingLayout(false), 260);
      }
    }
    if (connectingFrom) {
      if (hoverTargetNodeId && hoverTargetNodeId !== connectingFrom.nodeId) {
        connectNodes(connectingFrom.nodeId, hoverTargetNodeId);
      }
      setConnectingFrom(undefined);
      setHoverTargetNodeId(undefined);
    }
  }, [connectingFrom, connectNodes, hoverTargetNodeId, panning]);

  const handleStagePointerUpRef = useRef(handleStagePointerUp);
  handleStagePointerUpRef.current = handleStagePointerUp;

  // Release stuck pan/drag/connect cleanly even if pointerup happens outside the stage.
  useEffect(() => {
    const onWindowPointerEnd = () => {
      if (!dragOrigin.current && !panOrigin.current && !connectingFrom && !panning && !draggingNodeId) return;
      handleStagePointerUpRef.current();
    };
    window.addEventListener("pointerup", onWindowPointerEnd);
    window.addEventListener("pointercancel", onWindowPointerEnd);
    return () => {
      window.removeEventListener("pointerup", onWindowPointerEnd);
      window.removeEventListener("pointercancel", onWindowPointerEnd);
    };
  }, [connectingFrom, draggingNodeId, panning]);

  // Non-passive wheel listener for smooth cursor-anchored Ctrl/Cmd + wheel zoom without console warnings.
  useEffect(() => {
    const el = stageRef.current;
    if (!el || phoneView) return;
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      const rect = el.getBoundingClientRect();
      const cursorX = event.clientX - rect.left;
      const cursorY = event.clientY - rect.top;
      const factor = event.deltaY < 0 ? 1.08 : 0.92;
      setViewport(v => {
        const nextZoom = Number(Math.min(1.8, Math.max(0.4, v.zoom * factor)).toFixed(2));
        if (nextZoom === v.zoom) return v;
        const worldX = (cursorX - v.x) / v.zoom;
        const worldY = (cursorY - v.y) / v.zoom;
        return {
          zoom: nextZoom,
          x: Math.round(cursorX - worldX * nextZoom),
          y: Math.round(cursorY - worldY * nextZoom),
        };
      });
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [phoneView]);

  // Toggle exact Bot/Host cross-host permission directly inside Team work!
  const handleToggleCrossHostPermission = async (check: TeamworkCrossHostPermissionCheck, allowed: boolean) => {
    if (phoneView || !check.canToggle || togglingPermKey) return;
    setTogglingPermKey(check.direction.key);
    setErrorBanner("");
    try {
      await setTeamworkCrossHostDirectionAllowed(hostsRef.current, check.direction, allowed);
      const { nodes, edges } = configRef.current;
      if (teamworkPermissionScope(nodes, edges, hostsRef.current, ownerScopeRef.current) !== permissionScope) return;
      if (!(await refreshPermissions())) return;
      setStatusBanner(
        allowed
          ? t("已开启跨主机通信：{0} → {1}", `${check.direction.sourceHostName} · ${check.direction.sourceBotName}`, `${check.direction.targetHostName} · ${check.direction.targetBotName}`)
          : t("已撤销跨主机通信授权"),
      );
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : t("跨主机授权更新失败，请确认目标主机在线且你是所有者"));
    } finally {
      setTogglingPermKey(undefined);
    }
  };

  // Run workflow (on-demand OR watch)
  const needsForeground = phoneView && phoneReady && currentWorkflow &&
    (running ? workflowIsExecuting : !planParticipantLaunch(currentWorkflow, target, hosts));
  const [phoneStarting, setPhoneStarting] = useState(false);
  const handleStartRun = async () => {
    if (phoneView && (!phoneReady || graphDirty || running || runSyncPending)) return;
    if (startingRunRef.current || savingRef.current) return;
    const snapshot = configRef.current;
    const enteredGoal = goalRef.current;
    const runGoal = enteredGoal.trim();
    if (cycle) {
      setBlockedByCycle(true);
      setSelectedNodeId(undefined);
      setSelectedEdgeId(cycle.edge.id);
      setErrorBanner("");
      return;
    }
    setBlockedByCycle(false);
    if (snapshot.nodes.length === 0) {
      setErrorBanner(t("请先从左侧拖入至少一个会话或 Bot 到画布。"));
      return;
    }
    if (snapshot.triggerMode === "manual" && !runGoal) {
      setErrorBanner(t("请先在底部输入本次 Team work 的总任务目标。"));
      return;
    }
    const launch = Symbol();
    startingRunRef.current = launch;
    if (phoneView) setPhoneStarting(true);
    const epoch = workflowEpochRef.current;
    try {
      const checks = await refreshPermissions();
      if (!checks || workflowEpochRef.current !== epoch || configRef.current !== snapshot || goalRef.current !== enteredGoal) return;
      if (phoneView && currentWorkflow) {
        const fresh = await teamworkRuntime.observeSavedDetail(target, currentWorkflow);
        if (workflowEpochRef.current !== epoch || configRef.current !== snapshot || goalRef.current !== enteredGoal) return;
        if (!fresh || fresh.workflow.revision !== currentWorkflow.revision || fresh.runs.some(runIsActive) || runIsActive(fresh.workflow.latestRun)) {
          setErrorBanner(t("工作流已变化，请返回列表重新打开。"));
          return;
        }
      }
      if (checks.some(check => check.status !== "allowed")) {
        setErrorBanner(phoneView ? t("请先在电脑上检查跨主机通信授权。") : t("存在未授权的跨主机连线，请先在上方勾选开启对应 Bot/Host 方向的跨主机通信。"));
        return;
      }
      setErrorBanner("");
      // A run's input is transient unless the owner explicitly saves it as a draft.
      const saved = graphDirty || !currentWorkflow ? await handleSave({ saveGoal: false }) : currentWorkflow;
      if (!saved || workflowEpochRef.current !== epoch) return;
      const run = await teamworkRuntime.startSaved(target, saved, runGoal, () => {
        // Once admitted, the submitted goal is already in the run history.
        // Keep later typing dirty while a long-running node continues to work.
        if (workflowEpochRef.current !== epoch || startingRunRef.current !== launch) return;
        setCleanGoal(enteredGoal);
        setWaitingPanelOpen(false);
        setWaitingCollapsedByUser(false);
        setWaitingTransitionNotice("");
        setFocusedWaitingNodeId(undefined);
        setWaitingDrafts({});
        setFrozenFocusSession(undefined);
        lastOpenFocusRef.current = undefined;
        resetWaitingRef.current();
      });
      if (workflowEpochRef.current !== epoch || startingRunRef.current !== launch) return;
      setActiveRun(run);
      setRunHistory(prev => [run, ...prev.filter(item => item.workflowId === run.workflowId && item.id !== run.id)].slice(0, 20));
    } catch (err) {
      if (workflowEpochRef.current === epoch && startingRunRef.current === launch) {
        if (err instanceof HubHttpError && err.code === "teamwork_unbounded_cycle") {
          setErrorBanner(t("任务没有启动。主机上的工作流包含无次数上限的循环，请重新打开并检查连线。"));
        } else {
          setErrorBanner(workflowError(err, String(err)));
        }
      }
    } finally {
      if (phoneView && workflowEpochRef.current === epoch) setPhoneStarting(false);
      if (startingRunRef.current === launch) startingRunRef.current = undefined;
    }
  };

  const handleStopRun = async (requested?: TeamworkRun) => {
    const run = requested ?? runningRun ?? activeRun;
    if (phoneView && (!phoneReady || !run || !activeRun || activeRun.id !== run.id ||
        activeRun.cancellationAttempt !== run.cancellationAttempt || run.workflowId !== currentWorkflowId)) return;
    if (!run || !running && run.status !== "stopped") return;
    const epoch = workflowEpochRef.current;
    const launch = startingRunRef.current;
    try {
      setErrorBanner("");
      const stopped = await teamworkRuntime.stop(target, run.workflowId, run, currentWorkflow);
      if (epoch !== workflowEpochRef.current) return;
      if (startingRunRef.current === launch) startingRunRef.current = undefined;
      setActiveRun(previous => !previous || previous.id === stopped.id ? stopped : previous);
      setRunHistory(previous => [stopped, ...previous.filter(item => item.workflowId === stopped.workflowId && item.id !== stopped.id)]
        .sort((left, right) => right.startedAt - left.startedAt).slice(0, 20));
    } catch (error) {
      if (epoch === workflowEpochRef.current) setErrorBanner(workflowError(error, String(error)));
    }
  };

  const [wakingNode, setWakingNode] = useState<string>();
  const wakingRef = useRef(false);
  const wakeCoordinator = async (nodeId: string) => {
    if ((phoneView && !phoneReady) || !currentWorkflow || !activeRun || wakingRef.current) return;
    const epoch = workflowEpochRef.current;
    wakingRef.current = true;
    setWakingNode(nodeId);
    setErrorBanner("");
    setStatusBanner("");
    try {
      await teamworkRuntime.resumeParticipant(target, currentWorkflow, activeRun, nodeId);
      if (workflowEpochRef.current === epoch) setStatusBanner(t("已请求继续，正在核对原任务。"));
    } catch (error) {
      if (workflowEpochRef.current === epoch) {
        if (error instanceof HubHttpError && error.status === 409) setStatusBanner(t("运行状态已变化，请查看最新运行记录后重试。"));
        else setErrorBanner(t("请检查主机连接和最新运行状态，原任务不会重复发送。"));
      }
    } finally {
      wakingRef.current = false;
      setWakingNode(undefined);
    }
  };

  const handleRetryNode = async (nodeId: string) => {
    if (phoneView && (!phoneReady || graphDirty || !activeRun || teamworkContinuation(config, activeRun, nodeId) !== "continue")) return;
    if (!currentWorkflow || activeRun?.status !== "failed" || running || startingRunRef.current || savingRef.current) return;
    const snapshot = configRef.current;
    if (!snapshot.nodes.some(node => node.id === nodeId)) return;
    if (cycle) {
      setBlockedByCycle(true);
      setSelectedNodeId(undefined);
      setSelectedEdgeId(cycle.edge.id);
      setErrorBanner("");
      return;
    }
    setBlockedByCycle(false);
    const launch = Symbol();
    startingRunRef.current = launch;
    const epoch = workflowEpochRef.current;
    const runToRetry = activeRun;
    setErrorBanner("");
    try {
      const checks = await refreshPermissions();
      if (!checks || workflowEpochRef.current !== epoch || configRef.current !== snapshot || startingRunRef.current !== launch) return;
      const { feedbackIds } = teamworkDependencies(snapshot.nodes, snapshot.edges);
      const incomingEdgeIds = new Set(
        snapshot.edges
          .filter(edge => edge.toNodeId === nodeId && !feedbackIds.has(edge.id))
          .map(edge => edge.id),
      );
      if (checks.some(check => check.status !== "allowed" && check.direction.edgeIds.some(id => incomingEdgeIds.has(id)))) {
        setErrorBanner(phoneView ? t("请先在电脑上检查跨主机通信授权。") : t("存在未授权的跨主机连线，请先在上方勾选开启对应 Bot/Host 方向的跨主机通信。"));
        return;
      }
      // Persist any unsaved workflow edits (e.g. replacing a failed node's Agent) before
      // claiming and executing retry, so both Hub-backed and local retries use the updated graph.
      const saved = graphDirty ? await handleSave({ saveGoal: false }) : currentWorkflow;
      if (!saved || workflowEpochRef.current !== epoch || startingRunRef.current !== launch) return;
      if (!saved.nodes.some(node => node.id === nodeId)) return;
      if (activeRunRef.current && (activeRunRef.current.id !== runToRetry.id || activeRunRef.current.status !== "failed")) {
        setErrorBanner(t("运行状态已变化，请查看最新运行记录后重试。"));
        return;
      }
      await teamworkRuntime.retryNode(target, saved, runToRetry, nodeId);
    } catch (error) {
      if (epoch !== workflowEpochRef.current) return;
      const reason = error instanceof Error ? error.message : String(error);
      if (reason === "teamwork_previous_turn_unconfirmed") {
        setErrorBanner(t("上一轮 Bot 回复尚未确认结束，暂不能重试。"));
      } else if (reason === "teamwork_retry_source_reply_unavailable") {
        setErrorBanner(t("无法读取上游回复。请检查发送主机及节点关联的会话后重试。"));
      } else if (reason === "teamwork_retry_conflict" || reason === "teamwork_active_run") {
        setErrorBanner(t("运行状态已变化，请查看最新运行记录后重试。"));
      } else if (reason === "teamwork_conflict") {
        setErrorBanner(t("工作流已更新，请重新打开后重试。"));
      } else if (reason === "teamwork_cross_host_grant_required") {
        setErrorBanner(t("存在未授权的跨主机连线，请先在上方勾选开启对应 Bot/Host 方向的跨主机通信。"));
      } else {
        setErrorBanner(t("节点重试失败（{0}）", reason));
      }
    } finally {
      if (startingRunRef.current === launch) startingRunRef.current = undefined;
    }
  };

  // Compute live node & edge runtime statuses (incorporating real-time Host online state & cross-host permissions!)
  const nodeById = useMemo(() => new Map(config.nodes.map(n => [n.id, n])), [config.nodes]);
  const displayNodes = useMemo(() => teamworkDisplayNodes(config.nodes, readyHosts), [config.nodes, readyHosts]);

  const waitingNodes = useMemo(
    () => {
      if (phoneView && !phoneReady) return [];
      const items = extractWaitingTeamworkNodes(displayNodes, activeRun, hosts);
      if (!phoneView) return items;
      return items.filter(({ host, node }) => host?.host.publicKey === node.hostPublicKey &&
        host.connection?.identity.hubPublicKey === node.hostPublicKey && !host.blocked);
    },
    [displayNodes, activeRun, hosts, phoneView, phoneReady],
  );
  const {
    cardStates: waitingCardStates,
    submissionGuard: waitingSubmissionGuard,
    submissionTick: waitingSubmissionTick,
    retryLoad: retryWaitingCard,
    refreshQuietly: refreshWaitingCards,
    markResolved: markWaitingCardResolved,
    resetSubmissions: resetWaitingSubmissions,
  } = useTeamworkWaitingCards(waitingNodes, waitingPanelOpen);
  resetWaitingRef.current = resetWaitingSubmissions;

  const activeWaitingNodes = useMemo(
    () => unresolvedWaitingNodes(waitingNodes, waitingCardStates),
    [waitingNodes, waitingCardStates],
  );
  const waitingCount = activeWaitingNodes.length;
  const waitingNodeById = useMemo(
    () => new Map(waitingNodes.map(item => [item.node.id, item])),
    [waitingNodes],
  );

  const liveFocusedWaiting =
    waitingNodes.find(item => item.node.id === focusedWaitingNodeId) ??
    activeWaitingNodes[0] ??
    waitingNodes[0];

  const frozenDraft = frozenFocusSession && frozenFocusSession.runId === activeRun?.id &&
    hasNonEmptyDraftValues(waitingDrafts[frozenFocusSession.item.key]) ? frozenFocusSession.item : undefined;
  const collapsedItem = frozenDraft ?? (waitingCount > 0 ? liveFocusedWaiting : undefined);

  const liveFocusTermination = activeRun
    ? classifyTeamworkFocusTermination(
        activeRun,
        focusedWaitingNodeId ?? lastOpenFocusRef.current?.item.node.id ?? liveFocusedWaiting?.node.id,
      )
    : undefined;

  // Synchronously capture the latest open waiting item & card state so a sudden stop/fail never loses it.
  if (waitingPanelOpen && activeRun && liveFocusedWaiting && !liveFocusTermination &&
      (!focusedWaitingNodeId || liveFocusedWaiting.node.id === focusedWaitingNodeId)) {
    lastOpenFocusRef.current = {
      runId: activeRun.id,
      item: liveFocusedWaiting,
      cardState: waitingCardStates[liveFocusedWaiting.key],
    };
  }

  // Rendered card boxes: edges join the port circles drawn on each card,
  // and a card grows when it shows a role, an output excerpt or an approval.
  const nodeBoxes = useMemo(() => {
    if (phoneView) return phoneNodeBoxes(config, nodeSizes, stageSize.width);
    const map = new Map<string, NodeBox>();
    for (const node of config.nodes) map.set(node.id, nodeBox(node, nodeSizes.get(node.id)));
    return map;
  }, [config.nodes, config.edges, nodeSizes, phoneView, stageSize.width]);

  const phoneMeasured = phoneView && !!currentWorkflow && loadedDetailId === currentWorkflowId &&
    (typeof ResizeObserver === "undefined" || config.nodes.every(node => nodeSizes.has(node.id)));
  const phoneBoxes = useMemo(() => new Map(Array.from(phoneMeasured ? nodeBoxes.values() : [], box =>
    [box.id, { x: box.x, y: box.y, width: box.w, height: box.h }] as const)), [phoneMeasured, nodeBoxes]);
  const phoneFocusId = activeWaitingNodes[0]?.node.id ??
    displayNodes.find(node => activeRun?.nodeStates[node.id]?.status === "running")?.id;
  const phoneResumeId = phoneView && activeRun?.status === "failed" && !phoneFocusId
    ? displayNodes.find(node => teamworkContinuation(config, activeRun, node.id) === "continue")?.id : undefined;
  const { stageProps, controls, focus: focusPhoneNode } = usePhoneViewport({
    enabled: phoneView, stageRef, viewport, setViewport, boxes: phoneBoxes,
    storageKey: target.key && currentWorkflowId ? JSON.stringify([target.key, currentWorkflowId]) : undefined,
    focusId: phoneFocusId ?? phoneResumeId,
  });
  const focusWaitingCanvasNode = useCallback((nodeId: string) => {
    if (phoneView) return focusPhoneNode(nodeId);
    const allNodes = configRef.current.nodes;
    const node = allNodes.find(item => item.id === nodeId);
    const stageRect = stageRef.current?.getBoundingClientRect();
    if (!node || !stageRect || stageRect.width < 200 || stageRect.height < 180) return;
    const isNarrow = stageRect.width <= 760;
    const cardHeight = focusCardWrapRef.current?.offsetHeight ?? (isNarrow ? Math.min(stageRect.height * 0.58, 460) : 284);
    const cmdHeight = isNarrow ? 0 : (commandBarRef.current?.offsetHeight ?? 88) + 38;
    const bottomOcclusion = isNarrow
      ? Math.min(stageRect.height * 0.62, Math.max(cardHeight, 340))
      : cardHeight + cmdHeight;
    const topSafe = isNarrow ? 54 : 52;
    const visibleTopHeight = Math.max(150, stageRect.height - bottomOcclusion);
    const usableBandHeight = Math.max(110, visibleTopHeight - topSafe);

    if (!isNarrow && allNodes.length > 0 && allNodes.length <= 6) {
      const minX = Math.min(...allNodes.map(n => n.x)) - 44;
      const minY = Math.min(...allNodes.map(n => n.y)) - 14;
      const maxX = Math.max(...allNodes.map(n => n.x + NODE_WIDTH)) + 44;
      const maxY = Math.max(...allNodes.map(n => n.y + NODE_HEIGHT + 56)) + 14;
      const bw = Math.max(260, maxX - minX);
      const bh = Math.max(160, maxY - minY);
      const fitZoom = Math.min(0.96, Math.min(stageRect.width / bw, usableBandHeight / bh));
      if (fitZoom >= 0.62) {
        const zoom = Number(fitZoom.toFixed(2));
        const x = Math.round((stageRect.width - bw * zoom) / 2 - minX * zoom);
        const y = Math.round(topSafe + (usableBandHeight - bh * zoom) / 2 - minY * zoom);
        setViewport({ x, y, zoom });
        return;
      }
    }

    const zoom = isNarrow
      ? Number(Math.min(0.84, Math.max(0.68, stageRect.width / (NODE_WIDTH * 1.44))).toFixed(2))
      : viewport.zoom;
    setViewport({
      zoom,
      x: Math.round(stageRect.width / 2 - (node.x + NODE_WIDTH / 2) * zoom),
      y: Math.round(topSafe + usableBandHeight / 2 - (node.y + NODE_HEIGHT / 2) * zoom),
    });
  }, [viewport.zoom, phoneView, focusPhoneNode]);

  const openWaitingNode = useCallback(
    (nodeId?: string) => {
      const targetId =
        nodeId ??
        pickNextWaitingNodeId(waitingNodes, waitingCardStates, focusedWaitingNodeId) ??
        waitingNodes[0]?.node.id;
      setSelectedEdgeId(undefined);
      setSelectedNodeId(undefined);
      setWaitingTransitionNotice("");
      setFrozenFocusSession(undefined);
      setWaitingCollapsedByUser(false);
      setWaitingPanelOpen(true);
      if (typeof window !== "undefined" && window.innerWidth <= 760) {
        setPaletteOpen(false);
      }
      if (targetId) {
        setFocusedWaitingNodeId(targetId);
        // Reframe after the focus card mounts so the upper canvas band stays completely unobstructed.
        window.requestAnimationFrame(() => {
          focusWaitingCanvasNode(targetId);
          window.requestAnimationFrame(() => focusWaitingCanvasNode(targetId));
        });
      }
    },
    [waitingNodes, waitingCardStates, focusedWaitingNodeId, focusWaitingCanvasNode],
  );

  // Resolve clicks only after the exact workflow and run have been loaded.
  // A stale notice must not silently target the newest run or a different card.
  const handledNotice = useRef<number | undefined>(undefined);
  const focusingNotice = useRef(false);
  // A click may be cancelled, or a notification may be opening an older run.
  // Only acknowledge the actual run once its canvas is visible in the foreground.
  useEffect(() => {
    if (!target.key || !currentWorkflow || loadedDetailId !== currentWorkflow.id || !scopedActiveRun) return;
    if (notificationFocus?.workflowId === currentWorkflow.id && notificationFocus.runId !== scopedActiveRun.id
        && handledNotice.current !== notificationFocus.requestId) return;
    const reminders = sidebarReminders(target.key, currentWorkflow, scopedActiveRun);
    if (!reminders.entries.size) return;
    rememberReminders(reminders);
    let disposed = false;
    const acknowledge = async () => {
      if (document.visibilityState !== "visible" || await desktopInBackground()) return;
      if (!disposed && document.visibilityState === "visible") rememberReminders(reminders, true);
    };
    void acknowledge();
    window.addEventListener("focus", acknowledge);
    document.addEventListener("visibilitychange", acknowledge);
    return () => {
      disposed = true;
      window.removeEventListener("focus", acknowledge);
      document.removeEventListener("visibilitychange", acknowledge);
    };
  }, [target.key, currentWorkflow, loadedDetailId, scopedActiveRun, notificationFocus]);

  useEffect(() => {
    const notice = notificationFocus;
    if (!notice || handledNotice.current === notice.requestId || notice.workflowId !== currentWorkflowId
      || notice.workflowId !== loadedDetailId) return;
    const run = orderedRunHistory.find(item => item.id === notice.runId);
    if (!run) return;
    if (phoneView && (activeRun?.id !== run.id || activeRun.cancellationAttempt !== run.cancellationAttempt)) {
      handledNotice.current = notice.requestId;
      return;
    }
    const nodeId = notice.nodeId;
    if (!nodeId || !run.nodeStates[nodeId] || !nodeById.has(nodeId)) {
      handledNotice.current = notice.requestId;
      if (!phoneView) inspectPastRun(run);
      return;
    }
    if (activeRun?.id !== run.id) {
      setActiveRun(run);
      return;
    }
    handledNotice.current = notice.requestId;
    setRightDrawer("none");
    if (waitingNodeById.has(nodeId)) {
      openWaitingNode(nodeId);
      return;
    }
    setSelectedEdgeId(undefined);
    setSelectedNodeId(undefined);
    const epoch = workflowEpochRef.current;
    requestAnimationFrame(() => {
      if (workflowEpochRef.current !== epoch || activeRunRef.current?.id !== run.id
          || handledNotice.current !== notice.requestId) return;
      const node = nodeById.get(nodeId);
      const stage = stageRef.current;
      if (!stage || !node) return;
      if (phoneView) return focusPhoneNode(nodeId);
      const rect = stage.getBoundingClientRect();
      setViewport(previous => ({
        zoom: previous.zoom,
        x: Math.round(rect.width / 2 - (node.x + NODE_WIDTH / 2) * previous.zoom),
        y: Math.round(rect.height / 2 - (node.y + NODE_HEIGHT / 2) * previous.zoom),
      }));
      // Focus the notified step without opening the editor over its status and actions.
      focusingNotice.current = true;
      try {
        Array.from(stage.querySelectorAll<HTMLElement>("[data-node-id]"))
          .find(el => el.dataset.nodeId === nodeId)?.focus({ preventScroll: true });
      } finally {
        focusingNotice.current = false;
      }
    });
  }, [notificationFocus, currentWorkflowId, loadedDetailId, orderedRunHistory, activeRun, nodeById,
    waitingNodeById, inspectPastRun, openWaitingNode, phoneView, focusPhoneNode]);

  const answerWaitingTextQuestion = useCallback<TeamworkTextReplyHandler>(async (item, text) => {
    const run = activeRunRef.current;
    const workflow = currentWorkflowRef.current;
    if (!run || (phoneView && (!phoneReady || workflow?.id !== run.workflowId ||
        run.nodeStates[item.node.id]?.pendingApproval?.messageId !== item.pendingApproval.messageId))) {
      throw new Error("teamwork_text_reply_not_waiting");
    }
    await teamworkRuntime.answerTextQuestion(target, run.workflowId, run.id, item.node.id, {
      messageId: item.pendingApproval.messageId,
      ...(text === undefined ? {} : { text }),
    }, workflow ? { workflow, run, nodeHostKey: item.node.hostPublicKey } : undefined);
  }, [target, phoneView, phoneReady]);

  const collapseWaitingPanel = useCallback(() => {
    setWaitingTransitionNotice("");
    setWaitingPanelOpen(false);
    if (frozenDraft) {
      setWaitingCollapsedByUser(true);
    } else if (frozenFocusSession) {
      setFrozenFocusSession(undefined);
      lastOpenFocusRef.current = undefined;
    } else if (waitingCount > 0) {
      setWaitingCollapsedByUser(true);
    }
    window.requestAnimationFrame(() => fitNodesToView(configRef.current.nodes));
  }, [fitNodesToView, frozenDraft, frozenFocusSession, waitingCount]);

  const handleWaitingDraftChange = useCallback((itemKey: string, values: QuestionDraft["values"]) => {
    setWaitingDrafts(prev => ({ ...prev, [itemKey]: values }));
  }, []);

  const previousFocusedWaitingRef = useRef<{ nodeId: string; key: string } | undefined>(undefined);
  useEffect(() => {
    // Offline is not an empty list of questions. Keep the exact card and
    // draft until this workflow has authoritative run state again.
    if (phoneView && !phoneReady) {
      if (waitingPanelOpen) {
        const key = lastOpenFocusRef.current?.item.key;
        if (key && hasNonEmptyDraftValues(waitingDrafts[key])) setWaitingCollapsedByUser(true);
        setWaitingPanelOpen(false);
      }
      return;
    }
    // Clear any frozen terminated state once a brand-new run takes over.
    if (activeRun && frozenFocusSession && activeRun.id !== frozenFocusSession.runId) {
      setFrozenFocusSession(undefined);
      lastOpenFocusRef.current = undefined;
      setWaitingDrafts({});
    }

    const trackedNodeId =
      focusedWaitingNodeId ??
      lastOpenFocusRef.current?.item.node.id ??
      frozenFocusSession?.item.node.id;
    const termination = activeRun
      ? classifyTeamworkFocusTermination(activeRun, trackedNodeId)
      : undefined;

    const snap = lastOpenFocusRef.current;
    const keepCollapsed = waitingCollapsedByUser && snap && hasNonEmptyDraftValues(waitingDrafts[snap.item.key]);
    if (termination && activeRun && snap?.runId === activeRun.id && snap.item.node.id === trackedNodeId && (waitingPanelOpen || keepCollapsed)) {
      if (frozenFocusSession?.runId !== activeRun.id || frozenFocusSession.termination !== termination) {
        setFrozenFocusSession({
          runId: activeRun.id,
          item: snap.item,
          cardState: snap.cardState,
          termination,
        });
      }
      return;
    }

    if (frozenFocusSession && !termination) {
      setFrozenFocusSession(undefined);
    }

    const nextId = pickNextWaitingNodeId(waitingNodes, waitingCardStates, focusedWaitingNodeId);
    const previous = previousFocusedWaitingRef.current;

    if (waitingPanelOpen) {
      if (activeWaitingNodes.length === 0) {
        // All waiting nodes resolved cleanly -> auto-collapse the centered focus card!
        setWaitingPanelOpen(false);
        setWaitingCollapsedByUser(false);
        setWaitingTransitionNotice("");
        setWaitingDrafts({});
        lastOpenFocusRef.current = undefined;
        previousFocusedWaitingRef.current = undefined;
        window.requestAnimationFrame(() => fitNodesToView(configRef.current.nodes));
        return;
      }
      if (previous && nextId && nextId !== previous.nodeId) {
        const prevItem = waitingNodes.find(item => item.node.id === previous.nodeId);
        const prevResolved = !prevItem || waitingCardStates[prevItem.key]?.status === "resolved";
        if (prevResolved) {
          setFocusedWaitingNodeId(nextId);
          setWaitingTransitionNotice(t("已处理上一项，已自动切换到下一个节点。"));
          setWaitingDrafts(prev => {
            if (!(previous.key in prev)) return prev;
            const next = { ...prev };
            delete next[previous.key];
            return next;
          });
          window.requestAnimationFrame(() => focusWaitingCanvasNode(nextId));
        }
      } else if (
        nextId !== focusedWaitingNodeId &&
        (!focusedWaitingNodeId || !waitingNodes.some(item => item.node.id === focusedWaitingNodeId))
      ) {
        setFocusedWaitingNodeId(nextId);
      }
    } else {
      if (activeWaitingNodes.length === 0 && waitingCollapsedByUser) {
        setWaitingCollapsedByUser(false);
      }
      if (
        nextId !== focusedWaitingNodeId &&
        (!focusedWaitingNodeId || !waitingNodes.some(item => item.node.id === focusedWaitingNodeId))
      ) {
        setFocusedWaitingNodeId(nextId);
      }
    }

    const resolvedFocusId = nextId ?? focusedWaitingNodeId;
    const activeFocused = waitingNodes.find(item => item.node.id === resolvedFocusId);
    previousFocusedWaitingRef.current = activeFocused
      ? { nodeId: activeFocused.node.id, key: activeFocused.key }
      : undefined;
  }, [
    activeRun,
    activeWaitingNodes.length,
    fitNodesToView,
    focusWaitingCanvasNode,
    focusedWaitingNodeId,
    frozenFocusSession,
    phoneView,
    phoneReady,
    waitingCardStates,
    waitingCollapsedByUser,
    waitingDrafts,
    waitingNodes,
    waitingPanelOpen,
  ]);


  const canvasNodeLabel = (id: string) => {
    const node = displayNodes.find(item => item.id === id);
    return node?.conversationTitle || node?.botName || "";
  };
  const cycleEdgeLabel = cycle ? `${canvasNodeLabel(cycle.edge.fromNodeId)} → ${canvasNodeLabel(cycle.edge.toNodeId)}` : "";

  const liveWakeAvailable = currentWorkflow && activeRun?.status === "running" && isParticipantRun(activeRun)
    && canWakeCoordinator(participantRoute(currentWorkflow, target, hosts), hosts);
  const savedResumeAvailable = isRemoteTeamwork(target)
    ? target.connection?.state.status === "online" && target.connection.state.hostCapabilities?.includes(TEAMWORK_CONTINUE_CAPABILITY)
    : !!currentWorkflow && !!activeRun?.finishedAt && currentWorkflow.updatedAt <= activeRun.finishedAt;

  const effectiveNodeStatus = useCallback(
    (node: TeamworkNode): NodeDisplayStatus => {
      const runState = nodeSnapshotStatus(activeRun, node.id);
      if (runState && (activeRun?.status === "stopped" || runState === "completed" || runState === "failed"
        || (activeRun && isParticipantRun(activeRun)))) return runState;
      const host = hosts.find(h => h.host.publicKey === node.hostPublicKey) ?? hosts.find(h => h.host.id === node.hostId);
      const online = !!host?.connection && !host.blocked && host.connection.state.status === "online";
      if (!online) return "disconnected";
      if (runState) return runState;
      const blocked = config.edges.some(
        e => e.toNodeId === node.id && edgePermissionByEdgeId.get(e.id)?.status && edgePermissionByEdgeId.get(e.id)!.status !== "allowed",
      );
      return blocked ? "blocked" : "idle";
    },
    [hosts, activeRun, config.edges, edgePermissionByEdgeId],
  );

  const effectiveEdgeStatus = useCallback(
    (edge: TeamworkEdge): EdgeDisplayStatus => {
      const state = activeRun?.edgeStates[edge.id];
      if (activeRun?.status === "stopped" && state) {
        return state.error === TEAMWORK_STOPPED ? "stopped" : state.status;
      }
      if (state && (state.status === "completed" || state.status === "failed" || (activeRun && isParticipantRun(activeRun)))) {
        return state.status;
      }
      const from = nodeById.get(edge.fromNodeId);
      const to = nodeById.get(edge.toNodeId);
      if (!from || !to) return "disconnected";
      if (effectiveNodeStatus(from) === "disconnected" || effectiveNodeStatus(to) === "disconnected") {
        return "disconnected";
      }
      const perm = edgePermissionByEdgeId.get(edge.id);
      if (perm && perm.status !== "allowed") return "blocked_permission";
      return state?.status ?? "idle";
    },
    [nodeById, effectiveNodeStatus, edgePermissionByEdgeId, activeRun],
  );

  const edgeLabel = useCallback((edge: TeamworkEdge, status: EdgeDisplayStatus) => {
    if (phoneView && status === "blocked_permission") return t("待授权");
    const from = nodeById.get(edge.fromNodeId), to = nodeById.get(edge.toNodeId);
    const unavailableLabel = status !== "disconnected" ? undefined
      : activeRun?.status === "running" ? t("等待主机恢复")
      : [from, to].some(node => node && unavailableInBrowser(node.hostPublicKey)) ? browserPeerRouteLabel() : undefined;
    return edgePillText(edge, config.edges, status, unavailableLabel);
  }, [nodeById, unavailableInBrowser, config.edges, activeRun?.status, phoneView]);

  const edgeLabelWidth = useCallback((edgeId: string) => {
    const edge = config.edges.find(e => e.id === edgeId);
    if (!edge) return 76;
    const status = effectiveEdgeStatus(edge);
    const durationMs = status === "completed" ? activeRun?.edgeStates[edge.id]?.durationMs : undefined;
    return estimatePillWidth(edgeLabel(edge, status), status, durationMs !== undefined, durationMs);
  }, [config.edges, effectiveEdgeStatus, edgeLabel, activeRun]);

  const edgeGeometries = useMemo(() => {
    const boxes = [...nodeBoxes.values()];
    if (dragLayout) {
      const { startBox, edges } = dragLayout;
      const dragged = nodeBoxes.get(startBox.id);
      if (!dragged || (dragged.x === startBox.x && dragged.y === startBox.y && dragged.w === startBox.w && dragged.h === startBox.h)) return edges;

      // Reuse the settled paths and label positions for unrelated edges.
      // Releasing or cancelling clears the snapshot and restores full routing.
      const preview = new Map(edges);
      const outCount = new Map<string, number>();
      const inCount = new Map<string, number>();
      for (const edge of config.edges) {
        outCount.set(edge.fromNodeId, (outCount.get(edge.fromNodeId) ?? 0) + 1);
        inCount.set(edge.toNodeId, (inCount.get(edge.toNodeId) ?? 0) + 1);
      }
      const placedLabels: LabelRect[] = [];
      for (const edge of config.edges) {
        if (edge.fromNodeId === dragged.id || edge.toNodeId === dragged.id) continue;
        const settled = edges.get(edge.id);
        if (!settled) continue;
        const w = settled.labelMode === "chip" ? EDGE_CHIP_SIZE : Math.min(edgeLabelWidth(edge.id), settled.labelMaxWidth);
        const h = settled.labelMode === "chip" ? EDGE_CHIP_SIZE : 24;
        placedLabels.push({ x: settled.labelX - w / 2, y: settled.labelY - h / 2, w, h });
      }
      for (const edge of config.edges) {
        if (edge.fromNodeId !== dragged.id && edge.toNodeId !== dragged.id) continue;
        const from = nodeBoxes.get(edge.fromNodeId);
        const to = nodeBoxes.get(edge.toNodeId);
        const original = edges.get(edge.id);
        if (!from || !to || !original) continue;
        const fanOut = (outCount.get(edge.fromNodeId) ?? 0) > 1;
        const fanIn = (inCount.get(edge.toNodeId) ?? 0) > 1;
        const preferredT = fanOut && !fanIn ? 0.66 : fanIn && !fanOut ? 0.34 : 0.5;
        const desiredWidth = edgeLabelWidth(edge.id);
        const geom = computeEdgeDragPreview(from, to, original, edge.curveStyle, {
          labelWidth: desiredWidth,
          obstacles: boxes,
          placedLabels,
          preferredT,
        });
        preview.set(edge.id, geom);
        const w = geom.labelMode === "chip" ? EDGE_CHIP_SIZE : Math.min(desiredWidth, geom.labelMaxWidth);
        const h = geom.labelMode === "chip" ? EDGE_CHIP_SIZE : 24;
        placedLabels.push({ x: geom.labelX - w / 2, y: geom.labelY - h / 2, w, h });
      }
      return preview;
    }
    // Desktop port pins are editor geometry, not routing instructions for the phone projection.
    const edges = phoneView ? config.edges.map(edge => ({ ...edge, fromPort: undefined, toPort: undefined })) : config.edges;
    return computeEdgeLayout(boxes, edges, {
      layoutPreset: phoneView ? "vertical" : config.layoutPreset,
      labelWidth: edgeLabelWidth,
    });
  }, [nodeBoxes, config.edges, config.layoutPreset, edgeLabelWidth, dragLayout, phoneView]);

  useLayoutEffect(() => {
    const candidates = [hoveredEdgeId, focusedEdgeId, selectedEdgeId].filter((id): id is string => Boolean(id));
    if (candidates.length === 0) {
      setDomTruncatedEdgeIds(prev => (prev.size === 0 ? prev : new Set()));
      return;
    }
    const next = new Set<string>();
    for (const id of candidates) {
      const span = pillSpanRefs.current.get(id);
      if (span && span.scrollWidth > span.clientWidth) next.add(id);
    }
    setDomTruncatedEdgeIds(prev => {
      if (prev.size === next.size && [...prev].every(id => next.has(id))) return prev;
      return next;
    });
  }, [hoveredEdgeId, focusedEdgeId, selectedEdgeId, config.edges, edgeGeometries, activeRun, stageSize, locale]);

  const activeTooltipEdge = useMemo(() => {
    if (draggingNodeId || panning) return undefined;
    for (const candidateId of [hoveredEdgeId, focusedEdgeId, selectedEdgeId]) {
      if (!candidateId) continue;
      const edge = config.edges.find(e => e.id === candidateId);
      const geom = edge ? edgeGeometries.get(edge.id) : undefined;
      if (!edge || !geom) continue;
      const status = effectiveEdgeStatus(edge);
      const pillText = edgeLabel(edge, status);
      const durationMs = activeRun?.edgeStates[edge.id]?.durationMs;
      const tooltip = buildEdgeTooltipData(edge, config.edges, status, pillText, geom, durationMs);
      if (tooltip.showTooltip || domTruncatedEdgeIds.has(edge.id)) {
        return { edge, geom, status, tooltip: tooltip.showTooltip ? tooltip : { ...tooltip, showTooltip: true } };
      }
    }
    return undefined;
  }, [draggingNodeId, panning, hoveredEdgeId, focusedEdgeId, selectedEdgeId, config.edges, edgeGeometries, effectiveEdgeStatus, edgeLabel, activeRun, domTruncatedEdgeIds]);

  const activeTooltipInView = useMemo(() => {
    if (!activeTooltipEdge) return false;
    if (stageSize.width === 0 || stageSize.height === 0) return true;
    const anchorX = viewport.x + activeTooltipEdge.geom.labelX * viewport.zoom;
    const anchorY = viewport.y + activeTooltipEdge.geom.labelY * viewport.zoom;
    return (
      anchorX >= -16 && anchorX <= stageSize.width + 16 &&
      anchorY >= -16 && anchorY <= stageSize.height + 16
    );
  }, [activeTooltipEdge, stageSize, viewport]);

  const activeTooltipKey = activeTooltipEdge && activeTooltipInView
    ? `${activeTooltipEdge.edge.id}|${activeTooltipEdge.tooltip.statusLine ?? ""}|${activeTooltipEdge.tooltip.body}|${stageSize.width}`
    : undefined;

  useLayoutEffect(() => {
    const el = edgeTooltipRef.current;
    if (!activeTooltipKey || !el) return;
    const rect = el.getBoundingClientRect();
    const width = Math.ceil(rect.width);
    const height = Math.ceil(rect.height);
    if (!width || !height) return;
    setEdgeTooltipSize(prev =>
      prev && prev.key === activeTooltipKey && prev.width === width && prev.height === height
        ? prev
        : { key: activeTooltipKey, width, height },
    );
  }, [activeTooltipKey]);

  // Filter palette items across ALL hosts in the network
  const queryLower = paletteQuery.trim().toLocaleLowerCase();
  const paletteGroups = useMemo(() => {
    return hosts
      .filter(h => !h.blocked && h.host.state === "ready")
      .map(host => {
        const bots = (host.directory?.bots ?? host.connection?.state.bots ?? []).filter(
          b => b.managed && !b.deletedAt && !isDispatcher(b),
        );
        const botName = (id: string) => bots.find(b => b.id === id)?.name ?? id;
        const conversations = (host.directory?.conversations ?? [])
          .filter(c => !c.archived && c.botIds.length > 0)
          .filter(c => {
            if (!queryLower) return true;
            return `${c.title} ${host.host.name} ${c.botIds.map(botName).join(" ")}`.toLocaleLowerCase().includes(queryLower);
          });
        const filteredBots = bots.filter(b => {
          if (!queryLower) return true;
          return `${b.name} ${host.host.name} ${b.engine}`.toLocaleLowerCase().includes(queryLower);
        });
        return { host, bots: filteredBots, allBots: bots, conversations };
      });
  }, [hosts, queryLower]);

  const editors = useMemo(() => assistantTargets(hosts), [hosts]);
  const replaceTargets = useMemo(() => buildNodeReplaceTargets(hosts), [hosts]);
  const avatarHosts = useMemo(() => new Map(hosts.map(host => [host.host.publicKey, {
    host, chats: new Map(host.directory?.conversations.map(chat => [chat.id, chat])),
  }])), [hosts]);
  const runningRef = useRef(running);
  runningRef.current = running;
  const formatAssistantPatchReceipt = (summary: AssistantPatchSummary): string => {
    const parts: string[] = [];
    if (summary.addedNodes > 0) parts.push(t("新增 {0} 个节点", summary.addedNodes));
    if (summary.updatedNodes > 0) parts.push(t("更新 {0} 个节点", summary.updatedNodes));
    if (summary.removedNodes > 0) parts.push(t("移除 {0} 个节点", summary.removedNodes));
    if (summary.addedEdges > 0) parts.push(t("新增 {0} 条连线", summary.addedEdges));
    if (summary.updatedEdges > 0) parts.push(t("更新 {0} 条连线", summary.updatedEdges));
    if (summary.removedEdges > 0) parts.push(t("移除 {0} 条连线", summary.removedEdges));
    return parts.length > 0 ? t("已应用画布修改：{0}", parts.join(t("、"))) : t("已应用画布修改");
  };

  const replacingNode = !running && replacingNodeId ? displayNodes.find(node => node.id === replacingNodeId) : undefined;

  const handleCloseReplacePicker = useCallback((restoreFocus: boolean) => {
    const closedId = replacingNodeIdRef.current;
    setReplacingNodeId(undefined);
    if (restoreFocus && closedId) {
      requestAnimationFrame(() => {
        nodeIdentityRefs.current.get(closedId)?.focus({ preventScroll: true });
      });
    }
  }, []);

  const handleReplaceNodeAgent = useCallback((nodeId: string, agent: AssistantTarget) => {
    if (runningRef.current) return;
    updateConfig(prev => replaceTeamworkNodeAgent(prev, nodeId, agent));
  }, [updateConfig]);
  const editWithAssistant = async (request: string): Promise<boolean> => {
    const editor = editors.find(item => item.key === assistantKey);
    const trimmed = request.trim();
    if (!editor || !trimmed || assistantRequest.current || savingRef.current || runningRef.current || startingRunRef.current) return false;
    const controller = new AbortController();
    assistantRequest.current = controller;
    const epoch = workflowEpochRef.current;
    const threadScope = assistantThreadScopeRef.current;
    const base = configRef.current;
    const live = () => !controller.signal.aborted && epoch === workflowEpochRef.current && threadScope === assistantThreadScopeRef.current;
    const guard = () => {
      if (!live() || configRef.current !== base || savingRef.current || runningRef.current || startingRunRef.current) {
        throw new Error(t("画布已发生变化，请根据最新画布重新提交要求。"));
      }
    };
    const userMessageId = makeId("amsg");
    setAssistantMessages(prev => [...prev, { id: userMessageId, role: "user", text: trimmed, at: Date.now() }]);
    setAssistantBusy(true);
    setAssistantError("");
    setAssistantStatus("");
    try {
      const input = {
        hosts: () => hostsRef.current,
        scope: threadScope,
        editor,
        request: trimmed,
        config: base,
        conversationId: assistantConversationRef.current,
        priorParticipants: assistantParticipantsRef.current,
        priorRequests: assistantRequestsRef.current,
        onDispatched: ({ conversationId, participants }: { conversationId: string; participants: Map<string, AssistantTarget> }) => {
          if (!live()) return;
          assistantConversationRef.current = conversationId;
          for (const [ref, target] of participants) assistantParticipantsRef.current.set(ref, target);
          assistantRequestsRef.current = [...assistantRequestsRef.current, trimmed];
        },
        signal: controller.signal,
      };
      const outcome = await askTeamworkAssistant(input);
      if (!live()) return false;
      assistantConversationRef.current = outcome.conversationId;
      for (const [ref, target] of outcome.participants) assistantParticipantsRef.current.set(ref, target);
      if (outcome.kind === "message") {
        setAssistantMessages(prev => [...prev, {
          id: makeId("amsg"),
          role: "assistant",
          text: outcome.text,
          at: Date.now(),
          editorKey: editor.key,
          editorName: editor.botName,
        }]);
        setAssistantError("");
        setAssistantStatus("");
        return true;
      }
      guard();
      await bindRepeatedParticipants(base, outcome.config, input.hosts, assistantScope, guard, input.signal);
      guard();
      const saved = await handleSave({ proposal: outcome.config, saveGoal: false });
      if (!live() || !saved) return false;
      const receipt = formatAssistantPatchReceipt(outcome.summary);
      setAssistantMessages(prev => [...prev, {
        id: makeId("amsg"),
        role: "assistant",
        text: receipt,
        applied: true,
        at: Date.now(),
        editorKey: editor.key,
        editorName: editor.botName,
      }]);
      setAssistantStatus(t("画布修改已保存。"));
      requestAnimationFrame(() => { if (live()) fitNodesToView(configRef.current.nodes); });
      return true;
    } catch (err) {
      if (live()) {
        const message = workflowError(err, t("助手未能修改画布。"));
        setAssistantError(message);
        setAssistantMessages(prev => [...prev, { id: makeId("amsg"), role: "error", text: message, at: Date.now() }]);
      }
      return false;
    } finally {
      if (assistantRequest.current === controller) {
        assistantRequest.current = undefined;
        if (live()) setAssistantBusy(false);
      }
    }
  };

  const selectedEdge = selectedEdgeId ? config.edges.find(e => e.id === selectedEdgeId) : undefined;
  const selectedReview = useMemo(() => selectedEdge?.relation === "review_loop"
    ? teamworkDependencies(config.nodes, config.edges)
    : undefined, [selectedEdge?.relation, config.nodes, config.edges]);
  const visibleError = errorBanner || reviewErrorLabel(activeRun?.error);
  const selectedNode = selectedNodeId ? config.nodes.find(n => n.id === selectedNodeId) : undefined;
  const legacyHost = readyHosts.find(h => h.host.id === legacyBusHostId) ?? primaryHost;
  const resolvedQuestionCount = activeRun?.resolvedQuestions.length ?? 0;
  const listedCurrentWorkflow = workflows.find(item => item.id === currentWorkflow?.id);
  const showWorkflowSwitcher = (isRemoteTeamwork(target) && !!target.key) ||
    workflows.length > (listedCurrentWorkflow ? 1 : 0);
  const workflowMenuLabel = t("工作流菜单");
  const currentWorkflowLabel = listedCurrentWorkflow?.name ?? currentWorkflow?.name ?? t("未保存工作流");

  // Start a draft line a little outside the pressed port circle.
  const startConnecting = (nodeId: string, port: PortSide) => {
    const box = nodeBoxes.get(nodeId);
    if (!box) return;
    setReplacingNodeId(undefined);
    const center = portCenter(box, port);
    const out = port === "top" ? { x: 0, y: -20 } : port === "bottom" ? { x: 0, y: 20 } : port === "left" ? { x: -20, y: 0 } : { x: 20, y: 0 };
    setConnectingFrom({ nodeId, port, x: center.x + out.x, y: center.y + out.y });
  };

  // Draft connection line geometry while dragging from any of the 4 directional ports
  const draftLinePath = useMemo(() => {
    if (!connectingFrom) return undefined;
    const fromBox = nodeBoxes.get(connectingFrom.nodeId);
    if (!fromBox) return undefined;
    const { x: sx, y: sy } = portCenter(fromBox, connectingFrom.port);
    const ex = connectingFrom.x;
    const ey = connectingFrom.y;
    const tension = Math.min(140, Math.max(40, Math.hypot(ex - sx, ey - sy) * 0.35));
    if (connectingFrom.port === "bottom") return `M ${sx} ${sy} C ${sx} ${sy + tension}, ${ex} ${ey - tension}, ${ex} ${ey}`;
    if (connectingFrom.port === "top") return `M ${sx} ${sy} C ${sx} ${sy - tension}, ${ex} ${ey + tension}, ${ex} ${ey}`;
    if (connectingFrom.port === "left") return `M ${sx} ${sy} C ${sx - tension} ${sy}, ${ex + tension} ${ey}, ${ex} ${ey}`;
    return `M ${sx} ${sy} C ${sx + tension} ${sy}, ${ex - tension} ${ey}, ${ex} ${ey}`;
  }, [connectingFrom, nodeBoxes]);

  // MiniMap bounds calculation
  const minimapData = useMemo(() => {
    if (config.nodes.length === 0) return undefined;
    const minX = Math.min(...config.nodes.map(n => n.x)) - 80;
    const minY = Math.min(...config.nodes.map(n => n.y)) - 80;
    const maxX = Math.max(...config.nodes.map(n => n.x + NODE_WIDTH)) + 80;
    const maxY = Math.max(...config.nodes.map(n => n.y + NODE_HEIGHT)) + 80;
    return { minX, minY, width: Math.max(400, maxX - minX), height: Math.max(260, maxY - minY) };
  }, [config.nodes]);

  useLayoutEffect(() => {
    const stage = stageRef.current;
    if (!stage || waitingPanelOpen) return;
    positionMinimapAboveWaitingActions(stage);
  }, [activeWaitingNodes, waitingPanelOpen, viewport, nodeSizes, animatingLayout, locale]);

  const renderPastGoalsPanel = (isSheet: boolean) => (
    <div
      id={pastGoalsPopoverId}
      ref={pastGoalsPopoverRef}
      tabIndex={isSheet ? -1 : undefined}
      className={`teamwork-past-goals-popover${isSheet ? " is-bottom-sheet" : ""}`}
      role={isSheet ? "dialog" : "region"}
      aria-modal={isSheet || undefined}
      aria-label={t("历史目标")}
    >
      {isSheet && (
        <div className="teamwork-sheet-handle-wrap" aria-hidden="true">
          <span className="teamwork-sheet-handle" />
        </div>
      )}
      <div className="teamwork-past-goals-header">
        <strong>
          <History size={isSheet ? 14 : 13} aria-hidden="true" />
          <span>
            {t("历史目标")}
            {orderedRunHistory.length > 0 ? ` (${orderedRunHistory.length})` : ""}
          </span>
        </strong>
        <div className="teamwork-past-goals-header-right">
          {isSheet && orderedRunHistory.length > 0 && (
            <span className="teamwork-past-goals-hint">{t("点一条填入目标框")}</span>
          )}
          <button
            type="button"
            className="teamwork-node-mini-btn"
            aria-label={t("关闭")}
            onClick={() => closePastGoals(true)}
          >
            <X size={isSheet ? 15 : 13} />
          </button>
        </div>
      </div>
      <div className="teamwork-past-goals-list">
        {orderedRunHistory.length === 0 ? (
          <p className="teamwork-past-goals-empty">{t("暂无历史运行目标")}</p>
        ) : (
          orderedRunHistory.map(r => {
            const hasGoalText = Boolean(r.goal?.trim());
            const displayGoal = teamworkRunGoalText(r, t("监听流"));
            const reusable = canReuseTeamworkRunGoal(r, running);
            const statusLabel = r.status === "watching" ? t("监听流") : nodeDisplayStatusLabel(r.status);
            const timeText = formatTeamworkRunTime(r.startedAt, locale);
            return (
              <div
                key={r.id}
                className={`teamwork-past-goal-item ${scopedActiveRun?.id === r.id ? "is-current" : ""}`}
              >
                <button
                  type="button"
                  className="teamwork-past-goal-pick"
                  disabled={!reusable}
                  title={!hasGoalText ? t("监听流无独立目标文本") : undefined}
                  onClick={() => reuseRunGoal(r)}
                >
                  {isSheet ? (
                    <>
                      <span className={`teamwork-past-goal-text${!hasGoalText ? " is-watch-only" : ""}`}>
                        {!hasGoalText && <Radio size={12} aria-hidden="true" className="teamwork-past-goal-watch-icon" />}
                        {displayGoal}
                      </span>
                      <span className="teamwork-past-goal-meta">
                        <span className={`teamwork-node-status is-${r.status}`}>{statusLabel}</span>
                        {timeText && <small>{timeText}</small>}
                      </span>
                    </>
                  ) : (
                    <>
                      <span className="teamwork-past-goal-meta">
                        <span className={`teamwork-node-status is-${r.status}`}>{statusLabel}</span>
                        {timeText && <small>{timeText}</small>}
                      </span>
                      <span className="teamwork-past-goal-text">{displayGoal}</span>
                    </>
                  )}
                </button>
                <div className="teamwork-past-goal-actions">
                  {reusable && (
                    <button
                      type="button"
                      className="teamwork-past-goal-action is-primary"
                      onClick={() => reuseRunGoal(r)}
                    >
                      {isSheet && <RotateCcw size={11} aria-hidden="true" />}
                      <span>{isSheet ? t("填入") : t("填入目标")}</span>
                    </button>
                  )}
                  {!phoneView && <button
                    type="button"
                    className="teamwork-past-goal-action"
                    onClick={() => inspectPastRun(r)}
                  >
                    {isSheet && <Eye size={11} aria-hidden="true" />}
                    <span>{isSheet ? t("记录") : t("查看运行")}</span>
                  </button>}
                </div>
              </div>
            );
          })
        )}
      </div>
    </div>
  );

  const shellRef = useRef<HTMLDivElement>(null);
  useBackAction(shellRef, () => {
    if (!phoneView) return false;
    if (pendingLeaveAction) setPendingLeaveAction(undefined);
    else if (pastGoalsOpen) closePastGoals();
    else if (waitingPanelOpen) collapseWaitingPanel();
    else guardUnsaved(close);
  }, 110);
  return (
    <div ref={shellRef} className={phoneView ? "teamwork-shell teamwork-phone" : "teamwork-shell"} role="region" aria-label="Team work">
      {/* Top Bar */}
      {phoneView ? (
        <header className="teamwork-phone-header">
          <button type="button" className="teamwork-btn" onClick={() => guardUnsaved(close)} aria-label={t("返回工作流列表")}><ArrowLeft size={19} /></button>
          <div>
            <strong>{currentWorkflow?.name || t("工作流")}</strong>
            {currentWorkflow && <small>{phoneTeamworkSummary(config.nodes)}</small>}
          </div>
          {phoneFocusId && !waitingCount && (
            <button type="button" className="teamwork-btn" aria-label={t("定位执行中节点")} onClick={() => focusPhoneNode(phoneFocusId)}>
              <CircleDot size={17} />
            </button>
          )}
          <span>{t("流程仅限电脑编辑")}</span>
        </header>
      ) : (
      <header className="teamwork-topbar">
        <div className="teamwork-topbar-left">
          <button type="button" className="teamwork-btn" onClick={() => guardUnsaved(close)}>
            <ArrowLeft size={14} />
            {t("返回聊天")}
          </button>
          <button
            type="button"
            className="teamwork-btn"
            aria-label={paletteOpen ? t("收起左侧会话栏") : t("展开左侧会话栏")}
            title={paletteOpen ? t("收起左侧会话栏") : t("展开左侧会话栏")}
            onClick={() => setPaletteOpen(open => !open)}
          >
            {paletteOpen ? <PanelLeftClose size={14} /> : <PanelLeftOpen size={14} />}
          </button>
          {/* The name is the title: type to rename it. The menu beside it switches,
              creates, renames and deletes workflows. */}
          <div className="teamwork-name">
            <input
              ref={workflowTitleInput}
              className="teamwork-title-input"
              aria-label={t("工作流名称")}
              value={config.name}
              maxLength={80}
              onChange={e => updateConfig(prev => ({ ...prev, name: e.target.value }), true, "workflow-name")}
              placeholder={t("输入工作流名称")}
            />
            <DesktopMenuPortalContext.Provider value>
              <button
                ref={workflowSwitcherTrigger}
                type="button"
                className="teamwork-btn teamwork-switcher-trigger"
                aria-label={workflowMenuLabel}
                aria-description={currentWorkflowLabel}
                title={workflowMenuLabel}
                aria-expanded={workflowSwitcherOpen}
                aria-controls={workflowSwitcherOpen ? workflowSwitcherId : undefined}
                onClick={() => workflowSwitcherOpen ? setWorkflowSwitcherTarget(undefined) : openWorkflowSwitcher()}
                onKeyDown={event => {
                  if (workflowSwitcherOpen || (event.key !== "ArrowDown" && event.key !== "ArrowUp")) return;
                  event.preventDefault();
                  openWorkflowSwitcher();
                }}
              >
                <ChevronDown size={14} aria-hidden="true" />
              </button>
              <DesktopMenu
                id={workflowSwitcherId}
                label={workflowMenuLabel}
                open={workflowSwitcherOpen}
                close={() => setWorkflowSwitcherTarget(undefined)}
                trigger={workflowSwitcherTrigger}
                placement="down-start"
                className="teamwork-workflow-menu"
              >
                {showWorkflowSwitcher && (
                  <>
                    <p className="desktop-menu-heading">{t("切换工作流")}</p>
                    {!listedCurrentWorkflow && (
                      <button type="button" aria-current="true">
                        <span className="desktop-menu-label">{currentWorkflowLabel}</span>
                        <Check size={14} aria-hidden="true" />
                      </button>
                    )}
                    {workflows.map(item => (
                      <button
                        type="button"
                        key={item.id}
                        aria-current={item.id === currentWorkflow?.id || undefined}
                        onClick={() => {
                          if (item.id !== currentWorkflow?.id) guardUnsaved(() => { void loadWorkflows(item.id); });
                        }}
                      >
                        <span className="desktop-menu-label">{item.name}</span>
                        {item.id === currentWorkflow?.id && <Check size={14} aria-hidden="true" />}
                      </button>
                    ))}
                    <hr />
                  </>
                )}
                <button type="button" onClick={handleCreateNew}>
                  <Plus size={16} aria-hidden="true" />
                  <span className="desktop-menu-label">{t("新建工作流")}</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    // The menu returns focus to its trigger after this handler; rename after that.
                    window.setTimeout(() => { workflowTitleInput.current?.focus(); workflowTitleInput.current?.select(); });
                  }}
                >
                  <Pencil size={16} aria-hidden="true" />
                  <span className="desktop-menu-label">{t("重命名")}</span>
                </button>
                {currentWorkflow && (
                  <button type="button" className="text-danger" disabled={running} onClick={() => { void handleDeleteWorkflow(); }}>
                    <Trash2 size={16} aria-hidden="true" />
                    <span className="desktop-menu-label">{t("删除工作流")}</span>
                  </button>
                )}
              </DesktopMenu>
            </DesktopMenuPortalContext.Provider>
          </div>
          <button type="button" className="teamwork-btn" disabled={saving || !dirty} onClick={() => { void handleSave(); }}>
            {saving ? <LoaderCircle size={14} className="spin" /> : <Save size={14} />}
            {t("保存")}
          </button>
        </div>

        <div className="teamwork-topbar-center">
          <div className="teamwork-layout-group" role="group" aria-label={t("画布排版预设")}>
            <button
              type="button"
              className={config.layoutPreset === "horizontal" ? "is-active" : ""}
              onClick={() => applyLayoutPreset("horizontal")}
              title={t("横向流式排布")}
            >
              <ArrowRight size={13} />
              {t("横向流")}
            </button>
            <button
              type="button"
              className={config.layoutPreset === "vertical" ? "is-active" : ""}
              onClick={() => applyLayoutPreset("vertical")}
              title={t("竖向流式排布")}
            >
              <GitBranch size={13} />
              {t("竖向流")}
            </button>
            <button
              type="button"
              className={config.layoutPreset === "ring" ? "is-active" : ""}
              onClick={() => applyLayoutPreset("ring")}
              title={t("环形围坐排布")}
            >
              <CircleDot size={13} />
              {t("环形围坐")}
            </button>
            <button
              type="button"
              className={config.layoutPreset === "tidy" ? "is-active" : ""}
              onClick={() => applyLayoutPreset("tidy")}
              title={t("保留自由感并微调对齐")}
            >
              <LayoutGrid size={13} />
              {t("自由微整")}
            </button>
          </div>
          <button type="button" className="teamwork-btn" onClick={fitToView} title={t("自适应视野")}>
            <Maximize2 size={13} />
          </button>
          <button type="button" className="teamwork-btn" disabled={undoStack.length === 0} onClick={handleUndo} title={t("撤销（Ctrl/Cmd+Z）")}>
            <Undo2 size={13} />
          </button>
          <button type="button" className="teamwork-btn" disabled={redoStack.length === 0} onClick={handleRedo} title={t("重做（Ctrl/Cmd+Shift+Z）")}>
            <Redo2 size={13} />
          </button>
        </div>

        <div className="teamwork-topbar-right">
          <button
            type="button"
            className={`teamwork-btn ${rightDrawer === "audit" ? "is-active" : ""}`}
            onClick={() => setRightDrawer(d => (d === "audit" ? "none" : "audit"))}
          >
            <History size={14} />
            {t("运行与假设")}
            {resolvedQuestionCount > 0 && <span className="teamwork-badge-count">{resolvedQuestionCount}</span>}
          </button>
          <button
            type="button"
            className={`teamwork-btn is-legacy ${rightDrawer === "legacy_bus" ? "is-active" : ""}`}
            onClick={() => {
              if (openLegacyAgentBus) {
                guardUnsaved(openLegacyAgentBus);
                return;
              }
              setRightDrawer(d => (d === "legacy_bus" ? "none" : "legacy_bus"));
            }}
            title={t("保留旧版 Agent Bus 入口，便于平滑过渡")}
          >
            <Network size={14} />
            {t("旧版 Agent Bus")}
          </button>
        </div>
      </header>
      )}

      {/* Calm Waiting-for-Owner Banner (Inline Question / Confirmation Queue) */}
      {waitingCount > 0 && (
        <div
          className="teamwork-waiting-bar"
          role="region"
          aria-label={t("等待你处理的节点")}
        >
          <button
            type="button"
            className={`teamwork-waiting-pill${waitingPanelOpen ? " is-active" : ""}`}
            onClick={() => openWaitingNode()}
          >
            <Bell size={14} aria-hidden="true" />
            <span>
              {waitingCount === 1
                ? t("1 个节点在等你")
                : t("{0} 个节点在等你", waitingCount)}
            </span>
          </button>
          <div className="teamwork-waiting-bar-chips">
            {activeWaitingNodes.map(item => {
              const kind = waitingNodeKind(item, waitingCardStates[item.key]);
              const activeChip = waitingPanelOpen && focusedWaitingNodeId === item.node.id;
              return (
                <button
                  key={item.key}
                  type="button"
                  className={`teamwork-waiting-chip${activeChip ? " is-active" : ""}${!item.hostOnline ? " is-offline" : ""}`}
                  onClick={() => openWaitingNode(item.node.id)}
                >
                  <strong>{item.node.conversationTitle || item.node.botName}</strong>
                  <small>
                    {!item.hostOnline
                      ? t("已断开")
                      : item.readOnly
                        ? t("只读模式")
                        : item.pendingApproval.title ||
                          (kind === "question" ? t("等你回答") : kind === "text_reply" ? t("等你回复") : t("待你确认"))}
                  </small>
                </button>
              );
            })}
          </div>
          {phoneView && phoneFocusId && (
            <button type="button" className="teamwork-phone-locate" onClick={() => focusPhoneNode(phoneFocusId)}>{t("定位提问")}</button>
          )}
          {!phoneView && liveFocusedWaiting &&
            downstreamNodeLabels(liveFocusedWaiting.node.id, displayNodes, config.edges).length > 0 && (
              <span className="teamwork-waiting-bar-downstream-pill">
                {t("下游已暂停")}
              </span>
            )}
        </div>
      )}

      {/* Inline Cross-Host Exact-Direction Permission Bar */}
      {phoneView && currentWorkflow && (phoneLoadFailed || phoneStale) && (
        <div className="teamwork-perm-bar" role="alert">
          {phoneStale ? t("工作流已变化，请返回列表重新打开。") : t("工作流不可用，请返回列表重试。")}
        </div>
      )}
      {phoneView && currentWorkflow && !onlineTeamworkConnection(target) && (
        <div className="teamwork-perm-bar" role="status">{t("主机离线")}</div>
      )}
      {phoneView && missingPermissions.length > 0 && (
        <div className="teamwork-perm-bar" role="status">{t("请先在电脑上检查跨主机通信授权。")}</div>
      )}
      {!phoneView && permissionChecks.length > 0 && (
        <div
          className={`teamwork-perm-bar${missingPermissions.length > 0 ? "" : " is-ready"}`}
          role="region"
          aria-label={t("跨主机通信权限检查")}
        >
          <span className="teamwork-perm-title">
            {missingPermissions.length > 0 ? <ShieldAlert size={15} /> : <ShieldCheck size={15} />}
            {missingPermissions.length > 0
              ? t("检测到 {0} 条跨主机连线尚未开启通信，可直接勾选放行：", missingPermissions.length)
              : t("跨主机通信权限已全部就绪（按 Bot/Host 精确方向）")}
          </span>
          {permissionChecks.map(check => {
            const allowed = check.status === "allowed";
            const busy = togglingPermKey === check.direction.key;
            const disabled = !check.canToggle || busy;
            const label = `${check.direction.sourceHostName} · ${check.direction.sourceBotName} → ${check.direction.targetHostName} · ${check.direction.targetBotName}`;
            const statusReason =
              check.status === "host_offline"
                ? unavailableInBrowser(check.direction.targetHostPublicKey) ? browserPeerRouteGuidance() : t("接收主机离线")
                : check.status === "not_in_network"
                  ? t("两台主机尚未加入同一网络")
                  : check.status === "owner_required"
                    ? t("需要接收主机所有者权限")
                    : undefined;
            return (
              <label
                key={check.direction.key}
                className={`teamwork-perm-chip ${allowed ? "is-allowed" : ""} ${disabled ? "is-blocked" : ""}`}
                title={statusReason ?? t("勾选以允许此方向的跨主机通信")}
              >
                <input
                  type="checkbox"
                  checked={allowed}
                  disabled={disabled}
                  onChange={e => { void handleToggleCrossHostPermission(check, e.target.checked); }}
                />
                <span>{label}</span>
                {busy && <LoaderCircle size={12} className="spin" />}
                {statusReason && <small>({statusReason})</small>}
              </label>
            );
          })}
        </div>
      )}

      {runStorageFailure && (
        <div className="teamwork-perm-bar" role="alert">
          {t("本次 Team work 运行记录未能保存到本地存储。")}
        </div>
      )}

      {runSyncPending && (
        <div className="teamwork-perm-bar" role="status">
          {t("本机已结束 Team work 运行，正在等待主机确认。")}
        </div>
      )}

      {phoneView && cycle && <div className="teamwork-perm-bar" role="alert">{t("存在未限制次数的循环，请在电脑上修改流程。")}</div>}
      {!phoneView && cycle && !pendingLeaveAction && (
        <div className="teamwork-perm-bar teamwork-cycle-notice" role={blockedByCycle ? "alert" : "status"}>
          <span className="teamwork-cycle-message">
            {blockedByCycle && <strong>{t("任务没有启动。")} </strong>}
            {t("{0} 会循环交接，没有次数上限。请打开「{1}」连线，在「会话关系」里选「审查回路」并设置「最大返工次数」，或删除这条线。也可以先保存草稿。", cycle.nodeIds.map(canvasNodeLabel).join(" → "), cycleEdgeLabel)}
            {" "}{t("修改后请检查是否还有其他循环。")}
          </span>
          <button type="button" className="teamwork-btn teamwork-cycle-action" onClick={() => {
            setSelectedNodeId(undefined);
            setSelectedEdgeId(cycle.edge.id);
          }}>
            {t("打开连线 {0}", cycleEdgeLabel)}
          </button>
        </div>
      )}

      {!pendingLeaveAction && (visibleError || statusBanner) && (
        <div
          className="teamwork-perm-bar"
          style={{
            background: visibleError ? "color-mix(in srgb, #ef4444 10%, var(--surface))" : "color-mix(in srgb, #10b981 10%, var(--surface))",
            justifyContent: "space-between",
          }}
          role={visibleError ? "alert" : "status"}
        >
          <span>{visibleError || statusBanner}</span>
          <button
            type="button"
            className="teamwork-node-mini-btn"
            onClick={() => { setErrorBanner(""); setStatusBanner(""); }}
          >
            <X size={13} />
          </button>
        </div>
      )}

      <div className="teamwork-body">
        {/* Left Network-Wide Palette: Drag Existing Conversations OR Bots */}
        {!phoneView && paletteOpen && <aside className="teamwork-palette" aria-label={t("网络会话与 Bot 列表")}>
          <div className="teamwork-palette-tabs" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={paletteTab === "conversations"}
              className={paletteTab === "conversations" ? "is-active" : ""}
              onClick={() => setPaletteTab("conversations")}
            >
              {t("已有会话")}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={paletteTab === "bots"}
              className={paletteTab === "bots" ? "is-active" : ""}
              onClick={() => setPaletteTab("bots")}
            >
              {t("新建 Bot 会话")}
            </button>
          </div>
          <label className="teamwork-palette-search">
            <Search size={14} />
            <input
              value={paletteQuery}
              onChange={e => setPaletteQuery(e.target.value)}
              placeholder={paletteTab === "conversations" ? t("搜索全网会话或主机…") : t("搜索全网 Bot 或主机…")}
            />
            {paletteQuery && (
              <button type="button" className="teamwork-node-mini-btn" onClick={() => setPaletteQuery("")}>
                <X size={12} />
              </button>
            )}
          </label>
          <p className="teamwork-palette-hint">
            {paletteTab === "conversations"
              ? t("拖动已有会话到右侧画布直接使用原上下文；支持跨主机拖入。")
              : t("拖动 Bot 到右侧画布，运行时在所属主机创建专属对话。")}
          </p>

          <div className="teamwork-palette-list">
            {paletteGroups.map(({ host, bots, allBots, conversations }) => {
              const online = host.connection?.state.status === "online";
              const itemsCount = paletteTab === "conversations" ? conversations.length : bots.length;
              if (itemsCount === 0) return null;
              return (
                <div key={host.host.registrationId} style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  <div className="teamwork-host-group-title">
                    <span className={`teamwork-host-dot ${online ? "is-online" : ""}`} />
                    <span>{host.host.name}</span>
                    <span>· {itemsCount}</span>
                  </div>
                  {host.connection ? (
                  <AvatarProvider connection={host.connection} conversations={conversations} directory={allBots}>
                    {paletteTab === "conversations"
                      ? conversations.map(conv => {
                          const botId = conv.botIds[0]!;
                          const bot = allBots.find(b => b.id === botId);
                          const payload: DragPayload = {
                            kind: "conversation",
                            hostId: host.host.id,
                            hostPublicKey: host.host.publicKey,
                            hostName: host.host.name,
                            botId,
                            botName: bot?.name ?? botId,
                            conversationId: conv.id,
                            conversationTitle: conv.title,
                          };
                          return (
                            <div
                              key={`${host.host.id}:${conv.id}`}
                              className="teamwork-palette-item"
                              draggable
                              onDragStart={e => {
                                e.dataTransfer.setData(DRAG_MIME, JSON.stringify(payload));
                                e.dataTransfer.effectAllowed = "copy";
                              }}
                            >
                              <Avatar kind="bot" id={botId} name={bot?.name ?? conv.title} size={28} />
                              <div className="teamwork-palette-item-copy">
                                <strong>{conv.title}</strong>
                                <small>{bot?.name ?? botId}</small>
                              </div>
                              <button
                                type="button"
                                className="teamwork-palette-add"
                                title={t("添加到画布")}
                                onClick={() => addNodeToCanvas(payload)}
                              >
                                <Plus size={14} />
                              </button>
                            </div>
                          );
                        })
                      : bots.map(bot => {
                          const payload: DragPayload = {
                            kind: "bot",
                            hostId: host.host.id,
                            hostPublicKey: host.host.publicKey,
                            hostName: host.host.name,
                            botId: bot.id,
                            botName: bot.name,
                          };
                          return (
                            <div
                              key={`${host.host.id}:${bot.id}`}
                              className="teamwork-palette-item"
                              draggable
                              onDragStart={e => {
                                e.dataTransfer.setData(DRAG_MIME, JSON.stringify(payload));
                                e.dataTransfer.effectAllowed = "copy";
                              }}
                            >
                              <Avatar kind="bot" id={bot.id} name={bot.name} size={28} />
                              <div className="teamwork-palette-item-copy">
                                <strong>{bot.name}</strong>
                                <small>{bot.engine || "Bot"} · {t("专用对话 · 运行时创建")}</small>
                              </div>
                              <button
                                type="button"
                                className="teamwork-palette-add"
                                title={t("添加到画布")}
                                onClick={() => addNodeToCanvas(payload)}
                              >
                                <Plus size={14} />
                              </button>
                            </div>
                          );
                        })}
                  </AvatarProvider>
                  ) : null}
                </div>
              );
            })}
          </div>
        </aside>}

        {/* Main Interactive Canvas Stage */}
        <div
          ref={phoneView ? undefined : stageRef}
          tabIndex={phoneView ? -1 : 0}
          role="group"
          aria-label={t("工作流画布")}
          onKeyDown={handleStageKeyDown}
          onBlur={event => {
            if (!event.currentTarget.contains(event.relatedTarget)) setSpacePressed(false);
          }}
          className={`teamwork-stage-wrap ${panning ? "is-panning" : ""} ${dropActive ? "is-drop-target" : ""} ${waitingPanelOpen ? "is-focus-open" : ""}`}
          onDragOver={phoneView ? undefined : handleStageDragOver}
          onDragLeave={() => setDropActive(false)}
          onDrop={phoneView ? undefined : handleStageDrop}
          onPointerDown={phoneView ? undefined : handleStagePointerDown}
          onPointerMove={phoneView ? undefined : handleStagePointerMove}
          onPointerUp={phoneView ? undefined : handleStagePointerUp}
        >
          {!phoneView && <TeamworkAssistantPanel key={assistantScope + String(assistantCollapsed)} options={editors} selectedKey={assistantKey}
            renderAvatar={(option, size) => {
              const entry = avatarHosts.get(option.hostPublicKey);
              if (!entry?.host.connection) return <BotIcon size={size} />;
              const chat = option.conversationId ? entry.chats.get(option.conversationId) : undefined;
              return <AvatarProvider connection={entry.host.connection} conversations={entry.host.directory?.conversations ?? []}
                directory={entry.host.directory?.bots}>
                {chat ? <ConversationAvatar conversation={chat} size={size} />
                  : <Avatar kind="bot" id={option.botId} name={option.botName} size={size} />}
              </AvatarProvider>;
            }}
            onSelect={selectAssistantEditor} onSubmit={editWithAssistant} messages={assistantMessages} onResetThread={clearAssistantThread}
            defaultCollapsed={assistantCollapsed} disabled={saving || running}
            busy={assistantBusy} status={assistantStatus} error={assistantError} />}
          {keyboardConnectFrom && (
            <div className="teamwork-keyboard-connect-hint" role="status">
              {t("选择目标节点，按 Enter 完成连线，或按 Esc 取消。")}
            </div>
          )}
          {phoneView && !config.nodes.length && (
            <div className="teamwork-empty-canvas" role="status">
              <Workflow size={32} />
              {phoneLoadFailed ? t("工作流不可用，请返回列表重试。") : currentWorkflow ? t("请在电脑上添加节点。") : t("正在打开 Team work…")}
            </div>
          )}
          {!phoneView && config.nodes.length === 0 && (
            <div className="teamwork-empty-canvas">
              <Workflow size={34} strokeWidth={1.6} />
              <h2>{t("把会话或 Bot 拖到这里，连线组成 Team work")}</h2>
              <p>
                {t("拖入已有会话沿用原上下文，拖入 Bot 自动建新对话；从节点右侧圆点拖出连线，点击连线即可在线上直接安排任务，支持跨主机协作与自动代答。")}
              </p>
            </div>
          )}

          <CanvasPlane phone={phoneView} planeRef={stageRef} handlers={stageProps}>
          <div
            className="teamwork-canvas-world"
            data-phone-measuring={phoneView && !phoneMeasured ? "" : undefined}
            style={{ transform: `translate(${viewport.x}px, ${viewport.y}px) scale(${viewport.zoom})` }}
          >
            {/* SVG Edges + Flowing Execution Particles + Snap Alignment Guides */}
            <svg className="teamwork-edges-svg" aria-hidden="true">
              <defs>
                {(
                  [
                    ["idle", "#6b7280"],
                    ["stopped", "#6b7280"],
                    ["running", "#2563eb"],
                    ["completed", "#10b981"],
                    ["blocked_permission", "#f59e0b"],
                    ["failed", "#ef4444"],
                    ["disconnected", "#9ca3af"],
                  ] as const
                ).map(([name, color]) => (
                  <marker
                    key={name}
                    id={`tw-arrow-${name}`}
                    viewBox="0 0 10 10"
                    refX="8.5"
                    refY="5"
                    markerWidth="7"
                    markerHeight="7"
                    orient="auto-start-reverse"
                  >
                    <path d="M 1 1.5 L 9 5 L 1 8.5 z" fill={color} />
                  </marker>
                ))}
              </defs>

              {guides.map((g, idx) =>
                g.axis === "x" ? (
                  <line key={idx} className="teamwork-guide-line" x1={g.value} y1={g.from} x2={g.value} y2={g.to} />
                ) : (
                  <line key={idx} className="teamwork-guide-line" x1={g.from} y1={g.value} x2={g.to} y2={g.value} />
                ),
              )}

              {config.edges.map(edge => {
                const geom = edgeGeometries.get(edge.id);
                if (!geom) return null;
                const status = effectiveEdgeStatus(edge);
                const isSelected = selectedEdgeId === edge.id;
                const pathId = `tw-edge-path-${edge.id}`;
                return (
                  <g
                    key={edge.id}
                    data-from={edge.fromNodeId}
                    data-to={edge.toNodeId}
                    className={`teamwork-edge-group is-${status} ${isSelected ? "is-selected" : ""}`}
                  >
                    {!phoneView && <path
                      className="teamwork-edge-hit"
                      d={geom.d}
                      onClick={e => {
                        e.stopPropagation();
                        setSelectedEdgeId(edge.id);
                        setSelectedNodeId(undefined);
                      }}
                    />}
                    <path
                      id={pathId}
                      className="teamwork-edge-path"
                      d={geom.d}
                      markerEnd={`url(#tw-arrow-${status})`}
                    />
                    {status === "running" && (
                      <>
                        <path className="teamwork-edge-flow" d={geom.d} />
                        <circle className="teamwork-edge-orb" r="4.2">
                          <animateMotion dur="1.35s" repeatCount="indefinite" rotate="auto">
                            <mpath href={`#${pathId}`} />
                          </animateMotion>
                        </circle>
                        <circle className="teamwork-edge-orb" r="3" opacity="0.65">
                          <animateMotion dur="1.35s" begin="0.65s" repeatCount="indefinite" rotate="auto">
                            <mpath href={`#${pathId}`} />
                          </animateMotion>
                        </circle>
                      </>
                    )}
                  </g>
                );
              })}

              {draftLinePath && <path className="teamwork-edge-draft" d={draftLinePath} />}
            </svg>

            {/* Interactive Edge Task Pills */}
            {config.edges.map(edge => {
              const geom = edgeGeometries.get(edge.id);
              if (!geom) return null;
              const status = effectiveEdgeStatus(edge);
              const runEdge = activeRun?.edgeStates[edge.id];
              const isSelected = selectedEdgeId === edge.id;
              const pillText = edgeLabel(edge, status);
              const isChip = geom.labelMode === "chip";
              const isShrunk = geom.labelMode === "shrunk";
              const showDuration = shouldShowEdgeDuration(geom.labelMode, geom.labelMaxWidth, status, runEdge?.durationMs);
              const tooltip = buildEdgeTooltipData(edge, config.edges, status, pillText, geom, runEdge?.durationMs);
              const describedBy = activeTooltipEdge?.edge.id === edge.id ? edgeTooltipId : undefined;
              const iconSize = isChip ? 11 : 12;
              const pillStyle = isChip
                ? { left: geom.labelX, top: geom.labelY }
                : geom.labelMaxWidth < EDGE_LABEL_MAX_WIDTH
                  ? { left: geom.labelX, top: geom.labelY, maxWidth: geom.labelMaxWidth }
                  : { left: geom.labelX, top: geom.labelY };

              return (
                <button
                  key={`pill-${edge.id}`}
                  type="button"
                  disabled={phoneView}
                  data-edge-id={edge.id}
                  data-label-mode={geom.labelMode}
                  aria-label={tooltip.accessibleLabel}
                  aria-describedby={describedBy}
                  className={`teamwork-edge-pill is-${status} ${isSelected ? "is-selected" : ""} ${isShrunk ? "is-shrunk" : ""} ${isChip ? "is-chip" : ""} ${cycleEdgeIds.has(edge.id) ? "is-unbounded-cycle" : ""}`}
                  style={pillStyle}
                  onMouseEnter={() => setHoveredEdgeId(edge.id)}
                  onMouseLeave={() => setHoveredEdgeId(prev => (prev === edge.id ? undefined : prev))}
                  onFocus={() => setFocusedEdgeId(edge.id)}
                  onBlur={() => setFocusedEdgeId(prev => (prev === edge.id ? undefined : prev))}
                  onClick={e => {
                    e.stopPropagation();
                    setSelectedEdgeId(edge.id);
                    setSelectedNodeId(undefined);
                  }}
                >
                  {status === "blocked_permission" && <ShieldAlert size={iconSize} aria-hidden="true" />}
                  {status === "disconnected" && <WifiOff size={iconSize} aria-hidden="true" />}
                  {status === "completed" && (
                    isChip
                      ? <Check size={12} strokeWidth={2.5} aria-hidden="true" />
                      : <CheckCircle2 size={12} aria-hidden="true" />
                  )}
                  {status === "running" && <Sparkles size={iconSize} aria-hidden="true" />}
                  {status === "failed" && (
                    isChip
                      ? <X size={12} strokeWidth={2.5} aria-hidden="true" />
                      : <CircleAlert size={12} aria-hidden="true" />
                  )}
                  {status === "stopped" && <Square size={isChip ? 9 : 10} fill="currentColor" aria-hidden="true" />}
                  {status === "idle" && isChip && (
                    edge.taskPrompt.trim()
                      ? <FileText size={iconSize} aria-hidden="true" />
                      : edge.relation === "review_loop"
                        ? <Repeat size={iconSize} aria-hidden="true" />
                        : <ArrowRight size={iconSize} aria-hidden="true" />
                  )}
                  {!isChip && (
                    <span
                      ref={el => {
                        if (el) pillSpanRefs.current.set(edge.id, el);
                        else pillSpanRefs.current.delete(edge.id);
                      }}
                    >
                      {pillText}
                    </span>
                  )}
                  {showDuration && runEdge?.durationMs !== undefined && (
                    <small>{formatEdgeDuration(runEdge.durationMs)}</small>
                  )}
                </button>
              );
            })}

            {/* Interactive Nodes */}
            {displayNodes.map(node => {
              const status = effectiveNodeStatus(node);
              const host = hosts.find(h => h.host.publicKey === node.hostPublicKey) ?? hosts.find(h => h.host.id === node.hostId);
              const hostOnline = !!host?.connection && !host.blocked && host.connection.state.status === "online";
              const nodeRun = activeRun?.nodeStates[node.id];
              const recovery = activeRun && nodeRun?.error === "node_host_disconnected"
                ? teamworkContinuation(config, activeRun, node.id) : undefined;
              const canWake = liveWakeAvailable && nodeRun?.status === "disconnected" && !nodeRun.pendingApproval;
              const canContinue = (!phoneView || phoneReady) && hostOnline && !host?.connection?.isReadOnly && host?.host.publicKey === node.hostPublicKey && !graphDirty
                && !unavailableInBrowser(node.hostPublicKey) && (canWake || (!running && savedResumeAvailable && recovery === "continue"));
              const isSelected = selectedNodeId === node.id;
              const isReplacing = !running && replacingNodeId === node.id;
              const isConnectTarget = !!connectingFrom && hoverTargetNodeId === node.id && connectingFrom.nodeId !== node.id;
              const nodeChat = node.conversationId
                ? host?.directory?.conversations.find(c => c.id === node.conversationId)
                : undefined;
              const waitingEntry = waitingNodeById.get(node.id);
              const waitingState = waitingEntry ? waitingCardStates[waitingEntry.key] : undefined;
              const isWaitingOnOwner = !!waitingEntry && waitingState?.status !== "resolved";
              const waitingKind = waitingEntry ? waitingNodeKind(waitingEntry, waitingState) : undefined;
              const waitingQuestionCount =
                waitingState && (waitingState.status === "ready" || waitingState.status === "offline")
                  ? waitingState.questionData?.questions.length
                  : undefined;
              const identity = <>
                    <span className="teamwork-node-avatar" aria-hidden="true">
                      {host?.connection ? (
                        <AvatarProvider
                          connection={host.connection}
                          conversations={host.directory?.conversations ?? []}
                          directory={host.directory?.bots ?? []}
                        >
                          {nodeChat ? (
                            <ConversationAvatar conversation={nodeChat} size={32} />
                          ) : (
                            <Avatar kind="bot" id={node.botId} name={node.botName} size={32} />
                          )}
                        </AvatarProvider>
                      ) : (
                        <BotIcon size={24} />
                      )}
                    </span>
                    <span className="teamwork-node-copy">
                      <strong title={node.conversationTitle || node.botName}>
                        {node.conversationTitle || node.botName}
                      </strong>
                      <small>
                        {node.botName} · {node.kind === "conversation" ? t("已有会话") : t("新建对话")}
                      </small>
                    </span>
              </>;
              const isWaitingFocused = waitingPanelOpen && focusedWaitingNodeId === node.id && isWaitingOnOwner;

              return (
                <article
                  key={node.id}
                  data-node-id={node.id}
                  data-teamwork-phone-node={phoneView ? node.id : undefined}
                  tabIndex={0}
                  role="group"
                  aria-label={node.conversationTitle || node.botName}
                  onFocus={event => {
                    if (!phoneView && event.target === event.currentTarget && !focusingNotice.current) {
                      setSelectedNodeId(node.id);
                      setSelectedEdgeId(undefined);
                    }
                  }}
                  onKeyDown={event => {
                    if (event.target !== event.currentTarget) return;
                    if (phoneView) {
                      if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault();
                        focusPhoneNode(node.id);
                      }
                      return;
                    }
                    if (event.key !== "Enter") return;
                    event.preventDefault();
                    if (keyboardConnectFrom && keyboardConnectFrom !== node.id) {
                      connectNodes(keyboardConnectFrom, node.id);
                      setKeyboardConnectFrom(undefined);
                    } else {
                      setSelectedNodeId(node.id);
                      setSelectedEdgeId(undefined);
                    }
                  }}
                  className={`teamwork-node is-${status} ${isWaitingOnOwner ? "is-waiting-owner" : ""} ${isWaitingFocused ? "is-waiting-focused" : ""} ${isSelected ? "is-selected" : ""} ${draggingNodeId === node.id ? "is-dragging" : animatingLayout ? "is-animating-layout" : ""} ${isConnectTarget ? "is-connect-target" : ""}`}
                  style={phoneView ? { left: nodeBoxes.get(node.id)?.x, top: nodeBoxes.get(node.id)?.y, width: nodeBoxes.get(node.id)?.w } : { left: node.x, top: node.y }}
                  onPointerDown={phoneView ? undefined : e => {
                    if (e.button !== 0) return;
                    const targetEl = e.target as HTMLElement;
                    if (targetEl.closest(".teamwork-port")) return;
                    const insideIdentity = !!targetEl.closest(".teamwork-node-identity");
                    if (!insideIdentity && targetEl.closest("button")) return;
                    e.stopPropagation();
                    if (!insideIdentity) e.currentTarget.focus({ preventScroll: true });
                    setKeyboardConnectFrom(undefined);
                    setSelectedNodeId(node.id);
                    setSelectedEdgeId(undefined);
                    if (replacingNodeId && replacingNodeId !== node.id) setReplacingNodeId(undefined);
                    dragOrigin.current = {
                      nodeId: node.id,
                      startX: e.clientX,
                      startY: e.clientY,
                      nodeX: node.x,
                      nodeY: node.y,
                      preDragConfig: configRef.current,
                      startBox: nodeBoxes.get(node.id)!,
                      startEdges: edgeGeometries,
                      moved: false,
                      dragged: false,
                    };
                  }}
                  onPointerEnter={() => {
                    if (connectingFrom && connectingFrom.nodeId !== node.id) {
                      setHoverTargetNodeId(node.id);
                    }
                  }}
                  onPointerLeave={() => {
                    if (hoverTargetNodeId === node.id) setHoverTargetNodeId(undefined);
                  }}
                >
                  <div className="teamwork-node-head">
                    <span className="teamwork-node-host" title={node.hostName}>
                      <span className={`teamwork-host-dot ${hostOnline ? "is-online" : ""}`} />
                      {node.hostName}
                    </span>
                    <span className={`teamwork-node-status is-${canContinue ? "resumable" : isWaitingOnOwner && hostOnline ? "blocked" : status}`}
                      title={recovery === "unconfirmed" ? t("任务可能已经发出，请先查看原对话。") : undefined}>
                      {!isWaitingOnOwner && status === "running" && <LoaderCircle size={11} className="spin" />}
                      {!isWaitingOnOwner && status === "completed" && <Check size={11} />}
                      {!canContinue && !recovery && status === "disconnected" && <WifiOff size={11} />}
                      {canContinue ? t("可继续") : recovery === "unconfirmed" ? t("结果待确认")
                        : status === "disconnected" && activeRun?.status === "running"
                        ? t("等待主机恢复")
                        : status === "disconnected" && unavailableInBrowser(node.hostPublicKey)
                        ? browserPeerRouteLabel()
                        : isWaitingOnOwner && hostOnline
                          ? (waitingKind === "question" ? t("等你回答") : waitingKind === "text_reply" ? t("等你回复") : t("待你确认"))
                          : nodeDisplayStatusLabel(status)}
                    </span>
                  </div>

                  {phoneView ? <div className="teamwork-node-main">{identity}</div> : (
                  <button
                    type="button"
                    ref={el => {
                      if (el) nodeIdentityRefs.current.set(node.id, el);
                      else nodeIdentityRefs.current.delete(node.id);
                    }}
                    className={`teamwork-node-main teamwork-node-identity${isReplacing ? " is-replacing" : ""}`}
                    disabled={running}
                    aria-haspopup="dialog"
                    aria-expanded={isReplacing}
                    aria-controls={isReplacing ? replacePickerId : undefined}
                    aria-label={running
                      ? (node.conversationTitle || node.botName)
                      : t("替换节点 Agent：{0}", node.conversationTitle || node.botName)}
                    title={running ? t("运行中不可替换 Agent") : t("点击替换此节点的 Bot 或会话")}
                    onClick={e => {
                      e.stopPropagation();
                      if (running || connectingFrom || panning) return;
                      if (suppressIdentityClickRef.current === node.id) {
                        suppressIdentityClickRef.current = undefined;
                        return;
                      }
                      setSelectedNodeId(node.id);
                      setSelectedEdgeId(undefined);
                      setReplacingNodeId(current => (current === node.id ? undefined : node.id));
                    }}
                  >
                    {identity}
                    {!running && (
                      <span className="teamwork-node-replace-cue" aria-hidden="true">
                        <ArrowLeftRight size={11} />
                        <span>{t("替换")}</span>
                      </span>
                    )}
                  </button>
                  )}

                  {isWaitingOnOwner && nodeRun?.pendingApproval && (
                    <div className="teamwork-approval-callout">
                      <span>
                        {waitingQuestionCount
                          ? waitingQuestionCount === 1
                            ? t("1 个问题等你确认")
                            : t("{0} 个问题等你确认", waitingQuestionCount)
                          : nodeRun.pendingApproval.title ||
                            (waitingKind === "question"
                              ? t("等你回答")
                              : waitingKind === "text_reply" ? t("{0} 问了你一句", node.botName) : t("待你确认"))}
                      </span>
                      <button
                        type="button"
                        inert={phoneView && controls.overview}
                        onClick={e => {
                          e.stopPropagation();
                          openWaitingNode(node.id);
                        }}
                      >
                        {waitingKind === "question" ? t("去回答") : waitingKind === "text_reply" ? t("去回复") : t("去确认")}
                      </button>
                    </div>
                  )}

                  {node.role && <div className="teamwork-node-role" title={node.role}>{node.role}</div>}
                  {nodeRun?.outputExcerpt && (
                    <div className="teamwork-node-role" style={node.role ? { opacity: 0.9, borderLeft: "2px solid var(--accent, #2563eb)", paddingLeft: 6 } : undefined} title={nodeRun.outputExcerpt}>
                      {nodeRun.outputExcerpt}
                    </div>
                  )}

                  {(!phoneView || canContinue) && <div className="teamwork-node-actions">
                    <div style={{ display: "flex", gap: 4 }}>
                      {!phoneView && node.conversationId && (
                        <button
                          type="button"
                          className="teamwork-node-mini-btn"
                          title={t("打开原对话")}
                          onClick={e => {
                            e.stopPropagation();
                            guardUnsaved(() => openConversation(node.hostId, node.conversationId!));
                          }}
                        >
                          <ExternalLink size={11} />
                          {t("对话")}
                        </button>
                      )}
                      {canContinue && (
                        <button
                          type="button"
                          className="teamwork-node-mini-btn teamwork-node-continue"
                          inert={phoneView && controls.overview}
                          title={t("继续执行")}
                          disabled={saving || !!wakingNode}
                          onClick={e => {
                            e.stopPropagation();
                            void (canWake ? wakeCoordinator(node.id) : handleRetryNode(node.id));
                          }}
                        >
                          {wakingNode === node.id ? <LoaderCircle size={11} className="spin" /> : <Play size={11} fill="currentColor" />}
                          {t("继续")}
                        </button>
                      )}
                      {!phoneView && status === "failed" && activeRun?.status === "failed" && nodeRun?.error !== "node_host_disconnected" && (
                        <button
                          type="button"
                          className="teamwork-node-mini-btn"
                          disabled={running || saving}
                          onClick={e => {
                            e.stopPropagation();
                            void handleRetryNode(node.id);
                          }}
                        >
                          <RotateCcw size={11} />
                          {t("重试")}
                        </button>
                      )}
                    </div>
                    {!phoneView && <button
                      type="button"
                      className="teamwork-node-mini-btn"
                      title={t("从画布移除节点（不删除原对话）")}
                      onClick={e => {
                        e.stopPropagation();
                        updateConfig(prev => ({
                          ...prev,
                          nodes: prev.nodes.filter(n => n.id !== node.id),
                          edges: prev.edges.filter(edge => edge.fromNodeId !== node.id && edge.toNodeId !== node.id),
                        }));
                        if (selectedNodeId === node.id) setSelectedNodeId(undefined);
                        if (replacingNodeId === node.id) setReplacingNodeId(undefined);
                      }}
                    >
                      <X size={12} />
                    </button>}
                  </div>}

                  {!phoneView && <>
                  {/* 4-Way Drag-to-Connect Ports */}
                  <div
                    className="teamwork-port teamwork-port-top"
                    title={t("拖出连线到其他会话节点")}
                    onPointerDown={e => {
                      if (e.button !== 0) return;
                      e.stopPropagation();
                      startConnecting(node.id, "top");
                    }}
                  />
                  <button
                    type="button"
                    className="teamwork-port teamwork-port-right"
                    title={t("拖出连线到其他会话节点")}
                    aria-label={t("从此节点开始连线")}
                    aria-pressed={keyboardConnectFrom === node.id}
                    onClick={event => {
                      if (event.detail === 0) setKeyboardConnectFrom(current => current === node.id ? undefined : node.id);
                    }}
                    onPointerDown={e => {
                      if (e.button !== 0) return;
                      e.stopPropagation();
                      setKeyboardConnectFrom(undefined);
                      startConnecting(node.id, "right");
                    }}
                  />
                  <div
                    className="teamwork-port teamwork-port-bottom"
                    title={t("拖出连线到其他会话节点")}
                    onPointerDown={e => {
                      if (e.button !== 0) return;
                      e.stopPropagation();
                      startConnecting(node.id, "bottom");
                    }}
                  />
                  <div
                    className="teamwork-port teamwork-port-left"
                    title={t("拖出连线到其他会话节点")}
                    onPointerDown={e => {
                      if (e.button !== 0) return;
                      e.stopPropagation();
                      startConnecting(node.id, "left");
                    }}
                  />
                  </>}
                </article>
              );
            })}
          </div>
          </CanvasPlane>
          {phoneView && !waitingPanelOpen && config.nodes.length > 0 && (
            <PhoneZoomControls {...controls} labels={{
              zoomIn: t("放大画布"), zoomOut: t("缩小画布"), zoomLevel: t("缩放比例"),
              fitWidth: t("适合宽度"), overview: t("全览"), returnFromOverview: t("返回"),
              nodePosition: (index, count) => index + " / " + count,
              nodeCount: count => t("{0} 个节点", count),
            }} />
          )}

          {!phoneView && activeTooltipEdge && activeTooltipInView && (() => {
            const { geom, status, tooltip } = activeTooltipEdge;
            const anchorX = viewport.x + geom.labelX * viewport.zoom;
            const anchorY = viewport.y + geom.labelY * viewport.zoom;
            const halfH = ((geom.labelMode === "chip" ? EDGE_CHIP_SIZE : 24) * viewport.zoom) / 2;
            const measured = edgeTooltipSize?.key === activeTooltipKey ? edgeTooltipSize : undefined;
            const maxTooltipWidth = stageSize.width > 0 ? Math.min(264, Math.max(0, stageSize.width - 16)) : 264;
            const tooltipWidth = measured?.width ?? maxTooltipWidth;
            const tooltipHeight = measured?.height ?? 148;
            const gap = 8;
            const edgePad = 8;
            const spaceAbove = anchorY - halfH - gap - edgePad;
            const spaceBelow = stageSize.height > 0
              ? stageSize.height - (anchorY + halfH + gap + edgePad)
              : Number.POSITIVE_INFINITY;
            const placeBelow = spaceAbove < tooltipHeight && spaceBelow > spaceAbove;
            const margin = Math.min(tooltipWidth / 2 + edgePad, stageSize.width / 2);
            const clampedX = stageSize.width > 0
              ? Math.min(Math.max(anchorX, margin), stageSize.width - margin)
              : anchorX;
            let top: number;
            if (placeBelow) {
              const preferredTop = anchorY + halfH + gap;
              top = stageSize.height > 0
                ? Math.max(edgePad, Math.min(preferredTop, stageSize.height - tooltipHeight - edgePad))
                : preferredTop;
            } else {
              const preferredTop = anchorY - halfH - gap;
              const minTop = tooltipHeight + edgePad;
              const maxTop = stageSize.height > 0 ? Math.max(minTop, stageSize.height - edgePad) : Number.POSITIVE_INFINITY;
              top = Math.min(Math.max(preferredTop, minTop), maxTop);
            }
            return (
              <div
                ref={edgeTooltipRef}
                id={edgeTooltipId}
                role="tooltip"
                className={`teamwork-edge-tooltip is-${status} ${placeBelow ? "is-below" : "is-above"}`}
                style={{ left: clampedX, top }}
              >
                {tooltip.statusLine && (
                  <div className="teamwork-edge-tooltip-status">{tooltip.statusLine}</div>
                )}
                <div className="teamwork-edge-tooltip-body">{tooltip.body}</div>
              </div>
            );
          })()}

          {/* Edge Task Inspector Popover (Click any edge to arrange task & cross-host grant inline!) */}
          {!phoneView && selectedEdge && (() => {
            const fromNode = nodeById.get(selectedEdge.fromNodeId);
            const toNode = nodeById.get(selectedEdge.toNodeId);
            const permCheck = edgePermissionByEdgeId.get(selectedEdge.id);
            return (
              <section className="teamwork-inspector" aria-label={t("连线任务安排")}>
                <header>
                  <h3>{t("连线任务与关系设置")}</h3>
                  <button type="button" className="teamwork-node-mini-btn" onClick={() => setSelectedEdgeId(undefined)}>
                    <X size={14} />
                  </button>
                </header>
                <div style={{ fontSize: 12, color: "var(--muted)" }}>
                  <strong>{canvasNodeLabel(selectedEdge.fromNodeId)}</strong> ({fromNode?.hostName}) → <strong>{canvasNodeLabel(selectedEdge.toNodeId)}</strong> ({toNode?.hostName})
                </div>

                {permCheck && (
                  <label
                    className={`teamwork-perm-chip ${permCheck.status === "allowed" ? "is-allowed" : ""} ${!permCheck.canToggle ? "is-blocked" : ""}`}
                    style={{ borderRadius: 10, padding: "7px 10px" }}
                  >
                    <input
                      type="checkbox"
                      checked={permCheck.status === "allowed"}
                      disabled={!permCheck.canToggle || togglingPermKey === permCheck.direction.key}
                      onChange={e => { void handleToggleCrossHostPermission(permCheck, e.target.checked); }}
                    />
                    <span>
                      {permCheck.status === "allowed"
                        ? t("已开启跨主机定向通信")
                        : t("勾选开启此方向跨主机通信")}
                    </span>
                  </label>
                )}

                <label className="teamwork-field">
                  {t("线上交接任务安排")}
                  <textarea
                    value={selectedEdge.taskPrompt}
                    placeholder={t("例如：提取上游分析的核心结论，生成 3 个落地执行方案并标注风险。")}
                    onChange={e =>
                      updateConfig(prev => ({
                        ...prev,
                        edges: prev.edges.map(edge =>
                          edge.id === selectedEdge.id ? { ...edge, taskPrompt: e.target.value } : edge,
                        ),
                      }), true, `edge-prompt-${selectedEdge.id}`)
                    }
                  />
                </label>

                <div className="teamwork-field-row">
                  <label className="teamwork-field">
                    {t("会话关系")}
                    {/* Handoff, broadcast and merge follow the connections; a review loop is the one real choice. */}
                    <select
                      value={selectedEdge.relation === "review_loop" ? "review_loop" : "auto"}
                      onChange={e => {
                        const reviewLoop = e.target.value === "review_loop";
                        updateConfig(prev => {
                          const plain = prev.edges.map(edge => (edge.id === selectedEdge.id ? { ...edge, relation: "handoff" as const } : edge));
                          return {
                            ...prev,
                            edges: prev.edges.map(edge =>
                              edge.id === selectedEdge.id
                                ? { ...edge, relation: reviewLoop ? "review_loop" : topologyRelation({ ...edge, relation: "handoff" }, plain) }
                                : edge,
                            ),
                          };
                        });
                      }}
                    >
                      <option value="auto">
                        {t("{0}（按连线自动判断）", relationLabel(topologyRelation({ ...selectedEdge, relation: "handoff" }, config.edges.map(edge => (edge.id === selectedEdge.id ? { ...edge, relation: "handoff" as const } : edge)))))}
                      </option>
                      <option value="review_loop">{t("审查回路")}</option>
                    </select>
                  </label>
                  <label className="teamwork-field">
                    {t("连线样式")}
                    <select
                      value={selectedEdge.curveStyle}
                      onChange={e =>
                        updateConfig(prev => ({
                          ...prev,
                          edges: prev.edges.map(edge =>
                            edge.id === selectedEdge.id
                              ? { ...edge, curveStyle: e.target.value as TeamworkCurveStyle }
                              : edge,
                          ),
                        }))
                      }
                    >
                      <option value="auto">{t("智能自适应")}</option>
                      <option value="straight">{t("直线")}</option>
                      <option value="bezier">{t("平滑曲线")}</option>
                      <option value="step">{t("圆角折线")}</option>
                    </select>
                  </label>
                </div>

                <div className="teamwork-field-row">
                  {(["fromPort", "toPort"] as const).map(end => (
                    <label key={end} className="teamwork-field">
                      {end === "fromPort" ? t("起点位置") : t("终点位置")}
                      <select
                        value={selectedEdge[end] ?? "auto"}
                        onChange={e => {
                          const side = e.target.value === "auto" ? undefined : (e.target.value as PortSide);
                          updateConfig(prev => ({
                            ...prev,
                            edges: prev.edges.map(edge => {
                              if (edge.id !== selectedEdge.id) return edge;
                              const { [end]: _old, ...rest } = edge;
                              return side ? { ...rest, [end]: side } : rest;
                            }),
                          }));
                        }}
                      >
                        <option value="auto">{t("自动")}</option>
                        <option value="top">{t("上方")}</option>
                        <option value="right">{t("右侧")}</option>
                        <option value="bottom">{t("下方")}</option>
                        <option value="left">{t("左侧")}</option>
                      </select>
                    </label>
                  ))}
                </div>

                <div className="teamwork-field-row">
                  <label className="teamwork-field">
                    {t("汇聚触发条件")}
                    <select
                      value={selectedEdge.mergePolicy}
                      onChange={e =>
                        updateConfig(prev => ({
                          ...prev,
                          edges: prev.edges.map(edge =>
                            edge.id === selectedEdge.id
                              ? { ...edge, mergePolicy: e.target.value as TeamworkMergePolicy }
                              : edge,
                          ),
                        }))
                      }
                    >
                      <option value="all">{t("等全部上游完成")}</option>
                      <option value="any">{t("任一上游完成即触发")}</option>
                    </select>
                  </label>
                  <label className="teamwork-field">
                    {t("传递内容")}
                    <select
                      value={selectedEdge.payloadMode}
                      onChange={e =>
                        updateConfig(prev => ({
                          ...prev,
                          edges: prev.edges.map(edge =>
                            edge.id === selectedEdge.id
                              ? { ...edge, payloadMode: e.target.value as TeamworkPayloadMode }
                              : edge,
                          ),
                        }))
                      }
                    >
                      <option value="full_reply">{t("完整回复")}</option>
                      <option value="summary">{t("精简摘要")}</option>
                    </select>
                  </label>
                </div>

                {selectedReview?.feedbackIds.has(selectedEdge.id) && (
                  <label className="teamwork-field">
                    {t("最大返工次数")}
                    <input
                      type="number"
                      min={1}
                      max={5}
                      value={selectedEdge.maxRounds}
                      onChange={e =>
                        updateConfig(prev => ({
                          ...prev,
                          edges: prev.edges.map(edge =>
                            edge.id === selectedEdge.id
                              ? { ...edge, maxRounds: Math.min(5, Math.max(1, Number(e.target.value) || 1)) }
                              : edge,
                          ),
                        }))
                      }
                    />
                  </label>
                )}

                {selectedReview && !selectedReview.feedbackIds.has(selectedEdge.id) && (
                  <div className="teamwork-field">
                    {selectedReview.oneWayReviewIds.has(selectedEdge.id)
                      ? t("单向审查只执行一次。需要返工时，请从审阅节点连回作者。")
                      : t("正向审查边会交付每版结果，返工次数由回边控制。")}
                  </div>
                )}

                <button
                  type="button"
                  className="teamwork-btn is-danger"
                  onClick={() => {
                    updateConfig(prev => ({ ...prev, edges: prev.edges.filter(edge => edge.id !== selectedEdge.id) }));
                    setSelectedEdgeId(undefined);
                  }}
                >
                  <Unlink size={13} />
                  {t("删除此连线")}
                </button>
              </section>
            );
          })()}

          {/* Node Inspector Popover */}
          {!phoneView && selectedNode && !selectedEdge && (
            <section className="teamwork-inspector" aria-label={t("节点职责设置")}>
              <header>
                <h3>{t("节点职责与连接")}</h3>
                <button type="button" className="teamwork-node-mini-btn" onClick={() => setSelectedNodeId(undefined)}>
                  <X size={14} />
                </button>
              </header>
              <div style={{ fontSize: 12, color: "var(--muted)" }}>
                <strong>{displayNodes.find(node => node.id === selectedNode.id)?.conversationTitle || selectedNode.botName}</strong> · {selectedNode.hostName}
              </div>
              <label className="teamwork-field">
                {t("本节点角色 / 专属指令（可选）")}
                <textarea
                  value={selectedNode.role}
                  placeholder={t("例如：负责架构评审与安全边界检查，输出结构化结论。")}
                  onChange={e =>
                    updateConfig(prev => ({
                      ...prev,
                      nodes: prev.nodes.map(n => (n.id === selectedNode.id ? { ...n, role: e.target.value } : n)),
                    }), true, `node-role-${selectedNode.id}`)
                  }
                />
              </label>
              {config.nodes.length > 1 && (
                <label className="teamwork-field">
                  {t("快速连线到另一个节点")}
                  <select
                    value=""
                    onChange={e => {
                      if (e.target.value) connectNodes(selectedNode.id, e.target.value);
                    }}
                  >
                    <option value="">{t("选择下游节点…")}</option>
                    {displayNodes
                      .filter(n => n.id !== selectedNode.id && !config.edges.some(edge => edge.fromNodeId === selectedNode.id && edge.toNodeId === n.id))
                      .map(n => (
                        <option key={n.id} value={n.id}>
                          {n.conversationTitle || n.botName} ({n.hostName})
                        </option>
                      ))}
                  </select>
                </label>
              )}
            </section>
          )}

          {/* Interactive MiniMap */}
          {!phoneView && minimapData && (
            <div
              className="teamwork-minimap"
              aria-label={t("画布小地图")}
              title={t("点击小地图快速定位画布")}
              onClick={e => {
                const rect = e.currentTarget.getBoundingClientRect();
                const stageRect = stageRef.current?.getBoundingClientRect();
                if (!stageRect) return;
                const rx = (e.clientX - rect.left) / rect.width;
                const ry = (e.clientY - rect.top) / rect.height;
                const worldX = minimapData.minX + rx * minimapData.width;
                const worldY = minimapData.minY + ry * minimapData.height;
                setViewport(v => ({
                  ...v,
                  x: Math.round(stageRect.width / 2 - worldX * v.zoom),
                  y: Math.round(stageRect.height / 2 - worldY * v.zoom),
                }));
              }}
            >
              <svg viewBox={`${minimapData.minX} ${minimapData.minY} ${minimapData.width} ${minimapData.height}`}>
                {config.edges.map(edge => {
                  const from = nodeById.get(edge.fromNodeId);
                  const to = nodeById.get(edge.toNodeId);
                  if (!from || !to) return null;
                  return (
                    <line
                      key={`mm-e-${edge.id}`}
                      x1={from.x + NODE_WIDTH / 2}
                      y1={from.y + NODE_HEIGHT / 2}
                      x2={to.x + NODE_WIDTH / 2}
                      y2={to.y + NODE_HEIGHT / 2}
                      stroke="rgba(107,114,128,0.45)"
                      strokeWidth="6"
                    />
                  );
                })}
                {config.nodes.map(node => {
                  const waitingEntry = waitingNodeById.get(node.id);
                  const waitingActive = !!waitingEntry && waitingCardStates[waitingEntry.key]?.status !== "resolved";
                  const st = waitingActive ? "blocked" : effectiveNodeStatus(node);
                  const fill =
                    st === "running"
                      ? "#2563eb"
                      : st === "completed"
                        ? "#10b981"
                        : st === "failed"
                          ? "#ef4444"
                          : st === "blocked"
                            ? "#f59e0b"
                            : st === "disconnected"
                              ? "#9ca3af"
                              : "#64748b";
                  return (
                    <rect
                      key={`mm-n-${node.id}`}
                      x={node.x}
                      y={node.y}
                      width={NODE_WIDTH}
                      height={NODE_HEIGHT}
                      rx={22}
                      fill={fill}
                      opacity={0.85}
                    />
                  );
                })}
                {stageSize.width > 0 && stageSize.height > 0 && (
                  <rect
                    className="teamwork-minimap-viewport"
                    x={-viewport.x / viewport.zoom}
                    y={-viewport.y / viewport.zoom}
                    width={stageSize.width / viewport.zoom}
                    height={stageSize.height / viewport.zoom}
                  />
                )}
              </svg>
            </div>
          )}

          {/* Zoom Controls */}
          {!phoneView && <div className="teamwork-zoom-pill">
            <button type="button" aria-label={t("缩小画布")} onClick={() => setViewport(v => ({ ...v, zoom: Math.max(0.4, Number((v.zoom - 0.1).toFixed(2))) }))}>
              <Minus size={12} />
            </button>
            <span>{Math.round(viewport.zoom * 100)}%</span>
            <button type="button" aria-label={t("放大画布")} onClick={() => setViewport(v => ({ ...v, zoom: Math.min(1.8, Number((v.zoom + 0.1).toFixed(2))) }))}>
              <Plus size={12} />
            </button>
          </div>}

          {/* Scheme C: Centered Floating Focus Answer Card (Desktop) / Bottom Sheet (Mobile) */}
          {waitingPanelOpen && (!phoneView || phoneReady) && (
            <div ref={focusCardWrapRef} className="teamwork-focus-anchor">
              <TeamworkInlineFocusCard
                questionsOnly={phoneView}
                waitingNodes={waitingNodes}
                cardStates={waitingCardStates}
                submissionGuard={waitingSubmissionGuard}
                submissionTick={waitingSubmissionTick}
                focusedNodeId={focusedWaitingNodeId}
                transitionNotice={waitingTransitionNotice}
                nodes={displayNodes}
                edges={config.edges}
                activeRun={activeRun}
                frozenSession={frozenFocusSession}
                drafts={waitingDrafts}
                onDraftChange={handleWaitingDraftChange}
                onSelectNode={nodeId => {
                  setWaitingTransitionNotice("");
                  setFocusedWaitingNodeId(nodeId);
                  window.requestAnimationFrame(() => focusWaitingCanvasNode(nodeId));
                }}
                onOpenConversation={(hostId, conversationId) =>
                  guardUnsaved(() => openConversation(hostId, conversationId))
                }
                onRetryLoad={retryWaitingCard}
                onRefreshAfterSubmit={refreshWaitingCards}
                onMarkResolved={markWaitingCardResolved}
                onTextReply={answerWaitingTextQuestion}
                onClose={collapseWaitingPanel}
              />
            </div>
          )}

          {/* Compact 1-Line Collapsed Resume Bar when user clicked "先收起" */}
          {(!phoneView || phoneReady) && !waitingPanelOpen && waitingCollapsedByUser && collapsedItem && (
            <div
              className="teamwork-focus-collapsed-bar"
              role="region"
              aria-label={t("已收起待回答卡片")}
            >
              <span className="teamwork-focus-collapsed-copy">
                <span className="teamwork-waiting-dot" aria-hidden="true" />
                <strong>
                  {collapsedItem.node.conversationTitle || collapsedItem.node.botName}
                </strong>
                <small>({collapsedItem.node.hostName})</small>
                {hasNonEmptyDraftValues(waitingDrafts[collapsedItem.key]) && (
                  <span className="teamwork-focus-draft-pill">{t("已保留草稿")}</span>
                )}
              </span>
              <button
                type="button"
                className="teamwork-btn teamwork-focus-resume-btn"
                onClick={() => {
                  if (!frozenDraft) return openWaitingNode(collapsedItem.node.id);
                  setWaitingCollapsedByUser(false);
                  setWaitingPanelOpen(true);
                }}
              >
                {frozenDraft ? t("查看草稿") : t("继续作答")}
              </button>
            </div>
          )}

          {/* Floating Bottom Command Bar */}
          <div className={`teamwork-command-bar${pastGoalsOpen && !isMobileViewport ? " is-popover-open" : ""}${waitingPanelOpen ? " is-focus-open" : ""}`} ref={commandBarRef}>
            {pastGoalsOpen && !isMobileViewport && renderPastGoalsPanel(false)}

            {latestGoalRun && (
              <div className={`teamwork-latest-goal-bar ${latestGoalExpanded ? "is-expanded" : ""}`}>
                <div className="teamwork-latest-goal-header">
                  <button
                    type="button"
                    className="teamwork-latest-goal-toggle"
                    aria-expanded={latestGoalExpanded}
                    aria-controls={latestGoalExpanded ? latestGoalBodyId : undefined}
                    title={latestGoalExpanded ? t("收起目标") : t("展开完整目标")}
                    onClick={() => setLatestGoalExpanded(v => !v)}
                  >
                    <span className={`teamwork-node-status is-${latestGoalRun.status}`}>
                      {latestGoalRun.status === "watching" ? t("监听流") : nodeDisplayStatusLabel(latestGoalRun.status)}
                    </span>
                    <span className="teamwork-latest-goal-label">
                      {runIsActive(latestGoalRun) ? t("当前目标") : t("上次目标")}
                    </span>
                    {!latestGoalExpanded && (
                      <span className="teamwork-latest-goal-text">
                        {teamworkRunGoalText(latestGoalRun, t("监听流"))}
                      </span>
                    )}
                    {latestGoalExpanded ? (
                      <ChevronUp size={13} className="teamwork-latest-goal-chevron" aria-hidden="true" />
                    ) : (
                      <ChevronDown size={13} className="teamwork-latest-goal-chevron" aria-hidden="true" />
                    )}
                  </button>
                  {canReuseTeamworkRunGoal(latestGoalRun, running) && (
                    <button
                      type="button"
                      className="teamwork-latest-goal-reuse"
                      title={t("复用此目标")}
                      onClick={() => reuseRunGoal(latestGoalRun)}
                    >
                      <RotateCcw size={11} aria-hidden="true" />
                      <span>{t("填入目标")}</span>
                    </button>
                  )}
                </div>
                {latestGoalExpanded && (
                  <div id={latestGoalBodyId} className="teamwork-latest-goal-body">
                    {teamworkRunGoalText(latestGoalRun, t("监听流"))}
                  </div>
                )}
              </div>
            )}

            {needsForeground && config.nodes.length > 0 && <small className="teamwork-phone-foreground">
              {t("此流程由手机调度，执行时请保持应用在前台。")}
            </small>}
            <div className="teamwork-command-row">
              {(!phoneView || !running) && <>
              <MessageSquare size={16} style={{ color: "var(--muted)", flexShrink: 0 }} />
              <div className="teamwork-goal-editor" data-goal={goal} style={{ maxHeight: Math.max(36, Math.min(220, stageSize.height * 0.36)) }}>
                <textarea
                  ref={goalInputRef}
                  className="teamwork-goal-input"
                  aria-label={t("Team work 总任务目标")}
                  rows={1}
                  maxLength={TEAMWORK_GOAL_MAX}
                  value={goal}
                  disabled={running || (phoneView && (!phoneReady || phoneStarting))}
                  onChange={e => {
                    goalRef.current = e.target.value;
                    setGoal(e.target.value);
                    setStatusBanner("");
                  }}
                  onCompositionStart={() => { composingGoal.current = true; }}
                  onCompositionEnd={() => { composingGoal.current = false; }}
                  onKeyDown={e => {
                    if (phoneView || e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing ||
                      e.nativeEvent.keyCode === 229 || composingGoal.current) return;
                    e.preventDefault();
                    if (!e.repeat && !running) void handleStartRun();
                  }}
                  placeholder={phoneView && config.triggerMode === "manual" ? t("输入本次总体目标") :
                    config.triggerMode === "watch"
                      ? t("输入可选初始任务，或直接启动常驻监听流…")
                      : t("输入本次 Team work 的总任务目标，按连线自动接力执行…")
                  }
                />
              </div>
              </>}
              {orderedRunHistory.length > 0 && (
                <button
                  ref={pastGoalsButtonRef}
                  type="button"
                  className={`teamwork-btn teamwork-past-goals-btn ${pastGoalsOpen ? "is-active" : ""}`}
                  aria-expanded={pastGoalsOpen}
                  aria-haspopup={isMobileViewport ? "dialog" : undefined}
                  aria-controls={pastGoalsOpen ? pastGoalsPopoverId : undefined}
                  aria-label={t("查看历史目标")}
                  onClick={() => setPastGoalsOpen(v => {
                    const next = !v;
                    if (next) setLatestGoalExpanded(false);
                    return next;
                  })}
                >
                  <History size={13} aria-hidden="true" />
                  <span>{t("历史目标")}</span>
                  {pastGoalsOpen ? <ChevronUp size={12} aria-hidden="true" /> : <ChevronDown size={12} aria-hidden="true" />}
                </button>
              )}
              {running ? (
                <button type="button" className="teamwork-btn is-danger" disabled={phoneView && (!phoneReady || !activeRun || !runningRun ||
                    activeRun.id !== runningRun.id || activeRun.cancellationAttempt !== runningRun.cancellationAttempt)}
                  onClick={() => void handleStopRun()}>
                  <Square size={13} />
                  {t("停止")}
                </button>
              ) : (
                <button
                  type="button"
                  className="teamwork-btn is-primary"
                  disabled={config.nodes.length === 0 || (phoneView && (!phoneReady || phoneStarting || runSyncPending || !!cycle || saving))}
                  onClick={() => { void handleStartRun(); }}
                >
                  {config.triggerMode === "watch" ? <Radio size={14} /> : <Play size={14} />}
                  {config.triggerMode === "watch" ? t("启动监听流") : t("开始执行")}
                </button>
              )}
            </div>

            {activeRun?.status === "stopped" && (
              <div className="teamwork-stop-note" role="status">
                {activeRun.cancellation
                  ? t("已取消 {0} · 等待确认 {1} · 不支持 {2} · 无法归属 {3} · 已结束 {4}",
                    activeRun.cancellation.cancelled, activeRun.cancellation.pending, activeRun.cancellation.unsupported,
                    activeRun.cancellation.unattributed, activeRun.cancellation.settled)
                  : t("工作流已停止，任务取消情况未确认。")}
                {(!activeRun.cancellation || activeRun.cancellation.pending > 0) && (
                  <button type="button" className="teamwork-btn" onClick={() => void handleStopRun(activeRun)}>{t("检查任务取消结果")}</button>
                )}
              </div>
            )}

            {!phoneView && <>
            <div className="teamwork-command-meta">
              <div className="teamwork-command-controls">
                <label style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                  <span>{t("运行模式")}</span>
                  <select
                    className="teamwork-select"
                    value={config.triggerMode}
                    disabled={running}
                    onChange={e => updateConfig(prev => ({ ...prev, triggerMode: e.target.value as TeamworkTriggerMode }))}
                  >
                    <option value="manual">{t("按次触发任务流")}</option>
                    <option value="watch">{t("常驻监听流")}</option>
                  </select>
                </label>

                <label style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                  <span>{t("提问处理方式")}</span>
                  <select
                    className="teamwork-select"
                    aria-describedby={questionPolicyHintId}
                    value={config.questionPolicy}
                    disabled={running}
                    onChange={e => updateConfig(prev => ({ ...prev, questionPolicy: e.target.value as TeamworkQuestionPolicy }))}
                  >
                    <option value="auto_resolve">{t("Bot 自动替我决定（留痕）")}</option>
                    <option value="upstream_resolve">{t("参考上游自动决定（留痕）")}</option>
                    <option value="pause_branch">{t("Bot 提问时暂停，等我在 Team work 里回答")}</option>
                  </select>
                </label>
              </div>
              <span>
                {t("{0} 个节点 · {1} 条连线", config.nodes.length, config.edges.length)}
              </span>
            </div>
            <div id={questionPolicyHintId} className="teamwork-policy-hint">
              {config.questionPolicy === "pause_branch"
                ? t("Bot 需要你选择或确认时会弹出提问卡片并暂停当前分支，等你回答后再交给下游。")
                : config.questionPolicy === "upstream_resolve"
                  ? t("优先参考上游节点结论自动代答并留痕，自动代答不代表你本人确认；Bot 标记为需要你本人确认的卡片会暂停等你回答。")
                  : t("常规选择由 Bot 按推荐自动决定并记录假设，自动代答不代表你本人确认；Bot 标记为需要你本人确认的卡片会暂停等你回答。")}
            </div>
            </>}
          </div>
        </div>

        {/* Right Drawer: Run Output & Auto-Assumptions Audit */}
        {!phoneView && rightDrawer === "audit" && (
          <aside className="teamwork-drawer" aria-label={t("运行状态与自动假设审阅")}>
            <header className="teamwork-drawer-header">
              <h3>
                <Sparkles size={15} />
                {t("运行结果与自动假设审阅")}
              </h3>
              <button type="button" className="teamwork-node-mini-btn" onClick={() => setRightDrawer("none")}>
                <X size={15} />
              </button>
            </header>
            <div className="teamwork-drawer-body">
              {orderedRunHistory.length > 0 && (
                <section className="teamwork-drawer-history" aria-label={t("历史运行记录")}>
                  <strong style={{ fontSize: 12 }}>{t("历史运行记录")}</strong>
                  <div className="teamwork-drawer-history-list">
                    {orderedRunHistory.map(r => {
                      const displayGoal = teamworkRunGoalText(r, t("监听流"));
                      const isSelected = scopedActiveRun?.id === r.id;
                      const isExpanded = expandedDrawerRunId === r.id;
                      const reusable = canReuseTeamworkRunGoal(r, running);
                      const statusLabel = r.status === "watching" ? t("监听流") : nodeDisplayStatusLabel(r.status);
                      const timeText = formatTeamworkRunTime(r.startedAt, locale);
                      return (
                        <div
                          key={r.id}
                          className={`teamwork-drawer-history-item ${isSelected ? "is-active" : ""} ${isExpanded ? "is-expanded" : ""}`}
                        >
                          <button
                            type="button"
                            className="teamwork-drawer-history-row"
                            title={displayGoal}
                            aria-expanded={isExpanded}
                            onClick={() => {
                              setActiveRun(r);
                              setExpandedDrawerRunId(prev => prev === r.id ? undefined : r.id);
                            }}
                          >
                            <span className="teamwork-run-history-meta">
                              <span className={`teamwork-node-status is-${r.status}`}>{statusLabel}</span>
                              {timeText && <small>{timeText}</small>}
                            </span>
                            <span className="teamwork-drawer-history-goal">{displayGoal}</span>
                          </button>
                          {isExpanded && (
                            <div className="teamwork-drawer-history-detail">
                              <div className="teamwork-drawer-history-full">{displayGoal}</div>
                              {reusable && (
                                <button
                                  type="button"
                                  className="teamwork-past-goal-action is-primary"
                                  onClick={() => reuseRunGoal(r)}
                                >
                                  <RotateCcw size={11} aria-hidden="true" />
                                  {t("填入目标")}
                                </button>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </section>
              )}

              <strong style={{ fontSize: 12 }}>
                {t("自动代答与假设记录（{0}）", resolvedQuestionCount)}
              </strong>
              {resolvedQuestionCount === 0 ? (
                <p style={{ margin: 0, fontSize: 12, color: "var(--muted)" }}>
                  {t("本次运行尚未触发提问。开启自主模式后，工作流中的提问会自动代答并在此列出完整假设供事后复盘。")}
                </p>
              ) : (
                activeRun!.resolvedQuestions.map(item => (
                  <div key={item.id} className="teamwork-audit-card">
                    <header>
                      <strong>{item.nodeLabel} · {item.header}</strong>
                      <small>{item.strategy}</small>
                    </header>
                    <div style={{ color: "var(--muted)" }}>{item.question}</div>
                    <div>
                      <strong>{t("自动采纳：")}</strong>
                      {item.chosenAnswer}
                    </div>
                    {item.assumptions.length > 0 && (
                      <div style={{ fontSize: 11, color: "var(--muted)" }}>
                        {item.assumptions.join(" ")}
                      </div>
                    )}
                  </div>
                ))
              )}

              <strong style={{ fontSize: 12, marginTop: 8 }}>{t("各节点执行输出")}</strong>
              {!activeRun ? (
                <p style={{ margin: 0, fontSize: 12, color: "var(--muted)" }}>
                  {t("启动工作流后，每个节点的实时状态与输出会汇总显示在这里。")}
                </p>
              ) : (
                displayNodes.map(node => {
                  const st = activeRun.nodeStates[node.id];
                  const status = nodeSnapshotStatus(activeRun, node.id) ?? "idle";
                  return (
                    <div key={node.id} className="teamwork-audit-card">
                      <header>
                        <strong>{node.conversationTitle || node.botName}</strong>
                        <span className={`teamwork-node-status is-${status}`}>
                          {status === "disconnected" && activeRun.status === "running" ? t("等待主机恢复") : nodeDisplayStatusLabel(status)}
                        </span>
                      </header>
                      {st?.error && st.error !== TEAMWORK_STOPPED && (
                        <div style={{ color: "#dc2626" }}>
                          {st.error === "teamwork_retry_source_reply_unavailable"
                            ? t("无法读取上游回复。请检查发送主机及节点关联的会话后重试。")
                            : st.error}
                        </div>
                      )}
                      {st?.fullOutput && <pre>{st.fullOutput}</pre>}
                    </div>
                  );
                })
              )}
            </div>
          </aside>
        )}

        {/* Right Drawer: Legacy Agent Bus Transition Entry */}
        {!phoneView && rightDrawer === "legacy_bus" && (
          <aside className="teamwork-drawer" style={{ width: 440 }} aria-label={t("旧版 Agent Bus")}>
            <header className="teamwork-drawer-header">
              <h3>
                <Network size={15} />
                {t("旧版 Agent Bus（过渡入口）")}
              </h3>
              <button type="button" className="teamwork-node-mini-btn" onClick={() => setRightDrawer("none")}>
                <X size={15} />
              </button>
            </header>
            <div className="teamwork-legacy-bus-wrap">
              {legacyHost ? (
                <AgentBusPanel
                  key={legacyHost.host.registrationId}
                  host={legacyHost}
                  hosts={readyHosts}
                  visible
                  close={() => setRightDrawer("none")}
                  selectHost={h => setLegacyBusHostId(h.host.id)}
                  saved={() => {}}
                  reveal={() => {}}
                  focusMember={conversationId => openConversation(legacyHost.host.id, conversationId)}
                  removed={() => {}}
                  guard={() => {}}
                  changed={() => {}}
                />
              ) : (
                <p style={{ padding: 16, fontSize: 13, color: "var(--muted)" }}>
                  {t("暂无已连接的可用主机。")}
                </p>
              )}
            </div>
          </aside>
        )}
      </div>
      {pastGoalsOpen && isMobileViewport && (
        <>
          <div
            className="teamwork-past-goals-backdrop"
            aria-hidden="true"
            onPointerDown={e => {
              e.stopPropagation();
            }}
            onClick={e => {
              e.stopPropagation();
              closePastGoals(true);
            }}
          />
          {renderPastGoalsPanel(true)}
        </>
      )}
      {!phoneView && replacingNode && (
        <TeamworkNodeAgentPicker
          id={replacePickerId}
          node={replacingNode}
          anchorEl={nodeIdentityRefs.current.get(replacingNode.id) ?? null}
          options={replaceTargets}
          hosts={hosts}
          viewportKey={`${viewport.x},${viewport.y},${viewport.zoom},${replacingNode.x},${replacingNode.y},${stageSize.width},${stageSize.height}`}
          onSelect={agent => handleReplaceNodeAgent(replacingNode.id, agent)}
          onClose={handleCloseReplacePicker}
        />
      )}
      {pendingLeaveAction && (
        <CreationDialog
          title={t("有未保存的工作流修改")}
          close={() => setPendingLeaveAction(undefined)}
          busy={saving}
          closeLabel={t("关闭")}
          showHost={false}
        >
          <p>{phoneView ? t("是否保存修改后的总体目标？") : t("是否保存当前 Team work 画布的修改？后台正在运行的任务不会因为离开界面而中断。")}</p>
          {errorBanner && <p className="error-text" role="alert">{errorBanner}</p>}
          <footer>
            <button type="button" disabled={saving} onClick={() => setPendingLeaveAction(undefined)}>{t("继续编辑")}</button>
            <button
              type="button"
              disabled={saving}
              className="text-danger"
              onClick={() => {
                const run = pendingLeaveAction.run;
                setPendingLeaveAction(undefined);
                setDirty(false);
                run();
              }}
            >
              {t("放弃修改")}
            </button>
            <button
              type="button"
              disabled={saving || (phoneView && (!phoneReady || running || phoneStarting))}
              className="primary"
              onClick={() => {
                const run = pendingLeaveAction.run;
                void handleSave().then(saved => {
                  if (saved) {
                    setPendingLeaveAction(undefined);
                    run();
                  }
                });
              }}
            >
              {t("保存并离开")}
            </button>
          </footer>
        </CreationDialog>
      )}
    </div>
  );
}
