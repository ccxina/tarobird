/** Cross-platform fullscreen system-shortcut mapping for remote screen control (#760).
 * Pure and browser-safe (imports only `screen-keys.ts`). Tracks every virtual
 * key emitted to the remote target so focus loss, fullscreen exit, release, or
 * disconnect can lift every held key (non-modifiers before modifiers) with zero
 * stuck modifiers. */

import {
  SCREEN_MAC_KEYCODES,
  screenControllerCode,
  screenIsModifier,
  type ScreenControllerPlatform,
  type ScreenModifierMode,
  type ScreenTargetPlatform,
} from "./screen-keys.js";

/** Modifier bitmask attached to native hook/tap events (`screen_shortcuts.rs`). */
export const SCREEN_SHORTCUT_MOD = Object.freeze({
  ctrl: 1,
  alt: 2,
  shift: 4,
  meta: 8,
});

export type ScreenShortcutKeyInput = {
  /** W3C `KeyboardEvent.code`, or `"PrintScreen"` from the Windows native hook. */
  code: string;
  down: boolean;
  repeat?: boolean;
  /** True when captured by the native hook/tap rather than DOM `keydown`/`keyup`. */
  native?: boolean;
  /** Optional OS modifier bitmask (`SCREEN_SHORTCUT_MOD`) supplied by the native hook/tap. */
  modifiers?: number;
};

export type ScreenKeyOutput = { code: string; down: boolean };

export type ScreenShortcutHandleResult = {
  events: ScreenKeyOutput[];
  /** True when the local escape hatch (`Ctrl+Alt+Shift+Esc`) was pressed. */
  releaseControl: boolean;
};

export type ScreenShortcutMapperConfig = {
  controller: ScreenControllerPlatform;
  target: ScreenTargetPlatform;
  modifierMode: ScreenModifierMode;
  /** Active only when ALL conditions hold: fullscreen + controlling + focused + setting enabled. */
  fullscreenShortcutsEnabled: boolean;
};

export type ScreenShortcutSummaryItem = {
  id: string;
  from: string;
  to: string;
};

/** Compact shortcut mapping summary shown in the fullscreen hint and settings popover. */
export function screenFullscreenShortcutSummary(
  controller: ScreenControllerPlatform,
  target: ScreenTargetPlatform,
): readonly ScreenShortcutSummaryItem[] {
  if (controller === "windows" && target === "macos") {
    return [
      { id: "app-switcher", from: "Alt+Tab", to: "⌘Tab" },
      { id: "spotlight", from: "Win", to: "⌘Space" },
      { id: "input-source", from: "Win+Space", to: "⌃Space" },
      { id: "quit-app", from: "Alt+F4", to: "⌘Q" },
      { id: "show-desktop", from: "Win+D", to: "F11" },
      { id: "screenshot", from: "PrintScreen", to: "⌘⇧3 / ⌘⇧4" },
    ];
  }
  if (controller === "windows" && target === "windows") {
    return [
      { id: "app-switcher", from: "Alt+Tab", to: "Alt+Tab" },
      { id: "start-menu", from: "Win", to: "Win" },
      { id: "close-window", from: "Alt+F4", to: "Alt+F4" },
      { id: "screenshot", from: "PrintScreen", to: "Win+Shift+S" },
    ];
  }
  if (controller === "windows" && target === "linux") {
    return [
      { id: "app-switcher", from: "Alt+Tab", to: "Alt+Tab" },
      { id: "activities", from: "Win", to: "Super" },
      { id: "close-window", from: "Alt+F4", to: "Alt+F4" },
    ];
  }
  if (controller === "mac" && target === "windows") {
    return [
      { id: "app-switcher", from: "⌘Tab", to: "Alt+Tab" },
      { id: "start-search", from: "⌘Space", to: "Win" },
      { id: "ctrl-arrows", from: "⌃← / ⌃→", to: "Ctrl+← / Ctrl+→" },
    ];
  }
  if (controller === "mac" && target === "linux") {
    return [
      { id: "app-switcher", from: "⌘Tab", to: "Alt+Tab" },
      { id: "activities", from: "⌘Space", to: "Super" },
      { id: "ctrl-arrows", from: "⌃← / ⌃→", to: "Ctrl+← / Ctrl+→" },
    ];
  }
  return [
    { id: "app-switcher", from: "⌘Tab", to: "⌘Tab" },
    { id: "spotlight", from: "⌘Space", to: "⌘Space" },
    { id: "spaces", from: "⌃← / ⌃→", to: "⌃← / ⌃→" },
  ];
}

