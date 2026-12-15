import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:https";
import os from "node:os";
import path from "node:path";
import { test, expect } from "@playwright/test";
import { HubServer } from "../../src/hub/server.js";
import { fixtureInvitation, preparePairing } from "./fixtures/pairing-invite.js";
import { pairingLink } from "../src/pairing-link.js";
import { selectConversation, waitForClientOnline } from "./fixtures/mobile.js";

test.use({ serviceWorkers: "block" });

test("shows localized relay certificate expiry alert in desktop and mobile UI and clears after verified renewal (#721)", async ({ browser }, info) => {
  test.setTimeout(90_000);
  const root = await mkdtemp(path.join(os.tmpdir(), "relay-cert-ui-"));
  const certDir = path.join(root, "certs");
  const hubDir = path.join(root, "hub");
  let relayServer: Server | undefined;
  let hub: HubServer | undefined;
  try {
    execFileSync("mkdir", ["-p", certDir, hubDir]);
    const openssl = (...args: string[]) => execFileSync("openssl", args, { cwd: certDir, stdio: "ignore" });
    openssl("req", "-new", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "30", "-keyout", "ca.key", "-out", "ca.pem", "-subj", "/CN=fixture-ca", "-addext", "basicConstraints=critical,CA:TRUE");
    openssl("req", "-new", "-newkey", "rsa:2048", "-nodes", "-keyout", "relay.key", "-out", "relay.csr", "-subj", "/CN=relay");
    await writeFile(path.join(certDir, "relay.ext"), "subjectAltName=IP:127.0.0.1\nextendedKeyUsage=serverAuth\n");
    openssl("x509", "-req", "-in", "relay.csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial", "-out", "short.pem", "-extfile", "relay.ext", "-days", "1");
    openssl("x509", "-req", "-in", "relay.csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial", "-out", "renewed.pem", "-extfile", "relay.ext", "-days", "5");

    const [ca, key, shortCert, renewedCert] = await Promise.all([
      readFile(path.join(certDir, "ca.pem"), "utf8"),
      readFile(path.join(certDir, "relay.key")),
      readFile(path.join(certDir, "short.pem")),
      readFile(path.join(certDir, "renewed.pem")),
    ]);

    let servedPublicKey = "";
    relayServer = createServer({ key, cert: shortCert }, (req, res) => {
      if (req.url === "/health") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, publicKey: servedPublicKey }));
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => relayServer!.listen(0, "127.0.0.1", resolve));
    const relayOrigin = `https://127.0.0.1:${(relayServer.address() as { port: number }).port}`;

    await writeFile(
      path.join(hubDir, "config.json"),
      JSON.stringify({
        routeMonitor: {
          routes: [{ name: "VPS", label: "PublicRelay", url: relayOrigin }],
          botId: "fixture",
          conversationId: "conv-1",
        },
      }),
    );

    let shiftHours = 0;
    hub = await HubServer.start({
      stateDir: hubDir,
      clientDir: path.resolve("dist"),
      relayCertMonitor: {
        allowLoopback: true,
        ca,
        initialDelayMs: 600_000,
        intervalMs: 600_000,
        now: () => Date.now() + shiftHours * 3_600_000,
        warningHours: 48,
        imminentHours: 12,
      },
    });
    servedPublicKey = hub.auth.publicKey;
    await hub.profile.update({ name: "Studio", revision: (await hub.profile.read()).revision });
    await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('fixture','Fixture Bot','fixture',1)");
    const conversation = await hub.store.createConversation("owner", ["fixture"], "Relay Cert Check", "fixture");
    await hub.store.publishBotMessage("fixture", {
      conversationId: conversation.id,
      blocks: [{ type: "text", text: "Hello from fixture bot." }],
      status: "complete",
    });

    const shotDir = process.env.RELAY_CERT_SCREENSHOT_DIR;

    // 1. Trigger expiring alert and verify live push + desktop/phone screenshots in zh-CN.
    const zhCtx = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: "zh-CN", serviceWorkers: "block" });
    const zhPage = await zhCtx.newPage();
    await zhPage.goto(hub.url);
    await preparePairing(zhPage, hub);
    await zhPage.getByRole("button", { name: "配对此设备", exact: true }).click();
    await hub.auth.approve(await zhPage.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
    await zhPage.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
    await waitForClientOnline(zhPage);
    await selectConversation(zhPage, conversation.title);

    const alerts = await hub.relayCertMonitor.tick();
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.status).toBe("expiring");

    const zhBanner = zhPage.locator(".relay-cert-banner");
    await expect(zhBanner).toBeVisible();
    await expect(zhBanner).toHaveAttribute("data-relay-cert-status", "expiring");
    await expect(zhBanner).toContainText("Studio");
    await expect(zhBanner).toContainText("PublicRelay");
    await expect(zhBanner.locator("summary")).toContainText("中转证书即将过期");
    const dismiss = zhBanner.getByRole("button", { name: "关闭提示", exact: true });
    const checkLayout = async () => {
      await expect(dismiss).toBeVisible();
      const message = zhPage.getByText("Hello from fixture bot.", { exact: true }).last();
      await expect(message).toBeVisible();
      await expect.poll(async () => {
        const bannerBox = await zhBanner.boundingBox();
        const textBox = await message.boundingBox();
        return Boolean(bannerBox && textBox && bannerBox.y + bannerBox.height <= textBox.y);
      }).toBe(true);
      expect(await zhBanner.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    };
    await checkLayout();
    await zhBanner.locator("summary").click();
    await expect(zhBanner.locator(".relay-cert-banner-text")).toContainText("检查续期与中转实际下发的证书");
    await expect(zhBanner.getByRole("button", { name: "检查连接状态与线路" })).toBeVisible();
    await checkLayout();
    await zhBanner.locator("summary").click();
    if (shotDir) await zhPage.screenshot({ path: path.join(shotDir, "desktop-zh.png"), animations: "disabled" });

    // 1b. Dispatching `tarocub-navigate` with `host_relay_cert` under the real
    // HostApp shell must open Connection settings (never select a nonexistent chat).
    const runtimeHostId = `hub_${createHash("sha256").update(Buffer.from(hub.auth.publicKey, "base64")).digest("hex")}`;
    await zhPage.evaluate(({ hostId, alertId }) => {
      window.dispatchEvent(new CustomEvent("tarocub-navigate", {
        detail: { hostId, conversationId: "host_relay_cert", messageId: alertId },
        cancelable: true,
      }));
    }, { hostId: runtimeHostId, alertId: alerts[0]!.id });
    const connectionDialog = zhPage.getByRole("dialog");
    await expect(connectionDialog).toBeVisible();
    await expect(connectionDialog).toContainText(/连接|公共中转|VPS|路线/);
    await zhPage.keyboard.press("Escape");
    await expect(connectionDialog).toBeHidden();

    await zhPage.setViewportSize({ width: 390, height: 844 });
    await zhPage.waitForTimeout(150);
    const zhToggle = zhPage.getByRole("button", { name: /会话提示/ });
    if (await zhToggle.isVisible().catch(() => false)) await zhToggle.click();
    await expect(zhBanner).toBeVisible();
    if (shotDir) await zhPage.screenshot({ path: path.join(shotDir, "phone-zh.png"), animations: "disabled" });

    // 2. Pair an English context (en-US): receives persisted active alert in `ready` frame immediately.
    const enCtx = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: "en-US", serviceWorkers: "block" });
    const enPage = await enCtx.newPage();
    await enPage.goto(hub.url);
    const enInvite = await fixtureInvitation(hub);
    await enPage.getByRole("button", { name: "Paste connection details", exact: true }).click();
    await enPage.getByLabel("Pairing information", { exact: true }).fill(pairingLink({
      v: 1,
      kind: "connect",
      hubPublicKey: hub.auth.publicKey,
      invite: enInvite.invite,
      routes: [{ name: "Direct", url: hub.url }],
    }));
    await enPage.getByRole("button", { name: "Use pairing information", exact: true }).click();
    await enPage.getByRole("button", { name: "Pair this device", exact: true }).click();
    await hub.auth.approve(await enPage.getByLabel("Pairing code", { exact: true }).innerText(), "local-owner");
    await enPage.getByLabel("Pairing code", { exact: true }).waitFor({ state: "hidden" });
    await waitForClientOnline(enPage);
    await enPage.getByText(conversation.title, { exact: true }).first().click();

    const enBanner = enPage.locator(".relay-cert-banner");
    await expect(enBanner).toBeVisible();
    await expect(enBanner).toContainText("Studio");
    await expect(enBanner).toContainText("PublicRelay");
    await expect(enBanner).toContainText("Check certificate renewal and the certificate actually served by the relay.");
    if (shotDir) await enPage.screenshot({ path: path.join(shotDir, "desktop-en.png"), animations: "disabled" });

    await enPage.setViewportSize({ width: 390, height: 844 });
    await enPage.waitForTimeout(150);
    const enToggle = enPage.getByRole("button", { name: /Conversation notices|Session notices/i });
    if (await enToggle.isVisible().catch(() => false)) await enToggle.click();
    await expect(enBanner).toBeVisible();
    if (shotDir) await enPage.screenshot({ path: path.join(shotDir, "phone-en.png"), animations: "disabled" });

    // 3. The close control applies to this pairing and alert level only.
    await dismiss.click();
    await expect(zhBanner).toHaveCount(0);
    await zhPage.reload();
    await waitForClientOnline(zhPage);
    if (!await zhPage.getByRole("heading", { name: conversation.title, exact: true }).isVisible()) {
      await selectConversation(zhPage, conversation.title);
    }
    await expect(zhPage.getByRole("heading", { name: conversation.title, exact: true })).toBeVisible();
    await expect(zhBanner).toHaveCount(0);
    await expect(enBanner).toBeVisible();

    for (const [hour, status] of [[14, "imminent"], [25, "expired"]] as const) {
      shiftHours = hour;
      expect((await hub.relayCertMonitor.tick())[0]?.status).toBe(status);
      await expect(zhBanner).toHaveAttribute("data-relay-cert-status", status);
      await expect(enBanner).toHaveAttribute("data-relay-cert-status", status);
      await checkLayout();
      if (shotDir) await zhPage.screenshot({ path: path.join(shotDir, `phone-${status}.png`), animations: "disabled" });
      await zhBanner.locator("summary").click();
      await expect(zhBanner.locator(".relay-cert-banner-text")).toBeVisible();
      await checkLayout();
      if (status === "imminent") {
        await zhBanner.getByRole("button", { name: "检查连接状态与线路" }).click();
        await expect(connectionDialog).toBeVisible();
        await zhPage.keyboard.press("Escape");
        await expect(connectionDialog).toBeHidden();
        await zhPage.setViewportSize({ width: 320, height: 568 });
        await checkLayout();
      }
      await dismiss.click();
      await expect(zhBanner).toHaveCount(0);
      await expect(enBanner).toBeVisible();
    }

    // 4. Renew the live certificate on the original route -> banner clears automatically on both clients!
    await zhPage.setViewportSize({ width: 1280, height: 800 });
    await enPage.setViewportSize({ width: 1280, height: 800 });
    relayServer.setSecureContext({ key, cert: renewedCert });
    const afterRenewal = await hub.relayCertMonitor.tick();
    expect(afterRenewal).toEqual([]);
    await expect(zhBanner).toHaveCount(0);
    await expect(enBanner).toHaveCount(0);

    await expect.poll(() => zhPage.evaluate(() => Object.keys(localStorage)
      .some(key => key.startsWith("tarobird.relayCertDismissed.v1:")))).toBe(false);

    await zhCtx.close();
    await enCtx.close();
    await info.attach("relay-cert-ui", { body: JSON.stringify({ relayOrigin, cleared: true }), contentType: "application/json" });
  } finally {
    if (hub) await hub.close();
    if (relayServer) await new Promise<void>((resolve) => { relayServer!.close(() => resolve()); relayServer!.closeAllConnections?.(); });
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
