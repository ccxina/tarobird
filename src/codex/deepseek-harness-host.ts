import { createHash, randomUUID } from "node:crypto";
import { spawnEngine as spawnChild } from "../runtime/engine-process.js";
import {
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Readable, Writable } from "node:stream";
import { killProcessTree } from "./process-tree.js";
import { deepseekParentGuardEnvironment } from "./deepseek-parent-guard.js";
import { createDeepSeekOfficeFontPatch, deepSeekOfficeToolTimeout, DEEPSEEK_OFFICE_TOOL_TIMEOUT_MS, macOfficeFontDirectories, readDeepSeekOfficeConfig } from "./deepseek-office-fonts.js";
import { DeepSeekAppTools, type DeepSeekAppToolBinding } from "./deepseek-app-tools.js";
import type { DeepSeekConfigSource } from "../state/deepseek-config-source.js";
import { DeepSeekDesktopSourceError } from "../runtime/deepseek-config-source.js";
import { prepareDeepSeekHarnessPrivateProfile } from "./deepseek-harness-profile.js";

import {
  DeepSeekHarnessProtocolClient,
  type DeepSeekHarnessProtocolHandlers,
  type DeepSeekHarnessProtocolOptions,
} from "./deepseek-harness-protocol.js";

export interface DeepSeekHarnessReadable {
  on(event: "data", listener: (chunk: Buffer | string) => void): this;
  off(event: "data", listener: (chunk: Buffer | string) => void): this;
}

export interface DeepSeekHarnessChildProcess {
  readonly stdio?: readonly (Readable | Writable | null)[];
  readonly stdout: DeepSeekHarnessReadable;
  readonly stderr: DeepSeekHarnessReadable;
  readonly pid?: number;
  on(
    event: "close",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): this;
  on(event: "error", listener: (error: Error) => void): this;
  once(
    event: "close",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): this;
  once(event: "error", listener: (error: Error) => void): this;
  off(
    event: "close",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): this;
  off(event: "error", listener: (error: Error) => void): this;
  kill(signal?: NodeJS.Signals): boolean;
}

export interface DeepSeekHarnessSpawnOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdio: ["ignore", "pipe", "pipe", "pipe", "pipe"];
  shell?: boolean;
}

export type SpawnDeepSeekHarness = (
  executable: string,
  args: string[],
  options: DeepSeekHarnessSpawnOptions,
) => DeepSeekHarnessChildProcess;

interface DeepSeekHarnessProtocol {
  connect(handlers: DeepSeekHarnessProtocolHandlers): Promise<void>;
  request(method: string, payload: unknown, signal?: AbortSignal): Promise<unknown>;
  respond(rpcId: string, value: unknown, signal?: AbortSignal): Promise<{ accepted: boolean; reason?: string }>;
  respondError(
    rpcId: string,
    error: { code: string; message: string; details?: unknown },
    signal?: AbortSignal,
  ): Promise<{ accepted: boolean; reason?: string }>;
  close(): Promise<void>;
}

export interface DeepSeekHarnessHostOptions {
  executable: string;
  sharedHome: string | (() => Promise<string>);
  source?: DeepSeekConfigSource;
  stateDir: string;
  workspacePath: string;
  searchMcp?: DeepSeekHarnessSearchMcp;
  instructionsPath?: string;
  childEnv?: NodeJS.ProcessEnv;
  spawnDsh?: SpawnDeepSeekHarness;
  protocolFactory?: (baseUrl: string) => DeepSeekHarnessProtocol;
  startupTimeoutMs?: number;
  shutdownTimeoutMs?: number;
  restartDelayMs?: number;
  onDiagnostic?: (message: string) => void;
}

export interface DeepSeekHarnessSearchMcp {
  command: string;
  args: string[];
  cwd: string;
}

const WEB_ARGS = ["web", "--no-open", "--host", "127.0.0.1", "--port", "0"];
const DEFAULT_STARTUP_TIMEOUT_MS = 45_000;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 2_000;
const DEFAULT_RESTART_DELAY_MS = 500;
const MAX_RESTART_DELAY_MS = 30_000;
const MAX_DIAGNOSTIC_CHARS = 4_096;

export class DeepSeekHarnessStartupTimeoutError extends Error {
  readonly timeoutMs: number;
  constructor(timeoutMs: number, detail = "") {
    super(`DeepSeek Harness startup timed out after ${timeoutMs}ms${detail ? `: ${detail}` : ""}`);
    this.name = "DeepSeekHarnessStartupTimeoutError";
    this.timeoutMs = timeoutMs;
  }
}

export function createDeepSeekHarnessProtocolOptions(
  onDiagnostic?: (message: string) => void,
): DeepSeekHarnessProtocolOptions {
  return {
    onMalformedFrame: (error) => {
      onDiagnostic?.(
        `DeepSeek Harness ignored a malformed downlink frame: ${formatDiagnosticError(error)}`,
      );
    },
    onHandlerError: (error) => {
      onDiagnostic?.(
        `DeepSeek Harness downlink handler failed: ${formatDiagnosticError(error)}`,
      );
    },
  };
}

export class DeepSeekHarnessHost {
  private officeTimeout: number | null = null;
  get officeToolTimeoutMs(): number | null { return this.officeTimeout; }
  private readonly executable: string;
  private readonly options: DeepSeekHarnessHostOptions;
  private readonly spawnDsh: SpawnDeepSeekHarness;
  private readonly protocolFactory: (baseUrl: string) => DeepSeekHarnessProtocol;
  private handlers: DeepSeekHarnessProtocolHandlers | undefined;
  private child: DeepSeekHarnessChildProcess | undefined;
  private protocol: DeepSeekHarnessProtocol | undefined;
  private readyPromise: Promise<void> | undefined;
  private restartTimer: ReturnType<typeof setTimeout> | undefined;
  private restartAttempts = 0;
  private generation = 0;
  private restartRequired = false;
  private closing = false;
  private appTools: DeepSeekAppTools | undefined;

  constructor(options: DeepSeekHarnessHostOptions) {
    this.options = options;
    this.executable = stripMatchingQuotes(options.executable);
    this.spawnDsh = options.spawnDsh ?? defaultSpawnDeepSeekHarness;
    this.protocolFactory = options.protocolFactory ?? ((baseUrl) => new DeepSeekHarnessProtocolClient(
      baseUrl,
      createDeepSeekHarnessProtocolOptions(options.onDiagnostic),
    ));
  }

