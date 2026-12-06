# Team work · Visual Cross-Host Multi-Session Workflow

Team work is the next-generation evolution of TaroBird's **Agent Bus**. It upgrades single-host rigid pipelines into an open, expressive, cross-host visual collaboration canvas while retaining a transition entry to the legacy Agent Bus inside Team work.

## Core Requirements & Product Design

### 1. Entry & Seamless Transition
- **Primary entry**: Replaces the former **Agent Bus** entry position in the desktop sidebar and ADHD toolbar with **Team work**.
- **Legacy transition**: Keeps an explicit **Legacy Agent Bus** entry inside the Team work header so existing saved Agent Bus workspaces remain accessible without disruption.

### 2. Visual Canvas: Drag Conversations or Bots
- **Drag an existing conversation** onto the canvas → binds directly to that conversation (`hostId`, `botId`, `conversationId`) and preserves its live context.
- **Drag a Bot** onto the canvas to add an unbound node. When the saved workflow first uses the node, its owning Host creates a dedicated conversation using the workflow name and Bot name. Team work saves the binding for subsequent runs.
- **Collapsible palette & 4-way ports**: Left-side Hosts/Bots/Conversations drawer can collapse for maximum canvas workspace; every node exposes 4-way connector ports (top, right, bottom, left) for natural wiring in horizontal, vertical, ring, and freeform layouts.
- **Network-wide scope**: Supports conversations and Bots from **all connected Hosts in the private network**, not just the local machine.

### 3. Edges, Relationships & Inline Task Arrangement
- Connect any two nodes with a directed edge (`A → B`) to build a multi-session workflow.
- **Global Goal Bar**: Enter the overall objective at the top/bottom command bar and start a run.
- **Click any edge** to configure the handoff inline:
  - **Edge task instruction**: What the downstream session should do with the upstream output.
  - **Relationship type**:
    - `handoff` (Sequential A → B)
    - `broadcast` (Parallel Fan-out A → B, C, D)
    - `merge` (Fan-in B, C → D with `all` or `any` join policy)
    - `review_loop` (Bidirectional review cycle A ⇄ B with bounded `maxRounds`)
  - The runners schedule `handoff`, `broadcast` and `merge` alike, so the canvas names an ordinary edge from its connections: an edge into a card with several inputs is a merge, an edge out of a card with several outputs is a broadcast, and any other edge is a handoff. The edge menu offers that name or a review loop. A new edge is saved with the name its connections give it; existing saved values are not rewritten.
  - In manual runs, an edge saved as `review_loop` still carries a forward dependency if it leads to the next step. For cycles with both directions marked for review, ordinary edges and incoming work determine the direction. A cycle with only review edges and no incoming work starts at its leftmost card.
  - An all-input join waits for every forward input. Feedback can reuse the inputs already delivered, so a revision can run without rerunning the upstream writers. Approval stops the feedback path. A return edge's round limit counts rework requests; the initial result and each revision receive a review. A one-way review executes once and requires approval. When a review ends without approval, the run records the reason and retains the last deliverable and review.
  - **Payload mode**: Full reply or concise summary handoff.
- **Execution modes**:
  - **On-demand run (`manual`)** *(default)*: Enter a goal → run along the graph topology → produce final outputs.
  - **Persistent watch (`watch`)**: Stay active and automatically forward new replies from upstream sessions along outgoing edges.

### 4. "Ordered Freedom" Layout & Adaptive Animated Connections
- **Free placement with subtle order**:
  - Nodes can be dragged freely anywhere on the canvas.
  - Dragging shows soft magnetic alignment guides (snapping centers/edges within threshold) and applies gentle anti-overlap spacing on drop.
  - One-click animated layout presets:
    - **Horizontal Flow** (left-to-right topological DAG)
    - **Vertical Flow** (top-to-bottom topological DAG)
    - **Ring / Roundtable** (harmonious circular / hub-and-ring arrangement)
    - **Tidy Freeform** (preserves approximate user positions while equalizing spacing and resolving overlaps)
