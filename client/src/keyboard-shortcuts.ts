import { useSyncExternalStore } from "react";
import { invoke, isDesktop } from "./desktop-bridge.js";
import { nativePlatform } from "./native.js";

export type ShortcutId = "voice_message" | "toggle_side" | "search_conversation" | "show_app";
export type ShortcutScope = "app" | "global";

export type KeyboardShortcutMap = Record<ShortcutId, string>;

export type ShortcutDefinition = {
  id: ShortcutId;
  scope: ShortcutScope;
  defaultBinding: string;
  labelKey: string;
  descriptionKey: string;
};

export const SCREEN_EMERGENCY_STOP_BINDING = "Mod+Ctrl+Alt+Escape";
export const KEYBOARD_SHORTCUTS_STORAGE_KEY = "tarobot.keyboard-shortcuts.v1";

/**
 * Default voice recording shortcut uses Alt+Shift+V (Option+Shift+V on macOS,
 * Alt+Shift+V on Windows/Linux) so it never collides with Chromium/Electron
 * PasteAndMatchStyle (Ctrl+Shift+V on Windows/Linux, Cmd+Option+Shift+V on macOS).
 */
export const SHORTCUT_DEFINITIONS: readonly ShortcutDefinition[] = [
  {
    id: "voice_message",
    scope: "app",
    defaultBinding: "Alt+Shift+V",
    labelKey: "语音消息",
    descriptionKey: "在当前对话开始或完成桌面语音录制（按 Esc 取消）",
  },
  {
    id: "toggle_side",
    scope: "app",
    defaultBinding: "Mod+Shift+K",
    labelKey: "侧边对话",
    descriptionKey: "打开或关闭右侧临时侧边对话面板",
  },
  {
    id: "search_conversation",
    scope: "app",
    defaultBinding: "Mod+F",
    labelKey: "搜索当前对话",
    descriptionKey: "在当前对话的历史消息中搜索",
  },
  {
    id: "show_app",
    scope: "global",
    defaultBinding: "Mod+Shift+T",
    labelKey: "唤出 TaroBird 窗口",
    descriptionKey: "全局快捷键：在任意应用中显示并聚焦桌面窗口",
  },
];

export const DEFAULT_KEYBOARD_SHORTCUTS: Readonly<KeyboardShortcutMap> = Object.freeze({
  voice_message: "Alt+Shift+V",
  toggle_side: "Mod+Shift+K",
  search_conversation: "Mod+F",
  show_app: "Mod+Shift+T",
});

const MODIFIER_ORDER = ["Mod", "Ctrl", "Alt", "Shift"] as const;
type ModifierToken = (typeof MODIFIER_ORDER)[number];

const CODE_TO_KEY: Readonly<Record<string, string>> = {
  Space: "Space",
  Enter: "Enter",
  Tab: "Tab",
  Backspace: "Backspace",
  Delete: "Delete",
  Escape: "Escape",
  ArrowUp: "Up",
  ArrowDown: "Down",
  ArrowLeft: "Left",
  ArrowRight: "Right",
  Home: "Home",
  End: "End",
  PageUp: "PageUp",
  PageDown: "PageDown",
  Comma: ",",
  Period: ".",
  Slash: "/",
  Semicolon: ";",
  Quote: "'",
  BracketLeft: "[",
  BracketRight: "]",
  Backslash: "\\",
  Minus: "-",
  Equal: "=",
  Backquote: "`",
};

const KEY_ALIASES: Readonly<Record<string, string>> = {
  " ": "Space",
  space: "Space",
  spacebar: "Space",
  enter: "Enter",
  return: "Enter",
  tab: "Tab",
  backspace: "Backspace",
  delete: "Delete",
  del: "Delete",
  escape: "Escape",
  esc: "Escape",
  arrowup: "Up",
  up: "Up",
  arrowdown: "Down",
  down: "Down",
  arrowleft: "Left",
  left: "Left",
  arrowright: "Right",
  right: "Right",
  home: "Home",
  end: "End",
  pageup: "PageUp",
  pagedown: "PageDown",
};

