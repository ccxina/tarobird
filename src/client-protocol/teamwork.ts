import { topologyRelation } from "./teamwork-relations.js";
import { z } from "zod";
import { idSchema } from "./index.js";

export const TEAMWORK_CAPABILITY = "teamwork.workflows.v1";
export const TEAMWORK_AUTONOMOUS_MARKER = "[TAROBIRD_TEAMWORK_AUTONOMOUS]";
export const TEAMWORK_NAME_MAX = 80;
export const TEAMWORK_GOAL_MAX = 48_000;
export const TEAMWORK_PROMPT_MAX = 16_000;
export const TEAMWORK_MAX_NODES = 32;
export const TEAMWORK_MAX_EDGES = 96;

export const teamworkTriggerModeSchema = z.enum(["manual", "watch"]);
export type TeamworkTriggerMode = z.infer<typeof teamworkTriggerModeSchema>;

export const teamworkQuestionPolicySchema = z.enum(["auto_resolve", "upstream_resolve", "pause_branch"]);
export type TeamworkQuestionPolicy = z.infer<typeof teamworkQuestionPolicySchema>;

export const teamworkLayoutPresetSchema = z.enum(["free", "horizontal", "vertical", "ring", "tidy"]);
export type TeamworkLayoutPreset = z.infer<typeof teamworkLayoutPresetSchema>;

export const teamworkEdgeRelationSchema = z.enum(["handoff", "broadcast", "merge", "review_loop"]);
export type TeamworkEdgeRelation = z.infer<typeof teamworkEdgeRelationSchema>;

export const teamworkMergePolicySchema = z.enum(["all", "any"]);
export type TeamworkMergePolicy = z.infer<typeof teamworkMergePolicySchema>;

export const teamworkPayloadModeSchema = z.enum(["full_reply", "summary"]);
export type TeamworkPayloadMode = z.infer<typeof teamworkPayloadModeSchema>;

export const teamworkCurveStyleSchema = z.enum(["auto", "straight", "bezier", "step"]);
export type TeamworkCurveStyle = z.infer<typeof teamworkCurveStyleSchema>;

export const teamworkNodeKindSchema = z.enum(["conversation", "bot"]);
export type TeamworkNodeKind = z.infer<typeof teamworkNodeKindSchema>;

export const teamworkNodeSchema = z.object({
  id: idSchema,
  kind: teamworkNodeKindSchema,
  hostId: z.string().trim().min(1).max(160),
  hostPublicKey: z.string().trim().min(1).max(256),
  hostName: z.string().trim().min(1).max(120),
  botId: idSchema,
  botName: z.string().trim().min(1).max(120),
  conversationId: idSchema.optional(),
  conversationTitle: z.string().trim().max(256).default(""),
  role: z.string().trim().max(TEAMWORK_PROMPT_MAX).default(""),
  x: z.number().finite(),
  y: z.number().finite(),
}).strict();
export type TeamworkNode = z.infer<typeof teamworkNodeSchema>;

export async function teamworkConversationRequest(
  workflow: { id: string; name: string },
  node: Pick<TeamworkNode, "id" | "hostPublicKey" | "botId" | "botName">,
  previousConversationId?: string,
) {
  // Keep the request stable if a Host saved the chat but the reply or binding was lost.
  const scope = JSON.stringify([workflow.id, node.id, node.hostPublicKey, node.botId, previousConversationId ?? null]);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(scope));
  const key = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
  return { requestId: `twconv_${key}`, title: `${workflow.name} · ${node.botName}`.slice(0, 120) };
}

/** Follow archived allocations without writing a binding until an active chat is found.
 * The archived ID is the same predecessor on every retry, even after a lost reply. */
export async function allocateTeamworkConversation<T extends { id: string; archived: boolean }>(
  allocate: (previousConversationId?: string) => Promise<T>,
  previousConversationId?: string,
): Promise<T> {
  const seen = new Set(previousConversationId ? [previousConversationId] : []);
  for (;;) {
    const chat = await allocate(previousConversationId);
    if (!chat.archived) return chat;
    if (seen.has(chat.id)) throw new Error("conversation_archived");
    seen.add(chat.id);
    previousConversationId = chat.id;
  }
}