  async connect(handlers: DeepSeekHarnessProtocolHandlers): Promise<void> {
    this.handlers = handlers;
    this.closing = false;
    await this.ensureReady(false);
  }

  async request(method: string, payload: unknown, signal?: AbortSignal): Promise<unknown> {
    await this.ensureReady(false);
    return await this.requireProtocol().request(method, payload, signal);
  }

  async installAppTools(input: DeepSeekAppToolBinding): Promise<boolean> {
    await this.ensureReady(false);
    return await this.appTools?.install(input) ?? false;
  }

  async cancelPrompt(sessionId: string, sourceRpcId: string) {
    // Do not start a new native generation just to cancel work from a lost one.
    return await this.appTools?.cancelPrompt(sessionId, sourceRpcId) ?? { outcome: "unsupported" as const };
  }
  async steerPrompt(input: import("./deepseek-app-tools.js").DeepSeekSteerInput) {
    // Never restart a native generation to deliver an old turn's instruction.
    return await this.appTools?.steerPrompt(input) ?? { outcome: "unsupported" as const };
  }
  async pauseGoalForBudget(input: import("./deepseek-app-tools.js").DeepSeekBudgetPauseInput) {
    return await this.appTools?.pauseGoalForBudget(input) ?? { outcome: "unsupported" as const };
  }

  async respond(rpcId: string, value: unknown, signal?: AbortSignal): Promise<{ accepted: boolean; reason?: string }> {
    await this.ensureReady(false);
    return await this.requireProtocol().respond(rpcId, value, signal);
  }

  async respondError(
    rpcId: string,
    error: { code: string; message: string; details?: unknown },
    signal?: AbortSignal,
  ): Promise<{ accepted: boolean; reason?: string }> {
    await this.ensureReady(false);
    return await this.requireProtocol().respondError(rpcId, error, signal);
  }

  async close(): Promise<void> {
    this.closing = true;
    this.handlers = undefined;
    this.generation += 1;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = undefined;
    }
    const protocol = this.protocol;
    const child = this.child;
    this.protocol = undefined;
    this.child = undefined;
    this.readyPromise = undefined;
    this.restartRequired = false;
    this.appTools?.close(); this.appTools = undefined;
    await protocol?.close().catch(() => {});
    if (child) {
      await stopChild(child, this.options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS);
    }
  }

  private async ensureReady(isRestart: boolean): Promise<void> {
    if (this.closing) {
      throw new Error("DeepSeek Harness host is closed");
    }
    if (this.protocol) {
      return;
    }
    if (!this.handlers) {
      throw new Error("DeepSeek Harness host is not connected");
    }
    if (!this.readyPromise) {
      const generation = ++this.generation;
      // Any caller may be the first one to demand the replacement process after
      // a crash. Preserve the crash identity independently of the restart timer
      // so an ordinary RPC cannot accidentally turn a restart into a silent
      // "initial" start and suppress adapter recovery.
      const starting = this.startGeneration(generation, isRestart || this.restartRequired);
      this.readyPromise = starting;
      void starting.catch(() => {}).finally(() => {
        if (this.readyPromise === starting && !this.protocol) {
          this.readyPromise = undefined;
        }
      });
    }
    await this.readyPromise;
  }

  private async startGeneration(generation: number, isRestart: boolean): Promise<void> {
    const prepared = await prepareDeepSeekHarnessHome({
      sharedHome: typeof this.options.sharedHome === "string" ? this.options.sharedHome : await this.options.sharedHome(),
      source: this.options.source,
      stateDir: this.options.stateDir,
      instructionsPath: this.options.instructionsPath,
      searchMcp: this.options.searchMcp,
      onDiagnostic: this.options.onDiagnostic,
      appPluginPath: fileURLToPath(new URL("./deepseek-app-plugin.js", import.meta.url)),
      readOfficeConfig: home => readDeepSeekOfficeConfig(this.executable, home, this.options.workspacePath, this.options.childEnv ?? process.env),
    });
    if (this.closing || generation !== this.generation) {
      throw new Error("DeepSeek Harness host closed during startup");
    }

    this.officeTimeout = prepared.officeToolTimeoutMs;
    const child = this.spawnDsh(this.executable, [...WEB_ARGS], {
      cwd: this.options.workspacePath,
      env: {
        ...(this.options.childEnv ?? process.env),
        DSH_HOME: prepared.home,
        DSH_PERMISSION_MODE: "workspace-write",
        TAROCUB_SEARCH_MCP_OWNER: prepared.searchMcpOwner,
        TAROCUB_DSH_APP_PIPES: "1",
      },
      stdio: ["ignore", "pipe", "pipe", "pipe", "pipe"],
    });
    this.child = child;
    const appInput = child.stdio?.[4], appOutput = child.stdio?.[3];
    const appTools = appInput && appOutput ? new DeepSeekAppTools(appInput as Readable, appOutput as Writable) : undefined;
    this.appTools = appTools;
    let published = false;
    let protocol: DeepSeekHarnessProtocol | undefined;
    const drainOutput = (_chunk: Buffer | string) => {};
    const runtimeError = (error: Error) => {
      if (!published || this.closing || generation !== this.generation) {
        return;
      }
      void this.handleRuntimeFailure(
        generation,
        child,
        new Error(`DeepSeek Harness runtime error: ${error.message}`, { cause: error }),
        true,
      );
    };
    const runtimeClose = (code: number | null, signal: NodeJS.Signals | null) => {
      appTools?.close(); if (this.appTools === appTools) this.appTools = undefined;
      if (!published || this.closing || generation !== this.generation) {
        return;
      }
      void this.handleRuntimeFailure(
        generation,
        child,
        new Error(
          `DeepSeek Harness exited unexpectedly (code=${code ?? "null"}, signal=${signal ?? "none"})`,
        ),
        false,
      );
    };
    const cleanupRuntimeListeners = () => {
      child.stdout.off("data", drainOutput);
      child.stderr.off("data", drainOutput);
      child.off("error", runtimeError);
    };
    // Keep both pipes flowing after startup. Leaving a piped stream unread can
    // fill the OS buffer and block an otherwise healthy long-running Harness.
    child.stdout.on("data", drainOutput);
    child.stderr.on("data", drainOutput);
    child.on("error", runtimeError);
    child.on("close", runtimeClose);
    child.once("close", cleanupRuntimeListeners);

    try {
      const baseUrl = await waitForStartupUrl(
        child,
        this.options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS,
      );
      if (this.closing || generation !== this.generation) {
        throw new Error("DeepSeek Harness host closed during startup");
      }
      protocol = this.protocolFactory(baseUrl);
      await protocol.connect(this.handlers!);
      if (this.closing || generation !== this.generation) {
        throw new Error("DeepSeek Harness host closed during startup");
      }
      this.protocol = protocol;
      published = true;
      if (isRestart) {
        await this.handlers?.onReconnect?.({ reason: "host-restart" });
      }
      if (
        this.closing
        || generation !== this.generation
        || this.child !== child
        || this.protocol !== protocol
      ) {
        throw new Error("DeepSeek Harness exited during reconnect recovery");
      }
      this.restartRequired = false;
    } catch (error) {
      appTools?.close(); if (this.appTools === appTools) this.appTools = undefined;
      child.off("close", runtimeClose);
      if (this.child === child) {
        this.child = undefined;
      }
      if (this.protocol === protocol) {
        this.protocol = undefined;
      }
      await protocol?.close().catch(() => {});
      await stopChild(child, this.options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS).catch(() => {});
      throw error;
    }
  }

  private async handleRuntimeFailure(
    generation: number,
    child: DeepSeekHarnessChildProcess,
    error: Error,
    terminateChild: boolean,
  ): Promise<void> {
    if (this.closing || generation !== this.generation || this.child !== child) {
      return;
    }
    this.child = undefined;
    this.appTools?.close(); this.appTools = undefined;
    const protocol = this.protocol;
    this.protocol = undefined;
    this.readyPromise = undefined;
    this.restartRequired = true;
    await protocol?.close().catch(() => {});
    this.options.onDiagnostic?.(error.message);
    try {
      await this.handlers?.onDisconnect?.(error);
    } catch (notifyError) {
      this.options.onDiagnostic?.(
        `DeepSeek Harness disconnect handler failed: ${
          notifyError instanceof Error ? notifyError.message : String(notifyError)
        }`,
      );
    } finally {
      if (terminateChild) {
        await stopChild(child, this.options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS)
          .catch(() => {});
      }
      this.scheduleRestart();
    }
  }

  private scheduleRestart(): void {
    if (this.closing || !this.handlers || this.restartTimer) {
      return;
    }
    // Exponential backoff, capped: a permanently failing spawn (missing binary,
    // revoked credentials) used to retry every 500ms forever, logging twice a
    // second and spawning a process per attempt.
    const baseDelay = this.options.restartDelayMs ?? DEFAULT_RESTART_DELAY_MS;
    const delay = Math.min(baseDelay * 2 ** Math.min(this.restartAttempts, 10), MAX_RESTART_DELAY_MS);
    this.restartAttempts += 1;
    this.restartTimer = setTimeout(() => {
      this.restartTimer = undefined;
      void this.ensureReady(true)
        .then(() => {
          this.restartAttempts = 0;
        })
        .catch((error) => {
          this.options.onDiagnostic?.(
            `DeepSeek Harness restart failed (attempt ${this.restartAttempts}, next in ${Math.min(baseDelay * 2 ** Math.min(this.restartAttempts, 10), MAX_RESTART_DELAY_MS)}ms): ${error instanceof Error ? error.message : String(error)}`,
          );
          this.scheduleRestart();
        });
    }, delay);
    this.restartTimer.unref?.();
  }

  private requireProtocol(): DeepSeekHarnessProtocol {
    if (!this.protocol) {
      throw new Error("DeepSeek Harness protocol is unavailable");
    }
    return this.protocol;
  }
}

