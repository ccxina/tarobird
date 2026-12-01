import { useEffect, useMemo, useRef, useState } from "react";
import { Keyboard, RotateCcw, Search, ShieldAlert } from "lucide-react";
import { t, useLocale } from "./i18n.js";
import { isDesktop } from "./desktop-bridge.js";
import {
  DEFAULT_KEYBOARD_SHORTCUTS,
  SCREEN_EMERGENCY_STOP_BINDING,
  SHORTCUT_DEFINITIONS,
  formatShortcut,
  isMacKeyboard,
  resetAllKeyboardShortcuts,
  resetKeyboardShortcut,
  shortcutFromKeyboardEvent,
  updateKeyboardShortcut,
  useKeyboardShortcuts,
  type ShortcutDefinition,
  type ShortcutId,
} from "./keyboard-shortcuts.js";
import { SettingsGroupHeading } from "./SettingsParts.js";
import "./keyboard-shortcuts.css";

function shortcutLabel(def: ShortcutDefinition): string {
  return t(def.labelKey);
}

export function KeyboardShortcutsSettings({ active }: { active: boolean }) {
  useLocale();
  const shortcuts = useKeyboardShortcuts();
  const isMac = isMacKeyboard();
  const desktopShell = isDesktop();
  const [query, setQuery] = useState("");
  const [capturing, setCapturing] = useState<ShortcutId | null>(null);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<{ kind: "status" | "error"; text: string } | null>(null);
  const captureRef = useRef<ShortcutId | null>(null);
  captureRef.current = capturing;

  useEffect(() => {
    if (!active && capturing) setCapturing(null);
  }, [active, capturing]);

  const hasCustom = SHORTCUT_DEFINITIONS.some((def) => shortcuts[def.id] !== DEFAULT_KEYBOARD_SHORTCUTS[def.id]);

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

  useEffect(() => {
    if (!active || !capturing) return;
    const onKeyDown = (event: KeyboardEvent) => {
      const id = captureRef.current;
      if (!id) return;
      event.preventDefault();
      event.stopPropagation();
      const result = shortcutFromKeyboardEvent(event, isMac);
      if (result.kind === "ignore") return;
      if (result.kind === "cancel") {
        setCapturing(null);
        setFeedback({ kind: "status", text: t("已取消修改，保留原快捷键。") });
        return;
      }
      if (result.kind === "invalid") {
        setFeedback({
          kind: "error",
          text: result.reason === "reserved"
            ? t("此快捷键为系统或应用保留组合，无法使用；已保留原快捷键。")
            : t("请至少搭配一个修饰键（{0} / Ctrl / {1}），或使用功能键 F1–F12。", isMac ? "⌘" : "Ctrl", isMac ? "Option" : "Alt"),
        });
        return;
      }
      setSaving(true);
      void updateKeyboardShortcut(id, result.binding).then((updated) => {
        if (updated.ok) {
          const def = SHORTCUT_DEFINITIONS.find((item) => item.id === id)!;
          setCapturing(null);
          setFeedback({
            kind: "status",
            text: t("已将「{0}」更新为 {1}。", shortcutLabel(def), formatShortcut(result.binding, isMac)),
          });
        } else if (updated.reason === "conflict") {
          const other = SHORTCUT_DEFINITIONS.find((item) => item.id === updated.conflictWith);
          setFeedback({
            kind: "error",
            text: other
              ? t("快捷键 {0} 已被「{1}」使用，请换一个组合；原快捷键保持有效。", formatShortcut(result.binding, isMac), shortcutLabel(other))
              : t("此快捷键已被其他功能使用，请换一个组合；原快捷键保持有效。"),
          });
        } else if (updated.reason === "registration_failed") {
          setFeedback({
            kind: "error",
            text: t("系统无法注册全局快捷键 {0}（可能已被其他应用占用）；已保留原快捷键。", formatShortcut(result.binding, isMac)),
          });
        } else {
          setFeedback({
            kind: "error",
            text: t("此快捷键不可用；已保留原快捷键。"),
          });
        }
      }).finally(() => setSaving(false));
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [active, capturing, isMac]);

  const handleResetOne = (def: ShortcutDefinition) => {
    setCapturing(null);
    setSaving(true);
    void resetKeyboardShortcut(def.id).then((updated) => {
      if (updated.ok) {
        setFeedback({
          kind: "status",
          text: t("已将「{0}」恢复为默认快捷键 {1}。", shortcutLabel(def), formatShortcut(def.defaultBinding, isMac)),
        });
      } else if (updated.reason === "conflict") {
        const other = SHORTCUT_DEFINITIONS.find((item) => item.id === updated.conflictWith);
        setFeedback({
          kind: "error",
          text: other
            ? t("默认快捷键 {0} 当前被「{1}」占用，请先修改或点击「全部恢复默认」。", formatShortcut(def.defaultBinding, isMac), shortcutLabel(other))
            : t("默认快捷键当前被其他功能占用，请点击「全部恢复默认」。"),
        });
      } else {
        setFeedback({
          kind: "error",
          text: t("系统无法恢复全局快捷键 {0}，请稍后重试。", formatShortcut(def.defaultBinding, isMac)),
        });
      }
    }).finally(() => setSaving(false));
  };

  const handleResetAll = () => {
    setCapturing(null);
    setSaving(true);
    void resetAllKeyboardShortcuts().then((updated) => {
      if (updated.ok) {
        setFeedback({ kind: "status", text: t("已将全部快捷键恢复为默认设置。") });
      } else {
        setFeedback({ kind: "error", text: t("恢复全局默认快捷键失败，请检查系统快捷键占用情况。") });
      }
    }).finally(() => setSaving(false));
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
          disabled={!hasCustom || saving}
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
          {feedback.text}
        </p>
      )}

      <SettingsGroupHeading scope="device">{t("应用快捷键")}</SettingsGroupHeading>
      <div className="settings-group shortcuts-list" role="list">
        {filtered.length === 0 ? (
          <p className="settings-note muted shortcuts-empty">{t("没有匹配的快捷键。")}</p>
        ) : filtered.map((def) => {
          const current = shortcuts[def.id];
          const customized = current !== def.defaultBinding;
          const isCapturing = capturing === def.id;
          return (
            <div key={def.id} className={`settings-row shortcut-row${isCapturing ? " is-capturing" : ""}`} role="listitem" data-shortcut-id={def.id}>
              <div className="settings-row-text shortcut-info">
                <div className="shortcut-title-line">
                  <span className="shortcut-title">{shortcutLabel(def)}</span>
                  <span className="shortcut-scope-badge" data-scope={def.scope}>
                    {def.scope === "global" ? t("全局") : t("应用内")}
                  </span>
                </div>
                <small>{t(def.descriptionKey)}</small>
                {def.scope === "global" && !desktopShell && (
                  <small className="shortcut-web-hint">{t("此项全局生效需要桌面客户端，当前修改仍会保存在本机。")}</small>
                )}
              </div>
              <div className="shortcut-controls">
                {isCapturing ? (
                  <span className="shortcut-capture-pill" role="status">
                    <Keyboard size={14} aria-hidden="true" />
                    {t("请按下新的快捷键，按 Esc 取消")}
                  </span>
                ) : (
                  <kbd className="shortcut-kbd" aria-label={t("当前快捷键：{0}", formatShortcut(current, isMac))}>
                    {formatShortcut(current, isMac)}
                  </kbd>
                )}
                <button
                  type="button"
                  className={isCapturing ? "primary" : "secondary"}
                  disabled={saving}
                  onClick={() => {
                    setFeedback(null);
                    setCapturing(isCapturing ? null : def.id);
                  }}
                >
                  {isCapturing ? t("取消") : t("修改")}
                </button>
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
