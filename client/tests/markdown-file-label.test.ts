import type { Element, Nodes } from "hast";
import { expect, it } from "vitest";
import { isMarkdownFileLabel } from "../src/markdown-file-label.js";
import { parseMarkdownChunks } from "../src/markdown-parser.js";

it("recognizes inline filenames and source locations without inspecting the filesystem", () => {
  for (const label of ["src/retry.ts:42", "lib.ts:4:3", "src/Main.kt#L2-L4", "开场横版.mp4", "README.md", "docs\\demo.pdf"]) {
    expect(isMarkdownFileLabel(label), label).toBe(true);
  }
  for (const code of ["npm test", "cat README.md", "reconnect()", "v1.2", "https://example.test/index.html",
    "//example.test/a.png", "print('demo.ts')", "x = 'hello'", "a".repeat(513) + ".ts"]) {
    expect(isMarkdownFileLabel(code), code).toBe(false);
  }
});

it("keeps literal text, fenced code and linked code intact", async () => {
  const code: Element[] = [];
  function walk(node: Nodes) {
    if (node.type === "element" && node.tagName === "code") code.push(node);
    if ("children" in node) node.children.forEach(walk);
  }
  const text = 'report.ts and `report.ts` [`report.ts`](https://example.test/demo) `npm test`\n\n~~~\nreport.ts\n~~~';
  for (const chunk of await parseMarkdownChunks(text)) walk(JSON.parse(chunk));
  expect(code.map(node => node.properties.className)).toEqual([["reply-file"], undefined, undefined, undefined]);
  expect(code[0]!.children).toEqual([{ type: "text", value: "report.ts" }]);
});
