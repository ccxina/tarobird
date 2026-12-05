import { expect, test } from "@playwright/test";
import { createServer } from "./fixtures/vite.js";

test.use({ serviceWorkers: "block" });

test.describe("Team work command bar", () => {
  let server: Awaited<ReturnType<typeof createServer>>;
  let baseUrl = "";

  test.beforeAll(async () => {
    server = await createServer({
      optimizeDeps: { entries: ["e2e/fixtures/teamwork-canvas.tsx"] },
      server: { port: 0, host: "127.0.0.1", hmr: false },
    });
    await server.listen();
    baseUrl = `${server.resolvedUrls!.local[0]}e2e/fixtures/teamwork-canvas.html`;
  });

  test.afterAll(async () => {
    await server.close();
  });

  // 768px and 700px keep the left conversation panel open, the narrowest bar.
  for (const [lang, width] of [["zh", 1440], ["en", 1440], ["zh", 900], ["en", 900], ["zh", 768], ["en", 768], ["zh", 700], ["en", 700]] as const) {
    test(`run settings show their whole choice (${lang}, ${width}px)`, async ({ page }, info) => {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`${baseUrl}${lang === "en" ? "?lang=en" : ""}`);
      const bar = page.locator(".teamwork-command-bar");
      await expect(page.getByRole("complementary", { name: lang === "en" ? /conversations and Bots/i : "网络会话与 Bot 列表" })).toBeVisible();
      const selects = bar.locator("select");
      await expect(selects).toHaveCount(2);
      for (const select of await selects.all()) {
        for (const value of await select.locator("option").evaluateAll(options => options.map(option => (option as HTMLOptionElement).value))) {
          await select.selectOption(value);
          const room = await select.evaluate((el: HTMLSelectElement) => {
            const style = getComputedStyle(el);
            const context = document.createElement("canvas").getContext("2d")!;
            context.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
            // The menu arrow sits in the right padding; the text must fit beside it.
            const needed = context.measureText(el.options[el.selectedIndex]!.text).width + parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
            return Math.round(el.clientWidth - needed);
          });
          expect(room, `${lang} ${value}`).toBeGreaterThanOrEqual(0);
        }
      }
      // The bar stays inside the canvas.
      const barBox = (await bar.boundingBox())!;
      for (const select of await selects.all()) {
        const box = (await select.boundingBox())!;
        expect(box.x).toBeGreaterThanOrEqual(barBox.x);
        expect(box.x + box.width).toBeLessThanOrEqual(barBox.x + barBox.width + 0.5);
      }
      await bar.screenshot({ path: info.outputPath("command-bar.png") });
    });
  }
});
