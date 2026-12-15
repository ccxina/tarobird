import path from 'node:path';
import { createRequire as fixtureRequire } from 'node:module';

// The Rust lab feature compiles out monitor capture and checks the window
// belongs to the calling process. Reject a normal addon before creating it.
export function surfaceFixture(dir, synthetic) {
  const lab = fixtureRequire(import.meta.url)(path.join(dir, 'surface-lab.node'));
  if (lab.screenWindowLab?.() !== true) throw new Error('expected window-only screen-lab build');
  const windows = process.platform === 'win32';
  const windowId = windows ? Number(synthetic.getNativeWindowHandle().readBigUInt64LE()) : Number(synthetic.getMediaSourceId().split(':')[1]);
  if (windows) {
    synthetic.setIgnoreMouseEvents(true);
    synthetic.showInactive();
  }
  return (opts, wake) => new lab.ScreenSurfaceSource({ ...opts, windowId }, wake);
}

// Isolate a 30 FPS source bottleneck. The content clock, native source,
// encoders and viewer retain their normal cadence.
export const limitBrowserCapture = `{
  const display = navigator.mediaDevices.getDisplayMedia.bind(navigator.mediaDevices);
  navigator.mediaDevices.getDisplayMedia = options => {
    if (!options.audio) options.video.frameRate = { max: 30, ideal: 30 };
    return display(options);
  };
}`;
