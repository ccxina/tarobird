import { useContext, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  customAgentProbeResultSchema,
  customAgentsStateSchema,
  formatCustomAgentArgs,
  parseCustomAgentArgs,
  type CustomAgentCapabilities,
  type CustomAgentEntry,
  type CustomAgentProbeFailureCode,
  type CustomAgentProbeResult,
  type CustomAgentsState,
} from "../../src/client-protocol/custom-agents.js";
import type { HubConnection } from "./connection.js";
import { CreationDialog } from "./CreationDialog.js";
import { RuntimeHostContext } from "./RuntimeHost.js";
import { SettingsGroupHeading } from "./SettingsParts.js";
import { HubHttpError } from "./http-error.js";
import { timeoutSignal } from "./abort-signals.js";
import { t, useLocale } from "./i18n.js";
import "./custom-agents.css";

function slugifyAgentId(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "")
    .slice(0, 48);
}

function probeFailureMessage(code: CustomAgentProbeFailureCode | string): string {
  switch (code) {
    case "executable_not_found": return t("在此主机上未找到该可执行文件，请检查完整路径或 PATH。");
    case "executable_not_executable": return t("主机上存在该路径，但不是可执行文件或缺少执行权限。");
    case "cwd_not_found": return t("填写的工作目录在此主机上不存在，请检查路径。");
    case "spawn_failed": return t("无法启动该程序，请检查可执行文件格式、依赖环境或参数。");
    case "handshake_timeout": return t("程序已启动，但在超时内未响应 ACP initialize 握手。");
    case "protocol_incompatible": return t("程序输出不符合 ACP (JSON-RPC 2.0 stdio) 协议；如该 Agent 使用桥接脚本（例如 GenericAgent 的 genericagent_acp_bridge.py），请填写桥接命令。");
    case "process_exited": return t("程序在完成 ACP 握手前已退出，请检查启动参数和下方诊断输出。");
    default: return t("连接测试未通过，请检查可执行路径、参数与 ACP 兼容性。");
  }
}

export function CustomAgentCapabilityBadges({ capabilities }: { capabilities: CustomAgentCapabilities | null }) {
  if (!capabilities) return null;
  return (
    <div className="custom-agent-caps" aria-label={t("已验证能力")}>
      <span className="custom-agent-cap is-supported">{t("ACP v{0}", capabilities.protocolVersion)}</span>
      <span className={`custom-agent-cap ${capabilities.loadSession ? "is-supported" : "is-unsupported"}`}>
        {capabilities.loadSession ? t("支持会话恢复") : t("不支持会话恢复")}
      </span>
      <span className={`custom-agent-cap ${capabilities.toolApprovals ? "is-supported" : "is-neutral"}`}>
        {capabilities.toolApprovals ? t("声明工具审批") : t("按 Agent 自身权限")}
      </span>
      <span className={`custom-agent-cap ${capabilities.modelSelection ? "is-supported" : "is-neutral"}`}>
        {capabilities.modelSelection ? t("支持模型选择") : t("使用 Agent 默认模型")}
      </span>
    </div>
  );
}

export function CustomAgentRegistrationDialog({ connection, onSaved, close }: {
  connection: HubConnection;
  onSaved: (agentId: string) => void;
  close: () => void;
}) {
  const [busy, setBusy] = useState(false);
  return (
    <CreationDialog title={t("添加其他 CLI（ACP）…")} close={close} closeLabel={t("返回")} back busy={busy}>
      <CustomAgentsSettings connection={connection} active onBusy={setBusy} registration={{ onSaved, close }}/>
    </CreationDialog>
  );
}

