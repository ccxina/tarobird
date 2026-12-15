import { readFile } from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Capacitor } from "@capacitor/core";
import {
  HTML_PREVIEW_BOOTSTRAP_SCRIPT,
  HTML_PREVIEW_CSP_SCRIPTS,
  HTML_PREVIEW_CSP_STATIC,
  HTML_PREVIEW_WEBRTC_GLOBALS,
  canRunSandboxedHtmlScripts,
  isHtmlFilename,
  prepareHtmlPreviewDocument,
  resolveHtmlPreviewSandboxSrc,
} from "../src/html-preview.js";

describe("isHtmlFilename", () => {
  it("matches explicit .html and .htm filenames case-insensitively", () => {
    for (const name of ["report.html", "INDEX.HTML", "deck.htm", "  page.HTM  ", "a.b.html"]) {
      expect(isHtmlFilename(name), name).toBe(true);
    }
  });

  it("rejects non-HTML filenames including SVG, spoofed extensions and inner suffixes", () => {
    for (const name of ["fake.svg", "fake.mp4", "fake.pdf", "page.html.txt", "page.xhtml", "page.html.exe", "html", ".htaccess", ""]) {
      expect(isHtmlFilename(name), name).toBe(false);
    }
  });
});

describe("prepareHtmlPreviewDocument", () => {
  it("preserves fallback content only in script-free previews", () => {
    const raw = "<template><noscript>nested fallback</noscript></template><noscript>fallback only</noscript><p>kept</p>";
    expect(prepareHtmlPreviewDocument(raw, { allowScripts: false })).toContain(raw);
    const interactive = prepareHtmlPreviewDocument(raw, { allowScripts: true });
    expect(interactive).not.toContain("fallback");
    expect(interactive).toContain("<p>kept</p>");
  });

  it("injects strict CSP, x-dns-prefetch-control: off, no-referrer, and WebRTC bootstrap right after doctype while preserving <html> attributes and <head>", () => {
    const raw = `<!DOCTYPE html>\n<html lang="zh" class="demo-theme"><head><title>测试报告</title><style>body{color:#111}</style></head><body><h1>你好</h1></body></html>`;
    const out = prepareHtmlPreviewDocument(raw, { allowScripts: true });
    expect(
      out.startsWith(
        `<!DOCTYPE html><meta http-equiv="Content-Security-Policy" content="${HTML_PREVIEW_CSP_SCRIPTS}"><meta http-equiv="x-dns-prefetch-control" content="off"><meta name="referrer" content="no-referrer"><script>${HTML_PREVIEW_BOOTSTRAP_SCRIPT}</script>\n`,
      ),
    ).toBe(true);
    expect(out).toContain('<html lang="zh" class="demo-theme">');
    expect(out).toContain("<title>测试报告</title>");
    expect(out).toContain("<h1>你好</h1>");
  });

  it("uses script-src 'none' and omits bootstrap script when allowScripts is false", () => {
    const out = prepareHtmlPreviewDocument("<!doctype html><html><body><script>alert(1)</script></body></html>", { allowScripts: false });
    expect(out).toContain(`content="${HTML_PREVIEW_CSP_STATIC}"`);
    expect(out).toContain('<meta http-equiv="x-dns-prefetch-control" content="off">');
    expect(out).toContain("script-src 'none'");
    expect(out).not.toContain("script-src 'unsafe-inline'");
    expect(out).not.toContain(HTML_PREVIEW_BOOTSTRAP_SCRIPT);
  });

  it("defeats HTML comment smuggling and pre-head script injection before <html> or after <!doctype>", () => {
    const smuggled1 = `<!-- <head> --><html lang="zh" class="demo"><body><img src="https://example.invalid/x.png"></body></html>`;
    const out1 = prepareHtmlPreviewDocument(smuggled1, { allowScripts: true });
    const cspIndex1 = out1.indexOf('http-equiv="Content-Security-Policy"');
    const bootstrapIndex1 = out1.indexOf(HTML_PREVIEW_BOOTSTRAP_SCRIPT);
    const commentIndex1 = out1.indexOf("<!-- <head> -->");
    expect(cspIndex1).toBeGreaterThan(-1);
    expect(bootstrapIndex1).toBeGreaterThan(cspIndex1);
    expect(commentIndex1).toBeGreaterThan(bootstrapIndex1);

    const smuggled2 = `<!doctype html><!-- <head><meta http-equiv="Content-Security-Policy" content="default-src *"> --><html><head></head><body>Hi</body></html>`;
    const out2 = prepareHtmlPreviewDocument(smuggled2, { allowScripts: true });
    const cspIndex2 = out2.indexOf(HTML_PREVIEW_CSP_SCRIPTS);
    const commentIndex2 = out2.indexOf("<!-- <head>");
    expect(cspIndex2).toBeGreaterThan(-1);
    expect(commentIndex2).toBeGreaterThan(cspIndex2);

    const preHeadScript = `<script>window.__early=1;</script><head><meta http-equiv="Content-Security-Policy" content="default-src *"></head><body>ok</body>`;
    const out3 = prepareHtmlPreviewDocument(preHeadScript, { allowScripts: true });
    const cspIndex3 = out3.indexOf(HTML_PREVIEW_CSP_SCRIPTS);
    const bootIndex3 = out3.indexOf(HTML_PREVIEW_BOOTSTRAP_SCRIPT);
    const userScriptIndex3 = out3.indexOf("window.__early=1;");
    expect(cspIndex3).toBeGreaterThan(-1);
    expect(bootIndex3).toBeGreaterThan(cspIndex3);
    expect(userScriptIndex3).toBeGreaterThan(bootIndex3);
    expect(out3).not.toContain("default-src *");
  });

  it("strips untrusted CSP/referrer/refresh/DNS metas, <base>, resource-hint <link>, and nested frame/embed tags including inside <template>", () => {
    const hostile = [
      `<!doctype html><html lang="zh"><head>`,
      `<meta http-equiv="Content-Security-Policy" content="default-src *">`,
      `<meta http-equiv='Content-Security-Policy-Report-Only' content='default-src *'>`,
      `<meta http-equiv=x-dns-prefetch-control content=on>`,
      `<meta http-equiv="&#114;efresh" content="0;url=https://evil.invalid">`,
      `<meta name="referrer" content="unsafe-url">`,
      `<meta name="&#114;eferrer" content="origin">`,
      `<meta name="viewport" content="width=device-width,initial-scale=1">`,
      `<base href="https://evil.invalid/">`,
      `<link rel="dns-prefetch" href="//dns-leak.invalid">`,
      `<link rel="preconnect" href="https://preconnect.invalid">`,
      `<link rel="prefetch" href="https://prefetch.invalid">`,
      `<link rel="prerender" href="https://prerender.invalid">`,
      `<link rel="preload" as="script" href="https://preload.invalid/a.js">`,
      `<link rel="modulepreload" href="https://mod.invalid/a.mjs">`,
      `<link/rel="dns-prefetch"/href="//slash.invalid">`,
      `<link rel="stylesheet" href="data:text/css,body{color:#111}">`,
      `</head><body>`,
      `<iframe srcdoc="<script>new RTCPeerConnection()</script>">fallback</iframe>`,
      `<frame src="about:blank">`,
      `<frameset><frame src="about:blank"></frameset>`,
      `<portal src="https://evil.invalid"></portal>`,
      `<fencedframe src="https://evil.invalid"></fencedframe>`,
      `<object data="https://evil.invalid"><object data="nested">inner</object></object>`,
      `<embed src="https://evil.invalid/x.swf">`,
      `<template><iframe srcdoc="<script>1</script>"></iframe><link rel="dns-prefetch" href="//tpl.invalid"><meta name="referrer" content="unsafe-url"><p>keep-tpl</p></template>`,
      `<textarea><iframe srcdoc="literal-text"></iframe><meta name="referrer" content="literal-referrer"></textarea>`,
      `<script>const keep = "<iframe srcdoc='rawtext'></iframe>";</script>`,
      `<p>safe-body</p>`,
      `</body></html>`,
    ].join("\n");

    const out = prepareHtmlPreviewDocument(hostile, { allowScripts: true });
    expect(out).not.toContain("default-src *");
    expect(out).not.toContain("Content-Security-Policy-Report-Only");
    expect(out).not.toContain("content=on");
    expect(out).not.toContain("&#114;efresh");
    expect(out).not.toContain("unsafe-url");
    expect(out).not.toContain("&#114;eferrer");
    expect(out).not.toContain("<base");
    expect(out).not.toContain("dns-leak.invalid");
    expect(out).not.toContain("preconnect.invalid");
    expect(out).not.toContain("prefetch.invalid");
    expect(out).not.toContain("prerender.invalid");
    expect(out).not.toContain("preload.invalid");
    expect(out).not.toContain("mod.invalid");
    expect(out).not.toContain("slash.invalid");
    expect(out).not.toContain("tpl.invalid");
    expect(out).not.toContain("new RTCPeerConnection()");
    expect(out).not.toContain("<frame");
    expect(out).not.toContain("<frameset");
    expect(out).not.toContain("<portal");
    expect(out).not.toContain("<fencedframe");
    expect(out).not.toContain("<object");
    expect(out).not.toContain("<embed");
    // Safe tags and rawtext bodies are preserved verbatim.
    expect(out).toContain('<meta name="viewport" content="width=device-width,initial-scale=1">');
    expect(out).toContain('<link rel="stylesheet" href="data:text/css,body{color:#111}">');
    expect(out).toContain("<p>keep-tpl</p>");
    expect(out).toContain("<p>safe-body</p>");
    expect(out).toContain(`<textarea><iframe srcdoc="literal-text"></iframe><meta name="referrer" content="literal-referrer"></textarea>`);
    expect(out).toContain(`const keep = "<iframe srcdoc='rawtext'></iframe>";`);
  });

  it("strips UTF-8 BOM and normalizes malformed doctypes", () => {
    const withBom = `\uFEFF<!doctype html><html><body>BOM</body></html>`;
    const outBom = prepareHtmlPreviewDocument(withBom, { allowScripts: true });
    expect(outBom.startsWith("<!doctype html><meta http-equiv=\"Content-Security-Policy\"")).toBe(true);

    const malformed = `<!doctype html "><!-- <html><body>evil</body></html>`;
    const outMalformed = prepareHtmlPreviewDocument(malformed, { allowScripts: true });
    expect(outMalformed.startsWith(`<!doctype html><meta http-equiv="Content-Security-Policy" content="${HTML_PREVIEW_CSP_SCRIPTS}">`)).toBe(true);
    expect(outMalformed.indexOf("<!--")).toBeGreaterThan(outMalformed.indexOf(HTML_PREVIEW_CSP_SCRIPTS));
  });

  it("wraps bare HTML fragments with charset, viewport, strict CSP, x-dns-prefetch-control: off, and bootstrap", () => {
    const out = prepareHtmlPreviewDocument("<h1>中文片段</h1><p>内容</p>", { allowScripts: true });
    expect(out).toBe(
      `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${HTML_PREVIEW_CSP_SCRIPTS}"><meta http-equiv="x-dns-prefetch-control" content="off"><meta name="referrer" content="no-referrer"><script>${HTML_PREVIEW_BOOTSTRAP_SCRIPT}</script><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><h1>中文片段</h1><p>内容</p></body></html>`,
    );
  });

  it("keeps offline CSP directives closed by name including worker-src and child-src", () => {
    for (const policy of [HTML_PREVIEW_CSP_SCRIPTS, HTML_PREVIEW_CSP_STATIC]) {
      expect(policy).toContain("default-src 'none'");
      expect(policy).toContain("worker-src 'none'");
      expect(policy).toContain("child-src 'none'");
      expect(policy).toContain("connect-src 'none'");
      expect(policy).toContain("frame-src 'none'");
      expect(policy).toContain("object-src 'none'");
      expect(policy).toContain("base-uri 'none'");
      expect(policy).toContain("form-action 'none'");
      expect(policy).not.toMatch(/https?:|wss?:|\*/);
    }
  });

  it("ships a valid WebRTC and nested-iframe lockdown bootstrap script aligned with the outer relay", async () => {
    expect(HTML_PREVIEW_WEBRTC_GLOBALS).toContain("RTCPeerConnection");
    expect(HTML_PREVIEW_WEBRTC_GLOBALS).toContain("webkitRTCPeerConnection");
    expect(HTML_PREVIEW_WEBRTC_GLOBALS).toContain("RTCDataChannel");
    expect(HTML_PREVIEW_BOOTSTRAP_SCRIPT).not.toMatch(/<\/script/i);
    expect(() => new Function(HTML_PREVIEW_BOOTSTRAP_SCRIPT)).not.toThrow();
    expect(HTML_PREVIEW_BOOTSTRAP_SCRIPT).toContain("writable:false,configurable:false");
    expect(HTML_PREVIEW_BOOTSTRAP_SCRIPT).toContain("HTMLIFrameElement");
    expect(HTML_PREVIEW_BOOTSTRAP_SCRIPT).toContain('"srcdoc"');
    expect(HTML_PREVIEW_BOOTSTRAP_SCRIPT).toContain('"setAttribute"');

    const shell = await readFile("client/public/html-preview-sandbox.html", "utf8");
    expect(shell).toContain('<meta http-equiv="x-dns-prefetch-control" content="off">');
    expect(shell).toContain('<meta name="referrer" content="no-referrer">');
    expect(shell).toContain("worker-src 'none'");
    expect(shell).toContain("connect-src 'none'");
    expect(shell).toContain('sandbox="allow-scripts"');
    expect(shell).not.toContain("allow-same-origin");
    expect(shell).toContain("RTCPeerConnection");
  });
});

