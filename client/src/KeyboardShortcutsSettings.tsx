import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { Keyboard, RotateCcw, Search, ShieldAlert } from "lucide-react";
import { t, useLocale } from "./i18n.js";
import { isDesktop } from "./desktop-bridge.js";
import {
  DEFAULT_KEYBOARD_SHORTCUTS,
  SCREEN_EMERGENCY_STOP_BINDING,
  SHORTCUT_DEFINITIONS,
  findGlobalFallbackConflict,
  formatShortcut,
  isMacKeyboard,
  resetAllKeyboardShortcuts,
  resetKeyboardShortcut,
  retryGlobalShortcutRegistration,
  shortcutFromKeyboardEvent,
  updateKeyboardShortcut,
  useGlobalShortcutRuntimeState,
  useKeyboardShortcuts,
  type ShortcutDefinition,
  type ShortcutId,
} from "./keyboard-shortcuts.js";
import { SettingsGroupHeading } from "./SettingsParts.js";
import "./keyboard-shortcuts.css";

function shortcutLabel(def: ShortcutDefinition): string {
  return t(def.labelKey);
}

type FeedbackState =
  | { kind: "status"; code: "cancelled" }
  | { kind: "status"; code: "updated"; id: ShortcutId; binding: string }
  | { kind: "status"; code: "reset_one"; id: ShortcutId; binding: string }
  | { kind: "status"; code: "reset_all" }
  | { kind: "status"; code: "retried"; binding: string }
  | { kind: "error"; code: "reserved" }
  | { kind: "error"; code: "modifier_required" }
  | { kind: "error"; code: "conflict"; binding: string; conflictWith?: ShortcutId }
  | { kind: "error"; code: "reset_conflict"; binding: string; conflictWith?: ShortcutId }
  | { kind: "error"; code: "registration_failed"; binding: string }
  | { kind: "error"; code: "reset_registration_failed"; binding: string }
  | { kind: "error"; code: "reset_all_failed" }
  | { kind: "error"; code: "unavailable" };

function renderFeedback(feedback: FeedbackState, isMac: boolean): string {
  switch (feedback.code) {
    case "cancelled":
      return t("已取消修改，保留原快捷键。");
    case "updated": {
      const def = SHORTCUT_DEFINITIONS.find((item) => item.id === feedback.id);
      return t("已将「{0}」更新为 {1}。", def ? shortcutLabel(def) : feedback.id, formatShortcut(feedback.binding, isMac));
    }
    case "reset_one": {
      const def = SHORTCUT_DEFINITIONS.find((item) => item.id === feedback.id);
      return t("已将「{0}」恢复为默认快捷键 {1}。", def ? shortcutLabel(def) : feedback.id, formatShortcut(feedback.binding, isMac));
    }
    case "reset_all":
      return t("已将全部快捷键恢复为默认设置。");
    case "retried":
      return t("已重新注册全局快捷键 {0}。", formatShortcut(feedback.binding, isMac));
    case "reserved":
      return t("此快捷键为系统或应用保留组合，无法使用；已保留原快捷键。");
    case "modifier_required":
      return t("请至少搭配一个修饰键（{0} / Ctrl / {1}），或使用功能键 F1–F12。", isMac ? "⌘" : "Ctrl", isMac ? "Option" : "Alt");
    case "conflict": {
      const other = SHORTCUT_DEFINITIONS.find((item) => item.id === feedback.conflictWith);
      return other
        ? t("快捷键 {0} 已被「{1}」使用，请换一个组合；原快捷键保持有效。", formatShortcut(feedback.binding, isMac), shortcutLabel(other))
        : t("此快捷键已被其他功能使用，请换一个组合；原快捷键保持有效。");
    }
    case "reset_conflict": {
      const other = SHORTCUT_DEFINITIONS.find((item) => item.id === feedback.conflictWith);
      return other
        ? t("默认快捷键 {0} 当前被「{1}」占用，请先修改或点击「全部恢复默认」。", formatShortcut(feedback.binding, isMac), shortcutLabel(other))
        : t("默认快捷键当前被其他功能占用，请点击「全部恢复默认」。");
    }
    case "registration_failed":
      return t("系统无法注册全局快捷键 {0}（可能已被其他应用占用）；已保留原快捷键。", formatShortcut(feedback.binding, isMac));
    case "reset_registration_failed":
      return t("系统无法恢复全局快捷键 {0}，请稍后重试。", formatShortcut(feedback.binding, isMac));
    case "reset_all_failed":
      return t("恢复全局默认快捷键失败，请检查系统快捷键占用情况。");
    case "unavailable":
      return t("此快捷键不可用；已保留原快捷键。");
  }
}

