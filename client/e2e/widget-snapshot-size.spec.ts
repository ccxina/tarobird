import { expect, test } from "@playwright/test";
import { mountWidget } from "./fixtures/widget-runtime-host.js";

test.use({ serviceWorkers: "block" });

const kib = 1024;

test("a 500 Ki-character text snapshot renders and can switch views", async ({ page }) => {
  const { guest } = await mountWidget(page, `<button id="switch">Switch</button><p id="view">Static</p><p id="text" hidden></p><script>
    const view = document.getElementById('view');
    const text = document.getElementById('text');
    const show = (name, character) => {
      view.textContent = name;
      text.textContent = character.repeat(${500 * kib});
    };
    show('First view', '甲');
    document.getElementById('switch').onclick = () => show('Second view', '乙');
  </script>`);

  const view = guest.locator("#view");
  const text = () => guest.locator("#text").evaluate(node => {
    const value = node.textContent ?? "";
    return [value.length, value[0], value.at(-1)];
  });
  await expect(view).toHaveText("First view");
  expect(await text()).toEqual([500 * kib, "甲", "甲"]);
  await guest.getByRole("button", { name: "Switch" }).click();
  await expect(view).toHaveText("Second view");
  expect(await text()).toEqual([500 * kib, "乙", "乙"]);
});

test("a snapshot over 512 Ki characters can reuse inline PNGs and update their sources", async ({ page }) => {
  // Generate small, decodable PNGs with different natural widths. Seeded pixels
  // keep them large enough to cross the snapshot limit with only tens of tags.
  const [imageA, imageB] = await page.evaluate(() => {
    const png = (width: number) => {
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = 64;
      const context = canvas.getContext("2d")!;
      const pixels = context.createImageData(canvas.width, canvas.height);
      let seed = 1;
      for (let offset = 0; offset < pixels.data.length; offset += 4) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        pixels.data[offset] = seed >>> 24;
        pixels.data[offset + 1] = (seed >>> 16) & 255;
        pixels.data[offset + 2] = (seed >>> 8) & 255;
        pixels.data[offset + 3] = 255;
      }
      context.putImageData(pixels, 0, 0);
      return canvas.toDataURL("image/png");
    };
    return [png(64), png(65)] as const;
  });
  const count = Math.ceil(660 * kib / imageA.length);
  expect(count * Math.min(imageA.length, imageB.length)).toBeGreaterThan(550 * kib);
  expect(count * (Math.max(imageA.length, imageB.length) + 100)).toBeLessThan(850 * kib);

  const { guest } = await mountWidget(page, `<button id="switch">Switch images</button><p id="view">Static</p><div id="images"></div><script>
    const [a, b] = ${JSON.stringify([imageA, imageB])};
    const container = document.getElementById('images');
    const view = document.getElementById('view');
    const images = Array.from({ length: ${count} }, () => {
      const image = document.createElement('img');
      image.setAttribute('width', '20');
      image.setAttribute('height', '20');
      container.appendChild(image);
      return image;
    });
    let mixed = false;
    const show = () => {
      images.forEach((image, index) => image.setAttribute('src', mixed && index % 2 ? b : a));
      view.textContent = mixed ? 'A and B' : 'Only A';
    };
    show();
    document.getElementById('switch').onclick = () => { mixed = !mixed; show(); };
  </script>`);

  const images = guest.locator("#images img");
  const widths = () => images.evaluateAll(nodes => Promise.all(nodes.map(async node => {
    const image = node as HTMLImageElement;
    await image.decode();
    return image.naturalWidth;
  })));
  const view = guest.locator("#view");
  const switchImages = guest.getByRole("button", { name: "Switch images" });
  await expect(view).toHaveText("Only A");
  await expect(images.first()).toBeVisible();
  expect(await widths()).toEqual(Array<number>(count).fill(64));
  await switchImages.click();
  await expect(view).toHaveText("A and B");
  expect(await widths()).toEqual(Array.from({ length: count }, (_, index) => index % 2 ? 65 : 64));
  await switchImages.click();
  await expect(view).toHaveText("Only A");
  expect(await widths()).toEqual(Array<number>(count).fill(64));
});

test("an oversized initial text snapshot leaves the original content and disables its controls", async ({ page }) => {
  const { guest } = await mountWidget(page, `<p id="view">Original content</p><button>Switch</button><input aria-label="Note" value="Original"><script>
    document.getElementById('view').textContent = 'x'.repeat(${513 * kib});
  </script>`);

  await expect(guest.locator("#view")).toBeVisible();
  await expect(guest.locator("#view")).toHaveText("Original content");
  await expect(guest.getByRole("button", { name: "Switch" })).toBeDisabled();
  const note = guest.getByRole("textbox", { name: "Note" });
  await expect(note).toBeDisabled();
  await expect(note).toHaveValue("Original");
});

test("an oversized later text snapshot stops the widget and preserves its last render", async ({ page }) => {
  const host = await mountWidget(page, `<p id="view">Static</p><button id="grow">Grow</button><script>
    const view = document.getElementById('view');
    view.textContent = 'Interactive';
    document.getElementById('grow').onclick = () => { view.textContent = 'x'.repeat(${513 * kib}); };
  </script>`);

  const view = host.guest.locator("#view");
  await expect(view).toHaveText("Interactive");
  await host.guest.getByRole("button", { name: "Grow" }).click();
  // The relay reports the terminal error to the App while this fixture keeps
  // the last rendered frame in place for inspection.
  await expect.poll(() => host.messages()).toContainEqual(expect.objectContaining({
    type: "tarobot-widget-error",
    persistent: true,
    reason: "limit",
  }));
  await expect(view).toHaveText("Interactive");
});

test("repeating an image address as ordinary text does not reduce the text budget", async ({ page }) => {
  const host = await mountWidget(page, `<p id="sample">Original</p><button>Switch</button><script>
    const url = 'data:image/png;base64,' + 'A'.repeat(2048);
    document.getElementById('sample').textContent = url.repeat(270);
  </script>`);
  await expect(host.guest.locator("#sample")).toHaveText("Original");
  await expect(host.guest.getByRole("button")).toBeDisabled();
});

test("an update larger than a whole packet fails before waiting for throughput", async ({ page }) => {
  const host = await mountWidget(page, `<button>Grow</button><p id="value">Last view</p><script>
    document.querySelector('button').onclick = () => {
      // These control characters expand sixfold in the JSON envelope.
      document.getElementById('value').textContent = String.fromCharCode(1).repeat(180 * 1024);
    };
  </script>`);
  await host.guest.getByRole("button").click();
  await expect.poll(() => host.messages()).toContainEqual(expect.objectContaining({
    type: "tarobot-widget-error", persistent: true, reason: "limit",
  }));
  await expect(host.guest.locator("#value")).toHaveText("Last view");
});
