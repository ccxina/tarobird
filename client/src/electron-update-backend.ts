import { electronBridge, type DesktopEvent } from "./desktop-bridge.js";
import type { UpdateBackend, UpdateEvent, UpdateInfo, UpdateOffer } from "./update-controller.js";

/** Must match `UPDATE_EVENT` in electron/updater.mjs. */
export const ELECTRON_UPDATE_EVENT = "github-update-progress";
const events = new Set(["Started", "Progress", "Finished", "WaitingForHost", "Installing", "RestartingHost"]);

type Bridge = Pick<ReturnType<typeof electronBridge>, "invoke" | "on">;
interface RawOffer { offerId: string; version: string; body?: string; staged?: boolean; noticeOnly?: boolean; releaseUrl?: string }
interface RawInfo extends Omit<UpdateInfo, "stagedOffer"> { staged?: RawOffer }
interface Progress { offerId: string; event: UpdateEvent }
function progress(value: unknown): value is Progress {
  if (typeof value !== "object" || value === null) return false;
  const { offerId, event } = value as Partial<Progress>;
  return typeof offerId === "string" && typeof event === "object" && event !== null && events.has((event as { event?: string }).event ?? "");
}

/** Electron main relays a native updater that owns credentials, downloads and
 * bundle replacement. GitHub and public releases use the same commands; the
 * renderer only ever holds opaque offer IDs. On Linux (Phase 1), offers are
 * notice-only and never expose download/install actions. */
export function createElectronUpdateBackend(bridge: () => Bridge = electronBridge): UpdateBackend {
  const wrapOffer = (offer: RawOffer): UpdateOffer => {
    if (offer.noticeOnly) {
      return {
        version: offer.version,
        body: offer.body,
        noticeOnly: true,
        releaseUrl: offer.releaseUrl,
        close: async () => { await bridge().invoke("github_update_close", { offerId: offer.offerId }); },
      };
    }
    const runWithProgress = async (command: "github_update_download" | "github_update_install", receive: (event: UpdateEvent) => void) => {
      const native = bridge();
      const stop = native.on(ELECTRON_UPDATE_EVENT as DesktopEvent, payload => {
        if (progress(payload) && payload.offerId === offer.offerId) receive(payload.event);
      });
      try { await native.invoke(command, { offerId: offer.offerId }); }
      finally { stop(); }
    };
    return {
      version: offer.version,
      body: offer.body,
      staged: Boolean(offer.staged),
      close: async () => { await bridge().invoke("github_update_close", { offerId: offer.offerId }); },
      download: receive => runWithProgress("github_update_download", receive),
      downloadAndInstall: receive => runWithProgress("github_update_install", receive),
    };
  };
  return {
    async info() {
      const raw = await bridge().invoke<RawInfo>("github_update_info");
      const { staged, ...rest } = raw;
      return { ...rest, ...(staged ? { stagedOffer: wrapOffer({ ...staged, staged: true }) } : {}) };
    },
    async check() {
      const offer = await bridge().invoke<RawOffer | null>("github_update_check");
      if (!offer) return null;
      return wrapOffer(offer);
    },
    restart: async () => { await bridge().invoke("restart_client"); },
  };
}
