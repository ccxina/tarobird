import { wrapSandboxedDocument } from "../../src/plugin-sandbox-runtime.js";

// All descendants, the worker and the 41-byte WebAssembly module use inert
// local content. No probe creates a WebRTC object or connects to a network service.
const inertGuest = `<!doctype html><html><head>
<meta http-equiv="x-dns-prefetch-control" content="on">
<link rel="dns-prefetch" href="about:blank">
<link rel="preconnect" href="about:blank">
</head><body><main>Guest policy fixture</main>
<iframe srcdoc="<p>Static child sentinel</p>"></iframe>
<iframe src="data:text/html,Static child sentinel"></iframe>
<script>
(async () => {
  const violations = [];
  document.addEventListener("securitypolicyviolation", event => violations.push(event.effectiveDirective));
  const staticFrames = document.querySelectorAll("iframe, frame, object, embed").length;
  const dataFrame = document.createElement("iframe");
  dataFrame.src = "data:text/html,Static%20runtime%20sentinel";
  const srcdocFrame = document.createElement("iframe");
  srcdocFrame.srcdoc = "<p>Static runtime sentinel</p>";
  document.body.append(dataFrame, srcdocFrame);
  let workerStarted = false;
  const blob = URL.createObjectURL(new Blob(['postMessage("inert-ready")'], { type: "text/javascript" }));
  try {
    const worker = new Worker(blob);
    await new Promise(resolve => {
      worker.onmessage = () => { workerStarted = true; resolve(); };
      worker.onerror = () => resolve();
      setTimeout(resolve, 500);
    });
    worker.terminate();
  } catch {}
  URL.revokeObjectURL(blob);
  let wasmResult = null;
  let wasmError = null;
  try {
    // Minimal synthetic module exporting add(i32, i32) -> i32.
    const wasmBytes = new Uint8Array([
      0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
      0x01, 0x07, 0x01, 0x60, 0x02, 0x7f, 0x7f, 0x01, 0x7f,
      0x03, 0x02, 0x01, 0x00,
      0x07, 0x07, 0x01, 0x03, 0x61, 0x64, 0x64, 0x00, 0x00,
      0x0a, 0x09, 0x01, 0x07, 0x00, 0x20, 0x00, 0x20, 0x01, 0x6a, 0x0b,
    ]);
    const { instance } = await WebAssembly.instantiate(wasmBytes);
    wasmResult = instance.exports.add(2, 3);
  } catch (err) {
    wasmError = String(err && err.name ? err.name + ": " + err.message : err);
  }
  let evalBlocked = false;
  try {
    eval("1 + 1");
  } catch {
    evalBlocked = true;
  }
  await new Promise(resolve => setTimeout(resolve, 250));
  parent.postMessage({ protocol: "tarobird.plugin.v1", id: "policy-fixture", result: {
    childFrames: staticFrames,
    hints: document.querySelectorAll("link[rel='dns-prefetch'], link[rel='preconnect']").length,
    dns: document.querySelector("meta[http-equiv='x-dns-prefetch-control']")?.content,
    csp: document.querySelector("meta[http-equiv='Content-Security-Policy']")?.content,
    rtc: [typeof RTCPeerConnection, typeof webkitRTCPeerConnection, typeof RTCDataChannel],
    workerStarted, wasmResult, wasmError, evalBlocked, violations,
  } }, "*");
})();
</script></body></html>`;

const allowWasm = new URLSearchParams(location.search).get("wasm") === "1";
const shell = document.querySelector<HTMLIFrameElement>("#shell")!;
const result = document.querySelector("#result")!;
window.addEventListener("message", (event) => {
  if (event.source !== shell.contentWindow) return;
  if (event.data?.type === "tarobird-plugin-shell-ready") {
    shell.contentWindow?.postMessage({ type: "tarobird-plugin-init", document: wrapSandboxedDocument(inertGuest, [], { allowWasm }) }, "*");
  } else if (event.data?.id === "policy-fixture") {
    result.textContent = JSON.stringify(event.data.result);
  }
});
shell.src = shell.dataset.source!;