function isProtocolCode(code: string): boolean {
  return Object.hasOwn(SCREEN_MAC_KEYCODES, code);
}

type AltCode = "AltLeft" | "AltRight";
type MetaCode = "MetaLeft" | "MetaRight";
type CtrlCode = "ControlLeft" | "ControlRight";
type InferredFamily = "meta" | "ctrl";

function isAlt(code: string): code is AltCode {
  return code === "AltLeft" || code === "AltRight";
}
function isMeta(code: string): code is MetaCode {
  return code === "MetaLeft" || code === "MetaRight";
}
function isCtrl(code: string): code is CtrlCode {
  return code === "ControlLeft" || code === "ControlRight";
}

/** Stateful fullscreen system-shortcut mapper for one remote-control viewer. */
export class ScreenFullscreenShortcutMapper {
  private config: ScreenShortcutMapperConfig;
  private physicalDown = new Set<string>();
  /** Exact set of remote W3C codes currently pressed on the target. */
  private remoteHeld = new Set<string>();
  /** Modifiers inferred from a native event's OS bitmask before DOM delivered the modifier keydown. */
  private inferredMods = new Map<InferredFamily, { physicalCode: MetaCode | CtrlCode; remoteCode: string | null; reconciled: boolean }>();
  /** Active held app-switcher remap (`Alt+Tab` → `⌘Tab`, or `⌘Tab` → `Alt+Tab`). */
  private switcher: { physicalMod: AltCode | MetaCode; remoteMod: "MetaLeft" | "AltLeft" } | null = null;
  /** Pending Windows key on Win→Mac: waits to distinguish tap (`⌘Space`) from chord (`Win+*`). */
  private winPending: { physicalMod: MetaCode; consumed: boolean; remoteMod: string | null } | null = null;
  /** Active `Ctrl+ArrowLeft/Right` passthrough override on Mac→Windows. */
  private ctrlPass: { physicalMod: CtrlCode; remoteMod: CtrlCode } | null = null;
  /** Active remapped non-modifier keys awaiting their matching physical key-up. */
  private remappedKeys = new Map<string, { remoteCode: string | null; synthesizedMods: string[] }>();
  /** Mac → Windows: Win keys the controller holds as a modifier but not yet sent.
   * Windows opens Start when Win goes down and up with no key in between, so a
   * held Win is sent only right before the next non-modifier key. */
  private deferredWin = new Set<string>();

  constructor(config: ScreenShortcutMapperConfig) {
    this.config = { ...config };
  }

  /** Updates configuration; if mode/target/enabled changes, callers should
   * flush `reset()` first if needed (or `configure` returns any required releases). */
  configure(next: Partial<ScreenShortcutMapperConfig>): ScreenKeyOutput[] {
    const merged: ScreenShortcutMapperConfig = { ...this.config, ...next };
    const resetNeeded = merged.controller !== this.config.controller
      || merged.target !== this.config.target
      || merged.modifierMode !== this.config.modifierMode
      || (this.config.fullscreenShortcutsEnabled && !merged.fullscreenShortcutsEnabled);
    this.config = merged;
    return resetNeeded ? this.reset() : [];
  }

  /** Snapshot of remote keys currently believed held down. */
  get heldKeys(): readonly string[] {
    return [...this.remoteHeld];
  }

  /** Lifts every held remote key (non-modifiers before modifiers) and clears all internal state. */
  reset(): ScreenKeyOutput[] {
    const events: ScreenKeyOutput[] = [];
    const held = [...this.remoteHeld];
    for (const code of held) {
      if (!screenIsModifier(code)) events.push({ code, down: false });
    }
    for (const code of held) {
      if (screenIsModifier(code)) events.push({ code, down: false });
    }
    this.remoteHeld.clear();
    this.deferredWin.clear();
    this.physicalDown.clear();
    this.inferredMods.clear();
    this.switcher = null;
    this.winPending = null;
    this.ctrlPass = null;
    this.remappedKeys.clear();
    return events;
  }

  private inferModifier(
    family: InferredFamily,
    physicalCode: MetaCode | CtrlCode,
    remoteCode: string | null,
  ): void {
    this.physicalDown.add(physicalCode);
    this.inferredMods.set(family, { physicalCode, remoteCode, reconciled: false });
  }

