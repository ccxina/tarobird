import { useEffect, useId, useLayoutEffect, useState } from "react";
import { t, useLocale } from "./i18n.js";
import {
  clearHostWakeConfig,
  hostWakeErrorMessage,
  hostWakeSupported,
  hostWakeTestResultMessage,
  loadHostWakeMetadata,
  saveHostWakeConfig,
  testHostWake,
  validateHostWakeTokenInput,
  validateHostWakeUrlInput,
  type HostWakeMetadata,
} from "./host-wake.js";
import { runtimeHostId } from "./runtime-host-id.js";

export function HostWakeSettings({
  hubPublicKey,
  dirtyChange,
  busyChange,
}: {
  hubPublicKey: string;
  dirtyChange?: (dirty: boolean) => void;
  busyChange?: (busy: boolean) => void;
}) {
  useLocale();
  const supported = hostWakeSupported();
  let hostId = "";
  try {
    hostId = hubPublicKey ? runtimeHostId(hubPublicKey) : "";
  } catch {
    hostId = "";
  }

  const [loaded, setLoaded] = useState(false);
  const [saved, setSaved] = useState<HostWakeMetadata>({ configured: false, hasToken: false });
  const [url, setUrl] = useState("");
  const [token, setToken] = useState("");
  const [clearToken, setClearToken] = useState(false);
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [unreadable, setUnreadable] = useState(false);
  const [error, setError] = useState("");
  const [feedback, setFeedback] = useState<{ text: string; tone: "ok" | "error" } | undefined>();

  const urlId = useId();
  const tokenId = useId();

  useEffect(() => {
    if (!supported || !hostId) return;
    let alive = true;
    setLoaded(false);
    setUnreadable(false);
    setSaved({ configured: false, hasToken: false });
    setUrl("");
    setToken("");
    setClearToken(false);
    setError("");
    setFeedback(undefined);
    void loadHostWakeMetadata(hostId)
      .then((meta) => {
        if (!alive) return;
        const next = meta ?? { configured: false, hasToken: false };
        setSaved(next);
        setUrl(next.url ?? "");
        setToken("");
        setClearToken(false);
        setLoaded(true);
      })
      .catch((err: unknown) => {
        if (!alive) return;
        setUnreadable(true);
        setError(hostWakeErrorMessage(err));
        setLoaded(true);
      });
    return () => { alive = false; };
  }, [supported, hostId]);

  const trimmedUrl = url.trim();
  const savedUrl = saved.url ?? "";
  const dirty = loaded && (trimmedUrl !== savedUrl || token.trim().length > 0 || (clearToken && saved.hasToken));

  useLayoutEffect(() => { dirtyChange?.(dirty); }, [dirty, dirtyChange]);
  useLayoutEffect(() => { busyChange?.(busy || testing); }, [busy, testing, busyChange]);
  useLayoutEffect(() => () => { dirtyChange?.(false); busyChange?.(false); }, [dirtyChange, busyChange]);

  if (!supported || !hostId) return null;

  const canTest = loaded && saved.configured && !dirty && !busy && !testing;

  const handleSave = (event: React.FormEvent) => {
    event.preventDefault();
    if (busy || testing || !loaded) return;
    setError("");
    setFeedback(undefined);

    if (!trimmedUrl) {
      if (!saved.configured) {
        setError(t("请输入以 https:// 开头的唤醒地址。"));
        return;
      }
      setBusy(true);
      void clearHostWakeConfig(hostId)
        .then(() => {
          setSaved({ configured: false, hasToken: false });
          setUrl("");
          setToken("");
          setClearToken(false);
          setFeedback({ text: t("已清除唤醒设置。"), tone: "ok" });
        })
        .catch((err: unknown) => setError(hostWakeErrorMessage(err)))
        .finally(() => setBusy(false));
      return;
    }

    const checkedUrl = validateHostWakeUrlInput(trimmedUrl);
    if (!checkedUrl.ok) {
      setError(checkedUrl.error);
      return;
    }
    let nextToken: string | undefined;
    if (token.trim()) {
      const checkedToken = validateHostWakeTokenInput(token);
      if (!checkedToken.ok) {
        setError(checkedToken.error);
        return;
      }
      nextToken = checkedToken.token;
    }

    setBusy(true);
    void saveHostWakeConfig({
      hostId,
      url: checkedUrl.url,
      ...(nextToken !== undefined ? { token: nextToken } : {}),
      ...(clearToken && nextToken === undefined ? { clearToken: true } : {}),
    })
      .then((meta) => {
        setUnreadable(false);
        setSaved(meta);
        setUrl(meta.url ?? "");
        setToken("");
        setClearToken(false);
        setFeedback({ text: t("已保存唤醒设置。"), tone: "ok" });
      })
      .catch((err: unknown) => setError(hostWakeErrorMessage(err)))
      .finally(() => setBusy(false));
  };

  const handleClear = () => {
    if (busy || testing || (!saved.configured && !unreadable)) return;
    setError("");
    setFeedback(undefined);
    setBusy(true);
    void clearHostWakeConfig(hostId)
      .then(() => {
        setUnreadable(false);
        setSaved({ configured: false, hasToken: false });
        setUrl("");
        setToken("");
        setClearToken(false);
        setFeedback({ text: t("已清除唤醒设置。"), tone: "ok" });
      })
      .catch((err: unknown) => setError(hostWakeErrorMessage(err)))
      .finally(() => setBusy(false));
  };

  const handleTest = () => {
    if (!canTest) return;
    setError("");
    setFeedback(undefined);
    setTesting(true);
    void testHostWake(hostId)
      .then((result) => {
        setFeedback({ text: hostWakeTestResultMessage(result), tone: result.ok ? "ok" : "error" });
      })
      .catch((err: unknown) => setError(hostWakeErrorMessage(err)))
      .finally(() => setTesting(false));
  };

  return (
    <details className="host-wake-settings" data-host-wake-settings={saved.configured ? "configured" : "empty"}>
      <summary>
        <span>{t("发送时唤醒主机")}</span>
        {saved.configured && <small className="host-wake-badge">{t("已配置")}</small>}
      </summary>
      <div className="host-wake-body">
        <p className="settings-note muted">
          {t("主机离线时点发送，消息会先存在本机，并请求一次唤醒地址；主机上线后自动发出。后台重连和打开 App 不会触发唤醒。")}
        </p>
        <p className="settings-note muted">
          {t("唤醒请求固定使用空正文 POST（仅此设备保存，不经主机同步）；请确保唤醒端点是幂等的。")}
        </p>
        <form noValidate className="host-wake-form" onSubmit={handleSave}>
          <div className="host-wake-field">
            <label htmlFor={urlId}>{t("唤醒地址（https://…）")}</label>
            <input
              id={urlId}
              type="url"
              inputMode="url"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              placeholder="https://wake.example.com/start"
              value={url}
              disabled={!loaded || busy || testing}
              onChange={(event) => { setUrl(event.target.value); setError(""); setFeedback(undefined); }}
            />
          </div>
          <div className="host-wake-field">
            <label htmlFor={tokenId}>{t("访问令牌（可选，以 Authorization: Bearer 发送）")}</label>
            <input
              id={tokenId}
              type="password"
              autoComplete="new-password"
              placeholder={saved.hasToken && !clearToken ? t("已保存令牌，留空则保持不变") : t("可选")}
              value={token}
              disabled={!loaded || busy || testing}
              onChange={(event) => {
                setToken(event.target.value);
                if (event.target.value.trim()) setClearToken(false);
                setError("");
                setFeedback(undefined);
              }}
            />
            {saved.hasToken && !token.trim() && (
              <div className="host-wake-token-note">
                <span>{clearToken ? t("保存后将移除已存令牌。") : t("已在本机安全存储中保存访问令牌。")}</span>
                <button
                  type="button"
                  className="text-button"
                  disabled={busy || testing}
                  onClick={() => { setClearToken((value) => !value); setError(""); setFeedback(undefined); }}
                >
                  {clearToken ? t("保留原令牌") : t("清除令牌")}
                </button>
              </div>
            )}
          </div>
          {error && <p role="alert" className="error-text">{error}</p>}
          {feedback && (
            <p
              role={feedback.tone === "error" ? "alert" : "status"}
              className={feedback.tone === "error" ? "error-text" : "settings-feedback"}
              data-host-wake-feedback={feedback.tone}
            >
              {feedback.text}
            </p>
          )}
          <div className="host-wake-actions">
            <button type="submit" className="primary" disabled={!loaded || busy || testing || (!dirty && saved.configured)}>
              {busy ? t("正在保存…") : t("保存")}
            </button>
            <button
              type="button"
              className="secondary"
              disabled={!canTest}
              title={dirty ? t("请先保存唤醒设置后再测试。") : undefined}
              onClick={handleTest}
            >
              {testing ? t("正在测试…") : t("测试唤醒")}
            </button>
            {(saved.configured || unreadable) && (
              <button type="button" className="text-danger" disabled={busy || testing} onClick={handleClear}>
                {t("移除")}
              </button>
            )}
          </div>
        </form>
      </div>
    </details>
  );
}
