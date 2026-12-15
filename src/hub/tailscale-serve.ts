import { spawn } from "node:child_process";

/** Fixed argv: read-only local Tailscale Serve config inspection only. */
export const TAILSCALE_SERVE_STATUS_ARGS = ["serve", "status", "--json"] as const;
export const DEFAULT_TAILSCALE_SERVE_TIMEOUT_MS = 2_000;
const MAX_OUTPUT_BYTES = 256 * 1024;

export type TailscaleServeRunOutcome =
  | { json: unknown }
  | "missing"
  | "timeout"
  | "failed"
  | "invalid";

export type TailscaleServeStatusResult =
  | { available: true; ports: ReadonlySet<number> }
  | { available: false; reason: "missing" | "timeout" | "failed" | "invalid" };

export type TailscaleServeCommandRunner = (
  command: string,
  args: readonly string[],
  timeoutMs: number,
  env?: NodeJS.ProcessEnv,
  signal?: AbortSignal,
) => Promise<TailscaleServeRunOutcome>;

export interface TailscaleServeInspectOptions {
  /** Override CLI command candidates (for tests). */
  commands?: readonly string[];
  /** Bounded timeout in milliseconds (default 2000 ms, capped at 5000 ms). */
  timeoutMs?: number;
  /** Optional environment override for spawned CLI process (for tests). */
  env?: NodeJS.ProcessEnv;
  /** Optional cancellation signal so callers can abort in-flight inspection. */
  signal?: AbortSignal;
  /** Optional command runner override for pure unit tests without spawning. */
  runCommand?: TailscaleServeCommandRunner;
}

export function defaultTailscaleCommands(): string[] {
  return [
    "tailscale",
    ...(process.platform === "darwin" ? ["/Applications/Tailscale.app/Contents/MacOS/Tailscale"] : []),
  ];
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function parsePortString(raw: string): number | undefined {
  if (!/^[1-9]\d{0,4}$/.test(raw)) return undefined;
  const port = Number(raw);
  return port >= 1 && port <= 65_535 ? port : undefined;
}

/** Extract the numeric TCP port from a Tailscale Serve HostPort key such as
 * `"<node>.ts.net:8443"`, `"100.64.0.1:8443"`, or `"[fd7a:...]:8443"`.
 * Bare IPv6 literals without brackets/port return `undefined`. */
export function extractServeHostPort(hostPort: string): number | undefined {
  if (!hostPort || /\s/.test(hostPort)) return undefined;
  if (hostPort.startsWith("[")) {
    const match = /^\[[^\]]+\]:([1-9]\d{0,4})$/.exec(hostPort);
    return match ? parsePortString(match[1]!) : undefined;
  }
  const match = /^[^:[\]]*:([1-9]\d{0,4})$/.exec(hostPort);
  return match ? parsePortString(match[1]!) : undefined;
}

function isActiveTcpHandler(value: unknown): boolean {
  if (!isPlainRecord(value)) return false;
  for (const field of Object.values(value)) {
    if (field === true) return true;
    if (typeof field === "string" && field.trim().length > 0) return true;
    if (typeof field === "number" && Number.isFinite(field) && field > 0) return true;
    if (Array.isArray(field) && field.length > 0) return true;
    if (isPlainRecord(field) && Object.keys(field).length > 0) return true;
  }
  return false;
}

function isActiveWebConfig(value: unknown): boolean {
  if (!isPlainRecord(value) || !isPlainRecord(value.Handlers)) return false;
  return Object.values(value.Handlers).some(
    (handler) => isPlainRecord(handler) && Object.keys(handler).length > 0,
  );
}

