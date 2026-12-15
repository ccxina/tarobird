import net from "node:net";
import https from "node:https";
import tls from "node:tls";
import { createHash, randomInt, X509Certificate } from "node:crypto";
import {
  isHostRouteSelfCheckConflict,
  type HostRouteSelfCheckEntry,
  type HostRouteSelfCheckReason,
} from "../client-protocol/host-routes.js";
import { isLoopback, isTailscaleAddress } from "./network.js";
import {
  DEFAULT_TAILSCALE_SERVE_TIMEOUT_MS,
  inspectTailscaleServePorts,
  type TailscaleServeStatusResult,
} from "./tailscale-serve.js";

/** Bind failures meaning that one address is not usable right now. The Host
 * tolerates the same failures on an optional listener and retries it later;
 * `EADDRINUSE` is different and selects another candidate port below. */
const ADDRESS_UNAVAILABLE = new Set(["EADDRNOTAVAIL", "ENODEV", "ENETUNREACH", "EAFNOSUPPORT"]);
export async function freeDesktopPort(addresses = ["127.0.0.1"], excludePorts?: ReadonlySet<number>): Promise<number> {
  const randomCandidate = addresses.some(address => !isLoopback(address));
  // A port free on loopback may be occupied on Wi-Fi or a VPN. Hold every
  // probe until the same candidate has been checked on all intended addresses.
  for (let attempt = 0; attempt < 16; attempt++) {
    const sockets: net.Server[] = [];
    try {
      // A port selected by listen(0) on a LAN interface can immediately be
      // reused by another app's outgoing connection before the child Host
      // binds it. Choose a candidate below the usual ephemeral ranges, then
      // still check every intended interface. Saved ports are never changed.
      let port = randomCandidate ? randomInt(20_000, 32_768) : 0;
      if (randomCandidate && excludePorts?.has(port)) {
        if (attempt === 15) throw new Error("desktop_host_no_free_network_port");
        continue;
      }
      // An interface can disappear between discovery and this probe. Skip only
      // that address: its listener stays optional and is reported ready only by
      // its own health check. The port must still be held on a real address.
      let unavailable: unknown;
      for (const address of addresses) {
        const socket = net.createServer(); sockets.push(socket);
        try { await new Promise<void>((resolve, reject) => { socket.once("error", reject); socket.listen(port, address, resolve); }); }
        catch (error) {
          if (!ADDRESS_UNAVAILABLE.has((error as NodeJS.ErrnoException).code ?? "")) throw error;
          unavailable ??= error; continue;
        }
        port = (socket.address() as net.AddressInfo).port;
      }
      if (unavailable && !sockets.some(socket => socket.listening)) throw unavailable;
      if (excludePorts?.has(port)) {
        if (attempt === 15) throw new Error("desktop_host_no_free_network_port");
        continue;
      }
      return port;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // Windows excluded port ranges reject explicit candidates with EACCES.
      if (!(code === "EADDRINUSE" || (randomCandidate && code === "EACCES")) || attempt === 15) throw error;
    } finally {
      await Promise.all(sockets.filter(socket => socket.listening).map(socket => new Promise<void>((resolve, reject) => socket.close(error => error ? reject(error) : resolve()))));
    }
  }
  throw new Error("desktop_host_no_free_network_port");
}
export const DEFAULT_ROUTE_SELF_CHECK_TIMEOUT_MS = 2_500;

export function routeSelfCheckErrorCode(reason: HostRouteSelfCheckReason): string {
  switch (reason) {
    case "tailscale_serve_conflict": return "desktop_host_tailscale_serve_conflict";
    case "foreign_certificate": return "desktop_host_tls_foreign_cert";
    case "host_ca_mismatch": return "desktop_host_tls_ca_mismatch";
    case "wrong_host_identity": return "desktop_host_tls_wrong_host";
    case "unexpected_service": return "desktop_host_tls_unexpected_service";
    case "certificate_san_mismatch":
    case "certificate_expired":
      return "desktop_host_tls_cert_invalid";
    default:
      return "desktop_host_route_unreachable";
  }
}

