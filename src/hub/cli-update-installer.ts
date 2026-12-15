import { spawn } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { realpathSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { CliInstallRequest, CliInstallResult, CliUpdates } from "../client-protocol/cli-updates.js";
import { killProcessTree } from "../codex/process-tree.js";
import { cliInstallPlan, type CliInstallPlan } from "./cli-install-plan.js";
import { newerRelease, type CliUpdateChecker } from "./cli-updates.js";
import type { HubEngineSettings } from "./engine-settings.js";
import { HubError } from "./errors.js";

type Discovery = Pick<HubEngineSettings, "refresh" | "status" | "environment">;
type Update = CliUpdates["updates"][number];
type Checker = Pick<CliUpdateChecker, "check" | "invalidate" | "probe" | "release">;

// A package manager must not inherit a Bot's working directory, host secrets,
// npm overrides or script preload settings. Never send installer logs over the wire.
function installEnvironment(plan: CliInstallPlan, source: NodeJS.ProcessEnv) {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (/^(?:home|userprofile|user|username|logname|systemroot|windir|programdata|programfiles|appdata|localappdata|homedrive|homepath|tmp|temp|tmpdir|lang|lc_all|https?_proxy|no_proxy|claude_config_dir)$/i.test(key)) env[key] = value;
  }
  const systemRoot = process.env.SystemRoot || "C:\\Windows";
  // Native updaters can look themselves up by name. Keep OS utilities first,
  // then the verified install ahead of secondary copies, never the caller's PATH.
  const dirs = process.platform === "win32"
    ? [path.join(systemRoot, "System32"), systemRoot, path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0")]
    : ["/usr/bin", "/bin", "/usr/sbin", "/sbin"];
  const bin = path.dirname(plan.file);
  if (plan.kind === "native") {
    dirs.push(bin);
    if (path.basename(plan.file) === "codex") env.CODEX_NON_INTERACTIVE = "1";
  }
  if (plan.kind === "npm") dirs.unshift(bin);
  // A native updater should not discover a separate global package manager
  // and try to migrate an unrelated installation.
  if (process.platform !== "win32" && plan.kind !== "native") dirs.push("/opt/homebrew/bin", "/usr/local/bin");
  env.PATH = [...new Set(dirs)].join(path.delimiter);
  if (process.platform === "win32") env.ComSpec = path.join(systemRoot, "System32", "cmd.exe");
  env.CI = "1";
  env.HOMEBREW_NO_AUTO_UPDATE = "1";
  env.HOMEBREW_NO_INSTALL_CLEANUP = "1";
  return env;
}

export async function runCliInstall(plan: CliInstallPlan, env: NodeJS.ProcessEnv, signal: AbortSignal, cwd: string) {
  signal.throwIfAborted();
  const child = spawn(plan.file, plan.args, {
    cwd, env: installEnvironment(plan, env), stdio: "ignore", windowsHide: true, shell: false,
  });
  let stopping: Promise<void> | undefined;
  const abort = () => {
    stopping = killProcessTree(child.pid, { graceMs: 750 }).finally(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }).catch(() => undefined);
  };
  signal.addEventListener("abort", abort, { once: true });
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    signal.throwIfAborted();
    if (code !== 0) throw new HubError("cli_update_failed", 502);
  } finally {
    signal.removeEventListener("abort", abort);
    // Keep the install slot until the entire process tree has settled.
    await stopping;
  }
}

/** One explicit owner action at a time per Host. No work is queued behind it. */
export class CliUpdateInstaller {
  private readonly key = randomBytes(32);
  private readonly stop = new AbortController();
  private active?: Promise<CliInstallResult>;

  constructor(private readonly settings: Discovery, private readonly checker: Checker,
    private readonly plan = cliInstallPlan, private readonly run = runCliInstall) {}

  private executable(engine: Update["engine"]) {
    const row = this.settings.status().engines.find(item => item.id === engine);
    return row?.available && !row.platformUnsupported ? row.executable : null;
  }

  private async offer({engine, installed, latest}: Update, file: string, env: NodeJS.ProcessEnv) {
    const plan = await this.plan(engine, file, installed, latest, env);
    if (!plan) return;
    // Opaque binding so a settings edit, a replaced symlink or a different
    // package manager cannot silently redirect a click to another install.
    const resolved = await realpath(file);
    const identity = [engine, installed, latest, file, resolved, plan.file, plan.args, plan.kind];
    const installId = createHmac("sha256", this.key).update(JSON.stringify(identity)).digest("hex");
    return { plan, installId, resolved };
  }

  async list(refresh: boolean): Promise<CliUpdates> {
    const result = await this.checker.check(refresh);
    const env = this.settings.environment();
    const updates = await Promise.all(result.updates.map(async row => {
      const file = this.executable(row.engine);
      const offer = file && await this.offer(row, file, env).catch(() => undefined);
      return offer ? { ...row, canInstall: true, installId: offer.installId } : { ...row, canInstall: false };
    }));
    return { ...result, updates };
  }

  install(request: CliInstallRequest, authorize: () => Promise<void>): Promise<CliInstallResult> {
    if (this.active || this.stop.signal.aborted) throw new HubError("cli_update_busy", 409);
    this.active = this.perform(request, authorize).finally(() => { this.active = undefined; });
    return this.active;
  }

  private async perform(request: CliInstallRequest, authorize: () => Promise<void>): Promise<CliInstallResult> {
    const { engine, installed, latest, installId } = request;
    const signal = AbortSignal.any([this.stop.signal, AbortSignal.timeout(180_000)]);
    const changed = () => new HubError("cli_update_changed", 409);
    let cwd: string | undefined;
    try {
      await this.settings.refresh(true);
      const file = this.executable(engine), env = this.settings.environment();
      if (!file || !newerRelease(latest, installed)) throw changed();
      const offer = await this.offer(request, file, env);
      if (!offer) throw new HubError("cli_update_unsupported", 409);
      if (offer.installId !== installId) throw changed();
      const current = await this.checker.probe(engine, file, env, signal);
      if (current !== installed) throw changed();
      const published = await this.checker.release(engine, file, current, env,
        AbortSignal.any([signal, AbortSignal.timeout(15_000)]));
      if (published !== latest) throw changed();
      cwd = await mkdtemp(path.join(os.tmpdir(), "cli-install-"));
      await authorize();
      // An owner check can yield. Verify the launcher chain again even if a
      // replacement link points at the very same resolved binary.
      const launchEnv = this.settings.environment();
      const confirmed = await this.offer(request, file, launchEnv);
      if (confirmed?.installId !== installId) throw changed();
      signal.throwIfAborted();
      if (file !== this.executable(engine) || realpathSync(file) !== confirmed.resolved) throw changed();
      await this.run(confirmed.plan, launchEnv, signal, cwd);
      await this.settings.refresh(true);
      if (this.executable(engine) !== file) throw changed();
      const version = await this.checker.probe(engine, file, this.settings.environment(), signal);
      if (!version || newerRelease(latest, version)) throw new HubError("cli_update_failed", 502);
      return { engine, installed: version };
    } catch (error) {
      if (signal.aborted) throw new HubError("cli_update_timeout", 504);
      if (error instanceof HubError) throw error;
      throw new HubError("cli_update_failed", 502);
    } finally {
      if (cwd) await rm(cwd, { recursive: true, force: true }).catch(() => undefined);
      await this.checker.invalidate();
    }
  }

  async close() {
    this.stop.abort();
    await this.active?.catch(() => undefined);
  }
}