- **Adaptive edge routing**:
  - Every edge starts and ends on one of the four port circles of the card as rendered (cards are measured, so a card that grows still lines up).
  - Each edge picks the pair of ports, and if needed a sideways bend, that keeps it clear of every other card. A skip edge goes around the card between its ends rather than behind it.
  - Facing ports on one line give a **straight line**, other connections a **smooth cubic Bezier curve**. The two directions of a review loop use different ports, so they never draw over each other.
  - Edge labels avoid cards and each other. Labels in a fan-out sit near their own target, and labels in a fan-in near their own source.
- **Rich edge & node visual states**:
  - **Idle**: Clean, low-contrast directional stroke.
  - **Running (Executing)**: Animated flowing energy dash + luminous traveling particles along the direction of travel + pulsing target node aura.
  - **Completed**: Steady emerald highlight with elapsed duration / transfer preview badge.
  - **Unauthorized (Cross-host grant missing)**: Amber dashed line with shield badge and inline checkbox to authorize that exact direction.
  - **Failed**: Crimson highlight with single-node retry control.
  - **Disconnected**: Muted broken dashed line with disconnected icon when a Host or conversation goes offline.

### 5. Cross-Host Communication & Inline Exact-Direction Authorization
- Whenever a workflow contains a cross-host edge (`Host A / Bot 1 → Host B / Bot 2`), Team work inspects the receiving Host's exact directional grant (`cross-host-message-grants`).
- If that exact `(sourceHost, sourceBot) → targetBot` direction is not yet enabled:
  - Team work alerts the user both on the edge and in the top cross-host permission bar.
  - The user can **check the box directly inside Team work** to authorize that exact Bot/Host direction on the receiving Host (using the existing signed `saveCrossHostMessageGrants` protocol) without leaving the canvas.

### 6. Workflow questions and approvals

A workflow can answer a question when every field has an unambiguous recommended choice or the upstream Bot gives an explicit answer. The App shows the assumption in the run history. A missing recommendation, an ambiguous choice, or an open-ended question remains available to the owner. Tool approvals always use the receiving Bot's normal approval UI.

The Hub attaches the automatic-question policy to the exact input of a local headless run. Quoting or forwarding workflow instructions in a chat cannot enable this policy. The App can answer a question on a run it is managing, subject to the policy selected by the owner. A headless handoff to a different Host leaves questions available to the receiving owner.

## Architecture Overview

| Layer | Files | Responsibility |
|---|---|---|
| Shared Protocol | `src/client-protocol/teamwork.ts` | Zod schemas & types for workflows, nodes, edges, runs, cross-host permission checks, and resolved question assumptions. |
| Autonomous Question Resolver | `src/core/teamwork-question.ts`, `src/core/card-actions.ts` | Prompt directive builder, active Teamwork turn registry, and deterministic autonomous `AskUserQuestion` resolver + assumption audit formatter. |
| Hub Persistence & API | `src/hub/database.ts`, `src/hub/teamwork.ts`, `src/hub/teamwork-runner.ts`, `src/hub/server.ts` | SQLite persistence (`teamwork_workflows`, `teamwork_runs`), durable Hub-side workflow runner with Hub-to-Hub cross-host execution & attachment transfer via signed `BotMessages`, and REST endpoints (`/api/teamworks`, `/api/teamworks/:id`, `/api/teamworks/:id/runs/start`, `/stop`). |
| Headless CLI | `src/host-cli/teamwork.ts`, `src/host-cli/cli.ts` | First-class headless `tarobot teamwork list\|show\|create\|update\|run\|stop\|delete` commands sharing Hub schemas and revision checks. |
| Canvas Geometry & Layout | `client/src/teamwork/layout.ts`, `client/src/teamwork/geometry.ts` | "Ordered freedom" snap guides, anti-overlap solver, animated layout presets (horizontal, vertical, ring, tidy), and adaptive edge path & anchor math. |
| Cross-Host Permission Helper | `client/src/teamwork/permissions.ts` | Exact-direction `(sourceHost, sourceBot) → targetBot` cross-host grant inspection and inline checkbox grant/revoke calls. |
| Persistent Runtime & Execution | `client/src/teamwork/orchestrator.ts`, `client/src/teamwork/runtime-manager.ts` | App-global background runtime manager (leaving Team work or opening a chat never stops active runs/watch streams), auto-persistence of lazily bound Bot conversations, same-host & cross-host file/image attachment forwarding, DAG / broadcast / merge / early-exit review-loop scheduler, live upstream Bot Q&A, pending approval card callouts, and autonomous `AskUserQuestion` resolution. |
| Team work Canvas UI | `client/src/teamwork/TeamworkWorkspace.tsx`, `client/src/teamwork/TeamworkList.tsx`, `client/src/teamwork/teamwork.css` | Full interactive canvas, collapsible drag-from-sidebar Hosts/Bots/Conversations drawer, 4-way node connector ports, edge task popover, inline cross-host grant checklist, animated flow lines, MiniMap, Undo/Redo, keyboard shortcuts, unsaved leave guard, assumptions audit drawer, and legacy Agent Bus transition entry. |

