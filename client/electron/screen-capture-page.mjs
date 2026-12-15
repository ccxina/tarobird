// Isolated capture renderer (tarobot-screen://capture). No App bridge, no
// fetch/WebSocket access, no Node. Main chooses the display. Commands and
// RTC authorization use its port. The isolated preload transfers only
// VideoFrames from the matching native surface.
import { writeScreenFrame } from '../../src/client-protocol/screen-wire.ts';
import { createCaptureCore } from './screen-capture-core.mjs';
import { surfaceReaders } from './screen-surface-reader.mjs';

let port;
addEventListener('message', event => {
  if (port || event.source !== window || event.data?.type !== 'tarobot-screen-port' || event.ports.length !== 1) return;
  port = event.ports[0];
  const send = message => port.postMessage(message);
  const readers = surfaceReaders(send);
  addEventListener('message', ({ source, data }) => {
    if (source === window && data?.type === 'screen-surface') readers.receive(data.token, data.frame);
  });
  const core = createCaptureCore({ send, claimSurface: readers.claim, getDisplayMedia: constraints => navigator.mediaDevices.getDisplayMedia(constraints),
    VideoEncoder, VideoFrame, OffscreenCanvas, MediaStreamTrackProcessor, writeScreenFrame, rtcEnv: globalThis });
  port.onmessage = ({ data }) => {
    if (data.type === 'surface-bind') readers.bind(data);
    else if (data.type === 'surface-unbind') readers.unbind(data);
    else void core.handle(data);
  };
  port.postMessage({ type: 'ready' });
});
