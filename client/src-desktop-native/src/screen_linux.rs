//! Remote screen: Linux X11 system input, RandR monitor bounds, session state,
//! XFixes cursor shape, and XInput2 local-takeover monitor.
//!
//! All X11 shared libraries (`libX11.so.6`, `libXtst.so.6`, `libXi.so.6`, plus
//! optional `libXrandr.so.2`, `libXfixes.so.3`, `libXss.so.1`) are loaded via
//! `dlopen` at runtime so building `tarobot-desktop-native` on Linux requires
//! zero extra X11 `-dev` headers and fails closed cleanly on Wayland or
//! headless sessions.
//!
//! Pure state machines (session classification, pointer mapping, wheel ticks,
//! key/text planning, held-input tracking, crash recovery, XInput2 takeover
//! classification, cursor mapping) are built and unit-tested on every host.

use std::collections::{BTreeSet, HashSet, VecDeque};
use std::sync::{
    atomic::{AtomicBool, AtomicU64, Ordering},
    Arc, Mutex,
};

/// Standard X11 XKB/evdev modifier keycodes (evdev + 8):
/// ShiftLeft(0x32), ShiftRight(0x3e), ControlLeft(0x25), ControlRight(0x69),
/// AltLeft(0x40), AltRight(0x6c), MetaLeft(0x85), MetaRight(0x86).
pub const MODIFIER_KEYS: [u16; 8] = [0x32, 0x3e, 0x25, 0x69, 0x40, 0x6c, 0x85, 0x86];
pub const KEYCODE_MIN: u16 = 8;
pub const KEYCODE_MAX: u16 = 255;
pub const KEYCODE_ENTER: u16 = 0x24;
pub const KEYCODE_TAB: u16 = 0x17;
pub const KEYCODE_SHIFT_LEFT: u16 = 0x32;
pub const MAX_TEXT_CHARS: usize = 2048;
pub const WHEEL_MAX: i32 = 20;

/// Maximum gap between XInput2 monitor poll iterations before the monitor is
/// treated as stalled and the control lease is ended.
pub const LOOP_GAP_MS: u64 = 500;
/// Maximum time an injected XTest key/button event may remain unseen by the
/// XInput2 monitor before the monitor is treated as blind.
pub const EVENT_SETTLE_MS: u64 = 500;
/// Window during which an XTEST-slave `XI_RawMotion` after our own
/// `XTestFakeMotionEvent` is attributed to us (Xorg may coalesce or skip
/// redundant motion events when the cursor is already at the target point).
pub const MOTION_MATCH_WINDOW_MS: u64 = 350;
/// Maximum age of cached X11 session-state checks used on high-frequency input
/// events. Live D-Bus lock/VT signals bypass and invalidate this cache at once.
pub const SESSION_STATE_CACHE_MS: u64 = 150;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DisplayServer {
    X11,
    Wayland,
    Unknown,
}

/// Classifies the Linux display server from environment variables.
/// Xwayland sets both `WAYLAND_DISPLAY` / `XDG_SESSION_TYPE=wayland` and
/// `DISPLAY`; it MUST be classified as `Wayland` because XTest cannot drive
/// native Wayland surfaces and X11 capture sees black frames for them.
pub fn detect_display_server(
    xdg_session_type: Option<&str>,
    wayland_display: Option<&str>,
    display: Option<&str>,
) -> DisplayServer {
    let session = xdg_session_type.map(str::trim).unwrap_or("");
    let wayland = wayland_display.map(str::trim).unwrap_or("");
    let x11 = display.map(str::trim).unwrap_or("");

    if session.eq_ignore_ascii_case("wayland") {
        return DisplayServer::Wayland;
    }
    if !wayland.is_empty() && !session.eq_ignore_ascii_case("x11") {
        return DisplayServer::Wayland;
    }
    if session.eq_ignore_ascii_case("x11") {
        return if !x11.is_empty() {
            DisplayServer::X11
        } else {
            DisplayServer::Unknown
        };
    }
    if !x11.is_empty() {
        return DisplayServer::X11;
    }
    DisplayServer::Unknown
}

