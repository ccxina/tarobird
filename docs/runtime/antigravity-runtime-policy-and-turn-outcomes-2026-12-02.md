# Antigravity Runtime Timeout Policy & Structured Turn Outcome Reporting (#371)

This note documents the two separate fixes delivered for Issue `#371`, along with an audit of ordinary-turn timeout limits across all other supported engines.

---

## 1. Antigravity Runtime Timeout Policy Adjustment

### Problem
Both `AntigravityAcpAdapter` (`src/codex/antigravity-acp-adapter.ts`) and the legacy `ProcessAntigravityAdapter` (`src/codex/antigravity-adapter.ts`) previously enforced a default 6-hour wall-clock ceiling (`turnTimeoutMs = 6h`, plus `--print-timeout 6h` on legacy CLI invocations) independently of the 30-minute inactivity watchdog. A long-running Antigravity turn making real, verifiable progress was terminated at 6 hours unless `/timeout off` was used. At the same time, raw stdout/stderr activity and non-progress notifications could reset inactivity timers.

### Policy Change (Default Safeguards ON)
- **Ordinary active Antigravity turns (ACP and legacy Process persistent & one-shot)**:
  - `turnTimeoutMs` now defaults to `null` (no 6-hour elapsed wall-clock cap on actively progressing ordinary turns).
  - Legacy `ProcessAntigravityAdapter` passes `--print-timeout 168h` by default (matching `agy`'s 7-day native ceiling so `agy` does not kill active turns at 6 hours), while honoring an explicit positive `turnTimeoutMs` override whenever configured or injected in tests.
  - The default **30-minute inactivity watchdog** (`inactivityTimeoutMs = 30m`) remains active and authoritative for genuinely stalled turns.
- **Verifiable progress vs. non-progress signals**:
  - **ACP (`src/codex/antigravity-acp-adapter.ts`)**:
    - Raw transport chunks (`createAcpStream` `onActivity`) no longer reset an active turn's inactivity countdown.
    - Non-whitespace `agent_message_chunk` / `agent_thought_chunk`, changed `plan` entries, or substantive `trackTool` updates belonging to the current turn (new tool start, status transition, new non-empty output/diff, or changed task plan markdown) reset inactivity.
    - Blank lines, whitespace-only chunks, repeating identical `plan` updates, stale unchanged `in_progress` tool updates, duplicate/late completions for already-finished `toolCallId`s (tracked in a bounded 512-entry `finishedTools` ID-only `Set<string>` LRU per worker, retaining no tool output/diff payloads), and repeating `usage_update` / `current_mode_update` / `available_commands_update` notifications do **not** reset inactivity or re-emit `tool_result`.
    - During an active turn, `usage_update` only promotes an open tool to `background` when the tool carries explicit async/background/delegation evidence (`SILENT_LONG_RUNNING_TOOLS`, `WaitMsBeforeAsync > 0`, `IsDaemon`, or `run_in_background`), so a plain foreground tool followed by the turn's first `usage_update` never pauses inactivity monitoring.
    - Legitimate silent waits (permission/elicitation approval wait, current-turn background commands, current-turn delegated subagent/workflow tools) pause inactivity and re-arm a fresh countdown when the wait ends. Background tools left over from earlier turns never suppress a new turn's watchdog.
    - Parallel sessions remain isolated, manual cancellation (`/stop` / `abortSignal`) keeps same-session reuse intact, and disconnected workers fail immediately.
  - **Legacy Process (`src/codex/antigravity-adapter.ts`)**:
    - Raw `child.stdout` / `child.stderr` chunks no longer reset inactivity in either persistent or one-shot turns.
    - Only verifiable progress (`checkpoint`, non-whitespace `text_delta`, `agent_response` completion, newly emitted/changed `tool_use`, new `tool_progress`, `tool_result`) resets inactivity; repeating unchanged `ACTIVE`/`RUNNING` tool steps and stderr noise do not.
    - Explicit timeout errors are preserved directly instead of being wrapped into generic incomplete-stream errors.
- **Separate lifecycles preserved**:
  - **Swarm hard lifetime ceiling**: `ANTIGRAVITY_ACP_SWARM_MAX_DURATION_MS = 6h` remains independently enforced on active swarms (and `onInactivityTimeout` reports the swarm runtime ceiling rather than inactivity if both thresholds coincide at an integer multiple such as `12 × 30m = 360m`).
  - **Idle worker cleanup**: `DEFAULT_IDLE_WORKER_TTL_MS = 2h` remains separate from ordinary-turn runtime policy.
- **`/timeout` status/help copy (`src/runtime/runtime-timeout-message.ts`, `src/locales/host-en.ts`, `src/locales/host-ja.ts`)**:
  - Updated across `zh`, `en`, and `ja` to state accurately that Antigravity enforces the 30-minute inactivity watchdog, has no 6-hour cap on active ordinary turns, retains the separate 6-hour swarm lifetime ceiling, and preserves `agy`'s 7-day native safety ceiling.

---

## 2. Conversation Card, Revisited History & `messages wait --json` Outcome Reporting Fix

### Problem
When any turn (including an injected shortened runtime limit, swarm cap, or another engine's wall-clock cap) stopped at its runtime limit or inactivity watchdog:
1. `classifyCoreTurnTermination` had no `runtime_limit` branch and `summarizeRun` mapped timeout stops to `phase: "error"`, causing the App card (both live and when revisiting history) to display `"运行失败"` / `"Run failed"` and making present-tense partial progress look like a crashed or still-running answer.
2. `src/hub/bot-messages.ts` derived `messages wait --json` status solely from delivery acknowledgement and `message.status === "error"`. Because terminal run cards are published with `message.status = "complete"`, callers received `{ status: "completed" }` with no structured way to distinguish true completion from runtime limit, inactivity timeout, manual cancellation, engine failure, or incomplete/no-reply acceptance.

### Protocol, Card & Wait Contract
- **v1-compatible persisted outcome hint (`src/client-protocol/run.ts`, `src/gateway/channel.ts`, `src/core/card-renderer.ts`)**:
  - Preserves strict v1 `nativeRun` schema untouched for older clients.
  - Adds sibling card metadata `extra.runOutcome` (`{ runId, revision, reason: "runtime_limit" | "inactivity_timeout" | "cancelled", limitMinutes? }`), validated against matching terminal `runId`/`revision`/`phase`, and stripped on message forwarding (`src/client-protocol/forwarding.ts`).
  - `summarizeRun` maps `runtime_limit` and `idle_timeout` to `phase: "interrupted"` (distinct from genuine `"error"` / `"partial"`).
  - `classifyCoreTurnTermination` (`src/core/message-handler.ts`) adds `{ kind: "runtime_limit", minutes }` and drives `runCard.runtimeLimit(minutes)`.
- **Conversation card & revisited history (`client/src/run-presentation.ts`, `client/src/RunPresentation.tsx`)**:
  - Reads persisted `runOutcomeHint(block, run)` identically both live and when reloading history later.
  - Labels runtime-limit stops as `"已达运行时限"` / `"Stopped at runtime limit"` and inactivity stops as `"无响应已自动停止"` / `"Stopped due to inactivity"` in both the card header and the `RunDetails` modal (never `"运行失败"` / `"Run failed"`, which remains reserved for genuine engine errors).
  - Preserves partial progress intact beneath an explicit non-final banner (`"停止前的最后进展（非最终结果）"` / `"Last progress update before stopping (not a final result)"`) and renders a structured `.run-stop-notice` below prose (filtered from `runProse` so it is never duplicated) explaining that any next step mentioned is not still running and how to continue remaining work in the same conversation without blindly rerunning completed actions.
- **Backward-compatible `messages wait --json` structured outcome (`src/client-protocol/bot-messages.ts`, `src/hub/database.ts`, `src/hub/store.ts`, `src/hub/server.ts`, `src/gateway/channel.ts`, `src/gateway/service.ts`, `src/core/message-handler.ts`, `src/hub/bot-messages.ts`, `src/host-cli/bot-messages.ts`)**:
  - Preserves legacy `status`, exit code `0` on settled replies, attachment downloads, exact-ID re-read after archiving, and `{ status: "timeout", deliveryStatus: "pending" }` on caller polling timeout.
  - Persists authoritative delivery-bound `DeliveryTurnOutcome` (`deliveries.outcome_json`, transmitted on Gateway `ack` and backed by `GatewayReceipts`) so `messages wait --json` stays accurate even when run-card publication or terminal card updates fail and fall back to plain text (or when a handled turn finishes without explicit terminal evidence, yielding `"incomplete"` rather than falsely inferring `"completed"`).
  - When a foreground card lands in an active phase (`answering`/`working`) and terminal card updates fall back from full to compact/fresh/minimal, `renderCoreRunCard` and `renderCoreRunCardCompact` preserve all non-empty progress text blocks on non-final stops (`runtime_limit` / `idle_timeout` / `interrupted`) without duplicating them into the collapsed process panel, and `finalize()` records the **actual rendered progress slices** snapshotted before each whole-card or element-stream send (`extractRenderedProgressSegments` / `stripRollingPreviewBanner`, including >5,000-char Feishu rolling-tail previews) and verifies the actual rendered terminal card content (`cardPreservesSegments`) before permitting any full, compact, or minimal overwrite of already-published card progress: for Hub delivery-ACK turns (`settledByDeliveryAck`), any lossy overwrite is skipped so the existing card body stays intact and is atomically settled in-place by `HubStore.acknowledgeDelivery` (attaching matching `extra.runOutcome`, updating revision-bound `nativeRunPlan` / `scopedJournal` / `runChanges`, clearing stale `current` and `nativeRunThinking`, and emitting `message.updated` while leaving live `scopedRun` cards untouched), and only the unpublished progress delta (`unpublishedProgressDelta`) plus stop notice is emitted as a follow-up (preventing both Hub-503 data loss and prefix duplication); for non-delivery surfaces (Feishu/cron/card-action), a durable non-final backup (`停止前的最后进展（非最终结果）`) must succeed before any lossy full, compact, or minimal overwrite is permitted. `replyStateInTransaction` separates `activeForeground` from `activeScoped` and honors delivery-bound `incomplete` ahead of inferred stale-card failure while keeping waits pending for live bound background tasks.
  - File-workflow preprocessing replies (`src/runtime/file-workflow.ts`) carry structured `status` (`"rejected"` / `"awaiting_continue"` / `"completed"`), so capacity/validation rejections map to `turnOutcome: "failed"` and awaiting-`/continue` archive summaries map to `turnOutcome: "incomplete"` rather than falsely reporting `"completed"`.
  - Scans run-card blocks (`nativeRun` / `scopedRun` / `runOutcomeHint`) and `status='error'` replies in SQLite **independently of the 200-message preview truncation cap** (`truncated: true`), so a 201st+ terminal card is never dropped while keeping the 200-message preview text bounded.
  - Adds top-level structured fields `replyReceived: boolean`, `turnOutcome: BotMessageTurnOutcome`, and optional `limitMinutes?: number` derived directly from persisted delivery outcomes, messages, `nativeRun`, and `runOutcomeHint` (never by parsing localized prose):

| Scenario | Legacy `status` | `replyReceived` | `turnOutcome` | `limitMinutes` |
| --- | --- | --- | --- | --- |
| Caller polling timeout before turn settles | `"timeout"` (`deliveryStatus: "pending"`) | `false` | `"pending"` | — |
| Progress-only / active run card still running | `"timeout"` (`deliveryStatus: "pending"`) | `false` | `"pending"` | — |
| Stopped at runtime limit (or swarm hard cap) | `"completed"` | `true` | `"runtime_limit"` | `N` (when known) |
| Stopped by inactivity watchdog | `"completed"` | `true` | `"inactivity_timeout"` | `N` (when known) |
| Stopped by manual cancellation (`/stop`) | `"completed"` | `true` | `"cancelled"` | — |
| Genuine engine failure (empty or after partial output) | `"completed"` (or `"failed"` if `message.status === "error"`) | `true` | `"failed"` | — |
| Delivery accepted with no reply or non-done card | `"completed"` | `false` / `true` | `"incomplete"` | — |
| True completed turn | `"completed"` | `true` | `"completed"` | — |

---

## 3. Cross-Engine Ordinary-Turn Limit Audit (Untouched by This Change)

The following engines were audited on `main@516fea92` and intentionally left unchanged in this PR:

| Engine | Ordinary-Turn Wall-Clock Cap | Inactivity Watchdog | Idle Worker / Other Limits | Source References |
| --- | --- | --- | --- | --- |
| **Antigravity ACP** *(updated here)* | **None (`null`)** by default | `30m` | Swarm hard cap `6h`; idle worker TTL `2h` | `src/codex/antigravity-acp-adapter.ts` |
| **Antigravity Process (legacy)** *(updated here)* | **None (`null`)** by default (`--print-timeout 168h`) | `30m` | Idle worker TTL `2h` | `src/codex/antigravity-adapter.ts` |
| **Codex app-server** | `6h` (`CODEX_APP_SERVER_TURN_TIMEOUT_MS`) | `30m` | Goal-final turn `60s` | `src/codex/app-server-adapter.ts:97-98,762,978-979` |
| **DeepSeek Harness** | `6h` (`DEEPSEEK_HARNESS_TURN_TIMEOUT_MS`) | `30m` | Goal-final turn `60s` | `src/codex/deepseek-harness-adapter.ts:53-55,397-402` |
| **Codex process (legacy)** | `60m` (`CODEX_PROCESS_TURN_TIMEOUT_MS`) | `30m` | — | `src/codex/process-adapter.ts:63-64,368-369` |
| **Kimi ACP** | `60m` (`KIMI_ACP_TURN_TIMEOUT_MS`) | `30m` | Idle worker TTL `2h` | `src/codex/kimi-acp-adapter.ts:422-427,2107-2113` |
| **Pi RPC** | Adapter default `60m`; `engine-factory` overrides to **`null`** | `30m` | — | `src/codex/pi-rpc-adapter.ts:287-288`, `src/core/engine-factory.ts:563` |
| **Claude Stream** | **None** | `30m` | Idle worker TTL `2h` | `src/codex/claude-stream-adapter.ts:552,565` |
| **oh-my-pi (`omp`) RPC** | **None** | `30m` | Idle worker TTL `15m` | `src/codex/omp-rpc-adapter.ts:159,522-523` |

---

## 4. Safety & Operational Boundaries

- No daily Bot timeout settings or local Host configurations were changed.
- No automatic replay of prior turns or side-effecting tool actions was introduced.
- Existing `messages wait` callers continue to work without breaking changes.
