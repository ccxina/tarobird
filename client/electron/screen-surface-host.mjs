import { randomUUID } from 'node:crypto';

// Main only. No pointer, NT handle, monitor choice or source factory is
// exposed through the sandbox port. Use the actual surface format on each OS.
export function surfaceOptions({ display, physical, encode, fps, profile, identify }, platform = process.platform) {
  if (!profile?.h264Only || fps !== 60 || !['qhd', 'sharp'].includes(profile.quality)) return;
  const options = { width: encode.width, height: encode.height, fps, displayId: 0, x: 0, y: 0 };
  if (platform === 'darwin') {
    const id = Number(display.nativeId);
    if (!Number.isInteger(id) || id < 1 || id > 0xffffffff || String(id) !== display.nativeId) return;
    return { ...options, displayId: id };
  }
  // WGC produces full-size textures. Do not capture extra pixels or rescale
  // on CPU when the selected profile is smaller than the physical display.
  if (platform === 'win32' && physical?.width === encode.width && physical.height === encode.height
    && Number.isInteger(physical.x) && Number.isInteger(physical.y)) {
    const rect = { ...options, x: physical.x, y: physical.y };
    try {
      const key = identify?.(rect.x, rect.y, rect.width, rect.height);
      if (typeof key === 'string' && key && key === physical.monitorKey) return { ...rect, monitorKey: key };
    } catch { /* Ambiguous or unavailable: stay on the admitted track. */ }
  }
}

/** One binding per admitted session. Only switch after a real texture made
 * it into a VideoFrame in the sandbox. Until then the caller can still use
 * the original capture track. A failure after takeover ends the stream. */
export class ScreenSurfaceHost {
  #source; #timer; #blocked; #attempted = false; #retried = false; #offered = false; #active = false; #closed = false; #leases = 0; #sending = false;
  constructor({ sessionId, options, create, identify, sharedTexture, target, send, failed, platform = process.platform, timeoutMs = 1800 }) {
    Object.assign(this, { sessionId, options, create, identify, sharedTexture, target, send, failed, platform, timeoutMs });
  }
  #tell(type, extra) {
    this.send({ type, ...extra, sessionId: this.sessionId, token: this.token, width: this.options.width, height: this.options.height });
  }
  resume() {
    if (!this.#attempted || this.#closed || this.token) return;
    this.token = randomUUID();
    this.#timer = setTimeout(() => this.#fail(), this.timeoutMs);
    try { this.#tell('surface-bind'); } catch { this.#fail(); }
  }
  message({ type, token, recheck }) {
    if (this.#closed) return;
    if (type === 'surface-probe' && !this.#attempted) {
      this.#attempted = true;
      this.resume();
      return;
    }
    if (!token || token !== this.token) return;
    if (type === 'surface-bound' && !this.#source) {
      try {
        const { x, y, width, height, monitorKey } = this.options;
        if (monitorKey && this.identify(x, y, width, height) !== monitorKey) { this.#fail(); return; }
        this.#source = this.create(this.options, () => { if (this.token === token) this.#pump(true); });
      } catch { this.#fail(); }
    } else if (type === 'surface-first' && this.#source) {
      if (this.#active) clearTimeout(this.#timer);
      else if (!this.#offered) {
        this.#offered = true;
        this.#tell('surface-switch');
      }
    } else if (type === 'surface-accepted' && this.#offered && this.#source) {
      clearTimeout(this.#timer);
      this.#active = true;
    } else if (type === 'surface-decline') {
      if (recheck === true && this.#offered && !this.#active && !this.#retried) {
        // Retire the old token and revalidate the display before opening
        // another source. A second reset stays on browser capture.
        this.#retried = true;
        this.pause();
        this.#offered = false;
        this.resume();
      } else this.close();
    } else if (type === 'surface-error') this.#fail();
  }
  #fail() {
    if (this.#closed) return;
    this.close();
    if (this.#active) this.failed();
  }
  #pump(arrival = false) {
    // SCK queueDepth 5. Leave space for one pending sample and one
    // producer. The OS mailbox replaces its pending sample under pressure.
    if (!this.#source) return;
    if (this.#sending || this.#leases >= 3) {
      // A pending arrival also carries native capture errors. A hung GPU
      // must not leave the renderer repeating a stale frame indefinitely.
      // An idle desktop with no new arrivals has no delivery deadline.
      if (arrival) this.#blocked ??= setTimeout(() => this.#fail(), this.timeoutMs);
      return;
    }
    clearTimeout(this.#blocked);
    this.#blocked = undefined;
    const token = this.token;
    let lease, texture;
    try {
      lease = this.#source.take();
      if (!lease) return;
      this.#leases++;
      const handle = this.platform === 'win32' ? { ntHandle: lease.handle } : { ioSurface: lease.handle };
      const { width, height } = this.options;
      texture = this.sharedTexture.importSharedTexture({
        textureInfo: { codedSize: { width, height }, handle, pixelFormat: 'bgra', timestamp: lease.timestamp },
        allReferencesReleased: () => {
          lease.release();
          this.#leases--;
          queueMicrotask(() => this.#pump());
        },
      });
      this.#sending = true;
      const transfer = this.sharedTexture.sendSharedTexture({ frame: this.target(), importedSharedTexture: texture }, token);
      void transfer.catch(() => { if (token === this.token) this.#fail(); }).finally(() => {
        this.#sending = false;
        texture.release();
        this.#pump();
      });
    } catch {
      this.#sending = false;
      if (texture) texture.release();
      else if (lease) { lease.release(); this.#leases--; }
      this.#fail();
    }
  }
  pause() {
    if (this.#attempted && !this.#offered) this.#closed = true;
    // An unanswered offer belongs only to the token being retired.
    if (!this.#active) this.#offered = false;
    clearTimeout(this.#blocked);
    this.#blocked = undefined;
    clearTimeout(this.#timer);
    const source = this.#source;
    this.#source = undefined;
    if (this.token) {
      try { this.#tell('surface-unbind', this.#closed ? { terminal: true } : undefined); } catch { /* renderer gone */ }
      this.token = undefined;
    }
    source?.stop();
  }
  close() {
    this.#closed = true;
    this.pause();
  }
}
