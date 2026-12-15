type PaintSample = { at: number; decoded: number; paints: number; lag: number };

/** The video element can present only every other decoded picture, even
 * without RTP loss. Leave healthy, idle and slow-to-decode streams alone. */
export function screenPaintLag(last: PaintSample | undefined, at: number, decoded: number, paints: number): PaintSample {
  const elapsed = last ? at - last.at : 0;
  if (last && elapsed >= 0 && elapsed < 450) return last;
  const frames = last ? decoded - last.decoded : 0;
  const shown = last ? paints - last.paints : 0;
  const behind = last && elapsed >= 450 && elapsed <= 1000 && frames >= elapsed * 0.04
    && shown > 0 && shown < elapsed * 0.055 && shown < frames * 0.85;
  return { at, decoded, paints, lag: behind ? last.lag + 1 : 0 };
}

type Processor = new (init: { track: MediaStreamTrack; maxBufferSize: number }) => { readable: ReadableStream<VideoFrame> };
type Picture = { frame: VideoFrame; timestamp: number };

/** Only for a confirmed stream whose direct video path is missing refreshes.
 * Read the same decoded track, with at most one spare picture for jitter.
 * Schedule work only when a frame arrives. Never invent RTP timestamps. */
export class ScreenFramePacer {
  private readonly reader: ReadableStreamDefaultReader<VideoFrame>;
  private pending?: Picture;
  private callback?: number;
  private stopped = false;
  active = false;
  private directSince?: number;

  // If decoded frames stop flowing but the video sink still advances,
  // allow it to take over again. A still screen produces no such callbacks.
  ownsRefresh(now: number) {
    if (this.stopped) return false;
    if (this.active) {
      this.directSince ??= now;
      if (now - this.directSince < 200) return true;
      this.stop();
    }
    return false;
  }

  constructor(track: MediaStreamTrack, private readonly paint: (frame: VideoFrame, timestamp: number) => boolean) {
    const { MediaStreamTrackProcessor } = globalThis as typeof globalThis & { MediaStreamTrackProcessor: Processor };
    this.reader = new MediaStreamTrackProcessor({ track, maxBufferSize: 2 }).readable.getReader();
    void this.read();
  }

  private async read() {
    try {
      while (!this.stopped) {
        const { value: frame, done } = await this.reader.read();
        if (done) break;
        let timestamp: number | undefined;
        try {
          timestamp = (frame as VideoFrame & { metadata?: () => { rtpTimestamp?: number } }).metadata?.().rtpTimestamp;
        } catch { /* Unsupported metadata: keep the video path. */ }
        if (this.stopped || timestamp === undefined || !Number.isInteger(timestamp) || timestamp < 0 || timestamp > 0xffffffff) {
          frame.close();
          break;
        }
        this.pending?.frame.close();
        this.pending = { frame, timestamp };
        // Use a free refresh immediately. When two frames land together
        // keep only the latest spare for the following refresh.
        if (this.callback === undefined) this.present();
      }
    } catch { /* A retiring track can reject an outstanding read. */ }
    finally { this.stop(); }
  }

  private present() {
    this.callback = undefined;
    if (!this.pending || this.stopped) return;
    const { frame, timestamp } = this.pending;
    this.pending = undefined;
    try {
      if (this.paint(frame, timestamp) && !this.stopped) {
        this.active = true;
        this.directSince = undefined;
        this.callback = requestAnimationFrame(() => this.present());
      }
    } catch { this.stop(); }
    finally { frame.close(); }
  }

  stop() {
    if (this.stopped) return;
    this.stopped = true;
    this.active = false;
    if (this.callback !== undefined) cancelAnimationFrame(this.callback);
    this.pending?.frame.close();
    this.pending = undefined;
    void this.reader.cancel().catch(() => undefined);
  }
}