const ALLOWED_PUNCTUATION = new Set([",", ".", "/", ";", "'", "[", "]", "\\", "-", "=", "`"]);
const FUNCTION_KEY_RE = /^F([1-9]|1[0-2])$/i;
const MODIFIER_KEYS = new Set(["Meta", "Control", "Alt", "Shift", "AltGraph", "CapsLock", "NumLock", "ScrollLock", "OS", "Super", "Dead", "Process", "Unidentified"]);

const COMMON_RESERVED_BINDINGS = new Set([
  "Escape",
  "Mod+Q",
  "Mod+W",
  "Mod+M",
  "Mod+H",
  "Mod+Tab",
  "Alt+F4",
  "Ctrl+Alt+Delete",
  "Mod+C",
  "Mod+V",
  "Mod+X",
  "Mod+A",
  "Mod+Z",
  "Mod+Shift+Z",
  "Mod+Y",
  SCREEN_EMERGENCY_STOP_BINDING,
]);

/** Additional native editing bindings reserved per platform (e.g. PasteAndMatchStyle). */
const MAC_RESERVED_BINDINGS = new Set([
  "Mod+Alt+Shift+V",
]);
const NON_MAC_RESERVED_BINDINGS = new Set([
  "Mod+Shift+V",
]);

export function isMacKeyboard(platform?: string): boolean {
  if (platform) return /mac|darwin/i.test(platform);
  const native = nativePlatform();
  if (native === "macos") return true;
  if (native === "windows" || native === "linux") return false;
  if (typeof navigator !== "undefined") {
    return /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);
  }
  return false;
}

function canonicalMainKey(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^[a-zA-Z]$/.test(trimmed)) return trimmed.toUpperCase();
  if (/^[0-9]$/.test(trimmed)) return trimmed;
  if (FUNCTION_KEY_RE.test(trimmed)) return trimmed.toUpperCase();
  if (ALLOWED_PUNCTUATION.has(trimmed)) return trimmed;
  const alias = KEY_ALIASES[trimmed.toLowerCase()];
  return alias ?? null;
}

function keyFromKeyboardEvent(event: Pick<KeyboardEvent, "key" | "code">): string | null {
  const code = typeof event.code === "string" ? event.code : "";
  if (/^Key([A-Z])$/.test(code)) return code.slice(3);
  if (/^Digit([0-9])$/.test(code)) return code.slice(5);
  if (FUNCTION_KEY_RE.test(code)) return code.toUpperCase();
  if (code && CODE_TO_KEY[code]) return CODE_TO_KEY[code]!;
  if (typeof event.key === "string") {
    if (MODIFIER_KEYS.has(event.key)) return null;
    return canonicalMainKey(event.key);
  }
  return null;
}

export function normalizeShortcut(raw: string): string | null {
  if (typeof raw !== "string" || !raw.trim() || raw.length > 80) return null;
  const parts = raw.split("+").map((p) => p.trim()).filter(Boolean);
  if (!parts.length) return null;
  const mods = new Set<ModifierToken>();
  let mainKey: string | null = null;
  for (const part of parts) {
    const lower = part.toLowerCase();
    if (lower === "mod" || lower === "cmdorctrl" || lower === "commandorcontrol" || lower === "cmd" || lower === "command" || lower === "meta") {
      mods.add("Mod");
    } else if (lower === "ctrl" || lower === "control") {
      mods.add("Ctrl");
    } else if (lower === "alt" || lower === "option") {
      mods.add("Alt");
    } else if (lower === "shift") {
      mods.add("Shift");
    } else {
      if (mainKey) return null;
      const key = canonicalMainKey(part);
      if (!key) return null;
      mainKey = key;
    }
  }
  if (!mainKey) return null;
  const ordered = MODIFIER_ORDER.filter((m) => mods.has(m));
  return [...ordered, mainKey].join("+");
}