export class RouteSelfCheckError extends Error {
  readonly code: string;
  readonly check: HostRouteSelfCheckEntry;
  constructor(check: HostRouteSelfCheckEntry, code?: string, options?: ErrorOptions) {
    const resolved = code ?? routeSelfCheckErrorCode(check.reason);
    super(resolved, options);
    this.name = "RouteSelfCheckError";
    this.code = resolved;
    this.check = check;
  }
}

export interface RouteSelfCheckOptions {
  url: string;
  name?: "Direct" | "Tailscale";
  certificateAuthority?: string;
  publicKey: string;
  /** Optional expected SHA-256 hex digest of the Host's leaf certificate DER. */
  expectedLeafSha256?: string;
  /** Bounded timeout in milliseconds (default 2500 ms, capped at 5000 ms). */
  timeoutMs?: number;
  /** Optional Tailscale Serve port inspector override (for tests). */
  inspectTailscaleServe?: (options?: { timeoutMs?: number; signal?: AbortSignal }) => Promise<TailscaleServeStatusResult>;
}

const TLS_CERT_ERROR_CODES = new Set([
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "CERT_SIGNATURE_FAILURE",
  "CERT_UNTRUSTED",
  "CERT_REJECTED",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "INVALID_CA",
  "CERT_CHAIN_TOO_LONG",
  "ERR_TLS_SELF_SIGNED_CERT",
]);

function errorCodeOf(error: unknown): string {
  if (error && typeof error === "object" && "code" in error && typeof error.code === "string") return error.code;
  return "";
}

function isTlsCertificateError(error: unknown): boolean {
  const code = errorCodeOf(error);
  if (TLS_CERT_ERROR_CODES.has(code)) return true;
  const message = error instanceof Error ? error.message : "";
  return /self[- ]signed certificate|unable to verify the first certificate|unable to get local issuer certificate|certificate has expired|certificate is not yet valid|altnames|hostname\/ip does not match/i.test(message);
}

function isPlaintextOrWrongProtocolError(error: unknown): boolean {
  const code = errorCodeOf(error);
  if (code === "ERR_SSL_WRONG_VERSION_NUMBER" || code === "ERR_SSL_HTTP_REQUEST") return true;
  const message = error instanceof Error ? error.message : "";
  return /wrong version number|http request/i.test(message);
}

function isTlsAlertError(error: unknown): boolean {
  const code = errorCodeOf(error);
  if (/^ERR_SSL_.*ALERT/i.test(code)) return true;
  const message = error instanceof Error ? error.message : "";
  return /tlsv1(?:\.?3)? alert|sslv3 alert|ssl\/tls alert|ssl alert number|unrecognized name|handshake failure/i.test(message);
}

function isTimeoutError(error: unknown): boolean {
  const code = errorCodeOf(error);
  const name = error instanceof Error ? error.name : "";
  return code === "ETIMEDOUT" || name === "TimeoutError" || name === "AbortError";
}

function chainsToExpectedCa(peer: tls.DetailedPeerCertificate, expectedCa: X509Certificate): boolean {
  if (!peer.raw?.length) return false;
  try {
    const visited = new Set<string>();
    let current: tls.DetailedPeerCertificate | undefined = peer;
    let childCert: X509Certificate | undefined;
    for (let depth = 0; depth < 8 && current?.raw?.length; depth++) {
      const x509 = new X509Certificate(current.raw);
      if (visited.has(x509.fingerprint256)) break;
      visited.add(x509.fingerprint256);
      if (childCert && (!childCert.checkIssued(x509) || !childCert.verify(x509.publicKey))) return false;
      if (x509.raw.equals(expectedCa.raw)) return true;
      if (x509.checkIssued(expectedCa) && x509.verify(expectedCa.publicKey)) return true;
      childCert = x509;
      current = current.issuerCertificate && current.issuerCertificate !== current ? current.issuerCertificate : undefined;
    }
    return false;
  } catch {
    return false;
  }
}

