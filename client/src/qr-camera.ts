import jsQR from "jsqr";
import { BrowserQRCodeReader } from "@zxing/browser";
import { BarcodeFormat, ChecksumException, DecodeHintType, FormatException, NotFoundException, Result } from "@zxing/library";

export function qrFrameMiss(error: unknown): boolean {
  return error instanceof NotFoundException || error instanceof ChecksumException || error instanceof FormatException;
}

/** Optional camera hints must never discard an otherwise usable stream. */
export async function preferContinuousFocus(stream: MediaStream): Promise<void> {
  for (const track of stream.getVideoTracks()) try {
    const caps = track.getCapabilities?.() as (MediaTrackCapabilities & { focusMode?: string[] }) | undefined;
    if (track.readyState === "live" && caps?.focusMode?.includes("continuous")) {
      await track.applyConstraints({ advanced: [{ focusMode: "continuous" } as MediaTrackConstraintSet] });
    }
  } catch { /* Unsupported focus controls are common on mobile WebViews. */ }
}

export type NativeQrDetector = { detect: (source: CanvasImageSource) => Promise<string | undefined> };

type BarcodeDetectorLike = {
  detect(source: CanvasImageSource): Promise<Array<{ rawValue?: string }>>;
};
type BarcodeDetectorCtor = {
  new (options?: { formats?: string[] }): BarcodeDetectorLike;
  getSupportedFormats?: () => Promise<string[]>;
};

const NATIVE_DETECT_TIMEOUT_MS = 250;

/** Feature-detect browser/WebView native QR decoding (for example Chrome /
 * Android WebView BarcodeDetector) with a strict per-frame timeout so a
 * stalled platform Vision/MLKit daemon (including headless Chromium on macOS)
 * disables itself immediately and falls back to QrCameraReader. */
export async function createNativeQrDetector(): Promise<NativeQrDetector | undefined> {
  const Detector = (globalThis as { BarcodeDetector?: BarcodeDetectorCtor }).BarcodeDetector;
  if (typeof Detector !== "function") return undefined;
  try {
    if (typeof Detector.getSupportedFormats === "function") {
      let formatTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        const formats = await Promise.race([
          Detector.getSupportedFormats(),
          new Promise<undefined>(resolve => { formatTimer = setTimeout(() => resolve(undefined), NATIVE_DETECT_TIMEOUT_MS); }),
        ]);
        if (!formats || !formats.includes("qr_code")) return undefined;
      } finally {
        if (formatTimer !== undefined) clearTimeout(formatTimer);
      }
    }
    const detector = new Detector({ formats: ["qr_code"] });
    let disabled = false;
    return {
      detect: async (source) => {
        if (disabled) return undefined;
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const outcome = await Promise.race([
            detector.detect(source).then(barcodes => ({ timedOut: false as const, barcodes })),
            new Promise<{ timedOut: true }>(resolve => { timer = setTimeout(() => resolve({ timedOut: true }), NATIVE_DETECT_TIMEOUT_MS); }),
          ]);
          if (outcome.timedOut) {
            disabled = true;
            return undefined;
          }
          const match = outcome.barcodes.find(item => typeof item?.rawValue === "string" && item.rawValue.length > 0);
          return match?.rawValue;
        } catch {
          disabled = true;
          return undefined;
        } finally {
          if (timer !== undefined) clearTimeout(timer);
        }
      },
    };
  } catch {
    return undefined;
  }
}

type LumaStats = { luma: Uint8Array; low: number; high: number; image: ImageData };

function analyzeLuma(context: CanvasRenderingContext2D, width: number, height: number): LumaStats | undefined {
  const image = context.getImageData(0, 0, width, height);
  const data = image.data;
  const total = width * height;
  const luma = new Uint8Array(total);
  const histogram = new Uint32Array(256);
  let samples = 0;
  for (let i = 0, p = 0; i < total; i++, p += 4) {
    const grey = (data[p]! * 77 + data[p + 1]! * 150 + data[p + 2]! * 29) >> 8;
    luma[i] = grey;
    if ((i & 3) === 0) {
      histogram[grey]!++;
      samples++;
    }
  }
  if (!samples) return undefined;
  const lowTarget = Math.max(1, Math.floor(samples * 0.04));
  const highTarget = Math.max(lowTarget, Math.floor(samples * 0.96));
  let cumulative = 0, low = 0, high = 255;
  for (let i = 0; i < 256; i++) {
    cumulative += histogram[i]!;
    if (cumulative >= lowTarget) { low = i; break; }
  }
  cumulative = 0;
  for (let i = 0; i < 256; i++) {
    cumulative += histogram[i]!;
    if (cumulative >= highTarget) { high = i; break; }
  }
  if (high - low < 12) return undefined;
  return { luma, low, high, image };
}

