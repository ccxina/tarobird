import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ArrowUp, Check, Folder, FolderOpen, FolderPlus, Home, LoaderCircle, Plus, Search, Trash2, X } from "lucide-react";
import {
  addSavedWorkspaceResultSchema,
  savedWorkspaceListSchema,
  workspaceBrowseSchema,
  workspaceDisplayName,
  type SavedWorkspace,
  type WorkspaceBrowseResult,
} from "../../src/client-protocol/saved-workspaces.js";
import { LocalHostKeyContext } from "./bot-message-hosts.js";
import { invoke, isElectron } from "./desktop-bridge.js";
import type { HubConnection } from "./connection.js";
import { HubHttpError } from "./http-error.js";
import { formatList, t, useLocale } from "./i18n.js";
import "./workspace-picker.css";

export function savedWorkspaceAddError(error: unknown): string {
  const code = error instanceof Error ? error.message : "";
  return code === "workspace_unavailable" ? t("主机上不存在此文件夹，请输入有效的绝对路径。") : code === "saved_workspaces_limit" ? t("常用工作区数量已达上限，请先移除不再使用的目录。") : t("添加工作区失败，请稍后重试。");
}

export function useSavedWorkspaces(connection: HubConnection, enabled: boolean) {
  const [items, setItems] = useState<SavedWorkspace[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const reloadSeq = useRef(0);
  const reloadAbort = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => { reloadAbort.current?.abort(); }, []);
  const reload = useCallback(async () => {
    if (!enabled) return;
    reloadAbort.current?.abort();
    const controller = new AbortController();
    reloadAbort.current = controller;
    const seq = ++reloadSeq.current;
    setLoading(true);
    setError("");
    try {
      const data = savedWorkspaceListSchema.parse(await connection.http("/api/workspaces", { signal: controller.signal }));
      if (reloadSeq.current !== seq) return;
      setItems(data.items);
    } catch (e) {
      if (controller.signal.aborted || reloadSeq.current !== seq) return;
      setError(e instanceof HubHttpError && e.status === 404 ? t("当前主机暂不支持常用工作区，请更新主机。") : t("暂时无法读取常用工作区列表。"));
    } finally {
      if (reloadSeq.current === seq) setLoading(false);
    }
  }, [connection, enabled]);
  useEffect(() => { if (enabled) void reload(); }, [enabled, reload]);
  const add = useCallback(async (folderPath: string, name?: string) => {
    reloadAbort.current?.abort();
    reloadSeq.current++;
    setError("");
    const result = addSavedWorkspaceResultSchema.parse(await connection.http("/api/workspaces", {
      method: "POST",
      body: JSON.stringify({ path: folderPath, ...(name?.trim() ? { name: name.trim() } : {}) }),
    }));
    setItems(result.items);
    return result.workspace;
  }, [connection]);
  const remove = useCallback(async (id: string) => {
    reloadAbort.current?.abort();
    reloadSeq.current++;
    setError("");
    try {
      const result = savedWorkspaceListSchema.parse(await connection.http(`/api/workspaces/${encodeURIComponent(id)}`, { method: "DELETE" }));
      setItems(result.items);
    } catch {
      setError(t("移除常用工作区失败，请稍后重试。"));
    }
  }, [connection]);
  return { items, loading, error, reload, add, remove };
}