function isTailscaleServeCertificate(peer: tls.DetailedPeerCertificate): boolean {
  if (!peer.raw?.length) return false;
  try {
    const x509 = new X509Certificate(peer.raw);
    if (x509.subjectAltName && /\bDNS:[^,\s]+\.ts\.net\b/i.test(x509.subjectAltName)) return true;
    if (/(?:^|\n)CN=[^\n,]+\.ts\.net$/im.test(x509.subject)) return true;
    return false;
  } catch {
    return false;
  }
}

function isTaroHostPrivateCertificate(peer: tls.DetailedPeerCertificate): boolean {
  if (!peer.raw?.length) return false;
  try {
    const x509 = new X509Certificate(peer.raw);
    return /(?:^|\n)CN=TaroBot private host CA$/m.test(x509.issuer)
      || /(?:^|\n)CN=TaroBot host$/m.test(x509.subject);
  } catch {
    return false;
  }
}

/** Read-only TLS handshake inspection after strict verification fails. Sends no
 * HTTP request or credentials and destroys the socket as soon as the peer cert arrives. */
function inspectPeerCertificate(
  host: string,
  port: number,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<tls.DetailedPeerCertificate | undefined> {
  if (signal?.aborted) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    let settled = false;
    let socket: tls.TLSSocket | undefined;
    const onAbort = () => {
      socket?.destroy();
      done(undefined);
    };
    const done = (value?: tls.DetailedPeerCertificate) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(value);
    };
    try {
      socket = tls.connect({
        host,
        port,
        rejectUnauthorized: false,
        ...(net.isIP(host) === 0 ? { servername: host } : {}),
      });
    } catch {
      resolve(undefined);
      return;
    }
    const timer = setTimeout(() => { socket?.destroy(); done(undefined); }, Math.max(100, timeoutMs));
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
    socket.once("secureConnect", () => {
      let cert: tls.DetailedPeerCertificate | undefined;
      try {
        const peer = socket!.getPeerCertificate(true);
        if (peer && Object.keys(peer).length > 0) cert = peer;
      } catch {
        cert = undefined;
      }
      socket!.destroy();
      done(cert);
    });
    socket.on("error", () => { socket?.destroy(); done(undefined); });
    socket.once("close", () => done(undefined));
  });
}

function makeSelfCheckResult(
  url: string,
  name: "Direct" | "Tailscale",
  port: number,
  reason: HostRouteSelfCheckReason,
): HostRouteSelfCheckEntry {
  return {
    url,
    name,
    port,
    ok: reason === "ok",
    reason,
    conflict: isHostRouteSelfCheckConflict(reason),
  };
}

/** Perform a bounded, non-destructive TLS + /health self-check against a Host
 * direct HTTPS route before generating or advertising a pairing QR. For
 * Tailscale routes, also checks `tailscale serve status --json` in parallel so
 * Serve port conflicts are caught even when Host-to-self traffic bypasses
 * `tailscaled` via local loopback. */
