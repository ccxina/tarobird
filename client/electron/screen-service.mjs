import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';
import { z } from 'zod';
import { SCREEN_CONTROL_CURSOR_CAPABILITY, SCREEN_CONTROL_LINUX_CAPABILITY, SCREEN_SERVICE_CURSOR_FEATURE, screenPointerShapeSchema, SCREEN_CONTROL_ADAPTIVE_CAPABILITY, SCREEN_CONTROL_QHD_CAPABILITY, SCREEN_CONTROL_QUALITY_CAPABILITY, SCREEN_CONTROL_RATE_CAPABILITY, SCREEN_CONTROL_WINDOWS_CAPABILITY, SCREEN_MAX_CONTROL_BYTES, SCREEN_MAX_VIEWERS, SCREEN_SERVICE_ADAPTIVE_FEATURE, SCREEN_SERVICE_FLIGHT_FEATURE, SCREEN_SERVICE_PACE_FEATURE, SCREEN_SERVICE_QHD_FEATURE, SCREEN_SERVICE_QUALITY_FEATURE, screenDesktopSchema, screenInputSchema, screenServiceCommandSchema, screenServiceEventSchema } from '../../src/client-protocol/remote-screen.ts';
import { SCREEN_RTC_AUDIO_CONTROL_CAPABILITY, SCREEN_RTC_AUDIO_FEATURE, SCREEN_RTC_CONTROL_CAPABILITY, SCREEN_RTC_FEATURE, SCREEN_RTC_H264_CONTROL_CAPABILITY, SCREEN_RTC_H264_FEATURE, SCREEN_RTC_HANDOVER_CONTROL_CAPABILITY, SCREEN_RTC_HANDOVER_FEATURE, SCREEN_RTC_HD_CONTROL_CAPABILITY, SCREEN_RTC_HD_FEATURE, SCREEN_RTC_INPUT_CONTROL_CAPABILITY, SCREEN_RTC_INPUT_FEATURE, SCREEN_RTC_PROBE_CONTROL_CAPABILITY, SCREEN_RTC_PROBE_FEATURE, SCREEN_RTC_SEQUENCE_START, screenRtcFrameSchema } from '../../src/client-protocol/screen-rtc.ts';
import { SCREEN_DEFAULT_QUALITY, SCREEN_LEGACY_FPS, screenQualityProfile } from '../../src/client-protocol/screen-quality.ts';
import { ScreenGeometry, encodeSize } from './screen-geometry.mjs';
import { HeldJournal, readHeldJournal } from './screen-held-journal.mjs';
import { ScreenInput, SCREEN_FRAME_FRESH_MS } from './screen-input.mjs';

const ID = /^[A-Za-z0-9_-]{1,128}$/;
const registeredSchema = z.object({ type: z.literal('registered'), epoch: z.union([z.string().regex(ID), z.number().int().nonnegative()]), serverTime: z.number().int().nonnegative() }).strict();
/** Missing, failed or interrupted local-takeover monitor. */
const TAKEOVER_UNAVAILABLE = 'screen_takeover_unavailable';
const LEASE_DENIED = new Set(['screen_frame_stale', 'screen_lease_invalid', 'screen_input_denied', 'screen_geometry_changed', 'screen_locked', TAKEOVER_UNAVAILABLE]);
const STOPS = new Set(['screen_local_takeover', 'screen_capture_failed', 'screen_input_failed', 'screen_locked', 'screen_service_stopped', 'screen_congested', 'screen_geometry_changed', 'screen_capture_stale']);
/** Session stop reasons are a closed set; internal lease reasons map onto it. */
const stopReason = reason => STOPS.has(reason) ? reason : reason === 'screen_frame_stale' ? 'screen_capture_stale' : reason === 'screen_input_denied' ? 'screen_input_failed' : 'screen_service_stopped';
const attachedSchema = z.object({ type: z.literal('attached'), sessionId: z.string().regex(ID) }).strict();
const CONTROL_BACKLOG = 16 * 1024;
// LEDGER: sent frames remembered for their receipts; 512 covers four seconds at 120 fps (frames are fresh for two).
const MEDIA_BACKLOG = 2 * 1024 * 1024, LEDGER = 512, PACE_SHARE = 0.85, CLOCK_JUMP_MS = 1000;
// The wall clock running this far ahead of the monotonic clock between two
// health ticks is a sleep the suspend event missed (the monotonic clock pauses
// in sleep on macOS), not an NTP correction: the lease is invalidated.
const SLEEP_WALL_JUMP_MS = 30_000;
const captureState = status => status === 'granted' ? 'granted' : status === 'not-determined' ? 'not-determined' : ['denied', 'restricted'].includes(status) ? 'denied' : 'unavailable';
/** Service readiness errors (`status().error`) are bounded `[a-z_]` codes; the
 * ticket step reports screen-host-control's codes, a Host refusal before
 * registration its `close(4000, screen_*)` reason. Never OS text or paths. */
const CODE = /^[a-z_]{1,64}$/, HOST_REASON = /^screen_[a-z_]{1,57}$/;
const ticketError = error => CODE.test(error?.message ?? '') ? error.message : 'screen_host_unavailable';
const PANES = { capture: 'Privacy_ScreenCapture', accessibility: 'Privacy_Accessibility', 'input-monitoring': 'Privacy_ListenEvent' };

/** System-audio loopback is available via WASAPI on Windows and via the
 * Core Audio process tap on macOS 14.2+ (Darwin >= 23.2). */
export function screenAudioCaptureSupported(platform = process.platform, release = os.release()) {
  if (platform === 'win32') return true;
  if (platform === 'darwin') {
    const [major, minor] = String(release ?? '').split('.').map(Number);
    return major > 23 || (major === 23 && minor >= 2);
  }
  return false;
}

/** App-level target service for this computer's desktop (a Mac, or a Windows
 * PC whose native addon has the Windows backend). Lives for the App's
 * lifetime, independent of the chat window and its document/NativeOwner: a
 * chat reload neither ends nor inherits screen sessions. Registers with the
 * canonical Host only through the private control-socket ticket and the
 * loopback instance listener. Nothing is captured until the Host starts a
 * session; the capture renderer is released after the last one ends. */
