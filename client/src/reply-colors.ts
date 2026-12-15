export const replyColorOptions = [
  { id: "plain", label: "不分色" },
  { id: "simple", label: "简洁（默认）" },
  { id: "sunrise", label: "莫奈日出" },
  { id: "peach", label: "白桃汽水" },
  { id: "luminous", label: "流光蓝" },
] as const;

export type ReplyColors = typeof replyColorOptions[number]["id"];
export const DEFAULT_REPLY_COLORS: ReplyColors = "simple";

export function normalizeReplyColors(value: unknown): ReplyColors {
  return replyColorOptions.find(option => option.id === value)?.id ?? DEFAULT_REPLY_COLORS;
}