export function CustomAgentsSettings({
  connection,
  active,
  onBusy,
  onSaved,
  registration,
}: {
  connection: HubConnection;
  active: boolean;
  onBusy?: (busy: boolean) => void;
  onSaved?: () => void;
  registration?: { onSaved: (agentId: string) => void; close: () => void };
}) {
  const locale = useLocale();
  const host = useContext(RuntimeHostContext);
  const state = useSyncExternalStore((notify) => connection.subscribe(notify), () => connection.state);
  const owner = state.user?.role === "owner";
  const online = state.status === "online";
  const supported = state.customAgentsAvailable === true;

  const [view, setView] = useState<CustomAgentsState>();
  const [busy, setBusy] = useState(false);
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("");
  const [id, setId] = useState("");
  const [idTouched, setIdTouched] = useState(false);
  const [executable, setExecutable] = useState("");
  const [argsText, setArgsText] = useState("");
  const [cwd, setCwd] = useState("");
  const [probe, setProbe] = useState<CustomAgentProbeResult | null>(null);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const duplicateIdHint = useId();
  const generation = useRef(0);

  useEffect(() => {
    onBusy?.(busy);
    return () => onBusy?.(false);
  }, [busy, onBusy]);

  useEffect(() => {
    setError("");
    setStatus("");
  }, [locale]);

  useLayoutEffect(() => {
    setView(undefined);
    setBusy(false);
    setAdding(false);
    setProbe(null);
    setError("");
    setStatus("");
    return () => { generation.current += 1; };
  }, [connection, owner, supported]);

  const load = async (requestId?: string) => {
    if (!owner || !online || !supported) return;
    const gen = generation.current;
    setBusy(true);
    try {
      const data = await connection.http(
        `/api/settings/custom-agents${requestId ? `?requestId=${encodeURIComponent(requestId)}` : ""}`,
        { signal: timeoutSignal(15_000) },
      ).then(customAgentsStateSchema.parse);
      if (gen !== generation.current) return;
      setView(data);
      setError("");
    } catch {
      if (gen === generation.current) setError(t("无法读取自定义 ACP Agent 列表，请稍后重试。"));
    } finally {
      if (gen === generation.current) setBusy(false);
    }
  };

  useEffect(() => {
    if (active && owner && online && supported && !view) void load();
  }, [active, owner, online, supported, view]);

  if (!owner || !supported) return null;

  const effectiveId = idTouched ? id.trim() : slugifyAgentId(name);
  const duplicateId = !!registration && !!view?.agents.some(agent => agent.id === effectiveId);

  const runProbe = async () => {
    if (!executable.trim() || !online || busy) return;
    const gen = generation.current;
    setBusy(true);
    setError("");
    setStatus("");
    setProbe(null);
    try {
      const result = await connection.http("/api/settings/custom-agents/test", {
        method: "POST",
        signal: timeoutSignal(15_000),
        body: JSON.stringify({
          executable: executable.trim(),
          args: parseCustomAgentArgs(argsText),
          ...(cwd.trim() ? { cwd: cwd.trim() } : {}),
        }),
      }).then(customAgentProbeResultSchema.parse);
      if (gen !== generation.current) return;
      setProbe(result);
    } catch (cause) {
      if (gen !== generation.current) return;
      const msg = cause instanceof HubHttpError ? cause.code : "probe_failed";
      setError(probeFailureMessage(msg));
    } finally {
      if (gen === generation.current) setBusy(false);
    }
  };

  const saveAgent = async () => {
    if (!view || !online || busy || duplicateId) return;
    if (!name.trim() || !effectiveId || !executable.trim()) {
      setError(t("请填写名称、标识 ID 和主机可执行文件路径。"));
      return;
    }
    const gen = generation.current;
    setBusy(true);
    setError("");
    setStatus("");
    try {
      const requestId = `ca_${crypto.randomUUID()}`;
      const res = await connection.http<{ revision: string; receipt: { requestId: string; revision: string } | null; agents: CustomAgentEntry[]; probe?: CustomAgentProbeResult }>(
        "/api/settings/custom-agents",
        {
          method: registration ? "POST" : "PUT",
          signal: timeoutSignal(20_000),
          body: JSON.stringify({
            requestId,
            revision: view.revision,
            agent: {
              id: effectiveId,
              name: name.trim(),
              executable: executable.trim(),
              args: parseCustomAgentArgs(argsText),
              ...(cwd.trim() ? { cwd: cwd.trim() } : {}),
            },
          }),
        },
      );
      if (gen !== generation.current) return;
      setView(customAgentsStateSchema.parse({ revision: res.revision, receipt: res.receipt, agents: res.agents }));
      if (registration) {
        registration.onSaved(effectiveId);
        return;
      }
      setAdding(false);
      setName("");
      setId("");
      setIdTouched(false);
      setExecutable("");
      setArgsText("");
      setCwd("");
      setProbe(null);
      setStatus(t("自定义 ACP Agent 已验证并保存到此主机。"));
      onSaved?.();
    } catch (cause) {
      if (gen !== generation.current) return;
      if (cause instanceof HubHttpError && cause.code.startsWith("custom_agent_probe_failed:")) {
        setError(probeFailureMessage(cause.code.slice("custom_agent_probe_failed:".length)));
      } else if (cause instanceof HubHttpError && (cause.code === "custom_agents_revision_conflict" || cause.code === "custom_agent_id_exists")) {
        if (cause.code === "custom_agents_revision_conflict") setError(t("此主机的自定义 Agent 配置已变化，正在重新读取…"));
        await load();
      } else if (registration && cause instanceof HubHttpError && cause.status === 404) {
        setError(t("请更新主机后再从这里添加 CLI，或返回引擎列表选择已登记的 CLI。"));
      } else {
        setError(t("保存自定义 ACP Agent 失败，请检查配置后重试。"));
      }
    } finally {
      if (gen === generation.current) setBusy(false);
    }
  };

  const removeAgent = async (agent: CustomAgentEntry) => {
    if (!view || !online || busy) return;
    const gen = generation.current;
    setBusy(true);
    setError("");
    setStatus("");
    try {
      const requestId = `ca_del_${crypto.randomUUID()}`;
      const next = await connection.http(`/api/settings/custom-agents/${encodeURIComponent(agent.id)}`, {
        method: "DELETE",
        signal: timeoutSignal(15_000),
        body: JSON.stringify({ requestId, revision: view.revision }),
      }).then(customAgentsStateSchema.parse);
      if (gen !== generation.current) return;
      setView(next);
      setStatus(t("已从此主机移除「{0}」。", agent.name));
      onSaved?.();
    } catch {
      if (gen === generation.current) setError(t("移除自定义 Agent 失败，请刷新后重试。"));
    } finally {
      if (gen === generation.current) setBusy(false);
    }
  };

  return (
    <div className="custom-agents-settings">
      {!registration && <SettingsGroupHeading scope="host" host={host}>{t("自定义 ACP Agent")}</SettingsGroupHeading>}
      <p className="settings-note muted">
        {registration
          ? t("CLI 必须直接或通过桥接程序使用 stdio 支持 ACP。可执行文件和启动参数在所选主机上解析，登记也仅属于该主机。")
          : t("在此主机上登记支持 ACP（stdio JSON-RPC）的本地第三方 Agent（例如通过 GenericAgent 的 genericagent_acp_bridge.py）。仅属于当前主机，测试通过后即可在新建 Bot 时选用。")}
      </p>

      {status && <p className="engine-path-feedback" role="status">{status}</p>}
      {error && <p className="settings-warning" role="alert">{error}</p>}
      {registration && error && !view && <div className="engine-path-actions">
        <button type="button" className="secondary" disabled={busy || !online} onClick={() => void load()}>{t("重新读取")}</button>
      </div>}

      {!registration && view && view.agents.length > 0 && (
        <div className="custom-agent-list">
          {view.agents.map((agent) => (
            <section key={agent.id} className="engine-path-card custom-agent-card" aria-label={agent.name} data-custom-agent-id={agent.id}>
              <div className="engine-path-heading">
                <strong>{agent.name}</strong>
                <span className={agent.available ? "muted" : "settings-warning"}>
                  {agent.available ? t("可执行文件可用") : t("未找到可执行文件")}
                </span>
              </div>
              <p className="engine-path-source">
                <span>{t("标识：{0}", agent.id)}</span>
                {agent.capabilities?.agentVersion && (
                  <span className="engine-path-version">{t("版本：{0}", agent.capabilities.agentVersion)}</span>
                )}
              </p>
              <code className="engine-path-value">
                {agent.executable}{agent.args.length ? ` ${formatCustomAgentArgs(agent.args)}` : ""}
              </code>
              <CustomAgentCapabilityBadges capabilities={agent.capabilities} />
              <div className="engine-path-actions">
                <button type="button" className="secondary" disabled={busy || !online} onClick={() => void removeAgent(agent)}>
                  {t("移除")}
                </button>
              </div>
            </section>
          ))}
        </div>
      )}

      {registration || adding ? (
        <div className="engine-path-card custom-agent-form">
          <label>
            {t("显示名称")}
            <input
              value={name}
              maxLength={80}
              disabled={busy}
              placeholder={t("例如：GenericAgent")}
              onChange={(e) => {
                setName(e.target.value);
                if (!idTouched) setId(slugifyAgentId(e.target.value));
              }}
            />
          </label>
          <label>
            {t("标识 ID（英文小写/数字/连字符）")}
            <input
              value={effectiveId}
              maxLength={48}
              disabled={busy}
              spellCheck={false}
              autoCapitalize="none"
              placeholder="genericagent"
              aria-invalid={duplicateId || undefined}
              aria-describedby={duplicateId ? duplicateIdHint : undefined}
              onChange={(e) => {
                setIdTouched(true);
                setId(e.target.value);
              }}
            />
          </label>
          {duplicateId && <p id={duplicateIdHint} className="settings-warning" role="alert">{t("此标识 ID 已登记。请使用其他 ID，或返回引擎列表选择已登记的 CLI。")}</p>}
          <label>
            {t("主机可执行文件路径")}
            <input
              value={executable}
              maxLength={4096}
              disabled={busy}
              spellCheck={false}
              autoCapitalize="none"
              autoCorrect="off"
              placeholder="/usr/bin/python3"
              onChange={(e) => { setExecutable(e.target.value); setProbe(null); }}
            />
          </label>
          <label>
            {t("启动参数（可选，按空格分隔）")}
            <input
              value={argsText}
              maxLength={4096}
              disabled={busy}
              spellCheck={false}
              autoCapitalize="none"
              autoCorrect="off"
              placeholder="/path/to/genericagent_acp_bridge.py --llm-no 0"
              onChange={(e) => { setArgsText(e.target.value); setProbe(null); }}
            />
          </label>
          <label>
            {t("默认工作目录（可选，留空跟随 Bot 工作区）")}
            <input
              value={cwd}
              maxLength={4096}
              disabled={busy}
              spellCheck={false}
              autoCapitalize="none"
              autoCorrect="off"
              placeholder=""
              onChange={(e) => { setCwd(e.target.value); setProbe(null); }}
            />
          </label>

          {probe && probe.ok && (
            <div className="custom-agent-probe-ok" role="status">
              <p>
                {t("ACP 握手成功（{0} ms）：{1}", probe.elapsedMs, probe.capabilities.agentTitle || probe.capabilities.agentName || effectiveId || "ACP Agent")}
              </p>
              <CustomAgentCapabilityBadges capabilities={probe.capabilities} />
            </div>
          )}

          {probe && !probe.ok && (
            <div className="custom-agent-probe-fail" role="alert">
              <p>{probeFailureMessage(probe.code)}</p>
              {probe.stderrTail && <pre className="custom-agent-stderr">{probe.stderrTail}</pre>}
            </div>
          )}

          <div className="engine-path-actions">
            <button type="button" className="secondary" disabled={busy || !online || !executable.trim()} onClick={() => void runProbe()}>
              {t("测试连接")}
            </button>
            <button type="button" className="primary" disabled={!view || busy || !online || duplicateId || !name.trim() || !effectiveId || !executable.trim()} onClick={() => void saveAgent()}>
              {t("验证并保存")}
            </button>
            <button type="button" className="secondary" disabled={busy} onClick={registration?.close ?? (() => { setAdding(false); setProbe(null); setError(""); })}>
              {t("取消")}
            </button>
          </div>
        </div>
      ) : (
        <div className="engine-path-actions">
          <button type="button" className="secondary" disabled={busy || !online || !view} onClick={() => { setAdding(true); setError(""); setStatus(""); setProbe(null); }}>
            {t("添加自定义 ACP Agent")}
          </button>
        </div>
      )}
    </div>
  );
}