/// Maps the display server + X11 runtime availability to a target platform or
/// explicit unsupported reason code.
pub fn classify_target_availability(
    server: DisplayServer,
    x11_ready: bool,
) -> (Option<&'static str>, Option<&'static str>) {
    match server {
        DisplayServer::X11 if x11_ready => (Some("linux"), None),
        DisplayServer::Wayland => (None, Some("screen_linux_wayland_unsupported")),
        DisplayServer::X11 => (None, Some("screen_linux_libs_missing")),
        DisplayServer::Unknown => (None, Some("screen_platform_unsupported")),
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Button {
    Left,
    Right,
    Other,
}

impl Button {
    pub fn parse(value: &str) -> Result<Self, String> {
        match value {
            "left" => Ok(Self::Left),
            "right" => Ok(Self::Right),
            "other" => Ok(Self::Other),
            _ => Err("screen_input_invalid".into()),
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            Self::Left => "left",
            Self::Right => "right",
            Self::Other => "other",
        }
    }

    /// Standard X11 button number (1 = left, 2 = middle/other, 3 = right).
    pub fn x11_number(self) -> u32 {
        match self {
            Self::Left => 1,
            Self::Other => 2,
            Self::Right => 3,
        }
    }

    /// X11 `XQueryPointer` state mask bit for this logical button.
    pub fn x11_mask(self) -> u32 {
        match self {
            Self::Left => 1 << 8,
            Self::Other => 1 << 9,
            Self::Right => 1 << 10,
        }
    }
}

/// Resolves which physical button (`Left` | `Right` | `Other`) produces the
/// requested logical button under X11's pointer mapping (`XGetPointerMapping`).
/// Example: under a left-handed mapping `[3, 2, 1]`, logical Left (1) is
/// triggered by physical button 3 (`Right`), and logical Right (3) by physical
/// button 1 (`Left`).
pub fn physical_button(button: Button, mapping: &[u8]) -> Button {
    let want = button.x11_number() as u8;
    for (index, &mapped) in mapping.iter().take(3).enumerate() {
        if mapped == want {
            return match index {
                0 => Button::Left,
                1 => Button::Other,
                2 => Button::Right,
                _ => button,
            };
        }
    }
    button
}

/// Resolves which logical button is produced by pressing `physical` under the
/// current X11 pointer mapping (used by crash recovery when checking
/// `XQueryPointer`'s logical button mask).
pub fn logical_button_for_physical(physical: Button, mapping: &[u8]) -> Button {
    let index = (physical.x11_number() - 1) as usize;
    match mapping.get(index).copied() {
        Some(1) => Button::Left,
        Some(2) => Button::Other,
        Some(3) => Button::Right,
        _ => physical,
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Mouse {
    Move,
    Drag,
    Down,
    Up,
}

impl Mouse {
    pub fn parse(value: &str) -> Result<Self, String> {
        match value {
            "move" => Ok(Self::Move),
            "drag" => Ok(Self::Drag),
            "down" => Ok(Self::Down),
            "up" => Ok(Self::Up),
            _ => Err("screen_input_invalid".into()),
        }
    }
}

/// Physical pixels in the X11 root-window coordinate space.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Rect {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

/// Pure representation of an XTest operation so planning, validation, and
/// held-state tracking can be exhaustively unit-tested without an X server.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum XInput {
    Motion { x: i32, y: i32 },
    Button { button: Button, down: bool },
    WheelClick { x11_button: u32 },
    Key { keycode: u16, down: bool },
}

impl XInput {
    pub fn kind(&self) -> EventKind {
        match self {
            XInput::Key { .. } => EventKind::Key,
            XInput::Button { .. } | XInput::WheelClick { .. } => EventKind::Button,
            XInput::Motion { .. } => EventKind::Motion,
        }
    }

    pub fn raw_event_count(&self) -> u64 {
        match self {
            XInput::WheelClick { .. } => 2, // press + release
            _ => 1,
        }
    }
}

pub fn validate_point(x: f64, y: f64, root: Rect) -> Result<(i32, i32), String> {
    if !x.is_finite() || !y.is_finite() || x.fract() != 0.0 || y.fract() != 0.0 {
        return Err("screen_point_out_of_bounds".into());
    }
    let (xi, yi) = (x as i64, y as i64);
    let max_x = root.x as i64 + root.width as i64;
    let max_y = root.y as i64 + root.height as i64;
    if root.width < 1
        || root.height < 1
        || root.width > 65536
        || root.height > 65536
        || xi < root.x as i64
        || yi < root.y as i64
        || xi >= max_x
        || yi >= max_y
    {
        return Err("screen_point_out_of_bounds".into());
    }
    Ok((xi as i32, yi as i32))
}

pub fn mouse_inputs(
    action: Mouse,
    button: Button,
    x: f64,
    y: f64,
    root: Rect,
    clicks: i64,
) -> Result<Vec<XInput>, String> {
    if !(1..=3).contains(&clicks) {
        return Err("screen_input_invalid".into());
    }
    let (px, py) = validate_point(x, y, root)?;
    let mut out = vec![XInput::Motion { x: px, y: py }];
    match action {
        Mouse::Move | Mouse::Drag => {}
        Mouse::Down => out.push(XInput::Button { button, down: true }),
        Mouse::Up => out.push(XInput::Button {
            button,
            down: false,
        }),
    }
    Ok(out)
}

/// Converts discrete X11 wheel notch counts at `(x, y)` into XTest button
/// clicks: vertical > 0 -> button 4 (up), vertical < 0 -> button 5 (down),
/// horizontal < 0 -> button 6 (left), horizontal > 0 -> button 7 (right).
pub fn wheel_inputs(
    x: f64,
    y: f64,
    root: Rect,
    vertical: i32,
    horizontal: i32,
) -> Result<Vec<XInput>, String> {
    if vertical.abs() > WHEEL_MAX || horizontal.abs() > WHEEL_MAX {
        return Err("screen_input_invalid".into());
    }
    if vertical == 0 && horizontal == 0 {
        return Ok(Vec::new());
    }
    let (px, py) = validate_point(x, y, root)?;
    let mut out = vec![XInput::Motion { x: px, y: py }];
    if vertical != 0 {
        let btn = if vertical > 0 { 4 } else { 5 };
        for _ in 0..vertical.abs() {
            out.push(XInput::WheelClick { x11_button: btn });
        }
    }
    if horizontal != 0 {
        let btn = if horizontal < 0 { 6 } else { 7 };
        for _ in 0..horizontal.abs() {
            out.push(XInput::WheelClick { x11_button: btn });
        }
    }
    Ok(out)
}

pub fn key_inputs(keycode: u16, down: bool, modifier: bool) -> Result<Vec<XInput>, String> {
    if !(KEYCODE_MIN..=KEYCODE_MAX).contains(&keycode) {
        return Err("screen_input_invalid".into());
    }
    if modifier != MODIFIER_KEYS.contains(&keycode) {
        return Err("screen_input_invalid".into());
    }
    Ok(vec![XInput::Key { keycode, down }])
}

/// Converts a printable Unicode scalar to its X11 KeySym value.
/// ASCII printable (0x20..=0x7e) and Latin-1 (0xa0..=0xff) map 1:1; all other
/// Unicode scalars use the standard X11 Unicode KeySym encoding (`0x0100_0000 | cp`).
pub fn char_to_keysym(ch: char) -> Result<u32, String> {
    let cp = ch as u32;
    if (0x20..=0x7e).contains(&cp) || (0xa0..=0xff).contains(&cp) {
        Ok(cp)
    } else if (0x100..=0x0010_ffff).contains(&cp) {
        Ok(0x0100_0000 | cp)
    } else {
        Err("screen_input_invalid".into())
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TextStep {
    Key(u16),
    KeySym(u32),
}

/// Plans committed text typing without touching the clipboard. Control
/// characters other than `\n`, `\r`, `\t` are rejected. `\r\n` and `\r` are
/// normalized to Enter, `\t` to Tab, and every other character to its X11 KeySym.
pub fn text_plan(text: &str) -> Result<Vec<TextStep>, String> {
    let count = text.chars().count();
    if count == 0
        || count > MAX_TEXT_CHARS
        || text
            .chars()
            .any(|c| c.is_control() && !matches!(c, '\n' | '\r' | '\t'))
    {
        return Err("screen_input_invalid".into());
    }
    let normalized = text.replace("\r\n", "\n").replace('\r', "\n");
    let mut steps = Vec::with_capacity(normalized.chars().count());
    for ch in normalized.chars() {
        match ch {
            '\n' => steps.push(TextStep::Key(KEYCODE_ENTER)),
            '\t' => steps.push(TextStep::Key(KEYCODE_TAB)),
            _ => steps.push(TextStep::KeySym(char_to_keysym(ch)?)),
        }
    }
    Ok(steps)
}

/// What this process pressed via XTest and has not yet released.
#[derive(Default, Debug, Clone, PartialEq, Eq)]
pub struct Held {
    keys: BTreeSet<u16>,
    buttons: BTreeSet<Button>,
}

impl Held {
    pub const fn new() -> Self {
        Self {
            keys: BTreeSet::new(),
            buttons: BTreeSet::new(),
        }
    }

    pub fn len(&self) -> usize {
        self.keys.len() + self.buttons.len()
    }

    #[allow(dead_code)]
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    pub fn apply(&mut self, input: &XInput) {
        match *input {
            XInput::Key { keycode, down } => {
                if down {
                    self.keys.insert(keycode);
                } else {
                    self.keys.remove(&keycode);
                }
            }
            XInput::Button { button, down } => {
                if down {
                    self.buttons.insert(button);
                } else {
                    self.buttons.remove(&button);
                }
            }
            XInput::Motion { .. } | XInput::WheelClick { .. } => {}
        }
    }

    /// Releases non-modifiers first, then modifiers, then mouse buttons
    /// (without moving the pointer back).
    pub fn releases(&self) -> Vec<XInput> {
        let mut ups = Vec::with_capacity(self.len());
        for is_mod in [false, true] {
            for &keycode in self
                .keys
                .iter()
                .filter(|kc| MODIFIER_KEYS.contains(kc) == is_mod)
            {
                ups.push(XInput::Key {
                    keycode,
                    down: false,
                });
            }
        }
        for &button in &self.buttons {
            ups.push(XInput::Button {
                button,
                down: false,
            });
        }
        ups
    }
}

/// Crash-recovery candidate release: lifts only recorded keys and buttons that
/// the X server still reports as physically down.
pub fn candidate_releases(
    keys: &[u16],
    buttons: &[Button],
    key_down: &dyn Fn(u16) -> bool,
    button_down: &dyn Fn(Button) -> bool,
) -> Result<Vec<XInput>, String> {
    if keys.len() > 256 || buttons.len() > 16 {
        return Err("screen_input_invalid".into());
    }
    let unique_keys: BTreeSet<u16> = keys.iter().copied().collect();
    let mut ups = Vec::new();
    for is_mod in [false, true] {
        for &kc in unique_keys
            .iter()
            .filter(|kc| MODIFIER_KEYS.contains(kc) == is_mod)
        {
            if !(KEYCODE_MIN..=KEYCODE_MAX).contains(&kc) {
                return Err("screen_input_invalid".into());
            }
            if key_down(kc) {
                ups.push(XInput::Key {
                    keycode: kc,
                    down: false,
                });
            }
        }
    }
    for button in buttons.iter().copied().collect::<BTreeSet<Button>>() {
        if button_down(button) {
            ups.push(XInput::Button {
                button,
                down: false,
            });
        }
    }
    Ok(ups)
}

// ---------------- session state ----------------

/// Live snapshot maintained by the D-Bus `org.freedesktop.login1` and
/// `org.freedesktop.ScreenSaver` / `org.gnome.ScreenSaver` watchers.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct DbusLockSnapshot {
    pub logind_session_id: Option<String>,
    pub logind_active: Option<bool>,
    pub logind_locked: Option<bool>,
    pub screensaver_active: Option<bool>,
}

impl DbusLockSnapshot {
    pub fn is_locked_or_inactive(&self) -> bool {
        self.logind_locked == Some(true)
            || self.logind_active == Some(false)
            || self.screensaver_active == Some(true)
    }
}

/// Metadata for one `org.freedesktop.login1` session when `XDG_SESSION_ID` is
/// absent (e.g. systemd user service / desktop autostart) and we need to locate
/// the user's graphical X11 session.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LogindSessionCandidate {
    pub id: String,
    pub uid: u32,
    pub session_type: String,
    pub display: String,
    pub active: bool,
    pub state: String,
}

/// Selects the best logind session for `uid` when `XDG_SESSION_ID` is unset.
/// Prefers an X11 session matching `display`, then any X11 session (preferring
/// active/online), then any active graphical session for `uid`. Never picks a
/// tty session or another user's session.
pub fn select_logind_session<'a>(
    candidates: &'a [LogindSessionCandidate],
    uid: u32,
    display: Option<&str>,
) -> Option<&'a LogindSessionCandidate> {
    let want_display = display.map(str::trim).filter(|d| !d.is_empty());
    let mut best: Option<(u8, &'a LogindSessionCandidate)> = None;
    for candidate in candidates {
        if candidate.uid != uid || candidate.id.is_empty() {
            continue;
        }
        let is_x11 = candidate.session_type.eq_ignore_ascii_case("x11");
        let is_graphical = is_x11 || candidate.session_type.eq_ignore_ascii_case("wayland");
        if !is_graphical {
            continue;
        }
        let display_match = want_display.is_some_and(|want| candidate.display.trim() == want);
        let is_active = candidate.active || candidate.state.eq_ignore_ascii_case("active");
        let score = if is_x11 && display_match && is_active {
            6
        } else if is_x11 && display_match {
            5
        } else if is_x11 && is_active {
            4
        } else if is_x11 {
            3
        } else if is_active {
            2
        } else {
            1
        };
        if best.is_none_or(|(prev, _)| score > prev) {
            best = Some((score, candidate));
        }
    }
    best.map(|(_, c)| c)
}

/// Short-lived cache for X11 session queries on high-frequency input events.
/// Always bypassed immediately if live D-Bus state reports locked or inactive.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionCache {
    pub cached_at_ms: u64,
    pub session: Session,
}

impl SessionCache {
    pub fn get_if_fresh(&self, now_ms: u64, dbus: &DbusLockSnapshot) -> Option<Session> {
        if dbus.is_locked_or_inactive() {
            return None;
        }
        if now_ms.saturating_sub(self.cached_at_ms) < SESSION_STATE_CACHE_MS {
            Some(self.session.clone())
        } else {
            None
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct SessionFacts {
    pub server: Option<DisplayServer>,
    pub x11_connected: bool,
    pub xtest_available: bool,
    pub xinput2_available: bool,
    /// `Some(true)` when logind reports `Active == true` / `STATE=active`,
    /// `Some(false)` when VT switched / non-active, `None` when not under systemd.
    pub systemd_active: Option<bool>,
    /// `Some(true)` when logind reports `Session.LockedHint == true` or `Lock`.
    pub logind_locked: Option<bool>,
    /// `Some(true)` when `org.freedesktop.ScreenSaver` or `org.gnome.ScreenSaver`
    /// reports `GetActive() == true` or `ActiveChanged(true)`.
    pub dbus_screensaver_active: Option<bool>,
    /// True when XScreenSaver reports `ScreenSaverOn`.
    pub screensaver_on: bool,
    /// Stable bounded login identifier (no username or paths).
    pub unique: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Session {
    pub available: bool,
    pub on_console: bool,
    pub locked: bool,
    pub unique: Option<String>,
}

impl Session {
    pub fn controllable(&self) -> bool {
        self.available && self.on_console && !self.locked
    }
}

/// Parses `STATE=...` from `/run/systemd/sessions/<id>`. Returns `Some(true)`
/// for `active`, `Some(false)` for any other state (e.g. `online`, `closing`),
/// and `None` when no `STATE=` line is present.
pub fn parse_systemd_session_active(contents: &str) -> Option<bool> {
    for line in contents.lines() {
        if let Some(value) = line.strip_prefix("STATE=") {
            return Some(value.trim() == "active");
        }
    }
    None
}

/// Sanitizes an identifier component into `[A-Za-z0-9_-]` so `loginSession`
/// always satisfies the protocol schema without exposing paths or usernames.
pub fn sanitize_session_token(raw: &str, max_len: usize) -> String {
    raw.chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .take(max_len)
        .collect()
}

pub fn classify_session(facts: &SessionFacts) -> Session {
    let available = facts.server == Some(DisplayServer::X11)
        && facts.x11_connected
        && facts.xtest_available
        && facts.xinput2_available
        && facts.unique.as_ref().is_some_and(|u| !u.is_empty());
    if !available {
        return Session {
            available: false,
            on_console: false,
            locked: true,
            unique: None,
        };
    }
    let on_console = facts.systemd_active != Some(false);
    let locked = !on_console
        || facts.logind_locked == Some(true)
        || facts.dbus_screensaver_active == Some(true)
        || facts.screensaver_on;
    Session {
        available: true,
        on_console,
        locked,
        unique: facts.unique.clone(),
    }
}

// ---------------- cursor shape mapping ----------------

/// Maps standard X11 / freedesktop cursor names from `XFixesGetCursorImage`
/// onto TaroBird's closed `ScreenPointer` enum. Unknown / custom cursors fall
/// back to `"unknown"` so `ScreenService` restores the embedded cursor.
pub fn map_cursor_name(name: Option<&str>) -> &'static str {
    let Some(raw) = name.map(str::trim).filter(|s| !s.is_empty()) else {
        return "unknown";
    };
    match raw {
        "default" | "left_ptr" | "arrow" | "top_left_arrow" => "default",
        "text" | "xterm" | "ibeam" => "text",
        "pointer" | "hand" | "hand1" | "hand2" | "pointing_hand" => "pointer",
        "crosshair" | "cross" | "tcross" | "plus" => "crosshair",
        "move" | "fleur" | "all-scroll" | "size_all" => "move",
        "ew-resize" | "col-resize" | "sb_h_double_arrow" | "h_double_arrow" | "size_hor"
        | "e-resize" | "w-resize" | "left_side" | "right_side" => "ew-resize",
        "ns-resize" | "row-resize" | "sb_v_double_arrow" | "v_double_arrow" | "size_ver"
        | "n-resize" | "s-resize" | "top_side" | "bottom_side" => "ns-resize",
        "nwse-resize" | "size_fdiag" | "bd_double_arrow" | "top_left_corner"
        | "bottom_right_corner" | "nw-resize" | "se-resize" => "nwse-resize",
        "nesw-resize" | "size_bdiag" | "fd_double_arrow" | "top_right_corner"
        | "bottom_left_corner" | "ne-resize" | "sw-resize" => "nesw-resize",
        "wait" | "watch" => "wait",
        "progress" | "left_ptr_watch" | "half-busy" => "progress",
        "not-allowed" | "no-drop" | "crossed_circle" | "forbidden" | "pirate" => "not-allowed",
        "grab" | "openhand" => "grab",
        "grabbing" | "closedhand" | "dnd-move" => "grabbing",
        "none" | "blank" => "none",
        _ => "unknown",
    }
}

// ---------------- XInput2 local-takeover monitor ----------------

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EventKind {
    Key,
    Button,
    Motion,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DeviceRole {
    Master,
    XTestSlave,
    PhysicalSlave,
}

/// Identifies Xorg's virtual XTEST slave devices ("Virtual core XTEST pointer",
/// "Virtual core XTEST keyboard", etc.) from `XIDeviceInfo.name`.
pub fn is_xtest_device_name(name: &str) -> bool {
    name.to_ascii_uppercase().contains("XTEST")
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RawVerdict {
    Ignore,
    Own,
    Foreign,
}

#[derive(Default)]
struct Outstanding {
    total: u64,
    marks: VecDeque<(u64, u64)>,
}

const OUTSTANDING_MARKS: usize = 64;

impl Outstanding {
    fn add(&mut self, count: u64, now_ms: u64) {
        if count == 0 {
            return;
        }
        self.total += count;
        if self.marks.len() == OUTSTANDING_MARKS {
            if let Some(newest) = self.marks.back_mut() {
                newest.0 = self.total;
                return;
            }
        }
        self.marks.push_back((self.total, now_ms));
    }

    fn oldest_unseen(&mut self, seen: u64) -> Option<u64> {
        while self.marks.front().is_some_and(|mark| mark.0 <= seen) {
            self.marks.pop_front();
        }
        self.marks.front().map(|mark| mark.1)
    }
}

#[derive(Default)]
struct MotionBudget {
    last_sent_ms: u64,
}

/// One XInput2 monitor generation. Tracks only event counts and timestamps —
/// never inspects or stores keycodes, text, or cursor coordinates.
#[derive(Default)]
pub struct MonitorState {
    cancelled: AtomicBool,
    alive: AtomicBool,
    failed: AtomicBool,
    exited: AtomicBool,
    foreign: AtomicU64,
    interrupted: AtomicU64,
    own_keys: AtomicU64,
    own_buttons: AtomicU64,
    turned_ms: AtomicU64,
    outstanding: Mutex<[Outstanding; 2]>, // [0] = keys, [1] = buttons
    motion: Mutex<MotionBudget>,
}

impl MonitorState {
    /// Records events our process is about to inject via XTest while this
    /// monitor generation is active.
    pub fn record_sent(&self, kind: EventKind, count: u64, now_ms: u64) {
        if count == 0 {
            return;
        }
        match kind {
            EventKind::Key => {
                if let Ok(mut out) = self.outstanding.lock() {
                    out[0].add(count, now_ms);
                }
            }
            EventKind::Button => {
                if let Ok(mut out) = self.outstanding.lock() {
                    out[1].add(count, now_ms);
                }
            }
            EventKind::Motion => {
                if let Ok(mut motion) = self.motion.lock() {
                    motion.last_sent_ms = motion.last_sent_ms.max(now_ms);
                }
            }
        }
    }

    pub fn turned(&self, now_ms: u64) {
        let last = self.turned_ms.swap(now_ms, Ordering::AcqRel);
        if last != 0 && now_ms.saturating_sub(last) > LOOP_GAP_MS {
            self.interrupted.fetch_add(1, Ordering::Relaxed);
        }
    }

    /// Classifies one raw XInput2 event (`XI_RawKey*`, `XI_RawButton*`,
    /// `XI_RawMotion`).
    /// - Master devices are duplicates of slave events and ignored.
    /// - Any physical (non-XTEST) slave event is unconditionally `Foreign`.
    /// - An XTEST slave event is `Own` only while we have a matching
    ///   outstanding key/button injection (or a recent own motion within
    ///   `MOTION_MATCH_WINDOW_MS`); otherwise another process used XTest and
    ///   it is `Foreign`.
    pub fn on_raw_event(&self, role: DeviceRole, kind: EventKind, now_ms: u64) -> RawVerdict {
        match role {
            DeviceRole::Master => RawVerdict::Ignore,
            DeviceRole::PhysicalSlave => {
                self.foreign.fetch_add(1, Ordering::Relaxed);
                RawVerdict::Foreign
            }
            DeviceRole::XTestSlave => match kind {
                EventKind::Key => {
                    let expected = self
                        .outstanding
                        .lock()
                        .map(|out| out[0].total)
                        .unwrap_or(0);
                    let seen = self.own_keys.load(Ordering::Acquire);
                    if seen < expected {
                        self.own_keys.fetch_add(1, Ordering::AcqRel);
                        RawVerdict::Own
                    } else {
                        self.foreign.fetch_add(1, Ordering::Relaxed);
                        RawVerdict::Foreign
                    }
                }
                EventKind::Button => {
                    let expected = self
                        .outstanding
                        .lock()
                        .map(|out| out[1].total)
                        .unwrap_or(0);
                    let seen = self.own_buttons.load(Ordering::Acquire);
                    if seen < expected {
                        self.own_buttons.fetch_add(1, Ordering::AcqRel);
                        RawVerdict::Own
                    } else {
                        self.foreign.fetch_add(1, Ordering::Relaxed);
                        RawVerdict::Foreign
                    }
                }
                EventKind::Motion => {
                    let recent = self
                        .motion
                        .lock()
                        .map(|m| m.last_sent_ms != 0 && now_ms.saturating_sub(m.last_sent_ms) <= MOTION_MATCH_WINDOW_MS)
                        .unwrap_or(false);
                    if recent {
                        RawVerdict::Own
                    } else {
                        self.foreign.fetch_add(1, Ordering::Relaxed);
                        RawVerdict::Foreign
                    }
                }
            },
        }
    }

    pub fn blind(&self, now_ms: u64) -> bool {
        let turned = self.turned_ms.load(Ordering::Acquire);
        if turned == 0 || now_ms.saturating_sub(turned) > LOOP_GAP_MS {
            return true;
        }
        let seen = [
            self.own_keys.load(Ordering::Acquire),
            self.own_buttons.load(Ordering::Acquire),
        ];
        let Ok(mut outstanding) = self.outstanding.lock() else {
            return true;
        };
        seen.into_iter()
            .zip(outstanding.iter_mut())
            .any(|(count, tracker)| {
                tracker
                    .oldest_unseen(count)
                    .is_some_and(|since| now_ms.saturating_sub(since) > EVENT_SETTLE_MS)
            })
    }
}

static CURRENT: Mutex<Option<Arc<MonitorState>>> = Mutex::new(None);

#[derive(Debug, PartialEq, Eq, Clone, Copy)]
pub struct MonitorPoll {
    pub alive: bool,
    pub failed: bool,
    pub foreign: u64,
    pub interrupted: u64,
}

pub fn monitor_start_with(runner: fn(Arc<MonitorState>)) -> Result<(), String> {
    let mut current = CURRENT
        .lock()
        .map_err(|_| "screen_monitor_unavailable".to_string())?;
    if let Some(old) = current.take() {
        old.cancelled.store(true, Ordering::Release);
    }
    let state = Arc::new(MonitorState::default());
    let thread_state = state.clone();
    std::thread::Builder::new()
        .name("tarobot-x11-monitor".into())
        .spawn(move || {
            runner(thread_state.clone());
            thread_state.alive.store(false, Ordering::Release);
            thread_state.exited.store(true, Ordering::Release);
        })
        .map_err(|_| "screen_monitor_unavailable".to_string())?;
    *current = Some(state);
    Ok(())
}

pub fn monitor_poll_at(now_ms: u64) -> MonitorPoll {
    let Some(state) = CURRENT.lock().ok().and_then(|current| current.clone()) else {
        return MonitorPoll {
            alive: false,
            failed: false,
            foreign: 0,
            interrupted: 0,
        };
    };
    let alive = state.alive.load(Ordering::Acquire);
    if alive && state.blind(now_ms) {
        state.interrupted.fetch_add(1, Ordering::Relaxed);
    }
    MonitorPoll {
        alive,
        failed: state.failed.load(Ordering::Acquire),
        foreign: state.foreign.swap(0, Ordering::Relaxed),
        interrupted: state.interrupted.swap(0, Ordering::Relaxed),
    }
}

pub fn monitor_stop() {
    if let Some(state) = CURRENT.lock().ok().and_then(|mut current| current.take()) {
        state.cancelled.store(true, Ordering::Release);
    }
}

#[allow(dead_code)]
fn watching() -> Option<Arc<MonitorState>> {
    CURRENT
        .lock()
        .ok()
        .and_then(|current| current.clone())
        .filter(|state| state.alive.load(Ordering::Acquire))
}

/// Deduplicates and validates RandR monitor rectangles.
pub fn normalize_monitors(raw: Vec<Rect>) -> Vec<Rect> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for r in raw {
        if r.width > 0
            && r.height > 0
            && r.width <= 65536
            && r.height <= 65536
            && seen.insert((r.x, r.y, r.width, r.height))
        {
            out.push(r);
        }
    }
    out
}

#[cfg(target_os = "linux")]
pub use os::*;

#[cfg(target_os = "linux")]
mod os {
    use super::*;
    use std::collections::HashMap;
    use std::ffi::{c_char, c_int, c_long, c_uint, c_ulong, c_void, CStr, CString};
    use std::ptr;
    use std::sync::{Condvar, OnceLock};
    use std::time::{Duration, Instant};
    use zbus::blocking::connection::Builder as DbusConnectionBuilder;
    use zbus::blocking::{Connection as DbusConnection, MessageIterator};
    use zbus::message::Type as DbusMessageType;
    use zbus::zvariant::{OwnedObjectPath, OwnedValue};
    use zbus::MatchRule;

    const RTLD_LAZY: c_int = 1;
    const GENERIC_EVENT: c_int = 35;
    const XI_ALL_DEVICES: c_int = 0;
    const XI_MASTER_POINTER: c_int = 1;
    const XI_MASTER_KEYBOARD: c_int = 2;
    const XI_HIERARCHY_CHANGED: c_int = 11;
    const XI_RAW_KEY_PRESS: c_int = 13;
    const XI_RAW_KEY_RELEASE: c_int = 14;
    const XI_RAW_BUTTON_PRESS: c_int = 15;
    const XI_RAW_BUTTON_RELEASE: c_int = 16;
    const XI_RAW_MOTION: c_int = 17;
    const SCREEN_SAVER_ON: c_int = 1;
    const POLLIN: i16 = 0x0001;
    const POLLERR: i16 = 0x0008;
    const POLLHUP: i16 = 0x0010;
    const POLLNVAL: i16 = 0x0020;

    type Display = c_void;
    type Window = c_ulong;
    type Atom = c_ulong;
    type Time = c_ulong;
    type KeySym = c_ulong;
    type RROutput = c_ulong;
    type RRCrtc = c_ulong;
    type RRMode = c_ulong;

    #[repr(C)]
    struct PollFd {
        fd: c_int,
        events: i16,
        revents: i16,
    }

    #[repr(C)]
    struct XRRMonitorInfo {
        name: Atom,
        primary: c_int,
        automatic: c_int,
        noutput: c_int,
        x: c_int,
        y: c_int,
        width: c_int,
        height: c_int,
        mwidth: c_int,
        mheight: c_int,
        outputs: *mut RROutput,
    }

    #[repr(C)]
    struct XRRScreenResources {
        timestamp: Time,
        config_timestamp: Time,
        ncrtc: c_int,
        crtcs: *mut RRCrtc,
        noutput: c_int,
        outputs: *mut RROutput,
        nmode: c_int,
        modes: *mut c_void,
    }

    #[repr(C)]
    struct XRRCrtcInfo {
        timestamp: Time,
        x: c_int,
        y: c_int,
        width: c_uint,
        height: c_uint,
        mode: RRMode,
        rotation: u16,
        noutput: c_int,
        outputs: *mut RROutput,
        rotations: u16,
        npossible: c_int,
        possible: *mut RROutput,
    }

    #[repr(C)]
    struct XIEventMask {
        deviceid: c_int,
        mask_len: c_int,
        mask: *mut u8,
    }

    #[repr(C)]
    struct XIDeviceInfo {
        deviceid: c_int,
        name: *mut c_char,
        device_use: c_int,
        attachment: c_int,
        enabled: c_int,
        num_classes: c_int,
        classes: *mut *mut c_void,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct XGenericEventCookie {
        event_type: c_int,
        serial: c_ulong,
        send_event: c_int,
        display: *mut Display,
        extension: c_int,
        evtype: c_int,
        cookie: c_uint,
        data: *mut c_void,
    }

    #[repr(C)]
    union XEvent {
        event_type: c_int,
        xcookie: XGenericEventCookie,
        pad: [c_long; 24],
    }

    #[repr(C)]
    struct XIRawEventHeader {
        event_type: c_int,
        serial: c_ulong,
        send_event: c_int,
        display: *mut Display,
        extension: c_int,
        evtype: c_int,
        time: Time,
        deviceid: c_int,
        sourceid: c_int,
    }

    #[repr(C)]
    struct XFixesCursorImage {
        x: i16,
        y: i16,
        width: u16,
        height: u16,
        xhot: u16,
        yhot: u16,
        cursor_serial: c_ulong,
        pixels: *mut c_ulong,
        atom: Atom,
        name: *const c_char,
    }

    #[repr(C)]
    struct XScreenSaverInfo {
        window: Window,
        state: c_int,
        kind: c_int,
        til_or_since: c_ulong,
        idle: c_ulong,
        event_mask: c_ulong,
    }

    unsafe extern "C" {
        fn dlopen(filename: *const c_char, flags: c_int) -> *mut c_void;
        fn dlsym(handle: *mut c_void, symbol: *const c_char) -> *mut c_void;
        fn poll(fds: *mut PollFd, nfds: c_ulong, timeout: c_int) -> c_int;
        fn geteuid() -> c_uint;
    }

    unsafe fn load_lib(names: &[&str]) -> Option<*mut c_void> {
        for name in names {
            let Ok(cstr) = CString::new(*name) else {
                continue;
            };
            let handle = dlopen(cstr.as_ptr(), RTLD_LAZY);
            if !handle.is_null() {
                return Some(handle);
            }
        }
        None
    }

    unsafe fn sym<T: Copy>(handle: *mut c_void, name: &str) -> Option<T> {
        let cstr = CString::new(name).ok()?;
        let ptr = dlsym(handle, cstr.as_ptr());
        if ptr.is_null() {
            return None;
        }
        Some(std::mem::transmute_copy::<*mut c_void, T>(&ptr))
    }

    struct X11Api {
        x_open_display: unsafe extern "C" fn(*const c_char) -> *mut Display,
        x_close_display: unsafe extern "C" fn(*mut Display) -> c_int,
        x_default_screen: unsafe extern "C" fn(*mut Display) -> c_int,
        x_default_root_window: unsafe extern "C" fn(*mut Display) -> Window,
        x_display_width: unsafe extern "C" fn(*mut Display, c_int) -> c_int,
        x_display_height: unsafe extern "C" fn(*mut Display, c_int) -> c_int,
        x_flush: unsafe extern "C" fn(*mut Display) -> c_int,
        x_sync: unsafe extern "C" fn(*mut Display, c_int) -> c_int,
        x_free: unsafe extern "C" fn(*mut c_void) -> c_int,
        x_query_extension: unsafe extern "C" fn(
            *mut Display,
            *const c_char,
            *mut c_int,
            *mut c_int,
            *mut c_int,
        ) -> c_int,
        x_query_pointer: unsafe extern "C" fn(
            *mut Display,
            Window,
            *mut Window,
            *mut Window,
            *mut c_int,
            *mut c_int,
            *mut c_int,
            *mut c_int,
            *mut c_uint,
        ) -> c_int,
        x_query_keymap: unsafe extern "C" fn(*mut Display, *mut u8) -> c_int,
        x_get_pointer_mapping: unsafe extern "C" fn(*mut Display, *mut u8, c_int) -> c_int,
        x_display_keycodes: unsafe extern "C" fn(*mut Display, *mut c_int, *mut c_int) -> c_int,
        x_get_keyboard_mapping:
            unsafe extern "C" fn(*mut Display, u8, c_int, *mut c_int) -> *mut KeySym,
        x_change_keyboard_mapping:
            unsafe extern "C" fn(*mut Display, c_int, c_int, *const KeySym, c_int) -> c_int,
        x_connection_number: unsafe extern "C" fn(*mut Display) -> c_int,
        x_pending: unsafe extern "C" fn(*mut Display) -> c_int,
        x_next_event: unsafe extern "C" fn(*mut Display, *mut XEvent) -> c_int,
        x_get_event_data: unsafe extern "C" fn(*mut Display, *mut XGenericEventCookie) -> c_int,
        x_free_event_data: unsafe extern "C" fn(*mut Display, *mut XGenericEventCookie),
        // XTest (required)
        xtest_query_extension: unsafe extern "C" fn(
            *mut Display,
            *mut c_int,
            *mut c_int,
            *mut c_int,
            *mut c_int,
        ) -> c_int,
        xtest_fake_motion_event: unsafe extern "C" fn(*mut Display, c_int, c_int, c_int, c_ulong) -> c_int,
        xtest_fake_button_event: unsafe extern "C" fn(*mut Display, c_uint, c_int, c_ulong) -> c_int,
        xtest_fake_key_event: unsafe extern "C" fn(*mut Display, c_uint, c_int, c_ulong) -> c_int,
        // XInput2 (required for local-takeover monitoring)
        xi_query_version: unsafe extern "C" fn(*mut Display, *mut c_int, *mut c_int) -> c_int,
        xi_select_events: unsafe extern "C" fn(*mut Display, Window, *mut XIEventMask, c_int) -> c_int,
        xi_query_device: unsafe extern "C" fn(*mut Display, c_int, *mut c_int) -> *mut XIDeviceInfo,
        xi_free_device_info: unsafe extern "C" fn(*mut XIDeviceInfo),
        // Optional XRandR
        xrr_query_extension: Option<unsafe extern "C" fn(*mut Display, *mut c_int, *mut c_int) -> c_int>,
        xrr_query_version: Option<unsafe extern "C" fn(*mut Display, *mut c_int, *mut c_int) -> c_int>,
        xrr_get_monitors: Option<unsafe extern "C" fn(*mut Display, Window, c_int, *mut c_int) -> *mut XRRMonitorInfo>,
        xrr_free_monitors: Option<unsafe extern "C" fn(*mut XRRMonitorInfo)>,
        xrr_get_screen_resources_current: Option<unsafe extern "C" fn(*mut Display, Window) -> *mut XRRScreenResources>,
        xrr_free_screen_resources: Option<unsafe extern "C" fn(*mut XRRScreenResources)>,
        xrr_get_crtc_info: Option<unsafe extern "C" fn(*mut Display, *mut XRRScreenResources, RRCrtc) -> *mut XRRCrtcInfo>,
        xrr_free_crtc_info: Option<unsafe extern "C" fn(*mut XRRCrtcInfo)>,
        // Optional XFixes (cursor shape)
        xfixes_query_version: Option<unsafe extern "C" fn(*mut Display, *mut c_int, *mut c_int) -> c_int>,
        xfixes_get_cursor_image: Option<unsafe extern "C" fn(*mut Display) -> *mut XFixesCursorImage>,
        // Optional XScreenSaver (lock/screensaver detection)
        xss_query_extension: Option<unsafe extern "C" fn(*mut Display, *mut c_int, *mut c_int) -> c_int>,
        xss_alloc_info: Option<unsafe extern "C" fn() -> *mut XScreenSaverInfo>,
        xss_query_info: Option<unsafe extern "C" fn(*mut Display, Window, *mut XScreenSaverInfo) -> c_int>,
    }

    unsafe impl Send for X11Api {}
    unsafe impl Sync for X11Api {}

    fn api() -> Option<&'static X11Api> {
        static API: OnceLock<Option<X11Api>> = OnceLock::new();
        API.get_or_init(|| unsafe {
            let x11 = load_lib(&["libX11.so.6", "libX11.so"])?;
            let xtst = load_lib(&["libXtst.so.6", "libXtst.so"])?;
            let xi = load_lib(&["libXi.so.6", "libXi.so"])?;
            let xrr = load_lib(&["libXrandr.so.2", "libXrandr.so"]);
            let xfixes = load_lib(&["libXfixes.so.3", "libXfixes.so"]);
            let xss = load_lib(&["libXss.so.1", "libXss.so"]);

            let loaded = X11Api {
                x_open_display: sym(x11, "XOpenDisplay")?,
                x_close_display: sym(x11, "XCloseDisplay")?,
                x_default_screen: sym(x11, "XDefaultScreen")?,
                x_default_root_window: sym(x11, "XDefaultRootWindow")?,
                x_display_width: sym(x11, "XDisplayWidth")?,
                x_display_height: sym(x11, "XDisplayHeight")?,
                x_flush: sym(x11, "XFlush")?,
                x_sync: sym(x11, "XSync")?,
                x_free: sym(x11, "XFree")?,
                x_query_extension: sym(x11, "XQueryExtension")?,
                x_query_pointer: sym(x11, "XQueryPointer")?,
                x_query_keymap: sym(x11, "XQueryKeymap")?,
                x_get_pointer_mapping: sym(x11, "XGetPointerMapping")?,
                x_display_keycodes: sym(x11, "XDisplayKeycodes")?,
                x_get_keyboard_mapping: sym(x11, "XGetKeyboardMapping")?,
                x_change_keyboard_mapping: sym(x11, "XChangeKeyboardMapping")?,
                x_connection_number: sym(x11, "XConnectionNumber")?,
                x_pending: sym(x11, "XPending")?,
                x_next_event: sym(x11, "XNextEvent")?,
                x_get_event_data: sym(x11, "XGetEventData")?,
                x_free_event_data: sym(x11, "XFreeEventData")?,
                xtest_query_extension: sym(xtst, "XTestQueryExtension")?,
                xtest_fake_motion_event: sym(xtst, "XTestFakeMotionEvent")?,
                xtest_fake_button_event: sym(xtst, "XTestFakeButtonEvent")?,
                xtest_fake_key_event: sym(xtst, "XTestFakeKeyEvent")?,
                xi_query_version: sym(xi, "XIQueryVersion")?,
                xi_select_events: sym(xi, "XISelectEvents")?,
                xi_query_device: sym(xi, "XIQueryDevice")?,
                xi_free_device_info: sym(xi, "XIFreeDeviceInfo")?,
                xrr_query_extension: xrr.and_then(|h| sym(h, "XRRQueryExtension")),
                xrr_query_version: xrr.and_then(|h| sym(h, "XRRQueryVersion")),
                xrr_get_monitors: xrr.and_then(|h| sym(h, "XRRGetMonitors")),
                xrr_free_monitors: xrr.and_then(|h| sym(h, "XRRFreeMonitors")),
                xrr_get_screen_resources_current: xrr
                    .and_then(|h| sym(h, "XRRGetScreenResourcesCurrent")),
                xrr_free_screen_resources: xrr.and_then(|h| sym(h, "XRRFreeScreenResources")),
                xrr_get_crtc_info: xrr.and_then(|h| sym(h, "XRRGetCrtcInfo")),
                xrr_free_crtc_info: xrr.and_then(|h| sym(h, "XRRFreeCrtcInfo")),
                xfixes_query_version: xfixes.and_then(|h| sym(h, "XFixesQueryVersion")),
                xfixes_get_cursor_image: xfixes.and_then(|h| sym(h, "XFixesGetCursorImage")),
                xss_query_extension: xss.and_then(|h| sym(h, "XScreenSaverQueryExtension")),
                xss_alloc_info: xss.and_then(|h| sym(h, "XScreenSaverAllocInfo")),
                xss_query_info: xss.and_then(|h| sym(h, "XScreenSaverQueryInfo")),
            };
            // Do not call XInitThreads() lazily or install a process-wide
            // XSetErrorHandler(): Chromium/Electron initializes Xlib at startup
            // and owns the process-wide error handler; our own Xlib connections
            // stay isolated per mutex/thread.
            Some(loaded)
        })
        .as_ref()
    }

    struct ScopedDisplay {
        api: &'static X11Api,
        ptr: *mut Display,
    }

    impl ScopedDisplay {
        fn open() -> Option<Self> {
            let api = api()?;
            let ptr = unsafe { (api.x_open_display)(ptr::null()) };
            if ptr.is_null() {
                None
            } else {
                Some(Self { api, ptr })
            }
        }
    }

    impl Drop for ScopedDisplay {
        fn drop(&mut self) {
            unsafe { (self.api.x_close_display)(self.ptr) };
        }
    }

    fn now_ms() -> u64 {
        static EPOCH: OnceLock<Instant> = OnceLock::new();
        EPOCH.get_or_init(Instant::now).elapsed().as_millis() as u64
    }

    fn env_nonempty(name: &str) -> Option<String> {
        std::env::var(name)
            .ok()
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
    }

    fn current_display_server() -> DisplayServer {
        detect_display_server(
            env_nonempty("XDG_SESSION_TYPE").as_deref(),
            env_nonempty("WAYLAND_DISPLAY").as_deref(),
            env_nonempty("DISPLAY").as_deref(),
        )
    }

    fn has_xtest(dpy: &ScopedDisplay) -> bool {
        let (mut ev, mut err, mut maj, mut min) = (0, 0, 0, 0);
        unsafe {
            (dpy.api.xtest_query_extension)(dpy.ptr, &mut ev, &mut err, &mut maj, &mut min) != 0
        }
    }

    fn xinput2_opcode(dpy: &ScopedDisplay) -> Option<c_int> {
        let name = CString::new("XInputExtension").ok()?;
        let (mut opcode, mut event, mut error) = (0, 0, 0);
        let present = unsafe {
            (dpy.api.x_query_extension)(dpy.ptr, name.as_ptr(), &mut opcode, &mut event, &mut error)
                != 0
        };
        if !present {
            return None;
        }
        let (mut maj, mut min) = (2, 0);
        let status = unsafe { (dpy.api.xi_query_version)(dpy.ptr, &mut maj, &mut min) };
        if status == 0 && maj >= 2 {
            Some(opcode)
        } else {
            None
        }
    }

    fn probe_x11_ready() -> bool {
        let Some(dpy) = ScopedDisplay::open() else {
            return false;
        };
        has_xtest(&dpy) && xinput2_opcode(&dpy).is_some()
    }

    pub fn target_platform() -> Option<String> {
        let server = current_display_server();
        let ready = server == DisplayServer::X11 && probe_x11_ready();
        classify_target_availability(server, ready)
            .0
            .map(str::to_string)
    }

    pub fn unsupported_reason() -> Option<String> {
        let server = current_display_server();
        let ready = server == DisplayServer::X11 && probe_x11_ready();
        classify_target_availability(server, ready)
            .1
            .map(str::to_string)
    }

    // ---------------- D-Bus logind & ScreenSaver lock watcher ----------------

    struct DbusLockState {
        logind_active_known: AtomicBool,
        logind_active: AtomicBool,
        logind_locked_known: AtomicBool,
        logind_locked: AtomicBool,
        fdo_screensaver_active: AtomicBool,
        gnome_screensaver_active: AtomicBool,
        screensaver_known: AtomicBool,
        logind_session_id: Mutex<Option<String>>,
        init_done: Mutex<(bool, bool)>, // (logind_initial_done, screensaver_initial_done)
        init_cv: Condvar,
    }

    impl DbusLockState {
        fn new() -> Self {
            Self {
                logind_active_known: AtomicBool::new(false),
                logind_active: AtomicBool::new(true),
                logind_locked_known: AtomicBool::new(false),
                logind_locked: AtomicBool::new(false),
                fdo_screensaver_active: AtomicBool::new(false),
                gnome_screensaver_active: AtomicBool::new(false),
                screensaver_known: AtomicBool::new(false),
                logind_session_id: Mutex::new(None),
                init_done: Mutex::new((false, false)),
                init_cv: Condvar::new(),
            }
        }

        fn mark_logind_init_done(&self) {
            if let Ok(mut done) = self.init_done.lock() {
                done.0 = true;
                self.init_cv.notify_all();
            }
        }

        fn mark_screensaver_init_done(&self) {
            if let Ok(mut done) = self.init_done.lock() {
                done.1 = true;
                self.init_cv.notify_all();
            }
        }

        fn wait_initial(&self, timeout: Duration) {
            let deadline = Instant::now() + timeout;
            let Ok(mut done) = self.init_done.lock() else {
                return;
            };
            while !(done.0 && done.1) {
                let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
                    break;
                };
                match self.init_cv.wait_timeout(done, remaining) {
                    Ok((guard, res)) => {
                        done = guard;
                        if res.timed_out() {
                            break;
                        }
                    }
                    Err(_) => break,
                }
            }
        }

        fn snapshot(&self) -> DbusLockSnapshot {
            let logind_active = self
                .logind_active_known
                .load(Ordering::Acquire)
                .then(|| self.logind_active.load(Ordering::Acquire));
            let logind_locked = self
                .logind_locked_known
                .load(Ordering::Acquire)
                .then(|| self.logind_locked.load(Ordering::Acquire));
            let screensaver_active = self.screensaver_known.load(Ordering::Acquire).then(|| {
                self.fdo_screensaver_active.load(Ordering::Acquire)
                    || self.gnome_screensaver_active.load(Ordering::Acquire)
            });
            let logind_session_id = self
                .logind_session_id
                .lock()
                .ok()
                .and_then(|guard| guard.clone());
            DbusLockSnapshot {
                logind_session_id,
                logind_active,
                logind_locked,
                screensaver_active,
            }
        }

        fn apply_logind_properties(&self, props: &HashMap<String, OwnedValue>) {
            if let Some(val) = props.get("Id") {
                if let Ok(id) = <&str>::try_from(val) {
                    let trimmed = id.trim();
                    if !trimmed.is_empty() {
                        if let Ok(mut slot) = self.logind_session_id.lock() {
                            *slot = Some(trimmed.to_string());
                        }
                    }
                }
            }
            if let Some(val) = props.get("LockedHint") {
                if let Ok(locked) = bool::try_from(val) {
                    self.logind_locked.store(locked, Ordering::Release);
                    self.logind_locked_known.store(true, Ordering::Release);
                }
            }
            let active_prop = props.get("Active").and_then(|val| bool::try_from(val).ok());
            let state_prop = props
                .get("State")
                .and_then(|val| <&str>::try_from(val).ok())
                .map(|s| s.trim() == "active");
            match (active_prop, state_prop) {
                (Some(a), Some(s)) => {
                    self.logind_active.store(a && s, Ordering::Release);
                    self.logind_active_known.store(true, Ordering::Release);
                }
                (Some(a), None) => {
                    self.logind_active.store(a, Ordering::Release);
                    self.logind_active_known.store(true, Ordering::Release);
                }
                (None, Some(s)) => {
                    self.logind_active.store(s, Ordering::Release);
                    self.logind_active_known.store(true, Ordering::Release);
                }
                (None, None) => {}
            }
        }
    }

    fn resolve_logind_session_path(
        conn: &DbusConnection,
        uid: u32,
        display: Option<&str>,
    ) -> Option<(Option<String>, OwnedObjectPath)> {
        // 1. Explicit XDG_SESSION_ID if present.
        if let Some(id) = env_nonempty("XDG_SESSION_ID") {
            if let Ok(reply) = conn.call_method(
                Some("org.freedesktop.login1"),
                "/org/freedesktop/login1",
                Some("org.freedesktop.login1.Manager"),
                "GetSession",
                &(id.as_str(),),
            ) {
                if let Ok(path) = reply.body().deserialize::<OwnedObjectPath>() {
                    return Some((Some(id), path));
                }
            }
        }
        // 2. Process cgroup lookup (works even when XDG_SESSION_ID was stripped).
        if let Ok(reply) = conn.call_method(
            Some("org.freedesktop.login1"),
            "/org/freedesktop/login1",
            Some("org.freedesktop.login1.Manager"),
            "GetSessionByPID",
            &(std::process::id(),),
        ) {
            if let Ok(path) = reply.body().deserialize::<OwnedObjectPath>() {
                return Some((None, path));
            }
        }
        // 3. logind User.Display (authoritative primary graphical session for
        // systemd --user services running outside the login session cgroup).
        if let Ok(user_reply) = conn.call_method(
            Some("org.freedesktop.login1"),
            "/org/freedesktop/login1",
            Some("org.freedesktop.login1.Manager"),
            "GetUser",
            &(uid,),
        ) {
            if let Ok(user_path) = user_reply.body().deserialize::<OwnedObjectPath>() {
                if let Ok(prop_reply) = conn.call_method(
                    Some("org.freedesktop.login1"),
                    user_path.as_str(),
                    Some("org.freedesktop.DBus.Properties"),
                    "Get",
                    &("org.freedesktop.login1.User", "Display"),
                ) {
                    if let Ok(val) = prop_reply.body().deserialize::<OwnedValue>() {
                        if let Ok((sid, spath)) = <(String, OwnedObjectPath)>::try_from(val) {
                            if !sid.is_empty() && spath.as_str() != "/" {
                                return Some((Some(sid), spath));
                            }
                        }
                    }
                }
            }
        }
        // 4. Fallback: enumerate sessions for this UID and select the X11 session.
        let list_reply = conn
            .call_method(
                Some("org.freedesktop.login1"),
                "/org/freedesktop/login1",
                Some("org.freedesktop.login1.Manager"),
                "ListSessions",
                &(),
            )
            .ok()?;
        let raw_sessions: Vec<(String, u32, String, String, OwnedObjectPath)> =
            list_reply.body().deserialize().ok()?;
        let mut candidates = Vec::new();
        let mut paths = HashMap::new();
        for (sid, suid, _user, _seat, spath) in raw_sessions {
            if suid != uid {
                continue;
            }
            let Ok(props_reply) = conn.call_method(
                Some("org.freedesktop.login1"),
                spath.as_str(),
                Some("org.freedesktop.DBus.Properties"),
                "GetAll",
                &("org.freedesktop.login1.Session",),
            ) else {
                continue;
            };
            let Ok(props) = props_reply
                .body()
                .deserialize::<HashMap<String, OwnedValue>>()
            else {
                continue;
            };
            let session_type = props
                .get("Type")
                .and_then(|v| <&str>::try_from(v).ok())
                .unwrap_or("")
                .to_string();
            let sess_display = props
                .get("Display")
                .and_then(|v| <&str>::try_from(v).ok())
                .unwrap_or("")
                .to_string();
            let active = props
                .get("Active")
                .and_then(|v| bool::try_from(v).ok())
                .unwrap_or(false);
            let state = props
                .get("State")
                .and_then(|v| <&str>::try_from(v).ok())
                .unwrap_or("")
                .to_string();
            paths.insert(sid.clone(), spath);
            candidates.push(LogindSessionCandidate {
                id: sid,
                uid: suid,
                session_type,
                display: sess_display,
                active,
                state,
            });
        }
        let chosen = select_logind_session(&candidates, uid, display)?;
        let spath = paths.remove(&chosen.id)?;
        Some((Some(chosen.id.clone()), spath))
    }

    fn run_logind_watcher(state: Arc<DbusLockState>) {
        let conn = match DbusConnectionBuilder::system()
            .map(|b| b.method_timeout(Duration::from_secs(2)))
            .and_then(|b| b.build())
        {
            Ok(conn) => conn,
            Err(_) => {
                state.mark_logind_init_done();
                return;
            }
        };
        let uid = unsafe { geteuid() };
        let display = env_nonempty("DISPLAY");
        let Some((resolved_id, session_path)) =
            resolve_logind_session_path(&conn, uid, display.as_deref())
        else {
            state.mark_logind_init_done();
            return;
        };
        if let Some(id) = resolved_id {
            if let Ok(mut slot) = state.logind_session_id.lock() {
                *slot = Some(id);
            }
        }
        if let Ok(props_reply) = conn.call_method(
            Some("org.freedesktop.login1"),
            session_path.as_str(),
            Some("org.freedesktop.DBus.Properties"),
            "GetAll",
            &("org.freedesktop.login1.Session",),
        ) {
            if let Ok(props) = props_reply
                .body()
                .deserialize::<HashMap<String, OwnedValue>>()
            {
                state.apply_logind_properties(&props);
            }
        }
        state.mark_logind_init_done();

        let Ok(rule_builder) = MatchRule::builder()
            .msg_type(DbusMessageType::Signal)
            .path(session_path.as_str())
        else {
            return;
        };
        let rule = rule_builder.build();
        let Ok(iter) = MessageIterator::for_match_rule(rule, &conn, Some(64)) else {
            return;
        };
        for item in iter {
            let Ok(msg) = item else {
                break;
            };
            let header = msg.header();
            let iface = header.interface().map(|i| i.as_str());
            let member = header.member().map(|m| m.as_str());
            match (iface, member) {
                (Some("org.freedesktop.login1.Session"), Some("Lock")) => {
                    state.logind_locked.store(true, Ordering::Release);
                    state.logind_locked_known.store(true, Ordering::Release);
                }
                (Some("org.freedesktop.login1.Session"), Some("Unlock")) => {
                    state.logind_locked.store(false, Ordering::Release);
                    state.logind_locked_known.store(true, Ordering::Release);
                }
                (Some("org.freedesktop.DBus.Properties"), Some("PropertiesChanged")) => {
                    if let Ok((changed_iface, changed, _invalidated)) = msg
                        .body()
                        .deserialize::<(String, HashMap<String, OwnedValue>, Vec<String>)>()
                    {
                        if changed_iface == "org.freedesktop.login1.Session" {
                            state.apply_logind_properties(&changed);
                        }
                    }
                }
                _ => {}
            }
        }
    }

    fn query_dbus_screensaver_active(conn: &DbusConnection, dest: &str, paths: &[&str], iface: &str) -> Option<bool> {
        for &path in paths {
            if let Ok(reply) = conn.call_method(Some(dest), path, Some(iface), "GetActive", &()) {
                if let Ok(active) = reply.body().deserialize::<bool>() {
                    return Some(active);
                }
            }
        }
        None
    }

    fn run_screensaver_watcher(state: Arc<DbusLockState>) {
        let conn = match DbusConnectionBuilder::session()
            .map(|b| b.method_timeout(Duration::from_secs(2)))
            .and_then(|b| b.build())
        {
            Ok(conn) => conn,
            Err(_) => {
                state.mark_screensaver_init_done();
                return;
            }
        };
        if let Some(active) = query_dbus_screensaver_active(
            &conn,
            "org.freedesktop.ScreenSaver",
            &["/org/freedesktop/ScreenSaver", "/ScreenSaver"],
            "org.freedesktop.ScreenSaver",
        ) {
            state.fdo_screensaver_active.store(active, Ordering::Release);
            state.screensaver_known.store(true, Ordering::Release);
        }
        if let Some(active) = query_dbus_screensaver_active(
            &conn,
            "org.gnome.ScreenSaver",
            &["/org/gnome/ScreenSaver"],
            "org.gnome.ScreenSaver",
        ) {
            state.gnome_screensaver_active.store(active, Ordering::Release);
            state.screensaver_known.store(true, Ordering::Release);
        }
        state.mark_screensaver_init_done();

        let Ok(rule_builder) = MatchRule::builder()
            .msg_type(DbusMessageType::Signal)
            .member("ActiveChanged")
        else {
            return;
        };
        let rule = rule_builder.build();
        let Ok(iter) = MessageIterator::for_match_rule(rule, &conn, Some(64)) else {
            return;
        };
        for item in iter {
            let Ok(msg) = item else {
                break;
            };
            let header = msg.header();
            let iface = header.interface().map(|i| i.as_str());
            let Ok(active) = msg.body().deserialize::<bool>() else {
                continue;
            };
            match iface {
                Some("org.freedesktop.ScreenSaver")
                | Some("org.mate.ScreenSaver")
                | Some("org.cinnamon.ScreenSaver") => {
                    state.fdo_screensaver_active.store(active, Ordering::Release);
                    state.screensaver_known.store(true, Ordering::Release);
                }
                Some("org.gnome.ScreenSaver") => {
                    state.gnome_screensaver_active.store(active, Ordering::Release);
                    state.screensaver_known.store(true, Ordering::Release);
                }
                _ => {}
            }
        }
    }

    fn dbus_lock_snapshot() -> DbusLockSnapshot {
        static WATCHER: OnceLock<Arc<DbusLockState>> = OnceLock::new();
        let state = WATCHER.get_or_init(|| {
            let state = Arc::new(DbusLockState::new());
            let logind_state = state.clone();
            if std::thread::Builder::new()
                .name("tarobot-dbus-logind".into())
                .spawn(move || run_logind_watcher(logind_state))
                .is_err()
            {
                state.mark_logind_init_done();
            }
            let ss_state = state.clone();
            if std::thread::Builder::new()
                .name("tarobot-dbus-screensaver".into())
                .spawn(move || run_screensaver_watcher(ss_state))
                .is_err()
            {
                state.mark_screensaver_init_done();
            }
            state.wait_initial(Duration::from_millis(120));
            state
        });
        state.snapshot()
    }

    /// Persistent connection + held-input state + cached session probe + scratch
    /// Unicode keycodes for posting input. Serialized by one mutex so Xlib calls
    /// never race and input events never open a fresh X11 connection.
    struct InjectorState {
        dpy: Option<ScopedDisplay>,
        xtest_available: bool,
        xinput2_available: bool,
        session_cache: Option<SessionCache>,
        held: Held,
        scratch_keycodes: Vec<u8>,
        scratch_cursor: usize,
    }

    unsafe impl Send for InjectorState {}

    impl InjectorState {
        const fn new() -> Self {
            Self {
                dpy: None,
                xtest_available: false,
                xinput2_available: false,
                session_cache: None,
                held: Held::new(),
                scratch_keycodes: Vec::new(),
                scratch_cursor: 0,
            }
        }

        fn ensure_display(&mut self) -> Result<&ScopedDisplay, String> {
            if self.dpy.is_none() {
                let dpy = ScopedDisplay::open().ok_or_else(|| "screen_input_unavailable".to_string())?;
                self.xtest_available = has_xtest(&dpy);
                self.xinput2_available = xinput2_opcode(&dpy).is_some();
                if !self.xtest_available {
                    return Err("screen_input_unavailable".into());
                }
                self.dpy = Some(dpy);
            }
            self.dpy.as_ref().ok_or_else(|| "screen_input_unavailable".into())
        }

        fn restore_scratch_keycodes(&mut self) {
            if self.scratch_keycodes.is_empty() {
                return;
            }
            let Some(dpy) = self.dpy.as_ref() else {
                self.scratch_keycodes.clear();
                self.scratch_cursor = 0;
                return;
            };
            let zero: KeySym = 0;
            for &kc in &self.scratch_keycodes {
                unsafe {
                    (dpy.api.x_change_keyboard_mapping)(dpy.ptr, kc as c_int, 1, &zero, 1);
                }
            }
            unsafe {
                (dpy.api.x_sync)(dpy.ptr, 0);
            }
            self.scratch_keycodes.clear();
            self.scratch_cursor = 0;
        }
    }

    static INJECTOR: Mutex<InjectorState> = Mutex::new(InjectorState::new());

    fn root_rect(dpy: &ScopedDisplay) -> Rect {
        let screen = unsafe { (dpy.api.x_default_screen)(dpy.ptr) };
        let width = unsafe { (dpy.api.x_display_width)(dpy.ptr, screen) };
        let height = unsafe { (dpy.api.x_display_height)(dpy.ptr, screen) };
        Rect {
            x: 0,
            y: 0,
            width: width.max(1),
            height: height.max(1),
        }
    }

    pub fn monitors() -> Result<Vec<Rect>, String> {
        let dpy = ScopedDisplay::open().ok_or_else(|| "screen_unavailable".to_string())?;
        let root = unsafe { (dpy.api.x_default_root_window)(dpy.ptr) };
        let mut list = Vec::new();
        // 1. Prefer RandR 1.5 XRRGetMonitors (accurate logical/physical monitor bounds).
        if let (Some(q_ext), Some(q_ver), Some(get_mon), Some(free_mon)) = (
            dpy.api.xrr_query_extension,
            dpy.api.xrr_query_version,
            dpy.api.xrr_get_monitors,
            dpy.api.xrr_free_monitors,
        ) {
            let (mut ev, mut err, mut maj, mut min) = (0, 0, 0, 0);
            let ok = unsafe {
                q_ext(dpy.ptr, &mut ev, &mut err) != 0 && q_ver(dpy.ptr, &mut maj, &mut min) != 0
            };
            if ok && (maj > 1 || (maj == 1 && min >= 5)) {
                let mut count: c_int = 0;
                let ptr = unsafe { get_mon(dpy.ptr, root, 1, &mut count) };
                if !ptr.is_null() && count > 0 {
                    let slice = unsafe { std::slice::from_raw_parts(ptr, count as usize) };
                    for m in slice {
                        list.push(Rect {
                            x: m.x,
                            y: m.y,
                            width: m.width,
                            height: m.height,
                        });
                    }
                    unsafe { free_mon(ptr) };
                }
            } else if ok && (maj > 1 || (maj == 1 && min >= 3)) {
                // 2. Fallback to RandR 1.3 CRTC enumeration.
                if let (Some(get_res), Some(free_res), Some(get_crtc), Some(free_crtc)) = (
                    dpy.api.xrr_get_screen_resources_current,
                    dpy.api.xrr_free_screen_resources,
                    dpy.api.xrr_get_crtc_info,
                    dpy.api.xrr_free_crtc_info,
                ) {
                    let res = unsafe { get_res(dpy.ptr, root) };
                    if !res.is_null() {
                        let crtcs = unsafe {
                            let r = &*res;
                            if r.crtcs.is_null() || r.ncrtc <= 0 {
                                &[]
                            } else {
                                std::slice::from_raw_parts(r.crtcs, r.ncrtc as usize)
                            }
                        };
                        for &crtc in crtcs {
                            let info = unsafe { get_crtc(dpy.ptr, res, crtc) };
                            if !info.is_null() {
                                let ci = unsafe { &*info };
                                if ci.mode != 0 && ci.width > 0 && ci.height > 0 {
                                    list.push(Rect {
                                        x: ci.x,
                                        y: ci.y,
                                        width: ci.width as i32,
                                        height: ci.height as i32,
                                    });
                                }
                                unsafe { free_crtc(info) };
                            }
                        }
                        unsafe { free_res(res) };
                    }
                }
            }
        }
        let normalized = normalize_monitors(list);
        if normalized.is_empty() {
            Ok(vec![root_rect(&dpy)])
        } else {
            Ok(normalized)
        }
    }

    fn read_pointer_mapping(dpy: &ScopedDisplay) -> [u8; 32] {
        let mut map = [0u8; 32];
        let count = unsafe { (dpy.api.x_get_pointer_mapping)(dpy.ptr, map.as_mut_ptr(), 32) };
        if count <= 0 {
            map[0] = 1;
            map[1] = 2;
            map[2] = 3;
        }
        map
    }

    pub fn physical_button_now(button: Button) -> Result<Button, String> {
        let mut state = INJECTOR
            .lock()
            .map_err(|_| "screen_input_unavailable".to_string())?;
        let dpy = state.ensure_display()?;
        let map = read_pointer_mapping(dpy);
        Ok(physical_button(button, &map))
    }

    pub fn held() -> u32 {
        INJECTOR
            .lock()
            .map(|state| state.held.len().min(u32::MAX as usize) as u32)
            .unwrap_or(0)
    }

    fn query_x11_screensaver_on(dpy: &ScopedDisplay) -> bool {
        let (Some(q_ext), Some(alloc), Some(query)) = (
            dpy.api.xss_query_extension,
            dpy.api.xss_alloc_info,
            dpy.api.xss_query_info,
        ) else {
            return false;
        };
        let (mut ev, mut err) = (0, 0);
        if unsafe { q_ext(dpy.ptr, &mut ev, &mut err) == 0 } {
            return false;
        }
        let info = unsafe { alloc() };
        if info.is_null() {
            return false;
        }
        let root = unsafe { (dpy.api.x_default_root_window)(dpy.ptr) };
        let mut active = false;
        if unsafe { query(dpy.ptr, root, info) != 0 } {
            active = unsafe { (*info).state == SCREEN_SAVER_ON };
        }
        unsafe { (dpy.api.x_free)(info as *mut c_void) };
        active
    }

    fn session_state_locked(state: &mut InjectorState, allow_cache: bool) -> Session {
        let server = current_display_server();
        if server != DisplayServer::X11 {
            state.session_cache = None;
            return Session {
                available: false,
                on_console: false,
                locked: true,
                unique: None,
            };
        }
        let dbus = dbus_lock_snapshot();
        let now = now_ms();
        if allow_cache {
            if let Some(cached) = state
                .session_cache
                .as_ref()
                .and_then(|cache| cache.get_if_fresh(now, &dbus))
            {
                return cached;
            }
        }
        let screensaver_on = match state.ensure_display() {
            Ok(dpy) => query_x11_screensaver_on(dpy),
            Err(_) => {
                state.session_cache = None;
                return Session {
                    available: false,
                    on_console: false,
                    locked: true,
                    unique: None,
                };
            }
        };
        let xtest_available = state.xtest_available;
        let xinput2_available = state.xinput2_available;

        let uid = unsafe { geteuid() };
        let env_session_id = env_nonempty("XDG_SESSION_ID");
        let session_id = env_session_id.or(dbus.logind_session_id);
        let systemd_active = dbus.logind_active.or_else(|| {
            session_id.as_deref().and_then(|id| {
                if id.is_empty()
                    || !id
                        .chars()
                        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
                {
                    return None;
                }
                let text = std::fs::read_to_string(format!("/run/systemd/sessions/{id}")).ok()?;
                parse_systemd_session_active(&text)
            })
        });

        let display_part = sanitize_session_token(
            env_nonempty("DISPLAY").as_deref().unwrap_or("0"),
            32,
        );
        let unique = match session_id {
            Some(id) => format!("{uid}-{}-{display_part}", sanitize_session_token(&id, 48)),
            None => format!("{uid}-{display_part}"),
        };

        let session = classify_session(&SessionFacts {
            server: Some(server),
            x11_connected: true,
            xtest_available,
            xinput2_available,
            systemd_active,
            logind_locked: dbus.logind_locked,
            dbus_screensaver_active: dbus.screensaver_active,
            screensaver_on,
            unique: Some(unique),
        });
        state.session_cache = Some(SessionCache {
            cached_at_ms: now,
            session: session.clone(),
        });
        session
    }

    pub fn session_state() -> Session {
        let Ok(mut state) = INJECTOR.lock() else {
            return Session {
                available: false,
                on_console: false,
                locked: true,
                unique: None,
            };
        };
        session_state_locked(&mut state, false)
    }

    fn emit_xinputs(state: &mut InjectorState, inputs: &[XInput]) -> Result<(), String> {
        if inputs.is_empty() {
            return Ok(());
        }
        let watch = watching();
        let at = now_ms();
        // Record BEFORE injecting so the XInput2 monitor thread never races
        // ahead of our outstanding counter and misclassifies our own event.
        if let Some(monitor) = watch.as_ref() {
            for input in inputs {
                monitor.record_sent(input.kind(), input.raw_event_count(), at);
            }
        }
        let dpy = state.ensure_display()?;
        let screen = unsafe { (dpy.api.x_default_screen)(dpy.ptr) };
        let mut applied = Vec::with_capacity(inputs.len());
        let mut failed = false;
        for &input in inputs {
            let ok = match input {
                XInput::Motion { x, y } => unsafe {
                    (dpy.api.xtest_fake_motion_event)(dpy.ptr, screen, x, y, 0) != 0
                },
                XInput::Button { button, down } => unsafe {
                    (dpy.api.xtest_fake_button_event)(
                        dpy.ptr,
                        button.x11_number(),
                        if down { 1 } else { 0 },
                        0,
                    ) != 0
                },
                XInput::WheelClick { x11_button } => unsafe {
                    (dpy.api.xtest_fake_button_event)(dpy.ptr, x11_button, 1, 0) != 0
                        && (dpy.api.xtest_fake_button_event)(dpy.ptr, x11_button, 0, 0) != 0
                },
                XInput::Key { keycode, down } => unsafe {
                    (dpy.api.xtest_fake_key_event)(
                        dpy.ptr,
                        keycode as c_uint,
                        if down { 1 } else { 0 },
                        0,
                    ) != 0
                },
            };
            if ok {
                applied.push(input);
            } else {
                failed = true;
                break;
            }
        }
        unsafe {
            (dpy.api.x_flush)(dpy.ptr);
        }
        for input in &applied {
            state.held.apply(input);
        }
        if failed {
            Err("screen_input_blocked".into())
        } else {
            Ok(())
        }
    }

    pub fn post_mouse(
        action: Mouse,
        button: Button,
        x: f64,
        y: f64,
        clicks: i64,
    ) -> Result<(), String> {
        let mut state = INJECTOR
            .lock()
            .map_err(|_| "screen_input_unavailable".to_string())?;
        if !session_state_locked(&mut state, true).controllable() {
            return Err("screen_locked".into());
        }
        let root = {
            let dpy = state.ensure_display()?;
            root_rect(dpy)
        };
        let inputs = mouse_inputs(action, button, x, y, root, clicks)?;
        emit_xinputs(&mut state, &inputs)
    }

    pub fn post_scroll(x: f64, y: f64, vertical: i32, horizontal: i32) -> Result<(), String> {
        let mut state = INJECTOR
            .lock()
            .map_err(|_| "screen_input_unavailable".to_string())?;
        if !session_state_locked(&mut state, true).controllable() {
            return Err("screen_locked".into());
        }
        let root = {
            let dpy = state.ensure_display()?;
            root_rect(dpy)
        };
        let inputs = wheel_inputs(x, y, root, vertical, horizontal)?;
        emit_xinputs(&mut state, &inputs)
    }

    pub fn post_key(keycode: u16, down: bool, modifier: bool) -> Result<(), String> {
        let inputs = key_inputs(keycode, down, modifier)?;
        let mut state = INJECTOR
            .lock()
            .map_err(|_| "screen_input_unavailable".to_string())?;
        if down && !session_state_locked(&mut state, true).controllable() {
            return Err("screen_locked".into());
        }
        emit_xinputs(&mut state, &inputs)
    }

    fn find_mapped_keysym(
        dpy: &ScopedDisplay,
        target: KeySym,
    ) -> (Option<(u8, bool)>, Vec<u8>) {
        let (mut min_kc, mut max_kc) = (0, 0);
        unsafe { (dpy.api.x_display_keycodes)(dpy.ptr, &mut min_kc, &mut max_kc) };
        let min_u = min_kc.clamp(8, 255) as usize;
        let max_u = max_kc.clamp(min_kc, 255) as usize;
        let count = (max_u - min_u + 1) as c_int;
        let mut per_kc: c_int = 0;
        let table = unsafe { (dpy.api.x_get_keyboard_mapping)(dpy.ptr, min_u as u8, count, &mut per_kc) };
        if table.is_null() || per_kc <= 0 {
            return (None, Vec::new());
        }
        let stride = per_kc as usize;
        let total = (count as usize) * stride;
        let slice = unsafe { std::slice::from_raw_parts(table, total) };
        let mut found: Option<(u8, bool)> = None;
        let mut unused = Vec::new();
        for offset in 0..(count as usize) {
            let kc = (min_u + offset) as u8;
            let row = &slice[offset * stride..(offset + 1) * stride];
            if found.is_none() {
                if row[0] == target {
                    found = Some((kc, false));
                } else if stride > 1 && row[1] == target {
                    found = Some((kc, true));
                }
            }
            if row.iter().all(|&sym| sym == 0) {
                unused.push(kc);
            }
        }
        unsafe { (dpy.api.x_free)(table as *mut c_void) };
        (found, unused)
    }

    pub fn post_text(text: &str) -> Result<(), String> {
        let steps = text_plan(text)?;
        let mut state = INJECTOR
            .lock()
            .map_err(|_| "screen_input_unavailable".to_string())?;
        if !session_state_locked(&mut state, true).controllable() {
            return Err("screen_locked".into());
        }
        state.ensure_display()?;

        for step in steps {
            match step {
                TextStep::Key(kc) => {
                    emit_xinputs(
                        &mut state,
                        &[
                            XInput::Key {
                                keycode: kc,
                                down: true,
                            },
                            XInput::Key {
                                keycode: kc,
                                down: false,
                            },
                        ],
                    )?;
                }
                TextStep::KeySym(ks) => {
                    let target = ks as KeySym;
                    let (mapped, unused) = {
                        let dpy = state.ensure_display()?;
                        find_mapped_keysym(dpy, target)
                    };
                    if let Some((kc, shifted)) = mapped {
                        if shifted {
                            emit_xinputs(
                                &mut state,
                                &[
                                    XInput::Key {
                                        keycode: KEYCODE_SHIFT_LEFT,
                                        down: true,
                                    },
                                    XInput::Key {
                                        keycode: kc as u16,
                                        down: true,
                                    },
                                    XInput::Key {
                                        keycode: kc as u16,
                                        down: false,
                                    },
                                    XInput::Key {
                                        keycode: KEYCODE_SHIFT_LEFT,
                                        down: false,
                                    },
                                ],
                            )?;
                        } else {
                            emit_xinputs(
                                &mut state,
                                &[
                                    XInput::Key {
                                        keycode: kc as u16,
                                        down: true,
                                    },
                                    XInput::Key {
                                        keycode: kc as u16,
                                        down: false,
                                    },
                                ],
                            )?;
                        }
                    } else {
                        // Allocate up to 4 originally-unused high keycodes as a
                        // rotating scratch ring so rapid CJK/Unicode text never
                        // clobbers a keycode before the focused X11 app handles
                        // the preceding KeyPress. Restored to NoSymbol in release_all.
                        if state.scratch_keycodes.is_empty() {
                            for &kc in unused.iter().rev().take(4) {
                                state.scratch_keycodes.push(kc);
                            }
                        }
                        if state.scratch_keycodes.is_empty() {
                            return Err("screen_input_blocked".into());
                        }
                        let idx = state.scratch_cursor % state.scratch_keycodes.len();
                        state.scratch_cursor = state.scratch_cursor.wrapping_add(1);
                        let scratch_kc = state.scratch_keycodes[idx];
                        {
                            let dpy = state.ensure_display()?;
                            unsafe {
                                (dpy.api.x_change_keyboard_mapping)(
                                    dpy.ptr,
                                    scratch_kc as c_int,
                                    1,
                                    &target,
                                    1,
                                );
                                (dpy.api.x_sync)(dpy.ptr, 0);
                            }
                        }
                        emit_xinputs(
                            &mut state,
                            &[
                                XInput::Key {
                                    keycode: scratch_kc as u16,
                                    down: true,
                                },
                                XInput::Key {
                                    keycode: scratch_kc as u16,
                                    down: false,
                                },
                            ],
                        )?;
                    }
                }
            }
        }
        Ok(())
    }

    pub fn cursor() -> Result<(i32, i32), String> {
        let mut state = INJECTOR
            .lock()
            .map_err(|_| "screen_input_unavailable".to_string())?;
        let dpy = state.ensure_display()?;
        let root = unsafe { (dpy.api.x_default_root_window)(dpy.ptr) };
        let (mut root_ret, mut child_ret) = (0, 0);
        let (mut rx, mut ry, mut wx, mut wy) = (0, 0, 0, 0);
        let mut mask = 0;
        let ok = unsafe {
            (dpy.api.x_query_pointer)(
                dpy.ptr,
                root,
                &mut root_ret,
                &mut child_ret,
                &mut rx,
                &mut ry,
                &mut wx,
                &mut wy,
                &mut mask,
            ) != 0
        };
        if ok {
            Ok((rx, ry))
        } else {
            Err("screen_unavailable".into())
        }
    }

    pub fn cursor_shape() -> &'static str {
        let Ok(mut state) = INJECTOR.lock() else {
            return "unknown";
        };
        let Ok(dpy) = state.ensure_display() else {
            return "unknown";
        };
        let (Some(q_ver), Some(get_img)) =
            (dpy.api.xfixes_query_version, dpy.api.xfixes_get_cursor_image)
        else {
            return "unknown";
        };
        let (mut maj, mut min) = (2, 0);
        if unsafe { q_ver(dpy.ptr, &mut maj, &mut min) == 0 } || maj < 2 {
            return "unknown";
        }
        let img = unsafe { get_img(dpy.ptr) };
        if img.is_null() {
            return "unknown";
        }
        let name = unsafe {
            if (*img).name.is_null() {
                None
            } else {
                CStr::from_ptr((*img).name).to_str().ok()
            }
        };
        let mapped = map_cursor_name(name);
        unsafe { (dpy.api.x_free)(img as *mut c_void) };
        mapped
    }

    pub fn release_all() -> Result<u32, String> {
        let mut state = INJECTOR
            .lock()
            .map_err(|_| "screen_input_unavailable".to_string())?;
        let ups = state.held.releases();
        let count = ups.len() as u32;
        if !ups.is_empty() {
            emit_xinputs(&mut state, &ups)?;
        }
        state.restore_scratch_keycodes();
        Ok(count)
    }

    pub fn release_candidates(keys: &[u16], buttons: &[Button]) -> Result<u32, String> {
        let mut state = INJECTOR
            .lock()
            .map_err(|_| "screen_input_unavailable".to_string())?;
        let (keymap, pointer_mask, pointer_map) = {
            let dpy = state.ensure_display()?;
            let mut km = [0u8; 32];
            unsafe { (dpy.api.x_query_keymap)(dpy.ptr, km.as_mut_ptr()) };
            let root = unsafe { (dpy.api.x_default_root_window)(dpy.ptr) };
            let (mut r, mut c) = (0, 0);
            let (mut rx, mut ry, mut wx, mut wy) = (0, 0, 0, 0);
            let mut mask = 0u32;
            unsafe {
                (dpy.api.x_query_pointer)(
                    dpy.ptr, root, &mut r, &mut c, &mut rx, &mut ry, &mut wx, &mut wy, &mut mask,
                );
            }
            (km, mask, read_pointer_mapping(dpy))
        };
        let ups = candidate_releases(
            keys,
            buttons,
            &|kc| {
                let idx = (kc as usize) >> 3;
                let bit = 1u8 << (kc & 7);
                idx < 32 && (keymap[idx] & bit) != 0
            },
            &|phys| {
                let logical = logical_button_for_physical(phys, &pointer_map);
                (pointer_mask & logical.x11_mask()) != 0
            },
        )?;
        let count = ups.len() as u32;
        if !ups.is_empty() {
            emit_xinputs(&mut state, &ups)?;
        }
        Ok(count)
    }

    fn query_device_roles(dpy: &ScopedDisplay) -> (HashSet<c_int>, HashSet<c_int>) {
        let mut masters = HashSet::new();
        let mut xtest_slaves = HashSet::new();
        let mut count: c_int = 0;
        let info = unsafe { (dpy.api.xi_query_device)(dpy.ptr, XI_ALL_DEVICES, &mut count) };
        if !info.is_null() && count > 0 {
            let devices = unsafe { std::slice::from_raw_parts(info, count as usize) };
            for dev in devices {
                if dev.device_use == XI_MASTER_POINTER || dev.device_use == XI_MASTER_KEYBOARD {
                    masters.insert(dev.deviceid);
                } else if !dev.name.is_null() {
                    if let Ok(name) = unsafe { CStr::from_ptr(dev.name) }.to_str() {
                        if is_xtest_device_name(name) {
                            xtest_slaves.insert(dev.deviceid);
                        }
                    }
                }
            }
            unsafe { (dpy.api.xi_free_device_info)(info) };
        }
        (masters, xtest_slaves)
    }

    fn set_xi_mask(mask: &mut [u8; 4], evtype: c_int) {
        let idx = (evtype as usize) >> 3;
        let bit = 1u8 << (evtype & 7);
        if idx < mask.len() {
            mask[idx] |= bit;
        }
    }

    fn run_x11_monitor(state: Arc<MonitorState>) {
        let Some(dpy) = ScopedDisplay::open() else {
            state.failed.store(true, Ordering::Release);
            return;
        };
        let Some(xi_opcode) = xinput2_opcode(&dpy) else {
            state.failed.store(true, Ordering::Release);
            return;
        };
        let root = unsafe { (dpy.api.x_default_root_window)(dpy.ptr) };
        let mut mask_bytes = [0u8; 4];
        for ev in [
            XI_HIERARCHY_CHANGED,
            XI_RAW_KEY_PRESS,
            XI_RAW_KEY_RELEASE,
            XI_RAW_BUTTON_PRESS,
            XI_RAW_BUTTON_RELEASE,
            XI_RAW_MOTION,
        ] {
            set_xi_mask(&mut mask_bytes, ev);
        }
        let mut ev_mask = XIEventMask {
            deviceid: XI_ALL_DEVICES,
            mask_len: mask_bytes.len() as c_int,
            mask: mask_bytes.as_mut_ptr(),
        };
        let selected = unsafe { (dpy.api.xi_select_events)(dpy.ptr, root, &mut ev_mask, 1) };
        unsafe { (dpy.api.x_sync)(dpy.ptr, 0) };
        if selected != 0 {
            state.failed.store(true, Ordering::Release);
            return;
        }
        let (mut masters, mut xtest_slaves) = query_device_roles(&dpy);
        let fd = unsafe { (dpy.api.x_connection_number)(dpy.ptr) };
        if fd < 0 {
            state.failed.store(true, Ordering::Release);
            return;
        }

        state.turned(now_ms());
        state.alive.store(true, Ordering::Release);

        while !state.cancelled.load(Ordering::Acquire) {
            let mut pfd = PollFd {
                fd,
                events: POLLIN,
                revents: 0,
            };
            let ready = unsafe { poll(&mut pfd, 1, 50) };
            let at = now_ms();
            state.turned(at);
            if state.cancelled.load(Ordering::Acquire) {
                break;
            }
            if ready < 0 {
                // EINTR is normal; loop and re-check cancellation.
                std::thread::sleep(Duration::from_millis(5));
                continue;
            }
            if (pfd.revents & (POLLERR | POLLHUP | POLLNVAL)) != 0 {
                state.failed.store(true, Ordering::Release);
                break;
            }
            while unsafe { (dpy.api.x_pending)(dpy.ptr) } > 0 {
                let mut event = std::mem::MaybeUninit::<XEvent>::zeroed();
                unsafe { (dpy.api.x_next_event)(dpy.ptr, event.as_mut_ptr()) };
                let mut event = unsafe { event.assume_init() };
                let event_type = unsafe { event.event_type };
                if event_type != GENERIC_EVENT {
                    continue;
                }
                let cookie = unsafe { &mut event.xcookie };
                if cookie.extension != xi_opcode {
                    continue;
                }
                if unsafe { (dpy.api.x_get_event_data)(dpy.ptr, cookie) } == 0 {
                    continue;
                }
                if cookie.evtype == XI_HIERARCHY_CHANGED {
                    let updated = query_device_roles(&dpy);
                    masters = updated.0;
                    xtest_slaves = updated.1;
                } else if !cookie.data.is_null() {
                    let kind = match cookie.evtype {
                        XI_RAW_KEY_PRESS | XI_RAW_KEY_RELEASE => Some(EventKind::Key),
                        XI_RAW_BUTTON_PRESS | XI_RAW_BUTTON_RELEASE => Some(EventKind::Button),
                        XI_RAW_MOTION => Some(EventKind::Motion),
                        _ => None,
                    };
                    if let Some(kind) = kind {
                        let raw = unsafe { &*(cookie.data as *const XIRawEventHeader) };
                        let role = if masters.contains(&raw.deviceid) {
                            DeviceRole::Master
                        } else if xtest_slaves.contains(&raw.deviceid) {
                            DeviceRole::XTestSlave
                        } else {
                            DeviceRole::PhysicalSlave
                        };
                        state.on_raw_event(role, kind, now_ms());
                    }
                }
                unsafe { (dpy.api.x_free_event_data)(dpy.ptr, cookie) };
            }
        }
    }

    pub fn monitor_start() -> Result<(), String> {
        monitor_start_with(run_x11_monitor)
    }

    pub fn monitor_poll() -> MonitorPoll {
        monitor_poll_at(now_ms())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_x11_vs_wayland_including_xwayland() {
        assert_eq!(
            detect_display_server(Some("x11"), None, Some(":0")),
            DisplayServer::X11
        );
        assert_eq!(
            detect_display_server(None, None, Some(":99")),
            DisplayServer::X11
        );
        // Xwayland sets both WAYLAND_DISPLAY and DISPLAY: MUST be Wayland.
        assert_eq!(
            detect_display_server(Some("wayland"), Some("wayland-0"), Some(":0")),
            DisplayServer::Wayland
        );
        assert_eq!(
            detect_display_server(None, Some("wayland-0"), Some(":0")),
            DisplayServer::Wayland
        );
        assert_eq!(
            detect_display_server(Some("wayland"), None, Some(":0")),
            DisplayServer::Wayland
        );
        // Headless / TTY.
        assert_eq!(
            detect_display_server(Some("tty"), None, None),
            DisplayServer::Unknown
        );
        assert_eq!(
            detect_display_server(Some("x11"), None, None),
            DisplayServer::Unknown
        );

        assert_eq!(
            classify_target_availability(DisplayServer::X11, true),
            (Some("linux"), None)
        );
        assert_eq!(
            classify_target_availability(DisplayServer::X11, false),
            (None, Some("screen_linux_libs_missing"))
        );
        assert_eq!(
            classify_target_availability(DisplayServer::Wayland, false),
            (None, Some("screen_linux_wayland_unsupported"))
        );
        assert_eq!(
            classify_target_availability(DisplayServer::Unknown, false),
            (None, Some("screen_platform_unsupported"))
        );
    }

    #[test]
    fn resolves_left_handed_x11_pointer_mapping() {
        let normal = [1, 2, 3, 4, 5, 6, 7];
        assert_eq!(physical_button(Button::Left, &normal), Button::Left);
        assert_eq!(physical_button(Button::Right, &normal), Button::Right);
        assert_eq!(physical_button(Button::Other, &normal), Button::Other);

        let left_handed = [3, 2, 1, 4, 5, 6, 7];
        assert_eq!(physical_button(Button::Left, &left_handed), Button::Right);
        assert_eq!(physical_button(Button::Right, &left_handed), Button::Left);
        assert_eq!(physical_button(Button::Other, &left_handed), Button::Other);

        assert_eq!(
            logical_button_for_physical(Button::Right, &left_handed),
            Button::Left
        );
        assert_eq!(
            logical_button_for_physical(Button::Left, &left_handed),
            Button::Right
        );
    }

    #[test]
    fn validates_mouse_wheel_key_and_text_inputs() {
        let root = Rect {
            x: 0,
            y: 0,
            width: 3840,
            height: 2160,
        };
        assert_eq!(
            mouse_inputs(Mouse::Down, Button::Left, 100.0, 200.0, root, 1).unwrap(),
            vec![
                XInput::Motion { x: 100, y: 200 },
                XInput::Button {
                    button: Button::Left,
                    down: true
                }
            ]
        );
        assert!(mouse_inputs(Mouse::Move, Button::Left, 3840.0, 0.0, root, 1).is_err());
        assert!(mouse_inputs(Mouse::Move, Button::Left, -1.0, 0.0, root, 1).is_err());
        assert!(mouse_inputs(Mouse::Move, Button::Left, 1.5, 0.0, root, 1).is_err());
        assert!(mouse_inputs(Mouse::Down, Button::Left, 10.0, 10.0, root, 4).is_err());

        assert_eq!(
            wheel_inputs(50.0, 60.0, root, 2, -1).unwrap(),
            vec![
                XInput::Motion { x: 50, y: 60 },
                XInput::WheelClick { x11_button: 4 },
                XInput::WheelClick { x11_button: 4 },
                XInput::WheelClick { x11_button: 6 },
            ]
        );
        assert_eq!(
            wheel_inputs(50.0, 60.0, root, -1, 1).unwrap(),
            vec![
                XInput::Motion { x: 50, y: 60 },
                XInput::WheelClick { x11_button: 5 },
                XInput::WheelClick { x11_button: 7 },
            ]
        );
        assert!(wheel_inputs(50.0, 60.0, root, WHEEL_MAX + 1, 0).is_err());

        assert_eq!(
            key_inputs(0x26, true, false).unwrap(),
            vec![XInput::Key {
                keycode: 0x26,
                down: true
            }]
        );
        assert_eq!(
            key_inputs(0x25, true, true).unwrap(),
            vec![XInput::Key {
                keycode: 0x25,
                down: true
            }]
        );
        assert!(key_inputs(0x25, true, false).is_err());
        assert!(key_inputs(0x26, true, true).is_err());
        assert!(key_inputs(7, true, false).is_err());

        let plan = text_plan("A\r\n\t中").unwrap();
        assert_eq!(
            plan,
            vec![
                TextStep::KeySym(0x41),
                TextStep::Key(KEYCODE_ENTER),
                TextStep::Key(KEYCODE_TAB),
                TextStep::KeySym(0x0100_4e2d),
            ]
        );
        assert!(text_plan("").is_err());
        assert!(text_plan("bad\x07bell").is_err());
    }

    #[test]
    fn releases_non_modifiers_before_modifiers_and_recovers_only_down_candidates() {
        let mut held = Held::new();
        held.apply(&XInput::Key {
            keycode: 0x25, // ControlLeft
            down: true,
        });
        held.apply(&XInput::Key {
            keycode: 0x36, // KeyC
            down: true,
        });
        held.apply(&XInput::Button {
            button: Button::Left,
            down: true,
        });
        assert_eq!(
            held.releases(),
            vec![
                XInput::Key {
                    keycode: 0x36,
                    down: false
                },
                XInput::Key {
                    keycode: 0x25,
                    down: false
                },
                XInput::Button {
                    button: Button::Left,
                    down: false
                },
            ]
        );

        let ups = candidate_releases(
            &[0x25, 0x36, 0x26],
            &[Button::Left, Button::Right],
            &|kc| kc == 0x25 || kc == 0x36,
            &|b| b == Button::Left,
        )
        .unwrap();
        assert_eq!(
            ups,
            vec![
                XInput::Key {
                    keycode: 0x36,
                    down: false
                },
                XInput::Key {
                    keycode: 0x25,
                    down: false
                },
                XInput::Button {
                    button: Button::Left,
                    down: false
                },
            ]
        );
    }

    #[test]
    fn classifies_x11_session_and_systemd_vt_state() {
        assert_eq!(parse_systemd_session_active("UID=1000\nSTATE=active\n"), Some(true));
        assert_eq!(parse_systemd_session_active("UID=1000\nSTATE=online\n"), Some(false));
        assert_eq!(parse_systemd_session_active("UID=1000\n"), None);

        let base = SessionFacts {
            server: Some(DisplayServer::X11),
            x11_connected: true,
            xtest_available: true,
            xinput2_available: true,
            systemd_active: Some(true),
            logind_locked: Some(false),
            dbus_screensaver_active: Some(false),
            screensaver_on: false,
            unique: Some("1000-42-_0".into()),
        };
        assert!(classify_session(&base).controllable());

        // logind Session.LockedHint=true locks even when X11 ScreenSaver is off (e.g. i3lock/xss-lock).
        let logind_locked = SessionFacts {
            logind_locked: Some(true),
            ..base.clone()
        };
        assert!(!classify_session(&logind_locked).controllable());
        assert!(classify_session(&logind_locked).locked);

        // org.freedesktop.ScreenSaver / org.gnome.ScreenSaver Active=true locks even when XScreenSaver is off.
        let dbus_ss_locked = SessionFacts {
            dbus_screensaver_active: Some(true),
            ..base.clone()
        };
        assert!(!classify_session(&dbus_ss_locked).controllable());
        assert!(classify_session(&dbus_ss_locked).locked);

        let locked = SessionFacts {
            screensaver_on: true,
            ..base.clone()
        };
        assert!(!classify_session(&locked).controllable());
        assert!(classify_session(&locked).locked);

        let switched_vt = SessionFacts {
            systemd_active: Some(false),
            ..base.clone()
        };
        assert!(!classify_session(&switched_vt).on_console);
        assert!(!classify_session(&switched_vt).controllable());

        let wayland = SessionFacts {
            server: Some(DisplayServer::Wayland),
            ..base.clone()
        };
        assert!(!classify_session(&wayland).available);

        // SessionCache serves cached controllable state within SESSION_STATE_CACHE_MS,
        // expires at the TTL, and is bypassed immediately when D-Bus reports lock/VT-switch.
        let controllable = classify_session(&base);
        let cache = SessionCache {
            cached_at_ms: 1000,
            session: controllable.clone(),
        };
        let unlocked_dbus = DbusLockSnapshot {
            logind_session_id: Some("42".into()),
            logind_active: Some(true),
            logind_locked: Some(false),
            screensaver_active: Some(false),
        };
        assert_eq!(cache.get_if_fresh(1100, &unlocked_dbus), Some(controllable));
        assert_eq!(
            cache.get_if_fresh(1000 + SESSION_STATE_CACHE_MS, &unlocked_dbus),
            None
        );
        assert_eq!(
            cache.get_if_fresh(
                1005,
                &DbusLockSnapshot {
                    logind_locked: Some(true),
                    ..unlocked_dbus.clone()
                }
            ),
            None
        );
        assert_eq!(
            cache.get_if_fresh(
                1005,
                &DbusLockSnapshot {
                    logind_active: Some(false),
                    ..unlocked_dbus.clone()
                }
            ),
            None
        );
        assert_eq!(
            cache.get_if_fresh(
                1005,
                &DbusLockSnapshot {
                    screensaver_active: Some(true),
                    ..unlocked_dbus
                }
            ),
            None
        );

        // Logind session selection when XDG_SESSION_ID is unset prefers matching UID + DISPLAY + x11.
        let candidates = vec![
            LogindSessionCandidate {
                id: "1".into(),
                uid: 1000,
                session_type: "tty".into(),
                display: String::new(),
                active: true,
                state: "active".into(),
            },
            LogindSessionCandidate {
                id: "2".into(),
                uid: 1001,
                session_type: "x11".into(),
                display: ":0".into(),
                active: true,
                state: "active".into(),
            },
            LogindSessionCandidate {
                id: "3".into(),
                uid: 1000,
                session_type: "x11".into(),
                display: ":1".into(),
                active: false,
                state: "online".into(),
            },
            LogindSessionCandidate {
                id: "4".into(),
                uid: 1000,
                session_type: "x11".into(),
                display: ":0".into(),
                active: false,
                state: "online".into(),
            },
        ];
        assert_eq!(
            select_logind_session(&candidates, 1000, Some(":0")).map(|c| c.id.as_str()),
            Some("4")
        );
        assert_eq!(
            select_logind_session(&candidates, 1000, Some(":1")).map(|c| c.id.as_str()),
            Some("3")
        );
        assert_eq!(select_logind_session(&candidates, 2000, Some(":0")), None);
    }

    #[test]
    fn xinput2_monitor_distinguishes_own_xtest_vs_physical_takeover_and_blindness() {
        assert!(is_xtest_device_name("Virtual core XTEST pointer"));
        assert!(is_xtest_device_name("Virtual core XTEST keyboard"));
        assert!(!is_xtest_device_name("AT Translated Set 2 keyboard"));
        assert!(!is_xtest_device_name("Logitech USB Optical Mouse"));

        let state = MonitorState::default();
        state.turned(1000);
        // Master events are duplicates of slave events and ignored.
        assert_eq!(
            state.on_raw_event(DeviceRole::Master, EventKind::Key, 1005),
            RawVerdict::Ignore
        );
        assert_eq!(state.foreign.load(Ordering::Acquire), 0);

        // Own XTest key injection matches its budget.
        state.record_sent(EventKind::Key, 2, 1010);
        assert_eq!(
            state.on_raw_event(DeviceRole::XTestSlave, EventKind::Key, 1015),
            RawVerdict::Own
        );
        assert_eq!(
            state.on_raw_event(DeviceRole::XTestSlave, EventKind::Key, 1020),
            RawVerdict::Own
        );
        assert_eq!(state.foreign.load(Ordering::Acquire), 0);

        // An unexpected XTest key event (another automation tool) is foreign.
        assert_eq!(
            state.on_raw_event(DeviceRole::XTestSlave, EventKind::Key, 1025),
            RawVerdict::Foreign
        );
        assert_eq!(state.foreign.swap(0, Ordering::AcqRel), 1);

        // Any physical slave event (mouse or keyboard) is immediately foreign.
        assert_eq!(
            state.on_raw_event(DeviceRole::PhysicalSlave, EventKind::Motion, 1030),
            RawVerdict::Foreign
        );
        assert_eq!(state.foreign.swap(0, Ordering::AcqRel), 1);

        // Own motion within MOTION_MATCH_WINDOW_MS is Own; outside is Foreign.
        state.record_sent(EventKind::Motion, 1, 1100);
        assert_eq!(
            state.on_raw_event(DeviceRole::XTestSlave, EventKind::Motion, 1150),
            RawVerdict::Own
        );
        assert_eq!(
            state.on_raw_event(
                DeviceRole::XTestSlave,
                EventKind::Motion,
                1100 + MOTION_MATCH_WINDOW_MS + 10
            ),
            RawVerdict::Foreign
        );

        // Unseen own button past EVENT_SETTLE_MS marks the monitor blind.
        state.turned(2000);
        assert!(!state.blind(2100));
        state.record_sent(EventKind::Button, 1, 2050);
        state.turned(2600);
        assert!(state.blind(2600));
    }

    #[test]
    fn maps_xfixes_cursor_names() {
        assert_eq!(map_cursor_name(Some("left_ptr")), "default");
        assert_eq!(map_cursor_name(Some("xterm")), "text");
        assert_eq!(map_cursor_name(Some("hand2")), "pointer");
        assert_eq!(map_cursor_name(Some("sb_h_double_arrow")), "ew-resize");
        assert_eq!(map_cursor_name(Some("left_ptr_watch")), "progress");
        assert_eq!(map_cursor_name(Some("not-allowed")), "not-allowed");
        assert_eq!(map_cursor_name(Some("custom-app-cursor")), "unknown");
        assert_eq!(map_cursor_name(None), "unknown");
    }
}
