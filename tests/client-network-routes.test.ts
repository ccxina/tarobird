import { expect, it } from 'vitest';
import { mergeNetworkInviteRoute, projectNetworkSyncRoutes } from '../client/src/network-routes.js';
import { routesSchema } from '../src/client-protocol/routes.js';

it('opening a LAN invite preserves existing Tailscale and VPS access', () => {
  const ts = { name: 'Tailscale' as const, url: 'https://100.80.1.2:8788' }, vps = { name: 'VPS' as const, url: 'https://relay.test' };
  expect(mergeNetworkInviteRoute([ts, vps], { name: 'Direct', url: 'https://192.168.1.3:8788' })).toEqual([ts, vps]);
});

it('preparing a Tailscale invite preserves existing shared LAN and VPS routes without breaking legacy single-direct format', () => {
  const lan = { name: 'Direct' as const, url: 'https://192.168.1.3:8788' };
  const ts = { name: 'Tailscale' as const, url: 'https://100.80.1.2:8788' };
  const vps = { name: 'VPS' as const, url: 'https://relay.test' };
  const merged = mergeNetworkInviteRoute([lan, vps], ts);
  expect(merged).toEqual([lan, vps]);
  expect(routesSchema.safeParse(merged).success).toBe(true);
  // When no direct route is shared yet, Tailscale is published alongside existing VPS.
  expect(mergeNetworkInviteRoute([vps], ts)).toEqual([ts, vps]);
  // Updating the same direct kind refreshes its address without dropping VPS or duplicating.
  expect(mergeNetworkInviteRoute([ts, vps], ts)).toEqual([ts, vps]);
  expect(mergeNetworkInviteRoute([lan, vps], { name: 'Direct', url: 'https://192.168.1.9:8788' })).toEqual([{ name: 'Direct', url: 'https://192.168.1.9:8788' }, vps]);
});

it('sharing a current VPS route preserves existing direct and fallback routes', () => {
  const ts = { name: 'Tailscale' as const, url: 'https://100.80.1.2:8788' }, a = { name: 'VPS' as const, url: 'https://relay-a.test' }, b = { name: 'VPS' as const, url: 'https://relay-b.test' };
  expect(mergeNetworkInviteRoute([ts, a], b)).toEqual([ts, a, b]);
  expect(mergeNetworkInviteRoute([ts, a, b], b)).toEqual([ts, a, b]);
});

it('explicit network-wide replacement can switch LAN <-> Tailscale in either direction while preserving VPS', () => {
  const ts = { name: 'Tailscale' as const, url: 'https://100.80.1.2:8788' };
  const vps = { name: 'VPS' as const, url: 'https://relay.test' };
  const lan = { name: 'Direct' as const, url: 'https://192.168.1.3:8788' };
  expect(mergeNetworkInviteRoute([ts, vps], lan, true)).toEqual([lan, vps]);
  expect(mergeNetworkInviteRoute([lan, vps], ts, true)).toEqual([ts, vps]);
});

it('projectNetworkSyncRoutes honors deliberate owner direct-route choice and preserves VPS relays', () => {
  const lan = { name: 'Direct' as const, url: 'https://192.168.1.3:8788' };
  const ts = { name: 'Tailscale' as const, url: 'https://100.80.1.2:8788' };
  const vps = { name: 'VPS' as const, url: 'https://relay.test' };
  expect(projectNetworkSyncRoutes([lan], [lan, ts, vps])).toEqual([ts, vps]);
  expect(projectNetworkSyncRoutes([ts, vps], [lan, ts, vps], lan.url)).toEqual([lan, vps]);
  expect(projectNetworkSyncRoutes([lan, vps], [lan, ts, vps], ts.url)).toEqual([ts, vps]);
});

it('preserves [VPS, LAN] order verbatim when keeping the existing direct route or re-preparing the same route', () => {
  const ca = 'A'.repeat(120);
  const lan = { name: 'Direct' as const, url: 'https://192.168.1.3:8788', certificateAuthority: ca };
  const ts = { name: 'Tailscale' as const, url: 'https://100.80.1.2:8788', certificateAuthority: ca };
  const vps = { name: 'VPS' as const, url: 'https://relay.test' };
  expect(mergeNetworkInviteRoute([vps, lan], ts)).toEqual([vps, lan]);
  expect(mergeNetworkInviteRoute([vps, lan], lan)).toEqual([vps, lan]);
  expect(mergeNetworkInviteRoute([vps, lan], vps)).toEqual([vps, lan]);
  expect(mergeNetworkInviteRoute([vps, ts], lan)).toEqual([vps, ts]);
  expect(mergeNetworkInviteRoute([vps, ts], ts)).toEqual([vps, ts]);
});