export const teamworkEdgeSchema = z.object({
  id: idSchema,
  fromNodeId: idSchema,
  toNodeId: idSchema,
  relation: teamworkEdgeRelationSchema.default("handoff"),
  taskPrompt: z.string().trim().max(TEAMWORK_PROMPT_MAX).default(""),
  mergePolicy: teamworkMergePolicySchema.default("all"),
  maxRounds: z.number().int().min(1).max(5).default(2),
  payloadMode: teamworkPayloadModeSchema.default("full_reply"),
  curveStyle: teamworkCurveStyleSchema.default("auto"),
}).strict();
export type TeamworkEdge = z.infer<typeof teamworkEdgeSchema>;

export const teamworkWorkflowConfigSchema = z.object({
  name: z.string().trim().min(1).max(TEAMWORK_NAME_MAX),
  description: z.string().trim().max(500).default(""),
  triggerMode: teamworkTriggerModeSchema.default("manual"),
  questionPolicy: teamworkQuestionPolicySchema.default("auto_resolve"),
  layoutPreset: teamworkLayoutPresetSchema.default("free"),
  nodes: z.array(teamworkNodeSchema).max(TEAMWORK_MAX_NODES),
  edges: z.array(teamworkEdgeSchema).max(TEAMWORK_MAX_EDGES),
}).strict().superRefine((config, ctx) => {
  const nodeIds = new Set<string>();
  for (const node of config.nodes) {
    if (nodeIds.has(node.id)) {
      ctx.addIssue({ code: "custom", message: "teamwork_duplicate_node_id", path: ["nodes"] });
      break;
    }
    nodeIds.add(node.id);
  }
  const edgeIds = new Set<string>();
  const edgePairs = new Set<string>();
  for (const edge of config.edges) {
    if (edgeIds.has(edge.id)) {
      ctx.addIssue({ code: "custom", message: "teamwork_duplicate_edge_id", path: ["edges"] });
      break;
    }
    edgeIds.add(edge.id);
    if (edge.fromNodeId === edge.toNodeId) {
      ctx.addIssue({ code: "custom", message: "teamwork_self_edge", path: ["edges"] });
      break;
    }
    if (!nodeIds.has(edge.fromNodeId) || !nodeIds.has(edge.toNodeId)) {
      ctx.addIssue({ code: "custom", message: "teamwork_dangling_edge", path: ["edges"] });
      break;
    }
    const pair = `${edge.fromNodeId}->${edge.toNodeId}`;
    if (edgePairs.has(pair)) {
      ctx.addIssue({ code: "custom", message: "teamwork_duplicate_edge_pair", path: ["edges"] });
      break;
    }
    edgePairs.add(pair);
  }
  // Every ordinary edge must belong to a DAG. An explicit review edge is
  // the only way to close a cycle, because the runners bound its rounds.
  const downstream = new Map(config.nodes.map(node => [node.id, [] as string[]]));
  const indegree = new Map(config.nodes.map(node => [node.id, 0]));
  for (const edge of config.edges) {
    if (edge.relation === "review_loop" || !nodeIds.has(edge.fromNodeId) || !nodeIds.has(edge.toNodeId)) continue;
    downstream.get(edge.fromNodeId)!.push(edge.toNodeId);
    indegree.set(edge.toNodeId, indegree.get(edge.toNodeId)! + 1);
  }
  const ready = [...indegree.keys()].filter(id => indegree.get(id) === 0);
  for (let i = 0; i < ready.length; i++) {
    for (const target of downstream.get(ready[i]!)!) {
      const remaining = indegree.get(target)! - 1;
      indegree.set(target, remaining);
      if (remaining === 0) ready.push(target);
    }
  }
  if (ready.length !== indegree.size) {
    ctx.addIssue({ code: "custom", message: "teamwork_unbounded_cycle", path: ["edges"] });
  }
});
export type TeamworkWorkflowConfig = z.infer<typeof teamworkWorkflowConfigSchema>;