  /** Reconciles a real DOM modifier key-down against a previously inferred native modifier of the same family. */
  private reconcileInferredDown(family: InferredFamily, code: MetaCode | CtrlCode): boolean {
    const inferred = this.inferredMods.get(family);
    if (!inferred || inferred.reconciled) return false;
    this.physicalDown.delete(inferred.physicalCode);
    this.physicalDown.add(code);
    if (family === "meta" && this.switcher && isMeta(this.switcher.physicalMod)) {
      this.switcher.physicalMod = code as MetaCode;
    }
    if (family === "ctrl" && this.ctrlPass && isCtrl(this.ctrlPass.physicalMod)) {
      this.ctrlPass.physicalMod = code as CtrlCode;
    }
    inferred.physicalCode = code;
    inferred.reconciled = true;
    return true;
  }

  /** Clears an inferred modifier on release of its reconciled key or when the OS bitmask clears that modifier family. */
  private releaseInferredUp(
    family: InferredFamily,
    code: MetaCode | CtrlCode,
    modifiers?: number,
  ): { matched: boolean; remoteCode: string | null } {
    const inferred = this.inferredMods.get(family);
    if (!inferred) return { matched: false, remoteCode: null };
    const familyFlag = family === "meta" ? SCREEN_SHORTCUT_MOD.meta : SCREEN_SHORTCUT_MOD.ctrl;
    const familyReleased = modifiers === undefined || (modifiers & familyFlag) === 0;
    if (inferred.physicalCode === code || (!inferred.reconciled && familyReleased)) {
      this.physicalDown.delete(inferred.physicalCode);
      this.inferredMods.delete(family);
      return { matched: true, remoteCode: inferred.remoteCode };
    }
    return { matched: false, remoteCode: null };
  }

  private defersWin(): boolean {
    return this.config.fullscreenShortcutsEnabled && this.config.controller === "mac" && (this.config.target === "windows" || this.config.target === "linux");
  }

  /** `mayDefer: false` sends a Win key at once (only the deliberate ⌘Space → Win tap). */
  private emitDown(out: ScreenKeyOutput[], code: string, allowRepeat = true, mayDefer = true): boolean {
    if (!isProtocolCode(code)) return false;
    if (this.defersWin()) {
      if (mayDefer && isMeta(code)) {
        if (this.remoteHeld.has(code) || this.deferredWin.has(code)) return false;
        this.deferredWin.add(code);
        return true;
      }
      if (!screenIsModifier(code)) {
        for (const win of this.deferredWin) {
          this.remoteHeld.add(win);
          out.push({ code: win, down: true });
        }
        this.deferredWin.clear();
      }
    }
    if (this.remoteHeld.has(code) && (!allowRepeat || screenIsModifier(code))) return false;
    this.remoteHeld.add(code);
    out.push({ code, down: true });
    return true;
  }

  private emitUp(out: ScreenKeyOutput[], code: string): boolean {
    // A deferred Win never reached the target, so there is nothing to lift.
    if (this.deferredWin.delete(code)) return false;
    if (!this.remoteHeld.delete(code)) return false;
    out.push({ code, down: false });
    return true;
  }

  private emitTapChord(out: ScreenKeyOutput[], mods: readonly string[], key: string): void {
    const pressedMods: string[] = [];
    for (const mod of mods) {
      if (!this.remoteHeld.has(mod) && this.emitDown(out, mod, false)) {
        pressedMods.push(mod);
      }
    }
    if (isProtocolCode(key)) {
      this.emitDown(out, key, true, false);
      this.emitUp(out, key);
    }
    for (const mod of [...pressedMods].reverse()) {
      this.emitUp(out, mod);
    }
  }

  private hasCtrl(modifiers?: number): boolean {
    return this.physicalDown.has("ControlLeft")
      || this.physicalDown.has("ControlRight")
      || Boolean((modifiers ?? 0) & SCREEN_SHORTCUT_MOD.ctrl);
  }
  private hasAlt(modifiers?: number): boolean {
    return this.physicalDown.has("AltLeft")
      || this.physicalDown.has("AltRight")
      || Boolean((modifiers ?? 0) & SCREEN_SHORTCUT_MOD.alt);
  }
  private hasShift(modifiers?: number): boolean {
    return this.physicalDown.has("ShiftLeft")
      || this.physicalDown.has("ShiftRight")
      || Boolean((modifiers ?? 0) & SCREEN_SHORTCUT_MOD.shift);
  }
  private hasMeta(modifiers?: number): boolean {
    return this.physicalDown.has("MetaLeft")
      || this.physicalDown.has("MetaRight")
      || Boolean((modifiers ?? 0) & SCREEN_SHORTCUT_MOD.meta);
  }

  private defaultMap(code: string): string {
    return screenControllerCode(code, this.config.controller, this.config.modifierMode, this.config.target);
  }

