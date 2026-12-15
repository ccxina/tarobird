import { ipcRenderer, sharedTexture } from 'electron';
import { CAPTURE_PORT_CHANNEL, CAPTURE_URL } from './screen-capture-contract.mjs';

// Sandboxed preload for the capture renderer only. It exposes no API: it hands
// the control port and transferable VideoFrames to the fixed capture page.
if (process.isMainFrame && location.href === CAPTURE_URL) {
  sharedTexture?.setSharedTextureReceiver?.(async ({ importedSharedTexture: texture }, token) => {
    let frame;
    try {
      frame = texture.getVideoFrame();
      window.postMessage({ type: 'screen-surface', token, frame }, '*', [frame]);
    } catch {
      frame?.close();
      window.postMessage({ type: 'screen-surface', token }, '*');
    } finally { texture.release(); }
  });
  ipcRenderer.once(CAPTURE_PORT_CHANNEL, event => {
    if (event.ports.length === 1) window.postMessage({ type: 'tarobot-screen-port' }, '*', event.ports);
  });
}
