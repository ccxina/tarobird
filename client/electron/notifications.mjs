import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import os from 'node:os';
import { z } from 'zod';
const empty = z.object({}).strict(), id = z.string().max(128), host = z.string().regex(/^hub_[0-9a-f]{64}$/);
// Same identity the installer stamps (windows_identity.rs STUB_CLSID, windows_payload.rs APP_ID).
export const WINDOWS_APP_ID = 'com.tarobot.client';
export const WINDOWS_TOAST_ACTIVATOR = '{5E8C5C51-D485-4C46-B76A-02547BCD6776}';
const routeId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const notice = z.object({
  id, hostId: host, title: z.literal('TaroCub'), body: z.string().max(200),
  kind: z.enum(['answer', 'action', 'error']), at: z.number().int().nonnegative(),
});
const messageNotice = notice.extend({ conversationId: id, messageId: id }).strict();
const teamworkNotice = notice.extend({
  id: routeId,
  teamwork: z.object({ ownerId: routeId, workflowId: routeId, runId: routeId, nodeId: routeId.optional() }).strict(),
}).strict();
const schemas = {
  desktop_notifications_supported: empty, desktop_notification_context: empty, desktop_notification_peek: empty,
  // `confirmation`: localized body of the one Windows registration toast. Only
  // an explicit request may carry it; a read never shows or writes anything.
  desktop_notification_permission: z.object({ request: z.boolean(), confirmation: z.object({ body: z.string().min(1).max(200) }).strict().optional() }).strict()
    .refine(args => args.request || !args.confirmation),
  desktop_notification_ack: z.object({ id }).strict(),
  desktop_notification_clear: z.object({ documentId: id, hostId: host.optional() }).strict(),
  desktop_notification_show: z.object({ documentId: id, notice: z.union([messageNotice, teamworkNotice]) }).strict(),
  // Windows only. Path-free native status for support; adds the OS version only.
  desktop_notification_diagnostics: empty,
  // Windows only, after the user clicked "Create shortcut and turn on" (e.g. a
  // `/NS` install). Never called at startup or from a read.
  desktop_notification_shortcut: empty,
};
export const NOTIFICATION_COMMANDS = Object.freeze(Object.keys(schemas));
export class DesktopNotifications {
  #macAuthorization;
  #linuxDocumentId = randomUUID();
  #linuxPendingAction = null;
  #linuxActive = new Set();
  constructor(window, addon, emit, { platform = process.platform, shell, execPath = process.execPath, release = os.release, exists = existsSync, Notification, icon } = {}) {
    this.window = window; this.addon = addon; this.emit = emit;
    this.platform = platform; this.shell = shell; this.execPath = execPath; this.release = release; this.exists = exists;
    // Only use Electron.Notification on Linux (Freedesktop D-Bus); macOS and
    // Windows keep their native Rust notification backends untouched.
    this.Notification = platform === 'linux' ? Notification : undefined;
    this.icon = icon;
    if (this.platform === 'linux' || !addon) return;
    addon.initializeNotifications();
    this.timer = setInterval(() => {
      if (window.isDestroyed() || !addon.notificationActivity()) return;
      if (window.isMinimized()) window.restore();
      window.show(); window.focus();
      emit('tarocub-notification-action', null);
    }, 250);
    this.timer.unref();
  }
  #linuxSupported() {
    try { return Boolean(this.Notification?.isSupported?.()); } catch { return false; }
  }
  #linuxRequest(command, args) {
    switch (command) {
      case 'desktop_notifications_supported': return this.#linuxSupported();
      case 'desktop_notification_context': return this.#linuxDocumentId;
      case 'desktop_notification_permission': return this.#linuxSupported() ? 'granted' : 'denied';
      case 'desktop_notification_peek': {
        if (!this.#linuxPendingAction) return null;
        return {
          id: this.#linuxPendingAction.id,
          ageMs: Math.max(0, Date.now() - this.#linuxPendingAction.at),
          target: this.#linuxPendingAction.target,
        };
      }
      case 'desktop_notification_ack': {
        if (this.#linuxPendingAction?.id === args.id) this.#linuxPendingAction = null;
        return null;
      }
      case 'desktop_notification_clear': {
        if (args.documentId !== this.#linuxDocumentId) return null;
        for (const entry of [...this.#linuxActive]) {
          if (!args.hostId || entry.hostId === args.hostId) {
            try { entry.instance.close?.(); } catch { /* ignore */ }
            this.#linuxActive.delete(entry);
          }
        }
        if (this.#linuxPendingAction && (!args.hostId || this.#linuxPendingAction.target.hostId === args.hostId)) {
          this.#linuxPendingAction = null;
        }
        return null;
      }
      case 'desktop_notification_show': {
        if (!this.#linuxSupported()) throw new Error('native_notification_unavailable');
        if (args.documentId !== this.#linuxDocumentId) return null;
        const notice = args.notice;
        const instance = new this.Notification({
          title: 'TaroBird',
          body: notice.body,
          ...(this.icon ? { icon: this.icon } : {}),
        });
        const entry = { hostId: notice.hostId, instance };
        this.#linuxActive.add(entry);
        const cleanup = () => { this.#linuxActive.delete(entry); };
        instance.on?.('close', cleanup);
        instance.on?.('failed', cleanup);
        instance.on?.('click', () => {
          cleanup();
          this.#linuxPendingAction = {
            id: randomUUID(),
            at: Date.now(),
            target: 'teamwork' in notice
              ? { hostId: notice.hostId, teamwork: notice.teamwork }
              : { hostId: notice.hostId, conversationId: notice.conversationId, messageId: notice.messageId },
          };
          if (!this.window.isDestroyed()) {
            if (this.window.isMinimized()) this.window.restore();
            this.window.show();
            this.window.focus();
            this.emit('tarocub-notification-action', null);
          }
        });
        instance.show();
        return null;
      }
      case 'desktop_notification_diagnostics':
      case 'desktop_notification_shortcut':
        throw new Error('native_notification_unavailable');
      default:
        throw new Error('unknown_notification_command');
    }
  }
  async request(command, input) {
    const parsed = schemas[command]?.safeParse(input);
    if (!parsed?.success) throw new Error('invalid_notification');
    const args = parsed.data;
    if (this.platform === 'linux') return this.#linuxRequest(command, args);
    const addon = this.addon;
    if (!addon) throw new Error('native_notification_unavailable');
    switch (command) {
      case 'desktop_notifications_supported': return true;
      case 'desktop_notification_context': return addon.notificationContext();
      case 'desktop_notification_permission': {
        const permission = () => args.confirmation ? addon.notificationPermission(args.request, args.confirmation.body) : addon.notificationPermission(args.request);
        // A renderer timeout or reload can leave the same OS prompt pending.
        // Read-only calls must still query the current system permission.
        if (this.platform === 'darwin' && args.request) return this.#macAuthorization ??= permission().finally(() => { this.#macAuthorization = undefined; });
        return permission();
      }
      case 'desktop_notification_peek': return JSON.parse(addon.notificationPeek());
      case 'desktop_notification_ack': addon.notificationAck(args.id); return null;
      case 'desktop_notification_clear': return addon.notificationClear(args.hostId ?? null, args.documentId);
      case 'desktop_notification_show': return addon.notificationShow(JSON.stringify(args.notice), args.documentId);
      case 'desktop_notification_diagnostics': {
        if (this.platform !== 'win32') throw new Error('native_notification_unavailable');
        const value = JSON.parse(addon.notificationDiagnostics());
        return { ...value, os: String(this.release()).slice(0, 32) };
      }
      case 'desktop_notification_shortcut': {
        if (this.platform !== 'win32' || !this.shell?.writeShortcutLink) throw new Error('native_notification_unavailable');
        // Native chooses the location (Programs\TaroBird.lnk). An existing file
        // is never overwritten: native adoption verifies it targets this App.
        const link = addon.notificationShortcutPath();
        if (!this.exists(link) && !this.shell.writeShortcutLink(link, 'create', { target: this.execPath, appUserModelId: WINDOWS_APP_ID, toastActivatorClsid: WINDOWS_TOAST_ACTIVATOR })) {
          throw new Error('native_notification_registration_failed');
        }
        await addon.notificationAdoptShortcut();
        return null;
      }
      default: throw new Error('unknown_notification_command');
    }
  }
  retire() {
    if (this.platform === 'linux') {
      this.#linuxDocumentId = randomUUID();
      return;
    }
    this.addon?.retireNotifications();
  }
  dispose() {
    clearInterval(this.timer);
    if (this.platform === 'linux') {
      for (const entry of [...this.#linuxActive]) {
        try { entry.instance.close?.(); } catch { /* ignore */ }
      }
      this.#linuxActive.clear();
    }
    this.retire();
  }
}