function platformSignature(normalized: string, isMac: boolean): string {
  if (isMac) return normalized;
  const parts = normalized.split("+");
  const key = parts[parts.length - 1]!;
  const mods = new Set(parts.slice(0, -1));
  if (mods.has("Ctrl")) {
    mods.delete("Ctrl");
    mods.add("Mod");
  }
  const ordered = MODIFIER_ORDER.filter((m) => mods.has(m));
  return [...ordered, key].join("+");
}

export function isReservedBinding(normalized: string, isMac: boolean): boolean {
  if (COMMON_RESERVED_BINDINGS.has(normalized)) return true;
  const sig = platformSignature(normalized, isMac);
  if (COMMON_RESERVED_BINDINGS.has(sig)) return true;
  return isMac ? MAC_RESERVED_BINDINGS.has(sig) : NON_MAC_RESERVED_BINDINGS.has(sig);
}

export function validateShortcutBinding(
  binding: string,
  isMac: boolean = isMacKeyboard(),
): { ok: true; binding: string } | { ok: false; reason: "modifier_required" | "reserved" | "invalid" } {
  const normalized = normalizeShortcut(binding);
  if (!normalized) return { ok: false, reason: "invalid" };
  if (isReservedBinding(normalized, isMac)) return { ok: false, reason: "reserved" };
  const parts = normalized.split("+");
  const mainKey = parts[parts.length - 1]!;
  const mods = new Set(parts.slice(0, -1));
  const isFunctionKey = FUNCTION_KEY_RE.test(mainKey);
  const hasNonShiftModifier = mods.has("Mod") || mods.has("Ctrl") || mods.has("Alt");
  if (!isFunctionKey && !hasNonShiftModifier) return { ok: false, reason: "modifier_required" };
  return { ok: true, binding: isMac ? normalized : platformSignature(normalized, false) };
}

export type ShortcutCaptureResult =
  | { kind: "ignore" }
  | { kind: "cancel" }
  | { kind: "invalid"; reason: "modifier_required" | "reserved" }
  | { kind: "ok"; binding: string };

export function shortcutFromKeyboardEvent(
  event: Pick<KeyboardEvent, "key" | "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey" | "isComposing" | "keyCode">,
  isMac: boolean,
): ShortcutCaptureResult {
  if (event.isComposing || event.keyCode === 229) return { kind: "ignore" };
  if (MODIFIER_KEYS.has(event.key)) return { kind: "ignore" };
  const mainKey = keyFromKeyboardEvent(event);
  if (!mainKey) return { kind: "ignore" };

  const mods: ModifierToken[] = [];
  if (isMac) {
    if (event.metaKey) mods.push("Mod");
    if (event.ctrlKey) mods.push("Ctrl");
  } else {
    // On Windows/Linux, primary Mod is strictly Ctrl; ignore Windows/Super Meta key.
    if (event.metaKey) return { kind: "invalid", reason: "reserved" };
    if (event.ctrlKey) mods.push("Mod");
  }
  if (event.altKey) mods.push("Alt");
  if (event.shiftKey) mods.push("Shift");

  if (mainKey === "Escape" && mods.length === 0) return { kind: "cancel" };
  const candidate = [...mods, mainKey].join("+");
  const validated = validateShortcutBinding(candidate, isMac);
  if (!validated.ok) {
    return { kind: "invalid", reason: validated.reason === "reserved" ? "reserved" : "modifier_required" };
  }
  return { kind: "ok", binding: validated.binding };
}

export function matchesShortcut(
  event: Pick<KeyboardEvent, "key" | "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey" | "isComposing" | "keyCode">,
  binding: string,
  isMac: boolean,
): boolean {
  if (event.isComposing || event.keyCode === 229) return false;
  const normalized = normalizeShortcut(binding);
  if (!normalized) return false;
  const parts = normalized.split("+");
  const expectedKey = parts[parts.length - 1]!;
  const mods = new Set(parts.slice(0, -1));

  const wantMod = mods.has("Mod");
  const wantCtrl = mods.has("Ctrl");
  const wantAlt = mods.has("Alt");
  const wantShift = mods.has("Shift");

  if (Boolean(event.altKey) !== wantAlt) return false;
  if (Boolean(event.shiftKey) !== wantShift) return false;

  if (isMac) {
    // On macOS, Mod is strictly Meta (Command) and Ctrl is strictly Control.
    if (Boolean(event.metaKey) !== wantMod) return false;
    if (Boolean(event.ctrlKey) !== wantCtrl) return false;
  } else {
    // On Windows/Linux, Mod and Ctrl both map strictly to Control (never Meta/Win).
    const needCtrl = wantMod || wantCtrl;
    if (Boolean(event.ctrlKey) !== needCtrl) return false;
    if (event.metaKey) return false;
  }

  const actualKey = keyFromKeyboardEvent(event);
  return actualKey === expectedKey;
}

