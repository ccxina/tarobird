// A Linux X11 computer as the controlled (target) platform (#753): its XKB/evdev
// keycode table, shortcut buttons, modifier mapping, and X11 wheel ticks.
import { expect, it } from "vitest";
import { SCREEN_CONTROL_LINUX_CAPABILITY, screenDesktopSchema, screenKeyCodeSchema } from "../src/client-protocol/remote-screen.js";
import {
  SCREEN_LINUX_KEYCODES, SCREEN_LINUX_SHORTCUTS, SCREEN_LINUX_WHEEL_MAX, SCREEN_MAC_KEYCODES,
  screenControllerCode, screenIsModifier, screenModifierModeApplies, screenShortcutEvents, screenShortcuts, screenWheelToLinux,
} from "../src/client-protocol/screen-keys.js";
import { ScreenFullscreenShortcutMapper, screenFullscreenShortcutSummary } from "../src/client-protocol/screen-fullscreen-shortcuts.js";

it("every key the protocol accepts has one unique Linux XKB/evdev keycode (8..255)", () => {
  expect(Object.keys(SCREEN_LINUX_KEYCODES).sort()).toEqual(Object.keys(SCREEN_MAC_KEYCODES).sort());
  const values = Object.values(SCREEN_LINUX_KEYCODES);
  expect(new Set(values).size).toBe(values.length);
  for (const [code, value] of Object.entries(SCREEN_LINUX_KEYCODES)) {
    expect(screenKeyCodeSchema.safeParse(code).success, code).toBe(true);
    expect(Number.isInteger(value) && value >= 8 && value <= 255, code).toBe(true);
  }
  expect(SCREEN_LINUX_KEYCODES).toMatchObject({
    Escape: 0x09, Digit1: 0x0a, Digit0: 0x13, Backspace: 0x16, Tab: 0x17, Enter: 0x24, Space: 0x41,
    KeyA: 0x26, KeyC: 0x36, KeyQ: 0x18, KeyZ: 0x34,
    ControlLeft: 0x25, ControlRight: 0x69, ShiftLeft: 0x32, ShiftRight: 0x3e, AltLeft: 0x40, AltRight: 0x6c, MetaLeft: 0x85, MetaRight: 0x86,
    ArrowUp: 0x6f, ArrowLeft: 0x71, ArrowRight: 0x72, ArrowDown: 0x74, Delete: 0x77, F1: 0x43, F4: 0x46, F12: 0x60,
  });
  for (const code of Object.keys(SCREEN_LINUX_KEYCODES)) {
    expect(screenIsModifier(code), code).toBe(/^(Control|Shift|Alt|Meta)(Left|Right)$/.test(code));
  }
});

it("a Mac keyboard maps Command to Ctrl on a Linux target; a Windows/Linux keyboard is not remapped", () => {
  const swap: Record<string, string> = { ControlLeft: "MetaLeft", ControlRight: "MetaRight", MetaLeft: "ControlLeft", MetaRight: "ControlRight" };
  for (const code of [...Object.keys(SCREEN_LINUX_KEYCODES), "Unidentified"]) {
    expect(screenControllerCode(code, "mac", "command", "linux")).toBe(swap[code] ?? code);
    expect(screenControllerCode(code, "mac", "physical", "linux")).toBe(code);
    for (const mode of ["command", "physical"] as const) {
      expect(screenControllerCode(code, "windows", mode, "linux")).toBe(code);
    }
  }
  expect(screenModifierModeApplies("mac", "linux")).toBe(true);
  expect(screenModifierModeApplies("windows", "linux")).toBe(false);
});

it("Linux shortcut buttons use only layout-independent keys and fullscreen summary covers Mac and Windows/Linux controllers", () => {
  const fixed = /^(Escape|Tab|Space|Enter|Backspace|Delete|Insert|Home|End|PageUp|PageDown|Arrow(Left|Right|Up|Down)|F\d{1,2}|(Control|Shift|Alt|Meta)(Left|Right))$/;
  expect(screenShortcuts("linux")).toBe(SCREEN_LINUX_SHORTCUTS);
  for (const shortcut of SCREEN_LINUX_SHORTCUTS) {
    for (const code of shortcut.codes) expect(fixed.test(code), `${shortcut.id}: ${code}`).toBe(true);
    expect(shortcut.label.zh && shortcut.label.en && shortcut.label.ja, shortcut.id).toBeTruthy();
    const events = screenShortcutEvents(shortcut.codes);
    expect(events.map(e => e.code)).toEqual([...shortcut.codes, ...[...shortcut.codes].reverse()]);
  }
  expect(screenFullscreenShortcutSummary("mac", "linux").map(item => item.to)).toContain("Super");
  expect(screenFullscreenShortcutSummary("windows", "linux").map(item => item.to)).toContain("Super");
  const mapper = new ScreenFullscreenShortcutMapper({ controller: "mac", target: "linux", modifierMode: "command", fullscreenShortcutsEnabled: true });
  expect(mapper.handleKey({ code: "MetaLeft", down: true, native: true }).events).toEqual([{ code: "ControlLeft", down: true }]);
  expect(mapper.reset()).toEqual([{ code: "ControlLeft", down: false }]);
});

it("wheel pixels convert into discrete X11 wheel clicks with carry and clamping", () => {
  expect(screenWheelToLinux(0, 100)).toMatchObject({ vertical: -1, horizontal: 0 });
  expect(screenWheelToLinux(0, -100)).toMatchObject({ vertical: 1, horizontal: 0 });
  expect(screenWheelToLinux(100, 0)).toMatchObject({ vertical: 0, horizontal: 1 });
  expect(screenWheelToLinux(-100, 0)).toMatchObject({ vertical: 0, horizontal: -1 });
  expect(screenWheelToLinux(5000, -5000)).toMatchObject({ vertical: SCREEN_LINUX_WHEEL_MAX, horizontal: SCREEN_LINUX_WHEEL_MAX });

  let carry: { vertical: number; horizontal: number } | undefined;
  let total = 0;
  for (let i = 0; i < 4; i++) {
    const next = screenWheelToLinux(0, 30, carry);
    carry = next.carry;
    total += next.vertical;
  }
  expect(total).toBe(-1);
  expect(carry!.vertical).toBeCloseTo(-0.2);
});

it("the protocol accepts linux as a screen target platform and defines screen-linux-v1", () => {
  expect(screenDesktopSchema.shape.platform.safeParse("linux").success).toBe(true);
  expect(SCREEN_CONTROL_LINUX_CAPABILITY).toBe("screen-linux-v1");
});
