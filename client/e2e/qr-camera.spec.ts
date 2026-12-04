import { test, expect } from "@playwright/test";
import { writeFile } from "node:fs/promises";
import QRCode from "qrcode";
import { createServer } from "./fixtures/vite.js";
import { pairingLink, parsePairingLink, type PairingPayload } from "../src/pairing-link.js";
import { pairingQrErrorCorrectionLevel } from "../src/PairingCode.js";
import { qrPublicCertificate } from "./fixtures/qr-public-certificate.js";
import type { CameraFrame } from "./fixtures/qr-camera.js";

// Diagnostic-only rejected encoding. Keep the original comparison samples in
// evidence without shipping the unverified compact presentation to users.
function pairingQrLink(payload: PairingPayload) {
  const legacy = pairingLink(payload), json = new URL(legacy).searchParams.get("data")!;
  const compact = json.replace(/[%&+#]/g, char => encodeURIComponent(char));
  const invite = payload.kind === "connect" && payload.invite ? `&invite=${payload.invite}` : "";
  return `tarocub://pair?data=${compact}${invite}`;
}

test("live-frame decoding retains legacy successes and reads resolved QR masks", async ({ page }, info) => {
  const server = await createServer({ server: { host: "127.0.0.1", port: 0 } }); await server.listen();
  try {
    const payloads: PairingPayload[] = [
      { v: 1, kind: "approve", hubPublicKey: "A".repeat(48), code: "12345678" },
      { v: 1, kind: "connect", hubPublicKey: "A".repeat(48), routes: [{ name: "Direct", url: "https://192.168.10.20:8788", certificateAuthority: qrPublicCertificate }], invite: "i".repeat(43) },
    ];
    const frames: CameraFrame[] = [];
    for (const payload of payloads) for (const [format, encode] of [["legacy", pairingLink], ["compact", pairingQrLink]] as const) for (const width of [640, 1280]) for (let mask = 0; mask < 8; mask++) {
      const text = encode(payload), qr = QRCode.create(text, { errorCorrectionLevel: "M", maskPattern: mask });
      const frame = { label: `${payload.kind}-${format}-${width}-${mask}`, text, size: qr.modules.size, modules: Array.from(qr.modules.data), width };
      frames.push(frame);
      if (payload.kind === "connect" && width === 640) frames.push({ ...frame, label: frame.label + "-resolved", minModulePixels: 3 });
    }
    await page.goto(server.resolvedUrls!.local[0]! + "e2e/fixtures/qr-scanner.html");
    const results = await page.evaluate(async frames => {
      const { compareFrames } = await import("/e2e/fixtures/qr-camera.ts");
      return compareFrames(frames);
    }, frames);
    const evidence = info.outputPath("decoder-comparison.json");
    await writeFile(evidence, JSON.stringify(results, null, 2));
    await info.attach("decoder-comparison", { path: evidence, contentType: "application/json" });
    expect(results.some(r => !r.legacy.ok)).toBe(true);
    // Below 3 pixels/module, capture aliasing can still require moving closer.
    // Keep those samples in the evidence instead of silently dropping failures.
    expect(results.filter(r => (r.modulePixels >= 3 || r.legacy.ok) && !r.current.ok)).toEqual([]);
    expect(results.some(r => !r.legacy.ok && r.current.ok)).toBe(true);
  } finally { await server.close(); }
});

for (const failure of ["draw", "ended"] as const) test(`camera ${failure} failure offers retry and releases its owned tracks`, async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "Synthetic canvas captureStream is Chromium-only; decoder coverage also runs in WebKit.");
  const server = await createServer({ server: { host: "127.0.0.1", port: 0 } }); await server.listen();
  try {
    await page.goto(server.resolvedUrls!.local[0]! + "e2e/fixtures/qr-scanner.html");
    await page.evaluate(failure => {
      const canvas = document.createElement("canvas"); canvas.width = 640; canvas.height = 480;
      const context = canvas.getContext("2d")!;
      context.fillStyle = "white"; context.fillRect(0, 0, 640, 480);
      const stream = canvas.captureStream(24);
      const paint = setInterval(() => context.fillRect(0, 0, 640, 480), 40);
      stream.getVideoTracks()[0]!.addEventListener("ended", () => clearInterval(paint));
      Object.assign(window, { cameraStream: stream });
      Object.getPrototypeOf(navigator.mediaDevices).getUserMedia = async () => stream;
      if (failure === "draw") {
        const original = CanvasRenderingContext2D.prototype.drawImage;
        CanvasRenderingContext2D.prototype.drawImage = function(...args: Parameters<typeof original>) {
          if (args[0] instanceof HTMLVideoElement) throw new Error("fixture_draw_failure");
          return original.apply(this, args);
        };
      }
    }, failure);
    await page.getByRole("button", { name: "Open scanner" }).click();
    await page.getByRole("button", { name: "打开摄像头", exact: true }).click();
    if (failure === "ended") {
      await expect(page.getByRole("button", { name: "正在扫描…", exact: true })).toBeVisible();
      await page.evaluate(() => {
        const stream = (window as unknown as { cameraStream: MediaStream }).cameraStream;
        stream.getVideoTracks()[0]!.dispatchEvent(new Event("ended"));
      });
    }
    await expect(page.getByRole("alert")).toContainText("无法使用摄像头");
    await expect(page.getByRole("button", { name: "打开摄像头", exact: true })).toBeEnabled();
    expect(await page.evaluate(() => (window as unknown as { cameraStream: MediaStream }).cameraStream.getTracks().every(t => t.readyState === "ended"))).toBe(true);
    await expect(page.locator("output")).toBeEmpty();
  } finally { await server.close(); }
});

