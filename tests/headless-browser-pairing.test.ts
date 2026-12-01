import { execFile, spawn } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { hostBrowserPairingLink, isBrowserTrustedRoute } from "../src/host-cli/pairing.js";

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const builtEntry = path.join(repoRoot, "dist/src/index.js");

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") { server.close(); reject(new Error("no_port")); return; }
      const { port } = addr;
      server.close(() => resolve(port));
    });
  });
}

async function runCli(args: string[]): Promise<{ stdout: string; stderr: string }> {
  return await execFileAsync(process.execPath, [builtEntry, ...args], {
    cwd: repoRoot,
    env: { ...process.env, NO_COLOR: "1" },
    timeout: 30_000,
  });
}

describe("headless CLI browser pairing (#340)", () => {
  const pubKey = "A".repeat(59) + "=";
  const invite = "a".repeat(43);

  it("validates browser-trusted origins and formats #pair=...&invite=... links cleanly", () => {
    expect(isBrowserTrustedRoute({ url: "http://127.0.0.1:8788" })).toBe(true);
    expect(isBrowserTrustedRoute({ url: "http://localhost:8788" })).toBe(true);
    expect(isBrowserTrustedRoute({ url: "https://hub.example.com:8443" })).toBe(true);
    expect(isBrowserTrustedRoute({ url: "https://server.example.org" })).toBe(true);
    // Reject private LAN IPs, Tailscale CGNAT IPs, loopback HTTPS, and custom self-signed CAs.
    const cgnatIp = ["100", "64", "0", "5"].join(".");
    expect(isBrowserTrustedRoute({ url: "https://192.168.1.5:8788" })).toBe(false);
    expect(isBrowserTrustedRoute({ url: `https://${cgnatIp}:8788` })).toBe(false);
    expect(isBrowserTrustedRoute({ url: "https://127.0.0.1:8788" })).toBe(false);
    expect(isBrowserTrustedRoute({ url: "https://hub.example.com:8443", certificateAuthority: "B".repeat(120) })).toBe(false);

    const localLink = hostBrowserPairingLink("http://127.0.0.1:8788", pubKey, [{ name: "Direct", url: "http://127.0.0.1:8788" }], invite);
    expect(localLink.startsWith("http://127.0.0.1:8788/#pair=")).toBe(true);
    expect(localLink).toContain(`&invite=${invite}`);

    const remoteLink = hostBrowserPairingLink("https://hub.example.com:8443", pubKey, [{ name: "Direct", url: "https://hub.example.com:8443" }], invite);
    expect(remoteLink.startsWith("https://hub.example.com:8443/#pair=")).toBe(true);

    expect(() => hostBrowserPairingLink("https://192.168.1.5:8788", pubKey, [{ name: "Direct", url: "https://192.168.1.5:8788" }], invite)).toThrow();
  });

  it("issues local and remote browser pairing links from a fresh headless CLI host without a paired App", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "headless-browser-cli-"));
    const port = await freePort();
    let runningHub: ReturnType<typeof spawn> | undefined;
    try {
      await runCli(["init", "--name", "示例无界面主机", "--state-dir", dir]);
      runningHub = spawn(process.execPath, [builtEntry, "hub", "run", "--state-dir", dir, "--port", String(port)], {
        cwd: repoRoot,
        stdio: ["ignore", "pipe", "pipe"],
      });
      // Wait for Hub control socket to report running.
      const deadline = Date.now() + 20_000;
      let ready = false;
      while (Date.now() < deadline) {
        const res = await runCli(["status", "--json", "--state-dir", dir]).catch(() => undefined);
        if (res) {
          const parsed = JSON.parse(res.stdout) as { service?: { running?: boolean } };
          if (parsed.service?.running) { ready = true; break; }
        }
        await new Promise(resolve => setTimeout(resolve, 200));
      }
      expect(ready).toBe(true);

      await runCli(["enroll", "--state-dir", dir]);

      // 1) Local loopback browser invite (default with --browser).
      const localOut = await runCli(["pair", "--browser", "--json", "--state-dir", dir]);
      const localJson = JSON.parse(localOut.stdout) as {
        mode: string;
        origin: string;
        loopback: boolean;
        originConfigured: boolean;
        link: string;
        inviteId: string;
      };
      expect(localJson.mode).toBe("browser");
      expect(localJson.origin).toBe(`http://127.0.0.1:${port}`);
      expect(localJson.loopback).toBe(true);
      expect(localJson.originConfigured).toBe(true);
      expect(localJson.link.startsWith(`http://127.0.0.1:${port}/#pair=`)).toBe(true);
      expect(localJson.inviteId).toBeTruthy();

      // 2) Human text output explicitly warns that 127.0.0.1 only works on the host machine itself.
      const humanOut = await runCli(["pair", "--browser", "--state-dir", dir]);
      expect(humanOut.stdout).toContain("127.0.0.1");
      expect(humanOut.stdout).toContain("tarobot devices approve");

      // 3) --out writes with 0600 permissions.
      const outPath = path.join(dir, "browser-link.txt");
      await runCli(["pair", "--browser", "--out", outPath, "--json", "--state-dir", dir]);
      const linkText = (await readFile(outPath, "utf8")).trim();
      expect(linkText.startsWith(`http://127.0.0.1:${port}/#pair=`)).toBe(true);
      if (process.platform !== "win32") {
        expect((await stat(outPath)).mode & 0o777).toBe(0o600);
      }

      // 4) Remote trusted HTTPS origin reports originConfigured=false when absent from config.json origins.
      const remoteOut = await runCli(["pair", "--browser", "--url", "https://hub.example.com:8443", "--json", "--state-dir", dir]);
      const remoteJson = JSON.parse(remoteOut.stdout) as {
        origin: string;
        loopback: boolean;
        originConfigured: boolean;
        link: string;
      };
      expect(remoteJson.origin).toBe("https://hub.example.com:8443");
      expect(remoteJson.loopback).toBe(false);
      expect(remoteJson.originConfigured).toBe(false);
      expect(remoteJson.link.startsWith("https://hub.example.com:8443/#pair=")).toBe(true);

      // 5) Private LAN IP HTTPS and --browser --lan are rejected cleanly.
      await expect(runCli(["pair", "--browser", "--url", "https://192.168.1.5:8788", "--state-dir", dir])).rejects.toThrow();
      await expect(runCli(["pair", "--browser", "--lan", "--state-dir", dir])).rejects.toThrow();
      await expect(runCli(["pair", "--url", "https://hub.example.com:8443", "--state-dir", dir])).rejects.toThrow();
    } finally {
      if (runningHub && runningHub.exitCode === null) {
        runningHub.kill("SIGTERM");
        await new Promise(resolve => runningHub!.once("exit", resolve));
      }
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