export interface PrepareDeepSeekHarnessHomeOptions {
  sharedHome: string;
  source?: DeepSeekConfigSource;
  stateDir: string;
  instructionsPath?: string;
  searchMcp?: DeepSeekHarnessSearchMcp;
  onDiagnostic?: (message: string) => void;
  appPluginPath?: string;
  readOfficeConfig?: (privateHome: string) => Promise<string>;
}

export type DeepSeekHarnessSearchMcpOwner = "bridge" | "plugin";

export interface PreparedDeepSeekHarnessHome {
  officeToolTimeoutMs: number | null;
  home: string;
  patchPath: string;
  searchMcpOwner: DeepSeekHarnessSearchMcpOwner;
}

const SEARCH_PLUGIN_NAMES = [
  "deepseek-harness-web-search-plugin",
  "tarocub-deepseek-harness-plugin",
] as const;
const SEARCH_MCP_PROTOCOL = 1;

// `dsh web` supplies the loopback RPC transport, not the user's chat client.
// Its default system prompt otherwise claims every bridged chat uses the Web
// GUI, overriding even fresh App instructions. Keep this in the private home;
// the user's standalone DSH GUI and the actual channel's policy stay intact.
// Cordis replaces the whole config, so retain URL readiness output explicitly.
// Both current profiles configure trustedHosts on the separate connection row.
// Leave that row intact, including any request limits the owner configured.
const HEADLESS_SURFACE_PATCH = `
- id: web-runtime
  config:
    openBrowser: false
    printUrl: true
    surfaceContext: false
`;

const PERMISSION_PATCH = `
# TaroCub keeps full-auto sandboxed while bypass remains explicitly unconfined.
- id: permission
  config:
    presets:
      read-only:
        sandbox: read-only
        approval: ask
      workspace-write:
        sandbox: workspace-write
        approval: ask
      full-auto:
        sandbox: workspace-write
        approval: never
      danger-full-access:
        sandbox: danger-full-access
        approval: never
`;

