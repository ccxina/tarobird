import type { Socket } from "node:net";
import type { TLSSocket } from "node:tls";
import { z } from "zod";
import { sourceAddress } from "./sources.js";

export const CONTROL_ALPN = "tarocub-relay-control-v1";
export const SOURCE_CONTROL_ALPN = "tarocub-relay-control-v2";
export const SCREEN_UDP_CONTROL_ALPN = "tarocub-relay-control-v3";
export const POOL_CONTROL_ALPN = "tarocub-relay-control-v4";
export const hasRelaySource = (protocol: string | false | null) =>
  protocol === POOL_CONTROL_ALPN || protocol === SCREEN_UDP_CONTROL_ALPN || protocol === SOURCE_CONTROL_ALPN;
export const hasScreenUdp = (protocol: string | false | null) =>
  protocol === POOL_CONTROL_ALPN || protocol === SCREEN_UDP_CONTROL_ALPN;
export const hasStandbyPool = (protocol: string | false | null) => protocol === POOL_CONTROL_ALPN;
export const DATA_ALPN = "tarocub-relay-data-v1";
export const POOL_DATA_ALPN = "tarocub-relay-pool-v1";
export const RELAY_STANDBY_POOL_MAX = 16;
export const RELAY_STANDBY_IDLE_MS = 300_000;
export const RELAY_OPEN_TIMEOUT_MS = 10_000;
export const RELAY_TCP_KEEPALIVE_MS = 15_000;

export function defaultStandbyPoolSize(capacity: number, override?: number): number {
  const cap = Math.min(RELAY_STANDBY_POOL_MAX, Math.max(0, Math.floor(capacity / 2)));
  if (override !== undefined) return Math.min(cap, Math.max(0, Math.floor(override)));
  return capacity >= 16 ? Math.min(4, Math.floor(capacity / 8)) : 0;
}

/** Disable Nagle delays and enable OS TCP keep-alive so NAT routers do not
 * silently expire long-lived control, standby or chat connections. */
export function tuneRelaySocket(socket: Socket, keepAliveMs = RELAY_TCP_KEEPALIVE_MS): void {
  if (socket.destroyed) return;
  try { socket.setNoDelay?.(true); } catch { /* mock or closed */ }
  try { socket.setKeepAlive?.(true, keepAliveMs); } catch { /* mock or closed */ }
}

/** Bounded token bucket for authenticated control-channel replacement.
 * A competing connection may replace only an incumbent that fails a fresh ping. */
export class ControlTakeoverLimiter {
  private probe?: { incumbent: TLSSocket; healthy: () => void };
  private tokens: number;
  private updatedAt: number;
  constructor(
    private readonly capacity = 4,
    private readonly refillMs = 2_000,
    private readonly now: () => number = Date.now,
  ) {
    this.tokens = capacity;
    this.updatedAt = now();
  }
  confirmPong(socket: TLSSocket): void {
    if (this.probe?.incumbent === socket) this.probe.healthy();
  }

  /** One pending replacement per Host. All supported control versions understand ping. */
  async mayReplace(incumbent: TLSSocket, candidate: TLSSocket, onLimited: () => void): Promise<boolean> {
    if (this.probe || !this.allow()) {
      onLimited();
      return false;
    }
    return new Promise(resolve => {
      const finish = (replace: boolean) => {
        clearTimeout(timer);
        incumbent.off("close", gone);
        candidate.off("close", cancel);
        this.probe = undefined;
        resolve(replace);
      };
      const gone = () => finish(true);
      const cancel = () => finish(false);
      const timer = setTimeout(gone, 2_000);
      timer.unref();
      this.probe = { incumbent, healthy: cancel };
      incumbent.once("close", gone);
      candidate.once("close", cancel);
      sendFrame(incumbent, { type: "ping" });
    });
  }

  allow(): boolean {
    const current = this.now();
    const elapsed = Math.max(0, current - this.updatedAt);
    this.tokens = Math.min(this.capacity, this.tokens + elapsed / this.refillMs);
    this.updatedAt = current;
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }
}

const optionalSource = z.string().max(45).refine((value) => { try { sourceAddress(value); return true; } catch { return false; } }).optional();
export const udpPeerSchema = z.object({ username: z.string().regex(/^[A-Za-z0-9_-]{24}$/), credential: z.string().regex(/^[A-Za-z0-9_-]{32}$/) }).strict();
const udpId = z.string().uuid();
export const relayFrameSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("ready") }).strict(),
  z.object({ type: z.literal("pool-ready"), maxIdle: z.number().int().min(0).max(RELAY_STANDBY_POOL_MAX) }).strict(),
  z.object({ type: z.literal("screen-udp-ready"), address: z.ipv4(), port: z.number().int().min(1).max(65535) }).strict(),
  z.object({ type: z.literal("screen-udp-allocate"), id: udpId, sender: udpPeerSchema, viewer: udpPeerSchema }).strict(),
  z.object({ type: z.literal("screen-udp-reply"), id: udpId, accepted: z.boolean() }).strict(),
  z.object({ type: z.literal("screen-udp-keep"), id: udpId }).strict(),
  z.object({ type: z.literal("screen-udp-release"), id: udpId }).strict(),
  z.object({ type: z.literal("ping") }).strict(),
  z.object({ type: z.literal("pong") }).strict(),
  z.object({ type: z.literal("open"), id: z.string().uuid(), token: z.string().regex(/^[A-Za-z0-9_-]{43}$/), source: optionalSource }).strict(),
]);
export const dataHelloSchema = z.object({ id: z.string().uuid(), token: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }).strict();
export const poolClaimSchema = z.object({ type: z.literal("claim"), source: optionalSource }).strict();
export type RelayFrame = z.infer<typeof relayFrameSchema>;
export function sendFrame(socket: TLSSocket, frame: RelayFrame): void { if (!socket.destroyed) socket.write(JSON.stringify(frame) + "\n"); }
export function readFrames(socket: TLSSocket, receive: (frame: RelayFrame) => void): void {
  let buffer = "";
  socket.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    for (;;) {
      const end = buffer.indexOf("\n"); if (end < 0) { if (buffer.length > 8192) socket.destroy(); break; }
      if (end > 8192) { socket.destroy(); return; }
      const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
      try { receive(relayFrameSchema.parse(JSON.parse(line))); } catch { socket.destroy(); return; }
    }
  });
}
// Inspect only ClientHello SNI. All bytes, including this hello, are forwarded
// unchanged; the relay has neither the Hub certificate key nor TLS plaintext.
// A completed hello without SNI returns "" only for a dedicated IP endpoint.
// undefined always means more bytes are required, never a routing decision.
/** Incremental, bounded ClientHello reader. Each TLS record is copied once,
 * even when a peer sends the header one byte at a time. */
