import { Component, Fragment, type ErrorInfo, type ReactNode } from "react";
import { t } from "../i18n.js";
import "../startup-failure.css";

type Props = {
  children: ReactNode;
  /** Leave Team work. Without it a failure renders nothing (sidebar list). */
  close?: () => void;
};

/** Without a boundary, one Team work render error unmounts the whole App and
 * leaves a blank window until it is restarted. Contain the failure, log it
 * for diagnosis, and offer a way back. */
export class TeamworkErrorBoundary extends Component<Props, { failed: boolean; attempt: number }> {
  state = { failed: false, attempt: 0 };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("[Team work] render failed", error, info.componentStack);
  }

  private retry = () => this.setState(state => ({ failed: false, attempt: state.attempt + 1 }));

  render() {
    if (!this.state.failed) return <Fragment key={this.state.attempt}>{this.props.children}</Fragment>;
    const { close } = this.props;
    if (!close) return null;
    return (
      <main className="startup-failure teamwork-failure" style={{ position: "fixed", inset: 0, zIndex: 42 }}>
        <section className="startup-failure-card" aria-labelledby="teamwork-failure-title">
          <h1 id="teamwork-failure-title">{t("Team work 出错了")}</h1>
          <p role="alert">{t("画布遇到错误，已停止显示。其他对话不受影响，未保存的改动可能已丢失。")}</p>
          <div className="startup-failure-actions">
            <button type="button" className="primary" onClick={this.retry}>{t("重试")}</button>
            <button type="button" onClick={close}>{t("返回聊天")}</button>
            {/* A failed chunk load stays cached by React.lazy; only a reload fetches it again. */}
            <button type="button" onClick={() => location.reload()}>{t("重新加载应用")}</button>
          </div>
        </section>
      </main>
    );
  }
}