function renderSearchMcpPatch(searchMcp: DeepSeekHarnessSearchMcp): string {
  const command = JSON.stringify(searchMcp.command);
  const args = JSON.stringify(searchMcp.args);
  const cwd = JSON.stringify(path.resolve(searchMcp.cwd));
  return `
# TaroCub exposes its source-traceable search server as native Harness tools.
- insert:
    - id: mcp-cctb-search-bridge
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: cctb_search
        transport: stdio
        command: ${command}
        args: ${args}
        cwd: ${cwd}
        env:
          TAROBOT_SEARCH_CREDENTIAL_FALLBACK: !!js process.env.TAROBOT_SEARCH_CREDENTIAL_FALLBACK || ''
          BRAVE_API_KEY: !!js process.env.BRAVE_API_KEY || ''
          BRAVE_SEARCH_API_KEY: !!js process.env.BRAVE_SEARCH_API_KEY || ''
          TAVILY_API_KEY: !!js process.env.TAVILY_API_KEY || ''
          CODEX_HOME: !!js process.env.CODEX_HOME || ''
          HOME: !!js process.env.HOME || ''
          USERPROFILE: !!js process.env.USERPROFILE || ''
        failOnStartupError: false
`;
}

export async function prepareDeepSeekHarnessHome(
  options: PrepareDeepSeekHarnessHomeOptions,
): Promise<PreparedDeepSeekHarnessHome> {
  const source = options.source ?? "web";
  const sharedHome = await realpath(options.sharedHome).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") throw new Error(`DeepSeek Harness ${source} configuration is missing on this Host`);
    throw error;
  });
  const searchMcpOwner = await detectSearchMcpOwner(sharedHome, source, options.onDiagnostic);
  await mkdir(options.stateDir, { recursive: true, mode: 0o700 });
  const stateDir = await realpath(options.stateDir);
  const webHome = path.join(stateDir, "dsh-home");
  const home = source === "web" ? webHome : path.join(stateDir,
    `dsh-desktop-home-${createHash("sha256").update(sharedHome).digest("hex").slice(0, 16)}`);
  for (const directory of new Set([webHome, home])) {
    if (pathsOverlap(directory, sharedHome)) {
      throw new Error("DeepSeek Harness private home must be separate from the shared DSH_HOME");
    }
    await ensureRealPrivateDirectory(directory);
  }
  if (source === "desktop") {
    await linkBotDataDirectory(webHome, home, "sessions");
    await linkBotDataDirectory(webHome, home, "attachments");
  }
  // dsh saves model/effort choices into the profile patch; keep this Bot's
  // writes in a private copy that each start refreshes from the shared profile.
  await prepareDeepSeekHarnessPrivateProfile({ sharedHome, privateHome: home, source, onDiagnostic: options.onDiagnostic });
  if (source === "desktop") {
    // A profile removed between source resolution and preparation cannot boot as Web.
    const manifest = await lstat(path.join(home, "profiles", "web", "package.json")).catch(() => undefined);
    if (!manifest?.isFile()) throw new DeepSeekDesktopSourceError();
  }
  // Current dsh no longer writes settings.yaml: it imports a leftover one at
  // startup and renames it to settings.yaml.imported. A fresh install, or a
  // shared home the desktop dsh has migrated, has none.
  for (const name of ["settings.yaml", ".env"] as const) {
    await copyOptionalFile(path.join(sharedHome, name), path.join(home, name));
  }
  const credentials = ".credentials.yaml";
  if (source === "web") {
    // POSIX follows changes to the configured shared path. Windows refreshes its copy at startup.
    await linkRequired(path.resolve(options.sharedHome, credentials), path.join(home, credentials), "file");
  } else {
    await copyOptionalFile(path.join(sharedHome, credentials), path.join(home, credentials));
  }
  // Carry only MCP connector definitions (never other storages/ caches) one-way
  // into the Bot's private home, preserving Bot-created connections across
  // restarts and web/desktop source switches. Failures stay silent so connector
  // secrets or headers can never leak into logs or diagnostics.
  await syncSharedMcpConnectorConnections({ sharedHome, home, stateDir }).catch(() => {});

  const agentsPath = path.join(home, "AGENTS.md");
  if (options.instructionsPath) {
    await linkRequired(path.resolve(options.instructionsPath), agentsPath, "file");
  } else {
    await removeIfExists(agentsPath);
  }

  const sharedPatchPath = path.join(sharedHome, "cordis.patch.yml");
  const sharedPatch = await readOptionalFile(sharedPatchPath);
  const patchPath = path.join(home, "cordis.patch.yml");
  const prefix = isEmptyPatchDocument(sharedPatch) ? "" : sharedPatch.trimEnd();
  const localPatches = [
    PERMISSION_PATCH.trimStart(),
    HEADLESS_SURFACE_PATCH.trimStart(),
    ...(options.appPluginPath ? [`- insert:\n    - id: tarocub-native-app-tools\n      name: ${JSON.stringify(process.platform === "win32" ? pathToFileURL(options.appPluginPath).href : options.appPluginPath)}\n`] : []),
    ...(options.searchMcp && searchMcpOwner === "bridge"
      ? [renderSearchMcpPatch(options.searchMcp).trimStart()]
      : []),
  ];
  const patch = `${prefix ? `${prefix}\n` : ""}${localPatches.join("\n")}`;
  await writeFileAtomically(patchPath, patch, 0o600);
  let officeToolTimeoutMs: number | null = process.platform === "darwin" ? DEEPSEEK_OFFICE_TOOL_TIMEOUT_MS : null;
  if (process.platform === "darwin" && options.readOfficeConfig) {
    try {
      const composed = await options.readOfficeConfig(home);
      officeToolTimeoutMs = deepSeekOfficeToolTimeout(composed);
      const officePatch = createDeepSeekOfficeFontPatch(composed, await macOfficeFontDirectories());
      if (officePatch) await writeFileAtomically(patchPath, `${patch}\n# Local Office font defaults; preserve composed profile settings.\n${officePatch}`, 0o600);
    } catch {
      // Never expose the dump, parser snippets, profile paths or exec stderr.
      // An older/custom CLI without dump support must still start normally.
      options.onDiagnostic?.("DeepSeek Office font defaults could not be inspected; existing Office settings were retained.");
    }
  }

  return { home, patchPath, searchMcpOwner, officeToolTimeoutMs };
}

function pathsOverlap(first: string, second: string): boolean {
  if (process.platform === "win32") { first = first.toLowerCase(); second = second.toLowerCase(); }
  const within = (base: string, candidate: string) => candidate === base || candidate.startsWith(base.endsWith(path.sep) ? base : base + path.sep);
  return within(first, second) || within(second, first);
}