test("dense multi-route certificate QR uses level L and decodes from washed-out desktop-screen camera frames (#403)", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "Synthetic canvas screen-camera simulation runs in Chromium.");
  const server = await createServer({ server: { host: "127.0.0.1", port: 0 } }); await server.listen();
  try {
    const shortApprove = pairingLink({ v: 1, kind: "approve", hubPublicKey: "A".repeat(48), code: "12345678" });
    expect(pairingQrErrorCorrectionLevel(shortApprove)).toBe("M");

    const payload: PairingPayload = {
      v: 2,
      kind: "connect",
      hubPublicKey: "MCowBQYDK2VwAyEA" + "A".repeat(43) + "=",
      routes: [
        { name: "Direct", url: "https://192.168.10.20:8788", certificateAuthority: qrPublicCertificate },
        { name: "Direct", url: "https://10.0.0.15:8788", certificateAuthority: qrPublicCertificate },
        { name: "Direct", url: "https://172.16.20.30:8788", certificateAuthority: qrPublicCertificate },
        { name: "VPS", url: "https://relay.example.test" },
      ],
      invite: "j".repeat(43),
    };
    const text = pairingLink(payload);
    expect(pairingQrErrorCorrectionLevel(text)).toBe("L");
    expect(parsePairingLink(text)).toEqual(payload);

    const qrBase = QRCode.create(text, { errorCorrectionLevel: "M" });
    const qrCand = QRCode.create(text, { errorCorrectionLevel: "L" });
    expect(qrCand.version).toBeLessThan(qrBase.version);

    await page.goto(server.resolvedUrls!.local[0]! + "e2e/fixtures/qr-scanner.html");
    const outcome = await page.evaluate(async ({ text, baseModules, baseSize, candModules, candSize }) => {
      const { QrCameraReader } = await import("/src/qr-camera.ts");
      const BaseReader = Object.getPrototypeOf(QrCameraReader);
      const drawScreenFrame = (modules: number[], size: number, side: number) => {
        const canvas = document.createElement("canvas");
        canvas.width = 1280; canvas.height = 720;
        const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
        ctx.fillStyle = "#181b20"; ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.fillStyle = "#e2e8f0"; ctx.fillRect(24, 100, 220, 520);
        const q = document.createElement("canvas");
        const total = size + 8;
        q.width = q.height = total * 6;
        const qctx = q.getContext("2d")!;
        qctx.fillStyle = "rgb(190,190,190)"; qctx.fillRect(0, 0, q.width, q.height);
        qctx.fillStyle = "rgb(65,65,65)";
        for (let r = 0; r < size; r++) for (let c = 0; c < size; c++) if (modules[r * size + c]) qctx.fillRect((c + 4) * 6, (r + 4) * 6, 6, 6);
        const left = Math.round((canvas.width - side) / 2), top = Math.round((canvas.height - side) / 2);
        ctx.save(); ctx.filter = "blur(0.7px)"; ctx.drawImage(q, left, top, side, side); ctx.restore();
        const grad = ctx.createLinearGradient(left, top, left + side, top + side);
        grad.addColorStop(0, "rgba(255,255,255,0.09)"); grad.addColorStop(1, "rgba(255,255,255,0)");
        ctx.fillStyle = grad; ctx.fillRect(left, top, side, side);
        q.width = q.height = 1;
        return canvas;
      };
      const baseCanvas = drawScreenFrame(baseModules, baseSize, Math.round(720 * 0.35));
      const candCanvas = drawScreenFrame(candModules, candSize, Math.round(720 * 0.35 * (320 / 264)));
      const baseReader = new BaseReader();
      const candReader = new QrCameraReader();
      try {
        let baseOk = false;
        try { baseOk = baseReader.decodeFromCanvas(baseCanvas).getText() === text; } catch { baseOk = false; }
        const candText = candReader.decodeFromCanvas(candCanvas).getText();
        return { baseOk, candOk: candText === text };
      } finally {
        candReader.dispose();
        baseCanvas.width = baseCanvas.height = 1;
        candCanvas.width = candCanvas.height = 1;
      }
    }, {
      text,
      baseModules: Array.from(qrBase.modules.data),
      baseSize: qrBase.modules.size,
      candModules: Array.from(qrCand.modules.data),
      candSize: qrCand.modules.size,
    });
    expect(outcome.baseOk).toBe(false);
    expect(outcome.candOk).toBe(true);
  } finally { await server.close(); }
});

