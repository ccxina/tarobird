import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { lstat, mkdir, open, readFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { JsonStore } from "../state/json-store.js";
import { withFileMutex } from "../state/file-mutex.js";
import { readProcessEpoch, type ProcessEpoch } from "../state/process-epoch.js";
import { asrInstallSchema, asrJobSchema, asrPhaseSchema, asrStateSchema, type AsrInstall, type AsrJob, type AsrState } from "../client-protocol/asr-setup.js";

const active = new Map<string, { controller: AbortController; work: Promise<void>; owner: QwenAsrSetup }>();
const storedJobSchema = asrJobSchema.extend({ processEpoch: z.object({ bootId: z.string().max(100).optional(), processBirth: z.string().max(100).optional(), machineId: z.string().max(100).optional() }).optional() });
type StoredJob = z.infer<typeof storedJobSchema>;
const jobAlive = async (job: StoredJob | undefined) => {
  if (!job || job.status !== 'running' || Date.now() - job.startedAt > 3_660_000) return false;
  try { process.kill(job.pid, 0); } catch { return false; }
  if (job.processEpoch) {
    const current: ProcessEpoch = await readProcessEpoch(job.pid).catch(() => ({}));
    for (const key of ['bootId', 'processBirth', 'machineId'] as const) {
      if (job.processEpoch[key] && current[key] && job.processEpoch[key] !== current[key]) return false;
    }
  }
  return true;
};
const safeError = (value: string) => /^[a-z0-9_]{1,100}$/.test(value) ? value : "installation_failed";
const packageRoot = () => path.resolve(path.dirname(fileURLToPath(import.meta.url)), import.meta.url.includes('/dist/src/') ? '../../..' : '../..');
export class AsrSetupError extends Error {
  constructor(readonly code: string, readonly status: number) { super(code); }
}
export type AsrExecutor = (args: string[], signal: AbortSignal, phase?: (phase: AsrJob['phase']) => void, authorize?: () => Promise<void>, spawned?: (pid: number) => void) => Promise<string>;
export type QwenAsrSetupOptions = {
  platform?: NodeJS.Platform;
  spawnFn?: typeof spawn;
  probeLocal?: (port: number, route: "status" | "health") => Promise<unknown>;
};

const SUPPORTED_STATUS_CACHE_TTL_MS = 3_000;
const UNSUPPORTED_STATUS_CACHE_TTL_MS = 30_000;
const REQUIRED_MODEL_FILES = ['tokenizer_config.json', 'vocab.json', 'merges.txt', 'preprocessor_config.json'] as const;

/** Mirrors `scripts/qwen-asr-install.py:safe()` — rejects non-absolute paths,
 * control chars, any symlink in the path or its ancestors, and non-file/dir nodes. */
async function assertSafePath(targetPath: string): Promise<void> {
  if (!path.isAbsolute(targetPath) || /[\n\r\0]/.test(targetPath)) {
    throw new AsrSetupError('invalid_path', 400);
  }
  let current = targetPath;
  while (true) {
    try {
      const info = await lstat(current);
      if (info.isSymbolicLink()) throw new AsrSetupError('unsafe_symlink', 400);
    } catch (error) {
      if (error instanceof AsrSetupError) throw error;
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  try {
    const info = await lstat(targetPath);
    if (!info.isDirectory() && !info.isFile()) throw new AsrSetupError('unsafe_file', 400);
  } catch (error) {
    if (error instanceof AsrSetupError) throw error;
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
  }
}

async function isRegularFile(filePath: string, nonEmpty = false): Promise<boolean> {
  try {
    const info = await lstat(filePath);
    return !info.isSymbolicLink() && info.isFile() && (!nonEmpty || info.size > 0);
  } catch {
    return false;
  }
}

async function readLocalInstallationConfig(target: string): Promise<{ modelPath?: string; installationId?: string; port?: number; service?: boolean }> {
  await assertSafePath(target);
  const file = path.join(target, 'installation.json');
  await assertSafePath(file);
  let info;
  try {
    info = await lstat(file);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return {};
    throw error;
  }
  if (info.isSymbolicLink()) throw new AsrSetupError('unsafe_symlink', 400);
  if (!info.isFile() || info.size > 65536) throw new AsrSetupError('invalid_configuration', 400);
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(file, 'utf8'));
  } catch {
    throw new AsrSetupError('invalid_configuration', 400);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new AsrSetupError('invalid_configuration', 400);
  }
  const record = parsed as Record<string, unknown>;
  if (Object.keys(record).length === 0) return {};
  if (record.format !== 1 || typeof record.modelPath !== 'string' || typeof record.installationId !== 'string'
    || typeof record.port !== 'number' || !Number.isInteger(record.port) || record.port < 1024 || record.port > 65535) {
    throw new AsrSetupError('invalid_configuration', 400);
  }
  return {
    modelPath: record.modelPath,
    installationId: record.installationId,
    port: record.port,
    service: Boolean(record.service),
  };
}

async function isModelPresent(modelDir: string): Promise<boolean> {
  try {
    await assertSafePath(modelDir);
    const configPath = path.join(modelDir, 'config.json');
    if (!await isRegularFile(configPath, true)) return false;
    const config = JSON.parse(await readFile(configPath, 'utf8')) as { model_type?: unknown };
    if (config.model_type !== 'qwen3_asr') return false;
    for (const name of REQUIRED_MODEL_FILES) {
      if (!await isRegularFile(path.join(modelDir, name), true)) return false;
    }
    let weights = [path.join(modelDir, 'model.safetensors')];
    const indexFile = path.join(modelDir, 'model.safetensors.index.json');
    if (await isRegularFile(indexFile)) {
      const index = JSON.parse(await readFile(indexFile, 'utf8')) as { weight_map?: Record<string, unknown> };
      const names = [...new Set(Object.values(index.weight_map ?? {}).filter((value): value is string => typeof value === 'string'))];
      if (!names.length || names.some(name => path.basename(name) !== name)) return false;
      weights = names.map(name => path.join(modelDir, name));
    }
    const openFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
    for (const weight of weights) {
      const info = await lstat(weight);
      if (info.isSymbolicLink() || !info.isFile() || info.size < 8) return false;
      const handle = await open(weight, openFlags);
      try {
        const lenBuf = Buffer.alloc(8);
        const lenRead = await handle.read(lenBuf, 0, 8, 0);
        if (lenRead.bytesRead < 8) return false;
        const headerLen = Number(lenBuf.readBigUInt64LE(0));
        if (!Number.isSafeInteger(headerLen) || headerLen <= 0 || headerLen > 16 * 1024 * 1024 || headerLen + 8 > info.size) return false;
        const headerBuf = Buffer.alloc(headerLen);
        const headerRead = await handle.read(headerBuf, 0, headerLen, 8);
        if (headerRead.bytesRead < headerLen) return false;
        const header = JSON.parse(headerBuf.toString('utf8')) as Record<string, { data_offsets?: [number, number] }>;
        let maxOffset = -1;
        for (const [key, value] of Object.entries(header)) {
          if (key === '__metadata__') continue;
          const end = value?.data_offsets?.[1];
          if (typeof end !== 'number' || !Number.isFinite(end)) return false;
          if (end > maxOffset) maxOffset = end;
        }
        if (maxOffset < 0 || maxOffset + 8 + headerLen !== info.size) return false;
      } finally {
        await handle.close();
      }
    }
    return true;
  } catch {
    return false;
  }
}

function probeLocalAsrHttp(port: number, route: "status" | "health"): Promise<unknown> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: unknown) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: `/${route}`,
      method: 'GET',
      timeout: 2000,
    }, (res) => {
      if ((res.statusCode ?? 0) < 200 || (res.statusCode ?? 0) >= 300) {
        res.resume();
        finish(null);
        return;
      }
      const chunks: Buffer[] = [];
      let bytes = 0;
      res.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > 32768) {
          req.destroy();
          finish(null);
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        const text = Buffer.concat(chunks, bytes).toString('utf8');
        if (route === 'status') {
          try { finish(JSON.parse(text)); } catch { finish(null); }
        } else {
          finish(text.trim());
        }
      });
      res.on('error', () => finish(null));
    });
    req.on('timeout', () => { req.destroy(); finish(null); });
    req.on('error', () => finish(null));
    req.end();
  });
}