async function ensureRealPrivateDirectory(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if (!(await lstat(directory)).isDirectory()) throw new Error("DeepSeek Harness private directory is invalid");
  await chmod(directory, 0o700).catch(() => {});
}

async function linkBotDataDirectory(webHome: string, desktopHome: string, name: "sessions" | "attachments"): Promise<void> {
  // Keep the established Bot session store, including attachments and writer locks.
  // Everything else in the Desktop runtime home is local to that source.
  const data = path.join(webHome, name), target = path.join(desktopHome, name);
  await ensureRealPrivateDirectory(data);
  try { await symlink(data, target, process.platform === "win32" ? "junction" : "dir"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST" || !(await lstat(target)).isSymbolicLink()
      || await realpath(target) !== await realpath(data)) throw error;
  }
}

async function detectSearchMcpOwner(
  sharedHome: string,
  source: DeepSeekConfigSource,
  onDiagnostic?: (message: string) => void,
): Promise<DeepSeekHarnessSearchMcpOwner> {
  for (const packageName of SEARCH_PLUGIN_NAMES) {
    const owner = await detectInstalledSearchMcpPlugin(sharedHome, source, packageName, onDiagnostic);
    if (owner !== "absent") {
      return owner;
    }
  }
  return "bridge";
}

async function detectInstalledSearchMcpPlugin(
  sharedHome: string,
  source: DeepSeekConfigSource,
  packageName: string,
  onDiagnostic?: (message: string) => void,
): Promise<DeepSeekHarnessSearchMcpOwner | "absent"> {
  const packageRoot = path.join(
    sharedHome,
    "profiles",
    source,
    "node_modules",
    packageName,
  );
  const manifestPath = path.join(packageRoot, "package.json");
  let manifest: unknown;
  try {
    manifest = JSON.parse(await readFile(manifestPath, "utf8")) as unknown;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return "absent";
    }
    onDiagnostic?.(
      `DeepSeek Harness Search MCP plugin manifest is unreadable; using bridge fallback: ${formatDiagnosticError(error)}`,
    );
    return "bridge";
  }

  if (!isRecord(manifest) || !isRecord(manifest.tarocub) || manifest.tarocub.searchMcp !== true) {
    return "bridge";
  }

  const protocol = manifest.tarocub.searchMcpProtocol;
  const entrypoint = manifest.tarocub.searchMcpEntrypoint;
  if (protocol !== SEARCH_MCP_PROTOCOL) {
    onDiagnostic?.(
      `DeepSeek Harness Search MCP plugin protocol ${String(protocol)} is unsupported; using bridge fallback.`,
    );
    return "bridge";
  }
  if (typeof entrypoint !== "string" || !entrypoint.trim()) {
    onDiagnostic?.(
      "DeepSeek Harness Search MCP plugin entrypoint is missing; using bridge fallback.",
    );
    return "bridge";
  }

  const resolvedEntrypoint = path.resolve(packageRoot, entrypoint);
  if (
    resolvedEntrypoint === packageRoot
    || !resolvedEntrypoint.startsWith(`${packageRoot}${path.sep}`)
  ) {
    onDiagnostic?.(
      "DeepSeek Harness Search MCP plugin entrypoint escapes its package; using bridge fallback.",
    );
    return "bridge";
  }

  try {
    const stat = await lstat(resolvedEntrypoint);
    if (!stat.isFile()) {
      throw new Error("entrypoint is not a file");
    }
  } catch (error) {
    onDiagnostic?.(
      `DeepSeek Harness Search MCP plugin entrypoint is missing; using bridge fallback: ${formatDiagnosticError(error)}`,
    );
    return "bridge";
  }

  const bundle = isRecord(manifest.dsh) && isRecord(manifest.dsh.bundle)
    ? manifest.dsh.bundle
    : undefined;
  const patchReference = bundle?.patch;
  if (typeof patchReference !== "string" || !patchReference.trim()) {
    onDiagnostic?.(
      "DeepSeek Harness Search MCP plugin patch is missing from dsh.bundle; using bridge fallback.",
    );
    return "bridge";
  }

  const resolvedPatch = path.resolve(packageRoot, patchReference);
  if (resolvedPatch === packageRoot || !resolvedPatch.startsWith(`${packageRoot}${path.sep}`)) {
    onDiagnostic?.(
      "DeepSeek Harness Search MCP plugin patch escapes its package; using bridge fallback.",
    );
    return "bridge";
  }

  let pluginPatch: string;
  try {
    const stat = await lstat(resolvedPatch);
    if (!stat.isFile()) {
      throw new Error("patch is not a file");
    }
    pluginPatch = await readFile(resolvedPatch, "utf8");
  } catch (error) {
    onDiagnostic?.(
      `DeepSeek Harness Search MCP plugin patch is missing; using bridge fallback: ${formatDiagnosticError(error)}`,
    );
    return "bridge";
  }

  if (!searchMcpPatchRegistersEntrypoint(pluginPatch, entrypoint)) {
    onDiagnostic?.(
      "DeepSeek Harness Search MCP plugin patch does not register the declared MCP client; using bridge fallback.",
    );
    return "bridge";
  }

  return "plugin";
}

