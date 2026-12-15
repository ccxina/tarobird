import { afterEach, expect, it, vi } from "vitest";
import { ScreenFramePacer, screenPaintLag } from "../client/src/screen-frame-pacer.js";

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

function setup() {
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  vi.stubGlobal("requestAnimationFrame", (f: () => void) => setTimeout(f, 16));
  vi.stubGlobal("cancelAnimationFrame", clearTimeout);
  let controller!: ReadableStreamDefaultController<VideoFrame>;
  const cancel = vi.fn();
  vi.stubGlobal("MediaStreamTrackProcessor", class {
    readable = new ReadableStream<VideoFrame>({ start(c) { controller = c; }, cancel });
  });
  const draw = vi.fn((_frame: VideoFrame, _timestamp: number) => true);
  const pacer = new ScreenFramePacer({} as MediaStreamTrack, draw);
  const send = async (rtpTimestamp?: number) => {
    const close = vi.fn();
    controller.enqueue({ close, metadata: () => ({ rtpTimestamp }) } as unknown as VideoFrame);
    await vi.advanceTimersByTimeAsync(0);
    return close;
  };
  return { pacer, draw, cancel, send };
}

it("requires consecutive active windows with a large decode-to-paint gap, ignoring idle and resets", () => {
  let state = screenPaintLag(undefined, 0, 0, 0);
  for (const [time, decoded, painted, lag] of [
    [500, 30, 16, 1], [1000, 31, 17, 0], [1500, 61, 36, 1], [2000, 91, 66, 0],
    [2500, 121, 85, 1], [3000, 151, 104, 2], [3500, 1, 105, 0], [7000, 201, 120, 0],
    [7500, 261, 150, 0], // 120 fps decoded on a healthy 60 Hz display
  ]) {
    state = screenPaintLag(state, time!, decoded!, painted!);
    expect(state.lag).toBe(lag);
  }
});

it("paces a burst over two refreshes, sheds excess and releases every frame", async () => {
  const { pacer, draw, send, cancel } = setup();
  const closed = [await send(1), await send(2), await send(3)];
  expect(closed[0]).toHaveBeenCalledOnce();
  expect(closed[1]).toHaveBeenCalledOnce();
  expect(draw.mock.calls).toEqual([[expect.anything(), 1]]);
  expect(pacer.active).toBe(true);
  await vi.advanceTimersByTimeAsync(16);
  expect(draw.mock.calls.at(-1)).toEqual([expect.anything(), 3]);
  const pending = await send(4);
  pacer.stop(); pacer.stop();
  await vi.advanceTimersByTimeAsync(50);
  expect(draw).toHaveBeenCalledTimes(2);
  for (const close of [...closed, pending]) expect(close).toHaveBeenCalledOnce();
  expect(cancel).toHaveBeenCalledOnce();
});

it("catches up on a late refresh and returns to video if timestamps disappear", async () => {
  const { pacer, draw, send, cancel } = setup();
  const first = await send(10);
  const next = await send(11);
  const last = await send(12);
  await vi.advanceTimersByTimeAsync(16);
  expect(draw.mock.calls.map(call => call[1])).toEqual([10, 12]);
  const missing = await send();
  expect(pacer.active).toBe(false);
  expect(cancel).toHaveBeenCalledOnce();
  for (const close of [first, next, last, missing]) expect(close).toHaveBeenCalledOnce();
});

it("gives an advancing video element back the display if the processor stops producing frames", async () => {
  const { pacer, send, cancel } = setup();
  expect(pacer.ownsRefresh(0)).toBe(false);
  await send(10);
  expect(pacer.ownsRefresh(100)).toBe(true);
  await vi.advanceTimersByTimeAsync(100);
  await send(20);
  expect(pacer.ownsRefresh(250)).toBe(true);
  expect(pacer.ownsRefresh(449)).toBe(true);
  expect(pacer.ownsRefresh(450)).toBe(false);
  expect(pacer.active).toBe(false);
  expect(cancel).toHaveBeenCalledOnce();
});
