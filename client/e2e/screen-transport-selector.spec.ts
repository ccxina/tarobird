import fs from "node:fs";
import path from "node:path";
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

const desktopUrl = (query = "") => `${server.resolvedUrls!.local[0]}e2e/fixtures/remote-screen.html${query ? `?${query}` : ""}`;
const mobileUrl = (query = "") => `${server.resolvedUrls!.local[0]}e2e/fixtures/screen-mobile.html${query ? `?${query}` : ""}`;
const screenshotDir = process.env.TAROBIRD_SCREENSHOT_DIR?.trim();

async function maybeCapture(page: import("@playwright/test").Page, filename: string) {
  if (!screenshotDir) return;
  fs.mkdirSync(screenshotDir, { recursive: true });
  await page.screenshot({ path: path.join(screenshotDir, filename) });
}

test("desktop Scheme C selector switches Auto / UDP / TCP live without dropping control, explains TCP audio state, and persists per Host", async ({ page }) => {
  await page.setViewportSize({ width: 1320, height: 800 });
  await page.goto(desktopUrl("udp=on&rtc=mock&audio=on"));
  await page.getByRole("button", { name: "连接屏幕", exact: true }).click();
  await expect(page.getByRole("button", { name: "开始控制", exact: true })).toBeEnabled();

  const trigger = page.locator('button[data-screen-transport="trigger"]');
  await expect(trigger).toBeVisible();
  await expect(trigger).toContainText("UDP 直连", { timeout: 5000 });
  await expect(trigger).toHaveAttribute("data-transport-mode", "auto");
  await expect(trigger).toHaveAttribute("data-transport-state", "udp_connected");

  // Start active control, then inspect Scheme C popover.
  await page.getByRole("button", { name: "开始控制", exact: true }).click();
  await expect(page.getByRole("button", { name: "停止控制", exact: true })).toBeVisible();

  await trigger.click();
  const popover = page.getByRole("dialog", { name: "传输通道与切换", exact: true });
  await expect(popover).toBeVisible();
  await expect(popover).toContainText("传输通道与切换");
  await expect(popover).toContainText("已连通 UDP · 直连");
  await expect(popover).toContainText("当前路径：局域网直连（输入走 DataChannel）");
  await expect(popover).toContainText("UDP 已连通");
  await expect(popover.locator('button[data-transport-option="auto"]')).toContainText("自动（推荐）");
  await expect(popover.locator('button[data-transport-option="udp"]')).toContainText("UDP（低延迟）");
  await expect(popover.locator('button[data-transport-option="tcp"]')).toContainText("TCP（稳定）");
  await expect(popover).toContainText("切换立即生效，保持控制不断开 · 按本机+主机记住");

  // Switch Auto -> UDP: keeps active UDP peer and active control untouched.
  const closeBefore = await page.evaluate(() => (window as any).screenFixture.rtcRequestsLog.filter((r: any) => r.type === "close").length);
  await popover.locator('button[data-transport-option="udp"]').click();
  await expect(popover).toHaveCount(0);
  await expect(trigger).toHaveAttribute("data-transport-mode", "udp");
  await expect(trigger).toContainText("UDP 直连");
  await expect(page.getByRole("button", { name: "停止控制", exact: true })).toBeVisible();
  expect(await page.evaluate(() => (window as any).screenFixture.rtcRequestsLog.filter((r: any) => r.type === "close").length)).toBe(closeBefore);
  expect(await page.evaluate(() => (window as any).screenFixture.commands.filter((c: any) => c.type === "release").length)).toBe(0);

  // Verify input flows over DataChannel before switching UDP -> TCP.
  await page.locator(".screen-viewport canvas").focus();
  await page.keyboard.press("KeyA");
  await expect.poll(() => page.evaluate(() => (window as any).screenFixture.commands.filter((c: any) => c.type === "input" && c.via === "dc" && c.event.code === "KeyA").length)).toBe(2);

  // Switch UDP -> TCP while controlling: hands over to TCP without dropping control and disables audio with TCP reason.
  const genBeforeTcp = await page.evaluate(() => (window as any).screenFixture.generation);
  await trigger.click();
  await popover.locator('button[data-transport-option="tcp"]').click();
  await expect(trigger).toHaveAttribute("data-transport-mode", "tcp");
  await expect(trigger).toHaveAttribute("data-transport-state", "tcp_forced");
  await expect(trigger).toContainText("TCP");
  await expect(page.getByRole("button", { name: "停止控制", exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.activeElement === document.querySelector(".screen-viewport canvas"))).toBe(true);
  await expect.poll(() => page.evaluate(() => (window as any).screenFixture.generation)).toBeGreaterThan(genBeforeTcp);
  await expect(page.locator(".screen-viewport canvas")).not.toHaveClass(/screen-stale/);
  await page.keyboard.press("KeyB");
  await expect.poll(() => page.evaluate(() => (window as any).screenFixture.commands.filter((c: any) => c.type === "input" && !c.via && c.event.code === "KeyB").length)).toBe(2);
  expect(await page.evaluate(() => (window as any).screenFixture.commands.filter((c: any) => c.type === "input" && !c.via).every((c: any) => c.frameSequence < 0x80000000))).toBe(true);
  expect(await page.evaluate(() => (window as any).screenFixture.commands.filter((c: any) => c.type === "release").length)).toBe(0);

  // Interaction 4 (#795): Audio button tooltip & More popover explicitly explain 「已选 TCP」.
  const audioBtn = page.locator('button[data-screen-audio="toggle"]');
  await expect(audioBtn).toHaveAttribute("aria-disabled", "true");
  await expect(audioBtn).toHaveAttribute("title", "当前已选 TCP，声音仅在 UDP 下可用");
  await audioBtn.click({ force: true });
  const morePopover = page.getByRole("region", { name: "屏幕更多操作", exact: true });
  await expect(morePopover).toBeVisible();
  await expect(morePopover.locator('[data-screen-audio-reason="tcp_selected"]')).toContainText("当前已选 TCP，声音仅在 UDP 下可用");
  await page.getByRole("button", { name: "屏幕更多操作", exact: true }).click();

  // Performance overlay reflects TCP route + viewer TCP selection.
  await page.getByRole("button", { name: "显示性能数据", exact: true }).click();
  const overlay = page.getByRole("region", { name: "屏幕性能数据", exact: true });
  await expect(overlay).toContainText("TCP · 局域网直连");
  await expect(overlay).toContainText("查看端已选 TCP");

  // Switch TCP -> UDP while still controlling: re-enables UDP & audio without dropping control.
  await trigger.click();
  await popover.locator('button[data-transport-option="udp"]').click();
  await expect(trigger).toHaveAttribute("data-transport-mode", "udp");
  await expect(trigger).toContainText("UDP 直连", { timeout: 5000 });
  await expect(page.getByRole("button", { name: "停止控制", exact: true })).toBeVisible();
  await expect(overlay).toContainText("UDP · 局域网直连");
  await expect(audioBtn).not.toHaveAttribute("aria-disabled", "true");
  await expect(page.locator(".screen-viewport canvas")).not.toHaveClass(/screen-stale/);
  await page.keyboard.press("KeyC");
  await expect.poll(() => page.evaluate(() => (window as any).screenFixture.commands.filter((c: any) => c.type === "input" && c.event.code === "KeyC").length)).toBe(2);
  expect(await page.evaluate(() => (window as any).screenFixture.commands.filter((c: any) => c.type === "release").length)).toBe(0);

  // Per-Host persistence: Host A -> TCP, Host B defaults to Auto, reload keeps Host A at TCP.
  await trigger.click();
  await popover.locator('button[data-transport-option="tcp"]').click();
  await expect(trigger).toHaveAttribute("data-transport-mode", "tcp");

  await page.evaluate(() => (window as any).screenSwitchHost());
  await expect(trigger).toHaveAttribute("data-transport-mode", "auto");

  await page.reload();
  await expect(trigger).toHaveAttribute("data-transport-mode", "tcp");
  await expect(trigger).toContainText("TCP");
});

test("desktop Scheme C popover renders cleanly in zh / en / ja (1320x800) and handles Host UDP-off & outdated Host", async ({ page }) => {
  await page.setViewportSize({ width: 1320, height: 800 });

  for (const spec of [
    {
      locale: "zh",
      connect: "连接屏幕",
      start: "开始控制",
      stop: "停止控制",
      title: "传输通道与切换",
      pill: "已连通 UDP · 直连",
      path: "当前路径：局域网直连（输入走 DataChannel）",
      quality: "UDP 已连通",
      auto: "自动（推荐）",
      udp: "UDP（低延迟）",
      tcp: "TCP（稳定）",
      settings: "屏幕控制设置",
      disabledReason: "此主机未开启 UDP 传输",
    },
    {
      locale: "en",
      connect: "Connect screen",
      start: "Start control",
      stop: "Stop control",
      title: "Transport & switching",
      pill: "UDP · Direct",
      path: "Current path: LAN direct (input via DataChannel)",
      quality: "UDP connected",
      auto: "Auto (Recommended)",
      udp: "UDP (Low latency)",
      tcp: "TCP (Stable)",
      settings: "Screen control",
      disabledReason: "UDP transport is turned off on this Host",
    },
    {
      locale: "ja",
      connect: "画面に接続",
      start: "操作を開始",
      stop: "操作を停止",
      title: "伝送経路と切り替え",
      pill: "UDP 接続済み · 直接",
      path: "現在の経路：LAN 直接接続（入力は DataChannel）",
      quality: "UDP 接続済み",
      auto: "自動（おすすめ）",
      udp: "UDP（低遅延）",
      tcp: "TCP（安定）",
      settings: "画面制御",
      disabledReason: "このホストでは UDP 伝送がオフです",
    },
  ] as const) {
    await page.goto(desktopUrl(`udp=on&rtc=mock&audio=on&locale=${spec.locale}`));
    await page.getByRole("button", { name: spec.connect, exact: true }).click();
    await expect(page.getByRole("button", { name: spec.start, exact: true })).toBeEnabled();
    await page.getByRole("button", { name: spec.start, exact: true }).click();
    await expect(page.getByRole("button", { name: spec.stop, exact: true })).toBeVisible();

    const trigger = page.locator('button[data-screen-transport="trigger"]');
    await expect(trigger).toHaveAttribute("data-transport-state", "udp_connected", { timeout: 5000 });
    await trigger.click();

    const popover = page.getByRole("dialog", { name: spec.title, exact: true });
    await expect(popover).toBeVisible();
    await expect(popover).toContainText(spec.pill);
    await expect(popover).toContainText(spec.path);
    await expect(popover).toContainText(spec.quality);
    await expect(popover.locator('button[data-transport-option="auto"]')).toContainText(spec.auto);
    await expect(popover.locator('button[data-transport-option="udp"]')).toContainText(spec.udp);
    await expect(popover.locator('button[data-transport-option="tcp"]')).toContainText(spec.tcp);

    const box = await popover.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(1320);
    expect(box!.y + box!.height).toBeLessThanOrEqual(800);
    await maybeCapture(page, `desktop-${spec.locale}.png`);

    // Host UDP disabled: disables UDP option and exposes warm settings link when manageable.
    await page.goto(desktopUrl(`udp=off&can-manage&settings&locale=${spec.locale}`));
    await trigger.click();
    const disabledPopover = page.locator(".screen-transport-popover");
    await expect(disabledPopover).toBeVisible();
    const udpOpt = disabledPopover.locator('button[data-transport-option="udp"]');
    await expect(udpOpt).toBeDisabled();
    await expect(udpOpt).toContainText(spec.disabledReason);
    const settingsBtn = disabledPopover.getByRole("button", { name: spec.settings, exact: true });
    await expect(settingsBtn).toBeVisible();
    await settingsBtn.click();
    expect(await page.evaluate(() => (window as any).screenFixture.settingsOpened)).toBe(1);
  }

  // Outdated Host explains update requirement without showing a broken settings jump.
  await page.goto(desktopUrl("udp-outdated"));
  await page.locator('button[data-screen-transport="trigger"]').click();
  const udpOption = page.locator('.screen-transport-popover button[data-transport-option="udp"]');
  await expect(udpOption).toBeDisabled();
  await expect(udpOption).toContainText("此主机需要更新后才能开启 UDP 传输");
});

test("UDP-only mode surfaces fallback notice on failure, stays calm during TCP control, and restores canvas focus on keyboard switch", async ({ page }) => {
  await page.goto(desktopUrl("udp=on&rtc=fail"));
  await page.getByRole("button", { name: "连接屏幕", exact: true }).click();
  await expect(page.getByRole("button", { name: "开始控制", exact: true })).toBeEnabled();

  const trigger = page.locator('button[data-screen-transport="trigger"]');
  await trigger.click();
  await page.locator('.screen-transport-popover button[data-transport-option="udp"]').click();

  const notice = page.locator(".screen-transport-notice");
  await expect(notice).toBeVisible({ timeout: 5000 });
  await expect(notice).toContainText("已选择 UDP（低延迟）");
  await expect(notice.getByRole("button", { name: "重试 UDP", exact: true })).toBeVisible();
  await expect(notice.getByRole("button", { name: "切回自动", exact: true })).toBeVisible();

  // Starting control on TCP does not get stuck pulsing "UDP 连接中…".
  await page.getByRole("button", { name: "开始控制", exact: true }).click();
  await expect(page.getByRole("button", { name: "停止控制", exact: true })).toBeVisible();
  await expect(trigger).not.toHaveAttribute("data-transport-state", "udp_connecting");
  await expect(trigger).not.toContainText("UDP 连接中…");

  // Pointer selection inside popover keeps active control uninterrupted (0 release) and keeps focus on canvas.
  await trigger.click();
  await page.locator('.screen-transport-popover button[data-transport-option="tcp"]').click();
  await expect(page.locator(".screen-transport-popover")).toHaveCount(0);
  await expect(notice).toHaveCount(0);
  expect(await page.evaluate(() => document.activeElement === document.querySelector(".screen-viewport canvas"))).toBe(true);
  await expect(page.getByRole("button", { name: "停止控制", exact: true })).toBeVisible();
  expect(await page.evaluate(() => (window as any).screenFixture.commands.filter((c: any) => c.type === "release").length)).toBe(0);

  // Keyboard activation inside transport popover restores focus inside panel (to canvas while connected) instead of dropping to body.
  await trigger.click();
  const autoOpt = page.locator('.screen-transport-popover button[data-transport-option="auto"]');
  await autoOpt.focus();
  await page.keyboard.press("Enter");
  await expect(page.locator(".screen-transport-popover")).toHaveCount(0);
  expect(await page.evaluate(() => document.activeElement === document.querySelector(".screen-viewport canvas"))).toBe(true);
});

test("mobile portrait (390x780) opens Scheme C bottom sheet keeping upper screen visible across zh / en / ja, updates mobile audio TCP label, and landscape More works", async ({ browser }) => {
  for (const spec of [
    {
      locale: "zh",
      browserLocale: "zh-CN",
      connect: "连接屏幕",
      start: "开始控制",
      title: "传输通道与切换",
      pill: "已连通 UDP · 直连",
      auto: "自动（推荐）",
      tcpAudio: "声音 · 已选 TCP",
    },
    {
      locale: "en",
      browserLocale: "en-US",
      connect: "Connect screen",
      start: "Start control",
      title: "Transport & switching",
      pill: "UDP · Direct",
      auto: "Auto (Recommended)",
      tcpAudio: "Sound · TCP selected",
    },
    {
      locale: "ja",
      browserLocale: "ja-JP",
      connect: "画面に接続",
      start: "操作を開始",
      title: "伝送経路と切り替え",
      pill: "UDP 接続済み · 直接",
      auto: "自動（おすすめ）",
      tcpAudio: "音声 · TCP 選択中",
    },
  ] as const) {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 780 }, locale: spec.browserLocale, hasTouch: true, isMobile: true });
    const page = await ctx.newPage();
    try {
      await page.goto(mobileUrl(`platform=ios&udp=on&rtc=mock&audio=on&theme=app&locale=${spec.locale}`));
      await page.getByRole("button", { name: spec.connect, exact: true }).click();
      await expect(page.getByRole("button", { name: spec.start, exact: true })).toBeEnabled();

      const trigger = page.locator('button[data-screen-transport="trigger"]');
      await expect(trigger).toHaveAttribute("data-transport-state", "udp_connected", { timeout: 5000 });
      const triggerBox = await trigger.boundingBox();
      expect(triggerBox!.width).toBeGreaterThanOrEqual(44);
      expect(triggerBox!.height).toBeGreaterThanOrEqual(44);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

      await trigger.click();
      const backdrop = page.locator('[data-screen-transport="backdrop"]');
      const sheet = page.locator('[data-screen-transport="sheet"]');
      await expect(backdrop).toBeVisible();
      await expect(sheet).toBeVisible();
      await expect(sheet).toHaveAttribute("role", "dialog");
      await expect(sheet).toHaveAttribute("aria-modal", "true");
      await expect(sheet).toContainText(spec.title);
      await expect(sheet).toContainText(spec.pill);
      await expect(sheet.locator('button[data-transport-option="auto"]')).toContainText(spec.auto);

      // Verify bottom-anchored sheet geometry leaves upper half of remote canvas visible!
      const sheetBox = await sheet.boundingBox();
      expect(sheetBox).not.toBeNull();
      expect(Math.abs(sheetBox!.y + sheetBox!.height - 780)).toBeLessThanOrEqual(2);
      expect(sheetBox!.height).toBeLessThanOrEqual(500);
      expect(sheetBox!.y).toBeGreaterThanOrEqual(250);

      const optionSizesOk = await sheet.locator("button[role=radio]").evaluateAll(nodes =>
        nodes.every(n => {
          const r = n.getBoundingClientRect();
          return r.height >= 44 && r.width >= 44;
        }),
      );
      expect(optionSizesOk).toBe(true);

      await maybeCapture(page, `mobile-${spec.locale}.png`);

      // Switch to TCP -> sheet closes, mobile audio toggle explicitly reports TCP selected, persists across reload.
      await sheet.locator('button[data-transport-option="tcp"]').click();
      await expect(sheet).toHaveCount(0);
      await expect(trigger).toHaveAttribute("data-transport-mode", "tcp");
      const mobileAudio = page.locator('button[data-screen-audio="toggle"]');
      await expect(mobileAudio).toContainText(spec.tcpAudio);
      await expect(mobileAudio).toHaveAttribute("aria-disabled", "true");

      // Scrim tap dismisses bottom sheet cleanly.
      await trigger.click();
      await expect(sheet).toBeVisible();
      await page.mouse.click(195, 160);
      await expect(sheet).toHaveCount(0);

      // Persistence survives reload.
      await page.reload();
      await expect(trigger).toHaveAttribute("data-transport-mode", "tcp");
    } finally {
      await ctx.close();
    }
  }

  // Portrait phone with Host UDP off: amber warning bar with >= 44px settings button.
  const offCtx = await browser.newContext({ viewport: { width: 390, height: 780 }, locale: "zh-CN", hasTouch: true, isMobile: true });
  const offPage = await offCtx.newPage();
  try {
    await offPage.goto(mobileUrl("platform=android&udp=off&can-manage&settings&theme=app&locale=zh"));
    await offPage.locator('button[data-screen-transport="trigger"]').click();
    const sheet = offPage.locator('[data-screen-transport="sheet"]');
    await expect(sheet).toBeVisible();
    await expect(sheet.locator('button[data-transport-option="udp"]')).toBeDisabled();
    const settingsBtn = sheet.getByRole("button", { name: "屏幕控制设置", exact: true });
    await expect(settingsBtn).toBeVisible();
    const sBox = await settingsBtn.boundingBox();
    expect(sBox!.height).toBeGreaterThanOrEqual(44);
    await settingsBtn.click();
    expect(await offPage.evaluate(() => (window as any).screenMobileFixture.settingsOpened)).toBe(1);
  } finally {
    await offCtx.close();
  }

  // Landscape phone (844x390): selector lives cleanly inside More side sheet with >=44px targets.
  const landscapeCtx = await browser.newContext({ viewport: { width: 844, height: 390 }, locale: "zh-CN", hasTouch: true, isMobile: true });
  const landscape = await landscapeCtx.newPage();
  try {
    await landscape.goto(mobileUrl("platform=ios&udp=on&theme=app&locale=zh"));
    await landscape.getByRole("button", { name: "连接屏幕", exact: true }).click();
    await expect(landscape.getByRole("button", { name: "开始控制", exact: true })).toBeEnabled();
    await landscape.getByRole("button", { name: "屏幕更多操作", exact: true }).click();

    const inline = landscape.locator(".screen-transport-inline");
    await expect(inline).toBeVisible();
    const optionSizesOk = await inline.locator("button[role=radio]").evaluateAll(nodes =>
      nodes.every(n => {
        const r = n.getBoundingClientRect();
        return r.height >= 44 && r.width >= 44;
      }),
    );
    expect(optionSizesOk).toBe(true);

    await inline.locator('button[data-transport-option="tcp"]').click();
    await expect(inline.locator('button[data-transport-option="tcp"]')).toHaveAttribute("aria-checked", "true");

    await landscape.reload();
    await landscape.getByRole("button", { name: "屏幕更多操作", exact: true }).click();
    await expect(inline.locator('button[data-transport-option="tcp"]')).toHaveAttribute("aria-checked", "true");
  } finally {
    await landscapeCtx.close();
  }
});

