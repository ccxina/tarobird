import {
  TEAMWORK_OWNER_CONFIRMATION_MARKER,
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

// Structured signal for cards that need the owner's own answer. The node prompt tells Bots to put
// TEAMWORK_OWNER_CONFIRMATION_MARKER at the start of the question card's header (or of the question
// text when the tool has no header) for side effects such as publishing, sending, deleting, paying,
// pushing, merging or making something public. Marked cards are never auto-answered under any policy.
// Engines and models may swap in full-width brackets or add spaces.
const OWNER_CONFIRMATION_MARKER_PATTERN = new RegExp(`[\\[［【]\\s*${TEAMWORK_OWNER_CONFIRMATION_MARKER.slice(1, -1)}\\s*[\\]］】]`);

export function hasTeamworkOwnerConfirmationMarker(text: string): boolean {
  return OWNER_CONFIRMATION_MARKER_PATTERN.test(text);
}

const IRREVERSIBLE_PATTERN = /不可逆|无法撤销|无法恢复|不可撤回|永久生效|外部副作用|\b(?:irreversible|cannot\s+be\s+undone|can't\s+be\s+undone|destructive\s+action)\b|取り消せません|元に戻せません/i;

// Tool-call permission / consent elicitations (such as Codex MCP tool consent cards)
// must never be auto-approved under auto_resolve or upstream_resolve.
const TOOL_CONSENT_OPTION_PATTERN = /^(?:允许本次|本会话允许|始终允许|永久允许|仅本次允许|本次允许|allow\s+once|allow\s+this\s+time|allow\s+(?:for\s+)?(?:this\s+)?session|always\s+allow|今回のみ許可|このセッションで許可|常に許可)(?:$|[\s,，。.:：!！/（(])/i;
const TOOL_CONSENT_CONTEXT_PATTERN = /(?:^|\n)\s*(?:MCP\s*服务|MCP\s*server|工具声明的风险级别)\s*[:：]|持续授权|codex_approval_kind|\b(?:mcp[_ ]tool[_ ]call|tool[_ ]call\s+consent|permission\s+(?:request|approval|consent))\b/i;
const PERMISSION_ALLOW_OPTION_PATTERN = /^(?:allow|approve|grant|authorize|permit|允许|批准|授权|放行|許可(?:する)?|承認(?:する)?)$/i;
const PERMISSION_DENY_OPTION_PATTERN = /^(?:deny|reject|decline|refuse|disallow|cancel|拒绝|驳回|不允许|取消|拒否(?:する)?|キャンセル)$/i;

// Conservative fallback for cards a Bot forgot to mark: only an option label that itself confirms a
// side effect (such as 「确认发布」, "Yes, make it public" or "Send now"). Topic words in the header,
// question or descriptions are deliberately ignored, so routine choices that merely mention
// publishing, deleting or paying stay auto-answerable. Anything subtler relies on the marker.
const EXPLICIT_SIDE_EFFECT_OPTION_PATTERN = new RegExp([
  "^(?:确认|确定|立即|马上|现在)(?:直接|立即|马上|现在)?(?:发布|发表|发帖|发送|发出|发|推送|上传|上线|部署|公开|删除|删|清空|销毁|支付|付款|转账|购买|下单|合并|提交)",
  "^(?:yes|confirm|ok|okay|go\\s+ahead)\\b[\\s,:;-]*(?:and\\s+)?(?:publish|post|send|e-?mail|delete|remove|wipe|destroy|pay|purchase|buy|transfer|charge|push|force[- ]?push|merge|deploy|release|ship|submit|go\\s+live|make\\s+(?:it|this|the\\s+\\S+)\\s+public)\\b",
  "^(?:publish|post|send|delete|pay|push|deploy|merge|release|ship)\\s+(?:it\\s+)?(?:now|permanently)\\b",
  "^(?:pay|charge|transfer)\\s+(?:[$€£¥]\\s*)?\\d",
  "^(?:はい[、,\\s]*|今すぐ)(?:公開|投稿|送信|削除|支払|購入|デプロイ|リリース)",
].join("|"), "i");

function stripOptionTag(label: string): string {
  return label.trim().replace(/\s*[(（](?:recommended|推荐|推奨|default|默认)[)）]\s*$/i, "").trim();
}

// A recommendation on an explicit confirm-or-cancel prompt is not the owner's
// authorization. Do not infer consent requests from topic words or descriptions.
const PERSONAL_CONFIRMATION = /^(?:我(?:本人)?确认|I (?:personally )?confirm|私が承認します)[。.！!]?$/i;
const GIT_PUSH_TARGET = /^(?:force[- ]?)?push to [\w.-]+\/[\w.-]+(?:\/[\w.-]+)*$/i;

function isConsentQuestion(headerAndQuestion: string, optionLabels: readonly string[]): boolean {
  if (TOOL_CONSENT_CONTEXT_PATTERN.test(headerAndQuestion)) return true;
  const cleanedLabels = optionLabels.map(stripOptionTag).filter(Boolean);
  if (cleanedLabels.some(label => TOOL_CONSENT_OPTION_PATTERN.test(label))) return true;
  if (cleanedLabels.length >= 2) {
    const hasAllow = cleanedLabels.some(label => PERMISSION_ALLOW_OPTION_PATTERN.test(label));
    const hasDeny = cleanedLabels.some(label => PERMISSION_DENY_OPTION_PATTERN.test(label));
    if (hasDeny && cleanedLabels.some(label => PERSONAL_CONFIRMATION.test(label) || GIT_PUSH_TARGET.test(label))) return true;
    const allPermission = cleanedLabels.every(
      label => PERMISSION_ALLOW_OPTION_PATTERN.test(label) || PERMISSION_DENY_OPTION_PATTERN.test(label),
    );
    if (hasAllow && hasDeny && allPermission) return true;
  }
  return false;
}

/** Detect whether a single question must wait for the owner's own answer: it carries
 * {@link TEAMWORK_OWNER_CONFIRMATION_MARKER}, asks for explicit consent, states that the
 * action is irreversible, or offers an option that explicitly confirms a side effect.
 * Such cards must never be auto-answered. */
export function isSideEffectConfirmationQuestion(q: NormalizedTeamworkQuestion, cardTitle?: string): boolean {
  const headerAndQuestion = [cardTitle, q.header, q.question]
    .filter((part): part is string => typeof part === "string" && part.trim().length > 0)
    .join("\n");
  if (hasTeamworkOwnerConfirmationMarker(headerAndQuestion)) return true;
  const optionLabels = q.options.map(o => o.label);
  const optionDescriptions = q.options.map(o => o.description ?? "").filter(Boolean);
  if (IRREVERSIBLE_PATTERN.test([headerAndQuestion, ...optionLabels, ...optionDescriptions].join("\n"))) return true;
  if (isConsentQuestion(headerAndQuestion, optionLabels)) return true;
  return optionLabels.some(label => EXPLICIT_SIDE_EFFECT_OPTION_PATTERN.test(stripOptionTag(label)));
}

/** Detect whether an AskUserQuestion payload contains any card that must pause for the owner under
 * every policy: one marked with {@link TEAMWORK_OWNER_CONFIRMATION_MARKER}, a tool-consent card, or
 * one the conservative fallback recognizes as a side-effect confirmation. */
export function isSideEffectConfirmationCard(toolInput: unknown): boolean {
  const root = toolInput && typeof toolInput === "object" && !Array.isArray(toolInput)
    ? (toolInput as Record<string, unknown>)
    : undefined;
  const cardTitle = typeof root?.title === "string" && root.title.trim()
    ? root.title.trim()
    : undefined;
  const questions = normalizeQuestionsFromToolInput(toolInput);
  if (questions.length === 0) {
    const fallbackText = [root?.title, root?.header, root?.question, root?.prompt]
      .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
      .join("\n");
    if (!fallbackText) return false;
    return hasTeamworkOwnerConfirmationMarker(fallbackText)
      || IRREVERSIBLE_PATTERN.test(fallbackText)
      || TOOL_CONSENT_CONTEXT_PATTERN.test(fallbackText);
  }
  return questions.some(q => isSideEffectConfirmationQuestion(q, cardTitle));
}

// In ordinary prose a Bot may explain that it did not show a confirmation card.
// Match the whole description, never a standalone marker or a live card header.
const ABSENT_CONFIRMATION_CARD = new RegExp(
  String.raw`(?:(?:没(?:有)?|未(?:曾)?|不再)(?:弹出?|显示|发出|发送|发起)|(?:不是|并非)(?:(?:这个|该|本)节点的)?)\s*${OWNER_CONFIRMATION_MARKER_PATTERN.source}\s*卡片?`,
  "g",
);
// "Even if you approved, it would still be impossible" is a status report.
// Keep the conditional when approval actually enables the action.
const INEFFECTIVE_CONFIRMATION = /(?:就算|即使|即便|哪怕)(?:现在)?(?:你|您)(?:现在)?(?:确认|同意|批准|授权|点头)(?:了|之后|以后|后|的话)(?=[，, \t]*(?:也|仍然?|依然|还是)(?:无法|没法|不能|不行|办不到|发不出|做不到|执行不了))/g;

// If we set aside a mention of confirmation, keep short follow-up requests
// that otherwise relied on that mention to pause the workflow.
const FOLLOWUP_REQUEST_PATTERNS: readonly RegExp[] = [
  /(?:请|麻烦|劳烦)(?:你|您)?(?:直接|明确|再次|手动)?(?:确认|批准|同意|授权|回复|答复)/,
  /(?:确认|批准|同意|授权)(?:后|之后|以后|吗|么|[?？])/,
  /(?:是否|能否|可以|要不要)[^。！？?\n]{0,40}[?？]/,
];

// Plain-text requests for the owner's own reply or confirmation. Bots are told to ask with a card,
// but some still end the turn with "回我一个「发」" or "waiting for your approval". Courtesy endings
// such as "如需调整请告诉我" or "let me know if you want changes" deliberately do not match.
const TEXT_OWNER_REQUEST_PATTERNS: readonly RegExp[] = [
  /(?:回|回复|回个|告诉)我?(?:一个|一句|一声|个)?\s*[「“"『‘'][^」”"』’'\n]{1,16}[」”"』’']/,
  /(?:需要|要|等|请|待|得)(?:你|您|主人)(?:的)?(?:确认|批准|同意|授权|点头|拍板|定夺|回复|答复)/,
  /(?:你|您)(?:确认|同意|批准|授权|点头)(?:后|之后|以后|了|的话)/,
  /(?:要不要|要我)(?:现在|直接|马上)?(?:发|发布|发表|发帖|发送|提交|推送|合并|删除|部署|上线|付款|支付|购买)[^\n？?]{0,40}[？?]/,
  /是否(?:现在|直接|马上)?(?:发布|发表|发帖|发送|提交|推送|合并|删除|部署|上线|付款|支付|购买)[^\n？?]{0,40}[？?]/,
  /\b(?:reply|respond|answer)\s+(?:me\s+)?(?:with\s+)?["“'‘][^"”'’\n]{1,24}["”'’]/i,
  /\b(?:awaiting|waiting\s+(?:for|on)|need|needs|require|requires|pending)\s+(?:your|the\s+owner'?s?)\s+(?:explicit\s+)?(?:confirmation|approval|go-?ahead|sign-?off|ok|okay|permission|reply|answer)\b/i,
  /\bconfirm\s+(?:before\s+I|and\s+I(?:'ll|\s+will))\b/i,
  /\b(?:once|after|when)\s+you\s+(?:confirm|approve|reply|say\s+(?:so|yes|go))\b/i,
  /\b(?:shall|should)\s+I\s+(?:go\s+ahead|proceed|publish|post|send|submit|push|merge|delete|deploy|release|pay|buy)\b[^\n?]{0,60}\?/i,
  /確認(?:を)?(?:お願いします|お願いいたします|ください|して(?:ください|いただけますか))/,
  /(?:返信|返事|ご指示|承認)(?:を)?(?:ください|お願いします)/,
  /よろしい(?:ですか|でしょうか)/,
];

/** The part of a reply that can address the owner: its last two paragraphs, without code or quotes. */
function teamworkReplyTail(text: string): string {
  const prose = text
    .replace(/```[\s\S]*?(?:```|$)/g, "\n")
    .replace(/~~~[\s\S]*?(?:~~~|$)/g, "\n")
    .split("\n")
    .filter(line => !/^\s*>/.test(line))
    .join("\n");
  const paragraphs = prose.split(/\n\s*\n/).map(part => part.trim()).filter(Boolean);
  return paragraphs.slice(-2).join("\n\n").slice(-600).trim();
}

/** Detect a completed reply that asks the owner in plain text instead of a question card, so a
 * Team work node pauses for the owner's reply instead of handing the question downstream.
 * Every policy pauses on an explicit request for the owner's reply or confirmation. `pause_branch`
 * also pauses when the reply ends with a question. Returns the excerpt to show, or undefined. */
export function teamworkTextQuestionExcerpt(text: string, policy: TeamworkQuestionPolicy): string | undefined {
  const tail = teamworkReplyTail(text);
  if (!tail) return undefined;
  // Remove only the negated phrase, not a separate request later in the same reply.
  // A heading on the next line can itself be the actual confirmation request.
  const prose = tail.split("\n").map(line => line.replace(ABSENT_CONFIRMATION_CARD, " ")).join("\n")
    .replace(INEFFECTIVE_CONFIRMATION, " ");
  const requests = prose
    .replace(/(?:不(?:再)?(?:需要|用|必|要)|无需|无须|没必要|甭|毋须)(?:再)?(?:等(?:待)?)?(?:你|您|主人)(?:的)?(?:确认|批准|同意|授权|点头|拍板|定夺|回复|答复)/g, "")
    .replace(/\b(?:do(?:es)?n['’]t|not|never|no longer)\s+(?:need|require|wait(?:ing)?\s+(?:for|on))\s+(?:your|the owner['’]?s?)\s+(?:explicit\s+)?(?:confirmation|approval|go-?ahead|sign-?off|ok|okay|permission|reply|answer)\b/gi, "");
  const asks = hasTeamworkOwnerConfirmationMarker(prose)
    || (prose !== tail && FOLLOWUP_REQUEST_PATTERNS.some(pattern => pattern.test(requests)))
    || TEXT_OWNER_REQUEST_PATTERNS.some(pattern => pattern.test(requests))
    || policy === "pause_branch" && /[?？][\s*_`)）」』"”]*$/.test(tail);
  return asks ? tail.slice(-320) : undefined;
}

function makeId(prefix: string): string {
  const uuid = typeof globalThis.crypto?.randomUUID === "function"
    ? globalThis.crypto.randomUUID().replaceAll("-", "").slice(0, 16)
    : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
  return `${prefix}_${uuid}`;
}

/** Provenance Core attaches to answers it picks under `auto_resolve`, so the Bot never reads them as the owner's. */
export const TEAMWORK_AUTO_RESOLVE_ANSWER_NOTE = "auto-selected by the Team work workflow's auto-resolve policy, not by the owner; not owner confirmation";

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

/** Deterministically resolve an AskUserQuestion payload without human interruption.
 * Cards that must wait for the owner ({@link isSideEffectConfirmationCard}) are never auto-answered. */
export function resolveAutonomousAskUserQuestion(
  toolInput: unknown,
  context?: Partial<TeamworkAutonomousTurnContext> & { upstreamAnswerText?: string; conversationId?: string },
): AutonomousQuestionResolution {
  if (isSideEffectConfirmationCard(toolInput)) {
    return { answers: {}, formValues: {}, records: [], summaryText: "" };
  }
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
