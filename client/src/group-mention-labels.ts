import { createContext } from "react";

/** Visible labels of the open group's members, keyed by the exact member key
 * an older picker wrote into message text (`local:<botId>` or
 * `remote:<hostId>:<botId>`). Empty outside a group. */
export const GroupMentionLabelsContext = createContext<ReadonlyMap<string, string>>(new Map());

const CJK = "\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}";
const SCOPED = new RegExp(`(\`+)[^\`]*?\\1|(^|[\\s,，。!！?？:：;；、(（\\[【「『《“‘]|[${CJK}])([@＠])((?:local|remote):[a-z0-9_:/.-]*)`, "giu");
const AFTER = /[\s,，。.!！?？:：;；、)）\]】」』》”’]/u;

/** Older group messages stored the picker's member key in their text. Show
 * the member's label in its place. The stored text and its recipients stay as
 * they were; code, unknown keys and keys that groupMentions would not read as
 * a mention are left as written. */
export function displayGroupMentionKeys(text: string, labels: ReadonlyMap<string, string>): string {
  if (!labels.size || !/[@＠](?:local|remote):/i.test(text)) return text;
  let fence: { character: string; length: number } | undefined;
  return text.split("\n").map(line => {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker && marker[1]![0] === fence.character && marker[1]!.length >= fence.length && !marker[2]!.trim()) fence = undefined;
      return line;
    }
    if (marker && (marker[1]![0] !== "`" || !marker[2]!.includes("`"))) {
      fence = { character: marker[1]![0]!, length: marker[1]!.length };
      return line;
    }
    return line.replace(SCOPED, (whole: string, code: string | undefined, prefix: string, at: string, raw: string, offset: number) => {
      if (code !== undefined) return whole;
      const next = line[offset + whole.length];
      if (next !== undefined && !AFTER.test(next)) return whole;
      const key = raw.replace(/[.:]+$/, "");
      const label = labels.get(key.replace(/^(local|remote):/i, (_, kind: string) => `${kind.toLowerCase()}:`));
      return label ? `${prefix}${at}${label}${raw.slice(key.length)}` : whole;
    });
  }).join("\n");
}