export const teamworkNodeRuntimeStatusSchema = z.enum([
  "idle",
  "queued",
  "running",
  "completed",
  "failed",
  "blocked",
  "disconnected",
]);
export type TeamworkNodeRuntimeStatus = z.infer<typeof teamworkNodeRuntimeStatusSchema>;

export const teamworkEdgeRuntimeStatusSchema = z.enum([
  "idle",
  "running",
  "completed",
  "blocked_permission",
  "failed",
  "disconnected",
]);
export type TeamworkEdgeRuntimeStatus = z.infer<typeof teamworkEdgeRuntimeStatusSchema>;

export const teamworkResolvedQuestionSchema = z.object({
  id: z.string().min(1).max(128),
  nodeId: idSchema,
  nodeLabel: z.string().max(160),
  conversationId: idSchema.optional(),
  header: z.string().max(160).default(""),
  question: z.string().max(4_000),
  chosenAnswer: z.string().max(4_000),
  rationale: z.string().max(1_000).default(""),
  assumptions: z.array(z.string().max(1_000)).max(12).default([]),
  strategy: z.enum(["recommended_option", "default_option", "contextual_synthesis", "upstream_answer"]),
  resolvedAt: z.number().int(),
}).strict();
export type TeamworkResolvedQuestion = z.infer<typeof teamworkResolvedQuestionSchema>;

export const teamworkPendingApprovalSchema = z.object({
  messageId: z.string().max(160),
  title: z.string().max(200).optional(),
  detail: z.string().max(400).optional(),
}).strict();
export type TeamworkPendingApproval = z.infer<typeof teamworkPendingApprovalSchema>;

export const teamworkNodeRunStateSchema = z.object({
  status: teamworkNodeRuntimeStatusSchema,
  startedAt: z.number().int().optional(),
  finishedAt: z.number().int().optional(),
  lastMessageId: z.string().max(160).optional(),
  lastInputClientMsgId: idSchema.optional(),
  lastInputMessageId: idSchema.optional(),
  outputExcerpt: z.string().max(2_000).optional(),
  fullOutput: z.string().max(48_000).optional(),
  error: z.string().max(1_000).optional(),
  pendingApproval: teamworkPendingApprovalSchema.optional(),
  roundsCompleted: z.number().int().min(0).default(0),
}).strict();
export type TeamworkNodeRunState = z.infer<typeof teamworkNodeRunStateSchema>;

export const teamworkEdgeRunStateSchema = z.object({
  status: teamworkEdgeRuntimeStatusSchema,
  transfers: z.number().int().min(0).default(0),
  lastTransferredAt: z.number().int().optional(),
  durationMs: z.number().int().min(0).optional(),
  preview: z.string().max(500).optional(),
  error: z.string().max(500).optional(),
}).strict();
export type TeamworkEdgeRunState = z.infer<typeof teamworkEdgeRunStateSchema>;

export const teamworkRunStatusSchema = z.enum(["idle", "running", "watching", "completed", "failed", "stopped"]);
export type TeamworkRunStatus = z.infer<typeof teamworkRunStatusSchema>;

export const teamworkRunSchema = z.object({
  id: idSchema,
  workflowId: idSchema,
  goal: z.string().max(TEAMWORK_GOAL_MAX),
  triggerMode: teamworkTriggerModeSchema,
  questionPolicy: teamworkQuestionPolicySchema,
  status: teamworkRunStatusSchema,
  snapshotSequence: z.number().int().min(1).optional(),
  startedAt: z.number().int(),
  finishedAt: z.number().int().optional(),
  error: z.string().max(1_000).optional(),
  nodeStates: z.record(z.string(), teamworkNodeRunStateSchema),
  edgeStates: z.record(z.string(), teamworkEdgeRunStateSchema),
  resolvedQuestions: z.array(teamworkResolvedQuestionSchema).max(200),
}).strict();
export type TeamworkRun = z.infer<typeof teamworkRunSchema>;

export const teamworkWorkflowSchema = teamworkWorkflowConfigSchema.extend({
  id: idSchema,
  revision: idSchema,
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
  latestRun: teamworkRunSchema.optional(),
}).strict();
export type TeamworkWorkflow = z.infer<typeof teamworkWorkflowSchema>;

