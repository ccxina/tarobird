import { X509Certificate } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { get } from "node:https";
import { fileURLToPath } from "node:url";
import { probeManagedRelay } from "../src/host-cli/managed-relay-probe.js";

function httpsUrl(value: string): URL {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.hash) {
    throw new Error("Expected an HTTPS URL without embedded credentials or a fragment");
  }
  return url;
}

function relayOrigin(value: string, publicKey: string): URL {
  const origin = httpsUrl(value);
  if (origin.pathname !== "/" || origin.search || !publicKey.trim()) {
    throw new Error("Expected the relay HTTPS origin and the original paired Hub public key");
  }
  return origin;
}

async function readPublishedLeaf(url: URL): Promise<X509Certificate> {
  const body = await new Promise<Buffer>((resolve, reject) => {
    const request = get(url, { agent: false, rejectUnauthorized: true, signal: AbortSignal.timeout(8_000) }, response => {
      response.on("error", reject);
      if (response.statusCode !== 200) {
        reject(new Error(`Certificate download returned HTTP ${response.statusCode}`));
        response.destroy();
        return;
      }
      const chunks: Buffer[] = [];
      let length = 0;
      response.on("data", (chunk: Buffer) => {
        length += chunk.length;
        if (length > 65_536) response.destroy(new Error("Certificate download exceeded 64 KiB"));
        else chunks.push(chunk);
      });
      response.on("end", () => resolve(Buffer.concat(chunks)));
    });
    request.on("error", reject);
  });
  return new X509Certificate(body);
}

export async function checkRelayCertificateRenewal(
  publicOrigin: string, publicKey: string, previousChain: Buffer, issuedChain: Buffer, downloadUrl?: string,
) {
  const origin = relayOrigin(publicOrigin, publicKey);
  const previous = new X509Certificate(previousChain);
  const issued = new X509Certificate(issuedChain);
  const now = Date.now();
  const expiry = Date.parse(issued.validTo);
  if (Date.parse(issued.validFrom) > now || expiry <= now || expiry <= Date.parse(previous.validTo)) {
    throw new Error("Issued certificate must be currently valid and extend the previous expiry");
  }
  if (downloadUrl !== undefined) {
    const downloaded = await readPublishedLeaf(httpsUrl(downloadUrl));
    if (downloaded.fingerprint256 !== issued.fingerprint256) {
      throw new Error("Certificate download did not contain the issued leaf");
    }
  }
  await probeManagedRelay(origin, publicKey.trim(), issued.fingerprint256);
  return { fingerprint256: issued.fingerprint256, expiresAt: new Date(expiry).toISOString() };
}

export async function checkLiveRelayCertificate(
  publicOrigin: string, publicKey: string, minimumHours: number, downloadUrl?: string,
) {
  const origin = relayOrigin(publicOrigin, publicKey);
  if (!Number.isSafeInteger(minimumHours) || minimumHours < 1 || minimumHours > 8_760) {
    throw new Error("Minimum remaining validity must be a whole number of hours from 1 to 8760");
  }
  const download = downloadUrl === undefined ? undefined : httpsUrl(downloadUrl);
  const served = await probeManagedRelay(origin, publicKey.trim());
  if (download && (await readPublishedLeaf(download)).fingerprint256 !== served.fingerprint256) {
    throw new Error("The certificate download and live relay are serving different leaves");
  }
  if (Date.parse(served.expiresAt) - Date.now() < minimumHours * 3_600_000) {
    throw new Error(`The live relay certificate expires at ${served.expiresAt}, within ${minimumHours} hours`);
  }
  return served;
}

async function run(args: string[]) {
  if (args[0] === "--live") {
    const [, origin, publicKey, minimumHours, downloadUrl, ...extra] = args;
    if (!origin || !publicKey || !minimumHours || extra.length) {
      throw new Error("Usage: tsx scripts/check-relay-certificate-renewal.ts --live <public-origin> <original-hub-public-key> <minimum-hours> [https-download-url]");
    }
    return checkLiveRelayCertificate(origin, publicKey, Number(minimumHours), downloadUrl);
  }
  const [origin, publicKey, previousPath, issuedPath, downloadUrl, ...extra] = args;
  if (!origin || !publicKey || !previousPath || !issuedPath || extra.length) {
    throw new Error("Usage: tsx scripts/check-relay-certificate-renewal.ts <public-origin> <original-hub-public-key> <previous-chain.pem> <issued-chain.pem> [https-download-url]");
  }
  const [previousChain, issuedChain] = await Promise.all([readFile(previousPath), readFile(issuedPath)]);
  return checkRelayCertificateRenewal(origin, publicKey, previousChain, issuedChain, downloadUrl);
}

// Node can resolve the module through a symlink while leaving argv[1] as typed.
const entry = process.argv[1] && await realpath(process.argv[1]).catch((error: NodeJS.ErrnoException) => {
  if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
  throw error;
});
if (entry && entry === await realpath(fileURLToPath(import.meta.url))) {
  try {
    console.log(JSON.stringify(await run(process.argv.slice(2))));
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Certificate renewal verification failed");
    process.exitCode = 1;
  }
}
