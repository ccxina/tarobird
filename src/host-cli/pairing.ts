import { pairingInviteTokenSchema } from "../client-protocol/pairing-invites.js";
import qrcode from "qrcode-terminal";
import { isDirectRoute, localRoutesSchema, routesSchema, type Route } from "../client-protocol/routes.js";
import { sharedRoutesSchema } from "../client-protocol/private-network.js";
import { isLoopbackOrUnspecified } from "../client-protocol/loopback-address.js";

/** Hosts public WebPKI CAs cannot issue browser-trusted HTTPS certificates for. */
function isNonPublicHttpsHost(hostname: string): boolean {
  if (isLoopbackOrUnspecified(hostname)) return true;
  let host = hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  if (host.includes(":")) {
    try { host = new URL(`http://[${host}]/`).hostname.replace(/^\[|\]$/g, ""); } catch { /* ignore */ }
    const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
    if (mapped) {
      const high = parseInt(mapped[1]!, 16), low = parseInt(mapped[2]!, 16);
      host = `${high >>> 8}.${high & 255}.${low >>> 8}.${low & 255}`;
    }
  }
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4) {
    const [a, b, c, d] = [Number(v4[1]), Number(v4[2]), Number(v4[3]), Number(v4[4])];
    if (a > 255 || b > 255 || c > 255 || d > 255) return true;
    return a === 0
      || a === 10
      || (a === 100 && b >= 64 && b <= 127)
      || a === 127
      || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168);
  }
  if (host.includes(":")) {
    const first = host.startsWith(":") ? 0 : parseInt(host.split(":")[0]!, 16);
    if (Number.isNaN(first)) return true;
    return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80;
  }
  return false;
}

/** True when a browser will trust this route via system WebPKI HTTPS or same-machine loopback HTTP. */
export function isBrowserTrustedRoute(route: Pick<Route, "url" | "certificateAuthority">): boolean {
  if (route.certificateAuthority) return false;
  try {
    const parsed = new URL(route.url);
    if (parsed.protocol === "https:") return !isNonPublicHttpsHost(parsed.hostname);
    return parsed.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname);
  } catch {
    return false;
  }
}

/** Build a one-time browser pairing URL (`<origin>/#pair=...&invite=...`) matching client/src/web-browser.ts.
 * Places the one-time invite token strictly in the URL fragment so it never enters HTTP paths or logs. */
export function hostBrowserPairingLink(
  routeUrl: string,
  publicKey: string,
  routes: Route[],
  invite: string,
): string {
  if (!/^[A-Za-z0-9+/]{59}=$/.test(publicKey)) throw new Error("主机身份公钥无效。");
  const parsedRoutes = routesSchema.parse(routes);
  const origin = new URL(routeUrl).origin;
  const matched = parsedRoutes.find(route => new URL(route.url).origin === origin);
  if (!matched || !isBrowserTrustedRoute(matched)) {
    throw new Error("浏览器仅信任本机回环地址（http://127.0.0.1 / http://localhost）或带公共受信任 HTTPS 证书的域名地址，不接受私有 IP 自签名证书。");
  }
  const payload = { v: 1 as const, kind: "connect" as const, hubPublicKey: publicKey, routes: parsedRoutes };
  const token = pairingInviteTokenSchema.parse(invite);
  const link = `${origin}/#pair=${encodeURIComponent(JSON.stringify(payload))}&invite=${encodeURIComponent(token)}`;
  if (link.length > 8192) throw new Error("配对信息过长，请减少同时分享的线路。");
  return link;
}

/** A phone's one-time pairing route must not replace a configured network route. */
export function pairingSharedRoutes(existing: Route[], selected: Route): Route[] {
  const current = sharedRoutesSchema.parse(existing), incoming = routesSchema.parse([selected])[0]!;
  const direct = current.find(isDirectRoute);
  if (direct) {
    if (direct.url !== incoming.url) return current;
    // Renew the certificate for the same endpoint, retaining the user's label.
    return current.map(route => route === direct ? { ...incoming, ...(direct.label ? { label: direct.label } : {}) } : route);
  }
  return sharedRoutesSchema.parse([incoming, ...current.filter(route => route.url !== incoming.url)]);
}