export class ClientHelloReader {
  private readonly wire = Buffer.allocUnsafe(40_000);
  private readonly hello = Buffer.allocUnsafe(32_772);
  private wireLength = 0;
  private offset = 0;
  private helloLength = 0;
  private expectedLength?: number;
  private name?: string;

  constructor(private readonly allowNoServerName = false) {}

  push(chunk: Buffer): string | undefined {
    if (this.wireLength + chunk.length > this.wire.length) throw new Error("tls_hello_too_large");
    chunk.copy(this.wire, this.wireLength); this.wireLength += chunk.length;
    if (this.name !== undefined) return this.name;
    while (this.offset + 5 <= this.wireLength) {
      if (this.wire[this.offset] !== 22) throw new Error("tls_client_hello_required");
      const size = this.wire.readUInt16BE(this.offset + 3);
      // Handshake records must not be empty (RFC 8446 5.1).
      if (size === 0) throw new Error("empty_tls_handshake_record");
      if (size > 18_432) throw new Error("tls_record_too_large");
      if (this.offset + 5 + size > this.wireLength) return;
      // A record can also contain later handshake messages. Keep only the
      // first ClientHello, while forwarding every original wire byte intact.
      const payload = this.wire.subarray(this.offset + 5, this.offset + 5 + size);
      let consumed = 0;
      if (this.helloLength < 4) {
        consumed = Math.min(4 - this.helloLength, payload.length);
        payload.copy(this.hello, this.helloLength, 0, consumed); this.helloLength += consumed;
        if (this.helloLength === 4) {
          if (this.hello[0] !== 1) throw new Error("tls_client_hello_required");
          this.expectedLength = this.hello.readUIntBE(1, 3) + 4;
          if (this.expectedLength > this.hello.length) throw new Error("tls_hello_too_large");
        }
      }
      if (this.expectedLength !== undefined) {
        const count = Math.min(this.expectedLength - this.helloLength, payload.length - consumed);
        payload.copy(this.hello, this.helloLength, consumed, consumed + count); this.helloLength += count;
      }
      this.offset += 5 + size;
      if (this.expectedLength !== undefined && this.helloLength === this.expectedLength) {
        this.name = parseHelloName(this.hello.subarray(0, this.helloLength), this.allowNoServerName);
        return this.name;
      }
    }
    return undefined;
  }

  /** Includes TLS bytes coalesced after ClientHello in the same TCP chunk. */
  bytes(): Buffer { return this.wire.subarray(0, this.wireLength); }
}

export function clientHelloName(wire: Buffer, allowNoServerName = false): string | undefined {
  return new ClientHelloReader(allowNoServerName).push(wire);
}

function parseHelloName(hello: Buffer, allowNoServerName: boolean): string {
  const body = hello.subarray(4); let i = 34;
  const need = (n: number) => { if (i + n > body.length) throw new Error("invalid_client_hello"); };
  need(1); const session = body[i++]!; need(session); i += session;
  need(2); const ciphers = body.readUInt16BE(i); i += 2; need(ciphers); i += ciphers;
  need(1); const compression = body[i++]!; need(compression); i += compression;
  if (i === body.length && allowNoServerName) return "";
  need(2); const extensions = body.readUInt16BE(i); i += 2; need(extensions); const end = i + extensions;
  let serverName: string | undefined;
  let seenNames = false;
  while (i + 4 <= end) {
    const type = body.readUInt16BE(i); const size = body.readUInt16BE(i + 2); i += 4;
    if (i + size > end) throw new Error("invalid_tls_extension");
    if (type === 0) {
      if (seenNames || size < 5 || body.readUInt16BE(i) !== size - 2) throw new Error("invalid_server_name");
      seenNames = true;
      let j = i + 2;
      while (j < i + size) {
        if (j + 3 > i + size) throw new Error("invalid_server_name");
        const kind = body[j++], n = body.readUInt16BE(j); j += 2;
        if (!n || j + n > i + size) throw new Error("invalid_server_name");
        if (kind === 0) {
          // latin1 preserves high bits so invalid wire bytes cannot alias ASCII DNS names.
          const name = body.subarray(j, j + n).toString("latin1");
          if (serverName !== undefined || !/^[a-zA-Z0-9](?:[a-zA-Z0-9.-]{0,251}[a-zA-Z0-9])?$/.test(name)) {
            throw new Error("invalid_server_name");
          }
          serverName = name.toLowerCase();
        }
        j += n;
      }
      if (!serverName) throw new Error("server_name_required");
    }
    i += size;
  }
  if (i !== end || end !== body.length) throw new Error("invalid_tls_extension");
  if (serverName !== undefined) return serverName;
  if (allowNoServerName) return "";
  throw new Error("server_name_required");
}