test("OverconstrainedError relaxes camera constraints and a stalled BarcodeDetector falls back cleanly (#403)", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "Synthetic canvas captureStream is Chromium-only.");
  const server = await createServer({ server: { host: "127.0.0.1", port: 0 } }); await server.listen();
  const payload: PairingPayload = {
    v: 1,
    kind: "connect",
    hubPublicKey: "MCowBQYDK2VwAyEA" + "A".repeat(43) + "=",
    routes: [{ name: "Direct", url: "https://192.168.10.20:8788", certificateAuthority: qrPublicCertificate }],
    invite: "i".repeat(43),
  };
  try {
    await page.goto(server.resolvedUrls!.local[0]! + "e2e/fixtures/qr-scanner.html");
    const qrUrl = await QRCode.toDataURL(pairingLink(payload), { scale: 6, margin: 4, errorCorrectionLevel: "L" });
    await page.evaluate(async url => {
      const canvas = document.createElement("canvas"); canvas.width = 1280; canvas.height = 720;
      const ctx = canvas.getContext("2d")!;
      ctx.fillStyle = "#181b20"; ctx.fillRect(0, 0, 1280, 720);
      const img = new Image(); img.src = url; await img.decode();
      ctx.drawImage(img, 420, 140, 440, 440);
      const stream = canvas.captureStream(12);
      const attempts: MediaStreamConstraints[] = [];
      Object.assign(window, { cameraFallbackProbe: { attempts, stream } });
      Object.getPrototypeOf(navigator.mediaDevices).getUserMedia = async (constraints: MediaStreamConstraints) => {
        attempts.push(constraints);
        if (attempts.length === 1) throw new DOMException("overconstrained", "OverconstrainedError");
        return stream;
      };
      // Simulate a stalled native BarcodeDetector whose detect() promise never settles.
      class StalledBarcodeDetector {
        static async getSupportedFormats() { return ["qr_code"]; }
        detect() { return new Promise(() => {}); }
      }
      Object.defineProperty(window, "BarcodeDetector", { configurable: true, value: StalledBarcodeDetector });
    }, qrUrl);

    await page.getByRole("button", { name: "Open scanner" }).click();
    await page.getByRole("button", { name: "打开摄像头", exact: true }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0, { timeout: 10_000 });
    expect(JSON.parse(await page.locator("output").innerText())).toEqual(payload);
    const probe = await page.evaluate(() => {
      const p = (window as unknown as { cameraFallbackProbe: { attempts: MediaStreamConstraints[]; stream: MediaStream } }).cameraFallbackProbe;
      return { attemptCount: p.attempts.length, allStopped: p.stream.getTracks().every(t => t.readyState === "ended") };
    });
    expect(probe).toEqual({ attemptCount: 2, allStopped: true });
  } finally { await server.close(); }
});