function collectServePorts(config: Record<string, unknown>, ports: Set<number>, depth: number): void {
  if (isPlainRecord(config.TCP)) {
    for (const [portKey, handler] of Object.entries(config.TCP)) {
      const port = parsePortString(portKey);
      if (port !== undefined && isActiveTcpHandler(handler)) ports.add(port);
    }
  }
  if (isPlainRecord(config.Web)) {
    for (const [hostPort, webConfig] of Object.entries(config.Web)) {
      const port = extractServeHostPort(hostPort);
      if (port !== undefined && isActiveWebConfig(webConfig)) ports.add(port);
    }
  }
  if (isPlainRecord(config.AllowFunnel)) {
    for (const [hostPort, allowed] of Object.entries(config.AllowFunnel)) {
      if (allowed !== true) continue;
      const port = extractServeHostPort(hostPort);
      if (port !== undefined) ports.add(port);
    }
  }
  if (depth < 1 && isPlainRecord(config.Foreground)) {
    for (const sessionConfig of Object.values(config.Foreground)) {
      if (isPlainRecord(sessionConfig)) collectServePorts(sessionConfig, ports, depth + 1);
    }
  }
}

/** Parse `tailscale serve status --json` output into the set of local TCP ports
 * actively occupied by Tailscale Serve/Funnel on this node. Never retains or
 * exposes tailnet DNS names, hostnames, IPs, or backend targets. */
export function parseTailscaleServePorts(raw: unknown): Set<number> | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const ports = new Set<number>();
  collectServePorts(raw, ports, 0);
  return ports;
}

function runTailscaleServeCommand(
  command: string,
  args: readonly string[],
  timeoutMs: number,
  env?: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<TailscaleServeRunOutcome> {
  if (signal?.aborted) return Promise.resolve("timeout");
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, [...args], {
        shell: false,
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
        // POSIX: own process group, so a timeout also kills the grandchild of a
        // wrapper script (the macOS `tailscale` wrapper runs the app binary
        // without `exec`), which would otherwise hold stdout open.
        detached: process.platform !== "win32",
        ...(env ? { env } : {}),
      });
    } catch {
      resolve("missing");
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const finish = (value: TailscaleServeRunOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(value);
    };
    const killChild = () => {
      // Drop our end of the pipe so nothing left running keeps the event loop alive.
      child.stdout?.destroy();
      try {
        if (process.platform !== "win32" && child.pid) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        try { child.kill("SIGKILL"); } catch { /* process may have already exited */ }
      }
    };
    const onAbort = () => {
      killChild();
      finish("timeout");
    };
    const timer = setTimeout(() => {
      killChild();
      finish("timeout");
    }, Math.max(50, timeoutMs));
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout!.on("data", (chunk: Buffer) => {
      if (settled) return;
      size += chunk.length;
      if (size > MAX_OUTPUT_BYTES) {
        killChild();
        finish("invalid");
        return;
      }
      chunks.push(chunk);
    });
    child.once("error", (error: NodeJS.ErrnoException) => {
      finish(error.code === "ENOENT" || error.code === "EACCES" ? "missing" : "failed");
    });
    child.once("close", (code) => {
      if (code !== 0) {
        finish("failed");
        return;
      }
      try {
        finish({ json: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
      } catch {
        finish("invalid");
      }
    });
  });
}

/** Bounded, fail-open inspection of local Tailscale Serve port bindings via
 * `tailscale serve status --json`. Returns only occupied numeric ports. */
export async function inspectTailscaleServePorts(
  options: TailscaleServeInspectOptions = {},
): Promise<TailscaleServeStatusResult> {
  const commands = options.commands ?? defaultTailscaleCommands();
  const timeoutMs = Math.min(Math.max(options.timeoutMs ?? DEFAULT_TAILSCALE_SERVE_TIMEOUT_MS, 50), 5_000);
  const deadline = Date.now() + timeoutMs;
  const runner = options.runCommand ?? runTailscaleServeCommand;

  for (const command of commands) {
    if (options.signal?.aborted) return { available: false, reason: "timeout" };
    const remaining = deadline - Date.now();
    if (remaining <= 0) return { available: false, reason: "timeout" };
    const outcome = await runner(command, TAILSCALE_SERVE_STATUS_ARGS, remaining, options.env, options.signal);
    if (outcome === "missing") continue;
    if (typeof outcome === "string") return { available: false, reason: outcome };
    const ports = parseTailscaleServePorts(outcome.json);
    if (!ports) return { available: false, reason: "invalid" };
    return { available: true, ports };
  }
  return { available: false, reason: "missing" };
}
