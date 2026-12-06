import type { Nodes } from "mdast";
import { expect, it } from "vitest";
import { parseMarkdownChunks, parseMarkdownSyntax } from "../src/markdown-parser.js";
import { markdownPlainText } from "../src/markdown-plain-text.js";

function syntaxValues(source: string, type: "inlineMath" | "math" | "inlineCode" | "code") {
  const values: string[] = [];
  function walk(node: Nodes) {
    if (node.type === type) values.push(node.value);
    if ("children" in node) node.children.forEach(walk);
  }
  walk(parseMarkdownSyntax(source));
  return values;
}

it.each([
  '"$QA_FIRST" "$QA_SECOND"',
  'run-task "$TOOL_PATH" "$TOOL_CONFIG" --input "$PWD/example.txt"',
  "echo '$first' '$second'",
  'echo "${root}" "$filename"',
  'echo "$_src" "$dest_"',
  'echo "$USER", "$HOME"',
  'echo "$HOME"/$FILE',
  'echo "$root/$filename"',
  'echo $FIRST:$SECOND',
  'echo $first --output=$second',
  'echo ${prefix}${suffix}',
])("keeps shell variables literal in %s", async source => {
  const used = new Set<"math" | "highlight">();
  await parseMarkdownChunks(source, { used });
  expect(used.has("math")).toBe(false);
  expect(markdownPlainText(source)).toBe(source);
});

it("keeps shell variables alongside deliberate formulas on the same line", () => {
  const source = 'Try "$FIRST" "$SECOND", then $x^2$, "$a/b$units" and ${x}$units. Also $x\' + "y"$meters.';
  expect(syntaxValues(source, "inlineMath")).toEqual(["x^2", "a/b", "{x}", 'x\' + "y"']);
  expect(markdownPlainText(source)).toBe('Try "$FIRST" "$SECOND", then x^2, "a/bunits" and {x}units. Also x\' + "y"meters.');
});

it("retains braces, dollar boundaries and explicit math modes", () => {
  const source = 'Math: $x$, $S_0$, ${a+b}$, $$a+b$$.\n\n$$\na^2+b^2=c^2\n$$';
  expect(syntaxValues(source, "inlineMath")).toEqual(["x", "S_0", "{a+b}", "a+b"]);
  expect(syntaxValues(source, "math")).toEqual(["a^2+b^2=c^2"]);
});

it("keeps escapes and both code containers under normal Markdown rules", () => {
  const command = '"$FIRST" "$SECOND"';
  const source = 'Escaped "\\$FIRST" "\\$SECOND".\n\n' + '`' + command + '`\n\n```sh\n' + command + '\n```';
  expect(syntaxValues(source, "inlineMath")).toEqual([]);
  expect(syntaxValues(source, "inlineCode")).toEqual([command]);
  expect(syntaxValues(source, "code")).toEqual([command]);
  expect(markdownPlainText(source)).toBe('Escaped "$FIRST" "$SECOND".\n\n' + command + '\n\n' + command);
});
