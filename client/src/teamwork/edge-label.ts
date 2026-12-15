import type {
  TeamworkEdge,
  TeamworkEdgeRelation,
  TeamworkEdgeRuntimeStatus,
} from "../../../src/client-protocol/teamwork.js";
import { topologyRelation } from "../../../src/client-protocol/teamwork-relations.js";
import { t } from "../i18n.js";
import { EDGE_LABEL_MAX_WIDTH, type AdaptiveEdgeGeometry, type EdgeLabelMode } from "./geometry.js";

export type EdgeDisplayStatus = TeamworkEdgeRuntimeStatus | "stopped";

/** Minimum pill width (px) at which a completed edge keeps its inline duration
 * next to the check icon and truncated text. Narrower shrunk pills move the
 * duration into the tooltip so the text stays legible. */
export const EDGE_DURATION_MIN_WIDTH = 104;

export function relationLabel(relation: TeamworkEdgeRelation): string {
  if (relation === "broadcast") return t("并行分发");
  if (relation === "merge") return t("多路汇聚");
  if (relation === "review_loop") return t("审查回路");
  return t("串联交接");
}

export function edgePillText(
  edge: Pick<TeamworkEdge, "id" | "fromNodeId" | "toNodeId" | "relation" | "taskPrompt">,
  edges: readonly Pick<TeamworkEdge, "id" | "fromNodeId" | "toNodeId" | "relation">[],
  status: EdgeDisplayStatus,
  browserUnavailableLabel?: string,
): string {
  if (status === "stopped") return t("已停止");
  if (status === "blocked_permission") return t("未开跨主机权限 · 点此开启");
  if (status === "disconnected") return browserUnavailableLabel || t("连接已断开");
  return edge.taskPrompt.trim() || relationLabel(topologyRelation(edge, edges));
}

export function edgeHasStatusIcon(status: EdgeDisplayStatus): boolean {
  return status !== "idle";
}

export function formatEdgeDuration(durationMs: number): string {
  return `${(durationMs / 1000).toFixed(1)}s`;
}

function estimateCharWidth(ch: string): number {
  const code = ch.codePointAt(0) ?? 0;
  // Zero-width joiners and variation selectors add no visible advance.
  if (code === 0x200d || code === 0xfe0e || code === 0xfe0f) return 0;
  // CJK ideographs, kana, Hangul, and fullwidth punctuation/forms.
  if (/[\u1100-\u11ff\u2e80-\u9fff\u3000-\u30ff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef]/.test(ch)) return 11;
  // Emoji, pictographs, and astral symbols (surrogate pairs).
  if (code > 0xffff || /\p{Extended_Pictographic}/u.test(ch)) return 13;
  // Uppercase letters render significantly wider than lowercase in 11px UI fonts.
  if (/\p{Lu}/u.test(ch)) return 8.2;
  return 6.3;
}

function estimateDurationWidth(durationMs?: number): number {
  if (durationMs === undefined) return 30;
  const len = formatEdgeDuration(durationMs).length;
  // 5px flex gap + ~6px per 10px glyph (30px baseline covers 4-char durations like "1.8s").
  return Math.max(30, 6 + len * 6);
}

/** Unclamped approximate rendered width of an edge pill (11px text) before the
 * 172px CSS cap. Used both for layout sizing and to detect long-line truncation. */
export function estimateRawPillWidth(
  text: string,
  status: EdgeDisplayStatus,
  hasDuration: boolean,
  durationMs?: number,
): number {
  let width = 0;
  for (const ch of text) width += estimateCharWidth(ch);
  const icon = edgeHasStatusIcon(status) ? 17 : 0;
  return Math.ceil(width) + 20 + icon + (hasDuration ? estimateDurationWidth(durationMs) : 0);
}

/** Approximate rendered width of an edge pill (11px text, 172px max) so
 * labels can be kept off cards and off each other. */
export function estimatePillWidth(
  text: string,
  status: EdgeDisplayStatus,
  hasDuration: boolean,
  durationMs?: number,
): number {
  return Math.min(EDGE_LABEL_MAX_WIDTH, estimateRawPillWidth(text, status, hasDuration, durationMs));
}

/** Whether a completed edge renders its duration badge inline inside the pill. */
export function shouldShowEdgeDuration(
  labelMode: EdgeLabelMode,
  labelMaxWidth: number,
  status: EdgeDisplayStatus,
  durationMs: number | undefined,
): boolean {
  if (status !== "completed" || durationMs === undefined) return false;
  if (labelMode === "chip") return false;
  if (labelMode === "full") return true;
  return labelMaxWidth >= EDGE_DURATION_MIN_WIDTH;
}

export interface EdgeTooltipData {
  /** Whether a floating tooltip should appear on hover, focus, or selection. */
  showTooltip: boolean;
  /** Optional status/duration header shown above the prompt inside the tooltip. */
  statusLine?: string;
  /** Main full text (task prompt, or status/relation fallback when no prompt is set). */
  body: string;
  /** Single-line summary for `aria-label`. */
  accessibleLabel: string;
}

function edgeStatusSummary(status: EdgeDisplayStatus, durationMs: number | undefined): string | undefined {
  if (status === "running") return t("执行中");
  if (status === "completed") {
    return durationMs !== undefined ? `${t("已完成")} · ${formatEdgeDuration(durationMs)}` : t("已完成");
  }
  if (status === "failed") return t("失败");
  return undefined;
}

export function buildEdgeTooltipData(
  edge: Pick<TeamworkEdge, "id" | "fromNodeId" | "toNodeId" | "relation" | "taskPrompt">,
  edges: readonly Pick<TeamworkEdge, "id" | "fromNodeId" | "toNodeId" | "relation">[],
  status: EdgeDisplayStatus,
  pillText: string,
  geom: Pick<AdaptiveEdgeGeometry, "labelMode" | "labelMaxWidth">,
  durationMs?: number,
): EdgeTooltipData {
  const prompt = edge.taskPrompt.trim();
  const fallback = relationLabel(topologyRelation(edge, edges));
  const hasDuration = status === "completed" && durationMs !== undefined;
  const inlineDuration = shouldShowEdgeDuration(geom.labelMode, geom.labelMaxWidth, status, durationMs);
  const durationHidden = hasDuration && !inlineDuration;
  const rawWidth = estimateRawPillWidth(pillText, status, inlineDuration, durationMs);
  const truncated = geom.labelMode !== "full" || rawWidth > geom.labelMaxWidth;

  if (status === "blocked_permission" || status === "disconnected" || status === "stopped") {
    const statusLine = prompt ? pillText : undefined;
    const body = prompt || pillText;
    return {
      showTooltip: truncated || Boolean(prompt),
      statusLine,
      body,
      accessibleLabel: statusLine ? `${statusLine} · ${body}` : body,
    };
  }

  const statusLine = edgeStatusSummary(status, durationMs);
  const body = prompt || fallback;
  return {
    showTooltip: truncated || durationHidden,
    statusLine,
    body,
    accessibleLabel: statusLine ? `${statusLine} · ${body}` : body,
  };
}