test("live camera surfaces slow-scan recovery guidance without blocking image import or paste (#403)", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "Synthetic canvas captureStream is Chromium-only.");
  const server = await createServer({ server: { host: "127.0.0.1", port: 0 } }); await server.listen();
  const payload: PairingPayload = { v: 1, kind: "approve", hubPublicKey: "A".repeat(48), code: "87654321" };
  try {
    await page.goto(server.resolvedUrls!.local[0]! + "e2e/fixtures/qr-scanner.html");
    await page.evaluate(() => {
      const canvas = document.createElement("canvas"); canvas.width = 640; canvas.height = 480;
      const ctx = canvas.getContext("2d")!;
      ctx.fillStyle = "#222"; ctx.fillRect(0, 0, 640, 480);
      const stream = canvas.captureStream(10);
      Object.assign(window, { slowScanStream: stream });
      Object.getPrototypeOf(navigator.mediaDevices).getUserMedia = async () => stream;
    });
    await page.getByRole("button", { name: "Open scanner" }).click();
    await page.getByRole("button", { name: "打开摄像头", exact: true }).click();
    const status = page.getByRole("dialog").getByRole("status");
    await expect(status).toHaveText("对准二维码，识别后自动继续");
    await expect(page.locator(".scanner-reticle")).toBeVisible();
    await expect(status).toContainText("仍未识别？请移近屏幕、在电脑上点「放大二维码」", { timeout: 9000 });
    // Live camera remains active while recovery actions stay one tap away.
    await expect(page.locator("video")).toBeVisible();
    await page.getByRole("button", { name: "粘贴配对信息", exact: true }).click();
    expect(await page.evaluate(() => (window as unknown as { slowScanStream: MediaStream }).slowScanStream.getTracks().every(t => t.readyState === "ended"))).toBe(true);
    await page.getByLabel("配对信息", { exact: true }).fill(pairingLink(payload));
    await page.getByRole("button", { name: "使用配对信息", exact: true }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.locator("output")).toHaveText(JSON.stringify(payload));
  } finally { await server.close(); }
});

test("stale camera start resolving after mode switch never kills the newer camera stream (#403)", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "Synthetic canvas captureStream is Chromium-only.");
  const server = await createServer({ server: { host: "127.0.0.1", port: 0 } }); await server.listen();
  try {
    let releaseFirstImport!: () => void;
    let importRequests = 0;
    await page.route("**/src/qr-camera*", async route => {
      importRequests++;
      if (importRequests === 1) {
        await new Promise<void>(resolve => { releaseFirstImport = resolve; });
      }
      await route.continue();
    });
    await page.goto(server.resolvedUrls!.local[0]! + "e2e/fixtures/qr-scanner.html");
    await page.evaluate(() => {
      const streams: MediaStream[] = [];
      Object.assign(window, { cameraRaceStreams: streams });
      Object.getPrototypeOf(navigator.mediaDevices).getUserMedia = async () => {
        const canvas = document.createElement("canvas"); canvas.width = 640; canvas.height = 480;
        const ctx = canvas.getContext("2d")!;
        ctx.fillStyle = "#333"; ctx.fillRect(0, 0, 640, 480);
        const stream = canvas.captureStream(10);
        streams.push(stream);
        return stream;
      };
    });

    await page.getByRole("button", { name: "Open scanner" }).click();
    await page.getByRole("button", { name: "打开摄像头", exact: true }).click();
    await expect.poll(() => importRequests).toBe(1);
    // Switch to paste while qr-camera.js import is still pending, then switch back and start a fresh camera.
    await page.getByRole("button", { name: "粘贴配对信息", exact: true }).click();
    await page.getByRole("button", { name: "返回扫码", exact: true }).click();
    await page.getByRole("button", { name: "打开摄像头", exact: true }).click();
    await expect.poll(() => page.evaluate(() => (window as unknown as { cameraRaceStreams: MediaStream[] }).cameraRaceStreams.length)).toBe(2);

    // Release the delayed first module request: the stale operation must NOT stop stream #2.
    releaseFirstImport();
    await expect(page.getByRole("button", { name: "正在扫描…", exact: true })).toBeVisible({ timeout: 5000 });
    await expect(page.locator("video")).toBeVisible();
    const states = await page.evaluate(() => (window as unknown as { cameraRaceStreams: MediaStream[] }).cameraRaceStreams.map(s => s.getVideoTracks()[0]!.readyState));
    expect(states).toEqual(["ended", "live"]);

    await page.getByRole("button", { name: "关闭", exact: true }).click();
    const afterClose = await page.evaluate(() => (window as unknown as { cameraRaceStreams: MediaStream[] }).cameraRaceStreams.map(s => s.getVideoTracks()[0]!.readyState));
    expect(afterClose).toEqual(["ended", "ended"]);
  } finally { await server.close(); }
});

