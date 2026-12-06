import { test, expect, type Locator, type Page } from "@playwright/test";
import { createHash, generateKeyPairSync, randomBytes, sign as cryptoSign } from "node:crypto";
import http from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  OFFICIAL_PLUGIN_CATALOG_CAPABILITY,
  type OfficialPluginCatalog,
  type OfficialPluginCatalogEntry,
} from "../../src/client-protocol/plugin-catalog.js";
import { pluginManifestSchema } from "../../src/client-protocol/plugins.js";
import { HubServer } from "../../src/hub/server.js";
import { preparePairing } from "./fixtures/pairing-invite.js";
import { mobileHome, openWorkspacePage } from "./fixtures/mobile.js";

function createTestMinisignKeypair() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const spki = publicKey.export({ format: "der", type: "spki" });
  const rawPub = spki.subarray(spki.length - 32);
  const keyId = randomBytes(8);
  const pubPayload = Buffer.concat([Buffer.from("Ed", "ascii"), keyId, rawPub]).toString("base64");
  const rawPublicKey = `untrusted comment: e2e test minisign key\n${pubPayload}`;
  const encodedPublicKey = Buffer.from(`${rawPublicKey}\n`, "utf8").toString("base64");
  return { keyId, privateKey, encodedPublicKey };
}

function signMinisign(data: Buffer, keypair: ReturnType<typeof createTestMinisignKeypair>, catalogVersion: number, purpose?: string) {
  const trustedComment = purpose ?? `catalog:official-v1\tcatalog_version:${catalogVersion}\tfile:official-catalog.v1.json`;
  const digest = createHash("blake2b512").update(data).digest();
  const rawSig = cryptoSign(null, digest, keypair.privateKey);
  const globalSig = cryptoSign(
    null,
    Buffer.concat([rawSig, Buffer.from(trustedComment, "utf8")]),
    keypair.privateKey,
  );
  const sigLine = Buffer.concat([Buffer.from("ED", "ascii"), keypair.keyId, rawSig]).toString("base64");
  const text = [
    "untrusted comment: e2e test catalog sig",
    sigLine,
    `trusted comment: ${trustedComment}`,
    globalSig.toString("base64"),
  ].join("\n");
  return Buffer.from(`${text}\n`, "utf8").toString("base64");
}

function buildPluginEntry(options: {
  id: string;
  name: string;
  nameZh: string;
  version: string;
  html: string;
  downloadUrl: string;
  capabilities?: OfficialPluginCatalogEntry["manifest"]["capabilities"];
  domains?: string[];
  compatibility?: OfficialPluginCatalogEntry["compatibility"];
}): OfficialPluginCatalogEntry {
  const bytes = Buffer.from(options.html, "utf8");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  return {
    manifest: {
      schemaVersion: 1,
      id: options.id,
      name: options.name,
      nameZh: options.nameZh,
      version: options.version,
      description: `${options.name} official test plugin`,
      descriptionZh: `${options.nameZh}官方测试扩展`,
      icon: "sparkles",
      source: { repository: "cloveric/tarobird-plugins", commit: "123456789abc" },
      artifact: { sha256, sizeBytes: bytes.byteLength },
      entry: `${options.id}-${options.version}.html`,
      platforms: ["desktop", "phone"],
      contributions: [
        { kind: "side-panel", id: "main", title: options.name, titleZh: options.nameZh, icon: "sparkles" },
      ],
      domains: options.domains ?? [],
      capabilities: options.capabilities ?? ["theme.read"],
      requiresHost: false,
      official: true,
    },
    download: { url: options.downloadUrl },
    ...(options.compatibility ? { compatibility: options.compatibility } : {}),
  };
}

