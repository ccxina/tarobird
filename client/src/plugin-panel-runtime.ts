// Injected only into desktop side-panel guests. CSS-hidden iframes normally
// report the top-level page's visibility, so games keep polling controllers
// and playing audio as if they were still in the foreground.
export const PANEL_RUNTIME = `(() => {
  const protocol = "tarobird.plugin.v1";
  const nativeHidden = Object.getOwnPropertyDescriptor(Document.prototype, "hidden").get;
  let background = false;
  const hidden = () => background || nativeHidden.call(document);
  Object.defineProperties(document, {
    hidden: { get: hidden, configurable: true },
    visibilityState: { get: () => hidden() ? "hidden" : "visible", configurable: true }
  });
  const paused = new Set();
  function pause(media) {
    if (media instanceof HTMLMediaElement && !media.paused) {
      media.pause();
      paused.add(media);
    }
  }
  document.addEventListener("play", e => { if (background) pause(e.target); }, true);
  const frames = new Map();
  const request = window.requestAnimationFrame.bind(window);
  const cancel = window.cancelAnimationFrame.bind(window);
  let sequence = 0;
  function schedule(id, entry) {
    entry.handle = request(time => {
      if (background) return;
      frames.delete(id);
      entry.callback.call(window, time);
    });
  }
  window.requestAnimationFrame = callback => {
    const id = ++sequence;
    const entry = { callback };
    frames.set(id, entry);
    if (!background) schedule(id, entry);
    return id;
  };
  window.cancelAnimationFrame = id => {
    const entry = frames.get(id);
    if (entry?.handle !== undefined) cancel(entry.handle);
    frames.delete(id);
  };
  addEventListener("message", e => {
    const data = e.data;
    if (e.source !== parent || data?.protocol !== protocol || data.type !== "host.panel") return;
    if (background === !data.visible) return;
    background = !data.visible;
    if (background) {
      for (const entry of frames.values()) cancel(entry.handle);
      document.querySelectorAll("video,audio").forEach(pause);
    } else {
      for (const [id, entry] of frames) schedule(id, entry);
      for (const media of paused) if (media.isConnected) media.play().catch(() => {});
      paused.clear();
    }
    document.dispatchEvent(new Event("visibilitychange"));
  });
  addEventListener("DOMContentLoaded", () => {
    parent.postMessage({ protocol, type: "panel.ready" }, "*");
  }, { once: true });
})();`;

// Compatibility adapter for the exact bundled scratchpad. Do not mutate its
// signed bytes or give a different plugin access to its checkpoint.
export const SCRATCHPAD_PANEL_RUNTIME = `(() => {
  const protocol = "tarobird.plugin.v1";
  let ticket;
  let loaded = false;
  // The pad starts its initial storage read asynchronously. Wait for that
  // response to be applied before accepting edits on a newly woken page.
  addEventListener("DOMContentLoaded", () => {
    document.getElementById("pad").readOnly = !loaded;
  }, { once: true });
  const save = () => {
    if (ticket && loaded) parent.postMessage({
      protocol, type: "panel.saved", ticket, state: document.getElementById("pad").value
    }, "*");
  };
  addEventListener("message", e => {
    const data = e.data;
    if (e.source !== parent || data?.protocol !== protocol) return;
    if (data.type === "host.panel") { ticket = data.ticket; save(); }
    if (data.type === "host.padLoaded") {
      loaded = true;
      document.getElementById("pad").readOnly = false;
      save();
    }
  });
})();`;