test("rejected video.play() stops the stream and restores retry instead of hanging on starting (#403)", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "Synthetic canvas captureStream is Chromium-only.");
  const server = await createServer({ server: { host: "127.0.0.1", port: 0 } }); await server.listen();
  try {
    await page.goto(server.resolvedUrls!.local[0]! + "e2e/fixtures/qr-scanner.html");
    await page.evaluate(() => {
      const canvas = document.createElement("canvas"); canvas.width = 640; canvas.height = 480;
      canvas.getContext("2d")!.fillRect(0, 0, 640, 480);
      const stream = canvas.captureStream(10);
      Object.assign(window, { playRejectStream: stream });
      Object.getPrototypeOf(navigator.mediaDevices).getUserMedia = async () => stream;
      HTMLMediaElement.prototype.play = async () => { throw new DOMException("playback failed", "NotAllowedError"); };
    });
    await page.getByRole("button", { name: "Open scanner" }).click();
    await page.getByRole("button", { name: "打开摄像头", exact: true }).click();
    await expect(page.getByRole("alert")).toBeVisible({ timeout: 4000 });
    await expect(page.getByRole("button", { name: "打开摄像头", exact: true })).toBeEnabled();
    expect(await page.evaluate(() => (window as unknown as { playRejectStream: MediaStream }).playRejectStream.getTracks().every(t => t.readyState === "ended"))).toBe(true);
  } finally { await server.close(); }
});

test("unrelated QR codes in the same frame do not block a valid pairing QR from native or software decoding (#403)", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "Synthetic canvas captureStream is Chromium-only.");
  const server = await createServer({ server: { host: "127.0.0.1", port: 0 } }); await server.listen();
  const payload: PairingPayload = { v: 1, kind: "approve", hubPublicKey: "A".repeat(48), code: "24681357" };
  const validLink = pairingLink(payload);
  try {
    // Case A: native BarcodeDetector returns [unrelated URL, valid pairing link] in the same frame.
    await page.goto(server.resolvedUrls!.local[0]! + "e2e/fixtures/qr-scanner.html");
    const qrUrl = await QRCode.toDataURL(validLink, { scale: 6, margin: 4 });
    await page.evaluate(async ({ qrUrl, validLink }) => {
      const canvas = document.createElement("canvas"); canvas.width = 1280; canvas.height = 720;
      const ctx = canvas.getContext("2d")!;
      ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, 1280, 720);
      const img = new Image(); img.src = qrUrl; await img.decode();
      ctx.drawImage(img, 420, 140, 440, 440);
      const stream = canvas.captureStream(12);
      Object.getPrototypeOf(navigator.mediaDevices).getUserMedia = async () => stream;
      class MultiBarcodeDetector {
        static async getSupportedFormats() { return ["qr_code"]; }
        async detect() { return [{ rawValue: "https://unrelated.example.test/" }, { rawValue: validLink }]; }
      }
      Object.defineProperty(window, "BarcodeDetector", { configurable: true, value: MultiBarcodeDetector });
    }, { qrUrl, validLink });
    await page.getByRole("button", { name: "Open scanner" }).click();
    await page.getByRole("button", { name: "打开摄像头", exact: true }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0, { timeout: 5000 });
    expect(JSON.parse(await page.locator("output").innerText())).toEqual(payload);

    // Case B: native BarcodeDetector only sees the unrelated corner URL -> software center-ROI fallback still reads the valid pairing QR!
    await page.evaluate(async ({ qrUrl }) => {
      const canvas = document.createElement("canvas"); canvas.width = 1280; canvas.height = 720;
      const ctx = canvas.getContext("2d")!;
      ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, 1280, 720);
      const img = new Image(); img.src = qrUrl; await img.decode();
      ctx.drawImage(img, 420, 140, 440, 440);
      const stream = canvas.captureStream(12);
      Object.getPrototypeOf(navigator.mediaDevices).getUserMedia = async () => stream;
      class UnrelatedOnlyBarcodeDetector {
        static async getSupportedFormats() { return ["qr_code"]; }
        async detect() { return [{ rawValue: "https://unrelated.example.test/" }]; }
      }
      Object.defineProperty(window, "BarcodeDetector", { configurable: true, value: UnrelatedOnlyBarcodeDetector });
    }, { qrUrl });
    await page.getByRole("button", { name: "Open scanner" }).click();
    await page.getByRole("button", { name: "打开摄像头", exact: true }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0, { timeout: 5000 });
    expect(JSON.parse(await page.locator("output").innerText())).toEqual(payload);
  } finally { await server.close(); }
});