  private activeAlt(): AltCode {
    return this.physicalDown.has("AltRight") && !this.physicalDown.has("AltLeft") ? "AltRight" : "AltLeft";
  }

  private activeMeta(): MetaCode {
    return this.physicalDown.has("MetaRight") && !this.physicalDown.has("MetaLeft") ? "MetaRight" : "MetaLeft";
  }

  private activeCtrl(): CtrlCode {
    return this.physicalDown.has("ControlRight") && !this.physicalDown.has("ControlLeft") ? "ControlRight" : "ControlLeft";
  }

  handleKey(input: ScreenShortcutKeyInput): ScreenShortcutHandleResult {
    const { code, down, native = false, modifiers } = input;
    const ctrl = this.hasCtrl(modifiers);
    const alt = this.hasAlt(modifiers);
    const shift = this.hasShift(modifiers);
    const meta = this.hasMeta(modifiers);

    // Local escape hatch: Ctrl+Alt+Shift+Esc NEVER reaches the controlled computer.
    if (code === "Escape" && down && ctrl && alt && shift) {
      return { events: this.reset(), releaseControl: true };
    }

    // OS-reserved keys on Windows never reach the controlled computer; immediately
    // lift all held remote keys and release control so Secure Desktop / lock
    // switches cannot leave modifiers stuck on either side.
    if (this.config.controller === "windows") {
      if (code === "Delete" && ctrl && alt) {
        return down ? { events: this.reset(), releaseControl: true } : { events: [], releaseControl: false };
      }
      if (code === "KeyL" && meta) {
        return down ? { events: this.reset(), releaseControl: true } : { events: [], releaseControl: false };
      }
    }

    const out: ScreenKeyOutput[] = [];

    if (!this.config.fullscreenShortcutsEnabled) {
      if (down) {
        this.physicalDown.add(code);
        const mapped = this.defaultMap(code);
        this.emitDown(out, mapped);
      } else {
        this.physicalDown.delete(code);
        const mapped = this.defaultMap(code);
        this.emitUp(out, mapped);
      }
      return { events: out, releaseControl: false };
    }

    if (this.config.controller === "windows" && this.config.target === "macos") {
      this.handleWindowsToMac(input, ctrl, alt, shift, out);
      return { events: out, releaseControl: false };
    }
    if (this.config.controller === "windows" && (this.config.target === "windows" || this.config.target === "linux")) {
      this.handleWindowsToWindows(input, ctrl, alt, native, out);
      return { events: out, releaseControl: false };
    }
    if (this.config.controller === "mac" && (this.config.target === "windows" || this.config.target === "linux")) {
      this.handleMacToWindows(input, ctrl, alt, shift, meta, native, out);
      return { events: out, releaseControl: false };
    }
    this.handleMacToMac(input, ctrl, meta, native, out);
    return { events: out, releaseControl: false };
  }

