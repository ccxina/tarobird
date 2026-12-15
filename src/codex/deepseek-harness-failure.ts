// Keep vendor-defined status codes separate from arbitrary upstream messages.
const turnCodes = new Set([
  "ABORTED", "ACCOUNT_QUOTA", "ACCOUNT_SIGN_IN_REQUIRED", "ACCOUNT_TOKEN_INVALID", "AUTH",
  "CLIENT_UPGRADE_REQUIRED", "CONTENT_REFUSED", "CONTEXT_WINDOW_EXCEEDED", "DISCOVERY_FAILED",
  "DISCOVERY_UNSUPPORTED", "DUPLICATE_ADAPTER", "DUPLICATE_DIRECTORY", "DUPLICATE_DISCOVERY",
  "EMPTY_RESPONSE", "FILES_API", "IMAGE_OFFLOAD_REQUIRED", "INVALID_ADAPTER", "INVALID_CATALOG",
  "INVALID_CONFIG", "INVALID_CREDENTIAL", "INVALID_DIRECTORY", "INVALID_DISCOVERY", "INVALID_MODEL_CONTEXT",
  "INVALID_MODEL_INFO", "INVALID_MODEL_MAX_TOKENS", "INVALID_MODEL_REASONING", "INVALID_PREPARED_CALL",
  "INVALID_REPLAY_STATE", "INVALID_REQUEST", "INVALID_RESPONSE", "INVALID_TOOL_ARGUMENTS", "MALFORMED_RESPONSE", "MISSING_CREDENTIAL",
  "MODEL_SWITCH_COMPACTION_FAILED", "MODEL_UNSUPPORTED", "NO_ADAPTER", "NO_CREDENTIAL_STORE", "NO_DISCOVERY",
  "PI_AI_ERROR", "QUOTA", "RATE_LIMIT", "REGISTRATION_DISPOSED", "REQUEST_EXTENSION", "REQUEST_HEADERS",
  "SERVER", "STREAM_CLOSED", "TIMEOUT", "TOOL_ACTIVATION_FAILED", "TOOL_REGISTRY_UNAVAILABLE",
  "TRANSPORT", "UNKNOWN", "UNKNOWN_MODEL", "UNSTORABLE_PROVIDER_ID",
  "UNSUPPORTED_CONTENT", "UNSUPPORTED_OPTION", "UNSUPPORTED_REASONING_EFFORT",
]);

const rpcCodes = new Set(["internal", "not_found", "bad_request", "gateway/internal", "session/agent-busy", "session/writer-held", "transport/timeout"]);
const terminalStatuses = new Set(["error", "max-tokens", "refusal", "blocked", "interrupted", "forked"]);

export const DEEPSEEK_INVALID_TOOL_ARGUMENTS_MESSAGE = "DeepSeek Harness received invalid tool arguments from the model";

/** The new provider diagnostics can quote the tool name and complete argument text. */
export function safeDeepSeekFailureMessage(message: string, turnCode?: unknown): string {
  if (turnCode === "INVALID_TOOL_ARGUMENTS") return DEEPSEEK_INVALID_TOOL_ARGUMENTS_MESSAGE;
  if (/^(?:DeepSeek Harness agent failed: )?Tool call "[\s\S]*\r?\n\r?\nReceived arguments:\r?\n/.test(message)) {
    // An untyped notice can be sanitized without claiming a confirmed terminal status.
    return "DeepSeek Harness reported invalid model-generated tool arguments";
  }
  return message;
}

export class DeepSeekHarnessRunFailure extends Error {
  readonly status: string;
  readonly code: string | undefined;
  readonly httpStatus: number | undefined;

  constructor(
    message: string,
    readonly origin: "turn-end" | "reply-stream" | "agent-error" | "result-delivery" | "prompt-rpc",
    status: string,
    evidence: { code?: unknown; httpStatus?: unknown; cause?: unknown } = {},
  ) {
    super(origin === "turn-end" || origin === "agent-error"
      ? safeDeepSeekFailureMessage(message, origin === "turn-end" ? evidence.code : undefined)
      : message, { cause: evidence.cause });
    this.name = "DeepSeekHarnessRunFailure";
    const { code, httpStatus } = evidence;
    if (origin === "turn-end") {
      this.status = terminalStatuses.has(status) ? status : "unknown";
      this.code = typeof code === "string" && (turnCodes.has(code) || /^HTTP_[45]\d{2}$/.test(code)) ? code : undefined;
      this.httpStatus = typeof httpStatus === "number" && Number.isInteger(httpStatus) && httpStatus >= 100 && httpStatus <= 599
        ? httpStatus : undefined;
    } else if (origin === "reply-stream" || origin === "prompt-rpc") {
      this.status = origin === "prompt-rpc" ? "rejected" : status === "ended" ? "ended" : "error";
      this.code = typeof code === "string" && rpcCodes.has(code) ? code : undefined;
    } else {
      this.status = origin === "result-delivery" ? "completed" : "unconfirmed";
    }
  }
}
