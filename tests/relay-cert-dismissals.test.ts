import { afterEach, expect, it, vi } from "vitest";
import { RelayCertDismissals } from "../client/src/relay-cert-dismissals.js";
import type { RelayCertAlert } from "../src/client-protocol/relay-cert-alerts.js";

const alert = (id: string, status: RelayCertAlert["status"] = "expiring"): RelayCertAlert => ({
  id, status, incidentId: "sample", routeName: "VPS", routeUrl: "https://relay.example.com",
  hostName: "Studio", checkedAt: 1,
});
afterEach(() => { vi.unstubAllGlobals(); });

it("keeps same-level dismissals local across reconnects and retires resolved alerts", () => {
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key),
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  const devices = ["one", "two"];
  const first = new RelayCertDismissals(devices[0]);
  const warning = alert("warning");
  const other = alert("other");
  first.dismiss(warning.id);
  expect(storage.get("one")).toBe('["warning"]');
  const restarted = new RelayCertDismissals(devices[0]);
  expect(restarted.visible([{ ...warning, checkedAt: 2 }, other])).toEqual([other]);
  expect(new RelayCertDismissals(devices[1]).visible([warning])).toEqual([warning]);
  const urgent = alert("urgent", "imminent");
  expect(restarted.visible([urgent])).toEqual([urgent]);
  restarted.dismiss(urgent.id);
  expect(restarted.visible([urgent])).toEqual([]);
  const expired = alert("expired", "expired");
  expect(restarted.visible([expired])).toEqual([expired]);
  restarted.dismiss(expired.id);
  expect(restarted.visible([expired])).toEqual([]);
  restarted.visible([]);
  expect(storage.size).toBe(0);
  expect(restarted.visible([warning])).toEqual([warning]);
});

it("does not hide unseen alerts when storage is corrupt or unavailable", () => {
  const fail = () => { throw new Error("storage unavailable"); };
  for (const getItem of [() => "{", () => '[false,{}]', fail]) {
    vi.stubGlobal("localStorage", { getItem, setItem: fail, removeItem: fail });
    const local = new RelayCertDismissals("device");
    const warning = alert("warning");
    expect(local.visible([warning])).toEqual([warning]);
    local.dismiss(warning.id);
    expect(local.visible([warning])).toEqual([]);
    expect(local.visible([alert("new")])).toHaveLength(1);
  }
});