  private handleWindowsToMac(
    input: ScreenShortcutKeyInput,
    ctrl: boolean,
    alt: boolean,
    shift: boolean,
    out: ScreenKeyOutput[],
  ): void {
    const { code, down, repeat = false } = input;

    // 0. Native Ctrl+Esc / Win+Ctrl+* can arrive before Chromium delivers DOM ControlLeft/ControlRight down:
    // press the mapped Ctrl first, then reconcile the late DOM Ctrl against it.
    if (input.native && down && ctrl && !isCtrl(code) && !this.physicalDown.has("ControlLeft") && !this.physicalDown.has("ControlRight")) {
      const remoteCode = this.defaultMap("ControlLeft");
      this.inferModifier("ctrl", "ControlLeft", remoteCode);
      this.emitDown(out, remoteCode, false);
    }
    if (isCtrl(code)) {
      if (down && this.reconcileInferredDown("ctrl", code)) return;
      if (!down) {
        const released = this.releaseInferredUp("ctrl", code, input.modifiers);
        if (released.matched) {
          this.physicalDown.delete(code);
          if (released.remoteCode) this.emitUp(out, released.remoteCode);
          return;
        }
      }
    }

    // 1. Standalone Win / Win+* handling
    if (isMeta(code)) {
      if (down) {
        if (this.physicalDown.has(code)) return;
        this.physicalDown.add(code);
        this.winPending ??= { physicalMod: code, consumed: !!this.switcher, remoteMod: null };
        return;
      }
      this.physicalDown.delete(code);
      if (this.winPending) {
        const other = code === "MetaLeft" ? "MetaRight" : "MetaLeft";
        if (this.physicalDown.has(other)) {
          this.winPending.physicalMod = other;
          return;
        }
        const pending = this.winPending;
        this.winPending = null;
        if (!pending.consumed) {
          // Win alone -> Spotlight (⌘Space)
          this.emitTapChord(out, ["MetaLeft"], "Space");
        } else if (pending.remoteMod) {
          this.emitUp(out, pending.remoteMod);
        }
        return;
      }
      this.emitUp(out, this.defaultMap(code));
      return;
    }

    // 2. Active remapped non-modifier key release (e.g. Win+D -> F11, Alt+F4 -> ⌘Q, Ctrl+Esc -> ⌘Space)
    if (!down && this.remappedKeys.has(code)) {
      this.physicalDown.delete(code);
      const entry = this.remappedKeys.get(code)!;
      this.remappedKeys.delete(code);
      if (entry.remoteCode) this.emitUp(out, entry.remoteCode);
      for (const mod of [...entry.synthesizedMods].reverse()) this.emitUp(out, mod);
      return;
    }

    // 3. PrintScreen -> ⌘⇧3 (plain) or ⌘⇧4 (with Shift or Alt)
    if (code === "PrintScreen") {
      if (this.winPending) this.winPending.consumed = true;
      if (down) {
        const already = this.physicalDown.has(code);
        this.physicalDown.add(code);
        if (repeat || already) return;
        if (alt) {
          this.emitUp(out, "AltLeft");
          this.emitUp(out, "AltRight");
        }
        const digit = shift || alt ? "Digit4" : "Digit3";
        this.emitTapChord(out, ["MetaLeft", "ShiftLeft"], digit);
      } else {
        this.physicalDown.delete(code);
      }
      return;
    }

    // A switcher that predates the Win chord still owns its Alt release.
    const releasingSwitcher = !down && isAlt(code) && this.switcher;
    if (this.winPending && !releasingSwitcher) {
      if (down) {
        this.physicalDown.add(code);
        // Win+Space -> ⌃Space (input source switch; hold Control across repeated Space taps)
        if (code === "Space" && !ctrl && !alt && !shift) {
          this.winPending.consumed = true;
          if (!this.winPending.remoteMod) {
            this.winPending.remoteMod = "ControlLeft";
            this.emitDown(out, "ControlLeft", false);
          }
          this.emitDown(out, "Space");
          return;
        }
        // Win+D -> F11 (macOS Mission Control Show Desktop default)
        if (code === "KeyD" && !ctrl && !alt && !shift) {
          this.winPending.consumed = true;
          if (!this.remappedKeys.has("KeyD")) {
            this.remappedKeys.set("KeyD", { remoteCode: "F11", synthesizedMods: [] });
          }
          this.emitDown(out, "F11", false);
          return;
        }
        // Win+<other> -> follow existing modifier remap (Ctrl->⌘ / Win->⌃ in command mode, physical otherwise)
        this.winPending.consumed = true;
        if (!this.winPending.remoteMod) {
          const mappedWin = this.defaultMap(this.winPending.physicalMod);
          this.winPending.remoteMod = mappedWin;
          this.emitDown(out, mappedWin, false);
        }
        this.emitDown(out, this.defaultMap(code));
        return;
      }
      this.physicalDown.delete(code);
      this.emitUp(out, this.defaultMap(code));
      return;
    }

    // 5. Alt modifier lifecycle (including active Alt+Tab -> ⌘Tab switcher)
    if (isAlt(code)) {
      if (down) {
        if (this.physicalDown.has(code)) return;
        this.physicalDown.add(code);
        this.emitDown(out, code, false);
        return;
      }
      this.physicalDown.delete(code);
      if (this.switcher && isAlt(this.switcher.physicalMod) && !this.physicalDown.has("AltLeft") && !this.physicalDown.has("AltRight")) {
        const remoteMod = this.switcher.remoteMod;
        this.switcher = null;
        this.emitUp(out, remoteMod);
        return;
      }
      // If Alt+F4 was still held and Alt released before F4, release F4's synthesized MetaLeft cleanly
      const f4 = this.remappedKeys.get("F4");
      if (f4) {
        if (f4.remoteCode) this.emitUp(out, f4.remoteCode);
        for (const mod of [...f4.synthesizedMods].reverse()) this.emitUp(out, mod);
        this.remappedKeys.delete("F4");
      }
      this.emitUp(out, code);
      return;
    }

    // 6. Alt+Tab / Shift+Alt+Tab -> ⌘Tab / ⌘⇧Tab (MetaLeft stays held until Alt releases)
    if (code === "Tab" && alt && !ctrl) {
      if (down) {
        this.physicalDown.add(code);
        if (!this.switcher) {
          const altMod = this.activeAlt();
          this.emitUp(out, "AltLeft");
          this.emitUp(out, "AltRight");
          this.emitDown(out, "MetaLeft", false);
          this.switcher = { physicalMod: altMod, remoteMod: "MetaLeft" };
        }
        this.emitDown(out, "Tab");
      } else {
        this.physicalDown.delete(code);
        this.emitUp(out, "Tab");
      }
      return;
    }

    // 7. Alt+F4 -> ⌘Q
    if (code === "F4" && alt && !ctrl && !this.switcher) {
      if (down) {
        if (this.physicalDown.has(code)) return;
        this.physicalDown.add(code);
        this.emitUp(out, "AltLeft");
        this.emitUp(out, "AltRight");
        const synthesizedMods: string[] = [];
        if (!this.remoteHeld.has("MetaLeft") && this.emitDown(out, "MetaLeft", false)) {
          synthesizedMods.push("MetaLeft");
        }
        this.emitDown(out, "KeyQ", false);
        this.remappedKeys.set("F4", { remoteCode: "KeyQ", synthesizedMods });
      }
      return;
    }

    // 8. Ctrl+Esc -> ⌘Space (Spotlight)
    if (code === "Escape" && ctrl && !alt && !shift) {
      if (down) {
        if (this.physicalDown.has(code)) return;
        this.physicalDown.add(code);
        // In physical mode ControlLeft is held on target; lift it so Spotlight receives pure ⌘Space.
        this.emitUp(out, "ControlLeft");
        this.emitUp(out, "ControlRight");
        const synthesizedMods: string[] = [];
        if (!this.remoteHeld.has("MetaLeft") && !this.remoteHeld.has("MetaRight")) {
          if (this.emitDown(out, "MetaLeft", false)) synthesizedMods.push("MetaLeft");
        }
        this.emitDown(out, "Space", false);
        this.remappedKeys.set("Escape", { remoteCode: "Space", synthesizedMods });
      }
      return;
    }

    // 9. Everything else uses the existing controller->target modifier remap (Ctrl+C/V/Z/A/S/W, etc.)
    if (down) {
      this.physicalDown.add(code);
      this.emitDown(out, this.defaultMap(code));
    } else {
      this.physicalDown.delete(code);
      this.emitUp(out, this.defaultMap(code));
    }
  }