test.describe("Official Plugin Catalog Discovery & Updates (#385)", () => {
  test("discovers new official plugins & updates without upgrading TaroBird, enforces compatibility, consent, integrity, invalid-signature rejection, and offline fallback", async ({ page }) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width: 1280, height: 820 });

    const root = await mkdtemp(path.join(os.tmpdir(), "official-catalog-e2e-"));
    const keypair = createTestMinisignKeypair();

    const weatherV1Html = "<!doctype html><html><body><main id=\"plugin-root\" data-version=\"1.0.0\">Weather Card v1.0.0</main></body></html>";
    const weatherV2Html = "<!doctype html><html><body><main id=\"plugin-root\" data-version=\"1.1.0\">Weather Card v1.1.0</main></body></html>";
    const weatherV2TamperedSameLen = "<!doctype html><html><body><main id=\"plugin-root\" data-version=\"1.1.0\">Weather Card X1.1.0</main></body></html>";
    expect(Buffer.byteLength(weatherV2TamperedSameLen)).toBe(Buffer.byteLength(weatherV2Html));
    const unitHelperHtml = "<!doctype html><html><body><main id=\"plugin-root\" data-version=\"1.0.0\">Unit Helper v1.0.0</main></body></html>";

    let catalogBytes = Buffer.alloc(0);
    let signatureText = "";
    let servedWeatherV2 = weatherV2Html;

    const fixtureServer = http.createServer((req, res) => {
      if (req.url === "/official-catalog.v1.json") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(catalogBytes);
        return;
      }
      if (req.url === "/official-catalog.v1.json.sig") {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end(signatureText);
        return;
      }
      if (req.url === "/weather-card-1.0.0.html") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(weatherV1Html);
        return;
      }
      if (req.url === "/weather-card-1.1.0.html") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(servedWeatherV2);
        return;
      }
      if (req.url === "/unit-helper-1.0.0.html") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(unitHelperHtml);
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });

    await new Promise<void>((resolve) => fixtureServer.listen(0, "127.0.0.1", () => resolve()));
    let fixtureClosed = false;
    const closeFixture = async () => {
      if (fixtureClosed) return;
      fixtureClosed = true;
      await new Promise<void>((resolve) => fixtureServer.close(() => resolve()));
    };
    const origin = `http://127.0.0.1:${(fixtureServer.address() as { port: number }).port}`;

    const publishCatalog = (version: number, entries: OfficialPluginCatalogEntry[], invalidSignature = false) => {
      const payload: OfficialPluginCatalog = {
        schemaVersion: 1,
        catalogVersion: version,
        publishedAt: "2026-12-02T12:00:00Z",
        repository: "cloveric/tarobird-plugins",
        entries,
      };
      catalogBytes = Buffer.from(JSON.stringify(payload, null, 2), "utf8");
      signatureText = invalidSignature
        ? signMinisign(Buffer.from("invalid-payload", "utf8"), keypair, version)
        : signMinisign(catalogBytes, keypair, version);
    };

    const weatherV1 = buildPluginEntry({
      id: "tarobird.weather-card",
      name: "Weather Card",
      nameZh: "天气卡片",
      version: "1.0.0",
      html: weatherV1Html,
      downloadUrl: `${origin}/weather-card-1.0.0.html`,
      capabilities: ["theme.read", "network.domains"],
      domains: ["api.open-meteo.com"],
      compatibility: {
        minClientVersion: "1.7.0",
        minHostVersion: "1.7.0",
        requiredHostCapabilities: [OFFICIAL_PLUGIN_CATALOG_CAPABILITY],
        platforms: ["desktop"],
        runtimes: ["electron", "web-chromium"],
      },
    });
    const weatherV2 = buildPluginEntry({
      id: "tarobird.weather-card",
      name: "Weather Card",
      nameZh: "天气卡片",
      version: "1.1.0",
      html: weatherV2Html,
      downloadUrl: `${origin}/weather-card-1.1.0.html`,
      capabilities: ["theme.read", "network.domains", "clipboard.write"],
      domains: ["api.open-meteo.com"],
      compatibility: {
        minClientVersion: "1.7.0",
        minHostVersion: "1.7.0",
        requiredHostCapabilities: [OFFICIAL_PLUGIN_CATALOG_CAPABILITY],
        platforms: ["desktop"],
        runtimes: ["electron", "web-chromium"],
      },
    });
    const unitHelper = buildPluginEntry({
      id: "tarobird.unit-helper",
      name: "Unit Helper",
      nameZh: "单位换算",
      version: "1.0.0",
      html: unitHelperHtml,
      downloadUrl: `${origin}/unit-helper-1.0.0.html`,
      compatibility: {
        minClientVersion: "1.7.0",
        minHostVersion: "1.7.0",
        platforms: ["desktop", "phone"],
        runtimes: ["electron", "web-chromium"],
      },
    });
    const futureClientPlugin = buildPluginEntry({
      id: "tarobird.future-client",
      name: "Future Client Plugin",
      nameZh: "未来客户端插件",
      version: "1.0.0",
      html: weatherV1Html,
      downloadUrl: `${origin}/weather-card-1.0.0.html`,
      compatibility: { minClientVersion: "99.0.0" },
    });
    const futureHostPlugin = buildPluginEntry({
      id: "tarobird.future-host",
      name: "Future Host Plugin",
      nameZh: "未来主机插件",
      version: "1.0.0",
      html: weatherV1Html,
      downloadUrl: `${origin}/weather-card-1.0.0.html`,
      compatibility: { minHostVersion: "99.0.0" },
    });
    const electronOnlyPlugin = buildPluginEntry({
      id: "tarobird.electron-only",
      name: "Electron Only Plugin",
      nameZh: "仅限桌面壳插件",
      version: "1.0.0",
      html: weatherV1Html,
      downloadUrl: `${origin}/weather-card-1.0.0.html`,
      compatibility: { runtimes: ["electron"] },
    });

    // Catalog v1: 1 compatible new plugin + 3 incompatible plugins (client, host, runtime).
    publishCatalog(1, [weatherV1, futureClientPlugin, futureHostPlugin, electronOnlyPlugin]);

    const hub = await HubServer.start({
      stateDir: path.join(root, "hub"),
      clientDir: path.resolve("dist"),
      pluginArtifactsDir: path.resolve("../dist/plugins"),
      officialPluginCatalog: {
        publicKey: keypair.encodedPublicKey,
        catalogUrl: `${origin}/official-catalog.v1.json`,
        signatureUrl: `${origin}/official-catalog.v1.json.sig`,
        allowedOrigins: [origin],
        hostVersion: "1.7.0",
      },
    });

    try {
      await hub.profile.update({ name: "官方目录主机", revision: 0 });
      await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('alpha','Alpha Bot','fixture',1)");
      await hub.store.createConversation("owner", ["alpha"], "插件目录验收", "catalog_chat");

      await page.goto(hub.url);
      await preparePairing(page, hub);
      await page.getByRole("button", { name: "配对此设备", exact: true }).click();
      await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
      await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
      await expect(page.getByRole("heading", { name: "插件目录验收", level: 1 })).toBeVisible();

      // 1. Open Plugin Center -> catalog v1 auto-refreshes; compatible new plugin appears (NOT auto-installed!), incompatible plugins are hidden.
      await openWorkspacePage(page, "插件市场");
      const modal = page.locator("dialog.plugins-modal-dialog[open]");
      await expect(modal).toBeVisible();
      const weatherCard = modal.locator('[data-plugin-id="tarobird.weather-card"]').first();
      await expect(weatherCard).toBeVisible({ timeout: 15_000 });
      await expect(weatherCard).toContainText("v1.0.0");
      await expect(modal.getByRole("tab", { name: /已安装/ }).locator(".plugins-tab-count")).toHaveText("0");
      await expect(modal.locator('[data-plugin-id="tarobird.future-client"]')).toHaveCount(0);
      await expect(modal.locator('[data-plugin-id="tarobird.future-host"]')).toHaveCount(0);
      await expect(modal.locator('[data-plugin-id="tarobird.electron-only"]')).toHaveCount(0);

      // 2. Install Weather Card v1.0.0 after reviewing requested capabilities & domains -> opens & runs in sandbox!
      await weatherCard.getByRole("button", { name: "下载并安装" }).click();
      const consent = modal.locator(".plugin-consent-box");
      await expect(consent).toContainText("确认安装「天气卡片」v1.0.0");
      await expect(consent).toContainText("api.open-meteo.com");
      await consent.getByRole("button", { name: "确认并安装" }).click();
      await expect(modal.getByRole("tab", { name: /已安装/ }).locator(".plugins-tab-count")).toHaveText("1", { timeout: 15_000 });
      await weatherCard.getByRole("button", { name: "打开" }).click();
      await expect(modal).toHaveCount(0);

      await expect.poll(async () => {
        const guest = page.frames().find((f) => f.url() === "about:srcdoc");
        if (!guest) return null;
        return guest.evaluate(() => document.getElementById("plugin-root")?.textContent ?? "").catch(() => null);
      }, { timeout: 10_000 }).toBe("Weather Card v1.0.0");
      await page.locator("aside.conversation-side-panel.plugin-side-panel").getByRole("button", { name: "关闭侧边面板", exact: true }).click();

      // 3. Publish catalog v2 (new plugin Unit Helper + Weather Card update to v1.1.0) against the SAME running App & Host!
      publishCatalog(2, [weatherV2, unitHelper, futureClientPlugin]);
      await openWorkspacePage(page, "插件市场");
      await expect(modal).toBeVisible();
      await expect(modal.locator('[data-plugin-id="tarobird.unit-helper"]').first()).toBeVisible({ timeout: 15_000 });
      // Unit Helper is NOT auto-installed; Weather Card stays at v1.0.0 until approved, showing update action + target version v1.1.0!
      await expect(modal.getByRole("tab", { name: /已安装/ }).locator(".plugins-tab-count")).toHaveText("1");
      await expect(weatherCard).toContainText("v1.0.0");
      await expect(weatherCard).toContainText("可更新 v1.1.0");
      const updateBtn = weatherCard.getByRole("button", { name: "更新到 v1.1.0" });
      await expect(updateBtn).toBeVisible();

      // 4. Mismatched artifact hash during update is rejected safely; installed v1.0.0 remains intact!
      servedWeatherV2 = weatherV2TamperedSameLen;
      await updateBtn.click();
      await expect(consent).toContainText("确认更新「天气卡片」v1.0.0 → v1.1.0");
      await expect(consent).toContainText("写入剪贴板");
      await consent.getByRole("button", { name: "确认并更新" }).click();
      await expect(consent.locator(".plugins-feedback.is-error")).toContainText("SHA-256", { timeout: 15_000 });
      await consent.locator(".plugin-consent-actions").getByRole("button", { name: "取消", exact: true }).click();
      await expect(weatherCard).toContainText("v1.0.0");
      await expect(weatherCard).toContainText("可更新 v1.1.0");

      // 5. Restore valid v1.1.0 bundle -> explicit approval upgrades Weather Card to v1.1.0 & sandbox renders v1.1.0!
      servedWeatherV2 = weatherV2Html;
      await updateBtn.click();
      await consent.getByRole("button", { name: "确认并更新" }).click();
      await expect(modal.locator(".plugins-feedback").last()).toContainText("已更新插件「天气卡片」至 v1.1.0", { timeout: 15_000 });
      await expect(weatherCard).toContainText("v1.1.0");
      await expect(weatherCard.getByRole("button", { name: "更新到 v1.1.0" })).toHaveCount(0);

      // 6. Serve invalid catalog signature -> click Refresh -> rejected safely, last verified catalog & installed plugin stay intact!
      publishCatalog(3, [weatherV2], true);
      await modal.getByRole("button", { name: "刷新目录", exact: true }).click();
      await expect(modal.locator(".plugins-catalog-notice.is-error")).toContainText("官方插件目录签名校验未通过", { timeout: 15_000 });
      await expect(modal.locator('[data-plugin-id="tarobird.unit-helper"]').first()).toBeVisible();
      await expect(weatherCard).toContainText("v1.1.0");

      // 7. Stop fixture server (offline), reload entire page, launch installed Weather Card directly from header BEFORE opening Plugin Center,
      //    then reopen Plugin Center -> last verified catalog stays usable & installed v1.1.0 stays runnable!
      await closeFixture();
      await page.reload();
      await expect(page.getByRole("heading", { name: "插件目录验收", level: 1 })).toBeVisible({ timeout: 20_000 });

      // Direct launch from header without opening Plugin Center first (verifies cache-only Hub minisign re-verification).
      await page.locator(".conversation-header .plugin-panel-trigger").first().click();
      await expect.poll(async () => {
        const guest = page.frames().find((f) => f.url() === "about:srcdoc");
        if (!guest) return null;
        return guest.evaluate(() => document.getElementById("plugin-root")?.textContent ?? "").catch(() => null);
      }, { timeout: 10_000 }).toBe("Weather Card v1.1.0");
      await page.locator("aside.conversation-side-panel.plugin-side-panel").getByRole("button", { name: "关闭侧边面板", exact: true }).click();

      await openWorkspacePage(page, "插件市场");
      await expect(modal).toBeVisible();
      await expect(modal.locator(".plugins-catalog-notice")).toContainText("无法连接官方插件目录", { timeout: 15_000 });
      await expect(modal.locator('[data-plugin-id="tarobird.unit-helper"]').first()).toBeVisible();
      await expect(modal.locator('[data-plugin-id="tarobird.weather-card"]').first()).toContainText("v1.1.0");
    } finally {
      await page.close();
      await hub.close();
      await closeFixture();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("keeps committed v1 runnable offline after QuotaExceededError during v2 update and after 21+ catalog releases without updating", async ({ page }) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width: 1280, height: 820 });

    const root = await mkdtemp(path.join(os.tmpdir(), "official-catalog-durability-e2e-"));
    const keypair = createTestMinisignKeypair();
    const weatherV1Html = "<!doctype html><html><body><main id=\"plugin-root\" data-version=\"1.0.0\">Weather Durable v1.0.0</main></body></html>";
    const weatherV2Html = "<!doctype html><html><body><main id=\"plugin-root\" data-version=\"1.1.0\">Weather Durable v1.1.0</main></body></html>";

    let catalogBytes = Buffer.alloc(0);
    let signatureText = "";
    const fixtureServer = http.createServer((req, res) => {
      if (req.url === "/official-catalog.v1.json") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(catalogBytes);
        return;
      }
      if (req.url === "/official-catalog.v1.json.sig") {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end(signatureText);
        return;
      }
      if (req.url === "/weather-1.0.0.html") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(weatherV1Html);
        return;
      }
      if (req.url === "/weather-1.1.0.html") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(weatherV2Html);
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });

    await new Promise<void>((resolve) => fixtureServer.listen(0, "127.0.0.1", () => resolve()));
    let fixtureClosed = false;
    const closeFixture = async () => {
      if (fixtureClosed) return;
      fixtureClosed = true;
      await new Promise<void>((resolve) => fixtureServer.close(() => resolve()));
    };
    const origin = `http://127.0.0.1:${(fixtureServer.address() as { port: number }).port}`;

    const publishCatalog = (version: number, entries: OfficialPluginCatalogEntry[]) => {
      const payload: OfficialPluginCatalog = {
        schemaVersion: 1,
        catalogVersion: version,
        publishedAt: "2026-12-02T12:00:00Z",
        repository: "cloveric/tarobird-plugins",
        entries,
      };
      catalogBytes = Buffer.from(JSON.stringify(payload, null, 2), "utf8");
      signatureText = signMinisign(catalogBytes, keypair, version);
    };

    const weatherV1 = buildPluginEntry({
      id: "tarobird.weather-durable",
      name: "Weather Durable",
      nameZh: "持久天气",
      version: "1.0.0",
      html: weatherV1Html,
      downloadUrl: `${origin}/weather-1.0.0.html`,
      capabilities: ["theme.read", "network.domains"],
      domains: ["api.open-meteo.com"],
      compatibility: { minClientVersion: "1.7.0", minHostVersion: "1.7.0", runtimes: ["electron", "web-chromium"] },
    });
    const weatherV2 = buildPluginEntry({
      id: "tarobird.weather-durable",
      name: "Weather Durable",
      nameZh: "持久天气",
      version: "1.1.0",
      html: weatherV2Html,
      downloadUrl: `${origin}/weather-1.1.0.html`,
      capabilities: ["theme.read", "network.domains", "clipboard.write"],
      domains: ["api.open-meteo.com"],
      compatibility: { minClientVersion: "1.7.0", minHostVersion: "1.7.0", runtimes: ["electron", "web-chromium"] },
    });

    publishCatalog(1, [weatherV1]);
    const hub = await HubServer.start({
      stateDir: path.join(root, "hub"),
      clientDir: path.resolve("dist"),
      pluginArtifactsDir: path.resolve("../dist/plugins"),
      officialPluginCatalog: {
        publicKey: keypair.encodedPublicKey,
        catalogUrl: `${origin}/official-catalog.v1.json`,
        signatureUrl: `${origin}/official-catalog.v1.json.sig`,
        allowedOrigins: [origin],
        hostVersion: "1.7.0",
      },
    });

    try {
      await hub.profile.update({ name: "持久目录主机", revision: 0 });
      await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('alpha','Alpha Bot','fixture',1)");
      await hub.store.createConversation("owner", ["alpha"], "持久目录验收", "durable_chat");

      await page.goto(hub.url);
      await preparePairing(page, hub);
      await page.getByRole("button", { name: "配对此设备", exact: true }).click();
      await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
      await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
      await expect(page.getByRole("heading", { name: "持久目录验收", level: 1 })).toBeVisible();

      // 1. Install v1.0.0 and verify it renders.
      await openWorkspacePage(page, "插件市场");
      const modal = page.locator("dialog.plugins-modal-dialog[open]");
      const card = modal.locator('[data-plugin-id="tarobird.weather-durable"]').first();
      await expect(card).toBeVisible({ timeout: 15_000 });
      await card.getByRole("button", { name: "下载并安装" }).click();
      await modal.locator(".plugin-consent-box").getByRole("button", { name: "确认并安装" }).click();
      await expect(card.getByRole("button", { name: "打开" })).toBeVisible({ timeout: 15_000 });

      // 2. Publish v2 and inject a one-shot QuotaExceededError on localStorage.setItem during metadata commit!
      publishCatalog(2, [weatherV2]);
      await modal.getByRole("button", { name: "刷新目录", exact: true }).click();
      await expect(card.getByRole("button", { name: "更新到 v1.1.0" })).toBeVisible({ timeout: 15_000 });

      await page.evaluate(() => {
        const orig = Storage.prototype.setItem;
        let armed = true;
        Storage.prototype.setItem = function (key: string, value: string) {
          if (armed && key.startsWith("tarobird.plugins.v1") && !key.endsWith(".officialCatalog")) {
            armed = false;
            throw new DOMException("Simulated quota error", "QuotaExceededError");
          }
          return orig.call(this, key, value);
        };
      });

      await card.getByRole("button", { name: "更新到 v1.1.0" }).click();
      const consent = modal.locator(".plugin-consent-box");
      await consent.getByRole("button", { name: "确认并更新" }).click();
      await expect(consent.locator(".plugins-feedback.is-error")).toBeVisible({ timeout: 15_000 });
      await consent.locator(".plugin-consent-actions").getByRole("button", { name: "取消", exact: true }).click();
      await page.keyboard.press("Escape");

      // 3. Publish a metadata-only rename of v1.0.0 (same id, version, HTML, sha256, permissions) and simulate
      //    a second device downloading it, then roll through 21 more catalog releases (v4..v24) without updating!
      const weatherV1Renamed = buildPluginEntry({
        id: "tarobird.weather-durable",
        name: "Weather Durable Renamed",
        nameZh: "持久天气",
        version: "1.0.0",
        html: weatherV1Html,
        downloadUrl: `${origin}/weather-1.0.0.html`,
        capabilities: ["theme.read", "network.domains"],
        domains: ["api.open-meteo.com"],
        compatibility: { minClientVersion: "1.7.0", minHostVersion: "1.7.0", runtimes: ["electron", "web-chromium"] },
      });
      publishCatalog(3, [weatherV1Renamed]);
      expect((await hub.officialPluginCatalog.getCatalog({ refresh: true })).catalogVersion).toBe(3);
      // Simulate second device downloading v1.0.0 under renamed catalog v3 (must NOT overwrite Device A's proof!).
      const devBBytes = await hub.officialPluginCatalog.readArtifact(
        "tarobird.weather-durable",
        "1.0.0",
        weatherV1Renamed.manifest.artifact.sha256,
      );
      expect(devBBytes.toString("utf8")).toBe(weatherV1Html);

      for (let v = 4; v <= 24; v++) {
        publishCatalog(v, [weatherV2]);
        const res = await hub.officialPluginCatalog.getCatalog({ refresh: true });
        expect(res.catalogVersion).toBe(v);
      }

      // 4. Stop remote fixture server (offline), reload page, and launch committed v1.0.0 directly from header!
      await closeFixture();
      await page.reload();
      await expect(page.getByRole("heading", { name: "持久目录验收", level: 1 })).toBeVisible({ timeout: 20_000 });

      await page.locator(".conversation-header .plugin-panel-trigger").first().click();
      await expect.poll(async () => {
        const guest = page.frames().find((f) => f.url() === "about:srcdoc");
        if (!guest) return null;
        return guest.evaluate(() => document.getElementById("plugin-root")?.textContent ?? "").catch(() => null);
      }, { timeout: 10_000 }).toBe("Weather Durable v1.0.0");
    } finally {
      await page.close();
      await hub.close();
      await closeFixture();
      await rm(root, { recursive: true, force: true });
    }
  });
});

