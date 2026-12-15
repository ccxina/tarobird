import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { resolveElectronLocale, pickElectronCopy } from './locale.mjs';

/** What Quit does with this computer's App-managed local Host (#814). */
export const QUIT_HOST_CHOICES = Object.freeze(['ask', 'app', 'stop']);
export const QUIT_HOST_COMMANDS = Object.freeze(['desktop_quit_host_get', 'desktop_quit_host_set', 'desktop_quit_host_launch']);
// Fixed main-to-renderer question, the same pattern as design-quit: the App
// document answers with the Hub's own count of Bots that have a turn running.
export const QUIT_HOST_STATUS_EVENT = 'tarobot:quit-host-status';
export const QUIT_HOST_STATUS_SCRIPT = `(async () => {
  const detail = { pending: [] };
  window.dispatchEvent(new CustomEvent('${QUIT_HOST_STATUS_EVENT}', { detail }));
  const values = await Promise.all(detail.pending);
  const value = values.find(value => Number.isSafeInteger(value) && value >= 0);
  return value === undefined ? null : value;
})()`;

const empty = z.object({}).strict();
const choiceSchema = z.object({ choice: z.enum(QUIT_HOST_CHOICES) }).strict();
const storedSchema = z.object({ version: z.literal(1), choice: z.enum(QUIT_HOST_CHOICES).optional(), startHostOnLaunch: z.literal(true).optional() }).strip();

const timeout = (promise, ms, fallback) => {
  let timer;
  return Promise.race([Promise.resolve(promise), new Promise(resolve => { timer = setTimeout(() => resolve(fallback), ms); timer.unref?.(); })])
    .finally(() => clearTimeout(timer));
};

/** Bounded: a busy, crashed or hidden App document answers "unknown" (null). */
export async function queryWorkingBots(contents, { timeoutMs = 1500 } = {}) {
  if (!contents || contents.isDestroyed?.() || contents.isCrashed?.()) return undefined;
  try {
    const value = await timeout(contents.executeJavaScript(QUIT_HOST_STATUS_SCRIPT), timeoutMs, null);
    return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  } catch { return undefined; }
}

/** A Host this App may stop at Quit: running, and not launched by an OS
 * service manager (those report a `supervisor`; the CLI owns them). */
export function appManagedHostRunning(status) {
  return !!status && typeof status === 'object' && status.available !== false && status.running === true
    && !(typeof status.supervisor === 'string' && status.supervisor);
}

export function quitHostPromptCopy(locale, workingBots) {
  const count = Number.isSafeInteger(workingBots) && workingBots > 0 ? workingBots : workingBots === 0 ? 0 : undefined;
  const detail = count ? pickElectronCopy(locale, {
    zh: `${count} 个 Bot 正在工作。只退出 App 时，Bot 继续工作，手机仍可连接这台电脑。停止主机会中断这 ${count} 个任务。`,
    en: `${count === 1 ? '1 Bot is' : `${count} Bots are`} working. If you quit only the App, Bots keep working and phones can still connect to this computer. Stopping the host interrupts ${count === 1 ? 'this task' : `these ${count} tasks`}.`,
    ja: `${count} 個の Bot が作業中です。アプリだけを終了すると、Bot は作業を続け、スマートフォンからもこのコンピューターに接続できます。ホストを停止すると、この ${count} 件のタスクは中断されます。`,
  }) : count === 0 ? pickElectronCopy(locale, {
    zh: '只退出 App 时，Bot 继续工作，手机仍可连接这台电脑。',
    en: 'If you quit only the App, Bots keep working and phones can still connect to this computer.',
    ja: 'アプリだけを終了すると、Bot は作業を続け、スマートフォンからもこのコンピューターに接続できます。',
  }) : pickElectronCopy(locale, {
    // The count could not be read: do not claim that nothing is running.
    zh: '只退出 App 时，Bot 继续工作，手机仍可连接这台电脑。停止主机会中断正在进行的任务。',
    en: 'If you quit only the App, Bots keep working and phones can still connect to this computer. Stopping the host interrupts any running tasks.',
    ja: 'アプリだけを終了すると、Bot は作業を続け、スマートフォンからもこのコンピューターに接続できます。ホストを停止すると、実行中のタスクは中断されます。',
  });
  return {
    message: pickElectronCopy(locale, {
      zh: '本机主机还在后台运行，要一起停止吗？',
      en: 'The local host is still running in the background. Stop it too?',
      ja: 'このコンピューターのホストはバックグラウンドで実行中です。一緒に停止しますか？',
    }),
    detail,
    checkboxLabel: pickElectronCopy(locale, { zh: '记住我的选择，不再询问', en: "Remember my choice and don't ask again", ja: '選択を記憶して、次回から確認しない' }),
    buttons: pickElectronCopy(locale, {
      zh: ['只退出 App', '退出并停止主机', '取消'],
      en: ['Quit App Only', 'Quit and Stop Host', 'Cancel'],
      ja: ['アプリだけ終了', '終了してホストを停止', 'キャンセル'],
    }),
  };
}

/** The remembered Quit choice and the one-shot "start the Host on next
 * launch" marker live in this App's profile, next to its other desktop state.
 * Only a stop chosen at Quit writes the marker; the Devices & network stop
 * button keeps the explicit "stays stopped until started" behaviour (#63). */
