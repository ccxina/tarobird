import { useCallback, useEffect, useReducer, useRef, type RefObject } from "react";
import { createFullscreenController, type FullscreenController, type FullscreenTarget } from "./image-viewer-fullscreen.js";
import { invoke, isElectron } from "./desktop-bridge.js";
import type { DesktopWindowState } from "./desktop-window.js";

/** How long Escape must be held while fullscreen shortcut capture is active
 * before leaving fullscreen locally (short Escape goes to the controlled computer). */
export const SCREEN_ESCAPE_HOLD_EXIT_MS = 800;

/** Fullscreen the actual viewer, including its controls, without remounting the
 * canvas or borrowing another surface's fullscreen ownership. Electron uses
 * this HTML fullscreen request to enter the native window's fullscreen mode. */
export function useScreenFullscreen(panel: RefObject<HTMLElement | null>, visible: boolean, release: () => void, captureEscape = false) {
  const [, render] = useReducer(value => value + 1, 0);
  const controller = useRef<FullscreenController>(undefined);
  const releaseNow = useRef(release); releaseNow.current = release;
  const captureEscapeNow = useRef(captureEscape); captureEscapeNow.current = captureEscape;
  const escapeHoldTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const clearEscapeHold = useCallback(() => {
    clearTimeout(escapeHoldTimer.current);
    escapeHoldTimer.current = undefined;
  }, []);
  useEffect(() => { if (!captureEscape) clearEscapeHold(); }, [captureEscape, clearEscapeHold]);
  useEffect(() => {
    const element = panel.current;
    if (!element || !document.fullscreenEnabled || !element.requestFullscreen) return;
    const target: FullscreenTarget = {
      read: async () => document.fullscreenElement === element,
      set: async active => {
        clearEscapeHold();
        releaseNow.current();
        if (active) {
          await element.requestFullscreen({ navigationUI: "hide" });
        }
        else if (document.fullscreenElement === element) await document.exitFullscreen();
        else if (document.fullscreenElement) return; // another surface owns fullscreen
        // HTML promises resolve before macOS finishes its Space animation.
        // Serialize both directions through the native event before accepting
        // another transition or removing the viewer. A pre-existing native
        // fullscreen window can remain fullscreen after the HTML surface exits.
        if (isElectron() && window.tarobotDesktop?.platform === "darwin") {
          const deadline = performance.now() + 5000;
          while (active ? document.fullscreenElement === element : !document.fullscreenElement) {
            const state = await invoke<DesktopWindowState>("desktop_window_read");
            if (!state.fullscreenTransitioning && (!active || state.fullscreen)) break;
            if (performance.now() >= deadline) throw new Error("fullscreen_transition_timeout");
            await new Promise(resolve => setTimeout(resolve, 100));
          }
        }
      },
      watch: changed => {
        const sync = () => { clearEscapeHold(); releaseNow.current(); changed(); };
        document.addEventListener("fullscreenchange", sync);
        return () => document.removeEventListener("fullscreenchange", sync);
      },
    };
    const current = createFullscreenController(target, render); controller.current = current; render();
    const escape = (event: KeyboardEvent) => {
      const modified = event.ctrlKey || event.altKey || event.shiftKey || event.metaKey;
      if (event.key !== "Escape") {
        if (escapeHoldTimer.current !== undefined) clearEscapeHold();
        return;
      }
      // This chord belongs to remote-control release, even in fullscreen.
      if (event.ctrlKey && event.altKey && event.shiftKey) {
        clearEscapeHold();
        return;
      }
      // While fullscreen shortcut capture is active, short Escape (and modified
      // Escape chords such as Cmd+Shift+Esc / Cmd+Option+Esc) goes to the
      // controlled computer; only holding unmodified Escape exits fullscreen.
      if (captureEscapeNow.current && current.active) {
        if (modified) {
          clearEscapeHold();
          return;
        }
        if (!event.repeat && escapeHoldTimer.current === undefined) {
          escapeHoldTimer.current = setTimeout(() => {
            escapeHoldTimer.current = undefined;
            releaseNow.current();
            current.consumeEscape();
          }, SCREEN_ESCAPE_HOLD_EXIT_MS);
        }
        return;
      }
      if (current.consumeEscape()) { event.preventDefault(); event.stopPropagation(); }
    };
    const escapeUp = (event: KeyboardEvent) => {
      if (escapeHoldTimer.current !== undefined || event.key === "Escape") clearEscapeHold();
    };
    // A dialog's native Escape can arrive after the browser already left
    // fullscreen. The controller's short exit guard prevents closing both.
    const cancel = (event: Event) => {
      if (current.consumeEscape()) { event.preventDefault(); event.stopPropagation(); }
    };
    const dialog = element.closest("dialog");
    document.addEventListener("keydown", escape, true);
    document.addEventListener("keyup", escapeUp, true);
    window.addEventListener("blur", clearEscapeHold);
    dialog?.addEventListener("cancel", cancel, true);
    return () => {
      clearEscapeHold();
      document.removeEventListener("keydown", escape, true);
      document.removeEventListener("keyup", escapeUp, true);
      window.removeEventListener("blur", clearEscapeHold);
      dialog?.removeEventListener("cancel", cancel, true);
      current.dispose(); if (controller.current === current) controller.current = undefined;
    };
  }, [panel, clearEscapeHold]);
  useEffect(() => { if (!visible) { clearEscapeHold(); controller.current?.consumeEscape(); } }, [visible, clearEscapeHold]);
  const toggle = useCallback(() => { clearEscapeHold(); releaseNow.current(); controller.current?.toggle(); }, [clearEscapeHold]);
  const exit = useCallback(async () => {
    clearEscapeHold();
    releaseNow.current();
    const current = controller.current;
    if (!current) return true;
    return await current.exit() && controller.current === current;
  }, [clearEscapeHold]);
  return { active: controller.current?.active ?? false, error: controller.current?.error, supported: !!controller.current, toggle, exit };
}