test("a signed file opens before publication and rechecks its proof after reload", async ({ page }, info) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 1280, height: 820 });
  const keys = createTestMinisignKeypair();
  const hub = await HubServer.start({
    stateDir: info.outputPath("private-file-hub"),
    clientDir: path.resolve("dist"),
    officialPluginCatalog: { publicKey: keys.encodedPublicKey, fetchImpl: async () => { throw new Error("catalog offline"); } },
  });
  try {
    await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('alpha','Alpha','fixture',1)");
    await hub.store.createConversation("owner", ["alpha"], "文件安装验收", "local_file");
    await page.goto(hub.url);
    await preparePairing(page, hub);
    await page.getByRole("button", { name: "配对此设备", exact: true }).click();
    await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
    await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
    await expect(page.getByRole("heading", { name: "文件安装验收", level: 1 })).toBeVisible({ timeout: 20000 });
    const html = "<!doctype html><html><body><p id='file-demo'>Private file works</p></body></html>";
    const manifest = pluginManifestSchema.parse(buildPluginEntry({
      id: "sample.offline-panel", name: "Offline Panel", nameZh: "本地面板", version: "1.0.0", html, downloadUrl: "",
    }).manifest);
    const manifestJson = JSON.stringify(manifest, null, 2) + "\n";
    const signature = signMinisign(Buffer.from(manifestJson), keys, 0, "purpose:tarobird-local-plugin-v1");
    await openWorkspacePage(page, "插件市场");
    const modal = page.locator("dialog.plugins-modal-dialog[open]");
    const fileInput = modal.locator('input[type=file][accept*="tarobird-plugin"]');
    const consent = modal.locator(".plugin-consent-box");
    const choose = (sig: string) => fileInput.setInputFiles({
      name: "panel.tarobird-plugin", mimeType: "application/json",
      buffer: Buffer.from(JSON.stringify({ schemaVersion: 1, manifestJson, bundleHtml: html, signature: sig })),
    });
    const proofBodies: unknown[] = [];
    page.on("request", request => {
      if (new URL(request.url()).pathname === "/api/plugins/local-file-proof") proofBodies.push(request.postDataJSON());
    });
    await choose(signMinisign(Buffer.from(manifestJson), keys, 1));
    await expect(modal.getByRole("alert")).toBeVisible();
    await expect(consent).toHaveCount(0);
    await choose(signature);
    await expect(consent).toContainText("本地面板");
    await consent.getByRole("button", { name: "确认并安装" }).click();
    const card = modal.locator('[data-plugin-id="sample.offline-panel"][data-installed="true"]');
    const openInstalled = async () => {
      await card.getByRole("button", { name: "打开", exact: true }).click();
      await expect.poll(async () => {
        const guest = page.frames().find(frame => frame.url() === "about:srcdoc");
        return guest?.evaluate(() => document.getElementById("file-demo")?.textContent).catch(() => null);
      }).toBe("Private file works");
    };
    await openInstalled();
    const calls = proofBodies.length;
    await page.reload();
    await expect(page.getByRole("heading", { name: "文件安装验收", level: 1 })).toBeVisible();
    await openWorkspacePage(page, "插件市场");
    await modal.getByRole("tab", { name: /^已安装/ }).click();
    await openInstalled();
    expect(proofBodies.length).toBeGreaterThan(calls);
    for (const body of proofBodies) expect(Object.keys(body as object).sort()).toEqual(["manifestJson", "signature"]);
  } finally {
    await page.close();
    await hub.close();
  }
});

