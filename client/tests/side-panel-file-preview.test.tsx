import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { SidePanelFilePreview, type SidePanelFilePreviewProps } from "../src/SidePanelFilePreview.js";
import { designTextFile, type DesignDocument } from "../src/workbench-design.js";
import { emptyBoard } from "../src/workbench-model.js";

const file = { id: "file", title: "Saved file" };
const render = (props: SidePanelFilePreviewProps) => renderToStaticMarkup(<SidePanelFilePreview {...props}/>);
const deck = (html: string): DesignDocument => ({
  schema: 1, id: file.id, revision: 1, format: "slides", receipts: [],
  files: {
    "project/deck.json": designTextFile(JSON.stringify({ v: 4, order: ["first", "second"], cover: "second" })),
    "project/slides/first.html": designTextFile(html),
    "project/slides/second.html": designTextFile("<section><h1>Second page</h1></section>"),
  },
});

describe("side panel file preview", () => {
  it("renders the saved note heading, checklist state and literal text", () => {
    const markup = render({ tab: { ...file, kind: "markdown" }, markdown: "# Meeting\n- [x] Done\n- [ ] Follow up\n<img src=x>" });
    expect(markup).toContain("Meeting");
    expect(markup).toContain("Done");
    expect(markup).toContain("Follow up");
    expect(markup).toContain('d="m1 3 1.4 1.4 2.5-3"');
    expect(markup).toContain('&lt;img src=x&gt;');
    expect(markup).not.toContain('<img');
  });

  it("uses whiteboard coordinates and texts without copying external paints or deleted elements", () => {
    const board = emptyBoard(file.id);
    board.scene.elements = [
      { id: "a", type: "ellipse", x: 10, y: 20, width: 50, height: 40, backgroundColor: "url(https://example.invalid/paint)" },
      { id: "b", type: "text", x: 20, y: 30, width: 40, height: 20, text: "Pair", fontSize: 14 },
      { id: "c", type: "arrow", x: 90, y: 40, width: 30, height: 10, points: [[0, 0], [-30, -10]], endArrowhead: "arrow" },
      { id: "d", type: "text", x: 100, y: 100, width: 30, height: 20, text: "Deleted", isDeleted: true },
    ];
    const markup = render({ tab: { ...file, kind: "whiteboard" }, board });
    expect(markup).toContain("<ellipse");
    expect(markup).toContain("Pair");
    expect(markup).toContain('points="90,40 60,30"');
    expect(markup).toContain('marker-end="url(#preview-arrow-');
    expect(markup).not.toMatch(/Deleted|https:/);
  });

  it("reads the first saved slide as text and safe colors without carrying document markup into the App", () => {
    const markup = render({ tab: { ...file, kind: "design", designFormat: "slides" }, design: deck(`
      <section style="background:#e4ecfa;color:#192f58">
        <style>@import url("https://example.invalid/theme");</style>
        <script>Script content</script><template><h1>Template content</h1></template>
        <aside>Speaker notes</aside><p hidden>Hidden content</p>
        <img src="https://example.invalid/picture" onerror="alert(1)" alt="Image content">
        <h1>Ship &amp; Test</h1><p>Release plan</p>
      </section>
    `) });
    expect(markup).toContain('fill="#e4ecfa"');
    expect(markup).toContain('fill="#192f58"');
    expect(markup).toContain("Ship &amp; Test");
    expect(markup).toContain("Release plan");
    expect(markup).not.toMatch(/Second page|Speaker notes|Hidden content|Template content|Script content|Image content|example\.invalid|onerror|<section/);
  });

  it("uses the file title and icon when the first slide has no extractable text", () => {
    const markup = render({ tab: { ...file, kind: "design", designFormat: "slides" }, design: deck('<section><iframe src="https://example.invalid"></iframe></section>') });
    expect(markup).toContain(file.title);
    expect(markup).toContain('aria-hidden="true"');
    expect(markup).not.toContain("example.invalid");
  });
});