/** Shared account-level integration. Hub and CLI run the same packaged installer.
 * The Python installer also holds an OS file lock, including direct Bash callers. */
export class QwenAsrSetup {
  private readonly file: string;
  private readonly records: JsonStore<{ jobs: StoredJob[] }>;
  private readonly execute: AsrExecutor;
  private readonly customExecute: boolean;
  private readonly platform: NodeJS.Platform;
  private readonly spawnFn: typeof spawn;
  private readonly probeLocal: (port: number, route: "status" | "health") => Promise<unknown>;
  private cached?: { at: number; value: AsrState };
  private reading?: Promise<AsrState>;
  constructor(readonly home = os.homedir(), execute?: AsrExecutor, options?: QwenAsrSetupOptions) {
    this.file = path.join(home, '.tarobot', 'asr-setup.json');
    this.records = new JsonStore(this.file, value => z.object({ jobs: z.array(storedJobSchema).max(64) }).parse(value));
    this.customExecute = execute !== undefined;
    this.platform = options?.platform ?? process.platform;
    this.spawnFn = options?.spawnFn ?? spawn;
    this.probeLocal = options?.probeLocal ?? probeLocalAsrHttp;
    this.execute = execute ?? ((args, signal, phase, authorize, spawned) => this.run(args, signal, phase, authorize, spawned));
  }
  private async readUnsupportedPlatformStatus(): Promise<AsrState> {
    const target = path.join(this.home, '.tarobot', 'integrations', 'qwen3-asr');
    const record = await readLocalInstallationConfig(target);
    const modelDir = process.env.ASR_MODEL_PATH || record.modelPath || path.join(target, 'models', 'Qwen3-ASR-0.6B');
    const port = record.port ?? 8412;
    const live = await this.probeLocal(port, 'status');
    const liveObj = live && typeof live === 'object' && !Array.isArray(live) ? live as Record<string, unknown> : null;
    const trusted = liveObj?.service === 'tarobot-qwen3-asr' && liveObj?.format === 1;
    const matching = trusted && Boolean(record.installationId) && liveObj?.installationId === record.installationId;
    const running = trusted || await this.probeLocal(port, 'health') === 'ok';
    const [installed, pythonPresent, modelPresent] = await Promise.all([
      isRegularFile(path.join(target, 'server.py')),
      isRegularFile(path.join(target, this.platform === 'win32' ? '.venv/Scripts/python.exe' : '.venv/bin/python')),
      isModelPresent(modelDir),
    ]);
    return asrStateSchema.parse({
      platform: this.platform,
      supported: false,
      installed,
      pythonPresent,
      modelPresent,
      running,
      managed: Boolean(matching && record.service),
      legacyService: running && !matching,
      activeRequests: trusted && typeof liveObj?.activeRequests === 'number' ? liveObj.activeRequests : null,
      watchdog: trusted && liveObj?.watchdog ? liveObj.watchdog : null,
      autostart: record.service ? 'login' : 'disabled',
    });
  }
  private async run(args: string[], signal: AbortSignal, onPhase?: (phase: AsrJob['phase']) => void, authorize?: () => Promise<void>, spawned?: (pid: number) => void): Promise<string> {
    const script = path.join(packageRoot(), 'scripts/install-qwen-asr.sh');
    const status = args.includes('--status');
    const logDir = path.join(this.home, '.tarobot');
    if (!status) await mkdir(logDir, { recursive: true, mode: 0o700 });
    // Bounded public output; verbose package-manager output stays in a private local log.
    const log = status ? undefined : await open(path.join(logDir, 'asr-install.log'), constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, 0o600);
    let logWrites = Promise.resolve(), logBytes = 0;
    try {
      await authorize?.();
      signal.throwIfAborted();
      return await new Promise<string>((resolve, reject) => {
        let output = '', failure = '', settled = false;
        const pending: Record<string, string> = { stdout: '', stderr: '' };
        let escalation: ReturnType<typeof setTimeout> | undefined;
        const executable = this.platform === 'win32' ? (process.env.PYTHON_BIN || 'python') : 'bash';
        const argv = this.platform === 'win32' ? [path.join(packageRoot(), 'scripts/qwen-asr-install.py'), ...args] : [script, ...args];
        const child = this.spawnFn(executable, argv, { env: { ...process.env, HOME: this.home }, detached: this.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
        if (child.pid) spawned?.(child.pid);
        const kill = () => {
          try { if (child.pid && this.platform !== 'win32') process.kill(-child.pid, 'SIGTERM'); else child.kill(); } catch {}
          escalation ??= setTimeout(() => { try { if (child.pid && this.platform !== 'win32') process.kill(-child.pid, 'SIGKILL'); else child.kill('SIGKILL'); } catch {} }, 10_000);
          escalation.unref();
        };
        const timer = setTimeout(kill, status ? 10_000 : 3_600_000); timer.unref();
        const abort = () => kill(); signal.addEventListener('abort', abort, { once: true }); if (signal.aborted) abort();
        const consume = (stream: string, chunk: Buffer) => {
          if (log && logBytes < 16 * 1024 * 1024) { const bytes = chunk.subarray(0, 16 * 1024 * 1024 - logBytes); logBytes += bytes.length; logWrites = logWrites.then(async () => { await log.write(bytes); }).catch(() => undefined); }
          if (status) { output += chunk.toString(); if (output.length > 64 * 1024) { output = output.slice(0, 65536); failure = 'status_too_large'; kill(); } }
          pending[stream] = (pending[stream] + chunk.toString()).slice(-32768);
          const lines = pending[stream]!.split(/\r?\n/); pending[stream] = lines.pop() ?? '';
          for (const line of lines) {
            if (line.startsWith('TAROBOT_ASR_PHASE=')) { const phase = asrPhaseSchema.safeParse(line.slice(18)); if (phase.success) onPhase?.(phase.data); }
            if (line.startsWith('TAROBOT_ASR_ERROR=')) failure = safeError(line.slice(18));
          }
        };
        child.stdout.on('data', chunk => consume('stdout', chunk)); if (!status) child.stderr.on('data', chunk => consume('stderr', chunk)); else child.stderr.resume();
        const finish = (code: number | null, error?: Error) => {
          if (settled) return; settled = true; clearTimeout(timer); clearTimeout(escalation); signal.removeEventListener('abort', abort);
          if (signal.aborted) reject(new Error('installation_interrupted'));
          else if (error || code !== 0) reject(new Error(failure || 'installation_failed'));
          else resolve(output);
        };
        child.once('error', error => finish(null, error)); child.once('close', code => finish(code));
      });
    } finally { await logWrites; await log?.close(); }
  }
  async status(requestId?: string, options?: { force?: boolean }): Promise<AsrState> {
    let state: AsrState;
    try {
      const ttl = this.cached?.value.supported === false ? UNSUPPORTED_STATUS_CACHE_TTL_MS : SUPPORTED_STATUS_CACHE_TTL_MS;
      if (!options?.force && this.cached && Date.now() - this.cached.at < ttl) state = this.cached.value;
      else {
        if (options?.force) this.cached = undefined;
        // On unsupported platforms (notably Windows), read local state and probe
        // loopback directly in Node instead of spawning python --status.
        const load = !this.customExecute && !['darwin', 'linux'].includes(this.platform)
          ? () => this.readUnsupportedPlatformStatus()
          : () => this.execute(['--status'], AbortSignal.timeout(10_000)).then(value => asrStateSchema.parse(JSON.parse(value)));
        this.reading ??= load().finally(() => { this.reading = undefined; });
        state = await this.reading; this.cached = { at: Date.now(), value: state };
      }
    }
    catch (error) {
      const code = error instanceof AsrSetupError
        ? safeError(error.code)
        : (error instanceof Error && ['invalid_configuration', 'unsafe_symlink', 'invalid_path', 'unsafe_file'].includes(error.message)
          ? error.message
          : 'status_unavailable');
      state = { platform: this.platform, supported: this.platform === 'darwin' || this.platform === 'linux', installed: false,
        pythonPresent: false, modelPresent: false, running: false, managed: false, legacyService: false, activeRequests: null, watchdog: null,
        autostart: 'disabled', error: code };
    }
    const jobs = (await this.records.read({ jobs: [] })).jobs; let job = requestId ? jobs.find(value => value.requestId === requestId) : jobs.at(-1);
    if (job?.status === 'running' && !active.has(this.file)) {
      if (!await jobAlive(job)) job = { ...job, status: 'interrupted', error: 'installation_interrupted' };
    }
    return { ...state, job: job ? asrJobSchema.parse(job) : null };
  }
  async start(raw: AsrInstall, admitted: () => Promise<void> = async () => {}, authorize?: () => Promise<void>): Promise<AsrJob> {
    const command = asrInstallSchema.parse(raw);
    if (!['darwin', 'linux'].includes(this.platform)) throw new AsrSetupError('platform_unsupported', 400);
    return withFileMutex(this.file, async () => {
      const jobs = (await this.records.read({ jobs: [] })).jobs;
      const previous = jobs.find(job => job.requestId === command.requestId);
      if (previous) { if (previous.model !== command.model || previous.service !== command.service) throw new AsrSetupError('installation_request_conflict', 409); return asrJobSchema.parse(previous); }
      if (active.has(this.file) || await jobAlive(jobs.at(-1))) return asrJobSchema.parse(jobs.at(-1)!);
      await admitted();
      const job: StoredJob = { ...command, status: 'running', phase: 'checking', startedAt: Date.now(), pid: process.pid, processEpoch: await readProcessEpoch(process.pid).catch(() => ({})) };
      await this.records.write({ jobs: [...jobs, job].slice(-64) });
      const controller = new AbortController();
      const save = async (change: Partial<StoredJob>) => withFileMutex(this.file, async () => {
        const current = (await this.records.read({ jobs: [] })).jobs;
        await this.records.write({ jobs: current.map(value => value.requestId === job.requestId ? { ...value, ...change } : value) });
      });
      // Start outside this admission lock; never hold a Hub DB queue during pip/model downloads.
      const work = Promise.resolve().then(async () => {
        let phases = Promise.resolve();
        try {
          await this.execute([...(command.model ? ['--with-model'] : []), ...(command.service ? ['--as-service'] : [])], controller.signal,
            phase => { phases = phases.then(() => save({ phase })); }, authorize,
            pid => { phases = phases.then(async () => save({ pid, processEpoch: await readProcessEpoch(pid).catch(() => ({})) })); });
          await phases; await save({ status: 'completed', phase: 'completed', finishedAt: Date.now() });
        } catch (error) {
          await phases.catch(() => undefined);
          await save({ status: controller.signal.aborted ? 'interrupted' : 'failed', error: safeError(error instanceof Error ? error.message : ''), finishedAt: Date.now() });
        } finally { this.cached = undefined; active.delete(this.file); }
      });
      active.set(this.file, { controller, work, owner: this }); void work.catch(() => undefined);
      return asrJobSchema.parse(job);
    });
  }
  async close(): Promise<void> { const job = active.get(this.file); if (job?.owner === this) { job.controller.abort(); await job.work; } }
  async wait(): Promise<void> { await active.get(this.file)?.work; }
}
