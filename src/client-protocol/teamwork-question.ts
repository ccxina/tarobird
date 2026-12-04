import {
  type TeamworkQuestionPolicy,
  type TeamworkResolvedQuestion,
} from "./teamwork.js";

export interface TeamworkAutonomousTurnContext {
  runId: string;
  nodeId: string;
  policy: TeamworkQuestionPolicy;
  goal?: string;
  upstreamSummary?: string;
  nodeLabel?: string;
  startedAt: number;
}

export interface NormalizedTeamworkQuestionOption {
  label: string;
  description?: string;
}

export interface NormalizedTeamworkQuestion {
  header: string;
  question: string;
  multiSelect: boolean;
  required: boolean;
  allowFreeText: boolean;
  minSelections?: number;
  maxSelections?: number;
  options: NormalizedTeamworkQuestionOption[];
}

export interface AutonomousQuestionResolution {
  answers: Record<string, string>;
  formValues: Record<string, string | string[]>;
  summaryText: string;
  records: TeamworkResolvedQuestion[];
}

const RECOMMENDED_PATTERN = /(?:\(\s*(?:recommended|推荐|推奨)\s*\)|（\s*(?:recommended|推荐|推奨)\s*）)\s*$/i;
const NEGATED_RECOMMENDATION = /\b(?:not|never|isn.t)\s+(?:(?:the|a|generally|usually|currently)\s+)*(?:recommended|default)\b|\bunrecommended\b|(?:不(?:予|再|作|太|是|做|为)?|非|勿|别)(?:推荐|建议|默认|首选)/i;

function makeId(prefix: string): string {
  const uuid = typeof globalThis.crypto?.randomUUID === "function"
    ? globalThis.crypto.randomUUID().replaceAll("-", "").slice(0, 16)
    : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
  return `${prefix}_${uuid}`;
}

/** Detect Core's auto-resolution audit note so runners never treat it as the Bot's final answer. */
export function isTeamworkAuditText(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.startsWith("**Team work 自动代答") || trimmed.startsWith("**Team work Auto-Resolved");
}

function normalizeQuestionsFromToolInput(toolInput: unknown): NormalizedTeamworkQuestion[] {
  if (!toolInput || typeof toolInput !== "object") return [];
  const root = toolInput as Record<string, unknown>;
  const rawList = Array.isArray(root.questions)
    ? root.questions
    : typeof root.question === "string"
      ? [root]
      : [];

  const result: NormalizedTeamworkQuestion[] = [];
  for (let i = 0; i < rawList.length; i++) {
    const raw = rawList[i];
    if (!raw || typeof raw !== "object") continue;
    const obj = raw as Record<string, unknown>;
    const question = typeof obj.question === "string" && obj.question.trim()
      ? obj.question.trim()
      : typeof obj.prompt === "string" && obj.prompt.trim()
        ? obj.prompt.trim()
        : `Question ${i + 1}`;
    const header = typeof obj.header === "string" && obj.header.trim()
      ? obj.header.trim()
      : `Question ${i + 1}`;
    const rawOptions = Array.isArray(obj.options) ? obj.options : [];
    const options: NormalizedTeamworkQuestionOption[] = [];
    for (const opt of rawOptions) {
      if (typeof opt === "string" && opt.trim()) {
        options.push({ label: opt.trim() });
      } else if (opt && typeof opt === "object") {
        const record = opt as Record<string, unknown>;
        const label = typeof record.label === "string" && record.label.trim()
          ? record.label.trim()
          : typeof record.value === "string" && record.value.trim()
            ? record.value.trim()
            : "";
        if (label) {
          options.push({
            label,
            ...(typeof record.description === "string" && record.description.trim()
              ? { description: record.description.trim() }
              : {}),
          });
        }
      }
    }
    const multiSelect = obj.multiSelect === true;
    const required = obj.required !== false;
    const allowFreeText = obj.allowFreeText !== false;
    const minSelections = typeof obj.minSelections === "number" && Number.isInteger(obj.minSelections)
      ? obj.minSelections
      : undefined;
    const maxSelections = typeof obj.maxSelections === "number" && Number.isInteger(obj.maxSelections)
      ? obj.maxSelections
      : undefined;
    result.push({
      header,
      question,
      multiSelect,
      required,
      allowFreeText,
      ...(minSelections !== undefined ? { minSelections } : {}),
      ...(maxSelections !== undefined ? { maxSelections } : {}),
      options,
    });
  }
  return result;
}

function recommendedIndices(question: NormalizedTeamworkQuestion): number[] {
  const choices = question.options.flatMap((option, index) => {
    const text = [option.label, option.description].filter(Boolean).join(" ");
    return RECOMMENDED_PATTERN.test(option.label) && !NEGATED_RECOMMENDATION.test(text) ? [index] : [];
  });
  const min = question.multiSelect ? Math.max(1, question.minSelections ?? 1) : 1;
  const max = question.multiSelect ? (question.maxSelections ?? choices.length) : 1;
  return choices.length >= min && choices.length <= max ? choices : [];
}