function compactHostV2Routes(routes: Route[]): { routes: Route[]; certificateAuthority?: string } {
  // Never hoist a shared CA when any non-VPS route intentionally omits a custom
  // CA (system root trust), because v2 decode applies the hoisted CA to all
  // non-VPS routes without their own certificateAuthority.
  if (routes.some(route => route.name !== "VPS" && !route.certificateAuthority)) {
    return { routes };
  }
  const counts = new Map<string, number>();
  for (const route of routes) {
    if (route.name !== "VPS" && route.certificateAuthority) {
      counts.set(route.certificateAuthority, (counts.get(route.certificateAuthority) ?? 0) + 1);
    }
  }
  let sharedCa: string | undefined;
  let bestCount = 1;
  for (const [ca, count] of counts) {
    if (count > bestCount) { bestCount = count; sharedCa = ca; }
  }
  if (!sharedCa) return { routes };
  return {
    certificateAuthority: sharedCa,
    routes: routes.map((route) => {
      if (route.name === "VPS" || route.certificateAuthority !== sharedCa) return route;
      const { certificateAuthority: _omitted, ...rest } = route;
      return rest;
    }),
  };
}

/** v1 (at most one direct route) unless `version: 2` is asked for: Apps up to
 * 1.6.0 accept only v1 and report any other code as damaged. */
export function hostPairingLink(
  publicKey: string,
  routes: Route[],
  invite: string,
  options: { version?: 1 | 2; cloudflare?: boolean } = {},
): string {
  if (!/^[A-Za-z0-9+/]{59}=$/.test(publicKey)) throw new Error("主机身份公钥无效。");
  // A phone cannot connect to the computer's loopback, even if both use localhost.
  if (options.cloudflare) {
    // `pair --cloudflare`: authorized Cloudflare routes only, always a v1 payload
    // (never mixed into a v2 multi-address code).
    const parsed = routesSchema.parse(routes);
    for (const route of parsed) {
      const u = new URL(route.url);
      if (u.protocol !== "https:" || isLoopbackOrUnspecified(u.hostname)) throw new Error("network_route_must_be_remote");
    }
    const link = `tarocub://pair?data=${encodeURIComponent(JSON.stringify({ v: 1, kind: "connect", hubPublicKey: publicKey, routes: parsed }))}&invite=${pairingInviteTokenSchema.parse(invite)}`;
    if (link.length > 8192) throw new Error("配对信息过长，请减少同时分享的线路。");
    return link;
  }
  for (const route of routes) sharedRoutesSchema.parse([route]);
  const directCount = routes.filter(isDirectRoute).length;
  const payload = options.version === 2 && directCount > 1
    ? (() => {
        const parsed = localRoutesSchema.parse(routes);
        const compacted = compactHostV2Routes(parsed);
        return {
          v: 2 as const,
          kind: "connect" as const,
          hubPublicKey: publicKey,
          routes: compacted.routes,
          ...(compacted.certificateAuthority ? { certificateAuthority: compacted.certificateAuthority } : {}),
        };
      })()
    : {
        v: 1 as const,
        kind: "connect" as const,
        hubPublicKey: publicKey,
        routes: routesSchema.parse(sharedRoutesSchema.parse(routes)),
      };
  const link = `tarocub://pair?data=${encodeURIComponent(JSON.stringify(payload))}&invite=${pairingInviteTokenSchema.parse(invite)}`;
  if (link.length > 8192) throw new Error("配对信息过长，请减少同时分享的线路。");
  return link;
}

export async function terminalPairingQr(link: string): Promise<string> {
  return new Promise((resolve, reject) => { try { qrcode.generate(link, { small: true }, resolve); } catch (error) { reject(error); } });
}