export class ScreenService {
  #ws; #registered = false; #epoch; #timer; #retry; #retryAt; #retryDelay; #disposed = false; #started = false; #startFailed = false;
  #connecting = false; #attempt = 0; #wsFailure; #hostRate = false; #hostRtcH264 = false; #hostRtcAudio = false;
  #sessions = new Map(); #instancePort; #lastError; #clock; #takeover; #hostRelease = false; #releaseSource; #lockedEvent = false; #readyCache; #leaseReady; #leaseInputChannel;
  // Windows and Linux X11: `#journal` is the on-disk record of what remote
  // control holds (screen-held-journal.mjs); `#stale` is what a crashed
  // process left behind until settled.
  #journaled = false; #journal; #markerOnDisk = false; #stale; #retiring; #settling;
  constructor({ electron, addon, stateDir, hostControl, captureHost, platform = process.platform, osRelease = os.release(), WebSocketClass = WebSocket, heldFs,
    wall = Date.now, monotonic = () => performance.now(), onSharing = () => {}, isUpdating = () => false, log = () => {},
    registerTimeoutMs = 10000, attachTimeoutMs = 10000, retryBaseMs = 1000, retryMaxMs = 30000 }) {
    Object.assign(this, { electron, addon, stateDir, hostControl, platform, WebSocketClass, wall, monotonic, onSharing, isUpdating, log, registerTimeoutMs, attachTimeoutMs, retryBaseMs, retryMaxMs });
    this.#retryDelay = retryBaseMs;
    // The controlled platform. Windows and Linux X11 addons are targets only if
    // they say so themselves: older addons export stubs, and Linux Wayland
    // reports `screen_linux_wayland_unsupported` until Wayland is implemented.
    this.target = platform === 'win32' ? 'windows' : platform === 'linux' ? 'linux' : 'macos';
    this.#journaled = this.target === 'windows' || this.target === 'linux';
    let named; try { named = addon?.screenTargetPlatform?.(); } catch { named = undefined; }
    let unsupported; try { unsupported = addon?.screenUnsupportedReason?.(); } catch { unsupported = undefined; }
    this.supported = platform === 'darwin' ? !!addon?.screenMouse
      : platform === 'win32' ? named === 'windows'
      : platform === 'linux' && named === 'linux';
    this.audioSupported = this.supported && screenAudioCaptureSupported(platform, osRelease);
    // Why `status()` reports `supported: false`. A platform/session without a
    // target implementation is not repaired by reinstalling; an addon without
    // the screen functions is. Settings shows the two differently.
    this.unsupportedReason = this.supported ? undefined
      : platform === 'darwin' || platform === 'win32' ? 'screen_native_unavailable'
      : platform === 'linux' && typeof unsupported === 'string' && HOST_REASON.test(unsupported) ? unsupported
      : 'screen_platform_unsupported';
    this.instanceId = `screen-${randomUUID()}`;
    this.geometry = new ScreenGeometry({ screen: electron.screen, uuidOf: id => addon?.screenDisplayUuid?.(id) ?? null, platform: this.target, monitors: () => addon.screenMonitors(), identify: addon?.screenSurfaceMonitor });
    this.#journal = new HeldJournal({ file: path.join(stateDir, 'screen-control.held.log'), login: () => this.#login(), ...(heldFs ? { fs: heldFs } : {}) });
    this.capture = captureHost?.({ onMessage: message => this.#capture(message), onGone: (sessions, reason) => { for (const id of sessions) this.#end(id, reason, true); } });
    this.input = new ScreenInput({ native: this.#native(), geometry: this.geometry, frames: (id, sequence, generation) => this.#frame(id, sequence, generation),
      ready: () => this.#ready(), wall, monotonic, onReleased: (lease, reason) => this.#released(lease, reason), target: this.target,
      holding: (kind, value) => this.#journal.add(kind, value), settled: (kind, value) => this.#journal.remove(kind, value) });
  }

  // ---------------- lifecycle ----------------
  /** Never rejects: a failure is kept as `status().error` (phase `failed`)
   * and an explicit `retry()` starts again. Concurrent callers share the one
   * in-flight start, which connects only once the desktop id is known. */
  start() {
    if (!this.supported || this.#disposed) return Promise.resolve();
    if (this.#starting) return this.#starting;
    if (this.#started) return Promise.resolve();
    this.#starting = this.#start().finally(() => { this.#starting = undefined; });
    return this.#starting;
  }
  #starting;
  async #start() {
    this.#started = true; this.#startFailed = false;
    try {
      this.desktopId = await this.#desktopId();
      await this.#recoverStaleInput();
      if (this.#disposed) return;
      const { powerMonitor, screen } = this.electron;
      this.#watch(powerMonitor, 'lock-screen', () => { this.#lockedEvent = true; this.#readyCache = undefined; this.#invalidate('screen_locked', false, 'lock_screen'); this.#lockedOut(); });
      this.#watch(powerMonitor, 'unlock-screen', () => { this.#lockedEvent = false; this.#readyCache = undefined; });
      this.#watch(powerMonitor, 'user-did-resign-active', () => { this.#lockedEvent = true; this.#readyCache = undefined; this.#invalidate('screen_locked', false, 'resign_active'); });
      this.#watch(powerMonitor, 'user-did-become-active', () => { this.#lockedEvent = false; this.#readyCache = undefined; });
      this.#watch(powerMonitor, 'suspend', () => { this.#readyCache = undefined; this.#invalidate('screen_lease_invalid', true, 'suspend'); });
      for (const name of ['display-added', 'display-removed', 'display-metrics-changed']) this.#watch(screen, name, () => this.#geometryChanged());
      this.#clock = { wall: this.wall(), mono: this.monotonic() };
    } catch (error) {
      for (const stop of this.#listeners.splice(0)) stop();
      this.#started = false; this.#startFailed = true; this.#lastError = 'screen_service_start_failed';
      this.log(`screen_service_start_failed:${String(error?.code ?? 'error').slice(0, 32)}`);
      return;
    }
    this.#connect();
  }
  #listeners = [];
  #watch(target, name, fn) { target?.on?.(name, fn); this.#listeners.push(() => target?.removeListener?.(name, fn)); }

  /** Ends every session and releases input before the App quits. */
  async prepareQuit() { this.stop(undefined, 'screen_service_stopped'); return true; }
  dispose() {
    if (this.#disposed) return;
    this.stop(undefined, 'screen_service_stopped');
    this.#disposed = true;
    clearTimeout(this.#retry); clearInterval(this.#timer);
    for (const stop of this.#listeners.splice(0)) stop();
    this.#ws?.close(1001, 'screen_service_stopped'); this.#ws = undefined;
    this.capture?.close();
    // The record itself stays if a release is still outstanding: the next start reads it.
    this.#journal.close();
    clearInterval(this.#settling); this.#settling = undefined;
  }

  // ---------------- management (DesktopServices) ----------------
  /** `phase`: starting | connecting | registered | retrying | failed. `error`
   * is the latest readiness failure, cleared on registration. Permission
   * values are preflight checks only; reading them never prompts. An
   * unsupported service reports only `supported: false` and its `reason`. */
  status() {
    if (!this.supported) return { supported: false, reason: this.unsupportedReason };
    const phase = this.#registered ? 'registered' : this.#startFailed ? 'failed' : !this.#started ? 'starting'
      : this.#connecting ? 'connecting' : this.#retry ? 'retrying' : 'starting';
    const permissions = { capture: this.#permission('capture'), accessibility: this.#permission('accessibility'), inputMonitoring: this.#permission('input-monitoring') };
    let desktop = null; try { desktop = this.desktopId ? this.#desktop() : null; } catch { /* reported as no desktop */ }
    // A record of the last control that cannot be read is said here: it is why control stays off.
    return { supported: true, phase, registered: this.#registered, error: this.#lastError ?? (this.#stale?.unreadable ? 'screen_stale_record_invalid' : undefined), ...(phase === 'retrying' ? { retryAt: this.#retryAt } : {}),
      permissions, inputMonitoring: permissions.inputMonitoring, desktop,
      sessions: [...this.#sessions.values()].map(r => ({ id: r.session.id, deviceName: r.session.deviceName, controlling: this.input.lease?.sessionId === r.session.id, ...(r.audioActive ? { audio: true } : {}) })) };
  }
  /** Explicit user action: starts again after a startup failure, or skips the
   * current backoff once. Never requests a permission or changes any grant;
   * an attempt already in flight or a registered service is left alone. */
  async retry() {
    if (!this.supported) throw new Error('screen_service_unavailable');
    if (this.#disposed) return this.status();
    if (this.#starting || !this.#started) await this.start(); // the start itself connects
    else if (!this.#registered && !this.#connecting) { this.#retryDelay = this.retryBaseMs; this.#connect(); }
    return this.status();
  }
  /** Preflight only (no prompt): capture via Electron's
   * CGPreflightScreenCaptureAccess, Accessibility via AXIsProcessTrusted,
   * Input Monitoring via CGPreflightListenEventAccess.
   * Windows has none of these permissions. The same three names report what
   * the session allows right now: capture unless it is locked or not this
   * user's interactive desktop, input unless that or an unfinished release
   * stands in the way; watching for the local person needs no grant. Electron's
   * media status always says `granted` on Windows and is not used. */
  #permission(kind) {
    if (this.#journaled) {
      let blocked; try { blocked = this.#ready(); } catch { blocked = 'screen_locked'; }
      return kind === 'capture' ? blocked === 'screen_locked' ? 'unavailable' : 'granted' : kind === 'accessibility' ? blocked === null : true;
    }
    try {
      if (kind === 'capture') return captureState(this.electron.systemPreferences.getMediaAccessStatus('screen'));
      if (kind === 'accessibility') return this.electron.systemPreferences.isTrustedAccessibilityClient(false) === true;
      return this.addon.screenMonitorAccess?.(false) === true;
    } catch { return kind === 'capture' ? 'unavailable' : false; }
  }
  /** Explicit "Set … permission" gesture only, one permission per button.
   * Not yet granted: ask macOS first (it may prompt, and lists the App in the
   * pane; Electron never reports `not-determined` for the screen on macOS, so
   * capture uses CGRequestScreenCaptureAccess directly). Then always open that
   * System Settings pane, granted or not. A failed request still opens the
   * pane and is returned as `requestError`; a pane that cannot be opened
   * throws `screen_permission_settings_failed`. Grants nothing by itself. */
  async permission(kind) {
    if (!this.supported) throw new Error('screen_service_unavailable');
    // Windows has no permission to ask for and no pane to open.
    if (this.target !== 'macos' || !Object.hasOwn(PANES, kind)) throw new Error('screen_permission_invalid');
    const granted = kind === 'capture' ? this.#permission(kind) === 'granted' : this.#permission(kind);
    let requested = false, requestError;
    if (!granted) {
      requested = true;
      try {
        if (kind === 'capture') this.addon.screenCaptureAccess(true);
        else if (kind === 'accessibility') this.electron.systemPreferences.isTrustedAccessibilityClient(true);
        else this.addon.screenMonitorAccess(true);
      } catch { requestError = 'screen_permission_request_failed'; this.log(`${requestError}:${kind}`); }
    }
    this.#readyCache = undefined;
    try { await this.electron.shell.openExternal(`x-apple.systempreferences:com.apple.preference.security?${PANES[kind]}`); }
    catch { this.log(`screen_permission_settings_failed:${kind}`); throw new Error('screen_permission_settings_failed'); }
    return { ...this.status(), requested, opened: true, ...(requestError ? { requestError } : {}) };
  }
  /** Local owner stop (tray, shortcut, settings): releases input first. */
  stop(sessionId, reason = 'screen_service_stopped') {
    if (!sessionId || this.input.lease?.sessionId === sessionId) this.#releaseInput(reason, 'local_stop');
    const ids = sessionId ? [sessionId] : [...this.#sessions.keys()];
    for (const id of ids) this.#end(id, reason, !!sessionId);
    if (!sessionId && this.#registered) this.#emit({ type: 'stop', reason: stopReason(reason) });
    return { ok: true };
  }

  // ---------------- Host registration ----------------
  /** One registration attempt at a time; every failure path records its
   * code and schedules the next attempt (the chain never ends silently). */
  #connect() {
    if (this.#disposed || this.#connecting || this.#ws || !this.desktopId) return;
    clearTimeout(this.#retry); this.#retry = undefined; this.#retryAt = undefined;
    // An App update replaces this process: no new registration while it installs.
    if (this.isUpdating()) { this.#lastError = 'screen_service_updating'; this.#scheduleRetry(); return; }
    this.#connecting = true;
    const attempt = ++this.#attempt;
    void this.#register(attempt).catch(() => {
      const ws = this.#ws;
      if (!ws || attempt !== this.#attempt) { this.#attemptFailed(attempt, 'screen_host_connect_failed'); return; }
      this.#wsFailure ??= 'screen_host_connect_failed';
      try { ws.terminate(); } catch { this.#disconnected(ws, this.#wsFailure); }
    });
  }
  async #register(attempt) {
    let ticket;
    try { ticket = await this.hostControl.ticket(this.desktopId); }
    catch (error) { this.#attemptFailed(attempt, ticketError(error)); return; }
    if (this.#disposed || attempt !== this.#attempt) return;
    // An install may have begun while the ticket was pending.
    if (this.isUpdating()) { this.#attemptFailed(attempt, 'screen_service_updating'); return; }
    // A Host that does not know Windows or Linux targets parses the hello
    // strictly and would refuse it on every attempt: say what is needed instead.
    if (this.target === 'windows' && !(Array.isArray(ticket.capabilities) && ticket.capabilities.includes(SCREEN_CONTROL_WINDOWS_CAPABILITY))) { this.#attemptFailed(attempt, 'screen_host_update_required'); return; }
    if (this.target === 'linux' && !(Array.isArray(ticket.capabilities) && ticket.capabilities.includes(SCREEN_CONTROL_LINUX_CAPABILITY))) { this.#attemptFailed(attempt, 'screen_host_update_required'); return; }
    this.#instancePort = ticket.instancePort;
    const ws = new this.WebSocketClass(`ws://127.0.0.1:${ticket.instancePort}/screen/v1/target`, { perMessageDeflate: false, maxPayload: SCREEN_MAX_CONTROL_BYTES, handshakeTimeout: 5000 });
    this.#ws = ws; this.#wsFailure = undefined;
    let opened = false;
    // Bounded registration: an unanswered socket is dropped and retried.
    const deadline = setTimeout(() => { if (this.#ws === ws && !this.#registered) { this.#wsFailure ??= 'screen_registration_timeout'; ws.terminate(); } }, this.registerTimeoutMs);
    deadline.unref?.();
    ws.on('open', () => {
      opened = true;
      if (this.isUpdating()) { this.#wsFailure ??= 'screen_service_updating'; ws.terminate(); return; }
      // Optional features only for a Host that advertised them on the ticket
      // reply: an older Hub parses this hello strictly and would refuse it.
      const capabilities = Array.isArray(ticket.capabilities) ? ticket.capabilities : [];
      // Above the legacy frame rate, and a named byte budget, only with a Host that says it handles both.
      this.#hostRate = capabilities.includes(SCREEN_CONTROL_RATE_CAPABILITY);
      const rtc = capabilities.includes(SCREEN_RTC_CONTROL_CAPABILITY) && this.capture.rtc;
      this.#hostRtcH264 = Boolean(rtc && capabilities.includes(SCREEN_RTC_H264_CONTROL_CAPABILITY));
      this.#hostRtcAudio = Boolean(rtc && this.audioSupported && capabilities.includes(SCREEN_RTC_AUDIO_CONTROL_CAPABILITY) && typeof this.capture?.setAudio === 'function');
      const features = capabilities.includes(SCREEN_CONTROL_QUALITY_CAPABILITY) ? [
        SCREEN_SERVICE_QUALITY_FEATURE,
        ...(capabilities.includes(SCREEN_CONTROL_QHD_CAPABILITY) ? [SCREEN_SERVICE_QHD_FEATURE] : []),
        ...(this.#hostRate ? [SCREEN_SERVICE_PACE_FEATURE, SCREEN_SERVICE_FLIGHT_FEATURE] : []),
        ...(capabilities.includes(SCREEN_CONTROL_CURSOR_CAPABILITY) && this.capture.cursorCapture && this.addon?.screenCursorShape ? [SCREEN_SERVICE_CURSOR_FEATURE] : []),
        ...(capabilities.includes(SCREEN_CONTROL_ADAPTIVE_CAPABILITY) ? [SCREEN_SERVICE_ADAPTIVE_FEATURE] : []),
        ...(rtc ? [SCREEN_RTC_FEATURE] : []),
        ...(rtc && capabilities.includes(SCREEN_RTC_HD_CONTROL_CAPABILITY) ? [SCREEN_RTC_HD_FEATURE] : []),
        ...(this.#hostRtcH264 ? [SCREEN_RTC_H264_FEATURE] : []),
        ...(rtc && capabilities.includes(SCREEN_RTC_INPUT_CONTROL_CAPABILITY) ? [SCREEN_RTC_INPUT_FEATURE] : []),
        ...(rtc && capabilities.includes(SCREEN_RTC_PROBE_CONTROL_CAPABILITY) ? [SCREEN_RTC_PROBE_FEATURE] : []),
        ...(rtc && capabilities.includes(SCREEN_RTC_HANDOVER_CONTROL_CAPABILITY) ? [SCREEN_RTC_HANDOVER_FEATURE] : []),
        ...(this.#hostRtcAudio ? [SCREEN_RTC_AUDIO_FEATURE] : []),
      ] : undefined;
      try { this.#send(ws, { type: 'hello', ticket: ticket.ticket, desktop: this.#desktop(), ...(features ? { features } : {}) }); }
      catch { this.#wsFailure ??= 'screen_desktop_invalid'; ws.terminate(); }
    });
    ws.on('message', (data, binary) => { this.#hostMessage(ws, data, binary); if (this.#registered) clearTimeout(deadline); });
    ws.on('error', () => {});
    ws.on('close', (code, reason) => {
      clearTimeout(deadline);
      if (this.#ws !== ws) return;
      const text = Buffer.isBuffer(reason) ? reason.toString('utf8') : String(reason ?? '');
      // A Host refusal is close(4000, <HubError code>) before `registered`.
      this.#disconnected(ws, this.#registered ? 'screen_host_disconnected' : this.#wsFailure ?? (!opened ? 'screen_host_connect_failed'
        : code === 4000 && HOST_REASON.test(text) ? text : 'screen_registration_rejected'));
    });
  }
  #attemptFailed(attempt, code) {
    if (this.#disposed || attempt !== this.#attempt || this.#ws) return;
    this.#connecting = false; this.#lastError = code;
    this.log(`screen_registration_failed:${code}`);
    this.#scheduleRetry();
  }
  #scheduleRetry() {
    if (this.#disposed) return;
    clearTimeout(this.#retry);
    const delay = this.#retryDelay;
    this.#retryAt = this.wall() + delay;
    this.#retry = setTimeout(() => { this.#retry = undefined; this.#connect(); }, delay); this.#retry.unref?.();
    this.#retryDelay = Math.min(this.retryMaxMs, delay * 2);
  }
  #disconnected(ws, error) {
    if (this.#ws !== ws) return;
    this.#ws = undefined; this.#registered = false; this.#connecting = false; clearInterval(this.#timer);
    this.#lastError = error;
    if (error) this.log(`screen_registration_failed:${error}`);
    // Without the Host there is no authority: release and end everything locally.
    this.#releaseInput('screen_lease_invalid', 'host_disconnected');
    for (const id of [...this.#sessions.keys()]) this.#end(id, 'screen_service_stopped', false);
    this.#scheduleRetry();
  }
  /** Bounded JSON send. A full socket or failed write ends that channel
   * (the control socket, or the session owning a media socket). */
  #send(ws, message, onFail = () => ws?.terminate?.()) {
    const text = JSON.stringify(message);
    if (Buffer.byteLength(text) > SCREEN_MAX_CONTROL_BYTES) throw new Error('screen_message_too_large');
    if (ws?.readyState !== this.WebSocketClass.OPEN) return false;
    if (ws.bufferedAmount + Buffer.byteLength(text) > CONTROL_BACKLOG) { onFail(); return false; }
    try { ws.send(text, error => { if (error) onFail(); }); } catch { onFail(); return false; }
    return true;
  }
  #emit(event) { if (this.#registered) this.#send(this.#ws, screenServiceEventSchema.parse(event)); }
  #hostMessage(ws, data, binary) {
    if (ws !== this.#ws) return;
    const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data);
    const invalid = () => { if (!this.#registered) this.#wsFailure ??= 'screen_registration_invalid'; ws.close(1008, 'screen_control_invalid'); };
    if (binary || bytes.length > SCREEN_MAX_CONTROL_BYTES) { invalid(); return; }
    let message;
    try { message = JSON.parse(bytes.toString('utf8')); } catch { invalid(); return; }
    if (!this.#registered) {
      const registered = registeredSchema.safeParse(message);
      if (!registered.success) { this.#wsFailure ??= 'screen_registration_invalid'; ws.close(1008, 'screen_control_invalid'); return; }
      this.#registered = true; this.#connecting = false; this.#epoch = registered.data.epoch; this.#retryDelay = this.retryBaseMs; this.#lastError = undefined;
      this.#timer = setInterval(() => this.#tick(), 1000); this.#timer.unref?.();
      return;
    }
    const command = screenServiceCommandSchema.safeParse(message);
    if (!command.success) { this.log('screen_command_invalid'); return; }
    try { this.#command(command.data); } catch (error) { this.log(`screen_command_failed:${error?.message}`); }
  }

  // ---------------- commands ----------------
  #command(c) {
    const record = this.#sessions.get(c.type === 'start' ? c.session.id : c.sessionId);
    switch (c.type) {
      case 'start': return this.#startSession(c);
      case 'rtc-offer':
        if (!record || record.paused || !this.capture.rtc?.(c)) this.#emit({ type: 'rtc-failed', sessionId: c.sessionId, nonce: c.nonce });
        else {
          record.rtcNonces = record.activeRtcNonce ? new Set([record.activeRtcNonce, c.nonce]) : new Set([c.nonce]);
          if (record.rtcFramedNonces) {
            for (const nonce of [...record.rtcFramedNonces]) if (!record.rtcNonces.has(nonce)) record.rtcFramedNonces.delete(nonce);
          }
        }
        return;
      case 'rtc-activate':
      case 'rtc-close':
        if (!record || !record.rtcNonces?.has(c.nonce)) return;
        this.capture.rtc?.(c);
        if (c.type === 'rtc-activate') {
          record.activeRtcNonce = c.nonce;
          record.rtcNonces = new Set([c.nonce]);
          record.rtcFramedNonces = record.rtcFramedNonces?.has(c.nonce) ? new Set([c.nonce]) : new Set();
          record.rtcFallbackUntil = undefined;
          if (this.input.lease?.sessionId === record.session.id) this.input.releaseHeld();
        } else {
          this.#closeRtcNonce(record, c.nonce);
        }
        return;
      case 'audio': {
        if (!record) return;
        const enabled = c.enabled === true && !record.paused && !!record.activeRtcNonce && this.audioSupported && typeof this.capture?.setAudio === 'function';
        const hubSeq = c.seq;
        record.hubAudioSeq = hubSeq;
        record.audioDesired = enabled;
        const seq = ++record.audioRequestSeq;
        if (!enabled) {
          record.audioActive = false;
          record.audioSettledSeq = seq;
          this.#sharing();
          void this.capture.setAudio?.(record.session.id, { enabled: false });
          if (this.#hostRtcAudio) this.#emit({ type: 'audio-state', sessionId: record.session.id, active: false, ...(hubSeq !== undefined ? { seq: hubSeq } : {}), ...(c.enabled === true ? { reason: !this.audioSupported ? 'screen_audio_unsupported' : 'screen_audio_udp_required' } : {}) });
          return;
        }
        void Promise.resolve(this.capture.setAudio(record.session.id, { enabled: true })).then(result => {
          if (this.#sessions.get(record.session.id) !== record || record.audioRequestSeq !== seq) return;
          if (result?.active && record.audioDesired && !record.paused && !!record.activeRtcNonce) {
            if (record.audioSettledSeq !== seq) {
              record.audioSettledSeq = seq;
              record.audioActive = true;
              this.#sharing();
              if (this.#hostRtcAudio) this.#emit({ type: 'audio-state', sessionId: record.session.id, active: true, ...(hubSeq !== undefined ? { seq: hubSeq } : {}) });
            }
            return;
          }
          if (!result?.active && record.audioDesired && !record.audioActive && record.audioSettledSeq !== seq) {
            record.audioSettledSeq = seq;
            record.audioDesired = false;
            this.#sharing();
            if (this.#hostRtcAudio) this.#emit({ type: 'audio-state', sessionId: record.session.id, active: false, ...(hubSeq !== undefined ? { seq: hubSeq } : {}), reason: result?.reason ?? 'screen_audio_capture_failed' });
          }
        }, () => {
          if (this.#sessions.get(record.session.id) !== record || record.audioRequestSeq !== seq) return;
          record.audioSettledSeq = seq;
          record.audioDesired = false; record.audioActive = false;
          this.#sharing();
          if (this.#hostRtcAudio) this.#emit({ type: 'audio-state', sessionId: record.session.id, active: false, ...(hubSeq !== undefined ? { seq: hubSeq } : {}), reason: 'screen_audio_capture_failed' });
        });
        return;
      }
      case 'stop': if (record) this.#end(record.session.id, c.reason, false); return;
      case 'pause':
        if (!record) return;
        // Hide retires the current generation and announces the next one; show
        // resumes with that same announced generation. Only a resume while
        // paused, to a newer generation, restarts the stream: a repeated
        // resume never restarts the same reference chain.
        if (c.paused) {
          this.#releaseFor(record, 'screen_lease_invalid', 'stream_pause');
          record.paused = true; record.pauseGeneration = c.streamGeneration; record.rtcNonces?.clear(); record.rtcFramedNonces?.clear(); record.activeRtcNonce = undefined; record.rtcFallbackUntil = undefined; record.ledger.clear();
          if (record.audioDesired || record.audioActive) {
            record.audioRequestSeq++;
            record.audioDesired = false; record.audioActive = false;
            void this.capture.setAudio?.(record.session.id, { enabled: false });
            this.#sharing();
          }
          this.#reconcile(record); return;
        }
        if (!record.paused || c.streamGeneration <= record.streamGeneration) return;
        record.paused = false; record.streamGeneration = c.streamGeneration; record.ledger.clear();
        this.#reconcile(record); return;
      case 'reset': {
        if (!record || c.streamGeneration <= record.streamGeneration) return;
        const handoverReset = record.rtcFallbackUntil !== undefined && this.monotonic() <= record.rtcFallbackUntil && this.input.lease?.sessionId === record.session.id;
        record.rtcFallbackUntil = undefined;
        if (handoverReset) {
          this.input.releaseHeld();
          this.#leaseInputChannel = undefined;
        } else {
          this.#releaseFor(record, 'screen_lease_invalid', 'stream_reset');
        }
        record.rtcFramedNonces?.clear();
        record.streamGeneration = c.streamGeneration; record.ledger.clear();
        this.#reconcile(record); return;
      }
      case 'keyframe': if (record) this.capture.keyframe(record.session.id); return;
      case 'ack': if (record) this.#ack(record, c); return;
      case 'lease': return this.#lease(record, c);
      case 'release':
        if (record && this.input.lease?.sessionId === record.session.id) { this.#hostRelease = true; try { this.#releaseInput(c.reason, 'host_release'); } finally { this.#hostRelease = false; } }
        return;
      case 'input': {
        // No input before this service has announced lease-ready (marker on disk).
        if (!record || c.desktopId !== this.desktopId || record.paused || c.leaseId !== this.#leaseReady) return;
        if (this.#leaseInputChannel && this.#leaseInputChannel !== 'tcp') {
          if (c.sequence <= this.input.sequence) { this.log('screen_input_transport_mismatch'); return; }
          // Control-safe DC -> TCP handover: lift held inputs before switching channel.
          if (!this.input.releaseHeld()) return;
        }
        this.#leaseInputChannel = 'tcp';
        if (this.#localTakeover()) return;
        const refused = this.input.apply(c);
        if (refused) this.log(`screen_input_refused:${refused}`);
        return;
      }
      default: return;
    }
  }
  #startSession({ session, mediaTicket, streamGeneration, codecs, quality, mediaBytesPerMs, flight, adaptiveResolution, localCursor }) {
    if (this.#sessions.has(session.id)) return;
    const fail = reason => this.#emit({ type: 'stop', sessionId: session.id, reason });
    // An App update replaces this process: no new sessions while it installs.
    if (session.desktopId !== this.desktopId || this.#sessions.size >= SCREEN_MAX_VIEWERS || this.isUpdating()) return fail('screen_service_stopped');
    // Windows and Linux X11 have no capture permission dialog: what stops capture there is a session that cannot be seen.
    if (this.#journaled ? this.#permission('capture') !== 'granted' : captureState(this.electron.systemPreferences.getMediaAccessStatus('screen')) !== 'granted') return fail(this.#journaled ? 'screen_locked' : 'screen_capture_failed');
    const display = this.geometry.find(session.display.id, true);
    if (!display || display.revision !== session.display.revision) return fail('screen_geometry_changed');
    const media = new this.WebSocketClass(`ws://127.0.0.1:${this.#instancePort}/screen/v1/target-media`, { perMessageDeflate: false, maxPayload: SCREEN_MAX_CONTROL_BYTES, handshakeTimeout: 5000 });
    // `sent*` = what the capture page has actually been told (generation/paused).
    const record = { session, display, media, streamGeneration, ledger: new Map(), lastCaptureMs: 0, lastCaptureMono: 0, paused: false, localCursor,
      sentGeneration: 0, sentPaused: false, started: false, audioDesired: false, audioActive: false, audioRequestSeq: 0, audioSettledSeq: 0, hubAudioSeq: undefined };
    this.#sessions.set(session.id, record);
    this.#sharing();
    const failed = () => { if (this.#sessions.get(session.id) === record) this.#end(session.id, 'screen_capture_failed', true); };
    record.fail = failed;
    // Bounded attach: a media socket the Host never binds ends the session.
    const attachDeadline = setTimeout(() => { if (this.#sessions.get(session.id) === record && !record.attached) media.terminate(); }, this.attachTimeoutMs);
    attachDeadline.unref?.();
    media.on('error', () => {});
    media.on('close', () => { clearTimeout(attachDeadline); if (this.#sessions.get(session.id) === record) this.#end(session.id, 'screen_capture_failed', false); });
    // Exactly one `attached` for this session, then the socket is send-only.
    // Capture starts only after the Host has bound this media socket.
    media.on('message', (data, binary) => {
      if (this.#sessions.get(session.id) !== record || this.#disposed) return; // ended before the Host attached it
      if (this.isUpdating()) { this.#end(session.id, 'screen_service_stopped', true); return; }
      const text = !binary && (Buffer.isBuffer(data) ? data : Buffer.from(data));
      let attached;
      try { attached = !record.attached && text && text.length <= 1024 && attachedSchema.parse(JSON.parse(text.toString('utf8'))); } catch { attached = undefined; }
      if (!attached || attached.sessionId !== session.id) { media.close(1008, 'screen_media_invalid'); return; }
      // The media handshake is asynchronous. A same-size monitor can move
      // into this rectangle before Electron delivers the topology event.
      if (this.target === 'windows' && this.geometry.find(display.id, true)?.revision !== display.revision) {
        this.#end(session.id, 'screen_geometry_changed', true);
        return;
      }
      record.attached = true; clearTimeout(attachDeadline);
      record.sentGeneration = record.streamGeneration;
      // The session's fixed quality sets the real capture constraints, encoder
      // size, frame rate and quantizer/bitrate (omitted = legacy balanced).
      const profile = screenQualityProfile(quality);
      this.capture.start({ sessionId: session.id, display, physical: this.geometry.physical(display.id), streamGeneration: record.streamGeneration, codecs, encode: encodeSize(display, profile),
        // The Host names a byte budget only when it is not the default; the encoder paces itself 15% below it.
        fps: this.#hostRate ? profile.fps : Math.min(profile.fps, SCREEN_LEGACY_FPS), profile: { quality: quality ?? SCREEN_DEFAULT_QUALITY, qpBase: profile.qpBase, qpMax: profile.qpMax, bitrate: profile.bitrate, h264Only: profile.h264Only,
          ...(mediaBytesPerMs ? { bytesPerMs: Math.floor(mediaBytesPerMs * PACE_SHARE) } : {}) }, ...(flight ? { flight } : {}), ...(adaptiveResolution ? { adaptiveResolution: true } : {}) })
        .then(() => {
          if (this.#sessions.get(session.id) !== record || this.#disposed) { this.capture?.stop(session.id); return; }
          record.started = true;
          this.#reconcile(record);
        }, failed);
    });
    media.on('open', () => { if (!this.#send(media, { type: 'hello', ticket: mediaTicket }, failed)) failed(); });
  }
  /** Brings the capture page to the Host's latest generation/visibility. While
   * capture is still starting, pause/reset cannot reach the page; they are
   * applied once it has started, so the page never keeps an old generation. */
  #reconcile(record) {
    if (!record.started || this.#sessions.get(record.session.id) !== record) return;
    const id = record.session.id;
    if (record.paused) {
      if (!record.sentPaused && this.capture.pause(id, true, record.pauseGeneration ?? record.streamGeneration)) record.sentPaused = true;
      return;
    }
    if (!record.sentPaused && record.sentGeneration === record.streamGeneration) return;
    const sent = record.sentPaused ? this.capture.pause(id, false, record.streamGeneration) : this.capture.reset(id, record.streamGeneration, record.display.revision);
    if (sent) { record.sentPaused = false; record.sentGeneration = record.streamGeneration; }
  }
  #closeRtcNonce(record, nonce) {
    const isOtherProbe = Boolean(record.activeRtcNonce && record.activeRtcNonce !== nonce);
    record.rtcNonces.delete(nonce);
    const framed = record.rtcFramedNonces?.delete(nonce) === true;
    if (isOtherProbe) return;
    const wasActive = record.activeRtcNonce === nonce;
    if (wasActive) {
      record.activeRtcNonce = undefined;
      // Sound only travels over UDP (#761): losing the active peer stops it.
      if (record.audioDesired || record.audioActive) {
        record.audioRequestSeq++;
        record.audioDesired = false; record.audioActive = false;
        void this.capture.setAudio?.(record.session.id, { enabled: false });
        this.#sharing();
      }
    }
    if ((wasActive || framed || this.#leaseInputChannel === 'dc') && this.input.lease?.sessionId === record.session.id) {
      const released = this.input.releaseHeld();
      this.#leaseInputChannel = undefined;
      if (released && (wasActive || framed)) record.rtcFallbackUntil = this.monotonic() + 2500;
    }
  }
  #capture(message) {
    const record = this.#sessions.get(message.sessionId);
    if (!record) return;
    switch (message.type) {
      case 'rtc-answer':
      case 'rtc-failed':
        if (!record.paused && record.rtcNonces?.has(message.nonce)) {
          if (message.type === 'rtc-failed') {
            // Clear the failed sender in capture before a Hub reset can restart TCP.
            this.capture.rtc?.({ type: 'rtc-close', sessionId: message.sessionId, nonce: message.nonce });
            this.#closeRtcNonce(record, message.nonce);
          }
          this.#emit(message);
        }
        return;
      case 'audio-state': {
        const active = message.active === true && record.audioDesired === true && !record.paused && !!record.activeRtcNonce;
        if (message.active === true && !active) {
          void this.capture.setAudio?.(record.session.id, { enabled: false });
        }
        const wasActiveOrWanted = record.audioActive || record.audioDesired;
        record.audioActive = active;
        if (!active) record.audioDesired = false;
        record.audioSettledSeq = record.audioRequestSeq;
        this.#sharing();
        if (this.#hostRtcAudio && (active || wasActiveOrWanted || message.reason)) {
          this.#emit({
            type: 'audio-state',
            sessionId: record.session.id,
            active,
            ...(record.hubAudioSeq !== undefined ? { seq: record.hubAudioSeq } : {}),
            ...(!active && message.reason ? { reason: message.reason } : {}),
          });
        }
        return;
      }
      case 'rtc-frame': {
        const parsed = screenRtcFrameSchema.safeParse(message);
        if (!parsed.success || record.paused || !record.rtcNonces?.has(message.nonce) || message.streamGeneration !== record.streamGeneration) return;
        (record.rtcFramedNonces ??= new Set()).add(message.nonce);
        const captureMono = this.#captureMono(message);
        record.lastCaptureMs = message.captureMs;
        record.lastCaptureMono = Math.max(record.lastCaptureMono, captureMono);
        record.ledger.set(message.frameSequence, { captureMs: message.captureMs, captureMono, streamGeneration: message.streamGeneration,
          geometryRevision: record.display.revision, displayId: record.display.id, confirmed: false });
        while (record.ledger.size > LEDGER) record.ledger.delete(record.ledger.keys().next().value);
        if (this.#hostRtcH264) {
          this.#emit(parsed.data);
        } else {
          const { type, sessionId, nonce, streamGeneration, frameSequence, rtpTimestamp, captureMs } = parsed.data;
          this.#emit({ type, sessionId, nonce, streamGeneration, frameSequence, rtpTimestamp, captureMs });
        }
        return;
      }
      case 'rtc-input': {
        // Ephemeral input from the DTLS-authenticated WebRTC DataChannel.
        // Enforces the exact same Hub-issued lease, leaseReady marker, single-transport
        // per lease, local-takeover, freshness, geometry, and sequence invariants as TCP
        // control input, plus a bounded rate cap that never drops key/button releases.
        if (record.paused || !(record.activeRtcNonce ? record.activeRtcNonce === message.nonce : record.rtcNonces?.has(message.nonce))) return;
        const parsed = screenInputSchema.safeParse(message.input);
        if (!parsed.success) return;
        const c = parsed.data;
        if (!['move', 'wheel', 'button', 'key', 'text'].includes(c.event.kind)) return;
        if (c.sessionId !== record.session.id || c.generation !== record.session.generation || c.desktopId !== this.desktopId || c.leaseId !== this.#leaseReady) return;
        if (this.#leaseInputChannel && this.#leaseInputChannel !== 'dc') {
          if (c.sequence <= this.input.sequence) { this.log('screen_input_transport_mismatch'); return; }
          // Control-safe TCP -> DC handover: lift held inputs before switching channel.
          if (!this.input.releaseHeld()) return;
        }
        this.#leaseInputChannel = 'dc';
        const isRelease = (c.event.kind === 'key' || c.event.kind === 'button') && !c.event.down;
        if (!isRelease) {
          const nowMono = this.monotonic();
          record.dcRateBudget = Math.min(300, (record.dcRateBudget ?? 300) + Math.max(0, nowMono - (record.dcRateAt ?? nowMono)) * 0.24);
          record.dcRateAt = nowMono;
          if (record.dcRateBudget < 1) { this.log('screen_rtc_input_rate_limited'); return; }
          record.dcRateBudget--;
        }
        if (this.#localTakeover()) return;
        const refused = this.input.apply(c);
        if (refused) this.log(`screen_input_refused:${refused}`);
        return;
      }
      case 'rtc-input-closed': {
        // When a DataChannel closes mid-lease, lift held keys and buttons cleanly
        // (input fence) and hand input back to TCP WITHOUT dropping the control lease.
        if ((record.activeRtcNonce ? record.activeRtcNonce === message.nonce : record.rtcNonces?.has(message.nonce)) && this.input.lease?.sessionId === record.session.id && this.#leaseInputChannel === 'dc') {
          if (this.input.releaseHeld()) this.#leaseInputChannel = 'tcp';
        }
        return;
      }
      case 'stream':
        if (message.stream?.streamGeneration !== record.streamGeneration) return;
        this.#send(record.media, message.stream, record.fail); return;
      case 'started': record.canSeparateCursor = message.canSeparateCursor === true; return;
      case 'cursor-capture':
        if (record.pointer?.leaseId === message.leaseId && this.#leaseReady === message.leaseId) {
          record.pointer.mode = message.separate ? 'separate' : 'embedded';
          this.#syncPointer(record);
        }
        return;
      case 'captured': {
        const captureMono = this.#captureMono(message);
        record.lastCaptureMs = message.captureMs;
        record.lastCaptureMono = Math.max(record.lastCaptureMono, captureMono);
        return;
      }
      case 'frame': {
        if (message.streamGeneration !== record.streamGeneration || record.paused) return;
        if (record.media.readyState !== this.WebSocketClass.OPEN || record.media.bufferedAmount + message.bytes.byteLength > MEDIA_BACKLOG) {
          this.#end(record.session.id, 'screen_congested', true); return;
        }
        const captureMono = this.#captureMono(message);
        record.lastCaptureMs = message.captureMs;
        record.lastCaptureMono = Math.max(record.lastCaptureMono, captureMono);
        record.ledger.set(message.sequence, { captureMs: message.captureMs, captureMono, streamGeneration: message.streamGeneration,
          geometryRevision: message.geometryRevision, displayId: record.display.id, confirmed: false });
        while (record.ledger.size > LEDGER) record.ledger.delete(record.ledger.keys().next().value);
        try { record.media.send(message.bytes, { binary: true }, error => { if (error) record.fail(); }); } catch { record.fail(); }
        return;
      }
      case 'ended': this.#end(record.session.id, LEASE_DENIED.has(message.reason) || message.reason === 'screen_congested' ? message.reason : 'screen_capture_failed', true); return;
      default: return;
    }
  }
  #captureMono(message) {
    const mono = this.monotonic();
    if (Number.isFinite(message?.captureAgeMs) && message.captureAgeMs >= 0) return mono - message.captureAgeMs;
    return mono - Math.max(0, this.wall() - (message?.captureMs ?? this.wall()));
  }
  /** Confirms a viewer-decoded frame only if this service actually sent it in the
   * current generation, it is still fresh, and capture/geometry are healthy. */
  #ack(record, { frameSequence, streamGeneration, heldMs }) {
    const entry = record.ledger.get(frameSequence);
    if (!entry || entry.confirmed || streamGeneration !== record.streamGeneration || entry.streamGeneration !== streamGeneration) return;
    if (frameSequence < SCREEN_RTC_SEQUENCE_START) this.capture.credit(record.session.id, frameSequence, streamGeneration, heldMs);
    const display = this.geometry.find(record.display.id);
    const fresh = this.monotonic() <= entry.captureMono + SCREEN_FRAME_FRESH_MS;
    if (!fresh || !display || display.revision !== entry.geometryRevision) return;
    entry.confirmed = true;
    this.#emit({ type: 'frame-confirmed', sessionId: record.session.id, frameSequence, streamGeneration, captureMs: entry.captureMs });
  }
  #frame(sessionId, sequence, generation) {
    const record = this.#sessions.get(sessionId), entry = record?.ledger.get(sequence);
    if (!entry?.confirmed || entry.streamGeneration !== record.streamGeneration || generation !== undefined && generation !== entry.streamGeneration) return undefined;
    return { captureMs: entry.captureMs, receivedMono: entry.captureMono, displayId: entry.displayId, geometryRevision: entry.geometryRevision };
  }
  #lease(record, c) {
    const deny = reason => this.#emit({ type: 'lease-denied', sessionId: c.sessionId, leaseId: c.leaseId, reason });
    if (!record || record.paused || c.generation !== record.session.generation || !record.session.controlAllowed) return deny('screen_lease_invalid');
    if (this.isUpdating()) return deny('screen_input_denied');
    if (c.streamGeneration !== record.streamGeneration) return deny('screen_frame_stale');
    const renewal = this.input.lease?.leaseId === c.leaseId;
    const result = this.input.grant(c);
    if (!result.ok) return deny(LEASE_DENIED.has(result.reason) ? result.reason : 'screen_lease_invalid');
    if (renewal) { this.#emit({ type: 'lease-ready', sessionId: c.sessionId, leaseId: c.leaseId }); return; }
    // The local-takeover monitor must run before any remote input is posted;
    // without it the person at the Mac could not take over by keyboard.
    try { this.addon.screenMonitorStart(); } catch { this.#releaseInput(TAKEOVER_UNAVAILABLE, 'monitor_start_failed'); return; }
    // Then the crash-recovery marker must be on disk before any input is posted.
    const current = () => this.input.lease?.leaseId === c.leaseId && this.input.lease.sessionId === c.sessionId;
    void this.#monitorReady(current).then(state => {
      if (state === 'ready') return this.#marker();
      if (current()) this.#releaseInput(state === 'takeover' ? 'screen_local_takeover' : TAKEOVER_UNAVAILABLE, state === 'takeover' ? 'monitor_foreign' : 'monitor_ready_failed');
      return false;
    }).then(written => {
      if (!written || !current()) { if (current()) this.#releaseInput('screen_input_denied', 'marker_failed'); return; }
      // Monitor health again after the marker await, immediately before ready.
      if (this.#localTakeover()) return;
      this.#leaseReady = c.leaseId;
      this.#leaseInputChannel = undefined;
      this.#watchTakeover();
      this.#sharing();
      this.#emit({ type: 'lease-ready', sessionId: c.sessionId, leaseId: c.leaseId });
      if (record.localCursor) {
        record.pointer = { leaseId: c.leaseId, mode: record.canSeparateCursor ? 'initial' : 'embedded' };
        this.#syncPointer(record);
      }
    });
  }
  #syncPointer(record) {
    const pointer = record?.pointer;
    if (!pointer || this.#leaseReady !== pointer.leaseId || pointer.mode === 'pending') return;
    let shape = 'embedded';
    if (pointer.mode !== 'embedded') {
      let native;
      try { native = screenPointerShapeSchema.safeParse(this.addon.screenCursorShape()); } catch { /* native cursor unavailable */ }
      if (native?.success) {
        if (pointer.mode === 'initial') {
          pointer.mode = this.capture.cursorCapture(record.session.id, pointer.leaseId, true) ? 'pending' : 'embedded';
        } else shape = native.data;
      } else if (pointer.mode === 'separate') {
        // Restore the captured cursor so custom shapes remain visible.
        pointer.mode = 'pending';
        this.capture.cursorCapture(record.session.id, pointer.leaseId, false);
      }
    }
    if (pointer.lastShape !== shape) {
      pointer.lastShape = shape;
      this.#emit({ type: 'cursor', sessionId: record.session.id, leaseId: pointer.leaseId, shape });
    }
  }
  #releaseInput(reason, source) {
    this.#releaseSource = source;
    try { this.input.release(reason); } finally { this.#releaseSource = undefined; }
  }
  #releaseFor(record, reason, source = 'session_release') { if (this.input.lease?.sessionId === record.session.id) this.#releaseInput(reason, source); }
  #released(lease, reason) {
    const source = this.#releaseSource ?? (this.#hostRelease ? 'host_release' : 'input_lease');
    this.log(`screen_lease_released:${reason}:source=${source}`);
    const record = this.#sessions.get(lease.sessionId);
    if (record?.pointer?.leaseId === lease.leaseId) {
      const restore = ['pending', 'separate'].includes(record.pointer.mode);
      record.pointer = undefined;
      if (restore) this.capture.cursorCapture(record.session.id, lease.leaseId, false);
    }
    clearInterval(this.#takeover); this.#takeover = undefined;
    try { this.addon.screenMonitorStop(); } catch { /* already stopped */ }
    if (this.#leaseReady === lease.leaseId) { this.#leaseReady = undefined; this.#leaseInputChannel = undefined; }
    // Whether input can be posted again depends on how this release went.
    if (this.#journaled) { this.#readyCache = undefined; this.#heldSettled(); this.#settleLater(); }
    void this.#marker();
    this.#sharing();
    if (this.#hostRelease || !this.#sessions.has(lease.sessionId)) return;
    if (reason === 'screen_local_takeover') this.#emit({ type: 'stop', sessionId: lease.sessionId, reason });
    else if (LEASE_DENIED.has(reason)) this.#emit({ type: 'lease-denied', sessionId: lease.sessionId, leaseId: lease.leaseId, reason });
  }
  #end(sessionId, reason, notify) {
    const record = this.#sessions.get(sessionId);
    if (!record) return;
    this.#releaseFor(record, LEASE_DENIED.has(reason) ? reason : 'screen_lease_invalid', 'session_ended');
    this.#sessions.delete(sessionId);
    this.capture?.stop(sessionId);
    if (record.media.readyState <= this.WebSocketClass.OPEN) record.media.close(1000, 'screen_session_ended');
    if (notify) this.#emit({ type: 'stop', sessionId, reason: stopReason(reason) });
    this.#sharing();
  }

  // ---------------- health ----------------
  #tick() {
    const wall = this.wall(), mono = this.monotonic();
    // Lease TTL and frame freshness are tracked on the monotonic clock, so NTP
    // or system wall-clock adjustments never falsely drop an active lease; only
    // a forward jump past SLEEP_WALL_JUMP_MS (a missed sleep) invalidates it.
    const wallShift = this.#clock ? (wall - this.#clock.wall) - (mono - this.#clock.mono) : 0;
    if (Math.abs(wallShift) > CLOCK_JUMP_MS) {
      this.log('screen_clock_adjusted');
    }
    if (wallShift > SLEEP_WALL_JUMP_MS) this.#invalidate('screen_lease_invalid', true, 'wall_clock_jump');
    this.#clock = { wall, mono };
    this.#readyCache = undefined;
    if (this.isUpdating() && this.#sessions.size) { this.stop(undefined, 'screen_service_stopped'); }
    const blocked = this.#ready();
    if (blocked && this.input.lease) this.#releaseInput(blocked, 'target_not_ready');
    if (this.#journaled && blocked === 'screen_locked') this.#lockedOut();
    const lease = this.input.lease, record = lease && this.#sessions.get(lease.sessionId);
    if (record && mono - record.lastCaptureMono > SCREEN_FRAME_FRESH_MS + 500) this.#releaseInput('screen_frame_stale', 'capture_stale');
    if (this.#registered) { try { this.#send(this.#ws, { type: 'status', desktop: this.#desktop() }); } catch (error) { this.log(`screen_status_failed:${error?.message?.slice(0, 64)}`); } }
  }
  #invalidate(reason, forgetFrames = false, source = 'invalidate') {
    this.#releaseInput(reason, source);
    if (forgetFrames) for (const record of this.#sessions.values()) for (const entry of record.ledger.values()) entry.confirmed = false;
  }
  #geometryChanged() {
    for (const record of [...this.#sessions.values()]) {
      const display = this.geometry.find(record.display.id, true);
      if (!display || display.revision !== record.display.revision) this.#end(record.session.id, 'screen_geometry_changed', true);
    }
  }
  #session() {
    try { return this.addon.screenSession(); } catch { return { available: false, onConsole: false, locked: false }; }
  }
  /** On Windows the native layer checks the session again at every single
   * post; this answer, up to 250 ms old, only decides leases and status. */
  #ready() {
    const now = this.monotonic();
    if (this.#readyCache && now - this.#readyCache.at < 250) return this.#readyCache.value;
    const session = this.#session();
    const value = !session.available || !session.onConsole || session.locked || this.#lockedEvent ? 'screen_locked'
      : this.#journaled ? this.#stale || !this.#heldSettled() ? 'screen_input_denied' : null
      : !this.electron.systemPreferences.isTrustedAccessibilityClient(false) ? 'screen_input_denied' : null;
    this.#readyCache = { at: now, value };
    return value;
  }
  /** Windows and Linux X11: the lock screen, a consent prompt, a disconnected
   * session or another desktop/VT has the input. Capture stops here and now. */
  #lockedOut() {
    if (!this.#journaled) return;
    for (const id of [...this.#sessions.keys()]) this.#end(id, 'screen_locked', true);
  }
  /** The person at the Mac moved the pointer away from where remote input
   * left it: stop remote control immediately; regaining it needs a new request. */
  /** Waits (bounded, without blocking main) until the monitor reports its tap
   * is live. Bound to one lease: a superseded wait stops polling so it cannot
   * consume a newer monitor's counts. Counts read here are acted on exactly
   * like during control: foreign input = takeover, a gap = unavailable.
   * Returns 'ready' | 'takeover' | 'unavailable' | 'stale'. */
  async #monitorReady(current, limitMs = 1000) {
    const end = this.monotonic() + limitMs;
    while (this.monotonic() < end) {
      if (!current()) return 'stale';
      let poll; try { poll = this.addon.screenMonitorPoll(); } catch { return 'unavailable'; }
      if (poll.foreign) return 'takeover';
      if (poll.failed || poll.interrupted) return 'unavailable';
      if (poll.alive) return 'ready';
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    return current() ? 'unavailable' : 'stale';
  }
  /** True (and control released) if the person at the target used keyboard or
   * mouse, or the monitor stopped seeing input. Counts only; no key content. */
  #localTakeover() {
    let monitor;
    try { monitor = this.addon.screenMonitorPoll(); } catch { monitor = { alive: false, failed: true, foreign: 0, interrupted: 0 }; }
    if (!monitor.alive || monitor.failed || monitor.interrupted) {
      const detail = !monitor.alive ? 'monitor_dead' : monitor.failed ? 'monitor_failed' : 'monitor_interrupted';
      this.#releaseInput(TAKEOVER_UNAVAILABLE, detail);
      return true;
    }
    if (monitor.foreign) {
      this.#releaseInput('screen_local_takeover', 'monitor_foreign');
      return true;
    }
    return false;
  }
  /** Polls the native HID input monitor (authoritative on macOS and Windows)
   * and syncs separate cursor shapes. While the monitor is healthy and sees
   * zero foreign HID events, cursor position offsets from injection lag, OS
   * pointer acceleration, DPI rounding, or apps programmatically moving the
   * cursor do not falsely fire `screen_local_takeover`. */
  #watchTakeover() {
    if (this.#takeover) return;
    this.#takeover = setInterval(() => {
      if (!this.input.lease || this.#localTakeover()) return;
      this.#syncPointer(this.#sessions.get(this.input.lease.sessionId));
    }, 250);
    this.#takeover.unref?.();
  }

  // ---------------- desktop description ----------------
  #desktop() {
    const session = this.#session();
    const locked = !session.available || !session.onConsole || session.locked || this.#lockedEvent;
    if (this.#journaled) {
      // `accessibility` is the wire's name for "input can be posted now".
      return screenDesktopSchema.parse({ desktopId: this.desktopId, instanceId: this.instanceId, loginSession: this.#login(session), platform: this.target,
        capture: locked ? 'unavailable' : 'granted', accessibility: this.#ready() === null, locked, displays: this.geometry.displays() });
    }
    const login = session.unique ? `cgs-${session.unique}` : Number.isSafeInteger(session.audit) ? `asid-${session.audit}` : 'unknown';
    return screenDesktopSchema.parse({ desktopId: this.desktopId, instanceId: this.instanceId, loginSession: login, platform: 'macos',
      capture: captureState(this.electron.systemPreferences.getMediaAccessStatus('screen')),
      accessibility: this.electron.systemPreferences.isTrustedAccessibilityClient(false),
      locked, displays: this.geometry.displays() });
  }
  async #desktopId() {
    const file = path.join(this.stateDir, 'screen-desktop.json');
    try {
      const value = JSON.parse(await readFile(file, 'utf8'));
      if (value?.format === 1 && typeof value.desktopId === 'string' && ID.test(value.desktopId)) return value.desktopId;
    } catch (error) { if (error?.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error; }
    const desktopId = `desktop-${randomUUID()}`;
    await mkdir(this.stateDir, { recursive: true });
    const temporary = `${file}.${process.pid}.tmp`;
    await writeFile(temporary, JSON.stringify({ format: 1, desktopId }), { mode: 0o600 });
    await rename(temporary, file);
    return desktopId;
  }
  /** Present only while a control lease is live. Found at startup it means the
   * App died mid-control: lift modifiers and buttons once. Writes and removals
   * are serialized and always converge on the current lease state, so a late
   * removal can never delete a newer lease's marker. Resolves true if the file
   * now matches an active lease.
   * On Windows the marker is removed only once Windows has taken every
   * release: while a dead process's record or a refused release is
   * outstanding, the file stays. */
  #markers = Promise.resolve();
  #marker() {
    const file = path.join(this.stateDir, 'screen-control.active');
    const run = this.#markers.then(async () => {
      const active = !!this.input.lease;
      try {
        // Windows and Linux X11 also name the login session: a later start can tell that the session the keys were pressed in is gone.
        if (active) { await mkdir(this.stateDir, { recursive: true }); await writeFile(file, this.#journaled ? `${this.wall()} ${this.#login()}` : String(this.wall()), { mode: 0o600 }); this.#markerOnDisk = true; }
        else if (this.#journaled && (this.#stale || !this.#heldSettled())) return false;
        else { await rm(file, { force: true }); this.#markerOnDisk = false; }
        return active;
      } catch { return false; }
    });
    this.#markers = run.catch(() => false);
    return run;
  }
  async #recoverStaleInput() {
    const file = path.join(this.stateDir, 'screen-control.active');
    if (this.#journaled) return this.#recoverStaleWindows(file);
    try { await readFile(file); } catch { return; }
    try { this.addon.screenReleaseStale(); } catch { /* reported by status */ }
    await rm(file, { force: true }).catch(() => {});
  }

  // ---------------- Windows & Linux X11: what remote control may have left down ----------------
  // See screen-held-journal.mjs for the record itself. In short: a key or
  // button is on disk before it is pressed and off it once the OS has taken
  // its up, so after a crash exactly what remote control held is a candidate
  // for lifting, and nothing else on the keyboard or mouse is ever examined.
  //
  // What is not covered. (1) Between the OS taking an up and its line being
  // written, the record still names that input; a crash in that instant leaves
  // one candidate too many. (2) Typed text presses Unicode keys (VK_PACKET on
  // Windows, scratch keycodes on X11) that are not recorded. The native layer
  // lifts what a half-taken text call pressed before it reports the failure.
  // (3) Whoever physically holds a recorded key at the moment of recovery has
  // it lifted once: neither OS says who is holding a key.
  /** The login session's bounded name, or 'unknown' while it cannot be read. */
  #login(session = this.#session()) { return session.unique ? `${this.target === 'linux' ? 'x11' : 'wts'}-${session.unique}` : 'unknown'; }
  /** True when nothing this process pressed is still down. A release the OS
   * refused is tried again here; the record on disk is removed only after
   * everything is released and no lease is live. */
  #heldSettled() {
    if (!this.#journaled) return true;
    if (this.input?.lease) return true;
    // The file on disk is then the dead process's record: only #retireStale removes it.
    if (this.#stale) return false;
    try {
      if (this.addon.screenReleasePending() > 0) { this.addon.screenReleaseAll(); if (this.addon.screenReleasePending() > 0) return false; }
      // A removal that failed once (a sharing violation) is retried here, not
      // left behind: a leftover file would refuse the next lease's first press.
      if (this.#journal.pending) this.#journal.clear();
      return true;
    } catch { return false; }
  }
  /** Startup: what the last process left. No record under a marker means that
   * lease never pressed anything. A record that cannot be read means nothing
   * is known: nothing is lifted and nothing is cleared, and control stays off. */
  async #recoverStaleWindows(marker) {
    let markerLogin, markerFound = true;
    try { markerLogin = /^\d{1,16} ([A-Za-z0-9_-]{1,128})$/.exec(await readFile(marker, 'utf8'))?.[1]; } catch (error) { if (error?.code !== 'ENOENT') throw error; markerFound = false; }
    const record = readHeldJournal(this.#journal.file);
    if (!markerFound && record.state === 'missing') return;
    if (record.state === 'corrupt') this.log('screen_stale_record_invalid');
    this.#stale = record.state === 'missing' ? { keys: [], buttons: [] }
      : { keys: record.keys ?? [], buttons: record.buttons ?? [], login: record.login ?? markerLogin, unreadable: record.state === 'corrupt' };
    if (!await this.#retireStale()) this.#settleLater();
  }
  /** Once a second, with or without a Host: finishes what is outstanding (a
   * recovery the OS has not taken, a release it refused, the marker of
   * either) and stops by itself when nothing is. A held key must not wait for
   * a Host connection to come back. */
  #settleLater() {
    if (!this.#journaled || this.#settling || this.#disposed) return;
    this.#settling = setInterval(() => {
      this.#readyCache = undefined;
      if (this.#stale) { void this.#retireStale(); return; }
      if (this.input.lease || !this.#heldSettled()) return;
      if (this.#markerOnDisk) { void this.#marker(); return; }
      clearInterval(this.#settling); this.#settling = undefined;
    }, 1000);
    this.#settling.unref?.();
  }
  /** Settles what the dead process left, then removes its record and marker;
   * until then no lease is granted. Retried from the health tick, one attempt
   * at a time. If this is a different login session than the one the inputs
   * were pressed in, they cannot be down any more and nothing is lifted. An
   * unreadable record from this same session (or from an unknown one) is
   * never settled here: it stays, and so does the refusal to be controlled. */
  #retireStale() {
    if (!this.#stale) return Promise.resolve(true);
    return this.#retiring ??= (async () => {
      const { keys, buttons, login, unreadable } = this.#stale, now = this.#login();
      const otherLogin = !!login && login !== 'unknown' && now !== 'unknown' && login !== now;
      try {
        if (!otherLogin) {
          if (unreadable) return false;
          if (keys.length || buttons.length) this.addon.screenReleaseCandidates(keys, buttons);
        }
        await rm(this.#journal.file, { force: true });
        await rm(path.join(this.stateDir, 'screen-control.active'), { force: true });
      } catch { return false; }
      this.#stale = undefined; this.#readyCache = undefined;
      return true;
    })().finally(() => { this.#retiring = undefined; });
  }
  #native() {
    const addon = () => this.addon;
    return {
      mouse: (action, button, x, y, clicks, flags) => addon().screenMouse(action, button, x, y, clicks, flags),
      physicalButton: button => addon().screenPhysicalButton(button),
      scroll: (x, y, wheel1, wheel2, flags) => addon().screenScroll(x, y, wheel1, wheel2, flags),
      key: (keycode, down, flags, { modifier, repeat }) => addon().screenKey(keycode, down, flags, modifier, repeat),
      text: text => addon().screenText(text),
      location: () => addon().screenCursor(),
      releaseAll: () => addon().screenReleaseAll(),
    };
  }
  #sharing() {
    try { this.onSharing([...this.#sessions.values()].map(r => ({ id: r.session.id, deviceName: r.session.deviceName, displayId: r.display.id, nativeId: r.display.nativeId,
      controlling: this.input.lease?.sessionId === r.session.id, audio: r.audioActive === true }))); } catch { /* presentation only */ }
  }
}
