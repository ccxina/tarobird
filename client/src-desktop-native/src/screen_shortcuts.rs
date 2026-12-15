//! Remote screen fullscreen system-shortcut capture (controller side, #760).
//!
//! - Windows: `WH_KEYBOARD_LL` hook installed ONLY while fullscreen + control
//!   active + viewer focused. Swallows OS-handled shortcuts (`Alt+Tab`, `Alt`,
//!   `Alt+F4`, `Win` / `Win+*`, `Ctrl+Esc`, `PrintScreen`) and delivers them in
//!   hardware order via a bounded channel. Never captures `Ctrl+Alt+Del`,
//!   `Win+L`, or the escape hatch `Ctrl+Alt+Shift+Esc`.
//! - macOS: opt-in active session `CGEventTap` (requires Accessibility / Input
//!   Monitoring permission) installed ONLY while fullscreen + control active +
//!   viewer focused. Swallows `Cmd+Tab`, `Cmd+Space`, `Ctrl+Arrow*`, and
//!   `Ctrl+Space`. Never captures `Ctrl+Alt+Shift+Esc`.
//!
//! Pure filter state machines and scan/keycode tables live outside `#[cfg]` so
//! every rule is unit-tested on any host without touching the live desktop.

use std::collections::BTreeSet;
use std::sync::{
    atomic::{AtomicBool, AtomicU32, AtomicUsize, Ordering},
    Arc, Mutex,
};
use tokio::sync::mpsc;

/// Modifier bitmask carried on captured native events so the renderer mapper
/// knows OS modifier state even if a native event beats a DOM modifier event.
pub mod mod_flag {
    pub const CTRL: u8 = 1;
    pub const ALT: u8 = 2;
    pub const SHIFT: u8 = 4;
    pub const META: u8 = 8;
}

/// One captured physical key event forwarded to Electron main → renderer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CapturedKey {
    pub code: String,
    pub down: bool,
    pub repeat: bool,
    pub modifiers: u8,
    pub escape_hatch: bool,
}

/// Current capability and permission snapshot for native shortcut capture.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CaptureStatus {
    pub supported: bool,
    pub active: bool,
    pub failed: bool,
    pub accessibility: bool,
    pub input_monitoring: bool,
}

const EVENT_CHANNEL_CAPACITY: usize = 256;

// ---------------- Windows pure filter ----------------

#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub mod win_vk {
    pub const TAB: u32 = 0x09;
    pub const ESCAPE: u32 = 0x1B;
    pub const SPACE: u32 = 0x20;
    pub const SNAPSHOT: u32 = 0x2C;
    pub const DELETE: u32 = 0x2E;
    pub const KEY_L: u32 = 0x4C;
    pub const LWIN: u32 = 0x5B;
    pub const RWIN: u32 = 0x5C;
    pub const F4: u32 = 0x73;
    pub const LSHIFT: u32 = 0xA0;
    pub const RSHIFT: u32 = 0xA1;
    pub const LCONTROL: u32 = 0xA2;
    pub const RCONTROL: u32 = 0xA3;
    pub const LMENU: u32 = 0xA4;
    pub const RMENU: u32 = 0xA5;
}

/// Converts a Windows `KBDLLHOOKSTRUCT` (`vkCode`, `scanCode`, `LLKHF_EXTENDED`)
/// to its W3C `KeyboardEvent.code` (inverse of `SCREEN_WINDOWS_SCANCODES` plus
/// `"PrintScreen"`).
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub fn windows_key_code(vk: u32, scan: u32, extended: bool) -> Option<&'static str> {
    match vk {
        win_vk::LWIN => return Some("MetaLeft"),
        win_vk::RWIN => return Some("MetaRight"),
        win_vk::LMENU => return Some("AltLeft"),
        win_vk::RMENU => return Some("AltRight"),
        win_vk::LCONTROL => return Some("ControlLeft"),
        win_vk::RCONTROL => return Some("ControlRight"),
        win_vk::LSHIFT => return Some("ShiftLeft"),
        win_vk::RSHIFT => return Some("ShiftRight"),
        win_vk::SNAPSHOT => return Some("PrintScreen"),
        _ => {}
    }
    let descriptor = ((scan & 0x7f) as u16) | if extended { 0x100 } else { 0 };
    match descriptor {
        0x1e => Some("KeyA"),
        0x1f => Some("KeyS"),
        0x20 => Some("KeyD"),
        0x21 => Some("KeyF"),
        0x23 => Some("KeyH"),
        0x22 => Some("KeyG"),
        0x2c => Some("KeyZ"),
        0x2d => Some("KeyX"),
        0x2e => Some("KeyC"),
        0x2f => Some("KeyV"),
        0x30 => Some("KeyB"),
        0x10 => Some("KeyQ"),
        0x11 => Some("KeyW"),
        0x12 => Some("KeyE"),
        0x13 => Some("KeyR"),
        0x15 => Some("KeyY"),
        0x14 => Some("KeyT"),
        0x18 => Some("KeyO"),
        0x16 => Some("KeyU"),
        0x17 => Some("KeyI"),
        0x19 => Some("KeyP"),
        0x26 => Some("KeyL"),
        0x24 => Some("KeyJ"),
        0x25 => Some("KeyK"),
        0x31 => Some("KeyN"),
        0x32 => Some("KeyM"),
        0x02 => Some("Digit1"),
        0x03 => Some("Digit2"),
        0x04 => Some("Digit3"),
        0x05 => Some("Digit4"),
        0x07 => Some("Digit6"),
        0x06 => Some("Digit5"),
        0x0a => Some("Digit9"),
        0x08 => Some("Digit7"),
        0x09 => Some("Digit8"),
        0x0b => Some("Digit0"),
        0x0d => Some("Equal"),
        0x0c => Some("Minus"),
        0x1b => Some("BracketRight"),
        0x1a => Some("BracketLeft"),
        0x28 => Some("Quote"),
        0x27 => Some("Semicolon"),
        0x2b => Some("Backslash"),
        0x33 => Some("Comma"),
        0x35 => Some("Slash"),
        0x34 => Some("Period"),
        0x29 => Some("Backquote"),
        0x56 => Some("IntlBackslash"),
        0x1c => Some("Enter"),
        0x0f => Some("Tab"),
        0x39 => Some("Space"),
        0x0e => Some("Backspace"),
        0x01 => Some("Escape"),
        0x153 => Some("Delete"),
        0x152 => Some("Insert"),
        0x147 => Some("Home"),
        0x14f => Some("End"),
        0x149 => Some("PageUp"),
        0x151 => Some("PageDown"),
        0x14b => Some("ArrowLeft"),
        0x14d => Some("ArrowRight"),
        0x150 => Some("ArrowDown"),
        0x148 => Some("ArrowUp"),
        0x3a => Some("CapsLock"),
        0x3b => Some("F1"),
        0x3c => Some("F2"),
        0x3d => Some("F3"),
        0x3e => Some("F4"),
        0x3f => Some("F5"),
        0x40 => Some("F6"),
        0x41 => Some("F7"),
        0x42 => Some("F8"),
        0x43 => Some("F9"),
        0x44 => Some("F10"),
        0x57 => Some("F11"),
        0x58 => Some("F12"),
        0x64 => Some("F13"),
        0x65 => Some("F14"),
        0x66 => Some("F15"),
        0x67 => Some("F16"),
        0x68 => Some("F17"),
        0x69 => Some("F18"),
        0x6a => Some("F19"),
        0x52 => Some("Numpad0"),
        0x4f => Some("Numpad1"),
        0x50 => Some("Numpad2"),
        0x51 => Some("Numpad3"),
        0x4b => Some("Numpad4"),
        0x4c => Some("Numpad5"),
        0x4d => Some("Numpad6"),
        0x47 => Some("Numpad7"),
        0x48 => Some("Numpad8"),
        0x49 => Some("Numpad9"),
        0x53 => Some("NumpadDecimal"),
        0x37 => Some("NumpadMultiply"),
        0x4e => Some("NumpadAdd"),
        0x135 => Some("NumpadDivide"),
        0x11c => Some("NumpadEnter"),
        0x4a => Some("NumpadSubtract"),
        0x59 => Some("NumpadEqual"),
        0x45 | 0x145 => Some("NumLock"),
        _ => match vk {
            win_vk::TAB => Some("Tab"),
            win_vk::ESCAPE => Some("Escape"),
            win_vk::SPACE => Some("Space"),
            win_vk::DELETE => Some("Delete"),
            win_vk::F4 => Some("F4"),
            _ => None,
        },
    }
}