export function formatShortcut(binding: string, isMac: boolean): string {
  const normalized = normalizeShortcut(binding) ?? binding;
  const parts = normalized.split("+").map((part) => {
    if (part === "Mod") return isMac ? "⌘" : "Ctrl";
    if (part === "Ctrl") return "Ctrl";
    if (part === "Alt") return isMac ? "Option" : "Alt";
    if (part === "Shift") return "Shift";
    if (part === "Escape") return "Esc";
    return part;
  });
  return parts.join(" + ");
}

export function shortcutAriaKey(binding: string, isMac: boolean): string {
  const normalized = normalizeShortcut(binding) ?? binding;
  return normalized.split("+").map((part) => {
    if (part === "Mod") return isMac ? "Meta" : "Control";
    if (part === "Ctrl") return "Control";
    if (part === "Alt") return "Alt";
    if (part === "Shift") return "Shift";
    return part;
  }).join("+");
}

export function toDesktopAccelerator(binding: string): string {
  const normalized = normalizeShortcut(binding);
  if (!normalized) throw new Error("invalid_shortcut");
  return normalized.split("+").map((part) => {
    if (part === "Mod") return "CommandOrControl";
    if (part === "Ctrl") return "Control";
    return part;
  }).join("+");
}

export function findGlobalFallbackConflict(
  current: KeyboardShortcutMap,
  runtime: GlobalShortcutRuntimeState,
  isMac: boolean = isMacKeyboard(),
): ShortcutId | null {
  if (runtime.status !== "failed" || !runtime.activeBinding) return null;
  const active = normalizeShortcut(runtime.activeBinding);
  if (!active) return null;
  const activeSig = platformSignature(active, isMac);
  for (const def of SHORTCUT_DEFINITIONS) {
    if (def.id === "show_app") continue;
    const other = normalizeShortcut(current[def.id]);
    if (other && platformSignature(other, isMac) === activeSig) return def.id;
  }
  return null;
}

export function findShortcutConflict(
  id: ShortcutId,
  binding: string,
  current: KeyboardShortcutMap,
  isMac: boolean = isMacKeyboard(),
): ShortcutId | null {
  const normalized = normalizeShortcut(binding);
  if (!normalized) return null;
  const sig = platformSignature(normalized, isMac);
  for (const def of SHORTCUT_DEFINITIONS) {
    if (def.id === id) continue;
    const other = normalizeShortcut(current[def.id]);
    if (other && platformSignature(other, isMac) === sig) return def.id;
  }
  return null;
}

function readStoredShortcuts(): KeyboardShortcutMap {
  const next: KeyboardShortcutMap = { ...DEFAULT_KEYBOARD_SHORTCUTS };
  try {
    if (typeof localStorage === "undefined") return next;
    const raw = localStorage.getItem(KEYBOARD_SHORTCUTS_STORAGE_KEY);
    if (!raw) return next;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return next;
    const isMac = isMacKeyboard();
    const seen = new Set<string>();
    for (const def of SHORTCUT_DEFINITIONS) {
      const value = parsed[def.id];
      if (typeof value !== "string") continue;
      const valid = validateShortcutBinding(value, isMac);
      if (valid.ok && !seen.has(platformSignature(valid.binding, isMac))) {
        next[def.id] = valid.binding;
        seen.add(platformSignature(valid.binding, isMac));
      }
    }
    const used = new Set<string>();
    for (const def of SHORTCUT_DEFINITIONS) {
      const sig = platformSignature(next[def.id], isMac);
      if (used.has(sig)) next[def.id] = def.defaultBinding;
      used.add(platformSignature(next[def.id], isMac));
    }
  } catch {
    return { ...DEFAULT_KEYBOARD_SHORTCUTS };
  }
  return next;
}