export const teamworkDetailSchema = z.object({
  workflow: teamworkWorkflowSchema,
  runs: z.array(teamworkRunSchema),
}).strict();
export type TeamworkDetail = z.infer<typeof teamworkDetailSchema>;

export const teamworkCreateSchema = z.object({
  requestId: idSchema.optional(),
  config: teamworkWorkflowConfigSchema,
}).strict();

export const teamworkUpdateSchema = z.object({
  revision: idSchema,
  config: teamworkWorkflowConfigSchema,
}).strict();

export const teamworkDeleteSchema = z.object({
  revision: idSchema,
}).strict();

export const teamworkSaveRunSchema = z.object({
  run: teamworkRunSchema,
  retryClaimId: idSchema.optional(),
}).strict();

export const teamworkClaimRetrySchema = z.object({
  revision: idSchema,
  nodeId: idSchema,
  claimId: idSchema,
  expectedSequence: z.number().int().positive().optional(),
}).strict();

export const teamworkStartRunSchema = z.object({
  requestId: idSchema.optional(),
  goal: z.string().trim().max(TEAMWORK_GOAL_MAX).default(""),
  revision: idSchema.optional(),
}).strict();

export const teamworkStopRunSchema = z.object({
  requestId: idSchema.optional(),
}).strict();

const REVIEW_REJECT_PATTERN = /(不通过|未通过|不能通过|(?<![无不])需要修改|(?<![无不])需修改|请修改|建议修改|打回|退回|存在问题|尚有问题|not\s+approved|changes\s+requested|needs?\s+(?:changes|revision|work|fixes)|reject(?:ed)?|disapprove[d]?)/i;
const REVIEW_APPROVE_PATTERN = /(\blgtm\b|\bapproved\b|\bship\s*it\b|审核通过|审阅通过|审查通过|复核通过|验收通过|无需修改|可以直接合并|可以合并|没有问题|无修改意见)/i;

/** Detect whether a review_loop node explicitly approved the work so the loop can stop early. */
export function isReviewLoopApproved(output: string): boolean {
  const text = output.trim();
  if (!text) return false;
  if (REVIEW_REJECT_PATTERN.test(text)) return false;
  return REVIEW_APPROVE_PATTERN.test(text);
}

export type TeamworkCrossHostDirection = {
  key: string;
  edgeIds: string[];
  sourceHostId: string;
  sourceHostPublicKey: string;
  sourceHostName: string;
  sourceBotId: string;
  sourceBotName: string;
  targetHostId: string;
  targetHostPublicKey: string;
  targetHostName: string;
  targetBotId: string;
  targetBotName: string;
};

/** Extract every deduplicated cross-host Bot/Host direction required by edges in a workflow. */
export function teamworkCrossHostDirections(
  nodes: readonly TeamworkNode[],
  edges: readonly Pick<TeamworkEdge, "id" | "fromNodeId" | "toNodeId">[],
): TeamworkCrossHostDirection[] {
  const byId = new Map(nodes.map(node => [node.id, node]));
  const grouped = new Map<string, TeamworkCrossHostDirection>();
  for (const edge of edges) {
    const from = byId.get(edge.fromNodeId);
    const to = byId.get(edge.toNodeId);
    if (!from || !to) continue;
    if (from.hostPublicKey === to.hostPublicKey) continue;
    const key = `${from.hostPublicKey}:${from.botId}->${to.hostPublicKey}:${to.botId}`;
    const existing = grouped.get(key);
    if (existing) {
      existing.edgeIds.push(edge.id);
    } else {
      grouped.set(key, {
        key,
        edgeIds: [edge.id],
        sourceHostId: from.hostId,
        sourceHostPublicKey: from.hostPublicKey,
        sourceHostName: from.hostName,
        sourceBotId: from.botId,
        sourceBotName: from.botName,
        targetHostId: to.hostId,
        targetHostPublicKey: to.hostPublicKey,
        targetHostName: to.hostName,
        targetBotId: to.botId,
        targetBotName: to.botName,
      });
    }
  }
  return [...grouped.values()];
}