/** A native folder belongs to the desktop running this window, never to a paired remote Host. */
export function useWorkspaceFolderPicker(connection: HubConnection, disabled: boolean, path: string, onPick: (folder: string) => void) {
  const localKey = useContext(LocalHostKeyContext);
  const native = isElectron() && !!localKey && connection.identity.hubPublicKey === localKey;
  const [seed, setSeed] = useState<{ connection: HubConnection; path?: string }>();
  const browse = seed?.connection === connection ? seed : undefined;
  const [choosing, setChoosing] = useState(false);
  const pending = useRef<symbol | null>(null);

  // A sheet can outlive its form, a Host change, a permission change or a newer path edit.
  useLayoutEffect(() => {
    setChoosing(false);
    return () => { pending.current = null; };
  }, [connection, localKey, disabled, path]);

  const close = () => setSeed(undefined);
  const toggle = async () => {
    if (disabled || pending.current) return;
    if (browse) return close();
    const browseHost = () => setSeed({ connection, path: path.trim() || undefined });
    if (!native) return browseHost();
    const epoch = connection.sessionEpoch;
    const request = Symbol();
    pending.current = request;
    setChoosing(true);
    // Cancel returns null. Only a failed/older desktop bridge should open the Host browser instead.
    const picked = await invoke<string | null>("desktop_pick_workspace").catch(() => undefined);
    if (pending.current !== request) return;
    pending.current = null;
    setChoosing(false);
    if (connection.sessionEpoch !== epoch || connection.isClosed || connection.isReadOnly
      || connection.identity.hubPublicKey !== localKey || connection.state.status !== "online"
      || connection.state.user?.role !== "owner" || !connection.state.savedWorkspacesAvailable) return;
    if (picked === undefined) browseHost();
    else if (picked) onPick(picked);
  };
  const buttonProps = {
    onClick: toggle,
    "aria-haspopup": native && !browse ? "dialog" as const : undefined,
    "aria-expanded": native && !browse ? undefined : !!browse,
  };
  return { browse, choosing, buttonProps, close };
}

/** Shared Host-side folder browser powered by `/api/workspaces/browse`.
 * Guards against out-of-order responses and preserves Home navigation after invalid paths. */
export function HostFolderBrowser({
  connection,
  initialPath,
  disabled = false,
  actionLabel,
  useCurrentLabel,
  usedByPath,
  warningForPath,
  onPick,
  onError,
}: {
  connection: HubConnection;
  initialPath?: string;
  disabled?: boolean;
  actionLabel?: string;
  useCurrentLabel?: string;
  usedByPath?: (folderPath: string) => string[];
  warningForPath?: (folderPath: string) => string | undefined;
  onPick: (folderPath: string) => void | Promise<void>;
  onError?: (message: string) => void;
}) {
  useLocale();
  const [browseData, setBrowseData] = useState<WorkspaceBrowseResult>();
  const [browseLoading, setBrowseLoading] = useState(false);
  const [localError, setLocalError] = useState("");
  const browseSeq = useRef(0);
  const browseAbort = useRef<AbortController | undefined>(undefined);
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;
  const reportError = useCallback((message: string) => {
    setLocalError(message);
    onErrorRef.current?.(message);
  }, []);

  const loadBrowse = useCallback(async (targetPath?: string) => {
    browseAbort.current?.abort();
    const controller = new AbortController();
    browseAbort.current = controller;
    const seq = ++browseSeq.current;
    setBrowseLoading(true);
    reportError("");
    try {
      const qs = targetPath ? `?path=${encodeURIComponent(targetPath)}` : "";
      const data = workspaceBrowseSchema.parse(await connection.http(`/api/workspaces/browse${qs}`, { signal: controller.signal }));
      if (browseSeq.current !== seq) return;
      setBrowseData(data);
    } catch {
      if (controller.signal.aborted || browseSeq.current !== seq) return;
      reportError(t("无法浏览主机上的该目录，请检查路径或权限。"));
    } finally {
      if (browseSeq.current === seq) setBrowseLoading(false);
    }
  }, [connection, reportError]);

  useEffect(() => {
    void loadBrowse(initialPath?.trim() || undefined);
    return () => {
      browseAbort.current?.abort();
      browseSeq.current++;
    };
  }, [loadBrowse, initialPath]);

  const currentWarning = browseData && warningForPath?.(browseData.path);
  const currentUsers = browseData && usedByPath ? usedByPath(browseData.path) : [];

  return (
    <div className="workspace-browser" aria-busy={browseLoading || undefined}>
      <div className="workspace-browser-bar">
        <button
          type="button"
          className="icon-button"
          aria-label={t("回到主目录")}
          title={t("回到主目录")}
          disabled={browseLoading}
          onClick={() => void loadBrowse(browseData?.home)}
        >
          <Home size={14} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="icon-button"
          aria-label={t("返回上一级目录")}
          title={t("返回上一级目录")}
          disabled={browseLoading || !browseData?.parent}
          onClick={() => browseData?.parent && void loadBrowse(browseData.parent)}
        >
          <ArrowUp size={14} aria-hidden="true" />
        </button>
        <span className="workspace-browser-path" title={browseData?.path ?? ""}>
          {browseLoading && !browseData ? t("正在读取目录…") : browseData?.path ?? ""}
        </span>
        <button
          type="button"
          className="workspace-browser-use"
          disabled={disabled || !browseData}
          onClick={() => browseData && void onPick(browseData.path)}
        >
          <Check size={13} aria-hidden="true" />
          <span>{useCurrentLabel ?? t("选择此目录")}</span>
        </button>
      </div>
      {(currentWarning || currentUsers.length > 0) && (
        <div className="workspace-browser-used-bar">
          <span>{currentWarning ?? t("当前目录已有 Bot 使用：{0}", formatList(currentUsers))}</span>
        </div>
      )}
      <div className="workspace-browser-entries" role="list">
        {browseLoading && <p className="muted workspace-browser-empty">{t("正在读取目录…")}</p>}
        {!browseLoading && browseData && !browseData.entries.length && (
          <p className="muted workspace-browser-empty">{t("此目录下没有子文件夹")}</p>
        )}
        {!browseLoading && browseData?.entries.map(entry => {
          const warning = warningForPath?.(entry.path);
          const users = usedByPath ? usedByPath(entry.path) : [];
          return (
            <div className="workspace-browser-entry" role="listitem" key={entry.path}>
              <button
                type="button"
                className="workspace-browser-open"
                onClick={() => void loadBrowse(entry.path)}
                title={entry.path}
              >
                <Folder size={14} aria-hidden="true" />
                <span>{entry.name}</span>
                {(warning || users.length > 0) && <small className="workspace-browser-used-tag" title={warning}>{warning ?? formatList(users)}</small>}
              </button>
              <button
                type="button"
                className="workspace-browser-pick"
                aria-label={warning ? `${actionLabel ?? t("添加")} · ${warning}` : undefined}
                disabled={disabled}
                onClick={() => void onPick(entry.path)}
              >
                {actionLabel ?? t("添加")}
              </button>
            </div>
          );
        })}
      </div>
      {!onError && localError && <p role="alert" className="error-text workspace-error workspace-browser-error">{localError}</p>}
    </div>
  );
}