test("desktop header title never overlaps toolbar controls across 684px-920px in zh / en / ja", async ({ page }) => {
  const assertNoTitleOverlap = async () => {
    const geom = await page.evaluate(() => {
      const heading = document.querySelector<HTMLElement>(".screen-heading")!.getBoundingClientRect();
      const titleStrong = document.querySelector<HTMLElement>(".screen-title strong")!.getBoundingClientRect();
      const toolbar = document.querySelector<HTMLElement>(".screen-toolbar")!.getBoundingClientRect();
      const actions = document.querySelector<HTMLElement>(".screen-window-actions")!.getBoundingClientRect();
      const overlaps = (a: DOMRect, b: DOMRect) => a.left < b.right - 0.5 && a.right > b.left + 0.5 && a.top < b.bottom - 0.5 && a.bottom > b.top + 0.5;
      return {
        headingHeight: heading.height,
        titleWidth: titleStrong.width,
        overlapsToolbar: overlaps(titleStrong, toolbar),
        overlapsActions: overlaps(titleStrong, actions),
      };
    });
    expect(geom.titleWidth).toBeGreaterThanOrEqual(50);
    expect(geom.overlapsToolbar).toBe(false);
    expect(geom.overlapsActions).toBe(false);
    expect(geom.headingHeight).toBeLessThanOrEqual(96);
  };

  for (const locale of ["zh", "en", "ja"] as const) {
    await page.setViewportSize({ width: 1320, height: 800 });
    await page.goto(desktopUrl(`udp=on&rtc=mock&audio=on&locale=${locale}`));
    for (const panelWidth of [684, 720, 760, 920]) {
      await page.evaluate(w => {
        const panel = document.querySelector<HTMLElement>(".remote-screen-panel")!;
        panel.style.width = `${w}px`;
        panel.style.maxWidth = `${w}px`;
        panel.style.flex = `0 0 ${w}px`;
      }, panelWidth);
      await assertNoTitleOverlap();
    }
    const connectLabel = locale === "zh" ? "连接屏幕" : locale === "en" ? "Connect screen" : "画面に接続";
    await page.getByRole("button", { name: connectLabel, exact: true }).click();
    await expect(page.locator('button[data-screen-transport="trigger"]')).toHaveAttribute("data-transport-state", "udp_connected", { timeout: 5000 });
    for (const panelWidth of [684, 760, 920]) {
      await page.evaluate(w => {
        const panel = document.querySelector<HTMLElement>(".remote-screen-panel")!;
        panel.style.width = `${w}px`;
        panel.style.maxWidth = `${w}px`;
        panel.style.flex = `0 0 ${w}px`;
      }, panelWidth);
      await assertNoTitleOverlap();
    }
  }
});