/** Match a live upstream Bot's text answer against preset question options. */
export function matchUpstreamAnswerToOptions(
  upstreamReply: string,
  options: readonly NormalizedTeamworkQuestionOption[],
  multiSelect: boolean,
): number[] {
  const reply = upstreamReply.trim();
  if (!reply || options.length === 0) return [];
  const lower = reply.toLowerCase();
  const matched: number[] = [];
  const exact = options.flatMap((opt, idx) => {
    const clean = (v: string) => v.trim().toLowerCase().replace(/\s*[(（](?:recommended|推荐|默认)[)）]\s*$/i, "").trim();
    return clean(lower) === clean(opt.label) ? [idx] : [];
  });
  if (exact.length === 1) return exact;
  if (/\b(?:not|don.t|never|except)\b|不要|不选|排除|别选/i.test(reply)) return [];
  const named = options.flatMap((option, index) => lower.includes(option.label.trim().toLowerCase()) ? [index] : []);
  if (named.length === 1 || (multiSelect && named.length > 0)) return named;
  // 2. Explicit ordinal reference like "选项 2", "第2项", "Option 2", "#2", or leading "2."
  const numMatches = [...reply.matchAll(/(?:选项|第|option\s*|choice\s*|#)\s*(\d+)|^\s*(\d+)[\.\)）、]/gim)];
  for (const m of numMatches) {
    const n = Number(m[1] ?? m[2]);
    if (Number.isInteger(n) && n >= 1 && n <= options.length) {
      matched.push(n - 1);
      if (!multiSelect) return [n - 1];
    }
  }
  return [...new Set(matched)].sort((a, b) => a - b);
}

/** Deterministically resolve an AskUserQuestion payload without human interruption. */
export function resolveAutonomousAskUserQuestion(
  toolInput: unknown,
  context?: Partial<TeamworkAutonomousTurnContext> & { upstreamAnswerText?: string; conversationId?: string },
): AutonomousQuestionResolution {
  const questions = normalizeQuestionsFromToolInput(toolInput);
  const answers: Record<string, string> = {};
  const formValues: Record<string, string | string[]> = {};
  const records: TeamworkResolvedQuestion[] = [];
  const now = Date.now();
  const nodeId = context?.nodeId ?? "tw_node";
  const nodeLabel = context?.nodeLabel ?? nodeId;

  for (let i = 0; i < questions.length; i++) {
    const q = questions[i]!;
    let chosenAnswer: string;
    let strategy: TeamworkResolvedQuestion["strategy"];
    let rationale: string;
    const assumptions: string[] = [];

    const upstreamMatched = context?.upstreamAnswerText?.trim()
      ? matchUpstreamAnswerToOptions(context.upstreamAnswerText, q.options, q.multiSelect)
      : [];

    if (context?.upstreamAnswerText?.trim() && (q.options.length === 0 || upstreamMatched.length > 0)) {
      if (q.options.length > 0 && upstreamMatched.length > 0) {
        const labels = upstreamMatched.map(idx => q.options[idx]!.label);
        chosenAnswer = labels.join(", ");
        formValues[`q${i}`] = q.multiSelect ? upstreamMatched.map(String) : String(upstreamMatched[0]!);
      } else {
        chosenAnswer = context.upstreamAnswerText.trim().slice(0, 3500);
        formValues[`q${i}_other`] = chosenAnswer;
      }
      strategy = "upstream_answer";
      rationale = "Resolved directly from live upstream Bot decision.";
      assumptions.push(`Upstream Bot decided "${chosenAnswer.slice(0, 120)}" for "${q.header}".`);
    } else if (q.options.length > 0) {
      const indices = recommendedIndices(q);
      if (!indices.length) return { answers: {}, formValues: {}, records: [], summaryText: "" };
      chosenAnswer = indices.map(idx => q.options[idx]!.label).join(", ");
      strategy = "recommended_option";
      rationale = "Selected the explicitly recommended option.";
      formValues[`q${i}`] = q.multiSelect ? indices.map(String) : String(indices[0]!);
      assumptions.push(`Used the recommendation for "${q.header}".`);
    } else {
      return { answers: {}, formValues: {}, records: [], summaryText: "" };
    }

    answers[q.question] = chosenAnswer;
    records.push({
      id: makeId("twq"),
      nodeId,
      nodeLabel,
      ...(context?.conversationId ? { conversationId: context.conversationId } : {}),
      header: q.header,
      question: q.question,
      chosenAnswer,
      rationale,
      assumptions,
      strategy,
      resolvedAt: now,
    });
  }

  const summaryText = records
    .map(r => `- **${r.header}**: ${r.chosenAnswer}`)
    .join("\n");

  return { answers, formValues, summaryText, records };
}

export function formatAutonomousQuestionAuditMarkdown(
  records: readonly TeamworkResolvedQuestion[],
  locale: string = "zh",
): string {
  if (records.length === 0) return "";
  const isZh = locale.toLowerCase().startsWith("zh");
  const heading = isZh
    ? `**Team work 自动代答（${records.length} 项）** · 已按自主策略继续执行，避免工作流中断`
    : `**Team work Auto-Resolved (${records.length})** · Continued autonomously without stalling the workflow`;
  const lines = [heading];
  for (const item of records) {
    lines.push(
      isZh
        ? `- **${item.header || "问题"}**：${item.question}\n  - 自动采纳：**${item.chosenAnswer}**（${item.strategy === "recommended_option" ? "推荐选项" : item.strategy === "upstream_answer" ? "上游上下文代答" : item.strategy === "default_option" ? "默认可行选项" : "自主默认假设"}）`
        : `- **${item.header || "Question"}**: ${item.question}\n  - Auto-selected: **${item.chosenAnswer}** (${item.strategy})`,
    );
  }
  return lines.join("\n");
}