export function WorkspaceAddForm({
  connection,
  disabled = false,
  onAdded,
  onCancel,
}: {
  connection: HubConnection;
  disabled?: boolean;
  onAdded: (workspace: SavedWorkspace) => void | Promise<void>;
  onCancel?: () => void;
}) {
  useLocale();
  const [folderPath, setFolderPath] = useState("");
  const [alias, setAlias] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const picker = useWorkspaceFolderPicker(connection, disabled || saving, folderPath, picked => {
    setFolderPath(picked);
    setError("");
  });

  const savePath = async (targetPath: string, targetName?: string) => {
    const cleaned = targetPath.trim();
    if (!cleaned || saving || disabled) return;
    setSaving(true);
    setError("");
    try {
      const res = addSavedWorkspaceResultSchema.parse(await connection.http("/api/workspaces", {
        method: "POST",
        body: JSON.stringify({ path: cleaned, ...(targetName?.trim() ? { name: targetName.trim() } : {}) }),
      }));
      setFolderPath("");
      setAlias("");
      picker.close();
      await onAdded(res.workspace);
    } catch (e) {
      setError(savedWorkspaceAddError(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="workspace-add-box">
      <div className="workspace-add-row">
        <input
          type="text"
          value={folderPath}
          disabled={disabled || saving}
          placeholder={t("输入主机上的文件夹绝对路径")}
          aria-label={t("文件夹路径")}
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          onChange={e => setFolderPath(e.target.value)}
          onKeyDown={e => { if (e.key === "Enter") { e.preventDefault(); void savePath(folderPath, alias); } }}
        />
        <button type="button" className="workspace-browse-toggle" disabled={disabled || saving || picker.choosing} {...picker.buttonProps}>
          <FolderOpen size={15} aria-hidden="true" />
          <span>{picker.browse ? t("收起目录") : t("浏览目录")}</span>
        </button>
      </div>
      <div className="workspace-add-meta">
        <input
          type="text"
          value={alias}
          maxLength={128}
          disabled={disabled || saving}
          placeholder={t("显示名称（可选，默认使用文件夹名）")}
          aria-label={t("工作区名称")}
          onChange={e => setAlias(e.target.value)}
        />
        <div className="workspace-add-actions">
          {onCancel && <button type="button" disabled={saving} onClick={onCancel}>{t("取消")}</button>}
          <button
            type="button"
            className="primary"
            disabled={disabled || saving || !folderPath.trim()}
            onClick={() => void savePath(folderPath, alias)}
          >
            {saving ? <LoaderCircle size={14} className="spin" aria-hidden="true" /> : <Plus size={14} aria-hidden="true" />}
            <span>{t("添加")}</span>
          </button>
        </div>
      </div>
      {picker.browse && (
        <HostFolderBrowser
          connection={connection}
          initialPath={picker.browse.path}
          disabled={disabled || saving}
          actionLabel={t("添加")}
          onPick={(picked) => savePath(picked, alias)}
          onError={setError}
        />
      )}
      {error && <p role="alert" className="error-text workspace-error">{error}</p>}
    </div>
  );
}

export function SavedWorkspaceList({
  items,
  selectedPath,
  disabled = false,
  onSelect,
  onRemove,
  emptyText,
}: {
  items: SavedWorkspace[];
  selectedPath?: string;
  disabled?: boolean;
  onSelect: (workspace: SavedWorkspace) => void;
  onRemove?: (id: string) => void;
  emptyText?: string;
}) {
  useLocale();
  const [filter, setFilter] = useState("");
  const needle = filter.trim().toLowerCase();
  const visible = needle
    ? items.filter(item => item.name.toLowerCase().includes(needle) || item.path.toLowerCase().includes(needle))
    : items;

  if (!items.length) {
    return emptyText ? <p className="muted workspace-empty">{emptyText}</p> : null;
  }

  return (
    <div className="workspace-list-wrap">
      {items.length > 4 && (
        <div className="workspace-search">
          <Search size={14} aria-hidden="true" />
          <input
            type="search"
            value={filter}
            placeholder={t("筛选工作区…")}
            aria-label={t("筛选工作区")}
            onChange={e => setFilter(e.target.value)}
          />
          {filter && (
            <button type="button" className="icon-button" aria-label={t("清空筛选")} onClick={() => setFilter("")}>
              <X size={13} aria-hidden="true" />
            </button>
          )}
        </div>
      )}
      <div className="workspace-picker-list" role="list">
        {visible.map(item => {
          const active = selectedPath === item.path;
          const missing = item.exists === false;
          return (
            <div className={`workspace-item${active ? " is-active" : ""}${missing ? " is-missing" : ""}`} role="listitem" key={item.id}>
              <button
                type="button"
                className="workspace-item-select"
                disabled={disabled || missing}
                aria-pressed={active}
                title={item.path}
                onClick={() => onSelect(item)}
              >
                <Folder size={15} aria-hidden="true" />
                <span className="workspace-item-copy">
                  <strong>{item.name || workspaceDisplayName(item.path)}</strong>
                  <small>{missing ? t("目录不存在：{0}", item.path) : item.path}</small>
                </span>
                {active && <Check size={15} className="workspace-item-check" aria-hidden="true" />}
              </button>
              {onRemove && (
                <button
                  type="button"
                  className="icon-button workspace-item-remove"
                  disabled={disabled}
                  aria-label={t("移除常用工作区「{0}」", item.name)}
                  title={t("从常用列表移除")}
                  onClick={() => onRemove(item.id)}
                >
                  <Trash2 size={14} aria-hidden="true" />
                </button>
              )}
            </div>
          );
        })}
        {!visible.length && <p className="muted workspace-empty">{t("没有匹配的常用工作区")}</p>}
      </div>
    </div>
  );
}

export { FolderPlus };
