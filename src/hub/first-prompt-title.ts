const sentences = new Intl.Segmenter("zh", { granularity: "sentence" });
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const words = new Intl.Segmenter(undefined, { granularity: "word" });
const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Bopomofo}]/u;
const leadingCommand = /^\/[\p{L}\p{N}_-]+(?:[:.][\p{L}\p{N}_-]+)*(?:@[\w.-]+)?(?=\s|$)\s*/u;
const trailingPunctuation = /[\s\p{P}]+$/u;

export function firstPromptTitle(text: string): string {
  const line = text.trim().replace(leadingCommand, "").split(/[\r\n\u2028\u2029]/u, 1)[0]!.replace(/\s+/gu, " ");
  const sentence = sentences.segment(line)[Symbol.iterator]().next().value?.segment;
  const candidate = sentence?.replace(trailingPunctuation, "") ?? "";
  const limit = cjk.test(candidate) ? 20 : 40;
  let end = 0, count = 0;
  for (const { segment } of graphemes.segment(candidate)) {
    // The wire title also has a UTF-16 length limit. Keep whole clusters.
    if (count === limit || end + segment.length > 256) break;
    end += segment.length;
    count++;
  }
  if (end > 0 && end < candidate.length) {
    const word = words.segment(candidate).containing(end);
    if (word?.isWordLike && word.index > 0 && word.index < end) end = word.index;
  }
  return candidate.slice(0, end).replace(trailingPunctuation, "");
}