function searchMcpPatchRegistersEntrypoint(patch: string, entrypoint: string): boolean {
  const normalizedPatch = patch.replaceAll("\\", "/");
  const normalizedEntrypoint = entrypoint.replaceAll("\\", "/").replace(/^\.\//, "");
  const lines = normalizedPatch.split(/\r?\n/);
  const start = lines.findIndex((line) => (
    /^\s*-\s+id:\s*["']?mcp-cctb-search["']?\s*$/.test(line)
  ));
  if (start < 0) {
    return false;
  }
  const componentIndent = /^\s*/.exec(lines[start]!)?.[0].length ?? 0;
  let end = lines.length;
  for (let index = start + 1; index < lines.length; index += 1) {
    const sequenceItem = /^(\s*)-\s+\S/.exec(lines[index]!);
    if (sequenceItem && sequenceItem[1]!.length <= componentIndent) {
      end = index;
      break;
    }
  }
  const component = lines.slice(start, end).join("\n");
  return /^\s+name:\s*["']?@deepseek-ai\/dsh-mcp-client["']?\s*$/m.test(component)
    && /^\s+config:\s*$/m.test(component)
    && /^\s+serverName:\s*["']?cctb_search["']?\s*$/m.test(component)
    && component.includes(normalizedEntrypoint);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const MCP_CONNECTOR_UNIT = "mcp_connector";
const MCP_CONNECTOR_REL = path.join("storages", MCP_CONNECTOR_UNIT + ".json");
const SHARED_MCP_KEYS_FILE = ".tarobot-shared-mcp-keys.json";
const LAST_MCP_HOME_FILE = "dsh-mcp-last-home.json";

type McpConnectorUnit = { name: typeof MCP_CONNECTOR_UNIT; version: number };
type ParsedMcpConnectorDocument =
  | { kind: "missing" }
  | { kind: "invalid" }
  | { kind: "valid"; doc: Record<string, unknown>; connections: Record<string, unknown>; isSymlink: boolean; unit?: McpConnectorUnit; version?: number };

function isMcpConnectorVersion(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

async function readMcpConnectorDocument(filePath: string): Promise<ParsedMcpConnectorDocument> {
  let isSymlink = false;
  try {
    const info = await lstat(filePath);
    isSymlink = info.isSymbolicLink();
    if (!isSymlink && !info.isFile()) return { kind: "invalid" };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "missing" };
    return { kind: "invalid" };
  }
  try {
    const raw = await readFile(filePath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return { kind: "invalid" };
    const header = parsed.unit;
    let unit: McpConnectorUnit | undefined;
    if (header !== undefined) {
      if (!isRecord(header) || header.name !== MCP_CONNECTOR_UNIT || !isMcpConnectorVersion(header.version)) return { kind: "invalid" };
      unit = { name: MCP_CONNECTOR_UNIT, version: header.version };
    }
    const tables = parsed.tables;
    if ((unit || tables !== undefined) && !isRecord(tables)) return { kind: "invalid" };
    const connections = isRecord(tables) ? tables.connections : undefined;
    if (connections !== undefined && !isRecord(connections)) return { kind: "invalid" };
    return {
      kind: "valid",
      doc: parsed,
      connections: isRecord(connections) ? connections : {},
      isSymlink,
      unit,
      version: unit?.version ?? (isMcpConnectorVersion(parsed.version) ? parsed.version : undefined),
    };
  } catch {
    return { kind: "invalid" };
  }
}

async function readTrackedSharedMcpKeys(homeDir: string): Promise<string[]> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path.join(homeDir, SHARED_MCP_KEYS_FILE), "utf8"));
    if (!Array.isArray(parsed)) return [];
    return [...new Set(parsed.filter((item): item is string => typeof item === "string"))].sort();
  } catch {
    return [];
  }
}

async function writeTrackedSharedMcpKeys(homeDir: string, keys: readonly string[]): Promise<void> {
  const file = path.join(homeDir, SHARED_MCP_KEYS_FILE);
  if (keys.length === 0) {
    await removeIfExists(file);
    return;
  }
  await removeIfExists(file);
  await writeFileAtomically(file, `${JSON.stringify(keys)}\n`, 0o600);
}

async function readLastMcpHomeName(stateDir: string): Promise<string | undefined> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path.join(stateDir, LAST_MCP_HOME_FILE), "utf8"));
    if (!isRecord(parsed) || typeof parsed.homeName !== "string") return undefined;
    const name = parsed.homeName;
    if (!name || path.basename(name) !== name || name === "." || name === "..") return undefined;
    return name;
  } catch {
    return undefined;
  }
}

async function writeLastMcpHomeName(stateDir: string, homeName: string): Promise<void> {
  const file = path.join(stateDir, LAST_MCP_HOME_FILE);
  await removeIfExists(file);
  await writeFileAtomically(file, `${JSON.stringify({ homeName })}\n`, 0o600);
}

async function legacyPrivateHomeNames(stateDir: string, currentHomeName: string): Promise<string[]> {
  const entries = await readdir(stateDir, { withFileTypes: true }).catch(() => []);
  return entries
    .filter((entry) => entry.isDirectory() && entry.name !== currentHomeName
      && (entry.name === "dsh-home" || /^dsh-desktop-home-[0-9a-f]{16}$/.test(entry.name)))
    .map((entry) => entry.name)
    .sort();
}