test("an installed plugin shows its own icon in the side panel, Workbench and phone sheet", async ({ browser }, info) => {
  test.setTimeout(120_000);
  const root = await mkdtemp(path.join(os.tmpdir(), "plugin-icons-e2e-"));
  const keypair = createTestMinisignKeypair();
  const pages = {
    "/weather-1.0.0.html": "<!doctype html><html><body><main id=\"plugin-root\">Weather panel</main></body></html>",
    "/sketch-1.0.0.html": "<!doctype html><html><body><main id=\"plugin-root\">Sketch board</main></body></html>",
  } as Record<string, string>;
  let catalogBytes = Buffer.alloc(0), signatureText = "";
  const fixtureServer = http.createServer((req, res) => {
    if (req.url === "/official-catalog.v1.json") { res.writeHead(200, { "Content-Type": "application/json" }); res.end(catalogBytes); return; }
    if (req.url === "/official-catalog.v1.json.sig") { res.writeHead(200, { "Content-Type": "text/plain" }); res.end(signatureText); return; }
    const html = pages[req.url ?? ""];
    if (html) { res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }); res.end(html); return; }
    res.writeHead(404); res.end("not found");
  });
  await new Promise<void>((resolve) => fixtureServer.listen(0, "127.0.0.1", () => resolve()));
  const origin = `http://127.0.0.1:${(fixtureServer.address() as { port: number }).port}`;
  const compatibility = { minClientVersion: "1.7.0", minHostVersion: "1.7.0", runtimes: ["electron", "web-chromium"] } satisfies OfficialPluginCatalogEntry["compatibility"];
  // The side panel declares no icon of its own, so the plugin's icon is used.
  const weatherEntry = buildPluginEntry({ id: "tarobird.icon-weather", name: "Weather", nameZh: "天气", version: "1.0.0", html: pages["/weather-1.0.0.html"]!, downloadUrl: `${origin}/weather-1.0.0.html`, compatibility });
  const weather = { ...weatherEntry, manifest: { ...weatherEntry.manifest, icon: "weather", contributions: [{ kind: "side-panel", id: "main", title: "Weather", titleZh: "天气" }] } } as OfficialPluginCatalogEntry;
  // The Workbench item's own icon wins over the plugin's.
  const sketchEntry = buildPluginEntry({ id: "tarobird.icon-sketch", name: "Sketch", nameZh: "速写板", version: "1.0.0", html: pages["/sketch-1.0.0.html"]!, downloadUrl: `${origin}/sketch-1.0.0.html`, compatibility: { ...compatibility, platforms: ["desktop"] } });
  const sketch = { ...sketchEntry, manifest: { ...sketchEntry.manifest, icon: "image", platforms: ["desktop"], contributions: [{ kind: "workbench-item", id: "board", title: "Sketch", titleZh: "速写板", icon: "drawing" }] } } as OfficialPluginCatalogEntry;
  for (const entry of [weather, sketch]) pluginManifestSchema.parse(entry.manifest);
  const payload: OfficialPluginCatalog = { schemaVersion: 1, catalogVersion: 1, publishedAt: "2026-12-06T12:00:00Z", repository: "cloveric/tarobird-plugins", entries: [weather, sketch] };
  catalogBytes = Buffer.from(JSON.stringify(payload, null, 2), "utf8");
  signatureText = signMinisign(catalogBytes, keypair, 1);

  const hub = await HubServer.start({
    stateDir: path.join(root, "hub"), clientDir: path.resolve("dist"), pluginArtifactsDir: path.resolve("../dist/plugins"),
    officialPluginCatalog: { publicKey: keypair.encodedPublicKey, catalogUrl: `${origin}/official-catalog.v1.json`, signatureUrl: `${origin}/official-catalog.v1.json.sig`, allowedOrigins: [origin], hostVersion: "1.7.0" },
  });
  const desktopContext = await browser.newContext({ viewport: { width: 1280, height: 820 }, serviceWorkers: "block", reducedMotion: "reduce" });
  const phoneContext = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: "block", reducedMotion: "reduce" });
  const glyph = (scope: Locator) => scope.locator("svg").first();
  const install = async (page: Page, id: string, name: string) => {
    const modal = page.locator("dialog.plugins-modal-dialog[open]");
    const card = modal.locator(`[data-plugin-id="${id}"]`).first();
    await expect(card).toBeVisible({ timeout: 15_000 });
    await card.getByRole("button", { name: "下载并安装" }).click();
    const consent = modal.locator(".plugin-consent-box");
    await expect(consent).toContainText(`确认安装「${name}」`);
    await consent.getByRole("button", { name: "确认并安装" }).click();
    await expect(card.getByRole("button", { name: "打开" })).toBeVisible({ timeout: 15_000 });
  };
  const pair = async (page: Page) => {
    await page.goto(hub.url); await preparePairing(page, hub);
    await page.getByRole("button", { name: "配对此设备", exact: true }).click();
    await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
    await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
  };
  try {
    await hub.profile.update({ name: "图标主机", revision: 0 });
    await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('alpha','Alpha Bot','fixture',1)");
    await hub.store.createConversation("owner", ["alpha"], "插件图标", "icons_chat");

    const desktop = await desktopContext.newPage();
    await pair(desktop);
    await expect(desktop.getByRole("heading", { name: "插件图标", level: 1 })).toBeVisible();
    // Let the catalog arrive, then check the uninstalled Workbench entries.
    await openWorkspacePage(desktop, "插件市场");
    await expect(desktop.locator('dialog.plugins-modal-dialog[open] [data-plugin-id="tarobird.icon-sketch"]').first()).toBeVisible({ timeout: 15_000 });
    await desktop.getByRole("button", { name: "关闭插件页", exact: true }).click();
    await desktop.getByRole("button", { name: "工作台", exact: true }).click();
    const wb = desktop.getByRole("complementary", { name: "工作台", exact: true }), start = wb.locator(".workbench-start");
    await expect(glyph(start.locator('.workbench-start-row:has([data-workbench-plugin-download="tarobird.icon-sketch"]) .workbench-kind-icon'))).toHaveClass(/lucide-palette/);
    await wb.getByRole("button", { name: "新建内容", exact: true }).click();
    const addMenu = desktop.locator(".workbench-new-menu");
    await expect(glyph(addMenu.locator('[data-workbench-plugin-download="tarobird.icon-sketch"]'))).toHaveClass(/lucide-palette/);
    await expect(glyph(addMenu.getByRole("button", { name: "浏览插件市场…", exact: true }))).toHaveClass(/lucide-puzzle/);
    await desktop.keyboard.press("Escape");

    await openWorkspacePage(desktop, "插件市场");
    await install(desktop, "tarobird.icon-weather", "天气");
    await install(desktop, "tarobird.icon-sketch", "速写板");
    await desktop.getByRole("button", { name: "关闭插件页", exact: true }).click();

    // Workbench: the start row, the 新建内容 menu and the opened tab use the item's own icon.
    const installedRow = start.locator('[data-workbench-plugin="tarobird.icon-sketch"]');
    await expect(glyph(installedRow)).toHaveClass(/lucide-palette/);
    await wb.getByRole("button", { name: "新建内容", exact: true }).click();
    await expect(glyph(addMenu.locator('[data-workbench-plugin="tarobird.icon-sketch"]'))).toHaveClass(/lucide-palette/);
    await desktop.keyboard.press("Escape");
    await installedRow.click();
    const tab = wb.getByRole("tab", { name: /速写板/ });
    await expect(tab).toBeVisible();
    await expect(glyph(tab)).toHaveClass(/lucide-palette/);
    await desktop.screenshot({ path: info.outputPath("workbench-tab.png") });
    await desktop.getByRole("button", { name: "工作台", exact: true }).click();

    // Side panel header: the plugin's icon, since its panel declares none.
    const header = desktop.locator(".conversation-header");
    await header.getByRole("button", { name: "天气", exact: true }).click();
    const sidePanel = desktop.locator("aside.conversation-side-panel.plugin-side-panel");
    await expect(sidePanel.locator(".plugin-side-panel-title")).toContainText("天气");
    await expect(glyph(sidePanel.locator(".plugin-side-panel-title"))).toHaveClass(/lucide-cloud-sun/);
    await sidePanel.screenshot({ path: info.outputPath("side-panel.png") });

    // Phone: the chat action list and the full-screen sheet.
    const phone = await phoneContext.newPage();
    await pair(phone);
    await mobileHome(phone).getByRole("navigation", { name: "主导航" }).getByRole("button", { name: "我的", exact: true }).click();
    await mobileHome(phone).getByRole("button", { name: /插件市场/ }).click();
    await install(phone, "tarobird.icon-weather", "天气");
    await phone.getByRole("button", { name: "关闭插件页", exact: true }).click();
    await mobileHome(phone).getByRole("navigation", { name: "主导航" }).getByRole("button", { name: /^消息/ }).click();
    await mobileHome(phone).getByRole("button", { name: /插件图标/ }).first().click();
    await phone.getByRole("button", { name: "更多聊天操作", exact: true }).click();
    const action = phone.locator(".mobile-chat-action-list").getByRole("button", { name: "天气", exact: true });
    await expect(glyph(action)).toHaveClass(/lucide-cloud-sun/);
    await action.click();
    const sheet = phone.locator("dialog.plugin-mobile-sheet[open]");
    await expect(sheet).toBeVisible();
    await expect(glyph(sheet.locator(".plugin-mobile-sheet-title"))).toHaveClass(/lucide-cloud-sun/);
    await phone.screenshot({ path: info.outputPath("phone-sheet.png") });
  } finally {
    await desktopContext.close(); await phoneContext.close(); await hub.close();
    await new Promise<void>((resolve) => fixtureServer.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});