  private handleWindowsToWindows(
    input: ScreenShortcutKeyInput,
    ctrl: boolean,
    alt: boolean,
    native: boolean,
    out: ScreenKeyOutput[],
  ): void {
    const { code, down, repeat = false } = input;
    if (code === "PrintScreen") {
      if (down) {
        const already = this.physicalDown.has(code);
        this.physicalDown.add(code);
        if (repeat || already) return;
        if (alt) {
          this.emitUp(out, "AltLeft");
          this.emitUp(out, "AltRight");
        }
        // Wire-compatible Windows screenshot shortcut (Snipping Tool).
        this.emitTapChord(out, ["MetaLeft", "ShiftLeft"], "KeyS");
      } else {
        this.physicalDown.delete(code);
      }
      return;
    }
    if (isCtrl(code)) {
      if (down) {
        if (this.reconcileInferredDown("ctrl", code)) return;
        if (this.physicalDown.has(code)) return;
        this.physicalDown.add(code);
        this.emitDown(out, this.defaultMap(code), false);
        return;
      }
      this.physicalDown.delete(code);
      const released = this.releaseInferredUp("ctrl", code, input.modifiers);
      if (released.matched) {
        if (released.remoteCode) this.emitUp(out, released.remoteCode);
        return;
      }
      this.emitUp(out, this.defaultMap(code));
      return;
    }
    // Native Ctrl+Esc can arrive before Chromium delivers DOM ControlLeft/ControlRight down.
    if (native && down && ctrl && !this.physicalDown.has("ControlLeft") && !this.physicalDown.has("ControlRight")) {
      this.inferModifier("ctrl", "ControlLeft", "ControlLeft");
      this.emitDown(out, "ControlLeft", false);
    }
    if (down) {
      this.physicalDown.add(code);
      this.emitDown(out, this.defaultMap(code));
    } else {
      this.physicalDown.delete(code);
      this.emitUp(out, this.defaultMap(code));
    }
  }

