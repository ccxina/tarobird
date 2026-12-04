import { test, expect } from "@playwright/test";
import type { ViteDevServer } from "vite";
import { createServer } from "./fixtures/vite.js";

let server: ViteDevServer;
test.beforeAll(async () => {
  server = await createServer({ server: { host: "127.0.0.1", port: 0 } });
  await server.listen();
});
test.afterAll(async () => {
  await server?.close();
});

test("RoutesEditor warns before saving an unanchored Tailscale IP and RouteFields points to Tailscale QR repair (#370)", async ({ page }) => {
  await page.goto(server.resolvedUrls!.local[0] + "e2e/fixtures/multipath-routes.html");
  await page.getByRole("button", { name: "编辑线路", exact: true }).click();

  // Tailscale help copy explicitly warns against copying raw private-CA URLs, qualifies owner-only LAN sync, and guides members to QR update.
  await expect(page.locator(".routes-editor")).toContainText("扫描二维码更新连接");
  await expect(page.locator(".routes-editor")).toContainText("添加设备 → Tailscale");
  await expect(page.locator(".routes-editor")).toContainText("所有者权限");
  await expect(page.locator(".routes-editor")).toContainText("普通成员设备请直接扫码更新");

  // Initially only already-trusted LAN/VPS routes exist -> no unanchored private-IP warning.
  await expect(page.locator(".routes-editor .settings-warning")).toHaveCount(0);

  // Typing a new Tailscale IP (100.64.0.1) without a saved CA triggers the pre-save warning.
  const vpn = page.getByLabel("主机的 Tailscale 连接地址（可选）", { exact: true });
  await vpn.fill("https://100.64.0.1:8788");
  await expect(page.locator(".routes-editor .settings-warning")).toContainText("主机证书不受信任");
  await expect(page.locator(".routes-editor .settings-warning")).toContainText("扫描二维码更新连接");

  // Switching to a non-private HTTPS domain clears the private-IP warning.
  await vpn.fill("https://tailscale.example.org");
  await expect(page.locator(".routes-editor .settings-warning")).toHaveCount(0);
});

test("LocalConnectionSettings warns not to paste raw private Tailscale/LAN URLs into mobile Edit routes (#370)", async ({ page }) => {
  await page.goto(server.resolvedUrls!.local[0] + "e2e/fixtures/tailscale-pairing.html");
  await page.waitForFunction(() => !!(window as unknown as { tailscaleFixture?: unknown }).tailscaleFixture);
  await page.evaluate(() => {
    const f = (window as unknown as {
      tailscaleFixture: { state: { certificateAuthority: string }; renderSettings(): void };
    }).tailscaleFixture;
    f.state.certificateAuthority = "A".repeat(120);
    f.renderSettings();
  });
  await expect(page.locator(".local-access-addresses")).toContainText("私有 IP 地址不携带主机 TLS 证书");
  // Enable Tailscale and confirm Tailscale-specific warning qualifies owner-only LAN sync and guides members to Add Device -> Tailscale QR.
  await page.getByRole("button", { name: "Tailscale 未开启", exact: true }).click();
  await page.getByRole("button", { name: "开启 Tailscale 访问", exact: true }).click();
  await expect(page.locator(".local-access-addresses")).toContainText("仅所有者设备可通过局域网自动同步");
  await expect(page.locator(".local-access-addresses")).toContainText("切换到「Tailscale」生成二维码");
});