async function syncSharedMcpConnectorConnections(input: {
  sharedHome: string;
  home: string;
  stateDir: string;
}): Promise<void> {
  const sharedFile = path.join(input.sharedHome, MCP_CONNECTOR_REL);
  const targetFile = path.join(input.home, MCP_CONNECTOR_REL);
  const shared = await readMcpConnectorDocument(sharedFile);
  if (shared.kind === "invalid") return;
  const target = await readMcpConnectorDocument(targetFile);
  if (target.kind === "invalid") return;
  const targetVersion = target.kind === "valid" ? target.version : undefined;
  const sharedVersion = shared.kind === "valid" ? shared.version : undefined;
  if (targetVersion !== undefined && sharedVersion !== undefined && targetVersion !== sharedVersion) return;
  let version = targetVersion ?? sharedVersion;
  let unit = (target.kind === "valid" ? target.unit : undefined) ?? (shared.kind === "valid" ? shared.unit : undefined);

  const prevSharedKeys = await readTrackedSharedMcpKeys(input.home);
  const prevSharedSet = new Set(prevSharedKeys);
  const sharedConnections = shared.kind === "valid" ? shared.connections : {};
  const nextSharedKeys = Object.keys(sharedConnections).sort();

  // When switching between web and desktop private homes, carry over any
  // Bot-owned connections (keys not sourced from the previous shared home).
  // Once `lastHomeName` is recorded, switching homes treats `lastHomeName` as
  // authoritative for Bot-owned connections so deletions and edits made in the
  // previously active home are never resurrected or reverted by a stale copy
  // left behind in the other home. Without a marker this is a one-time legacy
  // migration from an older release: symlinked files (manual shared links) are
  // skipped, keys present in the current shared home are tracked as shared so
  // later Desktop/Web deletions propagate, and remaining non-shared keys in
  // other legacy homes are carried conservatively (we cannot inspect the other
  // source's shared directory to distinguish manual copies from Bot-created keys).
  const currentHomeName = path.basename(input.home);
  const lastHomeName = await readLastMcpHomeName(input.stateDir);
  const switchedTrackedHome = Boolean(lastHomeName && lastHomeName !== currentHomeName);
  const previousHomeNames = lastHomeName
    ? (lastHomeName !== currentHomeName ? [lastHomeName] : [])
    : await legacyPrivateHomeNames(input.stateDir, currentHomeName);
  const carriedBotConnections: Record<string, unknown> = {};
  let switchedAuthoritative = false;
  for (const previousHomeName of previousHomeNames) {
    const previousHome = path.join(input.stateDir, previousHomeName);
    const previousDoc = await readMcpConnectorDocument(path.join(previousHome, MCP_CONNECTOR_REL));
    if (previousDoc.kind === "invalid") continue;
    if (previousDoc.kind === "valid" && previousDoc.version !== undefined && version !== undefined && previousDoc.version !== version) {
      // Keep the last active home and both versions intact on a tracked switch.
      if (switchedTrackedHome) return;
      continue;
    }
    if (switchedTrackedHome) switchedAuthoritative = true;
    if (previousDoc.kind !== "valid") continue;
    // A legacy symlinked mcp_connector.json points at a shared file rather than
    // Bot-owned connections; never carry its entries as Bot-owned.
    if (!lastHomeName && previousDoc.isSymlink) continue;
    const previousHomeShared = new Set(await readTrackedSharedMcpKeys(previousHome));
    for (const [key, value] of Object.entries(previousDoc.connections)) {
      if (!previousHomeShared.has(key) && !Object.hasOwn(sharedConnections, key) && !Object.hasOwn(carriedBotConnections, key)) {
        carriedBotConnections[key] = value;
        // A Bot's native file can be the only source of a header on a switch.
        unit ??= previousDoc.unit;
        version ??= previousDoc.version;
      }
    }
  }

  const projectedHeader = unit ? { unit } : version === undefined ? {} : { version };
  let nextDoc: Record<string, unknown> | undefined;
  let needsWrite = false;

  if (target.kind === "missing") {
    if (shared.kind === "valid" || Object.keys(carriedBotConnections).length > 0) {
      // Project the storage header and connections so DSH can open the private file
      // without inheriting the source's global state or unrelated tables.
      const merged: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(carriedBotConnections)) {
        merged[key] = structuredClone(value);
      }
      for (const [key, value] of Object.entries(sharedConnections)) {
        merged[key] = structuredClone(value);
      }
      nextDoc = {
        ...projectedHeader,
        tables: { connections: merged },
      };
      needsWrite = true;
    }
  } else {
    const merged: Record<string, unknown> = {};
    if (switchedAuthoritative) {
      // Switching back from another tracked home: the previously active home's
      // non-shared entries are authoritative (carries additions, edits, and deletions).
      for (const [key, value] of Object.entries(carriedBotConnections)) {
        merged[key] = structuredClone(value);
      }
    } else {
      for (const [key, value] of Object.entries(target.connections)) {
        if (prevSharedSet.has(key) && !Object.hasOwn(sharedConnections, key)) {
          continue;
        }
        merged[key] = structuredClone(value);
      }
      for (const [key, value] of Object.entries(carriedBotConnections)) {
        if (!Object.hasOwn(merged, key) && !Object.hasOwn(sharedConnections, key)) {
          merged[key] = structuredClone(value);
        }
      }
    }
    for (const [key, value] of Object.entries(sharedConnections)) {
      merged[key] = structuredClone(value);
    }
    // A legacy link may point at shared storage. Preserve extra fields only in a private file.
    const candidateDoc: Record<string, unknown> = target.isSymlink ? { ...projectedHeader } : structuredClone(target.doc);
    if (!target.unit && unit) candidateDoc.unit = unit;
    const candidateTables = isRecord(candidateDoc.tables) ? { ...candidateDoc.tables } : {};
    candidateTables.connections = merged;
    candidateDoc.tables = candidateTables;
    if (target.isSymlink || JSON.stringify(candidateDoc) !== JSON.stringify(target.doc)) {
      nextDoc = candidateDoc;
      needsWrite = true;
    }
  }

  if (needsWrite && nextDoc) {
    await ensureRealPrivateDirectory(path.join(input.home, "storages"));
    await writeFileAtomically(targetFile, `${JSON.stringify(nextDoc, null, 2)}\n`, 0o600);
  }
  if (JSON.stringify(nextSharedKeys) !== JSON.stringify(prevSharedKeys)) {
    await writeTrackedSharedMcpKeys(input.home, nextSharedKeys);
  }
  if (lastHomeName !== currentHomeName) {
    await writeLastMcpHomeName(input.stateDir, currentHomeName);
  }
}

