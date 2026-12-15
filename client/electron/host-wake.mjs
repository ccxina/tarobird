import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { secureVaultStatus } from './cloud-account.mjs';

export const HOST_WAKE_COMMAND = 'desktop_host_wake';
export const HOST_WAKE_ID_RE = /^hub_[0-9a-f]{64}$/;
export const HOST_WAKE_TIMEOUT_MS = 10_000;
export const HOST_WAKE_USER_AGENT = 'TaroBird-Wake/1';
const MAX_URL_BYTES = 2048;
const MAX_TOKEN_BYTES = 2048;
const MAX_VAULT_BYTES = 16 * 1024;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
// Sent in an HTTP header: visible ASCII only, no spaces.
const TOKEN_RE = /^[\x21-\x7e]+$/;
const EPHEMERAL_PARTITION = 'tarobot-host-wake-ephemeral';

const emptySchema = z.strictObject({});
const hostIdSchema = z.string().regex(HOST_WAKE_ID_RE);
const loadSchema = z.strictObject({ hostId: hostIdSchema });
const clearSchema = z.strictObject({ hostId: hostIdSchema });
const wakeSchema = z.strictObject({ hostId: hostIdSchema });
const saveSchema = z.strictObject({
  hostId: hostIdSchema,
  url: z.string(),
  token: z.string().optional(),
  clearToken: z.boolean().optional(),
});
const storedSchema = z.strictObject({
  url: z.string(),
  token: z.string().optional(),
});

function utf8Bytes(value) {
  return Buffer.byteLength(value, 'utf8');
}

export function validateHostWakeId(raw) {
  if (typeof raw !== 'string' || !HOST_WAKE_ID_RE.test(raw)) {
    throw new Error('host_wake_invalid_host');
  }
  return raw;
}

export function validateHostWakeUrl(raw) {
  if (typeof raw !== 'string' || CONTROL_CHAR_RE.test(raw)) throw new Error('host_wake_invalid_url');
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed) || utf8Bytes(trimmed) > MAX_URL_BYTES) {
    throw new Error('host_wake_invalid_url');
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('host_wake_invalid_url');
  }
  if (parsed.protocol !== 'https:' || !parsed.hostname || parsed.username || parsed.password || parsed.hash) {
    throw new Error('host_wake_invalid_url');
  }
  const normalized = parsed.href;
  if (utf8Bytes(normalized) > MAX_URL_BYTES) throw new Error('host_wake_invalid_url');
  return normalized;
}

export function validateHostWakeToken(raw) {
  if (typeof raw !== 'string' || CONTROL_CHAR_RE.test(raw)) throw new Error('host_wake_invalid_token');
  const trimmed = raw.trim();
  if (!trimmed || !TOKEN_RE.test(trimmed) || utf8Bytes(trimmed) > MAX_TOKEN_BYTES) {
    throw new Error('host_wake_invalid_token');
  }
  return trimmed;
}

function checked(schema, value) {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new Error('host_wake_request_invalid');
  return parsed.data;
}

function isRedirectError(error) {
  if (!error || typeof error !== 'object') return false;
  const parts = [error.message, error.code, error.cause?.message, error.cause?.code]
    .filter(value => typeof value === 'string')
    .join(' ')
    .toLowerCase();
  return parts.includes('redirect');
}

/** Per-Host Wake-on-Send encrypted vault and isolated HTTPS POST sender.
 * Renderer code can only trigger a wake by hostId; URLs and tokens stay inside
 * the OS-protected vault and raw tokens are never returned to JavaScript. */
export class DesktopHostWake {
  constructor({ profile, safeStorage, session, fetchImpl, timeoutMs = HOST_WAKE_TIMEOUT_MS, platform = process.platform } = {}) {
    this.store = safeStorage;
    this.platform = platform;
    this.session = session;
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.dir = profile ? path.join(profile, 'host-wake') : undefined;
    this.locks = new Map();
    this.ephemeralSession = undefined;
  }

  /** Same rule as the cloud account vault: on Linux, safeStorage's `basic_text`
   * fallback is effectively plain text, so wake URLs/tokens need a Secret Service. */
  vaultSecure() {
    return secureVaultStatus(this.store, this.platform).secure;
  }

  fileFor(hostId) {
    return path.join(this.dir, `${validateHostWakeId(hostId)}.vault`);
  }

