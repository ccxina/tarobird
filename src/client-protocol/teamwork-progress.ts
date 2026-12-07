import { blocksText, type Block } from "./index.js";
import { anyRun, RUN_FINAL_ANSWER_ELEMENT } from "./run.js";
import { runPlanPreview } from "./run-plan.js";
import { runThinkingPreview } from "./run-thinking.js";
import { isTeamworkAuditText } from "./teamwork-question.js";

export type TeamworkInputStatus = "running" | "queued" | "unknown" | "inactive";
export const TEAMWORK_INPUT_STATUS_CAPABILITY = "teamwork.input-status.v1";

// After this much visible silence, the waiter checks whether this exact input is still running.
// A confirmed running input starts a fresh observation window.
const INACTIVITY_MS = 15 * 60_000;

export class TeamworkReplyInactivity {
  private deadline = Date.now() + INACTIVITY_MS;
  private readonly observed = new Map<string, { version: number; content: string | undefined }>();

  get remainingMs(): number {
    return Math.max(0, this.deadline - Date.now());
  }

  renew(): void {
    this.deadline = Date.now() + INACTIVITY_MS;
  }

  keepWaiting(state: unknown): boolean {
    if (state === "unknown") {
      // An inconclusive read needs a fresh check soon, without dispatching again.
      this.deadline = Date.now() + 15_000;
    } else if (state === "running" || state === "queued") {
      this.renew();
    } else {
      return false;
    }
    return true;
  }

  observe(id: string, version: number, readContent: () => string | undefined): void {
    const previous = this.observed.get(id);
    if (previous && version <= previous.version) return;
    const content = readContent();
    this.observed.set(id, { version, content: content ?? previous?.content });
    if (content !== undefined && content !== previous?.content) this.renew();
  }
}

/** Rendered timestamps and message/journal revisions are not reply activity. */
export function teamworkReplyContent(blocks: Block[]): string | undefined {
  const evidence: unknown[] = [];
  for (const block of blocks) {
    switch (block.type) {
      case "text": {
        const text = block.text.trim();
        if (text && !isTeamworkAuditText(text)) evidence.push([block.type, text]);
        break;
      }
      case "image":
      case "file":
      case "audio":
        evidence.push([block.type, block.attachmentId]);
        break;
      case "run":
        if (block.thinking?.trim() || block.tools.length || block.todos.length) {
          evidence.push([block.type, block.thinking?.trim(), block.tools, block.todos]);
        }
        break;
      case "card": {
        const run = anyRun(block);
        if (!run) {
          const text = blocksText([block]).trim();
          if (text && !isTeamworkAuditText(text)) evidence.push([block.type, text]);
          break;
        }
        const { current, count, completed, failed } = run;
        const thinking = runThinkingPreview(block, run);
        const plan = runPlanPreview(block, run);
        // Full cards name streamed markdown; the compact Core card puts its
        // plain answer after the leading status line.
        const text = block.elements.flatMap((element, index) => element.type === "markdown" && element.text?.trim() &&
          (element.name === RUN_FINAL_ANSWER_ELEMENT || /^md_\d+$/.test(element.id ?? "") ||
            (index > 0 && !element.id && !element.name)) ? [element.text.trim()] : []);
        // Running tool panels may gain output without changing the summary's
        // active tool or counters. Their body is separate from the status chrome.
        const panels = blocksText([{ ...block, title: undefined, elements: block.elements
          .filter(element => element.type === "collapsible")
          .flatMap(element => element.children ?? []) }]).trim();
        if (current || count || completed || failed || thinking || plan || text.length || panels) {
          evidence.push([
            block.type, count, completed, failed,
            current && [current.seq, current.kind, current.name, current.callId, current.status, current.input, current.text, current.output, current.exitCode],
            thinking?.text,
            plan && [plan.items, plan.total, plan.completed],
            text, panels,
          ]);
        }
        break;
      }
    }
  }
  if (evidence.length) return JSON.stringify(evidence);
}
