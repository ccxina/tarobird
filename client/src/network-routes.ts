import { isDirectRoute, isRelayRoute, routesSchema, type Route } from '../../src/client-protocol/routes.js';
/** An invite or local listener preparation must preserve configured relay
 * fallbacks and any already-shared direct route of the other kind (LAN vs
 * Tailscale), unless the owner explicitly replaces the network-wide direct
 * route (`replaceDirect = true`). */
export function mergeNetworkInviteRoute(existing: Route[], selected: Route, replaceDirect = false): Route[] {
  if (isRelayRoute(selected)) {
    if (existing.some(route => route.name === selected.name && route.url === selected.url && route.certificateAuthority === selected.certificateAuthority)) {
      return routesSchema.parse([...existing]);
    }
    return routesSchema.parse([...existing.filter(route => route.url !== selected.url), selected]);
  }
  const existingDirect = existing.find(isDirectRoute);
  if (!replaceDirect && existingDirect && existingDirect.name !== selected.name) {
    return routesSchema.parse([...existing]);
  }
  if (existingDirect && existingDirect.name === selected.name && existingDirect.url === selected.url && existingDirect.certificateAuthority === selected.certificateAuthority) {
    return routesSchema.parse([...existing]);
  }
  const merged = [selected, ...existing.filter(route => isRelayRoute(route) && route.url !== selected.url)];
  return routesSchema.parse(merged);
}

/** Project a device's saved candidate routes onto the single-direct signed
 * directory format (`routesSchema`) for the owner's explicit network sync
 * review. Preserves relays; when `preferredDirectUrl` is supplied, deliberately
 * chooses that direct route. */
export function projectNetworkSyncRoutes(existing: Route[], candidates: Route[], preferredDirectUrl?: string): Route[] {
  let result = [...existing];
  for (const route of candidates) {
    if (isRelayRoute(route)) {
      result = mergeNetworkInviteRoute(result, route);
    } else if (!preferredDirectUrl) {
      result = mergeNetworkInviteRoute(result, route, route.name === 'Tailscale');
    }
  }
  if (preferredDirectUrl) {
    const chosen = [...candidates, ...existing].find(route => isDirectRoute(route) && route.url === preferredDirectUrl);
    if (chosen) result = mergeNetworkInviteRoute(result, chosen, true);
  }
  return result;
}