  serialize(hostId, fn) {
    const prev = this.locks.get(hostId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.then(() => undefined, () => undefined);
    this.locks.set(hostId, tail);
    void tail.finally(() => {
      if (this.locks.get(hostId) === tail) this.locks.delete(hostId);
    });
    return next;
  }

  getFetcher() {
    if (this.fetchImpl) return this.fetchImpl;
    if (this.session?.fromPartition) {
      if (!this.ephemeralSession) {
        this.ephemeralSession = this.session.fromPartition(EPHEMERAL_PARTITION, { cache: false });
      }
      if (typeof this.ephemeralSession?.fetch === 'function') {
        return (url, options) => this.ephemeralSession.fetch(url, options);
      }
    }
    return fetch;
  }

  async perform(args, active) {
    const { action, ...input } = args;
    if (action === 'capabilities') {
      checked(emptySchema, input);
      return { available: Boolean(this.dir) };
    }
    if (!this.dir || !active()) throw new Error('host_wake_unavailable');
    try {
      switch (action) {
        case 'load': {
          const { hostId } = checked(loadSchema, input);
          return await this.serialize(hostId, () => this.loadMetadata(hostId));
        }
        case 'save': {
          const parsed = checked(saveSchema, input);
          if (parsed.token !== undefined && parsed.clearToken) throw new Error('host_wake_request_invalid');
          const url = validateHostWakeUrl(parsed.url);
          const token = parsed.token !== undefined ? validateHostWakeToken(parsed.token) : undefined;
          return await this.serialize(parsed.hostId, () => this.save(parsed.hostId, { url, token, clearToken: Boolean(parsed.clearToken) }, active));
        }
        case 'clear': {
          const { hostId } = checked(clearSchema, input);
          return await this.serialize(hostId, () => this.clear(hostId));
        }
        case 'wake': {
          const { hostId } = checked(wakeSchema, input);
          const record = await this.serialize(hostId, () => this.readRecordForWake(hostId));
          if (record.kind === 'vault_unavailable') return { ok: false, kind: 'vault_unavailable' };
          if (record.kind === 'not_configured') return { ok: false, kind: 'not_configured' };
          return await this.sendWake(record.url, record.token);
        }
        default:
          throw new Error('host_wake_request_invalid');
      }
    } catch (error) {
      if (error instanceof Error && [
        'host_wake_request_invalid',
        'host_wake_invalid_host',
        'host_wake_invalid_url',
        'host_wake_invalid_token',
        'host_wake_vault_unavailable',
        'native_document_retired',
      ].includes(error.message)) {
        throw error;
      }
      throw new Error('host_wake_unavailable');
    }
  }

  async readRecord(hostId) {
    let bytes;
    try {
      bytes = await readFile(this.fileFor(hostId));
    } catch (error) {
      if (error?.code === 'ENOENT') return null;
      throw error;
    }
    if (bytes.length > MAX_VAULT_BYTES || !this.vaultSecure()) {
      throw new Error('host_wake_vault_unavailable');
    }
    let decoded;
    try {
      decoded = storedSchema.parse(JSON.parse(this.store.decryptString(bytes)));
    } catch {
      throw new Error('host_wake_vault_unavailable');
    }
    const url = validateHostWakeUrl(decoded.url);
    const token = decoded.token !== undefined ? validateHostWakeToken(decoded.token) : undefined;
    return { url, ...(token ? { token } : {}) };
  }

  async readRecordForWake(hostId) {
    try {
      const saved = await this.readRecord(hostId);
      if (!saved) return { kind: 'not_configured' };
      return { kind: 'ok', url: saved.url, token: saved.token };
    } catch (error) {
      if (error instanceof Error && error.message === 'host_wake_vault_unavailable') {
        return { kind: 'vault_unavailable' };
      }
      throw error;
    }
  }

  async loadMetadata(hostId) {
    const saved = await this.readRecord(hostId);
    if (!saved) return { configured: false, hasToken: false };
    return { configured: true, url: saved.url, hasToken: Boolean(saved.token) };
  }

  async save(hostId, { url, token, clearToken }, active) {
    if (!this.vaultSecure()) throw new Error('host_wake_vault_unavailable');
    let nextToken = token;
    if (nextToken === undefined && !clearToken) {
      const existing = await this.readRecord(hostId).catch(error => {
        if (error instanceof Error && error.message === 'host_wake_vault_unavailable') throw error;
        return null;
      });
      nextToken = existing?.token;
    }
    const payload = nextToken ? { url, token: nextToken } : { url };
    const encrypted = this.store.encryptString(JSON.stringify(payload));
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const target = this.fileFor(hostId);
    const temp = `${target}.${randomUUID()}.tmp`;
    try {
      await writeFile(temp, encrypted, { mode: 0o600, flag: 'wx' });
      if (!active()) throw new Error('native_document_retired');
      await rename(temp, target);
    } finally {
      await rm(temp, { force: true }).catch(() => undefined);
    }
    return { configured: true, url, hasToken: Boolean(nextToken) };
  }

  async clear(hostId) {
    await rm(this.fileFor(hostId), { force: true });
    return null;
  }

  async sendWake(url, token) {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);
    timer.unref?.();
    const headers = {
      'Cache-Control': 'no-store',
      'User-Agent': HOST_WAKE_USER_AGENT,
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    };
    try {
      const fetcher = this.getFetcher();
      const response = await fetcher(url, {
        method: 'POST',
        headers,
        body: '',
        redirect: 'manual',
        credentials: 'omit',
        cache: 'no-store',
        signal: controller.signal,
      });
      await response.body?.cancel?.().catch(() => undefined);
      if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
        return { ok: false, kind: 'redirect' };
      }
      if (response.status >= 200 && response.status < 300) {
        return { ok: true, status: response.status };
      }
      return { ok: false, kind: 'http', status: response.status };
    } catch (error) {
      if (timedOut || error?.name === 'AbortError' || error?.name === 'TimeoutError') {
        return { ok: false, kind: 'timeout' };
      }
      if (isRedirectError(error)) {
        return { ok: false, kind: 'redirect' };
      }
      return { ok: false, kind: 'network' };
    } finally {
      clearTimeout(timer);
    }
  }
}
