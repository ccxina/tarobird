import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_KEYBOARD_SHORTCUTS,
  KEYBOARD_SHORTCUTS_STORAGE_KEY,
  SCREEN_EMERGENCY_STOP_BINDING,
  findShortcutConflict,
  formatShortcut,
  matchesShortcut,
  normalizeShortcut,
  reloadKeyboardShortcutsFromStorage,
  resetAllKeyboardShortcuts,
  resetKeyboardShortcut,
  shortcutAriaKey,
  shortcutFromKeyboardEvent,
  toDesktopAccelerator,
  updateKeyboardShortcut,
  validateShortcutBinding,
} from "../src/keyboard-shortcuts.js";

function installMemoryStorage() {
  const map = new Map<string, string>();
  const storage = {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => { map.set(key, String(value)); },
    removeItem: (key: string) => { map.delete(key); },
    clear: () => { map.clear(); },
    key: (i: number) => [...map.keys()][i] ?? null,
    get length() { return map.size; },
  };
  Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true, writable: true });
  return storage;
}

describe("keyboard-shortcuts (#191)", () => {
  beforeEach(() => {
    installMemoryStorage();
    if (typeof globalThis.window !== "undefined") {
      delete (globalThis.window as unknown as Record<string, unknown>).__tarobotGlobalShortcutUpdate;
    }
    reloadKeyboardShortcutsFromStorage();
  });

  afterEach(() => {
    if (typeof globalThis.window !== "undefined") {
      delete (globalThis.window as unknown as Record<string, unknown>).__tarobotGlobalShortcutUpdate;
    }
  });

  it("normalizes, formats, and converts shortcuts cleanly for macOS and Windows", () => {
    expect(normalizeShortcut("shift+commandorcontrol+v")).toBe("Mod+Shift+V");
    expect(normalizeShortcut("alt+f8")).toBe("Alt+F8");
    expect(normalizeShortcut("Option+Space")).toBe("Alt+Space");
    expect(formatShortcut("Mod+Shift+V", true)).toBe("⌘ + Shift + V");
    expect(formatShortcut("Mod+Shift+V", false)).toBe("Ctrl + Shift + V");
    expect(formatShortcut("Alt+Space", true)).toBe("Option + Space");
    expect(shortcutAriaKey("Mod+Shift+V", true)).toBe("Meta+Shift+V");
    expect(shortcutAriaKey("Mod+Shift+V", false)).toBe("Control+Shift+V");
    expect(toDesktopAccelerator("Mod+Shift+T")).toBe("CommandOrControl+Shift+T");
    expect(toDesktopAccelerator("Ctrl+Alt+V")).toBe("Control+Alt+V");
  });

  it("rejects bare modifiers, unmodified printable keys, and OS/app-reserved combinations including emergency stop", () => {
    expect(validateShortcutBinding("a")).toEqual({ ok: false, reason: "modifier_required" });
    expect(validateShortcutBinding("Shift+A")).toEqual({ ok: false, reason: "modifier_required" });
    expect(validateShortcutBinding("Space")).toEqual({ ok: false, reason: "modifier_required" });
    expect(validateShortcutBinding("F8")).toEqual({ ok: true, binding: "F8" });
    expect(validateShortcutBinding("Mod+Q")).toEqual({ ok: false, reason: "reserved" });
    expect(validateShortcutBinding("Mod+C")).toEqual({ ok: false, reason: "reserved" });
    expect(validateShortcutBinding("Alt+F4")).toEqual({ ok: false, reason: "reserved" });
    expect(validateShortcutBinding(SCREEN_EMERGENCY_STOP_BINDING)).toEqual({ ok: false, reason: "reserved" });
  });

  it("captures events cleanly while ignoring IME composition, bare modifiers, and cancelling on Escape", () => {
    expect(shortcutFromKeyboardEvent({ key: "Shift", code: "ShiftLeft", metaKey: false, ctrlKey: false, altKey: false, shiftKey: true, isComposing: false, keyCode: 16 }, true))
      .toEqual({ kind: "ignore" });
    expect(shortcutFromKeyboardEvent({ key: "v", code: "KeyV", metaKey: true, ctrlKey: false, altKey: false, shiftKey: true, isComposing: true, keyCode: 229 }, true))
      .toEqual({ kind: "ignore" });
    expect(shortcutFromKeyboardEvent({ key: "Escape", code: "Escape", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, isComposing: false, keyCode: 27 }, true))
      .toEqual({ kind: "cancel" });
    expect(shortcutFromKeyboardEvent({ key: "√", code: "KeyV", metaKey: false, ctrlKey: false, altKey: true, shiftKey: false, isComposing: false, keyCode: 86 }, true))
      .toEqual({ kind: "ok", binding: "Alt+V" });
    expect(shortcutFromKeyboardEvent({ key: "m", code: "KeyM", metaKey: false, ctrlKey: true, altKey: false, shiftKey: true, isComposing: false, keyCode: 77 }, false))
      .toEqual({ kind: "ok", binding: "Mod+Shift+M" });
  });

  it("matches KeyboardEvents accurately and blocks IME composition events", () => {
    expect(matchesShortcut({ key: "v", code: "KeyV", metaKey: true, ctrlKey: false, altKey: false, shiftKey: true, isComposing: false, keyCode: 86 }, "Mod+Shift+V", true)).toBe(true);
    expect(matchesShortcut({ key: "v", code: "KeyV", metaKey: false, ctrlKey: true, altKey: false, shiftKey: true, isComposing: false, keyCode: 86 }, "Mod+Shift+V", false)).toBe(true);
    expect(matchesShortcut({ key: "v", code: "KeyV", metaKey: false, ctrlKey: true, altKey: false, shiftKey: true, isComposing: false, keyCode: 86 }, "Mod+Shift+V", true)).toBe(true);
    expect(matchesShortcut({ key: "v", code: "KeyV", metaKey: true, ctrlKey: false, altKey: false, shiftKey: true, isComposing: true, keyCode: 229 }, "Mod+Shift+V", true)).toBe(false);
    expect(matchesShortcut({ key: "v", code: "KeyV", metaKey: true, ctrlKey: false, altKey: false, shiftKey: true, isComposing: false, keyCode: 229 }, "Mod+Shift+V", true)).toBe(false);
  });

  it("detects conflicts across App shortcuts, rolls back failed global registrations, and supports per-key & reset-all", async () => {
    expect(findShortcutConflict("voice_message", "Mod+Shift+K", DEFAULT_KEYBOARD_SHORTCUTS)).toBe("toggle_side");
    expect(findShortcutConflict("voice_message", "Ctrl+Shift+K", DEFAULT_KEYBOARD_SHORTCUTS)).toBe("toggle_side");

    const conflict = await updateKeyboardShortcut("voice_message", "Mod+Shift+K");
    expect(conflict).toEqual({ ok: false, reason: "conflict", conflictWith: "toggle_side" });

    const okVoice = await updateKeyboardShortcut("voice_message", "Alt+Space");
    expect(okVoice.ok).toBe(true);
    expect(JSON.parse(localStorage.getItem(KEYBOARD_SHORTCUTS_STORAGE_KEY)!)).toEqual({ voice_message: "Alt+Space" });

    // Simulated OS global shortcut registration failure preserves previous binding.
    const calls: Array<{ action: string; accelerator: string }> = [];
    Object.defineProperty(globalThis, "window", {
      value: {
        addEventListener() {},
        __tarobotGlobalShortcutUpdate: async (action: string, accelerator: string) => {
          calls.push({ action, accelerator });
          if (accelerator === "CommandOrControl+Shift+Y") return { ok: false, registered: false };
          return { ok: true, registered: true };
        },
      },
      configurable: true,
      writable: true,
    });

    const failedGlobal = await updateKeyboardShortcut("show_app", "Mod+Shift+Y");
    expect(failedGlobal).toEqual({ ok: false, reason: "registration_failed" });
    expect(reloadKeyboardShortcutsFromStorage().show_app).toBe("Mod+Shift+T");

    const okGlobal = await updateKeyboardShortcut("show_app", "Mod+Shift+U");
    expect(okGlobal.ok).toBe(true);
    expect(calls).toEqual([
      { action: "show_app", accelerator: "CommandOrControl+Shift+Y" },
      { action: "show_app", accelerator: "CommandOrControl+Shift+U" },
    ]);

    const resetOne = await resetKeyboardShortcut("voice_message");
    expect(resetOne.ok).toBe(true);
    expect(reloadKeyboardShortcutsFromStorage().voice_message).toBe(DEFAULT_KEYBOARD_SHORTCUTS.voice_message);
    expect(reloadKeyboardShortcutsFromStorage().show_app).toBe("Mod+Shift+U");

    const resetAll = await resetAllKeyboardShortcuts();
    expect(resetAll.ok).toBe(true);
    expect(reloadKeyboardShortcutsFromStorage()).toEqual(DEFAULT_KEYBOARD_SHORTCUTS);
    expect(localStorage.getItem(KEYBOARD_SHORTCUTS_STORAGE_KEY)).toBeNull();
  });
});