function isEmptyPatchDocument(contents: string): boolean {
  const meaningfulLines = contents
    .split(/\r?\n/)
    .filter((line) => !/^\s*(?:#.*)?$/.test(line));
  return meaningfulLines.length === 1 && /^\s*\[\]\s*(?:#.*)?$/.test(meaningfulLines[0]!);
}

async function copyRequiredFile(source: string, target: string): Promise<void> {
  let contents: string;
  try {
    contents = await readFile(source, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(`DeepSeek Harness shared file is missing: ${source}`);
    }
    throw error;
  }

  // Remove the private target first so an old link is never written through
  // to the shared original.
  await removeIfExists(target);
  await writeFileAtomically(target, contents, 0o600);
}

/** Mirror an optional shared file into the private home; when the shared file
 * is absent, drop any stale private copy so each generation starts from it. */
async function copyOptionalFile(source: string, target: string): Promise<void> {
  const contents = await readFile(source, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  await removeIfExists(target);
  if (contents !== undefined) await writeFileAtomically(target, contents, 0o600);
}

async function linkRequired(source: string, target: string, type: "dir" | "file"): Promise<void> {
  await lstat(source).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") {
      throw new Error(`DeepSeek Harness shared ${type} is missing: ${source}`);
    }
    throw error;
  });
  if (process.platform === "win32" && type === "file") {
    // File symlinks require elevation/Developer Mode on Windows. Refresh the
    // private startup copy on every generation (including edited persona and
    // freshly logged-in credentials), without modifying the user's originals.
    await copyRequiredFile(source, target);
    return;
  }
  try {
    const stat = await lstat(target);
    if (stat.isSymbolicLink() && path.resolve(path.dirname(target), await readlink(target)) === source) {
      return;
    }
    await rm(target, { recursive: stat.isDirectory(), force: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }
  await symlink(source, target, process.platform === "win32" && type === "dir" ? "junction" : type);
}

async function removeIfExists(target: string): Promise<void> {
  try {
    const stat = await lstat(target);
    await rm(target, { recursive: stat.isDirectory(), force: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }
}

async function readOptionalFile(filePath: string): Promise<string> {
  try {
    return await readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return "";
    }
    throw error;
  }
}

async function writeFileAtomically(filePath: string, contents: string, mode: number): Promise<void> {
  const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(tempPath, contents, { encoding: "utf8", mode });
    await chmod(tempPath, mode).catch(() => {});
    await rename(tempPath, filePath);
  } finally {
    await rm(tempPath, { force: true }).catch(() => {});
  }
}

function defaultSpawnDeepSeekHarness(
  executable: string,
  args: string[],
  options: DeepSeekHarnessSpawnOptions,
): DeepSeekHarnessChildProcess {
  return spawnChild(executable, args, {
    ...options,
    env: deepseekParentGuardEnvironment(options.env),
  }) as unknown as DeepSeekHarnessChildProcess;
}

export async function waitForStartupUrl(
  child: DeepSeekHarnessChildProcess,
  timeoutMs: number,
): Promise<string> {
  const stdoutDecoder = new StringDecoder("utf8");
  const stderrDecoder = new StringDecoder("utf8");
  let stdout = "";
  let diagnostics = "";

  return await new Promise<string>((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error, value?: string) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      child.stdout.off("data", onStdout);
      child.stderr.off("data", onStderr);
      child.off("close", onClose);
      child.off("error", onError);
      if (error) {
        reject(error);
      } else {
        resolve(value!);
      }
    };
    const appendDiagnostic = (value: string) => {
      diagnostics = `${diagnostics}${value}`.slice(-MAX_DIAGNOSTIC_CHARS);
    };
    const onStdout = (chunk: Buffer | string) => {
      const value = decodeChunk(stdoutDecoder, chunk);
      stdout = `${stdout}${value}`.slice(-MAX_DIAGNOSTIC_CHARS);
      appendDiagnostic(value);
      // Wait for trailing whitespace so a chunk ending midway through the URL
      // cannot be mistaken for a complete (and unsafe) startup address.
      const match = stdout.match(/dsh web:\s*(https?:\/\/[^\s]+)(?=\s)/i);
      if (!match?.[1]) {
        return;
      }
      try {
        const url = new URL(match[1]);
        const launchTokens = url.searchParams.getAll("token");
        const hasUnexpectedQuery = [...url.searchParams.keys()].some((key) => key !== "token");
        const port = Number(url.port);
        if (
          url.protocol !== "http:"
          || url.hostname !== "127.0.0.1"
          || !Number.isInteger(port)
          || port < 1
          || port > 65_535
          || url.username !== ""
          || url.password !== ""
          || url.pathname !== "/"
          || url.hash !== ""
          || hasUnexpectedQuery
          || launchTokens.length > 1
          || (launchTokens.length === 1 && launchTokens[0] === "")
        ) {
          finish(new Error(
            `DeepSeek Harness published an unsafe startup URL: ${redactStartupCredentials(match[1])}`,
          ));
          return;
        }
        finish(undefined, launchTokens.length === 1 ? url.href : url.origin);
      } catch {
        finish(new Error("DeepSeek Harness published an invalid startup URL"));
      }
    };
    const onStderr = (chunk: Buffer | string) => {
      appendDiagnostic(decodeChunk(stderrDecoder, chunk));
    };
    const onClose = (code: number | null, signal: NodeJS.Signals | null) => {
      const detail = cleanDiagnostic(diagnostics);
      finish(new Error(
        `DeepSeek Harness exited before startup (code=${code ?? "null"}, signal=${signal ?? "none"})${
          detail ? `: ${detail}` : ""
        }`,
      ));
    };
    const onError = (error: Error) => {
      finish(new Error(`DeepSeek Harness failed to start: ${error.message}`, { cause: error }));
    };
    const timer = setTimeout(() => {
      const detail = cleanDiagnostic(diagnostics);
      finish(new DeepSeekHarnessStartupTimeoutError(timeoutMs, detail));
    }, timeoutMs);
    timer.unref?.();

    child.stdout.on("data", onStdout);
    child.stderr.on("data", onStderr);
    child.once("close", onClose);
    child.once("error", onError);
  });
}

export async function stopChild(child: DeepSeekHarnessChildProcess, timeoutMs: number): Promise<void> {
  await new Promise<void>((resolve) => {
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let forceTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      if (settled) {
        return;
      }
      settled = true;
      if (killTimer) {
        clearTimeout(killTimer);
      }
      if (forceTimer) {
        clearTimeout(forceTimer);
      }
      child.off("close", onClose);
      child.off("error", onError);
      resolve();
    };
    const onClose = () => finish();
    const onError = () => finish();
    child.once("close", onClose);
    child.once("error", onError);

    try {
      if (child.pid) {
        // Enumerate descendants before terminating the root: DSH tools can
        // otherwise become orphaned when the private Host shuts down.
        killProcessTree(child.pid, { graceMs: timeoutMs });
      } else if (!child.kill("SIGTERM")) {
        finish();
        return;
      }
    } catch {
      finish();
      return;
    }
    killTimer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        finish();
        return;
      }
      forceTimer = setTimeout(finish, 250);
      forceTimer.unref?.();
    }, timeoutMs);
    killTimer.unref?.();
  });
}

function decodeChunk(decoder: StringDecoder, chunk: Buffer | string): string {
  return typeof chunk === "string" ? chunk : decoder.write(chunk);
}

function cleanDiagnostic(value: string): string {
  return redactStartupCredentials(value).replace(/\s+/g, " ").trim().slice(-1_000);
}

function redactStartupCredentials(value: string): string {
  return value.replace(/([?&]token=)[^&#\s]+/gi, "$1[REDACTED]");
}

function formatDiagnosticError(error: unknown): string {
  return cleanDiagnostic(error instanceof Error ? error.message : String(error)) || "unknown error";
}

function stripMatchingQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    trimmed.length >= 2
    && ((trimmed.startsWith('"') && trimmed.endsWith('"'))
      || (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}
