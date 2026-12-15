import type { RelayCertAlert } from "../../src/client-protocol/relay-cert-alerts.js";

/** The Host derives each alert ID from its route, incident and severity.
 * Keep only dismissed IDs in this device's pairing, never certificate details. */
export class RelayCertDismissals {
  private readonly ids = new Set<string>();

  constructor(private readonly storageKey?: string) {
    if (!storageKey) return;
    try {
      const raw = globalThis.localStorage?.getItem(storageKey);
      if (!raw) return;
      const values: unknown = JSON.parse(raw);
      if (!Array.isArray(values)) return;
      for (const id of values.slice(0, 16)) {
        if (typeof id === "string" && id.length <= 128) this.ids.add(id);
      }
    } catch { /* Storage may be disabled. Keep in-memory dismissals. */ }
  }

  dismiss(id: string): void {
    this.ids.add(id);
    this.save();
  }

  visible(alerts: RelayCertAlert[]): RelayCertAlert[] {
    // Only an authoritative Host snapshot can retire a dismissal. A reconnect
    // clears the local view temporarily, but does not resolve the incident.
    const before = this.ids.size;
    for (const id of this.ids) {
      if (!alerts.some(alert => alert.id === id)) this.ids.delete(id);
    }
    if (before !== this.ids.size) this.save();
    return alerts.filter(alert => !this.ids.has(alert.id));
  }

  private save(): void {
    if (!this.storageKey) return;
    try {
      if (this.ids.size) globalThis.localStorage?.setItem(this.storageKey, JSON.stringify([...this.ids]));
      else globalThis.localStorage?.removeItem(this.storageKey);
    } catch { /* Keep this connection usable without persistent storage. */ }
  }
}