export type GlobalShortcutRuntimeState = {
  /** "ok" = desired binding is active; "failed" = OS rejected desired binding; "idle" = web / not synced yet. */
  status: "idle" | "ok" | "failed";
  /** The binding currently registered in the OS, or null if none is active. */
  activeBinding: string | null;
  /** The desired binding that failed registration when status === "failed". */
  failedBinding: string | null;
};

let snapshot: KeyboardShortcutMap = readStoredShortcuts();
let editsDuringReset: Set<ShortcutId> | undefined;

function replaceSnapshot(next: KeyboardShortcutMap): void {
  if (editsDuringReset) {
    for (const { id } of SHORTCUT_DEFINITIONS) {
      if (next[id] !== snapshot[id]) editsDuringReset.add(id);
    }
  }
  snapshot = { ...next };
}
let globalRuntime: GlobalShortcutRuntimeState = {
  status: "idle",
  activeBinding: snapshot.show_app,
  failedBinding: null,
};
const listeners = new Set<() => void>();
let storageBound = false;
let globalMutationChain: Promise<unknown> = Promise.resolve();
let pendingGlobalTarget: string | null = null;
let pendingGlobalFallback: string | null = null;

function sameMap(a: KeyboardShortcutMap, b: KeyboardShortcutMap): boolean {
  return SHORTCUT_DEFINITIONS.every((def) => a[def.id] === b[def.id]);
}

function notify(): void {
  for (const listener of listeners) listener();
}

function setGlobalRuntime(next: GlobalShortcutRuntimeState): void {
  if (
    globalRuntime.status === next.status
    && globalRuntime.activeBinding === next.activeBinding
    && globalRuntime.failedBinding === next.failedBinding
  ) {
    return;
  }
  globalRuntime = next;
  notify();
}

function ensureStorageListener(): void {
  if (storageBound || typeof window === "undefined") return;
  storageBound = true;
  window.addEventListener("storage", (event) => {
    if (event.key !== null && event.key !== KEYBOARD_SHORTCUTS_STORAGE_KEY) return;
    const updated = readStoredShortcuts();
    if (!sameMap(snapshot, updated)) {
      replaceSnapshot(updated);
      notify();
    }
  });
}

function commitShortcuts(next: KeyboardShortcutMap): void {
  replaceSnapshot(next);
  if (typeof localStorage !== "undefined") {
    try {
      const custom: Partial<KeyboardShortcutMap> = {};
      for (const def of SHORTCUT_DEFINITIONS) {
        if (next[def.id] !== def.defaultBinding) custom[def.id] = next[def.id];
      }
      if (Object.keys(custom).length === 0) localStorage.removeItem(KEYBOARD_SHORTCUTS_STORAGE_KEY);
      else localStorage.setItem(KEYBOARD_SHORTCUTS_STORAGE_KEY, JSON.stringify(custom));
    } catch {
      // Ignore storage quota/private mode errors while keeping in-memory binding live.
    }
  }
  notify();
}

export function getKeyboardShortcuts(): KeyboardShortcutMap {
  return snapshot;
}

export function getGlobalShortcutRuntimeState(): GlobalShortcutRuntimeState {
  return globalRuntime;
}

export function reloadKeyboardShortcutsFromStorage(): KeyboardShortcutMap {
  const updated = readStoredShortcuts();
  if (!sameMap(snapshot, updated)) {
    replaceSnapshot(updated);
    globalRuntime = { status: "idle", activeBinding: updated.show_app, failedBinding: null };
    notify();
  }
  return snapshot;
}

export function useKeyboardShortcuts(): KeyboardShortcutMap {
  ensureStorageListener();
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getKeyboardShortcuts,
    getKeyboardShortcuts,
  );
}

