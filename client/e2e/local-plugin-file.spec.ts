import { expect, test } from "@playwright/test";
import { createHash } from "node:crypto";
import path from "node:path";
import { HubServer } from "../../src/hub/server.js";
import { QUICK_SCRATCHPAD_BUNDLE_HTML } from "../src/plugin-bundles.js";
import { mobileHome, openMobileHome, openWorkspacePage } from "./fixtures/mobile.js";
import { preparePairing } from "./fixtures/pairing-invite.js";

test("the marketplace reviews local files and opens only a verified installed plugin", async ({ page }, info) => {
  const bundleHtml = QUICK_SCRATCHPAD_BUNDLE_HTML;
  const sha256 = createHash("sha256").update(bundleHtml).digest("hex");
  const hub = await HubServer.start({ stateDir: info.outputPath("hub"), clientDir: path.resolve("dist") });

  try {
    await hub.profile.update({ name: "插件验收主机", revision: 0 });
    await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('fixture','验收助手','fixture',1)");
    await hub.store.createConversation("owner", ["fixture"], "插件验收对话", "plugin-file-chat");
    await page.goto(hub.url);
    await preparePairing(page, hub);
    await page.getByRole("button", { name: "配对此设备", exact: true }).click();
    await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
    await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
    await expect(page.getByRole("heading", { name: "插件验收对话", exact: true, level: 1 })).toBeVisible({ timeout: 15_000 });

    await openWorkspacePage(page, "插件市场");
    const modal = page.locator(".settings-content > section:not([hidden]):has(> .plugins-view)");
    const picker = modal.getByRole("button", { name: "从文件安装", exact: true });
    const consent = modal.locator(".plugin-consent-box");
    const installedTab = modal.getByRole("tab", { name: /^已安装/ });
    const selectFile = async (content: string) => {
      const ready = page.waitForEvent("filechooser");
      await picker.click();
      await (await ready).setFiles({ name: "scratchpad.html", mimeType: "text/html", buffer: Buffer.from(content) });
    };

    await selectFile(bundleHtml);
    await expect(consent).toContainText("已验证本地插件包");
    await consent.getByRole("button", { name: "取消" }).last().click();
    await expect(consent).toHaveCount(0);
    await installedTab.click();
    await expect(modal.getByText("还没有安装任何插件。", { exact: true })).toBeVisible();

    // Preserve byte length to exercise the SHA-256 check itself.
    const altered = bundleHtml[0] === "x" ? "y" : "x";
    await selectFile(altered + bundleHtml.slice(1));
    await expect(modal.getByRole("alert")).toContainText("无法验证插件包的来源");
    await expect(consent).toHaveCount(0);
    await expect(installedTab).toContainText("0");

    await selectFile(bundleHtml);
    await expect(consent).toContainText("速记面板");
    await expect(consent).toContainText(sha256.slice(0, 12));
    await expect(consent).toContainText("本机插件隔离存储");
    await consent.getByRole("button", { name: "确认并安装" }).click();

    const installedCard = modal.locator('[data-plugin-id="tarobird.quick-scratchpad"][data-installed="true"]');
    await expect(installedTab).toHaveAttribute("aria-selected", "true");
    await expect(installedCard).toBeVisible();
    await installedCard.getByRole("button", { name: "打开", exact: true }).click();
    await expect(page.locator(".plugin-sandbox-frame")).toBeVisible();

    await page.reload();
    await expect(page.getByRole("heading", { name: "插件验收对话", exact: true, level: 1 })).toBeVisible({ timeout: 15_000 });
    await openWorkspacePage(page, "插件市场");
    await selectFile(bundleHtml);
    await expect(modal.getByText("此插件已安装。", { exact: true })).toBeVisible();
    await expect(consent).toHaveCount(0);
    await expect(installedTab).toHaveAttribute("aria-selected", "true");
    await expect(installedCard).toBeVisible();
    await installedCard.getByRole("button", { name: "打开", exact: true }).click();
    await expect(page.locator(".plugin-sandbox-frame")).toBeVisible();
  } finally {
    await page.close();
    await hub.close();
  }
});

test("an unsupported mobile browser omits the local-file installation entry", async ({ browser }, info) => {
  const page = await browser.newPage({
    locale: "zh-CN",
    viewport: { width: 390, height: 844 },
    userAgent: "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile Safari/537.36",
  });
  const hub = await HubServer.start({ stateDir: info.outputPath("hub"), clientDir: path.resolve("dist") });

  try {
    await hub.profile.update({ name: "插件验收主机", revision: 0 });
    await page.goto(hub.url);
    await preparePairing(page, hub);
    await page.getByRole("button", { name: "配对此设备", exact: true }).click();
    await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
    await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });

    await openMobileHome(page);
    const home = mobileHome(page);
    await home.getByRole("navigation", { name: "主导航" }).getByRole("button", { name: "我的", exact: true }).click();
    await home.getByRole("button", { name: /^插件市场/ }).click();
    const modal = page.locator("dialog.plugins-modal-dialog[open]");
    await expect(modal).toBeVisible();
    await expect(modal.getByRole("button", { name: "从文件安装" })).toHaveCount(0);
    await expect(modal.locator("input[accept*='tarobird-plugin']")).toHaveCount(0);
  } finally {
    await page.close();
    await hub.close();
  }
});
