import { execFile, execFileSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, test } from "vitest";

test("renewal and live expiry checks verify the published leaf and paired Hub", async () => {
  const directory = await mkdtemp(join(tmpdir(), "relay-renewal-"));
  const openssl = (...args: string[]) => execFileSync("openssl", args, { cwd: directory, stdio: "ignore" });
  let server: ReturnType<typeof createServer> | undefined;
  try {
    openssl("req", "-new", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "30", "-keyout", "ca.key",
      "-out", "ca.pem", "-subj", "/CN=fixture", "-addext", "basicConstraints=critical,CA:TRUE");
    openssl("req", "-new", "-newkey", "rsa:2048", "-nodes", "-keyout", "hub.key", "-out", "hub.csr", "-subj", "/CN=hub");
    await writeFile(join(directory, "hub.ext"), "subjectAltName=IP:127.0.0.1\nextendedKeyUsage=serverAuth\n");
    for (const [name, days] of [["previous", "1"], ["issued", "5"]]) {
      openssl("x509", "-req", "-in", "hub.csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial",
        "-out", name + ".pem", "-extfile", "hub.ext", "-days", days);
    }
    const [key, previous, issued] = await Promise.all(["hub.key", "previous.pem", "issued.pem"].map(name =>
      readFile(join(directory, name))));
    let download: Buffer | undefined = issued;
    let publicKey = "original-fixture-hub";
    server = createServer({ key, cert: issued }, (req, res) => {
      if (req.url === "/health") { res.end(JSON.stringify({ ok: true, publicKey })); return; }
      if (req.url === "/certs/hub.pem" && download) { res.end(download); return; }
      res.writeHead(404).end();
    });
    await new Promise<void>(resolve => server!.listen(0, "127.0.0.1", resolve));
    const origin = "https://127.0.0.1:" + (server.address() as { port: number }).port;
    const url = origin + "/certs/hub.pem";
    const script = "scripts/check-relay-certificate-renewal.ts";
    const linkedCheckout = join(directory, "checkout");
    await symlink(process.cwd(), linkedCheckout, process.platform === "win32" ? "junction" : "dir");
    const linkedScript = join(linkedCheckout, script);
    const run = (downloadUrl?: string, issuedName = "issued.pem", entry = script) => promisify(execFile)(process.execPath,
      ["--import", "tsx", entry, origin, "original-fixture-hub",
        join(directory, "previous.pem"), join(directory, issuedName), ...(downloadUrl === undefined ? [] : [downloadUrl])],
      { env: { ...process.env, NODE_EXTRA_CA_CERTS: join(directory, "ca.pem") }, timeout: 10_000 });
    const runLive = (minimumHours = "48", downloadUrl?: string) => promisify(execFile)(process.execPath,
      ["--import", "tsx", script, "--live", origin, "original-fixture-hub", minimumHours,
        ...(downloadUrl === undefined ? [] : [downloadUrl])],
      { env: { ...process.env, NODE_EXTRA_CA_CERTS: join(directory, "ca.pem") }, timeout: 10_000 });

    const expected = new X509Certificate(issued);
    expect(JSON.parse((await run(url)).stdout)).toEqual({
      fingerprint256: expected.fingerprint256,
      expiresAt: new Date(expected.validTo).toISOString(),
    });
    expect(JSON.parse((await run(url, "issued.pem", linkedScript)).stdout).fingerprint256).toBe(expected.fingerprint256);
    expect(JSON.parse((await runLive("48", url)).stdout)).toEqual({
      fingerprint256: expected.fingerprint256,
      expiresAt: new Date(expected.validTo).toISOString(),
    });
    await expect(runLive("0")).rejects.toThrow("Minimum remaining validity");
    await expect(run("")).rejects.toThrow("Invalid URL");
    download = undefined;
    await expect(run(url)).rejects.toThrow("Certificate download returned HTTP 404");
    await expect(run()).resolves.toBeDefined();
    download = previous;
    await expect(run(url)).rejects.toThrow("Certificate download did not contain the issued leaf");
    await expect(runLive("48", url)).rejects.toThrow("download and live relay are serving different leaves");
    server.setSecureContext({ key, cert: previous });
    await expect(runLive("48", url)).rejects.toThrow("within 48 hours");
    await expect(runLive("2")).resolves.toBeDefined();
    download = issued;
    await expect(runLive("48", url)).rejects.toThrow("download and live relay are serving different leaves");
    await expect(run(url)).rejects.toThrow("managed_relay_probe_certificate_mismatch");
    server.setSecureContext({ key, cert: issued });
    publicKey = "different-fixture-hub";
    await expect(runLive()).rejects.toThrow("managed_relay_probe_identity_mismatch");
    await expect(run(url)).rejects.toThrow("managed_relay_probe_identity_mismatch");
    await expect(run(url, "issued.pem", linkedScript)).rejects.toThrow("managed_relay_probe_identity_mismatch");
    await expect(run(undefined, "previous.pem")).rejects.toThrow("extend the previous expiry");
  } finally {
    if (server) await new Promise<void>((resolve, reject) => server!.close(error => error ? reject(error) : resolve()));
    await rm(directory, { recursive: true, force: true });
  }
}, 30_000);
