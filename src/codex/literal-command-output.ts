/** Keep native command output displayable without dispatching Host directives. */
export function literalCommandOutput(
  text: string,
  carriesDirectives: ((text: string) => boolean) | undefined,
  fallback: () => string,
): string {
  if (!text || !carriesDirectives || !carriesDirectives(text)) return text;
  let longest = 2;
  for (const run of text.matchAll(/`+/g)) if (run[0].length > longest) longest = run[0].length;
  const fence = "`".repeat(longest + 1);
  const literal = `${fence}\n${text}\n${fence}`;
  return carriesDirectives(literal) ? fallback() : literal;
}
