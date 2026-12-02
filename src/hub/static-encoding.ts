import type { Stats } from "node:fs";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import { gzip } from "node:zlib";

const compress = promisify(gzip);
const MAX_CACHED_BYTES = 4 * 1024 * 1024;
const MAX_CACHED_FILES = 48;
const MAX_PENDING_COMPRESSIONS = 2;

export function acceptsGzip(header: string | undefined): boolean {
  const weights = new Map<string, number>();
  for (const entry of header?.split(",") ?? []) {
    const [token, ...parameters] = entry.toLowerCase().split(";");
    const name = token?.trim();
    if (!name) continue;
    const quality = parameters.map(value => value.trim()).find(value => value.startsWith("q="))?.slice(2);
    const weight = quality === undefined ? 1 : /^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.test(quality) ? Number(quality) : 0;
    weights.set(name, weight);
  }
  const gzip = weights.get("gzip") ?? weights.get("*") ?? 0;
  return gzip > 0 && gzip >= (weights.get("identity") ?? 0);
}

export class StaticEncoding {
  private readonly completed = new Map<string, Buffer>();
  private readonly pending = new Map<string, Promise<Buffer | undefined>>();
  private bytes = 0;

  gzip(file: string, metadata: Stats): Promise<Buffer | undefined> {
    const key = JSON.stringify([file, metadata.ino, metadata.size, metadata.mtimeMs, metadata.ctimeMs]);
    const cached = this.completed.get(key);
    if (cached) {
      this.completed.delete(key);
      this.completed.set(key, cached);
      return Promise.resolve(cached);
    }
    const active = this.pending.get(key);
    if (active) return active;
    if (this.pending.size >= MAX_PENDING_COMPRESSIONS) return Promise.resolve(undefined);
    const job = this.encode(file, key, metadata.size).finally(() => this.pending.delete(key));
    this.pending.set(key, job);
    return job;
  }

  private async encode(file: string, key: string, size: number): Promise<Buffer | undefined> {
    const raw = await readFile(file);
    if (raw.length !== size) return undefined;
    const encoded = await compress(raw, { level: 3 }).catch(() => undefined);
    if (!encoded || encoded.length >= raw.length) return undefined;
    this.completed.set(key, encoded);
    this.bytes += encoded.length;
    while (this.bytes > MAX_CACHED_BYTES || this.completed.size > MAX_CACHED_FILES) {
      const entry = this.completed.entries().next().value;
      if (!entry) break;
      this.completed.delete(entry[0]);
      this.bytes -= entry[1].length;
    }
    return encoded;
  }
}
