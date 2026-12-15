import { TEAMWORK_CONTINUE_CAPABILITY, TEAMWORK_PARTICIPANT_CAPABILITY, TEAMWORK_PARTICIPANT_ROUTE } from "../client-protocol/teamwork-participant.js";
import { HubTeamworkParticipants } from "./teamwork-participants.js";
import { emptyTeamworkCancellation, TEAMWORK_STOP_CAPABILITY, teamworkHostKeySchema, teamworkStopInputSchema } from "../client-protocol/teamwork-stop.js";
import { TEAMWORK_INPUT_STATUS_CAPABILITY, type TeamworkInputStatus } from "../client-protocol/teamwork-progress.js";
import { HubTeamworkStop } from "./teamwork-stop.js";
import { antigravityFamily, antigravityPresets } from "../client-protocol/antigravity-presets.js";
import { readDiscussionFile, receiveDiscussionFiles } from "./group-discussion-files.js";
import { GROUP_DISCUSSION_PEER_ADMISSION_CAPABILITY, GROUP_DISCUSSION_PEER_FILE_ROUTE, GROUP_DISCUSSION_PEER_LATE_REPLY_ROUTE, GROUP_DISCUSSION_PEER_ROUTE, groupDiscussionPeerFileRequestSchema, groupDiscussionPeerLateReplySchema } from "../client-protocol/group-discussion-peer.js";
import { HubGroupDiscussionPeer } from "./group-discussion-peer.js";
import { GROUP_HANDOFFS_CAPABILITY, GROUP_PROJECT_TASKS_CAPABILITY, GROUP_ROOM_MEMBER_IDENTITY_CAPABILITY } from "../client-protocol/group-handoff.js";
import { recoverGroupSettlements } from "./group-handoff-recovery.js";
import { acceptsGzip, StaticEncoding } from "./static-encoding.js";
import { HISTORY_RELEASE_AFTER_MS, HubConversationHistory } from "./conversation-history.js";
import { LocaleSchema } from "../runtime/locale.js";
import { CONVERSATION_HISTORY_CAPABILITY, HISTORY_SIDE_REASON_QUERY, compatHistoryReason, historyChangeSchema } from "../client-protocol/conversation-history.js";
import { hubEngineQuotas, type HubQuotaProofEntry } from "./engine-quota.js";
import { ENGINE_QUOTA_CAPABILITY, ENGINE_QUOTA_HUB_REFRESH_MS } from "../client-protocol/engine-quota.js";
import { ENGINE_QUOTA_ACCOUNT_MATCH_CAPABILITY, quotaAccountProofReplySchema } from "../runtime/engine-quota-scope.js";
import { WorkbenchHostCopies } from "./workbench-host-copy.js";
import { WORKBENCH_HOST_COPY_BODY_BYTES, workbenchHostCopyDeleteSchema, workbenchHostCopyWriteSchema } from "../client-protocol/workbench-host-copy.js";
import { DesignShareBroker, metaDesignShareRepository, type DesignSharePeer } from "./workbench-design-sharing.js";
import { DESIGN_SHARE_CLIENT_CAPABILITY } from "../client-protocol/workbench-design-sharing.js";
import { localPluginProofSchema } from "../client-protocol/local-plugin-package.js";
import { OfficialPluginCatalogService, type OfficialPluginCatalogOptions } from "./official-plugin-catalog.js";
import { CanvasAgentBroker } from "./canvas-agent.js";
import { CANVAS_AGENT_HOST_CAPABILITY, canvasAgentTokenRequestSchema } from "../client-protocol/infinite-canvas.js";
import { PluginAgentBroker } from "./plugin-agent.js";
import { PLUGIN_AGENT_HOST_CAPABILITY, pluginAgentIdSchema, pluginAgentTokenRequestSchema } from "../client-protocol/plugin-agent.js";
import { HubRemoteScreen } from "./remote-screen.js";
import { RemoteScreenSockets } from "./remote-screen-sockets.js";
import { signedScreenConfigureSchema, screenStopSchema, SCREEN_MAX_CONTROL_BYTES } from "../client-protocol/remote-screen.js";
import type { ScreenTcpRouteKind } from "../client-protocol/screen-metrics.js";
import { WorkbenchBroker, type WorkbenchActor, type WorkbenchPeer } from "./workbench.js";
import { readWorkbenchTurnMetadata, type WorkbenchContextReceipt } from "./workbench-history.js";
import type { WorkbenchContext } from "../client-protocol/workbench.js";
import { WORKBENCH_CAPABILITY, WORKBENCH_MARKDOWN_CAPABILITY, workbenchRequestSchema, workbenchContextSchema, workbenchPublishedSource, workbenchOpenerOnly } from "../client-protocol/workbench.js";
import { WORKBENCH_DESIGN_CAPABILITY, WORKBENCH_DESIGN_OPEN_CAPABILITY, WORKBENCH_DESIGN_COMMENTS_CAPABILITY, WORKBENCH_DESIGN_HISTORY_CAPABILITY, WORKBENCH_SLIDES_CAPABILITY } from "../client-protocol/workbench-design.js";
import { PAIRING_INVITES_PATH, PAIRING_INVITE_REVOKE_PATH } from "../client-protocol/pairing-invites.js";
import { ConversationBatchOperations } from './conversation-batch.js';
import { nativeInputControlRequestSchema, STEERING_WORKBENCH_CAPABILITY } from "../client-protocol/steering.js";
import { NATIVE_INPUT_CAPABILITY, NATIVE_REVIEW_INPUT_CAPABILITY, nativeInputControlResultSchema } from "../client-protocol/native-input.js";
import { STEERING_OUTCOME_CAPABILITY } from "../client-protocol/steering-outcome.js";
import { CliUpdateChecker } from "./cli-updates.js";
import { CliUpdateInstaller } from "./cli-update-installer.js";
import { cliInstallRequestSchema } from "../client-protocol/cli-updates.js";
import { HubEngineSettings } from "./engine-settings.js";
import { HubCustomAgents } from "./custom-agents.js";
import { customAgentDeleteInputSchema, customAgentProbeInputSchema, customAgentSaveInputSchema } from "../client-protocol/custom-agents.js";
import { engineSettingsUpdateSchema } from "../client-protocol/engine-settings.js";
import { HubWidgetSettings } from "./widget-settings.js";
import { automaticBackupSummary, readBackupSettings, updateBackupSettings } from "./backup-settings.js";
import { backupSettingsUpdateSchema } from "../client-protocol/backup-settings.js";
import { HubSideSessions } from "./side-sessions.js";
import { sideOpenSchema, sideAskSchema } from "../client-protocol/side.js";
import { WIDGET_POLICY_CAPABILITY, widgetSettingsUpdateSchema } from "../client-protocol/widget-settings.js";
import { widgetBlock } from "../client-protocol/widget.js";
import { validateWidget } from "../runtime/widget.js";
import { HubVoiceSettings, VoiceSettingsError } from "./voice-settings.js";
import { VOICE_POLICY_CAPABILITY, voiceSettingsUpdateSchema, type VoiceSettingsState } from "../client-protocol/voice-settings.js";
import { QwenAsrSetup, AsrSetupError } from "../runtime/qwen-asr-setup.js";
import { asrInstallSchema } from "../client-protocol/asr-setup.js";
import { acquireHostIdentityAdmission, acquireExistingHostIdentityAdmission, HostDirectoryError } from "../host-cli/windows-state-admission.js";
import { chromePatchSchema, chromeResultSchema } from "../client-protocol/chrome.js";
import { networkCanonical } from "../client-protocol/private-network.js";
import { BotMessages, messageHostId } from "./bot-messages.js";
import { STEER_CALL_TIMEOUT_MS, STEER_RECONCILE_TIMEOUT_MS, STEER_STATUS_TIMEOUT_MS, botMessageSteeringProofTarget } from "./bot-message-steering.js";
import { BOT_MESSAGE_STEER_CAPABILITY, botMessageSteeringCommandSchema } from "../client-protocol/bot-message-delivery.js";
import { HubAgentBuses } from "./agent-bus.js";
import { HubTeamworkWorkflows, teamworkDetailForReader, teamworkWorkflowForReader, teamworkWorkflowSummary } from "./teamwork.js";
import { TEAMWORK_CAPABILITY, TEAMWORK_TEXT_REPLY_CAPABILITY } from "../client-protocol/teamwork.js";
import { TEAMWORK_BACKGROUND_CAPABILITY } from "../client-protocol/teamwork-turn.js";
import { HubTeamworkRunner } from "./teamwork-runner.js";
import { HubGroupDiscussions } from "./group-discussions.js";
import { HubCrossHostGroups, MAX_GROUP_MAIL_REQUEST_BYTES } from "./group-cross-host.js";
import { HubGroupHandoffs } from "./group-handoffs.js";
import { HubGroupSchedules } from "./group-schedules.js";
import { GROUP_SCHEDULES_CAPABILITY } from "../client-protocol/group-schedules.js";
import { HubGroupAssign, type GroupAssignCore } from "./group-assign.js";
import { GROUP_ASSIGN_ROUTE, GROUP_MAIL_ASSIGN_ROUTE } from "../client-protocol/group-assign.js";
import { CROSS_HOST_GROUPS_CAPABILITY, GROUP_REMOTE_SPEAKERS_CAPABILITY } from "../client-protocol/group-members.js";
import { GROUP_DISCUSSION_LATE_REPLY_CAPABILITY, GROUP_DISCUSSION_REMOTE_WORKER_CAPABILITY, GROUP_DISCUSSION_WORKER_CAPABILITY, GROUP_PARALLEL_CAPABILITY } from "../client-protocol/group-discussion.js";
import { AGENT_BUS_WORKER_CAPABILITY } from "../client-protocol/agent-bus.js";
import { BOT_TRANSFER_BYTES } from "./bot-message-transport.js";
import { botLocalRequestSchema, deliveryTurnOutcomeSchema, TargetResolutionError } from "../client-protocol/bot-messages.js";
import { HubPromptQueue, supportsPromptQueueEngine } from "./prompt-queue.js";
import { ATTACHMENT_ADMIN_DELETE_PATH, ATTACHMENT_ADMIN_LIST_PATH, ATTACHMENT_ADMIN_SUMMARY_PATH, attachmentAdminDeleteSchema, attachmentAdminListQuerySchema } from "../client-protocol/attachment-admin.js";
import { attachmentAdminList, attachmentAdminSummary, retireAttachments } from "./attachment-admin.js";
import { QUEUE_STEER_CAPABILITY, PROMPT_QUEUE_CAPABILITY, PROMPT_QUEUE_PULL_CAPABILITY, promptQueueMutationSchema } from "../client-protocol/prompt-queue.js";
import { RunJournal } from "./run-journal.js";
import { HubRunChanges } from "./run-changes.js";
import { RUN_CHANGES_CAPABILITY, runChangesQuerySchema, runChangeFileQuerySchema } from "../client-protocol/run-changes.js";
import { RUN_CAPABILITY, RUN_RECOVERY_CAPABILITY, RUN_SCOPES_CAPABILITY } from "../client-protocol/run.js";
import { BACKGROUND_TASK_GROUP_CAPABILITY } from "../client-protocol/background-task-group.js";
import { ConversationFolders } from "./conversation-folders.js";
import { ConversationPins } from "./conversation-pins.js";
import { CrossHostFolderOrder } from "./cross-host-folder-order.js";
import { HostProfile } from "./host-profile.js";
import { HOST_BALANCE_RESOURCES_PATH } from "../client-protocol/host-balance-resources.js";
import { HOST_BALANCE_PREFERENCES_PATH } from "../client-protocol/host-balancer.js";
import { readHostBalanceResources } from "./host-balance-resources.js";
import { hostNameSchema } from "../client-protocol/host-profile.js";
import { PrivateNetwork } from "./private-network.js";
import { certificateAuthorityFromChain, lanInterfaceKey, HostRoutes, type HostRoutesOptions, type ManagedListener } from "./host-routes.js";
import { HOST_ROUTES_PATH, HOST_LAN_SELECTION_PATH, HOST_ROUTE_SELF_CHECK_PATH, managedLanSelectionSchema } from "../client-protocol/host-routes.js";
import { HOST_CLOUDFLARE_PATH, HOST_CLOUDFLARE_QUICK_PATH, cloudflareQuickActionProofText, cloudflareQuickActionSchema, cloudflareUpdateProofText, cloudflareUpdateSchema } from "../client-protocol/cloudflare.js";
import { HubCloudflareTunnel } from "./cloudflare-tunnel.js";
import { markDeviceNameAlias } from "./network-device-name.js";
import { networkCommandSchema } from "../client-protocol/private-network.js";
import { exchangeNetworkPeer, MAX_NETWORK_BYTES } from "./network-peer.js";
import { permissionPatchSchema, permissionResultSchema } from "../client-protocol/permissions.js";
import { personaPatchSchema, personaResultSchema } from "../client-protocol/persona.js";
import { steerRequestSchema, steerResultSchema, steerStatusSchema } from "../client-protocol/steering.js";
import { CONTEXT_USAGE_CAPABILITY, contextUsageSchema } from "../client-protocol/context-usage.js";
import { ENGINE_TASKS_CAPABILITY, ENGINE_TASK_DETAILS_CAPABILITY, SWARM_TASKS_CAPABILITY, stripSwarmTaskFields, stripTaskDetailFields, engineSessionRecoverySchema, engineTaskDetailResponseSchema, engineTaskSnapshotSchema, engineTaskStopSchema, engineTaskControlResultSchema } from "../client-protocol/engine-tasks.js";
import { PI_SESSION_CAPABILITY, piSessionChangeSchema, piSessionSnapshotSchema, piSessionResultSchema } from "../client-protocol/pi-session.js";
import { SPEED_SETTINGS_CAPABILITY, speedPatchSchema, speedResultSchema } from "../client-protocol/speed.js";
import { deviceActionProofSchema } from "../client-protocol/device-actions.js";
import { conversationEffortPatchSchema, effortPatchSchema, effortResultSchema, type EffortValue } from "../client-protocol/effort.js";
import { DEEPSEEK_CATALOG_CLIENT_TIMEOUT_MS } from "../client-protocol/deepseek-catalog-timing.js";
import { DEEPSEEK_SETTINGS_CAPABILITY, MODEL_REFRESH_CAPABILITY, CODEX_PICKER_CATALOG_CAPABILITY, codexPickerResultSchema, conversationModelPatchSchema, deepSeekDefaultUnavailable, modelPatchSchema, modelResultSchema, type ModelSettings } from "../client-protocol/model.js";
import { HubAvatars } from "./avatars.js";
import { avatarTargetSchema } from "../client-protocol/avatars.js";
import { readCollaboration, saveCollaboration } from "./collaboration.js";
import { readBotDiagnostics } from "../runtime/diagnostics.js";
import { searchPageQuerySchema, searchQuerySchema } from "../client-protocol/search.js";
import { conversationFilesQuerySchema } from "../client-protocol/conversation-files.js";
import { conversationFiles } from "./conversation-files.js";
import { readBotCapabilities } from "../runtime/bot-capabilities.js";
import { botCapabilitiesSchema } from "../client-protocol/capabilities.js";
import { readBotDashboard } from "../runtime/bot-dashboard.js";
import { botDashboardSchema } from "../client-protocol/dashboard.js";
import { scheduleMutationSchema, scheduleResultSchema, scheduledTasksSchema } from "../client-protocol/schedules.js";
import { diagnosticQuerySchema, diagnosticPageSchema } from "../client-protocol/diagnostics.js";
import { readHubDiagnostics } from "./diagnostics.js";
import { FRAGMENT_CAPABILITY } from "../client-protocol/fragments.js";
import { fileLabelPatchSchema, fileUnitIdSchema } from "../client-protocol/file-center.js";
import { HubFileCenter, type FileCenterRoots } from "./file-center.js";
import { HubWorkspaceDiff } from "./workspace-diff.js";
import { workspaceChangesQuerySchema, workspaceFileDiffQuerySchema } from "../client-protocol/workspace-diff.js";
import { SavedWorkspaces, resolveExistingWorkspaceDirectory } from "./saved-workspaces.js";
import { botWorkspacePatchSchema, botWorkspaceResultSchema, type BotWorkspacePatch } from "../client-protocol/saved-workspaces.js";
import { workspaceSettings } from "../runtime/workspace-settings.js";
import { HubWorkspaceFiles } from "./workspace-files.js";
import { workspaceDownloadQuerySchema, workspacePreviewQuerySchema, workspaceTreeQuerySchema } from "../client-protocol/workspace-files.js";
import { nodeFrameReader, writeFrame } from "../client-protocol/fragments-node.js";
import { linkUrlSchema } from "../client-protocol/links.js";
import { HubLinkPreviews } from "./link-previews.js";
import { HOST_TERMINAL_CONFIGURE_PATH, HOST_TERMINAL_STATUS_PATH, HOST_TERMINALS_PATH } from "../client-protocol/host-terminal.js";
import { HubHostTerminal, type TerminalProcessHandle } from "./host-terminal.js";
import { HOST_RESOURCES_PATH, HOST_RESOURCES_STOP_PATH, hostResourceStopRequestSchema } from "../client-protocol/host-resources.js";
import { HubHostResources, type OsProcessSample } from "./host-resources.js";
import { botRestartCancelSchema } from "../client-protocol/bot-restart.js";
import { BotManager, createBotSchema, type BotManagerOptions } from "./bot-manager.js";
import { deepseekConfigSourceSchema } from "../state/deepseek-config-source.js";
import { DEEPSEEK_CATALOG_INTERACTIVE_QUERY } from "../client-protocol/deepseek-catalog-timing.js";
import { BOT_CATALOG_DEFER_DEEPSEEK_QUERY, BOT_CATALOG_WORKSPACE_METADATA_QUERY, BOT_CATALOG_FAILURE_REASON_QUERY, deepseekSourcePatchSchema, deepseekSourceResultSchema, deleteBotSchema, renameBotSchema } from "../client-protocol/bots.js";
import { type RouteAlert } from "./route-monitor.js";
import { createHash, randomBytes, timingSafeEqual, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { attachmentResponse } from "./attachment-response.js";
import { AUTH_STATUS_CAPABILITY } from "../client-protocol/auth-status.js";
import { desktopControllerEnrollmentSchema, desktopControllerMarkerKey } from "./local-controller.js";
import { readFile, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse, type Server } from "node:http";
import { createServer as createTlsServer, type ServerOptions as TlsOptions } from "node:https";
import type { Socket } from "node:net";
import { TLSSocket } from "node:tls";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { WebSocket, WebSocketServer } from "ws";
import { z } from "zod";
import { AUDIO_RECORDING_CAPABILITY, SERVER_CAPABILITIES, CHUNK_BYTES, MAX_FRAME_BYTES, blocksText, idSchema, messageSchema, pairingSchema, parseClientFrame, type Block, type CardElement, type ClientFrame, type Conversation, type HubEvent, type Json, type Message } from "../client-protocol/index.js";
import { DISPATCH_CAPABILITY, acceptedDispatchEngines, dispatchNodesResponseFor, legacyDispatcherSettings, legacyDispatchTicket, REMOTE_DISPATCH_TARGET_BOT } from "../client-protocol/dispatch.js";
import { HubDispatch } from "./dispatch.js";
import { handleRemoteDispatchRequest, readCrossHostDispatchGrants, readLocalHostLoad, updateCrossHostDispatchGrants, type RemoteDispatchContext } from "./dispatch-remote.js";
import { BOT_PASSPORT_TTL_MS, type BotPassport } from "../client-protocol/bot-messages.js";
import type { Bot } from "./store.js";
/** Dispatcher engine workers are listed only to dispatch.v1 clients, which hide them. */
const listedBots = (bots: Bot[], capabilities: string[]) => capabilities.includes(DISPATCH_CAPABILITY) ? bots : bots.filter(bot => bot.role !== "worker");
const omitConversationWorkspace = (conversation: Conversation): Conversation => {
  if (!conversation.workspacePath) return conversation;
  const { workspacePath: _workspacePath, ...rest } = conversation;
  return rest;
};
import { CARD_EXTRA_STREAM_CAPABILITY, messageDelta } from "../client-protocol/stream.js";
import { CONVERSATION_SYNC_CAPABILITY, SNAPSHOT_ACTIVITY_CAPABILITY, SNAPSHOT_DELTA_CAPABILITY, SNAPSHOT_DELTA_THRESHOLD, SNAPSHOT_EVENT_THRESHOLD, SYNC_LINEAGE_CAPABILITY } from "../client-protocol/snapshot.js";
import { DEFERRED_DELIVERY_CAPABILITY, EXTERNAL_ROUTE_ALERT_UNCONFIGURED, botPublishSchema, deferredDeliverySchema, instanceFrameSchema } from "../client-protocol/instance.js";
import { HubAttachments } from "./attachments.js";
import { HubAuth, hashSecret, parsePublicKey, type AuthSession } from "./auth.js";
import { assertSafeBind, isLocalNetworkAddress, isLoopback, isTailscaleAddress, NATIVE_ORIGINS, type ListenerExposure } from "./network.js";
import { HubError, HubStore, newId } from "./store.js";
import { NOTIFICATION_OPTION_KEYS, notificationBotMuteSchema, notificationPreferencesSchema, notificationShowsPreview, pushSubscriptionSchema, pushRotationSchema, quietNow, type PushPayload } from "../client-protocol/push.js";
import { genericNotificationBody } from "../client-protocol/notification-content.js";
import { allowedApnsTopics, assertApnsTopicAllowed, createPushSender, validatePushDestination, type PushConfig, type PushSender } from "./push/providers.js";
import { RELAY_CERT_ALERTS_PATH, RELAY_CERT_ALERT_CONVERSATION_ID, formatRelayCertPushBody, type RelayCertAlert } from "../client-protocol/relay-cert-alerts.js";
import { RelayCertMonitor, type RelayCertMonitorOptions } from "./relay-cert-monitor.js";
import { PushWorker } from "./push/worker.js";
import { effectivePreferences, parseNotificationOptions, parsePreferences } from "./push/model.js";
import type { GoogleDocs } from "../gdocs/client.js";
import { googleDocsErrorCode } from "../gdocs/errors.js";
import { googleDocsStatus } from "../gdocs/settings.js";
import { hubServiceCommand } from "./service.js";
import { redactSecrets } from "../runtime/secret-redaction.js";
import { RelaySources, sourceAddress } from "../relay/sources.js";
import { exportGoogleDocument } from "./google-export.js";
import { ShutdownErrors } from "./shutdown.js";

const SNAPSHOT_WINDOW_MESSAGES = 32, SNAPSHOT_WINDOW_BYTES = 1024 * 1024;
const BOT_RPC_TIMEOUT_MS = 10_000;
// Only this fixed, data-free reply may use the independent session reader.
const CLIENT_PONG = Object.freeze({ v: 1, type: "pong" });
/** Model/effort reads and saves may run a legacy DeepSeek catalog refresh (12 s budget)
 * or Antigravity `agy models` discovery (15 s budget). The RPC outlives both, so a slow
 * but successful catalog read is not reported as an unconfirmed save. */
export const BOT_MODEL_SETTINGS_RPC_TIMEOUT_MS = 18_000;
type SnapshotTransfer = { id: string; sent: number; received: number; bytes: number; pending: { count: number; bytes: number }[]; changed?: () => void };
type Client = { isOwner?: boolean; codexCatalogBots?: Set<string>; foreground: boolean; lastSeenAt: number; ws: WebSocket; session?: AuthSession; rejected?: "device_revoked" | "session_expired"; capabilities: string[]; cursors: Record<string, number>; syncLineages: Record<string, string>; conversationIds: Set<string>; readySent: boolean; pendingPublications: unknown[]; syncing: boolean; pendingSync: Set<string>; syncingConversations: Set<string>; syncFailures: Set<string>; streams: Map<string, Message>; snapshot?: SnapshotTransfer };
/** Older gateways parse turn metadata strictly and predate design.open: give
 * them the context exactly as an older App would have frozen it. */
function gatewayWorkbenchMetadata<T extends { workbench?: WorkbenchContext }>(metadata: T, designOpen: boolean): T {
  if (designOpen || !metadata.workbench?.openTarget) return metadata;
  const { workbench, ...rest } = metadata, { openTarget: _opener, ...context } = workbench;
  return (workbenchOpenerOnly(workbench) ? rest : { ...rest, workbench: context }) as T;
}
type BotConnection = { teamworkStop: boolean; teamworkInputStatus: boolean; codexPicker: boolean; deepseekSettings: boolean; modelRefresh: boolean; externalRouteAlertUnconfigured: boolean; canvasAgent: boolean; pluginAgent: boolean; audioRecording: boolean; botSteer: boolean; steeringWorkbench: boolean; engineQuota: boolean; engineQuotaAccountMatch: boolean; contextUsage: boolean; history: boolean; designOpen: boolean; nativeInput: boolean; nativeReviewInput: boolean; engineTasks: boolean; engineTaskDetails: boolean; piSession: boolean; speedSettings: boolean; ws: WebSocket; botId: string; queueCapable: boolean; queueSteer: boolean; queuePull: boolean; queueAdvertised: boolean; botMessages: boolean; agentBus: boolean; groupDiscussion: boolean; remoteGroupDiscussion: boolean; groupHandoffs: boolean; groupProjectTasks: boolean; groupRoomMemberIdentity: boolean; voicePolicy: boolean; widgetPolicy: boolean; replayQueue: boolean; deferredDeliveries?: Set<string>; ready: boolean };
type QueueTakeResult = { payload: { message: Message } & Record<string, unknown>; peerProjectTask?: true; reviewResume?: true };
type Rpc = { resolve: (value: Json) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout>; ws: WebSocket };
export interface HubTlsListener { exposure?: ListenerExposure; host: string; port: number; tls: TlsOptions; managed?: boolean }
export interface HubServerOptions { pluginArtifactsDir?: string; officialPluginCatalog?: OfficialPluginCatalogOptions; voiceSettings?: HubVoiceSettings; asrSetup?: QwenAsrSetup; /** Internal lease duration override for isolated tests. */ drainLeaseMs?: number; /** Max silence before a foreground client socket stops suppressing pushes. */ foregroundTimeoutMs?: number; pushSender?: PushSender; relayCertMonitor?: Omit<RelayCertMonitorOptions, "db" | "stateDir" | "hubPublicKey" | "getHostName" | "getSharedRoutes" | "onAlertsChanged" | "onAlertTriggered" | "onAudit" | "onWarning">; relaySources?: RelaySources; screenUdpRelay?: ConstructorParameters<typeof HubRemoteScreen>[4]; exposure?: ListenerExposure; maxFileBytes?: number; managedBots?: BotManagerOptions; hostResourcesSampler?: () => Promise<OsProcessSample[]>; hostResourcesBotPids?: () => Map<string, number>; hostResourcesTurnPids?: (botId: string) => ReadonlyMap<string, readonly number[]> | undefined; hostResourcesKillPid?: (pid: number) => Promise<void>; hostResourcesStopBotTurn?: (botId: string, conversationId: string, userId: string) => Promise<boolean>; hostResourcesDesktopAppPid?: number | (() => number | undefined); hostResourcesSampleCacheTtlMs?: number; hostResourcesNow?: () => number; hostTerminalSpawner?: (options: { cwd: string; cols: number; rows: number }) => Promise<TerminalProcessHandle>; hostTerminalDefaultWorkspace?: string; hostTerminalIdleTimeoutMs?: number; stateDir: string; host?: string; port?: number; tls?: TlsOptions; instancePort?: number; edgePort?: number; tlsListeners?: HubTlsListener[]; push?: PushConfig; origins?: string[]; clientDir?: string; googleDocs?: () => Promise<GoogleDocs>; onWarning?: (code: string) => void; networkExchange?: typeof exchangeNetworkPeer; selfCheckRoute?: HostRoutesOptions["selfCheckRoute"] }
export class HubServer {
  private readonly relaySources: RelaySources;
  private readonly fragmentSockets = new WeakSet<WebSocket>();
  private readonly requestGuards = new WeakMap<IncomingMessage, () => Promise<void>>();
  private readonly downloads = new Map<AbortController, AuthSession>();
  private readonly staticEncoding = new StaticEncoding();
  readonly http: Server;
  readonly hostTerminal: HubHostTerminal;
  readonly hostResources: HubHostResources;
  readonly edgeHttp: Server;
  readonly linkPreviews: HubLinkPreviews;
  readonly fileCenter: HubFileCenter;
  readonly workspaceDiff: HubWorkspaceDiff;
  readonly savedWorkspaces: SavedWorkspaces;
  readonly workspaceFiles: HubWorkspaceFiles;
  readonly runChanges: HubRunChanges;
  readonly engineSettings: HubEngineSettings;
  readonly cliUpdates: CliUpdateChecker;
  readonly cliInstaller: CliUpdateInstaller;
  readonly customAgents: HubCustomAgents;
  readonly widgetSettings: HubWidgetSettings;
  private readonly sideSessions: HubSideSessions;
  readonly voiceSettings: HubVoiceSettings;
  readonly asrSetup: QwenAsrSetup;
  readonly profile: HostProfile;
  readonly network: PrivateNetwork;
  readonly hostRoutes: HostRoutes;
  readonly relayCertMonitor: RelayCertMonitor;
  private readonly systemPushTimers = new Set<ReturnType<typeof setTimeout>>();
  readonly cloudflare: HubCloudflareTunnel;
  readonly botMessages: BotMessages;
  readonly agentBuses: HubAgentBuses;
  readonly teamworks: HubTeamworkWorkflows;
  private readonly teamworkStop: HubTeamworkStop;
  readonly teamworkRunner: HubTeamworkRunner;
  readonly teamworkParticipants: HubTeamworkParticipants;
  readonly dispatch: HubDispatch;
  private readonly remoteDispatchCtx: RemoteDispatchContext;
  readonly groupDiscussions: HubGroupDiscussions;
  readonly groupDiscussionPeer: HubGroupDiscussionPeer;
  readonly crossHostGroups: HubCrossHostGroups;
  readonly groupHandoffs: HubGroupHandoffs;
  readonly groupAssign: HubGroupAssign;
  readonly conversationHistory: HubConversationHistory;
  private readonly networkAbort = new AbortController();
  private networkTick?: Promise<void>;
  private readonly networkSources = new Map<string, { remaining: number; updatedAt: number; until: number }>();
  private readonly listeners: { server: Server; host: string; port: number; tls: boolean; instance: boolean; edgeProxy?: boolean; managed?: boolean; retired?: boolean; authority?: string }[] = [];
  private readonly listenerStarts = new Map<Server, Promise<void>>();
  readonly remoteScreen: HubRemoteScreen;
  private readonly screenSockets: RemoteScreenSockets;
  private readonly sockets = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES, perMessageDeflate: false });
  private clients = new Set<Client>();
  private bots = new Map<string, BotConnection>();
  /** Ephemeral per-Hub HMAC key and in-memory proof cache for verifying whether
   * two Bots on this Host share an account. Never written to disk or client DTOs. */
  private readonly quotaProofKey = randomBytes(32);
  private readonly quotaAccountProofs = new Map<string, HubQuotaProofEntry>();
  private readonly dispatchTails = new Map<string, Promise<void>>();
  private permissionOperations = new Map<string, Promise<void>>();
  private effortOperations = new Map<string, Promise<void>>();
  private readonly activeBotDispatches = new Map<string, Set<Promise<void>>>();
  private readonly deferredQueuePullBots = new Set<string>();
  private readonly queueWakeRetries = new Map<BotConnection, {
    timer: ReturnType<typeof setTimeout>;
    waiting: Set<string>;
  }>();
  private workspaceOperations = new Map<string, Promise<void>>();
  private pendingRpc = new Map<string, Rpc>();
  private actionDispatch = new Set<string>();
  private stopping = false;
  private readonly workbench: WorkbenchBroker;
  private readonly designSharing: DesignShareBroker;
  readonly canvasAgent: CanvasAgentBroker;
  readonly pluginAgent: PluginAgentBroker;
  readonly officialPluginCatalog: OfficialPluginCatalogService;
  /** /steer calls awaiting their Bot, by steering record. A review turn may
   * begin once, only while its own call is in flight on the same socket. */
  private readonly steersInFlight = new Map<string, { botId: string; conversationId: string; connection: BotConnection; calls: number; begun: boolean; ended: boolean; openWorkbench?: boolean }>();
  /** Native review turns started from a steering record: live until the
   * Gateway ends them or its socket closes. Records never self-authorize. */
  private readonly nativeTurns = new Map<string, { botId: string; conversationId: string; connection: BotConnection }>();
  private closed = false;
  private closing?: Promise<void>;
  private readonly httpTasks = new Set<Promise<unknown>>();
  private readonly confirmedGatewayTimeouts = new WeakSet<Error>();
  private readonly pendingGlobalReconciles = new Map<string, { promise: Promise<boolean>; probed: boolean }>();
  private readonly connections = new Set<Socket>();
  private botManager?: BotManager;
  private hostDrainControl: Promise<void> = Promise.resolve();
  private hostDrainLease?: { id: string; expiresAt: number; timer: ReturnType<typeof setTimeout> };
  private controllerEnrollment: Promise<void> = Promise.resolve();
  /** Only the token-authenticated local control pipe invokes this. No HTTP
   * bootstrap, platform inference, or external writable database connection. */
  enrollLocalController(raw: unknown): Promise<void> {
    return this.enrollController(raw);
  }
  prepareLocalDesktopController(raw: unknown) {
    if (this.stopping) throw new HubError("hub_stopping", 503);
    return this.auth.prepareDesktopController(raw);
  }
  enrollLocalDesktopController(raw: unknown): Promise<void> {
    const { controller, proof } = desktopControllerEnrollmentSchema.parse(raw);
    return this.enrollController(controller, proof);
  }
  private enrollController(raw: unknown, nativeProof?: unknown): Promise<void> {
    const device = pairingSchema.parse(raw);
    parsePublicKey(device.publicKey);
    const work = this.controllerEnrollment.then(async () => {
      if (this.stopping) throw new HubError("hub_stopping", 503);
      await this.store.db.transaction(async () => {
        if (nativeProof) this.auth.consumeDesktopController(nativeProof, device);
        const markController = async () => {
          await this.store.db.run("INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [desktopControllerMarkerKey(device.deviceId), JSON.stringify({ id: device.deviceId, publicKey: device.publicKey, ...(nativeProof ? { nameSource: "host" } : {}) })]);
          if (nativeProof) await this.profile.syncDesktopNameInTransaction(device.deviceId);
        };
        const row = await this.store.db.get<{ public_key: string; revoked: number; role: string }>("SELECT d.public_key,d.revoked,u.role FROM devices d JOIN users u ON u.id=d.user_id WHERE d.id=?", [device.deviceId]);
        if (row) {
          // Never promote an ordinary paired owner or a network-derived key.
          if ((await this.auth.localDesktopControllersInTransaction()).get(device.deviceId) === device.publicKey) {
            if (nativeProof) await markController();
            return;
          }
          if (!nativeProof || row.revoked || row.role !== "owner" || row.public_key !== device.publicKey) throw new HubError("desktop_controller_identity_invalid", 403);
          // Upgrade only a legacy, unclassified native key. In particular a
          // signed phone identity may not change its established network scope.
          if ((await this.auth.originalDeviceScopesInTransaction()).get(device.deviceId) === "network") throw new HubError("desktop_controller_scope_conflict", 409);
          const network = await this.store.db.get<{ value: string }>("SELECT value FROM meta WHERE key='private-network:v1'");
          if (network) {
            const bindings = JSON.parse(network.value)?.membership?.manifest?.devices;
            if (Array.isArray(bindings) && bindings.some((binding: { host?: string; id?: string; scope?: string; revoked?: boolean }) => binding.host === this.auth.publicKey && binding.id === device.deviceId && binding.scope === "network" && !binding.revoked)) throw new HubError("desktop_controller_scope_conflict", 409);
          }
          await markController();
          await this.store.db.run("INSERT INTO audit_log(at,actor,kind,detail_json) VALUES(?,?,'controller.migrated','{}')", [Date.now(), device.deviceId]);
          return;
        }
        const pending = await this.store.db.get<{ public_key: string }>("SELECT public_key FROM pairing_requests WHERE device_id=? AND status='pending' AND expires_at>?", [device.deviceId, Date.now()]);
        if (pending && pending.public_key !== device.publicKey) throw new HubError("desktop_controller_identity_invalid", 403);
        await this.store.db.run("DELETE FROM pairing_requests WHERE device_id=? AND public_key=?", [device.deviceId, device.publicKey]);
        await this.store.db.run("INSERT INTO devices(id,user_id,name,platform,public_key,created_at,last_seen) VALUES(?,'owner',?,?,?,?,?)", [device.deviceId, device.name, device.platform, device.publicKey, Date.now(), Date.now()]);
        await markController();
        await this.store.db.run("INSERT INTO audit_log(at,actor,kind,detail_json) VALUES(?,?,'controller.enrolled','{}')", [Date.now(), device.deviceId]);
      });
    });
    this.controllerEnrollment = work.catch(() => undefined);
    return work;
  }
  hostDrainStatus() { return { ...(this.botManager?.drainStatus() ?? { draining: false, drained: false }), ...(this.hostDrainLease ? { drainLeaseExpiresAt: this.hostDrainLease.expiresAt } : {}) }; }
  private armHostDrainLease(id: string): void {
    if (this.stopping) return;
    if (this.hostDrainLease) clearTimeout(this.hostDrainLease.timer);
    const duration = this.options.drainLeaseMs ?? 30_000, expiresAt = Date.now() + duration;
    const expire = () => {
      if (this.stopping || this.hostDrainLease?.id !== id || this.hostDrainLease.expiresAt !== expiresAt) return;
      void this.cancelHostDrain(id).catch(() => {
        if (!this.stopping && this.hostDrainLease?.id === id && this.hostDrainLease.expiresAt === expiresAt) {
          this.options.onWarning?.("host_drain_lease_resume_failed");
          this.hostDrainLease.timer = setTimeout(expire, 3000); this.hostDrainLease.timer.unref();
        }
      });
    };
    const timer = setTimeout(expire, duration); timer.unref(); this.hostDrainLease = { id, expiresAt, timer };
  }
  private transitionHostDrain(work: () => Promise<void>): Promise<void> {
    const operation = this.hostDrainControl.then(async () => { if (this.stopping) throw new Error("hub_stopping"); await work(); });
    this.hostDrainControl = operation.catch(() => undefined);
    return operation;
  }
  drainHost(drainId?: string): Promise<void> {
    return this.transitionHostDrain(async () => {
      if (!this.botManager) throw new Error("host_drain_unsupported");
      const unmanaged = await this.store.db.serial(() => this.store.db.get("SELECT 1 FROM bots b WHERE b.deleted_at IS NULL AND b.online=1 AND NOT EXISTS(SELECT 1 FROM managed_bots m WHERE m.bot_id=b.id) LIMIT 1"));
      if (unmanaged) throw new Error("host_drain_unmanaged_bot_online");
      const alreadyDraining = this.botManager.drainStatus().draining;
      try { await this.botManager.drain(drainId); }
      finally {
        const status = this.botManager.drainStatus();
        // Repeated drain requests do not renew another caller's lease. Only the
        // explicit renewal operation can extend an existing lease by its ID.
        if (!alreadyDraining && status.draining && status.drainId) this.armHostDrainLease(status.drainId);
      }
    });
  }
  renewHostDrain(drainId?: string): Promise<void> {
    return this.transitionHostDrain(async () => {
      const status = this.botManager?.drainStatus();
      if (!drainId || !status?.draining || status.drainId !== drainId || this.hostDrainLease?.id !== drainId) throw new Error("host_drain_owned");
      if (Date.now() >= this.hostDrainLease.expiresAt) throw new Error("host_drain_lease_expired");
      this.armHostDrainLease(drainId);
    });
  }
  stopDrainedHost(drainId?: string): Promise<void> {
    return this.transitionHostDrain(async () => {
      const status = this.botManager?.drainStatus();
      if (!drainId || !status?.draining || status.drainId !== drainId || this.hostDrainLease?.id !== drainId) throw new Error("host_drain_owned");
      if (Date.now() >= this.hostDrainLease.expiresAt) throw new Error("host_drain_lease_expired");
      if (!status.drained) throw new Error("host_drain_not_finished");
      this.beginShutdown();
    });
  }
  cancelHostDrain(drainId?: string): Promise<void> { return this.transitionHostDrain(async () => {
    await this.botManager?.cancelDrain(drainId);
    if (this.hostDrainLease) clearTimeout(this.hostDrainLease.timer); this.hostDrainLease = undefined;
    // Older Gateways cannot report which in-flight claims they deferred.
    for (const connection of this.bots.values()) if (!connection.deferredDeliveries) connection.replayQueue = true;
    await this.dispatchPending();
  }); }
  private pushWorker: PushWorker;
  private disposers: (() => void)[] = [];
  private syncLineage?: string;
  private readonly conversationFolders: ConversationFolders;
  private readonly conversationPins: ConversationPins;
  private readonly crossHostFolderOrder: CrossHostFolderOrder;
  private readonly avatars: HubAvatars;
  private constructor(readonly store: HubStore, readonly auth: HubAuth, readonly attachments: HubAttachments, readonly options: HubServerOptions) {
    this.conversationHistory = new HubConversationHistory(store, {
      available: botId => { const worker = this.bots.get(botId); return !worker?.ready ? "offline" : worker.history ? "ready" : "unsupported"; },
      busy: (botId, conversationId) => [...this.nativeTurns.values(), ...this.steersInFlight.values()].some(value => value.botId === botId && value.conversationId === conversationId),
      // A native fork or rewind may legitimately run for minutes (Codex thread/fork alone allows 180 s);
      // an earlier timeout would report a success as unknown. Reads keep the ordinary RPC deadline.
      call: (botId, method, input) => this.callBot(botId, method, input, method === "history.apply" ? HISTORY_RELEASE_AFTER_MS : undefined),
      changed: async conversation => { await this.broadcastConversation(conversation, client => client.session?.userId === conversation.ownerId, undefined, true); },
      log: line => options.onWarning?.(line),
    });
    this.remoteScreen = new HubRemoteScreen(store, auth, undefined, undefined, options.screenUdpRelay, line => options.onWarning?.(line));
    this.hostTerminal = new HubHostTerminal({
      store,
      auth,
      stateDir: options.stateDir,
      defaultWorkspace: options.hostTerminalDefaultWorkspace,
      resolveBotStateDir: async (botId) => {
        if (this.botManager && await this.botManager.owns(botId)) {
          return path.join(options.stateDir, "bots", botId);
        }
        if (this.bots.get(botId)?.ready) {
          try {
            return z.object({ stateDir: z.string().refine(path.isAbsolute) }).parse(await this.callBot(botId, "files.root", {}, 5_000)).stateDir;
          } catch { /* fall through */ }
        }
        if (!this.botManager) {
          const localDir = path.join(options.stateDir, "bots", botId);
          if (await stat(localDir).then((s) => s.isDirectory(), () => false)) return localDir;
        }
        return undefined;
      },
      spawnProcess: options.hostTerminalSpawner,
      idleTimeoutMs: options.hostTerminalIdleTimeoutMs,
    });
    this.screenSockets = new RemoteScreenSockets(this.remoteScreen);
    this.disposers.push(() => { this.remoteScreen.dispose(); this.screenSockets.dispose(); });
    const screenTick = setInterval(() => this.remoteScreen.tick(), 250); screenTick.unref(); this.disposers.push(() => clearInterval(screenTick));
    this.workbench = new WorkbenchBroker(store);
    this.designSharing = new DesignShareBroker({repository:metaDesignShareRepository(store.db),requireMember:(userId,conversationId)=>store.db.serial(()=>store.requireMember(userId,conversationId)),userName:async userId=>(await store.user(userId))?.name});
    this.canvasAgent = new CanvasAgentBroker(store);
    this.pluginAgent = new PluginAgentBroker(store);
    this.officialPluginCatalog = new OfficialPluginCatalogService({
      stateDir: options.stateDir,
      pluginArtifactsDir: options.pluginArtifactsDir ?? path.resolve("dist/plugins"),
      hostCapabilities: SERVER_CAPABILITIES,
      options: options.officialPluginCatalog,
    });
    this.disposers.push(() => this.canvasAgent.dispose());
    this.disposers.push(() => this.pluginAgent.dispose());
    this.runChanges = new HubRunChanges(store);
    this.relaySources = options.relaySources ?? new RelaySources();
    this.engineSettings = new HubEngineSettings(options.stateDir, () => options.managedBots?.env ?? process.env);
    this.cliUpdates = new CliUpdateChecker(this.engineSettings);
    this.cliInstaller = new CliUpdateInstaller(this.engineSettings, this.cliUpdates);
    this.customAgents = new HubCustomAgents(options.stateDir, () => this.engineSettings.environment());
    this.widgetSettings = new HubWidgetSettings(options.stateDir);
    this.sideSessions = new HubSideSessions(store, auth, (botId, method, params, timeout) => this.callBot(botId, method, params, timeout), botId => this.bots.get(botId)?.audioRecording ?? false);
    this.disposers.push(() => this.sideSessions.dispose());
    this.voiceSettings = options.voiceSettings ?? new HubVoiceSettings(options.stateDir);
    this.asrSetup = options.asrSetup ?? new QwenAsrSetup();
    this.profile = new HostProfile(store.db);
    this.network = new PrivateNetwork(store, auth, this.profile, {
      exchange: options.networkExchange ?? ((host, request) => exchangeNetworkPeer(host, request, { signal: this.networkAbort.signal })),
      verifyManagedDirect: route => this.hostRoutes.isListeningManagedDirect(route),
    });
    this.hostRoutes = new HostRoutes({ store, network: this.network, publicKey: auth.publicKey, stateDir: options.stateDir, listeners: () => this.managedListeners(), ...(options.selfCheckRoute ? { selfCheckRoute: options.selfCheckRoute } : {}) });
    this.hostResources = new HubHostResources({
      store,
      desktopAppPid: options.hostResourcesDesktopAppPid,
      childPids: options.hostResourcesBotPids ?? (() => this.botManager?.childPids() ?? new Map()),
      turnPids: options.hostResourcesTurnPids,
      stopBotTurn: options.hostResourcesStopBotTurn ?? (async (botId, conversationId, userId) => {
        const result = z.object({ stopped: z.boolean() }).parse(await this.callBot(botId, "stop", { conversationId, userId }));
        return result.stopped;
      }),
      sampleProcesses: options.hostResourcesSampler,
      killPid: options.hostResourcesKillPid,
      sampleCacheTtlMs: options.hostResourcesSampleCacheTtlMs,
      now: options.hostResourcesNow,
    });
    this.cloudflare = new HubCloudflareTunnel({
      store,
      // When the edge listener could not bind, status still names the configured port.
      loopbackTarget: () => this.edgeHttp.listening ? this.edgeUrl : `http://127.0.0.1:${options.edgePort ?? 0}`,
      listenerUnavailable: () => this.edgeListenerError,
    });
    const conversationsCreated = (userId: string, conversations: Conversation[], includeGroupMembers = false) => {
      for (const conversation of conversations) {
        this.trackTask(this.broadcastConversation(
          conversation,
          c => (c.session?.userId === userId || includeGroupMembers && conversation.type === "group" && c.conversationIds.has(conversation.id))
            && (!conversation.hidden || c.capabilities.includes(DISPATCH_CAPABILITY)),
          undefined,
          true,
        ).catch(() => undefined));
      }
    };
    this.conversationFolders = new ConversationFolders(store.db);
    this.botMessages = new BotMessages(store, auth, this.network, attachments, undefined,
      botId => { const connection = this.bots.get(botId); return connection?.ready ? connection.botMessages : undefined; },
      (userId, conversation) => conversationsCreated(userId, [conversation]),
      // Issue #62: read the live run and merge into it. Both are Gateway RPCs;
      // a lost reply is uncertain and is never retried here.
      { capable: botId => { const connection = this.bots.get(botId); return connection?.ready ? connection.botSteer : undefined; },
        status: (botId, conversationId) => this.callBot(botId, "botMessage.steer.status", { conversationId }, STEER_STATUS_TIMEOUT_MS),
        steer: (botId, call) => this.callBot(botId, "botMessage.steer", call, STEER_CALL_TIMEOUT_MS),
        reconcile: (botId, call) => this.callBot(botId, "botMessage.steer.reconcile", call, STEER_RECONCILE_TIMEOUT_MS),
        dispatch: botId => { this.trackTask(this.dispatchPending(botId).catch(() => options.onWarning?.("queue_dispatch_failed"))); } },
      this.conversationFolders,
      (userId, folders) => { for (const client of this.clients) if (client.session?.userId === userId) this.publishClient(client, { v: 1, type: "conversation-folders.updated", folders }); });
    this.dispatch = new HubDispatch(store, {
      source: () => this.botMessages.ownSource(),
      conversationCreated: (userId, conversation) => conversationsCreated(userId, [conversation]),
      stop: (botId, conversationId, userId, messageId) => this.callBot(botId, "stop", { conversationId, userId, messageId }),
      copyAttachment: (attachmentId, targetConversationId, ownerId) => attachments.copyToConversation(attachmentId, targetConversationId, ownerId),
    });
    const remoteDispatchCtx: RemoteDispatchContext = {
      store,
      auth,
      network: this.network,
      attachments,
      get workers() { return server.botManager ?? server.dispatch.workers; },
      workerCapable: botId => { const connection = this.bots.get(botId); return connection?.ready ? connection.botMessages : undefined; },
      quotaScopes: async () => {
        const quotas = hubEngineQuotas({
          bots: () => store.bots("owner"),
          validate: async () => undefined,
          connection: id => { const connection = this.bots.get(id); return connection ? { key: connection, supported: connection.engineQuota, ready: connection.ready } : undefined; },
          call: (id, request) => this.callBot(id, "quota.get", request, 2_000),
        });
        return (await quotas.directory()).scopes;
      },
      conversationCreated: (userId, conversation) => conversationsCreated(userId, [conversation]),
      stop: (botId, conversationId, userId, messageId) => this.callBot(botId, "stop", { conversationId, userId, messageId }),
    };
    const server = this;
    this.remoteDispatchCtx = remoteDispatchCtx;
    this.botMessages.remoteDispatch = (passport, routePath, data, localAdmission) =>
      handleRemoteDispatchRequest(remoteDispatchCtx, passport.sourceKey, passport.source, passport.targetBot, routePath, data, localAdmission);
    this.botMessages.readQuotaDirectory = async () => {
      const quotas = hubEngineQuotas({
        bots: () => store.bots("owner"),
        validate: async () => undefined,
        connection: id => { const connection = this.bots.get(id); return connection ? { key: connection, supported: connection.engineQuota, ready: connection.ready } : undefined; },
        call: (id, request) => this.callBot(id, "quota.get", request, 2_000),
      });
      return quotas.directory();
    };
    this.dispatch.remote = {
      ownHost: () => this.botMessages.ownSource(),
      networkPeers: async () => {
        const view = await this.network.view();
        return (view.membership?.manifest.hosts ?? []).filter(h => h.publicKey !== auth.publicKey && h.state === "active" && !h.revoked);
      },
      localLoad: health => readLocalHostLoad(remoteDispatchCtx, health),
      callPeer: async (peer, sourceBot, routePath, data, requestId) => {
        const own = await this.botMessages.ownSource();
        const body = Buffer.from(JSON.stringify(data));
        const passport: BotPassport = {
          v: 1,
          sourceKey: auth.publicKey,
          targetKey: peer.publicKey,
          source: { hostId: own.hostId, hostName: own.hostName.slice(0, 256), botId: sourceBot.id, botName: sourceBot.name.slice(0, 256), requestId: requestId.slice(0, 128), hops: 1 },
          targetBot: REMOTE_DISPATCH_TARGET_BOT,
          method: "POST",
          path: routePath,
          digest: createHash("sha256").update(body).digest("hex"),
          expiresAt: Date.now() + BOT_PASSPORT_TTL_MS,
          nonce: randomUUID(),
        };
        const signed = { passport, signature: auth.signBotPassport(passport) };
        return this.botMessages.exchange(peer, signed, body);
      },
      importAttachment: async (conversationId, ownerId, file, readChunk) => {
        if (!file.sha256) throw new HubError("remote_attachment_sha256_required", 502);
        if (!Number.isSafeInteger(file.size) || file.size <= 0) throw new HubError("remote_attachment_invalid_size", 502);
        if (file.size > attachments.maxFileBytes) throw new HubError("file_too_large", 413);
        const created = await attachments.create(ownerId, {
          conversationId,
          name: file.name,
          size: file.size,
          mime: file.mime,
          sha256: file.sha256,
        });
        if ((await attachments.status(ownerId, created.id)).complete) return created.id;
        const hasher = createHash("sha256");
        let offset = 0;
        let chunkIndex = 0;
        while (offset < file.size) {
          const expectedChunkSize = Math.min(CHUNK_BYTES, file.size - offset);
          const parts: Buffer[] = [];
          let collected = 0;
          while (collected < expectedChunkSize) {
            const slice = await readChunk(offset);
            if (!slice.length) throw new HubError("remote_attachment_truncated", 502);
            const remainingInChunk = expectedChunkSize - collected;
            const piece = slice.length > remainingInChunk ? slice.subarray(0, remainingInChunk) : slice;
            parts.push(piece);
            hasher.update(piece);
            collected += piece.length;
            offset += piece.length;
          }
          const chunkBuf = parts.length === 1 ? parts[0]! : Buffer.concat(parts, expectedChunkSize);
          await attachments.putChunk(ownerId, created.id, chunkIndex, chunkBuf);
          chunkIndex++;
        }
        if (offset !== file.size || hasher.digest("hex") !== file.sha256) {
          throw new HubError("remote_attachment_integrity_failed", 502);
        }
        await attachments.complete(ownerId, created.id);
        return created.id;
      },
    };
    this.agentBuses = new HubAgentBuses(store, {
      workerCapable: (botId) => { const connection = this.bots.get(botId); return connection?.ready ? connection.agentBus : undefined; },
      stop: (botId, params) => this.callBot(botId, "agentBus.stop", params),
      conversationsCreated,
    });
    this.teamworkStop = new HubTeamworkStop(store, {
      stopWorker: ({ botId, conversationId, messageId }) => this.bots.get(botId)?.ready && !this.bots.get(botId)?.teamworkStop
        ? Promise.resolve({ foreground: "unsupported", backgroundUnknown: "unsupported" })
        : this.callBot(botId, "teamwork.stopInput", { conversationId, messageId }, 5_000),
      stopPeer: (key, scopeId) => this.botMessages.stopTeamworkPeer(key, scopeId),
      dispatch: botId => this.scheduleDispatch(botId),
    });
    this.botMessages.stopTeamwork = (work, validate) => this.teamworkStop.stop(work, validate);
    this.botMessages.readTeamworkInputStatus = (botId, conversationId, messageId) => this.readTeamworkInputStatus(botId, conversationId, messageId);
    let retryingTeamworkStops = false;
    const teamworkRetry = setInterval(() => {
      if (retryingTeamworkStops || this.stopping) return;
      retryingTeamworkStops = true;
      this.trackTask(this.teamworkStop.retryPending().catch(() => options.onWarning?.("teamwork_stop_retry_failed"))
        .finally(() => { retryingTeamworkStops = false; }));
    }, 5_000);
    teamworkRetry.unref();
    this.disposers.push(() => clearInterval(teamworkRetry));
    this.teamworks = new HubTeamworkWorkflows(store, auth.publicKey);
    this.teamworkRunner = new HubTeamworkRunner(store, this.teamworks, {
      localPublicKey: this.auth.publicKey,
      botMessages: this.botMessages,
      attachments: this.attachments,
      copyAttachment: (id, conversationId, userId) => this.attachments.copyToConversation(id, conversationId, userId),
      trackRun: work => this.trackTask(work.catch(() => options.onWarning?.("teamwork_run_failed"))),
      onConversationsCreated: (userId, conversations) => conversationsCreated(userId, conversations),
      onBotDispatchNeeded: (botId) => this.scheduleDispatch(botId),
      readInputStatus: this.botMessages.readTeamworkInputStatus,
      cancelWork: scopeId => this.teamworkStop.stop({ sourceKey: auth.publicKey, scopeId }),
    });
    this.teamworkParticipants = new HubTeamworkParticipants(store, this.teamworks, this.teamworkRunner, this.botMessages, {
      request: (key, request, signal) => this.crossHostGroups.teamworkRequest(key, request, signal),
      track: task => this.trackTask(task.catch(() => options.onWarning?.("teamwork_participant_failed"))),
      dispatch: botId => this.scheduleDispatch(botId),
    });
    this.groupDiscussions = new HubGroupDiscussions(store, {
      stopping: () => this.stopping,
      workerCapable: (botId, remoteSpeakers) => {
        const connection = this.bots.get(botId);
        return connection?.ready ? connection.groupDiscussion && (!remoteSpeakers || connection.remoteGroupDiscussion) : undefined;
      },
      exchangePeer: (target, input) => this.crossHostGroups.exchangeDiscussionTurn(target, input),
      receivePeerFiles: (publicKey, binding, userId, files, check) => receiveDiscussionFiles(
        this.attachments, userId, binding.conversationId, files, check, (fileId, index) =>
          this.crossHostGroups.readDiscussionPeerChunk(publicKey, { binding, fileId, index, direction: "reply" })),

      roomHistory: (run, speaker) => this.crossHostGroups.discussionRoomHistory(run, speaker),
      // Exactly this input's live run; never another turn of the conversation.
      stop: (botId, conversationId, messageId) => this.callBot(botId, "stop", { conversationId, messageId }),
    });
    this.crossHostGroups = new HubCrossHostGroups(store, this.auth, {
      localUrl: () => this.http.listening ? this.url : undefined,
      localHostName: async () => (await this.profile.read()).name,
      stopping: () => this.stopping,
      networkPeers: async () => {
        const view = await this.network.view().catch(() => undefined);
        const hosts = view?.membership?.manifest?.hosts ?? [];
        return hosts
          .filter((h) => !h.revoked && h.state === "active" && h.publicKey !== this.auth.publicKey && h.routes.length > 0)
          .map((h) => ({
            hostId: `host_${createHash("sha256").update(h.publicKey).digest("hex").slice(0, 12)}`,
            hostName: h.name,
            publicKey: h.publicKey,
            url: h.routes[0]!.url,
            routes: h.routes,
          }));
      },
      requireNetworkPeerInTransaction: (publicKey) => this.network.requireMessagePeerInTransaction(publicKey),
      onConversationsChanged: (userId, conversations) => conversationsCreated(userId, conversations, true),
      onGroupStopLocal: async (groupId, userId) => {
        await this.groupHandoffs.stopGroup(groupId).catch(() => options.onWarning?.("group_handoff_failed"));
        await this.groupDiscussions.endActiveForGroup(groupId, userId).catch(() => options.onWarning?.("group_discussion_settle_failed"));
        const targets = await this.store.db.serial(async () => {
          const convs = await this.store.db.all<{ id: string }>("SELECT id FROM conversations WHERE id=? OR parent_id=?", [groupId, groupId]);
          const pairs: Array<{ conversationId: string; botId: string }> = [];
          for (const row of convs) {
            const bots = await this.store.db.all<{ member_id: string }>("SELECT member_id FROM conversation_members WHERE conversation_id=? AND member_type='bot'", [row.id]);
            for (const b of bots) pairs.push({ conversationId: row.id, botId: b.member_id });
          }
          return pairs;
        });
        await Promise.allSettled(targets.map((t) => this.callBot(t.botId, "stop", { conversationId: t.conversationId }).catch(() => undefined)));
      },
    });
    this.groupDiscussionPeer = new HubGroupDiscussionPeer(store, this.crossHostGroups, this.attachments, {
      stopping: () => this.stopping,
      track: work => this.trackTask(work),
      workerCapable: botId => {
        const connection = this.bots.get(botId);
        return connection?.ready ? connection.groupDiscussion && connection.remoteGroupDiscussion && connection.botMessages : undefined;
      },
      stop: (botId, conversationId, messageId) => this.callBot(botId, "stop", { conversationId, messageId }, 4000),
      release: (botId, messageId) => {
        this.trackTask(new HubPromptQueue(this.store).settled(botId, messageId)
          .catch(() => this.options.onWarning?.("queue_dispatch_failed")));
        this.scheduleDispatch(botId);
      },
    });
    // A member's reply that names other members as @Name wakes them (Orca's
    // inline group hand-off); local and remote members alike.
    // `tarobot groups assign`: the caller's live turn is checked here; the
    // hand-off core owns the task, its eligibility, budget and idempotency.
    this.groupAssign = new HubGroupAssign(store, (): GroupAssignCore => this.groupHandoffs, () => this.crossHostGroups);
    this.groupHandoffs = new HubGroupHandoffs(store, {
      dispatch: (botId) => this.scheduleDispatch(botId),
      background: work => this.trackTask(work.catch(() => options.onWarning?.("group_handoff_failed"))),
      deliverRemote: (userId, questionIds) => this.crossHostGroups.deliverQueuedQuestions({ userId, questionIds }),
      source: () => this.botMessages.ownSource(),
    });
    this.crossHostGroups.setHandoffs({
      roomMemberNames: (room, group, input) => this.groupHandoffs.roomMemberNamesInTransaction(room, group, input),
      questionText: (sourceMessageId, memberKey, text) => this.groupHandoffs.remoteQuestionTextInTransaction(sourceMessageId, memberKey, text),
      answered: (answer) => this.trackTask(this.groupHandoffs.remoteAnswered(answer).catch(() => options.onWarning?.("group_handoff_failed"))),
    });
    this.conversationPins = new ConversationPins(store.db);
    this.crossHostFolderOrder = new CrossHostFolderOrder(store.db);
    this.avatars = new HubAvatars(store);
    this.linkPreviews = new HubLinkPreviews(store, attachments);
    this.savedWorkspaces = new SavedWorkspaces(store);
    const resolveBotStateDir = async (botId: string, remainingMs: number) => {
      const deadline = Date.now() + remainingMs;
      if (this.botManager && await this.botManager.owns(botId)) return path.join(options.stateDir, "bots", botId);
      return z.object({ stateDir: z.string().refine(path.isAbsolute) }).parse(await this.callBot(botId, "files.root", {}, Math.max(1, deadline - Date.now()))).stateDir;
    };
    // A conversation may use its own folder (saved workspaces). The diff viewer and the Files panel must agree on it.
    const conversationWorkspace = (conversationId: string) => store.conversationWorkspacePath(conversationId);
    this.workspaceDiff = new HubWorkspaceDiff(resolveBotStateDir, { conversationWorkspace });
    this.workspaceFiles = new HubWorkspaceFiles(resolveBotStateDir, this.workspaceDiff, conversationWorkspace);
    this.fileCenter = new HubFileCenter(options.stateDir, async () => {
      const result: FileCenterRoots = { instances: [], warnings: [] };
      for (const bot of await store.bots("owner")) {
        try {
          const stateDir = this.botManager && await this.botManager.owns(bot.id)
            ? path.join(options.stateDir, "bots", bot.id)
            : z.object({ stateDir: z.string().refine(path.isAbsolute) }).parse(await this.callBot(bot.id, "files.root", {})).stateDir;
          result.instances.push({ name: bot.id, stateDir });
        } catch { result.warnings.push(`${bot.name}: Bot 不在线或尚不支持文件盘点，本次未计入。`); }
      }
      return result;
    });
    const ownedPushSender = options.pushSender ? undefined : createPushSender(options.push ?? {});
    const pushSender: PushSender = options.pushSender ?? ownedPushSender!;
    const pushHostId = `hub_${createHash("sha256").update(Buffer.from(this.auth.publicKey, "base64")).digest("hex")}`;
    if (ownedPushSender) this.disposers.push(ownedPushSender.close);
    this.disposers.push(() => {
      for (const timer of this.systemPushTimers) clearTimeout(timer);
      this.systemPushTimers.clear();
    });
    const foregroundTimeoutMs = options.foregroundTimeoutMs ?? 20_000;
    this.pushWorker = new PushWorker(store, (subscription, payload) => pushSender(subscription, { ...payload, hostId: pushHostId }), (deviceId) => {
      const now = Date.now();
      return [...this.clients].some((c) => c.session?.deviceId === deviceId && c.foreground && c.ws.readyState === WebSocket.OPEN && now - c.lastSeenAt <= foregroundTimeoutMs);
    });
    const deliverOwnerSystemPush = async (alert: RelayCertAlert): Promise<void | { deferred?: boolean }> => {
      if (this.stopping) return { deferred: true };
      const rows = await this.store.db.serial(() => this.store.db.all<{
        id: string;
        push_json: string;
        binding_revision: string | null;
        preferences_json: string | null;
        options_json: string | null;
      }>(
        "SELECT d.id,d.push_json,b.revision binding_revision,p.preferences_json,o.options_json FROM devices d LEFT JOIN push_bindings b ON b.device_id=d.id LEFT JOIN device_preferences p ON p.device_id=d.id LEFT JOIN device_notification_options o ON o.device_id=d.id WHERE d.user_id='owner' AND d.revoked=0 AND d.push_json IS NOT NULL",
      ));
      const now = (options.relayCertMonitor?.now ?? Date.now)();
      const urgent = alert.status === "imminent" || alert.status === "expired" || alert.status === "identity_mismatch";
      let attempted = 0;
      let quietDeferred = 0;
      for (const row of rows) {
        if (this.stopping) return { deferred: true };
        let rawSub: unknown;
        try { rawSub = JSON.parse(row.push_json); } catch { continue; }
        const sub = pushSubscriptionSchema.safeParse(rawSub);
        if (!sub.success) continue;
        const prefs = effectivePreferences(row.preferences_json, row.options_json);
        if (!prefs.enabled) continue;
        if (!urgent && quietNow(prefs, now)) { quietDeferred++; continue; }
        attempted++;
        const body = notificationShowsPreview(prefs)
          ? formatRelayCertPushBody(alert, prefs.timeZone)
          : genericNotificationBody("action");
        const payload: PushPayload = {
          id: alert.id,
          hostId: pushHostId,
          title: "TaroCub",
          body,
          conversationId: RELAY_CERT_ALERT_CONVERSATION_ID,
          messageId: alert.id,
          kind: "action",
          at: alert.checkedAt,
        };
        const attemptDelivery = async (attempt: number): Promise<void> => {
          if (this.stopping) return;
          const result = await pushSender(sub.data, payload).catch(() => "retry" as const);
          if (result === "gone") {
            await this.store.db.transaction(async () => {
              await this.store.db.run(
                "UPDATE devices SET push_json=NULL WHERE id=? AND push_json=? AND (SELECT revision FROM push_bindings WHERE device_id=devices.id) IS ?",
                [row.id, row.push_json, row.binding_revision],
              );
            }).catch(() => undefined);
            return;
          }
          if (result === "retry" && attempt < 4 && !this.stopping) {
            const delayMs = Math.min(60_000, 2_000 * 2 ** attempt);
            const timer = setTimeout(() => {
              this.systemPushTimers.delete(timer);
              this.trackTask(attemptDelivery(attempt + 1).catch(() => undefined));
            }, delayMs);
            timer.unref();
            this.systemPushTimers.add(timer);
          }
        };
        await attemptDelivery(0);
      }
      if (this.stopping || (attempted === 0 && quietDeferred > 0)) return { deferred: true };
    };
    this.relayCertMonitor = new RelayCertMonitor({
      db: store.db,
      stateDir: options.stateDir,
      hubPublicKey: this.auth.publicKey,
      getHostName: async () => (await this.profile.read()).name,
      getSharedRoutes: async () => (await this.hostRoutes.view()).routes.map(item => item.route),
      onAlertsChanged: (alerts) => {
        for (const client of this.clients) {
          if (client.isOwner && client.readySent) {
            this.publishClient(client, { v: 1, type: "relay.cert-alerts.updated", alerts });
          }
        }
      },
      onAlertTriggered: deliverOwnerSystemPush,
      onAudit: (kind, detail) => this.store.audit(kind, "hub", detail),
      onWarning: options.onWarning,
      ...options.relayCertMonitor,
    });
    this.http = options.tls ? createTlsServer(options.tls) : createServer();
    this.attachListener(this.http, options.host ?? "127.0.0.1", options.port ?? 0, !!options.tls, !options.tls, options.exposure);
    if (options.tls) this.attachListener(createServer(), "127.0.0.1", options.instancePort ?? 0, false, true);
    // Dedicated non-instance loopback listener exclusively for edge-terminated
    // tunnels (e.g. DIY Cloudflare Tunnel). Local vs remote trust and instance
    // privileges are enforced by listener boundary, never by HTTP headers.
    this.edgeHttp = createServer();
    this.attachListener(this.edgeHttp, "127.0.0.1", options.edgePort ?? 0, false, false, "private", false, undefined, true);
    for (const listener of options.tlsListeners ?? []) this.attachListener(createTlsServer(listener.tls), listener.host, listener.port, true, false, listener.exposure, listener.managed, listener.managed ? certificateAuthorityFromChain(listener.tls.cert) : undefined);
    this.disposers.push(store.subscribe((event) => {
      this.trackTask(this.broadcast(event).catch(() => options.onWarning?.("broadcast_failed")));
      // The input is already committed. App projection/read latency or failure
      // must not strand its durable delivery on an otherwise healthy worker.
      if (event.kind === "message.created" && typeof event.payload === "object" && event.payload !== null && !Array.isArray(event.payload) && event.payload.authorType === "user") {
        this.trackTask(this.dispatchPending().catch(() => options.onWarning?.("queue_dispatch_failed")));
      }
    }));
    this.disposers.push(store.onRemoteDispatch((dispatch) => {
      this.trackTask(this.crossHostGroups.deliverQueuedQuestions(dispatch).catch(() => options.onWarning?.("cross_host_group_dispatch_failed")));
    }));
    this.disposers.push(auth.onRevoke((deviceId) => { this.trackTask(this.hostTerminal.revokeDevice(deviceId)); for (const c of this.clients) if (c.session?.deviceId === deviceId) this.endClientSession(c, "device_revoked"); }));
    this.disposers.push(auth.onRevoke((deviceId) => {
      this.sideSessions.revoke(deviceId);
      this.canvasAgent.revokeForDevice(deviceId);
      this.pluginAgent.revokeForDevice(deviceId);
      for (const [controller, session] of this.downloads) if (session.deviceId === deviceId) controller.abort(new HubError("device_revoked", 401));
    }));
    // A separate CLI process can revoke a device or enqueue maintenance work.
    // Recheck connected device identities without relying on client heartbeats.
    const previews = setInterval(() => { if (!this.stopping) void this.linkPreviews.tick().catch(() => options.onWarning?.("link_preview_failed")); }, 500);
    previews.unref(); this.disposers.push(() => clearInterval(previews));
    const audit = setInterval(() => { if (!this.stopping) void store.flushAudit().catch(() => options.onWarning?.("audit_flush_failed")); }, 5000);
    audit.unref(); this.disposers.push(() => clearInterval(audit));
    let checking = false;
    const sweep = setInterval(() => {
      if (checking || this.stopping) return; checking = true;
      void this.sweep().catch(() => options.onWarning?.("hub_sweep_failed")).finally(() => { checking = false; });
    }, 500); sweep.unref(); this.disposers.push(() => clearInterval(sweep));
  }
  private attachListener(server: Server, host: string, port: number, tls: boolean, instance: boolean, exposure?: ListenerExposure, managed = false, authority?: string, edgeProxy = false): void {
    assertSafeBind(host, tls, exposure);
    // Keep idle HTTP/1.1 connections warm to match client connection pools (60 s)
    // and avoid repeating full double-TLS relay handshakes after brief pauses.
    server.keepAliveTimeout = 65_000;
    server.headersTimeout = 70_000;
    this.listeners.push({ server, host, port, tls, instance, ...(edgeProxy ? { edgeProxy: true } : {}), managed, ...(authority ? { authority } : {}) });
    server.on("connection", (socket) => {
      try { socket.setNoDelay?.(true); } catch { /* closed */ }
      try { socket.setKeepAlive?.(true, 15_000); } catch { /* closed */ }
      this.connections.add(socket);
      socket.once("close", () => this.connections.delete(socket));
    });
    server.on("request", (req, res) => {
      if (this.stopping) { res.setHeader("Connection", "close"); this.respondError(res, new HubError("hub_stopping", 503)); return; }
      const task = this.request(req, res, instance, edgeProxy).catch(async (e: unknown) => {
        if (req.url?.startsWith("/api/bot-messages/") || req.url?.startsWith("/api/instance/bot-messages") || req.headers["x-tarobot-message-passport"]) {
          await this.store.audit("bot-message.rejected", null, { stage: "http", reason: e instanceof HubError ? e.code.slice(0, 256) : "invalid_request" });
        }
        this.respondError(res, e);
      });
      this.httpTasks.add(task);
      void task.finally(() => this.httpTasks.delete(task)).catch(() => this.options.onWarning?.("request_failed"));
    });
    server.on("upgrade", (req, socket, head) => {
      if (!this.stopping && this.originAllowed(req) && this.screenSockets.handles(req.url ?? "")) {
        const source = this.relaySources.source(req.socket);
        this.screenSockets.upgrade(req, socket, head, instance && !tls, isLocalNetworkAddress(req.socket.remoteAddress ?? ""), this.screenRouteFromSource(source), /^relay:([^:]+):/.exec(source)?.[1]); return;
      }
      // Instance sockets are strictly fenced to listeners with `instance === true`.
      // Remote TLS listeners and the dedicated `edgeProxy` loopback listener have
      // `instance === false` so tunnel/relay traffic can never reach `/instance`.
      if (this.stopping || !this.originAllowed(req) || !["/ws", "/instance"].includes(req.url ?? "") || (req.url === "/instance" && !instance)) { socket.destroy(); return; }
      this.sockets.handleUpgrade(req, socket, head, (ws) => req.url === "/instance" ? this.instanceSocket(ws) : this.clientSocket(ws, this.requestSource(req, edgeProxy)));
    });
  }
  private screenRouteFromSource(source: string): ScreenTcpRouteKind {
    if (source.startsWith("relay:")) return "tcp_vps_relay";
    if (isTailscaleAddress(source)) return "tcp_tailscale";
    if (isLocalNetworkAddress(source) || isLoopback(source)) return "tcp_lan_direct";
    return "tcp_default";
  }
  private trackTask(work: Promise<unknown>): void {
    this.httpTasks.add(work);
    void work.finally(() => this.httpTasks.delete(work)).catch(() => undefined);
  }
  private bindListener(listener: (typeof this.listeners)[number]): Promise<void> {
    if (this.stopping || listener.retired || listener.server.listening) return Promise.resolve();
    const pending = this.listenerStarts.get(listener.server); if (pending) return pending;
    const { server, host, port } = listener;
    const work = new Promise<void>((resolve, reject) => {
      const cleanup = () => { server.off("error", failed); server.off("listening", ready); };
      const failed = (error: Error) => { cleanup(); reject(error); };
      const ready = () => { cleanup(); if (this.stopping || listener.retired) server.close(() => {}); resolve(); };
      server.once("error", failed); server.once("listening", ready);
      try { server.listen(port, host); } catch (error) { failed(error as Error); }
    }).catch(error => {
      // A missing Wi-Fi/VPN address must not take down the local controller,
      // workers or relay. Only additional TLS endpoints may recover later.
      if (server !== this.http && !listener.instance && !listener.edgeProxy && ["EADDRNOTAVAIL", "EADDRINUSE", "ENODEV", "ENETUNREACH", "EAFNOSUPPORT"].includes((error as NodeJS.ErrnoException).code ?? "")) {
        this.options.onWarning?.("optional_listener_unavailable"); return;
      }
      // The Cloudflare edge-proxy listener is optional: the Host starts without it
      // and the tunnel route stays unavailable for this run (no retry, no other
      // port: a named tunnel's ingress points at this exact port).
      if (listener.edgeProxy) {
        listener.retired = true;
        this.edgeListenerError = `edge_listener_unavailable: 127.0.0.1:${port} ${(error as NodeJS.ErrnoException).code ?? "bind_failed"}`;
        this.options.onWarning?.(this.edgeListenerError); return;
      }
      throw error;
    });
    this.listenerStarts.set(server, work);
    void work.finally(() => this.listenerStarts.delete(server)).catch(() => undefined);
    return work;
  }
  /** Called only by local, opted-in desktop network maintenance. Existing TLS
   * connections drain normally; replacing a leaf never changes the host CA. */
  async refreshTlsListeners(current: HubTlsListener[]): Promise<void> {
    if (this.stopping) return;
    for (const spec of current) assertSafeBind(spec.host, true, spec.exposure);
    const key = (value: { host: string; port: number }) => `${value.host}:${value.port}`;
    const wanted = new Set(current.map(key));
    if (this.listeners.some(listener => !listener.retired && !listener.managed && wanted.has(key(listener)))) throw new Error("managed_listener_conflict");
    for (const listener of this.listeners) if (listener.managed && !wanted.has(key(listener))) {
      listener.retired = true;
      if (listener.server.listening) listener.server.close(() => {});
    }
    for (const spec of current) {
      if (this.stopping) return;
      let listener = this.listeners.find(value => value.managed && !value.retired && key(value) === key(spec));
      if (!listener) {
        const server = createTlsServer(spec.tls); this.attachListener(server, spec.host, spec.port, true, false, spec.exposure, true, certificateAuthorityFromChain(spec.tls.cert));
        listener = this.listeners.at(-1)!;
      } else { (listener.server as import("node:https").Server).setSecureContext(spec.tls); listener.authority = certificateAuthorityFromChain(spec.tls.cert); }
      await this.bindListener(listener);
    }
  }
  /** Configured desktop-managed endpoints and whether each is actually bound;
   * `bindListener` tolerates an unavailable address, so configured ≠ reachable. */
  managedListeners(): ManagedListener[] {
    return this.listeners.filter(listener => listener.managed && !listener.retired)
      .map(listener => ({ host: listener.host, port: listener.port, listening: listener.server.listening, interfaceKey: lanInterfaceKey(listener.host), ...(listener.authority ? { authority: listener.authority } : {}) }));
  }
  /** Local maintenance only, after listener refresh releases the desktop mutex.
   * Database work only; shutdown drains it with other accepted tasks. */
  refreshHostRoutes(): Promise<void> {
    if (this.stopping) return Promise.resolve();
    const work = this.hostRoutes.refresh();
    this.trackTask(work);
    return work;
  }
  private releaseIdentityAdmission?: () => Promise<void>;
  static async start(options: HubServerOptions): Promise<HubServer> {
    const host = options.host ?? "127.0.0.1"; assertSafeBind(host, !!options.tls, options.exposure);
    for (const listener of options.tlsListeners ?? []) assertSafeBind(listener.host, true, listener.exposure);
    const existingIdentity = await acquireExistingHostIdentityAdmission(options.stateDir);
    let store: HubStore | undefined;
    let hub: HubServer | undefined;
    let releaseIdentity = existingIdentity?.release;
    try {
      store = await HubStore.open(options.stateDir);
      const activeStore = store;
      await store.db.serial(() => activeStore.db.run("UPDATE bots SET online=0"));
      await store.recoverSteering();
      const auth = await HubAuth.open(store, options.stateDir);
      if (existingIdentity && auth.publicKey !== existingIdentity.publicKey) throw new HostDirectoryError("conflict");
      releaseIdentity ??= await acquireHostIdentityAdmission(auth.publicKey);
      await auth.retireLegacyPendingPairings();
      const attachments = new HubAttachments(store, options.stateDir, options.maxFileBytes); await attachments.initialize();
      hub = new HubServer(store, auth, attachments, options);
      hub.releaseIdentityAdmission = releaseIdentity;
      hub.syncLineage = (await store.db.get<{ value: string }>("SELECT value FROM meta WHERE key='sync_lineage'"))?.value;
      // Runs whose input settled while this Hub was stopped never stay active.
      await hub.agentBuses.reconcile();
      await hub.teamworks.interruptHeadlessRuns();
      // Discussion turns settled while stopped advance once; uncertain ones pause.
      await hub.groupDiscussions.reconcile();
      await hub.cloudflare.load();
      for (const listener of hub.listeners) await hub.bindListener(listener);
      await hub.crossHostGroups.init();
      const runningHub = hub;
      const retryListeners = setInterval(() => {
        if (runningHub.stopping) return;
        for (const listener of runningHub.listeners) void runningHub.bindListener(listener).catch(() => options.onWarning?.("listener_retry_failed"));
      }, 30_000); retryListeners.unref(); hub.disposers.push(() => clearInterval(retryListeners));
      if (options.managedBots) {
        const running = hub;
        hub.botManager = new BotManager(store, options.stateDir, { ...options.managedBots, engineSettings: hub.engineSettings, customAgents: hub.customAgents, onRestartAdmissionResumed: id => { const connection = running.bots.get(id); if (connection && !connection.deferredDeliveries) connection.replayQueue = true; running.scheduleDispatch(id); } }, () => running.instanceUrl, (id) => running.broadcastBotStatus(id), options.onWarning);
        hub.dispatch.workers = hub.botManager;
        await hub.botManager.restore();
      }
      await hub.teamworkParticipants.resume();
      hub.pushWorker.start();
      await hub.relayCertMonitor.hydrate();
      hub.relayCertMonitor.start();
      hub.dispatch.start();
      hub.startNetworkSync();
      store.activityIndex.start();
      // Recover persisted `sending` cross-host questions in the background, after
      // listeners bind (callback routes are live) and Bots start: a sleeping peer
      // must not delay start. Same serialized path as the sweep (one recovery at a
      // time, per-question in-flight guard, stops between questions on stop());
      // tracked so close() drains it before SQLite closes.
      hub.trackTask(hub.crossHostGroups.recoverPendingQuestions({ includeRecent: true }).catch(() => options.onWarning?.("cross_host_question_recovery_failed")));
      return hub;
    } catch (error) { if (hub) await hub.close(); else { try { await store?.db.close(); } finally { await releaseIdentity?.(); } } throw error; }
  }
  private listenerUrl(server: Server, tls: boolean): string { const address = server.address(); if (!address || typeof address === "string") throw new Error("not_listening"); return `${tls ? "https" : "http"}://${address.family === "IPv6" ? `[${address.address}]` : address.address}:${address.port}`; }
  get url(): string { return this.listenerUrl(this.http, !!this.options.tls); }
  get urls(): string[] { return this.listeners.filter(({ server, edgeProxy }) => server.listening && !edgeProxy).map(({ server, tls }) => this.listenerUrl(server, tls)); }
  get instanceUrl(): string { const listener = this.listeners.find((l) => l.instance)!; return this.listenerUrl(listener.server, false); }
  get edgeUrl(): string { return this.listenerUrl(this.edgeHttp, false); }
  /** Set when the Cloudflare edge-proxy listener failed to bind at start. */
  edgeListenerError?: string;
  /** Terminal intent is synchronous, before any maintenance or route I/O.
   * Once accepted, an expired/cancelled CLI drain must never resume work. */
  beginShutdown(): void {
    this.stopping = true;
    for (const retry of this.queueWakeRetries.values()) clearTimeout(retry.timer);
    this.queueWakeRetries.clear();
    this.teamworkParticipants.close();
    this.teamworkRunner.close();
    this.workbench.close(); this.designSharing.close();
    this.hostTerminal.beginShutdown();
    if (this.hostDrainLease) clearTimeout(this.hostDrainLease.timer);
    this.hostDrainLease = undefined;
    this.botManager?.beginShutdown();
  }
  get shutdownComplete(): boolean { return this.closed; }
  close(): Promise<void> { this.beginShutdown(); return this.closing ??= this.finishClose(); }
  private startNetworkSync(): void {
    const tick = () => {
      if (this.stopping || this.networkTick) return;
      this.networkTick = this.network.tick().catch(() => { if (!this.stopping) this.options.onWarning?.("network_sync_failed"); })
        .finally(() => { this.networkTick = undefined; });
    };
    tick();
    const timer = setInterval(tick, 5_000); timer.unref();
    this.disposers.push(() => clearInterval(timer));
  }
  private async finishClose(): Promise<void> {
    const errors = new ShutdownErrors();
    await errors.run("network.cancel", () => { this.network.close(); this.networkAbort.abort(); });
    await errors.run("network.finish", () => this.networkTick);
    await errors.run("file-center.cancel", () => this.fileCenter.cancel());
    await errors.run("asr-setup.close", () => this.asrSetup.close());
    await errors.run("workspace-diff.cancel", () => this.workspaceDiff.close());
    await errors.run("previews.stop", () => this.linkPreviews.stop());
    await errors.run("workers.close", () => this.botManager?.close());
    await errors.run("cli-updates.close", () => Promise.all([this.cliInstaller.close(), this.cliUpdates.close()]).then(() => undefined));
    await errors.run("engine-settings.close", () => this.engineSettings.close());
    await errors.run("host-terminal.close", () => this.hostTerminal.dispose());
    await errors.run("dispatch.stop", () => this.dispatch.stop());
    await errors.run("relay-cert-monitor.stop", () => this.relayCertMonitor.stop());
    await errors.run("push.stop", () => this.pushWorker.stop());
    await errors.run("cloudflare.close", () => this.cloudflare.close());
    for (const dispose of this.disposers.splice(0)) await errors.run("subscription.close", dispose);
    await errors.run("listeners.finish", () => Promise.allSettled([...this.listenerStarts.values()]));
    for (const ws of this.sockets.clients) await errors.run("websocket.close", () => ws.terminate());
    for (const rpc of this.pendingRpc.values()) await errors.run("rpc.cancel", () => { clearTimeout(rpc.timer); rpc.reject(new Error("hub_stopping")); });
    this.pendingRpc.clear();
    for (const controller of this.downloads.keys()) await errors.run("download.cancel", () => controller.abort(new HubError("hub_stopping", 503)));
    await errors.run("file-center.close", () => this.fileCenter.close());
    const closedListeners = this.listeners.map(({ server }) => errors.run("listener.close", () => new Promise<void>((resolve, reject) => {
      if (!server.listening) { resolve(); return; }
      server.close(error => error ? reject(error) : resolve());
    })));
    // Track TCP peers too: HTTP closeAllConnections misses unfinished TLS
    // handshakes. Downloads were cancelled above; disconnect remaining peers
    // so incomplete request bodies cannot hold shutdown open indefinitely.
    for (const socket of this.connections) await errors.run("connection.close", () => socket.destroy());
    await Promise.all(closedListeners);
    // Keep SQLite available for work accepted before shutdown (including
    // cancellation/finalization), even after its HTTP connection has closed.
    // Accepted socket work can enqueue its final publication while settling.
    // Admission is frozen; drain the complete set before closing SQLite.
    while (this.httpTasks.size) await Promise.allSettled([...this.httpTasks]);
    await errors.run("teamwork.interrupt", () => this.teamworks.interruptHeadlessRuns());
    await errors.run("host-terminal.drain", () => this.hostTerminal.dispose());
    await errors.run("controller.finish", () => this.controllerEnrollment);
    await errors.run("drain.finish", () => this.hostDrainControl);
    await errors.run("audit.flush", () => this.store.flushAudit());
    // A still-live worker is an active state owner. Keep the DB and lock owned
    // until exit is confirmed instead of turning a cleanup error into a split Hub.
    if ((!this.botManager || this.botManager.shutdownComplete) && this.listeners.every(({ server }) => !server.listening)) {
      this.closed = await errors.run("database.close", () => this.store.db.close());
      if (this.closed) await errors.run("identity.release", async () => { await this.releaseIdentityAdmission?.(); this.releaseIdentityAdmission = undefined; });
    } else errors.errors.push(new Error("hub_writers_still_running"));
    errors.finish("hub_close_failed");
  }
  private async sweep(): Promise<void> {
    await this.remoteScreen.sweep();
    await this.canvasAgent.sweepRevokedDevices();
    await this.pluginAgent.sweepRevokedDevices();
    await this.hostTerminal.sweep();
    for (const client of this.clients) if (client.session) {
      try { await this.auth.validateSession(client.session); }
      catch (error) { this.endClientSession(client, error instanceof HubError && error.code === "device_revoked" ? "device_revoked" : "session_expired"); }
    }
    for (const [controller, session] of this.downloads) {
      try { await this.auth.validateSession(session); }
      catch (error) { controller.abort(error); }
    }
    for (const botId of this.bots.keys()) void this.dispatchActions(botId).catch(() => this.options.onWarning?.("action_dispatch_failed"));
    this.trackTask(this.groupDiscussions.syncPeerTurns().catch(() => this.options.onWarning?.("group_discussion_peer_sync_failed")));
    this.trackTask(this.groupDiscussionPeer.expire().catch(() => this.options.onWarning?.("group_discussion_peer_expiry_failed")));
    this.trackTask(this.crossHostGroups.flushPendingReplies().catch(() => this.options.onWarning?.("cross_host_reply_retry_failed")));
    this.trackTask(this.crossHostGroups.recoverPendingQuestions().catch(() => this.options.onWarning?.("cross_host_question_recovery_failed")));
    if (!this.recoveringGroupTurns && Date.now() >= this.nextGroupTurnRecovery) {
      this.recoveringGroupTurns = true;
      this.nextGroupTurnRecovery = Date.now() + 10_000;
      this.trackTask(recoverGroupSettlements(this.store.db, this.groupHandoffs)
        .then(() => this.groupHandoffs.sweepQuestions())
        .catch(() => this.options.onWarning?.("group_handoff_recovery_failed"))
        .finally(() => { this.recoveringGroupTurns = false; }));
    }
    if (Date.now() >= this.historyReleaseCheckAt) {
      this.historyReleaseCheckAt = Date.now() + 10_000;
      this.trackTask(this.conversationHistory.releaseExpired().catch(() => this.options.onWarning?.("history_release_failed")));
    }
  }
  private recoveringGroupTurns = false;
  private nextGroupTurnRecovery = 0;
  private historyReleaseCheckAt = 0;
  private originAllowed(req: IncomingMessage): boolean {
    const origin = req.headers.origin;
    if (!origin) return true;
    // Like `urls`, the dedicated edge-proxy (Cloudflare Tunnel) listener is not a local origin.
    const loopbackLocalhost = this.listeners.flatMap(({ server, tls, edgeProxy }) => {
      if (tls || edgeProxy || !server.listening) return [];
      const address = server.address();
      if (!address || typeof address === "string" || (address.address !== "127.0.0.1" && address.address !== "::1")) return [];
      return [new URL(`http://localhost:${address.port}`).origin];
    });
    return [...this.urls, ...loopbackLocalhost, ...NATIVE_ORIGINS, ...(this.options.origins ?? [])].includes(origin) || this.cloudflare.isOriginAllowed(origin);
  }
  private requestSource(req: IncomingMessage, edgeProxy = false): string {
    if (edgeProxy) {
      // Dedicated non-instance loopback listener for Cloudflare Tunnel only.
      // Attribute rate-limit/audit sources per external client IP from
      // Cloudflare's edge-inserted CF-Connecting-IP header, always strictly
      // inside the edge-proxy namespace (never loopback/trusted, never auth).
      const header = req.headers["cf-connecting-ip"];
      if (typeof header === "string") {
        try { return `edge-proxy:${sourceAddress(header.trim())}`; } catch { /* fall back to shared edge bucket */ }
      }
      return "edge-proxy:shared";
    }
    return this.relaySources.source(req.socket);
  }
  private send(ws: WebSocket, value: unknown): Promise<void> {
    const work = writeFrame(ws, value, this.fragmentSockets.has(ws));
    void work.catch((error: unknown) => {
      if (ws.readyState !== WebSocket.OPEN) return;
      if (error instanceof Error && error.message === "client_update_required") ws.send(JSON.stringify({ v: 1, type: "error", code: "client_update_required", message: "请更新客户端以读取完整长回答。", retryable: false }), () => ws.close(4008, "client_update_required"));
      else ws.terminate();
    });
    return work;
  }
  private async sendCheckedGroupDelivery(ws: WebSocket, frame: unknown, active: () => boolean, allowedInTransaction: () => Promise<boolean>): Promise<"sent" | "blocked" | "offline"> {
    let write: Promise<void> | undefined;
    const allowed = await this.store.db.serial(async () => {
      if (!await allowedInTransaction()) return false;
      // Enqueue on the same socket FIFO that carries controls while the stop
      // record and grants cannot change. Wait for the write outside the DB queue.
      if (active()) write = this.send(ws, frame);
      return true;
    });
    if (!allowed) return "blocked";
    if (!write) return "offline";
    await write;
    return "sent";
  }
  private sessionDesignatedCapable(session: AuthSession): boolean {
    return session.capabilities?.includes(CROSS_HOST_GROUPS_CAPABILITY) ?? false;
  }
  private errorFrame(ws: WebSocket, error: unknown, requestId?: string, conversationId?: string, title?: string): Promise<void> { return this.send(ws, { v: 1, type: "error", requestId, conversationId, code: error instanceof HubError ? error.code : error instanceof z.ZodError ? "invalid_request" : "internal_error", message: error instanceof HubError ? error.code === "client_update_required_after_restore" ? "主机已从备份恢复，请更新客户端以重新同步完整聊天记录。" : error.code === "history_metadata_unavailable" ? `${title ? `对话「${title.slice(0,80)}」` : "该对话"}的同步索引不完整，请联系主机管理员检查或从可信备份恢复；聊天原文仍保留，修复后重新连接。` : error.code === "group_designated_client_update_required" ? "此群已开启指定 Bot 回复，请更新 App 后发送，或先 @ 指定回复的 Bot。" : error.code : "Request failed", retryable: error instanceof HubError ? (error.status >= 500 || error.code === "session_expired") : !(error instanceof z.ZodError) }); }
  private endClientSession(client: Client, code: "device_revoked" | "session_expired"): void {
    if (client.rejected) return;
    client.rejected = code;
    if (client.session) { this.workbench.unregister(this.workbenchPeer(client)); this.designSharing.disconnect(this.designSharePeer(client)); this.canvasAgent.detachForOwner(client); this.pluginAgent.detachForOwner(client); }
    void this.store.audit("socket.rejected", client.session?.deviceId ?? null, { code }).catch(() => undefined);
    void this.send(client.ws, { v: 1, type: "notice", code }).finally(() => client.ws.close(4001, code)).catch(() => undefined);
  }
  private async sendClient(client: Client, value: unknown): Promise<void> {
    if (client.rejected) throw new HubError(client.rejected, 401);
    if (!client.session || client.ws.readyState !== WebSocket.OPEN) throw new HubError("sync_disconnected", 503);
    try {
      if (value === CLIENT_PONG && client.readySent) await this.auth.validateHeartbeat(client.session);
      else await this.auth.validateSession(client.session);
    } catch (error) {
      if (error instanceof HubError && error.status === 401) this.endClientSession(client, error.code === "device_revoked" ? "device_revoked" : "session_expired");
      throw error;
    }
    // Revocation can finish while this send waits for the authentication queue.
    if (client.rejected) throw new HubError(client.rejected, 401);
    if (client.ws.readyState !== WebSocket.OPEN) throw new HubError("sync_disconnected", 503);
    await this.send(client.ws, value);
  }
  private publishClient(client: Client, value: unknown): void {
    if (!client.readySent) {
      if (client.rejected || client.ws.readyState !== WebSocket.OPEN) return;
      // Clients ignore application frames before ready. Preserve changes made
      // after its snapshots were read; reconnect for fresh snapshots if a stalled
      // handshake accumulates too much metadata. Message bodies use pendingSync.
      if (client.pendingPublications.length >= 256) { client.pendingPublications.length = 0; client.ws.terminate(); return; }
      client.pendingPublications.push(value);
      return;
    }
    // Broadcast failure belongs to this connection, never to the committed
    // event or to another recipient. Reconnect replays the durable journal.
    void this.sendClient(client, value).catch(() => { if (!client.rejected) client.ws.terminate(); });
  }
  private broadcastTail: Promise<void> = Promise.resolve();
  private broadcast(event: HubEvent): Promise<void> {
    // Reserve the committed event's projection read immediately. Deferring it
    // until the preceding broadcast completes repeatedly puts each event behind
    // newer writes from every Bot, growing display latency under live load.
    // Reads still use the database's serial queue; publication remains ordered.
    const recipients = [...this.clients];
    const prepared = this.store.eventProjections(event, [...new Set(recipients.flatMap(client => client.session ? [client.session.userId] : []))]);
    // A later read can fail before its publication turn. Handle it now and let
    // the ordered task report the same failure without poisoning following work.
    void prepared.catch(() => undefined);
    const task = this.broadcastTail.then(() => this.broadcastOrdered(event, recipients, prepared)).catch(error => {
      // A failed final projection may have no later event to expose a gap.
      // Retire only affected, still-behind connections so their normal reconnect
      // replays the journal (or takes a snapshot after retention). Never advance
      // a cursor past a failed projection or bypass per-user visibility checks.
      for (const client of recipients) {
        // While a replacement snapshot is unacknowledged, the hello cursor may
        // still exceed this Host's head. It is not evidence of delivered state.
        const syncing = client.syncing && (!client.capabilities.includes(CONVERSATION_SYNC_CAPABILITY) || client.syncingConversations.has(event.conversationId));
        if (client.session && client.conversationIds.has(event.conversationId)
          && !client.syncFailures.has(event.conversationId)
          && (syncing || (client.cursors[event.conversationId] ?? 0) < event.seq)) client.ws.terminate();
      }
      throw error;
    });
    this.broadcastTail = task.catch(() => undefined); return task;
  }
  private async broadcastOrdered(event: HubEvent, recipients: Client[], prepared: Promise<Map<string, HubEvent>>): Promise<void> {
    const projections = await prepared;
    for (const client of recipients) {
      if (!client.session || !client.conversationIds.has(event.conversationId) || client.syncFailures.has(event.conversationId)) continue;
      if (client.syncing && (!client.capabilities.includes(CONVERSATION_SYNC_CAPABILITY) || client.syncingConversations.has(event.conversationId))) client.pendingSync.add(event.conversationId);
      else {
        // Clients authenticated after preparation recover this event through
        // their own snapshot/replay, never through another user's projection.
        const projected = projections.get(client.session.userId);
        if (projected) this.sendEvent(client, projected);
      }
    }
  }
  private sendEvent(client: Client, event: HubEvent): void {
    if (event.seq <= (client.cursors[event.conversationId] ?? 0)) return;
    this.publishClient(client, this.eventFrame(client, event));
    client.cursors[event.conversationId] = event.seq;
  }
  private eventFrame(client: Client, event: HubEvent): unknown {
    if (event.kind === "message.created" || event.kind === "message.updated") {
      const payload = event.payload;
      // Older workflow builds persisted the worker directive in replay bodies.
      if (payload && typeof payload === "object" && !Array.isArray(payload) && "teamworkTurn" in payload) {
        const { teamworkTurn: _directive, ...message } = payload;
        event = { ...event, payload: message };
      }
      const parsed = messageSchema.safeParse(event.payload);
      if (parsed.success) {
        // Durable events retain full snapshots. Each connection starts with a
        // full base, including when replay begins in the middle of a stream.
        // This also keeps clients without streaming.v1 fully compatible.
        const message: Message = client.capabilities.includes("cards.v1") ? parsed.data : { ...parsed.data, blocks: [{ type: "text", text: blocksText(parsed.data.blocks) }] };
        const previous = client.streams.get(message.id);
        const delta = previous && client.capabilities.includes("streaming.v1") ? messageDelta(previous, message, { cardExtra: client.capabilities.includes(CARD_EXTRA_STREAM_CAPABILITY) }) : undefined;
        if (!previous || message.version > previous.version) {
          if (message.status === "streaming" && client.capabilities.includes("streaming.v1")) client.streams.set(message.id, message);
          else client.streams.delete(message.id);
        }
        return delta ? { ...event, kind: "message.stream", payload: delta } : { ...event, payload: message };
      }
    }
    return event;
  }
  private async sendSync(client: Client, frame: unknown): Promise<void> {
    if (client.ws.readyState !== WebSocket.OPEN) throw new HubError("sync_disconnected", 503);
    await this.sendClient(client, frame);
  }
  private async syncConversation(client: Client, conversationId: string, snapshots: boolean): Promise<void> {
    const userId = client.session!.userId;
    let cursor = client.cursors[conversationId] ?? 0;
    const head = await this.store.syncHead(userId, conversationId);
    const lineageMismatch = !!this.syncLineage && client.syncLineages[conversationId] !== this.syncLineage;
    // A legacy delta-only client cannot reset its persisted cursor or replace
    // missing history. Silently declaring synchronization complete leaves it
    // permanently blind after a restore; surface the required upgrade.
    if (!client.capabilities.includes("snapshot.v1") && lineageMismatch)
      throw new HubError("client_update_required_after_restore", 426);
    if (!client.capabilities.includes("snapshot.v1") && (cursor > head.seq || cursor + 1 < head.firstSeq))
      throw new HubError("client_update_required", 426);
    const incremental = !lineageMismatch && client.capabilities.includes(SNAPSHOT_DELTA_CAPABILITY);
    if (snapshots && client.capabilities.includes("snapshot.v1") && (lineageMismatch || head.seq - cursor > (incremental ? SNAPSHOT_DELTA_THRESHOLD : SNAPSHOT_EVENT_THRESHOLD) || cursor > head.seq || cursor + 1 < head.firstSeq)) {
      let snapshotSeq = cursor;
      try {
        for await (const frame of this.store.snapshotFrames(userId, conversationId, cursor, { incremental })) {
          if (frame.type === "snapshot.begin") {
            // A replacement can follow replay pages on this same socket. Its
            // canonical versions supersede every previous delta base.
            for (const [id, message] of client.streams) if (message.conversationId === conversationId) client.streams.delete(id);
            if (this.syncLineage && client.capabilities.includes(SYNC_LINEAGE_CAPABILITY)) frame.lineage = this.syncLineage;
            snapshotSeq = frame.seq; client.snapshot = { id: frame.id, sent: 0, received: 0, bytes: 0, pending: [] }; }
          if (frame.type === "snapshot.message") {
            // snapshot.v1 is strict in older clients; only send the additional
            // activity timestamp after the client explicitly opts in.
            if (!client.capabilities.includes(SNAPSHOT_ACTIVITY_CAPABILITY)) delete frame.contentAt;
            if (!client.capabilities.includes("cards.v1")) frame.message = { ...frame.message, blocks: [{ type: "text", text: blocksText(frame.message.blocks) }] };
            if (frame.message.status === "streaming" && client.capabilities.includes("streaming.v1")) client.streams.set(frame.message.id, frame.message);
            const bytes = Buffer.byteLength(JSON.stringify(frame));
            await this.waitSnapshotReceipts(client, bytes);
            client.snapshot!.sent = frame.index + 1;
            client.snapshot!.bytes += bytes;
            client.snapshot!.pending.push({ count: frame.index + 1, bytes });
          }
          if (frame.type === "snapshot.end") await this.waitSnapshotReceipts(client);
          await this.sendSync(client, frame);
        }
      } finally { client.snapshot = undefined; }
      client.cursors[conversationId] = snapshotSeq;
      if (this.syncLineage) client.syncLineages[conversationId] = this.syncLineage;
      return;
    }
    // Stop at this captured head; writes arriving meanwhile set pendingSync.
    while (cursor < head.seq) {
      const page = await this.store.sync(userId, conversationId, cursor).catch(async error => {
        if (error instanceof HubError && error.code === "sync_snapshot_required") {
          if (!client.capabilities.includes("snapshot.v1")) throw new HubError("client_update_required", 426);
          await this.syncConversation(client, conversationId, true);
          return undefined;
        }
        throw error;
      });
      if (!page) return;
      for (const event of page.events) {
        if (event.seq > head.seq) break;
        await this.sendSync(client, this.eventFrame(client, event));
        cursor = event.seq; client.cursors[conversationId] = cursor;
      }
      if (!page.events.length || !page.more) break;
    }
  }
  private async waitSnapshotReceipts(client: Client, nextBytes?: number): Promise<void> {
    const transfer = client.snapshot!;
    // A cumulative ACK releases just enough space, without draining the entire
    // window. One large (fragmented) message may travel alone above the byte cap.
    const available = () => transfer.received === transfer.sent || nextBytes !== undefined && transfer.sent - transfer.received < SNAPSHOT_WINDOW_MESSAGES && transfer.bytes + nextBytes <= SNAPSHOT_WINDOW_BYTES;
    if (available()) return;
    await new Promise<void>((resolve, reject) => {
      const finish = (error?: Error) => { clearTimeout(timer); client.ws.off("close", closed); transfer.changed = undefined; error ? reject(error) : resolve(); };
      const closed = () => finish(new HubError("sync_disconnected", 503));
      const deadline = () => { const timer = setTimeout(() => finish(new HubError("snapshot_receipt_timeout", 503)), 10_000); timer.unref(); return timer; };
      let timer = deadline(), received = transfer.received;
      client.ws.once("close", closed);
      transfer.changed = () => {
        if (available()) finish();
        else if (transfer.received > received) { received = transfer.received; clearTimeout(timer); timer = deadline(); }
      };
      if (client.ws.readyState !== WebSocket.OPEN) closed();
    });
  }
  private async syncClient(client: Client, conversationIds: string[]): Promise<void> {
    const independent = client.capabilities.includes(CONVERSATION_SYNC_CAPABILITY);
    const synchronize = async (conversationId: string, snapshots: boolean): Promise<boolean> => {
      if (client.syncFailures.has(conversationId)) return false;
      try { await this.syncConversation(client, conversationId, snapshots); return true; }
      catch (error) {
        // Missing authoritative metadata after retention cannot be guessed from
        // a truncated journal. Isolate this conversation, not the whole socket.
        if (!(error instanceof HubError) || error.code !== "history_metadata_unavailable") throw error;
        client.syncFailures.add(conversationId); client.pendingSync.delete(conversationId);
        await this.store.audit("sync.history_metadata_unavailable", client.session!.deviceId, { conversationId }).catch(() => undefined);
        const conversation = await this.store.conversationForUser(client.session!.userId, conversationId);
        await this.errorFrame(client.ws, error, undefined, conversationId, conversation?.title);
        return false;
      }
    };
    for (const conversationId of conversationIds) {
      client.pendingSync.delete(conversationId);
      if (!await synchronize(conversationId, true)) continue;
      if (independent) {
        while (client.pendingSync.delete(conversationId)) if (!await synchronize(conversationId, true)) break;
        if (client.syncFailures.has(conversationId)) continue;
        // No await between the final pending check and allowing live events.
        // Broadcasts at/below the captured cursor are discarded by sendEvent.
        client.syncingConversations.delete(conversationId);
        await this.sendSync(client, { v: 1, type: "sync.conversation", conversationId });
      }
    }
    while (client.pendingSync.size) {
      const ids = [...client.pendingSync]; client.pendingSync.clear();
      for (const conversationId of ids) await synchronize(conversationId, false);
    }
    // Existing clients clear ALL pending conversations on sync.complete. Keep
    // that fence until repair/reconnect; independent clients can still send and
    // receive in each healthy conversation that got its own completion marker.
    if (client.syncFailures.size) return;
    client.syncing = false;
    await this.sendClient(client, { v: 1, type: "sync.complete" });
  }
  private clientSocket(ws: WebSocket, source: string): void {
    const id = newId("connection");
    const client: Client = { foreground: false, lastSeenAt: Date.now(), ws, capabilities: [], cursors: {}, syncLineages: {}, conversationIds: new Set(), readySent: false, pendingPublications: [], syncing: true, pendingSync: new Set(), syncingConversations: new Set(), syncFailures: new Set(), streams: new Map() };
    this.clients.add(client);
    const timeout = setTimeout(() => { if (!client.session) ws.close(4001, "auth_timeout"); }, 30_000); timeout.unref();
    let hello: Extract<ClientFrame, { type: "hello" }> | undefined;
    let handshakeRejected = false;
    let tail = Promise.resolve();
    let completing = false, latestCompletion: Extract<ClientFrame, { type: "command.complete" }> | undefined;
    const reject = async (error: unknown, requestId?: string, fatalDuringSync = true) => {
      if (!client.session) handshakeRejected = true;
      await this.store.audit("request.rejected", client.session?.deviceId ?? null, { code: error instanceof HubError ? error.code : "invalid_request" }).catch(() => undefined);
      if (!client.session && hello?.capabilities.includes(AUTH_STATUS_CAPABILITY) && error instanceof HubError && ["untrusted_device", "signature_invalid", "challenge_expired"].includes(error.code)) {
        // Failure to produce a recovery receipt must still reject and close the
        // unauthenticated socket through the ordinary error path below.
        const denied = await this.auth.revocationDenial(hello.deviceId, hello.nonce).catch(() => undefined);
        if (denied) { client.rejected = "device_revoked"; await this.send(ws, denied).catch(() => undefined); ws.close(4001, "authentication_failed"); return; }
      }
      await this.errorFrame(ws, error, requestId).catch(() => undefined);
      if (client.session && error instanceof HubError && error.code === "history_metadata_unavailable") return;
      if (client.session && error instanceof HubError && error.status === 401) this.endClientSession(client, error.code === "device_revoked" ? "device_revoked" : "session_expired");
      else if (!client.session || client.syncing && fatalDuringSync) ws.close(4001, "authentication_failed");
    };
    const complete = (frame: Extract<ClientFrame, { type: "command.complete" }>) => {
      latestCompletion = frame;
      if (completing) return;
      completing = true;
      this.trackTask((async () => {
        while (latestCompletion && ws.readyState === WebSocket.OPEN && !client.rejected) {
          const next = latestCompletion; latestCompletion = undefined;
          try { await this.auth.validateSession(client.session!); await this.clientFrame(client, next); }
          catch (error) { await reject(error, undefined, false); }
        }
      })().finally(() => { completing = false; if (latestCompletion && ws.readyState === WebSocket.OPEN && !client.rejected) complete(latestCompletion); }).catch(() => undefined));
    };
    ws.on("message", (data, binary) => {
      if (this.stopping) return;
      client.lastSeenAt = Date.now();
      // Authentication catch-up can span many frames. Keep liveness probes out
      // of its request queue, or healthy large syncs look like broken routes.
      if (client.session && !binary && data.toString().length < 512) {
        try {
          const probe = parseClientFrame(data.toString());
          if ("frame" in probe && probe.frame.type === "ping") {
            this.publishClient(client, CLIENT_PONG);
            return;
          }
          if ("frame" in probe && probe.frame.type === "snapshot.ack") {
            const transfer = client.snapshot;
            if (!transfer || probe.frame.id !== transfer.id || probe.frame.count > transfer.sent) { ws.close(4008, "invalid_snapshot_receipt"); return; }
            transfer.received = Math.max(transfer.received, probe.frame.count);
            while (transfer.pending[0] && transfer.pending[0].count <= transfer.received) transfer.bytes -= transfer.pending.shift()!.bytes;
            transfer.changed?.(); return;
          }
          if (client.readySent && "frame" in probe && probe.frame.type === "turn.stop") {
            // Cancellation must not wait behind an unrelated Bot RPC (e.g. a
            // stalled completion menu). Recheck the same session/membership
            // boundary; only this ephemeral control bypasses ordered requests.
            const frame = probe.frame;
            this.trackTask(this.auth.validateSession(client.session).then(() => this.clientFrame(client, frame)).catch((error: unknown) => reject(error, undefined, false)));
            return;
          }
          if (client.readySent && "frame" in probe && probe.frame.type === "command.complete") { complete(probe.frame); return; }
        } catch { /* The ordered handler reports malformed frames below. */ }
      }
      if(client.session && client.readySent && !client.rejected && !binary && data.toString().length <= MAX_FRAME_BYTES) {
        try {
          const parsed=parseClientFrame(data.toString());
          if("frame" in parsed && parsed.frame.type==="design.share.request") {
            const frame=parsed.frame;
            this.trackTask((async()=>{
              if(!client.capabilities.includes(DESIGN_SHARE_CLIENT_CAPABILITY))throw new HubError("design_share_capability_required",409);
              await this.sendClient(client,await this.designSharing.handle(this.designSharePeer(client),frame));
            })().catch(error=>reject(error,frame.requestId,false)));return;
          }
        }catch { /* report invalid input through the ordered parser */ }
      }
      let requestId: string | undefined;
      tail = tail.then(async () => {
        if (client.rejected || handshakeRejected) return;
        if (binary) throw new HubError("text_frames_only");
        const result = parseClientFrame(data.toString());
        if ("ignored" in result) { this.options.onWarning?.("unknown_client_frame"); return; }
        const frame = result.frame;
        requestId = "clientMsgId" in frame ? frame.clientMsgId : "clientActionId" in frame ? frame.clientActionId : undefined;
        if (frame.type === "hello") {
          if (hello || client.session) throw new HubError("unexpected_hello");
          if (!frame.protocolVersions.includes(1)) throw new HubError("protocol_incompatible");
          hello = frame; client.capabilities = frame.capabilities; if (frame.capabilities.includes(FRAGMENT_CAPABILITY)) this.fragmentSockets.add(ws); client.cursors = frame.cursors;
          if (frame.capabilities.includes(SYNC_LINEAGE_CAPABILITY)) client.syncLineages = frame.syncLineages ?? {};
          this.send(ws, { v: 1, type: "challenge", ...await this.auth.challenge(id, frame.deviceId, frame.nonce, source) }); return;
        }
        if (frame.type === "auth") {
          if (!hello || client.session) throw new HubError("unexpected_auth");
          const session = await this.auth.authenticate(id, frame.signature, client.capabilities); client.session = session; clearTimeout(timeout);
          // A short-lived host management client needs the owner APIs, not a
          // copy of every conversation/avatar/history merely to list Bots.
          // Authentication and all subsequent HTTP authorization are unchanged.
          if (client.capabilities.includes("management.v1")) {
            const user = await this.store.user(session.userId);
            const bots = listedBots(await this.store.bots(session.userId, client.capabilities.includes("bots.delete.v1")), client.capabilities);
            await this.sendClient(client, { v: 1, type: "ready", sessionToken: session.token, expiresAt: session.expiresAt, serverTime: Date.now(), serverCapabilities: [...SERVER_CAPABILITIES, TEAMWORK_CAPABILITY, TEAMWORK_BACKGROUND_CAPABILITY, TEAMWORK_STOP_CAPABILITY, TEAMWORK_TEXT_REPLY_CAPABILITY, TEAMWORK_PARTICIPANT_CAPABILITY, TEAMWORK_CONTINUE_CAPABILITY],
              uploadLimits: { maxFileBytes: this.attachments.maxFileBytes, chunkBytes: CHUNK_BYTES }, user, bots, conversations: [], avatars: [] });
            client.readySent = true; client.syncing = false;
            client.pendingPublications.length = 0; client.pendingSync.clear();
            await this.sendClient(client, { v: 1, type: "sync.complete" }); return;
          }
          const conversations = await this.store.conversations(session.userId, { hidden: client.capabilities.includes(DISPATCH_CAPABILITY) });
          for (const conversation of conversations) { client.conversationIds.add(conversation.id); client.syncingConversations.add(conversation.id); }
          const conversationFolders = await this.conversationFolders.read(session.userId).catch(() => {
            // Optional metadata must not make a trusted device unable to chat.
            // Omission disables folder edits; never replace corrupt data with empty state.
            this.options.onWarning?.("conversation_folders_unavailable");
            return undefined;
          });
          const conversationPins = await this.conversationPins.read(session.userId).catch(() => {
            this.options.onWarning?.("conversation_pins_unavailable");
            return undefined;
          });
          const crossHostFolderOrder = await this.crossHostFolderOrder.read(session.userId).catch(() => {
            this.options.onWarning?.("cross_host_folder_order_unavailable");
            return undefined;
          });
          const user = await this.store.user(session.userId);
          const bots = listedBots(await this.store.bots(session.userId, client.capabilities.includes("bots.delete.v1")), client.capabilities);
          const avatars = await this.avatars.list(session.userId, session);
          client.isOwner = user?.role === "owner";
          const relayCertAlerts = client.isOwner ? this.relayCertMonitor.activeAlerts() : undefined;
          // Authenticated display hint only. Avoid polling the resources API for each paired host.
          await this.sendClient(client, { v: 1, type: "ready", hostPlatform: process.platform, sessionToken: session.token, expiresAt: session.expiresAt, serverTime: Date.now(), serverCapabilities: [...SERVER_CAPABILITIES, TEAMWORK_CAPABILITY, TEAMWORK_BACKGROUND_CAPABILITY, TEAMWORK_STOP_CAPABILITY, TEAMWORK_TEXT_REPLY_CAPABILITY, TEAMWORK_PARTICIPANT_CAPABILITY, TEAMWORK_CONTINUE_CAPABILITY], uploadLimits: { maxFileBytes: this.attachments.maxFileBytes, chunkBytes: CHUNK_BYTES }, user, bots, conversations, ...(conversationFolders ? { conversationFolders } : {}), ...(conversationPins ? { conversationPins } : {}), ...(crossHostFolderOrder ? { crossHostFolderOrder } : {}), ...(relayCertAlerts ? { relayCertAlerts } : {}), avatars });
          while (client.pendingPublications.length) await this.sendClient(client, client.pendingPublications.shift());
          client.readySent = true;
          if (client.capabilities.includes(CONVERSATION_SYNC_CAPABILITY)) {
            const preferred = hello.preferredConversationId;
            const ordered = [...conversations].sort((a, b) => Number(b.id === preferred) - Number(a.id === preferred) || b.createdAt - a.createdAt);
            // Authenticated requests have their own ordered queue. A slow
            // history receiver cannot stall sends/stops in a completed chat.
            this.trackTask(this.syncClient(client, ordered.map(c => c.id)).catch(error => reject(error)));
          } else {
            await this.syncClient(client, conversations.map(c => c.id));
          }
          return;
        }
        if (!client.session) throw new HubError("authentication_required", 401);
        await this.auth.validateSession(client.session);
        await this.clientFrame(client, frame);
      }).catch((error: unknown) => reject(error, requestId,
        // Independent catch-up runs beside this queue: an ordinary rejected
        // request is not a failed sync and must not close the socket.
        !(client.readySent && client.capabilities.includes(CONVERSATION_SYNC_CAPABILITY))));
      this.trackTask(tail);
    });
    ws.on("error", () => { this.options.onWarning?.("client_socket_error"); });
    ws.on("close", () => { if (client.session) { this.workbench.unregister(this.workbenchPeer(client)); this.designSharing.disconnect(this.designSharePeer(client)); this.canvasAgent.detachForOwner(client); this.pluginAgent.detachForOwner(client); } clearTimeout(timeout); client.pendingPublications.length = 0; this.auth.forgetConnection(id); this.clients.delete(client); });
  }
  private async conversationForUser(userId: string, conversation: Conversation): Promise<Conversation> {
    if (!conversation.workspacePath) return conversation;
    return (await this.store.isOwner(userId)) ? conversation : omitConversationWorkspace(conversation);
  }
  private async broadcastConversation(
    conversation: Conversation,
    predicate: (client: Client) => boolean,
    extra?: (client: Client) => Record<string, unknown>,
    addConversationId = false,
  ): Promise<void> {
    const targets = [...this.clients].filter(client => client.session && predicate(client));
    if (!targets.length) return;
    if (addConversationId) for (const client of targets) client.conversationIds.add(conversation.id);
    const ownerByUser = new Map<string, boolean>();
    if (conversation.workspacePath) {
      const userIds = [...new Set(targets.map(client => client.session!.userId))];
      const roles = await this.store.db.serial(() =>
        Promise.all(userIds.map(async id => [id, (await this.store.db.get<{ role: string }>("SELECT role FROM users WHERE id=?", [id]))?.role === "owner"] as const)),
      );
      for (const [id, isOwner] of roles) ownerByUser.set(id, isOwner);
    }
    for (const client of targets) {
      const visible = !conversation.workspacePath || ownerByUser.get(client.session!.userId) ? conversation : omitConversationWorkspace(conversation);
      this.publishClient(client, { v: 1, type: "conversation.updated", conversation: visible, ...(extra?.(client) ?? {}) });
    }
  }
  private async resolveBotDefaultWorkspace(botId: string): Promise<string | undefined> {
    if (this.botManager && await this.botManager.owns(botId)) {
      const stateDir = path.join(this.options.stateDir, "bots", botId);
      const read = await workspaceSettings(stateDir, 0).catch(() => undefined);
      if (read?.ok) return read.settings.workspacePath;
    }
    const row = await this.store.db.serial(() => this.store.db.get<{ workspace_path: string | null }>("SELECT workspace_path FROM bots WHERE id=?", [botId]));
    return row?.workspace_path?.trim() || undefined;
  }
  private async createConversation(userId: string, frame: Extract<ClientFrame, { type: "conversation.create" | "topic.create" }>, validate: () => Promise<unknown>) {
    let workspacePath: string | undefined;
    if (frame.type === "conversation.create") {
      if (frame.workspacePath) {
        await this.store.db.serial(() => this.store.requireOwner(userId));
        workspacePath = await resolveExistingWorkspaceDirectory(frame.workspacePath);
        await this.savedWorkspaces.touch(userId, workspacePath);
      } else {
        const uniqueBots = [...new Set(frame.botIds)];
        if (uniqueBots.length === 1) {
          workspacePath = await this.resolveBotDefaultWorkspace(uniqueBots[0]!);
        }
      }
    }
    const conversation = frame.type === "topic.create"
      ? await this.store.createConversation(userId, [], frame.title, frame.clientActionId, { parentId: frame.groupId }, validate)
      : await this.store.createConversation(userId, frame.botIds, frame.title, frame.clientActionId, { type: frame.conversationType, workspacePath, titleFromFirstPrompt: frame.titleFromFirstPrompt }, validate);
    await this.broadcastConversation(
      conversation,
      c => c.session!.userId === userId || !!(conversation.parentId && c.conversationIds.has(conversation.parentId)),
      c => c.session!.userId === userId ? { clientActionId: frame.clientActionId } : {},
      true,
    );
    return this.conversationForUser(userId, conversation);
  }
  private designSharePeer(client:Client):DesignSharePeer {
    const session=client.session!;
    return {key:client,userId:session.userId,deviceId:session.deviceId,
      active:()=>!this.stopping && !client.rejected && client.session===session && client.readySent && client.ws.readyState===WebSocket.OPEN,
      validate:()=>this.auth.validateSession(session),send:frame=>this.sendClient(client,frame),terminate:()=>client.ws.terminate()};
  }
  private workbenchPeer(client: Client): WorkbenchPeer {
    const session = client.session!;
    return { key: client, userId: session.userId, deviceId: session.deviceId,
      active: () => !this.stopping && !client.rejected && client.session === session && client.readySent && client.ws.readyState === WebSocket.OPEN,
      validate: () => this.auth.validateSession(session), send: frame => this.sendClient(client, frame) };
  }
  private async workbenchBotActor(botId: string, conversationId: string, messageId: string): Promise<WorkbenchActor & { validateInQueue(): Promise<void> }> {
    const connection = this.bots.get(botId);
    const source = await this.store.messageForBot(botId, messageId);
    if (source.authorType !== "user" || source.botSource || source.groupDiscussion || source.forwardedFrom || source.conversationId !== conversationId) throw new HubError("workbench_context_forbidden", 403);
    const validateInQueue = async () => {
      if (!connection || this.stopping || this.bots.get(botId) !== connection || !connection.ready || connection.ws.readyState !== WebSocket.OPEN) throw new HubError("workbench_bot_disconnected", 409);
      await this.store.requireBot(botId, conversationId); await this.store.requireMember(source.authorId, conversationId);
      let delivery = await this.store.db.get<{workbench_receipt_json: string | null}>("SELECT m.workbench_receipt_json FROM deliveries d JOIN messages m ON m.id=d.message_id WHERE d.message_id=? AND d.bot_id=? AND d.status='pending' AND d.dispatched=1 AND m.status!='deleted' AND NOT EXISTS(SELECT 1 FROM message_deletions x WHERE x.message_id=m.id AND x.user_id=?)", [messageId, botId, source.authorId]);
      // A native review turn has no delivery: only its live lease on this socket.
      const lease = this.nativeTurns.get(messageId);
      if (!delivery && lease?.botId === botId && lease.connection === connection && lease.conversationId === conversationId) {
        const row = await this.store.db.get<{workbench_receipt_json: string | null; blocks_json: string}>("SELECT m.workbench_receipt_json,m.blocks_json FROM messages m WHERE m.id=? AND m.status!='deleted' AND NOT EXISTS(SELECT 1 FROM message_deletions x WHERE x.message_id=m.id AND x.user_id=?)", [messageId, source.authorId]);
        const control = row ? (JSON.parse(row.blocks_json) as Block[]).find(block => block.type === "steering") : undefined;
        if (control?.botId === botId && control.mode === "message" && control.outcome !== "rejected") delivery = row;
      }
      if (!delivery) throw new HubError("workbench_turn_ended", 409);
      // A resumed model may remember another turn's explicit target. Missing
      // context at capacity cannot authorize that target or automatic choice.
      if (delivery.workbench_receipt_json && (JSON.parse(delivery.workbench_receipt_json) as WorkbenchContextReceipt).omitted) throw new HubError("workbench_context_unavailable", 409);
    };
    const validate = () => this.store.db.serial(validateInQueue);
    await validate();
    const bot = await this.store.db.serial(() => this.store.db.get<{name:string}>("SELECT name FROM bots WHERE id=?",[botId]));
    return { actor:{kind:"bot",id:botId,name:bot?.name?.slice(0,128) ?? botId}, sourceMessageId: messageId, userId: source.authorId, conversationId, validate, validateInQueue, context: await this.workbench.contextForMessage(source.authorId, messageId, conversationId) };
  }
  private canvasTurnHint(connection: BotConnection, message: Message, metadata: { workbench?: WorkbenchContext; workbenchContextOmitted?: string }) {
    if (!connection.canvasAgent || message.authorType !== "user" || message.botSource || message.groupDiscussion || message.forwardedFrom || metadata.workbenchContextOmitted) return {};
    return this.canvasAgent.hasConnectedCanvas({ userId: message.authorId, conversationId: message.conversationId, context: metadata.workbench })
      ? { canvasConnected: true } : {};
  }
  private pluginTurnHint(connection: BotConnection, message: Message, metadata: { workbench?: WorkbenchContext; workbenchContextOmitted?: string }) {
    if (!connection.pluginAgent || message.authorType !== "user" || message.botSource || message.groupDiscussion || message.forwardedFrom || metadata.workbenchContextOmitted) return {};
    const connectedPlugins = this.pluginAgent.connectedPluginsForConversation({ userId: message.authorId, conversationId: message.conversationId, context: metadata.workbench });
    return connectedPlugins.length > 0 ? { connectedPlugins } : {};
  }

  private async canvasBotActor(botId: string, conversationId: string, messageId: string, socket?: WebSocket): Promise<WorkbenchActor> {
    const connection = this.bots.get(botId);
    if (socket && connection?.ws !== socket) throw new HubError("workbench_bot_disconnected", 409);
    const actor = await this.workbenchBotActor(botId, conversationId, messageId);
    const validate = () => this.store.db.serial(async () => {
      await actor.validateInQueue();
      await this.store.requireOwner(actor.userId);
      const scheduled = await this.store.db.get(
        "SELECT 1 FROM agent_bus_runs WHERE message_id=? UNION ALL SELECT 1 FROM group_discussion_turns WHERE input_message_id=? UNION ALL SELECT 1 FROM group_discussion_peer_inbox WHERE message_id=? LIMIT 1", [messageId, messageId, messageId],
      );
      if (scheduled) throw new HubError("workbench_context_forbidden", 403);
      if (!connection || this.bots.get(botId) !== connection || connection.ws.readyState !== WebSocket.OPEN) {
        throw new HubError("workbench_bot_disconnected", 409);
      }
    });
    await validate();
    return { ...actor, validate };
  }
  private async clientFrame(client: Client, frame: ClientFrame): Promise<void> {
    if (this.stopping) throw new HubError("hub_stopping", 503);
    const userId = client.session!.userId;
    const validate = () => this.auth.validateSessionInTransaction(client.session!);
    if ("conversationId" in frame) await this.store.db.serial(() => this.store.requireMember(userId, frame.conversationId));
    if (["message.send", "message.forward", "read.mark"].includes(frame.type) && "conversationId" in frame && client.syncFailures.has(frame.conversationId))
      throw new HubError("history_metadata_unavailable", 409);
    switch (frame.type) {
      case "design.share.request": throw new HubError("design_share_app_unavailable",409);
      case "workbench.register": case "workbench.unregister": case "workbench.receipt": {
        if (!client.capabilities.includes(WORKBENCH_CAPABILITY)) throw new HubError("workbench_capability_required", 409);
        const peer = this.workbenchPeer(client);
        if (frame.type === "workbench.register") await this.workbench.register(peer, frame.registration);
        else if (frame.type === "workbench.unregister") this.workbench.unregister(peer, frame.windowId);
        else await this.workbench.receive(peer, frame.dispatchId, frame.receipt);
        break;
      }
      case "canvas.agent.attach": {
        const grant = await this.canvasAgent.verifyToken(frame.token, frame.clientId);
        if (grant.deviceId !== client.session!.deviceId || grant.userId !== userId) {
          throw new HubError("canvas_agent_forbidden", 403);
        }
        const session = client.session!;
        this.canvasAgent.attachClientSink(grant, {
          ownerKey: client,
          isOpen: () => !this.stopping && !client.rejected && client.session === session && client.ws.readyState === WebSocket.OPEN,
          send: (event, data) => {
            if (this.stopping || client.rejected || client.session !== session || client.ws.readyState !== WebSocket.OPEN) return;
            this.publishClient(client, { v: 1, type: "canvas.agent.event", clientId: grant.clientId, event, data });
          },
          close: (reason) => {
            if (this.stopping || client.rejected || client.session !== session || client.ws.readyState !== WebSocket.OPEN) return;
            this.publishClient(client, { v: 1, type: "canvas.agent.event", clientId: grant.clientId, event: "closed", data: { reason } });
          },
        });
        break;
      }
      case "canvas.agent.detach": {
        this.canvasAgent.detachForOwner(client, frame.clientId, frame.token);
        break;
      }
      case "plugin.agent.attach": {
        const grant = await this.pluginAgent.verifyToken(frame.token, frame.clientId);
        if (grant.deviceId !== client.session!.deviceId || grant.userId !== userId) {
          throw new HubError("plugin_agent_forbidden", 403);
        }
        const session = client.session!;
        this.pluginAgent.attachClientSink(grant, {
          ownerKey: client,
          isOpen: () => !this.stopping && !client.rejected && client.session === session && client.ws.readyState === WebSocket.OPEN,
          send: (event, data) => {
            if (this.stopping || client.rejected || client.session !== session || client.ws.readyState !== WebSocket.OPEN) return;
            this.publishClient(client, { v: 1, type: "plugin.agent.event", clientId: grant.clientId, event, data });
          },
          close: (reason) => {
            if (this.stopping || client.rejected || client.session !== session || client.ws.readyState !== WebSocket.OPEN) return;
            this.publishClient(client, { v: 1, type: "plugin.agent.event", clientId: grant.clientId, event: "closed", data: { reason } });
          },
        });
        break;
      }
      case "plugin.agent.detach": {
        this.pluginAgent.detachForOwner(client, frame.clientId, frame.token);
        break;
      }
      case "presence": client.foreground = frame.foreground; break;
      case "ping": await this.sendClient(client, CLIENT_PONG); break;
      case "message.send": case "message.forward": {
        const priorWorkbenchMessage = frame.type === "message.send" && frame.workbench ? await this.store.db.serial(() => this.store.db.get("SELECT 1 FROM messages WHERE author_id=? AND client_msg_id=?", [userId, frame.clientMsgId])) : undefined;
        if (frame.type === "message.send" && frame.workbench && !priorWorkbenchMessage) {
          if (!client.capabilities.includes(WORKBENCH_CAPABILITY)) throw new HubError("workbench_capability_required", 409);
          await this.workbench.validateContext(userId, frame.conversationId, frame.workbench, client.session!.deviceId);
        }
        const guarded = async () => { await validate(); if (frame.type === "message.send" && frame.workbench && !priorWorkbenchMessage) this.workbench.assertContextActive(userId, frame.conversationId, frame.workbench); };
        const result: { message: Message; workbenchContextOmitted?: "history_limit"; titledConversation?: Conversation } =
          frame.type === "message.forward" ? await this.attachments.forward(userId, frame, validate) : await this.store.sendMessage(userId, { ...frame, parallelCapable: client.capabilities.includes(GROUP_PARALLEL_CAPABILITY), designatedCapable: client.capabilities.includes(CROSS_HOST_GROUPS_CAPABILITY) }, guarded);
        if (result.titledConversation) {
          const conversation = result.titledConversation;
          await this.broadcastConversation(conversation, c => c.conversationIds.has(conversation.id));
        }
        const workbenchContextOmitted = result.workbenchContextOmitted;
        await this.sendClient(client, { v: 1, type: "message.ack", clientMsgId: frame.clientMsgId, messageId: result.message.id, ...(workbenchContextOmitted ? { workbenchContextOmitted } : {}) });
        break;
      }
      case "read.mark": await this.store.markRead(userId, frame.conversationId, frame.seq, validate); break;
      case "typing": break;
      case "conversation.create": case "topic.create": {
        await this.createConversation(userId, frame, validate);
        break;
      }
      case "conversation.rename": case "conversation.archive": case "conversation.bind": {
        if (frame.type === "conversation.bind") {
          await this.store.db.serial(() => this.store.requireOwner(userId));
          if (frame.sessionId !== null) {
            const current = await this.store.conversationForUser(userId, frame.conversationId);
            if (!current) throw new HubError("conversation_not_found", 404);
            if (current.botIds.length !== 1) throw new HubError("bind_requires_direct_conversation");
            const sessions = z.array(z.object({ id: z.string() })).parse(await this.callBot(current.botIds[0]!, "sessions", {}));
            if (!sessions.some((s) => s.id === frame.sessionId)) throw new HubError("session_not_found_on_instance", 404);
          }
          await this.auth.validateSession(client.session!);
        }
        const conversation = await this.store.updateConversation(userId, frame.conversationId, frame, validate);
        if (frame.type === "conversation.bind" && frame.sessionId === null) await this.store.audit("conversation.binding_cleared", userId, { conversationId: frame.conversationId });
        await this.broadcastConversation(conversation, c => c.conversationIds.has(conversation.id));
        break;
      }
      case "turn.stop": {
        const conversation = await this.store.conversationForUser(userId, frame.conversationId);
        if (!conversation) throw new HubError("conversation_not_found", 404);
        let ids = frame.botId ? [frame.botId] : conversation.botIds;
        if (ids.some((botId) => !conversation.botIds.includes(botId))) throw new HubError("bot_forbidden", 403);
        const authorizeStop = async () => {
          await validate();
          await this.store.requireMember(userId, frame.conversationId);
        };
        // The remote waits and the handoff cutoff cover the same admitted
        // posts, even when the local cancel RPC takes time.
        let handoffStopFailed = false;
        if (conversation.type === "group") {
          try {
            await this.groupHandoffs.stop([frame.conversationId], frame.botId ? `local:${frame.botId}` : "*", async () => {
              await authorizeStop();
              if (!frame.botId) await this.crossHostGroups.stopRemoteQuestionWaitsInTransaction({ conversationId: frame.conversationId });
            });
          } catch (error) {
            if (error instanceof HubError) throw error;
            // A failed hold can leave queued work pending. Stop the running
            // turns only if a fresh read still authorizes these recipients.
            ids = await this.store.db.serial(async () => {
              await authorizeStop();
              const current = await this.store.conversationInTransaction(frame.conversationId);
              if (frame.botId && !current.botIds.includes(frame.botId)) throw new HubError("bot_forbidden", 403);
              return ids.filter(id => current.botIds.includes(id));
            });
            handoffStopFailed = true;
          }
        } else await this.store.db.serial(authorizeStop);
        // One offline/unresponsive member must not delay stopping the others.
        // Stops are ephemeral controls: never queue them for reconnect replay.
        const results = await Promise.allSettled(ids.map(async (botId) => z.object({ stopped: z.boolean() }).parse(await this.callBot(botId, "stop", { conversationId: frame.conversationId, userId }))));
        if (handoffStopFailed || results.some((result) => result.status === "rejected")) throw new HubError("stop_incomplete", 503);
        break;
      }
      case "command.complete": {
        if (!(await this.store.bots(userId)).some((b) => b.id === frame.botId)) throw new HubError("bot_forbidden", 403);
        await this.auth.validateSession(client.session!);
        // Completion is optional UI assistance, not a user operation. A stale
        // or unavailable menu must not stall sends or show a Bot error banner.
        const result = await this.callBot(frame.botId, "commands", { query: frame.query }, 1000).catch(() => []);
        await this.sendClient(client, { v: 1, type: "command.completions", botId: frame.botId, query: frame.query, result }); break;
      }
      case "interaction.submit": {
        if (await this.store.actionExists(userId, frame.clientActionId, frame)) { await this.sendClient(client, { v: 1, type: "interaction.ack", clientActionId: frame.clientActionId }); break; }
        const message = await this.store.messageForUser(userId, frame.messageId);
        if (message.conversationId !== frame.conversationId || message.authorType !== "bot" || message.status === "deleted") throw new HubError("interaction_forbidden", 403);
        const find = (elements: CardElement[]): CardElement | undefined => { for (const e of elements) { if (e.actionId === frame.actionId) return e; const nested = find(e.children ?? []); if (nested) return nested; } };
        let action: CardElement | undefined;
        for (const block of message.blocks) if (block.type === "card") action ??= find(block.elements);
        if (!action || action.disabled) throw new HubError("action_unavailable", 409);
        await this.store.enqueueAction(userId, frame.clientActionId, frame, message.authorId, frame.conversationId, { conversationId: frame.conversationId, messageId: message.id, userId, actionId: frame.actionId, tag: action.type === "select" ? action.multiple ? "multi_select_static" : "select_static" : action.type, name: action.name ?? action.actionId ?? "", value: action.value ?? {}, values: frame.values }, validate);
        await this.store.audit("interaction.queued", client.session!.deviceId, { messageId: message.id });
        void this.dispatchActions(message.authorId).catch(() => this.options.onWarning?.("action_dispatch_failed"));
        await this.sendClient(client, { v: 1, type: "interaction.ack", clientActionId: frame.clientActionId }); break;
      }
    }
  }
  async notifyRouteAlert(botId: string, alert: RouteAlert): Promise<void | "unconfigured"> {
    const connection = this.bots.get(botId);
    if (connection?.ready && connection.externalRouteAlertUnconfigured) return "unconfigured";
    const result = z.object({ ok: z.boolean() }).parse(await this.callBot(botId, "route.alert", alert));
    if (!result.ok) throw new HubError("route_alert_unconfirmed");
  }
  private dispatchPending(botId?: string): Promise<void> {
    const ids = botId ? [botId] : [...this.bots.keys()];
    return Promise.all(ids.map(id => this.dispatchBot(id))).then(() => undefined);
  }
  /** Acquires a per-Bot turn-dispatch barrier shared with `runBotSettingsOperation` (#343):
   * - If a settings operation is already queued/running, waits until it commits or compensates.
   * - Once acquired, any subsequent global settings write waits until this dispatch completes
   *   delivering under the prior committed config before mutating Gateway. */
  private registerBotDispatch(botId: string): () => void {
    let release!: () => void;
    const token = new Promise<void>((resolve) => { release = resolve; });
    let set = this.activeBotDispatches.get(botId);
    if (!set) { set = new Set(); this.activeBotDispatches.set(botId, set); }
    set.add(token);
    return () => {
      set!.delete(token);
      if (set!.size === 0 && this.activeBotDispatches.get(botId) === set) {
        this.activeBotDispatches.delete(botId);
      }
      release();
    };
  }
  private async acquireBotDispatch(botId: string): Promise<() => void> {
    for (;;) {
      const pending = this.effortOperations.get(botId);
      if (!pending) return this.registerBotDispatch(botId);
      await pending.catch(() => undefined);
    }
  }
  /** Bounded variant of `acquireBotDispatch` for live `queue.take` pulls (#343):
   * returns `undefined` if a settings operation holds the barrier past `deadlineAt`,
   * so the pull returns `null` before Gateway's 10s timeout and never later claims a turn. */
  private async tryAcquireBotDispatch(botId: string, deadlineAt: number): Promise<(() => void) | undefined> {
    for (;;) {
      const pending = this.effortOperations.get(botId);
      if (!pending) return this.registerBotDispatch(botId);
      const remaining = deadlineAt - Date.now();
      if (remaining <= 0) return undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const settled = await Promise.race([
        pending.then(() => true, () => true),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), remaining);
          timer.unref();
        }),
      ]).finally(() => { if (timer) clearTimeout(timer); });
      if (!settled) return undefined;
    }
  }
  private async waitForActiveBotDispatches(botId: string): Promise<void> {
    for (;;) {
      const set = this.activeBotDispatches.get(botId);
      if (!set || set.size === 0) return;
      await Promise.all([...set]);
    }
  }
  private runBotSettingsOperation(botId: string, fn: () => Promise<void>, barrier = false, requireReconciled = false): Promise<void> {
    const prev = (this.effortOperations.get(botId) ?? Promise.resolve()).catch(() => undefined);
    let tracked!: Promise<void>;
    const body = prev.then(async () => {
      if (barrier) await this.waitForActiveBotDispatches(botId);
      const reconciled = await this.reconcilePendingGlobalOverrides(botId, { probeIfUnchanged: true }).catch(() => false);
      if (requireReconciled && !reconciled) {
        const ready = this.bots.get(botId)?.ready === true;
        throw new HubError(ready ? "bot_timeout" : "bot_offline", ready ? 504 : 503);
      }
      await fn();
    });
    tracked = body.finally(() => {
      if (this.effortOperations.get(botId) === tracked) {
        this.effortOperations.delete(botId);
        if (this.deferredQueuePullBots.delete(botId)) {
          this.scheduleDispatch(botId);
        }
      }
    });
    this.effortOperations.set(botId, tracked);
    return tracked;
  }
  private rememberUnsentDelivery(connection: BotConnection, messageId: string): void {
    if (connection.deferredDeliveries) connection.deferredDeliveries.add(messageId);
    else connection.replayQueue = true;
  }
  private clearQueueWake(connection: BotConnection, conversationId?: string): void {
    const retry = this.queueWakeRetries.get(connection);
    if (!retry) return;
    if (conversationId && (!retry.waiting.delete(conversationId) || retry.waiting.size > 0)) return;
    clearTimeout(retry.timer);
    this.queueWakeRetries.delete(connection);
  }

  // A successful socket write does not mean the replacement worker could take
  // the prompt. Recheck through normal dispatch, never replay a claimed input.
  // Coalesce conversations per connection and stop as soon as they are taken.
  private watchQueueWake(connection: BotConnection, waiting: Set<string>, attempt: number): void {
    if (waiting.size === 0) { this.clearQueueWake(connection); return; }
    if (this.stopping || !connection.ready || !connection.queuePull || !connection.queueCapable) return;
    const existing = this.queueWakeRetries.get(connection);
    if (existing) { existing.waiting = waiting; return; }
    const delay = [2_000, 8_000][attempt];
    if (!delay) return;
    const timer = setTimeout(() => {
      this.queueWakeRetries.delete(connection);
      const id = connection.botId;
      if (this.stopping || this.bots.get(id) !== connection || connection.ws.readyState !== WebSocket.OPEN) return;
      this.trackTask(this.dispatchBot(id, { connection, attempt: attempt + 1 }).catch(() => this.options.onWarning?.("queue_dispatch_failed")));
    }, delay);
    timer.unref();
    this.queueWakeRetries.set(connection, { timer, waiting });
  }

  private dispatchBot(id: string, retry?: { connection: BotConnection; attempt: number }): Promise<void> {
    // One slow socket must not block other Bots. Each Bot still claims/sends in
    // order, and every accepted dispatch remains part of shutdown's task set.
    const work = (this.dispatchTails.get(id) ?? Promise.resolve()).then(async () => {
      const releaseDispatch = await this.acquireBotDispatch(id);
      try {
      // Hold queued turns until any pending global override clear settles authoritatively (#343).
      const owner = this.bots.get(id);
      if (retry && owner !== retry.connection) return;
      const reconciled = await this.reconcilePendingGlobalOverrides(id, { probeIfUnchanged: true }).catch(async () => {
        this.options.onWarning?.("queue_dispatch_failed");
        // Dispatch can be triggered for every Bot. On a transient probe error,
        // only schedule a recheck for a live pull worker with pending input.
        // This query cannot grant admission or replace a known wake.
        if (!owner?.ready || !owner.queuePull || !owner.queueCapable || this.queueWakeRetries.has(owner)) return false;
        const pending = await this.store.db.serial(() => this.store.db.all<{ conversation_id: string }>(
          `SELECT DISTINCT m.conversation_id FROM deliveries d JOIN messages m ON m.id=d.message_id
           WHERE d.bot_id=? AND d.status='pending' AND d.dispatched=0 AND d.queue_paused=0 AND m.status!='deleted'`, [id],
        ));
        if (this.bots.get(id) === owner && pending.length) {
          this.watchQueueWake(owner, new Set(pending.map(row => row.conversation_id)), retry?.attempt ?? 0);
        }
        return false;
      });
      if (!reconciled || (retry && this.bots.get(id) !== retry.connection)) return;
      if (this.stopping || this.hostDrainStatus().draining || this.botManager?.isRestartPending(id)) return;
      const connection = this.bots.get(id); if (!connection) return;
      const queue = new HubPromptQueue(this.store, messageId => {
        this.trackTask(this.crossHostGroups.onBotTurnSettled(id, messageId).catch(() => this.options.onWarning?.("cross_host_reply_forward_failed")));
      });
      const active = () => !this.stopping && !this.hostDrainStatus().draining && !this.botManager?.isRestartPending(id) && this.bots.get(id) === connection && connection.ready && connection.ws.readyState === WebSocket.OPEN;
      let messages: Message[];
      const pull = connection.queuePull && connection.queueCapable ? { ready: new Set<string>() } : undefined;
      const deferred = new Set(connection.deferredDeliveries);
      // An older worker fails each Agent Bus input in the claim transaction
      // instead of holding its conversation or receiving the prompt as chat.
      try { messages = await queue.claim(id, connection.queueCapable, connection.replayQueue || deferred, active, connection.botMessages, connection.agentBus || (ids => this.agentBuses.rejectForWorkerInTransaction(id, ids)),
        connection.groupDiscussion || (ids => this.groupDiscussions.rejectForWorkerInTransaction(id, ids)), pull, connection.groupProjectTasks,
        connection.groupDiscussion && connection.remoteGroupDiscussion && connection.botMessages, ids => this.groupDiscussions.rejectForWorkerInTransaction(id, ids)); }
      catch {
        // The transaction may have rolled back, or its commit may be uncertain.
        // Reattachment retries from durable state and does not need a new prompt.
        connection.replayQueue = true;
        if (this.bots.get(id) === connection) connection.ws.terminate();
        this.options.onWarning?.("queue_dispatch_failed"); return;
      }
      if (!active()) {
        for (const message of messages) this.rememberUnsentDelivery(connection, message.id);
        return;
      }
      connection.replayQueue = false;
      if (pull) this.watchQueueWake(connection, new Set(pull.ready), retry?.attempt ?? 0);
      // Consume this batch before sending anything. A subsequent deferral
      // reported for a resend must survive for the next dispatch pass.
      for (const message of messages) if (deferred.has(message.id)) connection.deferredDeliveries?.delete(message.id);
      let next = 0;
      try {
        for (const conversationId of pull?.ready ?? []) {
          if (!active()) break;
          await this.send(connection.ws, { v: 1, type: "instance.queue", conversationId });
        }
        for (; next < messages.length; next++) {
          const message = messages[next]!;
          let conversation;
          try { conversation = await this.store.conversationForBot(id, message.conversationId); }
          catch (error) {
            if (error instanceof HubError && ["bot_forbidden", "bot_deleted"].includes(error.code) && await queue.settleInaccessible(id, message.id)) continue;
            throw error;
          }
          if (!active()) break;
          const localBinding = await this.crossHostGroups.localDispatchBinding(id, message, conversation, connection.groupHandoffs, connection.groupProjectTasks, connection.botMessages, connection.groupRoomMemberIdentity);
          if (localBinding.blocked) {
            await this.crossHostGroups.cancelBlockedRoomDelivery(id, message.id);
            continue;
          }
          const agentBus = connection.agentBus ? await this.agentBuses.dispatch(id, message.id) : undefined;
          // Trusted turn metadata comes only from the Hub's own turn record.
          const peerDiscussion = connection.remoteGroupDiscussion ? await this.groupDiscussionPeer.dispatch(id, message.id) : undefined;
          const firstPeerClaim = peerDiscussion && queue.isFirstPeerClaim(message);
          if (peerDiscussion && !peerDiscussion.context) {
            if (firstPeerClaim) await this.groupDiscussionPeer.releaseBlockedFirstDispatch(id, message.id, conversation.id);
            continue;
          }
          const groupDiscussion = peerDiscussion?.context ?? (connection.groupDiscussion ? await this.groupDiscussions.dispatch(id, message.id, connection.remoteGroupDiscussion) : undefined);
          if (!active()) break;
          const workbenchMetadata = gatewayWorkbenchMetadata(await this.store.db.serial(() => readWorkbenchTurnMetadata(this.store.db, message.id)), connection.designOpen);
          const deliveryMessage = await new HubGroupSchedules(this.store).deliveryMessage(id, await this.groupHandoffs.deliveryMessage(id, await this.store.workerDeliveryMessage(id, message)));
          if (!active()) break;
          const frame = { v: 1, type: "instance.message", message: deliveryMessage, conversation, ...workbenchMetadata, ...(!agentBus && !groupDiscussion && this.canvasTurnHint(connection, message, workbenchMetadata)), ...(!agentBus && !groupDiscussion && this.pluginTurnHint(connection, message, workbenchMetadata)), ...(message.botSource ? { ticketNotice: this.isHostTicketNotice(message) } : {}), ...(agentBus ? { agentBus } : {}), ...(groupDiscussion ? { groupDiscussion } : {}), ...(localBinding.blocked === false && localBinding.groupSession ? { groupSession: localBinding.groupSession } : {}) };
          const isLocalHandoff = conversation.type === "group" && message.authorType === "system" && message.clientMsgId?.startsWith("gho_");
          if (isLocalHandoff || localBinding.reviewResume || localBinding.peerProjectTask || peerDiscussion) {
            const sent = await this.sendCheckedGroupDelivery(connection.ws, frame, active, () => isLocalHandoff || localBinding.reviewResume
              ? this.crossHostGroups.roomHandoffMaySendInTransaction(id, conversation.id, message.id)
              : peerDiscussion ? this.groupDiscussionPeer.mayDispatchInTransaction(id, message.id, conversation.id)
                : this.crossHostGroups.peerProjectTaskMaySendInTransaction(id, message));
            if (sent === "blocked") {
              if (firstPeerClaim) await this.groupDiscussionPeer.releaseBlockedFirstDispatch(id, message.id, conversation.id);
              else if (!peerDiscussion) await this.crossHostGroups.cancelBlockedRoomDelivery(id, message.id);
              continue;
            }
            if (sent === "offline") break;
          } else await this.send(connection.ws, frame);
          if (localBinding.blocked === false && localBinding.historyIncluded) {
            const { scopeConversationId, memberKey, sessionId } = localBinding.historyIncluded;
            this.trackTask(this.crossHostGroups.markLocalHistoryBackfilled(scopeConversationId, memberKey, sessionId).catch(() => undefined));
          }
          // Readers see "speaking" instead of "waiting" without polling.
          if (groupDiscussion && !peerDiscussion) this.trackTask(this.groupDiscussions.markDispatched(id, message.id).catch(() => this.options.onWarning?.("group_discussion_settle_failed")));
        }
        for (const message of messages.slice(next)) this.rememberUnsentDelivery(connection, message.id);
      } catch {
        // SQLite metadata reads can fail after the durable claim too. Force a
        // fresh attachment to replay fenced inputs through GatewayReceipts;
        // otherwise an open socket could strand them forever after this error.
        connection.replayQueue = true;
        if (this.bots.get(id) === connection) connection.ws.terminate();
        this.options.onWarning?.("queue_dispatch_failed");
      }
      } finally {
        releaseDispatch();
      }
    });
    const tail = work.catch(() => undefined); this.dispatchTails.set(id, tail);
    void tail.then(() => { if (this.dispatchTails.get(id) === tail) this.dispatchTails.delete(id); });
    this.trackTask(work); return work;
  }
  private isHostTicketNotice(message: Message): boolean {
    return message.authorType === "user" && !!message.botSource && /^tn_/.test(message.clientMsgId ?? "")
      && /^tk_/.test(message.botSource.requestId) && message.botSource.hostId === messageHostId(this.auth.publicKey);
  }
  private scheduleDispatch(botId: string): void {
    // Delivery settlement is an RPC response boundary, not a wait for the next
    // socket write. In particular, never hold instance.result behind dispatch.
    this.trackTask(this.dispatchPending(botId).catch(() => this.options.onWarning?.("queue_dispatch_failed")));
  }
  private async dispatchActions(botId: string): Promise<void> {
    if (this.actionDispatch.has(botId) || this.stopping || !this.bots.has(botId)) return;
    this.actionDispatch.add(botId);
    try {
      for (const action of await this.store.pendingActions(botId)) {
        if (this.stopping) return;
        const params = z.record(z.string(), z.json()).parse(JSON.parse(action.params_json));
        const result = await this.callBot(botId, "interaction", { ...params, receiptId: action.id });
        await this.store.finishAction(action.id, result);
        const outcome = z.object({ ok: z.boolean() }).safeParse(result);
        await this.store.audit("interaction.completed", botId, { actionId: action.id, ok: outcome.success && outcome.data.ok });
        await this.store.appendBotEvent(botId, action.conversation_id, "turn.state", { actionId: action.id, result });
      }
    } finally { this.actionDispatch.delete(botId); }
  }
  // Cold DSH discovery must not hold the per-Bot dispatch barrier. Only the
  // short validated settings transaction runs inside it, on the same Gateway.
  private async prepareDeepSeekSettings(botId: string, input: { refresh: boolean; model?: string; effort?: string }, response: { destroyed: boolean }) {
    const gateway = this.bots.get(botId);
    if (!gateway?.deepseekSettings) return undefined;
    const deepseekRead = z.uuid().parse(await this.callBot(botId, "model.deepseek.prepare", input, DEEPSEEK_CATALOG_CLIENT_TIMEOUT_MS - 5_000));
    return () => {
      if (response.destroyed || this.bots.get(botId) !== gateway) throw new HubError("bot_offline", 503);
      return { deepseekRead };
    };
  }

  private conversationSettingsRpc(botId: string, owner: string, query: URLSearchParams, token?: string | null, prepared?: () => { deepseekRead: string }) {
    const viewId = query.get("view");
    const revision = query.get("catalogRevision");
    type Method = "model.get" | "model.set" | "effort.get" | "effort.set";
    type Patch = { revision?: string; model?: string; effort?: EffortValue };
    if (viewId === null && revision === null) {
      return (method: Method, patch: Patch) => this.callBot(botId, method, { ...patch, ...prepared?.() }, BOT_MODEL_SETTINGS_RPC_TIMEOUT_MS);
    }
    if (!token || !z.uuid().safeParse(viewId).success || !modelPatchSchema.shape.revision.safeParse(revision).success) {
      throw new HubError("model_conflict", 409);
    }
    const view = hashSecret(JSON.stringify([token, viewId]));
    const gateway = this.bots.get(botId);
    let latest: ModelSettings | undefined;
    return async (method: Method, patch: Patch): Promise<Json> => {
      if (!gateway?.ready || this.bots.get(botId) !== gateway) throw new HubError("bot_offline", 503);
      if (!gateway.codexPicker) throw new HubError("codex_catalog_unsupported", 409);
      const write = method.endsWith(".set");
      const params = write
        ? { owner, view, patch: { ...patch, model: patch.model ?? latest?.model } }
        : { owner, view, verifyForWrite: !latest };
      const result = codexPickerResultSchema.parse(await this.callBot(botId,
        write ? "model.codexCatalog.set" : "model.codexCatalog.get", params, BOT_MODEL_SETTINGS_RPC_TIMEOUT_MS));
      if (this.bots.get(botId) !== gateway) throw new HubError("bot_offline", 503);
      if (!result.ok) throw new HubError(result.error, 409);
      if (!result.settings || (!latest && result.settings.revision !== revision)) throw new HubError("model_conflict", 409);
      latest = result.settings;
      if (method.startsWith("model.")) return { ok: true, settings: latest };
      const { scope, revision: nextRevision, engine, model, effort, activeTurns } = latest;
      const choices = latest.choices.find(choice => choice.id === model)?.efforts ?? latest.customEfforts;
      return { ok: true, settings: { scope, revision: nextRevision, engine, model, effort, activeTurns, choices } };
    };
  }
  private callBot(botId: string, method: string, params: unknown, timeoutMs = BOT_RPC_TIMEOUT_MS): Promise<Json> {
    const connection = this.bots.get(botId);
    if (!connection?.ready) return Promise.reject(new HubError("bot_offline", 503));
    const id = newId("rpc");
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pendingRpc.delete(id); reject(new HubError("bot_timeout", 504)); }, timeoutMs); timer.unref();
      this.pendingRpc.set(id, { resolve, reject, timer, ws: connection.ws }); this.send(connection.ws, { v: 1, type: "instance.call", id, method, params, timeoutMs });
    });
  }
  private async readTeamworkInputStatus(botId: string, conversationId: string, messageId: string): Promise<TeamworkInputStatus> {
    const readDelivery = () => this.store.db.serial(() => this.store.db.get<{ status: "pending" | "accepted"; dispatched: number }>(`
      SELECT d.status,d.dispatched FROM deliveries d JOIN messages m ON m.id=d.message_id
      JOIN bots b ON b.id=d.bot_id AND b.deleted_at IS NULL
      LEFT JOIN teamwork_inputs i ON i.message_id=d.message_id AND i.bot_id=d.bot_id
      WHERE d.bot_id=? AND m.conversation_id=? AND m.id=? AND m.status!='deleted'
        AND d.status IN ('pending','accepted')
        AND (m.teamwork_background=1 OR m.teamwork_context_json IS NOT NULL OR i.message_id IS NOT NULL)
        AND NOT EXISTS (SELECT 1 FROM teamwork_stops s WHERE s.source_key=i.source_key AND s.scope_id=i.scope_id)`,
    [botId, conversationId, messageId]));
    const delivery = await readDelivery();
    if (!delivery) return "inactive";
    if (delivery.status === "pending" && !delivery.dispatched) return "queued";
    const connection = this.bots.get(botId);
    if (!connection?.ready) return "unknown";
    if (!connection.teamworkInputStatus) return "inactive";
    const state = await this.callBot(botId, "teamwork.inputStatus", { conversationId, messageId }, 4_000).catch(() => "unknown");
    const latest = await readDelivery();
    if (!latest) return "inactive";
    if (latest.status === "pending" && !latest.dispatched) return "queued";
    if (this.bots.get(botId) !== connection || connection.ws.readyState !== WebSocket.OPEN) return "unknown";
    if (state === "running" || state === "queued" || state === "inactive") return state;
    return "unknown";
  }
  private async replayAbandonedBusStops(connection: BotConnection): Promise<void> {
    const active = () => !this.stopping && this.bots.get(connection.botId) === connection && connection.ready && connection.ws.readyState === WebSocket.OPEN;
    for (const stop of await this.agentBuses.abandonedStops(connection.botId)) {
      if (!active()) return;
      // The worker checks both input/run identity and actual live processing.
      // A new worker or a settled run must not remember this as an early stop.
      await this.callBot(connection.botId, "agentBus.stop", { ...stop, onlyIfProcessing: true }).catch(() => undefined);
    }
  }
  private async revalidateAntigravityEffort(botId: string, previousModel: string, connection: BotConnection): Promise<void> {
    await this.runBotSettingsOperation(botId, async () => {
      if (this.bots.get(botId) !== connection || !await this.store.hasInheritedAntigravityEffort(botId)) return;
      const result = modelResultSchema.parse(await this.callBot(botId, "model.get", {}, BOT_MODEL_SETTINGS_RPC_TIMEOUT_MS));
      if (!result.ok || result.settings.engine !== "antigravity" || result.settings.catalogStatus === "unavailable") return;
      const { engine, model, effort, choices } = result.settings;
      const changed = await this.store.botStatus(botId, { engine, model, effort }, async () => {
        if (this.bots.get(botId) !== connection) throw new HubError("bot_offline", 503);
      }, { previousModel, supportedEfforts: antigravityPresets(choices, model).map(preset => preset.effort) });
      for (const conv of changed) await this.broadcastConversation(conv, client => client.conversationIds.has(conv.id));
    }, true);
  }

  /** Reconciles any durable pending global model/effort clear marker left behind by an
   * unreachable lost-ack RPC once Gateway reports its committed Bot status (#343).
   * Retains the marker on transient SQLite failures and NEVER retires an unchanged marker
   * based solely on cached/hello/ping status — only after an authoritative config-mutex
   * `model.get` / `effort.get` probe confirms `priorRevision` is unchanged! */
  private reconcilePendingGlobalOverrides(botId: string, options?: { probeIfUnchanged?: boolean }): Promise<boolean> {
    const wantProbe = options?.probeIfUnchanged === true;
    const inflight = this.pendingGlobalReconciles.get(botId);
    if (inflight) {
      if (!wantProbe || inflight.probed) return inflight.promise;
      // Join the in-flight non-probing reconciliation first so concurrent hello/ping/pull
      // callers never duplicate override-clear writes; if markers remain unresolved afterward,
      // escalate to an authoritative config-mutex probe (#343).
      return inflight.promise.then((settled) => settled ? true : this.reconcilePendingGlobalOverrides(botId, { probeIfUnchanged: true }));
    }
    const entry: { promise: Promise<boolean>; probed: boolean } = { promise: Promise.resolve(true), probed: wantProbe };
    const run = this.reconcilePendingGlobalOverridesInner(botId, wantProbe).then(({ settled, scheduleProbe }) => {
      if (this.pendingGlobalReconciles.get(botId) === entry) this.pendingGlobalReconciles.delete(botId);
      if (scheduleProbe && this.bots.get(botId)?.ready) {
        this.trackTask(this.reconcilePendingGlobalOverrides(botId, { probeIfUnchanged: true }).catch(() => undefined));
      }
      return settled;
    }, (error) => {
      if (this.pendingGlobalReconciles.get(botId) === entry) this.pendingGlobalReconciles.delete(botId);
      throw error;
    });
    entry.promise = run;
    this.pendingGlobalReconciles.set(botId, entry);
    return run;
  }
  private async reconcilePendingGlobalOverridesInner(botId: string, probeIfUnchanged: boolean): Promise<{ settled: boolean; scheduleProbe: boolean }> {
    const markerRows = await this.store.db.serial(() =>
      this.store.db.all<{ key: string; value: string }>(
        "SELECT key,value FROM meta WHERE key IN (?,?)",
        [`pending-global-clear:${botId}:model`, `pending-global-clear:${botId}:effort`],
      ),
    );
    if (!markerRows.length) return { settled: true, scheduleProbe: false };
    const bot = await this.store.db.serial(() =>
      this.store.db.get<{ engine: string; model: string; effort: string }>("SELECT engine,model,effort FROM bots WHERE id=? AND deleted_at IS NULL", [botId]),
    );
    if (!bot) return { settled: true, scheduleProbe: false };
    let scheduleBackgroundProbe = false;
    for (const field of ["model", "effort"] as const) {
      const key = `pending-global-clear:${botId}:${field}`;
      const row = markerRows.find((r) => r.key === key);
      if (!row) continue;
      let marker: {
        model?: string; effort?: string; supportedEfforts?: string[];
        presetModels?: [string, string][];
        priorModel?: string; priorEffort?: string; priorRevision?: string;
      };
      try {
        const parsed: unknown = JSON.parse(row.value);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("invalid_marker");
        marker = parsed as typeof marker;
      } catch {
        // Unparseable/corrupt marker cannot be reconciled; retire it.
        await this.store.db.serial(() => this.store.db.run("DELETE FROM meta WHERE key=?", [key])).catch(() => undefined);
        continue;
      }
      const applyCommitted = async (engine: string, model: string, effort: string, broadcastStatus: boolean) => {
        try {
          const supported = Array.isArray(marker.supportedEfforts) ? marker.supportedEfforts : undefined;
          const tx = await this.store.updateBotAndClearConversationOverrides(
            "owner",
            botId,
            { engine, model, effort },
            field,
            {
              ...(supported ? { isEffortSupported: (eff: Exclude<EffortValue, "">) => supported.includes(eff) } : {}),
              ...(Array.isArray(marker.presetModels) ? { presetModels: new Map(marker.presetModels) } : {}),
            },
          );
          await this.store.db.serial(() => this.store.db.run("DELETE FROM meta WHERE key=?", [key]));
          if (broadcastStatus) await this.broadcastBotStatus(botId);
          for (const changed of tx.cleared) {
            await this.broadcastConversation(changed, client => client.conversationIds.has(changed.id));
          }
        } catch {
          // Transient SQLite failure: keep the durable marker intact so a later retry
          // (next ping, reconnect, or turn dispatch) completes reconciliation cleanly.
        }
      };
      const writesModel = field === "model" || marker.model !== undefined;
      const committed = writesModel
        ? bot.model === (marker.model ?? "") && bot.effort === (marker.effort ?? "")
        : bot.effort === (marker.effort ?? "");
      const unchanged = writesModel
        ? bot.model === (marker.priorModel ?? "")
        : bot.effort === (marker.priorEffort ?? "");
      if (committed) {
        await applyCommitted(bot.engine, bot.model, bot.effort, false);
      } else if (unchanged) {
        if (!probeIfUnchanged) {
          // Cached/hello/ping status showing the prior value cannot prove an irrevocable rename
          // has finished or aborted (e.g., if readStatus hit its 2s budget): retain the marker
          // and schedule an authoritative config-mutex RPC probe outside the WS frame chain (#343).
          scheduleBackgroundProbe = true;
          continue;
        }
        if (!this.bots.get(botId)?.ready) continue;
        // Authoritative probe acquires Gateway's config.json file mutex, so it waits for any
        // in-flight rename to finish before returning the post-commit revision (#343).
        if (writesModel) {
          const probe = await this.callBot(botId, "model.get", {}, BOT_MODEL_SETTINGS_RPC_TIMEOUT_MS)
            .then((raw) => modelResultSchema.parse(raw))
            .catch(() => undefined);
          if (!probe?.ok) continue;
          const s = probe.settings;
          const probeCommitted = s.model === (marker.model ?? "") && s.effort === (marker.effort ?? "")
            && (!marker.priorRevision || s.revision !== marker.priorRevision);
          const probeUnchanged = marker.priorRevision
            ? s.revision === marker.priorRevision
            : (s.model === (marker.priorModel ?? ""));
          if (probeCommitted) {
            await applyCommitted(s.engine, s.model, s.effort, true);
          } else if (probeUnchanged) {
            await this.store.db.serial(() => this.store.db.run("DELETE FROM meta WHERE key=?", [key])).catch(() => undefined);
          } else {
            await this.store.botStatus(botId, { engine: s.engine, model: s.model, effort: s.effort }).catch(() => undefined);
            await this.store.db.serial(() => this.store.db.run("DELETE FROM meta WHERE key=?", [key])).catch(() => undefined);
            await this.broadcastBotStatus(botId).catch(() => undefined);
          }
        } else {
          const probe = await this.callBot(botId, "effort.get", {}, BOT_MODEL_SETTINGS_RPC_TIMEOUT_MS)
            .then((raw) => effortResultSchema.parse(raw))
            .catch(() => undefined);
          if (!probe?.ok) continue;
          const s = probe.settings;
          const probeCommitted = s.effort === (marker.effort ?? "")
            && (!marker.priorRevision || s.revision !== marker.priorRevision);
          const probeUnchanged = marker.priorRevision
            ? s.revision === marker.priorRevision
            : (s.effort === (marker.priorEffort ?? ""));
          if (probeCommitted) {
            await applyCommitted(s.engine, s.model, s.effort, true);
          } else if (probeUnchanged) {
            await this.store.db.serial(() => this.store.db.run("DELETE FROM meta WHERE key=?", [key])).catch(() => undefined);
          } else {
            await this.store.botStatus(botId, { engine: s.engine, model: s.model, effort: s.effort }).catch(() => undefined);
            await this.store.db.serial(() => this.store.db.run("DELETE FROM meta WHERE key=?", [key])).catch(() => undefined);
            await this.broadcastBotStatus(botId).catch(() => undefined);
          }
        }
      } else {
        // Gateway has moved to a newer unrelated value; retire the superseded marker.
        await this.store.db.serial(() => this.store.db.run("DELETE FROM meta WHERE key=?", [key])).catch(() => undefined);
      }
    }
    const remaining = await this.store.db.serial(() =>
      this.store.db.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM meta WHERE key IN (?,?)",
        [`pending-global-clear:${botId}:model`, `pending-global-clear:${botId}:effort`],
      ),
    );
    const settled = (remaining?.n ?? 0) === 0;
    if (settled) {
      this.deferredQueuePullBots.delete(botId);
      this.scheduleDispatch(botId);
    }
    return { settled, scheduleProbe: scheduleBackgroundProbe };
  }
  private instanceSocket(ws: WebSocket): void {
    let botId: string | undefined; let tail = Promise.resolve(); const reader = nodeFrameReader();
    let rejected = false;
    const active = () => !rejected && !this.stopping && ws.readyState === WebSocket.OPEN;
    const timeout = setTimeout(() => { if (!botId) ws.close(4001, "auth_timeout"); }, 10_000); timeout.unref();
    ws.on("message", (data) => {
      const receivedAt = Date.now();
      tail = tail.then(async () => {
        if (!active() || botId && this.bots.get(botId)?.ws !== ws) return;
        const decoded = botId ? reader.read(data.toString()) : JSON.parse(data.toString()); if (decoded === undefined) return;
        const frame = instanceFrameSchema.parse(decoded);
        if (frame.type === "instance.hello") {
          if (botId) throw new HubError("already_authenticated");
          const record = await this.store.db.serial(() => this.store.db.get<{ secret_hash: string; model: string }>(
            "SELECT secret_hash,model FROM bots WHERE id=? AND deleted_at IS NULL", [frame.botId]));
          // A socket may close while authentication waits in the DB queue. Its
          // close handler has already run without a Bot ID, so registering it
          // now would leave a permanently-online entry for a dead connection.
          if (!active()) return;
          if (!record || !timingSafeEqual(Buffer.from(record.secret_hash, "hex"), Buffer.from(hashSecret(frame.secret), "hex"))) throw new HubError("instance_unauthorized", 401);
          botId = frame.botId; if (frame.capabilities?.includes(FRAGMENT_CAPABILITY)) this.fragmentSockets.add(ws); clearTimeout(timeout); this.bots.get(botId)?.ws.close(4000, "replaced");
          const queueAdvertised = frame.capabilities?.includes(PROMPT_QUEUE_CAPABILITY) ?? false;
          const queueCapable = queueAdvertised && supportsPromptQueueEngine(frame.engine);
          const connection: BotConnection = { teamworkInputStatus: frame.capabilities?.includes(TEAMWORK_INPUT_STATUS_CAPABILITY) ?? false, teamworkStop: frame.capabilities?.includes(TEAMWORK_STOP_CAPABILITY) ?? false, codexPicker: frame.capabilities?.includes(CODEX_PICKER_CATALOG_CAPABILITY) ?? false, deepseekSettings: frame.engine === "deepseek" && !!frame.capabilities?.includes(DEEPSEEK_SETTINGS_CAPABILITY), modelRefresh: frame.capabilities?.includes(MODEL_REFRESH_CAPABILITY) ?? false, externalRouteAlertUnconfigured: frame.capabilities?.includes(EXTERNAL_ROUTE_ALERT_UNCONFIGURED) ?? false, canvasAgent: frame.capabilities?.includes(CANVAS_AGENT_HOST_CAPABILITY) ?? false, pluginAgent: frame.capabilities?.includes(PLUGIN_AGENT_HOST_CAPABILITY) ?? false, audioRecording: frame.capabilities?.includes(AUDIO_RECORDING_CAPABILITY) ?? false, botSteer: frame.capabilities?.includes(BOT_MESSAGE_STEER_CAPABILITY) ?? false, steeringWorkbench: frame.capabilities?.includes(STEERING_WORKBENCH_CAPABILITY) ?? false, engineQuota: frame.capabilities?.includes(ENGINE_QUOTA_CAPABILITY) ?? false, engineQuotaAccountMatch: frame.capabilities?.includes(ENGINE_QUOTA_ACCOUNT_MATCH_CAPABILITY) ?? false, contextUsage: frame.capabilities?.includes(CONTEXT_USAGE_CAPABILITY) ?? false, history: frame.capabilities?.includes(CONVERSATION_HISTORY_CAPABILITY) ?? false, designOpen: frame.capabilities?.includes(WORKBENCH_DESIGN_OPEN_CAPABILITY) ?? false, nativeInput: frame.capabilities?.includes(NATIVE_INPUT_CAPABILITY) ?? false, nativeReviewInput: (frame.capabilities?.includes(NATIVE_INPUT_CAPABILITY) && frame.capabilities.includes(NATIVE_REVIEW_INPUT_CAPABILITY)) ?? false, engineTasks: frame.capabilities?.includes(ENGINE_TASKS_CAPABILITY) ?? false, engineTaskDetails: frame.capabilities?.includes(ENGINE_TASK_DETAILS_CAPABILITY) ?? false, piSession: frame.engine === "pi" && (frame.capabilities?.includes(PI_SESSION_CAPABILITY) ?? false), speedSettings: frame.capabilities?.includes(SPEED_SETTINGS_CAPABILITY) ?? false, ws, botId, widgetPolicy: frame.capabilities?.includes(WIDGET_POLICY_CAPABILITY) ?? false, voicePolicy: frame.capabilities?.includes(VOICE_POLICY_CAPABILITY) ?? false, ...(frame.capabilities?.includes(DEFERRED_DELIVERY_CAPABILITY) ? { deferredDeliveries: new Set<string>() } : {}), queueAdvertised, queueCapable, queueSteer: frame.engine === "deepseek" && !!frame.capabilities?.includes(QUEUE_STEER_CAPABILITY), queuePull: frame.capabilities?.includes(PROMPT_QUEUE_PULL_CAPABILITY) ?? false, botMessages: frame.capabilities?.includes("bot-messages.v1") ?? false, agentBus: frame.capabilities?.includes(AGENT_BUS_WORKER_CAPABILITY) ?? false, groupProjectTasks: frame.capabilities?.includes(GROUP_PROJECT_TASKS_CAPABILITY) ?? false, groupHandoffs: frame.capabilities?.includes(GROUP_HANDOFFS_CAPABILITY) ?? false, groupRoomMemberIdentity: frame.capabilities?.includes(GROUP_ROOM_MEMBER_IDENTITY_CAPABILITY) ?? false, groupDiscussion: frame.capabilities?.includes(GROUP_DISCUSSION_WORKER_CAPABILITY) ?? false, remoteGroupDiscussion: frame.capabilities?.includes(GROUP_DISCUSSION_REMOTE_WORKER_CAPABILITY) ?? false, replayQueue: true, ready: false };
          // Reserve socket ownership before awaiting SQLite. Concurrent hellos
          // must replace this exact socket, not both replace its predecessor.
          const previous = this.bots.get(botId);
          if (previous) this.clearQueueWake(previous);
          this.bots.set(botId, connection);
          this.quotaAccountProofs.delete(botId);
          const ownsConnection = () => active() && this.bots.get(botId!) === connection;
          if (!await new HubPromptQueue(this.store).registerWorker(botId, queueCapable, ownsConnection, frame) || !ownsConnection()) return;
          connection.ready = true;
          this.send(ws, { v: 1, type: "instance.ready", ...(connection.engineQuotaAccountMatch ? { quotaProofKey: this.quotaProofKey.toString("hex") } : {}), capabilities: [CONVERSATION_HISTORY_CAPABILITY, PI_SESSION_CAPABILITY, WORKBENCH_CAPABILITY, WORKBENCH_MARKDOWN_CAPABILITY, WORKBENCH_DESIGN_CAPABILITY, WORKBENCH_DESIGN_OPEN_CAPABILITY, WORKBENCH_DESIGN_COMMENTS_CAPABILITY, WORKBENCH_DESIGN_HISTORY_CAPABILITY, WORKBENCH_SLIDES_CAPABILITY, NATIVE_INPUT_CAPABILITY, NATIVE_REVIEW_INPUT_CAPABILITY, STEERING_OUTCOME_CAPABILITY, STEERING_WORKBENCH_CAPABILITY, FRAGMENT_CAPABILITY, RUN_CAPABILITY, RUN_RECOVERY_CAPABILITY, RUN_SCOPES_CAPABILITY, RUN_CHANGES_CAPABILITY, BACKGROUND_TASK_GROUP_CAPABILITY, PROMPT_QUEUE_CAPABILITY, PROMPT_QUEUE_PULL_CAPABILITY, DEFERRED_DELIVERY_CAPABILITY, SWARM_TASKS_CAPABILITY, ENGINE_TASK_DETAILS_CAPABILITY, CANVAS_AGENT_HOST_CAPABILITY, PLUGIN_AGENT_HOST_CAPABILITY, CODEX_PICKER_CATALOG_CAPABILITY, GROUP_SCHEDULES_CAPABILITY, GROUP_DISCUSSION_PEER_ADMISSION_CAPABILITY, GROUP_DISCUSSION_LATE_REPLY_CAPABILITY] });
          // Never await RPC results in this socket's frame chain: its result
          // frames are handled by that same chain after hello completes.
          if (connection.history) this.trackTask(this.conversationHistory.recoverBot(botId).catch(() => this.options.onWarning?.("history_recovery_failed")));
          if (connection.agentBus) this.trackTask(this.replayAbandonedBusStops(connection).catch(() => this.options.onWarning?.("agent_bus_stop_replay_failed")));
          this.trackTask(this.groupDiscussions.settleBot(botId, true).catch(() => this.options.onWarning?.("group_discussion_settle_failed")));
          // Issue #62: open Bot steers learn their journaled outcome now, not on the sender's next wait.
          if (connection.botSteer) this.trackTask(this.botMessages.reconcileForBot(botId).catch(() => this.options.onWarning?.("bot_steer_reconcile_failed")));
          else this.trackTask(this.botMessages.closeOpenSteersForBot(botId, "worker_without_steer").catch(() => this.options.onWarning?.("bot_steer_close_failed")));
          // Run pending override reconciliation and status broadcasts off the WS frame chain
          // after instance.ready so slow override clears never block incoming queue.take pulls
          // or instance.result frames (#343).
          const readyBotId = botId;
          this.trackTask((async () => {
            if (frame.engine === "antigravity" && antigravityFamily(record.model) !== antigravityFamily(frame.model ?? "")) {
              await this.revalidateAntigravityEffort(readyBotId, record.model, connection).catch(() => undefined);
              await this.broadcastBotStatus(readyBotId).catch(() => undefined);
            }
            await this.reconcilePendingGlobalOverrides(readyBotId).catch(() => undefined);
            this.scheduleDispatch(readyBotId);
          })());
          this.trackTask(this.broadcastBotStatus(readyBotId).catch(() => undefined));
          return;
        }
        if (!botId) throw new HubError("instance_unauthorized", 401);
        if (frame.type === "ping") {
          if (frame.status && this.bots.get(botId)?.ws === ws) {
            const status = frame.status;
            const nextWorkspace = status.workspacePath?.trim() || undefined;
            const change = await this.store.db.serial(async () => {
              const current = await this.store.db.get<{ engine: string; model: string; effort: string; workspace_path: string | null }>("SELECT engine,model,effort,workspace_path FROM bots WHERE id=?", [botId!]);
              if (this.bots.get(botId!)?.ws !== ws || !current) return { meta: false, workspace: false };
              const meta = current.engine !== status.engine || current.model !== status.model || current.effort !== status.effort;
              const workspace = nextWorkspace !== undefined && nextWorkspace !== (current.workspace_path?.trim() || undefined);
              if (!meta && !workspace) return { meta: false, workspace: false };
              await this.store.db.run("UPDATE bots SET engine=?,model=?,effort=?,workspace_path=? WHERE id=?", [status.engine, status.model, status.effort, nextWorkspace ?? current.workspace_path, botId!]);
              const previousModel = status.engine === "antigravity" && antigravityFamily(current.model) !== antigravityFamily(status.model)
                ? current.model : undefined;
              return { meta, workspace, previousModel };
            });
            const pingBotId = botId;
            if (change.meta || change.workspace) {
              if (change.meta) {
                const connection = this.bots.get(pingBotId);
                if (connection?.ws === ws) {
                  connection.queueCapable = connection.queueAdvertised && supportsPromptQueueEngine(status.engine);
                  await new HubPromptQueue(this.store).registerWorker(pingBotId, connection.queueCapable, () => active() && this.bots.get(pingBotId) === connection);
                }
              }
              const metaChanged = change.meta;
              const connection = this.bots.get(pingBotId);
              this.trackTask((async () => {
                if (connection?.ws === ws && change.previousModel !== undefined) {
                  // The RPC result arrives on this same socket, so read it
                  // outside the frame chain before publishing the new family.
                  await this.revalidateAntigravityEffort(pingBotId, change.previousModel, connection).catch(() => undefined);
                }
                await this.reconcilePendingGlobalOverrides(pingBotId).catch(() => undefined);
                await this.broadcastBotStatus(pingBotId).catch(() => undefined);
                if (metaChanged) this.scheduleDispatch(pingBotId);
              })());
            } else {
              this.trackTask(this.reconcilePendingGlobalOverrides(pingBotId).catch(() => undefined));
            }
          }
          this.send(ws, { v: 1, type: "pong" }); return;
        }
        if (frame.type === "instance.result") {
          const pending = this.pendingRpc.get(frame.id); if (!pending || pending.ws !== ws) return;
          clearTimeout(pending.timer); this.pendingRpc.delete(frame.id);
          if (frame.error === "gateway_call_timeout") {
            const err = new HubError("bot_timeout", 504);
            this.confirmedGatewayTimeouts.add(err);
            pending.reject(err);
          } else if (frame.error) pending.reject(new HubError("bot_request_failed", 502));
          else pending.resolve(frame.result ?? null); return;
        }
        if (frame.type === "instance.request") {
          if (frame.method === "queue.take") {
            const owner = botId;
            const pullDeadlineAt = receivedAt + 2_000;
            this.trackTask((async () => {
              const releaseDispatch = await this.tryAcquireBotDispatch(owner, pullDeadlineAt);
              if (!releaseDispatch) {
                this.deferredQueuePullBots.add(owner);
                await this.send(ws, { v: 1, type: "instance.result", id: frame.id, result: null });
                // Guard against the boundary race where the settings operation finished
                // between tryAcquireBotDispatch timing out and deferredQueuePullBots.add (#343).
                if (!this.effortOperations.has(owner) && this.deferredQueuePullBots.delete(owner)) {
                  this.scheduleDispatch(owner);
                }
                return;
              }
              try {
                if (!active() || this.bots.get(owner)?.ws !== ws) return;
                try {
                  const pulled = await this.instanceRequest(owner, frame.method, frame.params, ws, pullDeadlineAt) as QueueTakeResult | null;
                  const response = { v: 1, type: "instance.result", id: frame.id, result: pulled?.payload ?? null };
                  if (!pulled?.peerProjectTask && !pulled?.reviewResume) await this.send(ws, response);
                  else {
                    const connection = this.bots.get(owner);
                    const sent = await this.sendCheckedGroupDelivery(ws, response, () => active() && this.bots.get(owner)?.ws === ws
                      && !this.hostDrainStatus().draining && !this.botManager?.isRestartPending(owner),
                    () => pulled.reviewResume
                      ? this.crossHostGroups.roomHandoffMaySendInTransaction(owner, pulled.payload.message.conversationId, pulled.payload.message.id)
                      : this.crossHostGroups.peerProjectTaskMaySendInTransaction(owner, pulled.payload.message));
                    if (sent === "offline" && connection) {
                      this.rememberUnsentDelivery(connection, pulled.payload.message.id);
                      this.scheduleDispatch(owner);
                    }
                    if (sent === "blocked") {
                      await this.crossHostGroups.cancelBlockedRoomDelivery(owner, pulled.payload.message.id);
                      await this.send(ws, { ...response, result: null });
                      this.scheduleDispatch(owner);
                    } else if (sent === "offline" && ws.readyState === WebSocket.OPEN) await this.send(ws, { ...response, result: null });
                  }
                } catch (error) {
                  await this.send(ws, { v: 1, type: "instance.result", id: frame.id, error: error instanceof HubError ? error.code : "invalid_request" });
                }
              } finally {
                releaseDispatch();
              }
            })().catch(() => undefined)); return;
          }
          if (frame.method.startsWith("workbench.") || frame.method.startsWith("canvas.agent.") || frame.method.startsWith("plugin.agent.") || frame.method === "model.codexCatalogChanged" || frame.method === "teamwork.admitInput") {
            // Waiting for an App receipt must not block this Bot's other turns,
            // heartbeat/status or a user's stop acknowledgement.
            const owner = botId;
            this.trackTask(this.instanceRequest(owner, frame.method, frame.params, ws).then(
              result => this.send(ws, {v: 1, type: "instance.result", id: frame.id, result}),
              error => this.send(ws, {v: 1, type: "instance.result", id: frame.id, error: error instanceof HubError ? error.code : "invalid_request"})
            ).catch(() => undefined)); return;
          }
          try { this.send(ws, { v: 1, type: "instance.result", id: frame.id, result: await this.instanceRequest(botId, frame.method, frame.params, ws) }); }
          catch (error) { this.send(ws, { v: 1, type: "instance.result", id: frame.id, error: error instanceof HubError ? error.code : "invalid_request" }); }
        }
      }).catch(async () => { rejected = true; await this.errorFrame(ws, new HubError("instance_request_rejected", 401)).catch(() => undefined); ws.close(4001); });
      this.trackTask(tail);
    });
    ws.on("error", () => this.options.onWarning?.("instance_socket_error"));
    ws.on("close", () => {
      clearTimeout(timeout); reader.clear();
      for (const [id, lease] of this.nativeTurns) if (lease.connection.ws === ws) this.nativeTurns.delete(id);
      const closing = botId && this.bots.get(botId);
      if (closing && closing.ws === ws) this.clearQueueWake(closing);
      if (botId && this.bots.get(botId)?.ws === ws) { this.bots.delete(botId); this.quotaAccountProofs.delete(botId); this.deferredQueuePullBots.delete(botId); this.trackTask(this.store.botStatus(botId, { online: 0 }).then(() => this.broadcastBotStatus(botId!)).catch(() => undefined)); }
      for (const [id, rpc] of this.pendingRpc) if (rpc.ws === ws) { clearTimeout(rpc.timer); this.pendingRpc.delete(id); rpc.reject(new HubError("bot_offline", 503)); }
    });
  }
  private async broadcastBotStatus(botId: string): Promise<void> {
    const deleted = await this.store.db.serial(() => this.store.db.get("SELECT 1 FROM bots WHERE id=? AND deleted_at IS NOT NULL", [botId]));
    if (deleted) this.bots.get(botId)?.ws.close(4003, "bot_deleted");
    for (const c of this.clients) if (c.session) {
      const bot = (await this.store.bots(c.session.userId, true)).find((b) => b.id === botId);
      // Dispatcher engine workers reach only clients that keep them out of lists.
      if (bot?.role === "worker" && !c.capabilities.includes(DISPATCH_CAPABILITY)) continue;
      if (bot && (!bot.deletedAt || c.capabilities.includes("bots.delete.v1"))) this.publishClient(c, { v: 1, type: "bot.status", bot });
      // Older clients cannot remove a Bot from their directory. A normal
      // reconnect replaces it with a fresh, filtered ready snapshot.
      if (bot?.deletedAt && !c.capabilities.includes("bots.delete.v1")) c.ws.close(1000, "bot_directory_changed");
      if (deleted) for (const conversation of await this.store.conversations(c.session.userId)) if (c.conversationIds.has(conversation.id)) this.publishClient(c, { v: 1, type: "conversation.updated", conversation });
    }
  }
  /** A run source is live while this Bot's delivery is dispatched and pending,
   * or while its native review lease is held by this same socket. */
  private async liveRunSource(botId: string, conversationId: string, messageId: string, connection: BotConnection): Promise<boolean> {
    const lease = this.nativeTurns.get(messageId);
    if (lease?.botId === botId && lease.connection === connection && lease.conversationId === conversationId) return true;
    return !!await this.store.db.serial(() => this.store.db.get("SELECT 1 FROM deliveries d JOIN messages m ON m.id=d.message_id WHERE d.message_id=? AND d.bot_id=? AND m.conversation_id=? AND d.status='pending' AND d.dispatched=1", [messageId, botId, conversationId]));
  }
  private async liveRunSources(botId: string, conversationId: string): Promise<string[]> {
    const rows = await this.store.db.serial(() => this.store.db.all<{ message_id: string }>("SELECT d.message_id FROM deliveries d JOIN messages m ON m.id=d.message_id WHERE d.bot_id=? AND m.conversation_id=? AND d.status='pending' AND d.dispatched=1 LIMIT 8", [botId, conversationId]));
    return [...rows.map(row => row.message_id), ...[...this.nativeTurns].filter(([, lease]) => lease.botId === botId && lease.conversationId === conversationId).map(([id]) => id)];
  }
  /** design.open follows the latest input the model provably adopted into this
   * live run (native receipt, or an applied/absorbed steer). Pending evidence
   * never falls back to the run's original device. */
  private async adoptedOpenContext(botId: string, actor: WorkbenchActor): Promise<WorkbenchContext | undefined> {
    for (const [id, flight] of this.steersInFlight) if (flight.botId === botId && flight.conversationId === actor.conversationId && id !== actor.sourceMessageId) throw new HubError("workbench_input_pending", 409);
    const { inputs, truncated } = await this.store.runInputs(actor.sourceMessageId!);
    for (const input of inputs.reverse()) {
      const control = input.blocks.find(block => block.type === "steering");
      const state = control?.nativeInput?.state, application = control?.application?.status;
      if (!control || control.botId !== botId || control.outcome === "rejected" || application === "dropped" || state === "cancelled" || state === "dropped") continue;
      if (state !== "received" && application !== "applied" && application !== "absorbed") throw new HubError("workbench_input_pending", 409);
      // An adopted input the user can no longer see never falls back to the old device.
      if (input.authorId !== actor.userId || input.status === "deleted" || input.conversationId !== actor.conversationId
        || await this.store.db.serial(() => this.store.db.get("SELECT 1 FROM message_deletions WHERE message_id=? AND user_id=?", [input.id, actor.userId]))) throw new HubError("workbench_open_target_unavailable", 409);
      const metadata = await this.store.db.serial(() => readWorkbenchTurnMetadata(this.store.db, input.id));
      if (metadata.workbenchContextOmitted) throw new HubError("workbench_context_unavailable", 409);
      return metadata.workbench;
    }
    if (truncated) throw new HubError("workbench_input_pending", 409);
    return actor.context;
  }
  /** Latest non-opener Workbench context frozen by an accepted explicit steer
   * bound to this live run (issue #336), so mid-turn follow-ups preserve an
   * open board target for workbench.context and target-less workbench.command.
   * Fails closed with workbench_input_pending while an open-board steer is
   * in flight or its outcome is uncertain so queries never fall back to an old board. */
  private async latestSteeringWorkbenchContext(botId: string, actor: WorkbenchActor): Promise<WorkbenchContext | undefined> {
    for (const [id, flight] of this.steersInFlight) {
      if (flight.botId === botId && flight.conversationId === actor.conversationId && id !== actor.sourceMessageId && flight.openWorkbench) {
        throw new HubError("workbench_input_pending", 409);
      }
    }
    const { inputs, truncated } = await this.store.runInputs(actor.sourceMessageId!);
    for (const input of inputs.reverse()) {
      const control = input.blocks.find(block => block.type === "steering");
      if (!control || control.botId !== botId || control.mode || control.outcome === "rejected" || control.application?.status === "dropped") continue;
      if (input.authorId !== actor.userId || input.conversationId !== actor.conversationId) continue;
      const metadata = await this.store.db.serial(() => readWorkbenchTurnMetadata(this.store.db, input.id));
      if (!metadata.workbenchContextOmitted && (!metadata.workbench || workbenchOpenerOnly(metadata.workbench))) continue;
      if (control.outcome !== "accepted") throw new HubError("workbench_input_pending", 409);
      if (input.status === "deleted" || await this.store.db.serial(() => this.store.db.get("SELECT 1 FROM message_deletions WHERE message_id=? AND user_id=?", [input.id, actor.userId]))) throw new HubError("workbench_context_unavailable", 409);
      if (metadata.workbenchContextOmitted) throw new HubError("workbench_context_unavailable", 409);
      return metadata.workbench;
    }
    if (truncated) throw new HubError("workbench_input_pending", 409);
    return undefined;
  }
  /** Called in the database queue on both the HTTP and authenticated worker paths. */
  private async authorizePiSession(botId: string, conversationId: string, userId: string): Promise<boolean> {
    await this.store.requireOwner(userId);
    await this.store.requireMember(userId, conversationId);
    await this.store.requireBot(botId, conversationId);
    const bot = await this.store.db.get<{ engine: string; role: string; owner_id: string | null }>("SELECT b.engine,b.role,m.owner_id FROM bots b LEFT JOIN managed_bots m ON m.bot_id=b.id WHERE b.id=? AND b.deleted_at IS NULL", [botId]);
    const conversation = await this.store.db.get<{ type: string; owner_id: string; hidden: number }>("SELECT type,owner_id,hidden FROM conversations WHERE id=?", [conversationId]);
    if (bot?.owner_id && bot.owner_id !== userId || conversation?.owner_id !== userId) throw new HubError("bot_forbidden", 403);
    return bot?.engine === "pi" && !bot.role && conversation.type === "direct" && !conversation.hidden;
  }

  private async instanceRequest(botId: string, method: string, params: unknown, socket?: WebSocket, deadlineAt?: number): Promise<unknown> {
    if (method === "model.codexCatalogChanged") {
      z.object({}).strict().parse(params);
      const connection = this.bots.get(botId);
      if (!connection?.codexPicker || connection.ws !== socket) throw new HubError("bot_offline", 503);
      for (const client of this.clients) {
        const session = client.session;
        if (!session || !client.codexCatalogBots?.has(botId)) continue;
        const allowed = await this.store.db.serial(async () => {
          await this.auth.validateSessionInTransaction(session);
          await this.store.requireOwner(session.userId);
          return true;
        }).catch(() => false);
        if (allowed && this.bots.get(botId) === connection) {
          this.publishClient(client, { v: 1, type: "codex.catalogChanged", botId });
        }
      }
      return null;
    }

    if (method.startsWith("history.")) {
      if (!this.bots.get(botId)?.history) throw new HubError("history_unsupported", 409);
      if (method === "history.authorize") return this.conversationHistory.authorizeWorker(botId, params);
      if (method === "history.anchor") { await this.conversationHistory.recordAnchor(botId, params); return null; }
      if (method === "history.result") {
        const operationId = await this.conversationHistory.acceptResult(botId, params);
        this.trackTask(this.conversationHistory.finish(operationId)); return null;
      }
    }
    if (method === "pi.session.authorize") {
      const input = z.object({ conversationId: idSchema, userId: idSchema }).strict().parse(params);
      if (!this.bots.get(botId)?.piSession) return { allowed: false };
      return { allowed: await this.store.db.serial(() => this.authorizePiSession(botId, input.conversationId, input.userId)) };
    }
    if (method === "workbench.turn.begin" || method === "workbench.turn.end") {
      const input = z.object({ conversationId: idSchema, messageId: idSchema }).strict().parse(params), connection = this.bots.get(botId);
      if (!connection?.designOpen) throw new HubError("unsupported", 409);
      if (method === "workbench.turn.end") {
        const lease = this.nativeTurns.get(input.messageId), flight = this.steersInFlight.get(input.messageId);
        if (lease?.botId === botId && lease.connection === connection) this.nativeTurns.delete(input.messageId);
        if (flight?.botId === botId && flight.connection === connection) flight.ended = true;
        return null;
      }
      // Once, for exactly the input whose /steer call to this socket is in
      // flight. Reserved before any read; rechecked after, so an end or close
      // during the reads is never undone.
      const flight = this.steersInFlight.get(input.messageId);
      if (!flight || flight.begun || flight.botId !== botId || flight.connection !== connection || flight.conversationId !== input.conversationId) throw new HubError("workbench_turn_unavailable", 409);
      flight.begun = true;
      if ([...this.nativeTurns.values()].filter(lease => lease.botId === botId).length >= 8) throw new HubError("workbench_busy", 429);
      const record = await this.store.messageForBot(botId, input.messageId), control = record.blocks.find(block => block.type === "steering");
      if (record.conversationId !== input.conversationId || record.authorType !== "user" || record.botSource || control?.botId !== botId || control.mode !== "message" || control.outcome === "rejected") throw new HubError("workbench_turn_unavailable", 409);
      const metadata = await this.store.db.serial(() => readWorkbenchTurnMetadata(this.store.db, input.messageId));
      if (flight.ended || flight.calls <= 0 || this.steersInFlight.get(input.messageId) !== flight || this.bots.get(botId) !== connection || connection.ws.readyState !== WebSocket.OPEN || this.stopping) throw new HubError("workbench_turn_unavailable", 409);
      this.nativeTurns.set(input.messageId, { botId, conversationId: input.conversationId, connection });
      return { ...metadata, ...this.canvasTurnHint(connection, record, metadata), ...this.pluginTurnHint(connection, record, metadata) };
    }
    if (["workbench.command", "workbench.cancel", "workbench.context", "workbench.targets"].includes(method)) {
      const input = z.object({ conversationId: idSchema, contextMessageId: idSchema, requestId: idSchema.optional(), request: workbenchRequestSchema.optional() }).strict().parse(params);
      const actor = await this.workbenchBotActor(botId, input.conversationId, input.contextMessageId);
      if (method === "workbench.cancel") { if (!input.requestId) throw new HubError("invalid_request"); await this.workbench.cancelRequest(actor, input.requestId); return null; }
      if (method === "workbench.context") return (await this.latestSteeringWorkbenchContext(botId, actor)) ?? actor.context ?? null;
      if (method === "workbench.targets") return this.workbench.list(actor);
      if (!input.request) throw new HubError("invalid_request");
      if (input.request.operation === "design.open") actor.context = await this.adoptedOpenContext(botId, actor);
      else if (!input.request.target) actor.resolveContext = async () => (await this.latestSteeringWorkbenchContext(botId, actor)) ?? actor.context;
      return this.workbench.request(actor, input.request);
    }
    if (method === "queue.take") {
      const { conversationId } = z.object({ conversationId: idSchema }).strict().parse(params);
      // Bound the total live pull wait (settings barrier + pending global reconciliation)
      // strictly below Gateway's 10s `takeQueued` timeout so slow config commits or ongoing
      // settings operations never tear down the healthy Bot WebSocket: return null if still
      // pending and wake the queue once settings/reconciliation settle (#343).
      const remaining = Math.max(0, (deadlineAt ?? (Date.now() + 2_000)) - Date.now());
      const reconcileWork = this.reconcilePendingGlobalOverrides(botId, { probeIfUnchanged: true }).catch(() => false);
      this.trackTask(reconcileWork.then(() => undefined));
      const deferPull = () => {
        this.deferredQueuePullBots.add(botId);
        this.trackTask(reconcileWork.then((settled) => {
          if (settled && !this.effortOperations.has(botId) && this.deferredQueuePullBots.delete(botId)) {
            this.scheduleDispatch(botId);
          }
        }));
        return null;
      };
      if (remaining <= 0) return deferPull();
      let pullWaitTimer: ReturnType<typeof setTimeout> | undefined;
      const reconciled = await Promise.race([
        reconcileWork,
        new Promise<boolean>((resolve) => {
          pullWaitTimer = setTimeout(() => resolve(false), remaining);
          pullWaitTimer.unref();
        }),
      ]).finally(() => { if (pullWaitTimer) clearTimeout(pullWaitTimer); });
      if (!reconciled || (deadlineAt !== undefined && Date.now() >= deadlineAt)) return deferPull();
      const connection = this.bots.get(botId);
      if (!connection?.queuePull || !connection.queueCapable) throw new HubError("queue_unsupported", 409);
      if (connection.ws !== socket) return null;
      const active = () => !this.stopping && !this.hostDrainStatus().draining && !this.botManager?.isRestartPending(botId) && this.bots.get(botId) === connection && connection.ready && connection.ws.readyState === WebSocket.OPEN;
      const queue = new HubPromptQueue(this.store);
      for (;;) {
        const message = await queue.take(botId, conversationId, active, connection.botMessages, connection.groupProjectTasks);
        if (!message) return null;
        this.clearQueueWake(connection, conversationId);
        const conversation = await this.store.conversationForBot(botId, conversationId);
        const localBinding = await this.crossHostGroups.localDispatchBinding(botId, message, conversation, connection.groupHandoffs, connection.groupProjectTasks, connection.botMessages, connection.groupRoomMemberIdentity);
        if (localBinding.blocked) {
          await this.crossHostGroups.cancelBlockedRoomDelivery(botId, message.id);
          continue;
        }
        if (!active()) { this.rememberUnsentDelivery(connection, message.id); return null; }
        if (localBinding.blocked === false && localBinding.historyIncluded) {
          const { scopeConversationId, memberKey, sessionId } = localBinding.historyIncluded;
          this.trackTask(this.crossHostGroups.markLocalHistoryBackfilled(scopeConversationId, memberKey, sessionId).catch(() => undefined));
        }
        const workbenchMetadata = gatewayWorkbenchMetadata(await this.store.db.serial(() => readWorkbenchTurnMetadata(this.store.db, message.id)), connection.designOpen);
        const deliveryMessage = await new HubGroupSchedules(this.store).deliveryMessage(botId, await this.groupHandoffs.deliveryMessage(botId, await this.store.workerDeliveryMessage(botId, message)));
        if (!active()) { this.rememberUnsentDelivery(connection, message.id); return null; }
        const result: QueueTakeResult = { ...(localBinding.peerProjectTask ? { peerProjectTask: true } : {}), ...(localBinding.reviewResume ? { reviewResume: true } : {}), payload: {
          message: deliveryMessage, conversation, ...workbenchMetadata, ...this.canvasTurnHint(connection, message, workbenchMetadata), ...this.pluginTurnHint(connection, message, workbenchMetadata), ...(message.botSource ? { ticketNotice: this.isHostTicketNotice(message) } : {}), ...(localBinding.groupSession ? { groupSession: localBinding.groupSession } : {}),
        } };
        return result;
      }
    }
    if (method === "run.recover") { const input = z.object({ before: z.number().int().nonnegative().max(Date.now()) }).strict().parse(params); await this.store.recoverOrphanRuns(botId, input.before); await this.store.retireNativeInputs(botId, input.before); await this.settleDiscussion(() => this.groupDiscussions.settleBot(botId)); return null; }
    if (method === "input.progress") { if (!this.bots.get(botId)?.nativeInput) throw new HubError("unsupported", 409); await this.store.applyNativeInputProgress(botId, params); return null; }
    if (method === "steer.outcome") { await this.store.applySteeringOutcome(botId, params); return null; }
    if (method === "run.write") { await new RunJournal(this.store).write(botId, params); return null; }
    if (method === "run.scope.write") { await new RunJournal(this.store).writeScoped(botId, params); return null; }
    if (method === "publish") {
      const input = botPublishSchema.parse(params);
      const message = await this.store.publishBotMessage(botId, input, (blocks, previous) => { if (blocks.some(block => block.type === "card" && block.extra?.widget !== undefined && !previous.some(old => JSON.stringify(old) === JSON.stringify(block)))) this.widgetSettings.assertEnabled(); });
      if (input.runPlanRefresh) return message;
      // A receipt may precede the final run-card publication; settle again here.
      await this.settleDiscussion(() => this.groupDiscussions.published(botId, message));
      this.trackTask(this.crossHostGroups.onBotMessagePublished(botId, message).catch(() => this.options.onWarning?.("cross_host_reply_forward_failed")));
      return message;
    }
    if (method === "teamwork.admitInput") {
      const { messageId, conversationId } = teamworkStopInputSchema.parse(params);
      return this.teamworkStop.admitWorker(botId, messageId, conversationId, async () => {
        if (!socket || this.bots.get(botId)?.ws !== socket || this.stopping) throw new HubError("teamwork_worker_changed", 409);
      });
    }
    if (method === "groupDiscussion.peer.admit") {
      const { messageId, conversationId } = z.object({ messageId: idSchema, conversationId: idSchema }).strict().parse(params);
      return this.groupDiscussionPeer.mayStart(botId, messageId, conversationId);
    }
    if (method === "fetch") return this.store.messageForBot(botId, z.object({ messageId: idSchema }).parse(params).messageId);
    if (method === "conversation") return this.store.conversationForBot(botId, z.object({ conversationId: idSchema }).parse(params).conversationId);
    if (method === "delivery.defer") {
      const input = deferredDeliverySchema.parse(params);
      const connection = this.bots.get(botId);
      if (!connection?.deferredDeliveries || connection.ws !== socket) throw new HubError("bot_offline", 503);
      if ("wake" in input) {
        if (connection.deferredDeliveries.size) this.scheduleDispatch(botId);
        return null;
      }
      const pending = await this.store.db.serial(() => this.store.db.get(
        "SELECT 1 FROM deliveries d JOIN messages m ON m.id=d.message_id WHERE d.bot_id=? AND d.message_id=? AND m.conversation_id=? AND m.status!='deleted' AND d.status='pending' AND d.dispatched=1",
        [botId, input.messageId, input.conversationId],
      ));
      if (pending && this.bots.get(botId) === connection && !this.stopping) {
        connection.deferredDeliveries.add(input.messageId);
        // A paused Gateway records the proof without causing immediate
        // redelivery. The resume callback or Gateway wake rechecks admission.
        if (!input.admissionPaused) this.scheduleDispatch(botId);
      }
      return null;
    }
    if (method === "ack") {
      const { messageId, turnOutcome } = z.object({
        messageId: idSchema,
        turnOutcome: deliveryTurnOutcomeSchema.optional(),
      }).parse(params);
      await this.store.acknowledgeDelivery(botId, messageId, turnOutcome);
      this.bots.get(botId)?.deferredDeliveries?.delete(messageId);
      await new HubPromptQueue(this.store).settled(botId, messageId);
      await this.agentBuses.settleDelivery(botId, messageId);
      await this.settleDiscussion(() => this.groupDiscussions.settleInput(botId, messageId));
      this.trackTask(this.crossHostGroups.onBotTurnSettled(botId, messageId).catch(() => this.options.onWarning?.("cross_host_reply_forward_failed")));
      this.trackTask(this.groupHandoffs.localTurnSettled(botId, messageId, turnOutcome).catch(() => this.options.onWarning?.("group_handoff_failed")));
      this.scheduleDispatch(botId); return null;
    }
    if (method === "delivery.fail") { const p = z.object({ messageId: idSchema, reason: z.enum(["interrupted", "failed"]) }).parse(params); await this.store.failDelivery(botId, p.messageId, p.reason); this.bots.get(botId)?.deferredDeliveries?.delete(p.messageId); await new HubPromptQueue(this.store).settled(botId, p.messageId); await this.agentBuses.settleDelivery(botId, p.messageId); await this.settleDiscussion(() => this.groupDiscussions.settleInput(botId, p.messageId, p.reason)); this.trackTask(this.crossHostGroups.onBotTurnSettled(botId, p.messageId).catch(() => this.options.onWarning?.("cross_host_reply_forward_failed"))); this.trackTask(this.groupHandoffs.localTurnFailed(botId, p.messageId, p.reason).catch(() => this.options.onWarning?.("group_handoff_failed"))); this.scheduleDispatch(botId); return null; }
    if (method === "agentBus.event") { await this.agentBuses.event(botId, params); return null; }
    if (method === "groupSchedule.fire") return new HubGroupSchedules(this.store).fire(botId, params);
    if (method === "groupDiscussion.report") { if (!await this.groupDiscussionPeer.report(botId, params)) await this.groupDiscussions.report(botId, params); return null; }
    if (method === "groupDiscussion.lateReply") { if (!await this.groupDiscussionPeer.lateReply(botId, params)) await this.groupDiscussions.lateReply(botId, params); return null; }
    if (method === "reaction" || method === "turn.state") { const p = z.object({ conversationId: idSchema, payload: z.json() }).parse(params); await this.store.appendBotEvent(botId, p.conversationId, method, p.payload); return null; }
    if (method === "canvas.agent.status" || method === "canvas.agent.tools") {
      const input = z.object({ conversationId: idSchema, contextMessageId: idSchema }).strict().parse(params);
      const actor = await this.canvasBotActor(botId, input.conversationId, input.contextMessageId, socket);
      return method === "canvas.agent.tools" ? this.canvasAgent.listMcpTools() : this.canvasAgent.statusForConversation(actor);
    }
    if (method === "canvas.agent.call") {
      const input = z.object({
        conversationId: idSchema, contextMessageId: idSchema,
        name: z.string().min(1).max(128), arguments: z.unknown().optional(),
        projectId: z.string().min(1).max(128).optional(),
      }).strict().parse(params);
      const actor = await this.canvasBotActor(botId, input.conversationId, input.contextMessageId, socket);
      return this.canvasAgent.callToolForBot({ actor, name: input.name, args: input.arguments ?? {}, projectId: input.projectId });
    }
    if (method === "plugin.agent.sessions" || method === "plugin.agent.tools") {
      const input = z.object({
        conversationId: idSchema, contextMessageId: idSchema,
        pluginId: pluginAgentIdSchema.optional(),
        tabId: idSchema.optional(),
      }).strict().parse(params);
      const actor = await this.canvasBotActor(botId, input.conversationId, input.contextMessageId, socket);
      return method === "plugin.agent.sessions"
        ? this.pluginAgent.listSessionsForBot(actor)
        : this.pluginAgent.listToolsForBot(actor, { pluginId: input.pluginId, tabId: input.tabId });
    }
    if (method === "plugin.agent.call") {
      const input = z.object({
        conversationId: idSchema, contextMessageId: idSchema,
        tool: z.string().min(1).max(160), arguments: z.unknown().optional(),
        pluginId: pluginAgentIdSchema.optional(),
        tabId: idSchema.optional(),
      }).strict().parse(params);
      const actor = await this.canvasBotActor(botId, input.conversationId, input.contextMessageId, socket);
      return this.pluginAgent.callToolForBot({ actor, tool: input.tool, args: input.arguments ?? {}, pluginId: input.pluginId, tabId: input.tabId });
    }
    throw new HubError("unknown_method");
  }
  /** The committed receipt/publication is already durable. A settlement error
   * must not fail that RPC (and cause a resend); startup reconciliation and
   * the next receipt retry it from durable state. */
  private async settleDiscussion(work: () => Promise<void>): Promise<void> {
    try { await work(); } catch { this.options.onWarning?.("group_discussion_settle_failed"); }
  }
  private json(res: ServerResponse, status: number, value: unknown): void { res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer" }); res.end(JSON.stringify(value)); }
  private respondError(res: ServerResponse, error: unknown): void { if (error instanceof TargetResolutionError) error = new HubError(error.message, 409); if (res.headersSent) { res.destroy(); return; } this.json(res, error instanceof HubError ? error.status : error instanceof z.ZodError ? 400 : 500, { error: error instanceof HubError ? error.code : error instanceof z.ZodError ? "invalid_request" : "internal_error" }); }
  private async body(req: IncomingMessage, limit: number): Promise<Buffer> {
    const chunks: Buffer[] = []; let size = 0;
    for await (const chunk of req) { const data = Buffer.from(chunk); size += data.length; if (size > limit) throw new HubError("body_too_large", 413); chunks.push(data); }
    // Headers may have been authorized minutes before the final body byte.
    await this.requestGuards.get(req)?.();
    return Buffer.concat(chunks);
  }
  private async jsonBody(req: IncomingMessage, limit = MAX_FRAME_BYTES): Promise<unknown> { try { return JSON.parse((await this.body(req, limit)).toString("utf8")); } catch (e) { if (e instanceof HubError) throw e; throw new HubError("invalid_json"); } }
  private networkRate(source: string, operation: "peer" | "enroll" | "bot-message"): void {
    const now = Date.now(), key = `${operation}:${source}`;
    for (const [id, entry] of this.networkSources) if (entry.until <= now) this.networkSources.delete(id);
    if (!this.networkSources.has(key) && this.networkSources.size >= 4096) throw new HubError("rate_limited", 429);
    // All 32 hosts may share one NAT or relay source and poll together every
    // five seconds. Two rounds of burst capacity plus eight requests/second
    // leave room for joins without allowing 600 large parses at once.
    const bucket = this.networkSources.get(key) ?? { remaining: operation === "enroll" ? 60 : 64, updatedAt: now, until: now + 60_000 };
    if (operation !== "enroll") {
      bucket.remaining = Math.min(64, bucket.remaining + Math.max(0, now - bucket.updatedAt) / 125);
      bucket.until = now + 60_000;
    }
    bucket.updatedAt = now; this.networkSources.set(key, bucket);
    if (bucket.remaining < 1) throw new HubError("rate_limited", 429);
    bucket.remaining--;
  }
  private async request(req: IncomingMessage, res: ServerResponse, instanceAllowed: boolean, edgeProxy = false): Promise<void> {
    const source = this.requestSource(req, edgeProxy);
    const url = new URL(req.url ?? "/", this.url); const route = url.pathname;
    const isCanvasAgentBridgeRoute = /^\/api\/canvas-agent\/(?:state|activate|result)$/.test(route);
    const isPluginAgentBridgeRoute = /^\/api\/plugin-agent\/(?:state|activate|result)$/.test(route);
    if (!this.originAllowed(req) || (route.startsWith("/api/canvas-agent/") || route.startsWith("/api/plugin-agent/")) && req.headers.origin === "null") throw new HubError("origin_forbidden", 403);
    if (req.headers.origin) { res.setHeader("Access-Control-Allow-Origin", req.headers.origin); res.setHeader("Vary", "Origin"); }
    res.setHeader("Access-Control-Expose-Headers", "ETag, Content-Range, Accept-Ranges, Date");
    if (req.method === "OPTIONS") { res.writeHead(204, { "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS", "Access-Control-Allow-Headers": "Authorization, Content-Type, Range, If-Range", "Access-Control-Max-Age": "600" }); res.end(); return; }
    // Worker-only, one-use browser downloads must never fall back to HTML when
    // a worker has expired or a browser retries the navigation on the network.
    if (route.startsWith("/__tarocub_download/")) { res.writeHead(204, { "Cache-Control": "no-store" }); res.end(); return; }
    if (isCanvasAgentBridgeRoute) {
      // A source with too many rejected requests is refused before its token is read.
      // Accepted requests are not counted: a canvas may post state many times in a turn.
      this.auth.canvasBridgeRefused(source);
      const caToken = req.headers.authorization?.match(/^CanvasAgent\s+(\S+)$/)?.[1];
      const clientId = url.searchParams.get("clientId") ?? undefined;
      if (!caToken || !clientId) { this.auth.canvasBridgeRejected(source); throw new HubError("canvas_agent_unauthorized", 401); }
      const verifyGrant = async () => {
        try { return await this.canvasAgent.verifyToken(caToken, clientId); }
        catch (error) { this.auth.canvasBridgeRejected(source); throw error; }
      };
      if (route === "/api/canvas-agent/state" && req.method === "POST") {
        const body = z.object({ snapshot: z.unknown().nullable().optional() }).strict().parse(await this.jsonBody(req));
        const grant = await verifyGrant();
        this.canvasAgent.updateState(grant, body.snapshot ?? null);
        this.json(res, 200, { ok: true }); return;
      }
      if (route === "/api/canvas-agent/activate" && req.method === "POST") {
        const grant = await verifyGrant();
        this.canvasAgent.activateClient(grant);
        this.json(res, 200, { ok: true }); return;
      }
      if (route === "/api/canvas-agent/result" && req.method === "POST") {
        const body = await this.jsonBody(req);
        const grant = await verifyGrant();
        const ok = this.canvasAgent.resolveResult(grant, body);
        this.json(res, ok ? 200 : 409, { ok }); return;
      }
      throw new HubError("method_not_allowed", 405);
    }
    if (route === "/api/canvas-agent/mcp" && req.method === "POST") {
      if (!instanceAllowed || !isLoopback(req.socket.remoteAddress ?? "")) {
        throw new HubError("instance_unauthorized", 401);
      }
      const credentials = req.headers.authorization?.match(/^Instance ([A-Za-z0-9_-]+):([A-Za-z0-9_-]{32,256})$/);
      const botId = credentials?.[1];
      const record = botId ? await this.store.db.serial(() => this.store.db.get<{ secret_hash: string }>("SELECT secret_hash FROM bots WHERE id=? AND deleted_at IS NULL", [botId])) : undefined;
      const storedHash = record && /^[0-9a-f]{64}$/i.test(record.secret_hash) ? Buffer.from(record.secret_hash, "hex") : undefined;
      const candidateHash = credentials ? Buffer.from(hashSecret(credentials[2]!), "hex") : undefined;
      if (!storedHash || !candidateHash || !botId || storedHash.length !== 32 || candidateHash.length !== 32 || !timingSafeEqual(storedHash, candidateHash)) {
        throw new HubError("instance_unauthorized", 401);
      }
      const conversationId = typeof req.headers["x-tarobird-conversation-id"] === "string" ? req.headers["x-tarobird-conversation-id"] : "";
      const messageId = idSchema.parse(req.headers["x-tarobird-context-message"]);
      const actor = await this.canvasBotActor(botId, idSchema.parse(conversationId), messageId);
      const replyMcp = await this.canvasAgent.handleMcpRequest({ actor, body: await this.jsonBody(req) });
      this.json(res, replyMcp.status, replyMcp.body); return;
    }
    if (isPluginAgentBridgeRoute) {
      this.auth.pluginBridgeRefused(source);
      const paToken = req.headers.authorization?.match(/^PluginAgent\s+(\S+)$/)?.[1];
      const clientId = url.searchParams.get("clientId") ?? undefined;
      if (!paToken || !clientId) { this.auth.pluginBridgeRejected(source); throw new HubError("plugin_agent_unauthorized", 401); }
      const verifyGrant = async () => {
        try { return await this.pluginAgent.verifyToken(paToken, clientId); }
        catch (error) { this.auth.pluginBridgeRejected(source); throw error; }
      };
      if (route === "/api/plugin-agent/state" && req.method === "POST") {
        const body = z.object({ state: z.unknown().nullable().optional() }).strict().parse(await this.jsonBody(req, 64 * 1024));
        const grant = await verifyGrant();
        this.pluginAgent.updateState(grant, body.state ?? null);
        this.json(res, 200, { ok: true }); return;
      }
      if (route === "/api/plugin-agent/activate" && req.method === "POST") {
        const grant = await verifyGrant();
        this.pluginAgent.activateClient(grant);
        this.json(res, 200, { ok: true }); return;
      }
      if (route === "/api/plugin-agent/result" && req.method === "POST") {
        const body = await this.jsonBody(req, 1024 * 1024);
        const grant = await verifyGrant();
        const ok = this.pluginAgent.resolveResult(grant, body);
        this.json(res, ok ? 200 : 409, { ok }); return;
      }
      throw new HubError("method_not_allowed", 405);
    }
    if (route === "/api/plugin-agent/mcp" && req.method === "POST") {
      if (!instanceAllowed || !isLoopback(req.socket.remoteAddress ?? "")) {
        throw new HubError("instance_unauthorized", 401);
      }
      const credentials = req.headers.authorization?.match(/^Instance ([A-Za-z0-9_-]+):([A-Za-z0-9_-]{32,256})$/);
      const botId = credentials?.[1];
      const record = botId ? await this.store.db.serial(() => this.store.db.get<{ secret_hash: string }>("SELECT secret_hash FROM bots WHERE id=? AND deleted_at IS NULL", [botId])) : undefined;
      const storedHash = record && /^[0-9a-f]{64}$/i.test(record.secret_hash) ? Buffer.from(record.secret_hash, "hex") : undefined;
      const candidateHash = credentials ? Buffer.from(hashSecret(credentials[2]!), "hex") : undefined;
      if (!storedHash || !candidateHash || !botId || storedHash.length !== 32 || candidateHash.length !== 32 || !timingSafeEqual(storedHash, candidateHash)) {
        throw new HubError("instance_unauthorized", 401);
      }
      const conversationId = typeof req.headers["x-tarobird-conversation-id"] === "string" ? req.headers["x-tarobird-conversation-id"] : "";
      const messageId = idSchema.parse(req.headers["x-tarobird-context-message"]);
      const actor = await this.canvasBotActor(botId, idSchema.parse(conversationId), messageId);
      const replyMcp = await this.pluginAgent.handleMcpRequest({ actor, body: await this.jsonBody(req) });
      this.json(res, replyMcp.status, replyMcp.body); return;
    }
    if (route === "/health" && req.method === "GET") { this.json(res, 200, { ok: true, protocol: 1, pairingInvites: 1, publicKey: this.auth.publicKey }); return; }
    if (route === "/api/tls-identity" && req.method === "GET") {
      // The proof is bound to this listener's actual local leaf certificate,
      // including SNI selection. No forwarded header or client-supplied hash is
      // allowed to choose what the Hub signs. It conveys no device authority.
      if (!(req.socket instanceof TLSSocket)) throw new HubError("tls_required", 426);
      const localCertificate = req.socket.getCertificate();
      const certificate = localCertificate && "raw" in localCertificate ? localCertificate.raw : undefined;
      if (!Buffer.isBuffer(certificate) || !certificate.length) throw new HubError("tls_identity_unavailable", 503);
      this.json(res, 200, this.auth.tlsIdentity(url.searchParams.get("nonce") ?? "", certificate, source)); return;
    }
    if (route === "/api/edge-identity" && req.method === "GET") {
      // Edge-terminated HTTPS proofs (e.g. DIY Cloudflare Tunnel) are ONLY
      // issued on the dedicated non-instance loopback edge-proxy listener and
      // ONLY for explicitly authorized origins, preventing remote third-party
      // proxies or misconfigured tunnels pointing at the main listener from
      // obtaining edge proofs.
      if (!edgeProxy || !isLoopback(req.socket.remoteAddress ?? "")) throw new HubError("edge_identity_loopback_only", 403);
      const requestedOrigin = url.searchParams.get("origin") ?? "";
      if (!this.cloudflare.isOriginAllowed(requestedOrigin)) throw new HubError("edge_origin_not_allowed", 403);
      const bearer = req.headers.authorization?.replace(/^Bearer /, "");
      let knownDeviceId = await this.auth.activeSessionDeviceId(bearer);
      if (!knownDeviceId) {
        const candidate = url.searchParams.get("deviceId");
        if (candidate && idSchema.safeParse(candidate).success) {
          const device = await this.store.device(candidate);
          if (device && !device.revoked) knownDeviceId = device.id;
        }
      }
      this.json(res, 200, this.auth.edgeIdentity(url.searchParams.get("nonce") ?? "", requestedOrigin, source, knownDeviceId)); return;
    }
    if (route === "/api/pair" && req.method === "POST") { this.json(res, 201, await this.auth.pairInvited(await this.jsonBody(req, 8192), source)); return; }
    if (route === "/api/bot-messages/challenge" && req.method === "GET") {
      this.networkRate(source, "bot-message");
      const nonce = idSchema.parse(url.searchParams.get("nonce"));
      this.json(res, 200, { publicKey: this.auth.publicKey, signature: this.auth.signBotChallenge(nonce) }); return;
    }
    if (req.headers["x-tarobot-message-passport"]) {
      this.networkRate(source, "bot-message");
      const header = req.headers["x-tarobot-message-passport"];
      if (typeof header !== "string" || header.length > 8192) throw new HubError("bot_message_signature_invalid", 403);
      let raw: unknown;
      try { raw = JSON.parse(Buffer.from(header, "base64url").toString("utf8")); }
      catch { throw new HubError("bot_message_signature_invalid", 403); }
      const { signed } = await this.botMessages.authorizePassport(raw, req.method ?? "", route);
      // 200 KiB of valid text may expand sixfold under JSON escaping. Keep
      // control requests bounded without lowering the existing text contract.
      const limit = req.method === "PUT" && /^\/api\/uploads\/[\w-]+\/\d+$/.test(route) ? CHUNK_BYTES : 2 * MAX_FRAME_BYTES;
      const result = await this.botMessages.receive(signed, req.method ?? "", route, await this.body(req, limit));
      this.json(res, 200, { result, signature: this.auth.signBotReply(signed.passport.nonce, result) }); return;
    }
    if (route === "/api/network/peer" && req.method === "POST") {
      this.networkRate(source, "peer");
      this.json(res, 200, await this.network.peer(await this.jsonBody(req, MAX_NETWORK_BYTES), source)); return;
    }
    if (route === "/api/network/enroll" && req.method === "POST") {
      this.networkRate(source, "enroll");
      this.json(res, 200, await this.network.enroll(await this.jsonBody(req, MAX_NETWORK_BYTES))); return;
    }
    if (route.startsWith("/api/group-mail/")) {
      this.networkRate(source, "bot-message");
      const method = req.method === "POST" ? "POST" : req.method === "GET" ? "GET" : undefined;
      if (!method) throw new HubError("method_not_allowed", 405);
      const rawBuf = method === "POST" ? await this.body(req, MAX_GROUP_MAIL_REQUEST_BYTES) : Buffer.alloc(0);
      const bodyText = rawBuf.toString("utf8");
      const peer = await this.crossHostGroups.verifyPeerRequest(method, route, req.headers, bodyText);
      const parsePeerJson = (): unknown => {
        try { return JSON.parse(bodyText); }
        catch { throw new HubError("invalid_json", 400); }
      };
      if (route === "/api/group-mail/directory" && method === "GET") {
        this.json(res, 200, await this.crossHostGroups.handlePeerDirectory(peer)); return;
      }
      if (route === "/api/group-mail/sessions" && method === "POST") {
        const parsed = z.object({ botId: idSchema, title: z.string().trim().min(1).max(256), requestId: idSchema.optional() }).strict().parse(parsePeerJson());
        this.json(res, 200, await this.crossHostGroups.handlePeerEnsureSession(peer, parsed)); return;
      }
      if (route === "/api/group-mail/task" && method === "POST") {
        const task = z.object({ taskId: z.string().regex(/^gho_[a-f0-9]{32}$/), delivery: z.unknown() }).strict().parse(parsePeerJson());
        this.json(res, 200, await this.crossHostGroups.handlePeerDeliver(peer, task.delivery, task.taskId)); return;
      }
      if (route === TEAMWORK_PARTICIPANT_ROUTE && method === "POST") {
        this.json(res, 200, await this.teamworkParticipants.receive(peer.publicKey, parsePeerJson())); return;
      }
      if (route === GROUP_DISCUSSION_PEER_FILE_ROUTE && method === "POST") {
        const request = groupDiscussionPeerFileRequestSchema.parse(parsePeerJson());
        const { file, userId } = request.direction === "input"
          ? await this.groupDiscussions.authorizeInputFile(peer.publicKey, request)
          : await this.groupDiscussionPeer.authorizeReplyFile(peer, request);
        this.json(res, 200, await readDiscussionFile(this.attachments, userId, file, request)); return;
      }
      if (route === GROUP_DISCUSSION_PEER_ROUTE && method === "POST") {
        this.json(res, 200, await this.groupDiscussionPeer.handle(peer, parsePeerJson())); return;
      }
      if (route === GROUP_DISCUSSION_PEER_LATE_REPLY_ROUTE && method === "POST") {
        await this.groupDiscussions.receivePeerLateReply(peer.publicKey, groupDiscussionPeerLateReplySchema.parse(parsePeerJson()));
        this.json(res, 200, { ok: true }); return;
      }
      if (route === "/api/group-mail/deliver" && method === "POST") {
        this.json(res, 200, await this.crossHostGroups.handlePeerDeliver(peer, parsePeerJson())); return;
      }
      // A cross-Host member's live turn assigns through its own Host.
      if (route === GROUP_MAIL_ASSIGN_ROUTE && method === "POST") {
        this.json(res, 200, await this.groupAssign.assignFromPeer(peer, parsePeerJson())); return;
      }
      if (route === "/api/group-mail/reply" && method === "POST") {
        this.json(res, 200, await this.crossHostGroups.handlePeerReply(peer, parsePeerJson())); return;
      }
      const statusRoute = route.match(/^\/api\/group-mail\/status\/([A-Za-z0-9_-]+)$/);
      if (statusRoute && method === "GET") {
        this.json(res, 200, await this.crossHostGroups.handlePeerStatus(peer, statusRoute[1]!)); return;
      }
      throw new HubError("not_found", 404);
    }
    if (route.startsWith("/api/instance/")) { if (!instanceAllowed) throw new HubError("instance_unauthorized", 401); await this.instanceHttp(req, res, route); return; }
    if ((route === "/api/bot-messages/grant" || route === "/api/bot-messages/local") && (!instanceAllowed || !isLoopback(req.socket.remoteAddress ?? ""))) {
      throw new HubError("local_controller_required", 403);
    }
    if (!route.startsWith("/api/")) { await this.staticFile(route, req, res); return; }
    const token = req.headers.authorization?.replace(/^Bearer /, "");
    const session = await this.auth.authorize(token, source);
    const userId = session.userId;
    let ownerRequired = false;
    let messageControllerRequired = false;
    const validateInQueue = async () => {
      await this.auth.validateSessionInTransaction(session);
      if (ownerRequired) await this.store.requireOwner(userId);
      if (messageControllerRequired && !(await this.auth.localDesktopControllersInTransaction()).has(session.deviceId)) throw new HubError("local_controller_required", 403);
    };
    const validate = () => this.store.db.serial(validateInQueue);
    const serial = <T>(operation: () => Promise<T>) => this.store.db.serial(async () => { await validateInQueue(); return operation(); });
    const transaction = <T>(operation: () => Promise<T>) => this.store.db.transaction(async () => { await validateInQueue(); return operation(); });
    const requireOwner = async () => { ownerRequired = true; await validate(); };
    const reply = async (status: number, value: unknown) => { await validate(); this.json(res, status, value); };
    this.requestGuards.set(req, validate);
    try {
      const hostCopy = route.match(/^\/api\/conversations\/([A-Za-z0-9_-]{1,128})\/workbench-copies(?:\/([A-Za-z0-9_-]{1,128}))?$/);
      if (hostCopy) {
        const copies = new WorkbenchHostCopies(this.store, userId, hostCopy[1]!);
        const id = hostCopy[2];
        if (req.method === "GET") {
          await serial(async () => {
            const result = id ? await copies.read(id) : await copies.list();
            if (!result) throw new HubError("workbench_host_copy_missing", 404);
            this.json(res, 200, result);
          });
          return;
        }
        if (req.method === "PUT" && id) {
          await serial(() => this.store.requireMember(userId, hostCopy[1]!));
          const input = workbenchHostCopyWriteSchema.parse(await this.jsonBody(req, WORKBENCH_HOST_COPY_BODY_BYTES));
          await reply(200, await transaction(() => copies.write(id, input))); return;
        }
        if (req.method === "DELETE" && id) {
          const { expectedRevision } = workbenchHostCopyDeleteSchema.parse(await this.jsonBody(req, 1024));
          await transaction(() => copies.delete(id, expectedRevision));
          await reply(200, { deleted: true }); return;
        }
        throw new HubError("method_not_allowed", 405);
      }
      if (route === "/api/plugins/local-file-proof") {
        if (req.method !== "POST") throw new HubError("method_not_allowed", 405);
        await requireOwner();
        const { manifestJson, signature } = localPluginProofSchema.parse(await this.jsonBody(req, 512 * 1024));
        const manifestSha256 = await this.officialPluginCatalog.verifyFileManifest(manifestJson, signature);
        await reply(200, { manifestSha256 }); return;
      }
      if (route === "/api/plugins/official-catalog") {
        if (req.method !== "GET") throw new HubError("method_not_allowed", 405);
        await requireOwner();
        const refreshParam = url.searchParams.get("refresh");
        if ([...url.searchParams.keys()].some((key) => key !== "refresh") || (refreshParam !== null && refreshParam !== "0" && refreshParam !== "1")) {
          throw new HubError("invalid_query", 400);
        }
        const result = await this.officialPluginCatalog.getCatalog({ refresh: refreshParam !== "0" });
        await reply(200, result); return;
      }
      if (route.startsWith("/api/plugins/artifacts/")) {
        const artifactMatch = route.match(/^\/api\/plugins\/artifacts\/([a-z0-9][a-z0-9._-]{1,78}[a-z0-9])\/([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)\/bundle\.html$/);
        if (req.method !== "GET" || !artifactMatch) throw new HubError("not_found", 404);
        let expectedSha256: string | undefined;
        if (url.search) {
          const entries = [...url.searchParams.entries()];
          if (entries.length !== 1 || entries[0]![0] !== "sha256" || !/^[a-f0-9]{64}$/i.test(entries[0]![1])) {
            throw new HubError("not_found", 404);
          }
          expectedSha256 = entries[0]![1].toLowerCase();
        }
        await requireOwner();
        const data = await this.officialPluginCatalog.readArtifact(artifactMatch[1]!, artifactMatch[2]!, expectedSha256);
        await validate();
        res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Content-Disposition": 'attachment; filename="bundle.html"',
          "Content-Length": data.byteLength, "Content-Security-Policy": "default-src 'none'; sandbox",
          "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
        res.end(data); return;
      }
      const quotaRoute = route.match(/^\/api\/engine-quotas(?:\/([A-Za-z0-9_-]+))?$/);
      if (quotaRoute && req.method === "GET") {
        await requireOwner();
        const url = new URL(req.url ?? "/", "http://hub"), refresh = url.searchParams.get("refresh") === "1", revision = url.searchParams.get("revision") ?? undefined, includeCurrencyBalances = url.searchParams.get("balances") === "currency";
        const includeOmp = url.searchParams.get("includeOmp") === "1";
        const includeOpenCode = url.searchParams.get("includeOpenCode") === "1";
        if (revision && (revision.length > 128 || !/^[a-zA-Z0-9_.:-]+$/.test(revision)) || refresh && !quotaRoute[1]) throw new HubError("quota_request_invalid", 400);
        const quotas = hubEngineQuotas({ bots: () => this.store.bots(userId), validate, includeOmp, includeOpenCode,
          connection: id => { const connection = this.bots.get(id); return connection ? { key: connection, supported: connection.engineQuota, ready: connection.ready } : undefined; },
          call: (id, request) => this.callBot(id, "quota.get", request, request.refresh ? ENGINE_QUOTA_HUB_REFRESH_MS : 2_500),
          proofStore: this.quotaAccountProofs,
          accountProof: async (id, expectedRevision) => {
            const conn = this.bots.get(id);
            if (!conn?.ready || !conn.engineQuotaAccountMatch) return undefined;
            try {
              const raw = await this.callBot(id, "quota.accountProof", { scopeId: id, expectedRevision }, 2_000);
              const parsed = quotaAccountProofReplySchema.safeParse(raw);
              return parsed.success && parsed.data.scopeId === id && parsed.data.revision === expectedRevision ? parsed.data.accountKey : undefined;
            } catch {
              return undefined;
            }
          },
        });
        await reply(200, quotaRoute[1] ? await quotas.scope(quotaRoute[1], refresh, revision, { includeCurrencyBalances }) : await quotas.directory({ includeCurrencyBalances })); return;
      }
      if (route === "/api/workbench/admit" && req.method === "POST") {
        const input = z.object({ dispatchId: idSchema }).strict().parse(await this.jsonBody(req, 2048));
        await reply(200, await this.workbench.admit(session, input.dispatchId)); return;
      }
      if (route === "/api/canvas-agent/token" && req.method === "POST") {
        await requireOwner();
        const input = canvasAgentTokenRequestSchema.parse(await this.jsonBody(req, 2048));
        const issued = await this.canvasAgent.issueToken({
          userId,
          deviceId: session.deviceId,
          conversationId: input.conversationId,
          windowId: input.windowId,
          tabId: input.tabId,
          clientId: input.clientId,
        }, validateInQueue, input.renewToken);
        await reply(200, issued); return;
      }
      if (route === "/api/canvas-agent/revoke" && req.method === "POST") {
        const input = z.object({ conversationId: idSchema.optional(), clientId: idSchema.optional(), token: z.string().min(1).max(256).optional() }).strict().parse(await this.jsonBody(req, 2048));
        await serial(async () => this.canvasAgent.revoke({ userId, deviceId: session.deviceId, ...input }));
        await reply(200, { ok: true }); return;
      }
      if (route === "/api/plugin-agent/token" && req.method === "POST") {
        const input = pluginAgentTokenRequestSchema.parse(await this.jsonBody(req, 512 * 1024));
        const issued = await this.pluginAgent.issueToken({
          userId,
          deviceId: session.deviceId,
          conversationId: input.conversationId,
          windowId: input.windowId,
          tabId: input.tabId,
          pluginId: input.pluginId,
          ...(input.pluginTitle ? { pluginTitle: input.pluginTitle } : {}),
          clientId: input.clientId,
          tools: input.tools,
          ...(input.state !== undefined ? { state: input.state } : {}),
        }, validateInQueue, input.renewToken);
        await reply(200, issued); return;
      }
      if (route === "/api/plugin-agent/revoke" && req.method === "POST") {
        const input = z.object({ conversationId: idSchema.optional(), pluginId: pluginAgentIdSchema.optional(), clientId: idSchema.optional(), token: z.string().min(1).max(256).optional() }).strict().parse(await this.jsonBody(req, 2048));
        await serial(async () => this.pluginAgent.revoke({ userId, deviceId: session.deviceId, ...input }));
        await reply(200, { ok: true }); return;
      }
      const workbenchRoute = route.match(/^\/api\/conversations\/([A-Za-z0-9_-]+)\/workbench\/(targets|commands|context)$/);
      if (workbenchRoute) {
        const conversationId = workbenchRoute[1]!, actor: WorkbenchActor = { userId, conversationId, validate, actor: {kind:"user",id:userId,name:(await this.store.user(userId))?.name ?? userId} };
        if (workbenchRoute[2] === "targets" && req.method === "GET") { await reply(200, await this.workbench.list(actor)); return; }
        if (workbenchRoute[2] === "context" && req.method === "POST") {
          const input = z.object({ contextMessageId: idSchema }).strict().parse(await this.jsonBody(req, 2048));
          await reply(200, await this.workbench.contextForMessage(userId, input.contextMessageId, conversationId) ?? null); return;
        }
        if (workbenchRoute[2] === "commands" && req.method === "POST") {
          const request = workbenchRequestSchema.parse(await this.jsonBody(req));
          if (request.contextMessageId) actor.context = await this.workbench.contextForMessage(userId, request.contextMessageId, conversationId);
          await reply(200, await this.workbench.request(actor, request)); return;
        }
        throw new HubError("method_not_allowed", 405);
      }
      if (route === "/api/settings/backups" && ["GET", "PUT"].includes(req.method ?? "")) {
        await requireOwner();
        const view = req.method === "PUT"
          ? await updateBackupSettings(this.store, this.options.stateDir, backupSettingsUpdateSchema.parse(await this.jsonBody(req, 4096)), session.deviceId, validateInQueue)
          : await serial(() => readBackupSettings(this.store.db, idSchema.optional().parse(url.searchParams.get("requestId") ?? undefined)));
        await reply(200, { ...view, snapshots: await automaticBackupSummary(this.options.stateDir) }); return;
      }
      if (route === "/api/settings/engines/updates" && req.method === "GET") {
        await requireOwner();
        const refresh = url.searchParams.get("refresh") === "1";
        // The original v1 response is strict. Old clients and the CLI never see install fields.
        const result = url.searchParams.get("actions") === "1"
          ? await this.cliInstaller.list(refresh) : await this.cliUpdates.check(refresh);
        await reply(200, result); return;
      }
      if (route === "/api/settings/engines/updates/install" && req.method === "POST") {
        await requireOwner();
        const request = cliInstallRequestSchema.parse(await this.jsonBody(req, 2048));
        const result = await this.cliInstaller.install(request, requireOwner);
        this.botManager?.checkCliUpdates();
        await reply(200, result); return;
      }
      if (route === "/api/settings/engines" && ["GET", "PUT"].includes(req.method ?? "")) {
        await requireOwner();
        let view;
        if (req.method === "PUT") {
          const command = engineSettingsUpdateSchema.parse(await this.jsonBody(req, 8192));
          view = await this.engineSettings.update(command, operation => serial(async () => {
            await this.store.requireOwner(userId);
            await operation();
            // Executable paths are private host diagnostics, never audit payloads.
            await this.store.db.run("INSERT INTO audit_log(at,actor,kind,detail_json) VALUES(?,?,?,?)", [Date.now(), session.deviceId, "engines.settings-updated", JSON.stringify({ engine: command.engine, manual: command.path !== null, requestId: command.requestId })]);
          }));
        } else {
          await this.engineSettings.refresh();
          view = await this.engineSettings.statusAsync(
            idSchema.optional().parse(url.searchParams.get("requestId") ?? undefined),
            // refresh() above already force-read the registry PATH; discovery reuses it.
            { forceRefresh: url.searchParams.get("refresh") === "1", registryRefreshed: true },
          );
        }
        // Existing clients validate a closed engine enum (five pre-Pi, six in v1.6.0, seven before OpenCode).
        // Gate Pi on includePi=1, omp on includeOmp=1, and OpenCode on includeOpenCode=1 so older clients stay compatible.
        const includePi = url.searchParams.get("includePi") === "1";
        const includeOmp = url.searchParams.get("includeOmp") === "1";
        const includeOpenCode = url.searchParams.get("includeOpenCode") === "1";
        await reply(200, { ...view, engines: view.engines.filter(engine => (engine.id !== "pi" || includePi) && (engine.id !== "omp" || includeOmp) && (engine.id !== "opencode" || includeOpenCode)) }); return;
      }
      if (route === "/api/settings/custom-agents" && ["GET", "PUT", "POST"].includes(req.method ?? "")) {
        await requireOwner();
        if (req.method === "PUT" || req.method === "POST") {
          const command = customAgentSaveInputSchema.parse(await this.jsonBody(req, 16_384));
          const { state, probe } = await this.customAgents.save(command, req.method === "POST" ? "create" : "save");
          await serial(async () => {
            await this.store.db.run("INSERT INTO audit_log(at,actor,kind,detail_json) VALUES(?,?,?,?)", [
              Date.now(), session.deviceId, "custom_agents.saved",
              JSON.stringify({ requestId: command.requestId, id: command.agent.id, name: command.agent.name }),
            ]);
          });
          await reply(200, { ...state, probe });
        } else {
          const requestId = idSchema.optional().parse(url.searchParams.get("requestId") ?? undefined);
          await reply(200, this.customAgents.list(requestId));
        }
        return;
      }
      if (route === "/api/settings/custom-agents/test" && req.method === "POST") {
        await requireOwner();
        const input = customAgentProbeInputSchema.parse(await this.jsonBody(req, 16_384));
        const probe = await this.customAgents.test(input);
        await reply(200, probe);
        return;
      }
      const deleteCustomAgentRoute = route.match(/^\/api\/settings\/custom-agents\/([a-z0-9][a-z0-9_-]{0,47})$/);
      if (deleteCustomAgentRoute && req.method === "DELETE") {
        await requireOwner();
        const agentId = deleteCustomAgentRoute[1]!;
        const input = customAgentDeleteInputSchema.parse(await this.jsonBody(req, 4096));
        const state = await this.customAgents.remove(agentId, input);
        await serial(async () => {
          await this.store.db.run("INSERT INTO audit_log(at,actor,kind,detail_json) VALUES(?,?,?,?)", [
            Date.now(), session.deviceId, "custom_agents.deleted",
            JSON.stringify({ requestId: input.requestId, id: agentId }),
          ]);
        });
        await reply(200, state);
        return;
      }
      if (route === "/api/settings/widgets" && ["GET", "PUT"].includes(req.method ?? "")) {
        await requireOwner();
        let view;
        if (req.method === "PUT") {
          const command = widgetSettingsUpdateSchema.parse(await this.jsonBody(req, 4096));
          view = await this.widgetSettings.update(command, operation => serial(async () => {
            await operation();
            await this.store.db.run("INSERT INTO audit_log(at,actor,kind,detail_json) VALUES(?,?,?,?)", [Date.now(), session.deviceId, "widgets.settings-updated", JSON.stringify(command)]);
          }));
        } else {
          const requestId = idSchema.optional().parse(url.searchParams.get("requestId") ?? undefined);
          view = this.widgetSettings.status(requestId);
        }
        view.workersNeedingUpdate = (await this.store.bots(userId)).filter(bot => { const worker = this.bots.get(bot.id); return worker && !worker.widgetPolicy; }).map(({ id, name }) => ({ id, name }));
        await reply(200, view); return;
      }
      if (route === "/api/integrations/voice" && ["GET", "PUT"].includes(req.method ?? "")) {
        await requireOwner();
        try {
          let view: VoiceSettingsState;
          if (req.method === "PUT") {
            const command = voiceSettingsUpdateSchema.parse(await this.jsonBody(req, 4096));
            view = await this.voiceSettings.update(command, session.deviceId, validate, operation => serial(async () => {
              await operation();
              await this.store.db.run("INSERT INTO audit_log(at,actor,kind,detail_json) VALUES(?,?,?,?)", [Date.now(), session.deviceId, "voice.settings-updated", JSON.stringify({ requestId: command.requestId, mode: command.mode, thresholdSeconds: command.thresholdSeconds, adapterId: command.adapterId })]);
            }));
          } else {
            const requestId = url.searchParams.get("requestId");
            if (requestId && !/^[A-Za-z0-9_-]{1,128}$/.test(requestId)) throw new HubError("invalid_request", 400);
            view = await this.voiceSettings.status(requestId ?? undefined);
          }
          const bots = await this.store.bots(userId);
          view.workersNeedingUpdate = bots.filter(bot => { const worker = this.bots.get(bot.id); return worker && !worker.voicePolicy; }).map(({ id, name }) => ({ id, name }));
          await reply(200, view); return;
        } catch (error) { if (error instanceof VoiceSettingsError) throw new HubError(error.code, error.status); throw error; }
      }
      // `includeWindows=1`: this client can read a Windows desktop. Older ones parse the reply strictly as a Mac's.
      // `includeUdpStatus=1`: this client can read `udpStatus` and `policy.udpBoost`. Older ones parse the reply strictly.
      const screenViewer = {
        rtcHd: url.searchParams.get("screenRtcHd") === "1",
        rtcH264: url.searchParams.get("screenRtcH264") === "1",
        localCursor: url.searchParams.get("screenCursor") === "1",
        rtcInput: url.searchParams.get("screenRtcInput") === "1",
        rtcHandover: url.searchParams.get("screenRtcHandover") === "1",
        rtcAudio: url.searchParams.get("screenRtcAudio") === "1",
        audio: url.searchParams.get("includeAudio") === "1",
        windows: url.searchParams.get("includeWindows") === "1",
        linux: url.searchParams.get("includeLinux") === "1",
        udpStatus: url.searchParams.get("includeUdpStatus") === "1",
        udpRelaySelection: url.searchParams.get("includeScreenUdpRoute") === "1",
        rtc: url.searchParams.get("screenRtc") === "1",
        rtcRelayFirst: url.searchParams.get("screenRtcRelayFirst") === "1",
        relayId: /^relay:([^:]+):/.exec(source)?.[1],
        route: this.screenRouteFromSource(source),
      };
      if (route === "/api/screens/status" && req.method === "GET") { await reply(200, await this.remoteScreen.status(session, screenViewer)); return; }
      if (route === "/api/screens/configure" && req.method === "POST") {
        const { command, proof } = signedScreenConfigureSchema.parse(await this.jsonBody(req, SCREEN_MAX_CONTROL_BYTES));
        await reply(200, await this.remoteScreen.configure(session, command, proof, screenViewer)); return;
      }
      if (route === "/api/screens/sessions" && req.method === "POST") { await reply(201, await this.remoteScreen.open(session, await this.jsonBody(req, SCREEN_MAX_CONTROL_BYTES), screenViewer)); return; }
      if (route === "/api/screens/rtc" && req.method === "POST") { await reply(200, await this.remoteScreen.rtcRequest(session, await this.jsonBody(req, SCREEN_MAX_CONTROL_BYTES))); return; }
      if (route === "/api/screens/stop" && req.method === "POST") { const input = screenStopSchema.parse(await this.jsonBody(req, 4096)); await this.remoteScreen.stop(session, input.sessionId); await reply(200, { ok: true }); return; }
      if (route === "/api/integrations/asr" && req.method === "GET") {
        await requireOwner(); await reply(200, await this.asrSetup.status(undefined, { force: url.searchParams.get("refresh") === "1" })); return;
      }
      if (route === "/api/integrations/asr/install" && req.method === "POST") {
        await requireOwner(); const command = asrInstallSchema.parse(await this.jsonBody(req, 4096));
        const job = await this.asrSetup.start(command, () => serial(async () => {
          await this.store.db.run("INSERT INTO audit_log(at,actor,kind,detail_json) VALUES(?,?,?,?)", [Date.now(), session.deviceId, "asr.install-requested", JSON.stringify(command)]);
        }), validate).catch(error => { if (error instanceof AsrSetupError) throw new HubError(error.code, error.status); throw error; });
        await reply(202, job); return;
      }
      const recordedChangesRoute = route.match(/^\/api\/messages\/([A-Za-z0-9_-]+)\/changes(\/file)?$/);
      if (recordedChangesRoute && req.method === "GET") {
        await requireOwner();
        if ([...url.searchParams.keys()].length !== new Set(url.searchParams.keys()).size) throw new HubError("invalid_request", 400);
        const query = (recordedChangesRoute[2] ? runChangeFileQuerySchema : runChangesQuerySchema).parse(Object.fromEntries(url.searchParams));
        const controller = new AbortController(); this.downloads.set(controller, session);
        const cancel = () => controller.abort(); res.once("close", cancel); if (res.destroyed) cancel();
        try {
          const result = await this.runChanges.read(userId, recordedChangesRoute[1]!, query, controller.signal, validate);
          // Scope/deletion/session checks and publication share one DB queue
          // slot: a revoke/delete queued during rendering wins before response.
          await serial(async () => {
            await this.store.requireMember(userId, query.conversationId);
            const visible = await this.store.db.get("SELECT 1 FROM messages WHERE id=? AND author_id=? AND author_type='bot' AND conversation_id=? AND status!='deleted' AND NOT EXISTS(SELECT 1 FROM message_deletions d WHERE d.message_id=messages.id AND d.user_id=?)", [recordedChangesRoute[1]!, query.botId, query.conversationId, userId]);
            if (!visible) throw new HubError("message_not_found", 404);
            if (controller.signal.aborted) throw new HubError("request_aborted", 499);
            this.json(res, 200, result);
          });
        }
        finally { res.off("close", cancel); this.downloads.delete(controller); }
        return;
      }
      const changesRoute = route.match(/^\/api\/conversations\/([A-Za-z0-9_-]+)\/changes(\/file)?$/);
      if (changesRoute && req.method === "GET") {
        await requireOwner();
        if ([...url.searchParams.keys()].length !== new Set(url.searchParams.keys()).size) throw new HubError("invalid_request", 400);
        const fileQuery = changesRoute[2] ? workspaceFileDiffQuerySchema.parse(Object.fromEntries(url.searchParams)) : undefined;
        const query = fileQuery ?? workspaceChangesQuerySchema.parse(Object.fromEntries(url.searchParams));
        const scope = { conversationId: changesRoute[1]!, botId: query.botId };
        const authorize = () => serial(async () => { await this.store.requireMember(userId, scope.conversationId); await this.store.requireBot(scope.botId, scope.conversationId); });
        await authorize();
        const controller = new AbortController(); this.downloads.set(controller, session);
        const cancel = () => controller.abort(new HubError("request_aborted", 499));
        res.once("close", cancel); if (res.destroyed) cancel();
        try {
          const result = fileQuery
            ? await this.workspaceDiff.file(scope, fileQuery.path, fileQuery.preview === "1", controller.signal, authorize)
            : await this.workspaceDiff.list(scope, controller.signal, authorize);
          await authorize(); await reply(200, result);
        } finally { res.off("close", cancel); this.downloads.delete(controller); }
        return;
      }
      const workspaceFilesRoute = route.match(/^\/api\/conversations\/([A-Za-z0-9_-]+)\/workspace-files\/(tree|preview|download)$/);
      if (workspaceFilesRoute && req.method === "GET") {
        await requireOwner();
        if ([...url.searchParams.keys()].length !== new Set(url.searchParams.keys()).size) throw new HubError("invalid_request", 400);
        const mode = workspaceFilesRoute[2]!;
        const treeQuery = mode === "tree" ? workspaceTreeQuerySchema.parse(Object.fromEntries(url.searchParams)) : undefined;
        const previewQuery = mode === "preview" ? workspacePreviewQuerySchema.parse(Object.fromEntries(url.searchParams)) : undefined;
        const downloadQuery = mode === "download" ? workspaceDownloadQuerySchema.parse(Object.fromEntries(url.searchParams)) : undefined;
        const botId = (treeQuery ?? previewQuery ?? downloadQuery)!.botId;
        const scope = { conversationId: workspaceFilesRoute[1]!, botId };
        const authorize = () => serial(async () => { await this.store.requireMember(userId, scope.conversationId); await this.store.requireBot(scope.botId, scope.conversationId); });
        await authorize();
        const controller = new AbortController(); this.downloads.set(controller, session);
        const cancel = () => controller.abort(new HubError("request_aborted", 499));
        res.once("close", cancel); if (res.destroyed) cancel();
        try {
          if (downloadQuery) {
            const download = await this.workspaceFiles.openDownload(scope, downloadQuery.path, downloadQuery.reveal === "1", controller.signal, authorize, this.options.maxFileBytes);
            try {
              await authorize();
              controller.signal.throwIfAborted();
              const encodedName = encodeURIComponent(download.name).replace(/['()*]/g, character => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
              const writeDownloadHeaders = () => {
                if (res.headersSent) return;
                res.writeHead(200, {
                  "Content-Type": download.mime,
                  "Content-Length": String(download.size),
                  "Content-Disposition": `attachment; filename*=UTF-8''${encodedName}`,
                  "X-Content-Type-Options": "nosniff",
                  "Cache-Control": "private, no-store",
                  "Content-Security-Policy": "default-src 'none'; sandbox",
                });
              };
              if (download.size === 0) {
                await download.verifyUnchanged();
                await authorize();
                controller.signal.throwIfAborted();
                writeDownloadHeaders();
                res.end();
              } else {
                let sent = 0;
                while (sent < download.size) {
                  controller.signal.throwIfAborted();
                  const remaining = download.size - sent;
                  const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, remaining));
                  const { bytesRead } = await download.handle.read(chunk, 0, chunk.length, sent);
                  controller.signal.throwIfAborted();
                  if (bytesRead <= 0) throw new HubError("workspace_files_changed_during_read", 409);
                  const slice = bytesRead === chunk.length ? chunk : chunk.subarray(0, bytesRead);
                  sent += bytesRead;
                  // Re-verify file identity/mtime, authorization, and cancellation before
                  // transmitting the final chunk so revocation or mid-read changes never
                  // deliver a full-length body.
                  if (sent === download.size) {
                    await download.verifyUnchanged();
                    await authorize();
                    controller.signal.throwIfAborted();
                  }
                  writeDownloadHeaders();
                  if (!res.write(slice)) {
                    await new Promise<void>((resolve, reject) => {
                      const onDrain = () => { cleanup(); resolve(); };
                      const onAbort = () => { cleanup(); reject(controller.signal.reason ?? new HubError("request_aborted", 499)); };
                      const cleanup = () => { res.off("drain", onDrain); controller.signal.removeEventListener("abort", onAbort); };
                      res.once("drain", onDrain);
                      controller.signal.addEventListener("abort", onAbort, { once: true });
                      if (controller.signal.aborted) onAbort();
                    });
                  }
                }
                controller.signal.throwIfAborted();
                res.end();
              }
            } catch (error) {
              if (res.headersSent) res.destroy();
              throw controller.signal.aborted ? controller.signal.reason : error;
            } finally {
              await download.handle.close().catch(() => undefined);
            }
          } else {
            const result = treeQuery
              ? await this.workspaceFiles.list(scope, treeQuery.path, controller.signal, authorize, { includeChanges: treeQuery.changes !== "0", displayPath: treeQuery.display === "1" })
              : await this.workspaceFiles.preview(scope, previewQuery!.path, previewQuery!.reveal === "1", controller.signal, authorize);
            await authorize(); await reply(200, result);
          }
        } finally { res.off("close", cancel); this.downloads.delete(controller); }
        return;
      }
      if (route === "/api/bot-messages/grants" && (req.method === "GET" || req.method === "POST")) {
        await requireOwner();
        if (req.method === "GET") await reply(200, await this.botMessages.readGrants(userId, validateInQueue));
        else {
          const input = z.object({ command: z.record(z.string(), z.unknown()), proof: deviceActionProofSchema }).strict().parse(await this.jsonBody(req));
          await reply(200, await this.botMessages.updateGrants(userId, session.deviceId, input.command, validateInQueue,
            () => this.auth.consumeBotMessageGrant(session, hashSecret(networkCanonical(input.command)), input.proof)));
        }
        return;
      }
      // Owner devices sign individual grants or this Host's half of a pair.
      // Same proof domain as the local tab. The legacy loopback
      // CLI route below keeps its own local-controller requirement.
      if (route === "/api/bot-messages/cross-host-grants" && (req.method === "GET" || req.method === "POST")) {
        await requireOwner();
        if (req.method === "GET") await reply(200, await this.botMessages.readCrossHostGrants(userId, validateInQueue));
        else {
          const input = z.object({ command: z.record(z.string(), z.unknown()), proof: deviceActionProofSchema }).strict().parse(await this.jsonBody(req));
          await reply(200, await this.botMessages.updateCrossHostGrants(userId, session.deviceId, input.command, validateInQueue,
            () => this.auth.consumeBotMessageGrant(session, hashSecret(networkCanonical(input.command)), input.proof)));
        }
        return;
      }
      // Receiving owner's switch: may other Bots steer this Bot (issue #62).
      // Owner session + one-use device proof, like grants; Bot instance
      // authorization has no route here.
      if (route === "/api/bot-messages/steering" && (req.method === "GET" || req.method === "POST")) {
        await requireOwner();
        if (req.method === "GET") await reply(200, await this.botMessages.readSteering(userId, z.string().min(1).max(256).parse(url.searchParams.get("botId")), validateInQueue));
        else {
          const input = z.object({ command: botMessageSteeringCommandSchema, proof: deviceActionProofSchema }).strict().parse(await this.jsonBody(req));
          await reply(200, await this.botMessages.setSteering(userId, input.command, validateInQueue,
            () => this.auth.consumeBotMessageGrant(session, botMessageSteeringProofTarget(input.command), input.proof), session.deviceId));
        }
        return;
      }
      if (route === "/api/bot-messages/grant" && req.method === "POST") {
        if (!instanceAllowed || !isLoopback(req.socket.remoteAddress ?? "")) throw new HubError("local_controller_required", 403);
        messageControllerRequired = true; await requireOwner();
        const input = z.object({ command: z.record(z.string(), z.unknown()), proof: deviceActionProofSchema }).strict().parse(await this.jsonBody(req));
        await reply(200, await this.botMessages.grant(input.command, validateInQueue, () => this.auth.consumeBotMessageGrant(session, hashSecret(networkCanonical(input.command)), input.proof), session.deviceId)); return;
      }
      if (route === "/api/bot-messages/local" && req.method === "POST") {
        if (!instanceAllowed || !isLoopback(req.socket.remoteAddress ?? "")) throw new HubError("local_controller_required", 403);
        messageControllerRequired = true; await requireOwner(); const input = botLocalRequestSchema.parse(await this.jsonBody(req, BOT_TRANSFER_BYTES));
        if (!input.sourceBot) throw new HubError("bot_message_source_required", 400);
        await reply(200, await this.botMessages.local(input, input.sourceBot, validateInQueue, true)); return;
      }
      const runRoute = /^\/api\/messages\/([\w-]{1,128})\/run$/.exec(route);
      if (runRoute && req.method === "GET") {
        const after = z.coerce.number().int().min(0).max(2000).parse(url.searchParams.get("after") ?? 0);
        const tail = z.literal("1").optional().parse(url.searchParams.get("tail") ?? undefined) === "1";
        const before = z.coerce.number().int().min(1).max(2001).optional().parse(url.searchParams.get("before") ?? undefined);
        if ((tail && before !== undefined) || ((tail || before !== undefined) && after !== 0)) throw new HubError("invalid_request", 400);
        const query = z.string().max(200).parse(url.searchParams.get("q") ?? "");
        const includeScopes = url.searchParams.get("scopes") === "1";
        await reply(200, await new RunJournal(this.store).read(userId, runRoute[1]!, after, query, includeScopes, { tail, before })); return;
      }
      if (route === HOST_TERMINAL_STATUS_PATH && req.method === "GET") {
        await validate();
        await reply(200, await this.hostTerminal.status(session, url.searchParams.get("includeInterrupt") === "1"));
        return;
      }
      if (route === HOST_TERMINAL_CONFIGURE_PATH && req.method === "POST") {
        await requireOwner();
        const input = z.object({ command: z.unknown(), proof: deviceActionProofSchema.optional() }).strict().parse(await this.jsonBody(req));
        await reply(200, await this.hostTerminal.configure(session, input.command, input.proof));
        return;
      }
      if (route === HOST_TERMINALS_PATH && req.method === "GET") {
        await validate();
        const conversationId = idSchema.parse(url.searchParams.get("conversationId") ?? "");
        await reply(200, { sessions: await this.hostTerminal.list(session, conversationId, url.searchParams.get("includeInterrupt") === "1") });
        return;
      }
      if (route === HOST_TERMINALS_PATH && req.method === "POST") {
        await validate();
        await reply(201, { terminal: await this.hostTerminal.create(session, await this.jsonBody(req), url.searchParams.get("includeInterrupt") === "1") });
        return;
      }
      const termRoute = route.match(/^\/api\/terminals\/([A-Za-z0-9_-]+)(?:\/(output|input|resize))?$/);
      if (termRoute) {
        const termId = termRoute[1]!;
        const sub = termRoute[2];
        await validate();
        if (!sub && req.method === "DELETE") {
          await reply(200, await this.hostTerminal.close(session, termId));
          return;
        }
        if (sub === "output" && req.method === "GET") {
          const after = z.coerce.number().int().min(0).default(0).parse(url.searchParams.get("after") ?? "0");
          const wait = z.coerce.number().int().min(0).max(8000).default(0).parse(url.searchParams.get("wait") ?? "0");
          const controller = new AbortController();
          this.downloads.set(controller, session);
          const cancel = () => controller.abort(new HubError("request_aborted", 499));
          res.once("close", cancel);
          if (res.destroyed) cancel();
          try {
            const output = await this.hostTerminal.readOutput(session, termId, after, wait, controller.signal);
            if (controller.signal.aborted) throw controller.signal.reason instanceof Error ? controller.signal.reason : new HubError("request_aborted", 499);
            await reply(200, output);
          } finally {
            res.off("close", cancel);
            this.downloads.delete(controller);
          }
          return;
        }
        if (sub === "input" && req.method === "POST") {
          await reply(200, await this.hostTerminal.writeInput(session, termId, await this.jsonBody(req, 128 * 1024)));
          return;
        }
        if (sub === "resize" && req.method === "POST") {
          await reply(200, await this.hostTerminal.resize(session, termId, await this.jsonBody(req)));
          return;
        }
      }
      if (route === HOST_RESOURCES_PATH && req.method === "GET") {
        await validate();
        const user = await this.store.user(userId);
        const force = url.searchParams.get("force") === "1";
        const includeMeta = url.searchParams.get("meta") === "1";
        await reply(200, await this.hostResources.snapshot(userId, user?.role === "owner", force, { includeMeta }));
        return;
      }
      if (route === HOST_RESOURCES_STOP_PATH && req.method === "POST") {
        await requireOwner();
        const input = hostResourceStopRequestSchema.parse(await this.jsonBody(req));
        await requireOwner();
        await reply(200, await this.hostResources.stop(userId, input, requireOwner));
        return;
      }
      if (route === "/api/host-profile" && (req.method === "GET" || req.method === "PATCH")) {
        if (req.method === "GET") await reply(200, await this.profile.read(validateInQueue));
        else { await requireOwner(); await reply(200, await this.profile.update(await this.jsonBody(req), validateInQueue)); }
        return;
      }
      if (route === HOST_BALANCE_RESOURCES_PATH && req.method === "GET") {
        const includeMeta = url.searchParams.get("meta") === "1";
        await reply(200, await readHostBalanceResources(this.store, { includeMeta }));
        return;
      }
      if (route === HOST_BALANCE_PREFERENCES_PATH && (req.method === "GET" || req.method === "PUT")) {
        await requireOwner();
        if (req.method === "GET") await reply(200, await this.botMessages.readHostBalancePreferences(userId, validateInQueue));
        else await reply(200, await this.botMessages.updateHostBalancePreferences(userId, session.deviceId, await this.jsonBody(req, 16_384), validateInQueue));
        return;
      }
      if (route === "/api/network" && req.method === "GET") {
        await requireOwner();
        const includeCapabilities = url.searchParams.get("capabilities") === "1";
        const includeHostProfile = url.searchParams.get("profile") === "1";
        await reply(200, await this.network.view(validateInQueue, { includeCapabilities, includeHostProfile })); return;
      }
      if (route === HOST_LAN_SELECTION_PATH && req.method === "POST") {
        await requireOwner();
        const input = managedLanSelectionSchema.parse(await this.jsonBody(req));
        await this.hostRoutes.selectLan(input.route, validateInQueue);
        await reply(200, await this.hostRoutes.view(validateInQueue)); return;
      }
      if (route === HOST_ROUTES_PATH && req.method === "GET") {
        await requireOwner(); await reply(200, await this.hostRoutes.view(validateInQueue)); return;
      }
      if (route === HOST_ROUTE_SELF_CHECK_PATH && req.method === "GET") {
        await requireOwner();
        const targetUrl = url.searchParams.get("url") ?? undefined;
        await reply(200, await this.hostRoutes.selfCheck(validateInQueue, { ...(targetUrl ? { url: targetUrl } : {}) })); return;
      }
      if (route === RELAY_CERT_ALERTS_PATH && req.method === "GET") {
        await requireOwner();
        await reply(200, { alerts: this.relayCertMonitor.activeAlerts() }); return;
      }
      if (route === HOST_CLOUDFLARE_PATH && req.method === "GET") {
        await requireOwner(); await reply(200, await this.cloudflare.view()); return;
      }
      if (route === HOST_CLOUDFLARE_PATH && req.method === "PUT") {
        if (edgeProxy) throw new HubError("local_controller_required", 403);
        messageControllerRequired = true; await requireOwner();
        const input = z.object({ command: cloudflareUpdateSchema, proof: deviceActionProofSchema.optional() }).strict().parse(await this.jsonBody(req, 8192));
        const target = hashSecret(cloudflareUpdateProofText(input.command));
        const view = await this.cloudflare.update(input.command, async () => {
          await this.auth.consumeCloudflareAction(session, target, input.proof);
          await this.store.db.run(
            "INSERT INTO audit_log(at,actor,kind,detail_json) VALUES(?,?,?,?)",
            [Date.now(), session.deviceId, "cloudflare.updated", JSON.stringify({ ...(input.command.mode ? { mode: input.command.mode } : {}), ...(input.command.protocol ? { protocol: input.command.protocol } : {}), ...(input.command.origins ? { originsCount: input.command.origins.length } : {}) })],
          );
        });
        await reply(200, view); return;
      }
      if (route === HOST_CLOUDFLARE_QUICK_PATH && req.method === "POST") {
        if (edgeProxy) throw new HubError("local_controller_required", 403);
        messageControllerRequired = true; await requireOwner();
        const input = z.object({ command: cloudflareQuickActionSchema, proof: deviceActionProofSchema.optional() }).strict().parse(await this.jsonBody(req, 2048));
        const target = hashSecret(cloudflareQuickActionProofText(input.command));
        await this.store.db.transaction(async () => {
          await this.auth.consumeCloudflareAction(session, target, input.proof);
          await this.store.db.run(
            "INSERT INTO audit_log(at,actor,kind,detail_json) VALUES(?,?,?,?)",
            [Date.now(), session.deviceId, input.command.action === "start" ? "cloudflare.quick_started" : "cloudflare.quick_stopped", JSON.stringify({ action: input.command.action, ...(input.command.protocol ? { protocol: input.command.protocol } : {}) })],
          );
        });
        const view = input.command.action === "start" ? await this.cloudflare.startQuickTunnel(input.command.protocol, validate) : await this.cloudflare.stopQuickTunnel();
        await reply(200, view); return;
      }
      if (route === "/api/network/manage" && req.method === "POST") {
        await requireOwner();
        const includeCapabilities = url.searchParams.get("capabilities") === "1";
        // Keep the signed command's original representation for the network
        // layer's canonical-input check; do not normalize nested names/routes.
        const input = z.object({ command: z.unknown(), proof: deviceActionProofSchema.optional() }).strict().parse(await this.jsonBody(req, MAX_NETWORK_BYTES));
        const result = await this.network.command(input.command, session, input.proof, { includeCapabilities });
        const completed = networkCommandSchema.parse(input.command);
        // An active departure intentionally revokes the requesting phone too.
        // Only return its already-authorized, root-verified departure receipt;
        // all other operations still recheck the session before their reply.
        if (completed.operation === "leave" && completed.expectedState === "active" && result.view.sync === "standalone"
          && result.membership?.manifest.id === completed.networkId
          && result.membership.manifest.hosts.some(host => host.publicKey === this.auth.publicKey && host.revoked)) this.json(res, 200, result);
        else await reply(200, result);
        return;
      }
      if (route === "/api/conversations/batch" && req.method === "POST") {
        const result = await new ConversationBatchOperations(this.store).apply(userId, await this.jsonBody(req), validateInQueue);
        for (const conversation of result.conversations) {
          await this.broadcastConversation(conversation, client => client.conversationIds.has(conversation.id));
        }
        if (result.folders) for (const client of this.clients) if (client.session?.userId === userId) this.publishClient(client, { v: 1, type: "conversation-folders.updated", folders: result.folders });
        const visibleConversations = await Promise.all(result.conversations.map(conversation => this.conversationForUser(userId, conversation)));
        await reply(200, { ...result, conversations: visibleConversations });
        return;
      }
      if (route === "/api/conversation-folders" && (req.method === "GET" || req.method === "PATCH")) {
        if (req.method === "GET") await reply(200, await this.conversationFolders.read(userId, validateInQueue));
        else {
          const folders = await this.conversationFolders.change(userId, await this.jsonBody(req), validateInQueue);
          for (const client of this.clients) if (client.session?.userId === userId) this.publishClient(client, { v: 1, type: "conversation-folders.updated", folders });
          await reply(200, folders);
        }
        return;
      }
      if (route === "/api/conversation-pins" && (req.method === "GET" || req.method === "PATCH")) {
        if (req.method === "GET") await reply(200, await this.conversationPins.read(userId, validateInQueue));
        else {
          const result = await this.conversationPins.change(userId, await this.jsonBody(req), validateInQueue);
          if (result.changed) {
            for (const client of this.clients) if (client.session?.userId === userId) this.publishClient(client, { v: 1, type: "conversation-pins.updated", pins: result.state });
          }
          await reply(200, result.state);
        }
        return;
      }
      if (route === "/api/cross-host-folder-order" && (req.method === "GET" || req.method === "PATCH")) {
        if (req.method === "GET") await reply(200, await this.crossHostFolderOrder.read(userId, validateInQueue));
        else {
          const result = await this.crossHostFolderOrder.change(userId, await this.jsonBody(req), validateInQueue);
          if (result.changed) {
            for (const client of this.clients) if (client.session?.userId === userId) this.publishClient(client, { v: 1, type: "cross-host-folder-order.updated", order: result.state });
          }
          await reply(200, result.state);
        }
        return;
      }
      const queueRoute = route.match(/^\/api\/conversations\/([A-Za-z0-9_-]+)\/queue$/);
      if (queueRoute && (req.method === "GET" || req.method === "POST")) {
        const conversationId = queueRoute[1]!;
        const input = req.method === "POST" ? promptQueueMutationSchema.parse(await this.jsonBody(req)) : undefined;
        const botId = input?.botId ?? idSchema.parse(url.searchParams.get("botId"));
        const connection = this.bots.get(botId);
        let flightId: string | undefined;
        const queue = new HubPromptQueue(this.store, undefined, connection?.queueSteer && connection.ready ? async (message, targetId, queueAttemptId) => {
          if (this.bots.get(botId) !== connection || connection.ws.readyState !== WebSocket.OPEN) return { outcome: "rejected", reason: "stale" };
          flightId = message.id;
          this.steersInFlight.set(message.id, { botId, conversationId, connection, calls: 1, begun: false, ended: false });
          let result;
          try {
            result = steerResultSchema.parse(await this.callBot(botId, "steer", { conversationId, userId, requestId: message.clientMsgId,
              queueAttemptId, targetId, text: blocksText(message.blocks) }, STEER_CALL_TIMEOUT_MS));
          } catch { result = { outcome: "unknown", reason: "uncertain" } as const; }
          if (connection.designOpen && result.outcome !== "rejected") {
            const source = "sourceMessageId" in result && result.sourceMessageId;
            for (const parent of source ? [source] : await this.liveRunSources(botId, conversationId)) {
              if (parent !== message.id && await this.liveRunSource(botId, conversationId, parent, connection)) await this.store.bindRunInput(parent, message.id);
            }
          }
          return result;
        } : undefined);
        if (!input) await reply(200, await queue.read(userId, botId, conversationId, validateInQueue));
        else {
          try {
            const result = await queue.mutate(userId, conversationId, input, validateInQueue);
            await reply(200, result);
            if (!flightId) this.trackTask(this.dispatchPending(botId).catch(() => this.options.onWarning?.("queue_dispatch_failed")));
          } finally {
            if (flightId) {
              this.steersInFlight.delete(flightId);
              // The turn may have ended while the promotion held the head.
              this.trackTask(this.dispatchPending(botId).catch(() => this.options.onWarning?.("queue_dispatch_failed")));
            }
          }
        }
        return;
      }
      const sideRoute = route.match(/^\/api\/conversations\/([A-Za-z0-9_-]+)\/side(?:\/([A-Za-z0-9_-]+)(\/stop)?)?$/);
      if (sideRoute && ["GET", "POST", "DELETE"].includes(req.method ?? "")) {
        const conversationId = sideRoute[1]!, sideId = sideRoute[2];
        let botId: string, method: string, input: { sideId?: string; requestId?: string; text?: string; revision?: number; attachments?: string[]; withAttachments?: boolean; withAudio?: boolean; withTools?: boolean; withDelivery?: boolean; delivery?: true; tools?: "inherited" } = {};
        if (!sideId && req.method === "POST") { const parsed = sideOpenSchema.parse(await this.jsonBody(req, 4096)); botId = parsed.botId; input = { requestId: parsed.requestId, ...(parsed.tools ? { tools: parsed.tools } : {}), ...(parsed.delivery ? { delivery: true } : {}) }; method = "side.open"; }
        else if (sideId && !sideRoute[3] && req.method === "POST") { const parsed = sideAskSchema.parse(await this.jsonBody(req, 80_000)); botId = parsed.botId; input = { sideId, requestId: parsed.requestId, text: parsed.text, ...(parsed.attachments ? { attachments: parsed.attachments } : {}) }; method = "side.ask"; }
        else if (sideId && sideRoute[3] && req.method === "POST") { botId = z.object({ botId: idSchema }).strict().parse(await this.jsonBody(req, 4096)).botId; input = { sideId }; method = "side.stop"; }
        else if (!sideRoute[3] && (req.method === "GET" || sideId && req.method === "DELETE")) {
          botId = idSchema.parse(url.searchParams.get("botId")); method = req.method === "DELETE" ? "side.close" : sideId ? "side.read" : "side.status";
          if (sideId) input = { sideId, ...(url.searchParams.has("revision") && req.method === "GET" ? { revision: z.coerce.number().int().nonnegative().parse(url.searchParams.get("revision")) } : {}) };
          // Attachment capability is opt-in so older strict clients keep their reply shape;
          // audio (Gateway ASR) is a further opt-in within it.
          else input = { ...(url.searchParams.get("attachments") === "1" ? { withAttachments: true, ...(url.searchParams.get("audio") === "1" ? { withAudio: true } : {}) } : {}), ...(url.searchParams.get("tools") === "1" ? { withTools: true } : {}), ...(url.searchParams.get("delivery") === "1" ? { withDelivery: true } : {}) };
        } else throw new HubError("not_found", 404);
        await reply(200, await this.sideSessions.request(session, conversationId, botId, method, input)); return;
      }
      const inputRoute = route.match(/^\/api\/conversations\/([A-Za-z0-9_-]+)\/inputs\/([A-Za-z0-9_-]+)$/);
      if (inputRoute && req.method === "POST") {
        const input = nativeInputControlRequestSchema.parse(await this.jsonBody(req, 4096));
        const [ , conversationId, messageId ] = inputRoute;
        const authorize = async () => {
          await this.auth.validateSession(session);
          return serial(() => this.store.nativeInputForControl(userId, conversationId!, messageId!));
        };
        const { botId, inputId, targetId } = await authorize();
        // Without the worker's receipt we cannot tell whether this is the
        // first attempt or a check of an already performed control.
        if (!this.bots.get(botId)?.nativeInput) { await reply(200, { outcome: "unknown", reason: "uncertain" }); return; }
        let result;
        try { result = nativeInputControlResultSchema.parse(await this.callBot(botId, "input.control", { conversationId, userId, inputId, ...input })); }
        catch { result = { outcome: "unknown", reason: "uncertain" } as const; }
        await authorize();
        if (result.outcome === "accepted" && result.result === "cancelled") await this.store.applyNativeInputProgress(botId, { conversationId, userId, requestId: inputId, targetId, progress: { state: "cancelled" } });
        await reply(200, result); return;
      }
      const steerRoute = route.match(/^\/api\/conversations\/([A-Za-z0-9_-]+)\/steer$/);
      const historyRoute = route.match(/^\/api\/conversations\/([A-Za-z0-9_-]+)\/history(?:\/(anchors|operations)(?:\/([A-Za-z0-9_-]+)(\/reconcile)?)?)?$/);
      if (historyRoute) {
        const conversationId = historyRoute[1]!, part = historyRoute[2], requestId = historyRoute[3];
        // Older v1.6.0 clients parse `historyReasonSchema` strictly without `side_session`.
        // Project `side_session` back to `background_work` unless the caller opted in via `?sideReason=1`.
        const allowSideReason = url.searchParams.get(HISTORY_SIDE_REASON_QUERY) === "1";
        const projectSnapshot = <T extends { blocked?: import("../client-protocol/conversation-history.js").HistoryReason }>(value: T): T =>
          value.blocked === "side_session" && !allowSideReason ? { ...value, blocked: compatHistoryReason(value.blocked, false) } : value;
        const projectOperation = <T extends { reason?: import("../client-protocol/conversation-history.js").HistoryReason }>(value: T): T =>
          value.reason === "side_session" && !allowSideReason ? { ...value, reason: compatHistoryReason(value.reason, false) } : value;
        if (req.method === "POST" && part === "operations" && requestId && historyRoute[4]) {
          const input = historyChangeSchema.parse(await this.jsonBody(req, 16384));
          if (input.requestId !== requestId) throw new HubError("history_request_conflict", 409);
          await reply(200, projectOperation(await this.conversationHistory.reconcile(userId, conversationId, input, validateInQueue))); return;
        }
        if (historyRoute[4]) throw new HubError("method_not_allowed", 405);
        if (req.method === "POST" && part === "operations" && !requestId) {
          const input = historyChangeSchema.parse(await this.jsonBody(req, 16384));
          await reply(200, projectOperation(await this.conversationHistory.start(userId, conversationId, input, validateInQueue))); return;
        }
        if (req.method !== "GET") throw new HubError("method_not_allowed", 405);
        const botId = idSchema.parse(url.searchParams.get("botId"));
        if (!part) { await reply(200, projectSnapshot(await this.conversationHistory.snapshot(userId, botId, conversationId, validateInQueue))); return; }
        if (part === "anchors" && !requestId) {
          const query = { messageId: idSchema.optional().parse(url.searchParams.get("messageId") ?? undefined), cursor: idSchema.optional().parse(url.searchParams.get("cursor") ?? undefined) };
          await reply(200, await this.conversationHistory.anchors(userId, botId, conversationId, query, validateInQueue)); return;
        }
        if (part === "operations" && requestId) { await reply(200, projectOperation(await this.conversationHistory.status(userId, botId, conversationId, requestId, validateInQueue))); return; }
        throw new HubError("not_found", 404);
      }
      const piSessionRoute = route.match(/^\/api\/conversations\/([A-Za-z0-9_-]+)\/pi-session$/);
      if (piSessionRoute && (req.method === "GET" || req.method === "POST")) {
        const conversationId = piSessionRoute[1]!;
        const input = req.method === "POST" ? piSessionChangeSchema.parse(await this.jsonBody(req, 4096)) : undefined;
        const botId = input?.botId ?? idSchema.parse(url.searchParams.get("botId"));
        const authorize = async () => {
          await this.auth.validateSession(session);
          return serial(() => this.authorizePiSession(botId, conversationId, userId));
        };
        const allowed = await authorize(), worker = this.bots.get(botId);
        if (!allowed || worker && !worker.piSession) {
          await reply(200, input ? { outcome: "rejected", reason: "unsupported" } : { supported: false }); return;
        }
        if (!worker) { await reply(200, input ? { outcome: "rejected", reason: "not_ready" } : { supported: true }); return; }
        let result: unknown;
        try {
          result = input
            ? piSessionResultSchema.parse(await this.callBot(botId, "pi.session.set", { ...input, conversationId, userId }))
            : piSessionSnapshotSchema.parse(await this.callBot(botId, "pi.session.get", { botId, conversationId, userId }));
        } catch { result = input ? { outcome: "unknown", reason: "uncertain" } : { supported: true }; }
        if (!await authorize()) result = input ? { outcome: "unknown", reason: "uncertain" } : { supported: false };
        // The rejection detail goes only to a client that asks for it: older Apps read the result strictly.
        if (input && url.searchParams.get("detail") !== "1" && result && typeof result === "object" && "detail" in result) {
          const { detail: _detail, ...plain } = result as Record<string, unknown>; result = plain;
        }
        await reply(200, result); return;
      }
      const botCommsRoute = route.match(/^\/api\/conversations\/([A-Za-z0-9_-]+)\/bot-comms$/);
      if (botCommsRoute && req.method === "GET") {
        await reply(200, await this.botMessages.listConversationComms(userId, botCommsRoute[1]!, validateInQueue)); return;
      }
      const taskDetailRoute = route.match(/^\/api\/conversations\/([A-Za-z0-9_-]+)\/tasks\/([A-Za-z0-9_-]+)$/);
      if (taskDetailRoute && req.method === "GET" && taskDetailRoute[2] !== "recover") {
        const conversationId = taskDetailRoute[1]!, taskId = idSchema.parse(taskDetailRoute[2]);
        const botId = idSchema.parse(url.searchParams.get("botId"));
        const authorize = async () => {
          await this.auth.validateSession(session);
          await serial(async () => { await this.store.requireMember(userId, conversationId); await this.store.requireBot(botId, conversationId); });
        };
        await authorize();
        const worker = this.bots.get(botId);
        if (!worker) throw new HubError("bot_offline", 409);
        if (!worker.engineTasks || !worker.engineTaskDetails) {
          await reply(200, { supported: false, detail: null });
          return;
        }
        const result = engineTaskDetailResponseSchema.parse(await this.callBot(botId, "tasks.detail", { conversationId, taskId }));
        await authorize();
        await reply(200, result); return;
      }
      const tasksRoute = route.match(/^\/api\/conversations\/([A-Za-z0-9_-]+)\/tasks(\/recover)?$/);
      if (tasksRoute && (req.method === "GET" || req.method === "POST")) {
        const conversationId = tasksRoute[1]!;
        if (tasksRoute[2] && req.method !== "POST") throw new HubError("not_found", 404);
        const input = req.method === "POST" ? (tasksRoute[2] ? engineSessionRecoverySchema : engineTaskStopSchema).parse(await this.jsonBody(req, 4096)) : undefined;
        const botId = input?.botId ?? idSchema.parse(url.searchParams.get("botId"));
        const includeSwarmTasks = !input && url.searchParams.get("swarmTasks") === "1";
        const includeTaskDetails = !input && url.searchParams.get("taskDetails") === "1";
        const authorize = async () => {
          await this.auth.validateSession(session);
          await serial(async () => { await this.store.requireMember(userId, conversationId); await this.store.requireBot(botId, conversationId); });
        };
        await authorize();
        const worker = this.bots.get(botId);
        if (!worker) throw new HubError("bot_offline", 409);
        if (!worker.engineTasks) { await reply(200, input ? { outcome: "rejected", reason: "unsupported" } : { supported: false, tasks: [] }); return; }
        const result = input
          ? engineTaskControlResultSchema.parse(await this.callBot(botId, "token" in input ? "tasks.recover" : "tasks.stop", { conversationId, userId, requestId: input.requestId, ...("token" in input ? { token: input.token } : { taskId: input.taskId }) }))
          : engineTaskSnapshotSchema.parse(await this.callBot(botId, "tasks.list", { conversationId }));
        await authorize();
        // Swarm task metadata (`?swarmTasks=1`) and extended task-detail metadata (`?taskDetails=1`)
        // are opt-in so older 1.6.0 and Swarm-v1 clients pass strict Zod validation.
        if (input) { await reply(200, result); return; }
        const snapshot = result as ReturnType<typeof engineTaskSnapshotSchema.parse>;
        await reply(200, !includeSwarmTasks ? stripSwarmTaskFields(snapshot) : !includeTaskDetails ? stripTaskDetailFields(snapshot) : snapshot); return;
      }
      const contextRoute = route.match(/^\/api\/conversations\/([A-Za-z0-9_-]+)\/context-usage$/);
      if (contextRoute && req.method === "GET") {
        const conversationId = contextRoute[1]!, botId = idSchema.parse(url.searchParams.get("botId"));
        const authorize = async () => {
          await this.auth.validateSession(session);
          await serial(async () => { await this.store.requireMember(userId, conversationId); await this.store.requireBot(botId, conversationId); });
        };
        await authorize();
        const worker = this.bots.get(botId);
        // An offline or older worker simply has no reading; the indicator is then absent, not an error.
        if (!worker?.contextUsage) { await reply(200, { supported: false }); return; }
        const result = contextUsageSchema.parse(await this.callBot(botId, "context.usage", { conversationId }, 6_000));
        await authorize();
        await reply(200, result); return;
      }
      if (steerRoute && (req.method === "GET" || req.method === "POST")) {
        const conversationId = steerRoute[1]!;
        const input = req.method === "POST" ? steerRequestSchema.parse(await this.jsonBody(req)) : undefined;
        const botId = input?.botId ?? idSchema.parse(url.searchParams.get("botId"));
        await serial(async () => { await this.store.requireMember(userId, conversationId); await this.store.requireBot(botId, conversationId); });
        await this.auth.validateSession(session);
        if (!input) {
          // A background-review target is opt-in per caller and per worker: an
          // older Gateway's strict status call would reject the extra field.
          const backgroundReview = url.searchParams.get("review") === "1" && this.bots.get(botId)?.nativeReviewInput === true;
          const status = steerStatusSchema.parse(await this.callBot(botId, "steer.status", { conversationId, ...(backgroundReview ? { backgroundReview: true } : {}) }));
          const { nativeInput, targetKind: _targetKind, ...legacy } = status;
          await reply(200, this.bots.get(botId)?.nativeInput ? status : legacy); return;
        }
        // A new native input (`mode: "message"`) freezes only the sender's visible
        // opener; an explicit in-turn steer may also freeze an open Workbench tab
        // (never an explicit `imageEdit` payload). Retries keep saved context unvalidated.
        const context = input.workbench;
        if (context && !await serial(() => this.store.db.get("SELECT 1 FROM messages WHERE author_id=? AND client_msg_id=?", [userId, input.requestId]))) {
          if (context.imageEdit) throw new HubError("invalid_workbench_context", 400);
          if (input.mode === "message" && (!workbenchOpenerOnly(context) || Object.keys(context).length !== 2)) throw new HubError("invalid_workbench_context", 400);
          await this.workbench.validateContext(userId, conversationId, context, session.deviceId);
        }
        const { message, created } = await this.store.beginSteeringRecord(userId, { ...input, conversationId }, async created => { await validateInQueue(); if (created && context) this.workbench.assertContextActive(userId, conversationId, context); });
        const prior = message.blocks.find((block) => block.type === "steering")!;
        if (prior.outcome === "accepted" || prior.outcome === "rejected") { await reply(200, message); return; }
        // This may be a check of a previously written input after a worker
        // downgrade/disconnect. Lack of today's capability cannot prove that
        // the original input was never admitted, so never authorize a resend.
        if (prior.mode && !this.bots.get(botId)?.nativeInput) { await reply(200, await this.store.finishSteering(message.id, created ? { outcome: "rejected", reason: "unsupported" } : { outcome: "unknown", reason: "uncertain" })); return; }
        // HTTP controls aren't replayed on reconnect. The Gateway fsyncs an
        // at-most-once receipt; explicit checks reuse the same request/target ID.
        let result;
        // A review-capable worker gets this exact record's ID: an input to a
        // background-review target becomes a new turn replying to it.
        const exact = prior.mode && this.bots.get(botId)?.nativeReviewInput ? { messageId: message.id } : {};
        const storedWorkbench = context ? await this.store.db.serial(() => readWorkbenchTurnMetadata(this.store.db, message.id)) : undefined;
        const openSteerContext = !prior.mode && storedWorkbench?.workbench && !workbenchOpenerOnly(storedWorkbench.workbench) && !storedWorkbench.workbenchContextOmitted ? storedWorkbench.workbench : undefined;
        const hasOpenWorkbench = Boolean(openSteerContext || !prior.mode && storedWorkbench?.workbenchContextOmitted);
        // In flight until its run binding is durable: design.open and open-board
        // workbench queries wait meanwhile rather than falling back to an old board.
        const connection = this.bots.get(botId), current = this.steersInFlight.get(message.id);
        const flight = current && current.connection === connection ? current : { botId, conversationId, connection: connection!, calls: 0, begun: false, ended: false, openWorkbench: hasOpenWorkbench };
        if (hasOpenWorkbench) flight.openWorkbench = true;
        if (connection) { flight.calls++; this.steersInFlight.set(message.id, flight); }
        const steerWorkbench = connection?.steeringWorkbench && openSteerContext ? { workbench: openSteerContext } : {};
        try {
          try { result = steerResultSchema.parse(await this.callBot(botId, "steer", { conversationId, userId, requestId: input.requestId, targetId: input.targetId, text: input.text, ...(prior.mode ? { mode: prior.mode } : {}), ...exact, ...steerWorkbench })); }
          catch { result = { outcome: "unknown", reason: "uncertain" } as const; }
          const runSource = result.sourceMessageId;
          // design.open must not reach the run's old device once this input may
          // be part of it; open-panel steering also binds its frozen board context
          // to the live run so workbench.context / workbench.command stay current.
          if (connection && (connection.designOpen || openSteerContext || storedWorkbench?.workbenchContextOmitted) && result.outcome !== "rejected") {
            for (const parent of runSource ? [runSource] : await this.liveRunSources(botId, conversationId)) if (parent !== message.id && await this.liveRunSource(botId, conversationId, parent, connection)) await this.store.bindRunInput(parent, message.id);
          }
          await reply(200, await this.store.finishSteering(message.id, result)); return;
        } finally { if (connection && --flight.calls <= 0 && this.steersInFlight.get(message.id) === flight) this.steersInFlight.delete(message.id); }
      }
      if (route === "/api/avatars" && req.method === "GET") { await reply(200, await this.avatars.list(userId, session)); return; }
      const avatarRoute = route.match(/^\/api\/avatars\/(user|bot|group)\/([A-Za-z0-9_-]+)(?:\/(\d+))?$/);
      if (avatarRoute) {
        const target = avatarTargetSchema.parse({ kind: avatarRoute[1], id: avatarRoute[2] });
        if (req.method === "PUT" && !avatarRoute[3]) {
          const avatar = await this.avatars.set(userId, target, await this.jsonBody(req), session);
          for (const client of this.clients) if (client.session && await this.avatars.canRead(client.session.userId, target)) this.publishClient(client, { v: 1, type: "avatar.updated", avatar });
          await reply(200, avatar); return;
        }
        if (req.method === "GET" && avatarRoute[3]) {
          const bytes = await this.avatars.image(userId, target, Number(avatarRoute[3]), session);
          await validate();
          res.writeHead(200, { "Content-Type": "image/png", "Content-Length": bytes.length, "X-Content-Type-Options": "nosniff", "Cache-Control": "private, no-store", "Content-Security-Policy": "default-src 'none'; sandbox" }); res.end(bytes); return;
        }
        throw new HubError("not_found", 404);
      }
      if (route.startsWith("/api/attachment-admin/")) {
        await requireOwner();
        if (route === ATTACHMENT_ADMIN_SUMMARY_PATH && req.method === "GET") { await reply(200, await attachmentAdminSummary(this.store, userId)); return; }
        if (route === ATTACHMENT_ADMIN_LIST_PATH && req.method === "GET") {
          await reply(200, await attachmentAdminList(this.store, userId, attachmentAdminListQuerySchema.parse(Object.fromEntries(url.searchParams)))); return;
        }
        if (route === ATTACHMENT_ADMIN_DELETE_PATH && req.method === "POST") {
          const input = attachmentAdminDeleteSchema.parse(await this.jsonBody(req)); await validate();
          const result = await retireAttachments(this.store, userId, input);
          // Retirement is committed; a failed unlink is retried by daily GC.
          try { await this.attachments.purge(result.ids); }
          catch (error) { await this.store.audit("attachment.purge_retry", session.deviceId, { count: result.ids.length, code: (error as NodeJS.ErrnoException).code ?? "purge_failed" }); }
          await reply(200, result); return;
        }
        throw new HubError("not_found", 404);
      }
      if (route === "/api/files" || route.startsWith("/api/files/")) {
        await requireOwner();
        if (route === "/api/files" && req.method === "GET") { await reply(200, await this.fileCenter.poll(url.searchParams.get("revision") ?? undefined)); return; }
        if (route === "/api/files/scan" && req.method === "POST") { await this.fileCenter.start(validate); await reply(202, await this.fileCenter.status()); return; }
        if (route === "/api/files/cancel" && req.method === "POST") { this.fileCenter.cancel(); await reply(200, { ok: true }); return; }
        if (route === "/api/files/labels" && req.method === "PATCH") {
          const input = fileLabelPatchSchema.parse(await this.jsonBody(req)); await this.fileCenter.label(input, validate);
          await this.store.audit("file_center.label_updated", session.deviceId, { unitId: input.unitId });
          await reply(200, await this.fileCenter.status()); return;
        }
        if (route === "/api/files/reveal" && req.method === "POST") {
          const { unitId } = z.object({ unitId: fileUnitIdSchema }).strict().parse(await this.jsonBody(req)); await this.fileCenter.reveal(unitId, validate);
          await this.store.audit("file_center.revealed", session.deviceId, { unitId }); await reply(200, { ok: true }); return;
        }
        throw new HubError("not_found", 404);
      }
      if (route === "/api/bots/catalog" && req.method === "GET" || route === "/api/bots" && req.method === "POST") {
        await requireOwner();
        if (!this.botManager) throw new HubError("bot_creation_unavailable", 503);
        const includeCatalogFailureReason = url.searchParams.get(BOT_CATALOG_FAILURE_REASON_QUERY) === "1";
        // New Bot's opt-in clients can wait for a longer DeepSeek catalog probe.
        const interactiveDeepSeek = includeCatalogFailureReason || url.searchParams.get(DEEPSEEK_CATALOG_INTERACTIVE_QUERY) === "1";
        if (req.method === "GET") {
          // `refresh=<engine>` is the owner's "Refresh models": a new read of that engine, past the short retry
          // window that keeps an unanswered read from starting the CLI on every look.
          const refresh = createBotSchema.shape.engine.optional().parse(url.searchParams.get("refresh") ?? undefined);
          const redetect = url.searchParams.get("redetect") === "1";
          const deepseekConfigSource = deepseekConfigSourceSchema.optional().parse(url.searchParams.get("deepseekConfigSource") ?? undefined);
          const includeCustomAgents = url.searchParams.get("includeCustomAgents") === "1";
          const deferDeepseek = url.searchParams.get(BOT_CATALOG_DEFER_DEEPSEEK_QUERY) === "1";
          const catalog = await this.botManager.catalog(z.string().max(4096).optional().parse(url.searchParams.get("workspace") ?? undefined), refresh, { forceRefresh: redetect, deepseekConfigSource, includeCustomAgents, includeCatalogFailureReason, deferDeepseek, interactiveDeepSeek, includeWorkspaceMetadata: url.searchParams.get(BOT_CATALOG_WORKSPACE_METADATA_QUERY) === "1",
            beforeDeepSeekRetry: async () => {
              if (this.stopping) throw new HubError("hub_stopping", 503);
              await validate();
            },
          });
          // Existing clients validate closed engine enums (five pre-Pi, six in v1.6.0, seven before OpenCode).
          // Gate Pi on includePi=1, omp on includeOmp=1, OpenCode on includeOpenCode=1, and customAgents on includeCustomAgents=1 independently.
          const includePi = url.searchParams.get("includePi") === "1";
          const includeOmp = url.searchParams.get("includeOmp") === "1";
          const includeOpenCode = url.searchParams.get("includeOpenCode") === "1";
          await reply(200, { ...catalog, engines: catalog.engines.filter(engine => (engine.id !== "pi" || includePi) && (engine.id !== "omp" || includeOmp) && (engine.id !== "opencode" || includeOpenCode)) });
        }
        else await reply(201, await this.botManager.create(userId, createBotSchema.parse(await this.jsonBody(req)), validateInQueue, { includeCatalogFailureReason, interactiveDeepSeek }));
        return;
      }
      const deleteBotRoute = route.match(/^\/api\/bots\/([A-Za-z0-9_-]+)$/);
      if (deleteBotRoute && req.method === "DELETE") {
        await requireOwner();
        if (!this.botManager) throw new HubError("bot_delete_unavailable", 503);
        const botId = deleteBotRoute[1]!, input = deleteBotSchema.parse(await this.jsonBody(req));
        const conversations = await this.botManager.delete(userId, botId, input.expectedName, validateInQueue);
        const workers = await this.store.db.serial(() => this.store.db.all<{ id: string; name: string }>("SELECT b.id,b.name FROM dispatch_workers w JOIN bots b ON b.id=w.bot_id WHERE w.dispatcher_bot_id=? AND b.deleted_at IS NULL", [botId]));
        // A deleted dispatcher's engine workers stop with it; their history stays.
        for (const worker of workers) await this.botManager.delete(userId, worker.id, worker.name).catch(() => this.options.onWarning?.("dispatch_worker_delete_failed"));
        this.bots.get(botId)?.ws.close(4003, "bot_deleted");
        await this.settleDiscussion(() => this.groupDiscussions.settleBot(botId));
        // The deletion is committed; later Bus reads and startup reconcile retry.
        await this.agentBuses.settleCoordinator(botId).catch(() => this.options.onWarning?.("agent_bus_settle_failed"));
        for (const conversation of conversations) await this.broadcastConversation(conversation, client => client.conversationIds.has(conversation.id));
        await reply(200, { bot: (await this.store.bots(userId, true)).find(bot => bot.id === botId), conversations });
        return;
      }
      const deepseekSourceRoute = route.match(/^\/api\/bots\/([A-Za-z0-9_-]+)\/deepseek-source$/);
      if (deepseekSourceRoute && (req.method === "GET" || req.method === "PUT")) {
        await requireOwner();
        const botId = deepseekSourceRoute[1]!;
        if (!(await this.store.bots(userId)).some(bot => bot.id === botId)) throw new HubError("bot_forbidden", 403);
        const patch = req.method === "PUT" ? deepseekSourcePatchSchema.parse(await this.jsonBody(req)) : undefined;
        if (this.botManager && await this.botManager.owns(botId)) {
          await reply(200, await this.botManager.deepseekSource(userId, botId, patch, validateInQueue));
          return;
        }
        await validate();
        const result = deepseekSourceResultSchema.parse(await this.callBot(botId, patch ? "deepseekSource.set" : "deepseekSource.get", patch ?? {}));
        if (!result.ok) throw new HubError(result.error, 409);
        await reply(200, result.settings);
        return;
      }
      const botNameRoute = route.match(/^\/api\/bots\/([A-Za-z0-9_-]+)\/name$/);
      if (botNameRoute && (req.method === "GET" || req.method === "PUT")) {
        await requireOwner();
        const botId = botNameRoute[1]!;
        if (req.method === "GET") await reply(200, await this.store.botName(userId, botId));
        else {
          const result = await this.store.renameBot(userId, botId, renameBotSchema.parse(await this.jsonBody(req)), validateInQueue);
          await this.broadcastBotStatus(botId);
          await this.store.audit("bot.renamed", session.deviceId, { botId });
          await reply(200, result);
        }
        return;
      }
      const groupSettingsRoute = route.match(/^\/api\/groups\/([A-Za-z0-9_-]+)\/settings$/);
      if (groupSettingsRoute && req.method === "GET") { await reply(200, await this.store.groupSettings(userId, groupSettingsRoute[1]!, validateInQueue, { designatedCapable: this.sessionDesignatedCapable(session), remoteSpeakersCapable: session.capabilities?.includes(GROUP_REMOTE_SPEAKERS_CAPABILITY) ?? false })); return; }
      if (groupSettingsRoute && req.method === "PUT") {
        const { groupSettingsSchema } = await import("../client-protocol/groups.js");
        const changed = await this.store.updateGroup(userId, groupSettingsRoute[1]!, groupSettingsSchema.parse(await this.jsonBody(req)), validateInQueue, session.capabilities?.includes(GROUP_REMOTE_SPEAKERS_CAPABILITY) ?? false);
        for (const conversation of changed) await this.broadcastConversation(conversation, client => client.conversationIds.has(conversation.id));
        await reply(200, await Promise.all(changed.map(conversation => this.conversationForUser(userId, conversation)))); return;
      }
      const groupMembersRoute = route.match(/^\/api\/groups\/([A-Za-z0-9_-]+)\/members(?:\/([A-Za-z0-9_.:%-]+)(?:\/(session))?)?$/);
      if (groupMembersRoute) {
        const groupId = groupMembersRoute[1]!;
        // The mutation already committed. A refresh notification must not
        // turn a successful join into a failed mutation receipt.
        const notifyRosterChange = () => this.store.publishGroupSettingsChange(groupId)
          .catch(() => this.options.onWarning?.("group_roster_invalidation_failed"));

        let memberKeyParam: string | undefined;
        if (groupMembersRoute[2]) {
          try { memberKeyParam = decodeURIComponent(groupMembersRoute[2]); }
          catch { throw new HubError("invalid_request", 400); }
        }
        const sub = groupMembersRoute[3];
        if (!memberKeyParam && req.method === "GET") { await reply(200, await this.crossHostGroups.getState(userId, groupId, url.searchParams.get("directory") !== "0", validateInQueue)); return; }
        if (!memberKeyParam && req.method === "POST") {
          const member = await this.crossHostGroups.addMember(userId, groupId, await this.jsonBody(req), validateInQueue);
          if (member.kind === "remote") await notifyRosterChange();
          await reply(200, member); return;
        }
        if (memberKeyParam && sub === "session" && req.method === "PATCH") { await reply(200, await this.crossHostGroups.switchMemberSession(userId, groupId, memberKeyParam, await this.jsonBody(req), validateInQueue)); return; }
        if (memberKeyParam && !sub && req.method === "DELETE") {
          const result = await this.crossHostGroups.removeMember(userId, groupId, memberKeyParam, validateInQueue);
          await reply(200, result); return;
        }
      }
      const groupDesignatedRoute = route.match(/^\/api\/groups\/([A-Za-z0-9_-]+)\/designated$/);
      if (groupDesignatedRoute && req.method === "PUT") { await reply(200, await this.crossHostGroups.setDesignatedMember(userId, groupDesignatedRoute[1]!, await this.jsonBody(req), validateInQueue)); return; }
      const groupItemsRoute = route.match(/^\/api\/groups\/([A-Za-z0-9_-]+)\/work-items$/);
      if (groupItemsRoute && req.method === "GET") {
        const { readGroupWorkItems } = await import("./group-work-items.js");
        await reply(200, await readGroupWorkItems(this.store, userId, groupItemsRoute[1]!, Object.fromEntries(url.searchParams), validateInQueue));
        return;
      }
      const groupAttentionRoute = route.match(/^\/api\/groups\/([A-Za-z0-9_-]+)\/attention(?:\/([A-Za-z0-9_-]+))?$/);
      if (groupAttentionRoute && req.method === "GET") {
        const { readGroupAttention, readGroupAttentionCard } = await import("./group-attention.js");
        const groupId = groupAttentionRoute[1]!, messageId = groupAttentionRoute[2];
        const data = messageId ? await readGroupAttentionCard(this.store, userId, groupId, messageId, validateInQueue)
          : await readGroupAttention(this.store, userId, groupId, Object.fromEntries(url.searchParams), validateInQueue);
        await reply(200, data);
        return;
      }
      const groupRoomActivityRoute = route.match(/^\/api\/groups\/([A-Za-z0-9_-]+)\/rooms\/([A-Za-z0-9_-]+)\/activity$/);
      if (groupRoomActivityRoute && req.method === "GET") {
        const discussionId = idSchema.optional().parse(url.searchParams.get("discussion") ?? undefined);
        await reply(200, await this.crossHostGroups.roomActivity(userId, groupRoomActivityRoute[1]!, groupRoomActivityRoute[2]!, validateInQueue, discussionId));
        return;
      }
      const groupRoomsRoute = route.match(/^\/api\/groups\/([A-Za-z0-9_-]+)\/rooms$/);
      if (groupRoomsRoute && req.method === "POST") {
        const requestId = idSchema.optional().parse(url.searchParams.get("requestId") ?? undefined);
        await reply(201, await this.crossHostGroups.createRoom(userId, groupRoomsRoute[1]!, await this.jsonBody(req), validateInQueue, requestId));
        return;
      }
      const groupStopRoute = route.match(/^\/api\/groups\/([A-Za-z0-9_-]+)\/stop$/);
      if (groupStopRoute && req.method === "POST") { await reply(200, await this.crossHostGroups.stopGroup(userId, groupStopRoute[1]!, validateInQueue)); return; }
      const remoteWaitStopRoute = route.match(/^\/api\/conversations\/([A-Za-z0-9_-]+)\/remote-wait\/stop$/);
      if (remoteWaitStopRoute && req.method === "POST") {
        const conversationId = remoteWaitStopRoute[1]!;
        const { remoteGroupRecipientKeySchema } = await import("../client-protocol/group-recipients.js");
        const { memberKey } = z.object({ memberKey: remoteGroupRecipientKeySchema }).strict().parse(await this.jsonBody(req));
        let stoppedUnansweredCount = 0;
        await this.groupHandoffs.stop([conversationId], memberKey, async () => {
          await validateInQueue();
          await this.store.requireMember(userId, conversationId);
          const room = await this.store.conversationInTransaction(conversationId);
          if (room.type !== "group" || room.hidden) throw new HubError("group_room_not_found", 404);
          const group = room.parentId ? await this.store.conversationInTransaction(room.parentId) : room;
          if (room.archived || group.archived) throw new HubError("conversation_archived", 409);
          const members = await this.store.loadActiveRemoteMembersInTransaction(conversationId, group.id);
          if (!members.some(member => member.member_key === memberKey)) throw new HubError("group_member_not_found", 404);
          stoppedUnansweredCount = await this.crossHostGroups.stopRemoteQuestionWaitsInTransaction({ conversationId, memberKey });
        });
        await reply(200, { stoppedUnansweredCount }); return;
      }
      const groupHandoffsRoute = route.match(/^\/api\/conversations\/([A-Za-z0-9_-]+)\/handoffs$/);
      if (groupHandoffsRoute && req.method === "GET") {
        const limit = Number(url.searchParams.get("limit") ?? 50);
        await reply(200, { handoffs: await this.groupHandoffs.list(userId, groupHandoffsRoute[1]!, Number.isFinite(limit) ? limit : 50) });
        return;
      }
      const groupQuestionRetryRoute = route.match(/^\/api\/groups\/([A-Za-z0-9_-]+)\/questions\/([A-Za-z0-9_-]+)\/retry$/);
      if (groupQuestionRetryRoute && req.method === "POST") { await reply(200, await this.crossHostGroups.reconcileOrRetryQuestion(userId, groupQuestionRetryRoute[1]!, groupQuestionRetryRoute[2]!, validateInQueue)); return; }
      const discussionRoute = route.match(/^\/api\/conversations\/([A-Za-z0-9_-]+)\/discussion(?:\/([A-Za-z0-9_-]+)\/(control|notes|steps\/([A-Za-z0-9_-]+)))?$/);
      if (discussionRoute && (req.method === "POST" ? !discussionRoute[3] || discussionRoute[3] === "control" || discussionRoute[3] === "notes" : req.method === "GET" && (!discussionRoute[2] || !!discussionRoute[4]))) {
        const conversationId = discussionRoute[1]!, runId = discussionRoute[2];
        const options = { designatedCapable: this.sessionDesignatedCapable(session), remoteSpeakersCapable: session.capabilities?.includes(GROUP_REMOTE_SPEAKERS_CAPABILITY) ?? false };
        // Reads never settle or advance a run; only receipts and controls do.
        if (req.method === "GET" && discussionRoute[4]) await reply(200, await this.groupDiscussions.step(userId, conversationId, runId!, discussionRoute[4], validateInQueue, options));
        else if (req.method === "GET") {
          const query = z.object({ brief: z.literal("1").optional(), known: z.string().max(260).optional() }).strict().parse(Object.fromEntries(url.searchParams));
          await reply(200, await this.groupDiscussions.read(userId, conversationId, validateInQueue, { brief: query.brief === "1", ...(query.known !== undefined ? { known: query.known } : {}), ...options }));
        }
        else if (!runId) await reply(200, await this.groupDiscussions.start(userId, conversationId, await this.jsonBody(req), validateInQueue, options));
        else if (discussionRoute[3] === "notes") await reply(200, await this.groupDiscussions.note(userId, conversationId, runId, await this.jsonBody(req), validateInQueue, options));
        else {
          await reply(200, await this.groupDiscussions.control(userId, conversationId, runId, await this.jsonBody(req), validateInQueue, options));
          // A resumed run may release a held input; let every Bot claim now.
          this.trackTask(this.dispatchPending().catch(() => this.options.onWarning?.("queue_dispatch_failed")));
        }
        return;
      }
      if (route === "/api/conversations" && req.method === "POST") {
        const parsed = parseClientFrame(JSON.stringify(await this.jsonBody(req)));
        if (!("frame" in parsed)) throw new HubError("invalid_request");
        const frame = parsed.frame;
        if (frame.type !== "conversation.create" && frame.type !== "topic.create") throw new HubError("invalid_request");
        await reply(201, await this.createConversation(userId, frame, validateInQueue)); return;
      }
      const widgetRoute = route.match(/^\/api\/conversations\/([A-Za-z0-9_-]+)\/widgets$/);
      if (widgetRoute && req.method === "POST") {
        const { requestId, ...raw } = z.object({ requestId: idSchema }).passthrough().parse(await this.jsonBody(req));
        await reply(200, await this.store.publishUserWidget(userId, widgetRoute[1]!, requestId, widgetBlock(validateWidget(raw)), validateInQueue, () => this.widgetSettings.assertEnabled()));
        return;
      }
      const clearRoute = route.match(/^\/api\/conversations\/([A-Za-z0-9_-]+)\/messages\/clear$/);
      if (clearRoute && (req.method === "GET" || req.method === "POST")) {
        if (req.method === "GET") await reply(200, await this.store.planClearMessages(userId, clearRoute[1]!));
        else {
          const { clearMessagesInputSchema } = await import("../client-protocol/message-clear.js");
          await reply(200, await this.store.clearMessages(userId, clearRoute[1]!, clearMessagesInputSchema.parse(await this.jsonBody(req)), validateInQueue));
        }
        return;
      }
      const messagesRoute = route.match(/^\/api\/conversations\/([A-Za-z0-9_-]+)\/messages$/);
      if (messagesRoute && (req.method === "DELETE" || req.method === "GET")) {
        if (req.method === "DELETE") {
          const { deleteMessagesSchema } = await import("../client-protocol/message-deletion.js");
          await reply(200, await this.store.deleteMessages(userId, messagesRoute[1]!, deleteMessagesSchema.parse(await this.jsonBody(req)), validateInQueue));
        } else await reply(200, await this.store.listMessages(userId, messagesRoute[1]!, idSchema.optional().parse(url.searchParams.get("before") ?? undefined)));
        return;
      }
      if (route === "/api/gdocs/status" && req.method === "GET") {
        await requireOwner();
        const status = this.options.googleDocs ? await googleDocsStatus(this.options.googleDocs) : { configured: false, authorized: false, error: "google_docs_not_configured" };
        await requireOwner();
        await reply(200, status); return;
      }
      if (route === "/api/gdocs/export" && req.method === "POST") {
        await requireOwner();
        const { messageId } = z.object({ messageId: idSchema }).strict().parse(await this.jsonBody(req));
        const message = await this.store.messageForUser(userId, messageId);
        if (!this.options.googleDocs) throw new HubError("google_docs_not_configured", 503);
        let document;
        try {
          const docs = await this.options.googleDocs();
          document = await exportGoogleDocument(this.store, this.options.stateDir, userId, message, docs, validateInQueue);
        } catch (error) {
          if (error instanceof HubError) throw error;
          throw new HubError(googleDocsErrorCode(error), 503);
        }
        await serial(() => this.store.requireMember(userId, message.conversationId));
        await reply(200, document); return;
      }
      if (route === "/api/ops" && req.method === "GET") {
        await requireOwner();
        const bots = await this.store.bots(userId);
        const instances = await Promise.all(bots.map(async (bot) => {
          const [status, restart] = await Promise.all([
            bot.online ? this.callBot(bot.id, "status", {}).catch(() => null) : undefined,
            bot.managed ? this.botManager?.restartStatus(bot.id) : undefined,
          ]);
          return { ...bot, ...(bot.online ? { status } : {}), ...(restart ? { restart } : {}) };
        }));
        await reply(200, { hub: { uptimeSeconds: Math.floor(process.uptime()), memoryBytes: process.memoryUsage().rss, routes: this.urls, clients: this.clients.size }, instances }); return;
      }
      if (route === "/api/ops/audit" && req.method === "GET") {
        await requireOwner();
        const query = diagnosticQuerySchema.parse(Object.fromEntries(url.searchParams));
        if (query.source !== "audit") throw new HubError("hub_audit_only");
        const controller = new AbortController();
        const cancel = () => controller.abort(new HubError("request_aborted", 499));
        res.once("close", cancel); if (res.destroyed) cancel();
        try { await reply(200, diagnosticPageSchema.parse(await readHubDiagnostics(this.store, query, controller.signal))); }
        finally { res.off("close", cancel); }
        return;
      }
      const schedules = route.match(/^\/api\/bots\/([A-Za-z0-9_-]+)\/schedules$/);
      if (schedules && (req.method === "GET" || req.method === "POST")) {
        await requireOwner();
        const botId = schedules[1]!;
        if (!(await this.store.bots(userId)).some(bot => bot.id === botId)) throw new HubError("bot_forbidden", 403);
        if (req.method === "GET") {
          const raw = await this.callBot(botId, "schedules.list", {});
          const result = scheduledTasksSchema.safeParse(raw);
          if (!result.success) throw new HubError("scheduler_unavailable", 503);
          const allowed = new Set((await this.store.conversations(userId)).filter(c => c.botIds.includes(botId)).map(c => c.id));
          await reply(200, { ...result.data, jobs: result.data.jobs.filter(job => allowed.has(job.conversationId)) });
        } else {
          const input = z.object({ mutation: scheduleMutationSchema, locale: LocaleSchema }).strict().parse(await this.jsonBody(req));
          const conversations = await this.store.conversations(userId);
          const conversation = conversations.find(c => c.id === input.mutation.conversationId && c.botIds.includes(botId));
          if (!conversation) throw new HubError("conversation_forbidden", 403);
          const disabling = input.mutation.action === "remove" || input.mutation.action === "enabled" && !input.mutation.enabled;
          if (!disabling && (conversation.archived || conversations.some(c => c.id === conversation.parentId && c.archived))) throw new HubError("conversation_archived", 409);
          await validate();
          const result = scheduleResultSchema.parse(await this.callBot(botId, "schedules.mutate", { ...input, userId }));
          if (!result.ok) throw new HubError(result.error, 409);
          await new HubGroupSchedules(this.store).recordMutation(botId, userId, conversation, input.mutation, result);
          await this.store.audit("bot.schedule_updated", session.deviceId, { botId, action: input.mutation.action });
          await reply(200, result);
        }
        return;
      }
      const dispatchQuery = new URL(req.url ?? "/", "http://hub").searchParams;
      const crossHostDispatch = dispatchQuery.get("crossHostDispatch") === "1";
      const ticketForClient = (ticket: Parameters<typeof legacyDispatchTicket>[0]) => crossHostDispatch ? ticket : legacyDispatchTicket(ticket);
      const dispatcher = route.match(/^\/api\/bots\/([A-Za-z0-9_-]+)\/(dispatcher|tickets|tickets\/dispatch|tickets\/update|tickets\/redirect|tickets\/plan|tickets\/bulk-action|dispatch-targets|dispatch-capabilities|dispatch-nodes)$/);
      if (dispatcher) {
        await requireOwner();
        const [, botId, kind] = dispatcher as unknown as [string, string, string], owner = { kind: "owner" as const, userId, validate: validateInQueue };
        if (kind === "dispatcher" && req.method === "GET") {
          const result = await this.dispatch.settings(userId, botId);
          await reply(200, crossHostDispatch ? result : legacyDispatcherSettings(result)); return;
        }
        if (kind === "dispatcher" && req.method === "PUT") { const result = await this.dispatch.updateSettings(userId, botId, await this.jsonBody(req), validateInQueue, !crossHostDispatch); await this.store.audit("dispatch.settings_updated", session.deviceId, { botId }); await reply(200, crossHostDispatch ? result : legacyDispatcherSettings(result)); return; }
        if (kind === "tickets" && req.method === "GET") {
          const conversationId = dispatchQuery.get("conversationId");
          const options = { ...(conversationId ? { conversationId: idSchema.parse(conversationId) } : {}), open: dispatchQuery.get("open") === "1", capabilities: dispatchQuery.get("capabilities") === "1", excerpts: crossHostDispatch && dispatchQuery.get("excerpts") === "1" };
          const list = dispatchQuery.get("summary") === "1" ? await this.dispatch.overview(owner, botId, options) : await this.dispatch.list(owner, botId, options);
          await reply(200, crossHostDispatch ? list : { ...list, tickets: list.tickets.map(legacyDispatchTicket) }); return;
        }
        if (kind === "tickets" && req.method === "POST") { await reply(201, ticketForClient(await this.dispatch.create(owner, botId, await this.jsonBody(req)))); return; }
        if (kind === "tickets/dispatch" && req.method === "POST") { await reply(200, ticketForClient(await this.dispatch.dispatch(owner, botId, await this.jsonBody(req)))); return; }
        if (kind === "tickets/update" && req.method === "POST") { await reply(200, ticketForClient(await this.dispatch.update(owner, botId, await this.jsonBody(req)))); return; }
        if (kind === "tickets/redirect" && req.method === "POST") { await reply(200, ticketForClient(await this.dispatch.redirect(owner, botId, await this.jsonBody(req)))); return; }
        if (kind === "tickets/plan" && req.method === "POST") { await reply(200, await this.dispatch.plan(owner, botId, await this.jsonBody(req))); return; }
        if (kind === "tickets/bulk-action" && req.method === "POST") { await reply(200, await this.dispatch.bulkAction(userId, botId, await this.jsonBody(req), validateInQueue)); return; }
        if (kind === "dispatch-nodes" && req.method === "GET") { await reply(200, dispatchNodesResponseFor(await this.dispatch.nodes(owner, botId), acceptedDispatchEngines(dispatchQuery.get("acceptEngines")))); return; }
        if (kind === "dispatch-targets" && req.method === "GET") { await reply(200, await this.dispatch.targets(owner, botId)); return; }
        if (kind === "dispatch-capabilities" && req.method === "GET") {
          const query = new URL(req.url ?? "/", "http://hub").searchParams;
          await reply(200, await this.dispatch.capabilities(owner, botId, { ...Object.fromEntries(query), ...(query.has("offset") ? { offset: Number(query.get("offset")) } : {}) })); return;
        }
      }
      if (route === "/api/dispatch/load" && req.method === "GET") {
        await requireOwner();
        const health = await serial(async () => {
          const rows = await this.store.db.all<{ engine: string; state: string; until: number | null; reason: string | null; updated_at: number }>("SELECT * FROM engine_health ORDER BY engine");
          const now = Date.now();
          return rows.flatMap(r => !(r.state === "cooldown" && r.until !== null && r.until <= now) ? [{ engine: r.engine as any, state: r.state as any, ...(r.until ? { until: r.until } : {}), ...(r.reason ? { reason: r.reason } : {}), updatedAt: r.updated_at }] : []);
        });
        await reply(200, await readLocalHostLoad(this.remoteDispatchCtx, health)); return;
      }
      if (route === "/api/dispatch/cross-host-grants" && (req.method === "GET" || req.method === "POST")) {
        await requireOwner();
        if (req.method === "GET") await reply(200, await readCrossHostDispatchGrants(this.remoteDispatchCtx, userId, validateInQueue));
        else {
          const input = z.object({ command: z.record(z.string(), z.unknown()), proof: deviceActionProofSchema }).strict().parse(await this.jsonBody(req));
          await reply(200, await updateCrossHostDispatchGrants(this.remoteDispatchCtx, userId, session.deviceId, input.command, validateInQueue,
            () => this.auth.consumeBotMessageGrant(session, hashSecret(networkCanonical(input.command)), input.proof)));
        }
        return;
      }
      const ticket = route.match(/^\/api\/tickets\/([A-Za-z0-9_-]+)(\/action|\/assists)?$/);
      if (ticket) {
        await requireOwner();
        if (!ticket[2] && req.method === "GET") { await reply(200, ticketForClient(await this.dispatch.show({ kind: "owner", userId }, ticket[1]!))); return; }
        if (ticket[2] === "/assists" && req.method === "GET") { await reply(200, await this.dispatch.assists({ kind: "owner", userId }, ticket[1]!)); return; }
        if (ticket[2] === "/action" && req.method === "POST") { await reply(200, ticketForClient(await this.dispatch.action(userId, ticket[1]!, await this.jsonBody(req), validateInQueue))); return; }
      }
      const engineReset = route.match(/^\/api\/dispatch\/engines\/([a-z]+)\/reset$/);
      if (engineReset && req.method === "POST") { await requireOwner(); await reply(200, await this.dispatch.resetEngine(userId, engineReset[1], validateInQueue)); return; }
      if (route === "/api/workspaces" && (req.method === "GET" || req.method === "POST")) {
        await requireOwner();
        if (req.method === "GET") { await reply(200, { items: await this.savedWorkspaces.list(userId) }); return; }
        const added = await this.savedWorkspaces.add(userId, await this.jsonBody(req), validateInQueue);
        await this.store.audit("workspace.saved", session.deviceId, { workspaceId: added.workspace.id });
        await reply(201, added);
        return;
      }
      if (route === "/api/workspaces/browse" && req.method === "GET") {
        await requireOwner();
        const target = url.searchParams.get("path") ?? undefined;
        const showHidden = url.searchParams.get("showHidden") === "1";
        await reply(200, await this.savedWorkspaces.browse(userId, target, showHidden));
        return;
      }
      const workspaceItem = route.match(/^\/api\/workspaces\/([A-Za-z0-9_-]+)$/);
      if (workspaceItem && req.method === "DELETE") {
        await requireOwner();
        const items = await this.savedWorkspaces.remove(userId, workspaceItem[1]!, validateInQueue);
        await this.store.audit("workspace.removed", session.deviceId, { workspaceId: workspaceItem[1]! });
        await reply(200, { items });
        return;
      }
      const botWorkspace = route.match(/^\/api\/bots\/([A-Za-z0-9_-]+)\/workspace$/);
      if (botWorkspace && (req.method === "GET" || req.method === "PUT")) {
        await requireOwner();
        const botId = botWorkspace[1]!;
        if (!(await this.store.bots(userId)).some(bot => bot.id === botId)) throw new HubError("bot_forbidden", 403);
        const input = req.method === "PUT" ? botWorkspacePatchSchema.parse(await this.jsonBody(req)) : {};
        const operation = (this.workspaceOperations.get(botId) ?? Promise.resolve()).catch(() => undefined).then(async () => {
          await this.auth.validateSession(session);
          await requireOwner();
          const managed = this.botManager ? await this.botManager.owns(botId) : false;
          const readOrWrite = async (method: "workspace.get" | "workspace.set", payload: unknown) => {
            if (this.bots.get(botId)?.ready) return botWorkspaceResultSchema.parse(await this.callBot(botId, method, payload));
            if (managed) return workspaceSettings(path.join(this.options.stateDir, "bots", botId), 0, method === "workspace.set" ? payload : undefined);
            throw new HubError("bot_offline", 503);
          };
          if (req.method === "GET") {
            const result = await readOrWrite("workspace.get", input);
            if (!result.ok) throw new HubError(result.error, result.error === "workspace_unavailable" ? 400 : 409);
            await this.store.botStatus(botId, { workspacePath: result.settings.workspacePath }, validateInQueue).catch(() => undefined);
            await reply(200, result.settings);
            return;
          }
          const patch = input as BotWorkspacePatch;
          const current = await readOrWrite("workspace.get", {});
          if (!current.ok) throw new HubError(current.error, current.error === "workspace_unavailable" ? 400 : 409);
          if (patch.revision !== current.settings.revision) throw new HubError("workspace_conflict", 409);
          const requested = patch.workspacePath.trim();
          const targetPath = requested ? await resolveExistingWorkspaceDirectory(requested) : current.settings.defaultWorkspacePath;
          const previousWorkspace = current.settings.workspacePath;
          if (previousWorkspace && previousWorkspace !== targetPath) {
            const pinned = await this.store.pinUnassignedBotConversations(botId, previousWorkspace, validateInQueue);
            for (const conversation of pinned) {
              await this.broadcastConversation(conversation, c => c.conversationIds.has(conversation.id));
            }
          }
          await this.auth.validateSession(session);
          await requireOwner();
          const result = await readOrWrite("workspace.set", patch);
          if (!result.ok) throw new HubError(result.error, result.error === "workspace_unavailable" ? 400 : 409);
          await this.store.botStatus(botId, { workspacePath: result.settings.workspacePath });
          await this.savedWorkspaces.touch(userId, result.settings.workspacePath);
          await this.broadcastBotStatus(botId);
          await this.store.audit("bot.workspace_updated", session.deviceId, { botId });
          await reply(200, result.settings);
        });
        this.workspaceOperations.set(botId, operation);
        try { await operation; } finally { if (this.workspaceOperations.get(botId) === operation) this.workspaceOperations.delete(botId); }
        return;
      }
      const persona = route.match(/^\/api\/bots\/([A-Za-z0-9_-]+)\/persona$/);
      if (persona && (req.method === "GET" || req.method === "PUT")) {
        await requireOwner();
        const botId = persona[1]!;
        if (!(await this.store.bots(userId)).some(bot => bot.id === botId)) throw new HubError("bot_forbidden", 403);
        const input = req.method === "PUT" ? personaPatchSchema.parse(await this.jsonBody(req)) : {};
        const result = personaResultSchema.parse(await this.callBot(botId, req.method === "PUT" ? "persona.set" : "persona.get", input));
        if (!result.ok) throw new HubError(result.error, 409);
        if (req.method === "PUT") await this.store.audit("bot.persona_updated", session.deviceId, { botId });
        await reply(200, result.settings);
        return;
      }
      const permissions = route.match(/^\/api\/bots\/([A-Za-z0-9_-]+)\/permissions$/);
      if (permissions && (req.method === "GET" || req.method === "PUT")) {
        await requireOwner();
        const botId = permissions[1]!;
        if (!(await this.store.bots(userId)).some((bot) => bot.id === botId)) throw new HubError("bot_forbidden", 403);
        const input = req.method === "PUT" ? permissionPatchSchema.parse(await this.jsonBody(req)) : {};
        const operation = (this.permissionOperations.get(botId) ?? Promise.resolve()).catch(() => undefined).then(async () => {
          await this.auth.validateSession(session);
          await requireOwner();
          const result = permissionResultSchema.parse(await this.callBot(botId, req.method === "PUT" ? "permissions.set" : "permissions.get", input));
          if (!result.ok) throw new HubError(result.error, 409);
          if (req.method === "PUT") await this.store.audit("bot.permissions_updated", session.deviceId, { botId, choice: result.settings.choice });
          await reply(200, result.settings);
        });
        this.permissionOperations.set(botId, operation);
        try { await operation; } finally { if (this.permissionOperations.get(botId) === operation) this.permissionOperations.delete(botId); }
        return;
      }
      const chrome = route.match(/^\/api\/bots\/([A-Za-z0-9_-]+)\/chrome$/);
      if (chrome && (req.method === "GET" || req.method === "PUT")) {
        await requireOwner();
        const botId = chrome[1]!;
        if (!(await this.store.bots(userId)).some(bot => bot.id === botId)) throw new HubError("bot_forbidden", 403);
        const input = req.method === "PUT" ? chromePatchSchema.parse(await this.jsonBody(req)) : {};
        // Browser access is a Bot permission. Revalidate the owner after waiting
        // for earlier permission operations; the config mutex protects disk state.
        const operation = (this.permissionOperations.get(botId) ?? Promise.resolve()).catch(() => undefined).then(async () => {
          await this.auth.validateSession(session); await requireOwner();
          const result = chromeResultSchema.parse(await this.callBot(botId, req.method === "PUT" ? "chrome.set" : "chrome.get", input));
          if (!result.ok) throw new HubError(result.error, 409);
          if (req.method === "PUT") await this.store.audit("bot.chrome_updated", session.deviceId, { botId, enabled: result.settings.enabled });
          await reply(200, result.settings);
        });
        this.permissionOperations.set(botId, operation);
        try { await operation; } finally { if (this.permissionOperations.get(botId) === operation) this.permissionOperations.delete(botId); }
        return;
      }
      const codexModel = route.match(/^\/api\/bots\/([A-Za-z0-9_-]+)\/codex-model$/);
      if (codexModel && (req.method === "GET" || req.method === "PUT")) {
        await requireOwner();
        res.setHeader("Cache-Control", "no-store");
        const botId = codexModel[1]!;
        const bot = (await this.store.bots(userId)).find(bot => bot.id === botId);
        if (!bot) throw new HubError("bot_forbidden", 403);
        const connection = this.bots.get(botId);
        if (!connection?.ready) throw new HubError("bot_offline", 503);
        if (!connection.codexPicker || bot.engine !== "codex") throw new HubError("codex_catalog_unsupported", 409);
        const view = url.searchParams.get("view");
        const catalogView = view && token ? hashSecret(JSON.stringify([token, z.uuid().parse(view)])) : undefined;
        if (req.method === "GET") {
          for (const client of this.clients) if (client.session?.deviceId === session.deviceId && client.session.userId === userId) {
            (client.codexCatalogBots ??= new Set()).add(botId);
          }
          const result = codexPickerResultSchema.parse(await this.callBot(botId, "model.codexCatalog.get",
            { owner: userId, view: catalogView, refresh: url.searchParams.get("refresh") === "1" }, BOT_MODEL_SETTINGS_RPC_TIMEOUT_MS));
          if (this.bots.get(botId) !== connection) throw new HubError("bot_offline", 503);
          if (!result.ok) throw new HubError(result.error, 409);
          await reply(200, result.settings); return;
        }
        const patch = modelPatchSchema.parse(await this.jsonBody(req));
        await this.runBotSettingsOperation(botId, async () => {
          await validate();
          if (this.bots.get(botId) !== connection) throw new HubError("bot_offline", 503);
          const result = codexPickerResultSchema.parse(await this.callBot(botId, "model.codexCatalog.set",
            { owner: userId, view: catalogView, patch }, BOT_MODEL_SETTINGS_RPC_TIMEOUT_MS));
          if (!result.ok) throw new HubError(result.error, 409);
          if (!result.settings) throw new HubError("model_conflict", 409);
          const { engine, model: value, effort } = result.settings;
          await this.store.botStatus(botId, { engine, model: value, effort });
          await this.broadcastBotStatus(botId);
          await this.store.audit("bot.model_updated", session.deviceId, { botId, model: value, effort });
          await reply(200, result.settings);
        }, true, true);
        return;
      }
      const model = route.match(/^\/api\/bots\/([A-Za-z0-9_-]+)\/model$/);
      if (model && (req.method === "GET" || req.method === "PUT")) {
        await requireOwner();
        const botId = model[1]!;
        if (!(await this.store.bots(userId)).some(bot => bot.id === botId)) throw new HubError("bot_forbidden", 403);
        const patch = req.method === "PUT" ? modelPatchSchema.parse(await this.jsonBody(req)) : undefined;
        const refresh = url.searchParams.get("refresh") === "1";
        const prepared = await this.prepareDeepSeekSettings(botId, { refresh, ...(patch ? { model: patch.model, effort: patch.effort } : {}) }, res);
        // Share the queue with effort: model changes may also change effort.
        await this.runBotSettingsOperation(botId, async () => {
          await this.auth.validateSession(session); await requireOwner();
          // Check the current Gateway after entering the queue, since a worker can reconnect while waiting.
          const input = patch ?? (refresh && this.bots.get(botId)?.modelRefresh ? { refresh: true } : {});
          const result = modelResultSchema.parse(await this.callBot(botId, patch ? "model.set" : "model.get", { ...input, ...prepared?.() }, BOT_MODEL_SETTINGS_RPC_TIMEOUT_MS));
          if (!result.ok) throw new HubError(result.error, 409);
          const { engine, model: value, effort } = result.settings;
          const presets = engine === "antigravity" && result.settings.catalogStatus === "ready"
            ? antigravityPresets(result.settings.choices, value) : undefined;
          const cleared = await this.store.botStatus(botId, { engine, model: value, effort }, undefined,
            presets ? { supportedEfforts: presets.map(preset => preset.effort) } : undefined);
          await this.broadcastBotStatus(botId);
          for (const conv of cleared) await this.broadcastConversation(conv, client => client.conversationIds.has(conv.id));
          if (req.method === "PUT") await this.store.audit("bot.model_updated", session.deviceId, { botId, model: value, effort });
          await reply(200, result.settings);
        }, req.method === "PUT", req.method === "PUT");
        return;
      }
      const speed = route.match(/^\/api\/bots\/([A-Za-z0-9_-]+)\/speed$/);
      if (speed && (req.method === "GET" || req.method === "PUT")) {
        await requireOwner();
        const botId = speed[1]!;
        if (!(await this.store.bots(userId)).some(bot => bot.id === botId)) throw new HubError("bot_forbidden", 403);
        const queryConversationId = req.method === "GET" ? (url.searchParams.get("conversationId")?.trim() || undefined) : undefined;
        if (queryConversationId !== undefined) idSchema.parse(queryConversationId);
        const input = req.method === "PUT"
          ? speedPatchSchema.parse(await this.jsonBody(req))
          : { ...(queryConversationId ? { conversationId: queryConversationId } : {}) };
        const conversationId = input.conversationId;
        if (conversationId) {
          const conversation = (await this.store.conversations(userId)).find(c => c.id === conversationId);
          if (!conversation || !conversation.botIds.includes(botId)) throw new HubError("conversation_not_found", 404);
        }
        const worker = this.bots.get(botId);
        if (worker && !worker.speedSettings) throw new HubError("speed_unsupported", 404);
        const operation = (this.effortOperations.get(botId) ?? Promise.resolve()).catch(() => undefined).then(async () => {
          await this.auth.validateSession(session); await requireOwner();
          const currentWorker = this.bots.get(botId);
          if (currentWorker && !currentWorker.speedSettings) throw new HubError("speed_unsupported", 404);
          const result = speedResultSchema.parse(await this.callBot(botId, req.method === "PUT" ? "speed.set" : "speed.get", input, BOT_MODEL_SETTINGS_RPC_TIMEOUT_MS));
          if (!result.ok) throw new HubError(result.error, 409);
          if (req.method === "PUT") {
            await this.store.audit("bot.speed_updated", session.deviceId, {
              botId,
              ...(conversationId ? { conversationId } : {}),
              scope: result.settings.scope,
              configured: result.settings.configured,
              effective: result.settings.effective,
              effectiveStatus: result.settings.effectiveStatus,
            });
          }
          await reply(200, result.settings);
        });
        this.effortOperations.set(botId, operation);
        try { await operation; } finally { if (this.effortOperations.get(botId) === operation) this.effortOperations.delete(botId); }
        return;
      }
      const effort = route.match(/^\/api\/bots\/([A-Za-z0-9_-]+)\/effort$/);
      if (effort && (req.method === "GET" || req.method === "PUT")) {
        await requireOwner();
        const botId = effort[1]!;
        if (!(await this.store.bots(userId)).some((bot) => bot.id === botId)) throw new HubError("bot_forbidden", 403);
        const input = req.method === "PUT" ? effortPatchSchema.parse(await this.jsonBody(req)) : undefined;
        const prepared = await this.prepareDeepSeekSettings(botId, { refresh: false, effort: input?.effort }, res);
        await this.runBotSettingsOperation(botId, async () => {
          await this.auth.validateSession(session);
          await requireOwner();
          const result = effortResultSchema.parse(await this.callBot(botId, req.method === "PUT" ? "effort.set" : "effort.get", { ...input, ...prepared?.() }, BOT_MODEL_SETTINGS_RPC_TIMEOUT_MS));
          if (!result.ok) throw new HubError(result.error, 409);
          const { engine, model, effort: value } = result.settings;
          await this.store.botStatus(botId, { engine, model, effort: value });
          await this.broadcastBotStatus(botId);
          if (req.method === "PUT") await this.store.audit("bot.effort_updated", session.deviceId, { botId, effort: value });
          await reply(200, result.settings);
        }, req.method === "PUT", req.method === "PUT");
        return;
      }
      const conversationModel = route.match(/^\/api\/conversations\/([A-Za-z0-9_-]+)\/model$/);
      if (conversationModel && req.method === "PUT") {
        await requireOwner();
        const conversationId = conversationModel[1]!;
        const input = conversationModelPatchSchema.parse(await this.jsonBody(req));
        const conversation = await this.store.conversation(userId, conversationId);
        if (conversation.archived) throw new HubError("conversation_archived", 409);
        const botId = input.botId ?? (conversation.botIds.length === 1 ? conversation.botIds[0] : undefined);
        if (!botId || !conversation.botIds.includes(botId)) throw new HubError("bot_forbidden", 403);
        const scope = input.scope ?? "conversation";
        const prepared = scope === "global" || input.model || conversation.effortOverrides?.[botId]
          ? await this.prepareDeepSeekSettings(botId, { refresh: scope === "global" }, res) : undefined;
        const settingsRpc = this.conversationSettingsRpc(botId, userId, url.searchParams, token, prepared);
        await this.runBotSettingsOperation(botId, async () => {
          await this.auth.validateSession(session);
          await requireOwner();
          const bot = (await this.store.bots(userId)).find((candidate) => candidate.id === botId);
          if (!bot) throw new HubError("bot_forbidden", 403);
          const supportedEffortsFor = (settings: ModelSettings, modelId: string): EffortValue[] => {
            if (settings.engine === "antigravity") return ["", ...antigravityPresets(settings.choices, modelId).map(preset => preset.effort)];
            const exact = settings.choices.find((choice) => choice.id === modelId);
            return exact ? exact.efforts : settings.customEfforts;
          };

          if (scope === "global") {
            const getRes = modelResultSchema.parse(await settingsRpc("model.get", {}));
            if (!getRes.ok) throw new HubError(getRes.error, 409);
            const settings = getRes.settings;
            if (settings.catalogStatus === "unavailable" && (settings.engine === "deepseek" || (settings.engine === "antigravity" && input.model))) {
              throw new HubError("model_catalog_unavailable", 409);
            }
            if (!input.model && deepSeekDefaultUnavailable(settings.engine, settings.catalogStatus, settings.choices)) {
              throw new HubError("model_unavailable", 409);
            }
            if (input.model && !settings.choices.some((choice) => choice.id === input.model)) {
              throw new HubError("model_unavailable", 409);
            }
            const nextSupported = supportedEffortsFor(settings, input.model);
            const nextBotEffort: EffortValue = settings.engine !== "antigravity" && nextSupported.includes(settings.effort) ? settings.effort : "";
            // Commit Gateway config.json first so concurrent turns never observe uncommitted
            // intermediate state and definite Gateway rejections (4xx) never touch SQLite or
            // overwrite another Bot's concurrent group-chat edits (#343).
            let setRes: Extract<z.infer<typeof modelResultSchema>, { ok: true }>;
            try {
              const rawSet = modelResultSchema.parse(await settingsRpc("model.set", { revision: settings.revision, model: input.model, effort: nextBotEffort }));
              if (!rawSet.ok) throw new HubError(rawSet.error, 409);
              setRes = rawSet;
            } catch (err) {
              if (err instanceof HubError && (err.status >= 400 && err.status < 500 || this.confirmedGatewayTimeouts.has(err))) throw err;
              // Lost/unknown Gateway ack: probe live Gateway state once to distinguish
              // committed vs uncommitted before deciding whether to finalize SQLite.
              const probe = await settingsRpc("model.get", {})
                .then((raw) => modelResultSchema.parse(raw))
                .catch(() => undefined);
              if (probe?.ok && probe.settings.revision !== settings.revision
                && probe.settings.model === input.model && probe.settings.effort === nextBotEffort) {
                setRes = probe;
              } else {
                if (!probe?.ok) {
                  // Gateway unreachable after uncertain ack: record durable pending clear so
                  // the next botStatus sync reconciles SQLite if Gateway did persist the change.
                  await this.store.db.serial(() => this.store.db.run(
                    "INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                    [`pending-global-clear:${botId}:model`, JSON.stringify({ model: input.model, effort: nextBotEffort, supportedEfforts: nextSupported, priorModel: settings.model, priorEffort: settings.effort, priorRevision: settings.revision })],
                  )).catch(() => undefined);
                }
                throw err;
              }
            }
            const { engine, model: value, effort: appliedEffort } = setRes.settings;
            const appliedSupported = supportedEffortsFor(setRes.settings, value);
            let tx: { cleared: Conversation[] };
            try {
              tx = await this.store.updateBotAndClearConversationOverrides(
                userId,
                botId,
                { engine, model: value, effort: appliedEffort },
                "model",
                { isEffortSupported: (eff) => appliedSupported.includes(eff) },
                validateInQueue,
              );
              await this.store.db.run("DELETE FROM meta WHERE key=?", [`pending-global-clear:${botId}:model`]).catch(() => undefined);
            } catch (dbErr) {
              // SQLite rolled back cleanly (bots & conversations untouched); compensate Gateway
              // back to its prior committed model/effort so config.json stays consistent.
              await settingsRpc("model.set", { revision: setRes.settings.revision, model: settings.model, effort: settings.effort }).catch(() => undefined);
              throw dbErr;
            }
            await this.broadcastBotStatus(botId);
            for (const changed of tx.cleared) {
              await this.broadcastConversation(changed, client => client.conversationIds.has(changed.id));
            }
            const currentConv = tx.cleared.find((c) => c.id === conversationId) ?? await this.store.conversation(userId, conversationId);
            await this.store.audit("bot.model_updated", session.deviceId, { botId, conversationId, scope: "global", model: value, effort: appliedEffort, clearedConversations: tx.cleared.length });
            await reply(200, { conversation: currentConv, settings: setRes.settings, scope: "global" });
            return;
          }

          if (bot.engine === "pi") {
            throw new HubError("model_pi_session_managed", 409);
          }

          let isEffortSupported: ((eff: Exclude<EffortValue, "">) => boolean) | undefined;
          if (input.model) {
            const getRes = modelResultSchema.parse(await settingsRpc("model.get", {}));
            if (!getRes.ok) throw new HubError(getRes.error, 409);
            const settings = getRes.settings;
            if (settings.catalogStatus === "unavailable" && (settings.engine === "deepseek" || settings.engine === "antigravity")) {
              throw new HubError("model_catalog_unavailable", 409);
            }
            if (!settings.choices.some((choice) => choice.id === input.model)) {
              throw new HubError("model_unavailable", 409);
            }
            const supported = supportedEffortsFor(settings, input.model);
            isEffortSupported = (eff) => supported.includes(eff);
            // Shared Codex app-server cannot clear a Bot-default `-c model_reasoning_effort`
            // on a single thread without an explicit compatible effort override; refuse saving
            // an unrunnable combination up front instead of failing later at turn start.
            if (settings.engine === "codex" && settings.effort && !supported.includes(settings.effort)) {
              const currentConv = await this.store.conversation(userId, conversationId);
              const existingEff = currentConv.effortOverrides?.[botId];
              if (!existingEff || !supported.includes(existingEff)) {
                throw new HubError("model_effort_incompatible", 409);
              }
            }
          } else {
            // Resetting to Bot default: check whether existing conversation effort override is
            // compatible with the Bot's default model when the Bot is online.
            const currentConv = await this.store.conversation(userId, conversationId);
            if (currentConv.effortOverrides?.[botId]) {
              const getRes = await settingsRpc("model.get", {})
                .then((raw) => modelResultSchema.parse(raw))
                .catch(() => undefined);
              if (getRes?.ok) {
                const supported = supportedEffortsFor(getRes.settings, getRes.settings.model);
                isEffortSupported = (eff) => supported.includes(eff);
              } else if (bot.engine === "antigravity") {
                // An offline reset cannot verify a sibling against the new model.
                isEffortSupported = () => false;
              }
            }
          }
          const updated = await this.store.updateConversationModel(
            userId,
            conversationId,
            botId,
            input.model,
            { isEffortSupported },
            validateInQueue,
          );
          await this.broadcastConversation(updated, client => client.conversationIds.has(updated.id));
          await this.store.audit("conversation.model_updated", session.deviceId, { conversationId, botId, model: input.model });
          await reply(200, { conversation: updated, scope: "conversation" });
        }, scope === "global", true);
        return;
      }
      const conversationEffort = route.match(/^\/api\/conversations\/([A-Za-z0-9_-]+)\/effort$/);
      if (conversationEffort && req.method === "PUT") {
        await requireOwner();
        const conversationId = conversationEffort[1]!;
        const input = conversationEffortPatchSchema.parse(await this.jsonBody(req));
        const conversation = await this.store.conversation(userId, conversationId);
        if (conversation.archived) throw new HubError("conversation_archived", 409);
        const botId = input.botId ?? (conversation.botIds.length === 1 ? conversation.botIds[0] : undefined);
        if (!botId || !conversation.botIds.includes(botId)) throw new HubError("bot_forbidden", 403);
        const scope = input.scope ?? "conversation";
        const prepared = scope === "global" || input.effort || conversation.modelOverrides?.[botId]
          ? await this.prepareDeepSeekSettings(botId, { refresh: scope === "global" }, res) : undefined;
        const settingsRpc = this.conversationSettingsRpc(botId, userId, url.searchParams, token, prepared);
        await this.runBotSettingsOperation(botId, async () => {
          await this.auth.validateSession(session);
          await requireOwner();
          const bot = (await this.store.bots(userId)).find((candidate) => candidate.id === botId);
          if (!bot) throw new HubError("bot_forbidden", 403);

          if (scope === "global") {
            const modelRes = modelResultSchema.parse(await settingsRpc("model.get", {}));
            if (!modelRes.ok) throw new HubError(modelRes.error, 409);
            const settings = modelRes.settings;
            if (settings.catalogStatus === "unavailable" && (settings.engine === "deepseek" || (settings.engine === "antigravity" && input.effort))) {
              throw new HubError("effort_catalog_unavailable", 409);
            }
            const supportedEffortsFor = (modelId: string): EffortValue[] => {
              const exact = settings.choices.find((choice) => choice.id === modelId);
              return exact ? exact.efforts : settings.customEfforts;
            };
            // AGY effort selects a sibling for each affected model family.
            // Validate the entire change, including archived chats, before the
            // Gateway commits the Bot default.
            const agy = settings.engine === "antigravity";
            const presetFor = (model: string) => antigravityPresets(settings.choices, model)
              .find(choice => choice.effort === input.effort)?.id;
            const preset = agy && input.effort ? presetFor(settings.model) : undefined;
            if (input.effort && (agy ? !preset : !supportedEffortsFor(settings.model).includes(input.effort))) {
              throw new HubError("effort_incompatible", 409);
            }
            const presetModels = new Map<string, string>();
            if (input.effort) {
              const convModels = await this.store.botConversationModelOverrides(botId);
              for (const { model } of convModels) {
                if (agy) {
                  const sibling = presetFor(model);
                  if (!sibling) throw new HubError("effort_incompatible", 409);
                  presetModels.set(model, sibling);
                } else if (!supportedEffortsFor(model).includes(input.effort)) {
                  throw new HubError("effort_incompatible", 409);
                }
              }
            }
            const nextEffort: EffortValue = agy ? "" : input.effort;
            const nextModel = preset ?? settings.model;
            const readSettings = async () => agy
              ? modelResultSchema.parse(await settingsRpc("model.get", {}))
              : effortResultSchema.parse(await settingsRpc("effort.get", {}));
            const writeSettings = async (revision: string, model: string, effort: EffortValue) => agy
              ? modelResultSchema.parse(await settingsRpc("model.set", { revision, model, effort }))
              : effortResultSchema.parse(await settingsRpc("effort.set", { revision, effort }));
            let applied: ModelSettings | Extract<z.infer<typeof effortResultSchema>, { ok: true }>["settings"];
            try {
              const result = await writeSettings(settings.revision, nextModel, nextEffort);
              if (!result.ok) throw new HubError(result.error, 409);
              applied = result.settings;
            } catch (err) {
              if (err instanceof HubError && (err.status >= 400 && err.status < 500 || this.confirmedGatewayTimeouts.has(err))) throw err;
              const probe = await readSettings().catch(() => undefined);
              if (probe?.ok && probe.settings.revision !== settings.revision && probe.settings.effort === nextEffort
                  && (!agy || probe.settings.model === nextModel)) {
                applied = probe.settings;
              } else {
                if (!probe?.ok) {
                  await this.store.db.serial(() => this.store.db.run(
                    "INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                    [`pending-global-clear:${botId}:effort`, JSON.stringify({
                      effort: nextEffort, priorEffort: settings.effort, priorRevision: settings.revision,
                      ...(agy ? { model: nextModel, priorModel: settings.model, presetModels: [...presetModels] } : {}),
                    })],
                  )).catch(() => undefined);
                }
                throw err;
              }
            }
            const { engine, model: botModel, effort: appliedEffort } = applied;
            let tx: { cleared: Conversation[] };
            try {
              tx = await this.store.updateBotAndClearConversationOverrides(
                userId,
                botId,
                { engine, model: botModel, effort: appliedEffort },
                "effort",
                { presetModels },
                validateInQueue,
              );
              await this.store.db.run("DELETE FROM meta WHERE key=?", [`pending-global-clear:${botId}:effort`]).catch(() => undefined);
            } catch (dbErr) {
              const priorEffort = agy && !supportedEffortsFor(settings.model).includes(settings.effort) ? "" : settings.effort;
              await writeSettings(applied.revision, settings.model, priorEffort).catch(() => undefined);
              throw dbErr;
            }
            await this.broadcastBotStatus(botId);
            for (const changed of tx.cleared) {
              await this.broadcastConversation(changed, client => client.conversationIds.has(changed.id));
            }
            const currentConv = tx.cleared.find((c) => c.id === conversationId) ?? await this.store.conversation(userId, conversationId);
            await this.store.audit("bot.effort_updated", session.deviceId, { botId, conversationId, scope: "global", effort: appliedEffort, clearedConversations: tx.cleared.length });
            await reply(200, { conversation: currentConv, settings: applied, scope: "global" });
            return;
          }

          if (bot.engine === "pi") {
            // Pi manages per-conversation thinking natively via /pi-session against each
            // conversation's active model; never store a competing Hub effort override.
            throw new HubError("effort_pi_session_managed", 409);
          }
          const freshConv = await this.store.conversation(userId, conversationId);
          const effectiveOverrideModel = freshConv.modelOverrides?.[botId];
          if (bot.engine === "antigravity") {
            if (input.effort) {
              const modelRes = modelResultSchema.parse(await settingsRpc("model.get", {}));
              if (!modelRes.ok) throw new HubError(modelRes.error, 409);
              if (modelRes.settings.catalogStatus === "unavailable") throw new HubError("effort_catalog_unavailable", 409);
              if (!antigravityPresets(modelRes.settings.choices, effectiveOverrideModel || modelRes.settings.model)
                .some(preset => preset.effort === input.effort)) throw new HubError("effort_incompatible", 409);
            }
          } else if (input.effort) {
            // Validate against this conversation's EFFECTIVE model (model override or Bot default),
            // not only the Bot default model (#343).
            if (effectiveOverrideModel) {
              const modelRes = modelResultSchema.parse(await settingsRpc("model.get", {}));
              if (!modelRes.ok) throw new HubError(modelRes.error, 409);
              if (modelRes.settings.engine === "deepseek" && modelRes.settings.catalogStatus === "unavailable") {
                throw new HubError("effort_catalog_unavailable", 409);
              }
              const exact = modelRes.settings.choices.find((choice) => choice.id === effectiveOverrideModel);
              const supported = exact ? exact.efforts : modelRes.settings.customEfforts;
              if (!supported.includes(input.effort)) {
                throw new HubError("effort_incompatible", 409);
              }
            } else {
              const result = effortResultSchema.parse(await settingsRpc("effort.get", {}));
              if (!result.ok) throw new HubError(result.error, 409);
              if (result.settings.engine === "deepseek" && result.settings.catalogStatus === "unavailable") {
                throw new HubError("effort_catalog_unavailable", 409);
              }
              if (!result.settings.choices.includes(input.effort)) {
                throw new HubError("effort_incompatible", 409);
              }
            }
          } else if (effectiveOverrideModel) {
            // Resetting to "Use Bot default" makes this conversation inherit the Bot's current
            // default effort: validate that inherited effort against this conversation's model
            // override so resetting cannot leave an unrunnable combination (#343).
            const modelRes = modelResultSchema.parse(await settingsRpc("model.get", {}));
            if (!modelRes.ok) throw new HubError(modelRes.error, 409);
            const inheritedEffort = modelRes.settings.effort;
            if (inheritedEffort) {
              const exact = modelRes.settings.choices.find((choice) => choice.id === effectiveOverrideModel);
              const supported = exact ? exact.efforts : modelRes.settings.customEfforts;
              if (!supported.includes(inheritedEffort)) {
                throw new HubError("effort_incompatible", 409);
              }
            }
          }
          const updated = await this.store.updateConversationEffort(userId, conversationId, botId, input.effort, validateInQueue);
          await this.broadcastConversation(updated, client => client.conversationIds.has(updated.id));
          await this.store.audit("conversation.effort_updated", session.deviceId, { conversationId, botId, effort: input.effort });
          await reply(200, { conversation: updated, scope: "conversation" });
        }, scope === "global", true);
        return;
      }
      if (route === "/api/agent-buses" && (req.method === "GET" || req.method === "POST")) {
        await requireOwner();
        if (req.method === "GET") { await reply(200, { items: await this.agentBuses.list(userId, validateInQueue) }); return; }
        const workspace = await this.agentBuses.create(userId, await this.jsonBody(req), validateInQueue);
        await this.store.audit("agent_bus.saved", session.deviceId, { workspaceId: workspace.id });
        await reply(200, workspace); return;
      }
      const agentBus = route.match(/^\/api\/agent-buses\/([A-Za-z0-9_-]+)(\/runs(?:\/([A-Za-z0-9_-]+)\/stop)?)?$/);
      if (agentBus && (agentBus[2] ? req.method === "POST" : ["GET", "PUT", "DELETE"].includes(req.method ?? ""))) {
        await requireOwner();
        const workspaceId = agentBus[1]!, runId = agentBus[3];
        if (runId) {
          const run = await this.agentBuses.stop(userId, workspaceId, runId, await this.jsonBody(req), validateInQueue);
          await this.store.audit("agent_bus.run_stop", session.deviceId, { workspaceId, runId, status: run.status });
          await reply(200, run); return;
        }
        if (agentBus[2]) {
          const run = await this.agentBuses.start(userId, workspaceId, await this.jsonBody(req), validateInQueue);
          await this.store.audit("agent_bus.run_started", session.deviceId, { workspaceId, runId: run.id, messageId: run.messageId });
          await reply(200, run); return;
        }
        if (req.method === "GET") { await reply(200, await this.agentBuses.detail(userId, workspaceId, validateInQueue)); return; }
        if (req.method === "PUT") {
          const workspace = await this.agentBuses.update(userId, workspaceId, await this.jsonBody(req), validateInQueue);
          await this.store.audit("agent_bus.saved", session.deviceId, { workspaceId });
          await reply(200, workspace); return;
        }
        const removed = await this.agentBuses.remove(userId, workspaceId, await this.jsonBody(req), validateInQueue);
        await this.store.audit("agent_bus.deleted", session.deviceId, { workspaceId });
        await reply(200, removed); return;
      }
      if (req.method === "GET" && route === "/api/teamworks/participant") {
        await requireOwner();
        await reply(200, await this.teamworkParticipants.detail(userId, Object.fromEntries(url.searchParams), validateInQueue));
        return;
      }
      const participant = route.match(/^\/api\/teamworks\/participant\/(prepare|start|stop|reply|resume)$/);
      if (req.method === "POST" && participant) {
        await requireOwner();
        const action = participant[1]!;
        const input = await this.jsonBody(req, MAX_GROUP_MAIL_REQUEST_BYTES);
        const result = await this.teamworkParticipants.owner(userId, session.deviceId, action, input, validateInQueue);
        await this.store.audit(`teamwork.participant_${action}`, session.deviceId, {
          workflowId: (input as { workflowId: string }).workflowId, runId: (input as { runId: string }).runId,
        });
        await reply(200, result);
        return;
      }
      if (req.method === "POST" && route === "/api/teamworks/participants") {
        await requireOwner();
        const input = z.object({ workflowId: idSchema, runId: idSchema, attempt: idSchema.optional(), targetKey: teamworkHostKeySchema }).strict()
          .parse(await this.jsonBody(req, 2048));
        await this.teamworks.registerParticipant(userId, input.workflowId, input.runId, input.attempt, input.targetKey, validateInQueue);
        await reply(200, { ok: true });
        return;
      }
      if (req.method === "POST" && route === "/api/teamworks/dispatch") {
        await requireOwner();
        const { message, titledConversation } = await this.botMessages.admitTeamworkDispatch(userId, await this.jsonBody(req), validateInQueue);
        if (titledConversation) await this.broadcastConversation(titledConversation, client => client.conversationIds.has(titledConversation.id));
        await reply(200, { messageId: message.id });
        return;
      }
      if (req.method === "GET" && route === "/api/teamworks/reply-status") {
        await requireOwner();
        const { conversationId, botId, replyId, parentId, count } = z.object({
          conversationId: idSchema, botId: idSchema, replyId: idSchema, parentId: idSchema,
          count: z.coerce.number().int().positive(),
        }).strict().parse(Object.fromEntries(url.searchParams));
        await serial(async () => {
          await this.store.requireMember(userId, conversationId);
          // Check the original sibling set, including tombstones. Never
          // return hidden message IDs or their contents to the caller.
          const proof = await this.store.db.get(`
            SELECT 1 FROM messages m
            LEFT JOIN message_deletions d ON d.message_id=m.id AND d.user_id=?
            WHERE m.conversation_id=? AND m.author_type='bot' AND m.author_id=? AND m.reply_to=?
            GROUP BY m.reply_to HAVING COUNT(*)=? AND MAX(m.id=?)=1
              AND SUM(m.status='deleted' OR d.message_id IS NOT NULL)=0`,
          [userId, conversationId, botId, parentId, count, replyId]);
          this.json(res, 200, { complete: !!proof });
        });
        return;
      }
      if (req.method === "GET" && route === "/api/teamworks/input-status") {
        await requireOwner();
        const { conversationId, botId, clientMsgId, receiptOnly } = z.object({
          conversationId: idSchema, botId: idSchema, clientMsgId: idSchema, receiptOnly: z.literal("1").optional(),
        }).strict().parse(Object.fromEntries(url.searchParams));
        // An inactive turn can still have executed. Only an explicit absence
        // of the owner's input (including deleted messages) can clear a reservation.
        if (receiptOnly) {
          await serial(async () => {
            await this.store.requireMember(userId, conversationId);
            const received = await this.store.db.get(
              "SELECT 1 FROM messages WHERE conversation_id=? AND author_type='user' AND author_id=? AND client_msg_id=?",
              [conversationId, userId, clientMsgId]);
            this.json(res, 200, { received: !!received });
          });
          return;
        }
        const input = await serial(async () => {
          await this.store.requireMember(userId, conversationId);
          return this.store.db.get<{ id: string }>(`
            SELECT m.id FROM messages m
            WHERE m.conversation_id=? AND m.author_type='user' AND m.author_id=? AND m.client_msg_id=? AND m.status!='deleted'`,
          [conversationId, userId, clientMsgId]);
        });
        const state = input ? await this.readTeamworkInputStatus(botId, conversationId, input.id) : "inactive";
        // A permission change during the worker RPC must not disclose its result.
        await serial(async () => {
          await this.store.requireMember(userId, conversationId);
          this.json(res, 200, { state });
        });
        return;
      }
      if (req.method === "POST" && (route === "/api/teamworks/attest" || route === "/api/teamworks/handoff")) {
        await requireOwner();
        const body = await this.jsonBody(req);
        const result = route === "/api/teamworks/attest"
          ? await this.botMessages.attestTeamwork(userId, body, validateInQueue)
          : await this.botMessages.admitTeamworkHandoff(userId, body, validateInQueue);
        await reply(200, result);
        return;
      }
      if (route === "/api/teamworks" && (req.method === "GET" || req.method === "POST")) {
        await requireOwner();
        if (req.method === "GET") {
          const textReply = url.searchParams.get("textReply") === "1";
          const items = await this.teamworks.list(userId, validateInQueue);
          const summary = url.searchParams.get("summary") === "1";
          await reply(200, { items: items.map(item => {
            const readable = teamworkWorkflowForReader(item, textReply);
            return summary ? teamworkWorkflowSummary(readable) : readable;
          }) });
          return;
        }
        const workflow = await this.teamworks.create(userId, await this.jsonBody(req), validateInQueue);
        await this.store.audit("teamwork.saved", session.deviceId, { workflowId: workflow.id });
        await reply(200, workflow); return;
      }
      const teamwork = route.match(/^\/api\/teamworks\/([A-Za-z0-9_-]+)(\/runs(?:\/(start)|\/([A-Za-z0-9_-]+)\/(stop|retry|reply))?)?$/);
      if (teamwork && (teamwork[2] ? req.method === "POST" : ["GET", "PUT", "DELETE"].includes(req.method ?? ""))) {
        await requireOwner();
        const workflowId = teamwork[1]!;
        if (teamwork[3] === "start") {
          const run = await this.teamworkRunner.start(userId, workflowId, await this.jsonBody(req), validateInQueue);
          await this.store.audit("teamwork.run_started", session.deviceId, { workflowId, runId: run.id });
          await reply(200, run); return;
        }
        if (teamwork[4] && teamwork[5] === "reply") {
          await this.teamworkRunner.answerTextQuestion(userId, workflowId, teamwork[4], await this.jsonBody(req));
          await this.store.audit("teamwork.text_reply", session.deviceId, { workflowId, runId: teamwork[4] });
          await reply(200, { ok: true }); return;
        }
        if (teamwork[4] && teamwork[5] === "retry") {
          const run = await this.teamworks.claimRetry(userId, workflowId, teamwork[4], await this.jsonBody(req), validateInQueue);
          await this.store.audit("teamwork.retry_claimed", session.deviceId, { workflowId, runId: run.id });
          await reply(200, run); return;
        }
        if (teamwork[4] && teamwork[5] === "stop") {
          const run = await this.teamworkRunner.stop(userId, workflowId, teamwork[4], await this.jsonBody(req), validateInQueue);
          await this.store.audit("teamwork.run_stopped", session.deviceId, { workflowId, runId: run.id });
          await reply(200, run); return;
        }
        if (teamwork[2]) {
          const run = await this.teamworks.saveRun(userId, workflowId, await this.jsonBody(req), validateInQueue);
          await this.store.audit("teamwork.run_saved", session.deviceId, { workflowId, runId: run.id, status: run.status });
          if (run.status === "stopped") this.trackTask(this.teamworkRunner.cancelStoppedWork(run).catch(() => emptyTeamworkCancellation()));
          await reply(200, run); return;
        }
        if (req.method === "GET") {
          const detail = await this.teamworks.detail(userId, workflowId, validateInQueue);
          await reply(200, teamworkDetailForReader(detail, url.searchParams.get("textReply") === "1"));
          return;
        }
        if (req.method === "PUT") {
          const workflow = await this.teamworks.update(userId, workflowId, await this.jsonBody(req), validateInQueue);
          await this.store.audit("teamwork.saved", session.deviceId, { workflowId });
          await reply(200, teamworkWorkflowForReader(workflow, url.searchParams.get("textReply") === "1")); return;
        }
        const removed = await this.teamworks.remove(userId, workflowId, await this.jsonBody(req), validateInQueue);
        await this.store.audit("teamwork.deleted", session.deviceId, { workflowId });
        await reply(200, removed); return;
      }
      const collaboration = route.match(/^\/api\/bots\/([A-Za-z0-9_-]+)\/collaboration$/);
      if (collaboration && (req.method === "GET" || req.method === "PUT")) {
        await requireOwner();
        if (!this.botManager) throw new HubError("collaboration_managed_only", 403);
        const botId = collaboration[1]!;
        if (req.method === "PUT") {
          await saveCollaboration(this.botManager, userId, botId, await this.jsonBody(req), () => this.auth.validateSession(session));
          await this.store.audit("bot.collaboration_updated", session.deviceId, { botId });
        }
        await reply(200, await readCollaboration(this.botManager, userId, botId)); return;
      }
      const capabilities = route.match(/^\/api\/bots\/([A-Za-z0-9_-]+)\/capabilities$/);
      if (capabilities && req.method === "GET") {
        await requireOwner();
        const botId = capabilities[1]!;
        if (!(await this.store.bots(userId)).some((b) => b.id === botId)) throw new HubError("bot_forbidden", 403);
        z.object({}).strict().parse(Object.fromEntries(url.searchParams));
        const managed = this.botManager && await this.botManager.owns(botId);
        const result = await this.callBot(botId, "capabilities", {}).catch((error: unknown) => {
          if (!managed) throw error;
          return readBotCapabilities(path.join(this.options.stateDir, "bots", botId), { offline: true });
        });
        await reply(200, botCapabilitiesSchema.parse(result)); return;
      }
      const dashboard = route.match(/^\/api\/bots\/([A-Za-z0-9_-]+)\/dashboard$/);
      if (dashboard && req.method === "GET") {
        await requireOwner();
        const botId = dashboard[1]!;
        const bot = (await this.store.bots(userId)).find((b) => b.id === botId);
        if (!bot) throw new HubError("bot_forbidden", 403);
        z.object({}).strict().parse(Object.fromEntries(url.searchParams));
        const managed = this.botManager && await this.botManager.owns(botId);
        const result = bot.online
          ? await this.callBot(botId, "dashboard", {}).catch((error: unknown) => { if (!managed) throw error; return readBotDashboard(path.join(this.options.stateDir, "bots", botId)); })
          : managed ? await readBotDashboard(path.join(this.options.stateDir, "bots", botId)) : (() => { throw new HubError("bot_offline", 503); })();
        await reply(200, botDashboardSchema.parse(result)); return;
      }
      const diagnostics = route.match(/^\/api\/bots\/([A-Za-z0-9_-]+)\/diagnostics$/);
      if (diagnostics && req.method === "GET") {
        await requireOwner();
        const botId = diagnostics[1]!;
        if (!(await this.store.bots(userId)).some((b) => b.id === botId)) throw new HubError("bot_forbidden", 403);
        const query = diagnosticQuerySchema.parse(Object.fromEntries(url.searchParams));
        const page = this.botManager && await this.botManager.owns(botId)
          ? await readBotDiagnostics(path.join(this.options.stateDir, "bots", botId), query)
          : await this.callBot(botId, "diagnostics", query);
        await reply(200, diagnosticPageSchema.parse(page)); return;
      }
      if (route === "/api/ops/logs" && req.method === "GET") { await requireOwner(); await reply(200, { text: redactSecrets(String(await hubServiceCommand("logs", this.options.stateDir, ""))) }); return; }
      const operation = route.match(/^\/api\/bots\/([A-Za-z0-9_-]+)\/(sessions|restart|service-status)$/);
      if (operation) {
        await requireOwner(); const botId = operation[1]!;
        if (!(await this.store.bots(userId)).some((b) => b.id === botId)) throw new HubError("bot_forbidden", 403);
        if (operation[2] === "sessions" && req.method === "GET") { await reply(200, await this.callBot(botId, "sessions", {})); return; }
        if (operation[2] === "service-status" && req.method === "GET") { await reply(200, this.botManager && await this.botManager.owns(botId) ? this.botManager.serviceStatus(botId) : await this.callBot(botId, "service.status", {})); return; }
        if (operation[2] === "restart" && (req.method === "GET" || req.method === "DELETE")) {
          const manager = this.botManager;
          if (!manager || !await manager.owns(botId)) throw new HubError("restart_control_unsupported", 404);
          if (req.method === "GET") { await reply(200, await manager.restartStatus(botId)); return; }
          const { generation } = botRestartCancelSchema.parse(await this.jsonBody(req));
          const status = await manager.cancelRestart(botId, generation, validate);
          await this.store.audit("instance.restart_cancelled", session.deviceId, { botId });
          await reply(200, status); return;
        }
        if (operation[2] === "restart" && req.method === "POST") {
          const input = z.object({ receiptId: idSchema }).strict().parse(await this.jsonBody(req));
          await this.store.audit("instance.restart_requested", session.deviceId, { botId, deferred: true });
          if (this.botManager && await this.botManager.owns(botId)) await reply(200, await this.botManager.restart(botId, input.receiptId, validate));
          else { await validate(); await reply(200, await this.callBot(botId, "restart", input)); }
          return;
        }
      }
      if (route === "/api/devices/rename" && req.method === "PATCH") {
        const input = z.object({ deviceId: idSchema, name: hostNameSchema }).strict().parse(await this.jsonBody(req));
        const result = await transaction(async () => {
          const device = await this.store.db.get<{ id: string; public_key: string }>("SELECT id,public_key FROM devices WHERE id=? AND user_id=?", [input.deviceId, userId]);
          if (!device) throw new HubError("device_not_found", 404);
          if ((await this.auth.localDesktopControllersInTransaction(true)).has(input.deviceId)) throw new HubError("host_device_name_managed", 409);
          const result = await this.store.db.run("UPDATE devices SET name=? WHERE id=? AND user_id=?", [input.name, input.deviceId, userId]);
          await markDeviceNameAlias(this.store.db, device);
          return result;
        });
        if (!result.changes) throw new HubError("device_not_found", 404);
        await this.store.audit("device.renamed", session.deviceId, { deviceId: input.deviceId }); await reply(200, { ok: true }); return;
      }
      if (route === "/api/notifications" && req.method === "GET") {
        const { preferences, mutedConversations, mutedBots } = await serial(async () => ({
          preferences: await this.store.db.get<{ preferences_json: string | null; options_json: string | null }>("SELECT p.preferences_json,o.options_json FROM devices d LEFT JOIN device_preferences p ON p.device_id=d.id LEFT JOIN device_notification_options o ON o.device_id=d.id WHERE d.id=?", [session.deviceId]),
          mutedConversations: (await this.store.db.all<{ conversation_id: string }>("SELECT conversation_id FROM conversation_members WHERE member_type='user' AND member_id=? AND muted=1", [userId])).map((m) => m.conversation_id),
          mutedBots: (await this.store.db.all<{ bot_id: string }>("SELECT bot_id FROM device_muted_bots WHERE device_id=? ORDER BY bot_id", [session.deviceId])).map((b) => b.bot_id),
        }));
        // `customization` tells clients this Hub stores per-topic and preview options;
        // `botFilter` tells clients this Hub stores per-device muted Bots.
        await reply(200, { customization: true, botFilter: true, preferences: effectivePreferences(preferences?.preferences_json, preferences?.options_json), mutedConversations, mutedBots, providers: { apns: !!this.options.push?.apns, fcm: !!this.options.push?.fcm, webpush: !!this.options.push?.webpush, unifiedpush: !!this.options.push?.unifiedpush }, vapidPublicKey: this.options.push?.webpush?.publicKey,
          // Capability: clients declare their own APNs topic only to Hubs listing it.
          ...(this.options.push?.apns ? { apnsTopics: allowedApnsTopics(this.options.push) } : {}) }); return;
      }
      if (route === "/api/notifications/bots" && req.method === "PUT") {
        const input = notificationBotMuteSchema.parse(await this.jsonBody(req));
        const unique = [...new Set(input.mutedBotIds)].sort();
        await transaction(async () => {
          await this.store.db.run("DELETE FROM device_muted_bots WHERE device_id=?", [session.deviceId]);
          for (const botId of unique) {
            await this.store.db.run("INSERT OR IGNORE INTO device_muted_bots(device_id,bot_id) VALUES(?,?)", [session.deviceId, botId]);
          }
        });
        for (const client of this.clients) if (client.session?.deviceId === session.deviceId) this.publishClient(client, { v: 1, type: "notifications.changed" });
        await reply(200, { ok: true, mutedBots: unique }); return;
      }
      if (route === "/api/notifications" && req.method === "PUT") {
        const preferences = notificationPreferencesSchema.parse(await this.jsonBody(req));
        const { enabled, quietStart, quietEnd, timeZone } = preferences;
        const options = Object.fromEntries(NOTIFICATION_OPTION_KEYS.flatMap(key => preferences[key] === undefined ? [] : [[key, preferences[key]]]));
        await transaction(async () => {
          // device_preferences keeps only fields a same-schema older Hub can parse.
          await this.store.db.run("INSERT INTO device_preferences VALUES(?,?) ON CONFLICT(device_id) DO UPDATE SET preferences_json=excluded.preferences_json", [session.deviceId, JSON.stringify({ enabled, quietStart, quietEnd, timeZone })]);
          // A writer that omits an option (including older clients) keeps its saved value.
          if (Object.keys(options).length) {
            const saved = await this.store.db.get<{ options_json: string }>("SELECT options_json FROM device_notification_options WHERE device_id=?", [session.deviceId]);
            await this.store.db.run("INSERT INTO device_notification_options VALUES(?,?) ON CONFLICT(device_id) DO UPDATE SET options_json=excluded.options_json", [session.deviceId, JSON.stringify({ ...parseNotificationOptions(saved?.options_json), ...options })]);
          }
          // Even disable/re-enable must fence a refresh that started before the
          // user's change. A random receipt prevents an ABA match after DELETE.
          await this.store.db.run("UPDATE push_bindings SET revision=? WHERE device_id=?", [randomUUID(), session.deviceId]);
        });
        for (const client of this.clients) if (client.session?.deviceId === session.deviceId) this.publishClient(client, { v: 1, type: "notifications.changed" });
        await reply(200, { ok: true }); return;
      }
      if (route === "/api/push" && req.method === "GET") {
        const binding = await serial(async () => {
          const row = await this.store.db.get<{ provider: string; revision: string; push_json: string | null }>("SELECT b.provider,b.revision,d.push_json FROM push_bindings b JOIN devices d ON d.id=b.device_id WHERE b.device_id=?", [session.deviceId]);
          const prefs = await this.store.db.get<{ preferences_json: string }>("SELECT preferences_json FROM device_preferences WHERE device_id=?", [session.deviceId]);
          let subscribed = false;
          try { const subscription = pushSubscriptionSchema.safeParse(JSON.parse(row?.push_json ?? "null")); subscribed = subscription.success && subscription.data.provider === row?.provider; } catch { /* Invalid legacy subscriptions need explicit recovery. */ }
          return { provider: row?.provider ?? null, revision: row?.revision ?? null, enabled: parsePreferences(prefs?.preferences_json).enabled, subscribed };
        });
        await reply(200, binding); return;
      }
      if (route === "/api/push" && req.method === "PATCH") {
        const { expectedRevision, ...subscription } = pushRotationSchema.parse(await this.jsonBody(req));
        try { assertApnsTopicAllowed(subscription, this.options.push ?? {}); } catch { throw new HubError("push_subscription_not_allowed"); }
        await transaction(async () => {
          const row = await this.store.db.get<{ provider: string; revision: string; push_json: string | null; preferences_json: string | null }>("SELECT b.*,d.push_json,p.preferences_json FROM push_bindings b JOIN devices d ON d.id=b.device_id LEFT JOIN device_preferences p ON p.device_id=d.id WHERE b.device_id=?", [session.deviceId]);
          if (!row || row.revision !== expectedRevision || row.provider !== subscription.provider || !parsePreferences(row.preferences_json).enabled) throw new HubError("push_binding_changed", 409);
          const value = JSON.stringify(subscription);
          if (row.push_json !== value) {
            await this.store.db.run("UPDATE devices SET push_json=? WHERE id=?", [value, session.deviceId]);
            await this.store.db.run("UPDATE push_bindings SET revision=? WHERE device_id=?", [randomUUID(), session.deviceId]);
          }
        });
        await reply(200, { ok: true }); return;
      }
      if (route === "/api/push" && req.method === "PUT") {
        const input = await this.jsonBody(req);
        let subscription; try { subscription = validatePushDestination(input, this.options.push ?? {}); } catch { throw new HubError("push_subscription_not_allowed"); }
        await transaction(async () => {
          await this.store.db.run("UPDATE devices SET push_json=? WHERE id=? AND revoked=0", [JSON.stringify(subscription), session.deviceId]);
          await this.store.db.run("INSERT INTO push_bindings VALUES(?,?,?) ON CONFLICT(device_id) DO UPDATE SET provider=excluded.provider,revision=excluded.revision", [session.deviceId, subscription.provider, randomUUID()]);
        });
        for (const client of this.clients) if (client.session?.deviceId === session.deviceId) this.publishClient(client, { v: 1, type: "notifications.changed" });
        await this.store.audit("push.registered", session.deviceId, { provider: subscription.provider }); await reply(200, { ok: true }); return;
      }
      if (route === "/api/push" && req.method === "DELETE") {
        await transaction(async () => {
          await this.store.db.run("UPDATE devices SET push_json=NULL WHERE id=?", [session.deviceId]);
          await this.store.db.run("DELETE FROM push_bindings WHERE device_id=?", [session.deviceId]);
          await this.store.db.run("UPDATE push_outbox SET status='cancelled' WHERE device_id=? AND status='pending'", [session.deviceId]);
        });
        for (const client of this.clients) if (client.session?.deviceId === session.deviceId) this.publishClient(client, { v: 1, type: "notifications.changed" });
        await reply(200, { ok: true }); return;
      }
      if (route === "/api/conversations/mute" && req.method === "PUT") {
        const input = z.object({ conversationId: idSchema, muted: z.boolean() }).strict().parse(await this.jsonBody(req));
        await transaction(async () => { await this.store.requireMember(userId, input.conversationId); await this.store.db.run("UPDATE conversation_members SET muted=? WHERE conversation_id=? AND member_type='user' AND member_id=?", [Number(input.muted), input.conversationId, userId]); });
        // Conversation mute belongs to the user; device notification options do
        // not. Invalidate only this user's devices, then reload their own options.
        for (const client of this.clients) if (client.session?.userId === userId) this.publishClient(client, { v: 1, type: "notifications.changed" });
        await reply(200, { ok: true }); return;
      }
      if (route === PAIRING_INVITES_PATH && (req.method === "POST" || req.method === "GET")) {
        await requireOwner();
        const result = req.method === "POST" ? await this.auth.issuePairingInvite(session, await this.jsonBody(req, 4096)) : await this.auth.listPairingInvites(session);
        await reply(req.method === "POST" ? 201 : 200, result); return;
      }
      if (route === PAIRING_INVITE_REVOKE_PATH && req.method === "POST") {
        await requireOwner(); await reply(200, await this.auth.revokePairingInvite(session, await this.jsonBody(req, 4096))); return;
      }
      if (route === "/api/devices" && req.method === "GET") { await requireOwner(); await reply(200, await this.store.devices(userId)); return; }
      if (route === "/api/devices/pending" && req.method === "GET") {
        await requireOwner();
        // Pairing codes are known only to the requesting device. Owners can
        // review the exact pending identity before entering its displayed code.
        const pending = await serial(() => this.store.db.all<{ deviceId: string; name: string; platform: string; publicKey: string; expiresAt: number }>(
          "SELECT device_id AS deviceId,name,platform,public_key AS publicKey,expires_at AS expiresAt FROM pairing_requests WHERE status='pending' AND expires_at>? ORDER BY expires_at LIMIT 256", [Date.now()]));
        await reply(200, pending); return;
      }
      if (route === "/api/devices/challenge" && req.method === "POST") {
        await requireOwner();
        await reply(200, await this.auth.prepareDeviceAction(await this.jsonBody(req), token!, session)); return;
      }
      if (route === "/api/devices/approve" && req.method === "POST") {
        const input = z.object({ code: z.string().regex(/^\d{8}$/), proof: deviceActionProofSchema.optional() }).strict().parse(await this.jsonBody(req));
        await reply(200, { deviceId: await this.auth.approve(input.code, userId, undefined, session, input.proof) }); return;
      }
      if (route === "/api/devices/revoke" && req.method === "POST") {
        const input = z.object({ deviceId: idSchema, proof: deviceActionProofSchema.optional() }).strict().parse(await this.jsonBody(req));
        await this.auth.revoke(input.deviceId, userId, session, input.proof);
        // Self-revocation intentionally invalidates its own session. Return only
        // the committed acknowledgment, not an authorization error after success.
        if (input.deviceId === session.deviceId) this.json(res, 200, { ok: true });
        else await reply(200, { ok: true });
        return;
      }
      if (route === "/api/conversations" && req.method === "GET") { await reply(200, await this.store.conversations(userId, { hidden: new URL(req.url ?? "/", "http://hub").searchParams.get("hidden") === "1" })); return; }
      if (route === "/api/conversation-files" && req.method === "GET") {
        const query = conversationFilesQuerySchema.parse(Object.fromEntries(url.searchParams));
        await reply(200, await conversationFiles(this.store, userId, query)); return;
      }
      if (route === "/api/search/page" && req.method === "GET") {
        const { q, cursor, ...filters } = searchPageQuerySchema.parse(Object.fromEntries(url.searchParams));
        const results = await this.store.searchPage(userId, q, filters, cursor);
        await this.auth.validateSession(session); await reply(200, results); return;
      }
      if (route === "/api/search" && req.method === "GET") {
        const { q, ...filters } = searchQuerySchema.parse(Object.fromEntries(url.searchParams));
        const results = await this.store.search(userId, q, filters);
        // A device can be revoked while the independent read queue is busy.
        await this.auth.validateSession(session); await reply(200, results); return;
      }
      if (route === "/api/link-preview" && req.method === "POST") {
        const input = z.object({ conversationId: idSchema, url: linkUrlSchema }).strict().parse(await this.jsonBody(req));
        await reply(200, await this.linkPreviews.prepare(userId, input.conversationId, input.url)); return;
      }
      const crossForward = route.match(/^\/api\/conversations\/([A-Za-z0-9_-]+)\/forward-cross-host$/);
      if (crossForward && req.method === "POST") {
        const result = await this.attachments.forwardCrossHost(
          userId,
          idSchema.parse(crossForward[1]!),
          await this.jsonBody(req, MAX_FRAME_BYTES * 4),
          validateInQueue,
        );
        await reply(result.duplicate ? 200 : 201, result);
        return;
      }
      const forwardUploads = route.match(/^\/api\/conversations\/([A-Za-z0-9_-]+)\/forward-cross-host\/([A-Za-z0-9_-]+)\/uploads$/);
      if (forwardUploads) {
        const conversationId = idSchema.parse(forwardUploads[1]);
        const clientMsgId = idSchema.parse(forwardUploads[2]);
        if (req.method === "POST") {
          await reply(201, await this.attachments.create(userId, await this.jsonBody(req), validateInQueue, { conversationId, clientMsgId }));
          return;
        }
        if (req.method === "DELETE") {
          await reply(200, await this.attachments.cancelCrossHostUploads(userId, conversationId, clientMsgId, validateInQueue));
          return;
        }
      }
      if (route === "/api/uploads" && req.method === "POST") { await reply(201, await this.attachments.create(userId, await this.jsonBody(req), validateInQueue)); return; }
      const upload = route.match(/^\/api\/uploads\/([A-Za-z0-9_-]+)(?:\/(complete|\d+))?$/);
      if (upload) {
        const id = upload[1]!;
        if (!upload[2] && req.method === "GET") { await reply(200, await this.attachments.status(userId, id)); return; }
        if (upload[2] === "complete" && req.method === "POST") { const row = await this.attachments.complete(userId, id, validate); await reply(200, { id: row.id, sha256: row.sha256, size: row.size }); return; }
        if (upload[2] && req.method === "PUT") { await this.attachments.putChunk(userId, id, Number(upload[2]), await this.body(req, CHUNK_BYTES), validate); await reply(200, { ok: true }); return; }
      }
      const attachment = route.match(/^\/api\/attachments\/([A-Za-z0-9_-]+)$/);
      if (attachment && req.method === "GET") {
        const file = await this.attachments.download({ userId }, attachment[1]!);
        const controller = new AbortController(); this.downloads.set(controller, session);
        try {
          await validate(); controller.signal.throwIfAborted();
          const selected = attachmentResponse(file.row.size, file.row.sha256, req.headers.range, req.headers["if-range"]);
          res.writeHead(selected.status, { ...selected.headers, "Content-Type": file.row.mime, "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(file.row.name).replace(/['()*]/g, character => `%${character.charCodeAt(0).toString(16).toUpperCase()}`)}`, "X-Content-Type-Options": "nosniff", "Cache-Control": "private, no-store", "Content-Security-Policy": "default-src 'none'; sandbox" });
          if (selected.status === 416) res.end();
          else await pipeline(createReadStream(file.path, { start: selected.start, end: selected.end }), res, { signal: controller.signal });
        } catch (error) { throw controller.signal.aborted ? controller.signal.reason : error; }
        finally { this.downloads.delete(controller); }
        return;
      }
      throw new HubError("not_found", 404);
    } catch (error) { await this.store.audit("http.rejected", session.deviceId, { code: error instanceof HubError ? error.code : "invalid_request" }); throw error; }
    finally { this.requestGuards.delete(req); }
  }
  private async staticFile(route: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.options.clientDir) throw new HubError("not_found", 404);
    const relative = route === "/" ? "index.html" : decodeURIComponent(route.slice(1));
    const root = path.resolve(this.options.clientDir); const file = path.resolve(root, relative);
    if (!file.startsWith(root + path.sep)) throw new HubError("not_found", 404);
    const metadata = await stat(file).catch(() => undefined); if (!metadata?.isFile()) throw new HubError("not_found", 404);
    const mime = ({ ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".wasm": "application/wasm", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".webp": "image/webp", ".woff2": "font/woff2" } as Record<string, string>)[path.extname(file)] ?? "application/octet-stream";
    if (relative === "design-loader.html") {
      // Fixed trusted redirect only; project code runs in the subsequent opaque
      // data document. Its restrictive meta CSP is intentionally independent.
      res.writeHead(200, { "Content-Type": "text/html", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "Content-Security-Policy": "frame-ancestors 'self'" });
      res.end(await readFile(file)); return;
    }
    if (relative === "widget-sandbox.html") {
      res.writeHead(200, { "Content-Type": "text/html", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer",
        "Content-Security-Policy": "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval'; worker-src blob:; style-src 'unsafe-inline' https:; img-src data: https:; media-src https:; font-src data: https:; connect-src https: wss:; frame-src about:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'; sandbox allow-scripts" });
      res.end(await readFile(file)); return;
    }
    if (relative === "plugin-sandbox.html") {
      res.setHeader("X-DNS-Prefetch-Control", "off");
      res.writeHead(200, { "Content-Type": "text/html", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer",
        "Content-Security-Policy": "default-src 'none'; script-src 'unsafe-inline' 'wasm-unsafe-eval'; worker-src 'none'; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:; connect-src https: wss:; child-src about:; frame-src about:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'; sandbox allow-scripts allow-forms" });
      res.end(await readFile(file)); return;
    }
    if (relative === "html-preview-sandbox.html") {
      res.setHeader("X-DNS-Prefetch-Control", "off");
      res.writeHead(200, { "Content-Type": "text/html", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer",
        "Content-Security-Policy": "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval'; worker-src 'none'; style-src 'unsafe-inline' data:; img-src data: blob:; media-src data:; font-src data:; connect-src 'none'; child-src about:; frame-src about:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'; sandbox allow-scripts" });
      res.end(await readFile(file)); return;
    }
    if (/^assets\/canvas-node\.worker-[A-Za-z0-9_-]+\.js$/.test(relative)) {
      res.writeHead(200, { "Content-Type": mime, "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'none'; worker-src 'none'" });
      res.end(await readFile(file)); return;
    }
    const localConnect = this.options.tls ? "" : " http://127.0.0.1:* ws://127.0.0.1:* http://localhost:* ws://localhost:*";
    const compressible = req.method === "GET" && relative.startsWith("assets/") && [".js", ".mjs", ".css"].includes(path.extname(file))
      && metadata.size >= 4 * 1024 && metadata.size <= 4 * 1024 * 1024;
    const encoding = req.headers["accept-encoding"];
    const compressed = compressible && acceptsGzip(encoding) ? await this.staticEncoding.gzip(file, metadata) : undefined;
    const bytes = compressed ?? await readFile(file);
    res.writeHead(200, { "Content-Type": mime, "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer",
      "Content-Security-Policy": `default-src 'self'; connect-src 'self' https: wss:${localConnect}; img-src 'self' blob: data:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; frame-src 'self' blob: data:; font-src 'self' data:; frame-ancestors 'none'`,
      ...(compressible ? { Vary: "Accept-Encoding", "Content-Length": bytes.length } : {}),
      ...(compressed ? { "Content-Encoding": "gzip" } : {}),
    });
    res.end(bytes);
  }
  private async instanceHttp(req: IncomingMessage, res: ServerResponse, route: string): Promise<void> {
    if (!isLoopback(req.socket.remoteAddress ?? "")) throw new HubError("instance_unauthorized", 401);
    const credentials = req.headers.authorization?.match(/^Instance ([A-Za-z0-9_-]+):([A-Za-z0-9_-]{32,256})$/);
    const botId = credentials?.[1];
    const record = botId ? await this.store.db.serial(() => this.store.db.get<{ secret_hash: string }>("SELECT secret_hash FROM bots WHERE id=? AND deleted_at IS NULL", [botId])) : undefined;
    if (!record || !credentials || !botId || !timingSafeEqual(Buffer.from(record.secret_hash, "hex"), Buffer.from(hashSecret(credentials[2]!), "hex"))) throw new HubError("instance_unauthorized", 401);
    if (route === "/api/instance/workbench/publish" && req.method === "POST") {
      const input = z.object({ conversationId: idSchema, contextMessageId: idSchema, requestId: idSchema, widget: z.unknown() }).strict().parse(await this.jsonBody(req));
      const actor = await this.workbenchBotActor(botId, input.conversationId, input.contextMessageId);
      const block = widgetBlock(validateWidget(input.widget));
      // The narrow compatibility publisher may create one widget message only;
      // caller-chosen author/recipient/blocks/version are never accepted.
      const id = `msg_wb_${hashSecret(JSON.stringify([botId, input.conversationId, input.contextMessageId, input.requestId]))}`;
      const committed = await this.store.db.transaction(async () => {
        const current = await this.store.db.get<{ secret_hash: string }>("SELECT secret_hash FROM bots WHERE id=? AND deleted_at IS NULL", [botId]);
        if (current?.secret_hash !== record.secret_hash) throw new HubError("instance_unauthorized", 401);
        await actor.validateInQueue();
        const present = await this.store.db.get("SELECT 1 FROM messages WHERE id=?", [id]);
        if (present) {
          const old = await this.store.queuedMessageInTransaction(id);
          if (old.authorId !== botId || old.authorType !== "bot" || old.conversationId !== input.conversationId || old.replyTo !== input.contextMessageId || old.status !== "complete" || old.version !== 1 || JSON.stringify(old.blocks) !== JSON.stringify([block])) throw new HubError("idempotency_conflict", 409);
          return { message: old };
        }
        return this.store.publishBotMessageInTransaction(botId, { id, conversationId: input.conversationId, replyTo: input.contextMessageId, blocks: [block], version: 1, status: "complete" }, () => this.widgetSettings.assertEnabled());
      });
      if (committed.event) this.store.emitCommitted([committed.event]);
      const message = committed.message;
      this.json(res, 200, { delivered: true, messageId: message.id, conversationId: message.conversationId, authorType: message.authorType, source: workbenchPublishedSource(message) }); return;
    }
    if (route === "/api/instance/workbench/uploads" && req.method === "POST") {
      const input = z.object({ contextMessageId: idSchema, conversationId: idSchema }).passthrough().parse(await this.jsonBody(req, 4096));
      const actor = await this.workbenchBotActor(botId, input.conversationId, input.contextMessageId);
      const { contextMessageId: _source, ...upload } = input;
      const result = await this.attachments.create(actor.userId, upload); await actor.validate(); this.json(res, 201, result); return;
    }
    if (route === "/api/instance/workbench" && req.method === "POST") {
      const input = z.object({ method: z.enum(["workbench.command", "workbench.targets", "workbench.context"]), params: z.unknown() }).strict().parse(await this.jsonBody(req));
      this.json(res, 200, await this.instanceRequest(botId, input.method, input.params)); return;
    }
    if (route === "/api/instance/workbench/screenshot" && req.method === "POST") {
      const input = z.object({ conversationId: idSchema, contextMessageId: idSchema, requestId: idSchema, attachmentId: idSchema }).strict().parse(await this.jsonBody(req, 2048));
      const actor = await this.workbenchBotActor(botId, input.conversationId, input.contextMessageId);
      await this.workbench.screenshot(actor, input.requestId, input.attachmentId);
      const download = await this.attachments.download({ userId: actor.userId }, input.attachmentId);
      await actor.validate(); res.writeHead(200, { "Content-Type": download.row.mime, "Content-Length": download.row.size }); await pipeline(createReadStream(download.path), res); return;
    }
    if (route === "/api/instance/tickets" && req.method === "POST") {
      // The dispatcher's own engine session drives its ledger through the CLI. A
      // hidden worker reads targets for, and requests help within, its own
      // active ticket turn only; the Hub resolves that ticket from the turn.
      const input = z.object({ operation: z.enum(["list", "show", "targets", "capabilities", "nodes", "plan", "create", "dispatch", "update", "assist", "assist-status", "assists"]), contextMessage: idSchema.optional(), data: z.record(z.string(), z.unknown()).default({}) }).strict().parse(await this.jsonBody(req, 64 * 1024));
      const guard = async () => {
        const current = await this.store.db.get<{ secret_hash: string }>("SELECT secret_hash FROM bots WHERE id=? AND deleted_at IS NULL", [botId]);
        if (!current || current.secret_hash !== record.secret_hash) throw new HubError("instance_unauthorized", 401);
      };
      const actor = { kind: "bot" as const, botId, validate: guard, ...(input.contextMessage ? { contextMessage: input.contextMessage } : {}) };
      const worker = (await this.store.db.serial(() => this.store.db.get<{ role: string }>("SELECT role FROM bots WHERE id=? AND deleted_at IS NULL", [botId])))?.role === "worker";
      if (worker && !["targets", "capabilities", "assist", "assist-status"].includes(input.operation)) throw new HubError("dispatch_worker_forbidden", 403);
      const result = worker ? input.operation === "targets" ? await this.dispatch.workerTargets(actor)
        : input.operation === "capabilities" ? await this.dispatch.workerCapabilities(actor, input.data)
        : input.operation === "assist" ? await this.dispatch.requestAssist(actor, input.data) : await this.dispatch.assistStatus(actor)
        : input.operation === "assist" ? await this.dispatch.requestAssist(actor, input.data)
        : input.operation === "assist-status" ? await this.dispatch.assistStatus(actor)
        : input.operation === "assists" ? await this.dispatch.assists(actor, idSchema.parse(input.data.ticketId))
        : input.operation === "list" ? await this.dispatch.list(actor, botId, { open: input.data.open === true, ...(input.data.conversationId !== undefined ? { conversationId: idSchema.parse(input.data.conversationId) } : {}) })
        : input.operation === "show" ? await this.dispatch.show(actor, idSchema.parse(input.data.ticketId))
        : input.operation === "targets" ? await this.dispatch.targets(actor, botId)
        : input.operation === "capabilities" ? await this.dispatch.capabilities(actor, botId, input.data)
        : input.operation === "nodes" ? await this.dispatch.nodes(actor, botId)
        : input.operation === "plan" ? await this.dispatch.plan(actor, botId, input.data)
        : input.operation === "create" ? await this.dispatch.create(actor, botId, input.data)
        : input.operation === "dispatch" ? await this.dispatch.dispatch(actor, botId, input.data)
        : await this.dispatch.update(actor, botId, input.data);
      const current = await this.store.db.serial(() => this.store.db.get<{ secret_hash: string }>("SELECT secret_hash FROM bots WHERE id=? AND deleted_at IS NULL", [botId]));
      if (!current || current.secret_hash !== record.secret_hash) throw new HubError("instance_unauthorized", 401);
      this.json(res, 200, result); return;
    }
    if (route === GROUP_ASSIGN_ROUTE && req.method === "POST") {
      const guard = async () => {
        const current = await this.store.db.get<{ secret_hash: string }>("SELECT secret_hash FROM bots WHERE id=? AND deleted_at IS NULL", [botId]);
        if (!current || current.secret_hash !== record.secret_hash) throw new HubError("instance_unauthorized", 401);
      };
      this.json(res, 200, await this.groupAssign.assign(botId, await this.jsonBody(req, 64 * 1024), guard)); return;
    }
    if (route === "/api/instance/bot-messages" && req.method === "POST") {
      const guard = async () => {
        const current = await this.store.db.get<{ secret_hash: string }>("SELECT secret_hash FROM bots WHERE id=? AND deleted_at IS NULL", [botId]);
        if (!current || current.secret_hash !== record.secret_hash) throw new HubError("instance_unauthorized", 401);
      };
      const result = await this.botMessages.local(await this.jsonBody(req, BOT_TRANSFER_BYTES), botId, guard);
      await this.store.db.serial(guard); this.json(res, 200, result); return;
    }
    if (route === "/api/instance/uploads" && req.method === "POST") {
      const input = z.object({ conversationId: idSchema }).passthrough().parse(await this.jsonBody(req));
      const conv = await this.store.conversationForBot(botId, input.conversationId);
      this.json(res, 201, await this.attachments.create(conv.ownerId, input)); return;
    }
    const match = route.match(/^\/api\/instance\/(uploads|attachments)\/([A-Za-z0-9_-]+)(?:\/(complete|\d+))?$/);
    if (!match) throw new HubError("not_found", 404);
    const id = match[2]!;
    const file = await this.store.db.serial(() => this.store.db.get<{ owner_id: string; conversation_id: string }>("SELECT owner_id,conversation_id FROM attachments WHERE id=?", [id]));
    if (!file) throw new HubError("attachment_not_found", 404);
    await this.store.conversationForBot(botId, file.conversation_id);
    if (match[1] === "attachments" && req.method === "GET") await this.store.requireAttachmentUnsealed(botId, id);
    if (match[1] === "attachments" && req.method === "GET") { const download = await this.attachments.download({ botId }, id); res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": download.row.size }); await pipeline(createReadStream(download.path), res); return; }
    if (!match[3] && req.method === "GET") { this.json(res, 200, await this.attachments.status(file.owner_id, id)); return; }
    if (match[3] === "complete" && req.method === "POST") { const complete = await this.attachments.complete(file.owner_id, id); this.json(res, 200, { id: complete.id }); return; }
    if (match[3] && req.method === "PUT") { await this.attachments.putChunk(file.owner_id, id, Number(match[3]), await this.body(req, CHUNK_BYTES)); this.json(res, 200, { ok: true }); return; }
    throw new HubError("not_found", 404);
  }
}
