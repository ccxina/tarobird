import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/i18n.js", async () => ({
  ...await vi.importActual<typeof import("../src/i18n.js")>("../src/i18n.js"),
  useLocale: () => "zh",
}));

import { HtmlReader } from "../src/HtmlReader.js";

// Markup only (no browser): which frame HtmlReader mounts before and after 「运行脚本」.
// Clicking, execution and the per-file reset are covered by e2e/html-preview.spec.ts.
const text = "<!doctype html><html><body><p>hi</p><script>parent.ran=1</script></body></html>";

describe("HtmlReader script opt-in", () => {
  const originalDocument = globalThis.document;
  const originalWindow = globalThis.window;
  afterEach(() => {
    Object.defineProperty(globalThis, "document", { value: originalDocument, configurable: true, writable: true });
    Object.defineProperty(globalThis, "window", { value: originalWindow, configurable: true, writable: true });
  });

  it("starts static: a script-less sandbox, no relay, and an unpressed 运行脚本 button", () => {
    const markup = renderToStaticMarkup(<HtmlReader text={text} truncated={false} name="a.html"/>);
    expect(markup).toContain('sandbox=""');
    expect(markup).not.toContain("allow-scripts");
    expect(markup).not.toContain("html-preview-sandbox.html");
    expect(markup).toContain("script-src &#x27;none&#x27;");
    expect(markup).toMatch(/<button type="button" class="html-reader-reload html-reader-scripts" aria-pressed="false">.*?<span>运行脚本<\/span><\/button>/);
  });

  it("mounts the hardened relay only once scripts are requested", () => {
    Object.defineProperty(globalThis, "window", { value: {}, configurable: true, writable: true });
    Object.defineProperty(globalThis, "document", { value: { baseURI: "https://hub.example.test/" }, configurable: true, writable: true });
    const markup = renderToStaticMarkup(<HtmlReader text={text} truncated={false} name="a.html" hideToolbar runScripts/>);
    expect(markup).toContain('sandbox="allow-scripts"');
    expect(markup).toContain('src="https://hub.example.test/html-preview-sandbox.html"');
    expect(markup).not.toContain("srcdoc");
  });
});