export function useGlobalShortcutRuntimeState(): GlobalShortcutRuntimeState {
  ensureStorageListener();
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getGlobalShortcutRuntimeState,
    getGlobalShortcutRuntimeState,
  );
}

type GlobalShortcutHookResult = { ok?: boolean; registered?: boolean; accelerator?: string | null } | null | void;
type GlobalShortcutUpdater = (action: "show_app", accelerator: string) => Promise<GlobalShortcutHookResult> | GlobalShortcutHookResult;

function testGlobalShortcutUpdater(): GlobalShortcutUpdater | undefined {
  if (typeof window === "undefined") return undefined;
  const hook = (window as unknown as { __tarobotGlobalShortcutUpdate?: unknown }).__tarobotGlobalShortcutUpdate;
  return typeof hook === "function" ? (hook as GlobalShortcutUpdater) : undefined;
}

type GlobalShortcutApplyOutcome = {
  ok: boolean;
  registered: boolean;
  activeBinding: string | null;
};

function parseActiveAccelerator(result: GlobalShortcutHookResult, fallbackWhenOk: string, fallbackWhenFailed: string | null): GlobalShortcutApplyOutcome {
  if (!result) {
    return { ok: true, registered: true, activeBinding: fallbackWhenOk };
  }
  const ok = result.ok !== false;
  const registered = result.registered !== undefined ? Boolean(result.registered) : ok;
  const normalizedAcc = typeof result.accelerator === "string" ? normalizeShortcut(result.accelerator) : null;
  if (ok) {
    return {
      ok: true,
      registered,
      activeBinding: registered ? (normalizedAcc ?? fallbackWhenOk) : null,
    };
  }
  return {
    ok: false,
    registered,
    activeBinding: registered ? (normalizedAcc ?? fallbackWhenFailed) : null,
  };
}

async function applyGlobalShortcut(
  action: "show_app",
  binding: string,
  previousActive: string | null,
): Promise<GlobalShortcutApplyOutcome> {
  const accelerator = toDesktopAccelerator(binding);
  const customHook = testGlobalShortcutUpdater();
  if (customHook) {
    try {
      const result = await customHook(action, accelerator);
      return parseActiveAccelerator(result, binding, previousActive);
    } catch {
      return { ok: false, registered: Boolean(previousActive), activeBinding: previousActive };
    }
  }
  if (!isDesktop()) {
    return { ok: true, registered: false, activeBinding: binding };
  }
  try {
    const result = await invoke<GlobalShortcutHookResult>("desktop_set_global_shortcut", { action, accelerator });
    return parseActiveAccelerator(result, binding, previousActive);
  } catch {
    return { ok: false, registered: Boolean(previousActive), activeBinding: previousActive };
  }
}

function enqueueGlobalShortcutTask<T>(task: () => Promise<T>): Promise<T> {
  // Strictly FIFO-serialized: each task runs only after the prior native OS
  // round-trip settles, so every executed task observes and applies the exact
  // latest authoritative OS registration state even if a later queued task
  // fails local validation/conflict or is a no-op.
  const next = globalMutationChain.then(() => task(), () => task());
  globalMutationChain = next.then(() => undefined, () => undefined);
  return next;
}

export type ShortcutUpdateResult =
  | { ok: true; shortcuts: KeyboardShortcutMap }
  | { ok: false; reason: "conflict" | "reserved" | "modifier_required" | "invalid" | "registration_failed" | "superseded"; conflictWith?: ShortcutId; activeBinding?: string | null };