#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WindowsKeyInput {
    pub vk: u32,
    pub scan: u32,
    pub extended: bool,
    pub down: bool,
    pub injected: bool,
    pub foreground: bool,
    pub os_ctrl: bool,
    pub os_alt: bool,
    pub os_shift: bool,
    pub os_win: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FilterVerdict {
    /// Let the OS and browser process this key normally.
    Pass,
    /// Swallow the key so the OS does not handle it, and forward to the viewer.
    Swallow(CapturedKey),
    /// Swallow the key silently (e.g. matching key-up of escape hatch).
    SwallowQuiet,
    /// Pass the event to the OS/browser, AND emit a notification event (e.g. macOS modifier up or OS-reserved escape hatch).
    PassAndEmit(CapturedKey),
}

/// Stateful per-generation filter for the Windows `WH_KEYBOARD_LL` hook.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
#[derive(Default)]
pub struct WindowsShortcutFilter {
    lctrl: bool,
    rctrl: bool,
    lalt: bool,
    ralt: bool,
    lshift: bool,
    rshift: bool,
    lwin: bool,
    rwin: bool,
    swallowed: BTreeSet<&'static str>,
    passed: BTreeSet<&'static str>,
    pressed: BTreeSet<&'static str>,
    swallowed_escape_hatch: bool,
}

#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
impl WindowsShortcutFilter {
    fn reset(&mut self) {
        self.lctrl = false;
        self.rctrl = false;
        self.lalt = false;
        self.ralt = false;
        self.lshift = false;
        self.rshift = false;
        self.lwin = false;
        self.rwin = false;
        self.swallowed.clear();
        self.passed.clear();
        self.pressed.clear();
        self.swallowed_escape_hatch = false;
    }

    fn update_modifier(&mut self, vk: u32, down: bool) {
        match vk {
            win_vk::LCONTROL => self.lctrl = down,
            win_vk::RCONTROL => self.rctrl = down,
            win_vk::LMENU => self.lalt = down,
            win_vk::RMENU => self.ralt = down,
            win_vk::LSHIFT => self.lshift = down,
            win_vk::RSHIFT => self.rshift = down,
            win_vk::LWIN => self.lwin = down,
            win_vk::RWIN => self.rwin = down,
            _ => {}
        }
    }

    fn modifier_bits(&self, input: &WindowsKeyInput) -> u8 {
        let mut bits = 0u8;
        if self.lctrl || self.rctrl || input.os_ctrl {
            bits |= mod_flag::CTRL;
        }
        if self.lalt || self.ralt || input.os_alt {
            bits |= mod_flag::ALT;
        }
        if self.lshift || self.rshift || input.os_shift {
            bits |= mod_flag::SHIFT;
        }
        if self.lwin || self.rwin || input.os_win {
            bits |= mod_flag::META;
        }
        bits
    }

    pub fn process(&mut self, input: WindowsKeyInput) -> FilterVerdict {
        if input.injected {
            return FilterVerdict::Pass;
        }
        let code = windows_key_code(input.vk, input.scan, input.extended);

        if !input.foreground {
            if !input.down {
                self.update_modifier(input.vk, false);
                if let Some(code) = code {
                    self.swallowed.remove(code);
                    self.passed.remove(code);
                    self.pressed.remove(code);
                }
                if input.vk == win_vk::ESCAPE {
                    self.swallowed_escape_hatch = false;
                }
            }
            return FilterVerdict::Pass;
        }

        let ctrl = self.lctrl || self.rctrl || input.os_ctrl;
        let alt = self.lalt || self.ralt || input.os_alt;
        let shift = self.lshift || self.rshift || input.os_shift;
        let win = self.lwin || self.rwin || input.os_win;

        // Escape hatch: Ctrl+Alt+Shift+Esc NEVER goes to the remote computer.
        // Swallow Escape so Windows never sees Ctrl+Shift+Esc (Task Manager)
        // when Alt was already swallowed, and immediately signal release.
        if input.vk == win_vk::ESCAPE {
            if input.down && ctrl && alt && shift {
                self.swallowed_escape_hatch = true;
                return FilterVerdict::Swallow(CapturedKey {
                    code: "Escape".into(),
                    down: true,
                    repeat: false,
                    modifiers: mod_flag::CTRL | mod_flag::ALT | mod_flag::SHIFT,
                    escape_hatch: true,
                });
            }
            if !input.down && self.swallowed_escape_hatch {
                self.swallowed_escape_hatch = false;
                return FilterVerdict::SwallowQuiet;
            }
        }

        // OS-reserved keys: never forwarded to the remote computer. Pass the key
        // through to Windows and immediately trigger the local escape hatch so the
        // hook unhooks and remote control releases cleanly (no stuck modifiers across
        // Secure Desktop / lock switches).
        if input.vk == win_vk::DELETE && ctrl && alt {
            if input.down {
                let modifiers = self.modifier_bits(&input);
                self.reset();
                return FilterVerdict::PassAndEmit(CapturedKey {
                    code: "Delete".into(),
                    down: true,
                    repeat: false,
                    modifiers,
                    escape_hatch: true,
                });
            }
            return FilterVerdict::Pass;
        }
        if input.vk == win_vk::KEY_L && win {
            if input.down {
                let modifiers = self.modifier_bits(&input);
                self.reset();
                return FilterVerdict::PassAndEmit(CapturedKey {
                    code: "KeyL".into(),
                    down: true,
                    repeat: false,
                    modifiers,
                    escape_hatch: true,
                });
            }
            return FilterVerdict::Pass;
        }

        if !input.down {
            self.update_modifier(input.vk, false);
            let modifiers = self.modifier_bits(&input);
            if let Some(code) = code {
                self.pressed.remove(code);
                self.passed.remove(code);
                if self.swallowed.remove(code) {
                    return FilterVerdict::Swallow(CapturedKey {
                        code: code.into(),
                        down: false,
                        repeat: false,
                        modifiers,
                        escape_hatch: false,
                    });
                }
            }
            return FilterVerdict::Pass;
        }

        // Key down: decide before updating self modifier flags so standalone Win/Alt
        // and chords while Win/Alt/Ctrl are held are evaluated consistently.
        let is_win = matches!(input.vk, win_vk::LWIN | win_vk::RWIN);
        let is_alt = matches!(input.vk, win_vk::LMENU | win_vk::RMENU);
        let is_ctrl_esc = input.vk == win_vk::ESCAPE && ctrl && !alt && !shift;
        let is_print_screen = input.vk == win_vk::SNAPSHOT;
        let should_swallow = is_win || is_alt || win || alt || is_ctrl_esc || is_print_screen;

        self.update_modifier(input.vk, true);
        let modifiers = self.modifier_bits(&input);

        // If this key's initial key-down was passed through to Windows (e.g. Shift
        // or Ctrl pressed before Alt/Win), keep passing auto-repeats through so its
        // key-up is never swallowed and local modifiers cannot stick.
        if let Some(code) = code {
            if self.passed.contains(code) {
                return FilterVerdict::Pass;
            }
        }

        if !should_swallow {
            if let Some(code) = code {
                self.passed.insert(code);
            }
            return FilterVerdict::Pass;
        }

        if let Some(code) = code {
            let repeat = !self.pressed.insert(code);
            self.swallowed.insert(code);
            FilterVerdict::Swallow(CapturedKey {
                code: code.into(),
                down: true,
                repeat,
                modifiers,
                escape_hatch: false,
            })
        } else {
            FilterVerdict::SwallowQuiet
        }
    }
}

