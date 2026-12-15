// One pool per desktop renderer, shared by the workspaces of all visited Hosts.
// A checkpoint belongs to one live tab. Never put it in the device-wide plugin store.
export const PANEL_LIMIT = 5;
export const PANEL_IDLE_MS = 10 * 60_000;
const MAX_STATE = 64 * 1024;
const MAX_SAVED = 2 * 1024 * 1024;

export class PanelSlot {
  live = false;
  visible = false;
  hiddenAt = 0;
  checkpoint?: string;
  restore?: string;
  label = "";
  close = () => {};
}

export class PluginPanelPool {
  private slots = new Set<PanelSlot>();
  private listeners = new Set<() => void>();
  private revision = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private pressureTimer?: ReturnType<typeof setInterval>;
  constructor(private readonly underPressure?: () => Promise<boolean>) {}

  subscribe = (listen: () => void) => {
    this.listeners.add(listen);
    return () => { this.listeners.delete(listen); };
  };
  snapshot = () => this.revision;

  show(slot: PanelSlot, visible: boolean) {
    if (this.slots.has(slot) && slot.visible === visible) return;
    this.slots.add(slot);
    slot.visible = visible;
    slot.hiddenAt = visible ? 0 : Date.now();
    slot.checkpoint = undefined;
    this.balance();
  }

  remove(slot: PanelSlot) {
    if (!this.slots.delete(slot)) return;
    this.balance();
  }

  // The guest promises its state is stable until it becomes visible again.
  // Refusal, an invalid state or an exhausted budget always preserves the guest.
  offer(slot: PanelSlot, value: unknown) {
    if (!this.slots.has(slot) || !slot.live || slot.visible) return;
    slot.checkpoint = undefined;
    if (typeof value === "string" && value.length <= MAX_STATE) {
      const reserved = [...this.slots].reduce((sum, other) =>
        sum + (other.restore?.length ?? 0) + (other.checkpoint?.length ?? 0), 0);
      if (reserved + value.length <= MAX_SAVED) slot.checkpoint = value;
    }
    this.balance();
  }

  background() {
    return [...this.slots].filter(slot => slot.live && !slot.visible).sort((a, b) => a.hiddenAt - b.hiddenAt);
  }

  closeHidden(slot: PanelSlot) {
    if (this.slots.has(slot) && slot.live && !slot.visible) slot.close();
  }

  private balance(pressure = false) {
    clearTimeout(this.timer);
    const hidden = this.background();
    const now = Date.now();
    let count = [...this.slots].filter(slot => slot.live).length;
    const waiting = [...this.slots].filter(slot => slot.visible && !slot.live);
    let next = Infinity;
    for (const slot of hidden) {
      if (slot.checkpoint === undefined) continue;
      const expires = slot.hiddenAt + PANEL_IDLE_MS;
      if (!pressure && expires > now && count + waiting.length <= PANEL_LIMIT) {
        next = Math.min(next, expires);
        continue;
      }
      slot.restore = slot.checkpoint;
      slot.checkpoint = undefined;
      slot.live = false;
      count--;
    }
    for (const slot of waiting) {
      if (count >= PANEL_LIMIT) break;
      slot.live = true;
      count++;
    }
    if (Number.isFinite(next)) this.timer = setTimeout(() => this.balance(), Math.max(1, next - now));
    if (this.underPressure && Number.isFinite(next)) {
      this.pressureTimer ??= setInterval(() => {
        void this.underPressure!().then(low => { if (low) this.balance(true); }).catch(() => {});
      }, 60_000);
    } else {
      clearInterval(this.pressureTimer);
      this.pressureTimer = undefined;
    }
    this.revision++;
    for (const listen of this.listeners) listen();
  }
}