export async function updateKeyboardShortcut(
  id: ShortcutId,
  rawBinding: string,
  isMac: boolean = isMacKeyboard(),
): Promise<ShortcutUpdateResult> {
  const validated = validateShortcutBinding(rawBinding, isMac);
  if (!validated.ok) return { ok: false, reason: validated.reason };

  if (id !== "show_app") {
    const current = getKeyboardShortcuts();
    const conflictWith = findShortcutConflict(id, validated.binding, current, isMac);
    if (conflictWith) return { ok: false, reason: "conflict", conflictWith };
    const candidateSig = platformSignature(validated.binding, isMac);
    if (pendingGlobalTarget && candidateSig === platformSignature(pendingGlobalTarget, isMac)) {
      return { ok: false, reason: "conflict", conflictWith: "show_app" };
    }
    // Also reject conflicts with any global shortcut that may remain active in the OS
    // (the settled activeBinding, a pending update's prior/fallback binding, or the OS
    // boot default before the desktop boot restore ack has settled).
    const protectedGlobalBindings = new Set<string>();
    if (globalRuntime.activeBinding) protectedGlobalBindings.add(globalRuntime.activeBinding);
    if (pendingGlobalFallback) protectedGlobalBindings.add(pendingGlobalFallback);
    if ((isDesktop() || Boolean(testGlobalShortcutUpdater())) && globalRuntime.status === "idle") {
      protectedGlobalBindings.add(DEFAULT_KEYBOARD_SHORTCUTS.show_app);
    }
    for (const rawProtected of protectedGlobalBindings) {
      const activeNorm = normalizeShortcut(rawProtected);
      if (activeNorm && candidateSig === platformSignature(activeNorm, isMac)) {
        return { ok: false, reason: "conflict", conflictWith: "show_app" };
      }
    }
    if (current[id] === validated.binding) return { ok: true, shortcuts: current };
    const next: KeyboardShortcutMap = { ...current, [id]: validated.binding };
    commitShortcuts(next);
    return { ok: true, shortcuts: next };
  }

  return enqueueGlobalShortcutTask(async (): Promise<ShortcutUpdateResult> => {
    const current = getKeyboardShortcuts();
    const conflictWith = findShortcutConflict(id, validated.binding, current, isMac);
    if (conflictWith) return { ok: false, reason: "conflict", conflictWith };

    // Do NOT short-circuit same-value retry when global registration previously failed or active binding diverges!
    const alreadyActive = current.show_app === validated.binding
      && globalRuntime.status !== "failed"
      && globalRuntime.activeBinding === validated.binding;
    if (alreadyActive) return { ok: true, shortcuts: current };

    const priorActive = globalRuntime.activeBinding;
    pendingGlobalTarget = validated.binding;
    pendingGlobalFallback = priorActive;
    let outcome: GlobalShortcutApplyOutcome;
    try {
      outcome = await applyGlobalShortcut("show_app", validated.binding, priorActive);
    } finally {
      pendingGlobalTarget = null;
      pendingGlobalFallback = null;
    }
    // Always re-read the latest shortcuts map after the async OS round-trip so
    // any in-app shortcut edits saved while the native ack was pending (including
    // after closing/reopening Settings) are never overwritten (#191).
    const latest = getKeyboardShortcuts();
    if (!outcome.ok) {
      // Keep the actually active OS binding synchronized in runtime state.
      const stillMatchesSaved = outcome.registered && outcome.activeBinding === latest.show_app;
      setGlobalRuntime({
        status: stillMatchesSaved ? "ok" : "failed",
        activeBinding: outcome.activeBinding,
        failedBinding: stillMatchesSaved ? null : latest.show_app,
      });
      return { ok: false, reason: "registration_failed", activeBinding: outcome.activeBinding };
    }
    const next: KeyboardShortcutMap = { ...latest, show_app: validated.binding };
    commitShortcuts(next);
    setGlobalRuntime({
      status: "ok",
      activeBinding: outcome.activeBinding ?? validated.binding,
      failedBinding: null,
    });
    return { ok: true, shortcuts: next };
  });
}

export async function retryGlobalShortcutRegistration(): Promise<ShortcutUpdateResult> {
  const desired = globalRuntime.failedBinding ?? getKeyboardShortcuts().show_app;
  return updateKeyboardShortcut("show_app", desired);
}

export async function resetKeyboardShortcut(id: ShortcutId): Promise<ShortcutUpdateResult> {
  return updateKeyboardShortcut(id, DEFAULT_KEYBOARD_SHORTCUTS[id]);
}

