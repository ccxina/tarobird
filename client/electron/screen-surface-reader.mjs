// Sandboxed capture renderer. Imported VideoFrames behave like the existing
// one-deep TrackProcessor reader. Late transfers carry the retired token.
export function surfaceReaders(send, perf = () => performance.now()) {
  const readers = new Map();
  function bind({ sessionId, token, width, height }) {
    const reader = readers.get(sessionId) ?? {
      readyState: 'live',
      getSettings: () => ({ cursor: 'always', width, height }),
      read() {
        if (this.readyState === 'ended') return Promise.resolve({ done: true });
        if (this.frame) {
          const value = this.frame;
          this.frame = undefined;
          return Promise.resolve({ value });
        }
        return new Promise(resolve => { this.waiter = resolve; });
      },
      clear() {
        this.frame?.close();
        this.frame = undefined;
        this.token = undefined;
        this.first = false;
        this.frames = 0;
        this.rechecked = false;
        this.since = undefined;
      },
      stop() {
        this.clear();
        this.readyState = 'ended';
        this.waiter?.({ done: true });
        this.waiter = undefined;
        if (readers.get(sessionId) === this) readers.delete(sessionId);
      },
    };
    reader.clear();
    reader.token = token;
    readers.set(sessionId, reader);
    send({ type: 'surface-bound', token, sessionId });
  }
  function unbind({ sessionId, token, terminal }) {
    const reader = readers.get(sessionId);
    if (!reader || reader.token !== token) return;
    // A fatal unbind may cross the in-flight acceptance. Only a reader
    // actually claimed by capture should end the session in that case.
    if (reader.claimed && !terminal) reader.clear();
    else reader.stop();
  }
  function receive(token, frame) {
    if (token) for (const [sessionId, reader] of readers) {
      if (reader.token !== token) continue;
      const { width, height } = reader.getSettings();
      if (frame?.displayWidth !== width || frame?.displayHeight !== height) {
        frame?.close();
        send({ type: 'surface-error', token, sessionId });
        return;
      }
      if (reader.waiter) {
        reader.waiter({ value: frame });
        reader.waiter = undefined;
      } else {
        reader.frame?.close();
        reader.frame = frame;
      }
      if (!reader.first) {
        const at = perf();
        reader.since ??= at;
        const elapsed = at - reader.since;
        const intervals = reader.frames++;
        // Keep the original track until the challenger actually sustains
        // 46 FPS for half a second. A resumed native track is already owned.
        if (!reader.claimed && elapsed < 500) return;
        const fast = reader.claimed || (elapsed <= 800 && intervals * 1000 >= elapsed * 46);
        // GPU setup can skew the first window. Take at most one fresh
        // sample on the same binding, within the original host deadline.
        if (!fast && !reader.rechecked && elapsed <= 800) {
          reader.rechecked = true;
          reader.since = at;
          reader.frames = 1;
          return;
        }
        reader.first = true;
        send({ type: fast ? 'surface-first' : 'surface-error', token, sessionId });
        if (reader.claimed) send({ type: 'surface-accepted', token, sessionId });
      }
      return;
    }
    frame?.close();
  }
  function claim(sessionId, token) {
    const reader = readers.get(sessionId);
    if (!reader?.first || reader.token !== token || reader.claimed) throw new Error('screen_surface_unavailable');
    reader.claimed = true;
    send({ type: 'surface-accepted', token, sessionId });
    return reader;
  }
  return { bind, unbind, receive, claim };
}