function applyContrastStretch(context: CanvasRenderingContext2D, stats: LumaStats): void {
  const { luma, low, high, image } = stats;
  const data = image.data;
  const scale = 255 / (high - low);
  for (let i = 0, p = 0; i < luma.length; i++, p += 4) {
    const value = Math.max(0, Math.min(255, Math.round((luma[i]! - low) * scale)));
    data[p] = data[p + 1] = data[p + 2] = value;
    data[p + 3] = 255;
  }
  context.putImageData(image, 0, 0);
}

function applyMidpointBinarize(context: CanvasRenderingContext2D, stats: LumaStats): void {
  const { luma, low, high, image } = stats;
  const data = image.data;
  const mid = (low + high) * 0.5;
  for (let i = 0, p = 0; i < luma.length; i++, p += 4) {
    const value = luma[i]! < mid ? 0 : 255;
    data[p] = data[p + 1] = data[p + 2] = value;
    data[p + 3] = 255;
  }
  context.putImageData(image, 0, 0);
}

/** Serial bounded frame decoding: no overlapping timers or image-import loop. */
export class QrCameraReader extends BrowserQRCodeReader {
  private readonly bounded = document.createElement("canvas");
  private readonly roi = document.createElement("canvas");
  constructor() {
    super(new Map<DecodeHintType, unknown>([[DecodeHintType.TRY_HARDER, true]]), { delayBetweenScanAttempts: 100, delayBetweenScanSuccess: 100 });
  }
  private tryDecodeCanvas(canvas: HTMLCanvasElement, state: { miss?: unknown }): Result | undefined {
    try {
      return super.decodeFromCanvas(canvas);
    } catch (error) {
      if (!qrFrameMiss(error)) throw error;
      if (state.miss === undefined) state.miss = error;
    }
    const pixels = canvas.getContext("2d", { willReadFrequently: true })?.getImageData(0, 0, canvas.width, canvas.height);
    if (!pixels) throw new Error("camera_canvas_unavailable");
    const decoded = jsQR(pixels.data, canvas.width, canvas.height, { inversionAttempts: "dontInvert" });
    if (decoded) return new Result(decoded.data, Uint8Array.from(decoded.binaryData), decoded.binaryData.length * 8, [], BarcodeFormat.QR_CODE);
    return undefined;
  }
  override decodeFromCanvas(source: HTMLCanvasElement): Result {
    let canvas = source;
    const scale = Math.min(1, 1920 / Math.max(source.width, source.height), Math.sqrt(2_100_000 / (source.width * source.height)));
    if (scale < 1) {
      this.bounded.width = Math.max(1, Math.round(source.width * scale));
      this.bounded.height = Math.max(1, Math.round(source.height * scale));
      const context = this.bounded.getContext("2d", { willReadFrequently: true });
      if (!context) throw new Error("camera_canvas_unavailable");
      context.drawImage(source, 0, 0, this.bounded.width, this.bounded.height);
      canvas = this.bounded;
    }
    const state: { miss?: unknown } = {};
    const direct = this.tryDecodeCanvas(canvas, state);
    if (direct) return direct;

    // Center-square ROI passes strip surrounding desktop UI / dark desk bezels
    // and retain full sensor resolution from `source` when scanning screens.
    const minSourceSide = Math.min(source.width, source.height);
    if (minSourceSide >= 160) {
      const roiContext = this.roi.getContext("2d", { willReadFrequently: true });
      if (!roiContext) throw new Error("camera_canvas_unavailable");
      const drawCenterCrop = (ratio: number, targetScale = 1): boolean => {
        const cropSide = Math.max(120, Math.round(minSourceSide * ratio));
        const sx = Math.max(0, Math.floor((source.width - cropSide) / 2));
        const sy = Math.max(0, Math.floor((source.height - cropSide) / 2));
        const targetSide = Math.max(120, Math.min(960, Math.round(cropSide * targetScale)));
        this.roi.width = targetSide;
        this.roi.height = targetSide;
        roiContext.imageSmoothingEnabled = targetSide !== cropSide;
        roiContext.drawImage(source, sx, sy, cropSide, cropSide, 0, 0, targetSide, targetSide);
        return true;
      };
      const tryRoiPass = (ratio: number, targetScale: number, rawFirst: boolean): Result | undefined => {
        drawCenterCrop(ratio, targetScale);
        if (rawFirst) {
          const raw = this.tryDecodeCanvas(this.roi, state);
          if (raw) return raw;
        }
        const stats = analyzeLuma(roiContext, this.roi.width, this.roi.height);
        if (!stats) return undefined;
        applyContrastStretch(roiContext, stats);
        const stretched = this.tryDecodeCanvas(this.roi, state);
        if (stretched) return stretched;
        applyMidpointBinarize(roiContext, stats);
        return this.tryDecodeCanvas(this.roi, state);
      };
      for (const ratio of [0.78, 0.56]) {
        const hit = tryRoiPass(ratio, 1, true);
        if (hit) return hit;
      }
      // On 720p cameras or farther viewing distances, dense v23-v29 QRs fall
      // right below 3 px/module or hit fractional resampling aliases; trying
      // bounded resampled crops recovers sub-3px screen modules quickly.
      if (Math.round(minSourceSide * 0.56) < 600) {
        for (const [ratio, mul] of [[0.58, 1.5], [0.78, 1.25]] as const) {
          const hit = tryRoiPass(ratio, mul, false);
          if (hit) return hit;
        }
      } else {
        const hit = tryRoiPass(0.78, 0.75, false);
        if (hit) return hit;
      }
    }

    throw state.miss ?? new NotFoundException();
  }
  dispose(): void {
    this.bounded.width = this.bounded.height = 1;
    this.roi.width = this.roi.height = 1;
  }
}

