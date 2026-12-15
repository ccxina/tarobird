import { expect, test } from "@playwright/test";
import path from "node:path";
import type { ViteDevServer } from "vite";
import { createServer } from "./fixtures/vite.js";

const shotDir = process.env.TAROBOT_SHOT_DIR;
let server: ViteDevServer;
test.beforeAll(async () => { server = await createServer({ server: { host: "127.0.0.1", port: 0 } }); await server.listen(); });
test.afterAll(async () => server?.close());
const url = (query = "") => server.resolvedUrls!.local[0] + "e2e/fixtures/screen-settings.html" + query;

test("Linux X11 ready and Wayland unsupported states render cleanly on desktop and phone (zh & en)", async ({ page }) => {
  // 1. Desktop Linux X11 ready (zh + en)
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(url("?platform=linux&target=linux&ready=1"));
  await expect(page.getByText("这台电脑（Linux X11）可以被查看和控制，不需要另外授予系统权限。")).toBeVisible();
  await expect(page.getByRole("button", { name: "查看屏幕" })).toBeEnabled();
  await page.locator(".screen-permission-explanation summary").click();
  await expect(page.getByText(/Linux X11 不需要另外授予系统权限/)).toBeVisible();
  if (shotDir) await page.screenshot({ path: path.join(shotDir, "desktop-linux-x11-zh.png"), fullPage: true });

  await page.goto(url("?platform=linux&target=linux&ready=1&en=1"));
  await expect(page.getByText("This computer (Linux X11) can be viewed and controlled. No extra system permission is required.")).toBeVisible();
  await expect(page.getByRole("button", { name: "View screen" })).toBeEnabled();
  await page.locator(".screen-permission-explanation summary").click();
  await expect(page.getByText(/Linux X11 requires no extra system permissions/)).toBeVisible();
  if (shotDir) await page.screenshot({ path: path.join(shotDir, "desktop-linux-x11-en.png"), fullPage: true });

  // 2. Desktop Linux Wayland unsupported (zh + en)
  await page.goto(url("?platform=linux&native=wayland"));
  await expect(page.getByText("Wayland 暂不支持", { exact: true })).toBeVisible();
  await expect(page.getByText(/后续 Wayland 仅支持查看，不支持远程控制/)).toBeVisible();
  await expect(page.getByRole("button", { name: "查看屏幕" })).toBeDisabled();
  if (shotDir) await page.screenshot({ path: path.join(shotDir, "desktop-linux-wayland-zh.png"), fullPage: true });

  await page.goto(url("?platform=linux&native=wayland&en=1"));
  await expect(page.getByText("Wayland not yet supported", { exact: true })).toBeVisible();
  await expect(page.getByText(/Wayland support will be view-only, without remote control/)).toBeVisible();
  if (shotDir) await page.screenshot({ path: path.join(shotDir, "desktop-linux-wayland-en.png"), fullPage: true });

  // 3. Desktop Linux X11 missing libXtst/libXi shows install guidance (not reinstall)
  await page.goto(url("?platform=linux&native=x11libs"));
  await expect(page.getByText(/请安装 libXtst 与 libXi 后重启 TaroBird/)).toBeVisible();
  await expect(page.getByText(/重新安装/)).toHaveCount(0);
  if (shotDir) await page.screenshot({ path: path.join(shotDir, "desktop-linux-x11-libs-missing-zh.png"), fullPage: true });

  await page.goto(url("?platform=linux&native=x11libs&en=1"));
  await expect(page.getByText(/Install libXtst and libXi and restart TaroBird/)).toBeVisible();
  await expect(page.getByText(/reinstall/i)).toHaveCount(0);
  if (shotDir) await page.screenshot({ path: path.join(shotDir, "desktop-linux-x11-libs-missing-en.png"), fullPage: true });

  // 4. Phone viewport (390x844) viewing Linux X11 host settings (zh + en)
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(url("?platform=linux&target=linux&ready=1"));
  await expect(page.getByText("这台电脑（Linux X11）可以被查看和控制，不需要另外授予系统权限。")).toBeVisible();
  if (shotDir) await page.screenshot({ path: path.join(shotDir, "mobile-linux-x11-zh.png"), fullPage: true });

  await page.goto(url("?platform=linux&target=linux&ready=1&en=1"));
  await expect(page.getByText("This computer (Linux X11) can be viewed and controlled. No extra system permission is required.")).toBeVisible();
  if (shotDir) await page.screenshot({ path: path.join(shotDir, "mobile-linux-x11-en.png"), fullPage: true });
});
