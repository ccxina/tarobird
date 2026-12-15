export type UpdateEvent = { event: "Started"; data: { contentLength?: number } } | { event: "Progress"; data: { chunkLength: number } } | { event: "Finished" | "WaitingForHost" | "Installing" | "RestartingHost" };
export interface UpdateOffer {
  version: string;
  body?: string;
  /** True when already downloaded, verified and staged on disk. */
  staged?: boolean;
  /** Linux Phase 1: notice-only release offer with an external download page URL. */
  noticeOnly?: boolean;
  releaseUrl?: string;
  close(): Promise<void>;
  /** Optional two-phase download: downloads, verifies signature and stages without installing or quitting. */
  download?(progress: (event: UpdateEvent) => void, options: { timeout: number }): Promise<void>;
  downloadAndInstall?(progress: (event: UpdateEvent) => void, options: { timeout: number }): Promise<void>;
}
export interface UpdateInfo {
  configured: boolean;
  version: string;
  provider?: "github" | "default" | "linux-notice";
  authenticated?: boolean;
  login?: string;
  /** Public release repository: no sign-in. */
  public?: boolean;
  /** Notice-only updates (Linux Phase 1): never downloads or replaces in-App. */
  noticeOnly?: boolean;
  /** True when update checks are disabled by build/config/environment policy (e.g. distro package). */
  disabledByPolicy?: boolean;
  /** Linux build made without a release repository: update checks stay off. */
  releaseRepositoryMissing?: boolean;
  releaseUrl?: string;
  /** Verified staged update ready on disk, if any. */
  stagedOffer?: UpdateOffer;
}
export interface UpdateBackend { info(): Promise<UpdateInfo>; check(): Promise<UpdateOffer | null>; restart(): Promise<void> }
export interface UpdateState {
  phase: "initial" | "disabled" | "login-required" | "checking" | "current" | "available" | "downloading" | "ready" | "installing" | "installed" | "restart-required" | "recovery-required" | "error";
  version?: string;
  provider?: "github" | "default" | "linux-notice";
  authenticated?: boolean;
  login?: string;
  public?: boolean;
  noticeOnly?: boolean;
  disabledByPolicy?: boolean;
  releaseRepositoryMissing?: boolean;
  releaseUrl?: string;
  nextVersion?: string;
  notes?: string;
  canBackgroundDownload?: boolean;
  /** Shown outside Settings while a two-phase download is available. */
  availablePromptVisible?: boolean;
  /** Shown outside Settings while a verified download is ready to install. */
  readyPromptVisible?: boolean;
  /** Shown outside Settings when a notice-only release (Linux) is available until dismissed. */
  noticePromptVisible?: boolean;
  installStage?: "downloading" | "waiting" | "replacing" | "restarting";
  bytes?: number;
  total?: number;
  error?: string;
  /** Monotonic ID set when a download or install fails with a user-actionable error, so outside-Settings notices never miss fast/batched failures. */
  actionErrorId?: number;
}
const privateErrors = new Set(["design_not_saved", "linux_update_notice_only", "github_update_login_required", "github_update_denied", "github_update_expired", "github_update_network", "github_update_configuration", "github_update_repo_unavailable", "github_update_signature", "github_update_invalid_offer", "github_update_redownload_required", "github_update_cancelled", "github_update_browser", "github_update_response", "github_update_manifest", "github_update_keychain", "github_update_install", "github_update_busy", "github_update_bounds", "github_update_failed", "github_update_host", "github_update_permissions", "github_update_recovery", "github_update_installed_host_failed"]);
/** Native private-update failures are stable codes; never render native response detail. */
export function githubUpdateError(error: unknown): string {
  const code = error instanceof Error ? error.message : String(error);
  return privateErrors.has(code) ? code : "github_update_failed";
}
/** No automatic install: discovery, background download and installation have separate entrypoints. */
export class UpdateController {
  state: UpdateState = { phase: "initial" }; private offer: UpdateOffer | null = null; private pending: Promise<void> | undefined; private nextErrorId = 0;
  private dismissedNoticeVersion: string | undefined;
  private dismissedPromptVersions = new Set<string>();
  private listeners = new Set<() => void>();
  constructor(private backend: UpdateBackend, private promptForDiscoveredUpdates = false) {}
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => this.listeners.delete(listener); };
  snapshot = () => this.state;
  private set(value: UpdateState) { this.state = value; this.listeners.forEach((listener) => listener()); }
  private formatError(error: unknown) {
    return this.state.provider === "github" || this.state.provider === "linux-notice" ? githubUpdateError(error) : error instanceof Error ? error.message : String(error);
  }
  private shouldPromptFor(offer: UpdateOffer): boolean {
    return this.promptForDiscoveredUpdates && Boolean(offer.download) && !this.dismissedPromptVersions.has(offer.version);
  }
  private fail(error: unknown, fromAction = false) {
    const message = this.formatError(error);
    const recordActionError = fromAction && message !== "github_update_cancelled" && message !== "github_update_recovery" && message !== "github_update_installed_host_failed";
    this.set({ ...this.state, phase: message === "github_update_recovery" ? "recovery-required" : message === "github_update_login_required" ? "login-required" : "error", ...(message === "github_update_login_required" ? { authenticated: false, login: undefined } : {}), installStage: undefined, availablePromptVisible: false, readyPromptVisible: false, noticePromptVisible: false, error: message, actionErrorId: recordActionError ? ++this.nextErrorId : undefined });
  }
  check(): Promise<void> {
    if (this.pending) return this.pending;
    if (this.state.phase === "installed" || this.state.phase === "restart-required" || this.state.phase === "recovery-required") return Promise.resolve();
    this.pending = this.discover().finally(() => { this.pending = undefined; }); return this.pending;
  }
  private async discover() {
    const previousStaged = this.state.phase === "ready" && this.offer?.staged
      ? { offer: this.offer, version: this.state.nextVersion, promptVisible: Boolean(this.state.readyPromptVisible) }
      : undefined;
    const readyPromptVisible = (offer: UpdateOffer) => previousStaged?.version === offer.version
      ? previousStaged.promptVisible
      : this.shouldPromptFor(offer);
    this.set({ ...this.state, phase: "checking", nextVersion: undefined, notes: undefined, availablePromptVisible: false, error: undefined, actionErrorId: undefined });
    let info: UpdateInfo | undefined;
    try {
      info = await this.backend.info();
      if (this.offer && !this.offer.staged) { await this.offer.close(); this.offer = null; }
      this.set({
        phase: "checking",
        version: info.version,
        provider: info.provider,
        authenticated: info.authenticated,
        login: info.login,
        public: info.public,
        noticeOnly: info.noticeOnly,
        disabledByPolicy: info.disabledByPolicy,
        releaseRepositoryMissing: info.releaseRepositoryMissing,
        releaseUrl: info.releaseUrl,
      });
      if (!info.configured) { this.offer = null; this.set({ ...this.state, phase: "disabled", noticePromptVisible: false }); return; }
      if (info.provider === "github" && !info.authenticated && !info.public) {
        if (info.stagedOffer) {
          this.offer = info.stagedOffer;
          this.set({
            ...this.state,
            phase: "ready",
            nextVersion: info.stagedOffer.version,
            notes: info.stagedOffer.body,
            canBackgroundDownload: Boolean(info.stagedOffer.download),
            readyPromptVisible: readyPromptVisible(info.stagedOffer),
            error: undefined,
          });
        } else {
          this.offer = null;
          this.set({ ...this.state, phase: "login-required" });
        }
        return;
      }
      const next = await this.backend.check();
      this.offer = next;
      if (!next) {
        this.set({ ...this.state, phase: "current", nextVersion: undefined, notes: undefined, canBackgroundDownload: undefined, readyPromptVisible: false, noticePromptVisible: false });
      } else if (next.noticeOnly || info.noticeOnly) {
        this.set({
          ...this.state,
          phase: "available",
          noticeOnly: true,
          releaseUrl: next.releaseUrl ?? info.releaseUrl,
          nextVersion: next.version,
          notes: next.body,
          canBackgroundDownload: false,
          readyPromptVisible: false,
          noticePromptVisible: this.dismissedNoticeVersion !== next.version,
        });
      } else if (next.staged) {
        this.set({
          ...this.state,
          phase: "ready",
          nextVersion: next.version,
          notes: next.body,
          canBackgroundDownload: Boolean(next.download),
          readyPromptVisible: readyPromptVisible(next),
        });
      } else {
        this.set({
          ...this.state,
          phase: "available",
          nextVersion: next.version,
          notes: next.body,
          canBackgroundDownload: Boolean(next.download),
          availablePromptVisible: this.shouldPromptFor(next),
          readyPromptVisible: false,
        });
      }
    } catch (error) {
      const message = this.formatError(error);
      const staged = info?.stagedOffer ?? previousStaged?.offer;
      if (staged && message !== "github_update_recovery") {
        this.offer = staged;
        this.set({
          ...this.state,
          phase: "ready",
          nextVersion: staged.version,
          notes: staged.body,
          canBackgroundDownload: Boolean(staged.download),
          readyPromptVisible: readyPromptVisible(staged),
          ...(message === "github_update_login_required" ? { authenticated: false, login: undefined } : {}),
          error: message,
        });
      } else this.fail(error);
    }
  }
  download(): Promise<void> {
    if (this.pending) return this.pending;
    if (!this.offer || this.state.phase !== "available" || this.state.noticeOnly || !this.offer.download) return Promise.resolve();
    this.pending = this.performDownload(this.offer).finally(() => { this.pending = undefined; }); return this.pending;
  }
  private async performDownload(offer: UpdateOffer) {
    this.set({ ...this.state, phase: "downloading", installStage: "downloading", bytes: 0, total: undefined, availablePromptVisible: false, readyPromptVisible: false, error: undefined, actionErrorId: undefined });
    try {
      await offer.download!((event) => {
        if (event.event === "Started") this.set({ ...this.state, total: event.data.contentLength });
        if (event.event === "Progress") this.set({ ...this.state, bytes: (this.state.bytes ?? 0) + event.data.chunkLength });
      }, { timeout: 0 });
      offer.staged = true;
      this.set({ ...this.state, phase: "ready", installStage: undefined, readyPromptVisible: true, error: undefined, actionErrorId: undefined });
    } catch (error) {
      this.offer = null;
      if (githubUpdateError(error) !== "github_update_cancelled") await offer.close().catch(() => undefined);
      this.fail(error, true);
    }
  }
  dismissAvailablePrompt() {
    if (this.state.phase === "available" && this.state.availablePromptVisible && this.state.nextVersion) {
      this.dismissedPromptVersions.add(this.state.nextVersion);
      this.set({ ...this.state, availablePromptVisible: false });
    }
  }
  dismissReadyPrompt() {
    if (this.state.phase === "ready" && this.state.readyPromptVisible) {
      if (this.state.nextVersion) this.dismissedPromptVersions.add(this.state.nextVersion);
      this.set({ ...this.state, readyPromptVisible: false });
    }
  }
  dismissNoticePrompt() {
    if (this.state.phase === "available" && this.state.noticePromptVisible) {
      this.dismissedNoticeVersion = this.state.nextVersion;
      this.set({ ...this.state, noticePromptVisible: false });
    }
  }
  install(): Promise<void> {
    if (this.pending) return this.pending;
    if (!this.offer || this.state.noticeOnly || !this.offer.downloadAndInstall || (this.state.phase !== "available" && this.state.phase !== "ready")) return Promise.resolve();
    this.pending = this.performInstall(this.offer).finally(() => { this.pending = undefined; }); return this.pending;
  }
  private async performInstall(offer: UpdateOffer) {
    const wasStaged = Boolean(offer.staged || this.state.phase === "ready");
    this.set({ ...this.state, phase: "installing", installStage: wasStaged ? "waiting" : "downloading", availablePromptVisible: false, readyPromptVisible: false, error: undefined, actionErrorId: undefined, bytes: wasStaged ? this.state.bytes : 0 });
    let keepStagedOffer = false;
    try {
      // The native updater verifies the pinned signing key before installation.
      await offer.downloadAndInstall!((event) => {
        if (event.event === "WaitingForHost") this.set({ ...this.state, installStage: "waiting" });
        if (event.event === "Installing") this.set({ ...this.state, installStage: "replacing" });
        if (event.event === "RestartingHost") this.set({ ...this.state, installStage: "restarting" });
        if (event.event === "Started") this.set({ ...this.state, total: event.data.contentLength });
        if (event.event === "Progress") this.set({ ...this.state, bytes: (this.state.bytes ?? 0) + event.data.chunkLength });
      }, { timeout: 300_000 });
      this.set({ ...this.state, phase: "installed", installStage: undefined, readyPromptVisible: false, actionErrorId: undefined });
    } catch (error) {
      const code = githubUpdateError(error);
      if (code === "github_update_recovery") {
        this.set({ ...this.state, phase: "recovery-required", installStage: undefined, readyPromptVisible: false, error: "github_update_recovery", actionErrorId: undefined });
      } else if (code === "github_update_installed_host_failed") {
        this.set({ ...this.state, phase: "restart-required", installStage: undefined, readyPromptVisible: false, error: "github_update_installed_host_failed", actionErrorId: undefined });
      } else if (wasStaged && !["github_update_redownload_required", "github_update_signature", "github_update_invalid_offer", "github_update_bounds"].includes(code)) {
        // Staged file on disk remains verified; let the user retry without re-downloading.
        keepStagedOffer = true;
        const message = this.formatError(error);
        this.set({ ...this.state, phase: "ready", installStage: undefined, readyPromptVisible: false, error: message, actionErrorId: code === "github_update_cancelled" ? undefined : ++this.nextErrorId });
      } else this.fail(error, true);
    } finally {
      if (!keepStagedOffer) {
        this.offer = null;
        await offer.close().catch(() => undefined);
      }
    }
  }
  async cancelDownload() {
    if (this.state.phase === "downloading") {
      try { await this.offer?.close(); }
      catch (error) { this.set({ ...this.state, error: githubUpdateError(error) }); }
    }
  }
  async cancelInstall() {
    if (this.state.phase === "downloading") {
      await this.cancelDownload();
      return;
    }
    if (this.state.phase === "installing" && (this.state.installStage === "waiting" || this.state.provider === "github" && this.state.installStage === "downloading")) {
      try { await this.offer?.close(); }
      catch (error) { this.set({ ...this.state, error: githubUpdateError(error) }); }
    }
  }
  async restart() { if (this.state.phase === "installed" || this.state.phase === "restart-required") await this.backend.restart(); }
}
