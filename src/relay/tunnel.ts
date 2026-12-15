import { randomBytes, randomUUID } from "node:crypto";
import { connect as tcpConnect, type Socket } from "node:net";
import { connect as tlsConnect, type ConnectionOptions, type TLSSocket } from "node:tls";
import { isLoopback } from "../hub/network.js";
import { CONTROL_ALPN, SOURCE_CONTROL_ALPN, SCREEN_UDP_CONTROL_ALPN, POOL_CONTROL_ALPN, DATA_ALPN, POOL_DATA_ALPN, RELAY_STANDBY_IDLE_MS, hasRelaySource, hasScreenUdp, hasStandbyPool, poolClaimSchema, readFrames, sendFrame, tuneRelaySocket } from "./protocol.js";
import { coupleSockets } from "./socket-lifecycle.js";

import type { ScreenUdpRelayMode } from "../client-protocol/screen-metrics.js";
import type { ScreenRelayPeer } from "./screen-udp.js";

export type ScreenUdpLease = { address: string; port: number; sender: ScreenRelayPeer; viewer: ScreenRelayPeer; close: () => void; isAlive?: () => boolean; selection?: { relayId: string; mode: ScreenUdpRelayMode } };

export interface RelayTunnelOptions {
  host: string; port: number; servername: string; tls: Pick<ConnectionOptions, "ca" | "cert" | "key">;
  targetHost: string; targetPort: number; onStatus?: (online: boolean) => void; onWarning?: (code: string) => void;
  onSource?: (socket: Socket, source?: string) => void;
}
export class RelayTunnel {
  private control?: TLSSocket;
  /** All live sockets owned by this tunnel (control, standby pool, and active data pairs). */
  private sockets = new Set<Socket>();
  /** Pre-warmed standby sockets bound to the active control connection. */
  private idlePool = new Set<TLSSocket>();
  /** Already-paired data sockets (preserved across unexpected control reconnects). */
  private activeData = new Set<Socket>();
  private timer?: ReturnType<typeof setTimeout>;
  private heartbeat?: ReturnType<typeof setInterval>;
  private standbyTimer?: ReturnType<typeof setTimeout>;
  private standbyTarget = 0;
  private standbyOpening = 0;
  private standbyFailures = 0;
  private stopped = true;
  private attempt = 0;
  private connected = false;
  private lastPong = 0;
  private udpEndpoint?: { address: string; port: number };
  private advertisedScreenUdp = false;
  private udpRequests = new Map<string, (accepted: boolean) => void>();
  private udpLeases = new Set<() => void>();
  constructor(readonly options: RelayTunnelOptions) {
    if (!isLoopback(options.targetHost)) throw new Error("relay_target_must_be_loopback");
    if (!options.servername || !options.tls.ca || !options.tls.cert || !options.tls.key) throw new Error("mutual_tls_configuration_required");
  }
  get screenUdpEndpoint() { return this.udpEndpoint; }
  get hasAdvertisedScreenUdp(): boolean { return this.advertisedScreenUdp; }
  get standbyCount(): number { return this.idlePool.size; }
  async screenUdpLease(): Promise<ScreenUdpLease | undefined> {
    const socket = this.control, endpoint = this.udpEndpoint;
    if (!socket || socket.destroyed || !endpoint || this.udpRequests.size + this.udpLeases.size >= 4) return;
    const generate = () => ({ username: randomBytes(18).toString("base64url"), credential: randomBytes(24).toString("base64url") });
    const id = randomUUID(), sender = generate(), viewer = generate();
    const accepted = await new Promise<boolean>(resolve => {
      const finish = (value: boolean) => { clearTimeout(timer); this.udpRequests.delete(id); resolve(value); };
      const timer = setTimeout(() => finish(false), 2000);
      timer.unref();
      this.udpRequests.set(id, finish);
      sendFrame(socket, { type: "screen-udp-allocate", id, sender, viewer });
    });
    if (!accepted || this.control !== socket || socket.destroyed) {
      if (!socket.destroyed) sendFrame(socket, { type: "screen-udp-release", id });
      return;
    }
    const keep = setInterval(() => sendFrame(socket, { type: "screen-udp-keep", id }), 25_000);
    keep.unref();
    let active = true;
    const close = () => {
      active = false;
      if (!this.udpLeases.delete(close)) return;
      clearInterval(keep);
      sendFrame(socket, { type: "screen-udp-release", id });
    };
    this.udpLeases.add(close);
    return { ...endpoint, sender, viewer, close, isAlive: () => active };
  }
  get online(): boolean { return this.connected; }
  start(): void { if (!this.stopped) return; this.stopped = false; this.connect(); }
  private setStatus(online: boolean): void { if (this.connected === online) return; this.connected = online; this.options.onStatus?.(online); }
  private socket(protocol: string | string[], kind: "control" | "data" = "data", onError?: () => void): TLSSocket {
    const socket = tlsConnect({ ...this.options.tls, host: this.options.host, port: this.options.port, servername: this.options.servername, minVersion: "TLSv1.3", rejectUnauthorized: true, ALPNProtocols: typeof protocol === "string" ? [protocol] : protocol });
    this.sockets.add(socket);
    tuneRelaySocket(socket);
    socket.on("timeout", () => socket.destroy());
    socket.setTimeout(15_000);
    socket.on("error", () => {
      if (onError) onError();
      else if (kind === "control") this.options.onWarning?.("relay_connection_failed");
    });
    socket.once("close", () => this.sockets.delete(socket));
    return socket;
  }
  private clearStandby(): void {
    if (this.standbyTimer) { clearTimeout(this.standbyTimer); this.standbyTimer = undefined; }
    this.standbyTarget = 0;
    this.standbyFailures = 0;
    for (const standby of [...this.idlePool]) standby.destroy();
    this.idlePool.clear();
  }
  private scheduleStandbyRefill(delayMs: number): void {
    if (this.stopped || !this.connected || this.standbyTarget <= 0 || this.standbyTimer) return;
    this.standbyTimer = setTimeout(() => {
      this.standbyTimer = undefined;
      this.fillStandbyPool();
    }, delayMs);
    this.standbyTimer.unref();
  }
  private fillStandbyPool(): void {
    const owner = this.control;
    if (this.stopped || !this.connected || !owner || owner.destroyed || this.standbyTarget <= 0) return;
    while (this.idlePool.size + this.standbyOpening < this.standbyTarget && this.sockets.size < 256) {
      this.openStandby(owner);
    }
  }
  private openStandby(owner: TLSSocket): void {
    this.standbyOpening++;
    let opening = true;
    let claimed = false;
    let connectedAt = 0;
    const finishOpening = () => {
      if (!opening) return;
      opening = false;
      this.standbyOpening--;
    };
    const remote = this.socket(POOL_DATA_ALPN, "data", () => {
      if (!claimed && this.control === owner) this.options.onWarning?.("relay_data_connection_failed");
    });
    remote.once("secureConnect", () => {
      finishOpening();
      if (this.stopped || this.control !== owner || remote.alpnProtocol !== POOL_DATA_ALPN) { remote.destroy(); return; }
      connectedAt = Date.now();
      tuneRelaySocket(remote);
      remote.setTimeout(RELAY_STANDBY_IDLE_MS);
      this.idlePool.add(remote);
      let buffer = Buffer.alloc(0);
      const onClaim = (chunk: Buffer) => {
        buffer = Buffer.concat([buffer, chunk]);
        const end = buffer.indexOf(10);
        if (end < 0) { if (buffer.length > 1024) remote.destroy(); return; }
        if (end > 1024) { remote.destroy(); return; }
        try {
          const claim = poolClaimSchema.parse(JSON.parse(buffer.subarray(0, end).toString("utf8")));
          if (hasRelaySource(owner.alpnProtocol) && claim.source === undefined) { remote.destroy(); return; }
          claimed = true;
          this.standbyFailures = 0;
          this.idlePool.delete(remote);
          this.activeData.add(remote);
          remote.pause();
          remote.off("data", onClaim);
          const initial = buffer.subarray(end + 1);
          this.fillStandbyPool();
          this.attachLocal(remote, claim.source, initial);
        } catch { remote.destroy(); }
      };
      remote.on("data", onClaim);
    });
    remote.once("close", () => {
      const failedBeforeConnect = opening;
      finishOpening();
      this.idlePool.delete(remote);
      const wasActive = this.activeData.delete(remote);
      if (wasActive && !this.stopped && this.connected && this.standbyTarget > 0) {
        this.fillStandbyPool();
        return;
      }
      if (!claimed && !this.stopped && this.connected && this.control === owner && this.standbyTarget > 0) {
        const rejectedQuickly = failedBeforeConnect || connectedAt === 0 || Date.now() - connectedAt < 5_000;
        if (!rejectedQuickly) this.standbyFailures = 0;
        const delay = rejectedQuickly ? Math.min(15_000, 250 * 2 ** Math.min(this.standbyFailures++, 6)) : 100;
        this.scheduleStandbyRefill(delay);
      }
    });
  }
  private attachLocal(remote: TLSSocket, source?: string, initial?: Buffer, writeHeader?: string): void {
    const local = tcpConnect({ host: this.options.targetHost, port: this.options.targetPort });
    this.sockets.add(local);
    this.activeData.add(local);
    tuneRelaySocket(local);
    coupleSockets(local, remote);
    local.on("error", () => remote.destroy());
    local.once("close", () => { this.sockets.delete(local); this.activeData.delete(local); });
    local.on("timeout", () => local.destroy());
    local.setTimeout(10_000);
    local.once("connect", () => {
      if (remote.destroyed || this.stopped) { local.destroy(); remote.destroy(); return; }
      try { this.options.onSource?.(local, source); }
      catch { local.destroy(); remote.destroy(); this.options.onWarning?.("relay_source_registration_failed"); return; }
      local.setTimeout(600_000);
      remote.setTimeout(600_000);
      if (writeHeader) remote.write(writeHeader);
      if (initial && initial.length > 0) local.write(initial);
      local.pipe(remote);
      remote.pipe(local);
      remote.resume();
    });
  }
  private connect(): void {
    if (this.stopped) return;
    const socket = this.socket([POOL_CONTROL_ALPN, SCREEN_UDP_CONTROL_ALPN, SOURCE_CONTROL_ALPN, CONTROL_ALPN], "control");
    this.control = socket;
    socket.once("secureConnect", () => {
      if (!hasRelaySource(socket.alpnProtocol) && socket.alpnProtocol !== CONTROL_ALPN) socket.destroy();
      else {
        tuneRelaySocket(socket);
        if (socket.alpnProtocol === CONTROL_ALPN) this.options.onWarning?.("relay_source_unavailable_upgrade_relay");
      }
    });
    readFrames(socket, (frame) => {
      if (this.control !== socket) { socket.destroy(); return; }
      if (frame.type === "ready") { this.attempt = 0; this.lastPong = Date.now(); this.setStatus(true); socket.setTimeout(0); }
      else if (frame.type === "pool-ready" && this.connected && hasStandbyPool(socket.alpnProtocol)) {
        this.standbyTarget = frame.maxIdle;
        this.standbyFailures = 0;
        this.fillStandbyPool();
      }
      else if (frame.type === "ping") { this.lastPong = Date.now(); sendFrame(socket, { type: "pong" }); }
      else if (frame.type === "pong") this.lastPong = Date.now();
      else if (frame.type === "screen-udp-ready" && this.connected && hasScreenUdp(socket.alpnProtocol)) {
        // A TCP port mapping can expose a different external port. Its
        // control/data path is valid even when this UDP endpoint is unusable.
        this.udpEndpoint = frame.port === this.options.port ? { address: frame.address, port: frame.port } : undefined;
        if (this.udpEndpoint) this.advertisedScreenUdp = true;
      }
      else if (frame.type === "screen-udp-reply" && hasScreenUdp(socket.alpnProtocol)) this.udpRequests.get(frame.id)?.(frame.accepted);
      else if (frame.type === "open" && this.connected) {
        if (hasRelaySource(socket.alpnProtocol) && frame.source === undefined) { socket.destroy(); return; }
        this.openData(frame.id, frame.token, hasRelaySource(socket.alpnProtocol) ? frame.source : undefined);
      }
      else socket.destroy();
    });
    this.heartbeat = setInterval(() => { if (Date.now() - this.lastPong > 45_000) socket.destroy(); else sendFrame(socket, { type: "ping" }); }, 15_000); this.heartbeat.unref();
    socket.once("close", () => {
      if (this.control !== socket) return;
      this.control = undefined;
      this.udpEndpoint = undefined;
      for (const finish of this.udpRequests.values()) finish(false);
      for (const close of this.udpLeases) close();
      if (this.heartbeat) { clearInterval(this.heartbeat); this.heartbeat = undefined; }
      this.clearStandby();
      this.setStatus(false);
      // Preserve already-paired active data streams during unexpected control
      // reconnects so live chats, uploads and downloads are not torn down.
      if (this.stopped) {
        for (const connection of this.sockets) connection.destroy();
      } else {
        this.timer = setTimeout(() => this.connect(), Math.min(15_000, 250 * 2 ** Math.min(this.attempt++, 6)));
        this.timer.unref();
      }
    });
  }
  private openData(id: string, token: string, source?: string): void {
    if (this.sockets.size >= 256) return;
    let paired = false;
    const remote = this.socket(DATA_ALPN, "data", () => {
      if (!paired) this.options.onWarning?.("relay_data_connection_failed");
    });
    remote.once("close", () => {
      if (this.activeData.delete(remote) && !this.stopped && this.connected && this.standbyTarget > 0) {
        this.fillStandbyPool();
      }
    });
    remote.once("secureConnect", () => {
      if (remote.alpnProtocol !== DATA_ALPN || this.stopped) { remote.destroy(); return; }
      paired = true;
      this.activeData.add(remote);
      tuneRelaySocket(remote);
      this.attachLocal(remote, source, undefined, JSON.stringify({ id, token }) + "\n");
    });
  }
  stop(): void {
    this.stopped = true;
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
    if (this.heartbeat) { clearInterval(this.heartbeat); this.heartbeat = undefined; }
    this.clearStandby();
    for (const socket of this.sockets) socket.destroy();
    this.activeData.clear();
    this.setStatus(false);
  }
}