export function KeyboardShortcutsSettings({ active }: { active: boolean }) {
  useLocale();
  const shortcuts = useKeyboardShortcuts();
  const globalRuntime = useGlobalShortcutRuntimeState();
  const isMac = isMacKeyboard();
  const desktopShell = isDesktop();
  const [query, setQuery] = useState("");
  const [capturing, setCapturing] = useState<ShortcutId | null>(null);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<FeedbackState | null>(null);
  const savingRef = useRef(false);

  useEffect(() => {
    if (!active && capturing) setCapturing(null);
  }, [active, capturing]);

  const hasCustom = SHORTCUT_DEFINITIONS.some((def) => shortcuts[def.id] !== DEFAULT_KEYBOARD_SHORTCUTS[def.id]);
  const fallbackConflictId = findGlobalFallbackConflict(shortcuts, globalRuntime, isMac);
  const fallbackConflictDef = fallbackConflictId
    ? SHORTCUT_DEFINITIONS.find((item) => item.id === fallbackConflictId)
    : undefined;

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return SHORTCUT_DEFINITIONS;
    return SHORTCUT_DEFINITIONS.filter((def) => {
      const label = shortcutLabel(def).toLowerCase();
      const desc = t(def.descriptionKey).toLowerCase();
      const bindingText = formatShortcut(shortcuts[def.id], isMac).toLowerCase();
      return label.includes(q) || desc.includes(q) || bindingText.includes(q);
    });
  }, [query, shortcuts, isMac]);

  const handleCaptureKey = (event: ReactKeyboardEvent<HTMLButtonElement>, id: ShortcutId) => {
    if (!active || capturing !== id) return;
    if (event.key === "Tab" && !event.ctrlKey && !event.metaKey && !event.altKey) return;
    const result = shortcutFromKeyboardEvent(event.nativeEvent, isMac);
    if (result.kind === "ignore") return;
    event.preventDefault();
    event.stopPropagation();
    // Ignore repeats and any keydown while an update/IPC acknowledgement is in flight.
    if (event.repeat || savingRef.current) return;
    if (result.kind === "cancel") {
      setCapturing(null);
      setFeedback({ kind: "status", code: "cancelled" });
      return;
    }
    if (result.kind === "invalid") {
      setFeedback({
        kind: "error",
        code: result.reason === "reserved" ? "reserved" : "modifier_required",
      });
      return;
    }
    savingRef.current = true;
    setSaving(true);
    void updateKeyboardShortcut(id, result.binding, isMac).then((updated) => {
      if (updated.ok) {
        setCapturing(null);
        setFeedback({ kind: "status", code: "updated", id, binding: result.binding });
      } else if (updated.reason === "superseded") {
        return;
      } else if (updated.reason === "conflict") {
        setFeedback({ kind: "error", code: "conflict", binding: result.binding, conflictWith: updated.conflictWith });
      } else if (updated.reason === "registration_failed") {
        setFeedback({ kind: "error", code: "registration_failed", binding: result.binding });
      } else if (updated.reason === "reserved") {
        setFeedback({ kind: "error", code: "reserved" });
      } else {
        setFeedback({ kind: "error", code: "unavailable" });
      }
    }).finally(() => {
      savingRef.current = false;
      setSaving(false);
    });
  };

  const handleResetOne = (def: ShortcutDefinition) => {
    if (savingRef.current) return;
    setCapturing(null);
    savingRef.current = true;
    setSaving(true);
    void resetKeyboardShortcut(def.id).then((updated) => {
      if (updated.ok) {
        setFeedback({ kind: "status", code: "reset_one", id: def.id, binding: def.defaultBinding });
      } else if (updated.reason === "superseded") {
        return;
      } else if (updated.reason === "conflict") {
        setFeedback({ kind: "error", code: "reset_conflict", binding: def.defaultBinding, conflictWith: updated.conflictWith });
      } else {
        setFeedback({ kind: "error", code: "reset_registration_failed", binding: def.defaultBinding });
      }
    }).finally(() => {
      savingRef.current = false;
      setSaving(false);
    });
  };

  const handleRetryGlobal = () => {
    if (savingRef.current) return;
    setCapturing(null);
    savingRef.current = true;
    setSaving(true);
    const desired = globalRuntime.failedBinding ?? shortcuts.show_app;
    void retryGlobalShortcutRegistration().then((updated) => {
      if (updated.ok) {
        setFeedback({ kind: "status", code: "retried", binding: desired });
      } else if (updated.reason === "superseded") {
        return;
      } else {
        setFeedback({ kind: "error", code: "registration_failed", binding: desired });
      }
    }).finally(() => {
      savingRef.current = false;
      setSaving(false);
    });
  };

  const handleResetAll = () => {
    if (savingRef.current) return;
    setCapturing(null);
    savingRef.current = true;
    setSaving(true);
    void resetAllKeyboardShortcuts().then((updated) => {
      if (updated.ok) {
        setFeedback({ kind: "status", code: "reset_all" });
      } else if (updated.reason === "superseded") {
        return;
      } else {
        setFeedback({ kind: "error", code: "reset_all_failed" });
      }
    }).finally(() => {
      savingRef.current = false;
      setSaving(false);
    });
  };

  return (
    <div className="shortcuts-settings">
      <p className="settings-lede">{t("自定义此设备的桌面快捷键，修改后立即生效；配置仅保存在本机，不会同步到其他系统。")}</p>

      <div className="shortcuts-toolbar">
        <label className="shortcuts-search">
          <Search size={15} aria-hidden="true" />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t("搜索功能名称或按键…")}
            aria-label={t("搜索快捷键")}
          />
        </label>
        <button
          type="button"
          className="secondary shortcuts-reset-all"
          disabled={(!hasCustom && globalRuntime.status !== "failed") || saving}
          onClick={handleResetAll}
        >
          <RotateCcw size={14} aria-hidden="true" />
          {t("全部恢复默认")}
        </button>
      </div>

      {feedback && (
        <p
          role={feedback.kind === "error" ? "alert" : "status"}
          className={feedback.kind === "error" ? "error-text shortcuts-feedback" : "settings-feedback shortcuts-feedback"}
        >
          {renderFeedback(feedback, isMac)}
        </p>
      )}

      <SettingsGroupHeading scope="device">{t("应用快捷键")}</SettingsGroupHeading>
      <div className="settings-group shortcuts-list" role="list">
        {filtered.length === 0 ? (
          <p className="settings-note muted shortcuts-empty">{t("没有匹配的快捷键。")}</p>
        ) : filtered.map((def) => {
          const savedBinding = shortcuts[def.id];
          const isGlobalFailed = def.id === "show_app" && globalRuntime.status === "failed";
          const isFallbackOverlap = def.id === fallbackConflictId && globalRuntime.status === "failed" && !!globalRuntime.activeBinding;
          const displayedBinding = def.id === "show_app" && globalRuntime.status !== "idle"
            ? globalRuntime.activeBinding
            : savedBinding;
          const customized = savedBinding !== def.defaultBinding;
          const isCapturing = capturing === def.id;
          return (
            <div
              key={def.id}
              className={`settings-row shortcut-row${isCapturing ? " is-capturing" : ""}`}
              role="listitem"
              data-shortcut-id={def.id}
              data-runtime-conflict={isFallbackOverlap ? "show_app" : undefined}
            >
              <div className="settings-row-text shortcut-info">
                <div className="shortcut-title-line">
                  <span className="shortcut-title">{shortcutLabel(def)}</span>
                  <span className="shortcut-scope-badge" data-scope={def.scope}>
                    {def.scope === "global" ? t("全局") : t("应用内")}
                  </span>
                </div>
                <small>{t(def.descriptionKey)}</small>
                {def.scope === "global" && !desktopShell && !isGlobalFailed && (
                  <small className="shortcut-web-hint">{t("此项全局生效需要桌面客户端，当前修改仍会保存在本机。")}</small>
                )}
                {isGlobalFailed && (
                  <small className="error-text shortcut-registration-alert" role="alert">
                    {globalRuntime.activeBinding
                      ? (fallbackConflictDef
                        ? t("未能注册已保存的全局快捷键 {0}，当前回退生效的 {1} 与「{2}」重叠；请点击重试注册，或修改/恢复任一方快捷键。", formatShortcut(globalRuntime.failedBinding ?? savedBinding, isMac), formatShortcut(globalRuntime.activeBinding, isMac), shortcutLabel(fallbackConflictDef))
                        : t("未能注册已保存的全局快捷键 {0}，当前仍生效 {1}。", formatShortcut(globalRuntime.failedBinding ?? savedBinding, isMac), formatShortcut(globalRuntime.activeBinding, isMac)))
                      : t("系统未能注册全局快捷键 {0}，当前未启用全局唤出。", formatShortcut(globalRuntime.failedBinding ?? savedBinding, isMac))}
                  </small>
                )}
                {isFallbackOverlap && globalRuntime.activeBinding && (
                  <small className="error-text shortcut-runtime-conflict" role="alert">
                    {t("此项已保存的快捷键与当前回退生效的全局快捷键 {0} 重叠；你的设置已保留，请修改此项或在「唤出主窗口」点击重试注册。", formatShortcut(globalRuntime.activeBinding, isMac))}
                  </small>
                )}
              </div>
              <div className="shortcut-controls">
                {isCapturing ? (
                  <span className="shortcut-capture-pill" role="status">
                    <Keyboard size={14} aria-hidden="true" />
                    {t("请按下新的快捷键，按 Esc 取消")}
                  </span>
                ) : displayedBinding ? (
                  <kbd className="shortcut-kbd" aria-label={t("当前快捷键：{0}", formatShortcut(displayedBinding, isMac))}>
                    {formatShortcut(displayedBinding, isMac)}
                  </kbd>
                ) : (
                  <kbd className="shortcut-kbd is-unregistered" aria-label={t("当前快捷键：未注册")}>
                    {t("未注册")}
                  </kbd>
                )}
                <button
                  type="button"
                  className={isCapturing ? "primary" : "secondary"}
                  disabled={saving && !isCapturing}
                  aria-disabled={saving || undefined}
                  onKeyDown={event => handleCaptureKey(event, def.id)}
                  onBlur={() => setCapturing(current => current === def.id ? null : current)}
                  onClick={event => {
                    if (savingRef.current) return;
                    event.currentTarget.focus();
                    setFeedback(null);
                    setCapturing(isCapturing ? null : def.id);
                  }}
                >
                  {isCapturing ? t("取消") : t("修改")}
                </button>
                {isGlobalFailed && !isCapturing && (
                  <button
                    type="button"
                    className="secondary shortcut-retry-global"
                    disabled={saving}
                    onClick={handleRetryGlobal}
                  >
                    {t("重试注册")}
                  </button>
                )}
                {customized && !isCapturing && (
                  <button
                    type="button"
                    className="secondary shortcut-reset-one"
                    disabled={saving}
                    aria-label={t("恢复「{0}」为默认快捷键", shortcutLabel(def))}
                    onClick={() => handleResetOne(def)}
                  >
                    {t("恢复默认")}
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>

      <SettingsGroupHeading scope="device">{t("系统安全固定快捷键")}</SettingsGroupHeading>
      <div className="settings-group shortcuts-list">
        <div className="settings-row shortcut-row is-locked" data-shortcut-id="screen_emergency_stop">
          <div className="settings-row-text shortcut-info">
            <div className="shortcut-title-line">
              <span className="shortcut-title">{t("紧急停止屏幕共享")}</span>
              <span className="shortcut-scope-badge" data-scope="locked">
                <ShieldAlert size={11} aria-hidden="true" />
                {t("固定安全键")}
              </span>
            </div>
            <small>{t("仅在 macOS 屏幕共享期间生效，为保护安全不可更改或覆盖。")}</small>
          </div>
          <div className="shortcut-controls">
            <kbd className="shortcut-kbd">{formatShortcut(SCREEN_EMERGENCY_STOP_BINDING, true)}</kbd>
          </div>
        </div>
      </div>

      <p className="settings-note muted">
        {t("语音快捷键当前采用「按一次开始录音，再按一次完成录音，按 Esc 取消」，且仅在应用聚焦时生效。")}
      </p>
    </div>
  );
}
