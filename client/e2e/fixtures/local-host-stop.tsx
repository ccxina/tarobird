import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { NetworkManager } from "../../src/NetworkManager.js";
import { DesktopPreferences } from "../../src/NotificationSettings.js";
import { runtimeHostId } from "../../src/host-registry.js";
import { localHostStopFailureMessage, type LocalHostStopControl } from "../../src/local-host-run.js";
import type { ConnectedHost } from "../../src/host-connections.js";
import type { NetworkView, SignedNetworkManifest } from "../../../src/client-protocol/private-network.js";
import "../../src/styles.css";
import "../../src/brand-theme.css";
import "../../src/palette-tokens.css";
import "../../src/porcelain-details.css";

// Issue #814: this desktop's own App-managed Host runs and coordinates the
// network. Only simulated connections and a fake desktop bridge: nothing
// leaves the page and no real Host is inspected or stopped.
const query = new URLSearchParams(location.search);
const quitChoices: string[] = [];
let quitChoice = query.get("choice") ?? "ask";
(window as unknown as { tarobotDesktop: unknown }).tarobotDesktop = {
  version: 1, engine: "electron", platform: "darwin", on: () => () => undefined, openSocket: async () => undefined,
  invoke: async (command: string, args: Record<string, unknown>) => {
    if (command === "desktop_autostart_get") return false;
    if (command === "desktop_quit_host_get") return { choice: quitChoice };
    if (command === "desktop_quit_host_set") { if (query.has("failSet")) throw new Error("quit_host_storage_unavailable"); quitChoice = String(args.choice); quitChoices.push(quitChoice); return null; }
    return null;
  },
};

const key = (byte: number) => btoa(String.fromCharCode(48,42,48,5,6,3,43,101,112,3,33,0,...new Array(32).fill(byte)));
const localKey = key(1), remoteKey = key(2);
const membership: SignedNetworkManifest = { signature: "A".repeat(86) + "==", manifest: { v: 1, id: "network-fixture", name: "我的网络", authorityKey: localKey, genesisNonce: "g".repeat(43), revokedMembers: [], blockedBindings: [], revision: 2, devices: [], hosts: [
  { publicKey: localKey, name: "macmini", routes: [{ name: "Direct", url: "https://local.test" }, { name: "Direct", url: "https://local-lan.test" }], state: "active", revoked: false },
  { publicKey: remoteKey, name: "工作电脑", routes: [{ name: "Direct", url: "https://remote.test" }], state: "active", revoked: false },
] } };
const connection = (publicKey: string, name: string, host: NetworkView["host"]) => ({
  identity: { routes: host.routes, hubPublicKey: publicKey, publicKey: key(9), deviceId: `device-${name}`, name: "Fixture" },
  state: { status: "online", networkAvailable: true, user: { id: "owner", role: "owner", name: "Owner" }, hostProfile: { name, revision: 0 }, network: { host, membership, sync: "current", lastSyncedAt: Date.now() } as NetworkView },
  subscribe: () => () => {}, refreshNetwork: async () => undefined, confirmNetworkChange: async () => {}, resume() {}, http: async () => ({}),
});
const host = (publicKey: string, name: string, index: number) => ({ id: runtimeHostId(publicKey), publicKey, name, registrationId: `fixture-${index}`, state: "ready", deviceId: `device-${index}`, databaseName: `fixture-${index}`, createdAt: index });
const local = { host: host(localKey, "macmini", 0), connection: connection(localKey, "macmini", membership.manifest.hosts[0]!) };
const remote = { host: host(remoteKey, "工作电脑", 1), connection: connection(remoteKey, "工作电脑", membership.manifest.hosts[1]!) };

const fixture = { working: Number(query.get("working") ?? "2"), failStop: query.has("failStop"), inspects: 0, stops: 0, starts: 0, quitChoices, release: () => {} };
(window as unknown as { stopFixture: typeof fixture }).stopFixture = fixture;

function NetworkFixture() {
  const [stopped, setStopped] = useState(false);
  const [stop, setStop] = useState({ busy: false, error: "" });
  const control: LocalHostStopControl = {
    ...stop,
    inspect: async () => { fixture.inspects++; return { stoppable: true, ...(fixture.working >= 0 ? { workingBots: fixture.working } : {}) }; },
    stop: async () => {
      fixture.stops++; setStop({ busy: true, error: "" });
      await new Promise<void>(resolve => { fixture.release = resolve; });
      if (fixture.failStop) { setStop({ busy: false, error: localHostStopFailureMessage() }); return false; }
      // HostApp: the stopped Host's connection goes away and the start entry appears.
      setStop({ busy: false, error: "" }); setStopped(true); return true;
    },
  };
  const entries = (stopped ? [{ host: local.host }, remote] : [local, remote]) as unknown as ConnectedHost[];
  return <NetworkManager entries={entries} localHostKey={localKey} initialHostKey={localKey} initialHostDetails
    localHostStop={stopped ? undefined : control} localHostStart={stopped ? { busy: false, error: "", start: () => { fixture.starts++; } } : undefined}
    close={() => {}} addHost={() => {}} manageConnections={() => {}}/>;
}

function SettingsFixture() {
  return <div className="settings-panel" style={{ width: 640, margin: "32px auto" }}><div className="settings-content"><DesktopPreferences/></div></div>;
}

createRoot(document.getElementById("root")!).render(query.get("view") === "settings" ? <SettingsFixture/> : <NetworkFixture/>);