export async function selfCheckNetworkRoute(options: RouteSelfCheckOptions): Promise<HostRouteSelfCheckEntry> {
  const parsed = new URL(options.url);
  if (parsed.protocol !== "https:") throw new Error("route_self_check_https_required");
  const bareHost = parsed.hostname.replace(/^\[|\]$/g, "");
  const port = parsed.port ? Number(parsed.port) : 443;
  const origin = parsed.origin;
  const name = options.name ?? (isTailscaleAddress(bareHost) ? "Tailscale" : "Direct");
  const totalTimeoutMs = Math.min(Math.max(options.timeoutMs ?? DEFAULT_ROUTE_SELF_CHECK_TIMEOUT_MS, 200), 5_000);
  const deadline = Date.now() + totalTimeoutMs;

  let expectedCa: X509Certificate | undefined;
  if (options.certificateAuthority) {
    try {
      expectedCa = new X509Certificate(Buffer.from(options.certificateAuthority, "base64"));
    } catch {
      return makeSelfCheckResult(origin, name, port, "host_ca_mismatch");
    }
  }

  const shouldCheckTailscaleServe =
    name === "Tailscale"
    || isTailscaleAddress(bareHost)
    || /\.ts\.net\.?$/i.test(bareHost);
  const tlsAbort = new AbortController();
  const serveAbort = new AbortController();
  const serveTimeoutMs = Math.min(DEFAULT_TAILSCALE_SERVE_TIMEOUT_MS, totalTimeoutMs);
  const inspectServe = options.inspectTailscaleServe ?? inspectTailscaleServePorts;

  const serveConflictPromise: Promise<boolean> = shouldCheckTailscaleServe
    ? Promise.resolve()
        .then(() => inspectServe({ timeoutMs: serveTimeoutMs, signal: serveAbort.signal }))
        .then((status) => {
          const conflict = status.available && status.ports.has(port);
          if (conflict) tlsAbort.abort();
          return conflict;
        })
        .catch(() => false)
    : Promise.resolve(false);

  const probeTls = async (): Promise<HostRouteSelfCheckEntry> => {
    try {
      const outcome = await new Promise<{ statusCode: number; body: string; leafSha256?: string }>((resolve, reject) => {
        if (tlsAbort.signal.aborted) {
          reject(Object.assign(new Error("route_self_check_aborted"), { name: "AbortError" }));
          return;
        }
        let settled = false;
        const onAbort = () => {
          const aborted = Object.assign(new Error("route_self_check_aborted"), { name: "AbortError" });
          request.destroy(aborted);
          finish(aborted);
        };
        const finish = (error: unknown, value?: { statusCode: number; body: string; leafSha256?: string }) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          tlsAbort.signal.removeEventListener("abort", onAbort);
          if (error) reject(error);
          else resolve(value!);
        };
        const remaining = Math.max(100, deadline - Date.now());
        const request = https.get(origin + "/health", {
          ...(expectedCa ? { ca: expectedCa.toString() } : {}),
          rejectUnauthorized: true,
          agent: false,
        }, response => {
          const peer = (response.socket as tls.TLSSocket | undefined)?.getPeerCertificate?.();
          const leafSha256 = peer?.raw?.length ? createHash("sha256").update(peer.raw).digest("hex") : undefined;
          let body = "";
          response.on("error", error => finish(error));
          response.on("data", chunk => {
            if (settled) return;
            body += chunk;
            if (body.length > 16_384) {
              finish(undefined, { statusCode: 0, body: "", leafSha256 });
              response.destroy();
              request.destroy();
            }
          });
          response.on("end", () => finish(undefined, { statusCode: response.statusCode ?? 0, body, leafSha256 }));
        });
        const timer = setTimeout(() => {
          const timeout = Object.assign(new Error("route_self_check_timeout"), { code: "ETIMEDOUT" });
          request.destroy(timeout);
          finish(timeout);
        }, remaining);
        timer.unref?.();
        tlsAbort.signal.addEventListener("abort", onAbort, { once: true });
        request.on("error", error => finish(error));
      });

      if (options.expectedLeafSha256 && outcome.leafSha256?.toLowerCase() !== options.expectedLeafSha256.toLowerCase()) {
        return makeSelfCheckResult(origin, name, port, "host_ca_mismatch");
      }
      try {
        const health = JSON.parse(outcome.body) as { ok?: unknown; publicKey?: unknown };
        if (outcome.statusCode === 200 && health.ok === true && health.publicKey === options.publicKey) {
          return makeSelfCheckResult(origin, name, port, "ok");
        }
        if (typeof health?.publicKey === "string" && health.publicKey !== options.publicKey) {
          return makeSelfCheckResult(origin, name, port, "wrong_host_identity");
        }
      } catch { /* non-JSON body indicates a different service */ }
      return makeSelfCheckResult(origin, name, port, "unexpected_service");
    } catch (error) {
      const code = errorCodeOf(error);
      if (code === "ECONNREFUSED") return makeSelfCheckResult(origin, name, port, "connection_refused");
      if (isTimeoutError(error)) return makeSelfCheckResult(origin, name, port, "timeout");
      if (isPlaintextOrWrongProtocolError(error)) return makeSelfCheckResult(origin, name, port, "unexpected_service");
      if (isTlsCertificateError(error)) {
        const inspectTimeoutMs = Math.min(Math.max(deadline - Date.now(), 500), 1_500);
        const peer = await inspectPeerCertificate(bareHost, port, inspectTimeoutMs, tlsAbort.signal);
        if (peer) {
          const chainsToHostCa = expectedCa ? chainsToExpectedCa(peer, expectedCa) : false;
          if (isTailscaleServeCertificate(peer) && !chainsToHostCa) {
            serveAbort.abort();
            return makeSelfCheckResult(origin, name, port, "tailscale_serve_conflict");
          }
          if (chainsToHostCa) {
            if (code === "ERR_TLS_CERT_ALTNAME_INVALID") return makeSelfCheckResult(origin, name, port, "certificate_san_mismatch");
            if (code === "CERT_HAS_EXPIRED" || code === "CERT_NOT_YET_VALID") return makeSelfCheckResult(origin, name, port, "certificate_expired");
            return makeSelfCheckResult(origin, name, port, "host_ca_mismatch");
          }
          if (isTaroHostPrivateCertificate(peer)) {
            return makeSelfCheckResult(origin, name, port, "host_ca_mismatch");
          }
          return makeSelfCheckResult(origin, name, port, "foreign_certificate");
        }
        if (code === "ERR_TLS_CERT_ALTNAME_INVALID") return makeSelfCheckResult(origin, name, port, "certificate_san_mismatch");
        if (code === "CERT_HAS_EXPIRED" || code === "CERT_NOT_YET_VALID") return makeSelfCheckResult(origin, name, port, "certificate_expired");
        return makeSelfCheckResult(origin, name, port, "foreign_certificate");
      }
      if (isTlsAlertError(error)) return makeSelfCheckResult(origin, name, port, "foreign_certificate");
      return makeSelfCheckResult(origin, name, port, "unreachable");
    }
  };

  const [tlsResult, serveConflict] = await Promise.all([probeTls(), serveConflictPromise]);
  if (serveConflict) {
    return makeSelfCheckResult(origin, name, port, "tailscale_serve_conflict");
  }
  return tlsResult;
}

export async function verifyNetworkRoute(
  url: string,
  certificateAuthority: string,
  publicKey: string,
  options?: Pick<RouteSelfCheckOptions, "name" | "timeoutMs" | "inspectTailscaleServe">,
): Promise<void> {
  const result = await selfCheckNetworkRoute({
    url,
    certificateAuthority,
    publicKey,
    timeoutMs: options?.timeoutMs ?? 3_000,
    ...(options?.name ? { name: options.name } : {}),
    ...(options?.inspectTailscaleServe ? { inspectTailscaleServe: options.inspectTailscaleServe } : {}),
  });
  if (result.ok) return;
  if (result.conflict) throw new RouteSelfCheckError(result);
  const code = result.reason === "connection_refused" ? "ECONNREFUSED" : result.reason === "timeout" ? "ETIMEDOUT" : "EHOSTUNREACH";
  throw Object.assign(new Error(result.reason === "connection_refused" ? "connect ECONNREFUSED" : `route_self_check_${result.reason}`), { code });
}