/** Single serial camera scan loop: captures one frame at a time into a reused
 * canvas, tries native BarcodeDetector when available, and falls back to
 * QrCameraReader without overlapping timers or leaking canvases. */
export async function startPairingCameraScan(
  camera: MediaStream,
  video: HTMLVideoElement,
  callbacks: {
    active: () => boolean;
    onText: (text: string) => void;
    onError: (error: unknown) => void;
  },
): Promise<{ stop: () => void }> {
  const reader = new QrCameraReader();
  const capture = document.createElement("canvas");
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (timer !== undefined) { clearTimeout(timer); timer = undefined; }
    reader.dispose();
    capture.width = capture.height = 1;
  };
  try {
    video.srcObject = camera;
    const playPromise = video.play().catch(() => undefined);
    const nativeDetector = await createNativeQrDetector();
    await playPromise;
    if (stopped || !callbacks.active()) { stop(); return { stop }; }

    const attempt = async () => {
      timer = undefined;
      if (stopped || !callbacks.active()) { stop(); return; }
      try {
        const videoWidth = video.videoWidth;
        const videoHeight = video.videoHeight;
        if (video.readyState >= 2 && videoWidth > 0 && videoHeight > 0) {
          const captureScale = Math.min(1, 1920 / Math.max(videoWidth, videoHeight), Math.sqrt(2_100_000 / (videoWidth * videoHeight)));
          const width = Math.max(1, Math.round(videoWidth * captureScale));
          const height = Math.max(1, Math.round(videoHeight * captureScale));
          if (capture.width !== width || capture.height !== height) {
            capture.width = width;
            capture.height = height;
          }
          const context = capture.getContext("2d", { willReadFrequently: true });
          if (!context) throw new Error("camera_canvas_unavailable");
          context.drawImage(video, 0, 0, width, height);
          let decodedText: string | undefined;
          if (nativeDetector) {
            try { decodedText = await nativeDetector.detect(capture); }
            catch { decodedText = undefined; }
            if (stopped || !callbacks.active()) { stop(); return; }
          }
          if (!decodedText) {
            try { decodedText = reader.decodeFromCanvas(capture).getText(); }
            catch (error) { if (!qrFrameMiss(error)) throw error; }
          }
          if (decodedText && !stopped && callbacks.active()) {
            callbacks.onText(decodedText);
            if (stopped || !callbacks.active()) { stop(); return; }
          }
        }
      } catch (error) {
        if (!stopped && callbacks.active()) callbacks.onError(error);
        stop();
        return;
      }
      if (!stopped && callbacks.active()) {
        timer = setTimeout(() => { void attempt(); }, 100);
      }
    };
    timer = setTimeout(() => { void attempt(); }, 0);
    return { stop };
  } catch (error) {
    stop();
    throw error;
  }
}