## Execution and recovery

- A manual handoff waits for a reply from the selected Bot linked to the exact
  input message. Other activity in the same conversation, including recent
  replies and pending approvals for another turn, stays outside that handoff.
  A review-only ring starts at a single node in each connected component.
- Attachment IDs are conversation-scoped. A handoff into another conversation
  creates or reuses an attachment there. The Hub can link the original bytes
  when both conversations are on the same Host.
- The App refreshes cross-host grants before starting and before each handoff.
  Live upstream consultation checks the reverse direction before sending the
  question. A missing or unreadable grant prevents that transfer. App transfers
  use paired owner connections. Hub transfers use the signed BotMessages
  protocol and the receiver's admission-time grant check.
- `tarobot teamwork run` starts manual runs on the Hub. Retrying the same
  request ID and goal returns its retained run record even when that record
  is outside the 20-run detail view. Active records are retained and the
  most recent 50 finished records are kept per workflow. A changed goal with
  a retained request ID returns a conflict.
- The canvas and `tarobot teamwork stop` freeze handoffs and Bot delegation
  for the selected run attempt. The Hub withdraws queued inputs and requests
  exact-input cancellation from participating workers. Background cancellation
  requires a task handle with proven input ownership. The cancellation receipt
  distinguishes cancelled work, pending confirmation, unsupported controls,
  unknown ownership, and work that already ended.
- Participating peer Hosts receive signed requests scoped to work attributed
  to the sender. Pending stops retry after disconnects. A retried node has a
  fresh attempt ID, which `teamwork show` exposes as `cancellationAttempt`.
  Pass that value to `teamwork stop --attempt` when stopping that retry.
  Stopped snapshots retain prior outputs and use the existing
  `teamwork_stopped` reason for interrupted nodes and edges.
- Start persistent Watch from the App. It keeps running when you leave the
  canvas while the App session stays active. Hub-side manual runs continue
  independently of the App process while the Hub stays up.

## Execution boundaries

- In the App, retrying a failed node can resume a waiting downstream join.
  The join reuses completed siblings' text and attachments, including replies
  that contain only files. It reads the source Host's conversation history
  if the App has yet to sync that reply. If the reply remains unavailable,
  the downstream node reports the failure and can be retried once the reply
  is accessible.
- After a Hub restart, interrupted headless runs are recorded as failed. Operators can inspect the original Bot conversation before deciding whether to run work again. Automatic resumption requires a durable execution checkpoint.
- A headless cross-host handoff needs a single local source Bot on the incoming edges. The receiving Host checks that Bot's grant. The App can coordinate handoffs across connected Hosts using signed approvals for each remote origin.
- App-coordinated cross-host handoffs require the signing and receiving Hosts to support Team work. The receiving Host checks the grants again inside the transaction that queues the input.
- Watch runs while the App session is active. A stopped or closed App does not process offline messages until a new run is started.