export function teamworkEntryNodes(nodes: readonly TeamworkNode[], edges: readonly TeamworkEdge[]): TeamworkNode[] {
  // Choose entry points per connected component. A review-only ring has one
  // starting turn, while a forward flow ignores review return edges.
  const neighbors = new Map(nodes.map(node => [node.id, new Set<string>()]));
  for (const edge of edges) {
    neighbors.get(edge.fromNodeId)?.add(edge.toNodeId);
    neighbors.get(edge.toNodeId)?.add(edge.fromNodeId);
  }
  const nonLoopIncoming = new Set(edges.filter(edge => edge.relation !== "review_loop").map(edge => edge.toNodeId));
  const allIncoming = new Set(edges.map(edge => edge.toNodeId));
  const visited = new Set<string>();
  const entries: TeamworkNode[] = [];
  for (const node of nodes) {
    if (visited.has(node.id)) continue;
    const component = new Set([node.id]);
    for (const id of component) {
      for (const adjacent of neighbors.get(id) ?? []) component.add(adjacent);
      visited.add(id);
    }
    const members = nodes.filter(candidate => component.has(candidate.id));
    const incoming = members.some(member => nonLoopIncoming.has(member.id)) ? nonLoopIncoming : allIncoming;
    const roots = members.filter(member => !incoming.has(member.id));
    entries.push(...(roots.length ? roots : members.sort((a, b) => a.x - b.x || a.y - b.y).slice(0, 1)));
  }
  return entries;
}

/** Build the structured prompt dispatched to a node during a Teamwork run,
 * embedding the autonomous policy directive so Bots never stall on AskUserQuestion. */
export function composeTeamworkNodePrompt(input: {
  workflowName: string;
  runId: string;
  goal: string;
  node: TeamworkNode;
  questionPolicy: TeamworkQuestionPolicy;
  edges: readonly TeamworkEdge[];
  upstreamInputs: Array<{
    fromNode: TeamworkNode;
    edge: TeamworkEdge;
    output: string;
    round: number;
  }>;
}): string {
  const lines: string[] = [];
  if (input.questionPolicy !== "pause_branch") {
    lines.push(
      `${TEAMWORK_AUTONOMOUS_MARKER} run=${input.runId} node=${input.node.id} policy=${input.questionPolicy}`,
    );
  }
  lines.push(`[Team work: ${input.workflowName}]`);
  if (input.goal.trim()) {
    lines.push("", "## 总任务目标 / Workflow Goal", input.goal.trim());
  }
  if (input.node.role.trim()) {
    lines.push("", "## 当前节点职责 / Node Role", input.node.role.trim());
  }
  if (input.upstreamInputs.length > 0) {
    lines.push("", "## 上游交接与线上任务安排 / Upstream Handoff");
    for (const item of input.upstreamInputs) {
      const relationLabel = item.edge.relation === "review_loop"
        ? `review_loop (round ${item.round}/${item.edge.maxRounds})`
        : topologyRelation(item.edge, input.edges);
      lines.push(
        `### 来自 ${item.fromNode.botName} (${item.fromNode.hostName}) · [${relationLabel}]`,
      );
      if (item.edge.taskPrompt.trim()) {
        lines.push(`**连线任务指令**: ${item.edge.taskPrompt.trim()}`);
      }
      const trimmedOutput = item.output.trim();
      const body = item.edge.payloadMode === "summary" && trimmedOutput.length > 2400
        ? `${trimmedOutput.slice(0, 2400)}\n...(已截断，保留核心摘要)`
        : trimmedOutput;
      lines.push(body || "(上游未返回正文)");
    }
  }
  if (input.questionPolicy !== "pause_branch") {
    lines.push(
      "",
      "## 工作流自主执行规则 / Autonomous Workflow Rules",
      "- 当前处于 Team work 自动化工作流中，禁止调用 AskUserQuestion 或向终端用户弹出交互式提问卡片。",
      "- 如遇次要歧义或可合理推断的细节，请直接采用最佳工程实践/默认假设继续完成，并在回复末尾用「假设说明」简要列出你的假设，供事后复盘。",
      "- 如遇无法绕过的缺失信息，请在纯文本回复中明确指出缺口和建议方案，不要阻塞等待人工点选。",
    );
  }
  return lines.join("\n").trim();
}