  private handleMacToWindows(
    input: ScreenShortcutKeyInput,
    ctrl: boolean,
    alt: boolean,
    _shift: boolean,
    meta: boolean,
    native: boolean,
    out: ScreenKeyOutput[],
  ): void {
    const { code, down, repeat = false } = input;

    // 1. Remapped key release (e.g. swallowed Space up after Cmd+Space -> Win)
    if (!down && this.remappedKeys.has(code)) {
      this.physicalDown.delete(code);
      const entry = this.remappedKeys.get(code)!;
      this.remappedKeys.delete(code);
      if (entry.remoteCode) this.emitUp(out, entry.remoteCode);
      for (const mod of [...entry.synthesizedMods].reverse()) this.emitUp(out, mod);
      return;
    }

    // 2. Meta (Cmd) lifecycle — handles Cmd+Tab -> Alt+Tab switcher release
    if (isMeta(code)) {
      if (down) {
        if (this.reconcileInferredDown("meta", code)) return;
        if (this.physicalDown.has(code)) return;
        this.physicalDown.add(code);
        this.emitDown(out, this.defaultMap(code), false);
        return;
      }
      this.physicalDown.delete(code);
      const released = this.releaseInferredUp("meta", code, input.modifiers);
      if (this.switcher && isMeta(this.switcher.physicalMod) && !this.physicalDown.has("MetaLeft") && !this.physicalDown.has("MetaRight")) {
        const remoteMod = this.switcher.remoteMod;
        this.switcher = null;
        this.emitUp(out, remoteMod);
        return;
      }
      if (released.matched) {
        if (released.remoteCode) this.emitUp(out, released.remoteCode);
        return;
      }
      this.emitUp(out, this.defaultMap(code));
      return;
    }

    // 3. Control lifecycle — handles Ctrl+Left/Right passthrough override release
    if (isCtrl(code)) {
      if (down) {
        if (this.reconcileInferredDown("ctrl", code)) return;
        if (this.physicalDown.has(code)) return;
        this.physicalDown.add(code);
        this.emitDown(out, this.defaultMap(code), false);
        return;
      }
      this.physicalDown.delete(code);
      const released = this.releaseInferredUp("ctrl", code, input.modifiers);
      if (this.ctrlPass && isCtrl(this.ctrlPass.physicalMod) && !this.physicalDown.has("ControlLeft") && !this.physicalDown.has("ControlRight")) {
        const remoteMod = this.ctrlPass.remoteMod;
        this.ctrlPass = null;
        this.emitUp(out, remoteMod);
        return;
      }
      if (released.matched) {
        if (released.remoteCode) this.emitUp(out, released.remoteCode);
        return;
      }
      this.emitUp(out, this.defaultMap(code));
      return;
    }

    // 4. Cmd+Tab / Shift+Cmd+Tab -> Alt+Tab / Shift+Alt+Tab (AltLeft held until Cmd releases)
    if (code === "Tab" && meta && !ctrl && !alt) {
      if (down) {
        this.physicalDown.add(code);
        if (!this.switcher) {
          const hasPhysicalMeta = this.physicalDown.has("MetaLeft") || this.physicalDown.has("MetaRight");
          const metaMod = this.activeMeta();
          if (!hasPhysicalMeta) {
            this.inferModifier("meta", metaMod, null);
          } else {
            const inferred = this.inferredMods.get("meta");
            if (inferred) inferred.remoteCode = null;
          }
          // Lift whatever Cmd was previously mapped to (ControlLeft in command mode, MetaLeft in physical mode)
          this.emitUp(out, this.defaultMap("MetaLeft"));
          this.emitUp(out, this.defaultMap("MetaRight"));
          this.emitDown(out, "AltLeft", false);
          this.switcher = { physicalMod: metaMod, remoteMod: "AltLeft" };
        }
        this.emitDown(out, "Tab");
      } else {
        this.physicalDown.delete(code);
        this.emitUp(out, "Tab");
      }
      return;
    }

    // 5. Cmd+Space -> Win (Windows Start / Search)
    if (code === "Space" && meta && !ctrl && !alt) {
      if (down) {
        const already = this.physicalDown.has(code);
        this.physicalDown.add(code);
        if (repeat || already) return;
        const hasPhysicalMeta = this.physicalDown.has("MetaLeft") || this.physicalDown.has("MetaRight");
        const metaMod = this.activeMeta();
        if (!hasPhysicalMeta) {
          this.inferModifier("meta", metaMod, null);
        } else {
          const inferred = this.inferredMods.get("meta");
          if (inferred) inferred.remoteCode = null;
        }
        this.emitUp(out, this.defaultMap("MetaLeft"));
        this.emitUp(out, this.defaultMap("MetaRight"));
        this.emitTapChord(out, [], "MetaLeft");
        this.remappedKeys.set("Space", { remoteCode: null, synthesizedMods: [] });
      }
      return;
    }

    // 6. Ctrl+Left / Ctrl+Right -> pass through cleanly as Ctrl+Left / Ctrl+Right
    if ((code === "ArrowLeft" || code === "ArrowRight") && ctrl && !meta && !alt) {
      if (down) {
        this.physicalDown.add(code);
        if (!this.ctrlPass) {
          const hasPhysicalCtrl = this.physicalDown.has("ControlLeft") || this.physicalDown.has("ControlRight");
          const ctrlMod = this.activeCtrl();
          if (!hasPhysicalCtrl) {
            this.inferModifier("ctrl", ctrlMod, null);
          } else {
            const inferred = this.inferredMods.get("ctrl");
            if (inferred) {
              if (inferred.remoteCode && inferred.remoteCode !== ctrlMod) {
                this.emitUp(out, inferred.remoteCode);
              }
              inferred.remoteCode = null;
            }
          }
          const mapped = this.defaultMap(ctrlMod);
          if (mapped !== ctrlMod) {
            this.emitUp(out, this.defaultMap("ControlLeft"));
            this.emitUp(out, this.defaultMap("ControlRight"));
          }
          this.emitDown(out, ctrlMod, false);
          this.ctrlPass = { physicalMod: ctrlMod, remoteMod: ctrlMod };
        }
        this.emitDown(out, code);
      } else {
        this.physicalDown.delete(code);
        this.emitUp(out, code);
      }
      return;
    }

    // 7. Native Ctrl+Space (or Ctrl+Up/Down) when native beat DOM modifier event
    if (native && down && ctrl && !this.physicalDown.has("ControlLeft") && !this.physicalDown.has("ControlRight")) {
      const remoteCode = this.defaultMap("ControlLeft");
      this.inferModifier("ctrl", "ControlLeft", remoteCode);
      this.emitDown(out, remoteCode, false);
    }

    if (down) {
      this.physicalDown.add(code);
      this.emitDown(out, this.defaultMap(code));
    } else {
      this.physicalDown.delete(code);
      this.emitUp(out, this.defaultMap(code));
    }
  }