export async function resetAllKeyboardShortcuts(): Promise<ShortcutUpdateResult> {
  return enqueueGlobalShortcutTask(async (): Promise<ShortcutUpdateResult> => {
    const current = getKeyboardShortcuts();
    const needsGlobalReset = current.show_app !== DEFAULT_KEYBOARD_SHORTCUTS.show_app
      || globalRuntime.status === "failed"
      || globalRuntime.activeBinding !== DEFAULT_KEYBOARD_SHORTCUTS.show_app;
    const next: KeyboardShortcutMap = { ...DEFAULT_KEYBOARD_SHORTCUTS };
    if (!needsGlobalReset) {
      commitShortcuts(next);
      return { ok: true, shortcuts: next };
    }
    const beforeStorage = readStoredShortcuts();
    const edits = new Set<ShortcutId>();
    const priorActive = globalRuntime.activeBinding;
    editsDuringReset = edits;
    pendingGlobalTarget = next.show_app;
    pendingGlobalFallback = priorActive;
    let outcome: GlobalShortcutApplyOutcome;
    try {
      outcome = await applyGlobalShortcut("show_app", next.show_app, priorActive);
    } finally {
      editsDuringReset = undefined;
      pendingGlobalTarget = null;
      pendingGlobalFallback = null;
    }

    const latest = { ...getKeyboardShortcuts() };
    const saved = readStoredShortcuts();
    for (const { id } of SHORTCUT_DEFINITIONS) {
      // A storage event from another window can arrive after the native reply.
      if (saved[id] !== beforeStorage[id]) {
        latest[id] = saved[id];
        edits.add(id);
      }
      if (edits.has(id)) next[id] = latest[id];
    }
    if (!outcome.ok) {
      setGlobalRuntime({
        status: "failed",
        activeBinding: outcome.activeBinding,
        failedBinding: DEFAULT_KEYBOARD_SHORTCUTS.show_app,
      });
      return { ok: false, reason: "registration_failed", activeBinding: outcome.activeBinding };
    }

    // If a later accepted edit uses another action's default, keep that
    // action's current binding too so reset cannot publish duplicate bindings.
    for (;;) {
      const conflict = SHORTCUT_DEFINITIONS.find(({ id }) => next[id] !== latest[id] && findShortcutConflict(id, next[id], next));
      if (!conflict) break;
      next[conflict.id] = latest[conflict.id];
    }
    commitShortcuts(next);
    const activeBinding = outcome.activeBinding ?? DEFAULT_KEYBOARD_SHORTCUTS.show_app;
    setGlobalRuntime(activeBinding === next.show_app
      ? { status: "ok", activeBinding, failedBinding: null }
      : { status: "failed", activeBinding, failedBinding: next.show_app });
    return { ok: true, shortcuts: next };
  });
}

let bootSynced = false;
export function resetBootSyncForTests(): void {
  bootSynced = false;
}

export function syncDesktopGlobalShortcutsOnBoot(): Promise<void> {
  if (bootSynced) return Promise.resolve();
  bootSynced = true;
  if (!isDesktop() && !testGlobalShortcutUpdater()) return Promise.resolve();
  return enqueueGlobalShortcutTask(async () => {
    const saved = reloadKeyboardShortcutsFromStorage();
    pendingGlobalTarget = saved.show_app;
    pendingGlobalFallback = DEFAULT_KEYBOARD_SHORTCUTS.show_app;
    let outcome: GlobalShortcutApplyOutcome;
    try {
      outcome = await applyGlobalShortcut("show_app", saved.show_app, DEFAULT_KEYBOARD_SHORTCUTS.show_app);
    } finally {
      pendingGlobalTarget = null;
      pendingGlobalFallback = null;
    }
    if (outcome.ok) {
      setGlobalRuntime({
        status: "ok",
        activeBinding: outcome.activeBinding ?? saved.show_app,
        failedBinding: null,
      });
    } else {
      setGlobalRuntime({
        status: "failed",
        activeBinding: outcome.activeBinding,
        failedBinding: saved.show_app,
      });
    }
  });
}