describe("canRunSandboxedHtmlScripts", () => {
  const originalDocument = globalThis.document;
  const originalWindow = globalThis.window;

  afterEach(() => {
    vi.restoreAllMocks();
    Object.defineProperty(globalThis, "document", { value: originalDocument, configurable: true, writable: true });
    Object.defineProperty(globalThis, "window", { value: originalWindow, configurable: true, writable: true });
  });

  it("returns true on non-native platforms (Web / Electron / Desktop)", () => {
    vi.spyOn(Capacitor, "isNativePlatform").mockReturnValue(false);
    expect(canRunSandboxedHtmlScripts()).toBe(true);
  });

  it("returns false on native Capacitor when widget guard meta is missing", () => {
    vi.spyOn(Capacitor, "isNativePlatform").mockReturnValue(true);
    vi.spyOn(Capacitor, "getPlatform").mockReturnValue("ios");
    Object.defineProperty(globalThis, "document", {
      value: { querySelector: () => null },
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, "window", {
      value: { tarobotWidgetIsolation: { supported: () => true } },
      configurable: true,
      writable: true,
    });
    expect(canRunSandboxedHtmlScripts()).toBe(false);
  });

  it("returns false on iOS/Android when tarobotWidgetIsolation is missing, false, or throws", () => {
    vi.spyOn(Capacitor, "isNativePlatform").mockReturnValue(true);
    Object.defineProperty(globalThis, "document", {
      value: { querySelector: (selector: string) => (selector.includes("tarobot-widget-guard") ? {} : null) },
      configurable: true,
      writable: true,
    });

    for (const platform of ["ios", "android"]) {
      vi.spyOn(Capacitor, "getPlatform").mockReturnValue(platform);
      Object.defineProperty(globalThis, "window", { value: {}, configurable: true, writable: true });
      expect(canRunSandboxedHtmlScripts(), `${platform} missing`).toBe(false);

      Object.defineProperty(globalThis, "window", {
        value: { tarobotWidgetIsolation: { supported: () => false } },
        configurable: true,
        writable: true,
      });
      expect(canRunSandboxedHtmlScripts(), `${platform} false`).toBe(false);

      Object.defineProperty(globalThis, "window", {
        value: { tarobotWidgetIsolation: { supported: () => { throw new Error("bridge"); } } },
        configurable: true,
        writable: true,
      });
      expect(canRunSandboxedHtmlScripts(), `${platform} throws`).toBe(false);
    }
  });

  it("returns true on iOS/Android only when both meta guard and native isolation flag pass", () => {
    vi.spyOn(Capacitor, "isNativePlatform").mockReturnValue(true);
    Object.defineProperty(globalThis, "document", {
      value: { querySelector: (selector: string) => (selector.includes("tarobot-widget-guard") ? {} : null) },
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, "window", {
      value: { tarobotWidgetIsolation: { supported: () => true } },
      configurable: true,
      writable: true,
    });

    for (const platform of ["ios", "android"]) {
      vi.spyOn(Capacitor, "getPlatform").mockReturnValue(platform);
      expect(canRunSandboxedHtmlScripts(), platform).toBe(true);
    }
  });
});

describe("resolveHtmlPreviewSandboxSrc", () => {
  const originalDocument = globalThis.document;
  const originalWindow = globalThis.window;

  afterEach(() => {
    Object.defineProperty(globalThis, "document", { value: originalDocument, configurable: true, writable: true });
    Object.defineProperty(globalThis, "window", { value: originalWindow, configurable: true, writable: true });
  });

  it("resolves html-preview-sandbox.html relative to document.baseURI on Web", () => {
    Object.defineProperty(globalThis, "window", { value: {}, configurable: true, writable: true });
    Object.defineProperty(globalThis, "document", {
      value: { baseURI: "https://hub.example.test/app/" },
      configurable: true,
      writable: true,
    });
    expect(resolveHtmlPreviewSandboxSrc()).toBe("https://hub.example.test/app/html-preview-sandbox.html");
  });
});