  private handleMacToMac(
    input: ScreenShortcutKeyInput,
    ctrl: boolean,
    meta: boolean,
    native: boolean,
    out: ScreenKeyOutput[],
  ): void {
    const { code, down } = input;
    // If a native tap event (e.g. Cmd+Tab, Cmd+Space, Ctrl+Left) arrived before DOM saw the modifier down,
    // press the modifier on target first so the target Mac receives the complete chord.
    if (native && down) {
      if (meta && !this.physicalDown.has("MetaLeft") && !this.physicalDown.has("MetaRight")) {
        this.inferModifier("meta", "MetaLeft", "MetaLeft");
        this.emitDown(out, "MetaLeft", false);
      }
      if (ctrl && !this.physicalDown.has("ControlLeft") && !this.physicalDown.has("ControlRight")) {
        this.inferModifier("ctrl", "ControlLeft", "ControlLeft");
        this.emitDown(out, "ControlLeft", false);
      }
    }
    if (isMeta(code)) {
      if (down) {
        if (this.reconcileInferredDown("meta", code)) return;
        if (this.physicalDown.has(code)) return;
        this.physicalDown.add(code);
        this.emitDown(out, this.defaultMap(code), false);
        return;
      }
      this.physicalDown.delete(code);
      const released = this.releaseInferredUp("meta", code, input.modifiers);
      if (released.matched) {
        if (released.remoteCode) this.emitUp(out, released.remoteCode);
        return;
      }
      this.emitUp(out, this.defaultMap(code));
      return;
    }
    if (isCtrl(code)) {
      if (down) {
        if (this.reconcileInferredDown("ctrl", code)) return;
        if (this.physicalDown.has(code)) return;
        this.physicalDown.add(code);
        this.emitDown(out, this.defaultMap(code), false);
        return;
      }
      this.physicalDown.delete(code);
      const released = this.releaseInferredUp("ctrl", code, input.modifiers);
      if (released.matched) {
        if (released.remoteCode) this.emitUp(out, released.remoteCode);
        return;
      }
      this.emitUp(out, this.defaultMap(code));
      return;
    }
    if (down) {
      if (screenIsModifier(code) && this.physicalDown.has(code)) return;
      this.physicalDown.add(code);
      this.emitDown(out, this.defaultMap(code));
    } else {
      this.physicalDown.delete(code);
      this.emitUp(out, this.defaultMap(code));
    }
  }
}
