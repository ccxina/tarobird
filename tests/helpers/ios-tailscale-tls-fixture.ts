// Isolated desktopTls + HubServer fixture for Apple Foundation/Security Tailscale
// and per-route CA checks (#370). Never installs OS trust or touches user state.
import { X509Certificate } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { createInterface } from "node:readline";
import { desktopTls } from "../../src/hub/desktop-tls.js";
import { HubServer } from "../../src/hub/server.js";
import { enrollTrusted, issueInvite, testDevice } from "./pairing-invite.js";

const root = process.argv[2]!;
const tsIpv4 = "100.64.0.1";
const tsIpv6 = "fd7a:115c:a1e0::1";
const tsDns = ["host", "example", "ts", "net"].join(".");

async function freePort(host: string): Promise<number> {
  const srv = net.createServer();
  await new Promise<void>((resolve, reject) => { srv.once("error", reject); srv.listen(0, host, resolve); });
  const port = (srv.address() as net.AddressInfo).port;
  await new Promise<void>((resolve, reject) => srv.close((err) => err ? reject(err) : resolve()));
  return port;
}

const mainTls = await desktopTls(path.join(root, "desktop-main"), ["127.0.0.1", "::1", tsIpv4, tsIpv6, tsDns]);
const mainCertPem = await readFile(mainTls.cert, "utf8");
const mainKeyPem = await readFile(mainTls.key, "utf8");
const mainBlocks = mainCertPem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g)!;
await writeFile(path.join(root, "ts_leaf.der"), new X509Certificate(mainBlocks[0]!).raw);
await writeFile(path.join(root, "ts_ca.der"), new X509Certificate(mainBlocks[1]!).raw);

const otherTls = await desktopTls(path.join(root, "desktop-other"), ["127.0.0.1"]);
const otherBlocks = (await readFile(otherTls.cert, "utf8")).match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g)!;
await writeFile(path.join(root, "other_ca.der"), new X509Certificate(otherBlocks[1]!).raw);

const lanOnlyTls = await desktopTls(path.join(root, "desktop-lan-only"), ["192.168.1.50"]);
const lanOnlyCertPem = await readFile(lanOnlyTls.cert, "utf8");
const lanOnlyKeyPem = await readFile(lanOnlyTls.key, "utf8");
const lanOnlyBlocks = lanOnlyCertPem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g)!;
await writeFile(path.join(root, "lan_only_leaf.der"), new X509Certificate(lanOnlyBlocks[0]!).raw);
await writeFile(path.join(root, "lan_only_ca.der"), new X509Certificate(lanOnlyBlocks[1]!).raw);

const tsV4Port = await freePort("127.0.0.1");
const tsV6Port = await freePort("::1");

const hub = await HubServer.start({
  stateDir: path.join(root, "hub-main"),
  host: "127.0.0.1",
  tls: { cert: mainCertPem, key: mainKeyPem },
  tlsListeners: [
    { host: "127.0.0.1", port: tsV4Port, exposure: "private", tls: { cert: mainCertPem, key: mainKeyPem } },
    { host: "::1", port: tsV6Port, exposure: "private", tls: { cert: mainCertPem, key: mainKeyPem } },
  ],
});
const hubSanMismatch = await HubServer.start({
  stateDir: path.join(root, "hub-san"),
  host: "127.0.0.1",
  tls: { cert: lanOnlyCertPem, key: lanOnlyKeyPem },
});
const hubWrongKey = await HubServer.start({
  stateDir: path.join(root, "hub-wrong-key"),
  host: "127.0.0.1",
  tls: { cert: mainCertPem, key: mainKeyPem },
});

const owner = await enrollTrusted(hub.auth, testDevice("ios_ts_owner", "Isolated iOS Tailscale owner"));
const invitation = await issueInvite(hub.auth, owner);

console.log(JSON.stringify({
  lanUrl: hub.url,
  tsV4Url: `https://127.0.0.1:${tsV4Port}`,
  tsV6Url: `https://[::1]:${tsV6Port}`,
  sanMismatchUrl: hubSanMismatch.url,
  wrongKeyUrl: hubWrongKey.url,
  hubKey: hub.auth.publicKey,
  sanMismatchKey: hubSanMismatch.auth.publicKey,
  caB64: mainTls.certificateAuthority,
  otherCaB64: otherTls.certificateAuthority,
  lanOnlyCaB64: lanOnlyTls.certificateAuthority,
  invite: invitation.invite,
  tsIpv4,
  tsIpv6,
  tsDns,
}));

for await (const line of createInterface({ input: process.stdin })) {
  if (/^approve:\d{8}$/.test(line)) {
    await hub.auth.approve(line.slice(8), "local-owner");
    console.log("ok");
  } else if (line === "stop") {
    console.log("ok");
    break;
  }
}

await Promise.all([hub.close(), hubSanMismatch.close(), hubWrongKey.close()]);
