import { Component, Fragment, type ErrorInfo, type ReactNode } from "react";
import { t } from "../i18n.js";
import "../startup-failure.css";

type Props = {
  children: ReactNode;
  /** Leave Team work. Without it a failure renders nothing (sidebar list). */
  close?: () => void;
};

type State = {
  failed: boolean;
  /** Remount count; a new key mounts Team work afresh. */
  attempt: number;
  /** A retry is being rendered and has not yet shown Team work. */
  retrying: boolean;
  /** Retrying cannot help: the code failed to load, or a retry failed again. */
  reloadOnly: boolean;
};

/** React.lazy keeps a failed import and rethrows it, so only a reload loads it again. */
function importFailure(error: unknown): boolean {
  return error instanceof Error && /dynamically imported module|Importing a module script failed|ChunkLoadError|Loading chunk/i.test(`${error.name} ${error.message}`);
}

/** Without a boundary, one Team work render error unmounts the whole App and
 * leaves a blank window until it is restarted. Contain the failure, log it
 * for diagnosis, and offer a way back. */
export class TeamworkErrorBoundary extends Component<Props, State> {
  state: State = { failed: false, attempt: 0, retrying: false, reloadOnly: false };

  static getDerivedStateFromError(error: unknown): Partial<State> {
    return { failed: true, ...(importFailure(error) ? { reloadOnly: true } : {}) };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("[Team work] render failed", error, info.componentStack);
    // The remount after a retry failed too; another retry would do the same.
    if (this.state.retrying) this.setState({ retrying: false, reloadOnly: true });
  }

  componentDidUpdate() {
    // Team work is on screen again, so a later failure may be retried.
    if (!this.state.failed && this.state.retrying) this.setState({ retrying: false });
  }

  private retry = () => this.setState(state => ({ failed: false, attempt: state.attempt + 1, retrying: true }));

  render() {
    if (!this.state.failed) return <Fragment key={this.state.attempt}>{this.props.children}</Fragment>;
    const { close } = this.props;
    if (!close) return null;
    const { reloadOnly } = this.state;
    return (
      <main className="startup-failure teamwork-failure" style={{ position: "fixed", inset: 0, zIndex: 42 }}>
        <section className="startup-failure-card" aria-labelledby="teamwork-failure-title">
          <h1 id="teamwork-failure-title">{t("Team work 出错了")}</h1>
          <p role="alert">{t("画布遇到错误，已停止显示。其他对话不受影响，未保存的改动可能已丢失。")}</p>
          {reloadOnly && <p>{t("重试无法恢复，请重新加载应用。")}</p>}
          <div className="startup-failure-actions">
            {!reloadOnly && <button type="button" className="primary" onClick={this.retry}>{t("重试")}</button>}
            <button type="button" onClick={close}>{t("返回聊天")}</button>
            <button type="button" className={reloadOnly ? "primary" : undefined} onClick={() => location.reload()}>{t("重新加载应用")}</button>
          </div>
        </section>
      </main>
    );
  }
}