// ---------------- macOS pure filter ----------------

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub mod mac_const {
    pub const KEY_DOWN: u32 = 10;
    pub const KEY_UP: u32 = 11;
    pub const FLAGS_CHANGED: u32 = 12;
    pub const FLAG_SHIFT: u64 = 0x0002_0000;
    pub const FLAG_CONTROL: u64 = 0x0004_0000;
    pub const FLAG_OPTION: u64 = 0x0008_0000;
    pub const FLAG_COMMAND: u64 = 0x0010_0000;
    pub const KEY_TAB: u16 = 0x30;
    pub const KEY_SPACE: u16 = 0x31;
    pub const KEY_ESCAPE: u16 = 0x35;
    pub const KEY_META_RIGHT: u16 = 0x36;
    pub const KEY_META_LEFT: u16 = 0x37;
    pub const KEY_CONTROL_LEFT: u16 = 0x3b;
    pub const KEY_CONTROL_RIGHT: u16 = 0x3e;
    pub const KEY_ARROW_LEFT: u16 = 0x7b;
    pub const KEY_ARROW_RIGHT: u16 = 0x7c;
    pub const KEY_ARROW_DOWN: u16 = 0x7d;
    pub const KEY_ARROW_UP: u16 = 0x7e;
    pub const TAG: i64 = 0x7461_726f_6273; // matches screen_macos::TAG
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn mac_shortcut_code(keycode: u16) -> Option<&'static str> {
    match keycode {
        mac_const::KEY_TAB => Some("Tab"),
        mac_const::KEY_SPACE => Some("Space"),
        mac_const::KEY_ESCAPE => Some("Escape"),
        mac_const::KEY_META_LEFT => Some("MetaLeft"),
        mac_const::KEY_META_RIGHT => Some("MetaRight"),
        mac_const::KEY_CONTROL_LEFT => Some("ControlLeft"),
        mac_const::KEY_CONTROL_RIGHT => Some("ControlRight"),
        mac_const::KEY_ARROW_LEFT => Some("ArrowLeft"),
        mac_const::KEY_ARROW_RIGHT => Some("ArrowRight"),
        mac_const::KEY_ARROW_DOWN => Some("ArrowDown"),
        mac_const::KEY_ARROW_UP => Some("ArrowUp"),
        _ => None,
    }
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MacKeyInput {
    pub event_kind: u32,
    pub keycode: u16,
    pub flags: u64,
    pub autorepeat: bool,
    pub user_data: i64,
    /// This App is the active (frontmost) one; the tap is session-wide.
    pub frontmost: bool,
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
#[derive(Default)]
pub struct MacShortcutFilter {
    swallowed_keys: BTreeSet<u16>,
    cmd_chord_active: bool,
    ctrl_chord_active: bool,
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
impl MacShortcutFilter {
    fn modifier_bits(flags: u64) -> u8 {
        let mut bits = 0u8;
        if flags & mac_const::FLAG_CONTROL != 0 {
            bits |= mod_flag::CTRL;
        }
        if flags & mac_const::FLAG_OPTION != 0 {
            bits |= mod_flag::ALT;
        }
        if flags & mac_const::FLAG_SHIFT != 0 {
            bits |= mod_flag::SHIFT;
        }
        if flags & mac_const::FLAG_COMMAND != 0 {
            bits |= mod_flag::META;
        }
        bits
    }

    pub fn process(&mut self, input: MacKeyInput) -> FilterVerdict {
        if input.user_data == mac_const::TAG {
            return FilterVerdict::Pass;
        }
        if !input.frontmost {
            // Another App's keys are never swallowed. Forget chords released meanwhile.
            match input.event_kind {
                mac_const::KEY_UP => {
                    self.swallowed_keys.remove(&input.keycode);
                }
                mac_const::FLAGS_CHANGED => {
                    if input.flags & mac_const::FLAG_COMMAND == 0 {
                        self.cmd_chord_active = false;
                    }
                    if input.flags & mac_const::FLAG_CONTROL == 0 {
                        self.ctrl_chord_active = false;
                    }
                }
                _ => {}
            }
            return FilterVerdict::Pass;
        }
        let cmd = input.flags & mac_const::FLAG_COMMAND != 0;
        let ctrl = input.flags & mac_const::FLAG_CONTROL != 0;
        let opt = input.flags & mac_const::FLAG_OPTION != 0;
        let shift = input.flags & mac_const::FLAG_SHIFT != 0;
        let modifiers = Self::modifier_bits(input.flags);

        match input.event_kind {
            mac_const::KEY_DOWN => {
                // Escape hatch Ctrl+Option+Shift+Esc is NEVER captured.
                if input.keycode == mac_const::KEY_ESCAPE && ctrl && opt && shift {
                    return FilterVerdict::Pass;
                }
                let is_cmd_tab = input.keycode == mac_const::KEY_TAB && cmd && !ctrl && !opt;
                let is_cmd_space = input.keycode == mac_const::KEY_SPACE && cmd && !ctrl && !opt;
                let is_ctrl_arrow = matches!(
                    input.keycode,
                    mac_const::KEY_ARROW_LEFT
                        | mac_const::KEY_ARROW_RIGHT
                        | mac_const::KEY_ARROW_DOWN
                        | mac_const::KEY_ARROW_UP
                ) && ctrl
                    && !cmd
                    && !opt;
                let is_ctrl_space = input.keycode == mac_const::KEY_SPACE && ctrl && !cmd && !opt;

                if is_cmd_tab || is_cmd_space || is_ctrl_arrow || is_ctrl_space {
                    if let Some(code) = mac_shortcut_code(input.keycode) {
                        self.swallowed_keys.insert(input.keycode);
                        if is_cmd_tab || is_cmd_space {
                            self.cmd_chord_active = true;
                        }
                        if is_ctrl_arrow || is_ctrl_space {
                            self.ctrl_chord_active = true;
                        }
                        return FilterVerdict::Swallow(CapturedKey {
                            code: code.into(),
                            down: true,
                            repeat: input.autorepeat,
                            modifiers,
                            escape_hatch: false,
                        });
                    }
                }
                FilterVerdict::Pass
            }
            mac_const::KEY_UP => {
                if self.swallowed_keys.remove(&input.keycode) {
                    if let Some(code) = mac_shortcut_code(input.keycode) {
                        return FilterVerdict::Swallow(CapturedKey {
                            code: code.into(),
                            down: false,
                            repeat: false,
                            modifiers,
                            escape_hatch: false,
                        });
                    }
                    return FilterVerdict::SwallowQuiet;
                }
                FilterVerdict::Pass
            }
            mac_const::FLAGS_CHANGED => {
                if self.cmd_chord_active && !cmd {
                    self.cmd_chord_active = false;
                    let code = if input.keycode == mac_const::KEY_META_RIGHT {
                        "MetaRight"
                    } else {
                        "MetaLeft"
                    };
                    return FilterVerdict::PassAndEmit(CapturedKey {
                        code: code.into(),
                        down: false,
                        repeat: false,
                        modifiers,
                        escape_hatch: false,
                    });
                }
                if self.ctrl_chord_active && !ctrl {
                    self.ctrl_chord_active = false;
                    let code = if input.keycode == mac_const::KEY_CONTROL_RIGHT {
                        "ControlRight"
                    } else {
                        "ControlLeft"
                    };
                    return FilterVerdict::PassAndEmit(CapturedKey {
                        code: code.into(),
                        down: false,
                        repeat: false,
                        modifiers,
                        escape_hatch: false,
                    });
                }
                FilterVerdict::Pass
            }
            _ => FilterVerdict::Pass,
        }
    }
}

// ---------------- Generation manager (platform-independent) ----------------

pub struct CaptureSession {
    pub generation: u32,
    #[cfg_attr(not(target_os = "windows"), allow(dead_code))]
    pub target_hwnd: usize,
    pub cancelled: AtomicBool,
    pub alive: AtomicBool,
    pub failed: AtomicBool,
    pub exited: AtomicBool,
    /// Platform thread wakeup handle: thread_id on Windows. (macOS exits its
    /// 50 ms `CFRunLoopRunInMode` slice directly without cross-thread `CFRunLoopStop`.)
    #[cfg_attr(not(target_os = "windows"), allow(dead_code))]
    pub wake_handle: AtomicUsize,
    sender: Mutex<Option<mpsc::Sender<CapturedKey>>>,
    receiver: tokio::sync::Mutex<mpsc::Receiver<CapturedKey>>,
}

impl CaptureSession {
    pub fn new(generation: u32, target_hwnd: usize) -> Arc<Self> {
        let (tx, rx) = mpsc::channel(EVENT_CHANNEL_CAPACITY);
        Arc::new(Self {
            generation,
            target_hwnd,
            cancelled: AtomicBool::new(false),
            alive: AtomicBool::new(false),
            failed: AtomicBool::new(false),
            exited: AtomicBool::new(false),
            wake_handle: AtomicUsize::new(0),
            sender: Mutex::new(Some(tx)),
            receiver: tokio::sync::Mutex::new(rx),
        })
    }

    /// Non-blocking enqueue from the hook/tap callback. A full queue would drop
    /// the event, and a dropped key-up leaves that key stuck on the target, so
    /// the session ends instead: the viewer drains what was queued, sees
    /// `failed`, and lifts every key it still holds.
    pub fn emit(&self, event: CapturedKey) {
        if self.cancelled.load(Ordering::Acquire) && !event.escape_hatch {
            return;
        }
        let full = match self.sender.lock() {
            Ok(guard) => guard.as_ref().is_some_and(|tx| {
                matches!(tx.try_send(event), Err(mpsc::error::TrySendError::Full(_)))
            }),
            Err(_) => false,
        };
        if full {
            self.failed.store(true, Ordering::Release);
            self.cancel();
        }
    }

    pub fn close_sender(&self) {
        if let Ok(mut guard) = self.sender.lock() {
            let _ = guard.take();
        }
    }

    pub fn cancel(&self) {
        self.cancelled.store(true, Ordering::Release);
        self.alive.store(false, Ordering::Release);
        self.close_sender();
        wake_session(self);
    }

    pub async fn next_batch(&self) -> Vec<CapturedKey> {
        let mut rx = self.receiver.lock().await;
        let Some(first) = rx.recv().await else {
            return Vec::new();
        };
        let mut out = vec![first];
        while out.len() < 32 {
            match rx.try_recv() {
                Ok(item) => out.push(item),
                Err(_) => break,
            }
        }
        out
    }
}

static NEXT_GENERATION: AtomicU32 = AtomicU32::new(1);
static ACTIVE: Mutex<Option<Arc<CaptureSession>>> = Mutex::new(None);

fn parse_window_handle(raw: Option<&str>) -> usize {
    let Some(raw) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return 0;
    };
    if let Some(hex) = raw.strip_prefix("0x").or_else(|| raw.strip_prefix("0X")) {
        usize::from_str_radix(hex, 16).unwrap_or(0)
    } else {
        raw.parse::<usize>().unwrap_or(0)
    }
}

pub fn start_with(
    window_handle: Option<&str>,
    runner: fn(Arc<CaptureSession>),
) -> Result<u32, String> {
    let mut slot = ACTIVE.lock().map_err(|_| "screen_shortcut_unavailable")?;
    if let Some(old) = slot.take() {
        old.cancel();
    }
    let generation = NEXT_GENERATION.fetch_add(1, Ordering::Relaxed);
    let session = CaptureSession::new(generation, parse_window_handle(window_handle));
    let thread_session = session.clone();
    std::thread::Builder::new()
        .name("tarobot-screen-shortcuts".into())
        .spawn(move || {
            runner(thread_session.clone());
            thread_session.alive.store(false, Ordering::Release);
            thread_session.close_sender();
            thread_session.exited.store(true, Ordering::Release);
        })
        .map_err(|_| "screen_shortcut_unavailable")?;
    *slot = Some(session);
    Ok(generation)
}

pub fn stop() {
    if let Some(old) = ACTIVE.lock().ok().and_then(|mut slot| slot.take()) {
        old.cancel();
    }
}

pub async fn next_events(generation: u32) -> Vec<CapturedKey> {
    let session = ACTIVE
        .lock()
        .ok()
        .and_then(|slot| slot.clone())
        .filter(|s| s.generation == generation);
    let Some(session) = session else {
        return Vec::new();
    };
    session.next_batch().await
}

pub fn status() -> CaptureStatus {
    let current = ACTIVE.lock().ok().and_then(|slot| slot.clone());
    let (active, failed) = current
        .map(|s| (s.alive.load(Ordering::Acquire), s.failed.load(Ordering::Acquire)))
        .unwrap_or((false, false));

    #[cfg(target_os = "windows")]
    {
        CaptureStatus {
            supported: true,
            active,
            failed,
            accessibility: true,
            input_monitoring: true,
        }
    }
    #[cfg(target_os = "macos")]
    {
        let accessibility = os_macos::accessibility_granted();
        let input_monitoring = os_macos::input_monitoring_granted();
        CaptureStatus {
            supported: true,
            active,
            failed,
            accessibility,
            input_monitoring,
        }
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        CaptureStatus {
            supported: false,
            active,
            failed,
            accessibility: false,
            input_monitoring: false,
        }
    }
}

pub fn start(window_handle: Option<&str>) -> Result<u32, String> {
    #[cfg(target_os = "windows")]
    {
        start_with(window_handle, os_windows::hook_runner)
    }
    #[cfg(target_os = "macos")]
    {
        if !os_macos::accessibility_granted() || !os_macos::input_monitoring_granted() {
            return Err("screen_shortcut_permission_required".into());
        }
        start_with(window_handle, os_macos::tap_runner)
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        let _ = window_handle;
        Err("screen_shortcut_unsupported".into())
    }
}

fn wake_session(session: &CaptureSession) {
    #[cfg(target_os = "windows")]
    os_windows::wake(session);
    #[cfg(not(target_os = "windows"))]
    let _ = session;
}

// ---------------- Windows OS hook implementation ----------------

#[cfg(target_os = "windows")]
mod os_windows {
    use super::*;
    use std::cell::RefCell;
    use windows::Win32::Foundation::{LPARAM, LRESULT, WPARAM};
    use windows::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows::Win32::System::Threading::{GetCurrentProcessId, GetCurrentThreadId};
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        GetAsyncKeyState, VK_CONTROL, VK_LWIN, VK_MENU, VK_RWIN, VK_SHIFT,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        CallNextHookEx, GetForegroundWindow, GetWindowThreadProcessId,
        MsgWaitForMultipleObjectsEx, PeekMessageW, PostThreadMessageW, SetWindowsHookExW,
        UnhookWindowsHookEx, HHOOK, KBDLLHOOKSTRUCT, LLKHF_EXTENDED, LLKHF_INJECTED, LLKHF_UP,
        MSG, MWMO_INPUTAVAILABLE, PM_REMOVE, QS_ALLINPUT, WH_KEYBOARD_LL, WM_KEYDOWN,
        WM_KEYUP, WM_QUIT, WM_SYSKEYDOWN, WM_SYSKEYUP,
    };

    struct HookContext {
        session: Arc<CaptureSession>,
        filter: WindowsShortcutFilter,
    }

    thread_local! {
        static CTX: RefCell<Option<HookContext>> = const { RefCell::new(None) };
    }

    fn is_target_foreground(target_hwnd: usize) -> bool {
        let fg = unsafe { GetForegroundWindow() };
        if fg.0.is_null() {
            return false;
        }
        if target_hwnd != 0 {
            return fg.0 as usize == target_hwnd;
        }
        let mut pid = 0u32;
        if unsafe { GetWindowThreadProcessId(fg, Some(&mut pid)) } == 0 {
            return false;
        }
        pid == unsafe { GetCurrentProcessId() }
    }

    fn async_down(vk: u16) -> bool {
        unsafe { GetAsyncKeyState(vk as i32) < 0 }
    }

    unsafe extern "system" fn keyboard_proc(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
        if code >= 0 && lparam.0 != 0 {
            let msg = wparam.0 as u32;
            if matches!(msg, WM_KEYDOWN | WM_KEYUP | WM_SYSKEYDOWN | WM_SYSKEYUP) {
                // SAFETY: for WH_KEYBOARD_LL with code >= 0, lparam points to KBDLLHOOKSTRUCT.
                let event = unsafe { &*(lparam.0 as *const KBDLLHOOKSTRUCT) };
                let swallow = CTX.with(|slot| {
                    let mut guard = slot.borrow_mut();
                    let Some(ctx) = guard.as_mut() else {
                        return false;
                    };
                    if ctx.session.cancelled.load(Ordering::Acquire) {
                        return false;
                    }
                    let down = !event.flags.contains(LLKHF_UP)
                        && matches!(msg, WM_KEYDOWN | WM_SYSKEYDOWN);
                    let input = WindowsKeyInput {
                        vk: event.vkCode,
                        scan: event.scanCode,
                        extended: event.flags.contains(LLKHF_EXTENDED),
                        down,
                        injected: event.flags.contains(LLKHF_INJECTED),
                        foreground: is_target_foreground(ctx.session.target_hwnd),
                        os_ctrl: async_down(VK_CONTROL.0),
                        os_alt: async_down(VK_MENU.0),
                        os_shift: async_down(VK_SHIFT.0),
                        os_win: async_down(VK_LWIN.0) || async_down(VK_RWIN.0),
                    };
                    match ctx.filter.process(input) {
                        FilterVerdict::Pass => false,
                        FilterVerdict::SwallowQuiet => true,
                        FilterVerdict::Swallow(captured) => {
                            let escape = captured.escape_hatch;
                            ctx.session.emit(captured);
                            if escape {
                                ctx.session.cancelled.store(true, Ordering::Release);
                                ctx.session.alive.store(false, Ordering::Release);
                                wake(&ctx.session);
                            }
                            true
                        }
                        FilterVerdict::PassAndEmit(captured) => {
                            let escape = captured.escape_hatch;
                            ctx.session.emit(captured);
                            if escape {
                                ctx.session.cancelled.store(true, Ordering::Release);
                                ctx.session.alive.store(false, Ordering::Release);
                                wake(&ctx.session);
                            }
                            false
                        }
                    }
                });
                if swallow {
                    return LRESULT(1);
                }
            }
        }
        unsafe { CallNextHookEx(None, code, wparam, lparam) }
    }

    struct HookGuard(HHOOK);
    impl Drop for HookGuard {
        fn drop(&mut self) {
            unsafe {
                let _ = UnhookWindowsHookEx(self.0);
            }
        }
    }

    pub fn wake(session: &CaptureSession) {
        let tid = session.wake_handle.load(Ordering::Acquire) as u32;
        if tid != 0 {
            unsafe {
                let _ = PostThreadMessageW(tid, WM_QUIT, WPARAM(0), LPARAM(0));
            }
        }
    }

    pub fn hook_runner(session: Arc<CaptureSession>) {
        let tid = unsafe { GetCurrentThreadId() } as usize;
        session.wake_handle.store(tid, Ordering::Release);
        let module = unsafe { GetModuleHandleW(None) }.ok().map(|m| m.into());
        let Some(_hook) = unsafe {
            SetWindowsHookExW(WH_KEYBOARD_LL, Some(keyboard_proc), module, 0)
        }
        .ok()
        .map(HookGuard) else {
            session.failed.store(true, Ordering::Release);
            session.wake_handle.store(0, Ordering::Release);
            return;
        };
        if session.cancelled.load(Ordering::Acquire) {
            session.wake_handle.store(0, Ordering::Release);
            return;
        }
        CTX.with(|slot| {
            *slot.borrow_mut() = Some(HookContext {
                session: session.clone(),
                filter: WindowsShortcutFilter::default(),
            });
        });
        session.alive.store(true, Ordering::Release);
        let mut msg = MSG::default();
        while !session.cancelled.load(Ordering::Acquire) {
            unsafe {
                MsgWaitForMultipleObjectsEx(None, 25, QS_ALLINPUT, MWMO_INPUTAVAILABLE);
                while PeekMessageW(&mut msg, None, 0, 0, PM_REMOVE).as_bool() {
                    if msg.message == WM_QUIT {
                        break;
                    }
                }
            }
        }
        session.alive.store(false, Ordering::Release);
        session.wake_handle.store(0, Ordering::Release);
        CTX.with(|slot| {
            *slot.borrow_mut() = None;
        });
    }
}

// ---------------- macOS OS event tap implementation ----------------

#[cfg(target_os = "macos")]
mod os_macos {
    use super::*;
    use std::ffi::c_void;

    type CFTypeRef = *const c_void;
    type CFMachPortRef = *mut c_void;
    type CGEventRef = *mut c_void;
    type TapCallback = extern "C" fn(*mut c_void, u32, CGEventRef, *mut c_void) -> CGEventRef;

    #[link(name = "ApplicationServices", kind = "framework")]
    unsafe extern "C" {
        fn AXIsProcessTrusted() -> bool;
    }
    #[link(name = "CoreGraphics", kind = "framework")]
    unsafe extern "C" {
        fn CGEventTapCreate(
            tap: u32,
            place: u32,
            options: u32,
            mask: u64,
            callback: TapCallback,
            info: *mut c_void,
        ) -> CFMachPortRef;
        fn CGEventTapEnable(tap: CFMachPortRef, enable: bool);
        fn CGEventGetFlags(event: CGEventRef) -> u64;
        fn CGEventGetIntegerValueField(event: CGEventRef, field: u32) -> i64;
        fn CGPreflightListenEventAccess() -> bool;
    }
    #[link(name = "CoreFoundation", kind = "framework")]
    unsafe extern "C" {
        static kCFRunLoopCommonModes: CFTypeRef;
        static kCFRunLoopDefaultMode: CFTypeRef;
        fn CFRunLoopGetCurrent() -> CFTypeRef;
        fn CFRunLoopAddSource(run_loop: CFTypeRef, source: CFTypeRef, mode: CFTypeRef);
        fn CFRunLoopRunInMode(
            mode: CFTypeRef,
            seconds: f64,
            return_after_source_handled: bool,
        ) -> i32;
        fn CFMachPortCreateRunLoopSource(
            alloc: CFTypeRef,
            port: CFMachPortRef,
            order: isize,
        ) -> CFTypeRef;
        fn CFMachPortInvalidate(port: CFMachPortRef);
        fn CFRelease(value: CFTypeRef);
    }

    const FIELD_AUTOREPEAT: u32 = 8;
    const FIELD_KEYCODE: u32 = 9;
    const FIELD_USER_DATA: u32 = 42;
    const TAP_DISABLED_BY_TIMEOUT: u32 = 0xFFFF_FFFE;
    const TAP_DISABLED_BY_USER_INPUT: u32 = 0xFFFF_FFFF;

    pub fn accessibility_granted() -> bool {
        unsafe { AXIsProcessTrusted() }
    }

    pub fn input_monitoring_granted() -> bool {
        unsafe { CGPreflightListenEventAccess() }
    }

    /// Whether this App is the active one. Unknown counts as not frontmost, so
    /// the tap never swallows keys meant for another App.
    fn app_is_frontmost() -> bool {
        use objc2::rc::{autoreleasepool, Retained};
        use objc2::runtime::{AnyClass, AnyObject, Bool};
        autoreleasepool(|_| {
            let Some(class) = AnyClass::get(c"NSRunningApplication") else {
                return false;
            };
            let app: Option<Retained<AnyObject>> =
                unsafe { objc2::msg_send![class, currentApplication] };
            let Some(app) = app else {
                return false;
            };
            let active: Bool = unsafe { objc2::msg_send![&app, isActive] };
            active.as_bool()
        })
    }

    struct TapContext {
        session: Arc<CaptureSession>,
        tap: AtomicUsize,
        filter: Mutex<MacShortcutFilter>,
    }

    extern "C" fn tap_callback(
        _proxy: *mut c_void,
        event_kind: u32,
        event: CGEventRef,
        info: *mut c_void,
    ) -> CGEventRef {
        if info.is_null() {
            return event;
        }
        // SAFETY: `info` points to `TapContext` kept alive on the tap thread's stack
        // for the entire lifetime of the Mach port and run loop.
        let ctx = unsafe { &*(info as *const TapContext) };
        if ctx.session.cancelled.load(Ordering::Acquire) {
            return event;
        }
        if event_kind == TAP_DISABLED_BY_TIMEOUT || event_kind == TAP_DISABLED_BY_USER_INPUT {
            let tap = ctx.tap.load(Ordering::Acquire);
            if tap != 0 && !ctx.session.cancelled.load(Ordering::Acquire) {
                unsafe { CGEventTapEnable(tap as CFMachPortRef, true) };
            }
            return event;
        }
        if event.is_null() {
            return event;
        }
        let input = MacKeyInput {
            event_kind,
            keycode: unsafe { CGEventGetIntegerValueField(event, FIELD_KEYCODE) } as u16,
            flags: unsafe { CGEventGetFlags(event) },
            autorepeat: unsafe { CGEventGetIntegerValueField(event, FIELD_AUTOREPEAT) } != 0,
            user_data: unsafe { CGEventGetIntegerValueField(event, FIELD_USER_DATA) },
            frontmost: app_is_frontmost(),
        };
        let verdict = match ctx.filter.lock() {
            Ok(mut filter) => filter.process(input),
            Err(_) => FilterVerdict::Pass,
        };
        match verdict {
            FilterVerdict::Pass => event,
            FilterVerdict::SwallowQuiet => std::ptr::null_mut(),
            FilterVerdict::Swallow(captured) => {
                ctx.session.emit(captured);
                std::ptr::null_mut()
            }
            FilterVerdict::PassAndEmit(captured) => {
                ctx.session.emit(captured);
                event
            }
        }
    }

    pub fn tap_runner(session: Arc<CaptureSession>) {
        let ctx = TapContext {
            session: session.clone(),
            tap: AtomicUsize::new(0),
            filter: Mutex::new(MacShortcutFilter::default()),
        };
        let mask = (1u64 << mac_const::KEY_DOWN)
            | (1u64 << mac_const::KEY_UP)
            | (1u64 << mac_const::FLAGS_CHANGED);
        unsafe {
            // kCGSessionEventTap = 1, kCGHeadInsertEventTap = 0, kCGEventTapOptionDefault = 0 (active)
            let tap = CGEventTapCreate(
                1,
                0,
                0,
                mask,
                tap_callback,
                &ctx as *const TapContext as *mut c_void,
            );
            if tap.is_null() {
                session.failed.store(true, Ordering::Release);
                return;
            }
            let source = CFMachPortCreateRunLoopSource(std::ptr::null(), tap, 0);
            if source.is_null() || session.cancelled.load(Ordering::Acquire) {
                CFMachPortInvalidate(tap);
                if !source.is_null() {
                    CFRelease(source);
                }
                CFRelease(tap as CFTypeRef);
                if source.is_null() {
                    session.failed.store(true, Ordering::Release);
                }
                return;
            }
            let run_loop = CFRunLoopGetCurrent();
            ctx.tap.store(tap as usize, Ordering::Release);
            CFRunLoopAddSource(run_loop, source, kCFRunLoopCommonModes);
            CGEventTapEnable(tap, true);
            session.alive.store(true, Ordering::Release);
            while !session.cancelled.load(Ordering::Acquire) {
                CFRunLoopRunInMode(kCFRunLoopDefaultMode, 0.05, false);
            }
            session.alive.store(false, Ordering::Release);
            ctx.tap.store(0, Ordering::Release);
            CGEventTapEnable(tap, false);
            CFMachPortInvalidate(tap);
            CFRelease(source);
            CFRelease(tap as CFTypeRef);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn win_input(vk: u32, scan: u32, extended: bool, down: bool) -> WindowsKeyInput {
        WindowsKeyInput {
            vk,
            scan,
            extended,
            down,
            injected: false,
            foreground: true,
            os_ctrl: false,
            os_alt: false,
            os_shift: false,
            os_win: false,
        }
    }

    #[test]
    fn windows_filter_swallows_alt_tab_with_repeated_taps_and_releases_cleanly() {
        let mut f = WindowsShortcutFilter::default();
        assert_eq!(
            f.process(win_input(win_vk::LMENU, 0x38, false, true)),
            FilterVerdict::Swallow(CapturedKey {
                code: "AltLeft".into(),
                down: true,
                repeat: false,
                modifiers: mod_flag::ALT,
                escape_hatch: false,
            })
        );
        // First Tab tap
        assert_eq!(
            f.process(win_input(win_vk::TAB, 0x0f, false, true)),
            FilterVerdict::Swallow(CapturedKey {
                code: "Tab".into(),
                down: true,
                repeat: false,
                modifiers: mod_flag::ALT,
                escape_hatch: false,
            })
        );
        assert_eq!(
            f.process(win_input(win_vk::TAB, 0x0f, false, false)),
            FilterVerdict::Swallow(CapturedKey {
                code: "Tab".into(),
                down: false,
                repeat: false,
                modifiers: mod_flag::ALT,
                escape_hatch: false,
            })
        );
        // Second Tab tap while Alt still held
        assert_eq!(
            f.process(win_input(win_vk::TAB, 0x0f, false, true)),
            FilterVerdict::Swallow(CapturedKey {
                code: "Tab".into(),
                down: true,
                repeat: false,
                modifiers: mod_flag::ALT,
                escape_hatch: false,
            })
        );
        assert_eq!(
            f.process(win_input(win_vk::TAB, 0x0f, false, false)),
            FilterVerdict::Swallow(CapturedKey {
                code: "Tab".into(),
                down: false,
                repeat: false,
                modifiers: mod_flag::ALT,
                escape_hatch: false,
            })
        );
        // Alt release
        assert_eq!(
            f.process(win_input(win_vk::LMENU, 0x38, false, false)),
            FilterVerdict::Swallow(CapturedKey {
                code: "AltLeft".into(),
                down: false,
                repeat: false,
                modifiers: 0,
                escape_hatch: false,
            })
        );
        // Plain Tab afterward passes through normally
        assert_eq!(
            f.process(win_input(win_vk::TAB, 0x0f, false, true)),
            FilterVerdict::Pass
        );
    }

    #[test]
    fn windows_filter_swallows_win_alone_win_combos_alt_f4_ctrl_esc_and_print_screen() {
        let mut f = WindowsShortcutFilter::default();
        // Win + D
        assert!(matches!(
            f.process(win_input(win_vk::LWIN, 0x5b, true, true)),
            FilterVerdict::Swallow(CapturedKey { ref code, down: true, .. }) if code == "MetaLeft"
        ));
        assert!(matches!(
            f.process(win_input(0x44, 0x20, false, true)),
            FilterVerdict::Swallow(CapturedKey { ref code, down: true, .. }) if code == "KeyD"
        ));
        assert!(matches!(
            f.process(win_input(0x44, 0x20, false, false)),
            FilterVerdict::Swallow(CapturedKey { ref code, down: false, .. }) if code == "KeyD"
        ));
        assert!(matches!(
            f.process(win_input(win_vk::LWIN, 0x5b, true, false)),
            FilterVerdict::Swallow(CapturedKey { ref code, down: false, .. }) if code == "MetaLeft"
        ));
        // Alt + F4
        assert!(matches!(
            f.process(win_input(win_vk::LMENU, 0x38, false, true)),
            FilterVerdict::Swallow(CapturedKey { ref code, down: true, .. }) if code == "AltLeft"
        ));
        assert!(matches!(
            f.process(win_input(win_vk::F4, 0x3e, false, true)),
            FilterVerdict::Swallow(CapturedKey { ref code, down: true, .. }) if code == "F4"
        ));
        assert!(matches!(
            f.process(win_input(win_vk::F4, 0x3e, false, false)),
            FilterVerdict::Swallow(CapturedKey { ref code, down: false, .. }) if code == "F4"
        ));
        assert!(matches!(
            f.process(win_input(win_vk::LMENU, 0x38, false, false)),
            FilterVerdict::Swallow(CapturedKey { ref code, down: false, .. }) if code == "AltLeft"
        ));
        // Ctrl + Esc
        assert_eq!(f.process(win_input(win_vk::LCONTROL, 0x1d, false, true)), FilterVerdict::Pass);
        assert!(matches!(
            f.process(win_input(win_vk::ESCAPE, 0x01, false, true)),
            FilterVerdict::Swallow(CapturedKey { ref code, down: true, escape_hatch: false, .. }) if code == "Escape"
        ));
        assert!(matches!(
            f.process(win_input(win_vk::ESCAPE, 0x01, false, false)),
            FilterVerdict::Swallow(CapturedKey { ref code, down: false, .. }) if code == "Escape"
        ));
        assert_eq!(f.process(win_input(win_vk::LCONTROL, 0x1d, false, false)), FilterVerdict::Pass);
        // PrintScreen
        assert!(matches!(
            f.process(win_input(win_vk::SNAPSHOT, 0x37, true, true)),
            FilterVerdict::Swallow(CapturedKey { ref code, down: true, .. }) if code == "PrintScreen"
        ));
        assert!(matches!(
            f.process(win_input(win_vk::SNAPSHOT, 0x37, true, false)),
            FilterVerdict::Swallow(CapturedKey { ref code, down: false, .. }) if code == "PrintScreen"
        ));
    }

    #[test]
    fn windows_filter_never_forwards_escape_hatch_ctrl_alt_del_or_win_l() {
        let mut f = WindowsShortcutFilter::default();
        // Ctrl+Alt+Shift+Esc signals escape hatch (and swallows Esc so Task Manager never opens)
        assert_eq!(f.process(win_input(win_vk::LCONTROL, 0x1d, false, true)), FilterVerdict::Pass);
        assert_eq!(f.process(win_input(win_vk::LSHIFT, 0x2a, false, true)), FilterVerdict::Pass);
        assert!(matches!(
            f.process(win_input(win_vk::LMENU, 0x38, false, true)),
            FilterVerdict::Swallow(CapturedKey { ref code, down: true, .. }) if code == "AltLeft"
        ));
        assert_eq!(
            f.process(win_input(win_vk::ESCAPE, 0x01, false, true)),
            FilterVerdict::Swallow(CapturedKey {
                code: "Escape".into(),
                down: true,
                repeat: false,
                modifiers: mod_flag::CTRL | mod_flag::ALT | mod_flag::SHIFT,
                escape_hatch: true,
            })
        );
        assert_eq!(
            f.process(win_input(win_vk::ESCAPE, 0x01, false, false)),
            FilterVerdict::SwallowQuiet
        );
        // Ctrl+Alt+Del passes through to Windows and immediately triggers escape hatch + resets filter state.
        assert_eq!(
            f.process(win_input(win_vk::DELETE, 0x53, true, true)),
            FilterVerdict::PassAndEmit(CapturedKey {
                code: "Delete".into(),
                down: true,
                repeat: false,
                modifiers: mod_flag::CTRL | mod_flag::ALT | mod_flag::SHIFT,
                escape_hatch: true,
            })
        );
        assert_eq!(f.process(win_input(win_vk::DELETE, 0x53, true, false)), FilterVerdict::Pass);
        // Even if AltLeft key-up was lost on the Winlogon Secure Desktop, returning and typing passes through cleanly.
        assert_eq!(f.process(win_input(win_vk::TAB, 0x0f, false, true)), FilterVerdict::Pass);
        assert_eq!(f.process(win_input(win_vk::TAB, 0x0f, false, false)), FilterVerdict::Pass);
        assert_eq!(f.process(win_input(win_vk::F4, 0x3e, false, true)), FilterVerdict::Pass);
        assert_eq!(f.process(win_input(win_vk::F4, 0x3e, false, false)), FilterVerdict::Pass);

        // Win+L passes L through to Windows, triggers escape hatch, and resets filter state cleanly.
        assert!(matches!(
            f.process(win_input(win_vk::LWIN, 0x5b, true, true)),
            FilterVerdict::Swallow(CapturedKey { ref code, down: true, .. }) if code == "MetaLeft"
        ));
        assert_eq!(
            f.process(win_input(win_vk::KEY_L, 0x26, false, true)),
            FilterVerdict::PassAndEmit(CapturedKey {
                code: "KeyL".into(),
                down: true,
                repeat: false,
                modifiers: mod_flag::META,
                escape_hatch: true,
            })
        );
        assert_eq!(f.process(win_input(win_vk::KEY_L, 0x26, false, false)), FilterVerdict::Pass);
        assert_eq!(f.process(win_input(win_vk::LWIN, 0x5b, true, false)), FilterVerdict::Pass);
        // Normal typing afterward is never stuck with Win held.
        assert_eq!(f.process(win_input(0x41, 0x1e, false, true)), FilterVerdict::Pass);
        assert_eq!(f.process(win_input(0x41, 0x1e, false, false)), FilterVerdict::Pass);
    }

    #[test]
    fn windows_filter_never_swallows_keyup_of_passed_shift_or_ctrl_after_repeat_under_alt_or_win() {
        let mut f = WindowsShortcutFilter::default();

        // ShiftLeft held before AltLeft (e.g. Shift+Alt+Tab held >500ms causing ShiftLeft auto-repeat).
        assert_eq!(f.process(win_input(win_vk::LSHIFT, 0x2a, false, true)), FilterVerdict::Pass);
        assert!(matches!(
            f.process(win_input(win_vk::LMENU, 0x38, false, true)),
            FilterVerdict::Swallow(CapturedKey { ref code, down: true, .. }) if code == "AltLeft"
        ));
        // Auto-repeat key-downs for ShiftLeft while AltLeft is held MUST keep passing through.
        assert_eq!(f.process(win_input(win_vk::LSHIFT, 0x2a, false, true)), FilterVerdict::Pass);
        assert_eq!(f.process(win_input(win_vk::LSHIFT, 0x2a, false, true)), FilterVerdict::Pass);
        // ShiftLeft key-up MUST pass through to Windows so Shift never sticks locally.
        assert_eq!(f.process(win_input(win_vk::LSHIFT, 0x2a, false, false)), FilterVerdict::Pass);
        assert!(matches!(
            f.process(win_input(win_vk::LMENU, 0x38, false, false)),
            FilterVerdict::Swallow(CapturedKey { ref code, down: false, .. }) if code == "AltLeft"
        ));

        // ControlLeft held before AltLeft -> ControlLeft auto-repeat -> key-up MUST pass through.
        assert_eq!(f.process(win_input(win_vk::LCONTROL, 0x1d, false, true)), FilterVerdict::Pass);
        assert!(matches!(
            f.process(win_input(win_vk::LMENU, 0x38, false, true)),
            FilterVerdict::Swallow(CapturedKey { ref code, down: true, .. }) if code == "AltLeft"
        ));
        assert_eq!(f.process(win_input(win_vk::LCONTROL, 0x1d, false, true)), FilterVerdict::Pass);
        assert_eq!(f.process(win_input(win_vk::LCONTROL, 0x1d, false, false)), FilterVerdict::Pass);
        assert!(matches!(
            f.process(win_input(win_vk::LMENU, 0x38, false, false)),
            FilterVerdict::Swallow(CapturedKey { ref code, down: false, .. }) if code == "AltLeft"
        ));

        // ControlLeft held before Win -> ControlLeft auto-repeat -> key-up MUST pass through.
        assert_eq!(f.process(win_input(win_vk::LCONTROL, 0x1d, false, true)), FilterVerdict::Pass);
        assert!(matches!(
            f.process(win_input(win_vk::LWIN, 0x5b, true, true)),
            FilterVerdict::Swallow(CapturedKey { ref code, down: true, .. }) if code == "MetaLeft"
        ));
        assert_eq!(f.process(win_input(win_vk::LCONTROL, 0x1d, false, true)), FilterVerdict::Pass);
        assert_eq!(f.process(win_input(win_vk::LCONTROL, 0x1d, false, false)), FilterVerdict::Pass);
        assert!(matches!(
            f.process(win_input(win_vk::LWIN, 0x5b, true, false)),
            FilterVerdict::Swallow(CapturedKey { ref code, down: false, .. }) if code == "MetaLeft"
        ));
    }

    #[test]
    fn windows_filter_passes_everything_when_unfocused_or_injected() {
        let mut f = WindowsShortcutFilter::default();
        let mut unfocused = win_input(win_vk::LWIN, 0x5b, true, true);
        unfocused.foreground = false;
        assert_eq!(f.process(unfocused), FilterVerdict::Pass);

        let mut injected = win_input(win_vk::LWIN, 0x5b, true, true);
        injected.injected = true;
        assert_eq!(f.process(injected), FilterVerdict::Pass);

        // Normal typing (Ctrl+C) passes directly to Chromium DOM
        assert_eq!(f.process(win_input(win_vk::LCONTROL, 0x1d, false, true)), FilterVerdict::Pass);
        assert_eq!(f.process(win_input(0x43, 0x2e, false, true)), FilterVerdict::Pass);
        assert_eq!(f.process(win_input(0x43, 0x2e, false, false)), FilterVerdict::Pass);
        assert_eq!(f.process(win_input(win_vk::LCONTROL, 0x1d, false, false)), FilterVerdict::Pass);
    }

    #[test]
    fn mac_filter_swallows_cmd_tab_cmd_space_ctrl_arrows_and_never_escape_hatch() {
        let mut f = MacShortcutFilter::default();
        // Cmd+Tab
        assert_eq!(
            f.process(MacKeyInput {
                event_kind: mac_const::KEY_DOWN,
                keycode: mac_const::KEY_TAB,
                flags: mac_const::FLAG_COMMAND,
                autorepeat: false,
                user_data: 0,
                frontmost: true,
            }),
            FilterVerdict::Swallow(CapturedKey {
                code: "Tab".into(),
                down: true,
                repeat: false,
                modifiers: mod_flag::META,
                escape_hatch: false,
            })
        );
        assert_eq!(
            f.process(MacKeyInput {
                event_kind: mac_const::KEY_UP,
                keycode: mac_const::KEY_TAB,
                flags: mac_const::FLAG_COMMAND,
                autorepeat: false,
                user_data: 0,
                frontmost: true,
            }),
            FilterVerdict::Swallow(CapturedKey {
                code: "Tab".into(),
                down: false,
                repeat: false,
                modifiers: mod_flag::META,
                escape_hatch: false,
            })
        );
        // Cmd release emits MetaLeft up while passing FLAGS_CHANGED through
        assert_eq!(
            f.process(MacKeyInput {
                event_kind: mac_const::FLAGS_CHANGED,
                keycode: mac_const::KEY_META_LEFT,
                flags: 0,
                autorepeat: false,
                user_data: 0,
                frontmost: true,
            }),
            FilterVerdict::PassAndEmit(CapturedKey {
                code: "MetaLeft".into(),
                down: false,
                repeat: false,
                modifiers: 0,
                escape_hatch: false,
            })
        );
        // Cmd+Space
        assert!(matches!(
            f.process(MacKeyInput {
                event_kind: mac_const::KEY_DOWN,
                keycode: mac_const::KEY_SPACE,
                flags: mac_const::FLAG_COMMAND,
                autorepeat: false,
                user_data: 0,
                frontmost: true,
            }),
            FilterVerdict::Swallow(CapturedKey { ref code, down: true, .. }) if code == "Space"
        ));
        // Ctrl+Left
        assert!(matches!(
            f.process(MacKeyInput {
                event_kind: mac_const::KEY_DOWN,
                keycode: mac_const::KEY_ARROW_LEFT,
                flags: mac_const::FLAG_CONTROL,
                autorepeat: false,
                user_data: 0,
                frontmost: true,
            }),
            FilterVerdict::Swallow(CapturedKey { ref code, down: true, .. }) if code == "ArrowLeft"
        ));
        // Escape hatch Ctrl+Option+Shift+Esc NEVER captured
        assert_eq!(
            f.process(MacKeyInput {
                event_kind: mac_const::KEY_DOWN,
                keycode: mac_const::KEY_ESCAPE,
                flags: mac_const::FLAG_CONTROL | mac_const::FLAG_OPTION | mac_const::FLAG_SHIFT,
                autorepeat: false,
                user_data: 0,
                frontmost: true,
            }),
            FilterVerdict::Pass
        );
        // Own tagged events are ignored
        assert_eq!(
            f.process(MacKeyInput {
                event_kind: mac_const::KEY_DOWN,
                keycode: mac_const::KEY_TAB,
                flags: mac_const::FLAG_COMMAND,
                autorepeat: false,
                user_data: mac_const::TAG,
                frontmost: true,
            }),
            FilterVerdict::Pass
        );
    }

    #[test]
    fn mac_filter_passes_everything_when_another_app_is_frontmost() {
        use mac_const::{FLAGS_CHANGED, FLAG_COMMAND, KEY_DOWN, KEY_META_LEFT, KEY_TAB, KEY_UP};
        let mut f = MacShortcutFilter::default();
        let key = |event_kind, keycode, flags, frontmost| MacKeyInput {
            event_kind,
            keycode,
            flags,
            autorepeat: false,
            user_data: 0,
            frontmost,
        };
        // Cmd+Tab / Cmd+Space / Ctrl+Left while another App is in front reach macOS.
        for (keycode, flags) in [
            (KEY_TAB, FLAG_COMMAND),
            (mac_const::KEY_SPACE, FLAG_COMMAND),
            (mac_const::KEY_ARROW_LEFT, mac_const::FLAG_CONTROL),
        ] {
            let down = f.process(key(KEY_DOWN, keycode, flags, false));
            assert_eq!(down, FilterVerdict::Pass);
            let up = f.process(key(KEY_UP, keycode, flags, false));
            assert_eq!(up, FilterVerdict::Pass);
        }
        let release = f.process(key(FLAGS_CHANGED, KEY_META_LEFT, 0, false));
        assert_eq!(release, FilterVerdict::Pass);

        // A chord swallowed in front and released after focus moved is passed and forgotten.
        assert!(matches!(
            f.process(key(KEY_DOWN, KEY_TAB, FLAG_COMMAND, true)),
            FilterVerdict::Swallow(CapturedKey { down: true, .. })
        ));
        let up = f.process(key(KEY_UP, KEY_TAB, FLAG_COMMAND, false));
        assert_eq!(up, FilterVerdict::Pass);
        let release = f.process(key(FLAGS_CHANGED, KEY_META_LEFT, 0, false));
        assert_eq!(release, FilterVerdict::Pass);
        let up = f.process(key(KEY_UP, KEY_TAB, 0, true));
        assert_eq!(up, FilterVerdict::Pass);
        let release = f.process(key(FLAGS_CHANGED, KEY_META_LEFT, 0, true));
        assert_eq!(release, FilterVerdict::Pass);
    }

    #[test]
    fn capture_session_ends_instead_of_dropping_events_when_the_queue_is_full() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        rt.block_on(async {
            let session = CaptureSession::new(1, 0);
            session.alive.store(true, Ordering::Release);
            let key = |down| CapturedKey {
                code: "Tab".into(),
                down,
                repeat: false,
                modifiers: mod_flag::ALT,
                escape_hatch: false,
            };
            for i in 0..EVENT_CHANNEL_CAPACITY {
                session.emit(key(i % 2 == 0));
            }
            assert!(!session.failed.load(Ordering::Acquire));
            // This key-up has no room: the session fails and stops capturing rather than lose it.
            session.emit(key(false));
            assert!(session.failed.load(Ordering::Acquire));
            assert!(session.cancelled.load(Ordering::Acquire));
            assert!(!session.alive.load(Ordering::Acquire));
            let mut delivered = 0;
            loop {
                let batch = session.next_batch().await;
                if batch.is_empty() {
                    break;
                }
                delivered += batch.len();
            }
            assert_eq!(delivered, EVENT_CHANNEL_CAPACITY);
        });
    }

    #[test]
    fn capture_session_lifecycle_delivers_events_and_cancels_cleanly() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        rt.block_on(async {
            stop();
            let generation = start_with(Some("0x1234"), |session| {
                assert_eq!(session.target_hwnd, 0x1234);
                session.alive.store(true, Ordering::Release);
                session.emit(CapturedKey {
                    code: "AltLeft".into(),
                    down: true,
                    repeat: false,
                    modifiers: mod_flag::ALT,
                    escape_hatch: false,
                });
                session.emit(CapturedKey {
                    code: "Tab".into(),
                    down: true,
                    repeat: false,
                    modifiers: mod_flag::ALT,
                    escape_hatch: false,
                });
                while !session.cancelled.load(Ordering::Acquire) {
                    std::thread::sleep(std::time::Duration::from_millis(5));
                }
            })
            .unwrap();
            let batch = next_events(generation).await;
            assert!(!batch.is_empty());
            assert_eq!(batch[0].code, "AltLeft");
            stop();
            // After stop, next_events immediately returns empty without blocking
            assert!(next_events(generation).await.is_empty());

            // Worker exiting immediately (e.g. startup failure or race with stop())
            // must leave status failed/inactive and cancel() must be completely safe.
            for _ in 0..20 {
                let gen_fail = start_with(None, |session| {
                    session.failed.store(true, Ordering::Release);
                })
                .unwrap();
                assert!(next_events(gen_fail).await.is_empty());
                assert!(status().failed);
                assert!(!status().active);
                stop();
            }
        });
    }
}
