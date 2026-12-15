/** Persisted viewer preferences and browser Keyboard Lock helpers for fullscreen
 * system-shortcut forwarding (#760). */

export const SCREEN_FULLSCREEN_SHORTCUTS_KEY = "tarobot.screen.fullscreenSystemShortcuts";
export const SCREEN_FULLSCREEN_SHORTCUTS_HINT_KEY = "tarobot.screen.fullscreenSystemShortcutsHintDismissed";

export type ViewerShortcutStatus = {
  supported: boolean;
  platform: string;
  permission: "not-required" | "granted" | "missing" | "unsupported";
  accessibility: boolean;
  inputMonitoring: boolean;
  active: boolean;
};

type KeyboardLockApi = {
  lock?: (keyCodes?: string[]) => Promise<void>;
  unlock?: () => void;
};

function storage(): Storage | undefined {
  try {
    return typeof localStorage !== "undefined" ? localStorage : undefined;
  } catch {
    return undefined;
  }
}

/** Default ON: system shortcuts go to the controlled computer during fullscreen control. */
export function readFullscreenShortcutsEnabled(): boolean {
  try {
    return storage()?.getItem(SCREEN_FULLSCREEN_SHORTCUTS_KEY) !== "false";
  } catch {
    return true;
  }
}

export function writeFullscreenShortcutsEnabled(enabled: boolean): void {
  try {
    storage()?.setItem(SCREEN_FULLSCREEN_SHORTCUTS_KEY, enabled ? "true" : "false");
  } catch {
    // Storage may be unavailable in restricted contexts.
  }
}

export function readFullscreenShortcutsHintDismissed(): boolean {
  try {
    return storage()?.getItem(SCREEN_FULLSCREEN_SHORTCUTS_HINT_KEY) === "true";
  } catch {
    return false;
  }
}

export function writeFullscreenShortcutsHintDismissed(dismissed = true): void {
  try {
    storage()?.setItem(SCREEN_FULLSCREEN_SHORTCUTS_HINT_KEY, dismissed ? "true" : "false");
  } catch {
    // Storage may be unavailable in restricted contexts.
  }
}

function browserKeyboard(): KeyboardLockApi | undefined {
  const winNav = typeof window !== "undefined" ? (window.navigator as (Navigator & { keyboard?: KeyboardLockApi }) | undefined) : undefined;
  if (winNav?.keyboard) return winNav.keyboard;
  const globalNav = typeof navigator !== "undefined" ? (navigator as Navigator & { keyboard?: KeyboardLockApi }) : undefined;
  return globalNav?.keyboard;
}

/** Engages Chromium Keyboard Lock while fullscreen control is active. */
export function lockFullscreenKeyboard(): void {
  try {
    const result = browserKeyboard()?.lock?.();
    if (result && typeof result.catch === "function") {
      void result.catch(() => undefined);
    }
  } catch {
    // Unsupported or rejected outside fullscreen.
  }
}

/** Releases Chromium Keyboard Lock immediately when any capture condition ends. */
export function unlockFullscreenKeyboard(): void {
  try {
    browserKeyboard()?.unlock?.();
  } catch {
    // Unsupported or already unlocked.
  }
}