test("live camera track producing no frames times out from playback start, releases tracks, and stays isolated across reopen (#403)", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "Synthetic canvas captureStream is Chromium-only.");
  const server = await createServer({ server: { host: "127.0.0.1", port: 0 } }); await server.listen();
  try {
    await page.goto(server.resolvedUrls!.local[0]! + "e2e/fixtures/qr-scanner.html");
    await page.evaluate(() => {
      // Frame-rate 0 canvas track is live but never emits a frame, so browser-native
      // video.play() stays pending waiting for first frame data.
      const silentCanvas = document.createElement("canvas"); silentCanvas.width = 640; silentCanvas.height = 480;
      const silentStream = silentCanvas.captureStream(0);
      const liveCanvas = document.createElement("canvas"); liveCanvas.width = 640; liveCanvas.height = 480;
      const liveCtx = liveCanvas.getContext("2d")!;
      liveCtx.fillStyle = "#222"; liveCtx.fillRect(0, 0, 640, 480);
      const liveStream = liveCanvas.captureStream(10);
      let calls = 0;
      Object.assign(window, { noFrameStreams: [silentStream, liveStream] });
      Object.getPrototypeOf(navigator.mediaDevices).getUserMedia = async () => {
        calls++;
        return calls === 1 ? silentStream : liveStream;
      };
    });

    await page.getByRole("button", { name: "Open scanner" }).click();
    await page.getByRole("button", { name: "打开摄像头", exact: true }).click();
    await expect(page.getByRole("alert")).toBeVisible({ timeout: 6500 });
    await expect(page.getByRole("button", { name: "打开摄像头", exact: true })).toBeEnabled();
    const afterTimeout = await page.evaluate(() => (window as unknown as { noFrameStreams: MediaStream[] }).noFrameStreams[0]!.getTracks().map(t => t.readyState));
    expect(afterTimeout).toEqual(["ended"]);

    // Retry immediately with a healthy stream: camera goes live and stays healthy.
    await page.getByRole("button", { name: "打开摄像头", exact: true }).click();
    await expect(page.getByRole("button", { name: "正在扫描…", exact: true })).toBeVisible({ timeout: 5000 });
    const afterRetry = await page.evaluate(() => (window as unknown as { noFrameStreams: MediaStream[] }).noFrameStreams.map(s => s.getVideoTracks()[0]!.readyState));
    expect(afterRetry).toEqual(["ended", "live"]);

    await page.getByRole("button", { name: "关闭", exact: true }).click();
    const afterClose = await page.evaluate(() => (window as unknown as { noFrameStreams: MediaStream[] }).noFrameStreams.map(s => s.getVideoTracks()[0]!.readyState));
    expect(afterClose).toEqual(["ended", "ended"]);
  } finally { await server.close(); }
});