test("Flow A pairing: v2 QR keeps Tailscale CA when switching to the scanned Tailscale candidate, while unimported Tailscale IP omits CA and gives pairing guidance (#370)", async ({ page }) => {
  const key = "MCowBQYDK2VwAyEAAAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=";
  const ca = "A".repeat(120);
  const lanUrl = "https://192.168.1.50:8788";
  const tsUrl = "https://100.64.0.1:8788";
  const unimportedTsUrl = "https://100.64.0.1:9788";
  const v2Link = `tarocub://pair?data=${encodeURIComponent(JSON.stringify({
    v: 2,
    kind: "connect",
    hubPublicKey: key,
    certificateAuthority: ca,
    routes: [
      { name: "Direct", url: lanUrl },
      { name: "Tailscale", url: tsUrl },
    ],
    deployment: "computer",
  }))}&invite=${"i".repeat(43)}`;

  await page.goto(server.resolvedUrls!.local[0] + "e2e/fixtures/native-transport.html");
  await page.waitForFunction(() => !!(window as unknown as { nativeTransportFixture?: unknown }).nativeTransportFixture);

  await page.evaluate(() => {
    const fixture = (window as unknown as {
      nativeTransportFixture: {
        mockIPC(fn: (cmd: string, args?: Record<string, unknown>) => unknown): void;
        renderPairing(props?: Record<string, unknown>): void;
      };
    }).nativeTransportFixture;
    let id = 0;
    const seen: Array<{ origin: string; ca?: string }> = [];
    (window as unknown as { __seen370?: typeof seen }).__seen370 = seen;
    fixture.mockIPC((cmd, args) => {
      if (cmd === "desktop_host") return { available: true, running: true, hostName: "Fixture host" };
      if (cmd === "net_allocate") return `op-${++id}`;
      if (cmd === "net_http_open") {
        const input = args!.input as { origin: string; certificateAuthority?: string };
        seen.push({ origin: input.origin, ca: input.certificateAuthority });
        throw new Error("native_tls_untrusted");
      }
    });
    fixture.renderPairing({ localHostReady: true });
  });

  await page.getByRole("button", { name: "连接已有主机", exact: true }).click();
  await page.getByRole("button", { name: "粘贴连接信息", exact: true }).click();
  await page.getByLabel("配对信息", { exact: true }).fill(v2Link);
  await page.getByRole("button", { name: "使用配对信息", exact: true }).click();

  // Open Manual options and select the 2nd scanned candidate (tsUrl) -> must KEEP scanned CA!
  await page.getByText("手动连接与高级选项", { exact: true }).click();
  await page.getByLabel("Hub 地址", { exact: true }).fill(tsUrl);
  await page.getByRole("button", { name: "配对此设备", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("主机证书不受信任");
  await expect(page.getByRole("alert")).toContainText("重新生成新的 Tailscale 二维码");
  const seenScanned = await page.evaluate(() => (window as unknown as { __seen370: Array<{ origin: string; ca?: string }> }).__seen370.at(-1));
  expect(seenScanned).toEqual({ origin: tsUrl, ca });

  // Now enter an unimported Tailscale IP:port -> must DROP CA and show missing-CA pairing guidance!
  await page.getByLabel("Hub 地址", { exact: true }).fill(unimportedTsUrl);
  await page.getByRole("button", { name: "配对此设备", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("手动输入或修改 Tailscale IP 不会携带主机的私有 TLS 证书");
  const seenManual = await page.evaluate(() => (window as unknown as { __seen370: Array<{ origin: string; ca?: string }> }).__seen370.at(-1));
  expect(seenManual).toEqual({ origin: unimportedTsUrl, ca: undefined });
});

test("Flow A dual-probe v2 QR: LAN local_network_permission_denied preserves LAN evidence AND surfaces observed Tailscale TLS rejection + QR recovery (#370)", async ({ page }) => {
  const key = "MCowBQYDK2VwAyEAAAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=";
  const ca = "A".repeat(120);
  const lanUrl = "https://192.168.1.50:8788";
  const tsUrl = "https://100.64.0.1:8788";
  const v2Link = `tarocub://pair?data=${encodeURIComponent(JSON.stringify({
    v: 2,
    kind: "connect",
    hubPublicKey: key,
    certificateAuthority: ca,
    routes: [
      { name: "Direct", url: lanUrl },
      { name: "Tailscale", url: tsUrl },
    ],
    deployment: "computer",
  }))}&invite=${"i".repeat(43)}`;

  await page.goto(server.resolvedUrls!.local[0] + "e2e/fixtures/native-transport.html");
  await page.waitForFunction(() => !!(window as unknown as { nativeTransportFixture?: unknown }).nativeTransportFixture);

  await page.evaluate(({ lanUrl, tsUrl }) => {
    const fixture = (window as unknown as {
      nativeTransportFixture: {
        mockIPC(fn: (cmd: string, args?: Record<string, unknown>) => unknown): void;
        renderPairing(props?: Record<string, unknown>): void;
      };
    }).nativeTransportFixture;
    let id = 0;
    const probed: string[] = [];
    (window as unknown as { __probed370?: string[] }).__probed370 = probed;
    fixture.mockIPC((cmd, args) => {
      if (cmd === "desktop_host") return { available: true, running: true, hostName: "Fixture host" };
      if (cmd === "net_allocate") return `dual-${++id}`;
      if (cmd === "net_http_open") {
        const input = args!.input as { origin: string };
        probed.push(input.origin);
        if (input.origin === lanUrl) throw new Error("local_network_permission_denied");
        if (input.origin === tsUrl) throw new Error("native_tls_untrusted");
      }
    });
    fixture.renderPairing({ localHostReady: true });
  }, { lanUrl, tsUrl });

  await page.getByRole("button", { name: "连接已有主机", exact: true }).click();
  await page.getByRole("button", { name: "粘贴连接信息", exact: true }).click();
  await page.getByLabel("配对信息", { exact: true }).fill(v2Link);
  await page.getByRole("button", { name: "使用配对信息", exact: true }).click();
  await page.getByRole("button", { name: "配对此设备", exact: true }).click();

  const alert = page.getByRole("alert");
  await expect(alert).toContainText("本地网络");
  await expect(alert).toContainText("主机证书不受信任");
  await expect(alert).toContainText("重新生成新的 Tailscale 二维码");
  const probed = await page.evaluate(() => (window as unknown as { __probed370: string[] }).__probed370);
  expect(probed).toContain(lanUrl);
  expect(probed).toContain(tsUrl);
});

test("Flow A three-route v2 QR: LAN permission denied + Tailscale & VPS both tls-untrusted retains Tailscale QR recovery and notes relay/public cert rejection (#370)", async ({ page }) => {
  const key = "MCowBQYDK2VwAyEAAAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=";
  const ca = "A".repeat(120);
  const lanUrl = "https://192.168.1.50:8788";
  const tsUrl = "https://100.64.0.1:8788";
  const vpsUrl = "https://relay.example.test";
  const v2Link = `tarocub://pair?data=${encodeURIComponent(JSON.stringify({
    v: 2,
    kind: "connect",
    hubPublicKey: key,
    certificateAuthority: ca,
    routes: [
      { name: "Direct", url: lanUrl },
      { name: "Tailscale", url: tsUrl },
      { name: "VPS", url: vpsUrl },
    ],
    deployment: "computer",
  }))}&invite=${"i".repeat(43)}`;

  await page.goto(server.resolvedUrls!.local[0] + "e2e/fixtures/native-transport.html");
  await page.waitForFunction(() => !!(window as unknown as { nativeTransportFixture?: unknown }).nativeTransportFixture);

  await page.evaluate(({ lanUrl, tsUrl, vpsUrl }) => {
    const fixture = (window as unknown as {
      nativeTransportFixture: {
        mockIPC(fn: (cmd: string, args?: Record<string, unknown>) => unknown): void;
        renderPairing(props?: Record<string, unknown>): void;
      };
    }).nativeTransportFixture;
    let id = 0;
    const probed: string[] = [];
    (window as unknown as { __probed3?: string[] }).__probed3 = probed;
    fixture.mockIPC((cmd, args) => {
      if (cmd === "desktop_host") return { available: true, running: true, hostName: "Fixture host" };
      if (cmd === "net_allocate") return `tri-${++id}`;
      if (cmd === "net_http_open") {
        const input = args!.input as { origin: string };
        probed.push(input.origin);
        if (input.origin === lanUrl) throw new Error("local_network_permission_denied");
        if (input.origin === tsUrl || input.origin === vpsUrl) throw new Error("native_tls_untrusted");
      }
    });
    fixture.renderPairing({ localHostReady: true });
  }, { lanUrl, tsUrl, vpsUrl });

  await page.getByRole("button", { name: "连接已有主机", exact: true }).click();
  await page.getByRole("button", { name: "粘贴连接信息", exact: true }).click();
  await page.getByLabel("配对信息", { exact: true }).fill(v2Link);
  await page.getByRole("button", { name: "使用配对信息", exact: true }).click();
  await page.getByRole("button", { name: "配对此设备", exact: true }).click();

  const alert = page.getByRole("alert");
  await expect(alert).toContainText("本地网络");
  await expect(alert).toContainText("重新生成新的 Tailscale 二维码");
  await expect(alert).toContainText("中转或公网线路也因证书不受信任被拒绝");
  const probed = await page.evaluate(() => (window as unknown as { __probed3: string[] }).__probed3);
  expect(probed).toEqual(expect.arrayContaining([lanUrl, tsUrl, vpsUrl]));
});
