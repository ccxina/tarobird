import type { Question } from "./question-draft.js";

export type QuestionOption = Question["options"][number];

export interface PresentedQuestionOption {
  title: string;
  description?: string;
  recommended: boolean;
}

const LEADING_RECOMMENDED = /^[(\uFF08]\s*(?:recommended|推荐|推奨)\s*[)\uFF09]\s*/i;
const TRAILING_CHINESE_DETAIL = /^(.+?)\s*（([^（）]{6,})）$/;

/** True when a step's short header is empty or duplicates the full prompt text. */
export function isDuplicateStepHeader(question: { header: string; question: string }): boolean {
  const header = question.header.trim();
  return header.length === 0 || header === question.question.trim();
}

/**
 * Presentation-only formatting for a question option.
 * Never mutates the original option or changes the submitted value.
 */
export function presentQuestionOption(option: QuestionOption): PresentedQuestionOption {
  const originalLabel = option.label.trim();
  const explicitDescription = option.description?.trim();

  let title = originalLabel.length > 0 ? originalLabel : option.label;
  let recommended = false;

  const recommendedMatch = LEADING_RECOMMENDED.exec(title);
  if (recommendedMatch) {
    const stripped = title.slice(recommendedMatch[0].length).trim();
    if (stripped.length > 0) {
      title = stripped;
      recommended = true;
    }
  }

  let description = explicitDescription ? option.description : undefined;
  if (!explicitDescription) {
    const detailMatch = TRAILING_CHINESE_DETAIL.exec(title);
    if (detailMatch) {
      const mainTitle = detailMatch[1]!.trim();
      const detail = detailMatch[2]!.trim();
      if (mainTitle.replace(/\s+/g, "").length >= 2 && detail.length >= 6) {
        title = mainTitle;
        description = detail;
      }
    }
  }

  return { title, description, recommended };
}