export class DesktopQuitHost {
  constructor({ profile, app, dialog, platform = process.platform, host, workingBots = async () => undefined, statusTimeoutMs = 8000 } = {}) {
    this.file = profile ? path.join(profile, 'quit-host.json') : undefined;
    this.app = app; this.dialog = dialog; this.platform = platform; this.host = host; this.workingBots = workingBots;
    this.statusTimeoutMs = statusTimeoutMs;
    this.mutations = Promise.resolve();
  }
  #mutate(work) { const result = this.mutations.then(work); this.mutations = result.catch(() => {}); return result; }
  async #read() {
    if (!this.file) return { version: 1 };
    let raw;
    try { raw = await readFile(this.file, 'utf8'); } catch (error) { if (error?.code === 'ENOENT') return { version: 1 }; throw error; }
    try { const parsed = storedSchema.safeParse(JSON.parse(raw)); return parsed.success ? parsed.data : { version: 1 }; }
    catch { return { version: 1 }; }
  }
  async #write(value) {
    if (!this.file) throw new Error('quit_host_storage_unavailable');
    const next = { version: 1, ...(value.choice && value.choice !== 'ask' ? { choice: value.choice } : {}), ...(value.startHostOnLaunch ? { startHostOnLaunch: true } : {}) };
    if (!next.choice && !next.startHostOnLaunch) { await rm(this.file, { force: true }); return; }
    await mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const temp = `${this.file}.${randomUUID()}.tmp`;
    try { await writeFile(temp, JSON.stringify(next) + '\n', { mode: 0o600, flag: 'wx' }); await rename(temp, this.file); }
    finally { await rm(temp, { force: true }).catch(() => {}); }
  }
  async choice() { await this.mutations; return (await this.#read()).choice ?? 'ask'; }
  setChoice(choice) {
    if (!QUIT_HOST_CHOICES.includes(choice)) return Promise.reject(new Error('invalid_quit_host_choice'));
    return this.#mutate(async () => this.#write({ ...await this.#read(), choice }));
  }
  markStartOnLaunch() { return this.#mutate(async () => this.#write({ ...await this.#read(), startHostOnLaunch: true })); }
  /** Read-and-clear: true exactly once after "Quit and stop Host". */
  takeStartOnLaunch() {
    return this.#mutate(async () => {
      const current = await this.#read();
      if (!current.startHostOnLaunch) return false;
      await this.#write({ ...current, startHostOnLaunch: false });
      return true;
    });
  }
  async request(command, input) {
    if (command === 'desktop_quit_host_get') { if (!empty.safeParse(input).success) throw new Error('invalid_desktop_args'); return { choice: await this.choice() }; }
    if (command === 'desktop_quit_host_set') {
      const checked = choiceSchema.safeParse(input);
      if (!checked.success) throw new Error('invalid_desktop_args');
      await this.setChoice(checked.data.choice); return null;
    }
    if (command === 'desktop_quit_host_launch') { if (!empty.safeParse(input).success) throw new Error('invalid_desktop_args'); return { startHost: await this.takeStartOnLaunch() }; }
    throw new Error('unknown_desktop_command');
  }
  /** Visible windows get a sheet/owned dialog; a hidden (tray) App gets a
   * free-standing one, brought to the front on macOS. */
  #parent(window) {
    try { if (window && !window.isDestroyed() && window.isVisible() && !window.isMinimized()) return window; } catch {}
    if (this.platform === 'darwin') { try { this.app?.focus?.({ steal: true }); } catch {} }
    return undefined;
  }
  #show(window, options) { const parent = this.#parent(window); return parent ? this.dialog.showMessageBox(parent, options) : this.dialog.showMessageBox(options); }
  /** 'app' | 'stop' | 'cancel'. An unreadable status or preference never
   * blocks quitting: it behaves as today ("Quit App only"). */
  async decide(window) {
    let choice;
    try { choice = await this.choice(); } catch { choice = 'ask'; }
    if (choice === 'app') return 'app';
    const working = choice === 'ask' ? Promise.resolve().then(() => this.workingBots()).catch(() => undefined) : undefined;
    let status;
    try { status = await timeout(Promise.resolve().then(() => this.host.status()), this.statusTimeoutMs, undefined); } catch { status = undefined; }
    if (!appManagedHostRunning(status)) return 'app';
    if (choice === 'stop') return 'stop';
    const copy = quitHostPromptCopy(resolveElectronLocale({ app: this.app }), await working);
    const { response, checkboxChecked } = await this.#show(window, { type: 'question', title: 'TaroBird', message: copy.message, detail: copy.detail,
      checkboxLabel: copy.checkboxLabel, checkboxChecked: false, buttons: copy.buttons, defaultId: 0, cancelId: 2, noLink: true });
    if (response !== 0 && response !== 1) return 'cancel';
    const decision = response === 1 ? 'stop' : 'app';
    if (checkboxChecked) await this.setChoice(decision).catch(() => {});
    return decision;
  }
  /** Explicit native `desktop_host` stop, the same path as `tarobot stop`.
   * true only after the Host confirmed it is no longer running. */
  async stop(window) {
    try {
      const result = await this.host.stop();
      if (!result || typeof result !== 'object' || result.running !== false) throw new Error('desktop_host_stop_unconfirmed');
    } catch {
      const locale = resolveElectronLocale({ app: this.app });
      await this.#show(window, { type: 'error', title: 'TaroBird',
        message: pickElectronCopy(locale, { zh: '未能停止本机主机', en: "Couldn't stop the local host", ja: 'このコンピューターのホストを停止できませんでした' }),
        detail: pickElectronCopy(locale, {
          zh: 'TaroBird 没有退出，本机主机可能仍在运行。请稍后再试。',
          en: "TaroBird didn't quit, and the local host may still be running. Try again later.",
          ja: 'TaroBird は終了していません。ホストはまだ実行中の可能性があります。しばらくしてからもう一度お試しください。',
        }) }).catch(() => {});
      return false;
    }
    // The Host is already stopped; a lost marker only means the next launch
    // shows "Start local host" instead of starting it.
    await this.markStartOnLaunch().catch(() => {});
    return true;
  }
}
